//! The watch folder: finds finished downloads, decides what they are and hands them to the
//! engine queue.
//!
//! A top-level entry of the watch folder (a file, or a torrent's folder) is finished when
//! nothing under it ends in `.!qB` (qBittorrent's suffix for what it is still writing) and its
//! total size, file count and newest modification have stayed the same for [`STABLE_MS`]. A
//! folder holding `.pkg` files gives one item per `.pkg` (base, update and DLC separately); a
//! `.pkg` at the top is one item; an archive at the top is one `archive` item; anything else
//! is one `other` item (or `folder` for a directory), uploaded only when the settings say so.
//!
//! Every item's id is made from its kind, path, size and modification time, so the same file is
//! imported once; a newer copy (another size or modification) replaces a finished, failed or
//! ignored item with the same path, but never one that is already waiting in the queue.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{Data, ProwlarrState, STABLE_MS};

/// How many finished imports are kept in the ledger (the newest are kept).
pub(crate) const MAX_ITEMS: usize = 200;
/// How deep a download's folder is searched for `.pkg` files and `.!qB` files.
const MAX_DEPTH: usize = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    /// A `.pkg` (PS5 or PS4).
    Pkg,
    /// A `.zip`, `.7z`, `.rar`, tar or `.zst`: not installed automatically.
    Archive,
    /// A single file that is neither.
    Other,
    /// A directory with no `.pkg` or archive: uploaded as a folder when the settings allow it.
    Folder,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Pkg => "pkg",
            Kind::Archive => "archive",
            Kind::Other => "other",
            Kind::Folder => "folder",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ImportStatus {
    /// Finished and waiting for someone to run it (auto-install off, or it needs a console).
    Ready,
    /// In the engine queue.
    Queued,
    /// Not wanted: `non_pkg_action` is `ignore`.
    Ignored,
    /// Its queue item finished.
    Done,
    /// An archive being unpacked into the hidden `.extracted` folder.
    Extracting,
    /// An archive that was unpacked; what it held is shown as its own items.
    Extracted,
    /// Its queue item failed, was stopped or was interrupted.
    Failed,
}

/// What a `.pkg` says about the game inside it, read from its header and PARAM.SFO (the same
/// parser the install and Library use). Shown beside the import so a release of several
/// packages can be told apart (base, update, DLC; PS5 or PS4; which version).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct PackageInfo {
    /// The game's title (`PARAM.SFO` TITLE), empty when the package has none.
    pub(crate) title: String,
    /// The title id (`PPSA01234`, `CUSA12345`), empty when unknown.
    pub(crate) title_id: String,
    /// The version this package brings (`01.04`), empty when unknown.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) app_ver: String,
    /// `base`, `patch` (an update) or `dlc`.
    #[serde(default)]
    pub(crate) kind: String,
    /// `ps5`, `ps4`, or empty when the header does not say.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) platform: String,
    /// The 36-character content id, when the package has one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) content_id: String,
}

/// Reads a `.pkg`'s game info; `None` when it is not a package this parser knows (a plain or
/// truncated file) or has neither a title nor a title id.
pub(crate) fn read_package_info(path: &Path) -> Option<PackageInfo> {
    let raw = path.to_string_lossy();
    let meta = if crate::remote::path::is_remote(&raw) {
        // A package in a watch folder on a saved server: read its header through the same
        // connection the upload uses (seekable read-ahead, only the header bytes are fetched).
        use ps5upload_core::source_fs::SourceFs;
        let handle = tokio::runtime::Handle::try_current().ok()?;
        let (fs, server) = handle
            .block_on(crate::remote::source_fs::RemoteSourceFs::for_path(&raw))
            .ok()?;
        let info = fs.metadata(Path::new(&server)).ok()?;
        let mut reader = fs.open(Path::new(&server)).ok()?;
        ps5upload_pkg::parse_pkg_from(&mut reader, info.len, path).ok()?
    } else {
        ps5upload_pkg::parse_pkg(path).ok()?
    };
    let title = meta.title.trim().to_string();
    let title_id = meta.title_id.trim().to_string();
    if title.is_empty() && title_id.is_empty() {
        return None;
    }
    let kind = ps5upload_pkg::kind::classify(meta.content_type, meta.content_flags, &meta.category)
        .0
        .as_str()
        .to_string();
    Some(PackageInfo {
        title,
        title_id,
        app_ver: meta.app_ver.trim().to_string(),
        kind,
        platform: meta.platform.trim().to_ascii_lowercase(),
        content_id: meta.content_id.trim().to_string(),
    })
}

