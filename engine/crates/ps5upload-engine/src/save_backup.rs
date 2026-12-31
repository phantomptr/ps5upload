//! Automatic save backups, run by the engine: every few minutes, each saved console's saves that
//! changed since their last backup are copied into a folder the engine can write, a few versions
//! of each kept. Because the engine runs them, they carry on with no window open — in the Docker
//! image (always on) they run around the clock; in the desktop app, while the app runs.
//!
//! A backup is the same as the Saves screen's Backup button: download the save folder, tidy it
//! (`ps5upload_core::save_archive::backup_finalize`), zip it as `<title_id>/…`. The engine's own
//! routes do the console work (download, list, delete, upload) over loopback, exactly as the app
//! drives them, so there is one transfer path to trust.
//!
//! Restore (`POST /api/save-backup/restore`) puts one backup back: it unzips and checks the
//! backup first, backs up the save that is there now (so a restore can itself be undone), then
//! empties the save folder and uploads the backup into it.
//!
//! The folder is arranged by game (`<TITLE>/…`) or by user (`<name>_<id>/Encrypted/PS5/<TITLE>/…`,
//! #886, `save_layout`); listing, restoring and the versions kept read both, so a change of layout
//! never strands a backup. By user, a decrypted copy can be left with each backup of a PS5 save,
//! and "Save as a file for a friend or another PS5" can go straight into the user's Decrypted
//! folder (`POST /api/save-backup/export`).
//!
//! Settings, and what was last backed up, are kept in `state/` under the data folder.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::save_archive::{
    auto_backup_stem, backup_finalize, backup_tag, cleanup_temp_dir, make_temp_dir,
    restore_prepare, unzip_strict, zip_comment, zip_folder_noted,
};
use ps5upload_core::saves::SaveEntry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::save_backup_run::{self as runs, Place, Which};
use crate::save_copy::GetOpenable;
use crate::save_layout::{self as layout, Arrange, DecryptedStatus, Kind, Layout, Owner, Platform};
use crate::save_openable::Openable;

/// How often the consoles are looked at, in minutes, unless the settings say otherwise.
pub const DEFAULT_INTERVAL_MINUTES: u32 = 10;
/// The interval the settings may choose: 5 minutes to a day.
pub const INTERVAL_MINUTES: std::ops::RangeInclusive<u32> = 5..=1440;
/// How often the waiting loop looks at the settings again, so a new interval counts at once.
const RECHECK: Duration = Duration::from_secs(30);
/// A save written to in the last few minutes is probably still being written: wait.
pub const SETTLE_SECS: i64 = 180;
pub const DEFAULT_KEEP: u32 = 5;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub enabled: bool,
    /// A folder the engine can write (in Docker, one inside a mounted volume).
    #[serde(default)]
    pub dir: String,
    #[serde(default = "default_keep")]
    pub keep: u32,
    /// The consoles to back up (bare IPs). Since 13.0.17 (#1047) a console joins only when the
    /// person turns it on (`include_hosts`); the ones listed before stay.
    #[serde(default)]
    pub hosts: Vec<String>,
    /// Consoles the person chose to leave out (#1047): `add_hosts` (an older app sending its whole
    /// console list again) never puts one back; only `include_hosts` does.
    #[serde(default)]
    pub skipped_hosts: Vec<String>,
    /// Backup folders used before `dir`: their backups still list and restore, newest folder
    /// first. New backups go only into `dir`.
    #[serde(default)]
    pub old_dirs: Vec<String>,
    /// Minutes from the end of one automatic pass to the start of the next (5 to 1440).
    /// A settings file from before it was a choice reads as 10.
    #[serde(default = "default_interval_minutes")]
    pub interval_minutes: u32,
    /// A drive in the PS5 itself (`/data` internal, `/mnt/ext<N>` M.2, `/mnt/usb<N>` USB) that
    /// also gets a copy of each backup; "" for none (`save_backup_console`). An M.2 or USB copy
    /// outlives a reset of the internal storage; an internal one does not.
    #[serde(default)]
    pub console_drive: String,
    /// How backups are arranged in `dir` and on the PS5 drive (#886): by game, as always, or by
    /// user (`save_layout`). New backups go the chosen way; ones made before stay where they are
    /// and still list, restore and count towards `keep`.
    #[serde(default)]
    pub layout: Layout,
    /// By user: a game's new folder is `<TITLE> - <game>` when the console names the game.
    #[serde(default)]
    pub game_names: bool,
    /// By user: each automatic backup of a PS5 save also leaves a decrypted copy (one that opens
    /// on any PS5) in the user's Decrypted folder, `keep` of them.
    #[serde(default)]
    pub decrypted_copy: bool,
    /// Backups the person starts (Back up now, to a USB drive, a whole-console backup) also keep
    /// an openable copy (`save_openable`), in either layout. Its own setting, on for everyone:
    /// `decrypted_copy` is off in the settings of anyone who never saw it, so it can't say
    /// whether they meant that for these too.
    #[serde(default = "yes")]
    pub asked_openable: bool,
    /// Folders on the PS5 backed up with the saves (#899): a port's or an emulator's saves kept in
    /// a folder of its own. Each is zipped whole into `Folders/<name>/` with the same versions to
    /// keep (`save_folders`); empty: none.
    #[serde(default)]
    pub folders: Vec<String>,
}

impl Settings {
    /// The layout of the backup folder (and its PS5 drive copies).
    pub fn arrange(&self) -> Arrange {
        Arrange {
            layout: self.layout,
            game_names: self.game_names,
        }
    }

    /// The wait between automatic passes, kept in its range whatever the file says.
    pub fn interval(&self) -> Duration {
        Duration::from_secs(u64::from(clamp_interval(self.interval_minutes)) * 60)
    }

    /// Every folder backups are read from: `dir`, then the earlier ones.
    pub fn read_dirs(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for d in std::iter::once(&self.dir).chain(&self.old_dirs) {
            let d = d.trim();
            if !d.is_empty() && !out.iter().any(|o| same_dir(o, d)) {
                out.push(d.to_string());
            }
        }
        out
    }

    /// `dir` changed to `next`: the folder it leaves stays readable (an earlier one).
    pub fn move_to(&mut self, next: &str) {
        let next = next.trim().to_string();
        let prev = std::mem::replace(&mut self.dir, next.clone());
        let prev = prev.trim();
        if !prev.is_empty() && !same_dir(prev, &next) {
            self.old_dirs.insert(0, prev.to_string());
        }
        self.old_dirs
            .retain(|d| !d.trim().is_empty() && !same_dir(d, &next));
        let mut seen: Vec<String> = Vec::new();
        self.old_dirs.retain(|d| {
            let fresh = !seen.iter().any(|o| same_dir(o, d));
            seen.push(d.clone());
            fresh
        });
    }
}

/// Two spellings of one folder (a trailing separator, Windows letter case).
fn same_dir(a: &str, b: &str) -> bool {
    let t = |s: &str| s.trim().trim_end_matches(['/', '\\']).to_string();
    let (a, b) = (t(a), t(b));
    if cfg!(windows) {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

fn yes() -> bool {
    true
}

fn default_keep() -> u32 {
    DEFAULT_KEEP
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            enabled: false,
            dir: String::new(),
            keep: DEFAULT_KEEP,
            hosts: Vec::new(),
            skipped_hosts: Vec::new(),
            old_dirs: Vec::new(),
            interval_minutes: DEFAULT_INTERVAL_MINUTES,
            console_drive: String::new(),
            layout: Layout::ByGame,
            game_names: false,
            decrypted_copy: false,
            asked_openable: true,
            folders: Vec::new(),
        }
    }
}

fn default_interval_minutes() -> u32 {
    DEFAULT_INTERVAL_MINUTES
}

pub fn clamp_keep(n: u32) -> u32 {
    n.clamp(1, 50)
}

pub fn clamp_interval(minutes: u32) -> u32 {
    minutes.clamp(*INTERVAL_MINUTES.start(), *INTERVAL_MINUTES.end())
}

/// How much longer to wait before the next pass, `since` the last one ended: `interval` less
/// that, never more than `RECHECK` so a changed interval is looked at again soon.
fn wait_left(since: Duration, interval: Duration) -> Option<Duration> {
    interval
        .checked_sub(since)
        .filter(|d| !d.is_zero())
        .map(|d| d.min(RECHECK))
}

/// What the last pass did, for the Saves screen.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Status {
    pub running: bool,
    /// Unix ms of the last finished pass, 0 when none.
    pub last_at: u64,
    pub backed_up: u32,
    pub failed: u32,
    pub last_error: Option<String>,
    /// The last copies to the PS5 drive (`Settings::console_drive`); None before any.
    pub console_copy: Option<crate::save_backup_console::CopyStatus>,
    /// The last decrypted copies made with the backups (`Settings::decrypted_copy`); None
    /// before any.
    pub decrypted: Option<DecryptedStatus>,
}

/// What a save was when it was last backed up to a place: the time and size the console gave for
/// it then. A save is changed when what the console says now differs from this in any way, not
/// only when its time is later: the PS5's clock can be set back (it was ahead and was set right,
/// or its battery ran flat), and a save written after that has an earlier time than the record.
/// Nothing here is compared with this computer's clock.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Seen {
    /// A record made before 13.0.7: the time alone. Read as it is, and replaced by a whole
    /// record at the save's next backup.
    Time(i64),
    Save {
        mtime: i64,
        size: i64,
    },
}

impl Seen {
    /// The record of `e` as the console lists it now.
    pub fn of(e: &SaveEntry) -> Seen {
        Seen::Save {
            mtime: e.mtime,
            size: e.size,
        }
    }

    /// Whether `e` is still what was backed up.
    pub fn is(&self, e: &SaveEntry) -> bool {
        match *self {
            Seen::Time(mtime) => mtime == e.mtime,
            Seen::Save { mtime, size } => mtime == e.mtime && size == e.size,
        }
    }
}

/// Console and save path → what the save was when it was last backed up.
pub type Done = BTreeMap<String, Seen>;

/// Whether `e` on `host` is not what `done` has of it (never backed up: changed).
pub(crate) fn changed_since(host: &str, e: &SaveEntry, done: &Done) -> bool {
    done.get(&done_key(host, &e.path)).is_none_or(|s| !s.is(e))
}

/// Whether `wait` ms went by since `then`, both by this computer's clock. A `then` that is still
/// to come was written while the clock was ahead (it has been set right since): how long ago
/// that was can't be told, and waiting for the clock to get back there could take years, so the
/// wait is over. The next time written is by the right clock, so this happens once.
pub(crate) fn waited(then: u64, now_ms: u64, wait: u64) -> bool {
    then > now_ms || now_ms - then >= wait
}

/// A save's time this far ahead of this computer's clock says nothing about when it was written
/// (the PS5's clock is, or was, wrong).
pub const CLOCK_AHEAD_SECS: i64 = 86_400;

/// Whether a save with the time `mtime` has been left alone long enough to copy: not written in
/// the last few minutes. One stamped far in the future can't be told by its time, and waiting
/// for this computer's clock to get there could take years: it goes now (its game is not
/// running, which is asked apart).
pub fn settled(now_secs: i64, mtime: i64) -> bool {
    now_secs - mtime >= SETTLE_SECS || mtime - now_secs > CLOCK_AHEAD_SECS
}

pub(crate) fn done_key(host: &str, path: &str) -> String {
    format!("{host}|{path}")
}

/// The saves that need a backup: a game's (a PS5 game's, one in the Switch emulator, or a
/// PlayStation or PlayStation 2 emulator's cards or saved states; not the console's own
/// `sce_backup*` folders, which it lists among the saves, empty), not what was last backed up
/// ([`Seen`]), and not written to in the last few minutes ([`settled`]). A save never backed up
/// counts as changed.
/// Not while its game (or emulator) runs (`running`, upper-case title IDs): the game may be
/// writing it, and a long pause between writes looks settled. It is due again once the game
/// closes, as nothing marks it done.
pub fn needing_backup<'a>(
    host: &str,
    saves: &'a [SaveEntry],
    done: &Done,
    now_secs: i64,
    running: &BTreeSet<String>,
) -> Vec<&'a SaveEntry> {
    saves
        .iter()
        .filter(|e| {
            !crate::emulator_saves::titles_of(crate::emulator_saves::app_of(e))
                .iter()
                .any(|a| running.contains(&a.to_ascii_uppercase()))
                && crate::emulator_saves::backs_up(e)
                && e.mtime > 0
                && settled(now_secs, e.mtime)
                && changed_since(host, e, done)
        })
        .collect()
}

/// The titles of `running` whose changed saves [`needing_backup`] leaves until they are closed,
/// whenever those were last written.
fn waiting_titles(
    host: &str,
    saves: &[SaveEntry],
    done: &Done,
    now_secs: i64,
    running: &BTreeSet<String>,
) -> BTreeSet<String> {
    needing_backup(host, saves, done, now_secs + SETTLE_SECS, &BTreeSet::new())
        .into_iter()
        .filter_map(|e| crate::save_backup_pass::writer_running(e, running))
        .map(str::to_ascii_uppercase)
        .collect()
}

/// `YYYY-MM-DD_HHMMSS` in UTC: sorts in time order, and only plain characters.
pub fn stamp(ms: u64) -> String {
    let (y, m, d) = crate::event_journal::ymd_from_ms(ms);
    let secs = (ms / 1000) % 86_400;
    format!(
        "{y:04}-{m:02}-{d:02}_{:02}{:02}{:02}",
        secs / 3600,
        secs / 60 % 60,
        secs % 60
    )
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ── persistence ─────────────────────────────────────────────────────────

fn state_dir() -> Option<PathBuf> {
    let dir = match std::env::var("PS5UPLOAD_STATE_DIR") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
        _ if cfg!(test) => return None,
        _ => ps5upload_core::state_dir::state_dir()?.join("state"),
    };
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// The file `name` in the engine's state folder; None when there is none (in tests).
pub(crate) fn state_file(name: &str) -> Option<PathBuf> {
    state_dir().map(|d| d.join(name))
}

pub(crate) fn load<T: for<'de> Deserialize<'de> + Default>(name: &str) -> T {
    state_dir()
        .map(|d| load_from(&d.join(name)))
        .unwrap_or_default()
}

/// The settings or records in `path`: the defaults when there is none. One that cannot be read as
/// what it should hold is not dropped in silence (the next save would write the defaults over
/// it): it is logged and kept beside as `<file>.bad`, and the defaults are used.
pub(crate) fn load_from<T: for<'de> Deserialize<'de> + Default>(path: &std::path::Path) -> T {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return T::default(),
        Err(e) => {
            crate::log_warn!("could not read {}: {e}; using the defaults", path.display());
            return T::default();
        }
    };
    match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => {
            let mut bad = path.as_os_str().to_owned();
            bad.push(".bad");
            let bad = std::path::PathBuf::from(bad);
            let kept = std::fs::rename(path, &bad);
            crate::log_warn!(
                "{} could not be read ({e}); {}; starting from the defaults",
                path.display(),
                match kept {
                    Ok(()) => format!("kept as {}", bad.display()),
                    Err(re) => format!("it could not be kept aside ({re})"),
                }
            );
            T::default()
        }
    }
}

pub(crate) fn save<T: Serialize>(name: &str, value: &T) -> std::io::Result<()> {
    let Some(dir) = state_dir() else {
        return Ok(());
    };
    save_to(&dir.join(name), value)
}

/// Flushes a file just written to the disk. Before a rename puts it in place: otherwise a power
/// loss soon after can leave the new name on an empty file (a backup whose older copies were
/// already pruned, or settings read back as damaged and replaced by defaults).
pub(crate) fn sync_file(path: &std::path::Path) -> std::io::Result<()> {
    let file = std::fs::OpenOptions::new().write(true).open(path)?;
    ps5upload_pkg::durable::sync_all(&file)
}

/// Writes `value` to `path` through a temporary file; an error names the file.
pub(crate) fn save_to<T: Serialize>(path: &std::path::Path, value: &T) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    let what = format!(
        "save {}",
        path.file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    );
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| std::io::Error::other(format!("{what}: {e}")))?;
    // One writer at a time: two at once shared the temporary file, so one's rename failed (a
    // settings change answered as an error though it applied) or a file of mixed halves was
    // moved into place and read as damaged at the next start.
    static WRITING: Mutex<()> = Mutex::new(());
    let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    std::fs::write(&tmp, bytes)
        .and_then(|_| sync_file(&tmp))
        .and_then(|_| std::fs::rename(&tmp, path))
        .map_err(|e| crate::state_io::io_error(&what, path, e))
}

const SETTINGS_FILE: &str = "save-backup.json";
const DONE_FILE: &str = "save-backup-done.json";
/// The person's own choice of `Settings::asked_openable`, in a file of its own. The setting came
/// with 14.0.21: an app from before it rewrites the settings without it (after a downgrade), and
/// read by this one again it was on, the default, whatever the person had chosen. No older app
/// writes this file, so the choice in it outlives that.
const OPENABLE_CHOICE_FILE: &str = "save-backup-openable.json";

#[derive(Default, Serialize, Deserialize)]
struct OpenableChoice {
    /// None: never chosen.
    #[serde(default)]
    asked_openable: Option<bool>,
}

/// The settings in `file`, with `asked_openable` as the person last chose it (`choice`, the
/// [`OPENABLE_CHOICE_FILE`]) when they ever did.
fn load_settings(file: &Path, choice: &Path) -> Settings {
    let mut s: Settings = load_from(file);
    if let Some(on) = load_from::<OpenableChoice>(choice).asked_openable {
        s.asked_openable = on;
    }
    s
}

/// Keeps the person's choice of `asked_openable` in `choice`.
fn save_openable_choice(choice: &Path, on: bool) -> std::io::Result<()> {
    save_to(
        choice,
        &OpenableChoice {
            asked_openable: Some(on),
        },
    )
}

struct Shared {
    settings: Settings,
    status: Status,
}

fn shared() -> &'static Mutex<Shared> {
    static S: OnceLock<Mutex<Shared>> = OnceLock::new();
    S.get_or_init(|| {
        Mutex::new(Shared {
            settings: state_dir()
                .map(|d| load_settings(&d.join(SETTINGS_FILE), &d.join(OPENABLE_CHOICE_FILE)))
                .unwrap_or_default(),
            status: Status::default(),
        })
    })
}

pub(crate) fn settings() -> Settings {
    shared()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .settings
        .clone()
}

// ── the engine's own routes, over loopback ──────────────────────────────

static BASE: OnceLock<String> = OnceLock::new();

/// Starts the periodic pass. `bind` is the engine's listen address (its port is reached on
/// 127.0.0.1), `base_path` the optional URL prefix (`PS5UPLOAD_BASE_URL`).
pub fn spawn(bind: &str, base_path: &str) {
    let port = bind
        .rsplit(':')
        .next()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(19113);
    let base = base_path.trim_matches('/');
    let prefix = if base.is_empty() {
        String::new()
    } else {
        format!("/{base}")
    };
    let _ = BASE.set(format!("http://127.0.0.1:{port}{prefix}"));
    // A pass at start, then each one the chosen interval after the previous one ended. The
    // interval is read again while waiting, so a new one counts without a restart.
    tokio::spawn(async move {
        let mut first = true;
        loop {
            let why = if first {
                "the engine started"
            } else {
                "the interval came round"
            };
            first = false;
            let _ = tokio::task::spawn_blocking(move || {
                if let Err(e) = run_pass(why) {
                    crate::log_warn!("save backup: {e}");
                }
            })
            .await;
            let ended = std::time::Instant::now();
            while let Some(d) = wait_left(ended.elapsed(), settings().interval()) {
                tokio::time::sleep(d).await;
            }
        }
    });
}

fn api(path: &str) -> Result<String, String> {
    BASE.get()
        .map(|b| format!("{b}{path}"))
        .ok_or_else(|| "save backup is not running".to_string())
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(120)))
        .http_status_as_error(false)
        // The engine is on this computer. An `http_proxy` / `ALL_PROXY` in the environment would
        // otherwise take 127.0.0.1 to the proxy: every pass then found no console and made no
        // backup, with nothing in the status.
        .proxy(None)
        .build()
        .into()
}

fn read_json(mut r: ureq::http::Response<ureq::Body>) -> Result<Value, String> {
    let status = r.status();
    let text = r.body_mut().read_to_string().unwrap_or_default();
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if status.is_success() {
        Ok(v)
    } else {
        Err(v
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or(format!("HTTP {status}")))
    }
}

pub(crate) fn post(path: &str, body: Value) -> Result<Value, String> {
    read_json(
        agent()
            .post(&api(path)?)
            .header("content-type", "application/json")
            .send(body.to_string())
            .map_err(|e| e.to_string())?,
    )
}

pub(crate) fn get(path: &str) -> Result<Value, String> {
    read_json(agent().get(&api(path)?).call().map_err(|e| e.to_string())?)
}

pub(crate) fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Waits for a transfer job to finish.
pub(crate) fn wait_job(job_id: &str) -> Result<(), String> {
    finished_job(job_id).map(|_| ())
}

/// The files a finished download names as written to while they were read (`commit_ack`).
pub(crate) fn changed_in(job: &Value) -> Vec<String> {
    job.pointer("/commit_ack/changed_files")
        .and_then(Value::as_array)
        .map(|l| {
            l.iter()
                .filter_map(|n| n.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// How often something that is being written to is copied, and how long it gets to finish.
const COPY_TRIES: u32 = 3;
const COPY_PAUSE: Duration = Duration::from_secs(2);

/// Runs `copy` until nothing it copied was written to meanwhile, at most [`COPY_TRIES`] times.
/// What still changed the last time is the answer.
pub(crate) fn until_still(
    pause: Duration,
    mut copy: impl FnMut() -> Result<Vec<String>, String>,
) -> Result<Vec<String>, String> {
    let mut changed = copy()?;
    for _ in 1..COPY_TRIES {
        if changed.is_empty() {
            break;
        }
        std::thread::sleep(pause);
        changed = copy()?;
    }
    Ok(changed)
}

type Stop = std::rc::Rc<dyn Fn() -> bool>;

thread_local! {
    /// Whether the person stopped what this thread copies ([`stoppable`]).
    static STOP: std::cell::RefCell<Option<Stop>> = const { std::cell::RefCell::new(None) };
}

/// What a transfer that was ended by [`stoppable`]'s `stop` fails with.
pub(crate) const STOPPED: &str = "cancelled";

/// How long a stopped transfer gets to end, so that nothing writes into a folder being removed.
const STOP_GRACE: Duration = Duration::from_secs(10);

/// Runs `copy` (an operation is one thread, [`save_op`]) so that a transfer it waits for is ended
/// once `stop` says so, with the error [`STOPPED`]. A transfer waits for a PS5 that is off, so
/// without this a Stop did nothing until the PS5 was back. For copies FROM the console only: a
/// save that is written to one must not be cut off half-way.
pub(crate) fn stoppable<T>(stop: impl Fn() -> bool + 'static, copy: impl FnOnce() -> T) -> T {
    struct Before(Option<Stop>);
    impl Drop for Before {
        fn drop(&mut self) {
            let was = self.0.take();
            STOP.with(|s| *s.borrow_mut() = was);
        }
    }
    let _before = Before(STOP.with(|s| s.borrow_mut().replace(std::rc::Rc::new(stop))));
    copy()
}

fn stop_asked() -> bool {
    let stop = STOP.with(|s| s.borrow().clone());
    stop.is_some_and(|stop| stop())
}

/// Waits for a transfer job to finish; the job as it ended.
fn finished_job(job_id: &str) -> Result<Value, String> {
    wait_for_job(
        &|| get(&format!("/api/jobs/{job_id}")),
        &|| {
            let _ = post(&format!("/api/jobs/{job_id}/cancel"), json!({}));
        },
        Duration::from_millis(500),
        STOP_GRACE,
    )
}

fn wait_for_job(
    look: &dyn Fn() -> Result<Value, String>,
    cancel: &dyn Fn(),
    pause: Duration,
    grace: Duration,
) -> Result<Value, String> {
    let mut stopped: Option<std::time::Instant> = None;
    loop {
        if stopped.is_none() && stop_asked() {
            cancel();
            stopped = Some(std::time::Instant::now());
        }
        let v = match look() {
            Err(_) if stopped.is_some() => return Err(STOPPED.into()),
            v => v?,
        };
        let status = v.get("status").and_then(Value::as_str);
        let ended = matches!(status, Some("done" | "failed" | "cancelled"));
        if let Some(at) = stopped {
            if ended || at.elapsed() >= grace {
                return Err(STOPPED.into());
            }
        } else if status == Some("done") {
            return Ok(v);
        } else if ended {
            return Err(v
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("transfer failed")
                .to_string());
        }
        std::thread::sleep(pause);
    }
}

/// The install table the router built: installs live in their own state, not in `/api/jobs`.
static INSTALLS: OnceLock<crate::pkg_install::PkgInstallStateHandle> = OnceLock::new();

pub(crate) fn watch_installs(installs: crate::pkg_install::PkgInstallStateHandle) {
    let _ = INSTALLS.set(installs);
}

/// A transfer, an install or a console file job on `host` is running: a backup would only compete
/// with it. Its management traffic slows an install's disk writes a lot (measured on exFAT: from
/// 120 to 10 MB/s).
pub(crate) fn console_busy(host: &str) -> bool {
    if console_job_running(host, INSTALLS.get()) {
        return true;
    }
    let Ok(Value::Array(jobs)) = get("/api/jobs") else {
        return false;
    };
    jobs.iter().any(|j| {
        j.get("status").and_then(Value::as_str) == Some("running")
            && j.get("job")
                .map(|job| mentions_host(&job.to_string(), host))
                .unwrap_or(false)
    })
}

/// A job this engine runs in-process against `host`: no round trip to ask.
fn console_job_running(
    host: &str,
    installs: Option<&crate::pkg_install::PkgInstallStateHandle>,
) -> bool {
    crate::helper_stop::is_busy(host) || installs.is_some_and(|i| i.jobs.active_for(host))
}

/// `text` names `host` as a whole address: `1.2.3.4` is not found in `1.2.3.40`.
pub fn mentions_host(text: &str, host: &str) -> bool {
    !host.is_empty()
        && text.match_indices(host).any(|(i, _)| {
            let before = text[..i].chars().next_back();
            let after = text[i + host.len()..].chars().next();
            let edge = |c: Option<char>| c.is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '.'));
            edge(before) && edge(after)
        })
}

/// The console's saves, and the emulators' (files of their own, which the console's list leaves
/// out): the Switch emulator's, and the PlayStation and PlayStation 2 emulators' cards and saved
/// states.
pub(crate) fn list_saves(host: &str) -> Result<Vec<SaveEntry>, String> {
    saves_of(host, get(&saves_path(host))?)
}

/// [`list_saves`] for a caller that takes a save not listed for one that is not there: an error
/// when the console's list was cut short.
pub(crate) fn list_all_saves(host: &str) -> Result<Vec<SaveEntry>, String> {
    let v = get(&saves_path(host))?;
    whole_list(&v)?;
    saves_of(host, v)
}

fn saves_path(host: &str) -> String {
    format!("/api/ps5/saves/list?addr={}", enc(host))
}

fn whole_list(v: &Value) -> Result<(), String> {
    if v.get("truncated").and_then(Value::as_bool) == Some(true) {
        return Err("The PS5 has more saves than it can list at once, so it can't be told which are there. Nothing was changed.".into());
    }
    Ok(())
}

fn saves_of(host: &str, v: Value) -> Result<Vec<SaveEntry>, String> {
    let mut saves: Vec<SaveEntry> =
        serde_json::from_value(v.get("saves").cloned().unwrap_or(Value::Array(vec![])))
            .map_err(|e| format!("saves list: {e}"))?;
    ps4_save_times(&mut saves, &|path| folder_entries(host, path));
    saves.extend(crate::emulator_saves::list(host));
    saves.extend(crate::ps2_saves::list(host));
    Ok(saves)
}

/// Gives each PS4 save the time of its newest file. The console lists a save with its folder's
/// time, and when a PS4 game saves, the PS5 writes the image (`sdimg_<name>`) in place: the
/// folder's time stays, and only the key (`<name>.bin`) may get a new one. Judged by the folder,
/// a played PS4 save looked unchanged and was never backed up again. The newest of the folder
/// and its files (image and key alike) counts, for "changed" and for "settled". The size is the
/// folder's total, image included, as listed. PS5 saves keep their times; a PS4 folder that can't
/// be listed keeps the listed one.
pub(crate) fn ps4_save_times(
    saves: &mut [SaveEntry],
    list: &dyn Fn(&str) -> Result<Vec<Value>, String>,
) {
    for e in saves.iter_mut().filter(|e| e.kind == "ps4") {
        let Ok(files) = list(&e.path) else { continue };
        e.mtime = e.mtime.max(crate::save_about::listed_of(&files).mtime);
    }
}

// ── backup ──────────────────────────────────────────────────────────────

// ── one save operation per console at a time ────────────────────────────
//
// The console keeps one save open at a time, and opening another closes the first (writing its
// copy back). Every operation here asks "is a save open?" and then opens, fills and closes over
// many requests, so two of them on one console at once passed that check together and then
// closed each other's save half filled, or backed a folder up while the other was replacing it.

/// Holds the consoles of one save operation until dropped.
pub(crate) struct SaveOp(Vec<String>);

type SaveOps = (
    Mutex<BTreeMap<String, std::thread::ThreadId>>,
    std::sync::Condvar,
);

fn save_ops() -> &'static SaveOps {
    static OPS: OnceLock<SaveOps> = OnceLock::new();
    OPS.get_or_init(Default::default)
}

/// Waits until no other save operation runs on any of `hosts`, then holds them. A step of an
/// operation that already holds a console (the same thread: an operation is one thread) passes
/// straight through, so the steps can each ask. Two consoles are taken together or not at all,
/// so two copies in opposite directions can't each hold one and wait for the other.
pub(crate) fn save_op(hosts: &[&str]) -> SaveOp {
    let me = std::thread::current().id();
    let (held, freed) = save_ops();
    let mut held = held.lock().unwrap_or_else(|e| e.into_inner());
    let mut keys: Vec<String> = hosts
        .iter()
        .map(|h| crate::helper_stop::console_key(h))
        .filter(|k| !k.is_empty() && held.get(k) != Some(&me))
        .collect();
    keys.sort();
    keys.dedup();
    while keys.iter().any(|k| held.contains_key(k)) {
        held = freed.wait(held).unwrap_or_else(|e| e.into_inner());
    }
    for k in &keys {
        held.insert(k.clone(), me);
    }
    SaveOp(keys)
}

/// [`save_op`] without waiting: None while another save operation runs on `host`. For a save
/// opened or closed from Save Data, which must neither close a copy's or backup's save part way
/// through nor wait minutes for one to finish.
pub(crate) fn try_save_op(host: &str) -> Option<SaveOp> {
    let me = std::thread::current().id();
    let (held, _) = save_ops();
    let mut held = held.lock().unwrap_or_else(|e| e.into_inner());
    let k = crate::helper_stop::console_key(host);
    if k.is_empty() {
        return Some(SaveOp(Vec::new()));
    }
    match held.get(&k) {
        Some(t) if *t == me => Some(SaveOp(Vec::new())),
        Some(_) => None,
        None => {
            held.insert(k.clone(), me);
            Some(SaveOp(vec![k]))
        }
    }
}

/// What Save Data's Open and Close answer while a copy, sync or backup has the console's save.
pub(crate) const SAVE_JOB_RUNNING: &str =
    "A save copy, sync or backup is using this PS5's saves now. Try again when it finishes.";

impl Drop for SaveOp {
    fn drop(&mut self) {
        if self.0.is_empty() {
            return;
        }
        let (held, freed) = save_ops();
        let mut held = held.lock().unwrap_or_else(|e| e.into_inner());
        for k in &self.0 {
            held.remove(k);
        }
        freed.notify_all();
    }
}

/// Backs up one save into `dir`; returns the zip's path. `tag` marks the kind (`snap`: taken
/// while the game ran; None: automatic), and each kind keeps its own `keep`. `verify` runs once
/// the copy is on this computer, before it is kept: an Err throws the copy away.
pub(crate) fn back_up_one(
    host: &str,
    entry: &SaveEntry,
    dir: &str,
    keep: u32,
    tag: Option<&str>,
    verify: &dyn Fn() -> Result<(), String>,
) -> Result<PathBuf, String> {
    back_up_one_sparing(host, entry, dir, keep, tag, verify, None)
}

/// [`back_up_one`], never pruning `spare`: the backup a restore is putting back, which is in
/// this folder too and may be the oldest of its kind.
fn back_up_one_sparing(
    host: &str,
    entry: &SaveEntry,
    dir: &str,
    keep: u32,
    tag: Option<&str>,
    verify: &dyn Fn() -> Result<(), String>,
    spare: Option<&Path>,
) -> Result<PathBuf, String> {
    let _op = save_op(&[host]);
    let user = entry.user_id as u32;
    let arrange = arrangement_for(dir);
    let tmp = make_temp_dir(&entry.title_id)?;
    let tmp_s = tmp.to_string_lossy().into_owned();
    let result = (|| {
        // What the save is before it is read, for the backup's note: one written to after this
        // is then not what the note says, and shows as changed (`save_reset_check`).
        let listed = crate::save_about::listed_now(host, entry);
        download_save(host, entry, &tmp, verify)?;
        let st = match tag {
            Some(t) => format!("{}_{t}", stamp(now_ms())),
            None => stamp(now_ms()),
        };
        let stamp_ok = st
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if !plain(&entry.title_id) || entry.title_id.contains('.') || !stamp_ok {
            return Err("automatic backup: unexpected title id or timestamp".into());
        }
        if dir.trim().is_empty() {
            return Err("automatic backup: no folder chosen".into());
        }
        let owner = owner_of(host, entry, arrange);
        let list = local_list(dir);
        let rel = layout::place(&list, arrange.layout, Kind::Encrypted, &owner)?;
        let folder = local_path(dir, &rel);
        std::fs::create_dir_all(&folder)
            .map_err(|e| format!("create {}: {e}", folder.display()))?;
        let dest = folder.join(format!(
            "{}{st}.zip",
            auto_backup_stem(&entry.title_id, user)
        ));
        if let Some(name) = dest
            .file_name()
            .filter(|_| owner.console.is_none())
            .and_then(|n| n.to_str())
        {
            note_made(host, name);
        }
        let note = crate::save_about::of(host, entry).with(listed).note();
        // Zipped under a temporary name and moved into place once whole: a zip cut short (the
        // app closed, the disk full) never takes a backup's name, where restore would list it
        // and prune would count it.
        let part = dest.with_extension("zip.ps5upload-tmp");
        if let Err(e) = zip_folder_noted(&tmp, &entry.title_id, &part, &note)
            .map_err(|e| format!("{e:#}"))
            .and_then(|()| sync_file(&part).map_err(|e| e.to_string()))
            .and_then(|()| std::fs::rename(&part, &dest).map_err(|e| e.to_string()))
        {
            let _ = std::fs::remove_file(&part);
            return Err(format!("zip: {e}"));
        }
        crate::save_about::write_beside(&dest);
        // Older backups go only once the new one is there, so a failed zip never costs one;
        // counted in both layouts of the folder.
        let mut spared = vec![dest.as_path()];
        spared.extend(spare);
        let console = owner.console.as_deref();
        prune_local_sparing(
            dir,
            &entry.title_id,
            user,
            backup_tag(&st),
            keep,
            console,
            &spared,
        );
        Ok(dest)
    })();
    let _ = cleanup_temp_dir(&tmp_s);
    if let Some(file) = result.as_ref().ok().and_then(|p| p.file_name()) {
        crate::save_moments::note(host, entry, &file.to_string_lossy());
    }
    result
}

// ── where a backup goes in a folder (#886) ──────────────────────────────

/// `rel` (`a/b`, from `save_layout`) as a path under the local folder `root`.
pub(crate) fn local_path(root: &str, rel: &str) -> PathBuf {
    let mut p = PathBuf::from(root);
    for part in rel.split('/').filter(|s| !s.is_empty()) {
        p.push(part);
    }
    p
}

/// The local folder `root` as `save_layout` sees it.
pub(crate) fn local_list(root: &str) -> impl Fn(&str) -> Result<layout::Entries, String> + '_ {
    move |rel| {
        let p = local_path(root, rel);
        let rd = std::fs::read_dir(&p).map_err(|e| format!("{}: {e}", p.display()))?;
        Ok(rd
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let md = e.metadata().ok()?;
                Some((name, md.is_dir(), md.len()))
            })
            .collect())
    }
}

