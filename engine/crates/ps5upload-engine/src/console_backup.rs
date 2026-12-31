//! Backup & Restore (#707): the parts of a console worth having after it has been reset, in one
//! folder on this computer, and back onto the console.
//!
//! What is worth having is a short list on purpose ([`group_of`]). Saves, captures, payload settings
//! and homebrew come back and work. Installed games don't (copying `/user/app` back doesn't install
//! anything), and `/system_data` is the console's own state, which the helper refuses to write.
//!
//! Saves go through the Saves screen's own code, one `.zip` per game and user. A save can't be
//! copied back as plain files: it is encrypted for this console, and the account it belongs to is
//! in the save and in the console's save database. A reset console has new user numbers, so a save
//! usually goes back with [`save_copy::restore_to_user`], which needs that user's own save of the
//! game to put it in. A save with nowhere to go yet is reported, and restoring again later is safe.
//!
//! Trophies are copied and not put back: the files name the account they belong to, and what a PS5
//! does with a set that comes back has not been tried on one. So [`restorable`] leaves them out.
//!
//! Everything else goes over the engine's own transfer routes, as `save_backup` does: one transfer
//! path to trust. One run at a time. A folder that fails is noted and the rest carry on.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::saves::SaveEntry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::save_backup::{self, back_up_one, enc, folder_entries, get, list_saves, post};
use crate::save_copy;
use crate::save_layout::Arrange;
use crate::save_openable::Openable;

/// The manifest at the top of a backup folder.
const MANIFEST: &str = "backup.json";
const FORMAT: u32 = 1;
/// Under a backup folder: saves as zips, and everything else at its console path.
const SAVES_DIR: &str = "saves";
/// Where the saves a restore replaces are kept, inside the backup.
const BEFORE_RESTORE_DIR: &str = "before-restore";
const FILES_DIR: &str = "files";
/// Never reached in practice; a save's backups in this folder are never thrown away.
const KEEP_ALL: u32 = 1000;

pub const GROUP_SAVES: &str = "saves";
pub const GROUP_CAPTURES: &str = "captures";
pub const GROUP_SETTINGS: &str = "settings";
pub const GROUP_HOMEBREW: &str = "homebrew";
pub const GROUP_OTHER: &str = "other";
pub const GROUP_TROPHIES: &str = "trophies";

const CAPTURES_DIR: &str = "/user/av_contents";

const HOME: &str = "/user/home";
/// What a user has earned, in `/user/home/<user>`: PS5 games' sets (`trophies_api`), and PS4
/// games', which are encrypted and copied as they are.
const TROPHY_FOLDERS: &[&str] = &["trophy2", "trophy"];
const NO_TROPHY_RESTORE: &str =
    "Trophies can't be put back yet: it hasn't been tested on a PS5. They stay in the backup.";

/// Payloads' own folders in `/data`, kept apart from what takes real room.
const SETTINGS_FOLDERS: &[&str] = &[
    "etaHEN",
    "shadowmount",
    "ps5_autoloader",
    "pldmgr",
    "GoldHEN",
];

/// Left out of a backup after it's copied: logs and temporary files help nobody on a fresh console.
const NOT_WORTH_KEEPING: &[&str] = &["*.log", "*.log.old", "*.log.1", "*.tmp", "*.bak"];

/// Which group a folder in `/data` belongs to. `ps5upload` is this app's own, and it comes back
/// with the helper: its trust store can't be read, and its temporary packages aren't wanted.
pub fn group_of(data_folder: &str) -> Option<&'static str> {
    if data_folder == "ps5upload" || data_folder == "." || data_folder == ".." {
        return None;
    }
    if data_folder == "homebrew" {
        return Some(GROUP_HOMEBREW);
    }
    if SETTINGS_FOLDERS.contains(&data_folder) {
        return Some(GROUP_SETTINGS);
    }
    Some(GROUP_OTHER)
}

/// A folder of a group, with what the scan measured.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Folder {
    pub path: String,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub files: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Group {
    pub id: String,
    #[serde(default)]
    pub bytes: u64,
    /// Files, or saves for the saves group.
    #[serde(default)]
    pub items: u64,
    #[serde(default)]
    pub folders: Vec<Folder>,
}

/// One save in a backup.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedGame {
    pub title_id: String,
    pub user_id: u32,
    /// The save folder on the console it came from.
    pub path: String,
    /// The zip's name; it is in one of the folders under `saves/`.
    pub file: String,
    #[serde(default)]
    pub bytes: u64,
    /// Whether an openable copy of it is in the backup too (`save_openable`). Left out when those
    /// were switched off, the save needs none, or the backup is from before there were any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub openable: Option<bool>,
}

/// A user on the console when the backup was made, for matching them to a user on a reset console.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BackupUser {
    pub uid: u32,
    #[serde(default)]
    pub name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Manifest {
    pub format: u32,
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub made_at_ms: u64,
    #[serde(default)]
    pub host: String,
    /// The PS5 it was made on (its host-id), if it said: saves open only on that one.
    #[serde(default)]
    pub console: Option<String>,
    /// False until the last folder is done: a backup cut short says so.
    #[serde(default)]
    pub complete: bool,
    #[serde(default)]
    pub groups: Vec<Group>,
    #[serde(default)]
    pub saves: Vec<SavedGame>,
    #[serde(default)]
    pub users: Vec<BackupUser>,
    /// What couldn't be copied.
    #[serde(default)]
    pub failed: Vec<Outcome>,
}

/// What became of one folder or save.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Outcome {
    pub group: String,
    /// The console path, or a game's title id.
    pub item: String,
    /// `done`, `failed`, or `needs_save`: that user has no save of the game to put it in yet.
    pub result: String,
    /// Why it failed; with `done`, the files that were being written to the whole time, so their
    /// copies may mix old and new.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// A save that was backed up, but why without an openable copy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_openable: Option<String>,
}

fn outcome(group: &str, item: &str, r: Result<(), String>) -> Outcome {
    let (result, detail) = match r {
        Ok(()) => ("done", None),
        Err(e) if needs_a_save(&e) => ("needs_save", Some(e)),
        Err(e) => ("failed", Some(e)),
    };
    Outcome {
        group: group.into(),
        item: item.into(),
        result: result.into(),
        detail,
        no_openable: None,
    }
}

/// The refusals the person can do something about: a user with no save of the game yet
/// (`save_copy::no_target_save`), or with no save of any game (no save database to put it in).
fn needs_a_save(e: &str) -> bool {
    e.contains("has no save of")
        || e.contains("no save of this user")
        || e.contains("has no saved data on this PS5 yet")
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Status {
    /// `idle`, `scanning`, `backing_up`, `restoring`, `done`, `cancelled` or `failed`.
    pub state: String,
    /// What this run is or was: `scanning`, `backing_up` or `restoring`.
    pub kind: String,
    pub host: String,
    /// What it's on now, and how far through.
    pub current: String,
    pub step: u32,
    pub steps: u32,
    /// The running transfer's bytes, when it says.
    pub bytes: u64,
    pub total_bytes: u64,
    /// The scan's answer.
    pub groups: Vec<Group>,
    /// The backup folder made or read.
    pub dir: String,
    pub outcomes: Vec<Outcome>,
    /// How many of `outcomes` failed: a run that ended `done` can have left some behind.
    pub failed: usize,
    pub error: Option<String>,
}

impl Status {
    fn counted(mut self) -> Self {
        self.failed = self
            .outcomes
            .iter()
            .filter(|o| o.result == "failed")
            .count();
        self
    }
}

#[derive(Default)]
struct Shared {
    status: Status,
    job: Option<String>,
}

fn shared() -> &'static Mutex<Shared> {
    static S: OnceLock<Mutex<Shared>> = OnceLock::new();
    S.get_or_init(|| {
        Mutex::new(Shared {
            status: Status {
                state: "idle".into(),
                ..Status::default()
            },
            job: None,
        })
    })
}

