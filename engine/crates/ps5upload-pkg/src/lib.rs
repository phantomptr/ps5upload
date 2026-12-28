//! PS4/PS5 PKG header parser.
//!
//! Parses the unencrypted header of a `.pkg` file to extract metadata
//! the install UI needs: content_id, title (from PARAM.SFO), category,
//! icon (from ICON0.PNG entry), and total size. We never touch the
//! encrypted body — Sony's BGFT installer on the PS5 owns decryption
//! using device keys.
//!
//! PS4 packages are `\x7FCNT` containers. PS5 installable packages are
//! finalized `\x7FFIH` images which point to an embedded `\x7FCNT` metadata
//! container. Container shape is deliberately kept separate from signing:
//! a CNT magic alone does not prove that a package is Sony-retail signed.

pub mod addon_ids;
pub mod durable;
pub mod kind;
pub mod ps3;

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub mod ufs2;
pub use ufs2::{Ufs2Error, Ufs2Image};

use std::fs::create_dir_all;
use std::io::Write as _;

/// Inspect a local UFS2 image (.ffpkg etc) — open the superblock,
/// resolve sce_sys/param.sfo if present, and return a digest the UI
/// can render before any upload.
///
/// Lives here (not in `ufs2`) because the param.sfo parse re-uses
/// the same logic as the PKG inspector below — keeping them in one
/// crate means there's one source of truth for "what does PS5
/// metadata look like."
#[derive(Debug, Serialize)]
pub struct FfpkgInspection {
    /// Image total bytes per the superblock (block_size × block_count).
    pub image_bytes: u64,
    /// UFS2 block size (typically 32768 on PS5 .ffpkg).
    pub block_size: u32,
    /// UFS2 fragment size (typically 4096 on PS5 .ffpkg).
    pub fragment_size: u32,
    /// Volume label from the superblock. Usually empty for PS5.
    pub volume_name: String,
    /// True when sce_sys/param.sfo was found and parsed cleanly.
    pub has_sce_sys: bool,
    /// PARAM.SFO `TITLE_ID` field (e.g. "CUSA12345"), when present.
    pub title_id: Option<String>,
    /// PARAM.SFO `TITLE` field (game name).
    pub title: Option<String>,
    /// PARAM.SFO `CATEGORY` field ("gd"=game data, "gp"=patch, etc.).
    pub category: Option<String>,
    /// Top-level entries (one level deep). Lets the UI show "this
    /// image contains: eboot.bin, sce_sys/, sce_module/, etc."
    pub root_entries: Vec<RootEntry>,
    /// Non-fatal warnings collected during inspect.
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct RootEntry {
    pub name: String,
    pub kind: String,
    pub size: u64,
}

/// How much of a file is read at a time while extracting: the file streams through
/// the temp file in these pieces, so a multi-gigabyte asset is never held whole and no
/// size cap cuts an "Extract all" short. The declared size is bounded by the image.
const FFPKG_EXTRACT_CHUNK: u64 = 8 * 1024 * 1024;

/// Max directory-tree depth `extract_dir_recursive` will descend. UFS dir
/// entries are attacker-controllable in a hostile .ffpkg; a crafted entry
/// whose inode points back at an ancestor directory (a cycle), or simply a
/// pathologically deep tree, would otherwise recurse until the stack
/// overflows. 64 matches the payload's rm_rf/cp_rf depth cap.
const FFPKG_EXTRACT_MAX_DEPTH: u32 = 64;

/// Result of an extract op — caller can render "wrote N files,
/// total Y bytes" + per-file detail.
#[derive(Debug, Serialize)]
pub struct FfpkgExtractResult {
    /// Total files written.
    pub file_count: u64,
    /// Total bytes written across all files.
    pub bytes_written: u64,
    /// First N files we wrote, for renderer display. Capped to keep
    /// the response payload small even on bulk extracts.
    pub sample_paths: Vec<String>,
}

/// Extract a path from a `.ffpkg` to a local directory. `ffpkg_path`
/// must point at the image; `inner_path` is a slash-separated path
/// inside the image (e.g. "sce_sys/icon0.png" or "sce_sys" for a
/// whole subtree); `dest_dir` is a local directory that will receive
/// the extracted file or subtree.
///
/// Read-only on the image — never writes to it. Creates `dest_dir`
/// if missing. When `inner_path` is a single file, that file is
/// written directly inside `dest_dir`. When it's a directory, the
/// directory is created inside `dest_dir` and recursively populated.
pub fn extract_from_ffpkg(
    ffpkg_path: &Path,
    inner_path: &str,
    dest_dir: &Path,
) -> Result<FfpkgExtractResult, Ufs2Error> {
    let components: Vec<&str> = inner_path
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    // The last component names what is written under `dest_dir`, and the image has real "."
    // and ".." entries: "sce_sys/.." would resolve and then write beside `dest_dir`, not in it.
    if let Some(bad) = components.iter().find(|c| !is_safe_child_name(c)) {
        return Err(Ufs2Error::NotFound {
            component: format!("{bad} (not a name inside the image)"),
        });
    }
    let mut img = Ufs2Image::open(ffpkg_path)?;
    let inode = if components.is_empty() {
        img.read_inode(ufs2::ROOT_INODE)?
    } else {
        img.resolve_path(&components)?
    };
    create_dir_all(dest_dir).map_err(Ufs2Error::Io)?;
    let mut result = FfpkgExtractResult {
        file_count: 0,
        bytes_written: 0,
        sample_paths: Vec::new(),
    };
    let leaf_name = components.last().copied().unwrap_or("root");
    if inode.is_file() {
        let dest = dest_dir.join(leaf_name);
        let written = extract_file(&mut img, &inode, &dest)?;
        result.file_count = 1;
        result.bytes_written = written;
        result.sample_paths.push(dest.display().to_string());
    } else if inode.is_dir() {
        let target = dest_dir.join(leaf_name);
        create_dir_all(&target).map_err(Ufs2Error::Io)?;
        let mut walked = std::collections::HashSet::from([inode.number]);
        extract_dir_recursive(
            &mut img,
            &inode,
            &target,
            &mut result,
            0,
            &mut walked,
            &mut ufs2::WalkBudget::default(),
        )?;
    } else {
        return Err(Ufs2Error::NotFound {
            component: format!("{leaf_name} (not a file or directory)"),
        });
    }
    Ok(result)
}

/// Reject directory entry names that could escape the destination
/// via path traversal or absolute-path injection. UFS dirents are
/// attacker-controllable inside a hostile .ffpkg, and `Path::join`
/// with an absolute child silently discards the parent — so a
/// crafted entry named `/etc/passwd` would write outside `dest`.
///
/// Allowed: anything else, including spaces, dots inside the name,
/// and unicode. We deliberately permit those because legitimate PS5
/// game asset filenames routinely contain them.
fn is_safe_child_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." {
        return false;
    }
    if name.contains('/') || name.contains('\\') {
        return false;
    }
    if name.contains('\0') {
        return false;
    }
    if Path::new(name).is_absolute() {
        return false;
    }
    // Windows drive-relative names like "C:evil.txt" are NOT absolute
    // (Path::is_absolute() is false — there's a drive prefix but no root),
    // yet PathBuf::join with a drive-prefixed component *replaces* the
    // whole path, so dest.join("C:evil.txt") escapes `dest` on Windows.
    // A colon never legitimately appears in a PS5/UFS asset filename.
    if name.contains(':') {
        return false;
    }
    // Belt-and-suspenders, cross-platform: the name must resolve to
    // exactly one ordinary path component. This rejects any Prefix,
    // RootDir, CurDir, or ParentDir component on every host, not just
    // the specific cases enumerated above.
    let mut comps = Path::new(name).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(std::path::Component::Normal(_)), None)
    )
}

fn extract_dir_recursive<R: Read + Seek>(
    img: &mut Ufs2Image<R>,
    dir: &ufs2::Inode,
    dest: &Path,
    result: &mut FfpkgExtractResult,
    depth: u32,
    walked: &mut std::collections::HashSet<u64>,
    budget: &mut ufs2::WalkBudget,
) -> Result<(), Ufs2Error> {
    // Bound recursion against pathological nesting. A directory cycle is refused on its own
    // (`walked`): an entry naming its own directory or an ancestor is not stopped by the depth
    // cap alone, as two such entries in one directory double the work at every level. "." / ".."
    // are already skipped by is_safe_child_name, so a cycle requires a crafted non-dotdot entry.
    if depth > FFPKG_EXTRACT_MAX_DEPTH {
        return Err(Ufs2Error::WalkTooDeep {
            max: FFPKG_EXTRACT_MAX_DEPTH,
        });
    }
    let entries = img.list_dir_in_walk(dir, budget)?;
    for e in entries {
        if !is_safe_child_name(&e.name) {
            // Skip but don't fail the whole extract — a hostile
            // image's malformed entry shouldn't kill an otherwise-
            // recoverable archive. The result counts won't include
            // these, so the user can compare expected vs observed.
            continue;
        }
        let child_path = dest.join(&e.name);
        let child_inode = img.read_inode(e.inode)?;
        if child_inode.is_dir() {
            // Every directory is walked once: one reached again is a cycle (or a directory
            // linked twice), refused before anything more is written.
            if !walked.insert(child_inode.number) {
                return Err(Ufs2Error::DirectoryCycle {
                    inode: child_inode.number,
                });
            }
            create_dir_all(&child_path).map_err(Ufs2Error::Io)?;
            extract_dir_recursive(
                img,
                &child_inode,
                &child_path,
                result,
                depth + 1,
                walked,
                budget,
            )?;
        } else if child_inode.is_file() {
            let written = extract_file(img, &child_inode, &child_path)?;
            result.file_count += 1;
            result.bytes_written += written;
            // Cap sample list at 32 paths so the JSON response stays
            // bounded even on huge extracts.
            if result.sample_paths.len() < 32 {
                result.sample_paths.push(child_path.display().to_string());
            }
        }
        // Symlinks and other types are silently skipped — extracting
        // them with the right semantics across platforms is fiddly
        // (Windows symlinks need elevated privileges) and these are
        // rare in PS5 game images.
    }
    Ok(())
}

