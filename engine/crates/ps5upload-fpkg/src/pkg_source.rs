//! A debug `.pkg` as a source tree: the game's files read back out of a package, block by block.
//!
//! A package is three images deep, and each is read only where a file's bytes are:
//!
//! - the finalized-image header (`\x7FFIH`) and its container (`\x7FCNT`), read whole — the
//!   container is small and carries the per-block digests every outer block is checked against;
//! - the outer PFS, whose 64 KiB blocks are decrypted on demand (the native mode) or used as they
//!   are stored (the plaintext mode), the way [`crate::verify::verify_streaming`] reads them —
//!   never [`crate::outer::open`], which holds the whole image;
//! - the inner image, `pfs_image.dat`, through its layout descriptor `naps_pkg_layout.dat`. Two
//!   layouts come out of our own builder and both are read here: the block layout
//!   ([`crate::kraken_image`], the default, whose 256 KiB blocks are Kraken-compressed or stored
//!   raw) and the older flat one (`kraken: false`), where every file sits raw at its own 64 KiB
//!   boundary and the metadata region is stored or zlib-compressed ([`crate::inner::MetaCodec`]).
//!
//! The inner metadata region (superblock, inodes, directories) is bounded by the file count, so it
//! is expanded whole to list the tree and then dropped. File bytes are never held: a read decodes
//! the blocks it touches, and a small cache keeps a sequential read from decoding one twice. A
//! 100 GB package unpacks in a few tens of megabytes this way.
//!
//! The artwork the container carries in the image's place (`icon0.png`, `pic0.png`, … — see
//! [`crate::cnt_write::CONTAINER_ONLY`]) is put back under `sce_sys/` from the container, so the
//! tree is the game folder the package was built from, not just the image's share of it.
//!
//! Only packages made with the debug key open: a retail package, a native-mode one built with
//! another passcode and a layout this reader does not know are each refused with the reason in
//! plain words. A PS4 package is [`crate::ps4_pkg`]'s.
//!
//! A patch package (`\x7FLIH`, see [`crate::lih`]) is read as the package it patches, as PS5 Dump
//! Forge reads one (its `crates/ps5-dump-forge-fpkg/src/lib.rs` and `tree.rs`): it holds only the
//! outer blocks its update changed, so the tree lists the files it carries whole and leaves out
//! the rest, which need the base game. [`PkgSource::patch`] says what was left out.

use std::collections::HashSet;
use std::path::Path;

use crate::cnt::{self, Cnt};
use crate::crypto::{derive_ekpfs, derive_xts_keys, sha3};
use crate::inner::{inode_offset, inode_table_len, MetaCodec, INODE_LEN};
use crate::kraken_image::{self, DescribedBlock};
use crate::outer::{self, Dinode, OuterImage};
use crate::source::{is_junk, SourceFile, SourceTree};
use crate::xts::{Xts, SIGNED_SECTOR_FLAG};
use crate::{fih, le16, le32, le64, lih, plan, Error, PkgFile, ReadSeek, Result, BLOCK};

/// Why a package with blocks the debug passcode does not open is refused.
pub const RETAIL_MESSAGE: &str = "this package's files are encrypted with a key this app does not have: it is a retail package, or a fake package made with a passcode other than the default. Only packages made with the default debug passcode can be unpacked";

/// Decrypted outer blocks kept (64 KiB each).
const OUTER_CACHE: usize = 16;
/// Decoded Kraken blocks kept (up to 256 KiB each).
const KRAKEN_CACHE: usize = 4;
/// The most a metadata region may claim. Minecraft's 37,552 inodes take about 6 MiB; a bound
/// keeps a damaged descriptor from asking for an allocation the size of its lie.
const MAX_META_BYTES: u64 = 2 << 30;
/// Directory nesting this reader follows.
const MAX_DEPTH: u32 = 64;
/// Inodes an inner superblock may claim (the same bound [`crate::inner::read`] uses).
const MAX_INODES: u64 = 4_000_000;
/// Directory entries a walk reads in all. A sound package names each inode once, so this is the
/// inode bound; a crafted one whose directories point at each other's blocks stops here.
const MAX_ENTRIES: usize = MAX_INODES as usize;
/// Bytes of the paths a walk keeps, as the exFAT and UFS2 readers bound theirs.
const MAX_PATH_BYTES: usize = 256 << 20;
/// The most reserved for a read ahead of its bytes; the rest grows as blocks really decode.
const PREALLOC: u64 = 16 << 20;

const DIRENT_FILE: i32 = plan::DIRENT_FILE as i32;
const DIRENT_DIR: i32 = plan::DIRENT_DIR as i32;

fn bad(msg: impl Into<String>) -> Error {
    Error::Format(msg.into())
}

/// A small most-recently-used cache: the last entry is the newest.
struct Lru {
    cap: usize,
    items: Vec<(u64, Vec<u8>)>,
}

impl Lru {
    fn new(cap: usize) -> Self {
        Self {
            cap,
            items: Vec::with_capacity(cap),
        }
    }

    /// Moves `key` to the newest slot; true when it was there.
    fn touch(&mut self, key: u64) -> bool {
        match self.items.iter().position(|(k, _)| *k == key) {
            Some(at) => {
                let hit = self.items.remove(at);
                self.items.push(hit);
                true
            }
            None => false,
        }
    }

    fn insert(&mut self, key: u64, value: Vec<u8>) {
        if self.items.len() >= self.cap {
            self.items.remove(0);
        }
        self.items.push((key, value));
    }

    fn newest(&self) -> &[u8] {
        &self.items.last().expect("just inserted or touched").1
    }

    fn bytes(&self) -> usize {
        self.items.iter().map(|(_, v)| v.len()).sum()
    }
}

/// The outer PFS, read a block at a time and checked against the container's digests.
struct Outer {
    file: PkgFile,
    cnt: Cnt,
    pfs_offset: u64,
    count: u64,
    sb_index: u64,
    /// The native mode's keys; `None` for a plaintext package, whose blocks are stored as they are.
    xts: Option<Xts>,
    cache: Lru,
}

impl Outer {
    /// The digest `imagedigs` records for block `index`, in natural byte order.
    fn digest(&self, index: u64) -> Option<[u8; 32]> {
        let e = self.cnt.entry(cnt::ids::IMAGE_DIGESTS)?;
        let at = usize::try_from(index).ok()?.checked_mul(32)?;
        let mut d: [u8; 32] = self.cnt.payload(e).get(at..at + 32)?.try_into().ok()?;
        d.reverse();
        Some(d)
    }

    /// Block `index`'s plaintext, or `None` when no reading of it matches its digest.
    fn decode(&mut self, index: u64) -> Result<Option<Vec<u8>>> {
        if index >= self.count {
            return Err(bad(format!(
                "the package points at outer block {index}, past its {} blocks",
                self.count
            )));
        }
        let raw = self
            .file
            .read_at(self.pfs_offset + index * BLOCK, BLOCK as usize)?;
        let want = self
            .digest(index)
            .ok_or_else(|| bad("the package's block digest table is shorter than its image"))?;
        if index == self.sb_index {
            // The superblock is never transformed; its check is the header's game digest.
            return Ok(Some(raw));
        }
        let Some(xts) = &self.xts else {
            // A plaintext package transforms nothing: the block must be its own digest.
            return Ok((sha3(&raw) == want).then_some(raw));
        };
        // Data blocks (before the superblock) carry their own index as the sector; metadata
        // blocks set bit 47. The other sector is tried too, as `outer::open` does, so a block on
        // the wrong side of that rule still reads.
        let first = if index < self.sb_index {
            index
        } else {
            SIGNED_SECTOR_FLAG | index
        };
        for sector in [first, first ^ SIGNED_SECTOR_FLAG] {
            let mut pt = raw.clone();
            xts.decrypt(sector, &mut pt);
            if sha3(&pt) == want {
                return Ok(Some(pt));
            }
        }
        Ok(None)
    }

    /// Block `index`'s plaintext, through the cache.
    fn block(&mut self, index: u64) -> Result<&[u8]> {
        if !self.cache.touch(index) {
            let Some(plain) = self.decode(index)? else {
                return Err(bad(format!(
                    "outer block {index} of the package is damaged: it does not match the digest \
                     the package records for it"
                )));
            };
            self.cache.insert(index, plain);
        }
        Ok(self.cache.newest())
    }

    /// Every data block a dinode's file occupies, in file order: its direct slots, then its
    /// indirect tables level by level (slot 0's records point at data blocks, slot 1's at tables
    /// like slot 0's, and so on).
    fn file_blocks(&mut self, node: &Dinode) -> Result<Vec<u32>> {
        let need = node.size.div_ceil(BLOCK);
        if need > self.count {
            return Err(bad("a file in the outer image is larger than the image"));
        }
        let mut out = Vec::with_capacity(need as usize);
        // The tables this file has been through. A sound file reaches each once; a crafted one
        // whose tables name each other would otherwise be walked 1820 times per level.
        let mut seen = HashSet::new();
        for d in node
            .direct
            .iter()
            .take((need as usize).min(outer::DIRECT_SLOTS))
        {
            out.push(d.block);
        }
        for (level, table) in node.indirect.iter().enumerate() {
            if out.len() as u64 >= need || table.block == 0 {
                break;
            }
            walk_table(
                &mut |block| self.block(block).map(<[u8]>::to_vec),
                u64::from(table.block),
                level as u32,
                need,
                &mut seen,
                &mut out,
            )?;
        }
        if (out.len() as u64) < need {
            return Err(bad(
                "a file in the outer image has fewer blocks than its size needs",
            ));
        }
        Ok(out)
    }
}