/// One file (or folder) the watcher is looking after, as the app sees it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Item {
    pub(crate) id: String,
    /// The file (or folder) name.
    pub(crate) name: String,
    /// The top-level download it came in (the torrent's name), for showing a multi-package
    /// release together.
    #[serde(default)]
    pub(crate) group: String,
    /// The path to the `.pkg`, archive, file or folder.
    pub(crate) path: String,
    pub(crate) kind: Kind,
    pub(crate) size: u64,
    /// Unix ms of the file's (or newest file's) modification.
    pub(crate) modified_ms: u64,
    /// Unix ms it was first seen finished.
    pub(crate) detected_ms: u64,
    pub(crate) status: ImportStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) console: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) queue_item: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
    /// For a `.pkg`: the game inside it, when the header and PARAM.SFO could be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) package: Option<PackageInfo>,
}

/// The import ledger, kept in `prowlarr.json`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct Ledger {
    #[serde(default)]
    pub(crate) items: Vec<Item>,
}

impl Ledger {
    pub(crate) fn new(items: Vec<Item>) -> Self {
        // Ledgers written by earlier builds carried statuses for queueing and unpacking that
        // no longer exist, and items from `.extracted` copies that are not used any more.
        // Everything that is left waits as ready; the app hands it to Upload & Install or
        // Workshop.
        let items: Vec<Item> = items
            .into_iter()
            .filter(|item| {
                let normalized = item.path.replace('\\', "/");
                !normalized.contains("/.extracted/")
            })
            .map(|mut item| {
                item.status = ImportStatus::Ready;
                item.console = None;
                item.queue_item = None;
                item.error = None;
                item
            })
            .collect();
        let mut ledger = Self { items };
        ledger.enforce_cap();
        ledger
    }

    fn enforce_cap(&mut self) {
        self.items.truncate(MAX_ITEMS);
    }
}

/// Entries seen in the watch folder and the moment their size and modification last changed.
#[derive(Default)]
pub(crate) struct Seen {
    entries: BTreeMap<PathBuf, SeenEntry>,
}

struct SeenEntry {
    /// `(size, newest modification, file count)`.
    signature: (u64, u64, usize),
    since_ms: u64,
}

/// What a finished top-level entry holds: one candidate per `.pkg`, archive set, other file or
/// folder.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Candidate {
    pub(crate) path: PathBuf,
    pub(crate) kind: Kind,
    pub(crate) size: u64,
    pub(crate) modified_ms: u64,
    pub(crate) name: String,
    pub(crate) group: String,
}

/// Why `POST /api/prowlarr/imports/{id}/run` refused.
#[derive(Debug)]
pub(crate) enum RunError {
    NotFound(String),
    Bad(String),
    Queue(String),
}

/// A PlayStation package: `.pkg` or a fake package `.fpkg` (any case).
pub(crate) fn is_pkg(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".pkg") || lower.ends_with(".fpkg")
}

/// A PlayStation game image file (PS5 exFAT dump, PFS image, compressed image).
pub(crate) fn is_ps_image(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".exfat", ".ffpfs", ".ffpfsc"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// Whether a path inside a download is something only a PS4/PS5 game dump has.
fn is_game_marker(path: &str) -> bool {
    let lower = path.replace('\\', "/").to_ascii_lowercase();
    lower.ends_with(".pkg")
        || lower.ends_with(".fpkg")
        || lower.ends_with("/sce_sys/param.json")
        || lower.ends_with("/sce_sys/param.sfo")
        || lower.ends_with("/eboot.bin")
        || is_ps_image(&lower)
}

/// Whether an archive looks like a PS5/PS4 download: it holds a package, a game folder's
/// metadata or a game image. An archive that cannot be listed (an encrypted RAR, an unreadable
/// or unsupported format) is kept rather than hiding a possible game release, and archives on
/// saved servers are kept without a round trip.
fn archive_looks_playstation(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    if crate::remote::path::is_remote(&raw) {
        return true;
    }
    let lower = raw.to_ascii_lowercase();
    let inspectable = [".zip", ".7z", ".rar"]
        .iter()
        .any(|ext| lower.ends_with(ext));
    if !inspectable {
        return true;
    }
    match ps5upload_core::archive_stream::list(path, None) {
        Ok(listing) => listing.files.iter().any(|f| is_game_marker(&f.path)),
        Err(_) => true,
    }
}

/// Whether a folder looks like a PS4/PS5 game dump (has sce_sys metadata or an image, looking a
/// few folders down like the rest of the watcher; remote folders cannot be checked cheaply and
/// are kept).
fn folder_looks_playstation(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    if crate::remote::path::is_remote(&raw) {
        return true;
    }
    fn walk(dir: &Path, depth: usize) -> bool {
        if depth > 4 {
            return false;
        }
        let Ok(read) = std::fs::read_dir(dir) else {
            return false;
        };
        let mut dirs = Vec::new();
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                dirs.push(entry.path());
            } else {
                let full = entry.path().to_string_lossy().to_string();
                if is_game_marker(&full) {
                    return true;
                }
            }
        }
        dirs.into_iter().any(|d| walk(&d, depth + 1))
    }
    walk(path, 0)
}