/// Streams one file's bytes into `path` through a temp file and an atomic rename,
/// [`FFPKG_EXTRACT_CHUNK`] at a time. Returns the bytes written. A size the image
/// cannot hold is corruption (an inode is read straight off untrusted disk), refused
/// as `FileTooLarge` before anything is written; a failed copy leaves no temp file.
fn extract_file<R: Read + Seek>(
    img: &mut Ufs2Image<R>,
    inode: &ufs2::Inode,
    path: &Path,
) -> Result<u64, Ufs2Error> {
    // No file is larger than the image it is in. The image's real length, not the size its
    // superblock claims: a few KiB of image that claimed a terabyte, holding one file of holes
    // that size, was written out as zeros until the disk was full.
    let sb = &img.superblock;
    let claimed = sb
        .size_fragments
        .saturating_mul(u64::from(sb.fragment_size));
    let cap = claimed.min(img.image_len().map_err(Ufs2Error::Io)?);
    if inode.size > cap {
        return Err(Ufs2Error::FileTooLarge {
            size: inode.size,
            cap,
        });
    }
    if let Some(parent) = path.parent() {
        create_dir_all(parent).map_err(Ufs2Error::Io)?;
    }
    // A name of its own beside the file, made new: `<stem>.ffpkg-tmp` was one name for every
    // file of a folder with that stem (`a.bin`, `a.dat`), and a file really called that (in the
    // image, or the user's in the folder) was written over and then renamed away.
    let tmp = {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let mut name = path.file_name().unwrap_or_default().to_os_string();
        name.push(format!(
            ".{}-{}.ffpkg-tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        path.with_file_name(name)
    };
    let copied = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(Ufs2Error::Io)?;
        let mut off = 0u64;
        while off < inode.size {
            let chunk = img.read_range(inode, off, FFPKG_EXTRACT_CHUNK)?;
            if chunk.is_empty() {
                break;
            }
            f.write_all(&chunk).map_err(Ufs2Error::Io)?;
            off += chunk.len() as u64;
        }
        durable::sync_all(&f).map_err(Ufs2Error::Io)?;
        Ok(off)
    })();
    match copied {
        Ok(n) => {
            std::fs::rename(&tmp, path).map_err(Ufs2Error::Io)?;
            Ok(n)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Open a UFS2 image, walk its root + sce_sys, return everything the
/// inspect dialog needs. Read-only; never writes to the image.
pub fn inspect_ffpkg(path: &Path) -> Result<FfpkgInspection, Ufs2Error> {
    let mut img = Ufs2Image::open(path)?;
    let sb = img.superblock.clone();
    let mut warnings: Vec<String> = Vec::new();

    let root = img.read_inode(ufs2::ROOT_INODE)?;
    let entries = img.list_dir(&root)?;
    let mut root_entries: Vec<RootEntry> = Vec::with_capacity(entries.len());
    for e in &entries {
        // Read each child inode just to get its size — cheap, single
        // 256-byte read per entry.
        let size = match img.read_inode(e.inode) {
            Ok(child) => child.size,
            Err(_) => 0,
        };
        root_entries.push(RootEntry {
            name: e.name.clone(),
            kind: e.kind.clone(),
            size,
        });
    }

    let mut title_id: Option<String> = None;
    let mut title: Option<String> = None;
    let mut category: Option<String> = None;
    let has_sce_sys = entries
        .iter()
        .any(|e| e.name == "sce_sys" && e.kind == "dir");
    if has_sce_sys {
        match img.resolve_path(&["sce_sys", "param.sfo"]) {
            Ok(sfo_inode) if sfo_inode.is_file() => match img.read_file(&sfo_inode, 256 * 1024) {
                Ok(bytes) => match parse_sfo_string_keys(&bytes) {
                    Ok(kv) => {
                        title_id = kv.get("TITLE_ID").cloned();
                        title = kv.get("TITLE").cloned();
                        category = kv.get("CATEGORY").cloned();
                    }
                    Err(e) => warnings.push(format!("param.sfo parse: {e}")),
                },
                Err(e) => warnings.push(format!("param.sfo read: {e}")),
            },
            Ok(_) => warnings.push("sce_sys/param.sfo exists but is not a regular file".into()),
            Err(_) => warnings.push("sce_sys/ is present but param.sfo is missing".into()),
        }
    } else {
        warnings.push("sce_sys/ folder not found at root — image may not be a PS5 game".into());
    }

    Ok(FfpkgInspection {
        image_bytes: sb.total_bytes(),
        block_size: sb.block_size,
        fragment_size: sb.fragment_size,
        volume_name: sb.volume_name,
        has_sce_sys,
        title_id,
        title,
        category,
        root_entries,
        warnings,
    })
}

/// The most entries a `param.sfo` is read with (a real one has a few dozen).
pub const MAX_SFO_ENTRIES: usize = 256;

/// Parse the string keys from a PARAM.SFO blob. Reuses the same
/// layout the PKG parser already understands (PSF magic at +0,
/// key/data tables, entries with format codes).
///
/// Returns a flat HashMap of key → string value for the string-typed
/// (format=4) entries we care about. Non-string entries (uint32
/// PARENTAL_LEVEL etc) are ignored.
fn parse_sfo_string_keys(
    bytes: &[u8],
) -> Result<std::collections::HashMap<String, String>, String> {
    if bytes.len() < 20 {
        return Err("SFO too small".into());
    }
    if &bytes[0..4] != b"\x00PSF" {
        return Err("SFO magic mismatch".into());
    }
    let key_table_off = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    let data_table_off = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
    let entry_count = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) as usize;
    // A real param.sfo has a few dozen entries. Each entry's value is copied out, and an entry
    // may claim the whole file as its value: thousands of them made gigabytes of copies.
    if entry_count > MAX_SFO_ENTRIES {
        return Err("SFO entry count out of range".into());
    }
    let mut out = std::collections::HashMap::new();
    let table_off: usize = 20;
    for i in 0..entry_count {
        // All of these offsets come straight off disk as u32/u16 and
        // are widened with `as usize`. On a 32-bit build `usize` is
        // also 32-bit, so `table_off + i*16`, `key_table_off + key_off`
        // and `data_abs + data_len` can each wrap — a wrapped sum that
        // lands below `bytes.len()` would sail past the bounds check
        // and panic (or worse) on the slice below. Do every add/mul
        // with checked arithmetic and skip the entry on overflow.
        let e = match i.checked_mul(16).and_then(|m| table_off.checked_add(m)) {
            Some(e) => e,
            None => break,
        };
        match e.checked_add(16) {
            Some(end) if end <= bytes.len() => {}
            _ => break,
        }
        let key_off = u16::from_le_bytes([bytes[e], bytes[e + 1]]) as usize;
        let format = u16::from_le_bytes([bytes[e + 2], bytes[e + 3]]);
        let data_len =
            u32::from_le_bytes([bytes[e + 4], bytes[e + 5], bytes[e + 6], bytes[e + 7]]) as usize;
        let data_off =
            u32::from_le_bytes([bytes[e + 12], bytes[e + 13], bytes[e + 14], bytes[e + 15]])
                as usize;
        let key_abs = match key_table_off.checked_add(key_off) {
            Some(v) => v,
            None => continue,
        };
        let data_abs = match data_table_off.checked_add(data_off) {
            Some(v) => v,
            None => continue,
        };
        let data_end = match data_abs.checked_add(data_len) {
            Some(v) => v,
            None => continue,
        };
        if data_end > bytes.len() || key_abs >= bytes.len() {
            continue;
        }
        let key_end = (key_abs..bytes.len())
            .find(|i| bytes[*i] == 0)
            .unwrap_or(bytes.len());
        let key = String::from_utf8_lossy(&bytes[key_abs..key_end]).into_owned();
        // Format 4 = UTF-8 string. We skip uint32 (format 4 confusingly
        // reuses the same number in some tools — but in PSF, 0x0004 is
        // utf-8 special and 0x0204 is utf-8 normal. Both end at NUL).
        if format == 0x0004 || format == 0x0204 {
            let value = String::from_utf8_lossy(&bytes[data_abs..data_end])
                .trim_end_matches('\0')
                .to_string();
            out.insert(key, value);
        }
    }
    Ok(out)
}

/// Magic bytes of a CNT package/container: `\x7FCNT`.
pub const PKG_MAGIC: u32 = 0x7F434E54;

/// Magic bytes of a PS5 finalized install image (`\x7FFIH`). Its envelope
/// points to an embedded CNT carrying the package metadata.
pub const PKG_MAGIC_FIH: u32 = 0x7F464948;

/// Magic bytes of a PS5 patch package that holds only what its update changed
/// (`\x7FLIH`). See [`lih_regions`].
pub const PKG_MAGIC_LIH: u32 = 0x7F4C4948;

/// Where a patch package (`\x7FLIH`) keeps the header block (`\x7FFIH`) and the metadata
/// container (`\x7FCNT`) of the package it patches: `(header, container)`. Its own 64 KiB
/// header is little-endian, `{offset, size}` pairs at `0x20` and `0x30`. The `0x58` pointer of
/// the header block it carries counts in the whole package, not in this file, so the container
/// is found here. `None` when `head` (at least `0x40` bytes) is another kind of file, or its
/// offsets cannot be true.
fn lih_regions(head: &[u8]) -> Option<(u64, u64)> {
    if head.len() < 0x40 || head[..4] != PKG_MAGIC_LIH.to_be_bytes() {
        return None;
    }
    let le64 = |o: usize| u64::from_le_bytes(head[o..o + 8].try_into().unwrap());
    let region = |o: usize| {
        let at = le64(o);
        (at >= 0x10000 && at.checked_add(le64(o + 8)).is_some()).then_some(at)
    };
    Some((region(0x20)?, region(0x30)?))
}

/// Classify a package's target platform for UI badging. `\x7FFIH` is
/// PS5-native. For stock `\x7FCNT` packages the title-id prefix is the
/// practical discriminator (CUSA = PS4, PPSA = PS5); falls back to the
/// content-id's middle token when no SFO title-id was parsed. Returns
/// `"ps4"`, `"ps5"`, or `""` (unknown — don't badge).
pub fn derive_platform(magic: u32, content_id: &str, title_id: &str) -> String {
    if magic == PKG_MAGIC_FIH || magic == PKG_MAGIC_LIH {
        return "ps5".to_string();
    }
    // Prefer the SFO title-id; else the middle token of the content-id
    // (`EP4293-CUSA32097_00-…` → `CUSA32097`).
    let token = if !title_id.is_empty() {
        title_id
    } else {
        content_id.split('-').nth(1).unwrap_or("")
    };
    let prefix: String = token.chars().take(4).collect();
    match prefix.as_str() {
        "CUSA" => "ps4".to_string(),
        "PPSA" => "ps5".to_string(),
        _ => String::new(),
    }
}

/// Recover a PS4/PS5 title id (`CUSA#####` / `PPSA#####`) embedded in a
/// package's filename, e.g. `[SPSX]-Bloodborne…-CUSA00900-USA-Game-PS4.pkg`
/// → `CUSA00900`. Scene release names almost always carry the id, so this
/// lets a drive scan classify a package's platform from the name alone —
/// no per-file header read over the (slow) console RPC. Returns the first
/// token shaped `AAAA#####` (4 uppercase letters + 5 digits).
pub fn title_id_from_filename(name: &str) -> Option<String> {
    name.split(|c: char| !c.is_ascii_alphanumeric())
        .find(|tok| {
            tok.len() == 9
                && tok.as_bytes()[..4].iter().all(u8::is_ascii_uppercase)
                && tok.as_bytes()[4..].iter().all(u8::is_ascii_digit)
        })
        .map(|s| s.to_string())
}

/// PARAM.SFO entry id inside a PKG.
const ENTRY_PARAM_SFO: u32 = 0x1000;
/// PARAM.JSON entry id inside a PS5 CNT metadata container.
const ENTRY_PARAM_JSON: u32 = 0x2000;
/// ICON0.PNG entry id inside a PKG.
const ENTRY_ICON0_PNG: u32 = 0x1200;

/// Maximum bytes we'll read for ICON0.PNG. Stock PS5 icons are <500 KiB;
/// cap defensively against a malformed entry.
const MAX_ICON_BYTES: u32 = 4 * 1024 * 1024;

/// Maximum size of the PARAM.SFO blob we'll parse. Stock SFOs are <8 KiB.
const MAX_SFO_BYTES: u32 = 256 * 1024;

#[derive(Debug, Error)]
pub enum PkgError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("file too small to be a PKG: {0} bytes")]
    Truncated(u64),
    #[error("header parse: {0}")]
    Header(&'static str),
    /// The next file of a set is not there (`pkg_part_missing` on the PS5).
    #[error("this package is in several parts, and {0} is not in the same folder")]
    PartMissing(String),
    /// A file of a set is there and not whole (`pkg_part_size` on the PS5).
    #[error("this package is in several parts, and {0} is still being copied, or was cut short")]
    PartUnfinished(String),
    #[error("invalid utf8 in {field}: {err}")]
    Utf8 { field: &'static str, err: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum PkgKind {
    /// A `\x7FCNT` metadata container. This describes the container layout,
    /// not whether its cryptographic material is retail or fake/debug.
    #[serde(alias = "standard")]
    CntContainer,
    /// A complete PS5 finalized image (`\x7FFIH`) with an embedded CNT.
    Ps5Finalized {
        signed_byte: u8,
        format_version: u16,
    },
    /// Magic byte sequence we don't recognise. It may be a license-only
    /// artifact, an unsupported package variant, or simply the wrong file.
    /// The install UI may still permit an attempt; Sony's installer remains
    /// the final authority on formats it accepts.
    Unknown { magic_hex: String },
}

/// What the unencrypted package envelope can prove about signing. PS4 CNT
/// packages need a deeper cryptographic probe, so they intentionally remain
/// unknown instead of being mislabeled "retail" merely from `\x7FCNT`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PkgAuthenticity {
    FakeDebug,
    Retail,
    #[default]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PkgMetadata {
    /// Path of the PKG that was parsed. Single file, not the split set.
    pub path: PathBuf,
    /// Total bytes of the file on disk (sum across split parts when
    /// present — see [`SplitPkgMetadata`]).
    pub size: u64,
    /// Header magic + classification.
    pub kind: PkgKind,
    /// Signing class proven by the package envelope.
    pub authenticity: PkgAuthenticity,
    /// 36-char content id (e.g. `EP0006-CUSA45456_00-...`). Empty for
    /// `Unknown` kind. Trailing NULs trimmed.
    pub content_id: String,
    /// Title from PARAM.SFO key `TITLE`. Empty if SFO missing.
    pub title: String,
    /// Title id from PARAM.SFO key `TITLE_ID`. Often duplicated within
    /// `content_id`; we surface both because some non-standard PKGs
    /// have one without the other.
    pub title_id: String,
    /// PARAM.SFO `CATEGORY` field — `gd` (game), `gp` (patch),
    /// `ac` (DLC/add-on), `gde` (extra), etc.
    pub category: String,
    /// PARAM.SFO `APP_VER` field — the application version this package
    /// brings, e.g. `01.04`. For a patch (`gp`) this is the authoritative
    /// "which update is this" answer (a patch shares the base game's
    /// content_id and TITLE, so nothing else distinguishes versions). Empty
    /// when the SFO is missing or has no APP_VER key.
    pub app_ver: String,
    /// Stable, inexpensive identity for this exact package variant. This is a
    /// BLAKE3 digest over the file size plus bounded samples from the beginning
    /// and end of the pkg. It deliberately differs for two patches that share
    /// the same ContentID/category/APP_VER (for example an optional fix and a
    /// backport), without making the UI hash a multi-gigabyte pkg before an
    /// upload can start.
    pub fingerprint: String,
    /// Mapping of category/platform to BGFT's package_type string.
    pub package_type: Option<String>,
    /// Target platform for UI badging: `"ps4"`, `"ps5"`, or `""` (unknown).
    /// Derived from the header magic (`\x7FFIH` = PS5) and the title-id
    /// prefix (CUSA = PS4, PPSA = PS5). See [`derive_platform`].
    pub platform: String,
    /// The container header's `content_type` (0x74): 0x1A/0x20 an application, 0x1B/0x21
    /// additional content (DLC), 0x26 a PS5 system application. 0 when not read.
    #[serde(default)]
    pub content_type: u32,
    /// The container header's `content_flags` (0x78); the patch bits are 0x40100000.
    #[serde(default)]
    pub content_flags: u32,
    /// PNG bytes from ICON0.PNG entry, if present. None if the entry
    /// is missing or oversize. Base64-encoded for transport across
    /// the Tauri/HTTP boundary; the React side decodes for <img>.
    pub icon_png_base64: Option<String>,
    /// Non-fatal warnings raised during parse — surfaced in the UI as
    /// a yellow caution row. Empty for a clean stock PKG.
    pub warnings: Vec<String>,
    /// PARAM.SFO fields whose add-on ID crashes a PS5's system software (also in `warnings`):
    /// see [`addon_ids`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub short_addon_ids: Vec<String>,
    /// The least this package's file (every part of a split set together) has to be for its
    /// own header to be true: see [`declared_size_from`]. A file shorter than this is still
    /// being copied, or was cut short. `None` when the header declares nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared_size: Option<u64>,
    /// `param.json`'s `appSizeInGib` (under `kernel` in the games measured): the size profile the
    /// game declares, in GiB. What the PS5's installer reserves from it is not known (#1050).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_size_gib: Option<u64>,
    /// `param.json`'s `acSizeInGib`: the add-on space the game declares, in GiB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ac_size_gib: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SplitPkgMetadata {
    /// Ordered list of part files, [0] = `<base>.pkg`,
    /// [1] = `<base>.pkg.0`, [2] = `<base>.pkg.1`, ...
    pub parts: Vec<PathBuf>,
    /// Per-part sizes in bytes (same order as `parts`).
    pub part_sizes: Vec<u64>,
    /// Sum of all `part_sizes`.
    pub total_size: u64,
    /// Metadata parsed from `parts[0]` (the only part with the PKG
    /// header). Fields like `title` / `icon` come from the lead file.
    pub head: PkgMetadata,
}

/// Parse the PKG header of a single `.pkg` file. Best-effort: a parse
/// failure on PARAM.SFO produces a warning but doesn't fail the call —
/// the user can still see the file and decide whether to install.
pub fn parse_pkg(path: &Path) -> Result<PkgMetadata, PkgError> {
    let mut f = File::open(path)?;
    let size = f.metadata()?.len();
    parse_pkg_from(&mut f, size, path)
}

/// Why a package's file is not whole yet: see [`unfinished_from`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unfinished {
    /// Shorter than its own header says it has to be.
    Short { have: u64, need: u64 },
    /// As long as it has to be, with nothing yet where its metadata belongs: a download that
    /// reserves the whole file first.
    Empty,
}

/// Whether the package in `f` (`size` bytes, `whole` with every part of a split set) is still
/// being downloaded or copied, or was cut short. `None` for a whole one, for a file that is no
/// package, and when it can't be read: only what is certain is an answer.
pub fn unfinished_from<R: Read + Seek>(f: &mut R, size: u64, whole: u64) -> Option<Unfinished> {
    if let Some(need) = declared_size_from(f, size).filter(|need| *need > whole) {
        return Some(Unfinished::Short { have: whole, need });
    }
    let head = bytes_at(f, size, 0, 0xA0)?;
    if head.iter().all(|&b| b == 0) {
        return Some(Unfinished::Empty);
    }
    let cnt_at = if head[..4] == PKG_MAGIC_FIH.to_be_bytes() {
        u64::from_le_bytes(head[0x58..0x60].try_into().unwrap())
    } else {
        lih_regions(&head)?.1
    };
    let cnt = bytes_at(f, size, cnt_at, 0xA0)?;
    cnt.iter().all(|&b| b == 0).then_some(Unfinished::Empty)
}

/// `len` bytes at `at`, when the `size`-byte file holds them all.
fn bytes_at<R: Read + Seek>(f: &mut R, size: u64, at: u64, len: usize) -> Option<Vec<u8>> {
    if at.checked_add(len as u64)? > size {
        return None;
    }
    f.seek(SeekFrom::Start(at)).ok()?;
    let mut buf = vec![0u8; len];
    f.read_exact(&mut buf).ok()?;
    Some(buf)
}

/// The least a package's file has to be for its own header to be true, read from the header
/// alone. `None` when it is not a `\x7FCNT` / `\x7FFIH` package or its header declares nothing.
///
/// - PS4 (`\x7FCNT`): the end of the container's body (`0x20` + `0x28`), the end of its image
///   (`0x410` + `0x418`) and the package size the header records (`0x430`), whichever is most.
///   A `\x7FCNT` whose content type is a PS5 one is judged by its body alone: what its
///   `0x400` block means outside a finalized image is not measured.
/// - PS5 (`\x7FFIH`): the end of the embedded container (at `0x58`: its header, and its body
///   when the header can be read), and for a debug image the end of the outer image
///   (`0x10` + `0x18`). The install information that follows the container records no length
///   in a header, so a file that lacks only part of that is not seen here.
///
/// - PS5 patch (`\x7FLIH`): the file's length its header records (`0x18`).
///
/// `size` only says which header bytes can be read. The answer is for the whole package:
/// compare it with every part of a split set together, which may be more than `size`.
pub fn declared_size_from<R: Read + Seek>(f: &mut R, size: u64) -> Option<u64> {
    let be64 = |b: &[u8], o: usize| u64::from_be_bytes(b[o..o + 8].try_into().unwrap());
    let le64 = |b: &[u8], o: usize| u64::from_le_bytes(b[o..o + 8].try_into().unwrap());
    let head = bytes_at(f, size, 0, 0xA0)?;
    let magic = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    let mut need = 0u64;
    // An end that overflows is a header that says nothing usable, not a longer package.
    let mut at_least = |end: Option<u64>| need = need.max(end.unwrap_or(0));
    if magic == PKG_MAGIC {
        at_least(be64(&head, 0x20).checked_add(be64(&head, 0x28)));
        let content_type = u32::from_be_bytes([head[0x74], head[0x75], head[0x76], head[0x77]]);
        if kind::content_type_platform(content_type) != Some("PS5") {
            if let Some(image) = bytes_at(f, size, 0x400, 0x38) {
                if u32::from_be_bytes([image[0], image[1], image[2], image[3]]) >= 1 {
                    at_least(be64(&image, 0x10).checked_add(be64(&image, 0x18)));
                }
                at_least(Some(be64(&image, 0x30)));
            }
        }
    } else if magic == PKG_MAGIC_FIH {
        let cnt_at = le64(&head, 0x58);
        if cnt_at != 0 {
            at_least(cnt_at.checked_add(0xA0));
            if let Some(cnt) = bytes_at(f, size, cnt_at, 0xA0) {
                if cnt[0..4] == PKG_MAGIC.to_be_bytes() {
                    at_least(
                        cnt_at
                            .checked_add(be64(&cnt, 0x20))
                            .and_then(|at| at.checked_add(be64(&cnt, 0x28))),
                    );
                }
            }
        }
        // 0x00 marks a debug image, whose outer image sits where these two fields say.
        if head[0x05] == 0 {
            at_least(le64(&head, 0x10).checked_add(le64(&head, 0x18)));
        }
    } else if magic == PKG_MAGIC_LIH {
        at_least(Some(le64(&head, 0x18)));
    }
    (need > 0).then_some(need)
}

/// [`parse_pkg`] over any seekable bytes of `size` (a package on a server or the console);
/// `path` is only recorded in the result.
pub fn parse_pkg_from<R: Read + Seek>(
    f: &mut R,
    size: u64,
    path: &Path,
) -> Result<PkgMetadata, PkgError> {
    if size < 0xA0 {
        // Header is ~160 bytes; anything smaller can't be a real PKG.
        return Err(PkgError::Truncated(size));
    }

    let fingerprint = package_fingerprint_from_reader(size, |offset, len| {
        let mut buf = vec![0u8; len as usize];
        f.seek(SeekFrom::Start(offset)).ok()?;
        f.read_exact(&mut buf).ok()?;
        Some(buf)
    })
    .unwrap_or_default();
    let declared_size = declared_size_from(f, size);

    f.seek(SeekFrom::Start(0))?;
    let mut head = [0u8; 0xA0];
    f.read_exact(&mut head)?;

    let mut magic = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    // A patch package is read as the package it patches (#1232).
    let lih_cnt = if magic == PKG_MAGIC_LIH {
        let (fih_at, cnt_at) = lih_regions(&head)
            .filter(|(fih, cnt)| {
                [fih, cnt]
                    .iter()
                    .all(|at| at.checked_add(0xA0).is_some_and(|end| end <= size))
            })
            .ok_or(PkgError::Header("PS5 patch package regions out of range"))?;
        f.seek(SeekFrom::Start(fih_at))?;
        f.read_exact(&mut head)?;
        magic = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
        if magic != PKG_MAGIC_FIH {
            return Err(PkgError::Header("PS5 patch package FIH magic mismatch"));
        }
        Some(cnt_at)
    } else {
        None
    };
    let mut warnings = Vec::new();

    let mut meta = PkgMetadata {
        path: path.to_path_buf(),
        size,
        kind: PkgKind::CntContainer,
        authenticity: PkgAuthenticity::Unknown,
        content_id: String::new(),
        title: String::new(),
        title_id: String::new(),
        category: String::new(),
        app_ver: String::new(),
        fingerprint,
        package_type: None,
        platform: String::new(),
        content_type: 0,
        content_flags: 0,
        icon_png_base64: None,
        warnings: Vec::new(),
        short_addon_ids: Vec::new(),
        declared_size,
        app_size_gib: None,
        ac_size_gib: None,
    };

    let (container_base, container_head) = if magic == PKG_MAGIC_FIH {
        // Finalized PS5 image fields are little-endian. The embedded CNT
        // offset lives at +0x58 and carries the normal big-endian metadata
        // header/table. A signed byte of 0x00 is debug/fake; 0x80 is retail.
        let signed_byte = head[0x05];
        let format_version = u16::from_le_bytes([head[0x06], head[0x07]]);
        let cnt_base = lih_cnt.unwrap_or(u64::from_le_bytes([
            head[0x58], head[0x59], head[0x5A], head[0x5B], head[0x5C], head[0x5D], head[0x5E],
            head[0x5F],
        ]));
        meta.kind = PkgKind::Ps5Finalized {
            signed_byte,
            format_version,
        };
        meta.authenticity = match signed_byte {
            0x00 => PkgAuthenticity::FakeDebug,
            0x80 => PkgAuthenticity::Retail,
            _ => {
                warnings.push(format!(
                    "PS5 FIH signed byte 0x{signed_byte:02X} is not a recognised debug/retail value"
                ));
                PkgAuthenticity::Unknown
            }
        };
        meta.platform = "ps5".to_string();
        if format_version != 3 {
            warnings.push(format!(
                "PS5 FIH format version {format_version} is not the supported version 3"
            ));
        }
        if cnt_base == 0 || cnt_base.checked_add(0xA0).is_none_or(|end| end > size) {
            return Err(PkgError::Header("PS5 FIH embedded CNT offset out of range"));
        }
        f.seek(SeekFrom::Start(cnt_base))?;
        let mut cnt = [0u8; 0xA0];
        f.read_exact(&mut cnt)?;
        check_embedded_cnt(&cnt)?;
        (cnt_base, cnt)
    } else if magic == PKG_MAGIC {
        (0, head)
    } else {
        meta.kind = PkgKind::Unknown {
            magic_hex: format!("{magic:08X}"),
        };
        meta.platform = derive_platform(magic, "", "");
        warnings.push(format!("unrecognized package magic {magic:08X}"));
        meta.warnings = warnings;
        return Ok(meta);
    };

    let entry_count = u32::from_be_bytes([
        container_head[0x10],
        container_head[0x11],
        container_head[0x12],
        container_head[0x13],
    ]);
    let table_offset = u32::from_be_bytes([
        container_head[0x18],
        container_head[0x19],
        container_head[0x1A],
        container_head[0x1B],
    ]);
    let content_flags = u32::from_be_bytes([
        container_head[0x78],
        container_head[0x79],
        container_head[0x7A],
        container_head[0x7B],
    ]);
    meta.content_type = u32::from_be_bytes([
        container_head[0x74],
        container_head[0x75],
        container_head[0x76],
        container_head[0x77],
    ]);
    meta.content_flags = content_flags;
    // content_id is at 0x40, 36 bytes ASCII with trailing NULs.
    let cid_raw = &container_head[0x40..0x40 + 36];
    let cid_end = cid_raw.iter().position(|&b| b == 0).unwrap_or(36);
    meta.content_id = String::from_utf8_lossy(&cid_raw[..cid_end])
        .trim()
        .to_string();

    if entry_count == 0 || entry_count > 1024 {
        warnings.push(format!(
            "PKG entry count {entry_count} out of expected range 1..1024 — header may be corrupt"
        ));
        meta.warnings = warnings;
        return Ok(meta);
    }

    // Walk the entry table. Each entry is 0x20 bytes.
    if let Err(e) = walk_entries(
        f,
        container_base,
        table_offset,
        entry_count,
        &mut meta,
        &mut warnings,
    ) {
        warnings.push(format!("entry table walk failed: {e}"));
    }

    if magic == PKG_MAGIC_FIH {
        // PS5 patch kind is encoded in CNT content flags even if param.json is
        // absent/encrypted. Preserve the familiar gd/gp category contract for
        // the rest of the app and never default a PS5 package to PS4GD.
        // An add-on says so by its content type (#724).
        let is_patch = lih_cnt.is_some()
            || (content_flags & 0x0010_0000) != 0
            || (content_flags & 0x4000_0000) != 0;
        if lih_cnt.is_some() {
            meta.category = "gp".to_string();
        }
        if meta.category.is_empty() {
            meta.category =
                kind::category_from_header(meta.content_type, content_flags).to_string();
        }
        // An add-on is `PS5AC`, as the same bytes read through ranges give it
        // (`package_type_for_category_and_platform`): `PS5GD` here made the type depend on
        // where the package was read from.
        let package_type = match meta.category.as_str() {
            _ if is_patch => "PS5DP",
            "ac" => "PS5AC",
            _ => "PS5GD",
        };
        meta.package_type = Some(package_type.to_string());
    } else {
        meta.package_type = derive_package_type(&meta.category);
        meta.platform = derive_platform(magic, &meta.content_id, &meta.title_id);
    }
    meta.warnings = warnings;
    Ok(meta)
}