/// One indirect table of a file, through `read`: its records name data blocks at level 0 and the
/// tables of the level below otherwise. `seen` holds the tables the file has been through.
fn walk_table(
    read: &mut dyn FnMut(u64) -> Result<Vec<u8>>,
    block: u64,
    level: u32,
    need: u64,
    seen: &mut HashSet<u64>,
    out: &mut Vec<u32>,
) -> Result<()> {
    if !seen.insert(block) {
        return Err(bad(format!(
            "a file in the outer image reaches its block table {block} twice; the package is damaged"
        )));
    }
    let table = read(block)?;
    for slot in 0..outer::PER_INDIRECT {
        if out.len() as u64 >= need {
            return Ok(());
        }
        let child = table
            .get(slot * 36 + 32..slot * 36 + 36)
            .map(|b| le32(b, 0))
            .ok_or_else(|| bad("a block table in the outer image is cut short"))?;
        if child == 0 {
            continue;
        }
        if level == 0 {
            out.push(child);
        } else {
            walk_table(read, u64::from(child), level - 1, need, seen, out)?;
        }
    }
    Ok(())
}

/// One file of the outer image (`pfs_image.dat` or `naps_pkg_layout.dat`), by its block list.
struct OuterFile {
    blocks: Vec<u32>,
    len: u64,
}

impl OuterFile {
    fn open(outer: &mut Outer, node: &Dinode) -> Result<Self> {
        Ok(Self {
            blocks: outer.file_blocks(node)?,
            len: node.size,
        })
    }

    /// Exactly `len` bytes at `at`.
    fn read(&self, outer: &mut Outer, at: u64, len: u64) -> Result<Vec<u8>> {
        let end = at
            .checked_add(len)
            .filter(|e| *e <= self.len)
            .ok_or_else(|| bad("a read runs past the end of the package's inner image"))?;
        let mut out = Vec::with_capacity(len as usize);
        let mut pos = at;
        while pos < end {
            let n = pos / BLOCK;
            let block = outer.block(u64::from(self.blocks[n as usize]))?;
            let from = (pos % BLOCK) as usize;
            let to = ((end - n * BLOCK).min(BLOCK)) as usize;
            out.extend_from_slice(&block[from..to]);
            pos = n * BLOCK + to as u64;
        }
        Ok(out)
    }
}

/// How the inner image's blocks map onto the mount.
enum Layout {
    /// The block layout: every 256 KiB of the mount is one described block, compressed or raw.
    Blocks {
        blocks: Vec<DescribedBlock>,
        cache: Lru,
        /// True when at least one block is Kraken-compressed (for [`SourceTree::describe`]).
        compressed: bool,
    },
    /// The flat layout: each file raw at its own on-disk offset; nothing to decode.
    Flat { codec: MetaCodec },
}

/// Where one file's bytes come from.
enum Location {
    /// The inner mount: its logical offset (the block layout reads by it) and its on-disk
    /// offset in `pfs_image.dat` (the flat layout reads by that).
    Image { logical: u64, on_disk: u64 },
    /// A container entry, by id — the artwork the image leaves to the container.
    Container(u32),
    /// A protected container entry (`nptitle.dat`, the `npbind.dat` files), decrypted at open:
    /// `held[n]`.
    Held(usize),
}

/// A debug package's game files.
pub struct PkgSource {
    label: String,
    outer: Outer,
    image: OuterFile,
    layout: Layout,
    files: Vec<SourceFile>,
    locations: Vec<Location>,
    empty_dirs: Vec<String>,
    content_id: String,
    /// Set for a patch package: what it holds and what it leaves to the base game.
    patch: Option<PatchInfo>,
    /// The decrypted protected container entries [`Location::Held`] points into (a few KiB).
    held: Vec<Vec<u8>>,
    /// Protected container entries left out, each with why.
    left_out: Vec<String>,
}

/// What a patch package holds of the package it patches.
#[derive(Debug, Clone, Default)]
pub struct PatchInfo {
    /// Outer blocks the patch carries, of `outer_blocks` in the patched package.
    pub carried_blocks: u64,
    pub outer_blocks: u64,
    /// Files left out because some of their blocks are the base game's. Sorted.
    pub partial: Vec<String>,
    /// Folders and files left out because the patch does not hold their entry in the file
    /// table: the base game lists them. Sorted.
    pub in_base: Vec<String>,
}

/// The package in `reader`: itself, or, for a patch package, the package it patches as far as
/// the patch holds it, with which of its blocks those are.
fn package_bytes(
    mut reader: Box<dyn ReadSeek>,
    len: u64,
) -> Result<(PkgFile, Option<lih::Carried>)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut magic = [0u8; 4];
    if len >= 4 {
        reader.seek(SeekFrom::Start(0))?;
        reader.read_exact(&mut magic)?;
    }
    if !lih::is_lih(&magic) {
        return Ok((PkgFile::from_reader(reader, len), None));
    }
    let (view, carried) = lih::View::open(reader, len)?;
    let len = view.len();
    Ok((PkgFile::from_reader(Box::new(view), len), Some(carried)))
}

/// ` (a, b, … and N more)` for a list's first ten; empty for none.
fn first_ten(items: &[String]) -> String {
    match items.len() {
        0 => String::new(),
        n if n <= 10 => format!(" ({})", items.join(", ")),
        n => format!(
            " ({} and {} more)",
            items
                .iter()
                .take(10)
                .cloned()
                .collect::<Vec<_>>()
                .join(", "),
            n - 10
        ),
    }
}

/// The layout descriptor (`naps_pkg_layout.dat`) of the package at `path`, read through the
/// outer image block by block: a package of any size, without holding its image.
pub fn layout_descriptor(path: &Path, passcode: &str) -> Result<Vec<u8>> {
    let file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    let (reader, _) = package_bytes(Box::new(file), len)?;
    PkgSource::open_outer(reader, passcode).map(|(_, _, naps, _)| naps)
}

/// The game files of the package at `path`, opened with `passcode` (the debug default is
/// [`crate::crypto::DEFAULT_PASSCODE`]).
pub fn open(path: &Path, passcode: &str) -> Result<PkgSource> {
    let file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    PkgSource::from_reader(
        Box::new(file),
        len,
        passcode,
        format!("package {}", path.display()),
    )
}

/// The container entries a game folder or image needs under `sce_sys`: the artwork the
/// installer extracts from the container (`PRESENTATION`) and the files a third-party
/// package keeps only there (`param.json`, the trophy and UDS data). The PlayGo tables and
/// the debug license are package-level metadata, not game files: the folder and image
/// builders make their own. [`PkgSource::restore_container_files`] adds `PROTECTED` too,
/// decrypting those.
fn restorable_container_entries() -> Vec<(u32, &'static str)> {
    let mut wanted: Vec<(u32, &'static str)> = vec![
        (cnt::ids::ICON0_PNG, "sce_sys/icon0.png"),
        (cnt::ids::ICON0_DDS, "sce_sys/icon0.dds"),
        (cnt::ids::PARAM_JSON, "sce_sys/param.json"),
    ];
    for (id, path, _) in crate::cnt_write::presentation() {
        wanted.push((id, path));
    }
    wanted
}

impl PkgSource {
    /// A package in any seekable bytes of known length; `label` names it in errors and logs.
    pub fn from_reader(
        reader: Box<dyn ReadSeek>,
        len: u64,
        passcode: &str,
        label: String,
    ) -> Result<Self> {
        package_bytes(reader, len)
            .and_then(|(file, carried)| Self::open_inner(file, carried, passcode, &label))
            .map_err(|e| match e {
                // The blocks an open cannot do without: the outer image's own tables, the
                // layout descriptor, the inner superblock.
                e if lih::in_base(&e) => Error::Format(format!(
                    "{label}: this patch package does not hold the blocks that list its files \
                     ({e}), so nothing can be read from it without the base game"
                )),
                Error::Format(msg) => Error::Format(format!("{label}: {msg}")),
                other => other,
            })
    }

