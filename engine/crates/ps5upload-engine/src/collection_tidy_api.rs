//! `/api/collection/...` housekeeping: Move to Trash, the package organizer (with undo), and
//! Finder's junk files. PS Game Library's maintenance tools, behind the same preview-then-apply
//! rule it used: nothing changes on disk without a preview the user saw, and an apply quotes
//! that preview's token. Paths are never taken on trust: a trashed path must be a copy the
//! index knows, an organizer move must be one its preview planned (and its file unchanged since),
//! and junk is checked again file by file at the moment it is removed.

use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::{http::StatusCode, response::Response, Json};
use serde::{Deserialize, Serialize};

use crate::collection::organize_fs::{
    self, path_string, raw_root, split_raw, tree_for, Meta, Tree,
};
use crate::collection::remove::{self, Inside, Removal, Server, Stood, Stopped, Why};
use crate::collection::{junk, organize, split, store, Location};
use crate::collection_api::{err, err_coded, library, settings};
use crate::image_edit_in_place::Claim;
use crate::remote::path as remote_path;

/// How long a preview's token stays good.
const TOKEN_TTL: Duration = Duration::from_secs(15 * 60);

fn new_token() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn ok<T: Serialize>(v: &T) -> Response {
    axum::response::IntoResponse::into_response(Json(serde_json::to_value(v).unwrap_or_default()))
}

/// Rescans after a change on disk, so the screen shows what is there now. A scan already
/// running will be followed by the automatic refresh, or the user's next press of Scan.
fn rescan() {
    let _ = crate::collection_api::start_scan(false);
}

// ─── Move to Trash ─────────────────────────────────────────────────────

/// `paths` in order, each once: a path named twice is one copy, counted and removed once.
fn unique(paths: &[String]) -> Vec<&String> {
    let mut seen = std::collections::HashSet::new();
    paths.iter().filter(|p| seen.insert(p.as_str())).collect()
}

/// Whether `path` sits below (never at) the folder `root`, reached only through ordinary names.
/// Both are on this computer, or both on one saved server.
fn strictly_under(path: &str, root: &str) -> bool {
    use std::path::Component;
    match (remote_path::is_remote(path), remote_path::is_remote(root)) {
        (false, false) => match FsPath::new(path).strip_prefix(root) {
            Ok(rest) => {
                !root.is_empty()
                    && rest.components().next().is_some()
                    && rest.components().all(|c| matches!(c, Component::Normal(_)))
            }
            Err(_) => false,
        },
        (true, true) => match (remote_path::parse(path), remote_path::parse(root)) {
            // Both come out of `parse` with plain names only, never `.` or `..`.
            (Ok(p), Ok(r)) => {
                p.connection_id == r.connection_id
                    && p.path
                        .strip_prefix(r.path.trim_end_matches('/'))
                        .is_some_and(|rest| rest.starts_with('/') && rest.len() > 1)
            }
            _ => false,
        },
        _ => false,
    }
}

/// Whether `path` sits below one of the current library folders. The index can be imported from
/// elsewhere, so a copy's path is checked against the folders the user has now before anything
/// is removed.
fn strictly_under_a_root(path: &str, roots: &[String]) -> bool {
    roots.iter().any(|r| strictly_under(path, r))
}

/// Whether two paths name one place.
fn same_path(a: &str, b: &str) -> bool {
    match (remote_path::is_remote(a), remote_path::is_remote(b)) {
        (true, true) => match (remote_path::parse(a), remote_path::parse(b)) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        },
        (false, false) => FsPath::new(a) == FsPath::new(b),
        _ => false,
    }
}

/// The path on its server of a `remote://` path.
fn on_server(path: &str) -> Result<String, Stopped> {
    remote_path::parse(path)
        .map(|p| p.path)
        .map_err(|e| (Why::Other, e.to_string()))
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct TrashItem {
    pub path: String,
    pub name: String,
    pub game_id: String,
    pub title: String,
    pub size_bytes: u64,
    /// The copy's other files (a split package's later parts, a `.rar` set's later volumes):
    /// they go with it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<String>,
    /// A game folder: it goes with everything in it.
    pub folder: bool,
    /// How this copy goes: `trash` (recoverable) or `delete` (for good: always on a server,
    /// which has no trash); `none` when it can't be removed here.
    pub mode: &'static str,
    /// The saved server it is on, by the name the user gave it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// What the preview saw of its files.
    #[serde(skip)]
    stood: Stood,
    /// Which server the saved connection led to at the preview.
    #[serde(skip)]
    place: Option<String>,
}

impl TrashItem {
    /// Every file (or the folder) of the copy, the one that names it last.
    fn files(&self) -> Vec<String> {
        self.parts
            .iter()
            .rev()
            .chain(std::iter::once(&self.path))
            .cloned()
            .collect()
    }
}

struct PendingTrash {
    items: Vec<TrashItem>,
    made: Instant,
}

fn pending_trash() -> &'static Mutex<HashMap<String, PendingTrash>> {
    static P: OnceLock<Mutex<HashMap<String, PendingTrash>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Whether this engine can move files to a trash at all: not on a phone, not in a container
/// (a trash inside it frees nothing and is gone with it), and on Linux only with a desktop
/// session to own one.
pub(crate) fn trash_available() -> bool {
    if cfg!(any(target_os = "android", target_os = "ios")) || crate::pkg_install::in_container() {
        return false;
    }
    if cfg!(target_os = "linux") {
        return ["DISPLAY", "WAYLAND_DISPLAY", "XDG_CURRENT_DESKTOP"]
            .iter()
            .any(|v| std::env::var_os(v).is_some_and(|s| !s.is_empty()));
    }
    true
}

/// How Move to Trash removes a copy on this computer: `trash`, `delete` (for good, where there
/// is no trash and the user allowed it), or `none`.
fn removal_mode() -> &'static str {
    if trash_available() {
        "trash"
    } else if settings().allow_permanent_delete {
        "delete"
    } else {
        "none"
    }
}

/// Deletes a copy for good: a file, or a game folder and everything in it. A symlink is
/// removed itself, never followed.
fn delete_permanently(path: &FsPath) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(path)?;
    if meta.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    }
}

#[derive(Debug, Deserialize)]
pub struct TrashPreviewReq {
    pub paths: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct TrashPreview {
    pub token: String,
    pub items: Vec<TrashItem>,
    pub total_bytes: u64,
    /// False when the copies cannot be removed here (no trash, and permanent delete is off).
    /// Never because of a copy on a server: that one is always deleted for good.
    pub available: bool,
    /// `trash` when every copy is recoverable, `delete` when any goes for good (each item has
    /// its own `mode`); `none` when unavailable.
    pub mode: &'static str,
}

/// The later parts of the split set the file `name` is in, among the files `listed` in its
/// folder: `Some(names)` for its first file (empty when it is a package on its own), `None` when
/// it is itself a later part.
fn split_parts(
    listed: &[(String, u64)],
    name: &str,
    head: &mut dyn FnMut(&str) -> Option<[u8; 4]>,
    start: &mut dyn FnMut(&str) -> Option<Vec<u8>>,
) -> Option<Vec<String>> {
    let names: Vec<&str> = listed
        .iter()
        .map(|(n, _)| n.as_str())
        .filter(|n| !n.starts_with('.'))
        .collect();
    let sets = split::split_sets(
        &names,
        &mut |n| head(n).is_some_and(|h| split::is_package_head(&h)),
        &|n| listed.iter().find(|(l, _)| l == n).map_or(0, |(_, s)| *s),
        start,
    );
    if sets.iter().any(|s| s.later().any(|part| part == name)) {
        return None;
    }
    Some(
        sets.into_iter()
            .find(|s| s.lead == name)
            .map(|s| s.later().map(str::to_string).collect())
            .unwrap_or_default(),
    )
}

/// [`split_parts`] of a file on this computer, as full paths.
fn split_parts_now(path: &FsPath) -> Option<Vec<String>> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str())) else {
        return Some(Vec::new());
    };
    let listed: Vec<(String, u64)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| {
            let size = e.metadata().map_or(0, |m| m.len());
            (e.file_name().to_string_lossy().into_owned(), size)
        })
        .collect();
    let tree = organize_fs::LocalTree;
    let parts = split_parts(&listed, name, &mut |n| tree.head(&dir.join(n)), &mut |n| {
        tree.start(&dir.join(n))
    })?;
    Some(
        parts
            .into_iter()
            .map(|p| dir.join(p).to_string_lossy().into_owned())
            .collect(),
    )
}

/// [`split_parts`] of a file on a saved server, as full `remote://` paths.
fn split_parts_on_server(server: &Server, path: &str) -> Result<Option<Vec<String>>, Stopped> {
    let file = on_server(path)?;
    let (dir, name) = file.rsplit_once('/').unwrap_or(("", &file));
    let listed: Vec<(String, u64)> = server
        .list(if dir.is_empty() { "/" } else { dir })
        .map_err(|e| (Why::Offline, e.to_string()))?
        .into_iter()
        .filter(|e| !e.is_dir)
        .map(|e| (e.name, e.size))
        .collect();
    let parts = split_parts(
        &listed,
        name,
        &mut |n| server.head(&format!("{dir}/{n}")),
        &mut |n| server.start(&format!("{dir}/{n}")),
    );
    let base = path.rsplit_once('/').map_or("", |(b, _)| b);
    Ok(parts.map(|names| {
        names
            .iter()
            .map(|n| format!("{base}/{}", remote_path::encode_segment(n)))
            .collect()
    }))
}

/// What a copy on this computer is now; `None` when a file of it is not there, or is not the
/// file or folder it was.
fn stands_local(path: &str, parts: &[String], folder: bool) -> Option<Stood> {
    if folder {
        let dir = FsPath::new(path);
        return std::fs::symlink_metadata(dir)
            .is_ok_and(|m| m.is_dir())
            .then(|| Stood::of(remove::local_files(dir)));
    }
    std::iter::once(path)
        .chain(parts.iter().map(String::as_str))
        .map(|f| {
            let m = std::fs::symlink_metadata(f).ok().filter(|m| m.is_file())?;
            Some((f.to_string(), m.len(), remove::modified(&m)))
        })
        .collect::<Option<Vec<_>>>()
        .map(Stood::of)
}

/// What a copy on a saved server is now, and what is in it when it is a folder. Each of its
/// files is reached from the library folder `root` through plain folders only. `None` when one
/// is not there, or is not the file or folder it was.
fn stands_on_server(
    server: &Server,
    root: &str,
    path: &str,
    parts: &[String],
    folder: bool,
) -> Result<Option<(Stood, Inside)>, Stopped> {
    let root = on_server(root)?;
    if folder {
        let dir = on_server(path)?;
        return match server.reach(&root, &dir)? {
            Some(e) if e.is_dir => {
                let inside = server.inside(&dir)?;
                Ok(Some((Stood::of(inside.files.clone()), inside)))
            }
            _ => Ok(None),
        };
    }
    let mut files = Vec::new();
    for f in std::iter::once(path).chain(parts.iter().map(String::as_str)) {
        match server.reach(&root, &on_server(f)?)? {
            Some(e) if !e.is_dir => files.push((f.to_string(), e.size, e.mtime.unwrap_or(0))),
            _ => return Ok(None),
        }
    }
    Ok(Some((Stood::of(files), Inside::default())))
}

/// What removing this copy takes, as it is now: what the preview shows. `Changed` when the index
/// no longer describes what is there (the folder of an index from an older version that took a
/// whole folder for one `.rar`, a part of a split package listed as a copy, a file that changed):
/// the preview must show what will go, so it refuses and asks for a new scan. `root` is the
/// library folder the copy is in.
fn measure_copy(l: &Location, root: &str) -> Result<Stood, Stopped> {
    // A folder's size is only recounted when its top level changes: what is there counts.
    let folder = l.kind == "folder";
    let path = &l.absolute_path;
    let (stood, parts) = if remote_path::is_remote(path) {
        let (server, _) = Server::of(path).map_err(|e| (Why::Offline, e))?;
        let stood = stands_on_server(&server, root, path, &l.parts, folder)?.map(|(s, _)| s);
        let parts = match (&stood, l.kind.as_str()) {
            (Some(_), "pkg") => split_parts_on_server(&server, path)?,
            _ => Some(l.parts.clone()),
        };
        (stood, parts)
    } else {
        let parts = match l.kind.as_str() {
            "pkg" => split_parts_now(FsPath::new(path)),
            _ => Some(l.parts.clone()),
        };
        (stands_local(path, &l.parts, folder), parts)
    };
    let as_listed = parts.is_some_and(|now| {
        now.len() == l.parts.len() && now.iter().zip(&l.parts).all(|(a, b)| same_path(a, b))
    });
    stood
        .filter(|s| as_listed && (folder || s.bytes == l.size_bytes))
        .ok_or_else(|| {
            (
                Why::Changed,
                format!("{} changed since the last scan; scan again", l.name),
            )
        })
}

/// The name of the saved connection `id`, and where it leads: another host, share or user under
/// the same name is another place.
fn place_of(id: &str) -> Option<(String, String)> {
    let c = saved(id)?;
    let place = format!(
        "{:?}|{}|{}|{}|{}|{}",
        c.protocol, c.host, c.port, c.share, c.user, c.from_root
    );
    Some((c.name, place))
}

/// What else in this engine may be using a copy: the installs it serves, and the work its queue
/// still has to do.
#[derive(Clone)]
pub struct InUse {
    pub installs: crate::pkg_install::PkgInstallStateHandle,
    pub queue: crate::queue_api::QueueState,
}

impl InUse {
    /// Whether a check, an install, a shared link or a queued item needs one of these files.
    fn holds(&self, files: &[String]) -> bool {
        crate::collection_check_api::checking(files)
            || crate::pkg_install::serving_any(&self.installs, files)
            || self.queue.wants_source(files)
    }
}

fn in_use(name: &str) -> Stopped {
    (
        Why::InUse,
        format!(
            "{name} is being sent, installed, shared, converted or checked, or waits in the \
             queue: wait for that to end, or stop it"
        ),
    )
}

/// A refusal of the preview: its status, its code (if the client words it), its message and the
/// copy it is about.
#[derive(Debug)]
struct Refused {
    status: StatusCode,
    code: Option<&'static str>,
    message: String,
    copy: String,
}

impl Refused {
    fn bad(message: String) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: None,
            message,
            copy: String::new(),
        }
    }

    fn coded(code: &'static str, message: String, name: &str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: Some(code),
            message,
            copy: name.into(),
        }
    }

    /// One that is gone changed since the scan, like any other.
    fn of((why, message): Stopped, name: &str) -> Self {
        let why = if why == Why::Gone { Why::Changed } else { why };
        Self::coded(why.code(), message, name)
    }

    fn response(self) -> Response {
        let mut body = serde_json::json!({ "error": self.message });
        if let Some(code) = self.code {
            body["code"] = code.into();
            body["copy"] = self.copy.into();
        }
        axum::response::IntoResponse::into_response((self.status, Json(body)))
    }
}

/// Why the folder `l` may not go with everything in it: a library folder, or another copy in the
/// Collection, is in there, and nobody asked about that one.
fn holds_more(lib: &crate::collection::Library, roots: &[String], l: &Location) -> Option<Refused> {
    let path = &l.absolute_path;
    if let Some(root) = roots
        .iter()
        .find(|r| same_path(r, path) || strictly_under(r, path))
    {
        return Some(Refused::coded(
            "holds_root",
            format!("{} holds the library folder {root}", l.name),
            &l.name,
        ));
    }
    if l.kind != "folder" {
        return None;
    }
    let other = lib
        .games
        .values()
        .flat_map(|g| &g.locations)
        .find(|o| strictly_under(&o.absolute_path, path))?;
    Some(Refused::coded(
        "holds_others",
        format!("{} also holds {}", l.name, other.name),
        &l.name,
    ))
}