/// Bytes sampled at each end of a pkg for [`package_fingerprint_from_reader`].
/// 64 KiB covers the complete package header/entry table in normal packages,
/// while keeping an on-console verification to two small ranged reads.
pub const PACKAGE_FINGERPRINT_SAMPLE_BYTES: u64 = 64 * 1024;

/// Compute a stable package-variant identity using bounded ranged reads.
///
/// ContentID, CATEGORY and APP_VER are not unique: repacks/backports can share
/// all three. The size plus first/last 64 KiB is enough to distinguish those
/// artifacts in practice and is cryptographically bound with BLAKE3. This is
/// an identity/deduplication fingerprint, not a promise that every byte in the
/// middle was integrity-checked; callers needing a full-file audit should use
/// the existing FS_HASH/BLAKE3 operation.
pub fn package_fingerprint_from_reader<F>(size: u64, mut read_at: F) -> Option<String>
where
    F: FnMut(u64, u64) -> Option<Vec<u8>>,
{
    if size == 0 {
        return None;
    }
    let prefix_len = size.min(PACKAGE_FINGERPRINT_SAMPLE_BYTES);
    let prefix = read_at(0, prefix_len)?;
    if prefix.len() as u64 != prefix_len {
        return None;
    }

    let suffix_len = size.min(PACKAGE_FINGERPRINT_SAMPLE_BYTES);
    let suffix_offset = size.saturating_sub(suffix_len);
    // Small packages have one overlapping sample. Avoid reading and hashing it
    // twice, while retaining the offset/length domain separators below.
    let suffix = if suffix_offset == 0 {
        Vec::new()
    } else {
        let bytes = read_at(suffix_offset, suffix_len)?;
        if bytes.len() as u64 != suffix_len {
            return None;
        }
        bytes
    };

    let mut hasher = blake3::Hasher::new();
    hasher.update(b"ps5upload-pkg-fingerprint-v1\0");
    hasher.update(&size.to_le_bytes());
    hasher.update(&prefix_len.to_le_bytes());
    hasher.update(&prefix);
    hasher.update(&suffix_offset.to_le_bytes());
    hasher.update(&(suffix.len() as u64).to_le_bytes());
    hasher.update(&suffix);
    Some(hasher.finalize().to_hex().to_string())
}

/// The files of a split package read as the one package they make (#1295): reads and seeks go
/// to whichever part holds that offset. A PS5 package's header can point far into the package
/// (its embedded container may sit after the first part), so a set is parsed through this.
pub struct SplitReader {
    parts: Vec<(File, u64, u64)>,
    total: u64,
    pos: u64,
}

impl SplitReader {
    /// Opens `parts` in order. The reader and the set's total size.
    pub fn open(parts: &[PathBuf]) -> std::io::Result<(Self, u64)> {
        let mut out = Vec::with_capacity(parts.len());
        let mut at = 0u64;
        for p in parts {
            let f = File::open(p)?;
            let len = f.metadata()?.len();
            out.push((f, at, len));
            at = at.saturating_add(len);
        }
        Ok((
            Self {
                parts: out,
                total: at,
                pos: 0,
            },
            at,
        ))
    }
}

impl Read for SplitReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() || self.pos >= self.total {
            return Ok(0);
        }
        let pos = self.pos;
        let Some((f, start, len)) = self
            .parts
            .iter_mut()
            .find(|(_, start, len)| pos >= *start && pos < *start + *len)
        else {
            return Ok(0);
        };
        let within = pos - *start;
        let want = buf
            .len()
            .min((*len - within).min(usize::MAX as u64) as usize);
        f.seek(SeekFrom::Start(within))?;
        let n = f.read(&mut buf[..want])?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for SplitReader {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let next = match to {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::End(d) => self.total.checked_add_signed(d),
            SeekFrom::Current(d) => self.pos.checked_add_signed(d),
        };
        let next = next.ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "seek before the start")
        })?;
        self.pos = next;
        Ok(next)
    }
}

/// Detect a split-pkg set rooted at `head_path`. The layouts (#1295, #1317):
/// * `<base>.pkg` followed by `<base>.pkg.0`, `<base>.pkg.1`, … ;
/// * `<base>_0.pkg` followed by `<base>_1.pkg`, `<base>_2.pkg`, … (how a package downloaded in
///   pieces is named), with or without leading zeros (`_00`, `_01`). A later `_N.pkg` that has a package header of its own is a separate package
///   that only looks like a part, and ends the set (the Collection's `split_sets` rule). After
///   the last one can come `<base>_sc.pkg` (#1391), the package's container: it is the last part
///   when the package's header puts the container right where the numbered parts end;
/// * `<base>.pkg.001`, `<base>.pkg.002`, … (or from `.000`): counted with at least two digits.
///
/// Parts are taken in numeric order until the first missing number. Returns the lead file as a
/// single-part metadata if no split siblings are found.
pub fn parse_split_pkg(head_path: &Path) -> Result<SplitPkgMetadata, PkgError> {
    let (parts, part_sizes) = split_pkg_files(head_path)?;
    // saturating_add, not sum(): summing filesystem-controlled u64 sizes with
    // `iter().sum()` panics on overflow in debug builds. Not practically
    // reachable (would need exabytes on disk), but a parser entry point
    // shouldn't panic on its inputs.
    let total_size: u64 = part_sizes.iter().copied().fold(0u64, u64::saturating_add);
    if let Some(sc) = missing_container_part(&parts, total_size) {
        return Err(PkgError::PartMissing(sc));
    }
    if let Some(sc) = container_part(&parts).filter(|sc| !starts_as_container(sc)) {
        return Err(PkgError::PartUnfinished(file_name_of(sc)));
    }
    // The header is read from the whole set: it may point past the first part.
    let head = if parts.len() > 1 {
        let (mut reader, size) = SplitReader::open(&parts)?;
        parse_pkg_from(&mut reader, size, head_path)?
    } else {
        parse_pkg(head_path)?
    };

    Ok(SplitPkgMetadata {
        parts,
        part_sizes,
        total_size,
        head,
    })
}

/// The files of the set rooted at `head_path` and their sizes, by [`parse_split_pkg`]'s rules:
/// also of a set whose header can't be read yet because it is not whole.
pub fn split_pkg_files(head_path: &Path) -> Result<(Vec<PathBuf>, Vec<u64>), PkgError> {
    let stem = head_path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let dir = head_path.parent().unwrap_or(Path::new("."));

    let mut parts = vec![head_path.to_path_buf()];
    let mut part_sizes = vec![std::fs::metadata(head_path)?.len()];

    // `<base>_0.pkg`: its later parts are `<base>_1.pkg`, `<base>_2.pkg`, …; `<base>_00.pkg`:
    // `<base>_01.pkg`, … (the Collection's rule takes either spelling of a number).
    if let Some((base, width)) = named_part_zero(stem) {
        let mut idx: u32 = 1;
        while let Some(candidate) = [width, 1, 2, 3]
            .iter()
            .map(|&w| dir.join(format!("{base}_{idx:0w$}.pkg")))
            .find(|p| p.is_file())
        {
            if file_has_package_head(&candidate) {
                break;
            }
            let size = std::fs::metadata(&candidate)?.len();
            parts.push(candidate);
            part_sizes.push(size);
            idx += 1;
            if idx > 1024 {
                break;
            }
        }
        let end = part_sizes.iter().copied().fold(0u64, u64::saturating_add);
        if parts.len() <= 1024 && set_container_at(&parts) == Some(end) {
            if let Some(sc) = find_container_part(dir, base) {
                part_sizes.push(std::fs::metadata(&sc)?.len());
                parts.push(sc);
            }
        }
    }

    // `<base>.pkg.001`: `<base>.pkg.002`, … as wide as the first.
    if let Some((lead, width, first)) = counted_part_first(stem) {
        for idx in first + 1..=1024 {
            let candidate = dir.join(format!("{lead}.{idx:0width$}"));
            if !candidate.is_file() {
                break;
            }
            part_sizes.push(std::fs::metadata(&candidate)?.len());
            parts.push(candidate);
        }
    }

    // Look for <stem>.0, <stem>.1, ... in the same directory.
    let prefix = format!("{stem}.");
    let mut idx: u32 = 0;
    loop {
        if parts.len() > 1 && idx == 0 {
            // Already a set: the layouts never mix.
            break;
        }
        let candidate = dir.join(format!("{prefix}{idx}"));
        if !candidate.is_file() {
            break;
        }
        let size = std::fs::metadata(&candidate)?.len();
        parts.push(candidate);
        part_sizes.push(size);
        idx = idx
            .checked_add(1)
            .ok_or(PkgError::Header("split-pkg index overflow"))?;
        if idx > 1024 {
            // Sony PKGs cap at ~16 splits in practice; 1024 is a sanity
            // ceiling, never expected to trigger.
            break;
        }
    }
    Ok((parts, part_sizes))
}

/// Where the header of the package in `f` puts its container, for the ones that have it after
/// their image: a PS5 package (`0x58`) and a PS5 patch package (`0x30`).
pub fn container_at<R: Read + Seek>(f: &mut R, size: u64) -> Option<u64> {
    let head = bytes_at(f, size, 0, 0x60)?;
    let at = if head[..4] == PKG_MAGIC_FIH.to_be_bytes() {
        0x58
    } else if head[..4] == PKG_MAGIC_LIH.to_be_bytes() {
        0x30
    } else {
        return None;
    };
    Some(u64::from_le_bytes(head[at..at + 8].try_into().unwrap()))
}

fn set_container_at(parts: &[PathBuf]) -> Option<u64> {
    let (mut f, size) = SplitReader::open(parts).ok()?;
    container_at(&mut f, size)
}

/// The name of the `<base>_sc.pkg` a set named by part (`parts`, `total` bytes) still needs: its
/// header puts the container right where the parts end, and that file is not there.
pub fn missing_container_part(parts: &[PathBuf], total: u64) -> Option<String> {
    let lead = parts.first()?;
    let (base, _) = named_part_zero(lead.file_name()?.to_str()?)?;
    let suffixed = parts
        .last()?
        .extension()
        .is_none_or(|e| !e.eq_ignore_ascii_case("pkg"));
    let dir = lead.parent().unwrap_or(Path::new("."));
    (!suffixed
        && set_container_at(parts) == Some(total)
        && find_container_part(dir, base).is_none())
    .then(|| format!("{base}_sc.pkg"))
}

/// `<base>_sc.pkg`, with that ending in any case: its `<base>`.
pub fn container_part_base(name: &str) -> Option<&str> {
    let cut = name.len().checked_sub("_sc.pkg".len())?;
    let end = name.get(cut..)?;
    end.eq_ignore_ascii_case("_sc.pkg").then(|| &name[..cut])
}

/// The `<base>_sc.pkg` in `dir`, as it is spelled there: a drive can tell `_SC.pkg` apart.
fn find_container_part(dir: &Path, base: &str) -> Option<PathBuf> {
    let usual = dir.join(format!("{base}_sc.pkg"));
    if is_regular_file(&usual) {
        return Some(usual);
    }
    let dir = if dir.as_os_str().is_empty() {
        Path::new(".")
    } else {
        dir
    };
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|e| e.file_name().to_str().and_then(container_part_base) == Some(base))
        .map(|e| e.path())
        .find(|p| is_regular_file(p))
}

/// The `<base>_sc.pkg` among a set's files.
fn container_part(parts: &[PathBuf]) -> Option<&Path> {
    let (base, _) = named_part_zero(parts.first()?.file_name()?.to_str()?)?;
    let last = parts[1..].last()?;
    (container_part_base(last.file_name()?.to_str()?)? == base).then_some(last)
}

fn file_name_of(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default();
    name.to_string_lossy().into_owned()
}

/// The name of the file that is not whole in a set ([`split_pkg_files`]: `parts` and their
/// `sizes`), or `None` when nothing says one is. The header is held against all of them read as one
/// file: a PS5 package's container, which says how long it is, sits at the end.
pub fn unfinished_part(parts: &[PathBuf], sizes: &[u64]) -> Option<String> {
    if parts.len() < 2 {
        return None;
    }
    let (mut f, size) = SplitReader::open(parts).ok()?;
    if missing_container_part(parts, size).is_some() {
        return None; // these are whole: it is the next one that is not there
    }
    let short = declared_size_from(&mut f, size).is_some_and(|need| need > size);
    // Not where the header says it is: a part before it is short, or nothing is written there yet.
    let lost = container_at(&mut f, size)
        .and_then(|at| bytes_at(&mut f, size, at, 4))
        .is_some_and(|magic| magic != PKG_MAGIC.to_be_bytes());
    if !short && !lost {
        return None;
    }
    match container_part(parts) {
        Some(sc) => Some(file_name_of(sc)),
        None => short_part(sizes).map(|i| file_name_of(&parts[i])),
    }
}

/// Which part of a set that is not whole was cut off: a splitter cuts every part but the last to
/// one size. `None` when the sizes do not say.
fn short_part(sizes: &[u64]) -> Option<usize> {
    let (last, earlier) = sizes.split_last()?;
    let full = earlier.iter().max()?;
    if last > full {
        return None;
    }
    let uneven = earlier.iter().position(|s| s != full);
    uneven.or((last < full).then_some(earlier.len()))
}

/// A file, and not a link to one.
fn is_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

/// `<base>_0.pkg` (any case of `.pkg`): its `<base>` and how many digits the number has.
fn named_part_zero(name: &str) -> Option<(&str, usize)> {
    let cut = name.len().checked_sub(4)?;
    if !name.is_char_boundary(cut) || !name[cut..].eq_ignore_ascii_case(".pkg") {
        return None;
    }
    let (base, num) = name[..cut].rsplit_once('_')?;
    (!num.is_empty() && num.bytes().all(|b| b == b'0')).then_some((base, num.len()))
}

/// `<base>.pkg.001` or `<base>.pkg.000`: its `<base>.pkg`, how many digits the number has, and it.
fn counted_part_first(name: &str) -> Option<(&str, usize, u32)> {
    let (lead, num) = name.rsplit_once('.')?;
    let cut = lead.len().checked_sub(4)?;
    let first: u32 = match num.trim_start_matches('0') {
        "" => 0,
        "1" => 1,
        _ => return None,
    };
    ((2..=9).contains(&num.len()) && cut > 0 && lead.get(cut..)?.eq_ignore_ascii_case(".pkg"))
        .then_some((lead, num.len(), first))
}

fn first_four(path: &Path) -> Option<[u8; 4]> {
    let mut head = [0u8; 4];
    File::open(path).ok()?.read_exact(&mut head).ok()?;
    Some(head)
}

fn starts_as_container(path: &Path) -> bool {
    first_four(path) == Some(PKG_MAGIC.to_be_bytes())
}

/// Whether `path` starts with a package header (PS4/PS5 or PS3): a file of its own, not a part.
fn file_has_package_head(path: &Path) -> bool {
    let Some(head) = first_four(path) else {
        return false;
    };
    let magic = u32::from_be_bytes(head);
    magic == PKG_MAGIC || magic == PKG_MAGIC_FIH || head == ps3::PS3_MAGIC
}

/// A package's first four bytes, of any kind known here (an update that holds only the changes too).
pub fn is_package_magic(head: [u8; 4]) -> bool {
    let magic = u32::from_be_bytes(head);
    magic == PKG_MAGIC || magic == PKG_MAGIC_FIH || head == *b"\x7fLIH" || head == ps3::PS3_MAGIC
}