    /// The outer image opened down to its two files: the inner image and the layout descriptor
    /// (read whole; it is bounded by [`MAX_META_BYTES`]).
    fn open_outer(
        mut file: PkgFile,
        passcode: &str,
    ) -> Result<(Outer, OuterFile, Vec<u8>, String)> {
        let truncated = |what: &str| {
            bad(format!(
                "the package is incomplete (it is cut short {what}); copy or download it again"
            ))
        };
        let len = file.len();
        if len < 4 {
            return Err(bad("not a package: the file is nearly empty"));
        }
        let magic = file.read_at(0, 4)?;
        if magic == [0x7F, b'C', b'N', b'T'] {
            return Err(bad(
                "this is a PS4 package, which cannot be unpacked here; only PS5 packages made with the debug key can",
            ));
        }
        if magic != [0x7F, b'F', b'I', b'H'] {
            return Err(bad("not a PS5 package (no \\x7FFIH header)"));
        }
        if len < BLOCK {
            return Err(truncated("inside its header"));
        }
        let head = file.read_at(0, BLOCK as usize)?;
        let fih = fih::parse(&head)?;
        if !fih.is_debug() {
            return Err(bad(RETAIL_MESSAGE));
        }
        if !fih.pfs_size.is_multiple_of(BLOCK) || fih.pfs_size == 0 {
            return Err(bad(
                "the package's image is not a whole number of blocks, a layout this reader does not know",
            ));
        }
        if len < fih.pfs_offset + fih.pfs_size || len < fih.cnt_offset.saturating_add(0x1000) {
            return Err(truncated("before the end of its image"));
        }
        let cnt = cnt::read(&mut file, fih.cnt_offset).map_err(|e| match e {
            Error::Format(msg) if msg.contains("past end") => {
                truncated("inside its metadata container")
            }
            other => other,
        })?;
        let content_id = cnt.content_id.clone();
        let count = fih.pfs_size / BLOCK;
        match cnt.entry(cnt::ids::IMAGE_DIGESTS) {
            Some(e) if u64::from(e.size) == count * 32 => {}
            _ => {
                return Err(bad(
                    "the package has no block digest table for its image, a layout this reader does not know",
                ))
            }
        }

        // The superblock is where the header says, and its plaintext is the header's game digest.
        let sb_absolute = le64(&head, 0x20);
        let sb_index = sb_absolute.saturating_sub(BLOCK) / BLOCK;
        if sb_absolute < BLOCK || sb_index >= count {
            return Err(bad("the header's superblock offset is outside the image"));
        }
        let sb_block = file.read_at(fih.pfs_offset + sb_index * BLOCK, BLOCK as usize)?;
        if sha3(&sb_block) != fih.game_digest {
            return Err(bad(
                "the package's superblock does not match its header; the package is damaged",
            ));
        }
        let superblock = outer::parse_superblock(sb_index, &sb_block)?;
        let xts = (superblock.mode == crate::ImageMode::Native).then(|| {
            Xts::new(&derive_xts_keys(
                &derive_ekpfs(&cnt.content_id, passcode),
                &superblock.seed,
            ))
        });
        let native = xts.is_some();
        let mut outer = Outer {
            file,
            cnt,
            pfs_offset: fih.pfs_offset,
            count,
            sb_index,
            xts,
            cache: Lru::new(OUTER_CACHE),
        };

        // The inode table is the first block the passcode has to open. A native package whose
        // table does not decrypt to its digest was made with keys we do not have.
        let table_index = u64::from(superblock.inode_table_block);
        let table = match outer.decode(table_index)? {
            Some(t) if sha3(&t) == superblock.inode_table_digest => t,
            _ if native => return Err(bad(RETAIL_MESSAGE)),
            _ => return Err(bad(
                "the package's outer inode table does not match its digest; the package is damaged",
            )),
        };
        let nodes = outer::parse_dinodes(&table, superblock.dinode_count);
        let uroot = nodes
            .get(2)
            .ok_or_else(|| bad("the package's outer image has no root directory"))?;
        let uroot_bytes = outer.block(u64::from(uroot.direct[0].block))?.to_vec();
        let entries = OuterImage::parse_dirents(&uroot_bytes, uroot.size);
        let node_of = |name: &str| {
            entries
                .iter()
                .find(|d| d.name == name)
                .and_then(|d| nodes.get(d.ino as usize))
                .ok_or_else(|| {
                    bad(format!(
                        "the package's outer image has no {name}, a layout this reader does not know"
                    ))
                })
        };
        let image = OuterFile::open(&mut outer, node_of("pfs_image.dat")?)?;
        let naps_file = OuterFile::open(&mut outer, node_of("naps_pkg_layout.dat")?)?;
        // The descriptor is the console's own map of the image, bounded by the block count.
        if naps_file.len > MAX_META_BYTES {
            return Err(bad("the package's layout descriptor is impossibly large"));
        }
        let naps = naps_file.read(&mut outer, 0, naps_file.len)?;
        Ok((outer, image, naps, content_id))
    }

    fn open_inner(
        file: PkgFile,
        carried: Option<lih::Carried>,
        passcode: &str,
        label: &str,
    ) -> Result<Self> {
        let (outer, image, naps, content_id) = Self::open_outer(file, passcode)?;

        let mut me = Self {
            label: label.to_string(),
            outer,
            image,
            layout: Layout::Flat {
                codec: MetaCodec::Stored,
            },
            files: Vec::new(),
            locations: Vec::new(),
            empty_dirs: Vec::new(),
            content_id,
            patch: None,
            held: Vec::new(),
            left_out: Vec::new(),
        };
        let (meta_base, meta, fidx) = me.read_layout(&naps, carried.is_some())?;
        me.walk_metadata(meta_base, &meta, &fidx, carried.as_ref())?;
        me.restore_container_files(passcode);
        Ok(me)
    }

    /// Decide the layout from the descriptor and expand the metadata region. Returns the
    /// metadata base, the region and the descriptor's file starts (afid order). A `patch`'s
    /// region has holes where the base game holds the metadata.
    fn read_layout(&mut self, naps: &[u8], patch: bool) -> Result<(u64, Region, Vec<u64>)> {
        // The block layout first: its walk checks every record against the next one's key, so a
        // flat descriptor does not pass for one.
        let block_err = match kraken_image::describe(naps) {
            Ok(blocks) => return self.block_layout(naps, blocks, patch),
            Err(e) => e,
        };
        let layout = match crate::naps::parse(naps) {
            Ok(l) => l,
            Err(flat_err) => {
                return Err(bad(format!(
                    "the package's inner image uses a layout this reader does not know \
                     (not the block layout: {block_err}; not the flat layout: {flat_err})"
                )))
            }
        };
        let n = layout.fidx.len();
        if n < 3 {
            return Err(bad(
                "the package's layout descriptor has no metadata base, a layout this reader does not know",
            ));
        }
        let meta_base = layout.fidx[n - 2].0;
        let mount = layout.mount_size();
        let codec = MetaCodec::from_compression_type(layout.compression_type)
            .map_err(|e| bad(format!("a layout this reader does not know: {e}")))?;
        let region = mount
            .checked_sub(meta_base)
            .filter(|r| *r > 0 && *r <= MAX_META_BYTES)
            .ok_or_else(|| {
                bad("the package's layout descriptor has an impossible metadata region")
            })?;
        self.layout = Layout::Flat { codec };
        let meta = match codec {
            MetaCodec::Stored => {
                if self.image.len != mount {
                    return Err(bad(format!(
                        "the package's inner image is {:#x} bytes where its stored layout needs \
                         {mount:#x}, a layout this reader does not know",
                        self.image.len
                    )));
                }
                self.region(meta_base, region, patch)?
            }
            // One compressed stream: a patch that lacks any block of it has none of it, and
            // the open says the patch does not hold the blocks that list its files.
            MetaCodec::Zlib => {
                let tail_len = self
                    .image
                    .len
                    .checked_sub(meta_base)
                    .filter(|t| *t <= MAX_META_BYTES)
                    .ok_or_else(|| bad("the package's inner image ends before its metadata"))?;
                let tail = self.image.read(&mut self.outer, meta_base, tail_len)?;
                let plain = crate::pfsc::parse(&tail)?.decompress_capped(region)?;
                if plain.len() as u64 != region {
                    return Err(bad(
                        "the package's metadata region does not expand to the size its layout gives",
                    ));
                }
                Region::whole(meta_base, plain)
            }
        };
        let starts = layout.fidx[..n - 3].iter().map(|(o, _)| *o).collect();
        Ok((meta_base, meta, starts))
    }

    /// The block layout: the descriptor's own boundary table gives the metadata base, and the
    /// region is decoded from the blocks that tile it.
    fn block_layout(
        &mut self,
        naps: &[u8],
        blocks: Vec<DescribedBlock>,
        patch: bool,
    ) -> Result<(u64, Region, Vec<u64>)> {
        let bounds = block_bounds(naps)?;
        let n = bounds.len();
        if n < 3 {
            return Err(bad(
                "the package's layout descriptor has no metadata base, a layout this reader does not know",
            ));
        }
        let (meta_base, mount) = (bounds[n - 2], bounds[n - 1]);
        let region = mount
            .checked_sub(meta_base)
            .filter(|r| *r > 0 && *r <= MAX_META_BYTES)
            .ok_or_else(|| {
                bad("the package's layout descriptor has an impossible metadata region")
            })?;
        if let Some(b) = blocks
            .iter()
            .find(|b| b.stored_at.saturating_add(b.stored_len) > self.image.len)
        {
            return Err(bad(format!(
                "the block at {:#x} is stored past the end of the package's inner image",
                b.logical
            )));
        }
        // Entropy-only halves (stored shorter, no LZ flag) are compressed too.
        let compressed = blocks
            .iter()
            .any(|b| b.even_lz || b.odd_lz || b.stored_len < b.len);
        self.layout = Layout::Blocks {
            blocks,
            cache: Lru::new(KRAKEN_CACHE),
            compressed,
        };
        let meta = self.region(meta_base, region, patch)?;
        Ok((meta_base, meta, bounds[..n - 3].to_vec()))
    }

    /// `len` bytes of the stored mount at `at`: through the blocks of the block layout, or
    /// straight from the image of the flat one (which is its own mount from the metadata base).
    fn stored_range(&mut self, at: u64, len: u64) -> Result<Vec<u8>> {
        match self.layout {
            Layout::Blocks { .. } => self.mount_range(at, len),
            Layout::Flat { .. } => self.image.read(&mut self.outer, at, len),
        }
    }