/// Every path checked against the index and what is there. Blocking: it looks at the disk, or
/// asks the server.
fn trash_items(
    lib: &crate::collection::Library,
    roots: &[String],
    paths: &[String],
    uses: &InUse,
) -> Result<Vec<TrashItem>, Refused> {
    let here = removal_mode();
    let mut items = Vec::new();
    for p in unique(paths) {
        let found = lib.games.values().find_map(|g| {
            g.locations
                .iter()
                .find(|l| &l.absolute_path == p)
                .map(|l| (g, l))
        });
        let Some((g, l)) = found else {
            return Err(Refused::bad(format!("not a copy in the collection: {p}")));
        };
        let files: Vec<String> = std::iter::once(&l.absolute_path)
            .chain(&l.parts)
            .cloned()
            .collect();
        if let Some(outside) = files.iter().find(|f| !strictly_under_a_root(f, roots)) {
            return Err(Refused::bad(format!(
                "{outside} is not inside a library folder"
            )));
        }
        if let Some(why) = holds_more(lib, roots, l) {
            return Err(why);
        }
        let place = match remote_path::parse(&l.absolute_path) {
            Ok(at) => Some(place_of(&at.connection_id).ok_or_else(|| {
                Refused::bad(format!("{} is on a server that is no longer saved", l.name))
            })?),
            Err(_) => None,
        };
        let mode = if place.is_some() { "delete" } else { here };
        if uses.holds(&files) {
            return Err(Refused::of(in_use(&l.name), &l.name));
        }
        // Held for a moment only: what would refuse the removal says so now.
        for f in &files {
            if let Err(why) = Claim::take_to_remove(FsPath::new(f)) {
                return Err(Refused::of((Why::InUse, why), &l.name));
            }
        }
        let Some(root) = root_of(&files, roots) else {
            return Err(Refused::bad(format!(
                "the files of {} are in different library folders",
                l.name
            )));
        };
        let stood = measure_copy(l, root).map_err(|why| Refused::of(why, &l.name))?;
        let read_only = || {
            files
                .iter()
                .any(|f| remove::local_read_only(FsPath::new(f)))
        };
        if place.is_none() && mode != "none" && read_only() {
            let why = format!("{} is in a folder that is read-only here", l.name);
            return Err(Refused::of((Why::ReadOnly, why), &l.name));
        }
        let (server, place) = place.unzip();
        items.push(TrashItem {
            path: l.absolute_path.clone(),
            name: l.name.clone(),
            game_id: g.game_id.clone(),
            title: g.title.clone(),
            size_bytes: stood.bytes,
            parts: l.parts.clone(),
            folder: l.kind == "folder",
            mode,
            server,
            stood,
            place,
        });
    }
    Ok(items)
}

/// The library folder all of these files are in, the closest one when library folders are nested.
fn root_of<'a>(files: &[String], roots: &'a [String]) -> Option<&'a String> {
    roots
        .iter()
        .filter(|r| files.iter().all(|f| strictly_under(f, r)))
        .max_by_key(|r| r.len())
}

