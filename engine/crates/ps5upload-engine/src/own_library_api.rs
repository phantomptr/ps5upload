//! One game's own system library, from a file the person brings.
//!
//! The helper lays a game's `fakelib/` over the system's libraries when the game starts
//! (payload/src/fakelib_overlay.c). These routes put one `.prx`/`.sprx` in that folder and take it
//! out again. Nothing here ships, downloads or names a source for a library.
//!
//! * `GET  /api/ps5/game-libraries?addr=&title_id=`: whether this game can take one, and which the
//!   person added.
//! * `POST /api/ps5/game-libraries/add?addr=&title_id=&name=` with the file as the body: looks only
//!   (is it a library, does the game ask for it, is there one by that name); with `confirm=1` it is
//!   added. One already there is replaced only with `replace=1`.
//! * `POST /api/ps5/game-libraries/remove` `{addr, title_id, name}`: back to what was there before.
//!
//! Only a game that plays from a folder: a package and a mounted disk image are read-only.
//!
//! What was added is written down in the game's own `fakelib/` ([`RECORD`]), so every device sees
//! the same list and it goes where the game goes. A library that was replaced is kept beside the
//! new one as `<name>.ps5u-orig`; no loader reads that name. A new file is written under
//! `<name>.ps5u-new`, checked, and then renamed over the old one: the game has either the old
//! library or the new one, never half of one. Every rename stays inside that one folder.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::fs_ops::{self, ListDirOptions, RegisteredApp};
use ps5upload_fpkg::library_names::{asks_for, Asks};
use ps5upload_fpkg::source::{SourceFile, SourceTree};
use serde::{Deserialize, Serialize};

use crate::{console_addr_or_default, missing_console_addr, required_console_addr, AppState};

/// The list of what was added, in the game's `fakelib/`.
const RECORD: &str = "ps5upload-added.json";
/// The library that was there before, beside the one that replaced it.
const KEPT: &str = ".ps5u-orig";
/// A library on its way in.
const INCOMING: &str = ".ps5u-new";
/// The largest library taken: what one console write takes (`LARGE_WRITE_MAX`).
const MAX_LIBRARY: usize = 32 << 20;
const MAX_NAME: usize = 64;
/// How long "does the game ask for it" may read the game before it is "could not check".
const LOOK_TIME: Duration = Duration::from_secs(60);
/// Where a game keeps its modules, beside its executable.
const MODULE_FOLDERS: &[&str] = &["sce_module", "prx", "Media/Modules", "Media/Plugins"];
/// More modules than this are not all read.
const MAX_MODULES: usize = 96;

/// ShadowMount+ takes the game's libraries from another folder than its `fakelib/`.
const OTHER_FOLDER: &str = "other_folder";

/// Why something was not done. `reason` is a stable code; the app words it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct LibraryRefusal {
    reason: &'static str,
    message: String,
}

fn refuse<T>(reason: &'static str, message: impl Into<String>) -> Result<T, LibraryRefusal> {
    Err(LibraryRefusal {
        reason,
        message: message.into(),
    })
}

/// The console did not do what was asked.
fn console(message: String) -> LibraryRefusal {
    LibraryRefusal {
        reason: "console",
        message,
    }
}

impl IntoResponse for LibraryRefusal {
    fn into_response(self) -> Response {
        let status = match self.reason {
            "bad_request" | "bad_name" | "not_a_library" => StatusCode::BAD_REQUEST,
            "too_large" => StatusCode::PAYLOAD_TOO_LARGE,
            "not_listed" => StatusCode::NOT_FOUND,
            "console" => StatusCode::BAD_GATEWAY,
            _ => StatusCode::CONFLICT,
        };
        crate::log_warn!("game libraries: {}: {}", self.reason, self.message);
        (
            status,
            Json(serde_json::json!({ "error": self.message, "reason": self.reason })),
        )
            .into_response()
    }
}

// ─── The file ────────────────────────────────────────────────────────────────

/// The library's file name out of what the browser called it: no folders, `.prx`/`.sprx` only,
/// plain characters, a sane length.
fn library_name(given: &str) -> Result<String, LibraryRefusal> {
    let base = given.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let plain = base
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+' | b'.'));
    let stem = base.rsplit_once('.').map_or("", |(stem, _)| stem);
    if !plain
        || base.contains("..")
        || stem.is_empty()
        || base.len() > MAX_NAME
        || !ps5upload_core::fakelibs::is_library_name(base)
    {
        return refuse("bad_name", "not the name of a .prx or .sprx library");
    }
    Ok(base.to_string())
}