/// Whether an existing import is PS4/PS5 content worth showing.
fn item_is_playstation(item: &Item) -> bool {
    match item.kind {
        Kind::Pkg => true,
        Kind::Archive => archive_looks_playstation(Path::new(&item.path)),
        Kind::Folder => folder_looks_playstation(Path::new(&item.path)),
        Kind::Other => is_pkg(&item.name) || is_ps_image(&item.name),
    }
}

/// A file name that is an archive ps5upload can unpack or send.
pub(crate) fn is_archive(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        ".zip", ".7z", ".rar", ".tar", ".tar.zst", ".tar.gz", ".tar.xz", ".tar.bz2", ".zst",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

/// A name the download client is still writing (`Name.pkg.!qB`, `Name.part` and browser
/// leftovers). qBittorrent uses `.!qB`; the others cover a torrent added by hand from a browser.
pub(crate) fn is_incomplete(name: &str) -> bool {
    name.ends_with(".!qB") || name.ends_with(".part") || name.ends_with(".crdownload")
}

fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Walks one top-level entry: total size, file count, newest modification, any `.!qB`, and
/// every `.pkg` and top-level file inside a directory.
struct EntryScan {
    is_dir: bool,
    incomplete: bool,
    size: u64,
    newest_ms: u64,
    file_count: usize,
    pkg_files: Vec<PathBuf>,
    top_files: Vec<PathBuf>,
    /// Inside a folder: has sce_sys metadata, eboot.bin or a game image.
    ps_marker: bool,
}

fn scan_entry(path: &Path) -> std::io::Result<EntryScan> {
    let meta = std::fs::metadata(path)?;
    let name = file_name(path);
    let is_dir = meta.is_dir();
    let mut scan = EntryScan {
        is_dir,
        incomplete: !is_dir && is_incomplete(&name),
        size: if meta.is_file() { meta.len() } else { 0 },
        newest_ms: mtime_ms(&meta),
        file_count: usize::from(meta.is_file()),
        pkg_files: Vec::new(),
        top_files: Vec::new(),
        ps_marker: false,
    };
    if meta.is_file() {
        if is_pkg(&name) {
            scan.pkg_files.push(path.to_path_buf());
        }
        scan.top_files.push(path.to_path_buf());
    } else if meta.is_dir() {
        walk(path, &mut scan, 0);
        scan.pkg_files.sort();
        scan.top_files.sort();
    }
    Ok(scan)
}

fn walk(dir: &Path, scan: &mut EntryScan, depth: usize) {
    if depth >= MAX_DEPTH {
        return;
    }
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if is_incomplete(&name) {
            scan.incomplete = true;
            continue;
        }
        let path = entry.path();
        // Link targets are not followed: a download folder must not be able to point the
        // watcher at the rest of the disk (or into a loop).
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk(&path, scan, depth + 1);
        } else if meta.is_file() {
            scan.size = scan.size.saturating_add(meta.len());
            scan.file_count += 1;
            scan.newest_ms = scan.newest_ms.max(mtime_ms(&meta));
            if is_game_marker(&path.to_string_lossy()) {
                scan.ps_marker = true;
            }
            if is_pkg(&name) {
                scan.pkg_files.push(path.clone());
            }
            if depth == 0 {
                scan.top_files.push(path);
            }
        }
    }
}

/// A watch folder on a saved server (`remote://<id>/<path>`): listings and file reads go
/// through the server's connection. A grab's download client can save straight to a NAS folder.
struct RemoteScan {
    fs: std::sync::Arc<crate::remote::source_fs::RemoteSourceFs>,
    /// The folder's `remote://` URL without a trailing slash.
    root_url: String,
}

impl RemoteScan {
    fn open(folder: &str, rt: Option<&tokio::runtime::Handle>) -> Result<Self, String> {
        let parsed = crate::remote::path::parse(folder).map_err(|e| e.to_string())?;
        let _ = parsed;
        let handle = rt
            .cloned()
            .or_else(|| tokio::runtime::Handle::try_current().ok())
            .ok_or_else(|| format!("{folder}: no runtime to reach the server from"))?;
        let (fs, _) = handle
            .block_on(crate::remote::source_fs::RemoteSourceFs::for_path(folder))
            .map_err(|e| format!("{folder}: {e}"))?;
        Ok(Self {
            fs,
            root_url: folder.trim_end_matches('/').to_string(),
        })
    }

    fn child_url(&self, parent_url: &str, name: &str) -> PathBuf {
        PathBuf::from(format!(
            "{}/{}",
            parent_url.trim_end_matches('/'),
            crate::remote::path::encode_segment(name)
        ))
    }
}