/// POST /api/collection/trash/preview: what removing these copies would take. Every path must be
/// a copy in the index, inside a library folder, still what the index says it is, and not in use.
/// On this computer a copy goes to the trash (or for good where there is none and the user
/// allowed that); one on a saved server is deleted for good, and its item says so (`mode`,
/// `server`). A refusal a client can word has a `code` (`changed`, `in_use`, `read_only`,
/// `offline`, `has_links`, `holds_root`, `holds_others`, `other`) and the `copy` it is about.
pub async fn post_trash_preview(uses: InUse, Json(req): Json<TrashPreviewReq>) -> Response {
    let Some(lib) = library() else {
        return err(
            StatusCode::CONFLICT,
            "the collection has not been scanned yet",
        );
    };
    let roots = settings().roots;
    let checked =
        tokio::task::spawn_blocking(move || trash_items(&lib, &roots, &req.paths, &uses)).await;
    let items = match checked {
        Ok(Ok(items)) => items,
        Ok(Err(refused)) => return refused.response(),
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    if items.is_empty() {
        return err(StatusCode::BAD_REQUEST, "nothing to move to the trash");
    }
    ok(&remember(items))
}

/// Keeps the checked copies for the apply that quotes the answer's token.
fn remember(items: Vec<TrashItem>) -> TrashPreview {
    let any = |mode: &str| items.iter().any(|i| i.mode == mode);
    let mode = if any("none") {
        "none"
    } else if any("delete") {
        "delete"
    } else {
        "trash"
    };
    let preview = TrashPreview {
        token: new_token(),
        total_bytes: items.iter().map(|i| i.size_bytes).sum(),
        available: mode != "none",
        mode,
        items: items.clone(),
    };
    let mut p = pending_trash().lock().unwrap_or_else(|e| e.into_inner());
    p.retain(|_, v| v.made.elapsed() < TOKEN_TTL);
    p.insert(
        preview.token.clone(),
        PendingTrash {
            items,
            made: Instant::now(),
        },
    );
    preview
}

#[derive(Debug, Deserialize)]
pub struct TokenReq {
    pub token: String,
}

/// File names one answer lists of each kind; the counts are whole.
const NAMES_SHOWN: usize = 100;

/// A copy that did not go, or went only in part.
#[derive(Debug, Clone, Serialize)]
pub struct TrashProblem {
    pub path: String,
    pub name: String,
    /// `read_only`, `in_use`, `changed`, `gone`, `offline`, `has_links` or `other`.
    pub code: &'static str,
    /// The system's or the server's own words.
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// How many of its files went before it stopped, and how many are still there (0 and 0 when
    /// nothing was tried). The lists name at most 100 each.
    pub removed_count: usize,
    pub left_count: usize,
    pub removed: Vec<String>,
    pub left: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
pub struct TrashResult {
    /// The copies that are gone.
    pub moved: Vec<String>,
    /// One line for each copy that is not, in English.
    pub failed: Vec<String>,
    /// The same copies, with what a client needs to word them.
    pub problems: Vec<TrashProblem>,
}

impl TrashResult {
    fn problem(&mut self, it: &TrashItem, (why, error): Stopped, done: &Removal) {
        self.failed.push(format!("{}: {error}", it.path));
        let shown = |v: &[String]| v.iter().take(NAMES_SHOWN).cloned().collect();
        self.problems.push(TrashProblem {
            path: it.path.clone(),
            name: it.name.clone(),
            code: why.code(),
            error,
            server: it.server.clone(),
            removed_count: done.removed.len(),
            left_count: done.left.len(),
            removed: shown(&done.removed),
            left: shown(&done.left),
        });
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) fn move_to_trash(path: &FsPath) -> Result<(), String> {
    trash::delete(path).map_err(|e| e.to_string())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub(crate) fn move_to_trash(_path: &FsPath) -> Result<(), String> {
    Err("this device has no trash".into())
}

fn file_name(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

/// Removes a copy on this computer: the later parts first, so a copy that stops half way still
/// has the file that names it.
fn remove_local(it: &TrashItem) -> Removal {
    let files = it.files();
    let mut out = Removal::default();
    for (i, f) in files.iter().enumerate() {
        let p = FsPath::new(f);
        let before = it.folder.then(|| remove::local_files(p));
        let res = match it.mode {
            "trash" => move_to_trash(p).map_err(|e| {
                let read_only = remove::local_read_only(p);
                (if read_only { Why::ReadOnly } else { Why::Other }, e)
            }),
            "delete" => delete_permanently(p).map_err(|e| remove::local_stopped(&e)),
            _ => Err((
                Why::Other,
                "this engine has no trash, and permanent delete is off".into(),
            )),
        };
        let Err(why) = res else {
            out.removed.push(file_name(f));
            continue;
        };
        out.stopped = Some(why);
        match before {
            // A folder that stopped half way: what is there now is what stayed.
            Some(before) => {
                let now: std::collections::HashSet<String> = remove::local_files(p)
                    .into_iter()
                    .map(|(n, _, _)| n)
                    .collect();
                (out.left, out.removed) = before
                    .into_iter()
                    .map(|(n, _, _)| n)
                    .partition(|n| now.contains(n));
            }
            None => out.left = files[i..].iter().map(|f| file_name(f)).collect(),
        }
        return out;
    }
    out
}

const CHANGED: &str = "it changed since the preview";

/// Deletes a copy on a saved server, once it is seen to be what the preview showed.
fn remove_on_server(it: &TrashItem, root: &str) -> Result<Removal, Stopped> {
    let id = remote_path::parse(&it.path).map_or(String::new(), |p| p.connection_id);
    if place_of(&id).map(|(_, place)| place) != it.place {
        return Err((
            Why::Changed,
            "the saved server was changed since the preview".into(),
        ));
    }
    let (server, path) = Server::of(&it.path).map_err(|e| (Why::Offline, e))?;
    let (now, inside) = stands_on_server(&server, root, &it.path, &it.parts, it.folder)?
        .ok_or((Why::Gone, "no longer there".to_string()))?;
    if now != it.stood {
        return Err((Why::Changed, CHANGED.into()));
    }
    if it.folder {
        return Ok(server.remove_folder(&path, inside));
    }
    let files: Vec<String> = it
        .files()
        .iter()
        .map(|f| on_server(f))
        .collect::<Result<_, _>>()?;
    let mut done = server.remove_files(&files);
    for names in [&mut done.removed, &mut done.left] {
        names.iter_mut().for_each(|n| *n = file_name(n));
    }
    Ok(done)
}

/// Removes one previewed copy, all of its files or as few as it can. What the preview showed is
/// what goes: a copy that changed since, that something uses, or that is no longer inside a
/// library folder is left alone.
fn remove_checked(it: &TrashItem, roots: &[String], uses: &InUse) -> Result<Removal, Stopped> {
    let files = it.files();
    let root = root_of(&files, roots).ok_or((
        Why::Changed,
        "no longer inside a library folder".to_string(),
    ))?;
    // Held until it is gone: no job starts to read it meanwhile.
    let _claims = files
        .iter()
        .map(|f| Claim::take_to_remove(FsPath::new(f)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|why| (Why::InUse, why))?;
    if uses.holds(&files) {
        return Err(in_use(&it.name));
    }
    if remote_path::is_remote(&it.path) {
        return remove_on_server(it, root);
    }
    match stands_local(&it.path, &it.parts, it.folder) {
        None => Err((Why::Gone, "no longer there".into())),
        Some(now) if now != it.stood => Err((Why::Changed, CHANGED.into())),
        Some(_) => Ok(remove_local(it)),
    }
}

/// [`remove_checked`], written down: in the answer, and in the engine log.
fn remove_copy(it: &TrashItem, roots: &[String], uses: &InUse, out: &mut TrashResult) {
    let mut done = remove_checked(it, roots, uses).unwrap_or_else(|why| Removal {
        stopped: Some(why),
        ..Removal::default()
    });
    let Some(why) = done.stopped.take() else {
        let how = if it.mode == "delete" {
            "deleted permanently"
        } else {
            "moved to trash"
        };
        for f in it.files() {
            crate::engine_log::record("info", format!("collection: {how}: {f}"));
        }
        out.moved.push(it.path.clone());
        return;
    };
    crate::engine_log::record(
        "warn",
        format!(
            "collection: not removed ({}), {} file(s) gone and {} left: {}: {}",
            why.0.code(),
            done.removed.len(),
            done.left.len(),
            it.path,
            why.1
        ),
    );
    out.problem(it, why, &done);
}

/// POST /api/collection/trash/apply: removes a preview's copies, on this computer to the OS
/// trash (or for good, as previewed), on a saved server for good. Each copy is checked again
/// right before it goes. One that can't go, or stops half way, is in `problems`: why (`code`),
/// and which of its files went and which are still there. The others still go.
pub async fn post_trash_apply(uses: InUse, Json(req): Json<TokenReq>) -> Response {
    let Some(turn) = OrganizerTurn::take() else {
        return organizer_busy();
    };
    let pending = pending_trash()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.token);
    let Some(pending) = pending.filter(|p| p.made.elapsed() < TOKEN_TTL) else {
        return err(
            StatusCode::BAD_REQUEST,
            "this preview has expired; choose the copies again",
        );
    };
    // It runs to its end even when nobody waits for the answer any more.
    let out = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        let roots = settings().roots;
        let mut out = TrashResult::default();
        for it in &pending.items {
            remove_copy(it, &roots, &uses, &mut out);
        }
        crate::collection_check_api::forget(&out.moved);
        // Gone from the list at once; the scan then reads what is left.
        crate::collection_api::forget_copies(&out.moved);
        if !out.moved.is_empty() || out.problems.iter().any(|p| p.removed_count > 0) {
            rescan();
        }
        out
    })
    .await;
    match out {
        Ok(out) => ok(&out),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

// ─── Rename ────────────────────────────────────────────────────────────

/// Max characters in a new name, before the extension (the organizer's limit).
const RENAME_MAX_CHARS: usize = 120;
/// Max file name length on common file systems, in UTF-8 bytes.
const RENAME_MAX_BYTES: usize = 255;

#[derive(Debug, Deserialize)]
pub struct RenameQuery {
    pub path: String,
}

/// A copy's current name, as `GET /api/collection/rename` returns it.
#[derive(Debug, Serialize)]
pub struct RenameInfo {
    pub path: String,
    /// Current name of its first file, or of its folder.
    pub name: String,
    pub stem: String,
    /// Kept on rename: `.pkg`, `.exfat`…, empty for a folder.
    pub extension: String,
    pub folder: bool,
    /// All its file names, first file first (several for a split package).
    pub files: Vec<String>,
    /// Canonical name (`Title - TitleID - vVersion - Region - KIND`), if the copy was read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canonical: Option<String>,
    /// Name of the saved server it is on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    pub max_chars: usize,
}

#[derive(Debug, Deserialize)]
pub struct RenameReq {
    pub path: String,
    /// New name, without the extension.
    pub name: String,
}

#[derive(Debug, Serialize)]
pub struct Renamed {
    /// New path of its first file.
    pub path: String,
    pub name: String,
    /// New file names, first file first.
    pub files: Vec<String>,
    /// New paths of a split package's later parts.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<String>,
    /// False if it already had this name.
    pub changed: bool,
}

/// A copy to rename, checked against the index and the disk.
struct RenameTarget {
    loc: Location,
    /// Game title, for the canonical name.
    title: String,
    /// Its files as tree paths, first file first.
    raw: Vec<PathBuf>,
    extension: String,
    server: Option<String>,
    tree: Box<dyn Tree>,
}

impl RenameTarget {
    fn folder(&self) -> bool {
        self.loc.kind == "folder"
    }

    fn stem(&self) -> String {
        if self.folder() {
            return self.loc.name.clone();
        }
        organize::stem_of(&self.raw, &self.extension)
    }

    fn names_under(&self, stem: &str) -> Vec<String> {
        if self.folder() {
            return vec![stem.to_string()];
        }
        organize::names_under(&self.raw, stem, &self.extension)
    }

    fn files(&self) -> Vec<String> {
        self.raw
            .iter()
            .map(|p| {
                p.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect()
    }

    /// Its files as index paths.
    fn indexed(&self) -> Vec<String> {
        std::iter::once(&self.loc.absolute_path)
            .chain(&self.loc.parts)
            .cloned()
            .collect()
    }

    fn canonical(&self) -> Option<String> {
        let info = self.loc.pkg.as_ref()?;
        if info.error.is_some() || !crate::collection::is_game_id(&info.title_id) {
            return None;
        }
        let title = if self.title.trim().is_empty() {
            &info.title
        } else {
            &self.title
        };
        let mut name = organize::clean_name(info, title);
        // Fit the longest file name, part suffix included, in RENAME_MAX_BYTES.
        let stem = self.stem();
        let suffix = self
            .files()
            .iter()
            .map(|f| f.len().saturating_sub(stem.len()))
            .max();
        let room = RENAME_MAX_BYTES.saturating_sub(suffix.unwrap_or(0));
        while name.len() > room {
            name.pop();
        }
        let name = name.trim_end_matches([' ', '.']).to_string();
        Some(name).filter(|n| !n.is_empty())
    }
}

/// Looks up the copy at `path` and checks it is unchanged since the scan. Blocking.
fn rename_target(
    lib: &crate::collection::Library,
    roots: &[String],
    path: &str,
) -> Result<RenameTarget, Refused> {
    let found = lib.games.values().find_map(|g| {
        g.locations
            .iter()
            .find(|l| l.absolute_path == path)
            .map(|l| (g, l))
    });
    let Some((g, l)) = found else {
        return Err(Refused::bad(format!(
            "not a copy in the collection: {path}"
        )));
    };
    let supported = matches!(l.kind.as_str(), "pkg" | "folder")
        || l.kind.starts_with("mount.")
        || l.parts.is_empty();
    if !supported {
        return Err(Refused::coded(
            "unsupported",
            format!(
                "{} is an archive in several volumes: rename its files yourself",
                l.name
            ),
            &l.name,
        ));
    }
    let files: Vec<String> = std::iter::once(&l.absolute_path)
        .chain(&l.parts)
        .cloned()
        .collect();
    if let Some(outside) = files.iter().find(|f| !strictly_under_a_root(f, roots)) {
        return Err(Refused::bad(format!(
            "{outside} is not inside a library folder"
        )));
    }
    // Renaming a folder must not move other copies or library folders.
    if let Some(why) = holds_more(lib, roots, l) {
        return Err(why);
    }
    let server = match remote_path::parse(&l.absolute_path) {
        Ok(at) => Some(
            place_of(&at.connection_id)
                .ok_or_else(|| {
                    Refused::bad(format!("{} is on a server that is no longer saved", l.name))
                })?
                .0,
        ),
        Err(_) => None,
    };
    let lead = raw_root(&l.absolute_path);
    let tree = tree_for(&lead).map_err(|e| Refused::of((Why::Offline, e), &l.name))?;
    let raw: Vec<PathBuf> = if l.kind == "pkg" {
        organize::split_siblings(tree.as_ref(), &lead)
    } else {
        vec![lead.clone()]
    };
    // The files on disk must match the index.
    let as_listed = raw.len() == l.parts.len() + 1
        && raw[1..]
            .iter()
            .zip(&l.parts)
            .all(|(now, was)| path_str(now) == path_str(&raw_root(was)));
    let there = raw
        .iter()
        .map(|p| tree.exists(p))
        .collect::<Result<Vec<bool>, _>>()
        .map_err(|e| Refused::of((Why::Offline, e.to_string()), &l.name))?
        .into_iter()
        .all(|b| b);
    if !as_listed || !there {
        return Err(Refused::of(
            (
                Why::Changed,
                format!("{} changed since the last scan; scan again", l.name),
            ),
            &l.name,
        ));
    }
    let extension = if l.kind == "folder" {
        String::new()
    } else {
        lead.extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .unwrap_or_default()
    };
    Ok(RenameTarget {
        loc: l.clone(),
        title: g.title.clone(),
        raw,
        extension,
        server,
        tree,
    })
}

/// Returns why `stem` is not a valid name, or `None`.
fn bad_name(stem: &str) -> Option<String> {
    if stem.is_empty() {
        return Some("the new name is empty".into());
    }
    if stem.starts_with('.') {
        return Some("a name that starts with a dot is hidden, and the Collection skips it".into());
    }
    if stem.chars().count() > RENAME_MAX_CHARS {
        return Some(format!(
            "the name is longer than {RENAME_MAX_CHARS} characters"
        ));
    }
    // Windows device names, with or without an extension.
    let device = stem.split('.').next().unwrap_or("").trim_end();
    let reserved = ["CON", "PRN", "AUX", "NUL"]
        .iter()
        .any(|r| device.eq_ignore_ascii_case(r))
        || (device.len() == 4
            && ["COM", "LPT"]
                .iter()
                .any(|r| device.get(..3).is_some_and(|d| d.eq_ignore_ascii_case(r)))
            && matches!(device.as_bytes()[3], b'1'..=b'9'));
    if reserved {
        return Some(format!("{device} is a name Windows keeps for a device"));
    }
    if organize::sanitize(stem) != stem {
        return Some(
            "a name can't hold < > : \" / \\ | ? * or a control character, more than one space \
             in a row, or end in a space or a dot"
                .into(),
        );
    }
    None
}

/// Whether the new names would merge the package with other files into one split set.
fn joins_other_files(t: &RenameTarget, new: &[String]) -> bool {
    if t.loc.kind != "pkg" {
        return false;
    }
    let Some(dir) = t.raw[0].parent() else {
        return false;
    };
    let old = t.files();
    let Some(listed) = t.tree.list(dir) else {
        return false;
    };
    let mut names: Vec<String> = listed
        .iter()
        .filter(|e| e.is_file && !e.name.starts_with('.') && !junk::is_junk_name(&e.name))
        .map(|e| e.name.clone())
        .filter(|n| !old.contains(n))
        .collect();
    names.extend(new.iter().cloned());
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    // A new name is still the file under its old one.
    let file = |n: &str| match new.iter().position(|x| x == n) {
        Some(i) => t.raw[i].clone(),
        None => dir.join(n),
    };
    let sets = split::split_sets(
        &refs,
        &mut |n| {
            if let Some(i) = new.iter().position(|x| x == n) {
                return i == 0;
            }
            t.tree
                .head(&dir.join(n))
                .is_some_and(|h| split::is_package_head(&h))
        },
        &|n| t.tree.meta(&file(n)).map_or(0, |m| m.size),
        &mut |n| t.tree.start(&file(n)),
    );
    let parts_now: Vec<&str> = sets
        .iter()
        .find(|s| s.lead == new[0])
        .map(|s| s.later().collect())
        .unwrap_or_default();
    let in_another = sets
        .iter()
        .filter(|s| s.lead != new[0])
        .any(|s| s.later().any(|p| new.iter().any(|x| x == p)) || new.contains(&s.lead));
    in_another || parts_now != new[1..].iter().map(String::as_str).collect::<Vec<_>>()
}

/// Whether two names match, ignoring case and Unicode normalization.
fn same_name(a: &str, b: &str) -> bool {
    use unicode_normalization::UnicodeNormalization;
    let fold = |s: &str| s.nfc().collect::<String>().to_lowercase();
    fold(a) == fold(b)
}

/// Renames without replacing, via a temporary name when only case or normalization changes.
fn rename_in_place(
    tree: &dyn Tree,
    from: &FsPath,
    to: &FsPath,
) -> Result<(), organize_fs::OpError> {
    let (a, b) = (path_str(from), path_str(to));
    if a != b && same_name(&a, &b) {
        let between = from.with_file_name(format!(".ps5upload-rename-{}", new_token()));
        tree.rename_new(from, &between)?;
        return tree.rename_new(&between, to).inspect_err(|_| {
            let _ = tree.rename_new(&between, from);
        });
    }
    tree.rename_new(from, to)
}

/// Renames every file of the copy, rolling back on failure.
fn rename_files(t: &RenameTarget, new: &[String]) -> Result<Vec<PathBuf>, Stopped> {
    let to: Vec<PathBuf> = t
        .raw
        .iter()
        .zip(new)
        .map(|(p, n)| p.with_file_name(n))
        .collect();
    for (i, (from, dest)) in t.raw.iter().zip(&to).enumerate() {
        let Err(e) = rename_in_place(t.tree.as_ref(), from, dest) else {
            continue;
        };
        let mut stuck = Vec::new();
        for (back_from, back_to) in to[..i].iter().zip(&t.raw[..i]).rev() {
            if rename_in_place(t.tree.as_ref(), back_from, back_to).is_err() {
                stuck.push(path_str(back_from));
            }
        }
        let why = match &e {
            organize_fs::OpError::Exists(_) => Why::Other,
            organize_fs::OpError::Lost(_) => Why::Offline,
            organize_fs::OpError::Other(_)
                if t.server.is_none() && remove::local_read_only(from) =>
            {
                Why::ReadOnly
            }
            organize_fs::OpError::Other(_) => Why::Other,
        };
        let mut msg = e.to_string();
        if !stuck.is_empty() {
            msg.push_str(&format!(
                "; these parts kept their new names and could not be put back: {}",
                stuck.join(", ")
            ));
        }
        return Err((why, msg));
    }
    Ok(to)
}

/// Index path of `name` in the folder of `was`.
fn beside(was: &str, name: &str) -> String {
    if remote_path::is_remote(was) {
        let dir = was.rsplit_once('/').map_or(was, |(d, _)| d);
        format!("{dir}/{}", remote_path::encode_segment(name))
    } else {
        FsPath::new(was)
            .with_file_name(name)
            .to_string_lossy()
            .into_owned()
    }
}

/// Checks and renames a copy. Blocking.
///
/// Returns the result and the copy's old index paths (`None` if nothing changed).
fn rename_checked(
    lib: &crate::collection::Library,
    roots: &[String],
    req: &RenameReq,
    uses: &InUse,
) -> Result<(Renamed, Option<Vec<String>>), Refused> {
    let stem = req.name.trim();
    if let Some(why) = bad_name(stem) {
        return Err(Refused::coded("bad_name", why, stem));
    }
    let t = rename_target(lib, roots, &req.path)?;
    let name = t.loc.name.clone();
    let new = t.names_under(stem);
    if new.iter().any(|n| n.len() > RENAME_MAX_BYTES) {
        return Err(Refused::coded(
            "bad_name",
            format!("the name is too long for a file name (at most {RENAME_MAX_BYTES} bytes)"),
            stem,
        ));
    }
    if new == t.files() {
        return Ok((
            Renamed {
                path: t.loc.absolute_path.clone(),
                name: new[0].clone(),
                files: new,
                parts: t.loc.parts.clone(),
                changed: false,
            },
            None,
        ));
    }
    let indexed = t.indexed();
    if uses.holds(&indexed) {
        return Err(Refused::of(in_use(&name), &name));
    }
    // Keep other jobs off the files until the rename is done.
    let _claims = indexed
        .iter()
        .map(|f| Claim::take_to_remove(FsPath::new(f)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|why| Refused::of((Why::InUse, why), &name))?;
    if t.server.is_none() && ps5_dump_forge_patch::journal_path(&t.raw[0]).exists() {
        return Err(Refused::coded(
            "in_use",
            format!(
                "{name} has an unfinished change of its own (an undo journal beside it): open \
                 it in Workshop, or change its name inside the package, to settle that first"
            ),
            &name,
        ));
    }
    for (from, n) in t.raw.iter().zip(&new) {
        let dest = from.with_file_name(n);
        let same = same_name(&path_str(from), &path_str(&dest));
        match t.tree.exists(&dest) {
            Ok(true) if !same => {
                return Err(Refused::coded(
                    "exists",
                    format!("{n} is already in that folder"),
                    &name,
                ))
            }
            Ok(_) => {}
            Err(e) => return Err(Refused::of((Why::Offline, e.to_string()), &name)),
        }
    }
    if joins_other_files(&t, &new) {
        return Err(Refused::coded(
            "joins_set",
            format!(
                "{} would be read together with other files in that folder as one split \
                 package: choose another name",
                new[0]
            ),
            &name,
        ));
    }
    rename_files(&t, &new).map_err(|why| Refused::of(why, &name))?;
    let new_abs = beside(&t.loc.absolute_path, &new[0]);
    let new_parts: Vec<String> = t
        .loc
        .parts
        .iter()
        .zip(&new[1..])
        .map(|(was, n)| beside(was, n))
        .collect();
    for (was, now) in indexed
        .iter()
        .zip(std::iter::once(&new_abs).chain(&new_parts))
    {
        crate::engine_log::record("info", format!("collection: renamed {was} to {now}"));
    }
    Ok((
        Renamed {
            path: new_abs,
            name: new[0].clone(),
            files: new,
            parts: new_parts,
            changed: true,
        },
        Some(indexed),
    ))
}

/// GET /api/collection/rename?path=…: a copy's name, extension and canonical name.
///
/// Errors: `changed`, `offline`, `holds_root`, `holds_others`, `unsupported`.
pub async fn get_rename(axum::extract::Query(q): axum::extract::Query<RenameQuery>) -> Response {
    let Some(lib) = library() else {
        return err(
            StatusCode::CONFLICT,
            "the collection has not been scanned yet",
        );
    };
    let roots = settings().roots;
    let looked = tokio::task::spawn_blocking(move || {
        let t = rename_target(&lib, &roots, &q.path)?;
        Ok::<_, Refused>(RenameInfo {
            path: t.loc.absolute_path.clone(),
            name: t.loc.name.clone(),
            stem: t.stem(),
            extension: t.extension.clone(),
            folder: t.folder(),
            files: t.files(),
            canonical: t.canonical(),
            server: t.server.clone(),
            max_chars: RENAME_MAX_CHARS,
        })
    })
    .await;
    match looked {
        Ok(Ok(info)) => ok(&info),
        Ok(Err(refused)) => refused.response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// POST /api/collection/rename `{path, name}`: renames a copy in place, keeping its extension.
///
/// A split package's parts are renamed with it. Nothing is ever replaced.
///
/// Errors: `exists`, `in_use`, `changed`, `joins_set`, `bad_name`.
pub async fn post_rename(uses: InUse, Json(req): Json<RenameReq>) -> Response {
    let Some(turn) = OrganizerTurn::take() else {
        return organizer_busy();
    };
    let Some(lib) = library() else {
        return err(
            StatusCode::CONFLICT,
            "the collection has not been scanned yet",
        );
    };
    let roots = settings().roots;
    let done = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        let (renamed, was) = rename_checked(&lib, &roots, &req, &uses)?;
        if let Some(was) = was {
            crate::collection_check_api::forget(&was);
            let parts = renamed.parts.clone();
            crate::collection_api::rename_copy(&was[0], &renamed.path, &parts);
            rescan();
        }
        Ok::<_, Refused>(renamed)
    })
    .await;
    match done {
        Ok(Ok(r)) => ok(&r),
        Ok(Err(refused)) => refused.response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

// ─── Organizer ─────────────────────────────────────────────────────────

/// What a preview planned, for the apply that quotes its token.
struct PendingPlan {
    made: Instant,
    /// Each move (container, from), and how its file stood when it was planned.
    moves: HashMap<(String, String), (organize::Move, Option<Meta>)>,
    /// Per container: the moves whose kind was inferred, for the report beside the undo log.
    unsure: HashMap<String, Vec<organize::Move>>,
}

fn pending_plans() -> &'static Mutex<HashMap<String, PendingPlan>> {
    static P: OnceLock<Mutex<HashMap<String, PendingPlan>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The organizer does one thing at a time per engine: a plan walks whole folders and a run renames
/// in them, so a second click must not start another walk or rename under the first. Held by
/// whoever is working, and released when dropped (a panic included).
struct OrganizerTurn;

static ORGANIZER_BUSY: AtomicBool = AtomicBool::new(false);

impl OrganizerTurn {
    fn take() -> Option<Self> {
        (!ORGANIZER_BUSY.swap(true, Ordering::SeqCst)).then_some(Self)
    }
}

impl Drop for OrganizerTurn {
    fn drop(&mut self) {
        ORGANIZER_BUSY.store(false, Ordering::SeqCst);
    }
}

fn organizer_busy() -> Response {
    err_coded(
        StatusCode::CONFLICT,
        "busy",
        "the organizer is working on something else; try again in a moment",
    )
}

/// Every collection root, on this computer or on a saved server: (the root as the organizer's
/// trees take it, the root as the settings and the index name it).
fn roots() -> Vec<(PathBuf, String)> {
    settings()
        .roots
        .iter()
        .filter(|r| !r.trim().is_empty())
        .map(|r| (raw_root(r), r.clone()))
        .collect()
}

fn path_str(p: &FsPath) -> String {
    path_string(p)
}

/// The saved connection a path is on, if it is on one.
fn connection_of(p: &FsPath) -> Option<String> {
    split_raw(&path_str(p)).map(|(id, _)| id)
}

/// The saved connection with id `id`, as saved now.
fn saved(id: &str) -> Option<crate::remote::store::Connection> {
    crate::remote::pool::global()
        .ok()
        .and_then(|r| r.store.get(id))
        .map(|(c, _)| c)
}

/// The saved server's name for a `remote://` path ("" on this computer).
fn server_name(p: &FsPath) -> String {
    let Some(id) = connection_of(p) else {
        return String::new();
    };
    saved(&id).map(|c| c.name).unwrap_or(id)
}

/// How a folder is shown: its path here, or "Server: /path" on a saved server.
fn label(p: &FsPath) -> String {
    let s = path_str(p);
    match split_raw(&s) {
        Some((_, path)) => format!("{}: {path}", server_name(p)),
        None => s,
    }
}

/// Where a server folder is, for the undo log: which server, and the folder on it.
fn origin_of(p: &FsPath) -> Option<organize::Origin> {
    let (id, path) = split_raw(&path_str(p))?;
    let c = saved(&id)?;
    Some(organize::Origin {
        protocol: format!("{:?}", c.protocol).to_ascii_lowercase(),
        host: c.host.trim().to_ascii_lowercase(),
        port: c.port,
        share: c.share.trim_matches(['/', '\\']).to_ascii_lowercase(),
        path,
    })
}

/// One [`Tree`] per place (this computer, or each server) for one request, so a server's
/// folders are listed once however many containers share it.
#[derive(Default)]
struct Trees(HashMap<String, Result<Box<dyn Tree>, String>>);

impl Trees {
    fn get(&mut self, p: &FsPath) -> Result<&dyn Tree, String> {
        let k = connection_of(p).unwrap_or_default();
        self.0
            .entry(k)
            .or_insert_with(|| tree_for(p))
            .as_ref()
            .map(|t| t.as_ref())
            .map_err(Clone::clone)
    }
}

/// The configured roots are independent organization boundaries. Discover current contents
/// when planning instead of filtering roots through a possibly stale, package-only index.
fn all_containers(trees: &mut Trees) -> (Vec<PathBuf>, Vec<String>) {
    let mut out = Vec::new();
    let mut problems = Vec::new();
    for (root, _) in roots() {
        if out.contains(&root) {
            continue;
        }
        match trees.get(&root) {
            Ok(tree) if tree.list(&root).is_some() => out.push(root),
            Ok(tree) => problems.push(format!(
                "{}: {}",
                label(&root),
                tree.trouble()
                    .unwrap_or_else(|| "directory could not be listed".into())
            )),
            Err(e) => problems.push(format!("{}: {e}", label(&root))),
        }
    }
    out.sort();
    (out, problems)
}

fn organize_dir() -> Option<PathBuf> {
    store::dir().map(|d| d.join("organize"))
}

#[derive(Debug, Clone, Serialize)]
pub struct PlanResponse {
    pub token: String,
    pub containers: Vec<String>,
    /// How to show each container: its path, or "Server: /path" on a saved server.
    pub labels: std::collections::BTreeMap<String, String>,
    pub moves: Vec<organize::Move>,
    pub skipped: Vec<organize::Skipped>,
    pub unsure_count: usize,
    pub total_bytes: u64,
}

/// The plan being made, or the last one: `POST .../plan/start` starts it (or joins it),
/// `GET .../plan/status` follows it, `POST .../plan/cancel` stops it.
#[derive(Debug, Clone, Default, Serialize)]
pub struct PlanStatus {
    pub running: bool,
    /// `finding` (walking the folders) or `reading` (reading the packages the index does not
    /// know), while running.
    pub phase: String,
    /// Items looked at, of how many found so far.
    pub done: u64,
    pub total: u64,
    /// What it is looking at.
    pub current: String,
    pub cancelled: bool,
    pub error: Option<String>,
    /// The plan, once made.
    pub plan: Option<PlanResponse>,
    pub started_ms: u64,
    pub finished_ms: u64,
}

struct PlanJob {
    status: Mutex<PlanStatus>,
    watch: Mutex<Arc<organize::PlanWatch>>,
}

fn plan_job() -> &'static PlanJob {
    static J: OnceLock<PlanJob> = OnceLock::new();
    J.get_or_init(|| PlanJob {
        status: Mutex::new(PlanStatus::default()),
        watch: Mutex::new(Arc::default()),
    })
}

fn plan_status() -> PlanStatus {
    let job = plan_job();
    let mut st = job.status.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if st.running {
        let watch = job.watch.lock().unwrap_or_else(|e| e.into_inner());
        st.done = watch.done.load(Ordering::Relaxed);
        st.total = watch.total.load(Ordering::Relaxed);
        st.phase = if watch.reading.load(Ordering::Relaxed) {
            "reading"
        } else {
            "finding"
        }
        .into();
        st.current = watch.current();
    }
    st
}

/// What the organizer would do. Touches nothing. Blocking: it lists every package folder, perhaps
/// over the network, and reads each package the index does not know.
fn make_plan(watch: &organize::PlanWatch) -> Result<(PlanResponse, PendingPlan), String> {
    let mut trees = Trees::default();
    let (containers, problems) = all_containers(&mut trees);
    if containers.is_empty() {
        return Err(if problems.is_empty() {
            "no collection root could be read".to_string()
        } else {
            format!("no collection root could be read: {}", problems.join("; "))
        });
    }
    let lib = library();
    let roots = roots();
    let mut resp = PlanResponse {
        token: new_token(),
        containers: containers.iter().map(|c| path_str(c)).collect(),
        labels: containers.iter().map(|c| (path_str(c), label(c))).collect(),
        moves: Vec::new(),
        skipped: problems
            .into_iter()
            .map(|detail| organize::Skipped {
                container: String::new(),
                path: String::new(),
                reason: organize::SKIP_UNREADABLE.into(),
                detail,
            })
            .collect(),
        unsure_count: 0,
        total_bytes: 0,
    };
    let mut pending = PendingPlan {
        made: Instant::now(),
        moves: HashMap::new(),
        unsure: HashMap::new(),
    };
    for c in &containers {
        let Ok(tree) = trees.get(c) else {
            continue;
        };
        let plan = organize::plan_watched(tree, c, lib.as_deref(), &roots, watch);
        resp.unsure_count += plan.unsure.len();
        pending.unsure.insert(path_str(c), plan.unsure);
        for m in &plan.moves {
            pending.moves.insert(
                (m.container.clone(), m.from.clone()),
                (m.clone(), tree.meta(&c.join(&m.from))),
            );
        }
        resp.moves.extend(plan.moves);
        resp.skipped.extend(plan.skipped);
    }
    resp.total_bytes = resp.moves.iter().map(|m| m.size).sum();
    Ok((resp, pending))
}

/// Starts a plan, or joins the one running. `false`: the organizer is busy applying or undoing.
fn start_plan() -> bool {
    let job = plan_job();
    if job.status.lock().unwrap_or_else(|e| e.into_inner()).running {
        return true;
    }
    let Some(turn) = OrganizerTurn::take() else {
        return false;
    };
    let watch = Arc::new(organize::PlanWatch::for_preview());
    *job.watch.lock().unwrap_or_else(|e| e.into_inner()) = Arc::clone(&watch);
    *job.status.lock().unwrap_or_else(|e| e.into_inner()) = PlanStatus {
        running: true,
        phase: "finding".into(),
        started_ms: now_ms(),
        ..PlanStatus::default()
    };
    // Off the async workers, for as long as the folders take.
    tokio::task::spawn_blocking(move || {
        let _turn = turn;
        let made = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| make_plan(&watch)))
            .unwrap_or_else(|p| {
                Err(format!(
                    "the preview stopped unexpectedly: {}",
                    crate::panic_text(&*p)
                ))
            });
        let mut st = PlanStatus {
            finished_ms: now_ms(),
            done: watch.done.load(Ordering::Relaxed),
            total: watch.total.load(Ordering::Relaxed),
            ..PlanStatus::default()
        };
        st.started_ms = plan_job()
            .status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .started_ms;
        if watch.cancel.load(Ordering::Relaxed) {
            st.cancelled = true;
        } else {
            match made {
                Ok((resp, pending)) => {
                    let mut p = pending_plans().lock().unwrap_or_else(|e| e.into_inner());
                    p.retain(|_, v| v.made.elapsed() < TOKEN_TTL);
                    p.insert(resp.token.clone(), pending);
                    st.plan = Some(resp);
                }
                Err(e) => st.error = Some(e),
            }
        }
        *plan_job().status.lock().unwrap_or_else(|e| e.into_inner()) = st;
    });
    true
}

/// POST /api/collection/organize/plan/start: starts a plan in the background, or joins the one
/// running (a second click must not walk the same folders again).
pub async fn post_organize_plan_start() -> Response {
    if !start_plan() {
        return organizer_busy();
    }
    ok(&plan_status())
}

/// GET /api/collection/organize/plan/status
pub async fn get_organize_plan_status() -> Response {
    ok(&plan_status())
}

/// POST /api/collection/organize/plan/cancel
pub async fn post_organize_plan_cancel() -> Response {
    plan_job()
        .watch
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .cancel
        .store(true, Ordering::Relaxed);
    ok(&plan_status())
}

/// POST /api/collection/organize/plan: the plan, in one call, for a caller that does not want to
/// follow it: starts or joins it, and answers when it is made.
pub async fn post_organize_plan() -> Response {
    if !start_plan() {
        return organizer_busy();
    }
    loop {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let st = plan_status();
        if st.running {
            continue;
        }
        return match (st.plan, st.error, st.cancelled) {
            (Some(plan), _, _) => ok(&plan),
            (_, _, true) => err_coded(
                StatusCode::CONFLICT,
                "cancelled",
                "the preview was cancelled",
            ),
            (_, e, _) => err(
                StatusCode::BAD_REQUEST,
                e.unwrap_or_else(|| "the preview did not finish".into()),
            ),
        };
    }
}

#[derive(Debug, Deserialize)]
pub struct ChosenMove {
    pub container: String,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Deserialize)]
pub struct OrganizeApplyReq {
    pub token: String,
    /// The moves the user kept ticked in the preview.
    pub moves: Vec<ChosenMove>,
}

#[derive(Debug, Default, Serialize)]
pub struct OrganizeApplyResult {
    pub moved: Vec<organize::Move>,
    pub failed: Vec<organize::FailedMove>,
    /// Moves dropped because the package changed since the preview.
    pub dropped: Vec<String>,
    pub kept_dirs: Vec<String>,
    pub logs: Vec<String>,
    /// Folders whose moves were made but whose undo log could not be written whole afterwards
    /// (each as "folder: why"). What `moved` lists did move; Undo may not put all of it back.
    /// Empty when every log was saved.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub undo_incomplete: Vec<String>,
}

impl OrganizeApplyResult {
    /// Adds what one folder's run did (`at` is the folder as shown, `log_name` its undo log).
    /// A run whose log could not be saved afterwards still moved what it moved: that is
    /// reported as moved, with the folder listed in `undo_incomplete`.
    fn record(&mut self, log: organize::UndoLog, at: &str, log_name: String) {
        if let Some(why) = &log.unsaved {
            self.undo_incomplete.push(format!("{at}: {why}"));
        }
        self.moved.extend(log.completed);
        self.failed.extend(log.failed);
        // Where each is: one name ("old") could be in several containers.
        self.kept_dirs
            .extend(log.kept_dirs.iter().map(|d| format!("{at}/{d}")));
        self.logs.push(log_name);
    }
}

/// `dir/stem`, or `dir/stem_2`, `_3`, ... when a log by that name exists: two folders with
/// the same name organized in the same second must not share an undo log.
fn unique_log_base(dir: &FsPath, stem: &str) -> PathBuf {
    let mut n = 1;
    loop {
        let name = if n == 1 {
            stem.to_string()
        } else {
            format!("{stem}_{n}")
        };
        if !dir.join(format!("{name}.json")).exists() {
            return dir.join(name);
        }
        n += 1;
    }
}

fn slug(container: &FsPath) -> String {
    let base = container
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let s: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '-'
            }
        })
        .collect();
    let s = s.trim_matches('-').to_string();
    if s.is_empty() {
        "packages".into()
    } else {
        s
    }
}

fn write_unsure_report(path: &FsPath, unsure: &[organize::Move]) {
    let mut lines = vec![
        "Packages whose content kind was inferred rather than read.".to_string(),
        "Each entry shows the chosen kind and the evidence behind it.".to_string(),
        String::new(),
    ];
    for m in unsure {
        lines.push(m.from.clone());
        lines.push(format!("    guessed : {}", m.kind.to_uppercase()));
        lines.push(format!(
            "    title   : {} [{}] v{}",
            if m.title.is_empty() {
                "(unknown)"
            } else {
                &m.title
            },
            m.title_id,
            if m.version.is_empty() {
                "?"
            } else {
                &m.version
            }
        ));
        lines.push(format!("    evidence: {}", m.reason));
        lines.push(String::new());
    }
    if unsure.is_empty() {
        lines.push("None: every package's kind was read directly.".into());
    }
    let _ = std::fs::write(path, lines.join("\n"));
}

/// The chosen moves of one container that its preview planned and that still stand as planned:
/// nothing else runs. The parts of a split set go together or not at all, so a set with a part
/// not chosen, or changed since the preview, is left alone whole. Also what was left out.
fn pick_moves(
    container: &str,
    chosen: Vec<ChosenMove>,
    pending: &PendingPlan,
    now: &dyn Fn(&str) -> Option<Meta>,
) -> (Vec<organize::Move>, Vec<String>) {
    let mut dropped = Vec::new();
    let mut picked: Vec<organize::Move> = Vec::new();
    for want in chosen {
        let planned = pending
            .moves
            .get(&(container.to_string(), want.from.clone()))
            .filter(|(m, stood)| m.to == want.to && now(&m.from) == *stood && stood.is_some());
        match planned {
            Some((m, _)) => picked.push(m.clone()),
            None => dropped.push(want.from),
        }
    }
    // Sets: every part the plan holds must have made it through.
    let whole = |set: &str, picked: &[organize::Move]| {
        let planned = pending
            .moves
            .iter()
            .filter(|((c, _), (m, _))| c == container && m.set == set)
            .count();
        planned == picked.iter().filter(|m| m.set == set).count()
    };
    let broken: std::collections::HashSet<String> = picked
        .iter()
        .filter(|m| !m.set.is_empty() && !whole(&m.set, &picked))
        .map(|m| m.set.clone())
        .collect();
    picked.retain(|m| {
        let keep = !broken.contains(&m.set);
        if !keep {
            dropped.push(m.from.clone());
        }
        keep
    });
    (picked, dropped)
}

/// POST /api/collection/organize/apply: runs the chosen moves of a preview. It does not plan
/// again: the preview already read every package, and over a network that took minutes. A move
/// runs only if its file is as the preview saw it and its new name is still free.
///
/// Answers `{moved, failed, dropped, kept_dirs, logs, undo_incomplete?}`. `moved` is what moved,
/// whatever happened afterwards: when a folder's undo log could not be saved once its moves were
/// made, the folder is listed in `undo_incomplete` (as "folder: why") and Undo may not put all of
/// it back. `dropped` are moves that were left alone.
pub async fn post_organize_apply(Json(req): Json<OrganizeApplyReq>) -> Response {
    let Some(turn) = OrganizerTurn::take() else {
        return organizer_busy();
    };
    let pending = pending_plans()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&req.token)
        .filter(|p| p.made.elapsed() < TOKEN_TTL);
    let Some(pending) = pending else {
        return err(
            StatusCode::BAD_REQUEST,
            "this preview has expired; preview again",
        );
    };
    let Some(log_dir) = organize_dir() else {
        return err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no data folder for the undo log",
        );
    };
    // Off the async workers: it renames, perhaps over the network.
    let result = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        let mut trees = Trees::default();
        let (containers, _) = all_containers(&mut trees);
        let mut out = OrganizeApplyResult::default();
        let mut wanted: HashMap<String, Vec<ChosenMove>> = HashMap::new();
        for m in req.moves {
            wanted.entry(m.container.clone()).or_default().push(m);
        }
        for (container, chosen) in wanted {
            let c = PathBuf::from(&container);
            // Only folders the collection itself would organize.
            if !containers.contains(&c) {
                out.dropped.extend(chosen.into_iter().map(|m| m.from));
                continue;
            }
            let tree = match trees.get(&c) {
                Ok(t) => t,
                Err(e) => {
                    out.dropped.push(format!("{}: {e}", label(&c)));
                    continue;
                }
            };
            let (picked, dropped) = pick_moves(&container, chosen, &pending, &|from: &str| {
                tree.meta(&c.join(from))
            });
            out.dropped.extend(dropped);
            if picked.is_empty() {
                continue;
            }
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = std::fs::create_dir_all(&log_dir);
            let base = unique_log_base(&log_dir, &format!("organize_{stamp}_{}", slug(&c)));
            let log_path = base.with_file_name(format!(
                "{}.json",
                base.file_name().unwrap_or_default().to_string_lossy()
            ));
            write_unsure_report(
                &base.with_file_name(format!(
                    "{}_unsure.txt",
                    base.file_name().unwrap_or_default().to_string_lossy()
                )),
                pending.unsure.get(&container).map_or(&[], Vec::as_slice),
            );
            match organize::apply(tree, &c, picked, &log_path, &server_name(&c), origin_of(&c)) {
                Ok(log) => {
                    crate::engine_log::record(
                        "info",
                        format!(
                            "collection: organized {}: {} moved, {} failed (undo log {})",
                            container,
                            log.completed.len(),
                            log.failed.len(),
                            log_path.display()
                        ),
                    );
                    if let Some(why) = &log.unsaved {
                        crate::engine_log::record(
                            "warn",
                            format!(
                                "collection: the undo log of that run could not be saved \
                                 afterwards ({why}): Undo may not put everything back"
                            ),
                        );
                    }
                    let name = log_path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned();
                    out.record(log, &label(&c), name);
                }
                // The log is written before the first move: nothing in this folder moved.
                Err(e) => out.dropped.push(format!(
                    "{container}: the undo log could not be written ({e})"
                )),
            }
        }
        out
    })
    .await;
    let result = match result {
        Ok(result) => result,
        // The run stopped part way without saying what it did: files may have moved, so the
        // Collection is read again and the answer is not "nothing happened".
        Err(e) => {
            rescan();
            return err(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!(
                    "the organizer stopped unexpectedly ({e}); some items may have moved. \
                     Check Earlier runs for an Undo"
                ),
            );
        }
    };
    if !result.moved.is_empty() {
        rescan();
    }
    ok(&result)
}