/// Deletes the oldest backups of this save made on this PS5 (`console`: its id, None when it
/// did not say) of kind `tag` in `dir` (either layout) so `keep` remain, never `just_made`. Only
/// files named the way this app names its backups.
pub(crate) fn prune_local(
    dir: &str,
    title_id: &str,
    user: u32,
    tag: Option<&str>,
    keep: u32,
    console: Option<&str>,
    just_made: &Path,
) {
    prune_local_sparing(dir, title_id, user, tag, keep, console, &[just_made]);
}

/// Whether the backup `zip` in the shared place (a game's own folder: made before backups were
/// kept per PS5, or by a PS5 that did not say which it is) is this console's for certain. Its
/// note says where it was made: a PS5 that says which it is owns the ones noting it, one that
/// does not owns the ones noting no console that this engine made for it (`made`: the one just
/// made for it). Any other is left as it is.
pub(crate) fn shared_backup_is_mine(zip: &Path, console: Option<&str>, made: &str) -> bool {
    match (backup_console(zip), console) {
        (Some(made), Some(me)) => layout::same_console_id(&made, me),
        (None, None) => {
            zip.is_file()
                && zip
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| made_together(made, n))
        }
        _ => false,
    }
}

/// What this engine made for consoles that do not say which PS5 they are: `<address>|<title>_user<8
/// hex>_` → the times, in the order they were made. Two such PS5s keep their backups in the same
/// folder, under the same names when it is an emulator's save (profile 0 on both), and nothing in
/// the files tells them apart: "Versions to keep" of one deleted the other's.
type Made = BTreeMap<String, Vec<String>>;
const MADE_FILE: &str = "save-backup-made.json";
/// More than "Versions to keep" allows, for each kind a save has.
const MADE_MAX: usize = 250;

fn made() -> &'static Mutex<Made> {
    static MADE: OnceLock<Mutex<Made>> = OnceLock::new();
    MADE.get_or_init(|| Mutex::new(load(MADE_FILE)))
}

/// A backup's name as (`<title>_user<8 hex>_`, its time); its tag is left out, so the decrypted
/// copy of a backup goes with it.
fn stem_and_time(name: &str) -> Option<(&str, &str)> {
    let at = name.find("_user")? + "_user".len() + 8 + 1;
    let time = name.get(at..at + 17)?;
    is_stamp(time).then(|| (&name[..at], time))
}

/// Notes that the backup `name` is of a save on `host`, a console that does not say which PS5 it is.
pub(crate) fn note_made(host: &str, name: &str) {
    let Some((stem, time)) = stem_and_time(name) else {
        return;
    };
    let Ok(mut g) = made().lock() else { return };
    let host = ps5upload_core::events::console_host(host);
    let times = g.entry(format!("{host}|{stem}")).or_default();
    if times.iter().any(|t| t == time) {
        return;
    }
    times.push(time.to_string());
    let over = times.len().saturating_sub(MADE_MAX);
    times.drain(..over);
    if let Err(e) = save(MADE_FILE, &*g) {
        crate::log_warn!("save backup: {e}");
    }
}

/// Whether the backups `a` and `b` are noted ([`note_made`]) as of the same save on one console.
pub(crate) fn made_together(a: &str, b: &str) -> bool {
    let (Some((stem, one)), Some((other_stem, two))) = (stem_and_time(a), stem_and_time(b)) else {
        return false;
    };
    let has = |times: &[String], t: &str| times.iter().any(|x| x == t);
    stem == other_stem
        && made().lock().is_ok_and(|g| {
            g.iter().any(|(k, times)| {
                k.split_once('|').is_some_and(|(_, s)| s == stem)
                    && has(times, one)
                    && has(times, two)
            })
        })
}

/// Says once per save and place (not at every backup) that older backups there are left as they
/// are: `console`, a PS5 that says which it is, deletes only what is known to be its own, and
/// `left` of the save's backups in the shared place of `files` can't be told.
pub(crate) fn note_shared_left(
    place: &str,
    files: &[layout::Found],
    title_id: &str,
    user: u32,
    tag: Option<&str>,
    console: Option<&str>,
) {
    if console.is_none() {
        return;
    }
    note_left(
        place,
        title_id,
        user,
        layout::shared_count(files, title_id, user, tag),
    );
}

fn note_left(place: &str, title_id: &str, user: u32, left: usize) {
    static SAID: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
    if left == 0 {
        return;
    }
    let key = format!("{place}|{title_id}|{user:08x}");
    let Ok(mut said) = SAID.get_or_init(Mutex::default).lock() else {
        return;
    };
    if said.len() >= 4096 {
        said.clear();
    }
    if said.insert(key) {
        crate::log_info!(
            "save backup: {left} older backup(s) of {title_id} in {place} were made before backups were kept per PS5 and are not known to be this PS5's, so \"Versions to keep\" leaves them as they are: they still list and restore, and can be deleted by hand"
        );
    }
}

/// [`prune_local`], never deleting any of `spared` (the backup just made, and the one a restore
/// is putting back). A spared file is told by what it is on disk, however its path is spelled.
fn prune_local_sparing(
    dir: &str,
    title_id: &str,
    user: u32,
    tag: Option<&str>,
    keep: u32,
    console: Option<&str>,
    spared: &[&Path],
) {
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let spared: Vec<PathBuf> = spared.iter().map(|p| real(p)).collect();
    let list = local_list(dir);
    let files = layout::backup_files(&list, title_id);
    let made = spared
        .first()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    // A backup here can be opened: whose a shared one is, is read from its note.
    let left = std::cell::Cell::new(0usize);
    let mine = |f: &layout::Found| {
        let is = shared_backup_is_mine(&local_path(dir, &f.rel()), console, &made);
        if !is {
            left.set(left.get() + 1);
        }
        is
    };
    for old in layout::to_prune(&files, title_id, user, tag, keep, console, &mine) {
        let p = local_path(dir, &old.rel());
        if !spared.contains(&real(&p)) {
            crate::save_about::remove(&p);
        }
    }
    if console.is_some() {
        note_left(dir, title_id, user, left.get());
    }
}

/// The layout of the folder `dir`: the backup folder's own; by game for any other (a temporary
/// folder, a console backup's).
fn arrangement_for(dir: &str) -> Arrange {
    let s = settings();
    if !s.dir.trim().is_empty() && same_dir(dir, &s.dir) {
        s.arrange()
    } else {
        Arrange::default()
    }
}

/// The local users of the console at `host`, by account ID, with their names. Kept a while.
pub(crate) fn user_name(host: &str, user: u32) -> Option<String> {
    type Seen = BTreeMap<String, (BTreeMap<u32, String>, std::time::Instant)>;
    static SEEN: OnceLock<Mutex<Seen>> = OnceLock::new();
    let seen = SEEN.get_or_init(Mutex::default);
    let fresh = |at: &std::time::Instant| at.elapsed() < Duration::from_secs(600);
    if let Some((names, at)) = seen.lock().ok()?.get(host) {
        if fresh(at) {
            return names.get(&user).cloned();
        }
    }
    let info = ps5upload_core::profile::profile_info(host).ok()?;
    let names: BTreeMap<u32, String> = info
        .users
        .into_iter()
        .map(|u| (u.uid, u.username.trim().to_string()))
        .filter(|(_, n)| !n.is_empty())
        .collect();
    let name = names.get(&user).cloned();
    if let Ok(mut g) = seen.lock() {
        g.insert(host.to_string(), (names, std::time::Instant::now()));
    }
    name
}

/// The name of `title_id` on the console at `host`, for its folder. Kept a while (found or not).
pub(crate) fn game_name(host: &str, title_id: &str) -> Option<String> {
    type Seen = BTreeMap<(String, String), (Option<String>, std::time::Instant)>;
    static SEEN: OnceLock<Mutex<Seen>> = OnceLock::new();
    let seen = SEEN.get_or_init(Mutex::default);
    let key = (host.to_string(), title_id.to_string());
    if let Some((name, at)) = seen.lock().ok()?.get(&key) {
        if at.elapsed() < Duration::from_secs(600) {
            return name.clone();
        }
    }
    let name = crate::title_name(host, title_id);
    if let Ok(mut g) = seen.lock() {
        g.insert(key, (name.clone(), std::time::Instant::now()));
    }
    name
}

/// [`console_identity`], saying once per console when it does not say which PS5 it is: its
/// backups then can't be kept apart from those of another PS5 that does not say either.
fn known_console(host: &str) -> Option<String> {
    static SAID: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
    // A PS5 that did not say is not asked again for each save of a pass (each ask waits).
    static MISSED: OnceLock<Mutex<BTreeMap<String, std::time::Instant>>> = OnceLock::new();
    let missed = MISSED.get_or_init(Mutex::default);
    if let Ok(g) = missed.lock() {
        if g.get(host)
            .is_some_and(|at| at.elapsed() < Duration::from_secs(60))
        {
            return None;
        }
    }
    let id = console_identity(host);
    if let Ok(mut g) = missed.lock() {
        match id {
            Some(_) => g.remove(host),
            None => g.insert(host.to_string(), std::time::Instant::now()),
        };
    }
    if id.is_none() {
        if let Ok(mut said) = SAID.get_or_init(Mutex::default).lock() {
            if said.len() < 256 && said.insert(host.to_string()) {
                crate::log_info!(
                    "save backup: the PS5 at {host} did not say which console it is (it answers that only with Remote Play turned on), so its backups go in each game's own folder as before, not in a folder of this PS5's own. \"Versions to keep\" then removes only backups this engine noted making for it: older ones there stay, and can be deleted by hand"
                );
            }
        }
    }
    id
}

/// Whose save `entry` is and what its folders are named after, for a place arranged `arrange`.
/// The console is asked for the user's (and game's) name only when they go in a folder name.
pub(crate) fn owner_of(host: &str, entry: &SaveEntry, arrange: Arrange) -> Owner {
    let platform = layout::platform_of(entry);
    let by_user = arrange.layout == Layout::ByUser && platform.is_some();
    let user = entry.user_id as u32;
    Owner {
        title_id: entry.title_id.clone(),
        user,
        platform,
        name: if by_user { user_name(host, user) } else { None },
        game: if by_user && arrange.game_names {
            game_name(host, &entry.title_id)
        } else {
            None
        },
        console: known_console(host),
    }
}

/// The save of a PS5 save folder (`/user/home/<8 hex>/savedata_prospero/<TITLE>`), for a decrypted
/// export of it.
pub(crate) fn ps5_save_entry(folder: &str) -> Result<SaveEntry, String> {
    let folder = folder.trim().trim_end_matches('/');
    let (title_id, _) = ps5_save_image(&format!("{folder}/x"))
        .ok_or_else(|| format!("{folder} is not a PS5 save folder"))?;
    let hex = folder
        .trim_start_matches("/user/home/")
        .split('/')
        .next()
        .unwrap_or_default();
    let user =
        u32::from_str_radix(hex, 16).map_err(|_| format!("{folder} is not a PS5 save folder"))?;
    Ok(SaveEntry {
        title_id,
        user_id: user as i32,
        path: folder.to_string(),
        size: 0,
        mtime: 0,
        kind: "ps5".into(),
    })
}

/// The name of a decrypted copy: the openable copy of the backup file `backup` is named after it
/// and kept like it (tagged `decrypted`); one asked for on its own keeps the name a shared save
/// has (never deleted by the app).
pub(crate) fn decrypted_name(backup: Option<&str>, shared_name: &str) -> Result<String, String> {
    match backup {
        Some(b) => crate::save_openable::name_for(b)
            .filter(|n| plain(n))
            .ok_or_else(|| "unexpected backup name".into()),
        None => Ok(shared_name.to_string()),
    }
}

/// A decrypted copy of the PS5 save `entry` on `host` in the user's Decrypted folder of the local
/// folder `dir`; `with`: the openable copy of that backup, laid out as the backups there are
/// (`arrange`), this many kept. Else one the person asked for on its own, always by user. The
/// file's path.
pub(crate) fn export_decrypted_local(
    host: &str,
    entry: &SaveEntry,
    dir: &str,
    arrange: Arrange,
    with: Option<(&str, u32)>,
) -> Result<String, String> {
    if dir.trim().is_empty() {
        return Err("Choose a folder for save backups first (Saves › Automatic backups).".into());
    }
    let shared = crate::save_copy::share_file(&crate::save_copy::Live::new(host), &entry.path)?;
    let arrange = Arrange {
        layout: with.map_or(Layout::ByUser, |_| arrange.layout),
        ..arrange
    };
    let mut owner = owner_of(host, entry, arrange);
    if with.is_none() {
        // A file the person asked for is never deleted by the app: it goes where it always did.
        owner.console = None;
    }
    let list = local_list(dir);
    let rel = layout::place(&list, arrange.layout, Kind::Decrypted, &owner)?;
    let folder = local_path(dir, &rel);
    std::fs::create_dir_all(&folder).map_err(|e| format!("create {}: {e}", folder.display()))?;
    let name = decrypted_name(with.map(|(b, _)| b), &shared.name)?;
    let dest = folder.join(&name);
    let part = folder.join(format!("{name}.part"));
    std::fs::copy(&shared.zip, &part)
        .and_then(|_| sync_file(&part))
        .and_then(|_| std::fs::rename(&part, &dest))
        .map_err(|e| {
            let _ = std::fs::remove_file(&part);
            format!("write {}: {e}", dest.display())
        })?;
    if let Some((_, keep)) = with {
        let files = layout::decrypted_files(&list, &entry.title_id);
        let user = entry.user_id as u32;
        // A decrypted copy carries no note: one in the shared place can't be told to be this
        // PS5's, unless the console does not say which it is (then it is where they always were).
        for old in layout::to_prune_unread(
            &files,
            &entry.title_id,
            user,
            Some(layout::DECRYPTED_TAG),
            keep,
            owner.console.as_deref(),
            &name,
        ) {
            let p = local_path(dir, &old.rel());
            if p != dest {
                let _ = std::fs::remove_file(p);
            }
        }
    }
    Ok(dest.to_string_lossy().into_owned())
}

/// Whether an automatic backup of `entry` also gets a decrypted copy under `decrypted_copy` and
/// `arrange`: by user, and a PS5 game's save (a PS4 one, or an emulator's, can't be opened).
pub(crate) fn wants_decrypted(decrypted_copy: bool, arrange: Arrange, entry: &SaveEntry) -> bool {
    decrypted_copy
        && arrange.layout == Layout::ByUser
        && layout::platform_of(entry) == Some(Platform::Ps5)
}

// ── which PS5 a backup was made on ──────────────────────────────────────
//
// A PS5 save image made on one console opened on another (both on FW 13.60, #809); between two
// firmwares nobody has tried. Whose it is is data inside it (the account and user in its
// param.sfo) and the console's save database. A user on another console is another user, so a
// backup made elsewhere would not load as this user's if it were put in place as it is. From
// 10.6.0 a backup notes the PS5 it was made on (its Remote Play host-id, the console's MAC) in
// the zip's comment; a plain restore of one made on another is not put in place as it is but
// goes the way Restore to another user does (`restore_zip_any_user`). Older backups, and consoles
// that don't say (Remote Play off), are unknown and never refused.

/// The message for a backup made on another PS5.
pub(crate) const OTHER_CONSOLE_ERROR: &str = "This backup was made on another PS5, so it can't be put back as it is: it would not load as this user's. In Save Data, use Restore to this PS5… beside it, which makes it theirs.";

type Identities = Mutex<BTreeMap<String, (String, std::time::Instant)>>;

fn identities() -> &'static Identities {
    static SEEN: OnceLock<Identities> = OnceLock::new();
    SEEN.get_or_init(Mutex::default)
}

/// [`console_identity`], or the last one that address gave: a PS5 stops saying which it is when its
/// Remote Play is switched off. For what is only shown; what must not go to another PS5 asks anew.
pub(crate) fn console_identity_last(host: &str) -> Option<String> {
    console_identity(host).or_else(|| Some(identities().lock().ok()?.get(host)?.0.clone()))
}

/// The PS5 at `host` (its host-id): None when it does not say. Kept for a while per address.
pub(crate) fn console_identity(host: &str) -> Option<String> {
    let seen = identities();
    if let Some((id, at)) = seen.lock().ok()?.get(host) {
        if at.elapsed() < Duration::from_secs(600) {
            return Some(id.clone());
        }
    }
    let id = ps5upload_core::ddp::probe(host, Duration::from_millis(1500))
        .ok()
        .map(|st| st.host_id.trim().to_ascii_uppercase())
        .filter(|id| !id.is_empty())?;
    if let Ok(mut g) = seen.lock() {
        g.insert(host.to_string(), (id.clone(), std::time::Instant::now()));
    }
    remember_console(host, &id);
    Some(id)
}

/// Address → the id of the PS5 last seen there, kept across engine restarts: a backup names its
/// PS5 by id, and that PS5 may be off when somebody wants to know which one it is (#1101).
const CONSOLES_FILE: &str = "save-backup-consoles.json";

fn known_consoles() -> &'static Mutex<BTreeMap<String, String>> {
    static KNOWN: OnceLock<Mutex<BTreeMap<String, String>>> = OnceLock::new();
    KNOWN.get_or_init(|| Mutex::new(load(CONSOLES_FILE)))
}

fn remember_console(host: &str, id: &str) {
    let Ok(mut g) = known_consoles().lock() else {
        return;
    };
    if g.get(host).map(String::as_str) == Some(id) {
        return;
    }
    // A PS5 has one address: the one it had before is not its own any more.
    g.retain(|_, known| known != id);
    g.insert(host.to_string(), id.to_string());
    let _ = save(CONSOLES_FILE, &*g);
}

/// A console id as a backup's `made_on` has it (the folder's spelling).
fn made_on_id(id: &str) -> Option<String> {
    layout::console_dir(id).and_then(|d| layout::console_of_dir(&d).map(String::from))
}

/// The consoles whose id is known, `(address, id)`: `seen` (as `remember_console` keeps them)
/// first, then `sent` (what a helper was last sent to), one address per id.
fn consoles_known(
    seen: &BTreeMap<String, String>,
    sent: Vec<(String, String)>,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (addr, id) in seen.iter().map(|(a, i)| (a.clone(), i.clone())).chain(sent) {
        let Some(id) = made_on_id(&id) else { continue };
        if !out.iter().any(|(a, i)| *a == addr || *i == id) {
            out.push((addr, id));
        }
    }
    out
}

#[derive(Deserialize)]
pub struct ConsolesQuery {
    /// The PS5 to look at now.
    #[serde(default, alias = "console", alias = "host")]
    pub addr: Option<String>,
}

/// `GET /api/save-backup/consoles?addr=` — `{here, consoles: [{addr, id}]}`: which PS5 a backup's
/// `made_on` is (#1101), also when it is off. `here`: the id of the PS5 at `addr`, null when it
/// was never told (it says so only with Remote Play on).
pub async fn get_consoles(Query(q): Query<ConsolesQuery>) -> Response {
    let r = tokio::task::spawn_blocking(move || {
        let addr = q.addr.unwrap_or_default().trim().to_string();
        let live = (!addr.is_empty())
            .then(|| console_identity(&addr))
            .flatten()
            .and_then(|id| made_on_id(&id));
        let seen = known_consoles()
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let consoles = consoles_known(&seen, crate::helper_send::console_ids());
        let here = live.or_else(|| {
            let known = consoles.iter().find(|(a, _)| *a == addr)?;
            Some(known.1.clone())
        });
        json!({
            "here": here,
            "consoles": consoles
                .into_iter()
                .map(|(addr, id)| json!({ "addr": addr, "id": id }))
                .collect::<Vec<_>>(),
        })
    })
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// A backup zip's comment naming the PS5 it was made on and the user whose save it is ("" when
/// neither is known).
pub(crate) fn backup_note(console: Option<&str>, user: Option<u32>) -> String {
    if console.is_none() && user.is_none() {
        return String::new();
    }
    let mut note = json!({ "ps5upload": "save-backup" });
    if let Some(c) = console {
        note["console"] = json!(c);
    }
    if let Some(u) = user {
        note["user"] = json!(format!("{u:08x}"));
    }
    note.to_string()
}

/// The PS5 the backup `zip` was made on, from its comment; None for an older backup.
pub(crate) fn backup_console(zip: &Path) -> Option<String> {
    let note: Value = serde_json::from_str(&zip_comment(zip).ok()?).ok()?;
    if note.get("ps5upload").and_then(Value::as_str) != Some("save-backup") {
        return None;
    }
    note.get("console")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|c| !c.is_empty())
}

/// The user whose save the backup `zip` holds: from its comment, else from an automatic backup's
/// file name (`<title>_user<8 hex>_<stamp>.zip`). None for a zip that does not say.
pub(crate) fn backup_user(zip: &Path, title_id: &str) -> Option<u32> {
    let noted = zip_comment(zip)
        .ok()
        .and_then(|c| serde_json::from_str::<Value>(&c).ok())
        .filter(|n| n.get("ps5upload").and_then(Value::as_str) == Some("save-backup"))
        .and_then(|n| {
            let hex = n.get("user")?.as_str()?.to_string();
            u32::from_str_radix(&hex, 16).ok()
        });
    noted.or_else(|| {
        let name = zip.file_name()?.to_str()?;
        parse_backup_name(title_id, name).map(|(user, _)| user)
    })
}

/// The message for a backup of another user's save.
pub(crate) const OTHER_USER_ERROR: &str = "This backup is another user's save, and it would not load as this user's. Use Restore to another user in the game's backups instead.";

/// Err when the backup `zip` holds the save of a user other than `user`; unknown is fine.
pub(crate) fn same_user(zip: &Path, title_id: &str, user: u32) -> Result<(), String> {
    match backup_user(zip, title_id) {
        Some(made) if made != user => Err(OTHER_USER_ERROR.into()),
        _ => Ok(()),
    }
}

/// Err when the backup `zip` was made on a PS5 other than `here`; unknown either side is fine.
pub(crate) fn same_console(zip: &Path, here: Option<&str>) -> Result<(), String> {
    match (backup_console(zip), here) {
        (Some(made), Some(here)) if !made.eq_ignore_ascii_case(here) => {
            Err(OTHER_CONSOLE_ERROR.into())
        }
        _ => Ok(()),
    }
}

/// Copies the save folder `entry` off `host` into `tmp/<title_id>` and tidies it for a backup
/// (`backup_finalize`). `verify` runs once the copy is here: an Err stops there.
pub(crate) fn download_save(
    host: &str,
    entry: &SaveEntry,
    tmp: &Path,
    verify: &dyn Fn() -> Result<(), String>,
) -> Result<(), String> {
    let want = tmp.join(&entry.title_id);
    match crate::ps2_saves::place_of(&entry.path).filter(|p| p.loose) {
        // Only some of a folder's entries are the save: each is copied on its own.
        Some(place) => {
            std::fs::create_dir_all(&want).map_err(|e| format!("{}: {e}", want.display()))?;
            for e in folder_entries(host, place.folder)? {
                let Some(name) = e.get("name").and_then(Value::as_str) else {
                    continue;
                };
                if name == "." || name == ".." || !place.holds(name) {
                    continue;
                }
                let kind = if e.get("kind").and_then(Value::as_str) == Some("dir") {
                    "folder"
                } else {
                    "file"
                };
                download_still(host, &format!("{}/{name}", place.folder), &want, kind)?;
            }
        }
        None => {
            download_still(host, &entry.path, tmp, "folder")?;
            // The copy is named after the folder, and the backup after the title: a PlayStation
            // 2 emulator's save is its `memcards` or saved states folder.
            let leaf = entry.path.rsplit('/').next().unwrap_or_default();
            let got = tmp.join(ps5upload_core::host_names::escape_name(leaf)?);
            if got != want {
                std::fs::rename(&got, &want).map_err(|e| format!("{}: {e}", got.display()))?;
            }
        }
    }
    verify()?;
    // The emulators' saves are plain files: kept as they are.
    if !crate::emulator_saves::is_emulator_save(entry) {
        backup_finalize(&tmp.join(&entry.title_id)).map_err(|e| format!("{e:#}"))?;
    }
    Ok(())
}

/// Copies `src` on `host` (a file, or a folder: `kind`) into the local folder `dest`. A name
/// this computer can't hold (a game may name a save file `options\x.xml`) is kept under its
/// reversible form (`host_names`), and `upload_kept` puts it back exactly (#729).
///
/// Something that was written to meanwhile is copied again ([`until_still`]). What never holds
/// still (a log) is kept as it came: the transfer's log line names it.
pub(crate) fn download(host: &str, src: &str, dest: &Path, kind: &str) -> Result<(), String> {
    until_still(COPY_PAUSE, || download_once(host, src, dest, kind)).map(|_| ())
}

/// [`download`] for a save: half an old and half a new one is no backup, so one that never holds
/// still is an error.
fn download_still(host: &str, src: &str, dest: &Path, kind: &str) -> Result<(), String> {
    let changed = until_still(COPY_PAUSE, || download_once(host, src, dest, kind))?;
    if changed.is_empty() {
        return Ok(());
    }
    Err(format!(
        "save_keeps_changing: the game kept writing to this save while it was copied ({}); \
         nothing was backed up",
        changed.join(", ")
    ))
}

/// One copy; the files that were written to while they were read.
fn download_once(host: &str, src: &str, dest: &Path, kind: &str) -> Result<Vec<String>, String> {
    let start = post(
        "/api/transfer/download",
        json!({
            "addr": host,
            "src_path": src,
            "dest_dir": dest.to_string_lossy(),
            "kind": kind,
            "escape_names": true,
        }),
    )?;
    let job = start
        .get("job_id")
        .and_then(Value::as_str)
        .ok_or("download did not start")?;
    finished_job(job).map(|v| changed_in(&v))
}

/// Uploads the files of the local folder `src` (one `download` made, or a backup of one) into
/// `dest_root` on `host`, each under the console name its kept name stands for (#729).
pub(crate) fn upload_kept(host: &str, src: &Path, dest_root: &str) -> Result<(), String> {
    let start = post(
        "/api/transfer/dir",
        json!({
            "addr": host,
            "src_dir": src.to_string_lossy(),
            "dest_root": dest_root,
            "excludes": [],
            "unescape_names": true,
        }),
    )?;
    let job = start
        .get("job_id")
        .and_then(Value::as_str)
        .ok_or("upload did not start")?;
    wait_job(job)
}

/// Every entry of the folder `path` on `host`.
pub(crate) fn folder_entries(host: &str, path: &str) -> Result<Vec<Value>, String> {
    all_entries(&|offset| {
        get(&format!(
            "/api/ps5/list-dir?addr={}&path={}&offset={offset}&limit={LIST_PAGE}",
            enc(host),
            enc(path)
        ))
    })
}