fn remote_mtime_ms(e: &crate::remote::Entry) -> u64 {
    e.mtime
        .filter(|t| *t > 0)
        .map(|t| t as u64 * 1000)
        .unwrap_or(0)
}

fn scan_remote_entry(
    rs: &RemoteScan,
    server_dir: &str,
    url: &Path,
    listed: &crate::remote::Entry,
) -> EntryScan {
    let name = file_name(url);
    let mut scan = EntryScan {
        is_dir: listed.is_dir,
        incomplete: !listed.is_dir && is_incomplete(&name),
        size: if listed.is_dir { 0 } else { listed.size },
        newest_ms: remote_mtime_ms(listed),
        file_count: usize::from(!listed.is_dir),
        pkg_files: Vec::new(),
        top_files: Vec::new(),
        ps_marker: false,
    };
    if listed.is_dir {
        walk_remote(rs, server_dir, url, &mut scan, 0);
        scan.pkg_files.sort();
        scan.top_files.sort();
    } else {
        if is_pkg(&name) {
            scan.pkg_files.push(url.to_path_buf());
        }
        scan.top_files.push(url.to_path_buf());
    }
    scan
}

fn walk_remote(
    rs: &RemoteScan,
    server_dir: &str,
    parent_url: &Path,
    scan: &mut EntryScan,
    depth: usize,
) {
    if depth >= MAX_DEPTH {
        return;
    }
    let Ok(entries) = rs.fs.entries(server_dir) else {
        return;
    };
    for e in entries {
        if e.name.starts_with('.') {
            continue;
        }
        if is_incomplete(&e.name) {
            scan.incomplete = true;
            continue;
        }
        let Ok(child_server) = crate::remote::path::join(server_dir, &e.name) else {
            continue;
        };
        let child_url = rs.child_url(&parent_url.to_string_lossy(), &e.name);
        if e.is_dir {
            walk_remote(rs, &child_server, &child_url, scan, depth + 1);
        } else {
            scan.size = scan.size.saturating_add(e.size);
            scan.file_count += 1;
            scan.newest_ms = scan.newest_ms.max(remote_mtime_ms(&e));
            if is_game_marker(&child_url.to_string_lossy()) {
                scan.ps_marker = true;
            }
            if is_pkg(&e.name) {
                scan.pkg_files.push(child_url.clone());
            }
            if depth == 0 {
                scan.top_files.push(child_url);
            }
        }
    }
}

/// Remote counterpart of `pkg_candidates`: sizes and times through the connection.
fn pkg_candidates_remote(rs: &RemoteScan, paths: &[PathBuf], group: &str) -> Vec<Candidate> {
    use ps5upload_core::source_fs::SourceFs;
    paths
        .iter()
        .filter_map(|path| {
            let raw = path.to_string_lossy();
            let parsed = crate::remote::path::parse(&raw).ok()?;
            let meta = rs.fs.metadata(Path::new(&parsed.path)).ok()?;
            let modified_ms = rs.fs.mtime(Path::new(&parsed.path)).unwrap_or(0) * 1000;
            Some(Candidate {
                path: path.clone(),
                kind: Kind::Pkg,
                size: meta.len,
                modified_ms,
                name: file_name(path),
                group: group.to_string(),
            })
        })
        .collect()
}

/// Remote counterpart of `archive_parts_in`.
fn archive_parts_in_remote(rs: &RemoteScan, files: &[PathBuf]) -> Vec<ArchivePart> {
    use ps5upload_core::source_fs::SourceFs;
    let mut parts = Vec::new();
    for path in files {
        let name = file_name(path);
        if let Some((key, index, base)) = archive_part(&name) {
            let raw = path.to_string_lossy();
            let Ok(parsed) = crate::remote::path::parse(&raw) else {
                continue;
            };
            let Ok(meta) = rs.fs.metadata(Path::new(&parsed.path)) else {
                continue;
            };
            parts.push(ArchivePart {
                key,
                index,
                base,
                path: path.clone(),
                size: meta.len,
                modified_ms: rs.fs.mtime(Path::new(&parsed.path)).unwrap_or(0) * 1000,
                ready: true,
            });
        }
    }
    parts
}

/// One file of an archive set (a single archive, a `.partNN.rar` set or a `.rar` + `.rNN` set).
#[derive(Clone, Debug)]
struct ArchivePart {
    key: String,
    index: u32,
    base: String,
    path: PathBuf,
    size: u64,
    modified_ms: u64,
    ready: bool,
}