/// A whole PS5 module (ELF or SELF) of a size that fits.
fn check_library(name: &str, bytes: &[u8]) -> Result<(), LibraryRefusal> {
    if bytes.len() > MAX_LIBRARY {
        return refuse(
            "too_large",
            format!("{name} is larger than {} MB", MAX_LIBRARY >> 20),
        );
    }
    match ps5upload_core::fakelibs::library_problem(name, bytes) {
        Some(why) => refuse("not_a_library", why),
        None => Ok(()),
    }
}

// ─── The game ────────────────────────────────────────────────────────────────

/// The folder the game plays from, or why it can take no library. `package`: its package is on a
/// drive (`None`: could not be told).
fn game_folder(
    package: Option<bool>,
    app: Option<&RegisteredApp>,
) -> Result<String, LibraryRefusal> {
    match package {
        Some(true) => {
            return refuse(
                "package",
                "the game is installed from a package, which cannot be changed",
            )
        }
        None => return Err(console("could not read how the game is installed".into())),
        Some(false) => {}
    }
    let Some(src) = app.map(|a| a.src.trim_end_matches('/')) else {
        return refuse("not_a_folder", "the game does not play from a folder");
    };
    if ps5upload_core::volumes::in_image_mount_root(src)
        || crate::game_doctor::is_image_source(src, app.is_some_and(|a| a.image_backed))
    {
        return refuse(
            "image",
            "the game plays from a disk image, which is read-only",
        );
    }
    let parts: Vec<&str> = src.split('/').skip(1).collect();
    let on_a_drive = match parts.as_slice() {
        ["data", rest @ ..] => !rest.is_empty(),
        ["mnt", drive, rest @ ..] => {
            (drive.starts_with("ext") || drive.starts_with("usb")) && !rest.is_empty()
        }
        _ => false,
    };
    if !src.starts_with('/') || !on_a_drive || parts.iter().any(|p| matches!(*p, "" | "." | "..")) {
        return refuse("not_a_folder", "the game does not play from a folder");
    }
    Ok(src.to_string())
}

/// Where ShadowMount+ takes this game's libraries from before the game's own `fakelib/`.
fn ahead_of_fakelib(src: &str, title_id: &str) -> Vec<String> {
    let mut out = vec![format!("{src}/fakelib2")];
    let mut roots = vec!["/data/homebrew".to_string()];
    let mut dir = src;
    for _ in 0..2 {
        dir = dir.rsplit_once('/').map_or("", |(d, _)| d);
        if !dir.is_empty() && !roots.iter().any(|r| r == dir) {
            roots.push(dir.to_string());
        }
    }
    for root in roots {
        for lib in ["fakelib2", "fakelib"] {
            out.push(format!("{root}/backports/{title_id}/{lib}"));
        }
    }
    out
}

/// The game is not running, and the console said so.
fn not_running(
    list: &ps5upload_core::process_mgr::ProcessListResult,
    title_id: &str,
) -> Result<(), LibraryRefusal> {
    if list
        .processes
        .iter()
        .any(|p| p.title_id.eq_ignore_ascii_case(title_id))
    {
        return refuse("running", "the game is running: close it first");
    }
    if list.truncated || list.processes.is_empty() {
        return refuse(
            "running_unknown",
            "could not tell whether the game is running",
        );
    }
    Ok(())
}

fn read_processes(
    addr: &str,
) -> Result<ps5upload_core::process_mgr::ProcessListResult, LibraryRefusal> {
    ps5upload_core::process_mgr::process_list(addr).map_err(|e| LibraryRefusal {
        reason: "running_unknown",
        message: format!("could not tell whether the game is running: {e:#}"),
    })
}