static CANCEL: AtomicBool = AtomicBool::new(false);

fn update(f: impl FnOnce(&mut Status)) {
    f(&mut shared().lock().unwrap_or_else(|e| e.into_inner()).status);
}

fn stopped() -> Result<(), String> {
    if CANCEL.load(Ordering::Relaxed) {
        Err(CANCELLED.into())
    } else {
        Ok(())
    }
}

const CANCELLED: &str = "cancelled";

/// What ends a run with the backup left marked as cut short. Everything after a console goes to
/// rest would fail the same way, and a list of those hides the one thing to do.
const WENT_TO_REST: &str =
    "The PS5 went into rest mode, so this stopped. Wake it and run it again.";

/// Whether this failure ends the whole run rather than just this item.
fn run_over(result: &Result<(), String>) -> Option<String> {
    match result {
        Err(e) if e == CANCELLED => Some(CANCELLED.into()),
        Err(e) if e.to_ascii_lowercase().contains("rest mode") => Some(WENT_TO_REST.into()),
        _ => None,
    }
}

/// The pauses before a save or folder is copied again when the PS5 stopped answering, in seconds:
/// a link that breaks every few seconds is back at once, and a helper sent a moment ago gets its
/// minute.
const TRY_AGAIN_S: &[u64] = &[1, 2, 5, 10, 20, 30];

/// Copies one item (`copy`), again after a pause while the PS5 is not answering. `away`: the item
/// before this one waited in vain, so this one gets one try, or a PS5 that is off would cost a
/// minute for every save. Anything else that goes wrong, rest mode and a cancel are not waited for.
fn when_it_answers<T>(
    pauses: &[u64],
    away: &mut bool,
    pause: &dyn Fn(u64) -> Result<(), String>,
    mut copy: impl FnMut() -> Result<T, String>,
) -> Result<T, String> {
    let mut pauses = pauses.iter();
    loop {
        let e = match copy() {
            Ok(v) => {
                *away = false;
                return Ok(v);
            }
            Err(e) => e,
        };
        if run_over(&Err(e.clone())).is_some() || !crate::save_backup_pass::console_gone(&e) {
            return Err(e);
        }
        match pauses.next() {
            Some(s) if !*away => pause(*s)?,
            _ => {
                *away = true;
                return Err(e);
            }
        }
    }
}

/// Waits `seconds`, or until the run is cancelled.
fn pause(seconds: u64) -> Result<(), String> {
    for _ in 0..seconds * 4 {
        stopped()?;
        std::thread::sleep(Duration::from_millis(250));
    }
    stopped()
}

/// The console's own copies in a user's save folder, which it manages itself, aren't anyone's game.
pub fn is_a_game_save(title_id: &str) -> bool {
    !title_id.starts_with("sce_")
}

fn game_saves(host: &str) -> Result<Vec<SaveEntry>, String> {
    Ok(list_saves(host)?
        .into_iter()
        .filter(|s| is_a_game_save(&s.title_id))
        .collect())
}

/// Takes the one slot, or says what holds it. `work` runs on its own thread, and its result ends
/// the run however it went.
fn begin(
    state: &str,
    host: &str,
    work: impl FnOnce() -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    {
        let mut g = shared().lock().unwrap_or_else(|e| e.into_inner());
        if matches!(
            g.status.state.as_str(),
            "scanning" | "backing_up" | "restoring"
        ) {
            return Err("A backup or restore is already running.".into());
        }
        g.status = Status {
            state: state.into(),
            kind: state.into(),
            host: host.into(),
            ..Status::default()
        };
        g.job = None;
    }
    CANCEL.store(false, Ordering::Relaxed);
    std::thread::spawn(move || {
        // A panic mustn't leave the slot taken until the engine restarts.
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
            .unwrap_or_else(|_| Err("the run stopped unexpectedly".into()));
        update(|s| {
            s.current.clear();
            match r {
                Ok(()) => s.state = "done".into(),
                Err(e) if e == CANCELLED => s.state = "cancelled".into(),
                Err(e) => {
                    s.state = "failed".into();
                    s.error = Some(e);
                }
            }
        });
    });
    Ok(())
}

/// Waits for a transfer, showing its bytes and passing a cancel on. A job cancelled by someone else
/// ends the run the same way.
fn follow_job(job: &str) -> Result<Value, String> {
    shared().lock().unwrap_or_else(|e| e.into_inner()).job = Some(job.to_string());
    loop {
        if CANCEL.load(Ordering::Relaxed) {
            let _ = post(&format!("/api/jobs/{job}/cancel"), json!({}));
            return Err(CANCELLED.into());
        }
        let v = get(&format!("/api/jobs/{job}"))?;
        let n = |k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
        update(|s| {
            s.bytes = n("bytes_sent").max(n("bytes_received"));
            s.total_bytes = n("total_bytes");
        });
        match v.get("status").and_then(Value::as_str) {
            Some("done") => return Ok(v),
            Some("failed") => {
                return Err(v
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("transfer failed")
                    .to_string())
            }
            Some("cancelled") => return Err(CANCELLED.into()),
            _ => std::thread::sleep(Duration::from_millis(500)),
        }
    }
}

// ── scan ────────────────────────────────────────────────────────────────

/// The size of a folder on the console: `(bytes, files)`, or None if it isn't there.
fn measure(host: &str, path: &str) -> Result<Option<(u64, u64)>, String> {
    let started = loop {
        match post("/api/ps5/disk-usage", json!({ "addr": host, "path": path })) {
            Ok(v) => break v,
            // Another screen is measuring this console: it finishes, or nobody watches it and it
            // is abandoned within a minute.
            Err(e) if e == "disk_usage_busy" => {
                stopped()?;
                std::thread::sleep(Duration::from_secs(2));
            }
            Err(e) => return Err(e),
        }
    };
    let id = started
        .get("id")
        .and_then(Value::as_str)
        .ok_or("the walk did not start")?
        .to_string();
    loop {
        if CANCEL.load(Ordering::Relaxed) {
            let _ = post(&format!("/api/ps5/disk-usage/{id}/cancel"), json!({}));
            return Err(CANCELLED.into());
        }
        let v = get(&format!("/api/ps5/disk-usage/{id}"))?;
        match v.get("state").and_then(Value::as_str) {
            Some("running") => std::thread::sleep(Duration::from_millis(400)),
            Some("done") => {
                let tree = v.get("tree").cloned().unwrap_or(Value::Null);
                let n = |k: &str| tree.get(k).and_then(Value::as_u64).unwrap_or(0);
                return Ok(Some((n("bytes"), n("files"))));
            }
            // A folder this console doesn't have, or can't list.
            _ => return Ok(None),
        }
    }
}