/// How a file name takes part in an archive set: its set key, its place in the set (0 is the
/// `.rar` of an old-style set, 1 the first `.partNN.rar`), and the base name without the
/// volume suffix. `.!qB` is ignored first, so a volume still being written belongs to the set
/// and keeps it from being ready.
fn archive_part(name: &str) -> Option<(String, u32, String)> {
    let name = name.strip_suffix(".!qB").unwrap_or(name);
    if name.starts_with('.') {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    if !is_archive(name) && ps5upload_core::archive_extract::rar_old_volume_index(name).is_none() {
        return None;
    }
    if lower.ends_with(".rar") {
        let stem = &lower[..lower.len() - 4];
        if let Some(pos) = stem.rfind(".part") {
            let digits = &stem[pos + 5..];
            if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(index) = digits.parse::<u32>() {
                    let base = &name[..pos];
                    return Some((
                        format!("rar-part:{}", base.to_ascii_lowercase()),
                        index,
                        base.to_string(),
                    ));
                }
            }
        }
        let base = &name[..name.len() - 4];
        return Some((
            format!("rar-old:{}", base.to_ascii_lowercase()),
            0,
            base.to_string(),
        ));
    }
    if let Some((stem, index)) = ps5upload_core::archive_extract::rar_old_volume_index(name) {
        return Some((
            format!("rar-old:{}", stem.to_ascii_lowercase()),
            index + 1,
            stem.to_string(),
        ));
    }
    Some((format!("single:{}", lower), 0, name.to_string()))
}

/// The name a packed game is shown under once unpacked: the file name without its archive
/// extension (`Game.part01.rar` is already `Game`; `Game.zip` becomes `Game`).
fn archive_stem(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    for ext in [
        ".tar.zst", ".tar.gz", ".tar.xz", ".tar.bz2", ".zip", ".7z", ".rar", ".tar", ".zst",
    ] {
        if lower.ends_with(ext) && name.len() > ext.len() {
            return name[..name.len() - ext.len()].to_string();
        }
    }
    name.to_string()
}

/// One candidate per archive set whose parts are all `ready` (not still being written and held
/// still long enough). `group_name` is the download's own name when the set is inside a folder.
fn archive_candidates(parts: Vec<ArchivePart>, group_name: Option<&str>) -> Vec<Candidate> {
    use std::collections::BTreeMap;
    let mut sets: BTreeMap<String, Vec<ArchivePart>> = BTreeMap::new();
    for part in parts {
        sets.entry(part.key.clone()).or_default().push(part);
    }
    let mut out = Vec::new();
    for (key, mut members) in sets {
        if members.iter().any(|p| !p.ready) {
            continue;
        }
        members.sort_by_key(|p| p.index);
        // Old-style volumes without their `.rar` are not an archive we can open.
        if key.starts_with("rar-old:") && members.first().is_none_or(|p| p.index != 0) {
            continue;
        }
        let Some(primary) = members.first().cloned() else {
            continue;
        };
        let size = members
            .iter()
            .fold(0u64, |sum, p| sum.saturating_add(p.size));
        let modified_ms = members.iter().map(|p| p.modified_ms).max().unwrap_or(0);
        let multi = members.len() > 1 || key.starts_with("rar-part:");
        let name = if multi {
            archive_stem(&primary.base)
        } else {
            file_name(&primary.path)
        };
        let group = group_name.unwrap_or(&name).to_string();
        out.push(Candidate {
            path: primary.path,
            kind: Kind::Archive,
            size,
            modified_ms,
            name,
            group,
        });
    }
    out
}

fn pkg_candidates(paths: &[PathBuf], group: &str) -> Vec<Candidate> {
    paths
        .iter()
        .filter_map(|path| {
            let meta = std::fs::metadata(path).ok()?;
            Some(Candidate {
                path: path.clone(),
                kind: Kind::Pkg,
                size: meta.len(),
                modified_ms: mtime_ms(&meta),
                name: file_name(path),
                group: group.to_string(),
            })
        })
        .collect()
}

/// The archive sets among a folder's top-level files, all already complete.
fn archive_parts_in(files: &[PathBuf]) -> Vec<ArchivePart> {
    let mut parts = Vec::new();
    for path in files {
        let name = file_name(path);
        if let Some((key, index, base)) = archive_part(&name) {
            if let Ok(meta) = std::fs::metadata(path) {
                parts.push(ArchivePart {
                    key,
                    index,
                    base,
                    path: path.clone(),
                    size: meta.len(),
                    modified_ms: mtime_ms(&meta),
                    ready: true,
                });
            }
        }
    }
    parts
}

/// Drops what `seen` remembers about entries that are no longer in any watch folder.
fn prune_seen(seen: &mut Seen, folders: &[String]) {
    let mut keep = std::collections::HashSet::new();
    for folder in folders {
        if crate::remote::path::is_remote(folder) {
            let prefix = format!("{}/", folder.trim_end_matches('/'));
            for path in seen.entries.keys() {
                if path.to_string_lossy().starts_with(&prefix) {
                    keep.insert(path.clone());
                }
            }
        } else if let Ok(read) = std::fs::read_dir(folder) {
            for entry in read.flatten() {
                keep.insert(entry.path());
            }
        }
    }
    seen.entries.retain(|path, _| keep.contains(path));
}