    /// The metadata region, `len` bytes at `base`. A whole package's is read in one piece. A
    /// `patch`'s is read a block at a time (a block of the layout, or 64 KiB of a flat image),
    /// and a block the patch does not carry is left as a hole, never filled in: what is held
    /// follows the bytes really read.
    fn region(&mut self, base: u64, len: u64, patch: bool) -> Result<Region> {
        if !patch {
            return Ok(Region::whole(base, self.stored_range(base, len)?));
        }
        let end = base.checked_add(len).ok_or_else(|| {
            bad("the package's layout descriptor has an impossible metadata region")
        })?;
        let mut segments: Vec<(u64, Vec<u8>)> = Vec::new();
        // Whether the last segment ends at `pos`, so the next piece continues it.
        let mut joined = false;
        let mut pos = base;
        while pos < end {
            let piece_end = match &self.layout {
                Layout::Blocks { blocks, .. } => {
                    let i = blocks.partition_point(|b| b.logical + b.len <= pos);
                    blocks
                        .get(i)
                        .filter(|b| b.logical <= pos)
                        // No block here: read to the end, which reports it.
                        .map_or(end, |b| b.logical + b.len)
                }
                Layout::Flat { .. } => (pos / BLOCK + 1).saturating_mul(BLOCK),
            }
            .min(end);
            match self.stored_range(pos, piece_end - pos) {
                Ok(bytes) => {
                    match segments.last_mut() {
                        Some((_, last)) if joined => last.extend_from_slice(&bytes),
                        _ => segments.push((pos, bytes)),
                    }
                    joined = true;
                }
                Err(e) if lih::in_base(&e) => joined = false,
                Err(e) => return Err(e),
            }
            pos = piece_end;
        }
        Ok(Region {
            base,
            end,
            segments,
        })
    }

    /// Whether a patch carries every outer block behind the `size` bytes of the file at `loc`.
    fn carried(&self, loc: &Location, size: u64, carried: &lih::Carried) -> bool {
        // Bytes `from..to` of the stored inner image.
        let image_has = |from: u64, to: u64| {
            (from / BLOCK..to.div_ceil(BLOCK)).all(|n| {
                usize::try_from(n)
                    .ok()
                    .and_then(|n| self.image.blocks.get(n))
                    .is_some_and(|block| carried.has(u64::from(*block)))
            })
        };
        match (loc, &self.layout) {
            (Location::Image { logical, .. }, Layout::Blocks { blocks, .. }) => {
                let end = logical.saturating_add(size);
                let first = blocks.partition_point(|b| b.logical + b.len <= *logical);
                blocks
                    .get(first..)
                    .unwrap_or_default()
                    .iter()
                    .take_while(|b| b.logical < end)
                    .all(|b| {
                        b.stored_len == 0
                            || image_has(b.stored_at, b.stored_at.saturating_add(b.stored_len))
                    })
            }
            (Location::Image { on_disk, .. }, Layout::Flat { .. }) => {
                size == 0 || image_has(*on_disk, on_disk.saturating_add(size))
            }
            // The container is carried whole.
            (Location::Container(_) | Location::Held(_), _) => true,
        }
    }

    /// `len` bytes of the mount at `at`, through the block layout.
    fn mount_range(&mut self, at: u64, len: u64) -> Result<Vec<u8>> {
        let Layout::Blocks { blocks, cache, .. } = &mut self.layout else {
            return Err(bad("the flat layout is read by file, not by mount offset"));
        };
        let end = at.saturating_add(len);
        // `len` is a file's own claim; what is reserved for it is not.
        let mut out = Vec::with_capacity(len.min(PREALLOC) as usize);
        let mut i = blocks.partition_point(|b| b.logical + b.len <= at);
        let mut pos = at;
        while pos < end {
            let b = blocks
                .get(i)
                .filter(|b| b.logical <= pos)
                .ok_or_else(|| bad(format!("no block of the package covers {pos:#x}")))?;
            if !cache.touch(b.logical) {
                let stored = self
                    .image
                    .read(&mut self.outer, b.stored_at, b.stored_len)?;
                let local = DescribedBlock {
                    stored_at: 0,
                    ..b.clone()
                };
                let plain = kraken_image::decode_described(&stored, &local).map_err(|e| {
                    bad(format!(
                        "the block at {:#x} does not decode ({e}; {:#x} bytes stored as \
                         {:#x} + {:#x}, flags {:#04x}); the package is damaged or compressed \
                         in a way this reader does not know",
                        b.logical,
                        b.len,
                        b.even_len,
                        b.stored_len.saturating_sub(b.even_len),
                        b.mode_bits
                    ))
                })?;
                cache.insert(b.logical, plain);
            }
            let plain = cache.newest();
            let from = (pos - b.logical) as usize;
            let to = ((end - b.logical).min(b.len)) as usize;
            out.extend_from_slice(&plain[from..to]);
            pos = b.logical + to as u64;
            i += 1;
        }
        Ok(out)
    }

    /// Walk the inner file system from `uroot`, the way the console does, collecting every file
    /// and every directory with nothing in it.
    ///
    /// For a patch (`carried` given) the entries whose metadata only the base game holds are
    /// left out, and so is every file the patch does not carry whole.
    fn walk_metadata(
        &mut self,
        meta_base: u64,
        region: &Region,
        starts: &[u64],
        carried: Option<&lih::Carried>,
    ) -> Result<()> {
        let sb = region.at(meta_base, 0x400)?;
        if le64(sb, 0) != 2 || le64(sb, 8) != 20_130_315 {
            return Err(bad(
                "the package's inner superblock is not one this reader knows",
            ));
        }
        let inode_count = le64(sb, 0x30);
        if u64::from(le32(sb, 0x20)) != BLOCK || inode_count == 0 || inode_count > MAX_INODES {
            return Err(bad(format!(
                "the package's inner superblock is implausible ({inode_count} inodes, block size {:#x})",
                le32(sb, 0x20)
            )));
        }
        // The inode table's absolute block, which every package we build records; the block after
        // the superblock is where it sits when the field is empty.
        let table_at = match le64(sb, 0xD8) {
            0 => meta_base + BLOCK,
            block => block * BLOCK,
        };
        region.holds(table_at, inode_table_len(inode_count as usize))?;
        let walk = Walk {
            region,
            table_at,
            count: inode_count as usize,
            patch: carried.is_some(),
        };
        let mut found: Vec<Found> = Vec::new();
        let mut empty = Vec::new();
        let mut budget = Budget::default();
        walk.dir(
            plan::FIRST_DIR_INODE as usize,
            "",
            0,
            &mut budget,
            &mut found,
            &mut empty,
        )?;
        // A patch may hold none of the file table: what its container carries is still read.
        if found.is_empty() && carried.is_none() {
            return Err(bad("the package holds no files"));
        }

        // Where each file's bytes sit in the stored image.
        let on_disk: Vec<u64> = match &self.layout {
            // The block layout stores the mount itself, block by block.
            Layout::Blocks { .. } => found.iter().map(|f| f.logical).collect(),
            // The flat layout gives each file a 64 KiB boundary of its own, in afid order — the
            // planner's rule (`plan::FILE_ALIGN`). The descriptor's boundary table carries each
            // afid's logical start, which is how this is checked to be that layout.
            Layout::Flat { .. } => {
                // Every file's place follows from the sizes of the files before it, so a
                // patch that lacks part of the file table places none of them.
                if !budget.in_base.is_empty() {
                    return Err(lih::in_base_error("part of the file table"));
                }
                let mut by_afid: Vec<usize> = (0..found.len()).collect();
                by_afid.sort_by_key(|&i| found[i].afid);
                let dense = by_afid
                    .iter()
                    .enumerate()
                    .all(|(k, &i)| found[i].afid == k as i64);
                let agrees = starts.len() == found.len()
                    && by_afid
                        .iter()
                        .zip(starts)
                        .all(|(&i, &s)| found[i].logical == s);
                if !dense || !agrees {
                    return Err(bad(
                        "the package's file table does not match its layout descriptor, a layout \
                         this reader does not know",
                    ));
                }
                let mut at = vec![0u64; found.len()];
                let mut cursor = 0u64;
                for &i in &by_afid {
                    at[i] = cursor;
                    cursor = (cursor + found[i].size).next_multiple_of(plan::FILE_ALIGN);
                }
                at
            }
        };
        for (f, &disk) in found.iter().zip(&on_disk) {
            let fits = match &self.layout {
                Layout::Blocks { .. } => f
                    .logical
                    .checked_add(f.size)
                    .is_some_and(|e| e <= meta_base),
                Layout::Flat { .. } => disk.checked_add(f.size).is_some_and(|e| e <= meta_base),
            };
            if !fits {
                return Err(bad(format!(
                    "{} runs past the package's data region; the package is damaged",
                    f.path
                )));
            }
        }

        let mut paired: Vec<(SourceFile, Location)> = found
            .into_iter()
            .zip(on_disk)
            .map(|(f, disk)| {
                (
                    SourceFile {
                        path: f.path,
                        size: f.size,
                    },
                    Location::Image {
                        logical: f.logical,
                        on_disk: disk,
                    },
                )
            })
            .collect();
        paired.sort_by(|a, b| a.0.path.cmp(&b.0.path));
        if let Some(carried) = carried {
            // A patch lists only the files it carries whole: the rest read the base game's
            // blocks.
            let mut partial = Vec::new();
            paired.retain(|(f, loc)| {
                let whole = self.carried(loc, f.size, carried);
                if !whole {
                    partial.push(f.path.clone());
                }
                whole
            });
            let mut in_base = std::mem::take(&mut budget.in_base);
            in_base.sort();
            self.patch = Some(PatchInfo {
                carried_blocks: carried.count,
                outer_blocks: carried.outer_blocks(),
                partial,
                in_base,
            });
        }
        for (f, loc) in paired {
            // Map every afid before filtering: ignored files still occupy space in a flat
            // package. The visible tree follows the folder and image readers' junk rules.
            if f.path.split('/').any(is_junk) {
                continue;
            }
            self.files.push(f);
            self.locations.push(loc);
        }
        empty.sort();
        self.empty_dirs = empty;
        Ok(())
    }