/// The game's folder on the console now, or why it can take no library. `processes`: to know
/// whether ShadowMount+ runs.
fn locate(
    addr: &str,
    title_id: &str,
    processes: &ps5upload_core::process_mgr::ProcessListResult,
) -> Result<String, LibraryRefusal> {
    let apps = fs_ops::app_list_registered(addr)
        .map_err(|e| console(format!("{e:#}")))?
        .apps;
    let app = apps
        .iter()
        .find(|a| a.title_id.eq_ignore_ascii_case(title_id) && !a.src.is_empty());
    let src = game_folder(
        crate::pkg_install::base_package_on_disk(addr, title_id),
        app,
    )?;
    // Still registered, but deleted or on a drive that is not in: an add would make the folder anew.
    if !fs_ops::fs_exists(addr, &format!("{src}/eboot.bin"))
        .map_err(|e| console(format!("{e:#}")))?
    {
        return refuse("not_a_folder", format!("the game is not in {src}"));
    }
    let shadowmount = processes.processes.iter().any(|p| {
        [&p.name, &p.comm]
            .iter()
            .any(|n| n.to_ascii_lowercase().contains("shadowmount"))
    });
    if shadowmount {
        for path in ahead_of_fakelib(&src, title_id) {
            if fs_ops::fs_exists(addr, &path).map_err(|e| console(format!("{e:#}")))? {
                return refuse(
                    OTHER_FOLDER,
                    format!("ShadowMount+ takes this game's libraries from {path}"),
                );
            }
        }
    }
    Ok(src)
}

// ─── The game's fakelib folder ───────────────────────────────────────────────

/// What is done to the console's files, so the steps are testable without one.
trait Files {
    /// The files in a folder with their sizes; `None` when the folder is not there.
    fn list(&self, dir: &str) -> Result<Option<Vec<(String, u64)>>, String>;
    /// BLAKE3 of a file that is there.
    fn hash(&self, path: &str) -> Result<String, String>;
    fn read(&self, path: &str, size: u64) -> Result<Vec<u8>, String>;
    /// Written whole or not at all.
    fn write(&self, path: &str, bytes: &[u8]) -> Result<(), String>;
    /// A rename inside one folder that replaces what is there.
    fn rename(&self, from: &str, to: &str) -> Result<(), String>;
    /// One file, or a folder that was just seen empty.
    fn delete(&self, path: &str) -> Result<(), String>;
    fn mkdir(&self, path: &str) -> Result<(), String>;
}

struct Live<'a>(&'a str);

fn listing(addr: &str, dir: &str) -> anyhow::Result<Vec<fs_ops::DirEntry>> {
    crate::disk_usage::list_all(|offset| {
        fs_ops::list_dir(addr, dir, ListDirOptions { offset, limit: 256 })
            .map(|l| (l.entries, l.truncated))
    })
}