/// One finished/stable top-level entry: what it becomes and whether it is stable yet.
#[allow(clippy::too_many_arguments)]
fn consider_entry(
    path: &Path,
    scan: EntryScan,
    name: &str,
    seen: &mut Seen,
    now_ms: u64,
    stable_ms: u64,
    remote: Option<&RemoteScan>,
    ready: &mut Vec<Candidate>,
    loose_parts: &mut Vec<ArchivePart>,
) {
    let signature = (scan.size, scan.newest_ms, scan.file_count);
    let stable = if scan.incomplete {
        seen.entries.insert(
            path.to_path_buf(),
            SeenEntry {
                signature,
                since_ms: now_ms,
            },
        );
        false
    } else {
        match seen.entries.get_mut(path) {
            Some(entry) if entry.signature == signature => {
                now_ms.saturating_sub(entry.since_ms) >= stable_ms
            }
            _ => {
                seen.entries.insert(
                    path.to_path_buf(),
                    SeenEntry {
                        signature,
                        since_ms: now_ms,
                    },
                );
                false
            }
        }
    };
    if scan.is_dir {
        if !stable {
            return;
        }
        if !scan.pkg_files.is_empty() {
            let candidates = match remote {
                Some(rs) => pkg_candidates_remote(rs, &scan.pkg_files, name),
                None => pkg_candidates(&scan.pkg_files, name),
            };
            ready.extend(candidates);
            return;
        }
        let parts = match remote {
            Some(rs) => archive_parts_in_remote(rs, &scan.top_files),
            None => archive_parts_in(&scan.top_files),
        };
        let archives: Vec<Candidate> = archive_candidates(parts, Some(name))
            .into_iter()
            .filter(|c| archive_looks_playstation(&c.path))
            .collect();
        if !archives.is_empty() {
            ready.extend(archives);
        } else if scan.ps_marker && scan.file_count > 0 {
            ready.push(Candidate {
                path: path.to_path_buf(),
                kind: Kind::Folder,
                size: scan.size,
                modified_ms: scan.newest_ms,
                name: name.to_string(),
                group: name.to_string(),
            });
        }
        return;
    }
    if let Some((key, index, base)) = archive_part(name) {
        loose_parts.push(ArchivePart {
            key,
            index,
            base,
            path: path.to_path_buf(),
            size: scan.size,
            modified_ms: scan.newest_ms,
            ready: stable,
        });
        return;
    }
    if !stable {
        return;
    }
    if !is_pkg(name) && !is_ps_image(name) {
        return;
    }
    let kind = if is_pkg(name) { Kind::Pkg } else { Kind::Other };
    ready.push(Candidate {
        path: path.to_path_buf(),
        kind,
        size: scan.size,
        modified_ms: scan.newest_ms,
        name: name.to_string(),
        group: name.to_string(),
    });
}

/// Looks at `folder` at `now_ms` while the engine runtime is reachable; a `remote://` folder is
/// read through its saved server connection.
pub(crate) fn scan_folder_with_rt(
    folder: &Path,
    seen: &mut Seen,
    now_ms: u64,
    stable_ms: u64,
    rt: Option<&tokio::runtime::Handle>,
) -> Result<Vec<Candidate>, String> {
    let raw = folder.to_string_lossy();
    if crate::remote::path::is_remote(&raw) {
        return scan_remote_folder(&raw, seen, now_ms, stable_ms, rt);
    }
    if !folder.exists() {
        seen.entries.clear();
        return Ok(Vec::new());
    }
    if !folder.is_dir() {
        return Err(format!(
            "the watch folder {} is not a folder",
            folder.display()
        ));
    }
    let read = std::fs::read_dir(folder)
        .map_err(|e| format!("could not read the watch folder {}: {e}", folder.display()))?;
    let mut paths: Vec<PathBuf> = read
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| !file_name(path).starts_with('.'))
        .collect();
    paths.sort();

    let mut ready = Vec::new();
    let mut loose_parts: Vec<ArchivePart> = Vec::new();
    for path in &paths {
        let Ok(scan) = scan_entry(path) else {
            continue;
        };
        let name = file_name(path);
        consider_entry(
            path,
            scan,
            &name,
            seen,
            now_ms,
            stable_ms,
            None,
            &mut ready,
            &mut loose_parts,
        );
    }
    ready.extend(
        archive_candidates(loose_parts, None)
            .into_iter()
            .filter(|c| archive_looks_playstation(&c.path)),
    );
    Ok(ready)
}