/// The folders of `/data` with the group each is in. Only folders: every payload keeps its things
/// in one, and a restore works on folders.
fn data_folders(host: &str) -> Result<Vec<(String, &'static str)>, String> {
    // Never an empty list for a listing that failed: the backup then said "complete" without them.
    let entries = folder_entries(host, "/data")
        .map_err(|e| format!("the folders in /data could not be listed: {e}"))?;
    let mut out: Vec<(String, &'static str)> = entries
        .iter()
        .filter(|e| e.get("kind").and_then(Value::as_str) == Some("dir"))
        .filter_map(|e| e.get("name").and_then(Value::as_str))
        .filter_map(|name| group_of(name).map(|g| (format!("/data/{name}"), g)))
        .collect();
    out.sort();
    Ok(out)
}

/// The trophy folders of every user. `list` lists a console folder.
fn trophy_folders(
    list: &dyn Fn(&str) -> Result<Vec<Value>, String>,
) -> Result<Vec<(String, &'static str)>, String> {
    let dirs = |path: &str| -> Result<Vec<String>, String> {
        Ok(list(path)
            .map_err(|e| format!("{path} could not be listed: {e}"))?
            .iter()
            .filter(|e| e.get("kind").and_then(Value::as_str) == Some("dir"))
            .filter_map(|e| e.get("name").and_then(Value::as_str).map(str::to_string))
            .collect())
    };
    let mut out = Vec::new();
    for user in dirs(HOME)? {
        if user.len() != 8 || !user.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let home = format!("{HOME}/{user}");
        for name in dirs(&home)? {
            if TROPHY_FOLDERS.contains(&name.as_str()) {
                out.push((format!("{home}/{name}"), GROUP_TROPHIES));
            }
        }
    }
    out.sort();
    Ok(out)
}

fn scan(host: &str) -> Result<(), String> {
    let mut wanted: Vec<(String, &'static str)> = vec![(CAPTURES_DIR.to_string(), GROUP_CAPTURES)];
    wanted.extend(data_folders(host)?);
    // Only their size is asked here; a backup says so when they can't be read.
    wanted.extend(trophy_folders(&|p| folder_entries(host, p)).unwrap_or_default());
    update(|s| s.steps = wanted.len() as u32 + 1);

    let saves = game_saves(host).unwrap_or_default();
    let mut groups: BTreeMap<&'static str, Group> = BTreeMap::new();
    for id in [
        GROUP_SAVES,
        GROUP_CAPTURES,
        GROUP_SETTINGS,
        GROUP_HOMEBREW,
        GROUP_OTHER,
        GROUP_TROPHIES,
    ] {
        groups.insert(
            id,
            Group {
                id: id.into(),
                ..Group::default()
            },
        );
    }
    if let Some(g) = groups.get_mut(GROUP_SAVES) {
        g.items = saves.len() as u64;
        g.bytes = saves.iter().map(|s| s.size.max(0) as u64).sum();
    }
    update(|s| {
        s.step = 1;
        s.groups = groups.values().cloned().collect();
    });
    for (i, (path, group)) in wanted.iter().enumerate() {
        stopped()?;
        update(|s| {
            s.step = i as u32 + 2;
            s.current = path.clone();
        });
        if let Some((bytes, files)) = measure(host, path)? {
            if let Some(g) = groups.get_mut(group) {
                g.bytes += bytes;
                g.items += files;
                g.folders.push(Folder {
                    path: path.clone(),
                    bytes,
                    files,
                });
            }
            update(|s| s.groups = groups.values().cloned().collect());
        }
    }
    Ok(())
}

// ── backup ──────────────────────────────────────────────────────────────

/// Where a console folder sits in a backup: its path under `files/`. None for a path that could
/// climb out of the backup, which a manifest edited by hand might hold, or a folder on the
/// console named to do it. A backslash is one: on Windows it separates folders too, so
/// `/data/..\..\x` (one name on the console) was a path out of the backup there.
pub fn local_path(root: &Path, console_path: &str) -> Option<PathBuf> {
    let rel = console_path.strip_prefix('/')?;
    if rel.is_empty()
        || rel.contains('\\')
        || rel
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return None;
    }
    Some(root.join(FILES_DIR).join(rel))
}

/// Whether a console path in a backup is a user's trophies.
fn is_trophies(console_path: &str) -> bool {
    console_path
        .strip_prefix(HOME)
        .and_then(|p| p.rsplit('/').next())
        .is_some_and(|name| TROPHY_FOLDERS.contains(&name))
}

/// A path a backup may put things in on the console: only what a backup can hold and a PS5 takes.
pub fn restorable(console_path: &str) -> bool {
    if console_path.contains('\\') || console_path.split('/').any(|p| p == "..") {
        return false;
    }
    if console_path == CAPTURES_DIR {
        return true;
    }
    console_path
        .strip_prefix("/data/")
        .is_some_and(|name| !name.contains('/') && group_of(name).is_some())
}

/// Removes what isn't worth keeping from a copied folder. Returns how many files went.
pub fn prune(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut gone = 0;
    for e in entries.flatten() {
        let p = e.path();
        // `file_type` doesn't follow a link, so nothing outside the backup is ever touched.
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_dir() {
            gone += prune(&p);
        } else if ps5upload_core::excludes::is_excluded(&p, NOT_WORTH_KEEPING)
            && std::fs::remove_file(&p).is_ok()
        {
            gone += 1;
        }
    }
    gone
}

fn write_manifest(root: &Path, m: &Manifest) -> Result<(), String> {
    let text = serde_json::to_vec_pretty(m).map_err(|e| e.to_string())?;
    let tmp = root.join(format!("{MANIFEST}.tmp"));
    // On the disk before it takes the name: a power loss right after must not leave an empty list.
    std::fs::write(&tmp, text)
        .and_then(|()| crate::save_backup::sync_file(&tmp))
        .and_then(|()| std::fs::rename(&tmp, root.join(MANIFEST)))
        .map_err(|e| crate::state_io::describe("the backup folder", root, &e))
}

/// The users on the console, by what the app's own Accounts screen reads.
fn users_of(host: &str) -> Vec<BackupUser> {
    get(&format!("/api/profile/info?addr={}", enc(host)))
        .ok()
        .and_then(|v| v.get("users").cloned())
        .and_then(|u| u.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|u| {
            Some(BackupUser {
                uid: u.get("uid")?.as_u64()? as u32,
                name: u
                    .get("username")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            })
        })
        .collect()
}

fn back_up(host: &str, dir: &str, wanted: &[String]) -> Result<(), String> {
    save_backup::writable(dir)?;
    let at = save_backup::now_ms();
    let root = Path::new(dir).join(format!("ps5-backup-{}", save_backup::stamp(at)));
    std::fs::create_dir_all(&root)
        .map_err(|e| crate::state_io::describe("the backup folder", &root, &e))?;
    update(|s| s.dir = root.to_string_lossy().into_owned());

    let has = |g: &str| wanted.iter().any(|w| w == g);
    let saves: Vec<SaveEntry> = if has(GROUP_SAVES) {
        when_it_answers(TRY_AGAIN_S, &mut false, &pause, || game_saves(host))?
    } else {
        Vec::new()
    };
    let mut folders: Vec<(String, &'static str)> = Vec::new();
    if has(GROUP_CAPTURES) {
        folders.push((CAPTURES_DIR.to_string(), GROUP_CAPTURES));
    }
    if [GROUP_SETTINGS, GROUP_HOMEBREW, GROUP_OTHER]
        .iter()
        .any(|g| has(g))
    {
        let found = when_it_answers(TRY_AGAIN_S, &mut false, &pause, || data_folders(host))?;
        folders.extend(found.into_iter().filter(|(_, g)| has(g)));
    }

    let mut no_trophies = None;
    if has(GROUP_TROPHIES) {
        // One group that can't be listed doesn't cost the person the rest.
        match when_it_answers(TRY_AGAIN_S, &mut false, &pause, || {
            trophy_folders(&|p| folder_entries(host, p))
        }) {
            Ok(found) => folders.extend(found),
            Err(e) => match run_over(&Err(e.clone())) {
                Some(why) => return Err(why),
                None => no_trophies = Some(e),
            },
        }
    }

    let mut m = Manifest {
        format: FORMAT,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        made_at_ms: at,
        host: host.to_string(),
        console: save_backup::console_identity(host),
        users: users_of(host),
        ..Manifest::default()
    };
    if let Some(e) = no_trophies {
        note(&mut m, GROUP_TROPHIES, HOME, Err(e), &[]);
    }
    write_manifest(&root, &m)?;
    update(|s| s.steps = (saves.len() + folders.len()) as u32);

    let saves_dir = root.join(SAVES_DIR);
    let saves_dir_s = saves_dir.to_string_lossy().into_owned();
    let open_too = save_backup::settings().asked_openable;
    let mut step = 0;
    let mut away = false;
    for entry in &saves {
        stopped()?;
        step += 1;
        update(|s| {
            s.step = step;
            s.current = entry.title_id.clone();
            s.bytes = 0;
            s.total_bytes = 0;
        });
        let made = when_it_answers(TRY_AGAIN_S, &mut away, &pause, || {
            save_backup::stoppable(
                || stopped().is_err(),
                || back_up_one(host, entry, &saves_dir_s, KEEP_ALL, None, &|| Ok(())),
            )
        });
        let result = match made {
            Ok(zip) => {
                m.saves.push(SavedGame {
                    title_id: entry.title_id.clone(),
                    user_id: entry.user_id as u32,
                    path: entry.path.clone(),
                    file: zip
                        .file_name()
                        .map(|f| f.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    bytes: entry.size.max(0) as u64,
                    openable: None,
                });
                Ok(())
            }
            Err(e) => Err(e),
        };
        if let Some(why) = run_over(&result) {
            return Err(why);
        }
        let saved = result.is_ok();
        note(&mut m, GROUP_SAVES, &entry.title_id, result, &[]);
        write_manifest(&root, &m)?;
        if saved {
            let openable = openable_copy(host, entry, &m, &saves_dir_s, open_too)?;
            if keep_openable(&mut m, openable) {
                write_manifest(&root, &m)?;
            }
        }
    }
    for (path, group) in &folders {
        stopped()?;
        step += 1;
        update(|s| {
            s.step = step;
            s.current = path.clone();
            s.bytes = 0;
            s.total_bytes = 0;
        });
        let copied = when_it_answers(TRY_AGAIN_S, &mut away, &pause, || {
            copy_down(host, &root, path)
        });
        let (result, changing) = match copied {
            Ok(changing) => (Ok(()), changing),
            Err(e) => (Err(e), Vec::new()),
        };
        if let Some(why) = run_over(&result) {
            return Err(why);
        }
        if result.is_ok() {
            add_folder(&mut m, group, path);
        }
        note(&mut m, group, path, result, &changing);
        write_manifest(&root, &m)?;
    }
    m.complete = true;
    write_manifest(&root, &m)
}

/// Makes the openable copy of the save `entry` just backed up (the last of `m.saves`), when `on`.
/// Err only for what ends the whole run: a cancel, or a PS5 that went to rest.
fn openable_copy(
    host: &str,
    entry: &SaveEntry,
    m: &Manifest,
    saves_dir: &str,
    on: bool,
) -> Result<Option<Openable>, String> {
    let Some(file) = m.saves.last().map(|s| s.file.clone()) else {
        return Ok(None);
    };
    let mut over = None;
    let reads_only = || save_backup::helper_reads_only(host);
    let openable = crate::save_openable::asked(on, entry, reads_only, || {
        let r = save_backup::stoppable(
            || stopped().is_err(),
            || {
                save_backup::export_decrypted_local(
                    host,
                    entry,
                    saves_dir,
                    Arrange::default(),
                    Some((&file, KEEP_ALL)),
                )
            },
        );
        over = run_over(&r.as_ref().map(|_| ()).map_err(Clone::clone));
        r
    });
    match over {
        Some(why) => Err(why),
        None => Ok(openable),
    }
}

/// Notes what became of the openable copy of the save backed up last; whether there was anything
/// to note.
fn keep_openable(m: &mut Manifest, openable: Option<Openable>) -> bool {
    let (Some(o), Some(s)) = (openable, m.saves.last_mut()) else {
        return false;
    };
    s.openable = Some(o.made);
    let why = o.why;
    update(|st| {
        if let Some(last) = st.outcomes.last_mut() {
            last.no_openable = why;
        }
    });
    true
}

/// Copies the console folder `path` into the backup. A file that was written to meanwhile is copied
/// again by itself; the ones that never held still are the answer.
fn copy_down(host: &str, root: &Path, path: &str) -> Result<Vec<String>, String> {
    let local = local_path(root, path).ok_or("not a path a backup can hold")?;
    let parent = local.parent().ok_or("not a path a backup can hold")?;
    std::fs::create_dir_all(parent)
        .map_err(|e| crate::state_io::describe("the backup folder", parent, &e))?;
    let mut changing = Vec::new();
    for file in copy_once(host, path, parent, "folder")? {
        let src = format!("{path}/{file}");
        let Some(dir) = local_path(root, &src).and_then(|l| l.parent().map(Path::to_path_buf))
        else {
            changing.push(file);
            continue;
        };
        let again = save_backup::until_still(Duration::from_secs(1), || {
            copy_once(host, &src, &dir, "file")
        });
        match again {
            Ok(c) if c.is_empty() => {}
            Err(e) if run_over(&Err(e.clone())).is_some() => return Err(e),
            // Still written to, or gone by now: the first copy is there.
            _ => changing.push(file),
        }
    }
    if !is_trophies(path) {
        prune(&local);
    }
    Ok(changing)
}

/// One copy of a file or folder into `dest`; the files that were written to while they were read.
fn copy_once(host: &str, src: &str, dest: &Path, kind: &str) -> Result<Vec<String>, String> {
    let start = post(
        "/api/transfer/download",
        json!({ "addr": host, "src_path": src, "dest_dir": dest.to_string_lossy(), "kind": kind }),
    )?;
    let job = start
        .get("job_id")
        .and_then(Value::as_str)
        .ok_or("download did not start")?;
    Ok(save_backup::changed_in(&follow_job(job)?))
}

fn add_folder(m: &mut Manifest, group: &str, path: &str) {
    let g = match m.groups.iter().position(|g| g.id == group) {
        Some(i) => &mut m.groups[i],
        None => {
            m.groups.push(Group {
                id: group.into(),
                ..Group::default()
            });
            m.groups.last_mut().expect("just pushed")
        }
    };
    g.folders.push(Folder {
        path: path.into(),
        ..Folder::default()
    });
}

fn note(
    m: &mut Manifest,
    group: &str,
    item: &str,
    result: Result<(), String>,
    changing: &[String],
) {
    let mut o = outcome(group, item, result);
    if o.result == "done" && !changing.is_empty() {
        o.detail = Some(changing.join(", "));
    }
    if o.result != "done" {
        m.failed.push(o.clone());
    }
    update(|s| s.outcomes.push(o));
}

// ── restore ─────────────────────────────────────────────────────────────

pub fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let path = dir.join(MANIFEST);
    let text = std::fs::read(&path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "This folder isn't a backup: it has no backup.json.".to_string()
        } else {
            crate::state_io::describe("the backup", &path, &e)
        }
    })?;
    let m: Manifest =
        serde_json::from_slice(&text).map_err(|e| format!("backup.json can't be read: {e}"))?;
    if m.format != FORMAT {
        return Err(format!(
            "This backup was made by a newer version of the app (format {}). Update the app first.",
            m.format
        ));
    }
    Ok(m)
}