#[derive(Debug, Serialize)]
pub struct RunSummary {
    pub id: String,
    pub container_root: String,
    /// How to show the folder: its path, or "Server: /path" on a saved server.
    pub label: String,
    pub created_at: String,
    pub moved: usize,
    pub failed: usize,
    pub reverted_at: Option<String>,
    /// Its log could not be read (cut short by a power cut, say): a run happened, and what it
    /// moved cannot be undone from here.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unreadable: bool,
}

/// GET /api/collection/organize/runs: past organizer runs, newest first, for Undo.
pub async fn get_organize_runs() -> Response {
    let Some(dir) = organize_dir() else {
        return ok(&Vec::<RunSummary>::new());
    };
    let runs = tokio::task::spawn_blocking(move || read_runs(&dir))
        .await
        .unwrap_or_default();
    ok(&runs)
}

/// A log that does not read as a log still names a run: it is listed as such, not left out.
fn unreadable_run(name: String, path: &FsPath) -> RunSummary {
    let at = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs() as i64);
    RunSummary {
        id: name,
        container_root: String::new(),
        label: String::new(),
        created_at: crate::collection::iso_utc(at),
        moved: 0,
        failed: 0,
        reverted_at: None,
        unreadable: true,
    }
}

fn read_runs(dir: &FsPath) -> Vec<RunSummary> {
    let mut runs: Vec<RunSummary> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.starts_with("organize_") || !name.ends_with(".json") {
                return None;
            }
            let log: organize::UndoLog = match std::fs::read(e.path())
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
            {
                Some(log) => log,
                None => return Some(unreadable_run(name, &e.path())),
            };
            let root = FsPath::new(&log.container_root);
            let shown = match (
                connection_of(root),
                crate::remote::path::parse(&log.container_root),
            ) {
                (Some(id), Ok(r)) => {
                    // The server's name now; the one it had then, should it since be gone.
                    let name = crate::remote::pool::global()
                        .ok()
                        .and_then(|g| g.store.get(&id))
                        .map(|(c, _)| c.name)
                        .unwrap_or_else(|| {
                            if log.server.is_empty() {
                                id.clone()
                            } else {
                                log.server.clone()
                            }
                        });
                    format!("{name}: {}", r.path)
                }
                _ => log.container_root.clone(),
            };
            Some(RunSummary {
                id: name,
                label: shown,
                container_root: log.container_root,
                created_at: log.created_at,
                moved: log.completed.len(),
                failed: log.failed.len(),
                reverted_at: log.reverted_at,
                unreadable: false,
            })
        })
        .collect();
    runs.sort_by(|a, b| b.id.cmp(&a.id));
    runs
}