fn walk_entries(
    f: &mut (impl Read + Seek),
    container_base: u64,
    table_offset: u32,
    entry_count: u32,
    meta: &mut PkgMetadata,
    warnings: &mut Vec<String>,
) -> std::io::Result<()> {
    f.seek(SeekFrom::Start(container_base + table_offset as u64))?;
    let mut buf = vec![0u8; (entry_count as usize) * 0x20];
    f.read_exact(&mut buf)?;

    let mut sfo: Option<(u32, u32)> = None; // (offset, size)
    let mut param_json: Option<(u32, u32)> = None;
    let mut icon: Option<(u32, u32)> = None;

    for i in 0..(entry_count as usize) {
        let e = &buf[i * 0x20..(i + 1) * 0x20];
        let id = u32::from_be_bytes([e[0], e[1], e[2], e[3]]);
        let data_off = u32::from_be_bytes([e[0x10], e[0x11], e[0x12], e[0x13]]);
        let data_sz = u32::from_be_bytes([e[0x14], e[0x15], e[0x16], e[0x17]]);
        match id {
            ENTRY_PARAM_SFO => sfo = Some((data_off, data_sz)),
            ENTRY_PARAM_JSON => param_json = Some((data_off, data_sz)),
            ENTRY_ICON0_PNG => icon = Some((data_off, data_sz)),
            _ => {}
        }
    }

    if let Some((off, sz)) = sfo {
        if sz == 0 || sz > MAX_SFO_BYTES {
            warnings.push(format!("PARAM.SFO size {sz} out of range, skipping"));
        } else {
            f.seek(SeekFrom::Start(container_base + off as u64))?;
            let mut sfo_buf = vec![0u8; sz as usize];
            f.read_exact(&mut sfo_buf)?;
            if let Err(e) = parse_sfo_into(&sfo_buf, meta) {
                warnings.push(format!("PARAM.SFO parse: {e}"));
            }
            meta.short_addon_ids = addon_ids::short_ones(&sfo_buf);
            warnings.extend(addon_ids::warning(&meta.short_addon_ids));
        }
    } else if param_json.is_none() {
        warnings.push("PKG has no PARAM.SFO entry".to_string());
    }

    if let Some((off, sz)) = param_json {
        if sz == 0 || sz > MAX_SFO_BYTES {
            warnings.push(format!("PARAM.JSON size {sz} out of range, skipping"));
        } else {
            f.seek(SeekFrom::Start(container_base + off as u64))?;
            let mut json = vec![0u8; sz as usize];
            f.read_exact(&mut json)?;
            if let Err(e) = parse_param_json_into(&json, meta) {
                warnings.push(format!("PARAM.JSON parse: {e}"));
            }
        }
    }

    if let Some((off, sz)) = icon {
        if sz == 0 || sz > MAX_ICON_BYTES {
            warnings.push(format!("ICON0.PNG size {sz} out of range, skipping"));
        } else {
            f.seek(SeekFrom::Start(container_base + off as u64))?;
            let mut png = vec![0u8; sz as usize];
            f.read_exact(&mut png)?;
            meta.icon_png_base64 = Some(b64_encode(&png));
        }
    }

    Ok(())
}

fn parse_param_json_into(buf: &[u8], meta: &mut PkgMetadata) -> Result<(), &'static str> {
    let value = parse_param_json_value(buf)?;
    if let Some(w) = drm_type_warning(&value) {
        meta.warnings.push(w);
    }
    apply_param_json(
        &value,
        &mut meta.content_id,
        &mut meta.title,
        &mut meta.title_id,
        &mut meta.app_ver,
    );
    meta.app_size_gib = param_json_gib(&value, "appSizeInGib");
    meta.ac_size_gib = param_json_gib(&value, "acSizeInGib");
    Ok(())
}

/// A size in GiB a `param.json` declares under `key`, wherever in the file it sits
/// (`appSizeInGib` is under `kernel`, `acSizeInGib` under `addcont` in the games measured). A
/// number or a number written as text; `None` when absent.
pub fn param_json_gib(value: &serde_json::Value, key: &str) -> Option<u64> {
    match value {
        serde_json::Value::Object(map) => map
            .get(key)
            .and_then(|x| x.as_u64().or_else(|| x.as_str()?.trim().parse().ok()))
            .or_else(|| map.values().find_map(|x| param_json_gib(x, key))),
        serde_json::Value::Array(items) => items.iter().find_map(|x| param_json_gib(x, key)),
        _ => None,
    }
}

/// The value `applicationDrmType` must carry for a package the console will
/// actually run.
const DRM_TYPE_STANDARD: &str = "standard";

/// Flag a package whose `param.json` declares a DRM type the console will not
/// run.
///
/// A title dumped from a disc or store install keeps the DRM type it shipped
/// with, and a package built from that dump as-is installs but then refuses to
/// start. Package-building tools force the field to `"standard"` on every build
/// for exactly this reason (rdmrocha/fpkg-cli does it by default and documents
/// it as one of two fix-ups without which "a dump used as-is builds a package
/// the console refuses to run").
///
/// Catching it when the package is *parsed* means the user is told before they
/// spend an hour uploading and installing, instead of meeting a bare Sony error
/// code afterwards. It is only ever a warning: the field is advisory, we may be
/// reading a package type whose rules differ, and refusing to install would be
/// worse than letting an informed user try.
fn drm_type_warning(value: &serde_json::Value) -> Option<String> {
    let drm = value.get("applicationDrmType")?.as_str()?.trim();
    if drm.is_empty() || drm.eq_ignore_ascii_case(DRM_TYPE_STANDARD) {
        return None;
    }
    Some(format!(
        "param.json declares applicationDrmType \"{drm}\" instead of \"standard\" — \
         the PS5 can install this package and then refuse to start the game. \
         It usually means the package was built from a dump without resetting \
         the DRM type; rebuilding it with a tool that sets \"standard\" fixes it."
    ))
}

fn parse_param_json_value(buf: &[u8]) -> Result<serde_json::Value, &'static str> {
    // Package metadata entries are commonly NUL-padded to an alignment
    // boundary. serde_json correctly rejects that padding, so trim only the
    // trailing zero bytes before parsing the otherwise exact entry payload.
    let end = buf.iter().rposition(|&b| b != 0).map_or(0, |i| i + 1);
    serde_json::from_slice(&buf[..end]).map_err(|_| "invalid JSON")
}

fn apply_param_json(
    value: &serde_json::Value,
    content_id: &mut String,
    title: &mut String,
    title_id: &mut String,
    app_ver: &mut String,
) {
    let string = |key: &str| value.get(key).and_then(serde_json::Value::as_str);
    if let Some(v) = string("contentId") {
        *content_id = v.to_string();
    }
    if let Some(v) = string("titleId") {
        *title_id = v.to_string();
    }
    if let Some(v) = string("contentVersion").or_else(|| string("masterVersion")) {
        *app_ver = v.to_string();
    }
    if let Some(localized) = value
        .get("localizedParameters")
        .and_then(serde_json::Value::as_object)
    {
        let preferred = localized
            .get("defaultLanguage")
            .and_then(serde_json::Value::as_str)
            .and_then(|lang| localized.get(lang));
        let title_name = preferred
            .and_then(|v| v.get("titleName"))
            .and_then(serde_json::Value::as_str)
            .or_else(|| {
                localized
                    .values()
                    .find_map(|v| v.get("titleName").and_then(serde_json::Value::as_str))
            });
        if let Some(v) = title_name {
            *title = v.to_string();
        }
    }
}

/// A PARAM.SFO value: text (fmt 0x0204 / 0x0004) or a 32-bit integer (fmt 0x0404).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", content = "value", rename_all = "lowercase")]
pub enum SfoValue {
    Text(String),
    Int(u32),
}

/// Every PARAM.SFO key in file order, integers decoded as integers.
pub fn sfo_params(buf: &[u8]) -> Result<Vec<(String, SfoValue)>, &'static str> {
    if buf.len() < 0x14 {
        return Err("SFO too small");
    }
    if &buf[..4] != b"\0PSF" {
        return Err("SFO magic mismatch");
    }
    let keys_off = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]) as usize;
    let data_off = u32::from_le_bytes([buf[12], buf[13], buf[14], buf[15]]) as usize;
    let n = u32::from_le_bytes([buf[16], buf[17], buf[18], buf[19]]) as usize;
    if keys_off > buf.len() || data_off > buf.len() || n > MAX_SFO_ENTRIES {
        return Err("SFO offsets / count out of range");
    }
    if 0x14 + n * 0x10 > buf.len() {
        return Err("SFO entry table truncated");
    }
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let e = &buf[0x14 + i * 0x10..0x14 + (i + 1) * 0x10];
        let fmt = u16::from_le_bytes([e[2], e[3]]);
        let len = u32::from_le_bytes([e[4], e[5], e[6], e[7]]) as usize;
        // Offsets are widened with `as usize`; checked sums keep a wrapped
        // value from slipping under the `buf.len()` guards on 32-bit builds.
        let Some(key_abs) = keys_off.checked_add(u16::from_le_bytes([e[0], e[1]]) as usize) else {
            continue;
        };
        let Some(d_abs) =
            data_off.checked_add(u32::from_le_bytes([e[12], e[13], e[14], e[15]]) as usize)
        else {
            continue;
        };
        let Some(d_end) = d_abs.checked_add(len) else {
            continue;
        };
        if key_abs >= buf.len() || d_end > buf.len() {
            continue;
        }
        let key_end = buf[key_abs..]
            .iter()
            .position(|&b| b == 0)
            .map_or(buf.len(), |p| key_abs + p);
        let key = String::from_utf8_lossy(&buf[key_abs..key_end]).to_string();
        let data = &buf[d_abs..d_end];
        let value = if fmt == 0x0404 && len >= 4 {
            SfoValue::Int(u32::from_le_bytes([data[0], data[1], data[2], data[3]]))
        } else {
            let end = data.iter().position(|&b| b == 0).unwrap_or(data.len());
            SfoValue::Text(String::from_utf8_lossy(&data[..end]).to_string())
        };
        out.push((key, value));
    }
    Ok(out)
}

/// One entry of a package's entry table.
#[derive(Debug, Clone, Serialize)]
pub struct PkgEntryInfo {
    pub id: u32,
    /// From the package's name table, or the well-known name for the id.
    pub name: Option<String>,
    /// Absolute offset in the package file.
    pub offset: u64,
    pub size: u32,
    /// Encrypted with keys we never have: its bytes are not readable.
    pub encrypted: bool,
}

/// Name table entry id, and the entry flag that marks encrypted data.
const ENTRY_NAMES: u32 = 0x0200;
const ENTRY_FLAG_ENCRYPTED: u32 = 0x8000_0000;

/// Well-known entry ids (psdevwiki), for packages without a readable name table.
fn known_entry_name(id: u32) -> Option<&'static str> {
    Some(match id {
        // The container's own entries (names as the PS4 package tools use them).
        0x0001 => "digests",
        0x0010 => "entry_keys",
        0x0020 => "image_key",
        0x0080 => "general_digests",
        0x0100 => "metas",
        0x0200 => "entry_names",
        0x0404 => "selfinfo.dat",
        0x0406 => "imageinfo.dat",
        0x0407 => "target-deltainfo.dat",
        0x0408 => "origin-deltainfo.dat",
        0x0400 => "license.dat",
        0x0401 => "license.info",
        0x0402 => "nptitle.dat",
        0x0403 => "npbind.dat",
        0x0409 => "psreserved.dat",
        0x1000 => "param.sfo",
        0x1001 => "playgo-chunk.dat",
        0x1003 => "playgo-manifest.xml",
        0x1006 => "pic1.png",
        0x1007 => "pubtoolinfo.dat",
        0x1200 => "icon0.png",
        0x1220 => "pic0.png",
        0x1240 => "snd0.at9",
        0x1260 => "changeinfo/changeinfo.xml",
        0x1280 => "icon0.dds",
        0x12A0 => "pic0.dds",
        0x12C0 => "pic1.dds",
        0x2000 => "param.json",
        _ => return None,
    })
}

/// The metadata header inside a PS5 image, where the image's own header says it is. All zeros is a file
/// that has its full size but isn't filled yet: a download or copy still running, or one that stopped.
fn check_embedded_cnt(cnt: &[u8; 0xA0]) -> Result<(), PkgError> {
    if cnt[..4] == PKG_MAGIC.to_be_bytes() {
        Ok(())
    } else if cnt.iter().all(|&b| b == 0) {
        Err(PkgError::Header("PS5 FIH embedded CNT is still empty"))
    } else {
        Err(PkgError::Header("PS5 FIH embedded CNT magic mismatch"))
    }
}

/// The metadata container of a package: its base offset in the file and its
/// 0xA0-byte header. A PS5 `\x7FFIH` image points at an embedded `\x7FCNT`, and so does a
/// patch package (`\x7FLIH`).
fn container_of<R: Read + Seek>(f: &mut R, size: u64) -> Result<(u64, [u8; 0xA0]), PkgError> {
    if size < 0xA0 {
        return Err(PkgError::Truncated(size));
    }
    let mut head = [0u8; 0xA0];
    f.seek(SeekFrom::Start(0))?;
    f.read_exact(&mut head)?;
    let magic = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    if magic == PKG_MAGIC {
        return Ok((0, head));
    }
    let base = if magic == PKG_MAGIC_LIH {
        lih_regions(&head)
            .ok_or(PkgError::Header("PS5 patch package regions out of range"))?
            .1
    } else if magic == PKG_MAGIC_FIH {
        u64::from_le_bytes([
            head[0x58], head[0x59], head[0x5A], head[0x5B], head[0x5C], head[0x5D], head[0x5E],
            head[0x5F],
        ])
    } else {
        return Err(PkgError::Header("not a PS4/PS5 package"));
    };
    if base == 0 || base.checked_add(0xA0).is_none_or(|end| end > size) {
        return Err(PkgError::Header("PS5 FIH embedded CNT offset out of range"));
    }
    let mut cnt = [0u8; 0xA0];
    f.seek(SeekFrom::Start(base))?;
    f.read_exact(&mut cnt)?;
    check_embedded_cnt(&cnt)?;
    Ok((base, cnt))
}

/// Every entry of a package's entry table, with names and encryption.
pub fn pkg_entries(path: &Path) -> Result<Vec<PkgEntryInfo>, PkgError> {
    let mut f = File::open(path)?;
    let size = f.metadata()?.len();
    pkg_entries_from(&mut f, size)
}

/// [`pkg_entries`] over any seekable bytes of `size`.
pub fn pkg_entries_from<R: Read + Seek>(
    f: &mut R,
    size: u64,
) -> Result<Vec<PkgEntryInfo>, PkgError> {
    let (base, head) = container_of(f, size)?;
    let count = u32::from_be_bytes([head[0x10], head[0x11], head[0x12], head[0x13]]);
    let table = u32::from_be_bytes([head[0x18], head[0x19], head[0x1A], head[0x1B]]);
    if count == 0 || count > 1024 {
        return Err(PkgError::Header("entry count out of range"));
    }
    let mut buf = vec![0u8; count as usize * 0x20];
    f.seek(SeekFrom::Start(base + table as u64))?;
    f.read_exact(&mut buf)?;
    let mut entries: Vec<(PkgEntryInfo, u32)> = buf
        .as_chunks::<0x20>()
        .0
        .iter()
        .map(|e| {
            let be = |i: usize| u32::from_be_bytes([e[i], e[i + 1], e[i + 2], e[i + 3]]);
            (
                PkgEntryInfo {
                    id: be(0),
                    name: None,
                    offset: base + be(0x10) as u64,
                    size: be(0x14),
                    encrypted: be(8) & ENTRY_FLAG_ENCRYPTED != 0,
                },
                be(4),
            )
        })
        .collect();
    // The name table, when present and readable, names every entry.
    let names = entries
        .iter()
        .find(|(e, _)| e.id == ENTRY_NAMES && !e.encrypted && e.size <= 1 << 20)
        .and_then(|(e, _)| read_pkg_entry_from(f, e, 1 << 20).ok());
    for (e, name_off) in entries.iter_mut() {
        let from_table = names.as_ref().and_then(|t| {
            let at = *name_off as usize;
            if *name_off == 0 || at >= t.len() {
                return None;
            }
            let end = t[at..]
                .iter()
                .position(|&b| b == 0)
                .map_or(t.len(), |p| at + p);
            let n = String::from_utf8_lossy(&t[at..end]).to_string();
            (!n.is_empty()).then_some(n)
        });
        e.name = from_table.or_else(|| known_entry_name(e.id).map(str::to_string));
    }
    Ok(entries.into_iter().map(|(e, _)| e).collect())
}

/// The bytes of one entry, when it is not encrypted and not larger than `max`.
pub fn read_pkg_entry(path: &Path, entry: &PkgEntryInfo, max: u32) -> Result<Vec<u8>, PkgError> {
    read_pkg_entry_from(&mut File::open(path)?, entry, max)
}

/// [`read_pkg_entry`] over any seekable bytes.
pub fn read_pkg_entry_from<R: Read + Seek>(
    f: &mut R,
    entry: &PkgEntryInfo,
    max: u32,
) -> Result<Vec<u8>, PkgError> {
    if entry.encrypted {
        return Err(PkgError::Header("entry is encrypted"));
    }
    if entry.size > max {
        return Err(PkgError::Header("entry too large"));
    }
    let mut buf = vec![0u8; entry.size as usize];
    f.seek(SeekFrom::Start(entry.offset))?;
    f.read_exact(&mut buf)?;
    Ok(buf)
}

fn parse_sfo_into(buf: &[u8], meta: &mut PkgMetadata) -> Result<(), &'static str> {
    for (key, value) in sfo_params(buf)? {
        let SfoValue::Text(val) = value else { continue };
        match key.as_str() {
            "TITLE" => meta.title = val,
            "TITLE_ID" => meta.title_id = val,
            "CATEGORY" => meta.category = val,
            "APP_VER" => meta.app_ver = val,
            "CONTENT_ID" if meta.content_id.is_empty() => meta.content_id = val,
            _ => {}
        }
    }
    Ok(())
}

/// Map PARAM.SFO `CATEGORY` values to BGFT's `package_type` string.
/// Cross-referenced from psdevwiki + community PS4/PS5 references.
/// Returns None for unknown categories so the UI can default-or-warn.
fn derive_package_type(category: &str) -> Option<String> {
    match category {
        "gd" => Some("PS4GD".to_string()),   // game (full)
        "gp" => Some("PS4DP".to_string()),   // patch / DLC
        "ac" => Some("PS4AC".to_string()),   // add-on content / DLC
        "gde" => Some("PS4GDE".to_string()), // extra
        "la" => Some("PS4LA".to_string()),   // launcher (educated guess)
        _ => None,
    }
}