fn scan_remote_folder(
    folder: &str,
    seen: &mut Seen,
    now_ms: u64,
    stable_ms: u64,
    rt: Option<&tokio::runtime::Handle>,
) -> Result<Vec<Candidate>, String> {
    let parsed = crate::remote::path::parse(folder).map_err(|e| e.to_string())?;
    let rs = RemoteScan::open(folder, rt)?;
    let root = match rs.fs.entries(&parsed.path) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("could not read the watch folder {folder}: {e}")),
    };
    let mut entries: Vec<crate::remote::Entry> = root
        .into_iter()
        .filter(|e| !e.name.starts_with('.'))
        .collect();
    entries.sort_by(|a, b| a.name.cmp(&b.name));

    let mut ready = Vec::new();
    let mut loose_parts: Vec<ArchivePart> = Vec::new();
    for entry in &entries {
        let Ok(child_server) = crate::remote::path::join(&parsed.path, &entry.name) else {
            continue;
        };
        let path = rs.child_url(&rs.root_url, &entry.name);
        let scan = scan_remote_entry(&rs, &child_server, &path, entry);
        consider_entry(
            &path,
            scan,
            &entry.name,
            seen,
            now_ms,
            stable_ms,
            Some(&rs),
            &mut ready,
            &mut loose_parts,
        );
    }
    ready.extend(
        archive_candidates(loose_parts, None)
            .into_iter()
            .filter(|c| archive_looks_playstation(&c.path)),
    );
    Ok(ready)
}

/// Looks at `folder` at `now_ms`: updates what has been seen and returns the candidates of the
/// top-level entries that are finished and stable (`stable_ms` unchanged). A folder that does
/// not exist yet (the download client creates it at the first grab) is no error.
#[cfg(test)]
pub(crate) fn scan_folder(
    folder: &Path,
    seen: &mut Seen,
    now_ms: u64,
    stable_ms: u64,
) -> Result<Vec<Candidate>, String> {
    scan_folder_with_rt(folder, seen, now_ms, stable_ms, None)
}

/// A stable id for a candidate: kind, path, size and modification time.
pub(crate) fn item_id(kind: Kind, path: &Path, size: u64, modified_ms: u64) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(
        format!(
            "{}|{}|{size}|{modified_ms}",
            kind.as_str(),
            path.to_string_lossy()
        )
        .as_bytes(),
    );
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(6).map(|b| format!("{b:02x}")).collect();
    format!("imp-{hex}")
}

/// Records one finished candidate in the ledger. A candidate already known (same path, size and
/// modification) is left alone (game info is read for an older package that lacks it); a newer
/// copy replaces an item that is not being unpacked.
pub(crate) fn record_candidate(data: &mut Data, candidate: Candidate, now_ms: u64) {
    let path = candidate.path.to_string_lossy().into_owned();
    if let Some(position) = data.ledger.items.iter().position(|item| item.path == path) {
        let existing = &mut data.ledger.items[position];
        if existing.size == candidate.size && existing.modified_ms == candidate.modified_ms {
            if candidate.kind == Kind::Pkg && existing.package.is_none() {
                existing.package = read_package_info(&candidate.path);
            }
            return;
        }
        if existing.status == ImportStatus::Extracting {
            return;
        }
        data.ledger.items.remove(position);
    }
    let package = if candidate.kind == Kind::Pkg {
        read_package_info(&candidate.path)
    } else {
        None
    };
    let item = Item {
        id: item_id(
            candidate.kind,
            &candidate.path,
            candidate.size,
            candidate.modified_ms,
        ),
        name: candidate.name,
        group: candidate.group,
        path,
        kind: candidate.kind,
        size: candidate.size,
        modified_ms: candidate.modified_ms,
        detected_ms: now_ms,
        status: ImportStatus::Ready,
        console: None,
        queue_item: None,
        error: None,
        package,
    };
    data.ledger.items.insert(0, item);
    data.ledger.enforce_cap();
    super::mark_grab_arrived(data, now_ms);
}

impl ProwlarrState {
    /// One look at the watch folders: scan, record new finished downloads, prune gone entries.
    pub(crate) async fn tick(&self) {
        self.tick_at(crate::now_ms(), STABLE_MS).await;
    }