    /// The game-facing files a package keeps only in its container, put back where a game
    /// folder or image needs them: `param.json`, the trophy and UDS data, the artwork, and
    /// `nptitle.dat` / the `npbind.dat` files (protected, so decrypted here, as PS5 Dump
    /// Forge does in its `lib.rs` `place_entry`).
    /// Only what the image lacks: a package that kept its own copy wins. A protected entry
    /// that can't be decrypted is left out and [`SourceTree::notes`] says why.
    fn restore_container_files(&mut self, passcode: &str) {
        let mut wanted = restorable_container_entries();
        for (id, path, _, _) in crate::cnt_write::PROTECTED {
            wanted.push((id, path));
        }
        let mut added = false;
        for (id, path) in wanted {
            let Some(e) = self.outer.cnt.entry(id).copied() else {
                continue;
            };
            if e.size == 0 || self.files.iter().any(|f| f.path == path) {
                continue;
            }
            // A file of the image where the entry needs a folder (`sce_sys` itself a file).
            if path
                .match_indices('/')
                .any(|(at, _)| self.files.iter().any(|f| f.path == path[..at]))
            {
                continue;
            }
            let location = if crate::protected::is_protected(&e) {
                match crate::protected::plaintext(&self.outer.cnt, &e, passcode) {
                    Ok(bytes) => {
                        self.held.push(bytes);
                        Location::Held(self.held.len() - 1)
                    }
                    Err(why) => {
                        self.left_out.push(format!(
                            "{path} was left out: the package keeps it encrypted, and {why}"
                        ));
                        continue;
                    }
                }
            } else {
                Location::Container(id)
            };
            self.files.push(SourceFile {
                path: path.to_string(),
                size: u64::from(e.size),
            });
            self.locations.push(location);
            added = true;
        }
        if added {
            let mut paired: Vec<(SourceFile, Location)> = std::mem::take(&mut self.files)
                .into_iter()
                .zip(std::mem::take(&mut self.locations))
                .collect();
            paired.sort_by(|a, b| a.0.path.cmp(&b.0.path));
            for (f, loc) in paired {
                self.files.push(f);
                self.locations.push(loc);
            }
            // A restored file fills a directory the image had left empty.
            let files = &self.files;
            self.empty_dirs.retain(|d| {
                let prefix = format!("{d}/");
                !files.iter().any(|f| f.path.starts_with(&prefix))
            });
        }
    }

    /// The content id the package's container declares.
    pub fn content_id(&self) -> &str {
        &self.content_id
    }

    /// For a patch package (`\x7FLIH`): what it holds and what it leaves to the base game.
    /// `None` for a whole package.
    pub fn patch(&self) -> Option<&PatchInfo> {
        self.patch.as_ref()
    }

    /// Bytes this reader holds for blocks it has read: both caches. Bounded by their sizes,
    /// whatever the package's — which is what lets a 100 GB package stream.
    pub fn cached_bytes(&self) -> usize {
        let blocks = match &self.layout {
            Layout::Blocks { cache, .. } => cache.bytes(),
            Layout::Flat { .. } => 0,
        };
        self.outer.cache.bytes() + blocks
    }

    fn at(&self, path: &str) -> Result<usize> {
        self.files
            .binary_search_by(|f| f.path.as_str().cmp(path))
            .map_err(|_| bad(format!("{}: {path} is not in this package", self.label)))
    }

    fn range(&mut self, i: usize, offset: u64, len: u64) -> Result<Vec<u8>> {
        let size = self.files[i].size;
        let start = offset.min(size);
        let end = start.saturating_add(len).min(size);
        if start == end {
            return Ok(Vec::new());
        }
        match self.locations[i] {
            Location::Container(id) => {
                let e = self
                    .outer
                    .cnt
                    .entry(id)
                    .ok_or_else(|| bad("a container entry went missing"))?;
                Ok(self.outer.cnt.payload(e)[start as usize..end as usize].to_vec())
            }
            // `size` is the plaintext's length, so the range is inside it.
            Location::Held(h) => self
                .held
                .get(h)
                .and_then(|b| b.get(start as usize..end as usize))
                .map(<[u8]>::to_vec)
                .ok_or_else(|| bad("a decrypted container entry went missing")),
            Location::Image { logical, on_disk } => match self.layout {
                Layout::Blocks { .. } => self.mount_range(logical + start, end - start),
                Layout::Flat { .. } => {
                    self.image
                        .read(&mut self.outer, on_disk + start, end - start)
                }
            },
        }
    }
}

/// What a package whose blocks are stored shuffled is told.
pub const SHUFFLED_MESSAGE: &str =
    "this package stores its data in a shuffled byte order, which this reader does not read yet";

/// The block layout's boundary table: each file's logical start in afid order, then the data
/// end, the metadata base and the mount size. Laid out as [`kraken_image::describe`] reads it:
/// the outer-block digests (8 B each), then the shuffle-pattern table (header bits 28..31, 8 B a
/// pattern), then the table. Reading it from straight after the digests took a shuffle table for
/// boundaries, and the metadata from the wrong place.
///
/// A table that names any pattern but the identity (all zeros) is refused: the per-block shuffle
/// is undone by [`kraken_image::decode_described`], but no package with one has been read back
/// here (the builder writes none, and there is no sample), so such a package is refused in words
/// rather than read as bytes no one has checked.
fn block_bounds(blob: &[u8]) -> Result<Vec<u64>> {
    if blob.len() < 16 {
        return Err(bad("the package's layout descriptor is too short"));
    }
    let (w0, w1) = (le64(blob, 0), le64(blob, 8));
    let files = (w0 & 0xFF_FFFF) as usize + 1;
    let outer = (w1 & 0xFF_FFFF) as usize;
    let shuffles = ((w0 >> 28) & 0xF) as usize;
    let patterns = blob
        .get(16 + outer * 8..16 + (outer + shuffles) * 8)
        .ok_or_else(|| bad("the package's layout descriptor ends inside its shuffle table"))?;
    if patterns.iter().any(|&b| b != 0) {
        return Err(bad(SHUFFLED_MESSAGE));
    }
    let at = 16 + (outer + shuffles) * 8;
    let table = blob
        .get(at..at + files * 6)
        .ok_or_else(|| bad("the package's layout descriptor ends inside its file table"))?;
    Ok(table
        .chunks(6)
        .map(|r| u64::from_le_bytes([r[0], r[1], r[2], r[3], r[4], 0, 0, 0]))
        .collect())
}

/// The metadata region, addressed by absolute mount offset. A whole package's is one segment;
/// a patch's has a hole wherever the base game holds the metadata.
struct Region {
    base: u64,
    end: u64,
    /// `(start, bytes)`, in order, apart from one another.
    segments: Vec<(u64, Vec<u8>)>,
}

impl Region {
    fn whole(base: u64, bytes: Vec<u8>) -> Self {
        Self {
            base,
            end: base.saturating_add(bytes.len() as u64),
            segments: vec![(base, bytes)],
        }
    }

    /// `offset..offset + len` lies inside the region (in a segment or a hole).
    fn holds(&self, offset: u64, len: u64) -> Result<()> {
        match offset.checked_add(len) {
            Some(end) if offset >= self.base && end <= self.end => Ok(()),
            _ => Err(bad(format!(
                "the package's metadata points at {offset:#x}, outside its metadata region"
            ))),
        }
    }

    /// The bytes at `offset`. In a patch's hole this is an error [`lih::in_base`] recognises.
    fn at(&self, offset: u64, len: u64) -> Result<&[u8]> {
        self.holds(offset, len)?;
        // The segment that starts at or before `offset`.
        let i = self.segments.partition_point(|(start, _)| *start <= offset);
        i.checked_sub(1)
            .and_then(|i| self.segments.get(i))
            .and_then(|(start, bytes)| {
                let o = usize::try_from(offset - start).ok()?;
                bytes.get(o..o.checked_add(usize::try_from(len).ok()?)?)
            })
            .ok_or_else(|| lih::in_base_error(format!("the file table at {offset:#x}")))
    }
}

/// A file the walk found.
struct Found {
    path: String,
    size: u64,
    logical: u64,
    afid: i64,
}

struct Walk<'a> {
    region: &'a Region,
    /// Where the inode table starts in the region.
    table_at: u64,
    count: usize,
    /// A patch package: metadata only the base game holds is skipped, not an error.
    patch: bool,
}

/// One inner inode's fields: mode, size, logical offset, afid.
struct InnerInode {
    mode: u16,
    size: u64,
    offset: u64,
    afid: i32,
}

/// What a walk has been through, so a crafted package cannot make it go round or grow without
/// end: the inner image is the file's own claim from the first byte.
#[derive(Default)]
struct Budget {
    /// Directory inodes already walked.
    inodes: HashSet<usize>,
    /// Directory blocks already walked, by offset: two inodes naming one block is the same loop
    /// with a different inode number on it.
    blocks: HashSet<u64>,
    /// Entries read so far, every directory's, against [`MAX_ENTRIES`].
    listed: usize,
    /// Bytes of the paths kept so far, against [`MAX_PATH_BYTES`].
    path_bytes: usize,
    /// A patch's folders and files left out: their inode or directory block is the base game's.
    in_base: Vec<String>,
}

