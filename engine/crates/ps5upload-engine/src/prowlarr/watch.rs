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

use super::{Data, NonPkgAction, ProwlarrState, Settings, STABLE_MS};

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
    let meta = ps5upload_pkg::parse_pkg(path).ok()?;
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
    /// For an extracted archive: the folder under `<watch>/.extracted/` it was unpacked into.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) extracted_to: Option<String>,
    /// While an archive is unpacking: bytes unpacked so far and the unpacked size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) progress_done: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) progress_total: Option<u64>,
}

/// The import ledger, kept in `prowlarr.json`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct Ledger {
    #[serde(default)]
    pub(crate) items: Vec<Item>,
}

impl Ledger {
    pub(crate) fn new(items: Vec<Item>) -> Self {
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

/// What a finished item should do next.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Install {
        console: String,
    },
    UploadFile {
        console: String,
        src: String,
        dest: String,
    },
    UploadDir {
        console: String,
        src: String,
        dest_root: String,
    },
    /// Unpack an archive into the hidden `.extracted` folder, then record what it held.
    ExtractArchive,
}

/// An item recorded by a scan that still has to go into the engine queue (or be unpacked).
#[derive(Debug)]
pub(crate) struct PendingAction {
    pub(crate) item_id: String,
    action: Action,
}

/// Why `POST /api/prowlarr/imports/{id}/run` refused.
#[derive(Debug)]
pub(crate) enum RunError {
    NotFound(String),
    Bad(String),
    Conflict(String),
    Queue(String),
}

/// A file name ending in `.pkg` (any case).
pub(crate) fn is_pkg(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".pkg")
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

/// `dest` on the console plus `name`: `/data/ps5upload` and `a.pkg` → `/data/ps5upload/a.pkg`;
/// `/` and `a.pkg` → `/a.pkg`.
pub(crate) fn join_console_path(dest: &str, name: &str) -> String {
    let dest = dest.trim().trim_end_matches('/');
    let name = name.trim_start_matches('/');
    if dest.is_empty() {
        format!("/{name}")
    } else {
        format!("{dest}/{name}")
    }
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
            if is_pkg(&name) {
                scan.pkg_files.push(path.clone());
            }
            if depth == 0 {
                scan.top_files.push(path);
            }
        }
    }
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
        if let Ok(read) = std::fs::read_dir(folder) {
            for entry in read.flatten() {
                keep.insert(entry.path());
            }
        }
    }
    seen.entries.retain(|path, _| keep.contains(path));
}

/// Looks at `folder` at `now_ms`: updates what has been seen and returns the candidates of the
/// top-level entries that are finished and stable (`stable_ms` unchanged). A folder that does
/// not exist yet (the download client creates it at the first grab) is no error.
pub(crate) fn scan_folder(
    folder: &Path,
    seen: &mut Seen,
    now_ms: u64,
    stable_ms: u64,
) -> Result<Vec<Candidate>, String> {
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
        let signature = (scan.size, scan.newest_ms, scan.file_count);
        let stable = if scan.incomplete {
            // Still being written: whatever was there before, it starts over now.
            seen.entries.insert(
                path.clone(),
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
                        path.clone(),
                        SeenEntry {
                            signature,
                            since_ms: now_ms,
                        },
                    );
                    false
                }
            }
        };
        let name = file_name(path);
        if scan.is_dir {
            if !stable {
                continue;
            }
            if !scan.pkg_files.is_empty() {
                ready.extend(pkg_candidates(&scan.pkg_files, &name));
                continue;
            }
            let parts = archive_parts_in(&scan.top_files);
            let archives = archive_candidates(parts, Some(&name));
            if !archives.is_empty() {
                ready.extend(archives);
            } else if scan.file_count > 0 {
                ready.push(Candidate {
                    path: path.clone(),
                    kind: Kind::Folder,
                    size: scan.size,
                    modified_ms: scan.newest_ms,
                    name: name.clone(),
                    group: name,
                });
            }
            continue;
        }
        // A loose file: an archive volume (possibly still `.!qB`) joins its set; anything else
        // waits for its own stability and is then an item by itself.
        if let Some((key, index, base)) = archive_part(&name) {
            loose_parts.push(ArchivePart {
                key,
                index,
                base,
                path: path.clone(),
                size: scan.size,
                modified_ms: scan.newest_ms,
                ready: stable,
            });
            continue;
        }
        if !stable {
            continue;
        }
        let kind = if is_pkg(&name) {
            Kind::Pkg
        } else {
            Kind::Other
        };
        ready.push(Candidate {
            path: path.clone(),
            kind,
            size: scan.size,
            modified_ms: scan.newest_ms,
            name: name.clone(),
            group: name,
        });
    }
    ready.extend(archive_candidates(loose_parts, None));
    Ok(ready)
}

