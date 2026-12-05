//! The pure layout of a package: every offset fixed before a byte is read.
//!
//! Mirrors the measured template of real debug packages: the inner image is data-first,
//! files are packed in afid order, and the metadata region (superblock, inode table,
//! tables and directory blocks) sits on top of an aligned base.

use std::collections::BTreeMap;

use crate::flt;
use crate::source::SourceFile;
use crate::{format_err, Result, BLOCK};

/// Generated into the tree when the source lacks it.
pub const KEYSTONE: &str = "sce_sys/keystone";
pub const KEYSTONE_LEN: u64 = 96;
/// The image gives every file a boundary of its own at this granularity.
pub const FILE_ALIGN: u64 = 0x1_0000;

/// `metaBase` alignment: two 256 KiB ublocks, the granularity the NAPS u2c mapping
/// addresses. One further block is always left free so the block-info table has a home
/// after the data. The samples pad further (webbrowser's data ends at 0xA626 and its
/// metadata base is 0x400000); only the 256 KiB alignment is load-bearing here.
const META_ALIGN: u64 = 0x40000;

/// How far past the end of the file data a compressed image's metadata starts (before rounding
/// down to [`META_ALIGN`]). Measured on three references; see `build_with`.
const COMPRESSED_META_GAP: u64 = 0x40_0000;

/// `pfs-version.dat` is a system marker, not app payload — the app-payload count the
/// finalized-image header carries excludes it (measured: the sample's three uroot files
/// count as two).
const PFS_VERSION_DAT: &str = "pfs-version.dat";

/// The system files Publishing Tools 2.79 numbers first, in this order.
const SYSTEM_HEAD: [&str; 3] = [
    "sce_sys/about/right.sprx",
    "sce_sys/pfs-version.dat",
    KEYSTONE,
];

/// Inner inode numbers 0..=3 are the super-root and its three tables.
pub const SUPER_ROOT_INODE: u32 = 0;
pub const INODE_FLT_INODE: u32 = 1;
pub const APR_FLT_INODE: u32 = 2;
pub const AFID_TABLE_INODE: u32 = 3;
pub const FIRST_DIR_INODE: u32 = 4;

/// Dirent kinds, as on disk.
pub const DIRENT_FILE: i8 = 2;
pub const DIRENT_DIR: i8 = 3;
pub const DIRENT_DOT: i8 = 4;
pub const DIRENT_DOTDOT: i8 = 5;

/// Inner inode mode and flag words, measured on the samples' outer template and read
/// from the reference for the inner tree.
pub const MODE_FILE: u16 = 0x816d;
pub const MODE_FILE_SCE_SYS: u16 = 0x8168;
pub const MODE_DIR_UROOT: u16 = 0x416d;
pub const MODE_DIR: u16 = 0x4168;
pub const FLAGS_DATA: u32 = 0x10;
pub const FLAGS_MODULE: u32 = 0x40;
pub const FLAGS_BLOB: u32 = 0x20;
pub const FLAGS_SCE_SYS: u32 = 0x0002_0000;
pub const FLAGS_TABLE: u32 = 0x0002_0010;

/// Where each inner-mount metadata structure lands, in absolute mount bytes, with its byte
/// length. Starts are block-aligned; a structure whose bytes outgrow one block runs on into the
/// next, which is what a real title's inode table, afid table and large directories do.
#[derive(Debug, Clone, Default)]
pub struct MetadataLayout {
    pub inode_table: (u64, u64),
    pub super_root: (u64, u64),
    pub flt: (u64, u64),
    pub flt_apr: (u64, u64),
    pub afid: (u64, u64),
    pub dirs: Vec<(u64, u64)>,
    /// Blocks the whole region occupies, the superblock block and the guard block included.
    pub blocks: u64,
}

/// The super-root's dirents: both flat-path tables, the afid table and `uroot`.
pub fn super_root_dirents() -> Vec<(String, u32, i8)> {
    vec![
        (
            "inode_flat_path_table".to_string(),
            INODE_FLT_INODE,
            DIRENT_FILE,
        ),
        (
            "apr_flat_path_table".to_string(),
            APR_FLT_INODE,
            DIRENT_FILE,
        ),
        (
            "afid_to_ino_table".to_string(),
            AFID_TABLE_INODE,
            DIRENT_FILE,
        ),
        ("uroot".to_string(), FIRST_DIR_INODE, DIRENT_DIR),
    ]
}

/// A file's placement in the inner image; `files` is in inode order after `build`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedFile {
    pub path: String,
    pub size: u64,
    pub inode: u32,
    /// The file's place in [`Plan::afid_order`].
    pub afid: u32,
    /// The afid the image records (inode, flat-path tables, afid table). It is
    /// [`PlannedFile::afid`] unless a compressed image's holes and empty files move it (see
    /// [`Plan::holes`]).
    pub disk_afid: u32,
    pub logical_offset: u64,
    /// Where the file sits in the image. Files are packed in the mount but each one starts at
    /// its own 64 KiB boundary on disk, so the two orderings differ once a file is not a whole
    /// number of those units — which is the usual case.
    pub on_disk_offset: u64,
    pub parent_inode: u32,
    pub dirent_offset: i32,
    pub sce_sys: bool,
    /// True for the keystone this build generated.
    pub generated: bool,
    /// An executable (SELF or ELF): `eboot.bin`, the `.prx`/`.sprx` modules. Set by
    /// [`Plan::mark_modules`], which reads the file's header.
    pub module: bool,
}

impl Plan {
    /// Whether the package has an `eboot.bin` at its root (DLC has none).
    pub fn has_eboot(&self) -> bool {
        self.files.iter().any(|f| f.path == "eboot.bin")
    }

    /// Mark the executables, which the image flags as modules. `is_module` answers for one
    /// path, normally from the file's first bytes (see [`is_module_header`]).
    ///
    /// Measured on Spider-Man 2: `eboot.bin` and every `.prx`/`.sprx`, `sce_sys/about/right.sprx`
    /// included, carry inode flags 0x50 (data + module) and every other file 0x30 (data + blob).
    /// We flagged everything 0x30, and the console refused to start the game:
    /// `sceSblACMgrGetFsSandboxType(.../eboot.bin) failed. 0x80020016` (FW 5.10 Phat).
    pub fn mark_modules(&mut self, mut is_module: impl FnMut(&str) -> bool) {
        for f in &mut self.files {
            f.module = !f.generated && f.size >= 4 && is_module(&f.path);
        }
    }
}

/// Whether a file's first bytes are an executable's: a PS5 or PS4 SELF (fake-signed or
/// genuine) or a plain ELF.
pub fn is_module_header(head: &[u8]) -> bool {
    use crate::source::magic;
    head.len() >= 4
        && [
            magic::SELF_PS5,
            magic::SELF_PS4,
            magic::SIGNED_SELF,
            magic::RAW_ELF,
        ]
        .iter()
        .any(|m| head[..4] == m[..])
}