/// `users` in a restore: leave this user's saves out.
pub const LEAVE_OUT: u32 = 0;

/// The user a save goes back to: the one the person chose, or the same user if they're here. The
/// number alone doesn't say so: a reset PS5 may have given it to someone else, whose saves this
/// would write over. So the name has to be the same too, where both are known.
pub fn target_user(
    from: u32,
    chosen: &BTreeMap<String, u32>,
    then: &[BackupUser],
    here: &[BackupUser],
) -> Option<u32> {
    if let Some(to) = chosen.get(&from.to_string()) {
        return (*to != LEAVE_OUT).then_some(*to);
    }
    let name = |list: &[BackupUser]| {
        list.iter()
            .find(|u| u.uid == from)
            .map(|u| u.name.trim().to_lowercase())
    };
    let now = name(here)?;
    let before = name(then).unwrap_or_default();
    (now.is_empty() || before.is_empty() || now == before).then_some(from)
}

/// The save's zip in a backup. `backup.json` only has its name, and since 13.0.7 it is not in the
/// game's folder itself but in one of the PS5's own (`<title>/PS5-<id>/`, save_layout.rs), so a
/// restore found no save at all. Looked for in every folder of the backup, so that the backups
/// people have work as they are. The name says game, user and time, so it is the right one
/// wherever it sits.
fn find_zip(saves: &Path, s: &SavedGame) -> Option<PathBuf> {
    /// `<user>/Encrypted/PS5/<title>/PS5-<id>` is the deepest there is.
    const DEPTH: usize = 6;
    fn look(dir: &Path, name: &str, depth: usize) -> Option<PathBuf> {
        let here = dir.join(name);
        if here.is_file() {
            return Some(here);
        }
        // Not through links: they lead out of the backup.
        let mut inside: Vec<PathBuf> = std::fs::read_dir(dir)
            .ok()?
            .flatten()
            .filter(|e| depth > 0 && e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .collect();
        inside.sort();
        inside.iter().find_map(|d| look(d, name, depth - 1))
    }
    look(&saves.join(&s.title_id), &s.file, DEPTH).or_else(|| look(saves, &s.file, DEPTH))
}

/// The zip of `s` in the backup folder `root`.
pub(crate) fn zip_of(root: &Path, s: &SavedGame) -> Option<PathBuf> {
    let ok = save_backup::plain(&s.title_id) && save_backup::plain(&s.file);
    ok.then(|| find_zip(&root.join(SAVES_DIR), s)).flatten()
}

/// The backups of the PS5 at `host` (its id `here`, when known) in `folder`, which is one itself or
/// the folder they were made in: each one's folder and the saves its list names.
pub(crate) fn backups_of(
    folder: &Path,
    host: &str,
    here: Option<&str>,
) -> Vec<(PathBuf, Vec<SavedGame>)> {
    // One backup picked last (to restore it) has the others beside it.
    let is_one = folder
        .file_name()
        .is_some_and(|n| n.to_string_lossy().starts_with("ps5-backup-"));
    let around = folder.parent().filter(|_| is_one).unwrap_or(folder);
    let inside = std::fs::read_dir(around)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("ps5-backup-"))
        .map(|e| e.path());
    std::iter::once(folder.to_path_buf())
        .chain(inside)
        .filter_map(|dir| {
            let m = read_manifest(&dir).ok()?;
            let ours = match (m.console.as_deref(), here) {
                (Some(made), Some(here)) => crate::save_layout::same_console_id(made, here),
                _ => m.host == host,
            };
            ours.then_some((dir, m.saves))
        })
        .collect()
}