fn set_status(f: impl FnOnce(&mut Status)) {
    f(&mut shared().lock().unwrap_or_else(|e| e.into_inner()).status);
}

/// Marks a pass running, and clears that however the pass ends. A panic used to leave it set, and
/// every later tick then returned at once: no automatic backup until the engine restarted, with
/// no error anywhere.
struct PassRunning;

impl PassRunning {
    /// `None`: a pass already runs.
    fn begin() -> Option<Self> {
        let mut g = shared().lock().unwrap_or_else(|e| e.into_inner());
        if g.status.running {
            return None;
        }
        g.status.running = true;
        Some(Self)
    }
}

impl Drop for PassRunning {
    fn drop(&mut self) {
        set_status(|st| {
            st.running = false;
            if std::thread::panicking() {
                st.last_error = Some("the backup pass stopped unexpectedly".to_string());
            }
        });
    }
}

/// One pass over every console in the settings. Does nothing when the feature is off, no folder
/// is set, or a pass is already running. `why` says what started it, for the log (#1047).
pub fn run_pass(why: &str) -> Result<(), String> {
    local_run("auto", None, None, why)
}

/// Continue the last run (`ids` None: what it left) or Retry some of its saves (`ids`).
pub(crate) fn run_again(ids: Option<BTreeSet<String>>) -> Result<(), String> {
    let (trigger, why) = if ids.is_some() {
        ("retry", "asked to retry some saves of the last run")
    } else {
        ("continue", "asked to continue the last run")
    };
    local_run(trigger, ids.as_ref(), None, why)
}

/// How a backup an automation asked for ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Planned {
    /// This many saves are backed up; none had changed when it is 0.
    Done(u32),
    /// Something else runs on the PS5, or another backup does: nothing was looked at.
    Later,
    Failed(String),
}

/// Why a planned run left its console out: it was busy, not away.
const BUSY: &str = "busy";

/// Backs up the changed saves of `host` alone, for an automation. It needs only the folder: the
/// automatic rounds may be off, and `host` need not be on their list. Blocking, to the end.
pub(crate) fn run_planned(host: &str) -> Planned {
    if settings().dir.trim().is_empty() {
        return Planned::Failed("Choose a folder in Saves › Automatic backups first.".into());
    }
    if console_busy(host) || crate::falls_asleep::resting(host) {
        return Planned::Later;
    }
    let last = || runs::global().last(Which::Local);
    let before = last().map(|r| r.id);
    if let Err(e) = local_run("planned", None, Some(host), "an automation") {
        return Planned::Failed(e);
    }
    match last() {
        Some(r) if Some(&r.id) != before.as_ref() => planned_end(&r, host),
        // No run of ours: another one held the place.
        _ => Planned::Later,
    }
}

fn planned_end(r: &runs::Run, host: &str) -> Planned {
    match r.unreached.get(host).map(String::as_str) {
        Some(BUSY) => return Planned::Later,
        Some(why) => return Planned::Failed(why.to_string()),
        None => {}
    }
    let s = r.summary();
    let missed = s.failed + s.left;
    if missed == 0 {
        return Planned::Done(s.verified);
    }
    // Never "not backed up:" and then nothing.
    let why = s.first_error.or(s.reason).filter(|w| !w.is_empty());
    Planned::Failed(why.unwrap_or_else(|| missed.to_string()))
}

/// The one log line a run writes before it starts (#1047): why it started, each console it looked
/// at and why (on the list, turned on, busy, not answering), the ones left out, and how much it
/// plans to copy. `consoles`: (console, what happened to it); `todo`: (console, bytes) per save.
fn run_plan_line(
    id: &str,
    trigger: &str,
    why: &str,
    consoles: &[(String, String)],
    skipped: &[String],
    todo: &[(&str, i64)],
) -> String {
    let bytes = |h: Option<&str>| -> i64 {
        todo.iter()
            .filter(|(t, _)| h.is_none_or(|h| *t == h))
            .map(|(_, b)| (*b).max(0))
            .sum()
    };
    let count = |h: &str| todo.iter().filter(|(t, _)| *t == h).count();
    let mut line = format!(
        "save backup run {id} ({trigger}): started because {why}; plans {} saves, {} bytes",
        todo.len(),
        bytes(None)
    );
    if consoles.is_empty() {
        line.push_str("; no console to look at");
    }
    for (h, what) in consoles {
        line.push_str(&format!(
            "; {h}: {what}, {} saves, {} bytes",
            count(h),
            bytes(Some(h))
        ));
    }
    if !skipped.is_empty() {
        line.push_str(&format!("; left out by choice: {}", skipped.join(", ")));
    }
    line
}

/// The backup folder's record of what it holds (`DONE_FILE`).
struct LocalRecords(Mutex<Done>);

impl crate::save_backup_pass::Records for LocalRecords {
    fn done(&self, place: Place) -> Done {
        match place {
            Place::Local => self.0.lock().unwrap_or_else(|e| e.into_inner()).clone(),
            _ => Done::new(),
        }
    }

    fn mark(&self, place: Place, key: &str, seen: Seen) {
        if place != Place::Local {
            return;
        }
        let mut done = self.0.lock().unwrap_or_else(|e| e.into_inner());
        done.insert(key.to_string(), seen);
        if let Err(e) = save(DONE_FILE, &*done) {
            // Unrecorded, every save backed up would be backed up again at each pass.
            crate::log_warn!("save backup: the record of what was backed up was not kept: {e}");
        }
    }
}

/// A pass of the automatic backups into a new run (`trigger`): every console's saves that changed
/// (`auto`, `manual`), or the last run again (`continue`, `retry` with `ids`).
fn local_run(
    trigger: &str,
    ids: Option<&BTreeSet<String>>,
    only: Option<&str>,
    why: &str,
) -> Result<(), String> {
    use crate::save_backup_pass::{self as pass, Ctx, Dest, DriveDest, LocalDest, Records, Retry};
    let mut s = settings();
    // Planned by an automation: that PS5, whether or not the automatic rounds are on.
    if let Some(host) = only {
        s.enabled = true;
        s.hosts = vec![host.to_string()];
    }
    if !s.enabled || s.dir.trim().is_empty() {
        if trigger == "auto" || trigger == "manual" {
            return Ok(());
        }
        return Err("turn the automatic backups on and choose a folder first".into());
    }
    let journal = runs::global();
    let last = journal.last(Which::Local);
    if matches!(trigger, "continue" | "retry") && last.is_none() {
        return Err("there is no earlier backup to continue".into());
    }
    let Some(_running) = PassRunning::begin() else {
        return Ok(());
    };
    let run = journal.begin(Which::Local, trigger)?;
    let records = LocalRecords(Mutex::new(load(DONE_FILE)));
    let console = pass::Live;
    let mut copies = crate::save_backup_console::Copies::new(&s.console_drive, s.keep, s.arrange());
    // Each console looked at and what came of it, for the run's log line.
    let mut looked: Vec<(String, String)> = Vec::new();
    let todo: Vec<(usize, String, SaveEntry)> = match (&last, trigger) {
        (Some(l), "continue" | "retry") => pass::carry_over(&console, &run, l, ids),
        _ => {
            let mut todo = Vec::new();
            let done = records.done(Place::Local);
            for host in &s.hosts {
                if console_busy(host) {
                    looked.push((host.clone(), "on the list, busy (left for later)".into()));
                    if only.is_some() {
                        run.unreached(host, BUSY);
                    }
                    continue;
                }
                // Its helper can answer for a while after it was sent to rest.
                if crate::falls_asleep::resting(host) {
                    looked.push((host.clone(), "on the list, resting (left for later)".into()));
                    continue;
                }
                // A console that does not answer (off, asleep, no helper) is simply not due now.
                let list = match list_saves(host) {
                    Ok(l) => l,
                    Err(e) => {
                        looked.push((host.clone(), format!("on the list, not answering ({e})")));
                        run.unreached(host, &e);
                        continue;
                    }
                };
                // Nor one that can't say what runs: a save being written is never copied.
                let running = match crate::save_backup_server::running_titles(host) {
                    Ok(r) => r,
                    Err(e) => {
                        looked.push((host.clone(), format!("on the list, not answering ({e})")));
                        run.unreached(host, &e);
                        continue;
                    }
                };
                looked.push((host.clone(), "on the list".into()));
                let now = (now_ms() / 1000) as i64;
                // Said in the run: a later round takes them, once their game is closed. One an
                // automation asked for may have no such round.
                if only.is_none() {
                    let waits = waiting_titles(host, &list, &done, now, &running);
                    if !waits.is_empty() {
                        run.waiting(host, &waits);
                    }
                }
                let drive = crate::save_backup_pass::Console::drive(&console, host);
                let mut items = Vec::new();
                for entry in needing_backup(host, &list, &done, now, &running) {
                    let mut places = vec![Place::Local];
                    let mut away = None;
                    if let Some(c) = copies.as_mut() {
                        match c.unready(drive.as_ref(), host) {
                            None => places.push(Place::Drive),
                            Some(why) => {
                                c.note_skipped(drive.as_ref(), host);
                                away = Some(why);
                            }
                        }
                    }
                    let mut item =
                        runs::new_item(host, entry, done_key(host, &entry.path), &places);
                    if let Some(why) = away {
                        item.dests.insert(
                            Place::Drive,
                            runs::DestStatus {
                                step: runs::Step::Skipped,
                                error: Some(why),
                                ..Default::default()
                            },
                        );
                    }
                    items.push((item, entry.clone()));
                }
                drop(drive);
                // The chosen console folders too (#899).
                items.extend(pass::plan_folders(
                    &console,
                    host,
                    &s.folders,
                    Place::Local,
                    &records,
                    copies.as_mut(),
                    false,
                ));
                for (i, e) in pass::add_items(&run, items) {
                    todo.push((i, host.clone(), e));
                }
            }
            todo
        }
    };
    if matches!(trigger, "continue" | "retry") {
        for (_, h, _) in &todo {
            if !looked.iter().any(|(l, _)| l == h) {
                looked.push((h.clone(), "left by the last run".into()));
            }
        }
    }
    crate::log_info!(
        "{}",
        run_plan_line(
            run.id(),
            trigger,
            why,
            &looked,
            &s.skipped_hosts,
            &todo
                .iter()
                .map(|(_, h, e)| (h.as_str(), e.size))
                .collect::<Vec<_>>(),
        )
    );
    let decrypted = std::cell::RefCell::new(DecryptedStatus::default());
    let mut local_dest = LocalDest {
        dir: s.dir.clone(),
        keep: s.keep,
        layout: s.layout,
    };
    let mut drive = copies.map(|copies| DriveDest {
        copies,
        console: &console,
        layout: s.layout,
    });
    let retry = Retry::live();
    let stopped = {
        let mut dests: Vec<&mut dyn Dest> = vec![&mut local_dest];
        if let Some(d) = drive.as_mut() {
            dests.push(d);
        }
        let mut on_verified = |host: &str, entry: &SaveEntry, place: Place, file: &str| {
            // And a decrypted copy, when asked for; never a reason the backup failed. None with
            // a helper that writes a read save back: every backup would rewrite the save.
            if place == Place::Local && wants_decrypted(s.decrypted_copy, s.arrange(), entry) {
                let with = Some((file, s.keep));
                let r = crate::save_openable::with_reading_helper(
                    || helper_reads_only(host),
                    || export_decrypted_local(host, entry, &s.dir, s.arrange(), with),
                );
                if let Err(e) = &r {
                    crate::log_warn!(
                        "save backup: decrypted copy of {} on {host}: {e}",
                        entry.title_id
                    );
                }
                decrypted.borrow_mut().record(&r);
            }
        };
        let mut ctx = Ctx {
            console: &console,
            run: &run,
            retry: &retry,
            arrange: s.arrange(),
            dests,
            streak: BTreeMap::new(),
            records: &records,
            on_verified: &mut on_verified,
        };
        // The switch may be turned off part-way through a long pass; a planned one never asked it.
        pass::execute(&mut ctx, &todo, &|| only.is_some() || settings().enabled)
    };
    let summary = run.finish(stopped);
    if only.is_none() {
        // An automation says itself how its backup went.
        crate::save_backup_pass::tell_of("local", &summary);
    }
    if summary.total == 0 && trigger == "auto" {
        // Nothing had changed: no run to show for it.
        journal.discard(Which::Local);
    }
    let here = summary
        .places
        .get(&Place::Local)
        .cloned()
        .unwrap_or_default();
    let failed = here.failed + here.left;
    if here.verified > 0 || failed > 0 {
        crate::log_info!(
            "save backup: {} saved, {failed} failed ({})",
            here.verified,
            s.dir
        );
    }
    let decrypted = decrypted.into_inner();
    set_status(|st| {
        st.running = false;
        st.last_at = now_ms();
        st.backed_up = here.verified;
        st.failed = failed.max(summary.read_failed);
        st.last_error = summary
            .first_error
            .clone()
            .or(here.first_error)
            .or_else(|| summary.reason.clone());
        if let Some(c) = drive.map(|d| d.copies.status).filter(|c| c.at > 0) {
            st.console_copy = Some(c);
        }
        if decrypted.at > 0 {
            st.decrypted = Some(decrypted);
        }
    });
    Ok(())
}

/// Copies the backups `made` of the saves `entries` from `host` (Back up now, a snapshot) to the
/// PS5 drive, when one is chosen, and notes what happened in the status. `openable`: the openable
/// copy of the one backup made, copied there too. `note`: told when a copy is sent and when it is
/// checked, with the drive.
fn copy_made(
    host: &str,
    entries: &[&SaveEntry],
    made: &[PathBuf],
    openable: Option<&Path>,
    s: &Settings,
    note: &dyn Fn(crate::save_backup_console::CopyStep, &str),
) {
    let Some(mut copies) =
        crate::save_backup_console::Copies::new(&s.console_drive, s.keep, s.arrange())
    else {
        return;
    };
    let drive = copies.drive().to_string();
    let tell = |step| note(step, &drive);
    let live = crate::save_backup_console::Live(host);
    let noting = crate::save_backup_console::Noting {
        inner: &live,
        note: &tell,
    };
    for (entry, zip) in entries.iter().zip(made) {
        let owner = owner_of(host, entry, s.arrange());
        copies.copy(&noting, host, &owner, zip);
        if let Some(zip) = openable {
            if let Err(e) = copies.copy_openable(&noting, host, &owner, zip) {
                crate::log_warn!("save backup: no openable copy on {host} {drive}: {e}");
            }
        }
    }
    set_status(|st| st.console_copy = Some(copies.status));
}

// ── snapshots (while the game runs) ─────────────────────────────────────

/// Whether `title_id` runs on `host` (an app process carrying it).
pub(crate) fn title_running(host: &str, title_id: &str) -> Result<bool, String> {
    Ok(running_of(host, &[title_id])?.is_some())
}

/// Which of `titles` runs on `host` (an app process carrying it), if one does.
pub(crate) fn running_of<'a>(host: &str, titles: &[&'a str]) -> Result<Option<&'a str>, String> {
    let list = ps5upload_core::process_mgr::process_list(host)
        .map_err(|e| format!("could not check the running game: {e:#}"))?;
    Ok(titles.iter().copied().find(|t| {
        list.processes
            .iter()
            .any(|p| p.kind == "app" && p.title_id.eq_ignore_ascii_case(t))
    }))
}

/// Every file of a save folder with its size and time, sorted: two equal fingerprints mean
/// nothing was written between them. The console's own times, compared with each other only, so
/// the two machines' clocks never matter. A PS5 save is looked at two levels deep, as the saves
/// list measures it; one of an emulator as deep as its saves are measured (and one loose in a
/// folder, as only its own entries there).
pub(crate) fn fingerprint(
    host: &str,
    entry: &SaveEntry,
) -> Result<Vec<(String, u64, i64)>, String> {
    fingerprint_with(&|p| folder_entries(host, p), entry)
}

/// [`fingerprint`] over `list`, which answers a folder's whole listing: a write past the first
/// page has to change the fingerprint as well.
fn fingerprint_with(
    list: &dyn Fn(&str) -> Result<Vec<Value>, String>,
    entry: &SaveEntry,
) -> Result<Vec<(String, u64, i64)>, String> {
    let depth = if crate::emulator_saves::is_emulator_save(entry) {
        crate::emulator_saves::DEPTH
    } else {
        1
    };
    let place = crate::ps2_saves::place_of(&entry.path);
    let folder = place.as_ref().map_or(entry.path.as_str(), |p| p.folder);
    let keep = |name: &str| place.as_ref().is_none_or(|p| p.holds(name));
    let mut out = Vec::new();
    fingerprint_in(list, folder, "", depth, &keep, &mut out)?;
    out.sort();
    Ok(out)
}

/// [`fingerprint`] of the folder `path` (`rel` its place in the save), `depth` folders further.
/// Of the save's own folder (`rel` empty), only the entries `keep` takes.
fn fingerprint_in(
    list: &dyn Fn(&str) -> Result<Vec<Value>, String>,
    path: &str,
    rel: &str,
    depth: u32,
    keep: &dyn Fn(&str) -> bool,
    out: &mut Vec<(String, u64, i64)>,
) -> Result<(), String> {
    for e in list(path)? {
        let name = e.get("name").and_then(Value::as_str).unwrap_or_default();
        if name.is_empty() || name == "." || name == ".." || (rel.is_empty() && !keep(name)) {
            continue;
        }
        let here = format!("{rel}{name}");
        if depth > 0 && e.get("kind").and_then(Value::as_str) == Some("dir") {
            fingerprint_in(
                list,
                &format!("{path}/{name}"),
                &format!("{here}/"),
                depth - 1,
                keep,
                out,
            )?;
        } else {
            out.push((
                here,
                e.get("size").and_then(Value::as_u64).unwrap_or(0),
                e.get("mtime").and_then(Value::as_i64).unwrap_or(0),
            ));
        }
    }
    Ok(())
}

/// How long a save must stay unwritten before a snapshot copies it, and how often to try.
const SNAP_QUIET: Duration = Duration::from_secs(3);
const SNAP_TRIES: u32 = 3;
pub const SNAP_TAG: &str = "snap";

/// Back up the saves of `title_id` on `host` now, while its game may run: each copy is taken
/// only while the save sat still, and kept only if it still had not changed once copied (a game
/// saving mid-copy would leave a torn backup). Tagged `snap`, kept apart from the automatic ones.
/// `while_running`: whether that is what the person wants when it does run.
pub fn snapshot(host: &str, title_id: &str, while_running: WhileRunning) -> Result<Now, String> {
    let s = settings();
    place_asked(&s.dir, crate::save_backup_server::configured())?;
    let saves: Vec<SaveEntry> = list_saves(host)?
        .into_iter()
        .filter(|e| e.title_id.eq_ignore_ascii_case(title_id))
        .collect();
    if saves.is_empty() {
        return Err(format!("{title_id} has no save on this PS5 yet."));
    }
    let apps: Vec<&str> = saves
        .iter()
        .flat_map(|e| crate::emulator_saves::titles_of(crate::emulator_saves::app_of(e)))
        .collect();
    // A snapshot asks nothing of a PS5 that can't say what runs: it is safe either way.
    let writer = match running_of(host, &apps) {
        Err(e) if while_running != WhileRunning::Now => return Err(e),
        r => r.ok().flatten(),
    };
    let running = writer.map(str::to_string);
    if while_running != WhileRunning::Now {
        if let Some(app) = writer {
            let entries: Vec<&SaveEntry> = saves.iter().collect();
            let queue = &crate::save_backup_later::add;
            if let Some(left) = left_for_later(host, &entries, app, while_running, queue)? {
                return Ok(left);
            }
        }
    }
    let mut made = Vec::new();
    for entry in &saves {
        made.push(back_up_asked(host, entry, &s, true)?);
    }
    if !s.dir.trim().is_empty() {
        copy_made(
            host,
            &saves.iter().collect::<Vec<_>>(),
            &made,
            None,
            &s,
            &|_, _| {},
        );
    }
    crate::log_info!(
        "save backup: snapshot of {title_id} on {host} ({} file(s))",
        made.len()
    );
    Ok(Now::Made {
        files: made,
        openable: None,
        running,
    })
}

/// Where a backup the person asks for goes.
#[derive(Debug, PartialEq, Clone, Copy)]
enum Asked {
    Folder,
    Share,
}

/// The backup folder; with none chosen, the network share the save backups go to. Someone who set
/// up only the share was told to choose a folder first.
fn place_asked(dir: &str, share: bool) -> Result<Asked, String> {
    if !dir.trim().is_empty() {
        Ok(Asked::Folder)
    } else if share {
        Ok(Asked::Share)
    } else {
        Err("Choose a folder for save backups first (Saves › Automatic backups).".into())
    }
}

/// One backup the person asked for, in the place [`place_asked`] names; `snap`: the game runs, so
/// it is a snapshot. The path it was made at (gone again for one on the share: only its name is
/// used).
fn back_up_asked(
    host: &str,
    entry: &SaveEntry,
    s: &Settings,
    snap: bool,
) -> Result<PathBuf, String> {
    let make = |s: &Settings| {
        if snap {
            snapshot_one(host, entry, s)
        } else {
            back_up_one(host, entry, &s.dir, s.keep, None, &|| Ok(()))
        }
    };
    if place_asked(&s.dir, crate::save_backup_server::configured())? == Asked::Folder {
        return make(s);
    }
    let dir = make_temp_dir(&entry.title_id)?;
    let here = Settings {
        dir: dir.to_string_lossy().into_owned(),
        keep: 1,
        ..s.clone()
    };
    let made = make(&here).and_then(|zip| {
        crate::save_backup_server::store_asked(host, entry, &zip)?;
        Ok(zip)
    });
    let _ = cleanup_temp_dir(&here.dir);
    made
}

/// One save's snapshot (see `snapshot`).
fn snapshot_one(host: &str, entry: &SaveEntry, s: &Settings) -> Result<PathBuf, String> {
    let title_id = &entry.title_id;
    let mut last = String::new();
    for _ in 0..SNAP_TRIES {
        let before = fingerprint(host, entry)?;
        std::thread::sleep(SNAP_QUIET);
        if fingerprint(host, entry)? != before {
            last = "the game was saving".into();
            continue;
        }
        let check = || match fingerprint(host, entry) {
            Ok(after) if after == before => Ok(()),
            Ok(_) => Err("the game saved while it was copied".to_string()),
            Err(e) => Err(e),
        };
        match back_up_one(host, entry, &s.dir, s.keep, Some(SNAP_TAG), &check) {
            Ok(p) => return Ok(p),
            Err(e) => last = e,
        }
    }
    Err(format!(
        "Could not take a clean copy of {title_id}'s save ({last}). Try again in a moment."
    ))
}