/// Whether a run's folder is still where the run was made: the saved connection it names must
/// still point at the same server. An older log, from before that was recorded, is undone on
/// the connection with the same id (Undo itself checks the folder is there), with a note.
fn same_place(log_path: &FsPath) -> Result<Option<String>, String> {
    let bytes = std::fs::read(log_path).map_err(|e| e.to_string())?;
    let log: organize::UndoLog = serde_json::from_slice(&bytes)
        .map_err(|_| "this run's undo log could not be read; nothing was changed".to_string())?;
    let root = FsPath::new(&log.container_root);
    let Some((id, _)) = split_raw(&log.container_root) else {
        return Ok(None);
    };
    let Some(now) = origin_of(root) else {
        return Err(format!(
            "the saved connection this run was made on ({id}) is gone"
        ));
    };
    match &log.origin {
        Some(then) if then.same_server(&now) => Ok(None),
        Some(then) => Err(format!(
            "the saved connection now points to another server ({} {}:{} instead of {} {}:{}); \
             undo refused so nothing is renamed there",
            now.protocol, now.host, now.port, then.protocol, then.host, then.port
        )),
        None => Ok(Some(format!(
            "This run was logged before ps5upload recorded which server it was on: it was undone \
             on the saved connection \"{}\" as it is set up now.",
            server_name(root)
        ))),
    }
}

#[derive(Debug, Deserialize)]
pub struct RevertReq {
    pub id: String,
}

/// POST /api/collection/organize/revert: undoes one run from its log. Answers
/// `{reverted, problems, note?}`: `reverted` is what went back, also when the run could not be
/// marked as undone afterwards (`note` then says so).
pub async fn post_organize_revert(Json(req): Json<RevertReq>) -> Response {
    // A log name only: never a path.
    if req.id.contains(['/', '\\'])
        || !req.id.starts_with("organize_")
        || !req.id.ends_with(".json")
    {
        return err(StatusCode::BAD_REQUEST, "not an organizer run");
    }
    let Some(path) = organize_dir().map(|d| d.join(&req.id)) else {
        return err(StatusCode::NOT_FOUND, "no such run");
    };
    let Some(turn) = OrganizerTurn::take() else {
        return organizer_busy();
    };
    let res = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        let note = same_place(&path).map_err(std::io::Error::other)?;
        organize::revert(&path, &tree_for).map(|mut r| {
            // Both can be true: where it was undone, and that the log could not be marked.
            r.note = match (note, r.note.take()) {
                (Some(a), Some(b)) => Some(format!("{a} {b}")),
                (a, b) => a.or(b),
            };
            r
        })
    })
    .await
    .map_err(|e| std::io::Error::other(e.to_string()))
    .and_then(|r| r);
    match res {
        Ok(r) => {
            crate::engine_log::record(
                "info",
                format!(
                    "collection: undid organizer run {}: {} restored, {} problems",
                    req.id,
                    r.reverted.len(),
                    r.problems.len()
                ),
            );
            if !r.reverted.is_empty() {
                rescan();
            }
            ok(&r)
        }
        Err(e) => err(StatusCode::CONFLICT, e.to_string()),
    }
}

// ─── Finder's junk files ───────────────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize)]
pub struct JunkStatus {
    pub running: bool,
    pub cancelled: bool,
    pub checked: u64,
    pub found: usize,
    pub sidecars: usize,
    /// Space the files take on disk.
    pub allocated: u64,
    /// Token for the clean-up of what this scan found; present once it finished.
    pub token: Option<String>,
    /// Up to 200 of the files found, for the preview.
    pub sample: Vec<junk::JunkFile>,
    pub finished_ms: u64,
}

struct JunkState {
    status: Mutex<JunkStatus>,
    files: Mutex<Vec<PathBuf>>,
    cancel: AtomicBool,
    checked: AtomicU64,
}

fn junk_state() -> &'static Arc<JunkState> {
    static S: OnceLock<Arc<JunkState>> = OnceLock::new();
    S.get_or_init(|| {
        Arc::new(JunkState {
            status: Mutex::new(JunkStatus::default()),
            files: Mutex::new(Vec::new()),
            cancel: AtomicBool::new(false),
            checked: AtomicU64::new(0),
        })
    })
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// POST /api/collection/junk/scan: looks for Finder's files under every root, in the background.
pub async fn post_junk_scan() -> Response {
    // Finder's files on a server are the server's business: only this computer's folders.
    let roots: Vec<PathBuf> = settings()
        .roots
        .iter()
        .filter(|r| !crate::remote::path::is_remote(r))
        .map(PathBuf::from)
        .collect();
    if roots.is_empty() {
        return err(
            StatusCode::BAD_REQUEST,
            "add a folder to the Collection first",
        );
    }
    let s = junk_state().clone();
    {
        let mut st = s.status.lock().unwrap_or_else(|e| e.into_inner());
        if st.running {
            return ok(&*st);
        }
        *st = JunkStatus {
            running: true,
            ..JunkStatus::default()
        };
    }
    s.cancel.store(false, Ordering::Relaxed);
    s.checked.store(0, Ordering::Relaxed);
    std::thread::spawn(move || {
        let mut all = junk::JunkReport::default();
        for root in &roots {
            let r = junk::find(root, &|| s.cancel.load(Ordering::Relaxed));
            all.checked += r.checked;
            s.checked.fetch_add(r.checked, Ordering::Relaxed);
            all.allocated += r.allocated;
            all.files.extend(r.files);
            if r.cancelled {
                all.cancelled = true;
                break;
            }
        }
        let mut st = s.status.lock().unwrap_or_else(|e| e.into_inner());
        st.running = false;
        st.cancelled = all.cancelled;
        st.checked = all.checked;
        st.found = all.files.len();
        st.sidecars = all.files.iter().filter(|f| f.sidecar).count();
        st.allocated = all.allocated;
        st.finished_ms = now_ms();
        st.sample = all.files.iter().take(200).cloned().collect();
        st.token = (!all.cancelled && !all.files.is_empty()).then(new_token);
        *s.files.lock().unwrap_or_else(|e| e.into_inner()) = all
            .files
            .into_iter()
            .map(|f| PathBuf::from(f.path))
            .collect();
    });
    ok(&*junk_state()
        .status
        .lock()
        .unwrap_or_else(|e| e.into_inner()))
}

/// GET /api/collection/junk: the scan's progress, then what it found.
pub async fn get_junk() -> Response {
    let s = junk_state();
    let mut st = s.status.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if st.running {
        st.checked = s.checked.load(Ordering::Relaxed);
    }
    ok(&st)
}

pub async fn post_junk_cancel() -> Response {
    junk_state().cancel.store(true, Ordering::Relaxed);
    get_junk().await
}

/// POST /api/collection/junk/clean: removes what the finished scan found.
pub async fn post_junk_clean(Json(req): Json<TokenReq>) -> Response {
    let s = junk_state().clone();
    {
        let mut st = s.status.lock().unwrap_or_else(|e| e.into_inner());
        if st.running || st.token.as_deref() != Some(req.token.as_str()) {
            return err(StatusCode::BAD_REQUEST, "scan for junk files again first");
        }
        st.token = None;
    }
    let files = std::mem::take(&mut *s.files.lock().unwrap_or_else(|e| e.into_inner()));
    let out = tokio::task::spawn_blocking(move || junk::remove(&files))
        .await
        .unwrap_or_default();
    crate::engine_log::record(
        "info",
        format!(
            "collection: junk clean-up removed {} file(s), {} bytes on disk; {} failed",
            out.removed,
            out.freed,
            out.failed.len()
        ),
    );
    {
        let mut st = s.status.lock().unwrap_or_else(|e| e.into_inner());
        *st = JunkStatus::default();
    }
    ok(&out)
}

// ─── macOS: Finder's network/USB .DS_Store, and Spotlight on the library's drive ─────────

#[derive(Debug, Serialize)]
pub struct MacSettings {
    /// This engine runs on a Mac, so these can be read and changed.
    pub available: bool,
    /// Finder writes no `.DS_Store` on network shares / USB drives.
    pub finder_network_off: bool,
    pub finder_usb_off: bool,
    pub volumes: Vec<SpotlightVolume>,
}

#[derive(Debug, Serialize)]
pub struct SpotlightVolume {
    pub volume: String,
    /// `on`, `off` or `unknown`, as `mdutil -s` reports it.
    pub indexing: String,
    /// An old index (`.Spotlight-V100`) is on the drive.
    pub has_index: bool,
}

/// The drive a path is on, when it is not the startup disk (Spotlight is offered only there:
/// turning it off for the startup disk would affect the whole Mac).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn external_volume(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/Volumes/")?;
    let name = rest.split('/').next().filter(|n| !n.is_empty())?;
    Some(format!("/Volumes/{name}"))
}