impl Plan {
    /// The `fidx` entries before the data end: each file with bytes at its logical
    /// start (type 0) and each hole (type 0x40), in recorded-afid order.
    pub fn fidx_entries(&self) -> Vec<(u64, u8)> {
        let mut entries: Vec<(u32, u64, u8)> = self
            .files
            .iter()
            .filter(|f| f.disk_afid < self.data_slots)
            .map(|f| (f.disk_afid, f.logical_offset, 0u8))
            .chain(self.holes.iter().map(|&(afid, at)| (afid, at, 0x40u8)))
            .collect();
        entries.sort_by_key(|e| e.0);
        entries
            .into_iter()
            .map(|(_, at, kind)| (at, kind))
            .collect()
    }

    /// The afid counts the header carries for a compressed image (see
    /// [`crate::fih_write::FihAfids`]); `None` for the flat layout, which keeps the older counts.
    pub fn fih_afids(&self) -> Option<crate::fih_write::FihAfids> {
        self.sdk_afids.then(|| crate::fih_write::FihAfids {
            listed: self.data_slots + 2,
            all: self.afid_to_ino.len() as u32 - 1,
            sparse: self.holes.len() as u32,
            empty: self
                .files
                .iter()
                .filter(|f| f.disk_afid >= self.data_slots + 2)
                .count() as u32,
        })
    }

    /// Where the blocks of the file at `pos` in afid order stop: the next file's start,
    /// or a hole's when one comes first, or the file's own end for the last one.
    pub fn span_end(&self, pos: usize) -> u64 {
        let f = &self.files[self.afid_order[pos]];
        let next = match self.afid_order.get(pos + 1) {
            Some(&n) => self.files[n].logical_offset,
            None => return f.logical_offset + f.size,
        };
        let i = self
            .holes
            .partition_point(|&(_, at)| at < f.logical_offset + f.size);
        match self.holes.get(i) {
            Some(&(_, at)) if at < next => at,
            _ => next,
        }
    }

    /// The inner files in afid order — the order their payloads are laid out in, and the
    /// order the metric blob lists them.
    pub fn inner_files(&self) -> Vec<(String, u64, u64)> {
        self.afid_order
            .iter()
            .map(|&fi| {
                let f = &self.files[fi];
                (f.path.clone(), f.logical_offset, f.size)
            })
            .collect()
    }

    /// Every file the image holds as `(path, offset in the mount image, size)`: the inner image
    /// starts one block into the mount, after the finalized-image header.
    pub fn mount_files(&self) -> Vec<(String, u64, u64)> {
        self.files
            .iter()
            .map(|f| (f.path.clone(), crate::BLOCK + f.on_disk_offset, f.size))
            .collect()
    }

    /// `(logical, on_disk, size)` per file in afid order — everything the descriptor needs,
    /// since a file's two offsets no longer imply its length.
    pub fn placements(&self) -> Vec<(u64, u64, u64)> {
        self.afid_order
            .iter()
            .map(|&fi| {
                let f = &self.files[fi];
                (f.logical_offset, f.on_disk_offset, f.size)
            })
            .collect()
    }
}

impl PlannedFile {
    pub fn mode(&self) -> u16 {
        if self.sce_sys {
            MODE_FILE_SCE_SYS
        } else {
            MODE_FILE
        }
    }

    pub fn inode_flags(&self) -> u32 {
        let kind = if self.module {
            FLAGS_MODULE
        } else {
            FLAGS_BLOB
        };
        FLAGS_DATA | kind | if self.sce_sys { FLAGS_SCE_SYS } else { 0 }
    }
}

/// A directory of the inner tree, in pre-order with uroot first.
#[derive(Debug, Clone)]
pub struct PlannedDir {
    pub path: String,
    pub inode: u32,
    pub parent_inode: i32,
    pub dirent_offset: i32,
    pub nlink: u16,
    /// `(name, inode, kind)` in on-disk order: `.`, `..`, sub-directories, files.
    pub dirents: Vec<(String, u32, i8)>,
}

impl PlannedDir {
    /// `sce_sys` or a directory under it: the system directories, whose inodes carry the
    /// system mode and flags. Everything else, uroot included, is an ordinary directory.
    pub fn sce_sys(&self) -> bool {
        self.path == "sce_sys" || self.path.starts_with("sce_sys/")
    }
}

/// The whole layout. Pure: no file is read to build it.
#[derive(Debug)]
pub struct Plan {
    pub dirs: Vec<PlannedDir>,
    /// Inode order.
    pub files: Vec<PlannedFile>,
    /// Indices into `files`, in afid order.
    pub afid_order: Vec<usize>,
    pub flt_inode: Vec<(u64, u64)>,
    pub flt_apr: Vec<(u64, u64)>,
    pub afid_to_ino: Vec<i32>,
    /// The holes of a compressed image, as `(afid, logical start)`: 256 KiB stretches
    /// no block covers, each with a `fidx` entry of its own (type `0x40`), which Publishing Tools 2.79
    /// opens where we used to pad the file before (see [`MAX_STARTS_PER_UBLOCK`]).
    pub holes: Vec<(u32, u64)>,
    /// The afids the `fidx` table lists before its data-end / metadata-base / mount
    /// entries: every file with bytes and every hole. A compressed image's empty files take the
    /// afids after those two reserved ones, outside the table, as Publishing Tools 2.79 numbers them.
    pub data_slots: u32,
    /// A compressed image, whose afids follow Publishing Tools 2.79's numbering.
    pub sdk_afids: bool,
    pub first_file_inode: u32,
    /// End of the packed data region in the mount.
    pub data_end: u64,
    /// Metadata-region base, block-aligned (the inner superblock's offset).
    pub meta_base: u64,
    /// Inner mount size in blocks.
    pub ndblock: u64,
    pub metadata_blocks: u64,
    /// Where inside the mount each metadata structure lives. The writer places bytes by these
    /// offsets, so the planner and the writer cannot disagree about the region's shape.
    pub metadata: MetadataLayout,
    /// Directories below uroot plus every file: the count the header carries at `0x94`.
    pub content_inodes: u32,
    /// App-payload (non-`sce_sys`, non-marker) file count for the header's `0xF0`.
    pub app_file_count: u32,
}

struct DirNode {
    path: String,
    name: String,
    parent: Option<usize>,
    subdirs: Vec<usize>,
    files: Vec<usize>,
    inode: u32,
    dirent_offset: i32,
    nlink: u16,
}