impl Files for Live<'_> {
    fn list(&self, dir: &str) -> Result<Option<Vec<(String, u64)>>, String> {
        // Only "not there" is None: a console that did not answer is an error.
        if !fs_ops::fs_exists(self.0, dir).map_err(|e| format!("{dir}: {e:#}"))? {
            return Ok(None);
        }
        let entries = listing(self.0, dir).map_err(|e| format!("{dir}: {e:#}"))?;
        Ok(Some(
            entries.into_iter().map(|e| (e.name, e.size)).collect(),
        ))
    }
    fn hash(&self, path: &str) -> Result<String, String> {
        fs_ops::fs_hash(self.0, path)
            .map(|h| h.hash.to_ascii_lowercase())
            .map_err(|e| format!("{path}: {e:#}"))
    }
    fn read(&self, path: &str, size: u64) -> Result<Vec<u8>, String> {
        fs_ops::fs_read_whole(self.0, path, size).map_err(|e| format!("{path}: {e:#}"))
    }
    fn write(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        ps5upload_core::diagnostics::fs_write_bytes_large(self.0, path, bytes, false)
            .map(|_| ())
            .map_err(|e| format!("{path}: {e:#}"))
    }
    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        fs_ops::fs_move_with_timeout(self.0, from, to, true, None)
            .map_err(|e| format!("{from}: {e:#}"))
    }
    fn delete(&self, path: &str) -> Result<(), String> {
        fs_ops::fs_delete(self.0, path).map_err(|e| format!("{path}: {e:#}"))
    }
    fn mkdir(&self, path: &str) -> Result<(), String> {
        fs_ops::fs_mkdir(self.0, path).map_err(|e| format!("{path}: {e:#}"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Entry {
    name: String,
    size: u64,
    /// BLAKE3 of the file the person added. Two while one of theirs takes another's place, so a
    /// change that stops halfway is still known as theirs.
    hashes: Vec<String>,
    /// BLAKE3 of the library that was there before, kept as `<name>.ps5u-orig`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    original: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
struct Record {
    /// The game had no `fakelib/`: an empty one goes with the last library.
    made_folder: bool,
    libraries: Vec<Entry>,
}

/// A library the person added, as the app shows it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct AddedLibrary {
    name: String,
    size: u64,
    /// The game had one by this name, which Remove puts back.
    replaced: bool,
    /// It is not the file that was added any more, while the kept original still is there.
    changed: bool,
}

/// What a game's folder holds under one library's name.
#[derive(Debug, PartialEq, Eq)]
enum Now {
    Absent,
    /// The file the person added.
    Theirs,
    /// Something else, by its hash.
    Other(String),
}

struct Folder<'a> {
    files: &'a dyn Files,
    dir: String,
    /// `None`: there is no such folder.
    names: Option<Vec<(String, u64)>>,
    record: Record,
}

impl<'a> Folder<'a> {
    fn open(files: &'a dyn Files, src: &str) -> Result<Self, LibraryRefusal> {
        let dir = format!("{src}/fakelib");
        let names = files.list(&dir).map_err(console)?;
        let mut record = Record {
            made_folder: names.is_none(),
            libraries: Vec::new(),
        };
        let listed = names.iter().flatten().find(|(n, _)| n == RECORD);
        if let Some((_, size)) = listed {
            let path = format!("{dir}/{RECORD}");
            let bytes = files.read(&path, (*size).min(1 << 20)).map_err(console)?;
            // One that cannot be read is never written over: it knows what to put back.
            record = serde_json::from_slice(&bytes)
                .map_err(|e| console(format!("{path} could not be read: {e}")))?;
            // Its names become paths: only ones this module could have written.
            record
                .libraries
                .retain(|l| library_name(&l.name).is_ok_and(|n| n == l.name));
        }
        Ok(Self {
            files,
            dir,
            names,
            record,
        })
    }

    fn path(&self, name: &str) -> String {
        format!("{}/{name}", self.dir)
    }

    /// The name as the folder spells it: on an exFAT drive another case is the same file.
    fn listed(&self, name: &str) -> Option<&(String, u64)> {
        self.names
            .iter()
            .flatten()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
    }

    fn entry(&self, name: &str) -> Option<&Entry> {
        self.record
            .libraries
            .iter()
            .find(|l| l.name.eq_ignore_ascii_case(name))
    }

    fn now(&self, entry: &Entry) -> Result<Now, LibraryRefusal> {
        if self.listed(&entry.name).is_none() {
            return Ok(Now::Absent);
        }
        let hash = self.files.hash(&self.path(&entry.name)).map_err(console)?;
        Ok(if entry.hashes.contains(&hash) {
            Now::Theirs
        } else {
            Now::Other(hash)
        })
    }

    /// The kept original's hash, when there is one.
    fn kept(&self, name: &str) -> Result<Option<String>, LibraryRefusal> {
        let kept = format!("{name}{KEPT}");
        match self.listed(&kept) {
            Some(_) => self
                .files
                .hash(&self.path(&kept))
                .map(Some)
                .map_err(console),
            None => Ok(None),
        }
    }

    fn write_record(&self, record: &Record) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(record).map_err(|e| e.to_string())?;
        self.files.write(&self.path(RECORD), &bytes)
    }

    fn added(&self) -> Result<Vec<AddedLibrary>, LibraryRefusal> {
        let mut out = Vec::new();
        for entry in &self.record.libraries {
            let changed = match self.now(entry)? {
                Now::Theirs => false,
                // Nothing of theirs is left unless an original waits to go back.
                Now::Absent => match self.kept(&entry.name)? {
                    Some(_) => true,
                    None => continue,
                },
                Now::Other(now) => match self.kept(&entry.name)? {
                    Some(kept) if kept != now => true,
                    _ => continue,
                },
            };
            out.push(AddedLibrary {
                name: entry.name.clone(),
                size: entry.size,
                replaced: entry.original.is_some(),
                changed,
            });
        }
        Ok(out)
    }

    /// Writes `record`, or takes it away when nothing is left in it, and then the folder too when
    /// it was made for it and is empty.
    fn settle(&self, record: &Record) -> Result<(), String> {
        if !record.libraries.is_empty() {
            return self.write_record(record);
        }
        let names = self.files.list(&self.dir)?.unwrap_or_default();
        if names.iter().any(|(n, _)| n == RECORD) {
            self.files.delete(&self.path(RECORD))?;
        }
        // Asked again right before: the delete takes a folder with all that is in it.
        if record.made_folder && self.files.list(&self.dir)?.is_some_and(|n| n.is_empty()) {
            self.files.delete(&self.dir)?;
        }
        Ok(())
    }
}

/// Puts `bytes` in the game at `src` as `name`. `ready` says whether the game still may be touched
/// (it is not running); it is asked again right before the one rename that changes the game.
fn add(
    files: &dyn Files,
    src: &str,
    name: &str,
    bytes: &[u8],
    replace: bool,
    ready: &dyn Fn() -> Result<(), LibraryRefusal>,
) -> Result<(), LibraryRefusal> {
    let folder = Folder::open(files, src)?;
    let listed = folder.listed(name).cloned();
    let name = listed.as_ref().map_or(name, |(n, _)| n).to_string();
    let live = folder.path(&name);
    let (kept, incoming) = (
        folder.path(&format!("{name}{KEPT}")),
        folder.path(&format!("{name}{INCOMING}")),
    );
    let hash = blake3::hash(bytes).to_hex().to_string();
    let changed = || {
        refuse(
            "changed",
            format!("{name} was changed after it was added; what was there before is kept as {name}{KEPT}"),
        )
    };

    let mut entry = Entry {
        name: name.clone(),
        size: bytes.len() as u64,
        hashes: vec![hash.clone()],
        original: None,
    };
    // The library there now when it has to be kept: its size and its hash.
    let mut keep: Option<(u64, String)> = None;
    // What is there now, by its hash: what a stopped add checks before it tidies up.
    let mut before = None;
    if let Some((_, size)) = &listed {
        if !replace {
            return refuse("exists", format!("there already is a {name}"));
        }
        let now = files.hash(&live).map_err(console)?;
        before = Some(now.clone());
        let theirs = folder.entry(&name).filter(|e| e.hashes.contains(&now));
        if let Some(old) = theirs {
            entry.original = old.original.clone();
            entry.hashes.push(now);
        } else {
            // A kept copy of something else would be lost; one of this very file is a leftover.
            if folder.kept(&name)?.is_some_and(|k| k != now) {
                return changed();
            }
            if *size > MAX_LIBRARY as u64 {
                return refuse(
                    "too_large",
                    format!("the {name} that is there is too large to keep"),
                );
            }
            entry.original = Some(now.clone());
            keep = Some((*size, now));
        }
    } else if folder.kept(&name)?.is_some() {
        return changed();
    }

    let mut record = folder.record.clone();
    record
        .libraries
        .retain(|l| !l.name.eq_ignore_ascii_case(&name));
    record.libraries.push(entry);

    let put = || -> Result<(), LibraryRefusal> {
        if folder.names.is_none() {
            files.mkdir(&folder.dir).map_err(console)?;
        }
        if let Some((size, want)) = &keep {
            let old = files.read(&live, *size).map_err(console)?;
            // Another device's add may have got in since the hash: its file must not take the
            // place of the kept original.
            if blake3::hash(&old).to_hex().as_str() != want {
                return Err(console(format!("{name} changed while it was read")));
            }
            files.write(&kept, &old).map_err(console)?;
            if files.hash(&kept).map_err(console)? != *want {
                return Err(console(format!("the copy of {name} came out different")));
            }
        }
        files.write(&incoming, bytes).map_err(console)?;
        if files.hash(&incoming).map_err(console)? != hash {
            return Err(console(format!("{name} arrived different")));
        }
        // Written down first: a rename whose answer is lost is then still known.
        folder.write_record(&record).map_err(console)?;
        ready()?;
        match files.rename(&incoming, &live) {
            Ok(()) => Ok(()),
            // It may have happened all the same.
            Err(_) if files.hash(&live).is_ok_and(|h| h == hash) => Ok(()),
            Err(e) => Err(console(e)),
        }
    };
    if let Err(why) = put() {
        undo_add(&folder, &name, before.as_ref(), keep.is_some());
        return Err(why);
    }
    if let Some(mine) = record.libraries.last_mut().filter(|l| l.hashes.len() > 1) {
        mine.hashes.truncate(1);
        // The longer list says the same, so this may fail.
        let _ = folder.write_record(&record);
    }
    Ok(())
}

/// After an add that stopped before its rename: its own files go and the list is as it was. Only
/// when the library itself is seen to be as it was (`before`, by its hash; `None`: none there): a
/// rename whose answer was lost has happened, and then the list and the kept original are right.
/// Best effort: what stays when the console is gone has names nothing loads, and [`Folder::added`]
/// and the next add see through it.
fn undo_add(folder: &Folder, name: &str, before: Option<&String>, kept_now: bool) {
    let files = folder.files;
    let Ok(here) = files.list(&folder.dir) else {
        return;
    };
    let there = |n: &str| here.iter().flatten().any(|(h, _)| h == n);
    let as_it_was = match before {
        Some(before) => files
            .hash(&folder.path(name))
            .is_ok_and(|now| now == *before),
        None => !there(name),
    };
    if !as_it_was || here.is_none() {
        return;
    }
    let (kept, incoming) = (format!("{name}{KEPT}"), format!("{name}{INCOMING}"));
    for (file, ours) in [(incoming, true), (kept, kept_now)] {
        if ours && there(&file) {
            let _ = files.delete(&folder.path(&file));
        }
    }
    let _ = folder.settle(&folder.record);
}

/// Takes the library `name` out again and puts back what was there before.
/// `ready`: as for [`add`], asked right before the change.
fn remove(
    files: &dyn Files,
    src: &str,
    name: &str,
    ready: &dyn Fn() -> Result<(), LibraryRefusal>,
) -> Result<(), LibraryRefusal> {
    let folder = Folder::open(files, src)?;
    let Some(entry) = folder.entry(name) else {
        return refuse("not_listed", format!("{name} was not added here"));
    };
    let live = folder.path(&entry.name);
    let kept_path = folder.path(&format!("{}{KEPT}", entry.name));
    let kept = folder.kept(&entry.name)?;
    let changed = || {
        refuse(
            "changed",
            format!("{} was changed after it was added", entry.name),
        )
    };
    let put_back = |want: &str| match files.rename(&kept_path, &live) {
        Ok(()) => Ok(()),
        Err(_) if files.hash(&live).is_ok_and(|h| h == want) => Ok(()),
        Err(e) => Err(console(e)),
    };
    let now = folder.now(entry)?;
    ready()?;
    match (now, &entry.original, &kept) {
        // The original is gone or is another file: taking this one out would leave neither.
        (Now::Theirs, Some(want), have) if have.as_ref() != Some(want) => return changed(),
        (Now::Theirs, Some(want), _) => put_back(want)?,
        (Now::Theirs, None, _) => files.delete(&live).map_err(console)?,
        (Now::Absent, _, Some(have)) => put_back(have)?,
        (Now::Other(now), _, Some(have)) if now != *have => return changed(),
        (Now::Other(_), _, Some(_)) => files.delete(&kept_path).map_err(console)?,
        (Now::Absent | Now::Other(_), _, None) => {}
    }
    let incoming = format!("{}{INCOMING}", entry.name);
    if folder.listed(&incoming).is_some() {
        let _ = files.delete(&folder.path(&incoming));
    }
    let mut record = folder.record.clone();
    record.libraries.retain(|l| l.name != entry.name);
    folder.settle(&record).map_err(console)
}

// ─── Does the game ask for it ────────────────────────────────────────────────

/// The game's modules, read where they are.
struct Modules<'a> {
    addr: &'a str,
    src: &'a str,
    files: Vec<SourceFile>,
}