impl Walk<'_> {
    fn inode(&self, i: usize) -> Result<InnerInode> {
        if i >= self.count {
            return Err(bad(format!(
                "inode {i} is outside the package's inode table"
            )));
        }
        let raw = self.region.at(
            self.table_at.saturating_add(inode_offset(i) as u64),
            INODE_LEN as u64,
        )?;
        Ok(InnerInode {
            mode: le16(raw, 0),
            size: le64(raw, 8),
            offset: le64(raw, 0x60),
            afid: crate::i32le(raw, 0x68),
        })
    }

    /// In a patch, a read of metadata only the base game holds: the entry is left out.
    fn base_only(&self, e: &Error) -> bool {
        self.patch && lih::in_base(e)
    }

    fn dir(
        &self,
        ino: usize,
        prefix: &str,
        depth: u32,
        budget: &mut Budget,
        files: &mut Vec<Found>,
        empty: &mut Vec<String>,
    ) -> Result<()> {
        if depth > MAX_DEPTH {
            return Err(bad("the package's directories nest deeper than 64 levels"));
        }
        if !budget.inodes.insert(ino) {
            return Err(bad(format!(
                "the package's directories loop at inode {ino}"
            )));
        }
        let shown = |prefix: &str| match prefix.trim_end_matches('/') {
            "" => "the top folder".to_string(),
            dir => dir.to_string(),
        };
        let node = match self.inode(ino) {
            Err(e) if self.base_only(&e) => {
                budget.in_base.push(shown(prefix));
                return Ok(());
            }
            node => node?,
        };
        if node.mode & 0x4000 == 0 {
            return Err(bad(format!(
                "inode {ino} is listed as a directory but is not one"
            )));
        }
        let block = match self.region.at(node.offset, node.size.min(MAX_META_BYTES)) {
            Err(e) if self.base_only(&e) => {
                budget.in_base.push(shown(prefix));
                return Ok(());
            }
            block => block?,
        };
        if !block.is_empty() && !budget.blocks.insert(node.offset) {
            return Err(bad(format!(
                "the package's directories share the block at {:#x} (inode {ino})",
                node.offset
            )));
        }
        let mut children = 0usize;
        let mut o = 0usize;
        while block.len() - o >= 16 {
            let child = le32(block, o) as usize;
            let kind = crate::i32le(block, o + 4);
            let name_len = le32(block, o + 8) as usize;
            let ent_size = le32(block, o + 12) as usize;
            // Compared as what is left, never added up: the two lengths are the file's.
            let left = block.len() - o;
            if ent_size == 0 || name_len > left - 16 {
                break;
            }
            budget.listed += 1;
            if budget.listed > MAX_ENTRIES {
                return Err(bad(format!(
                    "the package's directories hold more than {MAX_ENTRIES} entries"
                )));
            }
            let name = String::from_utf8_lossy(&block[o + 16..o + 16 + name_len]).into_owned();
            // An entry that claims to run past the block ends the directory after it.
            o += ent_size.min(left);
            if name == "." || name == ".." {
                continue;
            }
            if name.is_empty() || name.contains('/') || name.contains('\0') {
                return Err(bad(format!(
                    "the package holds an entry named {name:?}, which no folder can hold"
                )));
            }
            let path = format!("{prefix}{name}");
            budget.path_bytes += path.len();
            if budget.path_bytes > MAX_PATH_BYTES {
                return Err(bad("the package's paths are over 256 MiB"));
            }
            match kind {
                DIRENT_DIR => {
                    children += usize::from(!is_junk(&name));
                    self.dir(child, &format!("{path}/"), depth + 1, budget, files, empty)?;
                }
                DIRENT_FILE => {
                    children += usize::from(!is_junk(&name));
                    let f = match self.inode(child) {
                        Err(e) if self.base_only(&e) => {
                            budget.in_base.push(path);
                            continue;
                        }
                        f => f?,
                    };
                    if f.mode & 0x8000 == 0 {
                        return Err(bad(format!("{path} is listed as a file but is not one")));
                    }
                    files.push(Found {
                        path,
                        size: f.size,
                        logical: f.offset,
                        afid: i64::from(f.afid),
                    });
                }
                other => {
                    return Err(bad(format!(
                        "{path} has entry kind {other}, which this reader does not know"
                    )))
                }
            }
        }
        if children == 0 && !prefix.is_empty() && !prefix.split('/').any(is_junk) {
            empty.push(prefix.trim_end_matches('/').to_string());
        }
        Ok(())
    }
}

impl SourceTree for PkgSource {
    fn files(&self) -> &[SourceFile] {
        &self.files
    }

    fn read(&mut self, path: &str) -> Result<Vec<u8>> {
        let i = self.at(path)?;
        let size = self.files[i].size;
        if usize::try_from(size).is_err() {
            return Err(bad(format!("{path} is too large to read whole")));
        }
        self.range(i, 0, size)
    }