fn ensure_dir(dirs: &mut Vec<DirNode>, index: &mut BTreeMap<String, usize>, path: &str) -> usize {
    if let Some(&i) = index.get(path) {
        return i;
    }
    let (parent_path, name) = match path.rsplit_once('/') {
        Some((p, n)) => (p.to_string(), n.to_string()),
        None => (String::new(), path.to_string()),
    };
    let parent = ensure_dir(dirs, index, &parent_path);
    let i = dirs.len();
    dirs.push(DirNode {
        path: path.to_string(),
        name,
        parent: Some(parent),
        subdirs: Vec::new(),
        files: Vec::new(),
        inode: 0,
        dirent_offset: -1,
        nlink: 1,
    });
    dirs[parent].subdirs.push(i);
    index.insert(path.to_string(), i);
    i
}

fn pre_order(dirs: &[DirNode], from: usize, out: &mut Vec<usize>) {
    out.push(from);
    for &d in &dirs[from].subdirs {
        pre_order(dirs, d, out);
    }
}

fn post_order(dirs: &[DirNode], from: usize, out: &mut Vec<usize>) {
    for &d in &dirs[from].subdirs {
        post_order(dirs, d, out);
    }
    out.push(from);
}

/// How many non-empty files a compressed image lets start in one 256 KiB ublock.
///
/// The layout descriptor finds a ublock's first block record from its group's base plus a
/// one-byte delta, so the records opening seven ublocks must number under 256. Every file opens
/// at least one record, and Sony's packages never come near the limit (at most 16 per group,
/// measured on Spider-Man 2, an EA title and the Web Browser), but a tree of thousands of tiny
/// files would pass it (Minecraft: 2043 records in one group). Sixteen starts per ublock keeps
/// a group at about 130.
///
/// Thirty, as Publishing Tools 2.79's packages have it (It Takes Two: thirty starts in every
/// ublock a hole follows, 213 records in its densest group), with a hole after them rather
/// than padding (see [`Plan::holes`]).
pub const MAX_STARTS_PER_UBLOCK: u32 = 30;
const UBLOCK: u64 = 0x4_0000;

/// Plan the inner image and everything derived from it.
pub fn build(input: &[SourceFile]) -> Result<Plan> {
    build_with(input, false)
}

/// Like [`build`]; `spread` is for a compressed image. It moves the next file to a fresh
/// ublock once [`MAX_STARTS_PER_UBLOCK`] files have started in the current one. The gap
/// belongs to the file before it and is never read: an inode addresses its file by logical
/// offset and size.
pub fn build_with(input: &[SourceFile], spread: bool) -> Result<Plan> {
    build_tree(input, &[], spread)
}