impl SourceTree for Modules<'_> {
    fn files(&self) -> &[SourceFile] {
        &self.files
    }
    fn read(&mut self, path: &str) -> ps5upload_fpkg::Result<Vec<u8>> {
        self.read_range(path, 0, MAX_LIBRARY)
    }
    fn read_range(
        &mut self,
        path: &str,
        offset: u64,
        len: usize,
    ) -> ps5upload_fpkg::Result<Vec<u8>> {
        let full = format!("{}/{path}", self.src);
        let mut out = Vec::new();
        while out.len() < len {
            let want = (len - out.len()).min(1 << 20) as u64;
            let piece = fs_ops::fs_read(self.addr, &full, offset + out.len() as u64, want)
                .map_err(|e| ps5upload_fpkg::Error::Format(format!("{full}: {e:#}")))?;
            if piece.is_empty() {
                break;
            }
            out.extend_from_slice(&piece);
        }
        out.truncate(len);
        Ok(out)
    }
    fn describe(&self) -> String {
        self.src.to_string()
    }
}

/// Looks in the game's executable and modules; `yes`, `no` or `unknown`.
fn game_asks(addr: &str, src: &str, name: &str) -> &'static str {
    let _deadline = ps5upload_core::mgmt::scoped_deadline(Instant::now() + LOOK_TIME);
    let mut files = Vec::new();
    let mut all = true;
    for sub in std::iter::once("").chain(MODULE_FOLDERS.iter().copied()) {
        let dir = format!("{src}/{sub}");
        let entries = match listing(addr, dir.trim_end_matches('/')) {
            Ok(entries) => entries,
            Err(e) => {
                all &= !sub.is_empty() && fs_ops::is_not_found(&format!("{e:#}"));
                continue;
            }
        };
        files.extend(
            entries
                .into_iter()
                .filter(|e| e.kind == "file")
                .map(|e| SourceFile {
                    path: if sub.is_empty() {
                        e.name
                    } else {
                        format!("{sub}/{}", e.name)
                    },
                    size: e.size,
                }),
        );
    }
    files.retain(|f| {
        f.path.eq_ignore_ascii_case("eboot.bin")
            || ps5upload_core::fakelibs::is_library_name(
                f.path.rsplit('/').next().unwrap_or(&f.path),
            )
    });
    if files.len() > MAX_MODULES {
        files.sort_by_key(|f| !f.path.eq_ignore_ascii_case("eboot.bin"));
        files.truncate(MAX_MODULES);
        all = false;
    }
    match asks_for(&mut Modules { addr, src, files }, name) {
        Asks::Yes(_) => "yes",
        Asks::No if all => "no",
        Asks::No | Asks::Unknown => "unknown",
    }
}