/// What an extracted archive's folder holds: one item per `.pkg` found anywhere inside, else
/// nested archives as archive sets, else the folder (or file) itself for Upload & Install.
fn extracted_candidates(dest: &Path, archive: &Item) -> Vec<Candidate> {
    let Ok(scan) = scan_entry(dest) else {
        return Vec::new();
    };
    let group = if archive.group.is_empty() {
        archive.name.clone()
    } else {
        archive.group.clone()
    };
    if !scan.pkg_files.is_empty() {
        return pkg_candidates(&scan.pkg_files, &group);
    }
    let parts = archive_parts_in(&scan.top_files);
    let archives = archive_candidates(parts, Some(&group));
    if !archives.is_empty() {
        return archives;
    }
    if scan.file_count == 0 {
        return Vec::new();
    }
    vec![Candidate {
        path: dest.to_path_buf(),
        kind: Kind::Folder,
        size: scan.size,
        modified_ms: scan.newest_ms,
        name: archive_stem(&archive.name),
        group,
    }]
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

/// What a newly seen item's status is before anything is queued: ignored content is marked so
/// at once; everything else waits as ready.
fn initial_status(_settings: &Settings, _kind: Kind) -> ImportStatus {
    ImportStatus::Ready
}

/// What the settings say to do with an item by themselves. `None`: it waits as ready.
pub(crate) fn plan_action(settings: &Settings, item: &Item) -> Option<Action> {
    let console = settings.default_console.trim();
    if console.is_empty() {
        return None;
    }
    match item.kind {
        Kind::Pkg => settings.auto_install.then(|| Action::Install {
            console: console.to_string(),
        }),
        Kind::Archive => None,
        Kind::Other => {
            if settings.non_pkg_action != NonPkgAction::Send
                || settings.upload_dest.trim().is_empty()
            {
                return None;
            }
            Some(Action::UploadFile {
                console: console.to_string(),
                src: item.path.clone(),
                dest: join_console_path(&settings.upload_dest, &item.name),
            })
        }
        Kind::Folder => {
            if settings.non_pkg_action != NonPkgAction::Send
                || settings.upload_dest.trim().is_empty()
            {
                return None;
            }
            Some(Action::UploadDir {
                console: console.to_string(),
                src: item.path.clone(),
                dest_root: join_console_path(&settings.upload_dest, &item.name),
            })
        }
    }
}

/// Records one finished candidate in the ledger. Returns the action to queue, when the settings
/// ask for one. A candidate already known (same path, size and modification) is left alone;
/// a newer copy replaces an item that is not queued.
pub(crate) fn record_candidate(
    data: &mut Data,
    candidate: Candidate,
    now_ms: u64,
) -> Option<PendingAction> {
    let path = candidate.path.to_string_lossy().into_owned();
    if let Some(position) = data.ledger.items.iter().position(|item| item.path == path) {
        let existing = &mut data.ledger.items[position];
        if existing.size == candidate.size && existing.modified_ms == candidate.modified_ms {
            // A package recorded by an engine before game info was read gets it now.
            if candidate.kind == Kind::Pkg && existing.package.is_none() {
                existing.package = read_package_info(&candidate.path);
            }
            // An archive recorded by an engine before archives were unpacked is unpacked now.
            if candidate.kind == Kind::Archive
                && existing.status == ImportStatus::Ready
                && existing.extracted_to.is_none()
            {
                return Some(PendingAction {
                    item_id: existing.id.clone(),
                    action: Action::ExtractArchive,
                });
            }
            return None;
        }
        if existing.status == ImportStatus::Queued || existing.status == ImportStatus::Extracting {
            return None;
        }
        data.ledger.items.remove(position);
    }
    let status = initial_status(&data.settings, candidate.kind);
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
        status,
        console: None,
        queue_item: None,
        error: None,
        package,
        extracted_to: None,
        progress_done: None,
        progress_total: None,
    };
    let action = if status == ImportStatus::Ignored {
        None
    } else if candidate.kind == Kind::Archive {
        Some(Action::ExtractArchive)
    } else {
        plan_action(&data.settings, &item)
    };
    let item_id = item.id.clone();
    data.ledger.items.insert(0, item);
    data.ledger.enforce_cap();
    super::mark_grab_arrived(data, now_ms);
    action.map(|action| PendingAction { item_id, action })
}