fn restore_save(
    host: &str,
    root: &Path,
    s: &SavedGame,
    to: u32,
    live: &save_copy::Live<'_>,
) -> Result<(), String> {
    if !save_backup::plain(&s.title_id) || !save_backup::plain(&s.file) {
        return Err("unexpected backup name".into());
    }
    let saves = root.join(SAVES_DIR);
    let zip = find_zip(&saves, s).ok_or_else(|| {
        let at = saves.join(&s.title_id).join(&s.file);
        format!("no backup {}", at.display())
    })?;
    if to == s.user_id {
        // As every other restore the person asks for: a reset PS5 has no folder for the game yet,
        // and a save only shows once it is in the user's save database.
        let beside = Some(root.join(BEFORE_RESTORE_DIR));
        save_backup::restore_file(
            host,
            &s.title_id,
            &zip,
            &s.path,
            to,
            Some(s.user_id),
            beside,
            None,
        )
        // Their own save, so this only comes up when the PS5 has none of the game: said as what to
        // do about it.
        .map_err(|e| match e == save_copy::PS4_NOT_MADE_THEIRS {
            true => format!(
                "This user has no save of {} yet. Start the game once and save, then restore again.",
                s.title_id
            ),
            false => e,
        })
    } else {
        save_copy::restore_to_user(live, &s.title_id, &s.file, &zip, to)
            .map(|_| ())
            .map_err(|e| e.msg)
    }
}