    fn read_range(&mut self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>> {
        let i = self.at(path)?;
        self.range(i, offset, len as u64)
    }

    fn empty_dirs(&self) -> &[String] {
        &self.empty_dirs
    }

    fn describe(&self) -> String {
        let layout = match &self.layout {
            Layout::Blocks {
                compressed: true, ..
            } => "Kraken block layout",
            Layout::Blocks { .. } => "stored block layout",
            Layout::Flat {
                codec: MetaCodec::Zlib,
            } => "flat layout, zlib metadata",
            Layout::Flat { .. } => "flat layout",
        };
        let patch = match &self.patch {
            Some(p) => format!(
                ", patch package: {} files left to the base game",
                p.partial.len() + p.in_base.len()
            ),
            None => String::new(),
        };
        format!(
            "{} ({}, {layout}, {} files{patch})",
            self.label,
            self.content_id,
            self.files.len()
        )
    }

    fn notes(&self) -> Vec<String> {
        let mut notes = self.left_out.clone();
        let Some(p) = &self.patch else {
            return notes;
        };
        notes.push(format!(
            "this is a patch package: it holds {} of the {} blocks of the package it patches, \
             so only the {} files it carries whole are here. Left to the base game: {} files \
             the patch holds only part of{}, and {} folders or files only the base game \
             lists{}",
            p.carried_blocks,
            p.outer_blocks,
            self.files.len(),
            p.partial.len(),
            first_ten(&p.partial),
            p.in_base.len(),
            first_ten(&p.in_base)
        ));
        notes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A descriptor's head as the block layout has it: `outer` digests, `table` shuffle
    /// patterns, then the boundary table `bounds` (6 B each).
    fn descriptor(outer: usize, table: &[[u8; 8]], bounds: &[u64]) -> Vec<u8> {
        let w0 = (bounds.len() as u64 - 1) | ((table.len() as u64) << 28) | (7u64 << 32);
        let mut blob = w0.to_le_bytes().to_vec();
        blob.extend_from_slice(&(outer as u64).to_le_bytes());
        blob.extend(std::iter::repeat_n(0xAB, outer * 8));
        blob.extend(table.iter().flatten());
        for b in bounds {
            blob.extend_from_slice(&b.to_le_bytes()[..5]);
            blob.push(0);
        }
        blob
    }

    /// The audit's case: the boundary table was read from straight after the outer digests,
    /// as if no package had a shuffle table, though the header says how many patterns sit
    /// there first (as `kraken_image::describe` reads it). A table of identity patterns now
    /// moves the boundaries as it should; one with a real shuffle is refused in words.
    #[test]
    fn the_boundary_table_is_read_after_the_shuffle_table() {
        let bounds = [0u64, 0x4_0000, 0x9_0000, 0xA_0000, 0xB_0000];
        let plain = descriptor(2, &[], &bounds);
        assert_eq!(block_bounds(&plain).unwrap(), bounds);
        for n in [1usize, 3, 15] {
            let identity = descriptor(2, &vec![[0u8; 8]; n], &bounds);
            assert_eq!(
                block_bounds(&identity).unwrap(),
                bounds,
                "{n} identity patterns"
            );
        }
        let mut table = vec![[0u8; 8]; 2];
        table[1][..2].copy_from_slice(&[4, 4]);
        let shuffled = descriptor(2, &table, &bounds);
        let e = block_bounds(&shuffled).unwrap_err().to_string();
        assert!(e.contains("shuffled byte order"), "{e}");
        // A header naming more patterns than the blob holds.
        let mut short = plain.clone();
        short.truncate(16 + 2 * 8);
        short[..8].copy_from_slice(&(4u64 | 15 << 28).to_le_bytes());
        assert!(block_bounds(&short).is_err());
    }

    fn open_bytes(bytes: Vec<u8>) -> Result<PkgSource> {
        let len = bytes.len() as u64;
        PkgSource::from_reader(
            Box::new(std::io::Cursor::new(bytes)),
            len,
            crate::crypto::DEFAULT_PASSCODE,
            "test".into(),
        )
    }

    fn message(r: Result<PkgSource>) -> String {
        match r {
            Ok(_) => panic!("must not open"),
            Err(e) => e.to_string(),
        }
    }

    #[test]
    fn a_ps4_package_is_named() {
        let mut b = vec![0u8; 0x1000];
        b[..4].copy_from_slice(b"\x7FCNT");
        assert!(message(open_bytes(b)).contains("PS4 package"));
    }

    #[test]
    fn something_else_is_not_a_package() {
        assert!(message(open_bytes(vec![0x55; 0x2000])).contains("not a PS5 package"));
        assert!(message(open_bytes(vec![1, 2])).contains("not a package"));
    }

    #[test]
    fn a_retail_header_is_refused_by_name() {
        let mut b = vec![0u8; BLOCK as usize];
        b[..4].copy_from_slice(b"\x7FFIH");
        b[5] = 0x80;
        assert!(message(open_bytes(b)).contains("encrypted with a key this app does not have"));
    }

    #[test]
    fn a_header_alone_is_truncated() {
        let mut b = vec![0u8; 0x200];
        b[..4].copy_from_slice(b"\x7FFIH");
        assert!(message(open_bytes(b)).contains("incomplete"));
    }

    #[test]
    fn the_lru_keeps_the_newest() {
        let mut c = Lru::new(2);
        c.insert(1, vec![1]);
        c.insert(2, vec![2]);
        assert!(c.touch(1));
        c.insert(3, vec![3]);
        assert!(!c.touch(2), "the oldest goes first");
        assert!(c.touch(1) && c.touch(3));
        assert_eq!(c.bytes(), 2);
    }

    #[test]
    fn the_source_is_send() {
        fn send<T: Send>() {}
        send::<PkgSource>();
    }

    /// Where [`Crafted`] puts its inode table, far past its directory blocks.
    const TABLE_AT: u64 = 1 << 32;

    /// A crafted inner image for the walk: inodes in one table block, directory blocks apart.
    struct Crafted {
        table: Vec<u8>,
        region: Vec<u8>,
    }

    impl Crafted {
        fn new() -> Self {
            Self {
                table: vec![0u8; BLOCK as usize],
                region: Vec::new(),
            }
        }

        fn inode(&mut self, i: usize, mode: u16, size: u64, offset: u64) {
            let o = inode_offset(i);
            self.table[o..o + 2].copy_from_slice(&mode.to_le_bytes());
            self.table[o + 8..o + 16].copy_from_slice(&size.to_le_bytes());
            self.table[o + 0x60..o + 0x68].copy_from_slice(&offset.to_le_bytes());
        }

        /// Appends a directory block of `entries` and returns its `(offset, size)`.
        fn dir(&mut self, entries: &[(u32, i32, &str)]) -> (u64, u64) {
            let at = self.region.len();
            for (ino, kind, name) in entries {
                let size = (16 + name.len()).next_multiple_of(8) as u32;
                let mut e = vec![0u8; size as usize];
                e[0..4].copy_from_slice(&ino.to_le_bytes());
                e[4..8].copy_from_slice(&kind.to_le_bytes());
                e[8..12].copy_from_slice(&(name.len() as u32).to_le_bytes());
                e[12..16].copy_from_slice(&size.to_le_bytes());
                e[16..16 + name.len()].copy_from_slice(name.as_bytes());
                self.region.extend_from_slice(&e);
            }
            (at as u64, (self.region.len() - at) as u64)
        }

        /// The directory blocks from offset 0 and the inode table's first block at
        /// [`TABLE_AT`]. Nothing is between them, and the table's second block is not held:
        /// holes, as a patch's region has.
        fn region(&self) -> Region {
            Region {
                base: 0,
                end: TABLE_AT + 2 * BLOCK,
                segments: vec![(0, self.region.clone()), (TABLE_AT, self.table.clone())],
            }
        }

        fn walk(&self, count: usize) -> Result<Vec<String>> {
            self.walk_as(count, false).map(|(found, _)| found)
        }

        /// The files found and, for a `patch`, what was left to the base game.
        fn walk_as(&self, count: usize, patch: bool) -> Result<(Vec<String>, Vec<String>)> {
            let region = self.region();
            let walk = Walk {
                region: &region,
                table_at: TABLE_AT,
                count,
                patch,
            };
            let (mut found, mut empty) = (Vec::new(), Vec::new());
            let mut budget = Budget::default();
            walk.dir(4, "", 0, &mut budget, &mut found, &mut empty)?;
            Ok((found.into_iter().map(|f| f.path).collect(), budget.in_base))
        }
    }

    #[test]
    fn a_sound_tree_walks() {
        let mut c = Crafted::new();
        let (root, root_len) = c.dir(&[(5, DIRENT_DIR, "data"), (6, DIRENT_FILE, "eboot.bin")]);
        let (data, data_len) = c.dir(&[(7, DIRENT_FILE, "a.bin")]);
        c.inode(4, 0x4000, root_len, root);
        c.inode(5, 0x4000, data_len, data);
        c.inode(6, 0x8000, 10, 0);
        c.inode(7, 0x8000, 10, 0);
        assert_eq!(c.walk(8).unwrap(), ["data/a.bin", "eboot.bin"]);
    }

    /// Two directory inodes that name one block are a loop the inode set alone does not see:
    /// every inode is new, the block is not.
    #[test]
    fn a_directory_block_walked_twice_is_refused() {
        let mut c = Crafted::new();
        let (root, root_len) = c.dir(&[(5, DIRENT_DIR, "a"), (6, DIRENT_DIR, "b")]);
        let (shared, shared_len) = c.dir(&[(7, DIRENT_FILE, "f")]);
        c.inode(4, 0x4000, root_len, root);
        c.inode(5, 0x4000, shared_len, shared);
        c.inode(6, 0x4000, shared_len, shared);
        c.inode(7, 0x8000, 1, 0);
        let e = c.walk(8).unwrap_err().to_string();
        assert!(e.contains("share the block"), "{e}");
    }

    #[test]
    fn a_directory_that_names_itself_is_refused() {
        let mut c = Crafted::new();
        let (root, root_len) = c.dir(&[(4, DIRENT_DIR, "again")]);
        c.inode(4, 0x4000, root_len, root);
        assert!(c.walk(8).unwrap_err().to_string().contains("loop"));
    }

    /// The entry budget stops a walk whatever the entries are, the skipped `.` ones included.
    #[test]
    fn the_entry_budget_ends_a_walk() {
        let mut c = Crafted::new();
        let (root, root_len) = c.dir(&[(4, DIRENT_DIR, "."), (6, DIRENT_FILE, "f")]);
        c.inode(4, 0x4000, root_len, root);
        c.inode(6, 0x8000, 1, 0);
        let region = c.region();
        let walk = Walk {
            region: &region,
            table_at: TABLE_AT,
            count: 8,
            patch: false,
        };
        let mut budget = Budget {
            listed: MAX_ENTRIES - 1,
            ..Budget::default()
        };
        let e = walk
            .dir(4, "", 0, &mut budget, &mut Vec::new(), &mut Vec::new())
            .unwrap_err()
            .to_string();
        assert!(e.contains("entries"), "{e}");
        let mut budget = Budget {
            path_bytes: MAX_PATH_BYTES,
            ..Budget::default()
        };
        let e = walk
            .dir(4, "", 0, &mut budget, &mut Vec::new(), &mut Vec::new())
            .unwrap_err()
            .to_string();
        assert!(e.contains("256 MiB"), "{e}");
    }

    /// An entry whose lengths claim more than the block holds ends the directory; it is not
    /// added up into an index past it.
    #[test]
    fn an_entry_past_its_block_ends_the_directory() {
        let mut c = Crafted::new();
        let (root, root_len) = c.dir(&[(6, DIRENT_FILE, "f"), (6, DIRENT_FILE, "g")]);
        c.inode(4, 0x4000, root_len, root);
        c.inode(6, 0x8000, 1, 0);
        // The first entry claims the largest size; the second a name longer than the block.
        c.region[12..16].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(c.walk(8).unwrap(), ["f"]);
        c.region[12..16].copy_from_slice(&24u32.to_le_bytes());
        c.region[24 + 8..24 + 12].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(c.walk(8).unwrap(), ["f"]);
    }

    /// A patch's walk leaves out what only the base game lists: a folder whose block the patch
    /// lacks, and a file whose inode it lacks. The same holes in a whole package are an error.
    #[test]
    fn a_patch_walk_leaves_out_what_the_base_game_holds() {
        let mut c = Crafted::new();
        // `gone.bin` names inode 395, in the table's second block, which the region lacks.
        let (root, root_len) = c.dir(&[
            (5, DIRENT_DIR, "old"),
            (6, DIRENT_FILE, "new.bin"),
            (395, DIRENT_FILE, "gone.bin"),
        ]);
        c.inode(4, 0x4000, root_len, root);
        // `old`'s block is in the hole between the directory blocks and the table.
        c.inode(5, 0x4000, 64, 1 << 20);
        c.inode(6, 0x8000, 10, 0);
        let (found, in_base) = c.walk_as(400, true).unwrap();
        assert_eq!(found, ["new.bin"]);
        assert_eq!(in_base, ["old", "gone.bin"]);
        let e = c.walk_as(400, false).unwrap_err();
        assert!(lih::in_base(&e), "{e}");
    }

    /// A region with a hole: bytes in a segment read, bytes in the hole are the base game's,
    /// and bytes outside the region are damage.
    #[test]
    fn a_region_tells_a_hole_from_outside() {
        let r = Region {
            base: 100,
            end: 400,
            segments: vec![(100, vec![1; 50]), (300, vec![2; 100])],
        };
        assert_eq!(r.at(100, 50).unwrap(), [1; 50]);
        assert_eq!(r.at(350, 50).unwrap(), [2; 50]);
        assert!(r.at(400, 0).unwrap().is_empty());
        for (offset, len) in [(150, 1), (140, 20), (299, 2), (200, 0)] {
            let e = r.at(offset, len).unwrap_err();
            assert!(lih::in_base(&e), "{offset}+{len}: {e}");
        }
        for (offset, len) in [(99, 1), (399, 2), (u64::MAX, 2), (500, 0)] {
            let e = r.at(offset, len).unwrap_err();
            assert!(e.to_string().contains("outside"), "{offset}+{len}: {e}");
        }
    }

    #[test]
    fn a_long_list_shows_its_first_ten() {
        let names = |n: usize| (0..n).map(|i| format!("f{i}")).collect::<Vec<_>>();
        assert_eq!(first_ten(&[]), "");
        assert_eq!(first_ten(&names(2)), " (f0, f1)");
        assert!(first_ten(&names(10)).ends_with("f9)"));
        assert!(first_ten(&names(13)).ends_with("f9 and 3 more)"));
    }

    fn table_of(children: &[u32]) -> Vec<u8> {
        let mut t = vec![0u8; BLOCK as usize];
        for (slot, child) in children.iter().enumerate() {
            t[slot * 36 + 32..slot * 36 + 36].copy_from_slice(&child.to_le_bytes());
        }
        t
    }

    /// Tables that name each other at every slot: 1820 children a level, four levels deep, is
    /// ten trillion reads without the visited set. With it the walk ends at the second visit.
    #[test]
    fn tables_that_name_each_other_are_refused_at_once() {
        let full = table_of(&vec![9u32; outer::PER_INDIRECT]);
        let mut reads = 0u32;
        let mut out = Vec::new();
        let e = walk_table(
            &mut |_| {
                reads += 1;
                Ok(full.clone())
            },
            9,
            4,
            u64::MAX,
            &mut HashSet::new(),
            &mut out,
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("twice"), "{e}");
        assert_eq!(reads, 1);
    }

    #[test]
    fn a_sound_table_gives_its_blocks_in_order() {
        let top = table_of(&[20, 21]);
        let (a, b) = (table_of(&[100, 101]), table_of(&[102, 0, 103]));
        let mut out = Vec::new();
        walk_table(
            &mut |block| {
                Ok(match block {
                    10 => top.clone(),
                    20 => a.clone(),
                    21 => b.clone(),
                    other => panic!("read of block {other}"),
                })
            },
            10,
            1,
            4,
            &mut HashSet::new(),
            &mut out,
        )
        .unwrap();
        assert_eq!(out, [100, 101, 102, 103]);
        // A table shorter than a block is an error, not an index past it.
        let e = walk_table(
            &mut |_| Ok(vec![0u8; 40]),
            10,
            0,
            4,
            &mut HashSet::new(),
            &mut Vec::new(),
        );
        assert!(e.is_err());
    }

    /// A package that keeps `nptitle.dat` and the `npbind.dat` files only in its container
    /// (a third-party builder's: ours keeps them in the image too) reads them back decrypted,
    /// byte for byte. Another passcode fails the container's key check: the files are left out
    /// and a note says why, never garbage passed off as the file.
    #[test]
    fn protected_container_entries_read_back_decrypted() {
        use crate::crypto::DEFAULT_PASSCODE;
        let dir = crate::test_tmp::temp_path(format!("fpkg-protected-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (src, out) = (dir.join("src"), dir.join("out"));
        let put = |path: &str, data: &[u8]| {
            let full = src.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, data).unwrap();
        };
        put("eboot.bin", &[7u8; 3000]);
        put(
            "sce_sys/param.json",
            br#"{"contentId":"UP0000-PPSA04690_00-PROTECTEDTEST000","contentVersion":"01.000.000","titleId":"PPSA04690","applicationCategoryType":0}"#,
        );
        put("sce_sys/icon0.png", &[9u8; 500]);
        let protected: Vec<(&str, Vec<u8>)> = crate::cnt_write::PROTECTED
            .iter()
            .enumerate()
            .map(|(i, (_, path, _, _))| {
                (
                    *path,
                    (0..100 + 37 * i).map(|k| (k * 13 + i) as u8).collect(),
                )
            })
            .collect();
        for (path, data) in &protected {
            put(path, data);
        }
        std::fs::create_dir_all(&out).unwrap();
        let built =
            crate::build::build(&crate::build::BuildRequest::new(&src, &out), &mut |_| {}).unwrap();

        // The image's copies: what the folder had, served from the image.
        let mut pkg = open(&built.path, DEFAULT_PASSCODE).unwrap();
        for (path, data) in &protected {
            let i = pkg.at(path).unwrap();
            assert!(matches!(pkg.locations[i], Location::Image { .. }), "{path}");
            assert_eq!(&pkg.read(path).unwrap(), data, "{path}");
        }

        // The same package without them in the image: the container's encrypted copies.
        let drop_image_copies = |pkg: &mut PkgSource| {
            let keep: Vec<bool> = pkg
                .files
                .iter()
                .map(|f| !protected.iter().any(|(p, _)| f.path == *p))
                .collect();
            let mut k = keep.iter();
            pkg.files.retain(|_| *k.next().unwrap());
            let mut k = keep.iter();
            pkg.locations.retain(|_| *k.next().unwrap());
        };
        drop_image_copies(&mut pkg);
        pkg.restore_container_files(DEFAULT_PASSCODE);
        assert!(pkg.notes().is_empty(), "{:?}", pkg.notes());
        for (path, data) in &protected {
            let i = pkg.at(path).unwrap();
            assert!(matches!(pkg.locations[i], Location::Held(_)), "{path}");
            assert_eq!(pkg.files[i].size, data.len() as u64, "{path}");
            assert_eq!(&pkg.read(path).unwrap(), data, "{path}");
            assert_eq!(pkg.read_range(path, 5, 10).unwrap(), data[5..15], "{path}");
        }

        drop_image_copies(&mut pkg);
        pkg.restore_container_files("11111111111111111111111111111111");
        for (path, _) in &protected {
            assert!(pkg.at(path).is_err(), "{path}");
        }
        let notes = pkg.notes();
        assert_eq!(notes.len(), protected.len(), "{notes:?}");
        assert!(
            notes
                .iter()
                .all(|n| n.contains("left out") && n.contains("passcode")),
            "{notes:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A third-party package keeps `param.json` and the trophy/UDS data only in its
    /// container: a folder or image built from it needs them, so the source restores them
    /// under `sce_sys/`. Regression for an image that mounted but could not register
    /// (`missing/invalid param.json`).
    #[test]
    fn game_files_kept_only_in_the_container_are_restored() {
        use crate::crypto::DEFAULT_PASSCODE;
        let dir = crate::test_tmp::temp_path(format!("fpkg-restore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (src, out) = (dir.join("src"), dir.join("out"));
        let put = |path: &str, data: &[u8]| {
            let full = src.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, data).unwrap();
        };
        put("eboot.bin", &[7u8; 3000]);
        put(
            "sce_sys/param.json",
            br#"{"contentId":"UP0000-PPSA04691_00-RESTORETEST00000","contentVersion":"01.000.000","titleId":"PPSA04691","applicationCategoryType":0}"#,
        );
        put("sce_sys/icon0.png", &[9u8; 500]);
        put("sce_sys/trophy2/trophy00.ucp", &[3u8; 700]);
        put("sce_sys/uds/uds00.ucp", &[4u8; 90]);
        std::fs::create_dir_all(&out).unwrap();
        let built =
            crate::build::build(&crate::build::BuildRequest::new(&src, &out), &mut |_| {}).unwrap();
        let mut pkg = open(&built.path, DEFAULT_PASSCODE).unwrap();

        // What the image carried before its copies are removed: the comparison bytes.
        let param = pkg.read("sce_sys/param.json").unwrap();
        let trophy = pkg.read("sce_sys/trophy2/trophy00.ucp").unwrap();
        let uds = pkg.read("sce_sys/uds/uds00.ucp").unwrap();

        // A third-party package can keep these only in the container: drop the image's copies.
        let drop = [
            "sce_sys/param.json",
            "sce_sys/trophy2/trophy00.ucp",
            "sce_sys/uds/uds00.ucp",
        ];
        let keep: Vec<bool> = pkg
            .files
            .iter()
            .map(|f| !drop.iter().any(|p| f.path == *p))
            .collect();
        let mut k = keep.iter();
        pkg.files.retain(|_| *k.next().unwrap());
        let mut k = keep.iter();
        pkg.locations.retain(|_| *k.next().unwrap());

        pkg.restore_container_files(DEFAULT_PASSCODE);
        assert!(pkg.notes().is_empty(), "{:?}", pkg.notes());
        assert_eq!(pkg.read("sce_sys/param.json").unwrap(), param);
        assert_eq!(pkg.read("sce_sys/trophy2/trophy00.ucp").unwrap(), trophy);
        assert_eq!(pkg.read("sce_sys/uds/uds00.ucp").unwrap(), uds);
        for path in [
            "sce_sys/param.json",
            "sce_sys/trophy2/trophy00.ucp",
            "sce_sys/uds/uds00.ucp",
        ] {
            assert!(
                pkg.files.iter().any(|f| f.path == path),
                "{path} is not restored"
            );
            let i = pkg.at(path).unwrap();
            assert!(
                matches!(pkg.locations[i], Location::Container(_) | Location::Held(_)),
                "{path}"
            );
            assert!(!pkg.read(path).unwrap().is_empty(), "{path} is empty");
        }
        std::fs::remove_dir_all(&dir).ok();
    }
}