    /// [`Self::tick`] with the clock and the stability window given (tests drive both).
    pub(crate) async fn tick_at(&self, now: u64, stable_ms: u64) {
        let folders = {
            let mut data = self.lock();
            let folders = super::watch_folders(&data.settings);
            if folders.is_empty() {
                data.status.last_scan_ms = now;
                data.status.last_error = None;
            }
            folders
        };
        if folders.is_empty() {
            return;
        }
        let state = self.clone();
        let rt = tokio::runtime::Handle::current();
        let _ = tokio::task::spawn_blocking(move || {
            let mut data = state.lock();
            let mut errors: Vec<String> = Vec::new();
            for folder in &folders {
                match scan_folder_with_rt(
                    Path::new(folder),
                    &mut data.seen,
                    now,
                    stable_ms,
                    Some(&rt),
                ) {
                    Err(problem) => errors.push(problem),
                    Ok(candidates) => {
                        for candidate in candidates {
                            record_candidate(&mut data, candidate, now);
                        }
                    }
                }
            }
            prune_seen(&mut data.seen, &folders);
            data.ledger.items.retain(item_is_playstation);
            data.status.last_scan_ms = now;
            data.status.last_error = if errors.is_empty() {
                None
            } else {
                Some(errors.join(" "))
            };
            state.save_best_effort(&data);
        })
        .await;
    }

    /// Removes one import from the ledger (`POST /api/prowlarr/imports/{id}/remove`). With
    /// `delete_files`, its file or folder inside a watch folder is deleted too. Only paths inside
    /// the watch folders are ever deleted. Answers `{ok, id}`.
    pub(crate) async fn remove_import(
        &self,
        id: &str,
        delete_files: bool,
    ) -> Result<Value, RunError> {
        let (item, folders) = {
            let data = self.lock();
            let item = data
                .ledger
                .items
                .iter()
                .find(|item| item.id == id)
                .cloned()
                .ok_or_else(|| RunError::NotFound(format!("no import {id}")))?;
            let folders = super::watch_folders(&data.settings);
            (item, folders)
        };
        if delete_files {
            if folders.is_empty() {
                return Err(RunError::Bad(
                    "Set the watch folder first: files are only deleted inside it.".to_string(),
                ));
            }
            let remote_target = crate::remote::path::is_remote(&item.path);
            let inside_watch = if item.path.is_empty() {
                false
            } else if remote_target {
                folders.iter().any(|folder| {
                    let base = folder.trim_end_matches('/');
                    item.path.starts_with(&format!("{base}/"))
                })
            } else {
                folders
                    .iter()
                    .any(|folder| Path::new(&item.path).starts_with(folder))
            };
            if !inside_watch {
                return Err(RunError::Bad(
                    "Refusing to delete a path outside the watch folders.".to_string(),
                ));
            }
            let is_folder = item.kind == Kind::Folder;
            let remote_path = item.path.clone();
            let target = PathBuf::from(&item.path);
            let deleted = tokio::task::spawn_blocking(move || -> Result<(), String> {
                if remote_target {
                    let (server, path) = crate::collection::remove::Server::of(&remote_path)?;
                    if is_folder {
                        let inside = server.inside(&path).map_err(|(_, why)| why)?;
                        let removal = server.remove_folder(&path, inside);
                        if let Some((_, why)) = removal.stopped {
                            return Err(format!("could not delete {remote_path}: {why}"));
                        }
                        if !removal.left.is_empty() {
                            return Err(format!(
                                "could not delete everything in {remote_path}: {} item(s) left",
                                removal.left.len()
                            ));
                        }
                    } else {
                        let removal = server.remove_files(&[path]);
                        if let Some((_, why)) = removal.stopped {
                            return Err(format!("could not delete {remote_path}: {why}"));
                        }
                    }
                    return Ok(());
                }
                if target.exists() {
                    ps5upload_core::archive_extract::remove_path_retrying(&target)
                        .map_err(|e| format!("could not delete {}: {e}", target.display()))?;
                }
                Ok(())
            })
            .await;
            match deleted {
                Ok(Ok(())) => {}
                Ok(Err(problem)) => return Err(RunError::Queue(problem)),
                Err(problem) => return Err(RunError::Queue(problem.to_string())),
            }
        }
        let mut data = self.lock();
        data.ledger.items.retain(|entry| entry.id != id);
        self.save_best_effort(&data);
        Ok(json!({ "ok": true, "id": id }))
    }

    /// `{items: [...], grabs: [...]}` for `GET /api/prowlarr/imports`: the imports newest first,
    /// and grabs sent to Prowlarr's download client that no import has followed yet (up to a day).
    pub(crate) fn imports_view(&self) -> Value {
        let data = self.lock();
        let now = crate::now_ms();
        const DAY_MS: u64 = 24 * 60 * 60 * 1000;
        let grabs: Vec<&super::Grab> = data
            .grabs
            .iter()
            .filter(|grab| {
                grab.arrived_ms.is_none() && now.saturating_sub(grab.grabbed_ms) < DAY_MS
            })
            .collect();
        let items: Vec<&Item> = data
            .ledger
            .items
            .iter()
            .filter(|item| item_is_playstation(item))
            .collect();
        json!({ "items": items, "grabs": grabs })
    }
}