fn restore(
    host: &str,
    dir: &str,
    wanted: &[String],
    chosen: &BTreeMap<String, u32>,
) -> Result<(), String> {
    let root = PathBuf::from(dir);
    let m = read_manifest(&root)?;
    update(|s| s.dir = dir.to_string());
    let has = |g: &str| wanted.iter().any(|w| w == g);

    let folders: Vec<(String, String)> = m
        .groups
        .iter()
        .filter(|g| has(&g.id))
        .flat_map(|g| g.folders.iter().map(|f| (g.id.clone(), f.path.clone())))
        .collect();
    // Those of a user the person left out are not even counted: with the same user on the PS5
    // they came back all the same (up to 14.0.9).
    let saves: Vec<&SavedGame> = m
        .saves
        .iter()
        .filter(|s| has(GROUP_SAVES) && chosen.get(&s.user_id.to_string()) != Some(&LEAVE_OUT))
        .collect();
    update(|s| s.steps = (folders.len() + saves.len()) as u32);

    // Settings and folders first: a payload's settings don't depend on anything, and a save may
    // need a game started first.
    let mut step = 0;
    for (group, path) in &folders {
        stopped()?;
        step += 1;
        update(|s| {
            s.step = step;
            s.current = path.clone();
            s.bytes = 0;
            s.total_bytes = 0;
        });
        let result = copy_up(host, &root, path);
        if let Some(why) = run_over(&result) {
            return Err(why);
        }
        let o = outcome(group, path, result);
        update(|s| s.outcomes.push(o));
    }
    if saves.is_empty() {
        return Ok(());
    }
    let here = users_of(host);
    let live = save_copy::Live::keeping_in(host, root.join(BEFORE_RESTORE_DIR));
    for s in saves {
        stopped()?;
        step += 1;
        update(|st| {
            st.step = step;
            st.current = s.title_id.clone();
            st.bytes = 0;
            st.total_bytes = 0;
        });
        let result = match target_user(s.user_id, chosen, &m.users, &here) {
            Some(to) => restore_save(host, &root, s, to, &live),
            None => Err("No user was chosen for this save.".to_string()),
        };
        if let Some(why) = run_over(&result) {
            return Err(why);
        }
        let o = outcome(GROUP_SAVES, &s.title_id, result);
        update(|st| st.outcomes.push(o));
    }
    Ok(())
}

fn copy_up(host: &str, root: &Path, path: &str) -> Result<(), String> {
    if is_trophies(path) {
        return Err(NO_TROPHY_RESTORE.into());
    }
    if !restorable(path) {
        return Err("This backup names a folder the app won't write to.".into());
    }
    let local = local_path(root, path).ok_or("not a path a backup can hold")?;
    if !local.is_dir() {
        return Err(format!("{} isn't in this backup", path));
    }
    let start = post(
        "/api/transfer/dir",
        json!({
            "addr": host,
            "src_dir": local.to_string_lossy(),
            "dest_root": path,
            "excludes": ps5upload_core::excludes::DEFAULT_EXCLUDES,
        }),
    )?;
    let job = start
        .get("job_id")
        .and_then(Value::as_str)
        .ok_or("upload did not start")?;
    follow_job(job).map(|_| ())
}

// ── routes ──────────────────────────────────────────────────────────────

fn answer(r: Result<(), String>) -> Response {
    match r {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::CONFLICT, Json(json!({ "error": e }))).into_response(),
    }
}

/// How long a backup or restore waits for the console: right after a connect the app still does
/// something there for a moment, and nobody can see what they should wait for.
const BUSY_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

fn refuse_while_busy(host: &str) -> Result<(), String> {
    refuse_unless_free(BUSY_WAIT, || save_backup::console_busy(host))
}