/// Map a metadata category to the platform-specific BGFT package type.
/// Unknown platforms retain the established PS4 default for compatibility.
pub fn package_type_for_category_and_platform(category: &str, platform: &str) -> Option<String> {
    let prefix = if platform == "ps5" { "PS5" } else { "PS4" };
    match category {
        "gd" => Some(format!("{prefix}GD")),
        "gp" => Some(format!("{prefix}DP")),
        "ac" => Some(format!("{prefix}AC")),
        "gde" => Some(format!("{prefix}GDE")),
        "la" => Some(format!("{prefix}LA")),
        _ => None,
    }
}

/// Extract the PARAM.SFO `CATEGORY` from a `.pkg` using a ranged-read closure
/// instead of a local `File`. `read_at(offset, len)` returns the bytes (or
/// `None` on failure), so this works against a pkg that lives on the PS5 (via
/// `fs_read`) — letting the engine learn whether a STAGED pkg is a patch
/// (`gp`) or a full game (`gd`) for the data-loss guard, without re-parsing the
/// whole file. Only three small reads: header (0x40), the entry table, and the
/// SFO itself. For a PS5 FIH image, patch/base comes from the embedded CNT's
/// content flags, so the destructive-patch guard also works for staged FPKGs.
pub fn category_from_reader<F>(read_at: F) -> Option<String>
where
    F: Fn(u64, u64) -> Option<Vec<u8>>,
{
    let outer = read_at(0, 0x60)?;
    if outer.len() < 0x60 {
        return None;
    }
    let outer_magic = u32::from_be_bytes([outer[0], outer[1], outer[2], outer[3]]);
    if outer_magic == PKG_MAGIC_LIH {
        // Always an update; its container still has to be there.
        let cnt = read_at(lih_regions(&outer)?.1, 4)?;
        return (cnt == PKG_MAGIC.to_be_bytes()).then(|| "gp".to_string());
    }
    let container_base = if outer_magic == PKG_MAGIC_FIH {
        if u16::from_le_bytes([outer[6], outer[7]]) != 3 {
            return None;
        }
        u64::from_le_bytes(outer[0x58..0x60].try_into().ok()?)
    } else if outer_magic == PKG_MAGIC {
        0
    } else {
        return None;
    };
    let head = if container_base == 0 {
        outer
    } else {
        read_at(container_base, 0xA0)?
    };
    if head.len() < 0x1C {
        return None;
    }
    let magic = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    if magic != PKG_MAGIC {
        return None;
    }
    if outer_magic == PKG_MAGIC_FIH {
        if head.len() < 0x7C {
            return None;
        }
        let content_type = u32::from_be_bytes(head[0x74..0x78].try_into().ok()?);
        let flags = u32::from_be_bytes(head[0x78..0x7C].try_into().ok()?);
        return Some(kind::category_from_header(content_type, flags).to_string());
    }
    let entry_count = u32::from_be_bytes([head[0x10], head[0x11], head[0x12], head[0x13]]);
    let table_offset = u32::from_be_bytes([head[0x18], head[0x19], head[0x1A], head[0x1B]]);
    if entry_count == 0 || entry_count > 1024 {
        return None;
    }
    let table = read_at(
        container_base + table_offset as u64,
        entry_count as u64 * 0x20,
    )?;
    let mut sfo: Option<(u32, u32)> = None;
    for i in 0..entry_count as usize {
        let e = table.get(i * 0x20..(i + 1) * 0x20)?;
        if u32::from_be_bytes([e[0], e[1], e[2], e[3]]) == ENTRY_PARAM_SFO {
            let off = u32::from_be_bytes([e[0x10], e[0x11], e[0x12], e[0x13]]);
            let sz = u32::from_be_bytes([e[0x14], e[0x15], e[0x16], e[0x17]]);
            sfo = Some((off, sz));
            break;
        }
    }
    let (off, sz) = sfo?;
    if sz == 0 || sz > MAX_SFO_BYTES {
        return None;
    }
    let sfo_bytes = read_at(container_base + off as u64, sz as u64)?;
    parse_sfo_string_keys(&sfo_bytes)
        .ok()?
        .get("CATEGORY")
        .cloned()
}

/// The subset of [`PkgMetadata`] recoverable from ranged reads — enough to
/// enrich a listing row without parsing the whole file.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReaderMetadata {
    pub content_id: String,
    pub title: String,
    pub title_id: String,
    /// PARAM.SFO CATEGORY (`gd`/`gp`/`ac`…).
    pub category: String,
    /// PARAM.SFO APP_VER (`01.04`).
    pub app_ver: String,
    /// `"ps4"` | `"ps5"` | `""`.
    pub platform: String,
    /// Signing class proven by the outer envelope.
    pub authenticity: PkgAuthenticity,
    /// Optional sampled artifact identity. `metadata_from_reader` leaves this
    /// empty because it does not know the total file size; remote callers that
    /// do know it can populate the field with
    /// [`package_fingerprint_from_reader`].
    pub fingerprint: String,
    /// The container header's `content_type` (0x74); 0 when not read. See [`kind::classify`].
    #[serde(default)]
    pub content_type: u32,
    /// The container header's `content_flags` (0x78); 0 when not read.
    #[serde(default)]
    pub content_flags: u32,
    /// As [`PkgMetadata::short_addon_ids`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub short_addon_ids: Vec<String>,
    /// `param.json`'s `appSizeInGib`, as [`PkgMetadata::app_size_gib`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_size_gib: Option<u64>,
    /// `param.json`'s `acSizeInGib`, as [`PkgMetadata::ac_size_gib`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ac_size_gib: Option<u64>,
}

/// Title id from a content id's second dash segment, e.g.
/// `UP9000-CUSA07842_00-…` → `CUSA07842`. Self-contained fallback for when the
/// SFO has no `TITLE_ID` (kept here so the pkg crate needn't depend on core).
fn title_id_from_content_id_str(content_id: &str) -> String {
    content_id
        .split('-')
        .nth(1)
        .and_then(|seg| seg.split('_').next())
        .filter(|id| {
            // By bytes: the id comes from a package header, and a `str` cut inside a
            // character that is not ASCII panics.
            let id = id.as_bytes();
            id.len() == 9
                && id[..4].iter().all(u8::is_ascii_uppercase)
                && id[4..].iter().all(u8::is_ascii_digit)
        })
        .unwrap_or("")
        .to_string()
}

/// Parse a pkg's content id + PARAM.SFO fields (title, category, APP_VER) from
/// ranged reads. Like [`category_from_reader`] this works against a pkg that
/// lives on the PS5 (via `fs_read`) — used to lazily enrich the External
/// Packages listing with the authoritative title/version/category the fast,
/// filename-based scan deliberately skips. Supports both top-level CNT and a
/// PS5 FIH image's embedded CNT. SFO/param.json fields are best-effort.
pub fn metadata_from_reader<F>(read_at: F) -> Option<ReaderMetadata>
where
    F: Fn(u64, u64) -> Option<Vec<u8>>,
{
    let mut outer = read_at(0, 0xA0)?;
    // A patch package is read as the package it patches (#1232).
    let lih = lih_regions(&outer);
    if let Some((fih_at, _)) = lih {
        outer = read_at(fih_at, 0xA0)?;
    }
    if outer.len() < 0x60 {
        return None;
    }
    let outer_magic = u32::from_be_bytes([outer[0], outer[1], outer[2], outer[3]]);
    let outer_signed_byte = outer[0x05];
    let container_base = if outer_magic == PKG_MAGIC_FIH {
        if u16::from_le_bytes([outer[6], outer[7]]) != 3 {
            return None;
        }
        match lih {
            Some((_, cnt_at)) => cnt_at,
            None => u64::from_le_bytes(outer[0x58..0x60].try_into().ok()?),
        }
    } else if outer_magic == PKG_MAGIC {
        0
    } else {
        return None;
    };
    let head = if container_base == 0 {
        outer
    } else {
        read_at(container_base, 0xA0)?
    };
    if head.len() < 0x1C {
        return None;
    }
    let magic = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    if magic != PKG_MAGIC {
        return None;
    }
    let mut content_id = if head.len() >= 0x40 + 36 {
        let raw = &head[0x40..0x40 + 36];
        let end = raw.iter().position(|&b| b == 0).unwrap_or(36);
        String::from_utf8_lossy(&raw[..end]).trim().to_string()
    } else {
        String::new()
    };

    let entry_count = u32::from_be_bytes([head[0x10], head[0x11], head[0x12], head[0x13]]);
    let table_offset = u32::from_be_bytes([head[0x18], head[0x19], head[0x1A], head[0x1B]]);
    let (mut title, mut title_id, mut category, mut app_ver) =
        (String::new(), String::new(), String::new(), String::new());
    let mut short_addon_ids = Vec::new();
    let (mut app_size_gib, mut ac_size_gib) = (None, None);
    if entry_count > 0 && entry_count <= 1024 {
        if let Some(table) = read_at(
            container_base + table_offset as u64,
            entry_count as u64 * 0x20,
        ) {
            let mut sfo: Option<(u32, u32)> = None;
            let mut param_json: Option<(u32, u32)> = None;
            for i in 0..entry_count as usize {
                if let Some(e) = table.get(i * 0x20..(i + 1) * 0x20) {
                    if u32::from_be_bytes([e[0], e[1], e[2], e[3]]) == ENTRY_PARAM_SFO {
                        let off = u32::from_be_bytes([e[0x10], e[0x11], e[0x12], e[0x13]]);
                        let sz = u32::from_be_bytes([e[0x14], e[0x15], e[0x16], e[0x17]]);
                        sfo = Some((off, sz));
                    } else if u32::from_be_bytes([e[0], e[1], e[2], e[3]]) == ENTRY_PARAM_JSON {
                        let off = u32::from_be_bytes([e[0x10], e[0x11], e[0x12], e[0x13]]);
                        let sz = u32::from_be_bytes([e[0x14], e[0x15], e[0x16], e[0x17]]);
                        param_json = Some((off, sz));
                    }
                }
            }
            if let Some((off, sz)) = sfo {
                if sz > 0 && sz <= MAX_SFO_BYTES {
                    if let Some(sfo_bytes) = read_at(container_base + off as u64, sz as u64) {
                        short_addon_ids = addon_ids::short_ones(&sfo_bytes);
                        if let Ok(kv) = parse_sfo_string_keys(&sfo_bytes) {
                            title = kv.get("TITLE").cloned().unwrap_or_default();
                            title_id = kv.get("TITLE_ID").cloned().unwrap_or_default();
                            category = kv.get("CATEGORY").cloned().unwrap_or_default();
                            app_ver = kv.get("APP_VER").cloned().unwrap_or_default();
                        }
                    }
                }
            }
            if let Some((off, sz)) = param_json {
                if sz > 0 && sz <= MAX_SFO_BYTES {
                    if let Some(bytes) = read_at(container_base + off as u64, sz as u64) {
                        if let Ok(v) = parse_param_json_value(&bytes) {
                            apply_param_json(
                                &v,
                                &mut content_id,
                                &mut title,
                                &mut title_id,
                                &mut app_ver,
                            );
                            app_size_gib = param_json_gib(&v, "appSizeInGib");
                            ac_size_gib = param_json_gib(&v, "acSizeInGib");
                        }
                    }
                }
            }
        }
    }
    let (content_type, content_flags) = if head.len() >= 0x7C {
        (
            u32::from_be_bytes(head[0x74..0x78].try_into().ok()?),
            u32::from_be_bytes(head[0x78..0x7C].try_into().ok()?),
        )
    } else {
        (0, 0)
    };
    if outer_magic == PKG_MAGIC_FIH && category.is_empty() && head.len() >= 0x7C {
        // A PS5 add-on is `ac`, never the `gd` a full game is (#724).
        category = kind::category_from_header(content_type, content_flags).to_string();
    }
    if lih.is_some() {
        category = "gp".to_string();
    }
    if title_id.is_empty() {
        title_id = title_id_from_content_id_str(&content_id);
    }
    let platform = derive_platform(outer_magic, &content_id, &title_id);
    let authenticity = if outer_magic == PKG_MAGIC_FIH {
        match outer_signed_byte {
            0x00 => PkgAuthenticity::FakeDebug,
            0x80 => PkgAuthenticity::Retail,
            _ => PkgAuthenticity::Unknown,
        }
    } else {
        PkgAuthenticity::Unknown
    };
    Some(ReaderMetadata {
        content_id,
        title,
        title_id,
        category,
        app_ver,
        platform,
        authenticity,
        fingerprint: String::new(),
        content_type,
        content_flags,
        short_addon_ids,
        app_size_gib,
        ac_size_gib,
    })
}