// ─── Routes ──────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
pub(crate) struct LibrariesQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
}

#[derive(Serialize)]
pub(crate) struct LibrariesAnswer {
    title_id: String,
    /// A library can be added to this game.
    supported: bool,
    /// Why not: `package`, `image`, `not_a_folder`, `other_folder` (ShadowMount+ takes this game's
    /// libraries from another folder).
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    libraries: Vec<AddedLibrary>,
}

#[derive(Deserialize)]
pub(crate) struct AddQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    /// The file's name.
    name: String,
    /// `1`: add it. Otherwise nothing is changed and the answer says what was found.
    #[serde(default)]
    confirm: u8,
    /// `1`: replace a library that is there by this name; it is kept for Remove.
    #[serde(default)]
    replace: u8,
}

#[derive(Serialize)]
pub(crate) struct AddLibraryAnswer {
    /// The name it has, or would get, in the game.
    name: String,
    /// It was added.
    added: bool,
    /// There already is a library by this name.
    exists: bool,
    /// Whether the game asks for it: `yes`, `no`, or `unknown` when its files could not be read.
    /// Only in the look before (`confirm` not set).
    #[serde(skip_serializing_if = "Option::is_none")]
    asks: Option<&'static str>,
}

#[derive(Deserialize)]
pub(crate) struct RemoveLibraryBody {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    name: String,
}