#[cfg(target_os = "macos")]
fn defaults_bool(key: &str) -> bool {
    std::process::Command::new("/usr/bin/defaults")
        .args(["read", "com.apple.desktopservices", key])
        .output()
        .ok()
        .is_some_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "1")
}

#[cfg(target_os = "macos")]
fn spotlight(volume: &str) -> SpotlightVolume {
    let out = std::process::Command::new("/usr/bin/mdutil")
        .args(["-s", volume])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase())
        .unwrap_or_default();
    let indexing = if out.contains("indexing enabled") {
        "on"
    } else if out.contains("indexing disabled") || out.contains("indexing and searching disabled") {
        "off"
    } else {
        "unknown"
    };
    SpotlightVolume {
        volume: volume.into(),
        indexing: indexing.into(),
        has_index: FsPath::new(volume).join(".Spotlight-V100").exists(),
    }
}

fn library_volumes() -> Vec<String> {
    let mut v: Vec<String> = settings()
        .roots
        .iter()
        .filter_map(|r| external_volume(r))
        .collect();
    v.sort();
    v.dedup();
    v
}

/// GET /api/collection/macos
pub async fn get_macos() -> Response {
    #[cfg(target_os = "macos")]
    {
        let volumes = tokio::task::spawn_blocking(|| {
            library_volumes().iter().map(|v| spotlight(v)).collect()
        })
        .await
        .unwrap_or_default();
        ok(&MacSettings {
            available: true,
            finder_network_off: defaults_bool("DSDontWriteNetworkStores"),
            finder_usb_off: defaults_bool("DSDontWriteUSBStores"),
            volumes,
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = library_volumes;
        ok(&MacSettings {
            available: false,
            finder_network_off: false,
            finder_usb_off: false,
            volumes: Vec::new(),
        })
    }
}

#[derive(Debug, Deserialize)]
pub struct FinderReq {
    /// Stop Finder writing `.DS_Store` on network shares and USB drives (true), or let it again.
    pub off: bool,
}

/// PUT /api/collection/macos/finder: Finder's own setting for this Mac user. Takes effect for
/// folders Finder opens after it restarts (log out and in, or relaunch Finder).
pub async fn put_macos_finder(Json(req): Json<FinderReq>) -> Response {
    #[cfg(target_os = "macos")]
    {
        let v = if req.off { "true" } else { "false" };
        for key in ["DSDontWriteNetworkStores", "DSDontWriteUSBStores"] {
            let st = std::process::Command::new("/usr/bin/defaults")
                .args(["write", "com.apple.desktopservices", key, "-bool", v])
                .status();
            if !st.is_ok_and(|s| s.success()) {
                return err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("could not set {key}"),
                );
            }
        }
        get_macos().await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = req.off;
        err(StatusCode::BAD_REQUEST, "only on a Mac")
    }
}

#[derive(Debug, Deserialize)]
pub struct SpotlightReq {
    pub volume: String,
    /// `off`: stop indexing the drive and remove its index. `remove_index`: remove the old index.
    pub action: String,
}

/// POST /api/collection/macos/spotlight: needs an administrator, so macOS asks for the
/// password itself (the engine never sees it).
pub async fn post_macos_spotlight(Json(req): Json<SpotlightReq>) -> Response {
    #[cfg(target_os = "macos")]
    {
        // Only a drive the collection is on.
        if !library_volumes().contains(&req.volume) {
            return err(StatusCode::BAD_REQUEST, "not a drive the collection is on");
        }
        let quoted = format!("'{}'", req.volume.replace('\'', "'\\''"));
        let (command, prompt) = match req.action.as_str() {
            "off" => (
                format!("/usr/bin/mdutil -i off {quoted} && /usr/bin/mdutil -X {quoted}"),
                format!("ps5upload wants to turn off Spotlight for {}.", req.volume),
            ),
            "remove_index" => (
                format!("/usr/bin/mdutil -X {quoted}"),
                format!(
                    "ps5upload wants to remove the old Spotlight index from {}.",
                    req.volume
                ),
            ),
            _ => return err(StatusCode::BAD_REQUEST, "unknown action"),
        };
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!(
            "do shell script \"{}\" with prompt \"{}\" with administrator privileges",
            esc(&command),
            esc(&prompt)
        );
        let out = tokio::task::spawn_blocking(move || {
            std::process::Command::new("/usr/bin/osascript")
                .args(["-e", &script])
                .output()
        })
        .await;
        match out {
            Ok(Ok(o)) if o.status.success() => get_macos().await,
            Ok(Ok(o)) => err(
                StatusCode::CONFLICT,
                format!("not changed: {}", String::from_utf8_lossy(&o.stderr).trim()),
            ),
            _ => err(StatusCode::INTERNAL_SERVER_ERROR, "could not ask macOS"),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (req.volume, req.action);
        err(StatusCode::BAD_REQUEST, "only on a Mac")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn planned(from: &str, to: &str, set: &str) -> organize::Move {
        serde_json::from_value(serde_json::json!({
            "container": "/c", "from": from, "to": to, "set": set,
        }))
        .unwrap()
    }

    fn chosen(from: &str, to: &str) -> ChosenMove {
        ChosenMove {
            container: "/c".into(),
            from: from.into(),
            to: to.into(),
        }
    }

    fn plan_of(moves: &[organize::Move], stood: Meta) -> PendingPlan {
        PendingPlan {
            made: Instant::now(),
            moves: moves
                .iter()
                .map(|m| (("/c".to_string(), m.from.clone()), (m.clone(), Some(stood))))
                .collect(),
            unsure: HashMap::new(),
        }
    }

    #[test]
    fn an_apply_runs_only_what_its_preview_planned_as_it_stood() {
        let stood = Meta { size: 5, mtime: 9 };
        let pending = plan_of(
            &[
                planned("a.pkg", "x/a.pkg", ""),
                planned("b.pkg", "x/b.pkg", ""),
            ],
            stood,
        );
        let as_planned = |_: &str| Some(stood);
        // Never planned, or going elsewhere than planned: not taken on trust.
        let (picked, dropped) = pick_moves(
            "/c",
            vec![
                chosen("a.pkg", "x/a.pkg"),
                chosen("b.pkg", "../../evil.pkg"),
                chosen("c.pkg", "x/c.pkg"),
            ],
            &pending,
            &as_planned,
        );
        assert_eq!(picked.len(), 1);
        assert_eq!(picked[0].from, "a.pkg");
        assert_eq!(dropped, vec!["b.pkg".to_string(), "c.pkg".to_string()]);
        // Changed or gone since the preview: left alone.
        let (picked, dropped) = pick_moves(
            "/c",
            vec![chosen("a.pkg", "x/a.pkg"), chosen("b.pkg", "x/b.pkg")],
            &pending,
            &|from: &str| (from == "a.pkg").then_some(Meta { size: 6, mtime: 9 }),
        );
        assert!(picked.is_empty());
        assert_eq!(dropped.len(), 2);
        // Another folder's plan is no plan here.
        let (picked, _) = pick_moves(
            "/other",
            vec![chosen("a.pkg", "x/a.pkg")],
            &pending,
            &as_planned,
        );
        assert!(picked.is_empty());
    }

    #[test]
    fn a_set_goes_whole_or_not_at_all() {
        let stood = Meta { size: 5, mtime: 9 };
        let moves = [
            planned("G_0.pkg", "x/G_0.pkg", "G_0.pkg"),
            planned("G_1.pkg", "x/G_1.pkg", "G_0.pkg"),
            planned("solo.pkg", "x/solo.pkg", ""),
        ];
        let pending = plan_of(&moves, stood);
        let as_planned = |_: &str| Some(stood);
        // One part unticked: the whole set stays; what else was chosen still goes.
        let (picked, dropped) = pick_moves(
            "/c",
            vec![
                chosen("G_0.pkg", "x/G_0.pkg"),
                chosen("solo.pkg", "x/solo.pkg"),
            ],
            &pending,
            &as_planned,
        );
        assert_eq!(picked.len(), 1);
        assert_eq!(picked[0].from, "solo.pkg");
        assert_eq!(dropped, vec!["G_0.pkg".to_string()]);
        // One part changed since the preview: the same.
        let (picked, dropped) = pick_moves(
            "/c",
            vec![
                chosen("G_0.pkg", "x/G_0.pkg"),
                chosen("G_1.pkg", "x/G_1.pkg"),
            ],
            &pending,
            &|from: &str| (from != "G_1.pkg").then_some(stood),
        );
        assert!(picked.is_empty());
        assert_eq!(dropped.len(), 2);
        // All of it: all of it goes.
        let (picked, dropped) = pick_moves(
            "/c",
            vec![
                chosen("G_0.pkg", "x/G_0.pkg"),
                chosen("G_1.pkg", "x/G_1.pkg"),
            ],
            &pending,
            &as_planned,
        );
        assert_eq!(picked.len(), 2);
        assert!(dropped.is_empty());
    }

    #[test]
    fn only_one_organizer_job_at_a_time() {
        // Every other test leaves this alone: only the handlers take a turn.
        let first = OrganizerTurn::take().expect("free");
        assert!(OrganizerTurn::take().is_none());
        drop(first);
        assert!(OrganizerTurn::take().is_some());
    }

    #[test]
    fn a_log_that_cannot_be_read_is_listed_not_left_out() {
        let d = scratch("runs");
        std::fs::write(d.join("organize_1_x.json"), b"").unwrap();
        let good = serde_json::json!({
            "version": 1, "container_root": "/games", "created_at": "2026-11-04T00:00:00Z",
            "moves": [],
        });
        std::fs::write(
            d.join("organize_2_x.json"),
            serde_json::to_vec(&good).unwrap(),
        )
        .unwrap();
        std::fs::write(d.join("other.json"), b"").unwrap();
        let runs = read_runs(&d);
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].id, "organize_2_x.json");
        assert!(!runs[0].unreadable);
        assert_eq!(runs[1].id, "organize_1_x.json");
        assert!(runs[1].unreadable);
        assert_eq!(runs[1].created_at.len(), "2026-11-04T00:00:00Z".len());
        let refused = same_place(&d.join("organize_1_x.json")).unwrap_err();
        assert!(refused.contains("could not be read"), "{refused}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn spotlight_is_offered_only_for_an_external_drive() {
        assert_eq!(
            external_volume("/Volumes/Storage/PS5/games").as_deref(),
            Some("/Volumes/Storage")
        );
        assert_eq!(external_volume("/Users/me/games"), None);
        assert_eq!(external_volume("/Volumes/"), None);
    }

    fn scratch(tag: &str) -> PathBuf {
        let d = crate::test_tmp::temp_path(format!("ps5u-trash-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn file(l_dir: &FsPath, name: &str, bytes: usize) -> String {
        std::fs::write(l_dir.join(name), vec![7u8; bytes]).unwrap();
        l_dir.join(name).to_string_lossy().into_owned()
    }

    fn copy(path: &str, kind: &str, size: u64, parts: Vec<String>) -> Location {
        Location {
            name: path.rsplit('/').next().unwrap().to_string(),
            kind: kind.into(),
            absolute_path: path.into(),
            size_bytes: size,
            parts,
            ..Location::default()
        }
    }

    fn measure(l: &Location) -> Result<Stood, Stopped> {
        measure_copy(l, "")
    }

    fn bytes_of(l: &Location) -> u64 {
        measure(l).unwrap().bytes
    }

    fn nothing_running() -> InUse {
        InUse {
            installs: Arc::new(crate::pkg_install::PkgInstallState::default()),
            queue: crate::queue_api::QueueState::from_env(),
        }
    }

    /// From an index older than the fix: a folder with one `.rar` in it counts only the `.rar`,
    /// and removing it would take all thirty packages beside it.
    #[test]
    fn a_rar_folder_from_an_old_index_is_refused_not_trashed() {
        let d = scratch("rar-folder");
        file(&d, "one.rar", 5);
        file(&d, "game.pkg", 1000);
        let l = copy(&d.to_string_lossy(), "rar", 5, vec![]);
        assert!(measure(&l).unwrap_err().1.contains("scan again"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_part_of_a_split_package_from_an_old_index_is_refused_not_trashed() {
        let d = scratch("old-part");
        let lead = file(&d, "G_0.pkg", 100);
        let part = file(&d, "G_1.pkg", 50);
        // Listed as a copy of its own.
        assert!(measure(&copy(&part, "pkg", 50, vec![])).is_err());
        // The first part, without the rest it needs.
        assert!(measure(&copy(&lead, "pkg", 100, vec![])).is_err());
        // As one copy: what goes is all of it.
        assert_eq!(bytes_of(&copy(&lead, "pkg", 150, vec![part.clone()])), 150);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_file_that_changed_since_the_scan_is_refused() {
        let d = scratch("changed");
        let f = file(&d, "x.exfat", 10);
        assert_eq!(bytes_of(&copy(&f, "mount.exfat", 10, vec![])), 10);
        assert!(measure(&copy(&f, "mount.exfat", 9, vec![])).is_err());
        std::fs::remove_file(&f).unwrap();
        assert!(measure(&copy(&f, "mount.exfat", 10, vec![])).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_game_folder_shows_what_is_in_it_now() {
        let d = scratch("folder");
        std::fs::create_dir_all(d.join("sub")).unwrap();
        file(&d, "a.bin", 10);
        file(&d.join("sub"), "b.bin", 5);
        // However stale the index's count (a deep change leaves the top level alone).
        assert_eq!(
            bytes_of(&copy(&d.to_string_lossy(), "folder", 1, vec![])),
            15
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn every_file_of_a_copy_goes_and_only_the_files_of_that_copy() {
        let d = scratch("remove");
        let lead = file(&d, "G_0.pkg", 100);
        let part = file(&d, "G_1.pkg", 50);
        let other = file(&d, "Other.pkg", 7);
        let roots = vec![d.to_string_lossy().into_owned()];
        let item = TrashItem {
            path: lead.clone(),
            name: "G_0.pkg".into(),
            size_bytes: 150,
            parts: vec![part.clone()],
            mode: "delete",
            stood: stands_local(&lead, std::slice::from_ref(&part), false).unwrap(),
            ..TrashItem::default()
        };
        let uses = nothing_running();
        // Changed since the preview: nothing goes.
        let mut out = TrashResult::default();
        remove_copy(
            &TrashItem {
                stood: Stood {
                    mark: 1,
                    ..item.stood
                },
                ..item.clone()
            },
            &roots,
            &uses,
            &mut out,
        );
        assert_eq!(out.problems[0].code, "changed");
        assert!(FsPath::new(&lead).exists() && FsPath::new(&part).exists());
        // No longer in a library folder: nor then.
        let mut out = TrashResult::default();
        remove_copy(&item, &["/elsewhere".into()], &uses, &mut out);
        assert_eq!(out.failed.len(), 1);
        assert!(FsPath::new(&lead).exists());
        // As previewed: the whole set goes, one copy in the count.
        let mut out = TrashResult::default();
        remove_copy(&item, &roots, &uses, &mut out);
        assert_eq!(out.moved, vec![lead.clone()]);
        assert!(out.failed.is_empty());
        assert!(!FsPath::new(&lead).exists() && !FsPath::new(&part).exists());
        assert!(FsPath::new(&other).exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_permanent_delete_takes_a_file_or_a_whole_folder_and_never_follows_a_link() {
        let d = crate::test_tmp::temp_path(format!("ps5u-del-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("Game-app/sce_sys")).unwrap();
        std::fs::write(d.join("Game-app/sce_sys/param.json"), b"{}").unwrap();
        std::fs::write(d.join("x.pkg"), b"pkg").unwrap();
        std::fs::create_dir_all(d.join("keep")).unwrap();
        std::fs::write(d.join("keep/precious"), b"!").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(d.join("keep"), d.join("link")).unwrap();
        delete_permanently(&d.join("Game-app")).unwrap();
        delete_permanently(&d.join("x.pkg")).unwrap();
        #[cfg(unix)]
        delete_permanently(&d.join("link")).unwrap();
        assert!(!d.join("Game-app").exists() && !d.join("x.pkg").exists());
        assert!(d.join("keep/precious").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_paths_strictly_inside_a_current_library_folder_can_be_trashed() {
        let roots = vec!["/Volumes/S/games".to_string(), "remote://abc/x".to_string()];
        assert!(strictly_under_a_root("/Volumes/S/games/a/b.pkg", &roots));
        assert!(!strictly_under_a_root("/Volumes/S/games", &roots));
        assert!(!strictly_under_a_root("/Volumes/S/games/../secret", &roots));
        assert!(!strictly_under_a_root("/Volumes/S/gamesX/a.pkg", &roots));
        assert!(!strictly_under_a_root("/etc/passwd", &roots));
        assert!(!strictly_under_a_root("/a.pkg", &[]));
        // On a saved server: the same, on that server only.
        assert!(strictly_under_a_root("remote://abc/x/y.pkg", &roots));
        assert!(!strictly_under_a_root("remote://abc/x", &roots));
        assert!(!strictly_under_a_root("remote://abc/x/", &roots));
        assert!(!strictly_under_a_root("remote://abc/xy/z.pkg", &roots));
        assert!(!strictly_under_a_root("remote://abc/x/../y.pkg", &roots));
        assert!(!strictly_under_a_root(
            "remote://abc/x/%2e%2e/y.pkg",
            &roots
        ));
        assert!(!strictly_under_a_root("remote://other/x/y.pkg", &roots));
    }

    #[test]
    fn a_path_named_twice_is_previewed_once() {
        let paths = vec!["/a".to_string(), "/b".to_string(), "/a".to_string()];
        assert_eq!(unique(&paths), vec!["/a", "/b"]);
    }

    #[test]
    fn same_named_folders_get_their_own_undo_logs() {
        let d = crate::test_tmp::temp_path(format!("ps5u-logs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let a = unique_log_base(&d, "organize_1_fpkg");
        std::fs::write(d.join("organize_1_fpkg.json"), b"{}").unwrap();
        let b = unique_log_base(&d, "organize_1_fpkg");
        assert_ne!(a, b);
        assert_eq!(b, d.join("organize_1_fpkg_2"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn undo_is_refused_when_the_saved_connection_now_points_elsewhere() {
        use crate::remote::store::{conn, Protocol, Secret};
        let r = crate::remote::pool::testing::install_global(&[]);
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        let root = format!("remote://{id}/games/fpkg");
        let now = origin_of(FsPath::new(&root)).unwrap();
        let d = crate::test_tmp::temp_path(format!("ps5u-place-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let log = |origin: Option<organize::Origin>, root: &str| {
            let p = d.join(format!("organize_{}.json", uuid::Uuid::new_v4()));
            let v = serde_json::json!({
                "version": 1, "container_root": root, "created_at": "x", "moves": [],
                "origin": origin,
            });
            std::fs::write(&p, serde_json::to_vec(&v).unwrap()).unwrap();
            p
        };
        assert_eq!(same_place(&log(Some(now.clone()), &root)), Ok(None));
        let moved = organize::Origin {
            host: "another-nas".into(),
            ..now.clone()
        };
        let refused = same_place(&log(Some(moved), &root)).unwrap_err();
        assert!(refused.contains("another server"), "{refused}");
        let other_share = organize::Origin {
            share: "elsewhere".into(),
            ..now
        };
        assert!(same_place(&log(Some(other_share), &root)).is_err());
        // An older log: undone on the same connection id, with a note.
        assert!(same_place(&log(None, &root)).unwrap().is_some());
        // A connection that is gone: refused.
        assert!(same_place(&log(None, "remote://gone-0000/games")).is_err());
        // This computer's folders have nothing to compare.
        assert_eq!(same_place(&log(None, "/Volumes/x/fpkg")), Ok(None));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn log_slugs_are_plain() {
        assert_eq!(slug(FsPath::new("/x/game fpkgs (old)")), "game-fpkgs--old");
        assert_eq!(slug(FsPath::new("/x/★")), "packages");
    }

    /// The audit's case: the run moved files and then could not save its undo log. The answer
    /// lists what moved (which is what makes the Collection scan again) and says Undo may be
    /// incomplete; a run whose log was saved says nothing of the kind.
    #[test]
    fn a_run_whose_log_could_not_be_saved_still_reports_what_moved() {
        let run = |unsaved: Option<&str>| -> organize::UndoLog {
            let mut log: organize::UndoLog = serde_json::from_value(serde_json::json!({
                "version": 1, "container_root": "/c", "created_at": "2026-01-01T00:00:00Z",
                "moves": [], "kept_dirs": ["old"],
            }))
            .unwrap();
            log.completed = vec![planned("a.pkg", "x/a.pkg", "")];
            log.unsaved = unsaved.map(str::to_string);
            log
        };
        let mut out = OrganizeApplyResult::default();
        out.record(
            run(Some("No space left on device")),
            "/c",
            "organize_1_c.json".into(),
        );
        assert_eq!(out.moved.len(), 1, "what moved is reported as moved");
        assert!(out.dropped.is_empty(), "not as a move that was left alone");
        assert_eq!(out.undo_incomplete, vec!["/c: No space left on device"]);
        assert_eq!(out.kept_dirs, vec!["/c/old"]);
        let v = serde_json::to_value(&out).unwrap();
        assert_eq!(v["undo_incomplete"][0], "/c: No space left on device");
        assert_eq!(v["moved"][0]["from"], "a.pkg");

        let mut saved = OrganizeApplyResult::default();
        saved.record(run(None), "/c", "organize_2_c.json".into());
        assert_eq!(saved.moved.len(), 1);
        let v = serde_json::to_value(&saved).unwrap();
        assert!(
            v.get("undo_incomplete").is_none(),
            "absent when every log was saved"
        );
    }

    // ─── Copies on a saved server ──────────────────────────────────────

    use crate::remote::MemFs;

    /// A saved server with these files under `/<dir>` (a folder of this test's own: the server
    /// is shared), its library folder, and the connection's id.
    fn server(files: &[(&str, &[u8])]) -> (&'static MemFs, String, String) {
        use crate::remote::store::{conn, Protocol, Secret};
        let dir = format!("/t{}", uuid::Uuid::new_v4().simple());
        let full: Vec<(String, &[u8])> = files
            .iter()
            .map(|(p, b)| (format!("{dir}/games/{p}"), *b))
            .collect();
        let full: Vec<(&str, &[u8])> = full.iter().map(|(p, b)| (p.as_str(), *b)).collect();
        let (r, fs) = crate::remote::pool::testing::install_global_fs(&full);
        let id = r
            .store
            .add(conn("My NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        (
            fs,
            format!("remote://{id}{dir}/games"),
            format!("{dir}/games"),
        )
    }

    fn index(copies: Vec<(&str, Location)>) -> crate::collection::Library {
        let mut games = std::collections::BTreeMap::new();
        for (id, l) in copies {
            crate::collection::group::place(&mut games, id, l);
        }
        crate::collection::Library {
            games,
            ..Default::default()
        }
    }

    /// Runs `f` as the handlers do: blocking, inside the runtime.
    async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
        tokio::task::spawn_blocking(f).await.unwrap()
    }

    /// Previews and removes one copy of a one-copy index.
    fn take(l: Location, root: &str) -> Result<(TrashItem, TrashResult), Refused> {
        let (path, roots) = (l.absolute_path.clone(), vec![root.to_string()]);
        let uses = nothing_running();
        let items = trash_items(&index(vec![("PPSA00001", l)]), &roots, &[path], &uses)?;
        let mut out = TrashResult::default();
        remove_copy(&items[0], &roots, &uses, &mut out);
        Ok((items.into_iter().next().unwrap(), out))
    }

    const PKG: &[u8] = b"\x7fCNT-a-package";

    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_on_a_server_is_deleted_for_good_without_the_trash_setting() {
        let (fs, root, at) = server(&[("a 100%25.pkg", PKG), ("b.pkg", PKG)]);
        blocking(move || {
            // Its name on the server has a "%25" in it: the path carries it encoded.
            let path = format!("{root}/a 100%2525.pkg");
            let l = copy(&path, "pkg", PKG.len() as u64, vec![]);
            let (item, out) = take(l, &root).unwrap();
            assert_eq!(item.mode, "delete");
            assert_eq!(item.server.as_deref(), Some("My NAS"));
            assert_eq!(out.moved, vec![path]);
            assert!(out.problems.is_empty(), "{out:?}");
            assert!(fs.bytes(&format!("{at}/a 100%25.pkg")).is_none());
            assert!(fs.bytes(&format!("{at}/b.pkg")).is_some(), "only that one");
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_split_set_on_a_server_goes_whole_the_first_file_last() {
        let (fs, root, at) = server(&[("G_0.pkg", PKG), ("G_1.pkg", b"11"), ("G_2.pkg", b"222")]);
        blocking(move || {
            let p = |n: &str| format!("{root}/{n}");
            let size = PKG.len() as u64 + 5;
            let parts = vec![p("G_1.pkg"), p("G_2.pkg")];
            // Without the parts that are there: not what the index says.
            let alone = copy(&p("G_0.pkg"), "pkg", PKG.len() as u64, vec![]);
            assert_eq!(take(alone, &root).unwrap_err().code, Some("changed"));
            // The second part can't go: what went and what stayed is said by name.
            fs.lock_path(&format!("{at}/G_1.pkg"));
            let l = copy(&p("G_0.pkg"), "pkg", size, parts);
            let (_, out) = take(l, &root).unwrap();
            assert!(out.moved.is_empty());
            let why = &out.problems[0];
            assert_eq!((why.code, why.removed_count), ("read_only", 1));
            assert_eq!(why.removed, vec!["G_2.pkg"]);
            assert_eq!(why.left, vec!["G_1.pkg", "G_0.pkg"]);
            assert_eq!(why.server.as_deref(), Some("My NAS"));
            assert!(fs.bytes(&format!("{at}/G_0.pkg")).is_some());
            assert!(fs.bytes(&format!("{at}/G_2.pkg")).is_none());
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_container_in_a_file_of_its_own_is_deleted_with_its_set() {
        let mut lead = vec![0u8; 0x60];
        lead[..4].copy_from_slice(b"\x7fFIH");
        lead[0x58..].copy_from_slice(&0x62u64.to_le_bytes());
        let (fs, root, at) = server(&[
            ("G_0.pkg", &lead),
            ("G_1.pkg", b"11"),
            ("G_sc.pkg", PKG),
            ("H_sc.pkg", PKG),
        ]);
        blocking(move || {
            let p = |n: &str| format!("{root}/{n}");
            let size = 0x62 + PKG.len() as u64;
            let left = copy(&p("G_0.pkg"), "pkg", 0x62, vec![p("G_1.pkg")]);
            assert_eq!(take(left, &root).unwrap_err().code, Some("changed"));
            let set = copy(
                &p("G_0.pkg"),
                "pkg",
                size,
                vec![p("G_1.pkg"), p("G_sc.pkg")],
            );
            let (_, out) = take(set, &root).unwrap();
            assert!(out.problems.is_empty(), "{out:?}");
            for gone in ["G_0.pkg", "G_1.pkg", "G_sc.pkg"] {
                assert!(fs.bytes(&format!("{at}/{gone}")).is_none(), "{gone}");
            }
            // One with no set beside it goes as the one file it is.
            assert!(fs.bytes(&format!("{at}/H_sc.pkg")).is_some());
            take(copy(&p("H_sc.pkg"), "pkg", PKG.len() as u64, vec![]), &root).unwrap();
            assert!(fs.bytes(&format!("{at}/H_sc.pkg")).is_none());
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_game_folder_on_a_server_goes_with_everything_in_it() {
        let files: &[(&str, &[u8])] = &[
            ("G-app/sce_sys/param.json", b"{}"),
            ("G-app/sce_sys/icon0.png", b"i"),
            ("G-app/data/deep/x.bin", b"xxx"),
            ("G-app/eboot.bin", b"e"),
            ("Other/eboot.bin", b"o"),
        ];
        let (fs, root, at) = server(files);
        // As WebDAV: an ordinary remove of a folder is refused there.
        fs.never_remove_dirs();
        blocking(move || {
            let l = copy(&format!("{root}/G-app"), "folder", 1, vec![]);
            let (item, out) = take(l, &root).unwrap();
            assert!(item.folder);
            assert_eq!(item.size_bytes, 7);
            assert_eq!(out.moved.len(), 1, "{out:?}");
            let left: Vec<String> = fs
                .paths()
                .into_iter()
                .filter(|p| p.starts_with(&at))
                .collect();
            assert!(
                left.iter().all(|p| !p.contains("G-app")),
                "nothing of it left: {left:?}"
            );
            assert!(left.contains(&format!("{at}/Other/eboot.bin")));
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_folder_that_stops_half_way_still_says_which_game_it_is() {
        let files: &[(&str, &[u8])] = &[
            ("G-app/sce_sys/param.json", b"{}"),
            ("G-app/a.bin", b"a"),
            ("G-app/b.bin", b"b"),
        ];
        let (fs, root, at) = server(files);
        fs.lock_path(&format!("{at}/G-app/b.bin"));
        blocking(move || {
            let l = copy(&format!("{root}/G-app"), "folder", 4, vec![]);
            let (_, out) = take(l, &root).unwrap();
            let why = &out.problems[0];
            assert_eq!(why.code, "read_only");
            assert_eq!(why.removed, vec!["a.bin"]);
            assert_eq!(why.left, vec!["b.bin", "sce_sys/param.json"]);
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_server_that_goes_away_is_said_and_a_lost_reply_is_not_a_failure() {
        let (fs, root, at) = server(&[("a.exfat", b"a"), ("b.exfat", b"b")]);
        blocking(move || {
            let one = |n: &str| copy(&format!("{root}/{n}"), "mount.exfat", 1, vec![]);
            // The file went, and only the answer was lost.
            fs.lose_next_replies(1);
            let (_, out) = take(one("a.exfat"), &root).unwrap();
            assert_eq!(out.moved.len(), 1, "{out:?}");
            fs.set_down(true);
            let refused = take(one("b.exfat"), &root).unwrap_err();
            fs.set_down(false);
            assert_eq!(refused.code, Some("offline"));
            assert!(fs.bytes(&format!("{at}/b.exfat")).is_some());
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_copy_that_changed_between_the_preview_and_the_delete_stays() {
        let (fs, root, at) = server(&[("a.exfat", b"abc")]);
        blocking(move || {
            let path = format!("{root}/a.exfat");
            let l = copy(&path, "mount.exfat", 3, vec![]);
            let roots = vec![root.clone()];
            let uses = nothing_running();
            let lib = index(vec![("PPSA00001", l)]);
            let items = trash_items(&lib, &roots, &[path], &uses).unwrap();
            // The same size, another time.
            fs.set_mtime(&format!("{at}/a.exfat"), 1_700_000_000);
            let mut out = TrashResult::default();
            remove_copy(&items[0], &roots, &uses, &mut out);
            assert_eq!(out.problems[0].code, "changed");
            // The connection now leads to another share.
            let items = trash_items(&lib, &roots, &[items[0].path.clone()], &uses).unwrap();
            let elsewhere = TrashItem {
                place: Some("another share".into()),
                ..items[0].clone()
            };
            let mut out = TrashResult::default();
            remove_copy(&elsewhere, &roots, &uses, &mut out);
            assert_eq!(out.problems[0].code, "changed");
            // The library folder was taken off the list.
            let mut out = TrashResult::default();
            remove_copy(&items[0], &[], &uses, &mut out);
            assert_eq!(out.problems[0].code, "changed");
            assert!(fs.bytes(&format!("{at}/a.exfat")).is_some());
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn what_nobody_asked_about_never_goes() {
        let files: &[(&str, &[u8])] = &[
            ("All/G-app/eboot.bin", b"e"),
            ("All/other.pkg", PKG),
            ("Linked/eboot.bin", b"e"),
            ("Linked/dlc/x.bin", b"x"),
        ];
        let (fs, root, at) = server(files);
        fs.link_folder(&format!("{at}/Linked/dlc"));
        blocking(move || {
            let uses = nothing_running();
            let folder = |n: &str| copy(&format!("{root}/{n}"), "folder", 1, vec![]);
            let code = |lib: &crate::collection::Library, roots: &[&str], p: &str| {
                let roots: Vec<String> = roots.iter().map(|r| r.to_string()).collect();
                trash_items(lib, &roots, &[p.to_string()], &uses)
                    .unwrap_err()
                    .code
            };
            // A path the index does not know, though it is there.
            let lib = index(vec![("PPSA00001", folder("All"))]);
            assert_eq!(code(&lib, &[&root], &format!("{root}/All/other.pkg")), None);
            // The library folder itself, and one outside every library folder.
            let mut whole = folder("All");
            whole.absolute_path = root.clone();
            assert_eq!(
                code(&index(vec![("PPSA00001", whole)]), &[&root], &root),
                None
            );
            let all = format!("{root}/All");
            assert_eq!(code(&lib, &["/elsewhere"], &all), None);
            // A folder with a library folder in it, or that is one.
            let inner = format!("{root}/All/G-app");
            assert_eq!(code(&lib, &[&root, &inner], &all), Some("holds_root"));
            assert_eq!(code(&lib, &[&root, &all], &all), Some("holds_root"));
            // A folder with another game's copy in it.
            let other = copy(&format!("{all}/other.pkg"), "pkg", 1, vec![]);
            let two = index(vec![("PPSA00001", folder("All")), ("PPSA00002", other)]);
            assert_eq!(code(&two, &[&root], &all), Some("holds_others"));
            // A folder in it leads somewhere else.
            let linked = index(vec![("PPSA00001", folder("Linked"))]);
            let p = format!("{root}/Linked");
            assert_eq!(code(&linked, &[&root], &p), Some("has_links"));
            assert_eq!(fs.bytes(&format!("{at}/Linked/dlc/x.bin")).unwrap(), b"x");
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_copy_in_use_is_refused_in_the_preview_and_at_the_delete() {
        use crate::image_edit_in_place::Reading;
        let (fs, root, at) = server(&[("G-app/eboot.bin", b"e")]);
        blocking(move || {
            let path = format!("{root}/G-app");
            let l = copy(&path, "folder", 1, vec![]);
            let roots = vec![root.clone()];
            let lib = index(vec![("PPSA00001", l)]);
            let uses = nothing_running();
            let paths = [path.clone()];
            // A job reads a file in it.
            let reading = Reading::take(FsPath::new(&format!("{path}/eboot.bin"))).unwrap();
            let refused = trash_items(&lib, &roots, &paths, &uses).unwrap_err();
            assert_eq!(refused.code, Some("in_use"));
            assert_eq!(refused.copy, "G-app");
            drop(reading);
            let items = trash_items(&lib, &roots, &paths, &uses).unwrap();
            // One that starts after the preview.
            let reading = Reading::take(FsPath::new(&path)).unwrap();
            let mut out = TrashResult::default();
            remove_copy(&items[0], &roots, &uses, &mut out);
            assert_eq!(out.problems[0].code, "in_use");
            assert!(fs.bytes(&format!("{at}/G-app/eboot.bin")).is_some());
            drop(reading);
            // While it is being deleted, no job may start to read it.
            let claim = Claim::take_to_remove(FsPath::new(&path)).unwrap();
            let why = Reading::take(FsPath::new(&path)).err().unwrap();
            assert!(why.contains("being deleted"), "{why}");
            drop(claim);
            let mut out = TrashResult::default();
            remove_copy(&items[0], &roots, &uses, &mut out);
            assert_eq!(out.moved, vec![path]);
        })
        .await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_local_folder_that_is_read_only_is_refused_before_anything_is_asked() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("ro");
        let f = file(&d, "x.exfat", 10);
        let root = d.to_string_lossy().into_owned();
        let mode = |m| std::fs::set_permissions(&d, std::fs::Permissions::from_mode(m)).unwrap();
        mode(0o555);
        if std::fs::write(d.join("y"), b"y").is_ok() {
            return; // Root may write anywhere.
        }
        let r = trash_items(
            &index(vec![("PPSA00001", copy(&f, "mount.exfat", 10, vec![]))]),
            std::slice::from_ref(&root),
            std::slice::from_ref(&f),
            &nothing_running(),
        );
        // And if it turns read-only only after the preview: the same word, with what stayed.
        let mut out = TrashResult::default();
        let item = TrashItem {
            path: f.clone(),
            name: "x.exfat".into(),
            mode: "delete",
            stood: stands_local(&f, &[], false).unwrap(),
            ..TrashItem::default()
        };
        remove_copy(&item, &[root], &nothing_running(), &mut out);
        mode(0o755);
        if removal_mode() != "none" {
            assert_eq!(r.unwrap_err().code, Some("read_only"));
        }
        assert_eq!(out.problems[0].code, "read_only");
        assert_eq!(out.problems[0].left, vec!["x.exfat"]);
        assert!(FsPath::new(&f).exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_preview_with_any_copy_that_goes_for_good_says_so() {
        let item = |mode| TrashItem {
            mode,
            size_bytes: 2,
            ..TrashItem::default()
        };
        assert_eq!(remember(vec![item("trash"), item("trash")]).mode, "trash");
        let mixed = remember(vec![item("trash"), item("delete")]);
        assert_eq!(
            (mixed.mode, mixed.available, mixed.total_bytes),
            ("delete", true, 4)
        );
        let none = remember(vec![item("none"), item("delete")]);
        assert!(!none.available);
        // Each item says how it goes, and nothing internal goes out.
        let v = serde_json::to_value(&mixed.items).unwrap();
        assert_eq!(v[1]["mode"], "delete");
        assert!(v[1].get("stood").is_none() && v[1].get("place").is_none());
    }

    // ─── Rename ───

    fn read_pkg(title: &str) -> crate::collection::PkgInfo {
        crate::collection::PkgInfo {
            platform: "PS5".into(),
            title: title.into(),
            title_id: "PPSA00001".into(),
            content_id: "EP0000-PPSA00001_00-GAME000000000000".into(),
            version: "01.000".into(),
            region: "Europe".into(),
            kind: "base".into(),
            kind_confident: true,
            complete: true,
            ..Default::default()
        }
    }

    /// Renames the only copy of a one-copy index under `root`.
    fn rename_one(l: Location, root: &FsPath, name: &str) -> Result<Renamed, Refused> {
        let req = RenameReq {
            path: l.absolute_path.clone(),
            name: name.into(),
        };
        let roots = vec![root.to_string_lossy().into_owned()];
        rename_checked(
            &index(vec![("PPSA00001", l)]),
            &roots,
            &req,
            &nothing_running(),
        )
        .map(|(r, _)| r)
    }

    fn names_in(d: &FsPath) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(d)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn a_package_is_renamed_where_it_is_and_keeps_its_extension() {
        let d = scratch("rename-one");
        let f = file(&d, "dl_8231.pkg", 10);
        let mut l = copy(&f, "pkg", 10, vec![]);
        l.pkg = Some(read_pkg("Game"));
        let roots = vec![d.to_string_lossy().into_owned()];
        let t = rename_target(&index(vec![("PPSA00001", l.clone())]), &roots, &f)
            .unwrap_or_else(|_| panic!("refused"));
        assert_eq!(t.stem(), "dl_8231");
        assert_eq!(t.extension, ".pkg");
        assert_eq!(
            t.canonical().as_deref(),
            Some("Game - PPSA00001 - v01.000 - EU - BASE")
        );
        let r = rename_one(l, &d, "  Game - PPSA00001 - v01.000 - EU - BASE ")
            .unwrap_or_else(|e| panic!("{}", e.message));
        assert!(r.changed);
        assert_eq!(r.name, "Game - PPSA00001 - v01.000 - EU - BASE.pkg");
        assert_eq!(r.path, d.join(&r.name).to_string_lossy());
        assert_eq!(names_in(&d), vec![r.name.clone()]);
        // Same name: no-op.
        let again = rename_one(
            copy(&r.path, "pkg", 10, vec![]),
            &d,
            "Game - PPSA00001 - v01.000 - EU - BASE",
        )
        .unwrap_or_else(|e| panic!("{}", e.message));
        assert!(!again.changed);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_split_package_is_renamed_whole_keeping_its_layout() {
        let d = scratch("rename-split");
        let lead = file(&d, "G_0.pkg", 100);
        let part = file(&d, "G_1.pkg", 50);
        let r = rename_one(copy(&lead, "pkg", 150, vec![part]), &d, "New")
            .unwrap_or_else(|e| panic!("{}", e.message));
        assert_eq!(r.files, vec!["New_0.pkg", "New_1.pkg"]);
        assert_eq!(
            r.parts,
            vec![d.join("New_1.pkg").to_string_lossy().into_owned()]
        );
        assert_eq!(names_in(&d), vec!["New_0.pkg", "New_1.pkg"]);

        let d2 = scratch("rename-suffix");
        let lead = file(&d2, "G.pkg", 100);
        let part = file(&d2, "G.pkg.0", 50);
        let r = rename_one(copy(&lead, "pkg", 150, vec![part]), &d2, "New")
            .unwrap_or_else(|e| panic!("{}", e.message));
        assert_eq!(r.files, vec!["New.pkg", "New.pkg.0"]);
        assert_eq!(names_in(&d2), vec!["New.pkg", "New.pkg.0"]);
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&d2);
    }

    #[test]
    fn a_container_in_a_file_of_its_own_is_renamed_with_its_set() {
        use crate::inspect::test_fixtures::write_ps5_set;
        let d = scratch("rename-sc");
        let files = write_ps5_set(&d, "Up").map(|p| p.to_string_lossy().into_owned());
        let size = files
            .iter()
            .map(|f| std::fs::metadata(f).unwrap().len())
            .sum();
        // The index of an older version lists it on its own: neither is touched as that.
        assert!(measure(&copy(&files[2], "pkg", 1, vec![])).is_err());
        let old = copy(&files[0], "pkg", 0x300, vec![files[1].clone()]);
        assert!(measure(&old).is_err());
        assert!(rename_one(old, &d, "New").is_err());
        let set = copy(&files[0], "pkg", size, files[1..].to_vec());
        assert_eq!(bytes_of(&set), size);
        let r = rename_one(set, &d, "New").unwrap_or_else(|e| panic!("{}", e.message));
        assert_eq!(r.files, vec!["New_0.pkg", "New_1.pkg", "New_sc.pkg"]);
        assert_eq!(names_in(&d), vec!["New_0.pkg", "New_1.pkg", "New_sc.pkg"]);

        // On its own it is one file, and a set without it is not given another one's.
        std::fs::remove_file(d.join("New_sc.pkg")).unwrap();
        let lone = file(&d, "Lone_sc.pkg", 10);
        let new = |n: &str| d.join(n).to_string_lossy().into_owned();
        let bare = || copy(&new("New_0.pkg"), "pkg", 0x300, vec![new("New_1.pkg")]);
        assert_eq!(bytes_of(&bare()), 0x300);
        let joins = rename_one(bare(), &d, "Lone").err().and_then(|r| r.code);
        assert_eq!(joins, Some("joins_set"));
        let r = rename_one(copy(&lone, "pkg", 10, vec![]), &d, "Solo")
            .unwrap_or_else(|e| panic!("{}", e.message));
        assert_eq!(r.files, vec!["Solo.pkg"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_rename_never_replaces_or_joins_other_files() {
        let d = scratch("rename-refused");
        let f = file(&d, "a.pkg", 10);
        file(&d, "taken.pkg", 10);
        file(&d, "other.pkg.0", 10);
        let refused = |name: &str| {
            rename_one(copy(&f, "pkg", 10, vec![]), &d, name)
                .err()
                .map(|r| r.code)
        };
        assert_eq!(refused("taken"), Some(Some("exists")));
        assert_eq!(refused("other"), Some(Some("joins_set")));
        for bad in [
            "", "  ", ".hidden", "a/b", "a:b", "a  b", "x.", "CON", "nul.x", "Com1",
        ] {
            assert_eq!(refused(bad), Some(Some("bad_name")), "{bad:?}");
        }
        assert_eq!(refused(&"x".repeat(121)), Some(Some("bad_name")));
        // 100 characters but 300 bytes.
        assert_eq!(refused(&"ゲ".repeat(100)), Some(Some("bad_name")));
        // Not device names.
        for fine in ["Com10", "CONSOLE", "Nullpo", "a€"] {
            assert!(bad_name(fine).is_none(), "{fine}");
        }
        assert_eq!(names_in(&d), vec!["a.pkg", "other.pkg.0", "taken.pkg"]);
        // Changed since the scan.
        assert!(rename_one(
            copy(
                &f,
                "pkg",
                10,
                vec![d.join("a.pkg.0").to_string_lossy().into_owned()]
            ),
            &d,
            "b"
        )
        .is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_change_of_case_alone_is_a_rename() {
        let d = scratch("rename-case");
        let f = file(&d, "game.exfat", 10);
        let r = rename_one(copy(&f, "mount.exfat", 10, vec![]), &d, "Game")
            .unwrap_or_else(|e| panic!("{}", e.message));
        assert!(r.changed);
        assert_eq!(names_in(&d), vec!["Game.exfat"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_copy_on_a_server_is_renamed_there() {
        let (fs, root, at) = server(&[("a 100%25.pkg", PKG), ("b.pkg", PKG)]);
        blocking(move || {
            let path = format!("{root}/a 100%2525.pkg");
            let l = copy(&path, "pkg", PKG.len() as u64, vec![]);
            let req = RenameReq {
                path: path.clone(),
                name: "Game 50%".into(),
            };
            let (r, was) = rename_checked(
                &index(vec![("PPSA00001", l)]),
                std::slice::from_ref(&root),
                &req,
                &nothing_running(),
            )
            .unwrap_or_else(|e| panic!("{}", e.message));
            assert_eq!(was, Some(vec![path]));
            assert_eq!(r.name, "Game 50%.pkg");
            assert_eq!(r.path, format!("{root}/Game 50%25.pkg"));
            assert!(fs.bytes(&format!("{at}/a 100%25.pkg")).is_none());
            assert_eq!(
                fs.bytes(&format!("{at}/Game 50%.pkg")).as_deref(),
                Some(PKG)
            );
            // A taken name is refused on a server too.
            let refused = rename_checked(
                &index(vec![(
                    "PPSA00001",
                    copy(&r.path, "pkg", PKG.len() as u64, vec![]),
                )]),
                std::slice::from_ref(&root),
                &RenameReq {
                    path: r.path.clone(),
                    name: "b".into(),
                },
                &nothing_running(),
            )
            .unwrap_err();
            assert_eq!(refused.code, Some("exists"));
        })
        .await;
    }
}