/// What each Back up now still does while its request is open, by game and user: the step and,
/// for a copy, the PS5 drive. The backup in the folder is made first, and its copy on a PS5 drive
/// can take minutes after it (#1039), so Save Data says what the button still waits for.
type NowSteps = BTreeMap<(String, u32), (&'static str, Option<String>)>;

fn now_steps() -> &'static Mutex<NowSteps> {
    static STEPS: OnceLock<Mutex<NowSteps>> = OnceLock::new();
    STEPS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// One Back up now in flight, listed in `now_steps` until it is dropped.
struct NowRun((String, u32));

impl NowRun {
    /// Starts at "saving": reading the save off the PS5 into the backup folder.
    fn begin(title_id: &str, user_id: u32) -> NowRun {
        let run = NowRun((title_id.to_ascii_uppercase(), user_id));
        run.step("saving", None);
        run
    }

    fn step(&self, step: &'static str, drive: Option<&str>) {
        if let Ok(mut m) = now_steps().lock() {
            m.insert(self.0.clone(), (step, drive.map(str::to_string)));
        }
    }
}

impl Drop for NowRun {
    fn drop(&mut self) {
        if let Ok(mut m) = now_steps().lock() {
            m.remove(&self.0);
        }
    }
}

/// The Back up now runs still open: `[{title_id, user_id, step, drive}]`, `step` one of
/// `saving`, `copying`, `checking`.
fn now_busy() -> Vec<Value> {
    now_steps()
        .lock()
        .map(|m| {
            m.iter()
                .map(|((t, u), (step, drive))| {
                    json!({ "title_id": t, "user_id": u, "step": step, "drive": drive })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// What a backup asked for does when the save's game (or emulator) is running (#1448).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WhileRunning {
    /// Nothing: the answer names the running title.
    Ask,
    /// The save is backed up once the game is closed (`save_backup_later`).
    Later,
    /// It is copied at once, while the save sits still (a snapshot).
    Now,
}

/// How a backup asked for went.
pub enum Now {
    /// `running`: the title that ran while it was copied.
    Made {
        files: Vec<PathBuf>,
        openable: Option<Openable>,
        running: Option<String>,
    },
    /// Not made: `app` is running. `queued`: it is made once that is closed.
    Running { app: String, queued: bool },
}

/// [`Now`] as the routes answer it.
struct Told {
    /// The backups' file names; none when no backup was made.
    files: Vec<String>,
    openable: Option<Openable>,
    /// The title that runs and may be writing the save.
    running: Option<String>,
    /// No backup yet: it is made once `running` is closed.
    queued: bool,
}

impl Now {
    fn told(self) -> Told {
        match self {
            Now::Made {
                files,
                openable,
                running,
            } => {
                let name = |p: &PathBuf| Some(p.file_name()?.to_str()?.to_string());
                Told {
                    files: files.iter().filter_map(name).collect(),
                    openable,
                    running,
                    queued: false,
                }
            }
            Now::Running { app, queued } => Told {
                files: Vec::new(),
                openable: None,
                running: Some(app),
                queued,
            },
        }
    }
}

/// What a caller that does not say `while_running` gets: a copy at once, as before it could be
/// said. An older app takes any success for a backup that is there.
fn asked_choice(said: Option<WhileRunning>) -> WhileRunning {
    said.unwrap_or(WhileRunning::Now)
}

/// `app` runs and may be writing `entries`: what the person chose. `None`: copy them now.
fn left_for_later(
    host: &str,
    entries: &[&SaveEntry],
    app: &str,
    choice: WhileRunning,
    queue: &dyn Fn(crate::save_backup_later::Waiting) -> Result<(), String>,
) -> Result<Option<Now>, String> {
    if choice == WhileRunning::Now {
        return Ok(None);
    }
    let queued = choice == WhileRunning::Later;
    for e in entries.iter().filter(|_| queued) {
        queue(crate::save_backup_later::Waiting {
            host: host.to_string(),
            title_id: e.title_id.to_ascii_uppercase(),
            user_id: e.user_id as u32,
            apps: crate::emulator_saves::titles_of(crate::emulator_saves::app_of(e))
                .into_iter()
                .map(str::to_string)
                .collect(),
            ..Default::default()
        })?;
    }
    Ok(Some(Now::Running {
        app: app.to_string(),
        queued,
    }))
}

/// Back up one user's save of `title_id` now (Save Data › Back up now): the whole save folder,
/// every part of it, as one backup. While the game runs `while_running` says what happens: `Now`
/// is a snapshot (taken while the save sits still); otherwise an ordinary backup, counted with the automatic ones, and with it an
/// openable copy (`save_openable`), whose failure is only said.
pub fn back_up_now(
    host: &str,
    title_id: &str,
    user_id: u32,
    while_running: WhileRunning,
) -> Result<Now, String> {
    let s = settings();
    let place = place_asked(&s.dir, crate::save_backup_server::configured())?;
    let run = NowRun::begin(title_id, user_id);
    let entry = list_saves(host)?
        .into_iter()
        .find(|e| e.title_id.eq_ignore_ascii_case(title_id) && e.user_id as u32 == user_id)
        .ok_or_else(|| format!("{title_id} has no save of this user on the PS5."))?;
    // A Switch game's save is written by the emulator, whichever of its titles runs.
    let app = crate::emulator_saves::app_of(&entry);
    let writer = running_of(host, &crate::emulator_saves::titles_of(app))?;
    if let Some(app) = writer {
        let queue = &crate::save_backup_later::add;
        if let Some(left) = left_for_later(host, &[&entry], app, while_running, queue)? {
            return Ok(left);
        }
    }
    let snap = writer.is_some();
    let made = back_up_asked(host, &entry, &s, snap)?;
    let file = made
        .file_name()
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut openable_at = None;
    let reads_only = || helper_reads_only(host);
    let openable = crate::save_openable::asked(s.asked_openable, &entry, reads_only, || {
        if snap {
            return Err("the game is running".into());
        }
        if place == Asked::Share {
            let keep = crate::save_backup_server::settings().keep;
            return crate::save_backup_server::export_decrypted(host, &entry, Some((&file, keep)));
        }
        let at = export_decrypted_local(host, &entry, &s.dir, s.arrange(), Some((&file, s.keep)))?;
        openable_at = Some(PathBuf::from(&at));
        Ok(at)
    });
    if place == Asked::Folder {
        copy_made(
            host,
            &[&entry],
            std::slice::from_ref(&made),
            openable_at.as_deref(),
            &s,
            &|step, drive| run.step(step.as_str(), Some(drive)),
        );
    }
    drop(run);
    crate::log_info!(
        "save backup: {title_id} of user {user_id:08x} backed up now on {host} ({})",
        made.display()
    );
    if !snap {
        crate::save_backup_later::done(host, title_id, user_id);
    }
    Ok(Now::Made {
        files: vec![made],
        openable,
        running: writer.map(str::to_string),
    })
}

#[derive(Deserialize)]
pub struct BackUpNowBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
    pub user_id: u32,
    /// When the save's game is running: `now` (left out: this) copies it at once, `later` backs it
    /// up once the game is closed, `ask` does nothing and says so.
    pub while_running: Option<WhileRunning>,
}

/// `POST /api/save-backup/now` `{addr, title_id, user_id, while_running?}`: one user's save of a
/// game, now. `{ok, file, openable: {made, why?}, backed_up, running, queued}`; `openable` is null
/// when those copies are switched off, or the save needs none. `running` is the save's game when it
/// was running. Only with `while_running` `later` or `ask` is no backup made then: `backed_up` is
/// false, `file` is empty, and `queued` says whether it is made once the game is closed.
pub async fn post_back_up_now(Json(b): Json<BackUpNowBody>) -> Response {
    let title = b.title_id.trim().to_ascii_uppercase();
    if !plain(&title) {
        return json_error(StatusCode::BAD_REQUEST, "unexpected title id");
    }
    let host = b.addr.trim().to_string();
    let choice = asked_choice(b.while_running);
    match tokio::task::spawn_blocking(move || back_up_now(&host, &title, b.user_id, choice)).await {
        Ok(Ok(now)) => {
            let t = now.told();
            Json(json!({
                "ok": true,
                "file": t.files.first().map(String::as_str).unwrap_or_default(),
                "openable": t.openable,
                "backed_up": !t.files.is_empty(),
                "running": t.running,
                "queued": t.queued,
            }))
            .into_response()
        }
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// The newest backup of each game and user in `dir`: `(title_id, user_id, stamp)`, the stamp
/// without its tag. A folder that isn't a game's, or a name that isn't a backup's, is skipped.
#[cfg(test)]
pub fn latest_backups(dir: &str) -> Vec<(String, u32, String)> {
    latest_backups_in(&[dir.to_string()])
}

/// `latest_backups` over several folders (the backup folder and the earlier ones).
#[cfg(test)]
pub fn latest_backups_in(dirs: &[String]) -> Vec<(String, u32, String)> {
    latest_made_on(dirs)
        .into_iter()
        .map(|((t, u), (s, _))| (t, u, s))
        .collect()
}

/// `YYYY-MM-DD_HHMMSS`, as [`stamp`] writes it.
fn is_stamp(s: &str) -> bool {
    s.len() == 17
        && s.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            10 => b == b'_',
            _ => b.is_ascii_digit(),
        })
}

/// The newest backup of each game and user in the place `list` looks into, in both layouts: by
/// game and by user (#886).
pub(crate) fn latest_from(list: &layout::List, best: &mut BTreeMap<(String, u32), String>) {
    each_backup(list, &mut |_, title, user, stamp| {
        let e = best.entry((title.to_string(), user)).or_default();
        if stamp > *e {
            *e = stamp;
        }
    });
}

/// Which PS5 the newest backup of each game and user in the backup folders is from, when its
/// folder says: `(title, user)` → its stamp and the PS5's id.
fn latest_made_on(dirs: &[String]) -> BTreeMap<(String, u32), (String, Option<String>)> {
    let mut best: BTreeMap<(String, u32), (String, Option<String>)> = BTreeMap::new();
    for dir in dirs.iter().filter(|d| !d.trim().is_empty()) {
        each_backup(&local_list(dir), &mut |file, title, user, stamp| {
            let e = best.entry((title.to_string(), user)).or_default();
            if stamp > e.0 {
                *e = (stamp, file.console().map(String::from));
            }
        });
    }
    best
}

/// Told of one backup: the file (where it is, its name and size; its folder says which PS5 it is
/// from), and its title, user and stamp.
pub(crate) type OnBackup<'a> = dyn FnMut(&layout::Found, &str, u32, String) + 'a;

/// Every file named as a backup in the place `list` looks into, whatever its size and kind: a
/// caller that asks "is this save backed up" has to look at both (`save_reset_check`).
pub(crate) fn each_backup(list: &layout::List, found: &mut OnBackup) {
    for (rel, title_id) in layout::all_title_dirs(list) {
        for (name, is_dir, size) in list(&rel).unwrap_or_default() {
            let Some((user, stamp)) = (!is_dir)
                .then(|| parse_backup_name(&title_id, &name))
                .flatten()
            else {
                continue;
            };
            let stamp: String = stamp.chars().take(17).collect();
            // A copy made by hand keeps the start of the name, not a time: it sorts after every
            // real one, and the line then had nothing to show.
            if !is_stamp(&stamp) {
                continue;
            }
            let file = layout::Found {
                dir: rel.clone(),
                name,
                size,
            };
            found(&file, &title_id, user, stamp);
        }
    }
}

/// Both lists, the newest stamp of each game and user.
pub fn merge_latest(
    a: Vec<(String, u32, String)>,
    b: Vec<(String, u32, String)>,
) -> Vec<(String, u32, String)> {
    let mut best: BTreeMap<(String, u32), String> = BTreeMap::new();
    for (t, u, s) in a.into_iter().chain(b) {
        let e = best.entry((t, u)).or_default();
        if s > *e {
            *e = s;
        }
    }
    best.into_iter().map(|((t, u), s)| (t, u, s)).collect()
}

/// `GET /api/save-backup/latest` — `{latest: [{title_id, user_id, stamp, made_on?}], busy: [{title_id,
/// user_id, step, drive}], waiting: [{addr, title_id, user_id}]}`: the newest backup of each game
/// and user in the backup folder (Save Data's "Backed up …" line), what each open Back up now still
/// does (`now_busy`), and the saves that are backed up once their game is closed.
pub async fn get_latest() -> Response {
    let dirs = settings().read_dirs();
    // The backup folder's and the server's, the newer of the two for a save on both (the server's
    // is what Save Data showed as "Not backed up yet" before).
    let list = tokio::task::spawn_blocking(move || {
        let here = latest_made_on(&dirs);
        let local = here
            .iter()
            .map(|((t, u), (s, _))| (t.clone(), *u, s.clone()))
            .collect();
        merge_latest(local, crate::save_backup_server::latest_on_server())
            .into_iter()
            .map(|(t, u, s)| {
                // The PS5 of the backup shown, not of an older one of the same user.
                let made_on = here
                    .get(&(t.clone(), u))
                    .filter(|(stamp, _)| *stamp == s)
                    .and_then(|(_, id)| id.clone());
                let mut v = json!({ "title_id": t, "user_id": u, "stamp": s });
                if let Some(id) = made_on {
                    v["made_on"] = json!(id);
                }
                v
            })
            .collect::<Vec<_>>()
    });
    match list.await {
        Ok(list) => Json(json!({
            "latest": list,
            "busy": now_busy(),
            "waiting": crate::save_backup_later::view(),
        }))
        .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct SnapshotBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
    /// When the game is running: `now` (left out: this) copies its saves at once, `later` backs
    /// them up once it is closed, `ask` does nothing and says so.
    pub while_running: Option<WhileRunning>,
}

/// `POST /api/save-backup/snapshot` — back up a game's save now, while it may be running.
/// `backed_up`, `running` and `queued` as `POST /api/save-backup/now` answers them.
pub async fn post_snapshot(Json(b): Json<SnapshotBody>) -> Response {
    let title = b.title_id.trim().to_ascii_uppercase();
    if !plain(&title) {
        return json_error(StatusCode::BAD_REQUEST, "unexpected title id");
    }
    let host = b.addr.trim().to_string();
    let choice = asked_choice(b.while_running);
    match tokio::task::spawn_blocking(move || snapshot(&host, &title, choice)).await {
        Ok(Ok(now)) => {
            let t = now.told();
            Json(json!({
                "ok": true,
                "files": t.files,
                "backed_up": !t.files.is_empty(),
                "running": t.running,
                "queued": t.queued,
            }))
            .into_response()
        }
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

// ── listing and restore ─────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BackupFile {
    /// File name inside `<dir>/<title_id>/`.
    pub file: String,
    pub title_id: String,
    pub user_id: u32,
    /// `YYYY-MM-DD_HHMMSS` (UTC for backups the engine made), `_snap` after it for a snapshot.
    pub stamp: String,
    pub size: u64,
    /// `snap`: taken while the game ran. None: an automatic (or before-restore) backup.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    /// The PS5 it was made on (its id): the one whose folder it is kept in, else the one its note
    /// names. Left out for one that says neither (made before 10.6.0, or by a PS5 that did not
    /// say which it is), and for one from before 13.0.7 where it can't be opened (a server).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub made_on: Option<String>,
}

/// Parses `<title>_user<8 hex>_<stamp>.zip`.
pub fn parse_backup_name(title_id: &str, file: &str) -> Option<(u32, String)> {
    let rest = file.strip_prefix(title_id)?.strip_prefix("_user")?;
    let (hex, rest) = rest.split_at_checked(8)?;
    let user = u32::from_str_radix(hex, 16).ok()?;
    let stamp = rest.strip_prefix('_')?.strip_suffix(".zip")?;
    (!stamp.is_empty()).then(|| (user, stamp.to_string()))
}

/// A title id or a backup's file name that is one path component and nothing else. `.` is not
/// one: `<saves>/.` is the folder of every game's saves, and a restore deletes what it names.
pub(crate) fn plain(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
        && !s.contains("..")
}

/// The backups of `title_id` in every folder of `dirs`, newest first; a name in two folders is
/// listed once, from the first.
pub fn list_backups_in(dirs: &[String], title_id: &str) -> Vec<BackupFile> {
    let mut out: Vec<BackupFile> = Vec::new();
    for dir in dirs {
        for b in list_backups(dir, title_id) {
            if !out.iter().any(|o| o.file == b.file) {
                out.push(b);
            }
        }
    }
    out.sort_by(|a, b| b.stamp.cmp(&a.stamp));
    out
}

/// The backup `file` of `title_id` in the first of `dirs` that has it, in either layout.
pub fn find_backup(dirs: &[String], title_id: &str, file: &str) -> Option<PathBuf> {
    if !plain(title_id) || !plain(file) || !file.ends_with(".zip") {
        return None;
    }
    dirs.iter().find_map(|d| {
        layout::find(&local_list(d), title_id, file)
            .map(|f| local_path(d, &f.rel()))
            .filter(|p| p.is_file())
    })
}

/// The backups of `title_id` in `dir` (by game and by user), newest first.
pub fn list_backups(dir: &str, title_id: &str) -> Vec<BackupFile> {
    if !plain(title_id) || dir.trim().is_empty() {
        return Vec::new();
    }
    let mut out: Vec<BackupFile> = layout::backup_files(&local_list(dir), title_id)
        .into_iter()
        .filter_map(|f| {
            let (user_id, stamp) = parse_backup_name(title_id, &f.name)?;
            Some(BackupFile {
                tag: backup_tag(&f.name).map(String::from),
                // One in the shared place may still say it in its note (10.6.0 to 13.0.6).
                made_on: f.console().map(String::from).or_else(|| {
                    backup_console(&local_path(dir, &f.rel())).and_then(|id| made_on_id(&id))
                }),
                file: f.name,
                title_id: title_id.to_string(),
                user_id,
                stamp,
                size: f.size,
            })
        })
        .collect();
    out.sort_by(|a, b| b.stamp.cmp(&a.stamp));
    out
}

/// Puts the backup `file` of `title_id` back into the save folder `save_path` on `host`.
fn restore(
    host: &str,
    title_id: &str,
    file: &str,
    save_path: &str,
    user_id: u32,
) -> Result<(), String> {
    let s = settings();
    if !plain(title_id) || !plain(file) || !file.ends_with(".zip") {
        return Err("unexpected backup name".into());
    }
    let zip = find_backup(&s.read_dirs(), title_id, file)
        .ok_or_else(|| format!("no backup {file} in {}", s.dir))?;
    restore_file(host, title_id, &zip, save_path, user_id, None, None, None)?;
    mark_restored(host, save_path);
    Ok(())
}

/// A save just put back from the backup folder is already in it: the next pass need not back the
/// same content up again, which would cost one more old version. Best effort: at worst that
/// pass does back it up.
pub(crate) fn mark_restored(host: &str, save_path: &str) {
    let Ok(list) = list_saves(host) else { return };
    let Some(entry) = list.iter().find(|e| e.path == save_path) else {
        return;
    };
    let mut done: Done = load(DONE_FILE);
    done.insert(done_key(host, save_path), Seen::of(entry));
    let _ = save(DONE_FILE, &done);
}

/// Whether `save_path` is one of the places this app keeps the saves of `title_id` in: the
/// console's own (`/user/home/<user>/savedata_prospero/<TITLE>`, a PS5 game's, or
/// `/user/home/<user>/savedata/<TITLE>`, a PS4 game's; the user is its hex number), a Switch
/// game's in the Switch emulator (`…/<profile>/<TITLE>`, see [`crate::emulator_saves`]), or a
/// PlayStation or PlayStation 2 emulator's cards or saved states, under that emulator's own title
/// (see [`crate::ps2_saves`]). Anything else is no save folder of `title_id`, however it ends.
fn known_save_place(save_path: &str, title_id: &str) -> bool {
    let parts: Vec<&str> = save_path.split('/').collect();
    let console = matches!(
        parts.as_slice(),
        ["", "user", "home", user, "savedata_prospero" | "savedata", title]
            if (1..=8).contains(&user.len())
                && user.bytes().all(|b| b.is_ascii_hexdigit())
                && *title == title_id
    );
    console
        || (crate::emulator_saves::place_of(save_path).is_some()
            && save_path.ends_with(&format!("/{title_id}")))
        || crate::ps2_saves::place_of(save_path).is_some_and(|p| p.emulator.app == title_id)
}

/// A restore empties the console folder `save_path` and fills it from a backup, and unpacks the
/// backup under `title_id` here: refused unless `title_id` is one plain name ([`plain`]) and
/// `save_path` is a plain absolute path, with no `.`, `..` or empty part, no backslash and
/// no control character. Otherwise a path such as `/user/home/1/savedata_prospero/../../../x/CUSA1`
/// ends with the title ID and passed, and the folder it reaches was emptied. And it must be one
/// of the app's own save places for that title ([`known_save_place`]): a plain path that merely
/// ends with the title ID (`/data/games/PPSA01234`, say) is some other folder, and is not
/// emptied either.
pub(crate) fn save_folder_ok(save_path: &str, title_id: &str) -> Result<(), String> {
    if !plain(title_id) {
        return Err(format!("{title_id:?} is not a title ID"));
    }
    let plain_path = save_path.starts_with('/')
        && !save_path.contains('\\')
        && !save_path.chars().any(char::is_control)
        && save_path
            .split('/')
            .skip(1)
            .all(|part| !part.is_empty() && part != "." && part != "..");
    if !plain_path || !known_save_place(save_path, title_id) {
        return Err(format!("{save_path} is not a save folder of {title_id}"));
    }
    Ok(())
}

/// The user a console save folder belongs to (`/user/home/<hex>/…`); None for an emulator's.
fn folder_user(save_path: &str) -> Option<u32> {
    let user = save_path.strip_prefix("/user/home/")?.split('/').next()?;
    u32::from_str_radix(user, 16).ok()
}

/// The app that writes a save folder, which must be closed while it is restored.
#[derive(Debug, PartialEq)]
pub(crate) struct Writer<'a> {
    pub app: &'a str,
    /// The emulator's name, for an emulator's save (its files go back as they are).
    pub emulator: Option<&'static str>,
}

/// Who writes `save_path`, when it is the save folder of `title_id` and `user_id`: the game, for a
/// PS5 save (`…/<title_id>`) or one of the Switch emulator (`…/<profile>/<game>`); the emulator,
/// for a PlayStation or PlayStation 2 emulator's cards or saved states (saved under its own title,
/// the user number telling which, so neither is ever put back into the other's folder).
pub(crate) fn save_writer<'a>(
    save_path: &str,
    title_id: &'a str,
    user_id: u32,
) -> Result<Writer<'a>, String> {
    save_folder_ok(save_path, title_id)?;
    let ps2 = crate::ps2_saves::place_of(save_path);
    let switch = crate::emulator_saves::place_of(save_path);
    let fits = match &ps2 {
        Some(p) => p.emulator.app == title_id && p.user as u32 == user_id,
        None if switch.is_some() => {
            save_path.ends_with(&format!("/{title_id}"))
                && switch
                    .as_ref()
                    .is_some_and(|(_, user)| *user as u32 == user_id)
        }
        None => save_path.ends_with(&format!("/{title_id}")),
    };
    if !fits {
        return Err(format!("{save_path} is not the save folder of {title_id}"));
    }
    // The zip's user is checked against `user_id`, so the folder must be that user's: one
    // user's save put into another's folder does not load, and theirs is gone.
    if folder_user(save_path).is_some_and(|u| u != user_id) {
        return Err(format!(
            "{save_path} is not user {user_id:08x}'s save folder"
        ));
    }
    Ok(if let Some(p) = ps2 {
        Writer {
            app: p.emulator.app,
            emulator: Some(p.emulator.name),
        }
    } else if let Some((emulator, _)) = switch {
        Writer {
            app: emulator.app,
            emulator: Some(emulator.name),
        }
    } else {
        Writer {
            app: title_id,
            emulator: None,
        }
    })
}

/// The message for a restore while a save is open on the console.
pub(crate) const SAVE_OPEN_ERROR: &str =
    "A save is open in Save Data. Close it first, then restore.";
/// The message for a shared save file picked as a backup.
pub(crate) const SHARED_FILE_ERROR: &str = "This file is a shared save, not a backup, and restoring it would break the save. Use Load a save file instead.";

/// Err when the unpacked zip folder `dir` is a shared save (loose files, no sealed images).
fn not_a_shared_save(dir: &Path) -> Result<(), String> {
    if dir.join(SHARE_MANIFEST).exists() {
        return Err(SHARED_FILE_ERROR.into());
    }
    Ok(())
}

/// Puts the backup zip `zip` (on this computer) of `title_id` back into the save folder
/// `save_path` on `host`: checked and unpacked first, the save there now backed up, then
/// replaced (see `put_in_place`, also for `beside`).
pub(crate) fn restore_zip(
    host: &str,
    title_id: &str,
    zip: &Path,
    save_path: &str,
    user_id: u32,
    beside: Option<&Path>,
) -> Result<(), String> {
    let _op = save_op(&[host]);
    // A save made on another PS5, or another user's here, does not load as this user's when it is
    // put in place as it is (an emulator's is plain files).
    if save_writer(save_path, title_id, user_id)?
        .emulator
        .is_none()
    {
        same_console(zip, console_identity(host).as_deref())?;
        same_user(zip, title_id, user_id)?;
    }
    // Closing an open save writes its copy back: over the save put back here.
    if a_save_is_open(host) {
        return Err(SAVE_OPEN_ERROR.into());
    }
    restore_zip_with(host, title_id, zip, save_path, user_id, true, beside)
}

/// `restore_zip`, for a backup of a user this console no longer has under that ID (a reset gives
/// every user a new one, and so can signing an account in again after a crash): put in the way
/// Restore to another user does, since the person already chose the save it goes into. `beside`:
/// where the save it replaces is kept when no backup folder or server is set.
pub(crate) fn restore_zip_any_user(
    host: &str,
    title_id: &str,
    zip: &Path,
    save_path: &str,
    user_id: u32,
    beside: Option<PathBuf>,
    openable: Option<GetOpenable<'_>>,
) -> Result<(), String> {
    let _op = save_op(&[host]);
    match restore_zip(host, title_id, zip, save_path, user_id, beside.as_deref()) {
        Err(e) if e == OTHER_USER_ERROR || e == OTHER_CONSOLE_ERROR => {
            let from = backup_user(zip, title_id);
            restore_made_theirs(host, title_id, zip, from, user_id, beside, openable)
        }
        r => r,
    }
}

/// Puts the backup `zip` into `user_id`'s save of `title_id` and makes it theirs (their account
/// and user ID written into it, its row in their save database), the way Restore to another user
/// does: for a backup of another user (`from`: whose it is, when known) or one going to a user
/// with no save of the game.
fn restore_made_theirs(
    host: &str,
    title_id: &str,
    zip: &Path,
    from: Option<u32>,
    user_id: u32,
    beside: Option<PathBuf>,
    openable: Option<GetOpenable<'_>>,
) -> Result<(), String> {
    let file = backup_file_name(zip, title_id, from);
    let live = match beside {
        Some(dir) => crate::save_copy::Live::keeping_in(host, dir),
        None => crate::save_copy::Live::new(host),
    }
    .getting(openable);
    crate::log_info!("save backup: restoring {file} into {user_id:08x}'s save, made theirs");
    crate::save_copy::restore_backup_into(&live, title_id, &file, zip, user_id)
        .map(|_| ())
        .map_err(|e| e.msg)
}

/// Whether a backup put into `to_user`'s save must be made theirs rather than put in as it is.
/// `owner`: whose save it is, from the zip's note or file name, else from where the caller found
/// it (a USB backup's folder is named after the user). Made theirs: one of another user (a
/// factory reset gives the same person a new user ID and account), and any going to a user with
/// no save of the game, which the console only lists once it is in their save database. An
/// emulator's save is plain files and always goes in as it is.
pub(crate) fn must_make_theirs(
    owner: Option<u32>,
    to_user: u32,
    emulator: bool,
    target_has_save: bool,
) -> bool {
    !emulator && (!target_has_save || owner.is_some_and(|o| o != to_user))
}

/// Whether the backup `zip` going into `save_path` is made `user_id`'s ([`must_make_theirs`]), by
/// the saves the console lists now, and whose it is (`from_user`: as the caller knows it, for a
/// zip that does not say).
fn made_theirs(
    saves: &[SaveEntry],
    title_id: &str,
    zip: &Path,
    save_path: &str,
    user_id: u32,
    from_user: Option<u32>,
) -> (bool, Option<u32>) {
    let owner = backup_user(zip, title_id).or(from_user);
    let has_save = saves.iter().any(|e| e.path == save_path);
    (must_make_theirs(owner, user_id, false, has_save), owner)
}

/// Every restore the person asks for: from the backup folder, the network share, a PS5 drive or a
/// zip on this computer (`POST /api/save-backup/restore-file`). `from_user`: whose backup it is
/// when the caller knows (a USB backup's folder, a backup's name on the share). `openable`: gets
/// the backup's openable copy when it is not beside the zip here (a server, a PS5 drive). See
/// [`must_make_theirs`]; otherwise as [`restore_zip_any_user`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn restore_file(
    host: &str,
    title_id: &str,
    zip: &Path,
    save_path: &str,
    user_id: u32,
    from_user: Option<u32>,
    beside: Option<PathBuf>,
    openable: Option<GetOpenable<'_>>,
) -> Result<(), String> {
    let _op = save_op(&[host]);
    let emulator = save_writer(save_path, title_id, user_id)?
        .emulator
        .is_some();
    if !emulator {
        let saves = list_all_saves(host)?;
        let (theirs, owner) = made_theirs(&saves, title_id, zip, save_path, user_id, from_user);
        if theirs {
            // The game running or a save open is refused there before anything changes.
            return restore_made_theirs(host, title_id, zip, owner, user_id, beside, openable);
        }
    }
    restore_zip_any_user(host, title_id, zip, save_path, user_id, beside, openable)
}

/// Whether `zip` is a save backup this app made (its comment says so; from 10.6.0).
pub(crate) fn noted_backup(zip: &Path) -> bool {
    zip_comment(zip)
        .ok()
        .and_then(|c| serde_json::from_str::<Value>(&c).ok())
        .is_some_and(|n| n.get("ps5upload").and_then(Value::as_str) == Some("save-backup"))
}

/// `restore_zip`; with `keep_current` false the save there now is not backed up first (it is
/// already kept: putting a save back after a failed change).
pub(crate) fn restore_zip_with(
    host: &str,
    title_id: &str,
    zip: &Path,
    save_path: &str,
    user_id: u32,
    keep_current: bool,
    beside: Option<&Path>,
) -> Result<(), String> {
    let _op = save_op(&[host]);
    let s = settings();
    let writer = save_writer(save_path, title_id, user_id)?;
    let (app, emulator) = (writer.app, writer.emulator.is_some());
    // The game writes its save while it runs: one put back underneath it is overwritten, or
    // worse, mixed with what the game writes next.
    if let Some(app) = running_of(host, &crate::emulator_saves::titles_of(app))? {
        return Err(match writer.emulator {
            Some(name) => format!("{name} ({app}) is running on the PS5. Close it, then restore."),
            None => format!("{app} is running on the PS5. Close the game, then restore."),
        });
    }
    let tmp = make_temp_dir(title_id)?;
    let tmp_s = tmp.to_string_lossy().into_owned();
    let result = (|| {
        // Check and unpack the backup before anything on the console changes.
        unzip_strict(zip, &tmp, title_id).map_err(|e| format!("unzip: {e:#}"))?;
        not_a_shared_save(&tmp.join(title_id))?;
        if !emulator {
            restore_prepare(&tmp.join(title_id)).map_err(|e| format!("prepare: {e:#}"))?;
        }
        if let Some(place) = crate::ps2_saves::place_of(save_path).filter(|p| p.loose) {
            only_the_saves_own(&tmp.join(title_id), &place)?;
        }
        put_in_place(
            host,
            title_id,
            &tmp.join(title_id),
            save_path,
            user_id,
            &s,
            Some(crate::save_backup_server::BEFORE_RESTORE_TAG),
            keep_current,
            Some(zip),
            beside,
        )
    })();
    let _ = cleanup_temp_dir(&tmp_s);
    result
}

/// A save loose in a folder (a PlayStation 2 emulator's, beside its BIOS and games) goes back
/// into that folder as it is: a backup holding anything that is not part of that save (a `bios`
/// folder, a card among the saved states) would overwrite the emulator's own files, so it is
/// refused before anything on the console changes.
fn only_the_saves_own(src: &Path, place: &crate::ps2_saves::Place) -> Result<(), String> {
    let rd = std::fs::read_dir(src).map_err(|e| format!("{}: {e}", src.display()))?;
    let mut foreign: Vec<String> = rd
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        // Asked by the console name a kept one stands for (`host_names`).
        .filter(|name| {
            let real = ps5upload_core::host_names::unescape_name(name);
            !place.holds(real.as_deref().unwrap_or(name))
        })
        .collect();
    if foreign.is_empty() {
        return Ok(());
    }
    foreign.sort();
    Err(format!(
        "this backup holds more than {}'s save ({}): not put into {}",
        place.emulator.name,
        foreign.join(", "),
        place.folder
    ))
}

/// The most entries one `list-dir` page carries (the payload's own ceiling).
const LIST_PAGE: u64 = 256;

/// Every entry of a folder, page by page: `page(offset)` is one `list-dir` answer. A full page
/// (or one cut short because its buffer filled) means there may be more; a short or empty one is
/// the end.
pub(crate) fn all_entries(
    page: &dyn Fn(u64) -> Result<Value, String>,
) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    loop {
        let v = page(out.len() as u64)?;
        let entries = v
            .get("entries")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let truncated = v.get("truncated").and_then(Value::as_bool).unwrap_or(false);
        let n = entries.len() as u64;
        out.extend(entries);
        if n == 0 || (!truncated && n < LIST_PAGE) {
            return Ok(out);
        }
    }
}

/// The folder a replaced save is kept in: the backup folder, else `beside`. Empty when there is
/// neither, or when the server (`server`: one is set) gets it.
fn keep_replaced_in(dir: &str, server: bool, beside: Option<&Path>) -> String {
    match beside {
        Some(b) if dir.trim().is_empty() && !server => b.to_string_lossy().into_owned(),
        _ => dir.to_string(),
    }
}

/// Replace what is in the console's save folder `save_path` with the files of the local folder
/// `src`: the save there now is backed up first (tagged `tag`, so it can be put back), then the
/// folder is emptied (kept itself: the console refuses a fresh mkdir under its save root) and
/// `src`'s files are uploaded into it. `keep_current` false skips that backup (the caller
/// already kept the save). `restoring` is the backup `src` was unpacked from, when it is one:
/// keeping the current save never prunes it (it may be the oldest of that kind in the backup
/// folder, and if the restore then fails it is the only copy of what it holds).
#[allow(clippy::too_many_arguments)]
pub(crate) fn put_in_place(
    host: &str,
    title_id: &str,
    src: &Path,
    save_path: &str,
    user_id: u32,
    s: &Settings,
    tag: Option<&str>,
    keep_current: bool,
    restoring: Option<&Path>,
    beside: Option<&Path>,
) -> Result<(), String> {
    // Every name first: this empties the folder.
    save_folder_ok(save_path, title_id)?;
    let _op = save_op(&[host]);
    // Keep what is there now, so the change can be undone: in the backup folder, or (with none
    // set) on the server the save backups go to, or (with neither) in `beside`. Without any of
    // them the copy is only for putting the save back if this fails.
    let keep_in = keep_replaced_in(&s.dir, crate::save_backup_server::configured(), beside);
    let current = SaveEntry {
        title_id: title_id.to_string(),
        user_id: user_id as i32,
        path: save_path.to_string(),
        size: 0,
        mtime: 0,
        kind: crate::emulator_saves::kind_of_path(save_path)
            .unwrap_or_default()
            .into(),
    };
    // A folder with nothing in it (an earlier restore cut short, say) has nothing to keep, and
    // an empty backup could not be put back.
    let keep_current = keep_current && !holds_nothing(host, save_path)?;
    let mut kept: Option<PathBuf> = None;
    // With no backup folder the copy lives here, for putting the save back if this fails.
    let mut scratch: Option<PathBuf> = None;
    if !keep_current {
        // Already kept by the caller, or nothing to keep.
    } else if !keep_in.trim().is_empty() {
        kept = Some(
            back_up_one_sparing(host, &current, &keep_in, s.keep, tag, &|| Ok(()), restoring)
                .map_err(|e| format!("could not back up the current save first: {e}"))?,
        );
    } else {
        let dir = make_temp_dir(title_id)?;
        let made = back_up_one(host, &current, &dir.to_string_lossy(), 1, tag, &|| Ok(()))
            .and_then(|zip| {
                if crate::save_backup_server::configured() {
                    let tag = tag.unwrap_or(crate::save_backup_server::BEFORE_RESTORE_TAG);
                    crate::save_backup_server::keep_on_server(host, &current, &zip, tag)?;
                }
                Ok(zip)
            });
        match made {
            Ok(zip) => {
                kept = Some(zip);
                scratch = Some(dir);
            }
            Err(e) => {
                let _ = cleanup_temp_dir(&dir.to_string_lossy());
                return Err(format!("could not back up the current save first: {e}"));
            }
        }
    }
    // A save loose in a folder (a PlayStation 2 emulator's, beside its BIOS and games) is only
    // its own entries there: only those go.
    let place = crate::ps2_saves::place_of(save_path);
    let folder = place.as_ref().map_or(save_path, |p| p.folder);
    // Asked again: keeping the current save takes minutes for a large one, and a game opened
    // meanwhile would write into the save being replaced. Nothing has changed so far.
    let game = save_writer(save_path, title_id, user_id).map_or(title_id, |w| w.app);
    let opened = match running_of(host, &crate::emulator_saves::titles_of(game)) {
        Ok(None) => None,
        Ok(Some(app)) => Some(format!(
            "{app} was opened on the PS5 meanwhile. Nothing was changed. Close it, then try again."
        )),
        Err(e) => Some(format!("{e}. Nothing was changed.")),
    };
    if let Some(why) = opened {
        if let Some(dir) = &scratch {
            let _ = cleanup_temp_dir(&dir.to_string_lossy());
        }
        return Err(why);
    }
    // Every name first, then the deletes: a page asked for after a delete would skip some.
    let replaced = (|| {
        let names = save_folder_entries(host, save_path, folder)?;
        for e in names {
            let Some(name) = e.get("name").and_then(Value::as_str) else {
                continue;
            };
            if name == "." || name == ".." || place.as_ref().is_some_and(|p| !p.holds(name)) {
                continue;
            }
            post(
                "/api/ps5/fs/delete",
                json!({ "addr": host, "path": format!("{folder}/{name}") }),
            )?;
        }
        upload_kept(host, src, folder)
    })();
    let drop_scratch = || {
        if let Some(dir) = &scratch {
            let _ = cleanup_temp_dir(&dir.to_string_lossy());
        }
    };
    match (replaced, kept) {
        (Ok(()), _) => {
            drop_scratch();
            Ok(())
        }
        (Err(why), None) => Err(why),
        // Every file of the folder back as it was, so a restore never leaves a save half put in.
        (Err(why), Some(zip)) => {
            match restore_zip_with(host, title_id, &zip, save_path, user_id, false, None) {
                Ok(()) => {
                    drop_scratch();
                    Err(format!("{why}. The save there before was put back."))
                }
                // The only copy may be this one, so it stays and the message says where.
                Err(e) if scratch.is_some() => Err(format!(
                    "{why}. Putting the save back failed too ({e}); a copy of it is at {}.",
                    zip.display()
                )),
                Err(e) => Err(format!(
                    "{why}. Putting the save back failed too ({e}); restore {} from the game's save backups.",
                    zip.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default()
                )),
            }
        }
    }
}

/// Whether the save at `save_path` has no files to keep: an empty folder, or for a save loose in
/// a folder, none of its own entries.
fn holds_nothing(host: &str, save_path: &str) -> Result<bool, String> {
    let place = crate::ps2_saves::place_of(save_path);
    let folder = place.as_ref().map_or(save_path, |p| p.folder);
    Ok(!save_folder_entries(host, save_path, folder)?
        .iter()
        .any(|e| {
            e.get("name").and_then(Value::as_str).is_some_and(|name| {
                name != "." && name != ".." && place.as_ref().is_none_or(|p| p.holds(name))
            })
        }))
}

/// The entries of `folder`, the folder the save at `save_path` is kept in, before a save is put
/// into it.
fn save_folder_entries(host: &str, save_path: &str, folder: &str) -> Result<Vec<Value>, String> {
    let emulator = crate::emulator_saves::kind_of_path(save_path).is_some();
    listed_or_not_there(folder_entries(host, folder), emulator)
}

/// A save folder's listing, with "there is no such folder" read as an empty one for an
/// emulator's save: its folder is an ordinary one the upload makes, and a console the game was
/// never played on has none yet (copying or syncing a save to it stopped here, at the listing).
/// A PS5 or PS4 save's folder has to be there (the console refuses a new one under its save
/// root), and any other failure is no answer at all: both stay errors.
fn listed_or_not_there(
    listing: Result<Vec<Value>, String>,
    emulator: bool,
) -> Result<Vec<Value>, String> {
    match listing {
        Err(e) if emulator && ps5upload_core::fs_ops::is_not_found(&e) => Ok(Vec::new()),
        other => other,
    }
}

// ── PS4 saves onto the PS5 ──────────────────────────────────────────────

/// The tag of the backup taken of a PS5 save before a PS4 save replaced it.
pub const BEFORE_PS4_TAG: &str = "beforeps";

/// A PS4 save folder as the PS4 keeps it: one or more `sdimg_<name>` images, each with its
/// sealed key `<name>.bin` beside it, and nothing that is a folder. Err says what is off.
pub fn check_ps4_save_folder(names: &[(String, bool)]) -> Result<(), String> {
    if names.iter().any(|(_, dir)| *dir) {
        return Err("it holds a folder, and a PS4 save folder holds only files".into());
    }
    let images: Vec<&str> = names
        .iter()
        .filter_map(|(n, _)| n.strip_prefix("sdimg_"))
        .collect();
    if images.is_empty() {
        return Err("it has no save image (sdimg_…)".into());
    }
    for img in &images {
        let key = format!("{img}.bin");
        if !names.iter().any(|(n, _)| *n == key) {
            return Err(format!("the save image sdimg_{img} has no key ({key})"));
        }
    }
    Ok(())
}

/// Whether `save_path` is a PS4 save folder of `title_id` on the console
/// (`/user/home/<8 hex>/savedata/<TITLE>`, not a PS5 one under savedata_prospero).
pub fn is_ps4_save_path(save_path: &str, title_id: &str) -> bool {
    let parts: Vec<&str> = save_path.trim_end_matches('/').split('/').collect();
    matches!(
        parts.as_slice(),
        ["", "user", "home", uid, "savedata", t]
            if uid.len() == 8 && uid.chars().all(|c| c.is_ascii_hexdigit()) && *t == title_id
    )
}

/// `src` as a real path inside the save-backup folder `root` (where the wizard copies the PS4's
/// files), or why not. The engine's API has no sign-in, so a request must not be able to name any
/// other folder on this computer and have its files copied onto the PS5. Both are resolved
/// first (`..`, symlinks), so neither can step outside.
pub fn src_in_backups(root: &str, src: &str) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(root.trim())
        .map_err(|e| format!("the save backup folder {root}: {e}"))?;
    let real = std::fs::canonicalize(src.trim()).map_err(|e| format!("{src}: {e}"))?;
    if real == root || !real.starts_with(&root) {
        return Err(format!(
            "{src} is not inside the save backup folder ({})",
            root.display()
        ));
    }
    Ok(real)
}