fn title(id: &str) -> Result<String, LibraryRefusal> {
    let id = id.trim().to_ascii_uppercase();
    if !ps5upload_core::title_restore::valid_title_id(&id) {
        return refuse("bad_request", "title_id is not a title id");
    }
    if !id.starts_with("PPSA") {
        return refuse("not_a_folder", "this is for PS5 games only");
    }
    Ok(id)
}

/// One change to a game's libraries at a time.
static CHANGING: Mutex<()> = Mutex::new(());

/// Runs `work` off the async threads and answers with what it found or why not.
async fn run<T: Serialize + Send + 'static>(
    work: impl FnOnce() -> Result<T, LibraryRefusal> + Send + 'static,
) -> Response {
    match tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|e| Err(console(e.to_string())))
    {
        Ok(answer) => Json(answer).into_response(),
        Err(why) => why.into_response(),
    }
}

/// A process list that names nothing: [`locate`] then takes ShadowMount+ as not running.
fn no_processes() -> ps5upload_core::process_mgr::ProcessListResult {
    ps5upload_core::process_mgr::ProcessListResult {
        processes: Vec::new(),
        truncated: false,
    }
}

/// `GET /api/ps5/game-libraries?addr=&title_id=`: whether the person can add a system library of
/// their own to this game (only a PS5 game that plays from a folder), and the ones they added.
pub(crate) async fn libraries(
    State(state): State<AppState>,
    Query(q): Query<LibrariesQuery>,
) -> Response {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let id = match title(&q.title_id) {
        Ok(id) => id,
        Err(why) if why.reason == "bad_request" => return why.into_response(),
        Err(why) => {
            return Json(LibrariesAnswer {
                title_id: q.title_id,
                supported: false,
                reason: Some(why.reason),
                libraries: Vec::new(),
            })
            .into_response()
        }
    };
    run(move || {
        // Whether ShadowMount+ runs only decides a refusal: a list that cannot be read is none.
        let processes = read_processes(&addr).unwrap_or_else(|_| no_processes());
        let (src, reason) = match locate(&addr, &id, &processes) {
            Ok(src) => (Some(src), None),
            Err(why) if why.reason == "console" => return Err(why),
            // What was added before is still listed, to be taken out.
            Err(why) if why.reason == OTHER_FOLDER => {
                (locate(&addr, &id, &no_processes()).ok(), Some(why.reason))
            }
            Err(why) => (None, Some(why.reason)),
        };
        let libraries = match src {
            Some(src) => Folder::open(&Live(&addr), &src)?.added()?,
            None => Vec::new(),
        };
        Ok(LibrariesAnswer {
            title_id: id,
            supported: reason.is_none(),
            reason,
            libraries,
        })
    })
    .await
}