impl ProwlarrState {
    /// One look at the watch folder: scan, record, queue what the settings say to queue, and
    /// bring the ledger's queued items up to date with the engine queue.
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
            self.sync_queue();
            return;
        }
        let state = self.clone();
        let scan = tokio::task::spawn_blocking(move || {
            let mut data = state.lock();
            let mut pending = Vec::new();
            let mut errors: Vec<String> = Vec::new();
            for folder in &folders {
                match scan_folder(Path::new(folder), &mut data.seen, now, stable_ms) {
                    Err(problem) => errors.push(problem),
                    Ok(candidates) => {
                        for candidate in candidates {
                            if let Some(action) = record_candidate(&mut data, candidate, now) {
                                pending.push(action);
                            }
                        }
                    }
                }
            }
            prune_seen(&mut data.seen, &folders);
            data.status.last_scan_ms = now;
            data.status.last_error = if errors.is_empty() {
                None
            } else {
                Some(errors.join(" "))
            };
            // Base before its update before its DLC: the queue installs in this order.
            let rank = |kind: Option<&str>| match kind {
                Some("base") => 0u8,
                Some("patch") => 1,
                Some("dlc") => 2,
                _ => 3,
            };
            pending.sort_by_key(|action| {
                data.ledger
                    .items
                    .iter()
                    .find(|item| item.id == action.item_id)
                    .map(|item| rank(item.package.as_ref().map(|p| p.kind.as_str())))
                    .unwrap_or(3)
            });
            state.save_best_effort(&data);
            pending
        })
        .await
        .unwrap_or_default();

        let mut pending = scan;
        while let Some(action) = pending.pop() {
            pending.extend(self.run_pending(action).await);
        }
        self.sync_queue();
    }

    /// Runs one pending action. Queue actions return nothing new; unpacking an archive returns
    /// the actions for what it held (a `.pkg` to install, another archive to unpack, ...).
    async fn run_pending(&self, pending: PendingAction) -> Vec<PendingAction> {
        if pending.action == Action::ExtractArchive {
            return self.extract_pending(&pending.item_id, None).await;
        }
        let item = {
            let data = self.lock();
            data.ledger
                .items
                .iter()
                .find(|item| item.id == pending.item_id)
                .cloned()
        };
        let Some(item) = item else {
            return Vec::new();
        };
        let (kind, console, request) = match &pending.action {
            Action::Install { console } => (
                "install",
                console.clone(),
                json!({ "source": { "host_file": item.path } }),
            ),
            Action::UploadFile { console, src, dest } => (
                "upload_file",
                console.clone(),
                json!({ "src": src, "dest": dest }),
            ),
            Action::UploadDir {
                console,
                src,
                dest_root,
            } => (
                "upload_dir",
                console.clone(),
                json!({ "src_dir": src, "dest_root": dest_root }),
            ),
            Action::ExtractArchive => unreachable!("handled above"),
        };
        let label = format!("Prowlarr: {}", item.name);
        let result = self
            .queue()
            .add_item(kind, &console, request, Some(label))
            .await;
        let mut data = self.lock();
        if let Some(entry) = data
            .ledger
            .items
            .iter_mut()
            .find(|entry| entry.id == pending.item_id)
        {
            match result {
                Ok(view) => {
                    entry.status = ImportStatus::Queued;
                    entry.console = Some(console.clone());
                    entry.queue_item = view.get("id").and_then(Value::as_str).map(str::to_string);
                    entry.error = None;
                    crate::log_info!(
                        "prowlarr: queued {} ({}) for {console}",
                        entry.name,
                        entry.kind.as_str()
                    );
                }
                Err(problem) => {
                    entry.error = Some(problem);
                }
            }
        }
        self.save_best_effort(&data);
        Vec::new()
    }

    /// Unpacks an archive item into `<watch>/.extracted/<item id>/`, marks the archive
    /// `extracted` and records what it held: one item per `.pkg` (with the game info read from
    /// the package), nested archives to unpack in turn, or the folder/file itself for
    /// Upload & Install. Returns the actions for the new items (for example auto-install).
    async fn extract_pending(&self, item_id: &str, password: Option<&str>) -> Vec<PendingAction> {
        let (archive, folder) = {
            let mut data = self.lock();
            let folders = super::watch_folders(&data.settings);
            let Some(item) = data.ledger.items.iter_mut().find(|i| i.id == item_id) else {
                return Vec::new();
            };
            item.status = ImportStatus::Extracting;
            item.error = None;
            item.progress_done = None;
            item.progress_total = None;
            let archive = item.clone();
            // The unpacked copy lives under the watch folder the archive sits in.
            let folder = folders
                .iter()
                .find(|folder| Path::new(&archive.path).starts_with(folder))
                .cloned()
                .or_else(|| folders.first().cloned())
                .unwrap_or_default();
            self.save_best_effort(&data);
            (archive, folder)
        };
        if folder.trim().is_empty() {
            let mut data = self.lock();
            if let Some(entry) = data.ledger.items.iter_mut().find(|i| i.id == item_id) {
                entry.status = ImportStatus::Failed;
                entry.error = Some("The watch folder is not set any more.".to_string());
            }
            self.save_best_effort(&data);
            return Vec::new();
        }
        let dest = Path::new(&folder).join(".extracted").join(item_id);
        let _ = ps5upload_core::archive_extract::remove_path_retrying(&dest);
        crate::log_info!(
            "prowlarr: unpacking {} into {}",
            archive.path,
            dest.display()
        );
        let source = PathBuf::from(&archive.path);
        let target = dest.clone();
        let password = password.map(str::to_string);
        // Unpacking a big archive takes a while: report how far it is every quarter second (the
        // Imports list polls, so the user sees a percentage instead of a silent "Unpacking…").
        let progress_state = self.clone();
        let progress_id = item_id.to_string();
        let mut last_report = 0u64;
        let mut on_bytes = move |done: u64, total: u64| {
            let now = crate::now_ms();
            if now.saturating_sub(last_report) < 250 && done < total {
                return;
            }
            last_report = now;
            if let Some(mut data) = progress_state.try_lock() {
                if let Some(entry) = data.ledger.items.iter_mut().find(|i| i.id == progress_id) {
                    entry.progress_done = Some(done);
                    entry.progress_total = Some(total);
                }
            }
        };
        let result = tokio::task::spawn_blocking(move || {
            let cancel = std::sync::atomic::AtomicBool::new(false);
            ps5upload_core::archive_extract::extract(
                &source,
                &target,
                password.as_deref(),
                &mut on_bytes,
                &cancel,
            )
        })
        .await;
        match result {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                self.fail_extract(item_id, &archive.name, &e.to_string());
                return Vec::new();
            }
            Err(e) => {
                self.fail_extract(item_id, &archive.name, &e.to_string());
                return Vec::new();
            }
        }
        let mut data = self.lock();
        let archive_now = data
            .ledger
            .items
            .iter()
            .find(|i| i.id == item_id)
            .cloned()
            .unwrap_or(archive.clone());
        let candidates = extracted_candidates(&dest, &archive_now);
        let now = crate::now_ms();
        let mut pending: Vec<PendingAction> = Vec::new();
        for candidate in &candidates {
            if let Some(action) = record_candidate(&mut data, candidate.clone(), now) {
                pending.push(action);
            }
        }
        if let Some(entry) = data.ledger.items.iter_mut().find(|i| i.id == item_id) {
            if candidates.is_empty() {
                entry.status = ImportStatus::Failed;
                entry.error = Some("The archive held nothing to import.".to_string());
                entry.progress_done = None;
                entry.progress_total = None;
            } else {
                entry.status = ImportStatus::Extracted;
                entry.error = None;
                entry.extracted_to = Some(dest.to_string_lossy().into_owned());
                entry.progress_done = None;
                entry.progress_total = None;
                crate::log_info!(
                    "prowlarr: unpacked {} into {} item(s)",
                    archive.name,
                    candidates.len()
                );
            }
        }
        // Base before its update before its DLC, as in the watch-folder scan.
        let rank = |kind: Option<&str>| match kind {
            Some("base") => 0u8,
            Some("patch") => 1,
            Some("dlc") => 2,
            _ => 3,
        };
        pending.sort_by_key(|action| {
            data.ledger
                .items
                .iter()
                .find(|item| item.id == action.item_id)
                .map(|item| rank(item.package.as_ref().map(|p| p.kind.as_str())))
                .unwrap_or(3)
        });
        self.save_best_effort(&data);
        pending
    }

    fn fail_extract(&self, item_id: &str, name: &str, why: &str) {
        let mut data = self.lock();
        if let Some(entry) = data.ledger.items.iter_mut().find(|i| i.id == item_id) {
            entry.status = ImportStatus::Failed;
            entry.error = Some(format!("Could not unpack {name}: {why}"));
            entry.progress_done = None;
            entry.progress_total = None;
        }
        self.save_best_effort(&data);
    }

    /// Removes one import from the ledger (`POST /api/prowlarr/imports/{id}/remove`). With
    /// `delete_files`, its file (or folder) is deleted too, and for an archive also its unpacked
    /// copy under `.extracted` with the items that came from it. Only paths inside the watch
    /// folder are ever deleted. A queued or unpacking item is refused (409).
    pub(crate) async fn remove_import(
        &self,
        id: &str,
        delete_files: bool,
    ) -> Result<Value, RunError> {
        let (item, folders, children) = {
            let data = self.lock();
            let item = data
                .ledger
                .items
                .iter()
                .find(|item| item.id == id)
                .cloned()
                .ok_or_else(|| RunError::NotFound(format!("no import {id}")))?;
            if matches!(item.status, ImportStatus::Queued | ImportStatus::Extracting) {
                return Err(RunError::Conflict(
                    "This item is still in the engine queue or being unpacked. Wait until it \
                     finishes, or stop it in the queue first."
                        .to_string(),
                ));
            }
            let folders = super::watch_folders(&data.settings);
            let children: Vec<String> = if delete_files {
                match &item.extracted_to {
                    Some(dir) => data
                        .ledger
                        .items
                        .iter()
                        .filter(|other| {
                            other.id != item.id && Path::new(&other.path).starts_with(dir)
                        })
                        .map(|other| other.id.clone())
                        .collect(),
                    None => Vec::new(),
                }
            } else {
                Vec::new()
            };
            (item, folders, children)
        };
        if delete_files {
            if folders.is_empty() {
                return Err(RunError::Bad(
                    "Set the watch folder first: files are only deleted inside it.".to_string(),
                ));
            }
            let inside_watch = |path: &Path| folders.iter().any(|f| path.starts_with(f));
            let mut targets: Vec<PathBuf> = Vec::new();
            if let Some(dir) = &item.extracted_to {
                let dir = PathBuf::from(dir);
                if !inside_watch(&dir) {
                    return Err(RunError::Bad(
                        "Refusing to delete a folder outside the watch folders.".to_string(),
                    ));
                }
                targets.push(dir);
            }
            if !item.path.is_empty() {
                let path = PathBuf::from(&item.path);
                if !inside_watch(&path) {
                    return Err(RunError::Bad(
                        "Refusing to delete a path outside the watch folders.".to_string(),
                    ));
                }
                targets.push(path);
            }
            let deleted = tokio::task::spawn_blocking(move || -> Result<(), String> {
                for target in targets {
                    if target.exists() {
                        ps5upload_core::archive_extract::remove_path_retrying(&target)
                            .map_err(|e| format!("could not delete {}: {e}", target.display()))?;
                    }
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
        data.ledger
            .items
            .retain(|entry| entry.id != id && !children.contains(&entry.id));
        if delete_files {
            for entry in data.ledger.items.iter_mut() {
                if entry.extracted_to.as_deref() == Some(item.path.as_str()) {
                    entry.extracted_to = None;
                }
            }
        }
        self.save_best_effort(&data);
        Ok(json!({ "ok": true, "id": id }))
    }

    /// Deletes the unpacked `.extracted` copies of archives whose packages are all finished
    /// (done, ignored or no longer listed), so disk space can be freed without touching the
    /// archives or the downloads. Answers `{ok, removed}` with how many folders were deleted.
    pub(crate) async fn cleanup_extracted(&self) -> Result<Value, RunError> {
        let dirs = {
            let mut data = self.lock();
            let folders = super::watch_folders(&data.settings);
            if folders.is_empty() {
                return Err(RunError::Bad(
                    "Set the watch folder first: files are only deleted inside it.".to_string(),
                ));
            }
            let mut dirs: Vec<PathBuf> = Vec::new();
            for item in &data.ledger.items {
                let Some(extracted) = &item.extracted_to else {
                    continue;
                };
                let dir = PathBuf::from(extracted);
                if !folders.iter().any(|f| dir.starts_with(f)) || dirs.contains(&dir) {
                    continue;
                }
                // Anything inside still needed (ready, queued, unpacking, or failed for a retry)
                // keeps the folder.
                let active = data.ledger.items.iter().any(|other| {
                    matches!(
                        other.status,
                        ImportStatus::Ready
                            | ImportStatus::Queued
                            | ImportStatus::Extracting
                            | ImportStatus::Failed
                    ) && Path::new(&other.path).starts_with(&dir)
                });
                if !active {
                    dirs.push(dir);
                }
            }
            for dir in &dirs {
                for item in data.ledger.items.iter_mut() {
                    if item
                        .extracted_to
                        .as_deref()
                        .is_some_and(|e| Path::new(e) == dir)
                    {
                        item.extracted_to = None;
                    }
                }
            }
            if !dirs.is_empty() {
                self.save_best_effort(&data);
            }
            dirs
        };
        let count = dirs.len();
        if dirs.is_empty() {
            return Ok(json!({ "ok": true, "removed": 0 }));
        }
        let deleted = tokio::task::spawn_blocking(move || -> Result<(), String> {
            for dir in dirs {
                if dir.exists() {
                    ps5upload_core::archive_extract::remove_path_retrying(&dir)
                        .map_err(|e| format!("could not delete {}: {e}", dir.display()))?;
                }
            }
            Ok(())
        })
        .await;
        match deleted {
            Ok(Ok(())) => {
                crate::log_info!("prowlarr: cleaned {count} unpacked archive folder(s)");
                Ok(json!({ "ok": true, "removed": count }))
            }
            Ok(Err(problem)) => Err(RunError::Queue(problem)),
            Err(problem) => Err(RunError::Queue(problem.to_string())),
        }
    }

    /// Brings queued items' statuses up to date with the engine queue (done, failed, stopped),
    /// and deletes files the settings say to delete once an install finished.
    pub(crate) fn sync_queue(&self) {
        let queued: Vec<(String, String)> = {
            let data = self.lock();
            data.ledger
                .items
                .iter()
                .filter(|item| item.status == ImportStatus::Queued)
                .filter_map(|item| {
                    item.queue_item
                        .clone()
                        .map(|queue_item| (item.id.clone(), queue_item))
                })
                .collect()
        };
        if queued.is_empty() {
            return;
        }
        let mut data = self.lock();
        let mut changed = false;
        let mut newly_done: Vec<String> = Vec::new();
        for (item_id, queue_item) in queued {
            let Some(view) = self.queue().item_view(&queue_item) else {
                // Removed from the queue in the app: the import can be run again.
                if let Some(entry) = data.ledger.items.iter_mut().find(|item| item.id == item_id) {
                    entry.status = ImportStatus::Failed;
                    entry.error = Some(
                        "The queue item is no longer in the engine queue. Run the import again \
                         to retry."
                            .to_string(),
                    );
                    changed = true;
                }
                continue;
            };
            let queue_status = view.get("status").and_then(Value::as_str).unwrap_or("");
            let next = match queue_status {
                "done" => Some(ImportStatus::Done),
                "failed" | "cancelled" | "interrupted" => Some(ImportStatus::Failed),
                _ => None,
            };
            let Some(next) = next else {
                continue;
            };
            if let Some(entry) = data.ledger.items.iter_mut().find(|item| item.id == item_id) {
                if entry.status != next {
                    entry.status = next;
                    if next == ImportStatus::Done {
                        newly_done.push(item_id.clone());
                    }
                    if next == ImportStatus::Failed {
                        entry.error = view
                            .get("error")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| entry.error.clone());
                    }
                    changed = true;
                }
            }
        }
        if !changed {
            return;
        }
        // Files the settings say to remove now that the install (or upload) finished.
        let settings = data.settings.clone();
        let folders = super::watch_folders(&settings);
        let extracted_roots: Vec<PathBuf> = folders
            .iter()
            .map(|folder| Path::new(folder).join(".extracted"))
            .collect();
        let mut files_to_delete: Vec<(String, PathBuf)> = Vec::new();
        let mut dirs_to_delete: Vec<PathBuf> = Vec::new();
        for item_id in &newly_done {
            let Some(entry) = data.ledger.items.iter().find(|item| &item.id == item_id) else {
                continue;
            };
            let path = PathBuf::from(&entry.path);
            let inside_watch = folders.iter().any(|folder| path.starts_with(folder));
            if entry.kind == Kind::Pkg && settings.delete_after_install && inside_watch {
                files_to_delete.push((item_id.clone(), path.clone()));
            }
            if settings.delete_extracted_after_install {
                for root in &extracted_roots {
                    let Ok(rel) = path.strip_prefix(root) else {
                        continue;
                    };
                    let Some(first) = rel.components().next() else {
                        continue;
                    };
                    let dir = root.join(first.as_os_str());
                    if dirs_to_delete.contains(&dir) {
                        continue;
                    }
                    // Keep the unpacked copy while anything else inside it still needs its files
                    // (ready, queued, unpacking, or failed for a retry).
                    let active = data.ledger.items.iter().any(|item| {
                        matches!(
                            item.status,
                            ImportStatus::Ready
                                | ImportStatus::Queued
                                | ImportStatus::Extracting
                                | ImportStatus::Failed
                        ) && Path::new(&item.path).starts_with(&dir)
                    });
                    if !active {
                        dirs_to_delete.push(dir);
                    }
                }
            }
        }
        for dir in &dirs_to_delete {
            for entry in data.ledger.items.iter_mut() {
                if entry
                    .extracted_to
                    .as_deref()
                    .is_some_and(|e| Path::new(e) == dir)
                {
                    entry.extracted_to = None;
                }
            }
        }
        self.save_best_effort(&data);
        drop(data);
        for (item_id, path) in files_to_delete {
            match ps5upload_core::archive_extract::remove_path_retrying(&path) {
                Ok(()) => crate::log_info!("prowlarr: deleted {} after install", path.display()),
                Err(e) => {
                    crate::log_warn!("prowlarr: could not delete {}: {e}", path.display());
                    let mut data = self.lock();
                    if let Some(entry) =
                        data.ledger.items.iter_mut().find(|item| item.id == item_id)
                    {
                        entry.error = Some(format!(
                            "Installed, but the package file could not be deleted: {e}"
                        ));
                    }
                    self.save_best_effort(&data);
                }
            }
        }
        for dir in dirs_to_delete {
            match ps5upload_core::archive_extract::remove_path_retrying(&dir) {
                Ok(()) => crate::log_info!("prowlarr: deleted unpacked {}", dir.display()),
                Err(e) => crate::log_warn!("prowlarr: could not delete {}: {e}", dir.display()),
            }
        }
    }

    /// `{items: [...], grabs: [...]}` for `GET /api/prowlarr/imports`: imports with queued items
    /// brought up to date, and grabs sent to Prowlarr's download client that no import has
    /// followed yet (up to a day).
    pub(crate) fn imports_view(&self) -> Value {
        self.sync_queue();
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
        json!({ "items": data.ledger.items, "grabs": grabs })
    }

    /// Queues one item now (auto-install off, or a retry, or an upload of other content).
    pub(crate) async fn run_import(
        &self,
        id: &str,
        console_override: Option<String>,
        dest_override: Option<String>,
        password: Option<&str>,
    ) -> Result<Value, RunError> {
        let (settings, item) = {
            let data = self.lock();
            let item = data
                .ledger
                .items
                .iter()
                .find(|item| item.id == id)
                .cloned()
                .ok_or_else(|| RunError::NotFound(format!("no import {id}")))?;
            (data.settings.clone(), item)
        };
        if item.status == ImportStatus::Queued {
            return Err(RunError::Conflict(
                "this item is already in the engine queue".to_string(),
            ));
        }
        let console = console_override
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .or_else(|| {
                let default = settings.default_console.trim();
                (!default.is_empty()).then(|| default.to_string())
            });
        let dest = dest_override
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty())
            .unwrap_or_else(|| settings.upload_dest.clone());
        let (kind, request, console_used) = match item.kind {
            Kind::Pkg => {
                let console = console.ok_or_else(|| {
                    RunError::Bad(
                        "Choose a console for this install, or set a default console in the \
                         settings."
                            .to_string(),
                    )
                })?;
                (
                    "install",
                    json!({ "source": { "host_file": item.path } }),
                    console,
                )
            }
            Kind::Archive => {
                if item.status != ImportStatus::Failed {
                    return Err(RunError::Bad(
                        "Archives are unpacked by themselves: what they held appears as separate \
                         imports."
                            .to_string(),
                    ));
                }
                // A failed unpack can be tried again now that the archive is complete.
                let mut more = self.extract_pending(id, password).await;
                while let Some(action) = more.pop() {
                    more.extend(self.run_pending(action).await);
                }
                let data = self.lock();
                let updated = data
                    .ledger
                    .items
                    .iter()
                    .find(|item| item.id == id)
                    .cloned()
                    .ok_or_else(|| RunError::NotFound(format!("no import {id}")))?;
                return Ok(json!(updated));
            }
            Kind::Other => {
                let console = console.ok_or_else(|| {
                    RunError::Bad("Choose a console to upload this file to.".to_string())
                })?;
                if dest.is_empty() {
                    return Err(RunError::Bad(
                        "Set an upload destination first (Settings › Prowlarr).".to_string(),
                    ));
                }
                (
                    "upload_file",
                    json!({
                        "src": item.path,
                        "dest": join_console_path(&dest, &item.name),
                    }),
                    console,
                )
            }
            Kind::Folder => {
                let console = console.ok_or_else(|| {
                    RunError::Bad("Choose a console to upload this folder to.".to_string())
                })?;
                if dest.is_empty() {
                    return Err(RunError::Bad(
                        "Set an upload destination first (Settings › Prowlarr).".to_string(),
                    ));
                }
                (
                    "upload_dir",
                    json!({
                        "src_dir": item.path,
                        "dest_root": join_console_path(&dest, &item.name),
                    }),
                    console,
                )
            }
        };
        let label = format!("Prowlarr: {}", item.name);
        let result = self
            .queue()
            .add_item(kind, &console_used, request, Some(label))
            .await;
        let mut data = self.lock();
        let entry = data
            .ledger
            .items
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or_else(|| RunError::NotFound(format!("no import {id}")))?;
        match result {
            Ok(view) => {
                entry.status = ImportStatus::Queued;
                entry.console = Some(console_used);
                entry.queue_item = view.get("id").and_then(Value::as_str).map(str::to_string);
                entry.error = None;
                let out = entry.clone();
                self.save_best_effort(&data);
                Ok(json!(out))
            }
            Err(problem) => {
                entry.error = Some(problem.clone());
                self.save_best_effort(&data);
                Err(RunError::Queue(problem))
            }
        }
    }
}