fn refuse_unless_free(wait: std::time::Duration, busy: impl Fn() -> bool) -> Result<(), String> {
    let until = std::time::Instant::now() + wait;
    while busy() {
        if std::time::Instant::now() >= until {
            return Err(
                "Something else is using this console. Wait for it to finish, then try again."
                    .into(),
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(250).min(wait));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct ScanBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
}

/// `POST /api/console-backup/scan` `{addr}`: what could be backed up, and how big. Follow it on
/// `/status`.
pub async fn post_scan(Json(b): Json<ScanBody>) -> Response {
    let host = b.addr.trim().to_string();
    let h = host.clone();
    answer(begin("scanning", &host, move || scan(&h)))
}

#[derive(Deserialize)]
pub struct BackupBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    /// A folder on the computer the engine runs on; the backup is a new folder inside it.
    pub dir: String,
    pub groups: Vec<String>,
}

/// `POST /api/console-backup/backup` `{addr, dir, groups}`.
pub async fn post_backup(Json(b): Json<BackupBody>) -> Response {
    let host = b.addr.trim().to_string();
    let h = host.clone();
    let r = tokio::task::spawn_blocking(move || {
        refuse_while_busy(&h)?;
        let host = h.clone();
        begin("backing_up", &h, move || {
            back_up(&host, b.dir.trim(), &b.groups)
        })
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    answer(r)
}

#[derive(Deserialize)]
pub struct InspectBody {
    pub dir: String,
}

/// `POST /api/console-backup/inspect` `{dir}`: what a backup folder holds.
pub async fn post_inspect(Json(b): Json<InspectBody>) -> Response {
    match read_manifest(Path::new(b.dir.trim())) {
        Ok(m) => Json(m).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

#[derive(Deserialize)]
pub struct RestoreBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub dir: String,
    pub groups: Vec<String>,
    /// For saves: the user number in the backup to the user here it goes to.
    #[serde(default)]
    pub users: BTreeMap<String, u32>,
}

/// `POST /api/console-backup/restore` `{addr, dir, groups, users}`.
pub async fn post_restore(Json(b): Json<RestoreBody>) -> Response {
    let host = b.addr.trim().to_string();
    let h = host.clone();
    let r = tokio::task::spawn_blocking(move || {
        refuse_while_busy(&h)?;
        let host = h.clone();
        begin("restoring", &h, move || {
            restore(&host, b.dir.trim(), &b.groups, &b.users)
        })
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    answer(r)
}

/// `GET /api/console-backup/status`. `failed` says how many of `outcomes` failed; the run's own
/// `state` is `done` then too.
pub async fn get_status() -> Response {
    let s = shared()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .status
        .clone()
        .counted();
    Json(s).into_response()
}

/// `POST /api/console-backup/cancel`: stops after what's copying now is told to.
pub async fn post_cancel() -> Response {
    CANCEL.store(true, Ordering::Relaxed);
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_console_busy_for_a_moment_is_waited_for() {
        use std::cell::Cell;
        use std::time::Duration;
        let asked = Cell::new(0);
        let r = refuse_unless_free(Duration::from_secs(5), || {
            asked.set(asked.get() + 1);
            asked.get() < 3
        });
        assert_eq!((r, asked.get()), (Ok(()), 3));
        assert!(refuse_unless_free(Duration::from_millis(30), || true).is_err());
    }

    #[test]
    fn the_status_says_how_many_failed() {
        let s = Status {
            state: "done".into(),
            outcomes: vec![
                outcome(GROUP_OTHER, "/data/a", Ok(())),
                outcome(GROUP_OTHER, "/data/b", Err("no space".into())),
                outcome(
                    GROUP_SAVES,
                    "CUSA90021",
                    Err("Kim has no save of this".into()),
                ),
            ],
            ..Status::default()
        };
        let v = serde_json::to_value(s.counted()).unwrap();
        assert_eq!((&v["state"], &v["failed"]), (&json!("done"), &json!(1)));
    }

    #[test]
    fn data_folders_go_to_the_right_group_and_our_own_stays_out() {
        assert_eq!(group_of("homebrew"), Some(GROUP_HOMEBREW));
        assert_eq!(group_of("shadowmount"), Some(GROUP_SETTINGS));
        assert_eq!(group_of("etaHEN"), Some(GROUP_SETTINGS));
        assert_eq!(group_of("something_else"), Some(GROUP_OTHER));
        assert_eq!(group_of("ps5upload"), None);
    }

    #[test]
    fn every_users_trophies_are_found_and_never_put_back() {
        let dir = |n: &str| json!({ "name": n, "kind": "dir" });
        let file = |n: &str| json!({ "name": n, "kind": "file" });
        let list = |path: &str| match path {
            "/user/home" => Ok(vec![
                dir("1a2b3c4d"),
                dir("10000000"),
                dir(".."),
                dir("shared"),
                file("deadbeef"),
            ]),
            "/user/home/1a2b3c4d" => Ok(vec![
                dir("savedata_prospero"),
                dir("trophy2"),
                dir("trophy"),
                file("trophy2.old"),
            ]),
            "/user/home/10000000" => Ok(vec![dir("np"), file("trophy2")]),
            other => panic!("listed {other}"),
        };
        let found = trophy_folders(&list).unwrap();
        let paths: Vec<&str> = found.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(
            paths,
            ["/user/home/1a2b3c4d/trophy", "/user/home/1a2b3c4d/trophy2"]
        );
        assert!(found.iter().all(|(_, g)| *g == GROUP_TROPHIES));

        // A user who can't be read is said, not left out in silence.
        let e = trophy_folders(&|p| match p {
            "/user/home" => list(p),
            _ => Err("no".into()),
        })
        .unwrap_err();
        assert!(e.contains("/user/home/1a2b3c4d"), "{e}");

        for p in paths {
            assert!(local_path(Path::new("/b"), p).is_some());
            assert!(!restorable(p));
            assert_eq!(
                copy_up("nowhere", Path::new("/b"), p),
                Err(NO_TROPHY_RESTORE.into())
            );
        }
        assert!(!is_trophies("/data/trophy2") && !is_trophies("/user/home/1a2b3c4d/savedata"));
    }

    #[test]
    fn a_saves_zip_is_found_wherever_a_backup_keeps_it() {
        let root = std::env::temp_dir().join(format!("ps5upload-cb-{}", uuid::Uuid::new_v4()));
        let file = "CUSA90021_user10000001_20261226-120000.zip";
        let s = SavedGame {
            title_id: "CUSA90021".into(),
            user_id: 0x1000_0001,
            path: "/user/home/10000001/savedata/CUSA90021".into(),
            file: file.into(),
            bytes: 1,
            openable: None,
        };
        for (i, dir) in [
            "CUSA90021",                                              // before 13.0.7
            "CUSA90021/PS5-0123456789abcdef",                         // since
            "Kim_10000001/Encrypted/PS4/CUSA90021 - A Game/PS5-0123", // by user
        ]
        .iter()
        .enumerate()
        {
            let saves = root.join(i.to_string());
            std::fs::create_dir_all(saves.join(dir)).unwrap();
            assert_eq!(find_zip(&saves, &s), None, "{dir}");
            let zip = saves.join(dir).join(file);
            std::fs::write(&zip, b"zip").unwrap();
            assert_eq!(find_zip(&saves, &s), Some(zip), "{dir}");
        }
        // Another user's save of the same game is not it.
        let other = SavedGame {
            file: file.replace("10000001", "10000002"),
            ..s.clone()
        };
        assert_eq!(find_zip(&root.join("1"), &other), None);
        #[cfg(unix)]
        {
            let saves = root.join("links");
            std::fs::create_dir_all(saves.join("CUSA90021")).unwrap();
            std::os::unix::fs::symlink(root.join("0"), saves.join("CUSA90021/out")).unwrap();
            assert_eq!(find_zip(&saves, &s), None, "not through a link");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_console_path_stays_inside_the_backup() {
        let root = Path::new("/b");
        assert_eq!(
            local_path(root, "/data/homebrew"),
            Some(PathBuf::from("/b/files/data/homebrew"))
        );
        assert_eq!(local_path(root, "/data/../../x"), None);
        assert_eq!(local_path(root, "data/x"), None);
        assert_eq!(local_path(root, "/"), None);
        // One name on the console, a path out of the backup on Windows.
        assert_eq!(local_path(root, "/data/..\\..\\x"), None);
        assert!(!restorable("/data/..\\..\\x"));
        assert!(!restorable("/data/a\\b"));
    }

    /// The manifest says whether a save's openable copy is there; one from before says nothing, and
    /// a failed copy leaves the save itself as done.
    #[test]
    fn a_missing_openable_copy_is_noted_and_fails_nothing() {
        let old: SavedGame = serde_json::from_str(
            r#"{"title_id":"PPSA01234","user_id":1,"path":"/p","file":"a.zip"}"#,
        )
        .unwrap();
        assert_eq!(old.openable, None);
        assert!(!serde_json::to_string(&old).unwrap().contains("openable"));
        let mut m = Manifest {
            saves: vec![old],
            ..Manifest::default()
        };
        assert!(!keep_openable(&mut m, None));
        assert!(keep_openable(
            &mut m,
            Some(Openable::of::<()>(&Err("would not open".into())))
        ));
        assert_eq!(m.saves[0].openable, Some(false));
        assert!(m.failed.is_empty());
    }

    #[test]
    fn the_backups_of_one_ps5_are_told_from_anothers() {
        crate::save_openable::in_temp(|tmp| {
            for (name, console, host) in [
                ("ps5-backup-1", Some("A0B1"), "10.0.0.9"),
                ("ps5-backup-2", Some("C2D3"), "10.0.0.1"),
                ("ps5-backup-3", None, "10.0.0.1"),
                ("other", Some("A0B1"), "10.0.0.1"),
            ] {
                std::fs::create_dir_all(tmp.join(name)).unwrap();
                let m = Manifest {
                    format: FORMAT,
                    console: console.map(String::from),
                    host: host.into(),
                    ..Manifest::default()
                };
                write_manifest(&tmp.join(name), &m).unwrap();
            }
            let names = |folder: &Path| {
                let mut n: Vec<String> = backups_of(folder, "10.0.0.1", Some("A0B1"))
                    .iter()
                    .map(|(d, _)| d.file_name().unwrap().to_string_lossy().into_owned())
                    .collect();
                n.sort();
                n
            };
            assert_eq!(names(tmp), ["ps5-backup-1", "ps5-backup-3"]);
            let beside = names(&tmp.join("ps5-backup-2"));
            assert_eq!(beside, ["ps5-backup-1", "ps5-backup-3"]);
            assert_eq!(names(&tmp.join("other")), ["other"]);
        });
    }

    #[test]
    fn a_restore_writes_only_what_a_backup_can_hold() {
        assert!(restorable("/user/av_contents"));
        assert!(restorable("/data/homebrew"));
        assert!(restorable("/data/shadowmount"));
        // A manifest edited by hand can't reach the console's own state or our helper's.
        for bad in [
            "/system_data/priv",
            "/data/ps5upload",
            "/data/../system_data",
            "/user/home/1/savedata",
            "/data",
            "/data/a/b",
        ] {
            assert!(!restorable(bad), "{bad}");
        }
    }

    #[test]
    fn logs_and_temporary_files_are_left_out_and_the_rest_kept() {
        let dir = crate::test_tmp::temp_path(format!("cb-prune-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        for f in ["config.ini", "debug.log", "sub/x.tmp", "sub/keep.bin"] {
            std::fs::write(dir.join(f), b"x").unwrap();
        }
        assert_eq!(prune(&dir), 2);
        assert!(dir.join("config.ini").exists());
        assert!(dir.join("sub/keep.bin").exists());
        assert!(!dir.join("debug.log").exists());
        assert!(!dir.join("sub/x.tmp").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_save_goes_to_the_chosen_user_or_the_same_one() {
        let users = |l: &[(u32, &str)]| -> Vec<BackupUser> {
            l.iter()
                .map(|(uid, name)| BackupUser {
                    uid: *uid,
                    name: name.to_string(),
                })
                .collect()
        };
        let chosen: BTreeMap<String, u32> =
            [("5".to_string(), 9), ("6".to_string(), LEAVE_OUT)].into();
        let then = users(&[(5, "Ann"), (6, "Cid"), (7, "Alice"), (8, "")]);
        assert_eq!(
            target_user(5, &chosen, &then, &users(&[(9, "Bob")])),
            Some(9)
        );
        let same = users(&[(6, "Cid"), (7, "alice "), (8, "Dan")]);
        assert_eq!(target_user(7, &chosen, &then, &same), Some(7));
        // A name nobody knows: the number is all there is.
        assert_eq!(target_user(8, &chosen, &then, &same), Some(8));
        // Left out, although the user is here.
        assert_eq!(target_user(6, &chosen, &then, &same), None);
        // A reset console's new users: nowhere to go until someone says, and that includes
        // another person with the old number.
        assert_eq!(
            target_user(7, &chosen, &then, &users(&[(9, "Alice")])),
            None
        );
        assert_eq!(target_user(7, &chosen, &then, &users(&[(7, "Bob")])), None);
    }

    #[test]
    fn a_user_with_no_save_of_the_game_is_told_apart_from_a_failure() {
        let o = outcome(
            GROUP_SAVES,
            "PPSA1",
            Err("The other user has no save of PPSA1 yet. Start the game once.".into()),
        );
        assert_eq!(o.result, "needs_save");
        assert!(needs_a_save(
            "This user has no save of CUSA1 yet. Start the game once and save, then restore again."
        ));
        // A user who never saved anything on a reset PS5.
        assert!(needs_a_save(
            "That user has no saved data on this PS5 yet, so a save can't be added for them."
        ));
        assert_eq!(outcome(GROUP_SAVES, "PPSA1", Ok(())).result, "done");
        assert_eq!(
            outcome(GROUP_SAVES, "PPSA1", Err("x".into())).result,
            "failed"
        );
    }

    #[test]
    fn rest_mode_and_a_cancel_end_the_run_and_other_failures_do_not() {
        let rest =
            Err("The PS5 is in rest mode. Wake it, and the helper can be sent again.".into());
        assert_eq!(run_over(&rest).as_deref(), Some(WENT_TO_REST));
        assert_eq!(run_over(&Err(CANCELLED.into())).as_deref(), Some(CANCELLED));
        assert_eq!(run_over(&Err("no such file".into())), None);
        assert_eq!(run_over(&Ok(())), None);
    }

    /// Over a link that broke every 4 s the backup of the whole console ended after two breaks, one
    /// save of four done: the others failed at once while the PS5 was not answering for a moment.
    #[test]
    fn a_ps5_that_does_not_answer_for_a_moment_is_waited_for() {
        use ps5upload_ava1::console::HELPER_STARTING_MESSAGE;
        let waited = std::cell::RefCell::new(Vec::new());
        let pause = |s: u64| {
            waited.borrow_mut().push(s);
            Ok(())
        };
        let run = |away: &mut bool, answers: &[Result<u8, &str>]| {
            waited.borrow_mut().clear();
            let mut left = answers.iter();
            let r = when_it_answers(&[1, 2, 5], away, &pause, || {
                left.next()
                    .expect("asked too often")
                    .map_err(str::to_string)
            });
            (r, left.len())
        };
        let gone = format!("helper_not_ava1: {HELPER_STARTING_MESSAGE}");
        let mut away = false;
        assert_eq!(
            run(&mut away, &[Err(&gone), Err("connection reset"), Ok(7)]),
            (Ok(7), 0)
        );
        assert_eq!(*waited.borrow(), [1, 2]);

        // What waiting can't change is said at once.
        for e in ["no such file", CANCELLED, "The PS5 is in rest mode."] {
            assert_eq!(run(&mut away, &[Err(e), Ok(7)]), (Err(e.into()), 1));
            assert!(waited.borrow().is_empty() && !away);
        }

        // Waited for in vain once: the next items get one try each, until one goes through.
        let down = [Err(gone.as_str()); 4];
        assert_eq!(run(&mut away, &down), (Err(gone.clone()), 0));
        assert_eq!((waited.borrow().len(), away), (3, true));
        assert_eq!(run(&mut away, &down), (Err(gone.clone()), 3));
        assert_eq!(run(&mut away, &[Ok(1)]), (Ok(1), 0));
        assert_eq!(run(&mut away, &[Err(&gone), Ok(2)]), (Ok(2), 0));

        // Stopped while it waits.
        let r = when_it_answers(&[1], &mut false, &|_| Err(CANCELLED.into()), || {
            Err::<(), _>(gone.clone())
        });
        assert_eq!(r, Err(CANCELLED.into()));
    }

    #[test]
    fn the_consoles_own_save_copies_are_not_games() {
        assert!(!is_a_game_save("sce_backup2"));
        assert!(is_a_game_save("PPSA01650"));
        assert!(is_a_game_save("CUSA33878"));
    }

    #[test]
    fn a_manifest_comes_back_as_written_and_a_newer_one_is_refused() {
        let dir = crate::test_tmp::temp_path(format!("cb-manifest-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let m = Manifest {
            format: FORMAT,
            complete: true,
            ..Manifest::default()
        };
        write_manifest(&dir, &m).unwrap();
        assert_eq!(read_manifest(&dir).unwrap(), m);
        let newer = Manifest {
            format: FORMAT + 1,
            ..Manifest::default()
        };
        write_manifest(&dir, &newer).unwrap();
        assert!(read_manifest(&dir).unwrap_err().contains("newer"));
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(read_manifest(&dir).unwrap_err().contains("isn't a backup"));
    }
}
