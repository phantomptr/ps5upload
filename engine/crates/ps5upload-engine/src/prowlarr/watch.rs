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
    /// Its queue item failed, was stopped or was interrupted.
    Failed,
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

/// What a finished top-level entry holds: one candidate per `.pkg`, archive or other thing.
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
}

/// An item recorded by a scan that still has to go into the engine queue.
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

/// The items a finished top-level entry comes to.
fn candidates_for(entry: &Path, scan: &EntryScan) -> Vec<Candidate> {
    let group = file_name(entry);
    if !scan.is_dir {
        let kind = if is_pkg(&group) {
            Kind::Pkg
        } else if is_archive(&group) {
            Kind::Archive
        } else {
            Kind::Other
        };
        return vec![Candidate {
            path: entry.to_path_buf(),
            kind,
            size: scan.size,
            modified_ms: scan.newest_ms,
            name: group.clone(),
            group,
        }];
    }
    if !scan.pkg_files.is_empty() {
        return scan
            .pkg_files
            .iter()
            .filter_map(|path| {
                let meta = std::fs::metadata(path).ok()?;
                Some(Candidate {
                    path: path.clone(),
                    kind: Kind::Pkg,
                    size: meta.len(),
                    modified_ms: mtime_ms(&meta),
                    name: file_name(path),
                    group: group.clone(),
                })
            })
            .collect();
    }
    let archives: Vec<&PathBuf> = scan
        .top_files
        .iter()
        .filter(|path| is_archive(&file_name(path)))
        .collect();
    if !archives.is_empty() {
        return archives
            .into_iter()
            .filter_map(|path| {
                let meta = std::fs::metadata(path).ok()?;
                Some(Candidate {
                    path: path.clone(),
                    kind: Kind::Archive,
                    size: meta.len(),
                    modified_ms: mtime_ms(&meta),
                    name: file_name(path),
                    group: group.clone(),
                })
            })
            .collect();
    }
    if scan.file_count == 0 {
        return Vec::new();
    }
    vec![Candidate {
        path: entry.to_path_buf(),
        kind: Kind::Folder,
        size: scan.size,
        modified_ms: scan.newest_ms,
        name: group.clone(),
        group,
    }]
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
    for path in &paths {
        let Ok(scan) = scan_entry(path) else {
            continue;
        };
        let signature = (scan.size, scan.newest_ms, scan.file_count);
        if scan.incomplete {
            // Still being written: whatever was there before, it starts over now.
            seen.entries.insert(
                path.clone(),
                SeenEntry {
                    signature,
                    since_ms: now_ms,
                },
            );
            continue;
        }
        match seen.entries.get_mut(path) {
            Some(entry) if entry.signature == signature => {
                if now_ms.saturating_sub(entry.since_ms) >= stable_ms {
                    ready.extend(candidates_for(path, &scan));
                }
            }
            _ => {
                seen.entries.insert(
                    path.clone(),
                    SeenEntry {
                        signature,
                        since_ms: now_ms,
                    },
                );
            }
        }
    }
    seen.entries.retain(|path, _| paths.contains(path));
    Ok(ready)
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
fn initial_status(settings: &Settings, kind: Kind) -> ImportStatus {
    if matches!(kind, Kind::Other | Kind::Folder) && settings.non_pkg_action == NonPkgAction::Ignore
    {
        ImportStatus::Ignored
    } else {
        ImportStatus::Ready
    }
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
        let existing = &data.ledger.items[position];
        if existing.size == candidate.size && existing.modified_ms == candidate.modified_ms {
            return None;
        }
        if existing.status == ImportStatus::Queued {
            return None;
        }
        data.ledger.items.remove(position);
    }
    let status = initial_status(&data.settings, candidate.kind);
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
    };
    let action = if status == ImportStatus::Ignored {
        None
    } else {
        plan_action(&data.settings, &item)
    };
    let item_id = item.id.clone();
    data.ledger.items.insert(0, item);
    data.ledger.enforce_cap();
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
        let folder = {
            let mut data = self.lock();
            let folder = data.settings.watch_folder.clone();
            if folder.is_empty() {
                data.status.last_scan_ms = now;
                data.status.last_error = None;
            }
            folder
        };
        if folder.is_empty() {
            self.sync_queue();
            return;
        }
        let state = self.clone();
        let scan = tokio::task::spawn_blocking(move || {
            let mut data = state.lock();
            let folder_path = Path::new(&folder);
            match scan_folder(folder_path, &mut data.seen, now, stable_ms) {
                Err(problem) => {
                    data.status.last_scan_ms = now;
                    data.status.last_error = Some(problem);
                    Vec::new()
                }
                Ok(candidates) => {
                    let mut pending = Vec::new();
                    for candidate in candidates {
                        if let Some(action) = record_candidate(&mut data, candidate, now) {
                            pending.push(action);
                        }
                    }
                    data.status.last_scan_ms = now;
                    data.status.last_error = None;
                    state.save_best_effort(&data);
                    pending
                }
            }
        })
        .await
        .unwrap_or_default();

        for pending in scan {
            self.run_pending(pending).await;
        }
        self.sync_queue();
    }

    async fn run_pending(&self, pending: PendingAction) {
        let item = {
            let data = self.lock();
            data.ledger
                .items
                .iter()
                .find(|item| item.id == pending.item_id)
                .cloned()
        };
        let Some(item) = item else {
            return;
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
    }

    /// Brings queued items' statuses up to date with the engine queue (done, failed, stopped).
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
        if changed {
            self.save_best_effort(&data);
        }
    }

    /// `{items: [...]}` for `GET /api/prowlarr/imports`, with queued items brought up to date.
    pub(crate) fn imports_view(&self) -> Value {
        self.sync_queue();
        let data = self.lock();
        json!({ "items": data.ledger.items })
    }

    /// Queues one item now (auto-install off, or a retry, or an upload of other content).
    pub(crate) async fn run_import(
        &self,
        id: &str,
        console_override: Option<String>,
        dest_override: Option<String>,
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
                return Err(RunError::Bad(
                    "Archives are not installed automatically: unpack it, or send it with Upload \
                     & Install."
                        .to_string(),
                ));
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