/// Like [`build_with`], keeping `empty_dirs` (source-relative paths) as directories with
/// nothing in them.
pub fn build_tree(input: &[SourceFile], empty_dirs: &[String], spread: bool) -> Result<Plan> {
    let mut files: Vec<PlannedFile> = input
        .iter()
        .map(|f| PlannedFile {
            path: f.path.clone(),
            size: f.size,
            inode: 0,
            afid: 0,
            disk_afid: 0,
            logical_offset: 0,
            on_disk_offset: 0,
            parent_inode: 0,
            dirent_offset: -1,
            sce_sys: f.path.starts_with("sce_sys/"),
            generated: false,
            module: false,
        })
        .collect();
    if !files.iter().any(|f| f.path == KEYSTONE) {
        files.push(PlannedFile {
            path: KEYSTONE.to_string(),
            size: KEYSTONE_LEN,
            inode: 0,
            afid: 0,
            disk_afid: 0,
            logical_offset: 0,
            on_disk_offset: 0,
            parent_inode: 0,
            dirent_offset: -1,
            sce_sys: true,
            generated: true,
            module: false,
        });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    if files.is_empty() {
        return format_err("the source tree has no files");
    }
    // The flat path table keys every path by its upper-cased hash and the image writers
    // refuse two names that differ only by case: say so here, naming both, before any
    // inode is numbered. Every path prefix counts (`Data/a` and `data/b` share a folder).
    let mut by_case: BTreeMap<String, &str> = BTreeMap::new();
    for path in files
        .iter()
        .map(|f| f.path.as_str())
        .chain(empty_dirs.iter().map(|d| d.trim_matches('/')))
    {
        let mut end = path.len();
        loop {
            let prefix = &path[..end];
            if let Some(other) = by_case.insert(prefix.to_ascii_uppercase(), prefix) {
                if other != prefix {
                    return format_err(format!(
                        "{other:?} and {prefix:?} differ only by letter case, which the image cannot tell apart"
                    ));
                }
            }
            match path[..end].rfind('/') {
                Some(cut) => end = cut,
                None => break,
            }
        }
    }

    // Directory tree.
    let mut dirs: Vec<DirNode> = vec![DirNode {
        path: String::new(),
        name: "uroot".to_string(),
        parent: None,
        subdirs: Vec::new(),
        files: Vec::new(),
        inode: 0,
        dirent_offset: -1,
        nlink: 1,
    }];
    let mut index: BTreeMap<String, usize> = BTreeMap::new();
    index.insert(String::new(), 0);
    for (fi, file) in files.iter().enumerate() {
        let parent_path = match file.path.rsplit_once('/') {
            Some((d, _)) => d.to_string(),
            None => String::new(),
        };
        let di = if parent_path.is_empty() {
            0
        } else {
            ensure_dir(&mut dirs, &mut index, &parent_path)
        };
        dirs[di].files.push(fi);
    }
    for path in empty_dirs {
        let path = path.trim_matches('/');
        if !path.is_empty() {
            ensure_dir(&mut dirs, &mut index, path);
        }
    }
    let dir_names: Vec<String> = dirs.iter().map(|d| d.name.clone()).collect();
    for d in dirs.iter_mut() {
        d.subdirs.sort_by(|a, b| dir_names[*a].cmp(&dir_names[*b]));
    }
    // Name-ordinal file order inside every directory.
    let names: Vec<String> = files.iter().map(|f| f.path.clone()).collect();
    for d in dirs.iter_mut() {
        d.files.sort_by(|a, b| names[*a].cmp(&names[*b]));
    }

    // Inodes: directories pre-order, then files (directories post-order, files ordinal).
    let mut dirs_pre: Vec<usize> = Vec::new();
    pre_order(&dirs, 0, &mut dirs_pre);
    let mut dirs_post: Vec<usize> = Vec::new();
    post_order(&dirs, 0, &mut dirs_post);

    let mut next = FIRST_DIR_INODE;
    for &d in &dirs_pre {
        dirs[d].inode = next;
        next += 1;
    }
    let mut file_order: Vec<usize> = Vec::new();
    for &d in &dirs_post {
        for &fi in &dirs[d].files {
            files[fi].inode = next;
            next += 1;
            file_order.push(fi);
        }
    }
    let first_file_inode = FIRST_DIR_INODE + dirs.len() as u32;

    // Afid order as Publishing Tools 2.79 numbers its files (It Takes Two, Uncharted):
    // the system files it adds itself first — `about/right.sprx`, `pfs-version.dat`, the
    // keystone — then every other file by path, compared folder by folder and ignoring case
    // (`bin/shaders/a.json` before `bin.psarc`, `libc.prx` before `libSceFace.prx`).
    let mut afid_order: Vec<usize> = (0..files.len()).collect();
    let head = |path: &str| SYSTEM_HEAD.iter().position(|h| *h == path);
    let key = |fi: usize| -> (usize, Vec<String>) {
        let path = &files[fi].path;
        (
            head(path).unwrap_or(SYSTEM_HEAD.len()),
            path.split('/').map(|c| c.to_ascii_lowercase()).collect(),
        )
    };
    afid_order.sort_by_cached_key(|&fi| key(fi));
    // PlayGo's chunk placeholders go after the game's own files, in chunk order, so
    // chunk 0 is one stretch of the image and each other chunk its placeholder alone (see
    // `playgo::placeholders`), as in Publishing Tools 2.79's packages.
    {
        let (game, mut held): (Vec<usize>, Vec<usize>) = afid_order
            .iter()
            .partition(|&&fi| !crate::playgo::is_placeholder(&files[fi].path));
        held.sort_by_key(|&fi| crate::playgo::placeholder_index(&files[fi].path));
        afid_order = game.into_iter().chain(held).collect();
    }
    // A compressed image lists its empty files last, after every file with bytes, as
    // Publishing Tools 2.79 does: they own no bytes and no `fidx` entry.
    if spread {
        let (full, empty): (Vec<usize>, Vec<usize>) =
            afid_order.iter().partition(|&&fi| files[fi].size > 0);
        afid_order = full.into_iter().chain(empty).collect();
    }
    for (afid, &fi) in afid_order.iter().enumerate() {
        files[fi].afid = afid as u32;
    }

    // The mount packs the files in afid order; the image gives each one a 64 KiB boundary of
    // its own, so the two cursors diverge as soon as a file is not a whole number of units.
    let mut cursor = 0u64;
    let mut on_disk = 0u64;
    let mut starts = (0u64, 0u32); // (ublock, non-empty files started in it)
    let mut last_start: Option<u64> = None;
    // (place in afid order, logical start) of each hole.
    let mut hole_at: Vec<(usize, u64)> = Vec::new();
    for (pos, &fi) in afid_order.iter().enumerate() {
        let empty = files[fi].size == 0;
        // Once a ublock holds its share of starts, Publishing Tools 2.79 leaves a 256 KiB hole
        // before the next file with bytes (a `fidx` entry of type 0x40 no block covers) and
        // starts that file one ublock further on. We padded the previous file up to the next
        // ublock instead, so its `fidx` span ran past its size (365 files in It Takes Two),
        // and the package only started through the AMPR emulator; Publishing Tools' never does.
        // Only where the image's own extent has room, as before.
        if spread
            && !empty
            && starts.1 >= MAX_STARTS_PER_UBLOCK
            && cursor / UBLOCK == starts.0
            && cursor + UBLOCK <= on_disk
        {
            hole_at.push((pos, cursor));
            cursor += UBLOCK;
        }
        // A block record carries its start only to 16 bytes, so two files starting in one
        // 16-byte unit read back as one start: the console takes the second for a wrap into the
        // next 256 KiB window. Measured on a FW 5.10 Phat: nine such pairs in Minecraft gave
        // status 0x80010022 on each and an image nine windows too long, and the mount failed.
        // Spider-Man 2 has none. Moving the next file up by at most 15 bytes costs nothing.
        if spread && !empty {
            if let Some(prev) = last_start {
                if cursor / 16 == prev / 16 {
                    cursor = (prev / 16 + 1) * 16;
                }
            }
        }
        if !(spread && empty) {
            last_start = Some(cursor);
        }
        if starts.0 != cursor / UBLOCK {
            starts = (cursor / UBLOCK, 0);
        }
        if files[fi].size > 0 {
            starts.1 += 1;
        }
        files[fi].logical_offset = cursor;
        files[fi].on_disk_offset = on_disk;
        files[fi].parent_inode = dirs[parent_of(&dirs, &files[fi].path)?].inode;
        cursor += files[fi].size;
        on_disk = (on_disk + files[fi].size).next_multiple_of(FILE_ALIGN);
    }
    let data_end = on_disk;

    // The afids the image records. Holes take one each, in place; a compressed
    // image's empty files come after the two the data end and metadata base reserve.
    let mut holes: Vec<(u32, u64)> = Vec::with_capacity(hole_at.len());
    let mut next_hole = hole_at.iter().peekable();
    let mut slot = 0u32;
    let mut empties: Vec<usize> = Vec::new();
    for (pos, &fi) in afid_order.iter().enumerate() {
        while let Some(&&(at, logical)) = next_hole.peek() {
            if at != pos {
                break;
            }
            holes.push((slot, logical));
            slot += 1;
            next_hole.next();
        }
        if spread && files[fi].size == 0 {
            empties.push(fi);
        } else {
            files[fi].disk_afid = slot;
            slot += 1;
        }
    }
    let data_slots = slot;
    for (k, &fi) in empties.iter().enumerate() {
        files[fi].disk_afid = data_slots + 2 + k as u32;
    }

    // Directory entries with their byte offsets.
    let mut planned_dirs = Vec::with_capacity(dirs_pre.len());
    for &d in &dirs_pre {
        let inode = dirs[d].inode;
        let path = dirs[d].path.clone();
        let is_root = dirs[d].parent.is_none();
        let parent_inode = dirs[d].parent.map(|p| dirs[p].inode as i32).unwrap_or(-1);
        let dirent_offset = dirs[d].dirent_offset;
        let subdirs = dirs[d].subdirs.clone();
        let dir_files = dirs[d].files.clone();

        let mut dirents: Vec<(String, u32, i8)> = Vec::new();
        dirents.push((".".to_string(), inode, DIRENT_DOT));
        let up = if is_root { inode } else { parent_inode as u32 };
        dirents.push(("..".to_string(), up, DIRENT_DOTDOT));
        for &sd in &subdirs {
            dirents.push((dirs[sd].name.clone(), dirs[sd].inode, DIRENT_DIR));
        }
        for &fi in &dir_files {
            dirents.push((
                file_name(&files[fi].path).to_string(),
                files[fi].inode,
                DIRENT_FILE,
            ));
        }

        // Offsets, then push each child's offset back into its record.
        let mut file_offsets: Vec<(usize, i32)> = Vec::new();
        let mut dir_offsets: Vec<(usize, i32)> = Vec::new();
        let mut di = 0usize;
        let extents = dirent_extents(dirents.iter().map(|(n, _, _)| n.as_str()));
        for ((_, _, kind), &(at, _)) in dirents.iter().zip(&extents) {
            match *kind {
                DIRENT_DIR => {
                    dir_offsets.push((subdirs[di], at));
                    di += 1;
                }
                DIRENT_FILE => {
                    let ordinal = file_offsets.len();
                    file_offsets.push((dir_files[ordinal], at));
                }
                _ => {}
            }
        }
        for (fi, at) in &file_offsets {
            files[*fi].dirent_offset = *at;
        }
        for (sd, at) in &dir_offsets {
            dirs[*sd].dirent_offset = *at;
        }

        // The Unix rule PFS follows: `.` plus the parent's entry, plus one more for uroot,
        // whose parent is itself (the outer template's uroot shows nlink 3 with no
        // sub-directories).
        let nlink = 2 + subdirs.len() as u16 + u16::from(is_root);
        dirs[d].nlink = nlink;
        planned_dirs.push(PlannedDir {
            path,
            inode,
            parent_inode,
            dirent_offset,
            nlink,
            dirents,
        });
    }

    // Everything downstream consumes `files` in inode order, so reorder it here and remap
    // the afid indices onto the new positions.
    let mut position = vec![0usize; files.len()];
    for (new, &old) in file_order.iter().enumerate() {
        position[old] = new;
    }
    let files: Vec<PlannedFile> = file_order.iter().map(|&old| files[old].clone()).collect();
    let afid_order: Vec<usize> = afid_order.iter().map(|&old| position[old]).collect();

    // Flat-path tables and the afid table.
    let mut flt_inode: Vec<(u64, u64)> = Vec::new();
    // The subtree bit marks the non-APR (sce_sys) side for directories as for files, and a
    // zero-length file carries the empty bit: both as PSVIETHOA's working package writes them.
    for d in planned_dirs.iter().skip(1) {
        flt_inode.push((
            flt::hash_path(&d.path),
            flt::pack_inode_entry(d.inode, true, d.sce_sys(), 0),
        ));
    }
    let mut flt_apr: Vec<(u64, u64)> = Vec::new();
    for f in &files {
        let apr = !f.sce_sys;
        let empty = if f.size == 0 { flt::FLAG_EMPTY } else { 0 };
        flt_inode.push((
            flt::hash_path(&f.path),
            flt::pack_inode_entry(f.inode, false, !apr, f.disk_afid) | empty,
        ));
        if apr {
            flt_apr.push((
                flt::hash_path(&f.path),
                flt::pack_apr_entry(f.size, f.disk_afid),
            ));
        }
    }
    // The leading word is the number of entries after it. Spider-Man 2's reads 248 over 248
    // entries; it once looked like "the first file inode" because small trees make the two
    // equal, and Minecraft's then claimed 2305 afids of 35k, so the console could not resolve
    // most of the game's files by afid.
    // Indexed by the recorded afid; a hole, the data end and the metadata base have
    // no inode (-1), as in Publishing Tools 2.79's table.
    let slots = files
        .iter()
        .map(|f| f.disk_afid + 1)
        .max()
        .unwrap_or(0)
        .max(data_slots + 2) as usize;
    let mut afid_to_ino: Vec<i32> = vec![-1; slots + 1];
    afid_to_ino[0] = slots as i32;
    for f in &files {
        afid_to_ino[f.disk_afid as usize + 1] = f.inode as i32;
    }

    // Geometry. Every metadata structure is block-aligned at its start and runs on into as many
    // blocks as its bytes need: a real title's inode table, afid table and large directories all
    // outgrow a single 64 KiB block (Minecraft alone has 37k inodes). The region is one
    // superblock block, the inode table, the super-root dirents, both flat-path tables, the afid
    // table, one dirent stream per directory, then a guard block.
    // A compressed image has no on-disk layout: every reference places the metadata 4 MiB past
    // the end of the file data, rounded down to a ublock — Spider-Man 2 (0x3f68d373fe ->
    // 0x3f69100000), the Web Browser (0xa626 -> 0x400000) and LibProsperoPkg (0x5736f513 ->
    // 0x57740000) all fit. Placing it after the 64 KiB-per-file on-disk extent instead put
    // Minecraft's inner superblock 1.7 GB past its data.
    let meta_base = if spread {
        let logical_end = files
            .iter()
            .map(|f| f.logical_offset + f.size)
            .max()
            .unwrap_or(0);
        (logical_end + COMPRESSED_META_GAP) / META_ALIGN * META_ALIGN
    } else {
        (data_end + BLOCK).div_ceil(META_ALIGN) * META_ALIGN
    };
    let super_root = super_root_dirents();
    let inode_table_bytes = crate::inner::inode_table_len(4 + planned_dirs.len() + files.len());
    let flt_bytes = flt::write(&flt_inode).len() as u64;
    let flt_apr_bytes = flt::write(&flt_apr).len() as u64;
    let afid_bytes = (afid_to_ino.len() * 4) as u64;
    let pad = |bytes: u64| bytes.div_ceil(BLOCK) * BLOCK;

    let mut at = meta_base + BLOCK;
    let mut layout = MetadataLayout {
        inode_table: (at, inode_table_bytes),
        ..Default::default()
    };
    at += pad(inode_table_bytes);
    let place = |at: &mut u64, bytes: u64| {
        let span = (*at, bytes);
        *at += pad(bytes);
        span
    };
    layout.super_root = place(
        &mut at,
        crate::inner::dirents_bytes(&super_root).len() as u64,
    );
    layout.flt = place(&mut at, flt_bytes);
    layout.flt_apr = place(&mut at, flt_apr_bytes);
    layout.afid = place(&mut at, afid_bytes);
    layout.dirs = planned_dirs
        .iter()
        .map(|d| {
            place(
                &mut at,
                crate::inner::dirents_bytes(&d.dirents).len() as u64,
            )
        })
        .collect();
    let metadata_blocks = (at - meta_base) / BLOCK + 1;
    let ndblock = meta_base / BLOCK + metadata_blocks;
    layout.blocks = metadata_blocks;

    let content_inodes = files.len() as u32 + dirs.len() as u32 - 1;
    let app_file_count = files
        .iter()
        .filter(|f| !f.sce_sys && file_name(&f.path) != PFS_VERSION_DAT)
        .count() as u32;

    Ok(Plan {
        dirs: planned_dirs,
        files,
        afid_order,
        flt_inode,
        flt_apr,
        afid_to_ino,
        holes,
        data_slots,
        sdk_afids: spread,
        first_file_inode,
        data_end,
        meta_base,
        ndblock,
        metadata_blocks,
        metadata: layout,
        content_inodes,
        app_file_count,
    })
}

fn parent_of(dirs: &[DirNode], path: &str) -> Result<usize> {
    let parent = match path.rsplit_once('/') {
        Some((d, _)) => d,
        None => "",
    };
    dirs.iter()
        .position(|d| d.path == parent)
        .ok_or_else(|| crate::Error::Format(format!("no directory for {path}")))
}

fn file_name(path: &str) -> &str {
    path.rsplit_once('/').map(|(_, n)| n).unwrap_or(path)
}

/// A dirent's size: the 16-byte header, the name, padded to 8 bytes.
pub fn dirent_size(name: &str) -> i32 {
    let raw = name.len() as i32 + 17;
    (raw + 7) / 8 * 8
}

/// Each dirent's `(offset, stored size)` in its directory. A directory is read one 64 KiB
/// block at a time, so no entry may cross into the next block: when one would, the entry
/// before it is stretched to the block's end and it starts the next block. Letting it
/// straddle was the Minecraft black screen — the console read `textures/ui` from its second
/// block mid-entry (`pfs_readdir ... invalid type 28`) and the game never got its UI.
pub fn dirent_extents<'a>(names: impl IntoIterator<Item = &'a str>) -> Vec<(i32, i32)> {
    let block = BLOCK as i32;
    let mut out: Vec<(i32, i32)> = Vec::new();
    let mut offset = 0i32;
    for name in names {
        let size = dirent_size(name);
        let room = block - offset % block;
        if offset % block != 0 && size > room {
            if let Some(last) = out.last_mut() {
                last.1 += room;
            }
            offset += room;
        }
        out.push((offset, size));
        offset += size;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn src(paths: &[(&str, u64)]) -> Vec<SourceFile> {
        paths
            .iter()
            .map(|(p, s)| SourceFile {
                path: (*p).to_string(),
                size: *s,
            })
            .collect()
    }

    /// The real webbrowser sample's inner file sizes, recovered from its naps fidx offsets
    /// (96, 12752, 10, 14942, 14734 at offsets 0, 0x60, 0x3230, 0x323A, 0x6C98). With its
    /// order — keystone and one `sce_sys` file first, then three uroot files — the plan
    /// must land on its data-end offset and its counts.
    #[test]
    fn reproduces_the_websample_geometry() {
        let plan = build(&src(&[
            ("sce_sys/keystone", 96),
            ("sce_sys/about/right.sprx", 12752),
            ("00.dat", 10),
            ("m.dat", 14942),
            ("z.dat", 14734),
        ]))
        .unwrap();
        // The data region ends where the last file lands on disk, not where the mount packs it:
        // every file opens on a 64 KiB boundary of its own.
        assert_eq!(plan.data_end, 0x50000);
        assert_eq!(plan.dirs.len(), 3);
        assert_eq!(plan.metadata_blocks, 10);
        assert_eq!(plan.content_inodes, 7);
        assert_eq!(plan.app_file_count, 3);
        // afid order: as Publishing Tools 2.79 numbers them, `about/right.sprx` and the
        // keystone first, then the uroot files by name (the sample, built by an older tool,
        // has the keystone first).
        let offsets: Vec<u64> = plan
            .afid_order
            .iter()
            .map(|&fi| plan.files[fi].logical_offset)
            .collect();
        assert_eq!(offsets, vec![0, 12752, 12848, 12858, 27800]);
        // The same files on disk, each at its own boundary.
        let on_disk: Vec<u64> = plan
            .afid_order
            .iter()
            .map(|&fi| plan.files[fi].on_disk_offset)
            .collect();
        assert_eq!(on_disk, vec![0, 0x10000, 0x20000, 0x30000, 0x40000]);
    }

    /// A compressed image spreads a run of tiny files so no ublock opens more than the layout
    /// descriptor's one-byte deltas can index, starts every file in a 16-byte unit of its own,
    /// and leaves the packed plan untouched. As Publishing Tools 2.79 does, with a 256 KiB hole
    /// of its own between the runs (so every file's `fidx` span is its size), and the empty
    /// files after every file with bytes, outside the `fidx` table.
    #[test]
    fn spreading_caps_file_starts_per_ublock() {
        let mut paths: Vec<(String, u64)> = (0..200).map(|i| (format!("d/{i:03}"), 4000)).collect();
        for i in (15..200).step_by(16) {
            paths.push((format!("d/{i:03}e"), 0));
        }
        let owned: Vec<(&str, u64)> = paths.iter().map(|(p, s)| (p.as_str(), *s)).collect();
        let input = src(&owned);
        let spread = build_with(&input, true).unwrap();
        let mut per_ublock: BTreeMap<u64, u32> = BTreeMap::new();
        let order: Vec<&PlannedFile> = spread
            .afid_order
            .iter()
            .map(|&fi| &spread.files[fi])
            .collect();
        let full = order.iter().take_while(|f| f.size > 0).count();
        assert!(
            order[full..].iter().all(|f| f.size == 0),
            "empty files come last"
        );
        assert_eq!(order.len() - full, 12);
        for (i, f) in order[..full].iter().enumerate() {
            assert!(f.logical_offset <= f.on_disk_offset);
            if let Some(next) = order[..full].get(i + 1) {
                assert!(
                    next.logical_offset >= f.logical_offset + f.size,
                    "{} overlaps",
                    f.path
                );
                assert_ne!(next.logical_offset / 16, f.logical_offset / 16);
            }
            *per_ublock.entry(f.logical_offset / UBLOCK).or_default() += 1;
        }
        assert!(per_ublock.values().all(|&n| n <= MAX_STARTS_PER_UBLOCK));
        assert!(per_ublock.len() > 1);
        // The fidx: a file's span is its size (these are not under 16 bytes), a hole's 256 KiB.
        let fidx = spread.fidx_entries();
        assert_eq!(fidx.len(), full + spread.holes.len());
        assert!(!spread.holes.is_empty());
        for w in fidx.windows(2) {
            let span = w[1].0 - w[0].0;
            if w[0].1 == 0x40 {
                assert_eq!(span, UBLOCK);
            } else {
                let f = order[..full]
                    .iter()
                    .find(|f| f.logical_offset == w[0].0)
                    .unwrap();
                assert_eq!(span, f.size, "{}", f.path);
            }
        }
        for (pos, _) in order[..full].iter().enumerate() {
            let f = order[pos];
            assert_eq!(spread.span_end(pos), f.logical_offset + f.size);
        }
        // Recorded afids: files and holes in layout order, two reserved, then the empty files.
        assert_eq!(spread.data_slots as usize, fidx.len());
        let empties: Vec<u32> = order[full..].iter().map(|f| f.disk_afid).collect();
        let want: Vec<u32> = (0..12).map(|k| spread.data_slots + 2 + k).collect();
        assert_eq!(empties, want);
        assert_eq!(spread.afid_to_ino[0] as usize, spread.afid_to_ino.len() - 1);
        for &(afid, _) in &spread.holes {
            assert_eq!(spread.afid_to_ino[afid as usize + 1], -1);
        }
        for f in &spread.files {
            assert_eq!(spread.afid_to_ino[f.disk_afid as usize + 1], f.inode as i32);
        }
        let packed = build(&input).unwrap();
        let mut at = 0;
        for &fi in &packed.afid_order {
            assert_eq!(packed.files[fi].logical_offset, at);
            assert_eq!(packed.files[fi].disk_afid, packed.files[fi].afid);
            at += packed.files[fi].size;
        }
        assert!(packed.holes.is_empty());
        // The header's counts, as Publishing Tools 2.79 writes them; the flat layout keeps the older ones.
        let a = spread.fih_afids().unwrap();
        assert_eq!(a.listed, spread.data_slots + 2);
        assert_eq!(a.all as i32, spread.afid_to_ino[0]);
        assert_eq!(a.sparse as usize, spread.holes.len());
        assert_eq!(a.empty, 12);
        assert!(packed.fih_afids().is_none());
    }

    /// PlayGo's placeholders come after the game's files, in chunk order.
    #[test]
    fn placeholders_come_last() {
        let mut names: Vec<String> = crate::playgo::placeholders(40, &["ja-JP", "en-US"]);
        names.push("a/b.bin".into());
        names.push("z.bin".into());
        let owned: Vec<(&str, u64)> = names.iter().map(|p| (p.as_str(), 100)).collect();
        let plan = build_with(&src(&owned), true).unwrap();
        let order: Vec<&str> = plan
            .afid_order
            .iter()
            .map(|&fi| plan.files[fi].path.as_str())
            .filter(|p| !p.starts_with("sce_sys/"))
            .collect();
        let mut game = order[..2].to_vec();
        game.sort();
        assert_eq!(game, ["a/b.bin", "z.bin"]);
        let held: Vec<u16> = order[2..]
            .iter()
            .map(|p| crate::playgo::placeholder_index(p).unwrap())
            .collect();
        assert_eq!(held, (1..40).collect::<Vec<u16>>());
    }

    /// Executables carry the module flag (0x50) and everything else the blob flag (0x30), as on
    /// Spider-Man 2; the keystone we generate is never a module.
    #[test]
    fn executables_are_flagged_as_modules() {
        let mut plan = build(&src(&[
            ("eboot.bin", 64),
            ("sce_sys/about/right.sprx", 64),
            ("data/level.pak", 64),
        ]))
        .unwrap();
        let heads: BTreeMap<&str, [u8; 4]> = [
            ("eboot.bin", crate::source::magic::SELF_PS5),
            ("sce_sys/about/right.sprx", crate::source::magic::SELF_PS4),
            ("data/level.pak", *b"PAK1"),
        ]
        .into_iter()
        .collect();
        plan.mark_modules(|p| heads.get(p).is_some_and(|h| is_module_header(h)));
        let flags = |p: &str| {
            plan.files
                .iter()
                .find(|f| f.path == p)
                .unwrap()
                .inode_flags()
        };
        assert_eq!(flags("eboot.bin"), 0x50);
        assert_eq!(flags("sce_sys/about/right.sprx"), 0x0002_0050);
        assert_eq!(flags("data/level.pak"), 0x30);
        assert_eq!(flags(KEYSTONE), 0x0002_0030);
        assert!(!is_module_header(&[0x7F, b'E']));
    }

    /// `pfs-version.dat` is a marker, not app payload: the sample's three uroot files
    /// count as two at the header's `0xF0`.
    #[test]
    fn pfs_version_dat_is_not_app_payload() {
        let plan = build(&src(&[("eboot.bin", 10), ("pfs-version.dat", 10)])).unwrap();
        assert_eq!(plan.app_file_count, 1);
    }

    #[test]
    fn keystone_is_generated_when_absent() {
        let plan = build(&src(&[("eboot.bin", 100)])).unwrap();
        let keystone = plan.files.iter().find(|f| f.path == KEYSTONE).unwrap();
        assert!(keystone.generated);
        assert_eq!(keystone.size, KEYSTONE_LEN);
        assert_eq!(plan.files.len(), 2);
        assert_eq!(plan.afid_order.len(), 2);
        assert_eq!(plan.flt_apr.len(), 1); // eboot.bin only, keystone is sce_sys
    }

    #[test]
    fn inodes_follow_the_measured_order() {
        let plan = build(&src(&[
            ("eboot.bin", 10),
            ("sce_sys/param.json", 10),
            ("sce_sys/about/right.sprx", 10),
            ("data/a.bin", 10),
            ("data/b.bin", 10),
        ]))
        .unwrap();
        // 0..3 reserved, 4 uroot, then dirs pre-order (data, sce_sys, sce_sys/about).
        let dir_inodes: Vec<(String, u32)> = plan
            .dirs
            .iter()
            .map(|d| (d.path.clone(), d.inode))
            .collect();
        assert_eq!(
            dir_inodes,
            vec![
                (String::new(), 4),
                ("data".to_string(), 5),
                ("sce_sys".to_string(), 6),
                ("sce_sys/about".to_string(), 7),
            ]
        );
        // Files: directories post-order (deepest first, siblings ordinal), files ordinal
        // by name within each directory. A keystone is generated (the fixture has none).
        let file_inodes: Vec<(String, u32)> = plan
            .files
            .iter()
            .map(|f| (f.path.clone(), f.inode))
            .collect();
        assert_eq!(
            file_inodes,
            vec![
                ("data/a.bin".to_string(), 8),
                ("data/b.bin".to_string(), 9),
                ("sce_sys/about/right.sprx".to_string(), 10),
                ("sce_sys/keystone".to_string(), 11),
                ("sce_sys/param.json".to_string(), 12),
                ("eboot.bin".to_string(), 13),
            ]
        );
        assert_eq!(plan.first_file_inode, 8);
        // afids: Publishing Tools 2.79's order, `about/right.sprx` and the keystone
        // first, then every other file by path, folder by folder and ignoring case. The leading
        // value is the entry count, which this fixture's first file inode happens to equal.
        assert_eq!(plan.afid_to_ino, vec![8, 10, 11, 8, 9, 13, 12, -1, -1]);
    }

    /// Publishing Tools 2.79's afid order, read off It Takes Two and Uncharted: its own
    /// system files first, then by path folder by folder ignoring case; the chunk placeholders
    /// after the game's files, in chunk order; the empty files last, by path too.
    #[test]
    fn afids_follow_publishing_tools_order() {
        let plan = build_with(
            &src(&[
                ("eboot.bin", 100),
                ("big4r/bin.psarc", 100),
                ("big4r/bin/shaders/src/files.json", 100),
                ("sce_module/libc.prx", 100),
                ("sce_module/libSceFace.prx", 100),
                ("sce_sys/keystone", 96),
                ("sce_sys/pfs-version.dat", 10),
                ("sce_sys/about/right.sprx", 100),
                ("playgo-chunks/003.bin", 1 << 20),
                ("playgo-languages/02-en-US.bin", 1 << 20),
                ("zz/empty", 0),
                ("Aa/empty", 0),
            ]),
            true,
        )
        .unwrap();
        let order: Vec<&str> = plan
            .afid_order
            .iter()
            .map(|&fi| plan.files[fi].path.as_str())
            .collect();
        assert_eq!(
            order,
            [
                "sce_sys/about/right.sprx",
                "sce_sys/pfs-version.dat",
                "sce_sys/keystone",
                "big4r/bin/shaders/src/files.json",
                "big4r/bin.psarc",
                "eboot.bin",
                "sce_module/libc.prx",
                "sce_module/libSceFace.prx",
                "playgo-languages/02-en-US.bin",
                "playgo-chunks/003.bin",
                "Aa/empty",
                "zz/empty",
            ]
        );
    }

    /// Minecraft's `textures/ui` put an entry across 0x10000 (at 0xfff8, 40 bytes); the
    /// console reads each block on its own and failed mid-entry. The entry before a boundary
    /// takes up the slack instead, and every byte of the stream is still accounted for.
    #[test]
    fn no_dirent_crosses_a_block() {
        let names: Vec<String> = (0..4000)
            .map(|i| format!("texture_{i:05}_long.png"))
            .collect();
        let extents = dirent_extents(names.iter().map(String::as_str));
        let block = BLOCK as i32;
        let mut stretched = 0;
        for (k, &(at, size)) in extents.iter().enumerate() {
            assert_eq!(
                at / block,
                (at + size - 1) / block,
                "entry {k} at {at:#x} crosses"
            );
            assert!(size >= dirent_size(&names[k]));
            if size > dirent_size(&names[k]) {
                stretched += 1;
                assert_eq!((at + size) % block, 0, "a stretched entry ends its block");
            }
            if let Some(&(next, _)) = extents.get(k + 1) {
                assert_eq!(next, at + size, "entries are contiguous");
            }
        }
        assert!(stretched > 0, "the fixture must reach a boundary");
        let bytes = crate::inner::dirents_bytes(
            &names
                .iter()
                .map(|n| (n.clone(), 9u32, DIRENT_FILE))
                .collect::<Vec<_>>(),
        );
        let &(last_at, last_size) = extents.last().unwrap();
        assert_eq!(bytes.len() as i32, last_at + last_size);
    }

    #[test]
    fn dirent_offsets_are_eight_byte_packed() {
        assert_eq!(dirent_size("."), 24);
        assert_eq!(dirent_size(".."), 24);
        assert_eq!(dirent_size("eboot.bin"), 32);
    }
}

#[cfg(test)]
mod afid_tests {
    use super::*;
    use crate::source::SourceFile;

    /// The streaming writer files its per-file digests by afid, so every file must have
    /// exactly one, and the afid order must cover them all.
    #[test]
    fn every_file_gets_a_distinct_afid() {
        let files: Vec<SourceFile> = [
            "eboot.bin",
            "data/one.bin",
            "sce_sys/param.json",
            "sce_sys/icon0.png",
            "sce_sys/about/right.sprx",
        ]
        .iter()
        .map(|p| SourceFile {
            path: (*p).to_string(),
            size: 10,
        })
        .collect();
        let plan = build(&files).unwrap();
        assert_eq!(
            plan.afid_order.len(),
            plan.files.len(),
            "afid order covers {} of {} files",
            plan.afid_order.len(),
            plan.files.len()
        );
        for (afid, &fi) in plan.afid_order.iter().enumerate() {
            assert_eq!(
                plan.files[fi].afid as usize, afid,
                "{}",
                plan.files[fi].path
            );
        }
        let mut seen: Vec<u32> = plan.files.iter().map(|f| f.afid).collect();
        seen.sort_unstable();
        let count = seen.len();
        seen.dedup();
        assert_eq!(seen.len(), count, "two files share an afid: {seen:?}");
    }

    /// An empty source directory stays a directory: Minecraft ships an empty `data/shaders`,
    /// and PSVIETHOA's working package keeps it.
    #[test]
    fn empty_directories_are_kept() {
        let files: Vec<SourceFile> = ["data/a.bin", "eboot.bin"]
            .iter()
            .map(|p| SourceFile {
                path: (*p).to_string(),
                size: 10,
            })
            .collect();
        let plan = build_tree(&files, &["data/shaders".to_string()], false).unwrap();
        let shaders = plan
            .dirs
            .iter()
            .find(|d| d.path == "data/shaders")
            .expect("data/shaders planned");
        assert_eq!(shaders.nlink, 2);
        assert_eq!(shaders.dirents.len(), 2, "only . and ..");
        let data = plan.dirs.iter().find(|d| d.path == "data").unwrap();
        assert_eq!(data.nlink, 3);
        assert!(data
            .dirents
            .iter()
            .any(|(n, i, k)| n == "shaders" && *i == shaders.inode && *k == DIRENT_DIR));
        let hash = flt::hash_path("data/shaders");
        assert!(plan.flt_inode.iter().any(|(h, _)| *h == hash));
    }

    /// Two paths that differ only by letter case cannot both live in the image (one flat
    /// path table key, one case-insensitive directory): the plan refuses them, naming both.
    #[test]
    fn paths_that_differ_only_by_case_are_refused_together() {
        let tree = |paths: &[&str]| -> Vec<SourceFile> {
            paths
                .iter()
                .map(|p| SourceFile {
                    path: (*p).to_string(),
                    size: 10,
                })
                .collect()
        };
        let err = build_tree(&tree(&["eboot.bin", "x.bin", "X.BIN"]), &[], false)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("\"X.BIN\"") && err.contains("\"x.bin\""),
            "{err}"
        );
        // A folder spelt two ways by two files.
        let err = build_tree(
            &tree(&["Data/a.bin", "data/b.bin", "eboot.bin"]),
            &[],
            false,
        )
        .unwrap_err()
        .to_string();
        assert!(
            err.contains("\"Data\"") && err.contains("\"data\""),
            "{err}"
        );
        // An empty directory counts too; same-case repeats are fine.
        assert!(build_tree(&tree(&["data/a.bin"]), &["DATA/x".to_string()], false).is_err());
        build_tree(
            &tree(&["data/a.bin", "data/b.bin"]),
            &["data/x".to_string()],
            false,
        )
        .unwrap();
    }

    /// The afid table leads with its entry count. Many directories push the first file inode
    /// well past the file count, so the two cannot coincide here the way they do in a small tree.
    #[test]
    fn afid_table_leads_with_its_entry_count() {
        let mut paths: Vec<String> = (0..40).map(|i| format!("data/d{i:02}/f.bin")).collect();
        paths.push("eboot.bin".to_string());
        let files: Vec<SourceFile> = paths
            .into_iter()
            .map(|path| SourceFile { path, size: 10 })
            .collect();
        let plan = build(&files).unwrap();
        let entries = plan.afid_to_ino.len() - 1;
        assert_eq!(plan.afid_to_ino[0] as usize, entries);
        assert_eq!(entries, plan.afid_order.len() + 2);
        assert_ne!(plan.afid_to_ino[0] as u32, plan.first_file_inode);
    }
}