/// Put a PS4 save (the files a PS4 keeps for `title_id`, copied to the local folder `src`) into
/// the PS5 user's PS4 save folder of that game. Only into a folder the console already made
/// (the game was played and saved there once), never while the game runs, and only after the
/// save there now is backed up.
fn import_ps4(
    host: &str,
    title_id: &str,
    src: &str,
    save_path: &str,
    user_id: u32,
) -> Result<(), String> {
    let s = settings();
    if s.dir.trim().is_empty() {
        return Err("Choose a folder for save backups first (Saves › Automatic backups): the PS5's own save is kept there before it is replaced.".into());
    }
    let src = src_in_backups(&s.dir, src)?;
    let src = src.as_path();
    if !plain(title_id) || !is_ps4_save_path(save_path, title_id) {
        return Err(format!(
            "{save_path} is not a PS4 save folder of {title_id} on the PS5"
        ));
    }
    if folder_user(save_path) != Some(user_id) {
        return Err(format!(
            "{save_path} is not user {user_id:08x}'s save folder"
        ));
    }
    let names: Vec<(String, bool)> = std::fs::read_dir(src)
        .map_err(|e| format!("read {}: {e}", src.display()))?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let dir = e.file_type().ok()?.is_dir();
            Some((e.file_name().into_string().ok()?, dir))
        })
        .collect();
    check_ps4_save_folder(&names)
        .map_err(|e| format!("{} does not look like a PS4 save: {e}", src.display()))?;
    if title_running(host, title_id)? {
        return Err(format!(
            "{title_id} is running on the PS5. Close the game, then try again."
        ));
    }
    // The folder must be there already: the console refuses to make one under its save root.
    let there = get(&format!(
        "/api/ps5/list-dir?addr={}&path={}&offset=0&limit=1",
        enc(host),
        enc(save_path)
    ));
    if there.is_err() {
        return Err(format!("{title_id} has no save on this PS5 user yet: start the game on the PS5 once and save, then try again."));
    }
    put_in_place(
        host,
        title_id,
        src,
        save_path,
        user_id,
        &s,
        Some(BEFORE_PS4_TAG),
        true,
        None,
        None,
    )?;
    crate::log_info!("save backup: PS4 save of {title_id} put on {host} ({save_path})");
    Ok(())
}

#[derive(Deserialize)]
pub struct ImportPs4Body {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
    /// The PS4 save folder of the game on the PS5 (from the saves list, kind "ps4").
    pub save_path: String,
    pub user_id: u32,
    /// The local folder with the PS4's files of that game.
    pub src_dir: String,
}

/// `POST /api/save-backup/import-ps4` — put a PS4 save onto the PS5 (see `import_ps4`).
pub async fn post_import_ps4(Json(b): Json<ImportPs4Body>) -> Response {
    let title = b.title_id.trim().to_ascii_uppercase();
    let r = tokio::task::spawn_blocking(move || {
        import_ps4(
            b.addr.trim(),
            &title,
            &b.src_dir,
            b.save_path.trim(),
            b.user_id,
        )
    })
    .await;
    match r {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

// ── Sharing a save with another account ─────────────────────────────────
//
// A PS5 save is encrypted for the console that made it and records the account it belongs to
// (see "which PS5 a backup was made on"), so a friend's save copied over as it is (even with the
// account ID changed to theirs) does not load. What does carry over
// is what is inside it: the game's own files. So a save is shared as those files (opened
// decrypted on the friend's console, its sce_sys left out: that is the owner's account
// information), and used by opening your own save of the same game, putting those files in it
// and closing it, which the console encrypts again as yours. Your save is backed up first and
// put back if anything fails. PS5 saves only.

/// The tag of the backup taken of a save before a shared one replaced its files.
pub const BEFORE_SHARE_TAG: &str = "beforeshare";
/// What a shared save says about itself, inside its one folder.
pub const SHARE_MANIFEST: &str = ".ps5upload-share.json";
/// A save's own system folder (its owner's account and the console's view of it): kept.
pub(crate) const SYS_DIR: &str = "sce_sys";

/// A PS5 save image, `/user/home/<8 hex>/savedata_prospero/<TITLE>/<name>`: (title, name).
pub fn ps5_save_image(image: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = image.split('/').collect();
    match parts.as_slice() {
        ["", "user", "home", uid, "savedata_prospero", title, name]
            if uid.len() == 8
                && uid.chars().all(|c| c.is_ascii_hexdigit())
                && plain(title)
                && !name.is_empty()
                && !name.starts_with('.')
                && !name.ends_with(".bin")
                && !is_console_backup_image(name) =>
        {
            Some((title.to_string(), name.to_string()))
        }
        _ => None,
    }
}

/// One of the console's own backup copies of a save image (`sdimg_sce_bu_<name>`, which the PS5
/// keeps beside `sdimg_<name>` to recover a damaged save): never shared, copied or opened as a
/// save of its own.
pub fn is_console_backup_image(name: &str) -> bool {
    name.starts_with("sdimg_sce_bu_") || name.starts_with("sce_bu_")
}

/// The save folder holding `image`.
pub(crate) fn folder_of(image: &str) -> &str {
    image.rsplit_once('/').map(|(d, _)| d).unwrap_or(image)
}

/// Opens `image` decrypted on the console; its mount point. `read_only`: the save is only read
/// (copied out), and closing it writes nothing back over the console's save (#1186); a helper
/// from before that writes back as it always did, said once in the log.
///
/// Called straight, not through the engine's own `/api/ps5/saves/open`: that route refuses while
/// a save operation holds the console (Save Data's Open must not close a copy's save part way
/// through), and the operation calling this is the one holding it.
pub(crate) fn open_save(host: &str, image: &str, read_only: bool) -> Result<String, String> {
    let _busy = crate::helper_stop::try_enter(host)
        .ok_or_else(|| crate::helper_stop::STOPPING_MESSAGE.to_string())?;
    let v = crate::save_open_now(host, image, read_only).map_err(|e| format!("{e:#}"))?;
    if read_only && v.read_only.is_none() {
        static SAID: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !SAID.swap(true, std::sync::atomic::Ordering::Relaxed) {
            crate::log_warn!(
                "save: the helper on {host} can't open a save read-only (an older helper); reading a save writes it back on close as before until the helper is updated"
            );
        }
    }
    if v.mounted && !v.mount_point.is_empty() {
        Ok(v.mount_point)
    } else {
        Err("the save did not open".into())
    }
}

/// Closes the open save (written back when it changed); whether one was open. Straight to the
/// helper, as [`open_save`].
pub(crate) fn close_save(host: &str) -> Result<bool, String> {
    let _busy = crate::helper_stop::try_enter(host)
        .ok_or_else(|| crate::helper_stop::STOPPING_MESSAGE.to_string())?;
    let v = ps5upload_core::saves::save_close(host).map_err(|e| format!("{e:#}"))?;
    // An older helper does not say: assume it was.
    Ok(v.was_open.unwrap_or(true))
}

/// Whether a save is open on the console (one at a time); Err when it could not be asked.
pub(crate) fn save_open_state(host: &str) -> Result<bool, String> {
    save_open_image(host).map(|image| image.is_some())
}

/// The save image open on the console, None when none is; Err when it could not be asked.
pub(crate) fn save_open_image(host: &str) -> Result<Option<String>, String> {
    let _busy = crate::helper_stop::try_enter(host)
        .ok_or_else(|| crate::helper_stop::STOPPING_MESSAGE.to_string())?;
    ps5upload_core::saves::save_open(host, "")
        .map(|v| v.mounted.then_some(v.image))
        .map_err(|e| format!("{e:#}"))
}

/// Whether the helper on the console closes a save that was opened only to be read without
/// writing anything back (#1186); Err when it could not be asked. A helper from 13.1.22 on does,
/// and says `read_only` in every answer about the open save. An older one says nothing of it,
/// ignores "read only" and writes the copy it opened back over the real save when it closes it.
pub(crate) fn helper_reads_only(host: &str) -> Result<bool, String> {
    let _busy = crate::helper_stop::try_enter(host)
        .ok_or_else(|| crate::helper_stop::STOPPING_MESSAGE.to_string())?;
    ps5upload_core::saves::save_open(host, "")
        .map(|v| v.read_only.is_some())
        .map_err(|e| format!("{e:#}"))
}

/// The title a save image belongs to (`/user/home/<uid>/savedata[_prospero]/<title>/<image>`).
pub(crate) fn title_of_save_image(image: &str) -> Option<&str> {
    match image.split('/').collect::<Vec<_>>().as_slice() {
        ["", "user", "home", _, "savedata_prospero" | "savedata", title, name]
            if plain(title) && !name.is_empty() =>
        {
            Some(title)
        }
        _ => None,
    }
}

/// A save is already open on the console (one at a time).
pub(crate) fn a_save_is_open(host: &str) -> bool {
    save_open_state(host).unwrap_or(false)
}

/// What a shared save holds, checked before anything on the console changes: the folder of
/// `title_id`'s files, its sce_sys and manifest removed. Err says why it can't be used.
pub fn shared_save_contents(unpacked: &Path, title_id: &str) -> Result<PathBuf, String> {
    let dir = unpacked.join(title_id);
    let manifest: Value = std::fs::read(dir.join(SHARE_MANIFEST))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or(
            "this is not a shared save (no manifest): share it from Save Data on the other console",
        )?;
    if manifest.get("title_id").and_then(Value::as_str) != Some(title_id) {
        return Err(format!("this shared save is not for {title_id}"));
    }
    if manifest.get("kind").and_then(Value::as_str) != Some("ps5") {
        return Err("only PS5 saves can be shared".into());
    }
    let _ = std::fs::remove_file(dir.join(SHARE_MANIFEST));
    let _ = std::fs::remove_dir_all(dir.join(SYS_DIR));
    let any = std::fs::read_dir(&dir)
        .map(|mut d| d.next().is_some())
        .unwrap_or(false);
    if !any {
        return Err("the shared save has no files".into());
    }
    Ok(dir)
}

// ── HTTP ────────────────────────────────────────────────────────────────

pub(crate) fn json_error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn view() -> Value {
    let g = shared().lock().unwrap_or_else(|e| e.into_inner());
    json!({
        "settings": g.settings,
        "status": g.status,
        "suggested_dir": suggested_dir(|k| std::env::var(k).ok(), cfg!(target_os = "android")),
    })
}

/// The folder to offer for the backups when none is chosen yet: `save-backups` in the data folder
/// this engine was given (a Docker volume, a phone app's own folder), else `PS5Upload/save-backups`
/// in the home folder (not in Documents or Downloads, which macOS guards). "" when there is none to
/// offer: on Android the app's own folder goes with the app, and a backup must not.
fn suggested_dir(env: impl Fn(&str) -> Option<String>, android: bool) -> String {
    let set = |k: &str| env(k).filter(|v| !v.trim().is_empty()).map(PathBuf::from);
    if android {
        return String::new();
    }
    set(ps5upload_core::state_dir::DATA_DIR_ENV)
        .or_else(|| {
            set("HOME")
                .or_else(|| set("USERPROFILE"))
                .map(|h| h.join("PS5Upload"))
        })
        .map(|d| d.join("save-backups").to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// `GET /api/save-backup` — `{settings, status, suggested_dir}` (`suggested_dir`: the folder to
/// offer while none is chosen; "" for none).
pub async fn get_view() -> Response {
    Json(view()).into_response()
}

#[derive(Deserialize)]
pub struct SettingsPatch {
    pub enabled: Option<bool>,
    pub dir: Option<String>,
    pub keep: Option<u32>,
    /// Minutes between automatic passes, 5 to 1440; out of range is refused.
    pub interval_minutes: Option<u32>,
    pub hosts: Option<Vec<String>>,
    /// Consoles to add to `hosts`, whatever else is on it: what a client knows of its own roster.
    /// Several clients share one engine, so none of them sends the whole list. A console in
    /// `skipped_hosts` is not added, and adding one never starts a backup by itself (#1047).
    #[serde(default)]
    pub add_hosts: Vec<String>,
    /// Consoles to take off `hosts` (and `skipped_hosts`): ones taken off the console list.
    #[serde(default)]
    pub remove_hosts: Vec<String>,
    /// Consoles the person turned on (#1047): added to `hosts`, taken off `skipped_hosts`, and,
    /// with the backups on, a backup starts at once for a console that was not on `hosts`.
    #[serde(default)]
    pub include_hosts: Vec<String>,
    /// Consoles the person turned off (#1047): taken off `hosts` and kept on `skipped_hosts`, so
    /// `add_hosts` does not put them back.
    #[serde(default)]
    pub skip_hosts: Vec<String>,
    /// The PS5 drive that also gets a copy of each backup (`/data`, `/mnt/ext<N>`,
    /// `/mnt/usb<N>`); "" for none.
    pub console_drive: Option<String>,
    /// `by_game` or `by_user` (#886).
    pub layout: Option<Layout>,
    /// By user: name a game's new folder after the game too.
    pub game_names: Option<bool>,
    /// By user: a decrypted copy with each automatic backup of a PS5 save.
    pub decrypted_copy: Option<bool>,
    /// An openable copy with each backup the person starts.
    pub asked_openable: Option<bool>,
    /// Folders on the PS5 backed up with the saves (#899), each checked by `save_folders`.
    pub folders: Option<Vec<String>>,
}

/// The console lists after a patch's `hosts`, `add_hosts`, `remove_hosts`, `include_hosts` and
/// `skip_hosts` (#1047). Turning a console off wins over turning it on in the same patch.
fn apply_hosts(
    next: &mut Settings,
    hosts: Option<Vec<String>>,
    add: Vec<String>,
    remove: &[String],
    include: Vec<String>,
    skip: &[String],
) {
    let tidy = |v: &[String]| v.iter().map(|h| h.trim().to_string()).collect::<Vec<_>>();
    let skip = tidy(skip);
    let include: Vec<String> = tidy(&include)
        .into_iter()
        .filter(|h| !skip.contains(h))
        .collect();
    // A whole list sent with `hosts` is a choice too: the consoles on it are no longer left out.
    let named = hosts.map(|h| hosts_with(h, Vec::new(), &[]));
    if let Some(h) = &named {
        next.hosts = h.clone();
    }
    let skipped = hosts_with(
        std::mem::take(&mut next.skipped_hosts),
        skip.clone(),
        &[
            remove,
            include.as_slice(),
            named.as_deref().unwrap_or_default(),
        ]
        .concat(),
    );
    let add: Vec<String> = tidy(&add)
        .into_iter()
        .filter(|h| !skipped.contains(h))
        .chain(include)
        .collect();
    let mut gone = remove.to_vec();
    gone.extend(skip);
    next.hosts = hosts_with(std::mem::take(&mut next.hosts), add, &gone);
    next.skipped_hosts = skipped;
}

/// `hosts` with the additions and removals made, tidy.
fn hosts_with(mut hosts: Vec<String>, add: Vec<String>, remove: &[String]) -> Vec<String> {
    hosts.extend(add);
    let mut hosts: Vec<String> = hosts
        .into_iter()
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty() && !remove.iter().any(|r| r.trim() == x))
        .collect();
    hosts.sort();
    hosts.dedup();
    hosts
}

/// Whether the engine can write `dir` (made if missing).
pub(crate) fn writable(dir: &str) -> Result<(), String> {
    let p = Path::new(dir);
    if !p.is_absolute() {
        return Err(format!("{dir} is not a full path"));
    }
    std::fs::create_dir_all(p)
        .map_err(|e| crate::state_io::describe("the backup folder", p, &e))?;
    let probe = p.join(".ps5upload-write-test");
    std::fs::write(&probe, b"ok")
        .map_err(|e| crate::state_io::describe("the backup folder", p, &e))?;
    let _ = std::fs::remove_file(probe);
    Ok(())
}

/// `PUT /api/save-backup` — change any of `{enabled, dir, keep, interval_minutes, hosts, add_hosts, remove_hosts, include_hosts, skip_hosts, console_drive, layout, game_names, decrypted_copy, asked_openable}`.
pub async fn put_settings(Json(patch): Json<SettingsPatch>) -> Response {
    let before = settings();
    let mut next = before.clone();
    let dir_named = patch.dir.is_some();
    if let Some(d) = patch.dir {
        // Backups already in the folder left behind still list and restore.
        next.move_to(&d);
    }
    if let Some(e) = patch.enabled {
        next.enabled = e;
    }
    if let Some(k) = patch.keep {
        next.keep = clamp_keep(k);
    }
    if let Some(m) = patch.interval_minutes {
        if !INTERVAL_MINUTES.contains(&m) {
            return json_error(
                StatusCode::BAD_REQUEST,
                format!(
                    "interval_minutes must be {} to {}",
                    INTERVAL_MINUTES.start(),
                    INTERVAL_MINUTES.end()
                ),
            );
        }
        next.interval_minutes = m;
    }
    if let Some(d) = patch.console_drive {
        let d = d.trim().trim_end_matches('/').to_string();
        if !d.is_empty() && !crate::save_backup_console::drive_path_ok(&d) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "console_drive must be a PS5 drive (/data, /mnt/ext0, /mnt/usb0, …) or empty",
            );
        }
        next.console_drive = d;
    }
    if let Some(l) = patch.layout {
        next.layout = l;
    }
    if let Some(g) = patch.game_names {
        next.game_names = g;
    }
    if let Some(d) = patch.decrypted_copy {
        next.decrypted_copy = d;
    }
    if let Some(d) = patch.asked_openable {
        next.asked_openable = d;
    }
    let openable_chosen = patch.asked_openable;
    if let Some(f) = patch.folders {
        match crate::save_folders::folders_ok(&f) {
            Ok(f) => next.folders = f,
            Err(e) => return json_error(StatusCode::BAD_REQUEST, e),
        }
    }
    let asked = patch.include_hosts.clone();
    crate::save_backup_later::forget(&patch.remove_hosts);
    apply_hosts(
        &mut next,
        patch.hosts,
        patch.add_hosts,
        &patch.remove_hosts,
        patch.include_hosts,
        &patch.skip_hosts,
    );
    if next.enabled && next.dir.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "choose a folder for the backups first",
        );
    }
    if dir_check_due(&before, &next, dir_named) {
        let dir = next.dir.clone();
        match tokio::task::spawn_blocking(move || writable(&dir)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return json_error(StatusCode::BAD_REQUEST, e),
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        }
    }
    shared().lock().unwrap_or_else(|e| e.into_inner()).settings = next.clone();
    if let Err(e) = save(SETTINGS_FILE, &next) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    if let (Some(on), Some(file)) = (openable_chosen, state_file(OPENABLE_CHOICE_FILE)) {
        if let Err(e) = save_openable_choice(&file, on) {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        }
    }
    // Switched on, or a console turned on while on: a pass now rather than one whole interval
    // later (up to a day). A pass already running makes this one a no-op.
    if pass_due_after_change(&before, &next, &asked) {
        let why = if !before.enabled {
            "automatic backups were switched on".to_string()
        } else {
            let on: Vec<&str> = next
                .hosts
                .iter()
                .filter(|h| !before.hosts.contains(h))
                .map(String::as_str)
                .collect();
            format!("a console was turned on ({})", on.join(", "))
        };
        tokio::task::spawn_blocking(move || {
            if let Err(e) = run_pass(&why) {
                crate::log_warn!("save backup: {e}");
            }
        });
    }
    Json(view()).into_response()
}

/// Whether a settings change must find the backup folder writable: when the change names the
/// folder, or switches the backups on. Any other change (switching them off, another interval,
/// a console added) goes through with the folder away: a backup disk that is unplugged must not
/// stop the person from turning the backups off.
fn dir_check_due(before: &Settings, next: &Settings, dir_named: bool) -> bool {
    !next.dir.is_empty() && (dir_named || (next.enabled && !before.enabled))
}

/// True when a settings change should start a backup pass at once: backups were just switched
/// on, or the person turned a console on (`asked`, from `include_hosts`) while they are on.
/// A console only added to the list (a client sending its console list) waits: adding a friend's
/// PS5 started copying every save on it at once (#1047).
fn pass_due_after_change(before: &Settings, next: &Settings, asked: &[String]) -> bool {
    next.enabled
        && (!before.enabled
            || next
                .hosts
                .iter()
                .any(|h| !before.hosts.contains(h) && asked.iter().any(|a| a.trim() == h)))
}

/// `POST /api/save-backup/run` — a pass now (in the background).
pub async fn post_run() -> Response {
    tokio::task::spawn_blocking(|| {
        if let Err(e) = local_run("manual", None, None, "asked (Back up now)") {
            crate::log_warn!("save backup: {e}");
        }
    });
    (StatusCode::ACCEPTED, Json(view())).into_response()
}

#[derive(Deserialize)]
pub struct ListQuery {
    pub title_id: String,
}