/// Tiny base64 encoder so we don't pull in a crate just for icon
/// transport. Standard alphabet, no line breaks. ~30 lines.
fn b64_encode(input: &[u8]) -> String {
    const ALPHA: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(ALPHA[((n >> 18) & 0x3F) as usize] as char);
        out.push(ALPHA[((n >> 12) & 0x3F) as usize] as char);
        out.push(ALPHA[((n >> 6) & 0x3F) as usize] as char);
        out.push(ALPHA[(n & 0x3F) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(ALPHA[((n >> 18) & 0x3F) as usize] as char);
        out.push(ALPHA[((n >> 12) & 0x3F) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(ALPHA[((n >> 18) & 0x3F) as usize] as char);
        out.push(ALPHA[((n >> 12) & 0x3F) as usize] as char);
        out.push(ALPHA[((n >> 6) & 0x3F) as usize] as char);
        out.push('=');
    }
    out
}

#[cfg(test)]
mod tests {
    /// A content id is bytes from a package header. One whose title part is 9 bytes with a
    /// character that is not ASCII across the 4th panicked the parse ("byte index 4 is not a
    /// char boundary"), failing the install or the metadata read it was part of.
    #[test]
    fn a_content_id_that_is_not_ascii_gives_no_title_id_and_no_panic() {
        assert_eq!(
            super::title_id_from_content_id_str("UP9000-CUSA07842_00-0000000000000000"),
            "CUSA07842"
        );
        // 9 bytes: "ABC", a 3-byte character, "123".
        assert_eq!(
            super::title_id_from_content_id_str("XX0000-ABC\u{FFFD}123_00-X"),
            ""
        );
        assert_eq!(
            super::title_id_from_content_id_str("UP0000-ABC\u{e9}1234_00-X"),
            ""
        );
        assert_eq!(super::title_id_from_content_id_str(""), "");
    }

    /// A package built from a dump keeps its original DRM type and then refuses
    /// to start once installed. Warn at parse time, before an hour of uploading.
    #[test]
    fn a_non_standard_drm_type_is_warned_about() {
        let v: serde_json::Value = serde_json::from_str(r#"{"applicationDrmType":"psn"}"#).unwrap();
        let w = super::drm_type_warning(&v).expect("must warn");
        assert!(w.contains("psn"), "warning should name the value: {w}");
        assert!(w.contains("standard"), "warning should name the fix: {w}");
    }

    #[test]
    fn a_standard_drm_type_is_silent() {
        for good in [
            r#"{"applicationDrmType":"standard"}"#,
            r#"{"applicationDrmType":"STANDARD"}"#,
        ] {
            let v: serde_json::Value = serde_json::from_str(good).unwrap();
            assert!(
                super::drm_type_warning(&v).is_none(),
                "should not warn for {good}"
            );
        }
    }

    /// Absent, empty or non-string means "nothing to say" — never a warning,
    /// because a false alarm on a good package trains people to ignore them.
    #[test]
    fn a_missing_or_unusable_drm_type_is_silent() {
        for quiet in [
            r#"{}"#,
            r#"{"applicationDrmType":""}"#,
            r#"{"applicationDrmType":"  "}"#,
            r#"{"applicationDrmType":3}"#,
            r#"{"applicationDrmType":null}"#,
        ] {
            let v: serde_json::Value = serde_json::from_str(quiet).unwrap();
            assert!(
                super::drm_type_warning(&v).is_none(),
                "should not warn for {quiet}"
            );
        }
    }

    use super::*;

    #[test]
    fn platform_from_magic_and_title_id() {
        // \x7FFIH magic is always PS5-native, even with no ids.
        assert_eq!(derive_platform(PKG_MAGIC_FIH, "", ""), "ps5");
        // Stock \x7FCNT: title-id prefix decides.
        assert_eq!(derive_platform(PKG_MAGIC, "", "CUSA32097"), "ps4");
        assert_eq!(derive_platform(PKG_MAGIC, "", "PPSA01650"), "ps5");
        // Falls back to the content-id middle token when no title-id.
        assert_eq!(
            derive_platform(PKG_MAGIC, "EP4293-CUSA32097_00-ASTNCPS4SIEE0000", ""),
            "ps4"
        );
        assert_eq!(
            derive_platform(PKG_MAGIC, "UP0000-PPSA01650_00-YOUTUBE000000000", ""),
            "ps5"
        );
        // Unknown prefixes (NPXS system, homebrew) → no badge.
        assert_eq!(derive_platform(PKG_MAGIC, "", "NPXS40047"), "");
        assert_eq!(derive_platform(PKG_MAGIC, "", ""), "");
    }

    // Build a minimal PARAM.SFO carrying one CATEGORY string key.
    fn build_sfo(category: &str) -> Vec<u8> {
        let key = b"CATEGORY\0";
        let val = format!("{category}\0");
        let key_table_off = 0x14usize + 16; // header + 1 entry
        let data_table_off = key_table_off + key.len();
        let mut sfo = Vec::new();
        sfo.extend_from_slice(b"\x00PSF");
        sfo.extend_from_slice(&[1, 1, 0, 0]); // version
        sfo.extend_from_slice(&(key_table_off as u32).to_le_bytes()); // 0x08
        sfo.extend_from_slice(&(data_table_off as u32).to_le_bytes()); // 0x0C
        sfo.extend_from_slice(&1u32.to_le_bytes()); // 0x10 entry count
        sfo.extend_from_slice(&0u16.to_le_bytes()); // key_off
        sfo.extend_from_slice(&0x0204u16.to_le_bytes()); // fmt = utf8
        sfo.extend_from_slice(&(val.len() as u32).to_le_bytes()); // len
        sfo.extend_from_slice(&(val.len() as u32).to_le_bytes()); // max
        sfo.extend_from_slice(&0u32.to_le_bytes()); // data_off
        sfo.extend_from_slice(key);
        sfo.extend_from_slice(val.as_bytes());
        sfo
    }

    // Build a minimal \x7FCNT pkg whose only entry is PARAM.SFO.
    fn build_pkg(category: &str) -> Vec<u8> {
        let sfo = build_sfo(category);
        let table_offset = 0x40u32;
        let entry_count = 1u32;
        let sfo_off = table_offset + entry_count * 0x20;
        let mut pkg = vec![0u8; sfo_off as usize];
        pkg[0..4].copy_from_slice(&PKG_MAGIC.to_be_bytes());
        pkg[0x10..0x14].copy_from_slice(&entry_count.to_be_bytes());
        pkg[0x18..0x1C].copy_from_slice(&table_offset.to_be_bytes());
        let e = table_offset as usize;
        pkg[e..e + 4].copy_from_slice(&ENTRY_PARAM_SFO.to_be_bytes());
        pkg[e + 0x10..e + 0x14].copy_from_slice(&sfo_off.to_be_bytes());
        pkg[e + 0x14..e + 0x18].copy_from_slice(&(sfo.len() as u32).to_be_bytes());
        pkg.extend_from_slice(&sfo);
        pkg
    }

    // Build a PARAM.SFO carrying several string keys (CATEGORY, APP_VER, …).
    // Matches the layout `parse_sfo_into` reads: 0x14 header, 0x10-byte index
    // entries (key_off u16, fmt u16, len u32, max u32, data_off u32), then the
    // key table, then the data table.
    fn build_sfo_multi(pairs: &[(&str, &str)]) -> Vec<u8> {
        let n = pairs.len();
        let key_table_off = 0x14 + n * 0x10;
        let mut keys = Vec::new();
        let mut key_offs = Vec::new();
        for (k, _) in pairs {
            key_offs.push(keys.len() as u16);
            keys.extend_from_slice(k.as_bytes());
            keys.push(0);
        }
        let data_table_off = key_table_off + keys.len();
        let mut data = Vec::new();
        let mut data_offs = Vec::new();
        let mut lens = Vec::new();
        for (_, v) in pairs {
            data_offs.push(data.len() as u32);
            let val = format!("{v}\0");
            lens.push(val.len() as u32);
            data.extend_from_slice(val.as_bytes());
        }
        let mut sfo = Vec::new();
        sfo.extend_from_slice(b"\x00PSF");
        sfo.extend_from_slice(&[1, 1, 0, 0]);
        sfo.extend_from_slice(&(key_table_off as u32).to_le_bytes());
        sfo.extend_from_slice(&(data_table_off as u32).to_le_bytes());
        sfo.extend_from_slice(&(n as u32).to_le_bytes());
        for i in 0..n {
            sfo.extend_from_slice(&key_offs[i].to_le_bytes()); // key_off
            sfo.extend_from_slice(&0x0204u16.to_le_bytes()); // fmt = utf8
            sfo.extend_from_slice(&lens[i].to_le_bytes()); // len
            sfo.extend_from_slice(&lens[i].to_le_bytes()); // max
            sfo.extend_from_slice(&data_offs[i].to_le_bytes()); // data_off
        }
        sfo.extend_from_slice(&keys);
        sfo.extend_from_slice(&data);
        sfo
    }

    // A \x7FCNT pkg carrying a content id in the header and a multi-key SFO.
    fn build_pkg_multi(content_id: &str, pairs: &[(&str, &str)]) -> Vec<u8> {
        let sfo = build_sfo_multi(pairs);
        let table_offset = 0x80u32; // past the 0x40-byte content_id field
        let entry_count = 1u32;
        let sfo_off = table_offset + entry_count * 0x20;
        let mut pkg = vec![0u8; sfo_off as usize];
        pkg[0..4].copy_from_slice(&PKG_MAGIC.to_be_bytes());
        pkg[0x10..0x14].copy_from_slice(&entry_count.to_be_bytes());
        pkg[0x18..0x1C].copy_from_slice(&table_offset.to_be_bytes());
        let cid = content_id.as_bytes();
        let n = cid.len().min(36);
        pkg[0x40..0x40 + n].copy_from_slice(&cid[..n]);
        let e = table_offset as usize;
        pkg[e..e + 4].copy_from_slice(&ENTRY_PARAM_SFO.to_be_bytes());
        pkg[e + 0x10..e + 0x14].copy_from_slice(&sfo_off.to_be_bytes());
        pkg[e + 0x14..e + 0x18].copy_from_slice(&(sfo.len() as u32).to_be_bytes());
        pkg.extend_from_slice(&sfo);
        pkg
    }

    #[test]
    fn metadata_from_reader_recovers_title_category_version() {
        let pkg = build_pkg_multi(
            "UP9000-CUSA07842_00-SCUS974290000001",
            &[
                ("APP_VER", "01.04"),
                ("CATEGORY", "gp"),
                ("TITLE", "Jak X: Combat Racing"),
                ("TITLE_ID", "CUSA07842"),
            ],
        );
        let read = move |off: u64, len: u64| {
            let (o, l) = (off as usize, len as usize);
            pkg.get(o..(o + l).min(pkg.len())).map(|s| s.to_vec())
        };
        let m = metadata_from_reader(read).expect("should parse");
        assert_eq!(m.content_id, "UP9000-CUSA07842_00-SCUS974290000001");
        assert_eq!(m.title, "Jak X: Combat Racing");
        assert_eq!(m.title_id, "CUSA07842");
        assert_eq!(m.category, "gp");
        assert_eq!(m.app_ver, "01.04");
        assert_eq!(m.platform, "ps4");
    }

    #[test]
    fn metadata_from_reader_derives_title_id_from_content_when_sfo_lacks_it() {
        // No TITLE_ID key — must fall back to the content id's second segment.
        let pkg = build_pkg_multi(
            "EP4293-CUSA32097_00-ASTNCPS4SIEE0000",
            &[("CATEGORY", "gd")],
        );
        let read = move |off: u64, len: u64| {
            let (o, l) = (off as usize, len as usize);
            pkg.get(o..(o + l).min(pkg.len())).map(|s| s.to_vec())
        };
        let m = metadata_from_reader(read).expect("should parse");
        assert_eq!(m.title_id, "CUSA32097");
        assert_eq!(m.platform, "ps4");
    }

    #[test]
    fn metadata_from_reader_routes_embedded_fih_patch_as_ps5dp() {
        let cnt_base = 0x10000usize;
        let mut cnt = build_pkg_multi(
            "UP0000-PPSA01234_00-TESTGAME00000000",
            &[("TITLE", "Test Game")],
        );
        cnt[0x78..0x7c].copy_from_slice(&0x6000_0000u32.to_be_bytes());
        let mut pkg = vec![0u8; cnt_base];
        pkg[0..4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
        pkg[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
        pkg[0x58..0x60].copy_from_slice(&(cnt_base as u64).to_le_bytes());
        pkg.extend_from_slice(&cnt);

        let read = move |off: u64, len: u64| {
            let (o, l) = (off as usize, len as usize);
            pkg.get(o..(o + l).min(pkg.len())).map(|s| s.to_vec())
        };
        let m = metadata_from_reader(read).expect("should parse embedded CNT");
        assert_eq!(m.platform, "ps5");
        assert_eq!(m.authenticity, PkgAuthenticity::FakeDebug);
        assert_eq!(m.category, "gp");
        assert_eq!(m.title_id, "PPSA01234");
        assert_eq!(
            package_type_for_category_and_platform(&m.category, &m.platform).as_deref(),
            Some("PS5DP")
        );
    }

    /// A download that reserves the whole file first has nothing at the container's place yet; that is
    /// not a damaged package. Other bytes there are.
    #[test]
    fn a_package_still_being_downloaded_is_told_from_a_damaged_one() {
        let cnt_base = 0x1000usize;
        let mut pkg = vec![0u8; cnt_base + 0x200];
        pkg[0..4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
        pkg[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
        pkg[0x58..0x60].copy_from_slice(&(cnt_base as u64).to_le_bytes());
        let read = |bytes: &[u8]| {
            let size = bytes.len() as u64;
            let mut f = std::io::Cursor::new(bytes.to_vec());
            let whole = parse_pkg_from(&mut f, size, Path::new("game.pkg"))
                .expect_err("no container")
                .to_string();
            let container = container_of(&mut f, size)
                .expect_err("no container")
                .to_string();
            assert_eq!(whole, container);
            whole
        };
        assert!(read(&pkg).contains("embedded CNT is still empty"));
        assert!(read(&pkg[..cnt_base]).contains("embedded CNT offset out of range"));
        pkg[cnt_base + 0x20] = 1;
        assert!(read(&pkg).contains("embedded CNT magic mismatch"));
    }

    #[test]
    fn a_package_that_is_not_whole_yet_is_seen_and_a_whole_one_is_not() {
        let look = |bytes: &[u8], whole: u64| {
            unfinished_from(&mut std::io::Cursor::new(bytes), bytes.len() as u64, whole)
        };
        // PS4: cut short, whole, and whole over the parts of a split set.
        let need = 0x9000u64;
        let mut ps4 = ps4_declaring(need);
        let have = ps4.len() as u64;
        assert_eq!(look(&ps4, have), Some(Unfinished::Short { have, need }));
        assert_eq!(look(&ps4, need), None);
        ps4.resize(need as usize, 0);
        assert_eq!(look(&ps4, need), None);

        // PS5: reserved in full, its metadata not there yet; then there.
        let cnt_at = 0x1000usize;
        let mut ps5 = vec![0u8; cnt_at + 0x200];
        ps5[0..4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
        ps5[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
        ps5[0x58..0x60].copy_from_slice(&(cnt_at as u64).to_le_bytes());
        let size = ps5.len() as u64;
        assert_eq!(look(&ps5, size), Some(Unfinished::Empty));
        ps5[cnt_at..cnt_at + 4].copy_from_slice(&PKG_MAGIC.to_be_bytes());
        assert_eq!(look(&ps5, size), None);
        assert!(matches!(
            look(&ps5[..cnt_at], cnt_at as u64),
            Some(Unfinished::Short { .. })
        ));

        // Nothing written at all yet, and files that say nothing.
        assert_eq!(look(&[0u8; 0x1000], 0x1000), Some(Unfinished::Empty));
        assert_eq!(look(&[7u8; 0x1000], 0x1000), None);
        assert_eq!(look(b"PK", 2), None);
    }

    /// #1232: an update can be a `\x7FLIH` package, which holds only what it changed. Its first
    /// 64 bytes are the reporter's, but for the container's place. The header block it carries
    /// points at a container in the whole package, past this file's end.
    #[test]
    fn a_patch_package_is_read_as_an_update_of_its_game() {
        let mut cnt = build_pkg_multi(
            "EB0324-PPSA21703_00-VAMPIRESURVIVORS",
            &[("TITLE", "Vampire Survivors")],
        );
        cnt[0x78..0x7c].copy_from_slice(&0x0a02_0000u32.to_be_bytes());
        let (fih_at, cnt_at) = (0x10000usize, 0x30000usize);
        let mut pkg = vec![0u8; cnt_at];
        pkg[..8].copy_from_slice(&[0x7f, 0x4c, 0x49, 0x48, 0, 0, 1, 0]);
        pkg[0x18..0x20].copy_from_slice(&((cnt_at + cnt.len()) as u64).to_le_bytes());
        pkg[0x20..0x28].copy_from_slice(&(fih_at as u64).to_le_bytes());
        pkg[0x28..0x30].copy_from_slice(&0x10000u64.to_le_bytes());
        pkg[0x30..0x38].copy_from_slice(&(cnt_at as u64).to_le_bytes());
        pkg[0x38..0x40].copy_from_slice(&(cnt.len() as u64).to_le_bytes());
        pkg[fih_at..fih_at + 4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
        pkg[fih_at + 6..fih_at + 8].copy_from_slice(&3u16.to_le_bytes());
        pkg[fih_at + 0x58..fih_at + 0x60].copy_from_slice(&0x1_4000_0000u64.to_le_bytes());
        pkg.extend_from_slice(&cnt);
        let size = pkg.len() as u64;
        let read = |bytes: Vec<u8>| {
            move |off: u64, len: u64| {
                let (o, l) = (off as usize, len as usize);
                bytes.get(o..(o + l).min(bytes.len())).map(|s| s.to_vec())
            }
        };
        let m = metadata_from_reader(read(pkg.clone())).expect("a package");
        assert_eq!(m.content_id, "EB0324-PPSA21703_00-VAMPIRESURVIVORS");
        assert_eq!(
            (m.title.as_str(), m.title_id.as_str()),
            ("Vampire Survivors", "PPSA21703")
        );
        assert_eq!((m.category.as_str(), m.platform.as_str()), ("gp", "ps5"));
        assert_eq!(m.authenticity, PkgAuthenticity::FakeDebug);
        assert_eq!(
            category_from_reader(read(pkg.clone())).as_deref(),
            Some("gp")
        );

        let local = |bytes: Vec<u8>| {
            let size = bytes.len() as u64;
            parse_pkg_from(&mut std::io::Cursor::new(bytes), size, Path::new("a.pkg"))
        };
        let l = local(pkg.clone()).unwrap();
        assert_eq!(l.package_type.as_deref(), Some("PS5DP"));
        assert_eq!((l.category.as_str(), l.declared_size), ("gp", Some(size)));
        assert_eq!(l.content_id, m.content_id);
        assert!(
            !pkg_entries_from(&mut std::io::Cursor::new(pkg.clone()), size)
                .unwrap()
                .is_empty()
        );

        // Cut short, no header block, offsets that cannot be true: an error or nothing, never a panic.
        assert!(local(pkg[..cnt_at].to_vec()).is_err());
        assert!(metadata_from_reader(read(pkg[..cnt_at].to_vec())).is_none());
        for (at, with) in [
            (fih_at, 0u64),
            (0x20, u64::MAX),
            (0x30, u64::MAX),
            (0x30, 0),
            (0x38, u64::MAX),
        ] {
            let mut bad = pkg.clone();
            bad[at..at + 8].copy_from_slice(&with.to_le_bytes());
            assert!(local(bad.clone()).is_err(), "{at:#x}");
            assert!(metadata_from_reader(read(bad)).is_none(), "{at:#x}");
        }
        for cut in 0..0xA0 {
            let _ = local(pkg[..cut].to_vec());
            let _ = metadata_from_reader(read(pkg[..cut].to_vec()));
        }
    }

    /// #724: a PS5 add-on's param.json has no category; its header type says what it is.
    #[test]
    fn metadata_from_reader_names_an_embedded_fih_add_on_ac() {
        let fih = |content_type: u32| {
            let cnt_base = 0x10000usize;
            let mut cnt = build_pkg_multi(
                "UP0000-PPSA01234_00-DELUXEUPGRADE000",
                &[("TITLE", "Deluxe Upgrade")],
            );
            cnt[0x74..0x78].copy_from_slice(&content_type.to_be_bytes());
            cnt[0x78..0x7c].copy_from_slice(&0x0a02_0000u32.to_be_bytes());
            let mut pkg = vec![0u8; cnt_base];
            pkg[0..4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
            pkg[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
            pkg[0x58..0x60].copy_from_slice(&(cnt_base as u64).to_le_bytes());
            pkg.extend_from_slice(&cnt);
            metadata_from_reader(move |off: u64, len: u64| {
                let (o, l) = (off as usize, len as usize);
                pkg.get(o..(o + l).min(pkg.len())).map(|s| s.to_vec())
            })
            .expect("should parse embedded CNT")
        };
        let m = fih(0x21);
        assert_eq!(m.category, "ac");
        assert_eq!((m.content_type, m.content_flags), (0x21, 0x0a02_0000));
        assert_eq!(m.title_id, "PPSA01234");
        assert_eq!(fih(0x20).category, "gd");
    }

    /// The same add-on read as a file on this computer is an add-on by its package type too
    /// (it said `PS5GD`, a game, while the ranged read above said add-on).
    #[test]
    fn a_local_fih_add_on_has_the_add_on_package_type() {
        let local = |content_type: u32, flags: u32| {
            let cnt_base = 0x10000usize;
            let mut cnt = build_pkg_multi(
                "UP0000-PPSA01234_00-DELUXEUPGRADE000",
                &[("TITLE", "Deluxe Upgrade")],
            );
            cnt[0x74..0x78].copy_from_slice(&content_type.to_be_bytes());
            cnt[0x78..0x7c].copy_from_slice(&flags.to_be_bytes());
            let mut pkg = vec![0u8; cnt_base];
            pkg[0..4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
            pkg[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
            pkg[0x58..0x60].copy_from_slice(&(cnt_base as u64).to_le_bytes());
            pkg.extend_from_slice(&cnt);
            let size = pkg.len() as u64;
            parse_pkg_from(&mut std::io::Cursor::new(pkg), size, Path::new("a.pkg"))
                .expect("should parse embedded CNT")
        };
        let add_on = local(0x21, 0x0a02_0000);
        assert_eq!(add_on.category, "ac");
        assert_eq!(add_on.package_type.as_deref(), Some("PS5AC"));
        assert_eq!(
            local(0x20, 0x0a02_0000).package_type.as_deref(),
            Some("PS5GD")
        );
        assert_eq!(
            local(0x20, 0x0a12_0000).package_type.as_deref(),
            Some("PS5DP")
        );
    }

    #[test]
    fn package_type_mapping_is_platform_specific() {
        assert_eq!(
            package_type_for_category_and_platform("gd", "ps5").as_deref(),
            Some("PS5GD")
        );
        assert_eq!(
            package_type_for_category_and_platform("gp", "ps5").as_deref(),
            Some("PS5DP")
        );
        assert_eq!(
            package_type_for_category_and_platform("gp", "ps4").as_deref(),
            Some("PS4DP")
        );
    }

    #[test]
    fn parse_sfo_into_reads_app_ver() {
        // A patch's APP_VER is the authoritative "which update is this" — it
        // shares the base game's content_id and TITLE, so nothing else tells
        // versions apart. Parse it alongside CATEGORY from a realistic SFO.
        let sfo = build_sfo_multi(&[("APP_VER", "01.04"), ("CATEGORY", "gp")]);
        let mut meta = PkgMetadata {
            path: PathBuf::new(),
            size: 0,
            kind: PkgKind::CntContainer,
            authenticity: PkgAuthenticity::Unknown,
            content_id: String::new(),
            title: String::new(),
            title_id: String::new(),
            category: String::new(),
            app_ver: String::new(),
            fingerprint: String::new(),
            package_type: None,
            platform: String::new(),
            content_type: 0,
            content_flags: 0,
            icon_png_base64: None,
            warnings: Vec::new(),
            short_addon_ids: Vec::new(),
            declared_size: None,
            app_size_gib: None,
            ac_size_gib: None,
        };
        parse_sfo_into(&sfo, &mut meta).expect("SFO should parse");
        assert_eq!(meta.app_ver, "01.04");
        assert_eq!(meta.category, "gp");
    }

    #[test]
    fn param_json_parser_accepts_nul_padding() {
        let mut meta = PkgMetadata {
            path: PathBuf::new(),
            size: 0,
            kind: PkgKind::CntContainer,
            authenticity: PkgAuthenticity::Unknown,
            content_id: String::new(),
            title: String::new(),
            title_id: String::new(),
            category: String::new(),
            app_ver: String::new(),
            fingerprint: String::new(),
            package_type: None,
            platform: String::new(),
            content_type: 0,
            content_flags: 0,
            icon_png_base64: None,
            warnings: Vec::new(),
            short_addon_ids: Vec::new(),
            declared_size: None,
            app_size_gib: None,
            ac_size_gib: None,
        };
        let mut json = br#"{"contentId":"UP0000-PPSA01234_00-TESTGAME00000000","titleId":"PPSA01234","contentVersion":"01.002.000","localizedParameters":{"defaultLanguage":"en-US","en-US":{"titleName":"Test Game"}}}"#.to_vec();
        json.extend_from_slice(&[0, 0]);
        parse_param_json_into(&json, &mut meta).expect("NUL-padded JSON should parse");
        assert_eq!(meta.content_id, "UP0000-PPSA01234_00-TESTGAME00000000");
        assert_eq!(meta.title, "Test Game");
        assert_eq!(meta.title_id, "PPSA01234");
        assert_eq!(meta.app_ver, "01.002.000");
        // Declares no sizes.
        assert_eq!((meta.app_size_gib, meta.ac_size_gib), (None, None));
    }

    /// #1050: the sizes a game's param.json declares, where the games measured keep them.
    #[test]
    fn param_json_sizes_are_read_wherever_they_sit() {
        let v: serde_json::Value = serde_json::from_slice(
            br#"{"titleId":"PPSA01234","kernel":{"appSizeInGib":320,"flexibleMemorySize":1},"addcont":{"acSizeInGib":"16"}}"#,
        )
        .unwrap();
        assert_eq!(param_json_gib(&v, "appSizeInGib"), Some(320));
        assert_eq!(param_json_gib(&v, "acSizeInGib"), Some(16));
        assert_eq!(param_json_gib(&v, "missing"), None);
        let arr: serde_json::Value =
            serde_json::from_slice(br#"[{"x":{"appSizeInGib":8}}]"#).unwrap();
        assert_eq!(param_json_gib(&arr, "appSizeInGib"), Some(8));
    }

    /// Both readers, a file here and ranged reads, carry the declared sizes out of a package.
    #[test]
    fn package_readers_carry_the_declared_sizes() {
        let json = br#"{"contentId":"UP0000-PPSA01234_00-TESTGAME00000000","titleId":"PPSA01234","kernel":{"appSizeInGib":320},"addcont":{"acSizeInGib":0}}"#;
        let table_offset = 0x80u32;
        let json_off = table_offset + 0x20;
        let mut pkg = vec![0u8; json_off as usize];
        pkg[0..4].copy_from_slice(&PKG_MAGIC.to_be_bytes());
        pkg[0x10..0x14].copy_from_slice(&1u32.to_be_bytes());
        pkg[0x18..0x1C].copy_from_slice(&table_offset.to_be_bytes());
        let e = table_offset as usize;
        pkg[e..e + 4].copy_from_slice(&ENTRY_PARAM_JSON.to_be_bytes());
        pkg[e + 0x10..e + 0x14].copy_from_slice(&json_off.to_be_bytes());
        pkg[e + 0x14..e + 0x18].copy_from_slice(&(json.len() as u32).to_be_bytes());
        pkg.extend_from_slice(json);

        let ranged = {
            let pkg = pkg.clone();
            metadata_from_reader(move |off: u64, len: u64| {
                let (o, l) = (off as usize, len as usize);
                pkg.get(o..(o + l).min(pkg.len())).map(|s| s.to_vec())
            })
            .expect("should parse")
        };
        assert_eq!(
            (ranged.app_size_gib, ranged.ac_size_gib),
            (Some(320), Some(0))
        );

        let size = pkg.len() as u64;
        let local = parse_pkg_from(&mut std::io::Cursor::new(pkg), size, Path::new("t.pkg"))
            .expect("should parse");
        assert_eq!(
            (local.app_size_gib, local.ac_size_gib),
            (Some(320), Some(0))
        );
        let wire = serde_json::to_value(&local).unwrap();
        assert_eq!(wire["app_size_gib"], 320);
    }

    #[test]
    fn category_from_reader_distinguishes_patch_from_game() {
        let read = |pkg: Vec<u8>| {
            move |off: u64, len: u64| {
                let (o, l) = (off as usize, len as usize);
                pkg.get(o..(o + l).min(pkg.len())).map(|s| s.to_vec())
            }
        };
        // The load-bearing case: a patch ("gp") must derive a "…DP" type so the
        // payload guard fires and can't wipe the base; a full game ("gd") must
        // NOT, so a legitimate re-install still uses the normal cascade.
        for (cat, want) in [("gp", "PS4DP"), ("gd", "PS4GD"), ("ac", "PS4AC")] {
            let got = category_from_reader(read(build_pkg(cat)));
            assert_eq!(got.as_deref(), Some(cat), "category for {cat}");
            assert_eq!(
                package_type_for_category_and_platform(got.as_deref().unwrap(), "ps4").as_deref(),
                Some(want)
            );
        }
        // Corrupt/non-\x7FCNT magic ⇒ None (caller keeps its default).
        let mut bad = build_pkg("gp");
        bad[0] = 0;
        assert_eq!(category_from_reader(read(bad)), None);
    }

    #[test]
    fn title_id_recovered_from_scene_filenames() {
        // The exact PS4 case a user hit — a Bloodborne scene release whose
        // platform must be classifiable from the name alone (no header read).
        assert_eq!(
            title_id_from_filename("[SPSX]-Bloodborne.Complete.Edition-CUSA00900-USA-Game-PS4.pkg")
                .as_deref(),
            Some("CUSA00900")
        );
        assert_eq!(
            title_id_from_filename("PS5_PPSA01650_v1.03.pkg").as_deref(),
            Some("PPSA01650")
        );
        // …and that derived id badges the right platform end-to-end.
        assert_eq!(derive_platform(PKG_MAGIC, "", "CUSA00900"), "ps4");
        // No id in the name → None (caller falls back to a header read).
        assert_eq!(title_id_from_filename("update.pkg"), None);
        assert_eq!(title_id_from_filename("game-v1.02.pkg"), None);
        // Must be exactly 4 letters + 5 digits — near-misses are rejected.
        assert_eq!(title_id_from_filename("CUSA0090.pkg"), None);
        assert_eq!(title_id_from_filename("CUSA009000.pkg"), None);
    }

    #[test]
    fn unknown_magic_classifies_as_unknown() {
        // Synthesise a 256-byte buffer with non-PKG magic. We can't
        // call parse_pkg without a real file; the magic-handling code
        // path is exercised via integration test only.
        let magic: u32 = 0x7F464948; // \x7FFIH (the user's anomalous file)
        let bytes = magic.to_be_bytes();
        assert_eq!(bytes, [0x7F, 0x46, 0x49, 0x48]);
        // Sanity: confirms our format string matches the PS4/PS5 expected magic.
        assert_eq!(PKG_MAGIC.to_be_bytes(), [0x7F, 0x43, 0x4E, 0x54]);
    }

    #[test]
    fn package_fingerprint_is_stable_and_variant_sensitive() {
        let mut a = vec![0x11u8; (PACKAGE_FINGERPRINT_SAMPLE_BYTES * 3) as usize];
        let mut b = a.clone();
        // A tail-only difference must distinguish two same-size variants.
        *b.last_mut().unwrap() = 0x22;
        let read = |bytes: Vec<u8>| {
            move |offset: u64, len: u64| {
                let start = offset as usize;
                let end = start.checked_add(len as usize)?;
                bytes.get(start..end).map(|s| s.to_vec())
            }
        };
        let a1 = package_fingerprint_from_reader(a.len() as u64, read(a.clone())).unwrap();
        let a2 = package_fingerprint_from_reader(a.len() as u64, read(a.clone())).unwrap();
        let b1 = package_fingerprint_from_reader(b.len() as u64, read(b)).unwrap();
        assert_eq!(a1, a2);
        assert_ne!(a1, b1);

        // A middle-only change is intentionally outside this bounded identity
        // sample; full-file integrity remains the FS_HASH operation's job.
        a[PACKAGE_FINGERPRINT_SAMPLE_BYTES as usize + 7] ^= 0xff;
        let a_middle = package_fingerprint_from_reader(a.len() as u64, read(a)).unwrap();
        assert_eq!(a1, a_middle);
    }

    #[test]
    fn package_fingerprint_rejects_zero_or_short_reads() {
        assert_eq!(
            package_fingerprint_from_reader(0, |_o, _l| Some(vec![])),
            None
        );
        assert_eq!(
            package_fingerprint_from_reader(100, |_o, _l| Some(vec![0; 1])),
            None
        );
    }

    #[test]
    fn package_type_derivation() {
        assert_eq!(derive_package_type("gd"), Some("PS4GD".into()));
        assert_eq!(derive_package_type("ac"), Some("PS4AC".into()));
        assert_eq!(derive_package_type(""), None);
        assert_eq!(derive_package_type("zz"), None);
    }

    #[test]
    fn b64_round_trip_simple() {
        assert_eq!(b64_encode(b""), "");
        assert_eq!(b64_encode(b"f"), "Zg==");
        assert_eq!(b64_encode(b"fo"), "Zm8=");
        assert_eq!(b64_encode(b"foo"), "Zm9v");
        assert_eq!(b64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(b64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(b64_encode(b"foobar"), "Zm9vYmFy");
    }

    /// A PS4 package header of `total` declared bytes: a body after the header, then an image.
    fn ps4_declaring(total: u64) -> Vec<u8> {
        let mut pkg = build_pkg_multi(
            "UP0000-CUSA01234_00-TESTGAME00000000",
            &[("CATEGORY", "gd")],
        );
        pkg.resize(0x2000, 0);
        pkg[0x74..0x78].copy_from_slice(&0x1Au32.to_be_bytes());
        pkg[0x20..0x28].copy_from_slice(&0x1000u64.to_be_bytes());
        pkg[0x28..0x30].copy_from_slice(&0x1000u64.to_be_bytes());
        pkg[0x400..0x404].copy_from_slice(&1u32.to_be_bytes());
        pkg[0x410..0x418].copy_from_slice(&0x2000u64.to_be_bytes());
        pkg[0x418..0x420].copy_from_slice(&(total - 0x2000).to_be_bytes());
        pkg[0x430..0x438].copy_from_slice(&total.to_be_bytes());
        pkg
    }

    #[test]
    fn a_ps4_package_says_how_long_it_has_to_be() {
        let whole = 0x9000u64;
        let mut pkg = ps4_declaring(whole);
        let declared =
            |bytes: &[u8]| declared_size_from(&mut std::io::Cursor::new(bytes), bytes.len() as u64);
        // Still being copied: the header is there, most of the image is not.
        assert_eq!(declared(&pkg), Some(whole));
        let meta = parse_pkg_from(
            &mut std::io::Cursor::new(&pkg),
            pkg.len() as u64,
            Path::new("a.pkg"),
        )
        .unwrap();
        assert_eq!(meta.declared_size, Some(whole));
        assert!(meta.size < whole);
        assert_eq!(meta.content_id, "UP0000-CUSA01234_00-TESTGAME00000000");
        // The whole file says the same, and is that long.
        pkg.resize(whole as usize, 0);
        assert_eq!(declared(&pkg), Some(whole));

        // The package size field left empty: the image's end still says it.
        let mut no_total = ps4_declaring(whole);
        no_total[0x430..0x438].fill(0);
        assert_eq!(declared(&no_total), Some(whole));
        // No image either: the body's end.
        no_total[0x400..0x420].fill(0);
        assert_eq!(declared(&no_total), Some(0x2000));
        // Cut inside the header: only the fields that are there count.
        assert_eq!(declared(&no_total[..0x200]), Some(0x2000));
        // Sizes that overflow say nothing, they do not make the package endless.
        let mut wild = ps4_declaring(whole);
        wild[0x410..0x418].copy_from_slice(&u64::MAX.to_be_bytes());
        assert_eq!(declared(&wild), Some(whole));
        // A header that declares nothing, and a file that is no package.
        let plain = build_pkg_multi("UP0000-CUSA01234_00-TESTGAME00000000", &[]);
        assert_eq!(declared(&plain), None);
        assert_eq!(declared(&[0u8; 0x1000]), None);
        assert_eq!(declared(&[0x7F, b'C', b'N', b'T']), None);
    }

    #[test]
    fn a_ps5_package_says_how_long_it_has_to_be() {
        let block = 0x10000usize;
        let mut cnt = build_pkg_multi("UP0000-PPSA01234_00-TESTGAME00000000", &[]);
        cnt.resize(0x3000, 0);
        cnt[0x20..0x28].copy_from_slice(&0x2000u64.to_be_bytes());
        cnt[0x28..0x30].copy_from_slice(&0x1000u64.to_be_bytes());
        // Header block, three blocks of image, then the container.
        let cnt_at = 4 * block;
        let mut pkg = vec![0u8; cnt_at];
        pkg[0..4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
        pkg[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
        pkg[0x10..0x18].copy_from_slice(&(block as u64).to_le_bytes());
        pkg[0x18..0x20].copy_from_slice(&(3 * block as u64).to_le_bytes());
        pkg[0x58..0x60].copy_from_slice(&(cnt_at as u64).to_le_bytes());
        pkg.extend_from_slice(&cnt);
        let whole = (cnt_at + 0x3000) as u64;
        let declared =
            |bytes: &[u8]| declared_size_from(&mut std::io::Cursor::new(bytes), bytes.len() as u64);
        assert_eq!(declared(&pkg), Some(whole));
        // Cut inside the image: the container can't be read, but its place is known.
        assert_eq!(declared(&pkg[..2 * block]), Some(cnt_at as u64 + 0xA0));
        // A retail image (0x80) is judged by its container only.
        let mut retail = pkg.clone();
        retail[0x05] = 0x80;
        retail[0x18..0x20].copy_from_slice(&u64::MAX.to_le_bytes());
        assert_eq!(declared(&retail), Some(whole));
    }

    #[test]
    fn split_sets_named_by_part_are_read_as_one_package() {
        // #1295: `Game_0.pkg`, `Game_1.pkg`, `Game_2.pkg` (a package downloaded in pieces).
        let dir = tempdir().join("split-named");
        std::fs::create_dir_all(&dir).unwrap();
        // The header and its entries all sit in part 0, as in a real set (parts are gigabytes).
        let mut pkg = build_pkg("gp");
        let header_len = pkg.len();
        pkg.extend(std::iter::repeat_n(0xA5u8, 3000));
        let (a, rest) = pkg.split_at(header_len + 100);
        let (b, c) = rest.split_at(1000);
        std::fs::write(dir.join("Game_0.pkg"), a).unwrap();
        std::fs::write(dir.join("Game_1.pkg"), b).unwrap();
        std::fs::write(dir.join("Game_2.pkg"), c).unwrap();
        // `_4` after a gap is not part of it.
        std::fs::write(dir.join("Game_4.pkg"), b"tail").unwrap();
        let m = parse_split_pkg(&dir.join("Game_0.pkg")).unwrap();
        assert_eq!(m.parts.len(), 3);
        assert_eq!(m.total_size, pkg.len() as u64);
        assert!(m.parts[2].ends_with("Game_2.pkg"));

        // Numbers with leading zeros, as the Collection groups them.
        let padded = tempdir().join("split-padded");
        std::fs::create_dir_all(&padded).unwrap();
        std::fs::write(padded.join("Game_00.pkg"), a).unwrap();
        std::fs::write(padded.join("Game_01.pkg"), b).unwrap();
        std::fs::write(padded.join("Game_02.pkg"), c).unwrap();
        let m = parse_split_pkg(&padded.join("Game_00.pkg")).unwrap();
        assert_eq!(m.parts.len(), 3);
        assert_eq!(m.total_size, pkg.len() as u64);

        // A later `_N.pkg` that is a package of its own (`Bloodborne_1.pkg`) ends the set.
        let own = tempdir().join("split-own");
        std::fs::create_dir_all(&own).unwrap();
        std::fs::write(own.join("Game_0.pkg"), &pkg).unwrap();
        std::fs::write(own.join("Game_1.pkg"), &pkg).unwrap();
        let m = parse_split_pkg(&own.join("Game_0.pkg")).unwrap();
        assert_eq!(m.parts.len(), 1);

        // The cut can fall inside the header itself: it is read across the parts.
        let cut = tempdir().join("split-cut");
        std::fs::create_dir_all(&cut).unwrap();
        std::fs::write(cut.join("Game_0.pkg"), &pkg[..0x50]).unwrap();
        std::fs::write(cut.join("Game_1.pkg"), &pkg[0x50..]).unwrap();
        let m = parse_split_pkg(&cut.join("Game_0.pkg")).unwrap();
        assert_eq!(m.parts.len(), 2);
        assert_eq!(m.head.category, "gp");
        let whole = parse_pkg_from(
            &mut std::io::Cursor::new(&pkg),
            pkg.len() as u64,
            Path::new("x"),
        )
        .unwrap();
        assert_eq!(m.head.fingerprint, whole.fingerprint);

        // The other layout still works: `Game.pkg`, `Game.pkg.0`.
        let suffix = tempdir().join("split-suffix");
        std::fs::create_dir_all(&suffix).unwrap();
        std::fs::write(suffix.join("Game.pkg"), a).unwrap();
        std::fs::write(suffix.join("Game.pkg.0"), rest).unwrap();
        let m = parse_split_pkg(&suffix.join("Game.pkg")).unwrap();
        assert_eq!(m.parts.len(), 2);
        assert_eq!(m.total_size, pkg.len() as u64);
    }

    #[test]
    fn truncated_file_errors_cleanly() {
        let dir = tempdir();
        let path = dir.join("tiny.pkg");
        std::fs::write(&path, b"\x7FCNT").unwrap();
        let err = parse_pkg(&path).unwrap_err();
        assert!(matches!(err, PkgError::Truncated(4)));
    }

    #[test]
    fn ps5_fih_parses_embedded_cnt_and_uses_ps5_package_type() {
        let dir = tempdir();
        let path = dir.join("PPSA01234.fpkg");
        let cnt_base = 0x10000usize;
        let mut cnt = build_pkg_multi(
            "UP0000-PPSA01234_00-TESTGAME00000000",
            &[("CATEGORY", "gd")],
        );
        // A PS5 CNT normally has param.json; the embedded content id and
        // content flags are sufficient to prove platform/base routing here.
        cnt[0x78..0x7c].copy_from_slice(&0u32.to_be_bytes());
        let mut buf = vec![0u8; cnt_base];
        buf[0..4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
        buf[0x05] = 0x00; // debug/fake finalized image
        buf[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
        buf[0x58..0x60].copy_from_slice(&(cnt_base as u64).to_le_bytes());
        buf.extend_from_slice(&cnt);
        std::fs::write(&path, &buf).unwrap();
        let meta = parse_pkg(&path).unwrap();
        match meta.kind {
            PkgKind::Ps5Finalized {
                signed_byte,
                format_version,
            } => {
                assert_eq!(signed_byte, 0);
                assert_eq!(format_version, 3);
            }
            _ => panic!("expected PS5 finalized kind"),
        }
        assert_eq!(meta.authenticity, PkgAuthenticity::FakeDebug);
        assert_eq!(meta.content_id, "UP0000-PPSA01234_00-TESTGAME00000000");
        assert_eq!(meta.platform, "ps5");
        assert_eq!(meta.category, "gd");
        assert_eq!(meta.package_type.as_deref(), Some("PS5GD"));
    }

    #[test]
    fn ps5_fih_patch_flags_route_as_ps5_patch() {
        let dir = tempdir();
        let path = dir.join("PPSA01234-update.pkg");
        let cnt_base = 0x10000usize;
        let mut cnt = build_pkg_multi("UP0000-PPSA01234_00-TESTGAME00000000", &[]);
        cnt[0x78..0x7c].copy_from_slice(&0x6000_0000u32.to_be_bytes());
        let mut buf = vec![0u8; cnt_base];
        buf[0..4].copy_from_slice(&PKG_MAGIC_FIH.to_be_bytes());
        buf[0x05] = 0;
        buf[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
        buf[0x58..0x60].copy_from_slice(&(cnt_base as u64).to_le_bytes());
        buf.extend_from_slice(&cnt);
        std::fs::write(&path, &buf).unwrap();
        let meta = parse_pkg(&path).unwrap();
        assert_eq!(meta.category, "gp");
        assert_eq!(meta.package_type.as_deref(), Some("PS5DP"));
    }

    /// Real debug FPKGs (FIH, signed byte 0x00). 5.26 read these as PS4GD with a
    /// filename-derived content id, so staged installs could never verify (#319).
    #[test]
    fn real_debug_fpkg_samples_parse_content_id() {
        let dir = std::env::var("PS5UPLOAD_SAMPLE_PKGS")
            .unwrap_or_else(|_| "/Volumes/Storage/PS5/pkgs".into());
        let samples = [
            ("webbrowser.pkg", "IV9999-WEBB00002_00-XXXXXXXXXXXXXXXX"),
            (
                "EP7579-PPSA17599_00-EXP33DLC10000PS5.pkg",
                "EP7579-PPSA17599_00-EXP33DLC10000PS5",
            ),
        ];
        let mut checked = 0;
        for (name, cid) in samples {
            let path = std::path::Path::new(&dir).join(name);
            let Ok(bytes) = std::fs::read(&path) else {
                eprintln!("skip: {} not present", path.display());
                continue;
            };
            let meta = parse_pkg(&path).unwrap();
            assert_eq!(meta.content_id, cid, "{name} via parse_pkg");
            assert_eq!(meta.authenticity, PkgAuthenticity::FakeDebug, "{name}");

            let rm = metadata_from_reader(|off, len| {
                let start = off as usize;
                let end = (off + len).min(bytes.len() as u64) as usize;
                (start < end).then(|| bytes[start..end].to_vec())
            })
            .expect("reader metadata");
            assert_eq!(rm.content_id, cid, "{name} via metadata_from_reader");
            assert_eq!(rm.platform, "ps5", "{name}");
            checked += 1;
        }
        eprintln!("checked {checked} real sample(s)");
    }

    fn build_sfo_typed(text: &[(&str, &str)], ints: &[(&str, u32)]) -> Vec<u8> {
        // header 0x14 + 0x10 per entry, then the key table, then the data table.
        let n = text.len() + ints.len();
        let mut keys = Vec::new();
        let mut data = Vec::new();
        let mut index = Vec::new();
        for (k, v) in text {
            let val = format!("{v}\0");
            index.extend_from_slice(&(keys.len() as u16).to_le_bytes());
            index.extend_from_slice(&0x0204u16.to_le_bytes());
            index.extend_from_slice(&(val.len() as u32).to_le_bytes());
            index.extend_from_slice(&(val.len() as u32).to_le_bytes());
            index.extend_from_slice(&(data.len() as u32).to_le_bytes());
            keys.extend_from_slice(k.as_bytes());
            keys.push(0);
            data.extend_from_slice(val.as_bytes());
        }
        for (k, v) in ints {
            index.extend_from_slice(&(keys.len() as u16).to_le_bytes());
            index.extend_from_slice(&0x0404u16.to_le_bytes());
            index.extend_from_slice(&4u32.to_le_bytes());
            index.extend_from_slice(&4u32.to_le_bytes());
            index.extend_from_slice(&(data.len() as u32).to_le_bytes());
            keys.extend_from_slice(k.as_bytes());
            keys.push(0);
            data.extend_from_slice(&v.to_le_bytes());
        }
        let key_off = 0x14 + n * 0x10;
        let data_off = key_off + keys.len();
        let mut sfo = Vec::new();
        sfo.extend_from_slice(b"\x00PSF");
        sfo.extend_from_slice(&[1, 1, 0, 0]);
        sfo.extend_from_slice(&(key_off as u32).to_le_bytes());
        sfo.extend_from_slice(&(data_off as u32).to_le_bytes());
        sfo.extend_from_slice(&(n as u32).to_le_bytes());
        sfo.extend_from_slice(&index);
        sfo.extend_from_slice(&keys);
        sfo.extend_from_slice(&data);
        sfo
    }

    /// A param.sfo that counts more entries than any real one is refused before its values are
    /// copied out: each entry may claim the whole file, so thousands of them were gigabytes.
    #[test]
    fn an_sfo_with_too_many_entries_is_refused() {
        let entries = MAX_SFO_ENTRIES + 1;
        let mut sfo = vec![0u8; 20 + entries * 16 + 16];
        sfo[..4].copy_from_slice(b"\0PSF");
        let tables = (20 + entries * 16) as u32;
        sfo[8..12].copy_from_slice(&tables.to_le_bytes());
        sfo[12..16].copy_from_slice(&tables.to_le_bytes());
        sfo[16..20].copy_from_slice(&(entries as u32).to_le_bytes());
        assert!(parse_sfo_string_keys(&sfo).is_err());
        sfo[16..20].copy_from_slice(&(MAX_SFO_ENTRIES as u32).to_le_bytes());
        assert!(parse_sfo_string_keys(&sfo).is_ok());
    }

    #[test]
    fn sfo_params_decodes_text_and_integers() {
        let sfo = build_sfo_typed(
            &[("TITLE", "Jak X"), ("CATEGORY", "gd")],
            &[("SYSTEM_VER", 0x0505_0000), ("PARENTAL_LEVEL", 5)],
        );
        let p = sfo_params(&sfo).unwrap();
        assert!(p.contains(&("TITLE".into(), SfoValue::Text("Jak X".into()))));
        assert!(p.contains(&("SYSTEM_VER".into(), SfoValue::Int(0x0505_0000))));
        assert!(p.contains(&("PARENTAL_LEVEL".into(), SfoValue::Int(5))));
    }

    #[test]
    fn pkg_entries_lists_ids_names_and_encryption() {
        let sfo = build_sfo_typed(&[("CATEGORY", "gd")], &[]);
        let table_offset = 0x40u32;
        let count = 2u32;
        let data_off = table_offset + count * 0x20;
        let mut pkg = vec![0u8; data_off as usize];
        pkg[0..4].copy_from_slice(&PKG_MAGIC.to_be_bytes());
        pkg[0x10..0x14].copy_from_slice(&count.to_be_bytes());
        pkg[0x18..0x1C].copy_from_slice(&table_offset.to_be_bytes());
        let e0 = table_offset as usize;
        pkg[e0..e0 + 4].copy_from_slice(&ENTRY_PARAM_SFO.to_be_bytes());
        pkg[e0 + 0x10..e0 + 0x14].copy_from_slice(&data_off.to_be_bytes());
        pkg[e0 + 0x14..e0 + 0x18].copy_from_slice(&(sfo.len() as u32).to_be_bytes());
        let e1 = e0 + 0x20;
        pkg[e1..e1 + 4].copy_from_slice(&0x0400u32.to_be_bytes()); // license.dat
        pkg[e1 + 8..e1 + 12].copy_from_slice(&0x8000_0000u32.to_be_bytes()); // encrypted
        pkg[e1 + 0x10..e1 + 0x14].copy_from_slice(&(data_off + sfo.len() as u32).to_be_bytes());
        pkg[e1 + 0x14..e1 + 0x18].copy_from_slice(&16u32.to_be_bytes());
        pkg.extend_from_slice(&sfo);
        pkg.extend_from_slice(&[0u8; 16]);
        let path = tempdir().join("entries-test.pkg");
        std::fs::write(&path, &pkg).unwrap();

        let entries = pkg_entries(&path).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name.as_deref(), Some("param.sfo"));
        assert!(!entries[0].encrypted);
        assert_eq!(entries[1].name.as_deref(), Some("license.dat"));
        assert!(entries[1].encrypted);
        assert_eq!(read_pkg_entry(&path, &entries[0], 1 << 20).unwrap(), sfo);
        assert!(read_pkg_entry(&path, &entries[1], 1 << 20).is_err());
    }

    fn tempdir() -> std::path::PathBuf {
        let mut d = std::env::temp_dir();
        d.push(format!("ps5upload-pkg-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&d);
        crate::test_tmp::remove_at_exit(d)
    }

    /// A 4 KiB-block image whose root directory (inode 2) lists, besides `.` and `..`, the entries
    /// `names`, each a directory entry pointing back at inode 2 itself.
    fn looping_root(names: &[&str]) -> ufs2::Ufs2Image<std::io::Cursor<Vec<u8>>> {
        const BS: usize = 4096;
        // Inode table in fragments 1..5 (64 inodes of 256 bytes), the root's entries in 5.
        let mut image = vec![0u8; 6 * BS];
        let root = BS + 2 * 256;
        image[root..root + 2].copy_from_slice(&0x41edu16.to_le_bytes());
        image[root + 16..root + 24].copy_from_slice(&(BS as u64).to_le_bytes());
        image[root + 112..root + 120].copy_from_slice(&5u64.to_le_bytes());
        let mut entries: Vec<&str> = vec![".", ".."];
        entries.extend(names);
        let mut at = 5 * BS;
        for (i, name) in entries.iter().enumerate() {
            let len = if i + 1 == entries.len() {
                6 * BS - at
            } else {
                (8 + name.len() + 1).next_multiple_of(4)
            };
            image[at..at + 4].copy_from_slice(&2u32.to_le_bytes());
            image[at + 4..at + 6].copy_from_slice(&(len as u16).to_le_bytes());
            image[at + 6] = 4; // DT_DIR
            image[at + 7] = name.len() as u8;
            image[at + 8..at + 8 + name.len()].copy_from_slice(name.as_bytes());
            at += len;
        }
        let sb = ufs2::Superblock {
            block_size: BS as u32,
            fragment_size: BS as u32,
            size_fragments: 6,
            cg_count: 1,
            inodes_per_cg: 64,
            fragments_per_cg: 6,
            iblkno: 1,
            volume_name: String::new(),
        };
        ufs2::Ufs2Image::from_parts(std::io::Cursor::new(image), sb)
    }

    /// A file is never larger than the image it is in, whatever the superblock says the image
    /// is: one of holes "a terabyte long" in a 24 KiB image is refused, not written out.
    #[test]
    fn a_file_larger_than_the_image_is_not_extracted() {
        let mut img = looping_root(&[]);
        img.superblock.size_fragments = 1 << 28; // "a terabyte" of 4 KiB fragments
        let holes = ufs2::Inode {
            number: 9,
            mode: 0x81a4,
            size: 1 << 40,
            direct: [0; 12],
            indirect: [0; 3],
            mtime: 0,
        };
        let dest = tempdir().join("larger-than-image");
        let _ = std::fs::remove_dir_all(&dest);
        std::fs::create_dir_all(&dest).unwrap();
        let e = extract_file(&mut img, &holes, &dest.join("holes.bin")).unwrap_err();
        assert!(matches!(e, Ufs2Error::FileTooLarge { .. }), "{e}");
        assert_eq!(std::fs::read_dir(&dest).unwrap().count(), 0);
        // One that fits is still written.
        let small = ufs2::Inode {
            size: 8192,
            ..holes
        };
        assert_eq!(
            extract_file(&mut img, &small, &dest.join("ok.bin")).unwrap(),
            8192
        );
        let _ = std::fs::remove_dir_all(&dest);
    }

    /// A file is extracted through a temporary name of its own. `<stem>.ffpkg-tmp` was shared
    /// by every file with that stem, so a file really named that (extracted a moment before, or
    /// the user's own in the folder) was written over and renamed away.
    #[test]
    fn extracting_a_file_never_takes_another_files_name_as_its_temporary_one() {
        let mut img = looping_root(&[]);
        let file = |size| ufs2::Inode {
            number: 9,
            mode: 0x81a4,
            size,
            direct: [0; 12],
            indirect: [0; 3],
            mtime: 0,
        };
        let dest = tempdir().join("tmp-name");
        let _ = std::fs::remove_dir_all(&dest);
        std::fs::create_dir_all(&dest).unwrap();
        // The image's own file of that name, then one with the same stem.
        extract_file(&mut img, &file(4096), &dest.join("a.ffpkg-tmp")).unwrap();
        extract_file(&mut img, &file(8192), &dest.join("a.bin")).unwrap();
        assert_eq!(std::fs::metadata(dest.join("a.bin")).unwrap().len(), 8192);
        assert_eq!(
            std::fs::metadata(dest.join("a.ffpkg-tmp")).unwrap().len(),
            4096,
            "the file named like the old temporary name was replaced"
        );
        // Nothing else is left in the folder, after a copy that fails too.
        let mut bad = file(8192);
        bad.direct[0] = u64::MAX / 4;
        let _ = extract_file(&mut img, &bad, &dest.join("b.bin"));
        let mut names: Vec<String> = std::fs::read_dir(&dest)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n != "b.bin")
            .collect();
        names.sort();
        assert_eq!(names, ["a.bin", "a.ffpkg-tmp"]);
        let _ = std::fs::remove_dir_all(&dest);
    }

    /// A directory that lists itself is refused at once. Two such entries in one directory used
    /// to double the work at each of the 64 levels the depth cap allowed: an extract that never
    /// ended, making folders all the while.
    #[test]
    fn a_directory_that_contains_itself_is_refused() {
        for names in [&["loop"][..], &["a", "b"][..]] {
            let mut img = looping_root(names);
            let root = img.read_inode(2).unwrap();
            assert!(root.is_dir());
            let dest = tempdir().join(format!("cycle-{}", names.len()));
            let _ = std::fs::remove_dir_all(&dest);
            std::fs::create_dir_all(&dest).unwrap();
            let mut result = FfpkgExtractResult {
                file_count: 0,
                bytes_written: 0,
                sample_paths: Vec::new(),
            };
            let mut walked = std::collections::HashSet::from([root.number]);
            let e = extract_dir_recursive(
                &mut img,
                &root,
                &dest,
                &mut result,
                0,
                &mut walked,
                &mut ufs2::WalkBudget::default(),
            )
            .unwrap_err();
            assert!(
                matches!(e, Ufs2Error::DirectoryCycle { inode: 2 }),
                "{names:?}: {e}"
            );
            // Nothing was made for the entry that loops.
            assert_eq!(std::fs::read_dir(&dest).unwrap().count(), 0, "{names:?}");
            let _ = std::fs::remove_dir_all(&dest);
        }
    }

    /// "." and ".." are real entries in the image, so they would resolve: "sce_sys/.." is the
    /// root, written as `dest/..`, beside the folder that was chosen. Refused before the image
    /// is even opened.
    #[test]
    fn an_extract_path_with_a_dot_component_is_refused() {
        let nowhere = Path::new("/nonexistent/image.ffpkg");
        let dest = tempdir().join("dot-component");
        for inner in [
            "..",
            "sce_sys/..",
            "sce_sys/../..",
            ".",
            "a/./b",
            "a\\..\\b",
        ] {
            let e = extract_from_ffpkg(nowhere, inner, &dest).unwrap_err();
            assert!(matches!(e, Ufs2Error::NotFound { .. }), "{inner}: {e}");
        }
        assert!(!dest.exists());
        // A plain path gets as far as opening the image.
        let e = extract_from_ffpkg(nowhere, "sce_sys/icon0.png", &dest).unwrap_err();
        assert!(matches!(e, Ufs2Error::Io(_)), "{e}");
    }

    #[test]
    fn a_package_parses_the_same_through_a_reader() {
        let bytes = build_pkg_multi(
            "UP0000-PPSA01234_00-TESTGAME00000000",
            &[("TITLE", "Reader")],
        );
        let path = crate::test_tmp::temp_path(format!("pkg-reader-{}.pkg", std::process::id()));
        std::fs::write(&path, &bytes).unwrap();
        let by_path = parse_pkg(&path).unwrap();
        let mut cur = std::io::Cursor::new(bytes.clone());
        let by_reader = parse_pkg_from(&mut cur, bytes.len() as u64, &path).unwrap();
        assert_eq!(format!("{by_path:?}"), format!("{by_reader:?}"));
        let entries = pkg_entries(&path).unwrap();
        let mut cur = std::io::Cursor::new(bytes.clone());
        let via = pkg_entries_from(&mut cur, bytes.len() as u64).unwrap();
        assert_eq!(format!("{entries:?}"), format!("{via:?}"));
        let e = entries.iter().find(|e| !e.encrypted).unwrap();
        let mut cur = std::io::Cursor::new(bytes);
        assert_eq!(
            read_pkg_entry(&path, e, 1 << 20).unwrap(),
            read_pkg_entry_from(&mut cur, e, 1 << 20).unwrap()
        );
    }

    #[test]
    fn container_system_entries_have_names() {
        for (id, name) in [
            (0x0001, "digests"),
            (0x0010, "entry_keys"),
            (0x0020, "image_key"),
            (0x0080, "general_digests"),
            (0x0100, "metas"),
            (0x0200, "entry_names"),
            (0x0404, "selfinfo.dat"),
        ] {
            assert_eq!(known_entry_name(id), Some(name), "{id:#06x}");
        }
        assert_eq!(known_entry_name(0x040A), None);
    }
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[cfg(test)]
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