/// `POST /api/ps5/game-libraries/add?addr=&title_id=&name=` with the person's own `.prx`/`.sprx`
/// file as the body (32 MB at most). Without `confirm=1` nothing changes: the answer says whether
/// the game asks for this library and whether there is one by that name. With it the file goes in
/// the game's `fakelib` folder; one already there is replaced only with `replace=1`, and kept.
/// Refused while the game runs. `{error, reason}` otherwise: `bad_name`, `not_a_library`,
/// `too_large`, `running`, `running_unknown`, `exists`, `changed`, `package`, `image`,
/// `not_a_folder`, `other_folder`, `console`.
pub(crate) async fn add_library(
    State(_state): State<AppState>,
    Query(q): Query<AddQuery>,
    body: Bytes,
) -> Response {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let checked = title(&q.title_id).and_then(|id| {
        let name = library_name(&q.name)?;
        check_library(&name, &body)?;
        Ok((id, name))
    });
    let (id, name) = match checked {
        Ok(v) => v,
        Err(why) => return why.into_response(),
    };
    let (confirm, replace) = (q.confirm == 1, q.replace == 1);
    let Some(busy) = crate::helper_stop::try_enter(&addr) else {
        return crate::helper_stop::stopping_refusal();
    };
    run(move || {
        let (_busy, addr) = (busy, addr.as_str());
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let processes = read_processes(addr)?;
        let src = locate(addr, &id, &processes)?;
        not_running(&processes, &id)?;
        let files = Live(addr);
        if !confirm {
            let folder = Folder::open(&files, &src)?;
            let there = folder.listed(&name).map(|(n, _)| n.clone());
            return Ok(AddLibraryAnswer {
                exists: there.is_some(),
                name: there.unwrap_or_else(|| name.clone()),
                added: false,
                asks: Some(game_asks(addr, &src, &name)),
            });
        }
        let ready = || not_running(&read_processes(addr)?, &id);
        add(&files, &src, &name, &body, replace, &ready)?;
        crate::folder_sizes::changed(addr, &[format!("{src}/fakelib")]);
        crate::log_info!("game libraries: {id}: added {name}");
        Ok(AddLibraryAnswer {
            name,
            added: true,
            exists: true,
            asks: None,
        })
    })
    .await
}

/// `POST /api/ps5/game-libraries/remove` `{addr, title_id, name}`: takes a library the person added
/// out of the game and puts back the one it replaced, if any. Refused while the game runs, and with
/// `changed` when something else has replaced the file since.
pub(crate) async fn remove_library(
    State(_state): State<AppState>,
    Json(req): Json<RemoveLibraryBody>,
) -> Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let (id, name) = match title(&req.title_id).and_then(|id| Ok((id, library_name(&req.name)?))) {
        Ok(v) => v,
        Err(why) => return why.into_response(),
    };
    let Some(busy) = crate::helper_stop::try_enter(&addr) else {
        return crate::helper_stop::stopping_refusal();
    };
    run(move || {
        let (_busy, addr) = (busy, addr.as_str());
        let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let processes = read_processes(addr)?;
        not_running(&processes, &id)?;
        let src = match locate(addr, &id, &processes) {
            // The folder that wins over this one is no reason to keep the library in.
            Err(why) if why.reason == OTHER_FOLDER => locate(addr, &id, &no_processes())?,
            other => other?,
        };
        let ready = || not_running(&read_processes(addr)?, &id);
        remove(&Live(addr), &src, &name, &ready)?;
        crate::folder_sizes::changed(addr, &[format!("{src}/fakelib")]);
        crate::log_info!("game libraries: {id}: removed {name}");
        Ok(serde_json::json!({ "ok": true }))
    })
    .await
}

#[cfg(test)]
#[path = "own_library_tests.rs"]
mod tests;