/// `GET /api/save-backup/list?title_id=` — that game's backups, newest first.
pub async fn get_list(Query(q): Query<ListQuery>) -> Response {
    let dirs = settings().read_dirs();
    let title = q.title_id.trim().to_ascii_uppercase();
    match tokio::task::spawn_blocking(move || list_backups_in(&dirs, &title)).await {
        Ok(list) => Json(json!({ "backups": crate::save_moments::tell(list) })).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct RestoreBody {
    /// The console (bare IP).
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
    pub file: String,
    /// The save folder on the console (from the saves list).
    pub save_path: String,
    pub user_id: u32,
}

/// `POST /api/save-backup/restore` — puts one backup back. The game must not be running.
pub async fn post_restore(Json(b): Json<RestoreBody>) -> Response {
    let r = tokio::task::spawn_blocking(move || {
        restore(
            b.addr.trim(),
            &b.title_id.trim().to_ascii_uppercase(),
            b.file.trim(),
            b.save_path.trim(),
            b.user_id,
        )
    })
    .await;
    match r {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct RestoreFileBody {
    /// The console (bare IP).
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
    /// The backup `.zip` on this computer.
    pub zip: String,
    /// The save folder on the console: the save's own from the saves list, or, for a user with
    /// no save of the game yet, where theirs goes (`/user/home/<8 hex>/savedata_prospero/<TITLE>`).
    pub save_path: String,
    pub user_id: u32,
    /// Whose save the backup is, when the caller knows and the zip may not say: a USB backup's
    /// folder is named after the user (`<name>-<8 hex>`). An older app leaves it out.
    #[serde(default)]
    pub from_user: Option<u32>,
    /// Where on a drive of the PS5 the backup's openable copy is (`save_openable`), if it has one:
    /// fetched only when this PS5 can't open the backup. Without it, one beside `zip` is used.
    #[serde(default)]
    pub openable: Option<String>,
}

/// A backup's name as `restore_to_user` wants it: its own, or one built from the user whose it is
/// (`from`; 0 when nobody knows) when the file was renamed or is a USB backup's `<TITLE>.zip`.
fn backup_file_name(zip: &Path, title_id: &str, from: Option<u32>) -> String {
    let own = zip
        .file_name()
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_default();
    if parse_backup_name(title_id, &own).is_some() && plain(&own) {
        return own;
    }
    format!("{title_id}_user{:08x}_restored.zip", from.unwrap_or(0))
}

/// Copies the openable copy at a path on a drive of the PS5 to a path here (as
/// `save_openable::fetch`).
type FetchOpenable<'a> = &'a dyn Fn(&str, &Path) -> Result<Option<PathBuf>, String>;

/// Runs `run` with a way to get the openable copy that is at `on_console` (a path on a drive of
/// the PS5; None: there is none to fetch), which `fetch` copies to a path here. It goes into a
/// folder of its own that is gone again after `run`: beside the backup it stayed for good, and
/// in a backup folder a `.zip` under a backup's name lists as one more backup.
fn with_fetched_openable<T>(
    title_id: &str,
    on_console: Option<&str>,
    fetch: FetchOpenable<'_>,
    run: impl FnOnce(Option<GetOpenable<'_>>) -> T,
) -> T {
    let Some(on_console) = on_console else {
        return run(None);
    };
    let scratch = make_temp_dir(title_id);
    let get = || match &scratch {
        Ok(dir) => fetch(on_console, &dir.join("openable.zip")),
        Err(e) => Err(e.clone()),
    };
    let out = run(Some(&get));
    if let Ok(dir) = &scratch {
        let _ = cleanup_temp_dir(&dir.to_string_lossy());
    }
    out
}

/// `POST /api/save-backup/restore-file` — puts a backup `.zip` from this computer back, with the
/// refusals, the backup first and the putting back on failure of `restore`.
pub async fn post_restore_file(Json(b): Json<RestoreFileBody>) -> Response {
    let zip = PathBuf::from(b.zip.trim());
    // A wrong path in the request, not a console that failed.
    if !tokio::fs::metadata(&zip).await.is_ok_and(|m| m.is_file()) {
        return json_error(
            StatusCode::NOT_FOUND,
            format!("no backup {}", zip.display()),
        );
    }
    let r = tokio::task::spawn_blocking(move || {
        let host = b.addr.trim();
        let title_id = b.title_id.trim().to_ascii_uppercase();
        let beside = zip.parent().map(|d| d.join("before-restore"));
        let fetch = |on_console: &str, to: &Path| crate::save_openable::fetch(host, on_console, to);
        with_fetched_openable(&title_id, b.openable.as_deref(), &fetch, |get| {
            restore_file(
                host,
                &title_id,
                &zip,
                b.save_path.trim(),
                b.user_id,
                b.from_user,
                beside,
                get,
            )
        })
    })
    .await;
    match r {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct NoteQuery {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub user_id: u32,
    /// The game, for its name and ID in the comment. An older app leaves it out.
    #[serde(default)]
    pub title_id: Option<String>,
    /// The save's folder on the PS5, asked for before the app reads the save: the comment then
    /// says what the save is now (`save_about::Listed`). Left out, it says nothing of that.
    #[serde(default)]
    pub folder: Option<String>,
}

/// `GET /api/save-backup/note?addr=&user_id=&title_id=&folder=` — the comment for a backup zip the app writes itself
/// (Saves › Back up, Save to USB), so a restore can tell where it came from.
pub async fn get_note(Query(q): Query<NoteQuery>) -> Response {
    let host = q.addr.trim().to_string();
    let title = q.title_id.unwrap_or_default().trim().to_ascii_uppercase();
    let folder = q.folder.unwrap_or_default();
    let note = tokio::task::spawn_blocking(move || {
        if !plain(&title) {
            return backup_note(console_identity(&host).as_deref(), Some(q.user_id));
        }
        let entry = note_entry(&title, q.user_id, &folder);
        let listed = crate::save_about::listed_now(&host, &entry);
        crate::save_about::of(&host, &entry).with(listed).note()
    })
    .await
    .unwrap_or_default();
    Json(json!({ "note": note })).into_response()
}

/// The save a note is asked for: `user`'s of `title_id`, in `folder` when that is a save folder
/// of that game (any other, and none, is no folder to look into).
fn note_entry(title_id: &str, user: u32, folder: &str) -> SaveEntry {
    let folder = folder.trim().trim_end_matches('/');
    SaveEntry {
        title_id: title_id.to_string(),
        user_id: user as i32,
        path: match save_folder_ok(folder, title_id) {
            Ok(()) => folder.to_string(),
            Err(_) => String::new(),
        },
        size: 0,
        mtime: 0,
        kind: String::new(),
    }
}

/// Where a decrypted export goes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportTo {
    /// The backup folder on this computer.
    #[default]
    Local,
    /// The network-share backups' folder.
    Server,
}

#[derive(Deserialize)]
pub struct ExportBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    /// The PS5 save folder (`/user/home/<8 hex>/savedata_prospero/<TITLE>`).
    pub folder: String,
    #[serde(default)]
    pub to: ExportTo,
}

/// `POST /api/save-backup/export` `{addr, folder, to}` (#886) — "Save as a file for a friend or
/// another PS5" straight into that user's `Decrypted/PS5/<TITLE>` folder of the backup folder
/// (`to: "local"`) or of the network-share backups' folder (`"server"`): `{ok, path, file}`. The
/// file is the one `/api/save-backup/share` sends: the save's own files, not sealed.
pub async fn post_export(Json(b): Json<ExportBody>) -> Response {
    let r = tokio::task::spawn_blocking(move || {
        let host = b.addr.trim().to_string();
        let entry = ps5_save_entry(&b.folder)?;
        match b.to {
            ExportTo::Local => {
                let s = settings();
                export_decrypted_local(&host, &entry, &s.dir, s.arrange(), None)
            }
            ExportTo::Server => crate::save_backup_server::export_decrypted(&host, &entry, None),
        }
    })
    .await;
    match r {
        Ok(Ok(path)) => {
            let file = path
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or_default()
                .to_string();
            crate::log_info!("save backup: decrypted copy written to {path}");
            Json(json!({ "ok": true, "path": path, "file": file })).into_response()
        }
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[cfg(test)]
mod still_tests {
    use super::*;

    /// `answers` of one copy after the other; what came out, and how many were made.
    fn run(answers: &[Result<&[&str], &str>]) -> (Result<Vec<String>, String>, usize) {
        let mut n = 0;
        let r = until_still(Duration::ZERO, || {
            n += 1;
            answers[n - 1]
                .map(|l| l.iter().map(|s| s.to_string()).collect())
                .map_err(str::to_string)
        });
        (r, n)
    }

    #[test]
    fn a_copy_is_made_again_until_nothing_was_written_to() {
        assert_eq!(run(&[Ok(&[])]), (Ok(vec![]), 1));
        assert_eq!(run(&[Ok(&["a"]), Ok(&[])]), (Ok(vec![]), 2));
        assert_eq!(
            run(&[Ok(&["a"]), Ok(&["a", "b"]), Ok(&["b"])]),
            (Ok(vec!["b".into()]), 3)
        );
        assert_eq!(run(&[Ok(&["a"]), Err("gone")]), (Err("gone".into()), 2));
    }

    /// The PS5 lost its power while a save was copied: the transfer waits for it, and a Stop has to
    /// end the wait all the same.
    #[test]
    fn a_stop_ends_the_wait_for_a_transfer_that_never_ends() {
        use std::cell::Cell;
        use std::rc::Rc;
        let ms = Duration::from_millis;
        let running = || Ok(json!({ "status": "running" }));
        let pressed = Rc::new(Cell::new(false));
        let (looks, cancels) = (Cell::new(0), Cell::new(0));
        let look = || {
            looks.set(looks.get() + 1);
            pressed.set(looks.get() >= 3);
            match cancels.get() {
                0 => running(),
                _ => Ok(json!({ "status": "failed", "error": "transfer_cancelled" })),
            }
        };
        let cancel = || cancels.set(cancels.get() + 1);
        let p = pressed.clone();
        let r = stoppable(
            move || p.get(),
            || wait_for_job(&look, &cancel, ms(1), ms(5000)),
        );
        assert_eq!((r, cancels.get()), (Err(STOPPED.into()), 1));

        // One that doesn't end when told to is not waited for without end, and asked once.
        cancels.set(0);
        let r = stoppable(|| true, || wait_for_job(&running, &cancel, ms(1), ms(20)));
        assert_eq!((r, cancels.get()), (Err(STOPPED.into()), 1));

        // Outside, nothing is stopped: another copy on this thread runs to its end.
        assert!(!stop_asked());
        let done = || Ok(json!({ "status": "done" }));
        assert!(wait_for_job(&done, &|| panic!("cancelled"), ms(1), ms(1)).is_ok());
        for status in ["failed", "cancelled"] {
            let ended = || Ok(json!({ "status": status, "error": "why" }));
            let r = wait_for_job(&ended, &|| panic!("cancelled"), ms(1), ms(1));
            assert_eq!(r, Err("why".into()));
        }
    }

    #[test]
    fn a_finished_job_names_what_changed() {
        let job =
            json!({"status": "done", "commit_ack": {"changed_count": 1, "changed_files": ["x"]}});
        assert_eq!(changed_in(&job), ["x"]);
        assert!(changed_in(&json!({"status": "done"})).is_empty());
        assert!(changed_in(&json!({"status": "done", "commit_ack": null})).is_empty());
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_list_cut_short_does_not_say_a_save_is_not_there() {
        assert!(whole_list(&json!({"saves": []})).is_ok());
        assert!(whole_list(&json!({"saves": [], "truncated": false})).is_ok());
        assert!(whole_list(&json!({"saves": [], "truncated": true})).is_err());
    }

    #[test]
    fn a_planned_backup_is_done_only_when_the_ps5_was_looked_at() {
        let run = |unreached: Option<&str>| runs::Run {
            unreached: unreached
                .map(|w| ("h".to_string(), w.to_string()))
                .into_iter()
                .collect(),
            ..runs::Run::default()
        };
        assert_eq!(planned_end(&run(None), "h"), Planned::Done(0));
        assert_eq!(planned_end(&run(Some(BUSY)), "h"), Planned::Later);
        assert_eq!(
            planned_end(&run(Some("The PS5 isn't answering")), "h"),
            Planned::Failed("The PS5 isn't answering".into())
        );
        // Saves left with no reason given are still not done.
        let mut left = run(None);
        left.items = vec![runs::Item::default(), runs::Item::default()];
        assert_eq!(planned_end(&left, "h"), Planned::Failed("2".into()));
    }

    #[test]
    fn a_file_that_cannot_be_read_is_kept_aside_not_emptied() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-state-load-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("save-sync.json");
        // None there: the defaults, and nothing made.
        let v: Vec<u32> = super::load_from(&path);
        assert!(v.is_empty() && !path.exists());
        super::save_to(&path, &vec![1u32, 2]).unwrap();
        assert_eq!(super::load_from::<Vec<u32>>(&path), vec![1, 2]);
        std::fs::write(&path, b"{ not json").unwrap();
        let v: Vec<u32> = super::load_from(&path);
        assert!(v.is_empty());
        assert!(!path.exists(), "moved aside");
        assert_eq!(
            std::fs::read(dir.join("save-sync.json.bad")).unwrap(),
            b"{ not json"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_save_that_fails_names_its_file() {
        let path = std::env::temp_dir()
            .join(format!("ps5u-no-such-dir-{}", std::process::id()))
            .join("save-sync-state.json");
        let e = super::save_to(&path, &1u32).unwrap_err().to_string();
        assert!(e.contains("save-sync-state.json"), "{e}");
    }

    #[test]
    fn switching_on_or_turning_a_console_on_starts_a_pass_at_once() {
        let off = Settings::default();
        let mut on = Settings {
            enabled: true,
            hosts: vec!["192.0.2.7".into()],
            ..Settings::default()
        };
        assert!(pass_due_after_change(&off, &on, &[]));
        assert!(!pass_due_after_change(&on, &on, &[]));
        let mut more = on.clone();
        more.hosts.push("192.0.2.8".into());
        // Turned on by the person: a pass now.
        assert!(pass_due_after_change(&on, &more, &["192.0.2.8".into()]));
        // Turned on again while already on: nothing new to start for.
        assert!(!pass_due_after_change(&on, &on, &["192.0.2.7".into()]));
        on.enabled = false;
        more.enabled = false;
        assert!(!pass_due_after_change(&on, &more, &["192.0.2.8".into()]));
    }

    /// The patch applied to `before`, and whether it starts a pass.
    fn patched(before: &Settings, patch: Value) -> (Settings, bool) {
        let patch: SettingsPatch = serde_json::from_value(patch).unwrap();
        let mut next = before.clone();
        let asked = patch.include_hosts.clone();
        apply_hosts(
            &mut next,
            patch.hosts,
            patch.add_hosts,
            &patch.remove_hosts,
            patch.include_hosts,
            &patch.skip_hosts,
        );
        let due = pass_due_after_change(before, &next, &asked);
        (next, due)
    }

    /// #1047: a console added to the app's list (a friend's PS5) started a full backup of every
    /// save on it within a second. Added only: no pass. Turned on: a pass.
    #[test]
    fn a_console_added_to_the_list_starts_no_pass_but_one_turned_on_does() {
        let strs = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let on = Settings {
            enabled: true,
            dir: "/b".into(),
            hosts: strs(&["10.0.0.1"]),
            ..Settings::default()
        };
        let (next, due) = patched(&on, json!({ "add_hosts": ["10.0.0.1", "10.0.0.9"] }));
        assert_eq!(next.hosts, strs(&["10.0.0.1", "10.0.0.9"]));
        assert!(!due, "a console only added must not start a backup");
        let (next, due) = patched(&on, json!({ "hosts": ["10.0.0.1", "10.0.0.9"] }));
        assert_eq!(next.hosts, strs(&["10.0.0.1", "10.0.0.9"]));
        assert!(!due);
        let (next, due) = patched(&on, json!({ "include_hosts": [" 10.0.0.9 "] }));
        assert_eq!(next.hosts, strs(&["10.0.0.1", "10.0.0.9"]));
        assert!(due, "a console turned on starts a backup");
    }

    /// A console turned off stays off: an older app sending its whole list again with
    /// `add_hosts` does not put it back (#1047); turning it on again, or forgetting it, does.
    #[test]
    fn a_console_turned_off_stays_off_until_turned_on() {
        let strs = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let s = Settings {
            enabled: true,
            hosts: strs(&["10.0.0.1", "10.0.0.2"]),
            ..Settings::default()
        };
        let (s, _) = patched(&s, json!({ "skip_hosts": ["10.0.0.2"] }));
        assert_eq!(s.hosts, strs(&["10.0.0.1"]));
        assert_eq!(s.skipped_hosts, strs(&["10.0.0.2"]));
        let (s, due) = patched(&s, json!({ "add_hosts": ["10.0.0.1", "10.0.0.2"] }));
        assert_eq!(s.hosts, strs(&["10.0.0.1"]));
        assert!(!due);
        let (s, due) = patched(&s, json!({ "include_hosts": ["10.0.0.2"] }));
        assert_eq!(s.hosts, strs(&["10.0.0.1", "10.0.0.2"]));
        assert!(s.skipped_hosts.is_empty());
        assert!(due);
        // Off and on in one patch: off wins.
        let (s, _) = patched(
            &s,
            json!({ "include_hosts": ["10.0.0.2"], "skip_hosts": ["10.0.0.2"] }),
        );
        assert_eq!(s.hosts, strs(&["10.0.0.1"]));
        assert_eq!(s.skipped_hosts, strs(&["10.0.0.2"]));
        // Taken off the console list: forgotten, so it is new again if it comes back.
        let (s, _) = patched(&s, json!({ "remove_hosts": ["10.0.0.2"] }));
        assert!(s.skipped_hosts.is_empty());
        assert_eq!(s.hosts, strs(&["10.0.0.1"]));
    }

    /// #1047: one line says why a run started, each console and why it is in, and the size.
    #[test]
    fn a_run_logs_why_it_started_its_consoles_and_its_size() {
        let line = run_plan_line(
            "local-1-1",
            "auto",
            "a console was turned on (10.0.0.9)",
            &[
                ("10.0.0.1".into(), "on the list".into()),
                ("10.0.0.9".into(), "on the list".into()),
                (
                    "10.0.0.5".into(),
                    "on the list, not answering (timeout)".into(),
                ),
            ],
            &["100.64.0.9".to_string()],
            &[("10.0.0.9", 100), ("10.0.0.9", 50), ("10.0.0.1", 7)],
        );
        assert_eq!(
            line,
            "save backup run local-1-1 (auto): started because a console was turned on \
             (10.0.0.9); plans 3 saves, 157 bytes; 10.0.0.1: on the list, 1 saves, 7 bytes; \
             10.0.0.9: on the list, 2 saves, 150 bytes; 10.0.0.5: on the list, not answering \
             (timeout), 0 saves, 0 bytes; left out by choice: 100.64.0.9"
        );
    }

    /// Consoles listed before 13.0.17 stay backed up: a settings file without `skipped_hosts`
    /// keeps its `hosts`.
    #[test]
    fn consoles_listed_before_stay_included() {
        let s: Settings =
            serde_json::from_str(r#"{"enabled":true,"dir":"/b","keep":5,"hosts":["192.0.2.7"]}"#)
                .unwrap();
        assert_eq!(s.hosts, vec!["192.0.2.7".to_string()]);
        assert!(s.skipped_hosts.is_empty());
    }

    #[test]
    fn one_client_adding_or_removing_leaves_the_others_consoles_alone() {
        let strs = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let on = strs(&["10.0.0.1", "10.0.0.2"]);
        assert_eq!(
            hosts_with(on.clone(), strs(&["10.0.0.3", " 10.0.0.1 "]), &[]),
            strs(&["10.0.0.1", "10.0.0.2", "10.0.0.3"])
        );
        assert_eq!(
            hosts_with(on, Vec::new(), &strs(&["10.0.0.1"])),
            strs(&["10.0.0.2"])
        );
    }

    use super::*;

    /// Two save operations on one console never overlap (the console keeps one save open, and
    /// opening another closes the first): the second starts only when the first is over, and
    /// one on another console is not held up.
    #[test]
    fn a_second_save_operation_on_a_console_waits_for_the_first() {
        let first = save_op(&["192.0.2.41:9020"]);
        let (tx, rx) = std::sync::mpsc::channel();
        let second = std::thread::spawn(move || {
            // The same console, named without its port and in another case.
            let _other_console = save_op(&["192.0.2.42"]);
            tx.send("other").unwrap();
            drop(_other_console);
            let _op = save_op(&["192.0.2.41"]);
            tx.send("same").unwrap();
        });
        assert_eq!(rx.recv_timeout(Duration::from_secs(10)), Ok("other"));
        assert!(
            rx.recv_timeout(Duration::from_millis(300)).is_err(),
            "the second operation ran while the first held the console"
        );
        drop(first);
        assert_eq!(rx.recv_timeout(Duration::from_secs(10)), Ok("same"));
        second.join().unwrap();
    }

    /// A step of an operation asks for the console its operation already holds, and two copies
    /// between the same two consoles in opposite directions both finish.
    #[test]
    fn save_operations_nest_and_take_two_consoles_together() {
        let outer = save_op(&["192.0.2.51", "192.0.2.52"]);
        let inner = save_op(&["192.0.2.52"]);
        drop(inner);
        // Still held after the step: another thread can't have it yet.
        let (tx, rx) = std::sync::mpsc::channel();
        let threads: Vec<_> = [["192.0.2.51", "192.0.2.52"], ["192.0.2.52", "192.0.2.51"]]
            .into_iter()
            .map(|pair| {
                let tx = tx.clone();
                std::thread::spawn(move || {
                    for _ in 0..200 {
                        let _op = save_op(&pair);
                        let _step = save_op(&[pair[1]]);
                    }
                    tx.send(()).unwrap();
                })
            })
            .collect();
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
        drop(outer);
        for _ in 0..2 {
            rx.recv_timeout(Duration::from_secs(20))
                .expect("two copies in opposite directions held each other up");
        }
        for t in threads {
            t.join().unwrap();
        }
    }

    /// Save Data's Open and Close never take the save of a copy or backup running on that console
    /// (they are refused, without waiting), and a copy starting meanwhile waits for them.
    #[test]
    fn save_data_open_is_refused_while_a_save_operation_runs() {
        let (held_tx, held_rx) = std::sync::mpsc::channel();
        let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
        let job = std::thread::spawn(move || {
            let _op = save_op(&["192.0.2.61"]);
            held_tx.send(()).unwrap();
            go_rx.recv().unwrap();
        });
        held_rx.recv().unwrap();
        assert!(try_save_op("192.0.2.61:9020").is_none());
        // Another console's saves are free.
        assert!(try_save_op("192.0.2.62").is_some());
        go_tx.send(()).unwrap();
        job.join().unwrap();

        let open = try_save_op("192.0.2.61").expect("free once the copy ended");
        let (tx, rx) = std::sync::mpsc::channel();
        let copy = std::thread::spawn(move || {
            let _op = save_op(&["192.0.2.61"]);
            tx.send(()).unwrap();
        });
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
        drop(open);
        rx.recv_timeout(Duration::from_secs(20))
            .expect("the copy waited past the open");
        copy.join().unwrap();
    }

    #[tokio::test]
    async fn a_missing_local_zip_is_the_requests_fault() {
        let body: RestoreFileBody = serde_json::from_value(json!({
            "addr": "192.0.2.1",
            "title_id": "PPSA00000",
            "zip": "/no/such/backup.zip",
            "save_path": "/user/home/1/savedata_prospero/PPSA00000/x",
            "user_id": 1,
        }))
        .unwrap();
        assert_eq!(
            post_restore_file(Json(body)).await.status(),
            StatusCode::NOT_FOUND
        );
    }

    /// After a factory reset the same person is a new user with a new account: a backup of the old
    /// user (named by its note, its file name or the USB folder it was found in) is made the
    /// chosen user's, and so is any backup going to a user with no save of the game. An
    /// emulator's save is plain files and goes in as it is.
    #[test]
    fn a_backup_of_a_user_gone_after_a_reset_is_made_the_new_users() {
        const OLD: u32 = 0x1e24_b13c;
        const NEW: u32 = 0x150c_71a1;
        // Another user's, with or without a save of the game there.
        assert!(must_make_theirs(Some(OLD), NEW, false, true));
        assert!(must_make_theirs(Some(OLD), NEW, false, false));
        // Their own, into their own save: as it is (the plain restore).
        assert!(!must_make_theirs(Some(NEW), NEW, false, true));
        // Not known whose: as it is into a save, made theirs where there is none.
        assert!(!must_make_theirs(None, NEW, false, true));
        assert!(must_make_theirs(None, NEW, false, false));
        // An emulator's save never.
        assert!(!must_make_theirs(Some(OLD), NEW, true, false));
    }

    /// A USB backup is `<TITLE>.zip` in a folder named after the user: the name handed on says
    /// whose it is; a backup's own name is kept.
    #[test]
    fn a_usb_backup_is_named_after_the_user_its_folder_names() {
        let usb = Path::new("/tmp/x/PPSA01234.zip");
        assert_eq!(
            backup_file_name(usb, "PPSA01234", Some(0x1e24_b13c)),
            "PPSA01234_user1e24b13c_restored.zip"
        );
        assert_eq!(
            backup_file_name(usb, "PPSA01234", None),
            "PPSA01234_user00000000_restored.zip"
        );
        let own = Path::new("/tmp/x/PPSA01234_user100000aa_2026-10-24_101500.zip");
        assert_eq!(
            backup_file_name(own, "PPSA01234", Some(0x1e24_b13c)),
            "PPSA01234_user100000aa_2026-10-24_101500.zip"
        );
    }

    #[test]
    fn a_backup_asked_for_goes_to_the_share_when_it_is_the_only_place_set() {
        assert_eq!(place_asked("/backups", true), Ok(Asked::Folder));
        assert_eq!(place_asked("/backups", false), Ok(Asked::Folder));
        assert_eq!(place_asked(" ", true), Ok(Asked::Share));
        assert!(place_asked("", false).unwrap_err().contains("folder"));
    }

    fn save_of(title: &str, user: i32, mtime: i64) -> SaveEntry {
        SaveEntry {
            title_id: title.into(),
            user_id: user,
            path: format!("/user/home/{user:08x}/savedata_prospero/{title}"),
            size: 10,
            mtime,
            kind: "ps5".into(),
        }
    }

    /// #1448: a save whose game runs is asked about, or waits; copied at once only when told to.
    #[test]
    fn a_running_games_save_is_copied_now_only_when_asked_to() {
        let e = save_of("PPSA00001", 7, 1);
        let queued = std::cell::RefCell::new(Vec::new());
        let queue = |w: crate::save_backup_later::Waiting| {
            queued.borrow_mut().push(w);
            Ok(())
        };
        let go = |c| {
            let left = left_for_later("10.0.0.5", &[&e], "PPSA00001", c, &queue).unwrap();
            left.map(|n| n.told())
                .map(|t| (t.files.len(), t.running, t.queued))
        };
        // No backup in either answer: `backed_up` is false.
        let running = |queued| Some((0, Some("PPSA00001".to_string()), queued));
        assert!(go(WhileRunning::Now).is_none());
        assert_eq!(go(WhileRunning::Ask), running(false));
        assert!(queued.borrow().is_empty());
        assert_eq!(go(WhileRunning::Later), running(true));
        let w = queued.borrow()[0].clone();
        assert_eq!((w.user_id, w.apps), (7, vec!["PPSA00001".to_string()]));
        // A list that can't be kept is an error, never "it is backed up later".
        let full = |_| Err("the disk is full".to_string());
        assert!(left_for_later("a", &[&e], "PPSA00001", WhileRunning::Later, &full).is_err());
        // An older app or script says nothing: copied at once, and the answer names the game.
        let body = |v| serde_json::from_value::<BackUpNowBody>(v).unwrap();
        let old = json!({ "addr": "10.0.0.5", "title_id": "PPSA00001", "user_id": 7 });
        assert_eq!(
            asked_choice(body(old.clone()).while_running),
            WhileRunning::Now
        );
        let snap: SnapshotBody = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(asked_choice(snap.while_running), WhileRunning::Now);
        let t = Now::Made {
            files: vec!["/b/a.zip".into()],
            openable: None,
            running: Some("PPSA00001".into()),
        }
        .told();
        assert_eq!(t.files, ["a.zip"]);
        assert_eq!((t.running.as_deref(), t.queued), (Some("PPSA00001"), false));
        let mut later = old;
        later["while_running"] = json!("later");
        assert_eq!(asked_choice(body(later).while_running), WhileRunning::Later);
    }

    #[test]
    fn a_round_names_the_running_games_whose_changed_saves_wait() {
        let saves = [
            save_of("PPSA00001", 1, 9_990), // written ten seconds ago
            save_of("PPSA00002", 1, 5_000),
            save_of("PPSA00003", 1, 5_000),
        ];
        let done = Done::from([(done_key("a", &saves[1].path), Seen::of(&saves[1]))]);
        let running = BTreeSet::from(["PPSA00001".to_string(), "PPSA00002".into()]);
        assert_eq!(
            waiting_titles("a", &saves, &done, 10_000, &running),
            BTreeSet::from(["PPSA00001".to_string()]),
            "2 has not changed, 3 does not run"
        );
    }

    #[test]
    fn a_first_backup_folder_is_offered() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |k: &str| {
                pairs
                    .iter()
                    .find(|(n, _)| *n == k)
                    .map(|(_, v)| v.to_string())
            }
        };
        let at = |parts: &[&str]| parts.iter().collect::<PathBuf>().display().to_string();
        assert_eq!(
            suggested_dir(
                env(&[("PS5UPLOAD_DATA_DIR", "/data"), ("HOME", "/root")]),
                false
            ),
            at(&["/data", "save-backups"])
        );
        assert_eq!(
            suggested_dir(
                env(&[("PS5UPLOAD_DATA_DIR", " "), ("HOME", "/home/ann")]),
                false
            ),
            at(&["/home/ann", "PS5Upload", "save-backups"])
        );
        assert_eq!(suggested_dir(env(&[]), false), "");
        // A phone app's own folder is deleted with the app.
        assert_eq!(
            suggested_dir(env(&[("PS5UPLOAD_DATA_DIR", "/data/user/0/app")]), true),
            ""
        );
    }

    /// Restore… for a game the user has no save of here (a reset console, a new PS5): put in as it
    /// was, the console never lists it. Asked for every restore, not only a zip picked by hand.
    #[test]
    fn a_backup_with_no_save_to_go_into_is_made_the_users() {
        const ANN: u32 = 0x1e24_b13c;
        let path = "/user/home/1e24b13c/savedata_prospero/PPSA01234";
        let zip = Path::new("/backups/PPSA01234/PPSA01234_user1e24b13c_2026-12-01_101500.zip");
        let here = |path: &str| SaveEntry {
            title_id: "PPSA01234".into(),
            user_id: ANN as i32,
            path: path.into(),
            size: 1,
            mtime: 1,
            kind: "ps5".into(),
        };
        let theirs = |saves: &[SaveEntry]| made_theirs(saves, "PPSA01234", zip, path, ANN, None);
        // Her own backup over her own save goes back as it is.
        assert_eq!(theirs(&[here(path)]), (false, Some(ANN)));
        // Nothing there, or only another user's save of the game.
        assert_eq!(theirs(&[]), (true, Some(ANN)));
        let sams = here("/user/home/100000aa/savedata_prospero/PPSA01234");
        assert_eq!(theirs(&[sams]), (true, Some(ANN)));
        // Off the share it is named restore.zip: the name it had there says whose it is.
        let fetched = Path::new("/tmp/x/restore.zip");
        assert_eq!(
            made_theirs(
                &[here(path)],
                "PPSA01234",
                fetched,
                path,
                ANN,
                Some(0x100000aa)
            ),
            (true, Some(0x100000aa))
        );
    }

    /// The app sends whose a USB backup is; an older app does not, and its request still reads.
    #[test]
    fn a_restore_file_request_may_say_whose_backup_it_is() {
        let base = json!({
            "addr": "192.0.2.1",
            "title_id": "PPSA01234",
            "zip": "/x/PPSA01234.zip",
            "save_path": "/user/home/150c71a1/savedata_prospero/PPSA01234",
            "user_id": 0x150c_71a1u32,
        });
        let old: RestoreFileBody = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(old.from_user, None);
        let mut with = base;
        with["from_user"] = json!(0x1e24_b13cu32);
        let new: RestoreFileBody = serde_json::from_value(with).unwrap();
        assert_eq!(new.from_user, Some(0x1e24_b13c));
    }

    /// A backup says whose save it is; one of another user's is refused, unknown never.
    #[test]
    fn a_backup_names_the_user_whose_save_it_is() {
        let tmp = make_temp_dir("usertest").unwrap();
        std::fs::create_dir_all(tmp.join("PPSA01234")).unwrap();
        std::fs::write(tmp.join("PPSA01234").join("sdimg_x"), b"x").unwrap();
        let made = |name: &str, note: String| {
            let z = tmp.join(name);
            zip_folder_noted(&tmp, "PPSA01234", &z, &note).unwrap();
            z
        };
        let noted = made("a.zip", backup_note(None, Some(0x1000_00aa)));
        // No console known: the note names the user only, and no console is read from it.
        assert_eq!(backup_console(&noted), None);
        assert_eq!(backup_user(&noted, "PPSA01234"), Some(0x1000_00aa));
        assert!(same_user(&noted, "PPSA01234", 0x1000_00aa).is_ok());
        assert_eq!(
            same_user(&noted, "PPSA01234", 0x1000_00bb).unwrap_err(),
            OTHER_USER_ERROR
        );
        // An automatic backup's name says it too, for one from before the note did.
        let named = made(
            "PPSA01234_user100000aa_2026-10-24_101500.zip",
            String::new(),
        );
        assert_eq!(backup_user(&named, "PPSA01234"), Some(0x1000_00aa));
        assert!(same_user(&named, "PPSA01234", 0x1000_00bb).is_err());
        // A zip that does not say is never refused.
        let plain_zip = made("PPSA01234.zip", String::new());
        assert_eq!(backup_user(&plain_zip, "PPSA01234"), None);
        assert!(same_user(&plain_zip, "PPSA01234", 0x1000_00bb).is_ok());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn a_save_image_names_its_title() {
        assert_eq!(
            title_of_save_image("/user/home/10000000/savedata_prospero/PPSA01234/sdimg_x"),
            Some("PPSA01234")
        );
        assert_eq!(
            title_of_save_image("/user/home/10000000/savedata/CUSA01234/sdimg_x"),
            Some("CUSA01234")
        );
        assert_eq!(title_of_save_image("/data/x/sdimg_x"), None);
        assert_eq!(title_of_save_image(""), None);
    }

    /// A shared save (loose files plus its manifest) is never put in the place of sealed images.
    #[test]
    fn a_shared_save_is_not_taken_for_a_backup() {
        let tmp = make_temp_dir("sharetest").unwrap();
        assert!(not_a_shared_save(&tmp).is_ok());
        std::fs::write(tmp.join(SHARE_MANIFEST), b"{}").unwrap();
        assert_eq!(not_a_shared_save(&tmp).unwrap_err(), SHARED_FILE_ERROR);
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The backup taken before a restore counts apart from the automatic ones, so restoring the
    /// oldest of a full set never deletes the backup being restored.
    /// A save stamped in the future (the PS5's clock was ahead when it was written) can't be
    /// told to be settled by its time, and its game is not running: it is backed up, not left
    /// waiting until this computer's clock gets there.
    #[test]
    fn a_save_stamped_far_in_the_future_is_not_left_waiting() {
        let now = 1_800_000_000;
        let save = |mtime| SaveEntry {
            title_id: "PPSA01234".into(),
            user_id: 1,
            path: "/a".into(),
            size: 10,
            mtime,
            kind: "ps5".into(),
        };
        let due = |e: &SaveEntry| {
            needing_backup(
                "h",
                std::slice::from_ref(e),
                &Done::new(),
                now,
                &BTreeSet::new(),
            )
            .len()
        };
        assert_eq!(due(&save(now + 365 * 86_400)), 1);
        // Written just now (or by a clock a little ahead): still settling.
        assert_eq!(due(&save(now - 10)), 0);
        assert_eq!(due(&save(now + 600)), 0);
        assert_eq!(due(&save(now - SETTLE_SECS)), 1);
    }

    #[test]
    fn the_backup_before_a_restore_does_not_prune_the_one_restored() {
        let dir = make_temp_dir("prunetest").unwrap();
        let d = dir.to_string_lossy().into_owned();
        let title = dir.join("PPSA01234");
        std::fs::create_dir_all(&title).unwrap();
        let oldest = "PPSA01234_user00000001_2026-01-01_000000.zip";
        std::fs::write(title.join(oldest), b"z").unwrap();
        let tag = crate::save_backup_server::BEFORE_RESTORE_TAG;
        let st = format!("2026-02-01_000000_{tag}");
        let slot = title.join(format!("PPSA01234_user00000001_{st}.zip"));
        std::fs::write(&slot, b"z").unwrap();
        prune_local(&d, "PPSA01234", 1, backup_tag(&st), 1, None, &slot);
        assert!(title.join(oldest).exists());
        assert!(slot.exists());
        let _ = cleanup_temp_dir(&d);
    }

    /// Undoing a restore puts back a backup of the "before restore" kind, and keeping the save
    /// there now makes another of that kind. The one being put back is then the oldest: it was
    /// pruned mid-restore, and a restore that failed after that left its save nowhere.
    #[test]
    fn a_before_restore_backup_being_restored_is_not_pruned() {
        let dir = make_temp_dir("prunespare").unwrap();
        let d = dir.to_string_lossy().into_owned();
        let title = dir.join("PPSA01234");
        std::fs::create_dir_all(&title).unwrap();
        let tag = crate::save_backup_server::BEFORE_RESTORE_TAG;
        let name = |st: &str| format!("PPSA01234_user00000001_{st}_{tag}.zip");
        let restoring = title.join(name("2026-01-01_000000"));
        let older = title.join(name("2025-12-01_000000"));
        let made = title.join(name("2026-02-01_000000"));
        for p in [&restoring, &older, &made] {
            note_made("spare", &p.file_name().unwrap().to_string_lossy());
            std::fs::write(p, b"z").unwrap();
        }
        // The restored one named another way than the folder's listing spells it.
        let spelled = title.join(".").join(name("2026-01-01_000000"));
        prune_local_sparing(
            &d,
            "PPSA01234",
            1,
            Some(tag),
            1,
            None,
            &[made.as_path(), spelled.as_path()],
        );
        assert!(restoring.exists(), "the backup being restored was pruned");
        assert!(made.exists());
        assert!(!older.exists(), "the others of its kind are still pruned");
        let _ = cleanup_temp_dir(&d);
    }

    /// An emulator's save goes to a console that has no folder for it yet (the upload makes
    /// it): the listing's "no such folder" is an empty folder there. For a PS5 save, and for
    /// any other failure, the listing's error stands and nothing is deleted or uploaded.
    #[test]
    fn a_missing_folder_is_empty_only_for_an_emulators_save() {
        let missing = || Err::<Vec<Value>, String>("fs_list_dir_failed_errno_2".into());
        assert_eq!(listed_or_not_there(missing(), true), Ok(Vec::new()));
        assert!(listed_or_not_there(missing(), false).is_err());
        for other in ["fs_list_dir_failed_errno_20", "HTTP 502", "timed out"] {
            assert!(listed_or_not_there(Err(other.into()), true).is_err());
        }
        let some = vec![json!({"name": "a"})];
        assert_eq!(listed_or_not_there(Ok(some.clone()), true), Ok(some));
    }

    /// #886: a backup folder holding both layouts lists, finds, dates and prunes them as one.
    #[test]
    fn a_folder_in_both_layouts_lists_restores_and_keeps_versions_as_one() {
        let dir = make_temp_dir("layouts").unwrap();
        let d = dir.to_string_lossy().into_owned();
        let put = |rel: &str| {
            let p = local_path(&d, rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, b"z").unwrap();
            note_made("both-layouts", &p.file_name().unwrap().to_string_lossy());
            p
        };
        put("PPSA01234/PPSA01234_user00000001_2026-10-01_000000.zip");
        put("PPSA01234/PPSA01234_user00000001_2026-10-02_000000.zip");
        let notes = put("Alex_00000001/Encrypted/PS5/PPSA01234 - Astro Bot/notes.txt");
        let shared = put(
            "Alex_00000001/Decrypted/PS5/PPSA01234/PPSA01234 save shared 2026-10-03_000000.zip",
        );
        put("Sam_9abcdef0/Encrypted/PS4/CUSA01234/CUSA01234_user9abcdef0_2026-11-05_000000.zip");
        let newest = put(
            "Alex_00000001/Encrypted/PS5/PPSA01234 - Astro Bot/PPSA01234_user00000001_2026-11-01_000000.zip",
        );
        // "Backed up …" sees the newest of each game and user, in either layout.
        let latest = latest_backups(&d);
        assert!(latest.contains(&("PPSA01234".into(), 1, "2026-11-01_000000".into())));
        assert!(latest.contains(&("CUSA01234".into(), 0x9abc_def0, "2026-11-05_000000".into())));
        let by_hand = put("PPSA01234/PPSA01234_user00000001_mine.zip");
        // Listed together, by stamp (a name by hand sorts as it always did); the notes are not.
        let listed: Vec<String> = list_backups(&d, "PPSA01234")
            .into_iter()
            .map(|b| b.stamp)
            .collect();
        assert_eq!(
            listed,
            [
                "mine",
                "2026-11-01_000000",
                "2026-10-02_000000",
                "2026-10-01_000000",
            ]
        );
        // Found where it is, for a restore.
        let found = find_backup(
            std::slice::from_ref(&d),
            "PPSA01234",
            "PPSA01234_user00000001_2026-11-01_000000.zip",
        )
        .unwrap();
        assert_eq!(found, newest);
        assert!(find_backup(std::slice::from_ref(&d), "PPSA01234", "../x.zip").is_none());
        // Keep 2 across both layouts: only the oldest backup of ours goes.
        prune_local(&d, "PPSA01234", 1, None, 2, None, &newest);
        assert!(!local_path(&d, "PPSA01234/PPSA01234_user00000001_2026-10-01_000000.zip").exists());
        assert!(local_path(&d, "PPSA01234/PPSA01234_user00000001_2026-10-02_000000.zip").exists());
        assert!(newest.exists() && by_hand.exists() && notes.exists() && shared.exists());
        let _ = cleanup_temp_dir(&d);
    }

    #[test]
    fn a_decrypted_export_knows_whose_save_it_is() {
        let e = ps5_save_entry("/user/home/9abcdef0/savedata_prospero/PPSA01234/").unwrap();
        assert_eq!(e.title_id, "PPSA01234");
        assert_eq!(
            e.user_id as u32, 0x9abc_def0,
            "an ID above 0x7fffffff stays whole"
        );
        assert_eq!(e.kind, "ps5");
        assert_eq!(layout::platform_of(&e), Some(Platform::Ps5));
        assert!(ps5_save_entry("/user/home/1/savedata/CUSA01234").is_err());
        assert!(ps5_save_entry("/data/x").is_err());
        // One made with a backup is named after it and kept like it; one asked for keeps its own.
        let backup = "PPSA01234_user9abcdef0_2026-12-01_101500.zip";
        let with = decrypted_name(Some(backup), "x.zip").unwrap();
        assert_eq!(
            with,
            "PPSA01234_user9abcdef0_2026-12-01_101500_decrypted.zip"
        );
        assert!(layout::ours("PPSA01234", &with));
        assert!(decrypted_name(Some("../x.zip"), "x.zip").is_err());
        assert_eq!(
            decrypted_name(None, "PPSA01234 save shared x.zip").unwrap(),
            "PPSA01234 save shared x.zip"
        );
        // Only by user, and only for a PS5 game's save.
        let by_user = Arrange {
            layout: Layout::ByUser,
            game_names: false,
        };
        assert!(wants_decrypted(true, by_user, &e));
        assert!(!wants_decrypted(false, by_user, &e));
        assert!(!wants_decrypted(true, Arrange::default(), &e));
        let ps4 = SaveEntry {
            kind: "ps4".into(),
            path: "/user/home/1/savedata/CUSA01234".into(),
            ..e
        };
        assert!(!wants_decrypted(true, by_user, &ps4));
    }

    #[test]
    fn layout_settings_read_old_files_as_by_game() {
        let s: Settings = serde_json::from_str(r#"{"enabled":true,"dir":"/b"}"#).unwrap();
        assert_eq!(s.arrange(), Arrange::default());
        assert!(!s.decrypted_copy);
        // Backups the person starts keep an openable copy, also for one who set things up before
        // there was such a thing; their automatic ones go on as they were.
        assert!(s.asked_openable && Settings::default().asked_openable);
        let off: Settings =
            serde_json::from_str(r#"{"decrypted_copy":false,"asked_openable":false}"#).unwrap();
        assert!(!off.asked_openable);
        // Switched off, then an app from before the setting saved the settings (it writes what
        // it knows, so `asked_openable` is gone from the file): still off after the update.
        let tmp = make_temp_dir("choicetest").unwrap();
        let (file, choice) = (tmp.join("save-backup.json"), tmp.join("choice.json"));
        std::fs::write(&file, r#"{"enabled":true,"dir":"/b","keep":5}"#).unwrap();
        assert!(load_settings(&file, &choice).asked_openable);
        save_openable_choice(&choice, false).unwrap();
        let kept = load_settings(&file, &choice);
        assert!(!kept.asked_openable && kept.enabled);
        // And on again, over a file that still says off.
        std::fs::write(&file, r#"{"asked_openable":false}"#).unwrap();
        save_openable_choice(&choice, true).unwrap();
        assert!(load_settings(&file, &choice).asked_openable);
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
        let s: Settings =
            serde_json::from_str(r#"{"layout":"by_user","game_names":true,"decrypted_copy":true}"#)
                .unwrap();
        assert_eq!(
            s.arrange(),
            Arrange {
                layout: Layout::ByUser,
                game_names: true
            }
        );
        // Any other folder (a temporary one, a console backup's) stays by game.
        assert_eq!(arrangement_for("/somewhere/else"), Arrange::default());
    }

    /// The openable copy a restore fetches from a PS5 drive is gone again after the restore, and
    /// is never put beside the backup: there it stayed for good, and in a backup folder a `.zip`
    /// under the backup's name lists as one more backup of the game.
    #[test]
    fn a_fetched_openable_copy_never_stays_beside_the_backup() {
        let tmp = make_temp_dir("fetchtest").unwrap();
        let zip = tmp.join("PPSA01234_user00000001_2026-12-01_101500.zip");
        std::fs::write(&zip, b"z").unwrap();
        let at = std::cell::RefCell::new(None);
        let fetch = |from: &str, to: &Path| {
            assert_eq!(from, "/mnt/usb0/b/PPSA01234_decrypted.zip");
            std::fs::write(to, b"copy").map_err(|e| e.to_string())?;
            *at.borrow_mut() = Some(to.to_path_buf());
            Ok(Some(to.to_path_buf()))
        };
        let from = Some("/mnt/usb0/b/PPSA01234_decrypted.zip");
        let got = with_fetched_openable("PPSA01234", from, &fetch, |get| {
            let copy = get.expect("a way to get it")().unwrap().unwrap();
            assert_eq!(std::fs::read(&copy).unwrap(), b"copy");
            copy
        });
        assert_eq!(at.borrow().as_ref(), Some(&got));
        assert!(!got.exists(), "{} stayed", got.display());
        assert!(!got.starts_with(&tmp), "{}", got.display());
        let left: Vec<_> = std::fs::read_dir(&tmp).unwrap().flatten().collect();
        assert_eq!(left.len(), 1, "{left:?}");
        // With none to fetch, nothing is asked for.
        let none = with_fetched_openable("PPSA01234", None, &fetch, |get| get.is_none());
        assert!(none);
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The app asks for a backup's note with the save's folder, so the note can say what the
    /// save is now. Only a save folder of that game is ever listed for it.
    #[test]
    fn a_note_looks_only_into_the_games_own_save_folder() {
        let own = "/user/home/1a2b3c4d/savedata_prospero/PPSA01234";
        let asked = note_entry("PPSA01234", 0x1a2b_3c4d, &format!(" {own}/ "));
        assert_eq!(asked.path, own);
        assert_eq!(layout::platform_of(&asked), Some(Platform::Ps5));
        assert_eq!((asked.user_id as u32, asked.mtime), (0x1a2b_3c4d, 0));
        for other in [
            "",
            "/data",
            "/mnt/usb0/PPSA01234",
            "/user/home/1a2b3c4d/savedata_prospero/PPSA09999",
            "/user/home/1a2b3c4d/savedata_prospero/../../../data/PPSA01234",
        ] {
            let e = note_entry("PPSA01234", 1, other);
            assert_eq!(e.path, "", "{other}");
            // Nothing is listed for it: it has no time, so the note says nothing of the save.
            let never = |_: &str| panic!("listed {other}");
            assert_eq!(crate::save_about::measure(&never, &e), Ok(None));
        }
    }

    /// A backup notes the PS5 it was made on; one from another is refused, unknown never.
    #[test]
    fn a_backup_names_the_ps5_it_was_made_on() {
        let tmp = make_temp_dir("notetest").unwrap();
        std::fs::create_dir_all(tmp.join("PPSA01234")).unwrap();
        std::fs::write(tmp.join("PPSA01234").join("sdimg_x"), b"x").unwrap();
        let made = |name: &str, console: Option<&str>| {
            let z = tmp.join(name);
            zip_folder_noted(&tmp, "PPSA01234", &z, &backup_note(console, None)).unwrap();
            z
        };
        let here = made("a.zip", Some("A0B1C2D3E4F5"));
        assert_eq!(backup_console(&here).as_deref(), Some("A0B1C2D3E4F5"));
        assert!(same_console(&here, Some("a0b1c2d3e4f5")).is_ok());
        assert!(same_console(&here, None).is_ok());
        assert_eq!(
            same_console(&here, Some("F5E4D3C2B1A0")).unwrap_err(),
            OTHER_CONSOLE_ERROR
        );
        let old = made("b.zip", None);
        assert_eq!(backup_console(&old), None);
        assert!(same_console(&old, Some("F5E4D3C2B1A0")).is_ok());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A backup's PS5 is named by the address it was last seen at, one address per console, also
    /// when only a helper send ever heard its id.
    #[test]
    fn a_console_is_known_by_its_last_address() {
        let seen = BTreeMap::from([("10.0.0.1".to_string(), "a0b1c2d3e4f5".to_string())]);
        let sent = vec![
            ("10.0.0.9".to_string(), "A0B1C2D3E4F5".to_string()),
            ("10.0.0.2".to_string(), "F5E4D3C2B1A0".to_string()),
            ("10.0.0.3".to_string(), "::".to_string()),
        ];
        assert_eq!(
            consoles_known(&seen, sent),
            [
                ("10.0.0.1".to_string(), "A0B1C2D3E4F5".to_string()),
                ("10.0.0.2".to_string(), "F5E4D3C2B1A0".to_string()),
            ]
        );
    }

    /// Two PS5s with one backup folder (an emulator's save: the same game and profile on both),
    /// Versions to keep: 2. Each console's keep counts its own backups only; the ones made before
    /// 13.0.7 (in the game's folder itself) go only when their note says they are this PS5's, and
    /// every one of them stays listed and found for a restore from either console.
    #[test]
    fn two_ps5s_in_one_backup_folder_prune_only_their_own() {
        const GAME: &str = "0100000000010000";
        const A: &str = "F8461C0A0B01";
        const B: &str = "F8461C0A0B02";
        let dir = make_temp_dir("perconsole").unwrap();
        let d = dir.to_string_lossy().into_owned();
        let src = dir.join("src");
        std::fs::create_dir_all(src.join(GAME)).unwrap();
        std::fs::write(src.join(GAME).join("save.bin"), b"x").unwrap();
        let name = |day: u32| format!("{GAME}_user00000000_2026-11-{day:02}_000000.zip");
        let made = |rel: &str, day: u32, console: Option<&str>| {
            let folder = local_path(&d, rel);
            std::fs::create_dir_all(&folder).unwrap();
            let z = folder.join(name(day));
            zip_folder_noted(&src, GAME, &z, &backup_note(console, Some(0))).unwrap();
            z
        };
        // Before 13.0.7, all in the game's folder: two noting A, two noting B, and two from
        // before backups noted their PS5 at all (nobody's for certain).
        let old_a = [made(GAME, 1, Some(A)), made(GAME, 3, Some(A))];
        let old_b = [made(GAME, 2, Some(B)), made(GAME, 4, Some(B))];
        let unknown = [made(GAME, 5, None), made(GAME, 6, None)];
        // Since: where a new backup of each console goes.
        let owner = |c: &str| Owner {
            title_id: GAME.into(),
            console: Some(c.into()),
            ..Owner::default()
        };
        let rel = |c: &str| {
            layout::place(&local_list(&d), Layout::ByGame, Kind::Encrypted, &owner(c)).unwrap()
        };
        assert_eq!(rel(A), format!("{GAME}/PS5-{A}"));
        let mut new_a = Vec::new();
        let mut new_b = Vec::new();
        for (i, day) in [10, 12, 14].into_iter().enumerate() {
            new_a.push(made(&rel(A), day, Some(A)));
            prune_local(&d, GAME, 0, None, 2, Some(A), &new_a[i]);
            new_b.push(made(&rel(B), day + 1, Some(B)));
            prune_local(&d, GAME, 0, None, 2, Some(B), &new_b[i]);
        }
        // Each has its two newest; its older ones went, the ones made before 13.0.7 that note
        // it among them.
        for gone in old_a.iter().chain(&old_b).chain([&new_a[0], &new_b[0]]) {
            assert!(!gone.exists(), "{} was to go", gone.display());
        }
        for kept in new_a[1..].iter().chain(&new_b[1..]) {
            assert!(kept.exists(), "{} was to stay", kept.display());
        }
        // The ones that don't say which PS5 made them are nobody's to delete.
        for left in &unknown {
            assert!(
                left.exists(),
                "{} can't be told: left alone",
                left.display()
            );
        }
        // Keeping one: still only its own.
        prune_local(&d, GAME, 0, None, 1, Some(A), &new_a[2]);
        assert!(!new_a[1].exists() && new_a[2].exists());
        assert!(new_b[1].exists() && new_b[2].exists() && unknown[0].exists());

        // The backups to restore from: all of them, newest first, each with its PS5 when its
        // folder says (a console can take another's emulator save, as it always could).
        let listed: Vec<(String, Option<String>)> = list_backups(&d, GAME)
            .into_iter()
            .map(|b| (b.file, b.made_on))
            .collect();
        assert_eq!(
            listed,
            [
                (name(15), Some(B.to_string())),
                (name(14), Some(A.to_string())),
                (name(13), Some(B.to_string())),
                (name(6), None),
                (name(5), None),
            ]
        );
        let dirs = std::slice::from_ref(&d);
        // Save Data's list says which PS5 the newest is from.
        assert_eq!(
            latest_made_on(dirs)[&(GAME.to_string(), 0)],
            ("2026-11-15_000000".to_string(), Some(B.to_string()))
        );
        // One in the shared place that notes its PS5 (10.6.0 to 13.0.6) names it all the same.
        let noted = made(GAME, 7, Some(A));
        assert_eq!(
            list_backups(&d, GAME)
                .into_iter()
                .find(|b| b.file == name(7))
                .and_then(|b| b.made_on)
                .as_deref(),
            Some(A)
        );
        std::fs::remove_file(noted).unwrap();
        assert_eq!(find_backup(dirs, GAME, &name(13)).unwrap(), new_b[1]);
        assert_eq!(find_backup(dirs, GAME, &name(5)).unwrap(), unknown[0]);
        assert_eq!(
            latest_backups_in(dirs),
            [(GAME.to_string(), 0, "2026-11-15_000000".to_string())]
        );

        // PS5s that do not say which they are (Remote Play off) keep their versions where they
        // always were, in the game's folder. Each counts and deletes only what was noted as made
        // for it: never a console's own, the other's, or one nothing is known of.
        let (c, e) = ("192.0.2.31", "192.0.2.32");
        let of = |host: &str, day: u32| {
            note_made(host, &name(day));
            made(GAME, day, None)
        };
        let (c1, e1, c2) = (of(c, 20), of(e, 21), of(c, 22));
        prune_local(&d, GAME, 0, None, 1, None, &c2);
        assert!(!c1.exists() && c2.exists(), "its own older one goes");
        assert!(e1.exists(), "another PS5's backup was deleted");
        assert!(unknown[0].exists() && unknown[1].exists());
        assert!(new_a[2].exists() && new_b[1].exists() && new_b[2].exists());
        let _ = cleanup_temp_dir(&d);
    }

    /// A Back up now lists what it still waits for, step by step, and nothing once it is over,
    /// even when it fails (#1039: the button span on while the copy to the PS5 drive went).
    #[test]
    fn back_up_now_lists_its_step_until_it_ends() {
        let mine = |b: &[Value]| -> Vec<(String, Option<String>)> {
            b.iter()
                .filter(|v| v["title_id"] == "PPSA91039" && v["user_id"] == 7)
                .map(|v| {
                    (
                        v["step"].as_str().unwrap().to_string(),
                        v["drive"].as_str().map(str::to_string),
                    )
                })
                .collect()
        };
        {
            let run = NowRun::begin("ppsa91039", 7);
            assert_eq!(mine(&now_busy()), [("saving".to_string(), None)]);
            run.step(
                crate::save_backup_console::CopyStep::Copying.as_str(),
                Some("/mnt/usb0"),
            );
            assert_eq!(
                mine(&now_busy()),
                [("copying".to_string(), Some("/mnt/usb0".to_string()))]
            );
            run.step(
                crate::save_backup_console::CopyStep::Checking.as_str(),
                Some("/mnt/usb0"),
            );
            assert_eq!(mine(&now_busy())[0].0, "checking");
        }
        assert!(mine(&now_busy()).is_empty());
    }

    /// Save Data's "Backed up …" line: the newest of each game and user, tags left off.
    #[test]
    fn the_newest_backup_of_each_game_and_user() {
        let base = crate::test_tmp::temp_path(format!("ps5u-latest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let t = base.join("PPSA01234");
        std::fs::create_dir_all(&t).unwrap();
        for f in [
            "PPSA01234_user10000000_2026-10-01_100000.zip",
            "PPSA01234_user10000000_2026-10-03_090000_snap.zip",
            "PPSA01234_user20000000_2026-09-01_100000.zip",
            "notes.txt",
        ] {
            std::fs::write(t.join(f), b"x").unwrap();
        }
        std::fs::create_dir_all(base.join("not a game")).unwrap();
        assert_eq!(
            latest_backups(base.to_str().unwrap()),
            vec![
                ("PPSA01234".into(), 0x1000_0000, "2026-10-03_090000".into()),
                ("PPSA01234".into(), 0x2000_0000, "2026-09-01_100000".into()),
            ]
        );
        assert!(latest_backups("").is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Sharing works on PS5 save images only, named as the console keeps them.
    #[test]
    fn a_shared_save_is_a_ps5_save_image() {
        assert_eq!(
            ps5_save_image("/user/home/1a2b3c4d/savedata_prospero/PPSA01234/sdimg_SAVEDATA00"),
            Some(("PPSA01234".into(), "sdimg_SAVEDATA00".into()))
        );
        // PS4 saves, keys, folders, odd users and paths that step out are not.
        assert_eq!(
            ps5_save_image("/user/home/1a2b3c4d/savedata/CUSA01234/sdimg_SAVEDATA00"),
            None
        );
        assert_eq!(
            ps5_save_image("/user/home/1a2b3c4d/savedata_prospero/PPSA01234/SAVEDATA00.bin"),
            None
        );
        assert_eq!(
            ps5_save_image("/user/home/1a2b3c4d/savedata_prospero/PPSA01234"),
            None
        );
        assert_eq!(
            ps5_save_image("/user/home/xyz/savedata_prospero/PPSA01234/a"),
            None
        );
        assert_eq!(
            ps5_save_image("/user/home/1a2b3c4d/savedata_prospero/../x/a"),
            None
        );
        assert_eq!(
            folder_of("/user/home/1a2b3c4d/savedata_prospero/PPSA01234/a"),
            "/user/home/1a2b3c4d/savedata_prospero/PPSA01234"
        );
    }

    /// A shared save is checked before the console is touched: its manifest, its game, and that
    /// it carries files; the sender's sce_sys never goes in.
    #[test]
    fn a_shared_save_is_checked_and_its_sce_sys_left_out() {
        let base = crate::test_tmp::temp_path(format!("ps5u-share-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("PPSA01234");
        std::fs::create_dir_all(dir.join(SYS_DIR)).unwrap();
        std::fs::write(dir.join(SYS_DIR).join("param.sfo"), b"owner").unwrap();
        std::fs::write(dir.join("savedata.dat"), b"progress").unwrap();
        // No manifest: not a shared save.
        assert!(shared_save_contents(&base, "PPSA01234").is_err());
        let manifest = |t: &str, k: &str| json!({ "kind": k, "title_id": t }).to_string();
        std::fs::write(dir.join(SHARE_MANIFEST), manifest("PPSA09999", "ps5")).unwrap();
        assert!(shared_save_contents(&base, "PPSA01234")
            .unwrap_err()
            .contains("not for PPSA01234"));
        std::fs::write(dir.join(SHARE_MANIFEST), manifest("PPSA01234", "ps4")).unwrap();
        assert!(shared_save_contents(&base, "PPSA01234").is_err());
        std::fs::write(dir.join(SHARE_MANIFEST), manifest("PPSA01234", "ps5")).unwrap();
        let src = shared_save_contents(&base, "PPSA01234").unwrap();
        assert!(src.join("savedata.dat").is_file());
        assert!(!src.join(SYS_DIR).exists());
        assert!(!src.join(SHARE_MANIFEST).exists());
        // Only a manifest and a sce_sys: nothing to put in.
        std::fs::remove_file(src.join("savedata.dat")).unwrap();
        std::fs::write(dir.join(SHARE_MANIFEST), manifest("PPSA01234", "ps5")).unwrap();
        assert!(shared_save_contents(&base, "PPSA01234")
            .unwrap_err()
            .contains("no files"));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The import takes only a folder inside the save backup folder (code scanning alert #234:
    /// the API has no sign-in, so a path from a request must not reach the rest of the disk).
    #[test]
    fn a_ps4_import_reads_only_inside_the_backup_folder() {
        let base = crate::test_tmp::temp_path(format!("ps5u-src-{}", std::process::id()));
        let root = base.join("backups");
        let inside = root
            .join("PS4 10.0.0.2 1 2026-10-30 1200")
            .join("CUSA00001");
        std::fs::create_dir_all(&inside).unwrap();
        let outside = base.join("elsewhere");
        std::fs::create_dir_all(&outside).unwrap();
        let r = root.to_str().unwrap();
        assert_eq!(
            src_in_backups(r, inside.to_str().unwrap()).unwrap(),
            std::fs::canonicalize(&inside).unwrap()
        );
        assert!(src_in_backups(r, outside.to_str().unwrap()).is_err());
        assert!(src_in_backups(r, r).is_err());
        // Stepping out with .. is caught once resolved.
        let dotdot = format!("{}/../elsewhere", r);
        assert!(src_in_backups(r, &dotdot).is_err());
        // A link inside that points out is caught too.
        #[cfg(unix)]
        {
            let link = root.join("link");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(src_in_backups(r, link.to_str().unwrap()).is_err());
        }
        assert!(src_in_backups(r, "/no/such/folder").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn only_a_ps4_save_folder_is_put_on_the_ps5() {
        let f = |v: &[(&str, bool)]| {
            v.iter()
                .map(|(n, d)| (n.to_string(), *d))
                .collect::<Vec<_>>()
        };
        assert!(check_ps4_save_folder(&f(&[
            ("sdimg_SAVEDATA00", false),
            ("SAVEDATA00.bin", false)
        ]))
        .is_ok());
        // An image without its key, no image, or a folder inside: refused.
        assert!(check_ps4_save_folder(&f(&[("sdimg_SAVEDATA00", false)])).is_err());
        assert!(check_ps4_save_folder(&f(&[("notes.txt", false)])).is_err());
        assert!(check_ps4_save_folder(&f(&[
            ("sdimg_A", false),
            ("A.bin", false),
            ("sce_sys", true)
        ]))
        .is_err());
    }

    #[test]
    fn only_a_ps4_save_path_of_that_game() {
        assert!(is_ps4_save_path(
            "/user/home/1de82450/savedata/CUSA00001",
            "CUSA00001"
        ));
        assert!(!is_ps4_save_path(
            "/user/home/1de82450/savedata_prospero/CUSA00001",
            "CUSA00001"
        ));
        assert!(!is_ps4_save_path(
            "/user/home/1de82450/savedata/CUSA00002",
            "CUSA00001"
        ));
        assert!(!is_ps4_save_path(
            "/user/home/xyz/savedata/CUSA00001",
            "CUSA00001"
        ));
        assert!(!is_ps4_save_path(
            "/system_data/savedata/CUSA00001",
            "CUSA00001"
        ));
    }
    use ps5upload_core::save_archive::auto_backup_stem;

    /// A PS4 save, listed with its folder's time, where the game wrote `image` and `key` at the
    /// times given.
    fn ps4_listed(folder: i64, image: i64, key: i64) -> SaveEntry {
        let mut saves = vec![
            SaveEntry {
                title_id: "CUSA01234".into(),
                kind: "ps4".into(),
                ..save("/p4", folder)
            },
            save("/p5", folder),
        ];
        ps4_save_times(&mut saves, &|_| {
            Ok(vec![
                json!({"name": "sdimg_SAVEDATA00", "kind": "file", "size": 1, "mtime": image}),
                json!({"name": "SAVEDATA00.bin", "kind": "file", "size": 1, "mtime": key}),
                json!({"name": "sce_sys", "kind": "dir", "size": 0, "mtime": folder + 9_999}),
                json!({"name": "no_time", "kind": "file", "size": 1}),
            ])
        });
        assert_eq!(saves[1].mtime, folder, "a PS5 save keeps its time");
        saves.remove(0)
    }

    /// Discord report (Portal Knights): the PS5 writes a PS4 save's image in place, so the
    /// folder's time stayed and the save was never backed up again.
    #[test]
    fn a_ps4_save_changes_when_its_image_or_key_is_written() {
        let now = 1_800_000_000;
        let base = 1_700_000_000;
        let backed_up = ps4_listed(base, base, base);
        let mut done = Done::new();
        done.insert(done_key("h", "/p4"), Seen::of(&backed_up));
        let due = |e: &SaveEntry| {
            needing_backup("h", std::slice::from_ref(e), &done, now, &BTreeSet::new()).len()
        };
        assert_eq!(due(&ps4_listed(base, base, base)), 0, "neither written");
        assert_eq!(due(&ps4_listed(base, base + 500, base)), 1, "image newer");
        assert_eq!(due(&ps4_listed(base, base, base + 500)), 1, "key newer");
        // Settled by the newest: an image written a minute ago is still settling, though the
        // folder and the key are old.
        let fresh = ps4_listed(base, now - 60, base);
        assert_eq!(fresh.mtime, now - 60);
        assert_eq!(due(&fresh), 0);
        assert_eq!(due(&ps4_listed(base, now - SETTLE_SECS, base)), 1);
        // A folder that can't be listed keeps the time the console gave.
        let mut one = vec![backed_up.clone()];
        ps4_save_times(&mut one, &|_| Err("gone".into()));
        assert_eq!(one[0].mtime, base);
    }

    fn save(path: &str, mtime: i64) -> SaveEntry {
        SaveEntry {
            title_id: "PPSA01234".into(),
            user_id: 0x1234_5678,
            path: path.into(),
            size: 1,
            mtime,
            kind: "ps5".into(),
        }
    }

    #[test]
    fn only_settled_changed_saves_are_due() {
        let saves = [
            save("/a", 1000),
            save("/b", 1000),
            save("/c", 1900),
            save("/d", 0),
        ];
        let mut done = Done::new();
        done.insert(done_key("h", "/a"), Seen::of(&saves[0])); // backed up as it is now
        let due: Vec<&str> = needing_backup("h", &saves, &done, 2000, &BTreeSet::new())
            .iter()
            .map(|e| e.path.as_str())
            .collect();
        // /c changed 100 s ago: still settling. /d has no time: skipped.
        assert_eq!(due, vec!["/b"]);
        // Another console's record does not count for this one.
        assert_eq!(
            needing_backup("other", &saves, &done, 2000, &BTreeSet::new()).len(),
            2
        );
    }

    /// "Changed" is "not what was backed up", whichever way the time moved, and a record made
    /// before 13.0.7 (the time alone) still reads.
    #[test]
    fn a_save_is_changed_when_it_differs_from_its_record_either_way() {
        let now = 1_800_000_000;
        let s = save("/a", 1_700_000_000);
        let due = |e: &SaveEntry, done: &Done| {
            needing_backup("h", std::slice::from_ref(e), done, now, &BTreeSet::new()).len()
        };
        let mut done = Done::new();
        done.insert(done_key("h", "/a"), Seen::of(&s));
        assert_eq!(due(&s, &done), 0);
        // Later, earlier (the PS5's clock was set back), or the same time and another size.
        assert_eq!(due(&save("/a", 1_700_000_500), &done), 1);
        assert_eq!(due(&save("/a", 1_600_000_000), &done), 1);
        let mut grown = s.clone();
        grown.size += 1;
        assert_eq!(due(&grown, &done), 1);

        // The state file of an earlier version: `{"<console>|<save>": <time>}`.
        let old: Done = serde_json::from_str(r#"{"h|/a":1700000000,"h|/b":1900000000}"#).unwrap();
        assert_eq!(old[&done_key("h", "/a")], Seen::Time(1_700_000_000));
        // Same time as on record: not backed up again just for the update.
        assert_eq!(due(&s, &old), 0);
        assert_eq!(
            due(&grown, &old),
            0,
            "an old record has no size to differ from"
        );
        // /b was recorded while the PS5's clock was ahead; played since, with the clock right.
        assert_eq!(due(&save("/b", 1_750_000_000), &old), 1);
        // Backed up once, the whole record is kept, and it is quiet from then on.
        let b = save("/b", 1_750_000_000);
        let mut new = old.clone();
        new.insert(done_key("h", "/b"), Seen::of(&b));
        assert_eq!(due(&b, &new), 0);
        let text = serde_json::to_string(&new).unwrap();
        assert_eq!(
            text,
            r#"{"h|/a":1700000000,"h|/b":{"mtime":1750000000,"size":1}}"#
        );
        assert_eq!(serde_json::from_str::<Done>(&text).unwrap(), new);
    }

    /// A running game's save waits (it may be mid-write); due again once the game closed.
    #[test]
    fn a_running_games_save_is_not_backed_up() {
        let mut other = save("/b", 1000);
        other.title_id = "PPSA09999".into();
        let saves = [save("/a", 1000), other];
        // As the process list gives it: upper case.
        let running: BTreeSet<String> = ["PPSA01234".to_string()].into();
        let due = needing_backup("h", &saves, &Done::new(), 2000, &running);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].path, "/b");
        assert_eq!(
            needing_backup("h", &saves, &Done::new(), 2000, &BTreeSet::new()).len(),
            2
        );
    }

    #[test]
    fn the_consoles_own_backup_folders_are_not_games() {
        // The PS5 lists its empty sce_backup folders (PS4 and PS5 both) among the saves.
        let mut sys = save("/user/home/1/savedata/sce_backup2", 1000);
        sys.title_id = "sce_backup2".into();
        let saves = [sys, save("/user/home/1/savedata_prospero/PPSA01234", 1000)];
        let due = needing_backup("h", &saves, &Done::new(), 2000, &BTreeSet::new());
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].title_id, "PPSA01234");
    }

    #[test]
    fn a_console_file_job_or_an_install_makes_the_console_busy() {
        let host = "192.0.2.77";
        let installs = std::sync::Arc::new(crate::pkg_install::PkgInstallState::default());
        assert!(!console_job_running(host, Some(&installs)));
        assert!(!console_job_running(host, None));

        let job = crate::helper_stop::enter(host);
        assert!(console_job_running(host, None));
        drop(job);
        assert!(!console_job_running(host, None));

        let install = installs.jobs.begin(host).unwrap();
        assert!(console_job_running(host, Some(&installs)));
        assert!(!console_job_running("192.0.2.78", Some(&installs)));
        installs.jobs.finish(&install);
        assert!(!console_job_running(host, Some(&installs)));
    }

    #[test]
    fn a_write_past_the_first_page_changes_the_fingerprint() {
        // A save folder with more files than one listing page: the snapshot's "nothing changed
        // while it was copied" check has to see all of them.
        let fingerprint_when_last_file_is = |size: u64| {
            let list = move |_: &str| {
                all_entries(&|offset| {
                    let page: Vec<Value> = (offset..300)
                        .take(LIST_PAGE as usize)
                        .map(|i| {
                            let size = if i == 299 { size } else { 1 };
                            json!({ "name": format!("f{i:03}"), "kind": "file", "size": size })
                        })
                        .collect();
                    Ok(json!({ "entries": page }))
                })
            };
            let entry = save("/user/home/1/savedata_prospero/PPSA01234", 1000);
            fingerprint_with(&list, &entry).unwrap()
        };
        let before = fingerprint_when_last_file_is(1);
        assert_eq!(before.len(), 300);
        assert_ne!(before, fingerprint_when_last_file_is(2));
    }

    #[test]
    fn a_pass_that_panics_does_not_stay_running() {
        let panicked = std::panic::catch_unwind(|| {
            let _running = PassRunning::begin().expect("no other pass in this test");
            panic!("a pass died");
        });
        assert!(panicked.is_err());
        let running = PassRunning::begin();
        assert!(running.is_some(), "the next pass can start");
        assert!(PassRunning::begin().is_none(), "one at a time");
        drop(running);
        assert!(
            !shared()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .status
                .running
        );
    }

    /// A save folder with more entries than one page holds is listed whole, so a restore
    /// empties all of it, not only the first page.
    #[test]
    fn a_folder_is_listed_page_by_page() {
        let names = |n: usize| -> Vec<Value> {
            (0..n)
                .map(|i| json!({ "name": format!("f{i}"), "kind": "file" }))
                .collect()
        };
        let pager = |all: Vec<Value>, cut: Option<u64>| {
            let asked = std::cell::RefCell::new(Vec::new());
            let got = all_entries(&|offset| {
                asked.borrow_mut().push(offset);
                let size = cut.unwrap_or(LIST_PAGE);
                let page: Vec<Value> = all
                    .iter()
                    .skip(offset as usize)
                    .take(size as usize)
                    .cloned()
                    .collect();
                let truncated = cut.is_some() && (offset as usize + page.len()) < all.len();
                Ok(json!({ "entries": page, "truncated": truncated }))
            })
            .unwrap();
            (got.len(), asked.into_inner())
        };
        // Fewer than a page: one look, as before.
        assert_eq!(pager(names(3), None), (3, vec![0]));
        // More than a page.
        assert_eq!(pager(names(300), None), (300, vec![0, 256]));
        // Exactly a page: the empty one after it ends the listing.
        assert_eq!(pager(names(256), None), (256, vec![0, 256]));
        // A page cut short by its buffer still asks for the rest.
        assert_eq!(pager(names(10), Some(4)), (10, vec![0, 4, 8]));
        // A failing page fails the whole listing.
        assert!(all_entries(&|_| Err("gone".to_string())).is_err());
    }

    /// A PS5 save's fingerprint looks two levels down, as before; a Switch save's further, so a
    /// file the emulator writes deep in it still counts as a change.
    #[test]
    fn a_fingerprint_looks_as_deep_as_asked() {
        let fs: BTreeMap<&str, Value> = [
            ("/s", json!([{"name": "a", "kind": "file", "size": 1, "mtime": 1}, {"name": "d", "kind": "dir"}])),
            ("/s/d", json!([{"name": "b", "kind": "file", "size": 2, "mtime": 2}, {"name": "e", "kind": "dir", "size": 0, "mtime": 3}])),
            ("/s/d/e", json!([{"name": "c", "kind": "file", "size": 4, "mtime": 4}])),
        ]
        .into();
        let list = |p: &str| -> Result<Vec<Value>, String> {
            fs.get(p)
                .and_then(Value::as_array)
                .cloned()
                .ok_or_else(|| p.to_string())
        };
        let names = |depth| {
            let mut out = Vec::new();
            fingerprint_in(&list, "/s", "", depth, &|_| true, &mut out).unwrap();
            out.into_iter().map(|(n, _, _)| n).collect::<Vec<_>>()
        };
        assert_eq!(names(1), ["a", "d/b", "d/e"]);
        assert_eq!(names(4), ["a", "d/b", "d/e/c"]);
        // A save loose in a folder: only its own entries of that folder, and all inside them.
        let mut out = Vec::new();
        fingerprint_in(&list, "/s", "", 4, &|n| n == "d", &mut out).unwrap();
        let names: Vec<_> = out.into_iter().map(|(n, _, _)| n).collect();
        assert_eq!(names, ["d/b", "d/e/c"]);
    }

    #[test]
    fn the_switch_emulators_saves_are_backed_up_too() {
        let mut sw = save(
            "/data/prosperoeden/user/nand/user/save/0000000000000000/P/0100F2C0115B6000",
            1000,
        );
        sw.title_id = "0100F2C0115B6000".into();
        sw.kind = crate::emulator_saves::KIND.into();
        let due = needing_backup(
            "h",
            std::slice::from_ref(&sw),
            &Done::new(),
            2000,
            &BTreeSet::new(),
        );
        assert_eq!(due.len(), 1);
        // It waits while the emulator runs, under either of its titles.
        for app in [crate::emulator_saves::APP, crate::emulator_saves::MIRROR] {
            let running: BTreeSet<String> = [app.to_string()].into();
            let due = needing_backup("h", std::slice::from_ref(&sw), &Done::new(), 2000, &running);
            assert!(due.is_empty(), "{app}");
        }
        // Its backup is named, kept and listed as a PS5 save's is.
        let name = format!(
            "{}{}.zip",
            auto_backup_stem(&sw.title_id, sw.user_id as u32),
            stamp(0)
        );
        assert_eq!(
            parse_backup_name(&sw.title_id, &name),
            Some((sw.user_id as u32, "1970-01-01_000000".to_string()))
        );
    }

    #[test]
    fn eglantine_waits_for_its_own_writer_and_restores_only_its_profile() {
        let path = "/data/eglantineps5/user/nand/user/save/0000000000000000/1F1E1D1C1B1A19181716151413121110/0100F2C0115B6000";
        let entry = SaveEntry {
            title_id: "0100F2C0115B6000".into(),
            user_id: 0x11f1_e1d1,
            path: path.into(),
            size: 17,
            mtime: 1000,
            kind: "switch".into(),
        };
        let writer = save_writer(path, &entry.title_id, entry.user_id as u32).unwrap();
        assert_eq!(
            (writer.app, writer.emulator),
            (crate::emulator_saves::EGLANTINE_APP, Some("EglantinePS5"))
        );
        assert!(save_writer(path, &entry.title_id, 0x01f1_e1d1).is_err());
        assert!(save_writer(path, "0100000000000000", entry.user_id as u32).is_err());
        let saves = [entry];
        let busy = [crate::emulator_saves::EGLANTINE_APP.to_string()].into();
        assert!(needing_backup("h", &saves, &Done::new(), 2000, &busy).is_empty());
        for app in [crate::emulator_saves::APP, crate::emulator_saves::MIRROR] {
            let busy = [app.to_string()].into();
            assert_eq!(
                needing_backup("h", &saves, &Done::new(), 2000, &busy).len(),
                1
            );
        }
    }

    #[test]
    fn the_ps2_emulators_cards_and_states_are_backed_up_too() {
        use crate::ps2_saves::{CARDS_USER, CRUX2, KIND, STATES_USER};
        let ps2 = |path: &str, user: i32| SaveEntry {
            title_id: CRUX2.app.into(),
            user_id: user,
            kind: KIND.into(),
            ..save(path, 1000)
        };
        let saves = [
            ps2("/mnt/ext1/homebrew/PPSA99249/memcards", CARDS_USER),
            ps2("/mnt/ext1/homebrew/PPSA99249/sstates", STATES_USER),
        ];
        assert_eq!(
            needing_backup("h", &saves, &Done::new(), 2000, &BTreeSet::new()).len(),
            2
        );
        // Both under the emulator's title, the user number keeping their backups apart.
        for user in [CARDS_USER, STATES_USER] {
            let name = format!(
                "{}{}.zip",
                auto_backup_stem(CRUX2.app, user as u32),
                stamp(0)
            );
            assert_eq!(
                parse_backup_name(CRUX2.app, &name),
                Some((user as u32, "1970-01-01_000000".to_string()))
            );
        }
    }

    #[test]
    fn a_loose_save_restores_only_its_own_entries() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-ps2-loose-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Mcd002.ps2")).unwrap();
        std::fs::write(dir.join("Mcd001.ps2"), b"card").unwrap();
        let cards = crate::ps2_saves::place_of("/data/PCSX2/*.ps2").unwrap();
        let states = crate::ps2_saves::place_of("/data/PCSX2/*.p2s").unwrap();
        // Cards (a file card and a folder card) into the cards' place: fine.
        assert!(only_the_saves_own(&dir, &cards).is_ok());
        // Into the states' place, or with anything of the emulator's own beside them: refused.
        assert!(only_the_saves_own(&dir, &states).is_err());
        std::fs::create_dir_all(dir.join("bios")).unwrap();
        let err = only_the_saves_own(&dir, &cards).unwrap_err();
        assert!(err.contains("bios"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Restore from a Backup & Restore folder: without a save backup folder the save it replaced
    /// was deleted once the restore had worked (up to 14.0.9).
    #[test]
    fn a_replaced_save_is_kept_beside_the_backup_when_there_is_no_other_place() {
        let beside = Some(Path::new("/b/before-restore"));
        assert_eq!(keep_replaced_in("", false, beside), "/b/before-restore");
        assert_eq!(keep_replaced_in(" ", false, beside), "/b/before-restore");
        assert_eq!(keep_replaced_in("/saves", false, beside), "/saves");
        assert_eq!(keep_replaced_in("", true, beside), "");
        assert_eq!(keep_replaced_in("", false, None), "");
    }

    /// A restore empties the folder it is given, so a save path that climbs out with `..` (it
    /// still ends with the title ID), or a title ID that is a path, is refused before the console
    /// or this computer is touched. The payload's own restore refuses the same (backup.c).
    #[test]
    fn a_restore_never_reaches_outside_the_save_folder() {
        for (path, title) in [
            (
                "/user/home/1/savedata_prospero/../../../system_data/PPSA01234",
                "PPSA01234",
            ),
            ("/user/home/1/savedata_prospero/./PPSA01234", "PPSA01234"),
            ("/user/home/1/savedata_prospero//PPSA01234", "PPSA01234"),
            ("user/home/1/savedata_prospero/PPSA01234", "PPSA01234"),
            (
                "/user/home/1/savedata_prospero\\..\\x/PPSA01234",
                "PPSA01234",
            ),
            ("/user/home/1/savedata_prospero/PPSA01234\n", "PPSA01234"),
            ("/user/home/1/savedata_prospero/..", ".."),
            ("/user/home/1/savedata_prospero/a/../b", "a/../b"),
            ("/user/home/1/savedata_prospero/x", ""),
        ] {
            assert!(save_folder_ok(path, title).is_err(), "{path:?} {title:?}");
            assert!(save_writer(path, title, 1).is_err(), "{path:?} {title:?}");
            // Refused before anything else: no console answers at this address.
            let e = put_in_place(
                "127.0.0.1",
                title,
                Path::new("/nonexistent"),
                path,
                1,
                &Settings::default(),
                None,
                false,
                None,
                None,
            )
            .unwrap_err();
            assert!(
                e.contains("not a save folder") || e.contains("not a title ID"),
                "{path:?} {title:?}: refused for another reason"
            );
        }
        let ok = "/user/home/1/savedata_prospero/PPSA01234";
        assert!(save_folder_ok(ok, "PPSA01234").is_ok());
        assert!(save_writer(ok, "PPSA01234", 1).is_ok());
        assert!(save_folder_ok("/data/PCSX2/*.ps2", "PPSA99203").is_ok());
    }

    /// The audit's case: any plain path that ended with the title ID passed, so a restore could
    /// empty a folder that is no save at all. Only the app's own save places are taken, each
    /// for its own title.
    #[test]
    fn only_the_apps_own_save_places_are_save_folders() {
        for (path, title) in [
            ("/user/home/1/savedata_prospero/PPSA01234", "PPSA01234"),
            ("/user/home/1de82450/savedata_prospero/PPSA01234", "PPSA01234"),
            ("/user/home/1de82450/savedata/CUSA01234", "CUSA01234"),
            (
                "/data/prosperoeden/user/nand/user/save/0000000000000000/1F1E1D1C1B1A19181716151413121110/0100F2C0115B6000",
                "0100F2C0115B6000",
            ),
            ("/data/crux2/memcards", "PPSA99249"),
            ("/data/PCSX2/savestates", "PPSA99203"),
            ("/data/PCSX2/*.p2s", "PPSA99203"),
        ] {
            assert!(save_folder_ok(path, title).is_ok(), "{path} {title}");
        }
        for (path, title) in [
            // Ends with the title, and is some other folder.
            ("/data/games/PPSA01234", "PPSA01234"),
            ("/user/app/PPSA01234", "PPSA01234"),
            ("/mnt/ext1/PPSA01234", "PPSA01234"),
            (
                "/user/home/1/savedata_prospero/PPSA01234/sce_sys",
                "sce_sys",
            ),
            ("/user/home/1/other/PPSA01234", "PPSA01234"),
            ("/user/home/nothex/savedata_prospero/PPSA01234", "PPSA01234"),
            (
                "/user/home/123456789/savedata_prospero/PPSA01234",
                "PPSA01234",
            ),
            // A save place, of another title.
            ("/user/home/1/savedata_prospero/PPSA01234", "PPSA09999"),
            ("/data/crux2/memcards", "PPSA99203"),
            ("/data/PCSX2/memcards", "PPSA99249"),
            // The Switch emulator's root, or a game folder named with another ID.
            ("/data/prosperoeden/user/nand/user/save", "save"),
        ] {
            let e = save_folder_ok(path, title).unwrap_err();
            assert!(e.contains("is not a save folder"), "{path} {title}: {e}");
        }
    }

    #[test]
    fn a_restore_is_only_into_the_saves_own_folder() {
        let ps5 = save_writer("/user/home/1/savedata_prospero/PPSA01234", "PPSA01234", 1).unwrap();
        assert_eq!((ps5.app, ps5.emulator), ("PPSA01234", None));
        let switch = save_writer(
            "/data/prosperoeden/user/nand/user/save/0000000000000000/1F1E1D1C1B1A19181716151413121110/0100F2C0115B6000",
            "0100F2C0115B6000",
            0x1F1_E1D1,
        )
        .unwrap();
        assert_eq!(
            (switch.app, switch.emulator),
            (crate::emulator_saves::APP, Some("ProsperoEden"))
        );
        let crux2 = save_writer("/data/crux2/memcards", "PPSA99249", 0).unwrap();
        assert_eq!((crux2.app, crux2.emulator), ("PPSA99249", Some("Crux2")));
        let states = save_writer("/mnt/ext1/homebrew/PPSA99249/sstates", "PPSA99249", 1).unwrap();
        assert_eq!((states.app, states.emulator), ("PPSA99249", Some("Crux2")));
        let ps5sx2 = save_writer("/data/PCSX2/savestates", "PPSA99203", 1).unwrap();
        assert_eq!((ps5sx2.app, ps5sx2.emulator), ("PPSA99203", Some("PS5SX2")));
        let loose = save_writer("/data/PCSX2/*.ps2", "PPSA99203", 0).unwrap();
        assert_eq!((loose.app, loose.emulator), ("PPSA99203", Some("PS5SX2")));
        let swan = save_writer("/mnt/ext1/homebrew/PPSA99248/data/saves", "PPSA99248", 0).unwrap();
        assert_eq!(
            (swan.app, swan.emulator),
            ("PPSA99248", Some("PSSwanStation"))
        );
        let swan = save_writer("/data/psswanstation/data/states", "PPSA99248", 1).unwrap();
        assert_eq!(
            (swan.app, swan.emulator),
            ("PPSA99248", Some("PSSwanStation"))
        );
        // Another title's folder, an emulator's folder under another title, the cards' backups
        // into the states' folder (or the other way), or anything else of the emulator's: refused.
        for (path, title, user) in [
            ("/user/home/1/savedata_prospero/PPSA01234", "PPSA05678", 1),
            // Another user's folder: the zip is checked against the user, not the folder.
            ("/user/home/2/savedata_prospero/PPSA01234", "PPSA01234", 1),
            (
                "/user/home/10000001/savedata/CUSA01234",
                "CUSA01234",
                0x1000_0000,
            ),
            ("/data/PCSX2/memcards", "PPSA99249", 0),
            ("/data/crux2/memcards", "PPSA01234", 0),
            ("/data/crux2/memcards", "PPSA99249", 1),
            ("/data/PCSX2/savestates", "PPSA99203", 0),
            ("/data/PCSX2/sstates", "PPSA99203", 1),
            ("/data/PCSX2", "PPSA99203", 0),
            ("/data/PCSX2/*.ps2", "PPSA99203", 1),
            ("/data/PCSX2/*.p2s", "PPSA99203", 0),
            ("/data/crux2/*.ps2", "PPSA99249", 0),
            ("/mnt/ext1/homebrew/PPSA99249/inis", "PPSA99249", 0),
            ("/mnt/ext1/homebrew/PPSA99248/data/saves", "PPSA99248", 1),
            ("/mnt/ext1/homebrew/PPSA99248/data/states", "PPSA99249", 1),
            ("/mnt/ext1/homebrew/PPSA99248/data", "PPSA99248", 0),
            ("/mnt/ext1/homebrew/PPSA99249/data/saves", "PPSA99249", 0),
        ] {
            assert!(
                save_writer(path, title, user).is_err(),
                "{path} {title} {user}"
            );
        }
    }

    #[test]
    fn stamps_sort_in_time_order_and_names_round_trip() {
        assert_eq!(stamp(0), "1970-01-01_000000");
        assert_eq!(stamp(1_761_300_000_000), "2025-10-24_100000");
        assert!(stamp(1_761_300_000_000) < stamp(1_761_300_001_000));
        let name = format!(
            "{}{}.zip",
            auto_backup_stem("PPSA01234", 0x1234_5678),
            stamp(0)
        );
        assert_eq!(
            parse_backup_name("PPSA01234", &name),
            Some((0x1234_5678, "1970-01-01_000000".to_string()))
        );
        assert_eq!(parse_backup_name("PPSA01234", "PPSA01234.zip"), None);
        assert_eq!(
            parse_backup_name("PPSA01234", "PPSA09999_user12345678_x.zip"),
            None
        );
    }

    #[test]
    fn backups_are_listed_newest_first_and_names_cannot_escape() {
        let dir = crate::test_tmp::temp_path(format!("ps5upload-savebk-{}", std::process::id()));
        let title = dir.join("PPSA01234");
        std::fs::create_dir_all(&title).unwrap();
        for s in [
            "2026-10-01_090000",
            "2026-10-03_090000",
            "2026-10-02_090000",
        ] {
            std::fs::write(title.join(format!("PPSA01234_user0000abcd_{s}.zip")), b"z").unwrap();
        }
        std::fs::write(title.join("notes.txt"), b"x").unwrap();
        let d = dir.to_string_lossy();
        let stamps: Vec<String> = list_backups(&d, "PPSA01234")
            .into_iter()
            .map(|b| b.stamp)
            .collect();
        assert_eq!(
            stamps,
            [
                "2026-10-03_090000",
                "2026-10-02_090000",
                "2026-10-01_090000"
            ]
        );
        assert!(list_backups(&d, "../PPSA01234").is_empty());
        assert!(list_backups("", "PPSA01234").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A new backup folder: backups already in the old one still list, restore and count as the
    /// latest, and a file in both is listed once.
    #[test]
    fn backups_in_an_earlier_folder_still_list() {
        let mut st = Settings {
            dir: "/old/".into(),
            ..Settings::default()
        };
        st.move_to("/new");
        assert_eq!(st.dir, "/new");
        assert_eq!(st.old_dirs, ["/old/"]);
        assert_eq!(st.read_dirs(), ["/new", "/old/"]);
        // Back to the first one: the other is the earlier one now, never both.
        st.move_to("/old");
        assert_eq!(st.read_dirs(), ["/old", "/new"]);
        st.move_to("/old");
        assert_eq!(st.old_dirs, ["/new"]);
        // Cleared: what was there still reads.
        st.move_to("");
        assert_eq!(st.read_dirs(), ["/old", "/new"]);

        let base = crate::test_tmp::temp_path(format!("ps5u-dirs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (old, new) = (base.join("old"), base.join("new"));
        for (dir, stamp) in [
            (&old, "2026-10-01_090000"),
            (&old, "2026-10-02_090000"),
            (&new, "2026-10-02_090000"),
            (&new, "2026-11-01_090000"),
        ] {
            let t = dir.join("PPSA01234");
            std::fs::create_dir_all(&t).unwrap();
            std::fs::write(t.join(format!("PPSA01234_user0000abcd_{stamp}.zip")), b"z").unwrap();
        }
        let dirs = [
            new.to_string_lossy().into_owned(),
            old.to_string_lossy().into_owned(),
        ];
        let stamps: Vec<String> = list_backups_in(&dirs, "PPSA01234")
            .into_iter()
            .map(|b| b.stamp)
            .collect();
        assert_eq!(
            stamps,
            [
                "2026-11-01_090000",
                "2026-10-02_090000",
                "2026-10-01_090000"
            ]
        );
        let found = |f: &str| find_backup(&dirs, "PPSA01234", f);
        assert_eq!(
            found("PPSA01234_user0000abcd_2026-10-01_090000.zip"),
            Some(
                old.join("PPSA01234")
                    .join("PPSA01234_user0000abcd_2026-10-01_090000.zip")
            )
        );
        assert_eq!(
            found("PPSA01234_user0000abcd_2026-10-02_090000.zip"),
            Some(
                new.join("PPSA01234")
                    .join("PPSA01234_user0000abcd_2026-10-02_090000.zip")
            )
        );
        assert_eq!(found("../x.zip"), None);
        assert_eq!(found("PPSA01234_user0000abcd_2027-01-01_090000.zip"), None);
        assert_eq!(
            latest_backups_in(&dirs),
            [("PPSA01234".to_string(), 0xabcd, "2026-11-01_090000".into())]
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Load a save file takes a backup the app made (its note says so) as a backup.
    #[test]
    fn a_backup_the_app_made_is_told_by_its_note() {
        let tmp = make_temp_dir("notedtest").unwrap();
        std::fs::create_dir_all(tmp.join("PPSA01234")).unwrap();
        std::fs::write(tmp.join("PPSA01234").join("sdimg_x"), b"x").unwrap();
        let noted = tmp.join("noted.zip");
        zip_folder_noted(&tmp, "PPSA01234", &noted, &backup_note(None, Some(7))).unwrap();
        assert!(noted_backup(&noted));
        let plain_zip = tmp.join("plain.zip");
        zip_folder_noted(&tmp, "PPSA01234", &plain_zip, "").unwrap();
        assert!(!noted_backup(&plain_zip));
        assert!(!noted_backup(&tmp.join("missing.zip")));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn a_host_is_matched_as_a_whole_address() {
        assert!(mentions_host(
            r#"{"addr":"192.168.1.1","x":1}"#,
            "192.168.1.1"
        ));
        assert!(mentions_host("to 192.168.1.1:9021", "192.168.1.1"));
        assert!(!mentions_host(r#"{"addr":"192.168.1.10"}"#, "192.168.1.1"));
        assert!(!mentions_host(
            r#"{"addr":"10.192.168.1.1"}"#,
            "192.168.1.1"
        ));
        assert!(!mentions_host("anything", ""));
    }

    #[test]
    fn keep_is_clamped() {
        assert_eq!(clamp_keep(0), 1);
        assert_eq!(clamp_keep(500), 50);
        assert_eq!(clamp_keep(7), 7);
    }

    #[test]
    fn interval_defaults_to_ten_minutes_and_old_files_read_so() {
        assert_eq!(Settings::default().interval_minutes, 10);
        assert_eq!(Settings::default().interval(), Duration::from_secs(600));
        // A settings file written before the interval was a choice.
        let old: Settings =
            serde_json::from_str(r#"{"enabled":true,"dir":"/b","keep":5,"hosts":["192.0.2.7"]}"#)
                .unwrap();
        assert_eq!(old.interval_minutes, 10);
        assert!(old.enabled);
        let chosen: Settings = serde_json::from_str(r#"{"interval_minutes":60}"#).unwrap();
        assert_eq!(chosen.interval(), Duration::from_secs(3600));
    }

    #[test]
    fn interval_stays_in_its_range() {
        assert_eq!(clamp_interval(0), 5);
        assert_eq!(clamp_interval(4), 5);
        assert_eq!(clamp_interval(5), 5);
        assert_eq!(clamp_interval(1440), 1440);
        assert_eq!(clamp_interval(5000), 1440);
        assert!(INTERVAL_MINUTES.contains(&30) && !INTERVAL_MINUTES.contains(&1441));
        // A hand-edited file out of range is held to it.
        let s = Settings {
            interval_minutes: 1,
            ..Settings::default()
        };
        assert_eq!(s.interval(), Duration::from_secs(5 * 60));
    }

    #[test]
    fn the_next_pass_waits_the_interval_after_the_last() {
        let ten = Duration::from_secs(600);
        // Waits in short steps, so a changed interval counts soon.
        assert_eq!(wait_left(Duration::ZERO, ten), Some(RECHECK));
        assert_eq!(
            wait_left(Duration::from_secs(590), ten),
            Some(Duration::from_secs(10))
        );
        assert_eq!(wait_left(ten, ten), None);
        assert_eq!(wait_left(Duration::from_secs(700), ten), None);
        // The interval shortened while waiting: due at once.
        assert_eq!(
            wait_left(Duration::from_secs(400), Duration::from_secs(300)),
            None
        );
    }

    #[test]
    fn a_plain_name_is_one_path_component_below_the_folder() {
        for bad in ["", ".", "..", "a..b", "a/b", "a\\b", "C:x", "a b"] {
            assert!(!plain(bad), "{bad}");
        }
        for good in [
            "PPSA01650",
            ".hack",
            "CUSA00001_user1000000a_2026-01-01_000000.zip",
        ] {
            assert!(plain(good), "{good}");
        }
        // The folder of every game's saves is not one game's save folder.
        assert_eq!(
            ps5_save_image("/user/home/1000000a/savedata_prospero/./x"),
            None
        );
        assert_eq!(
            title_of_save_image("/user/home/1000000a/savedata/./x"),
            None
        );
    }

    /// Two clients change the settings at once (each sends its consoles at start), or a pass
    /// and a restore both note what is done: every save must land whole.
    #[test]
    fn saves_of_one_file_at_once_all_land_whole() {
        let dir = make_temp_dir("save-to-test").unwrap();
        let path = dir.join("state.json");
        let threads: Vec<_> = (0..8usize)
            .map(|t| {
                let path = path.clone();
                std::thread::spawn(move || {
                    for i in 0..50usize {
                        let v: Vec<String> = vec!["x".repeat(t * 400 + i); 4];
                        save_to(&path, &v).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let back: Vec<String> = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(back.len(), 4);
        let _ = cleanup_temp_dir(&dir.to_string_lossy());
    }

    #[test]
    fn only_a_new_folder_or_switching_on_needs_the_folder_writable() {
        let on = Settings {
            enabled: true,
            dir: "/backups".into(),
            ..Settings::default()
        };
        let off = Settings {
            enabled: false,
            ..on.clone()
        };
        // Switching off, or any other change, with the folder away (an unplugged disk).
        assert!(!dir_check_due(&on, &off, false));
        assert!(!dir_check_due(&on, &on, false));
        assert!(!dir_check_due(&off, &off, false));
        // Naming the folder, or switching on.
        assert!(dir_check_due(&on, &on, true));
        assert!(dir_check_due(&off, &on, false));
        // No folder: nothing to check (switching on without one is refused before).
        assert!(!dir_check_due(
            &Settings::default(),
            &Settings::default(),
            true
        ));
    }

    #[test]
    fn the_engines_own_routes_are_never_asked_through_a_proxy() {
        // Set only while the agent is built, and put back at once.
        let was = std::env::var_os("ALL_PROXY");
        std::env::set_var("ALL_PROXY", "http://127.0.0.1:9");
        let a = agent();
        match was {
            Some(v) => std::env::set_var("ALL_PROXY", v),
            None => std::env::remove_var("ALL_PROXY"),
        }
        assert!(a.config().proxy().is_none());
    }

    #[tokio::test]
    async fn put_refuses_an_interval_out_of_range() {
        for bad in [4u32, 1441] {
            let patch: SettingsPatch =
                serde_json::from_value(json!({ "interval_minutes": bad })).unwrap();
            let r = put_settings(Json(patch)).await;
            assert_eq!(r.status(), StatusCode::BAD_REQUEST);
        }
    }
}
