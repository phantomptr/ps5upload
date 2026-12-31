//! Save backups to a network share (SMB, or any saved server the engine can write), run by the
//! engine on its own: every few hours, or each time a game is closed on the console (#592).
//!
//! A backup is made exactly as the automatic local one is (`save_backup::download_save`: the
//! save folder copied off the console and tidied, then zipped), then written to
//! `<folder>/<title_id>/<title>_user<id>_<stamp>.zip` on the server (arranged by user,
//! `<folder>/<name>_<id>/Encrypted/<PS5|PS4>/<title_id>/…`, #886) under a temporary name and
//! moved into place. It counts only once it is verified: the file is read back from the server,
//! its size and SHA-256 compared with the zip that was sent, and every entry of the read-back zip
//! unpacked against its CRC. A copy that fails is removed from the server; a good one gets a
//! `.sha256` file beside it, which a restore checks again before anything on the console changes.
//!
//! With a PS5 drive chosen (`console_drive`, #885), each backup also goes to
//! `<drive>/ps5upload/save-backups` on the console it came from, checked as the automatic
//! backups' copies are (`save_backup_console`), keeping `console_keep` versions there. The two
//! places are reached one after the other and on their own: a server that can't be reached still
//! leaves the drive with the copy (the server is tried again at the next pass), and a drive that
//! is out never fails the server's backup. What each place holds is recorded apart.
//!
//! Restore copies a backup off the server and puts it back through the same path as a local one
//! (`save_backup::restore_zip`), which backs up the save that is there now first.
//!
//! "After a game closes" is seen by asking each console for its running app every minute: a
//! title that was running and no longer is was closed, and its saves that changed are backed up.
//! A console that does not answer (off, resting) tells nothing, so a game is never taken for
//! closed because the console went quiet. The games closed and not backed up yet are kept in the
//! engine's state folder (`save-backup-server-pending.json`), so an engine that restarts (an
//! update, a reboot, a crash) still backs them up: nothing else would bring them back, since a
//! game that is closed is not seen closing again.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::save_archive::{auto_backup_stem, backup_tag, cleanup_temp_dir, make_temp_dir};
use ps5upload_core::saves::SaveEntry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::emulator_saves;
use crate::remote::{self, PutProgress, RemoteFs};
use crate::save_backup::{
    self as local, changed_since, done_key, json_error, now_ms, parse_backup_name, plain, stamp,
    waited, BackupFile, Done,
};
use crate::save_backup_later::Ended;
use crate::save_backup_pass::{
    self as pass, share_pass, Records, Retry, ShareOut, SharePass, Work,
};
use crate::save_backup_run::{self as runs, Place, RunRef, Which};
use crate::save_layout::{self as layout, Arrange, DecryptedStatus, Kind, Layout, Owner};

/// How often the scheduler looks: the running game on each console, and whether a pass is due.
pub const TICK: Duration = Duration::from_secs(60);
/// After a pass that failed, the next try comes this soon rather than a whole interval later.
pub const RETRY_MS: u64 = 30 * 60 * 1000;
pub const DEFAULT_HOURS: u32 = 6;
/// The tag of the backup taken on the server of a save before a restore replaced it (when no
/// local backup folder is set): kept apart, so it never pushes the automatic history out.
pub const BEFORE_RESTORE_TAG: &str = "beforerestore";
/// Bytes read from the server at a time when checking or fetching a backup.
const READ_CHUNK: u64 = 4 << 20;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    #[default]
    Off,
    /// Every `every_minutes` (or `every_hours`).
    Interval,
    /// Each time a game is closed on a console.
    AfterClose,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ServerSettings {
    #[serde(default)]
    pub mode: Mode,
    /// `remote://<connection-id>/<folder>`: the saved server and the folder the backups go in.
    #[serde(default)]
    pub target: String,
    #[serde(default = "default_hours")]
    pub every_hours: u32,
    /// Minutes between interval passes (10 to 10080), the app's choice of 10 min, 30 min, 1 hour,
    /// 6 hours or a day; 0: `every_hours`. A settings file from before it was a choice reads as 0.
    #[serde(default)]
    pub every_minutes: u32,
    #[serde(default = "default_keep")]
    pub keep: u32,
    /// The consoles to back up (bare IPs); empty: every console the app knows.
    #[serde(default)]
    pub hosts: Vec<String>,
    /// The console users to back up; empty: every user.
    #[serde(default)]
    pub users: Vec<u32>,
    /// Console users left out of the backup, whatever `users` says. Leaving one user out of
    /// "every user" is said here, so the other consoles' users (not known where the choice is
    /// made) stay in. A settings file from before it reads as none.
    #[serde(default)]
    pub users_skip: Vec<u32>,
    /// A drive in the PS5 itself (`/data` internal, `/mnt/ext<N>` M.2, `/mnt/usb<N>` USB) that
    /// also gets a copy of each backup this makes, in `ps5upload/save-backups` (#885); "" for
    /// none. The copy is made
    /// even when the server can't be reached, and the server is tried again at the next pass.
    #[serde(default)]
    pub console_drive: String,
    /// Versions of each save kept on that drive; 0: as many as `keep`.
    #[serde(default)]
    pub console_keep: u32,
    /// How backups are arranged in the server folder and on the PS5 drive (#886): by game, as
    /// always, or by user (`save_layout`). Backups made before stay where they are.
    #[serde(default)]
    pub layout: Layout,
    /// By user: a game's new folder is `<TITLE> - <game>` when the console names the game.
    #[serde(default)]
    pub game_names: bool,
    /// By user: each backup of a PS5 save also leaves a decrypted copy (the save's own files, not
    /// sealed) in the user's Decrypted folder on the server, `keep` of them.
    #[serde(default)]
    pub decrypted_copy: bool,
    /// Folders on the PS5 backed up with the saves (#899): a port's or an emulator's saves kept in
    /// a folder of its own. Each is zipped whole into `Folders/<name>/` with the same versions to
    /// keep (`save_folders`); empty: none.
    #[serde(default)]
    pub folders: Vec<String>,
    /// "After a game is closed": a notice on the PS5's screen when the check that follows the
    /// close ends (#1187): backed up and verified, nothing new, or failed. Off unless chosen.
    #[serde(default)]
    pub close_notice: bool,
}

impl ServerSettings {
    /// The layout of the server folder (and its PS5 drive copies).
    pub fn arrange(&self) -> Arrange {
        Arrange {
            layout: self.layout,
            game_names: self.game_names,
        }
    }

    /// The wait between interval passes, in milliseconds: `every_minutes` when set, else
    /// `every_hours`, each kept in its range.
    pub fn every_ms(&self) -> u64 {
        if self.every_minutes > 0 {
            u64::from(clamp_minutes(self.every_minutes)) * 60_000
        } else {
            u64::from(clamp_hours(self.every_hours)) * 3_600_000
        }
    }

    /// Versions of each save kept on the PS5 drive.
    pub fn drive_keep(&self) -> u32 {
        if self.console_keep == 0 {
            self.keep
        } else {
            local::clamp_keep(self.console_keep)
        }
    }
}

fn default_hours() -> u32 {
    DEFAULT_HOURS
}
fn default_keep() -> u32 {
    local::DEFAULT_KEEP
}

impl Default for ServerSettings {
    fn default() -> Self {
        ServerSettings {
            mode: Mode::Off,
            target: String::new(),
            every_hours: DEFAULT_HOURS,
            every_minutes: 0,
            keep: local::DEFAULT_KEEP,
            hosts: Vec::new(),
            users: Vec::new(),
            users_skip: Vec::new(),
            console_drive: String::new(),
            console_keep: 0,
            layout: Layout::ByGame,
            game_names: false,
            decrypted_copy: false,
            folders: Vec::new(),
            close_notice: false,
        }
    }
}

pub fn clamp_hours(n: u32) -> u32 {
    n.clamp(1, 24 * 7)
}

/// `every_minutes` kept from 10 minutes to a week.
pub fn clamp_minutes(n: u32) -> u32 {
    n.clamp(10, 60 * 24 * 7)
}

/// A backup written to the server and read back whole.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Verified {
    pub title_id: String,
    pub file: String,
    pub size: u64,
    pub sha256: String,
    /// Files in the zip, each unpacked against its CRC when read back.
    pub entries: u32,
}

/// What the last pass did, for the Saves screen. Kept across restarts.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ServerStatus {
    #[serde(skip_deserializing)]
    pub running: bool,
    /// Unix ms of the last finished pass that backed something up or failed; 0 when none.
    #[serde(default)]
    pub last_at: u64,
    /// What started it: `interval`, `closed` (a game was closed) or `manual`.
    #[serde(default)]
    pub last_trigger: String,
    #[serde(default)]
    pub backed_up: u32,
    /// Of `backed_up`: read back from the server and found whole (all of them, or it failed).
    #[serde(default)]
    pub verified: u32,
    #[serde(default)]
    pub failed: u32,
    #[serde(default)]
    pub last_error: Option<String>,
    /// The newest backup that was verified.
    #[serde(default)]
    pub last_verified: Option<Verified>,
    /// Unix ms of the last time every chosen console was looked at (with nothing to do, too).
    #[serde(default)]
    pub last_check_at: u64,
    /// The last copies to the PS5 drive (`ServerSettings::console_drive`); None before any.
    #[serde(default)]
    pub console_copy: Option<crate::save_backup_console::CopyStatus>,
    /// The last decrypted copies made with the backups (`ServerSettings::decrypted_copy`); None
    /// before any.
    #[serde(default)]
    pub decrypted: Option<DecryptedStatus>,
}

/// When a console was last backed up in full, and last tried.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct HostRun {
    #[serde(default)]
    pub ok_ms: u64,
    #[serde(default)]
    pub tried_ms: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Persisted {
    #[serde(default)]
    status: ServerStatus,
    /// Console and save path → what the save was when it was last backed up to the server.
    #[serde(default)]
    done: Done,
    /// Console and save path → what the save was when it was last copied to the PS5 drive: kept
    /// apart from `done`, so a server that was away is tried again without the drive getting
    /// the same save twice, and a drive that was away gets it without the server.
    #[serde(default)]
    console_done: Done,
    #[serde(default)]
    hosts: BTreeMap<String, HostRun>,
    /// `TITLE|user` → when its save was last verified on the server (`local::stamp`, UTC): Save
    /// Data's "Backed up …" line, which read the backup folder alone and so said "Not backed up yet"
    /// of saves that only go to the server.
    #[serde(default)]
    latest: BTreeMap<String, String>,
    /// `latest` holds what was on the server before it was kept too ([`read_latest`]): a save that
    /// has not changed since is never backed up again, so it would stay "Not backed up yet".
    #[serde(default)]
    latest_read: bool,
}

/// Keeps the newest stamp of each game and user (stamps sort in time order).
fn note_latest(latest: &mut BTreeMap<String, String>, title_id: &str, user_id: u32, stamp: String) {
    let e = latest
        .entry(format!("{}|{user_id}", title_id.to_ascii_uppercase()))
        .or_default();
    if stamp > *e {
        *e = stamp;
    }
}

/// The newest backup of each game and user on the server, as the backup folder's list gives it
/// (`save_backup::latest_made_on`): none while no server is set.
pub fn latest_on_server() -> Vec<(String, u32, String)> {
    let g = lock();
    if g.settings.target.trim().is_empty() {
        return Vec::new();
    }
    latest_list(&g.state.latest)
}

fn latest_list(latest: &BTreeMap<String, String>) -> Vec<(String, u32, String)> {
    latest
        .iter()
        .filter_map(|(k, stamp)| {
            let (title, user) = k.split_once('|')?;
            Some((title.to_string(), user.parse().ok()?, stamp.clone()))
        })
        .collect()
}

// ── when to back up (pure, tested) ──────────────────────────────────────

/// Whether an interval pass of a console is due: never backed up, or `every` ms (at least a
/// minute) since the last full one, and not tried in the last `RETRY_MS` or `every`, the shorter
/// (a server or console that keeps failing is not hammered every minute).
pub fn host_due(run: &HostRun, now_ms: u64, every: u64) -> bool {
    let every = every.max(60_000);
    let interval_up = run.ok_ms == 0 || waited(run.ok_ms, now_ms, every);
    let retry_up = run.tried_ms == 0 || waited(run.tried_ms, now_ms, RETRY_MS.min(every));
    interval_up && retry_up
}

/// The titles closed between two looks at a console: running in `before`, gone in `now`. No
/// earlier look (the engine just started, or the console did not answer) closes nothing.
pub fn closed_titles(before: Option<&BTreeSet<String>>, now: &BTreeSet<String>) -> Vec<String> {
    before
        .map(|b| b.difference(now).cloned().collect())
        .unwrap_or_default()
}

/// Whether a console's closed games that failed to back up are tried again now: not within
/// `RETRY_MS` of the last failed try. Each try copies the save off the console before it reaches
/// the server, so a server that is off for the night must not have the console read every minute.
pub fn pending_due(tried_ms: Option<u64>, now_ms: u64) -> bool {
    tried_ms.is_none_or(|t| waited(t, now_ms, RETRY_MS))
}

/// Which saves a pass backs up.
pub struct Pick<'a> {
    /// Only these users; empty: all.
    pub users: &'a [u32],
    /// Never these users.
    pub users_skip: &'a [u32],
    /// Only this game (a game that was closed).
    pub title: Option<&'a str>,
    /// Leave a save written in the last few minutes for later (it may still be being written).
    pub settle: bool,
    /// Games running now: their saves are being written, so they wait.
    pub running: &'a BTreeSet<String>,
    /// With a PS5 drive chosen, what is on it already: a save changed since its last copy there
    /// is due as well, though the server has it (#885).
    pub drive_done: Option<&'a Done>,
}

/// The saves of `host` that need a backup on the server: a game's, changed since its last one
/// there, of a chosen user, and (see [`Pick`]) not still being written. An emulator's save (the
/// Switch emulator's, a PlayStation or PlayStation 2 emulator's cards or states) belongs to none of
/// the console's users, and goes with the emulator: it is due when the emulator was closed, and
/// waits while it runs.
pub fn due_saves<'a>(
    host: &str,
    saves: &'a [SaveEntry],
    done: &Done,
    now_secs: i64,
    pick: &Pick,
) -> Vec<&'a SaveEntry> {
    saves
        .iter()
        .filter(|e| {
            let apps = emulator_saves::titles_of(emulator_saves::app_of(e));
            emulator_saves::backs_up(e)
                && e.mtime > 0
                && (changed_since(host, e, done)
                    || pick.drive_done.is_some_and(|d| changed_since(host, e, d)))
                && (emulator_saves::is_emulator_save(e)
                    || ((pick.users.is_empty() || pick.users.contains(&(e.user_id as u32)))
                        && !pick.users_skip.contains(&(e.user_id as u32))))
                && pick
                    .title
                    .is_none_or(|t| apps.iter().any(|a| a.eq_ignore_ascii_case(t)))
                && !apps
                    .iter()
                    .any(|a| pick.running.contains(&a.to_ascii_uppercase()))
                && (!pick.settle || local::settled(now_secs, e.mtime))
        })
        .collect()
}

// ── settings and state ──────────────────────────────────────────────────

const SETTINGS_FILE: &str = "save-backup-server.json";
const STATE_FILE: &str = "save-backup-server-state.json";
/// The games closed and not backed up yet, kept across a restart.
const PENDING_FILE: &str = "save-backup-server-pending.json";
/// No more consoles and games than this are kept in [`PENDING_FILE`].
const PENDING_HOSTS: usize = 64;
const PENDING_TITLES: usize = 512;

/// Console → the games closed there and not backed up yet.
type Pending = BTreeMap<String, BTreeSet<String>>;

/// What of the list is kept on disk: no console without a game, and no more than the bounds.
fn pending_to_keep(pending: &Pending) -> Pending {
    pending
        .iter()
        .filter(|(_, titles)| !titles.is_empty())
        .take(PENDING_HOSTS)
        .map(|(host, titles)| {
            (
                host.clone(),
                titles.iter().take(PENDING_TITLES).cloned().collect(),
            )
        })
        .collect()
}

/// The list an earlier engine left in `path` (none: nothing is kept, as in tests).
fn load_pending(path: Option<&Path>) -> Pending {
    path.map(|p| pending_to_keep(&local::load_from::<Pending>(p)))
        .unwrap_or_default()
}

/// Writes the list to `path` (through a temporary file) when it is not what `saved` says is
/// there already: the list is looked at every minute and changes a few times a day.
fn save_pending(path: Option<&Path>, pending: &Pending, saved: &mut Pending) {
    let keep = pending_to_keep(pending);
    if keep == *saved {
        return;
    }
    let Some(path) = path else {
        return;
    };
    match local::save_to(path, &keep) {
        Ok(()) => *saved = keep,
        Err(e) => crate::log_warn!("save backup to server: {e}"),
    }
}

/// Keeps the list of games still to back up for the next engine, if it changed.
fn persist_pending(g: &mut Shared) {
    let path = local::state_file(PENDING_FILE);
    save_pending(path.as_deref(), &g.pending, &mut g.pending_saved);
}

struct Shared {
    settings: ServerSettings,
    state: Persisted,
    /// The titles seen running on each console at the last look.
    seen: BTreeMap<String, BTreeSet<String>>,
    /// Games closed and not backed up yet (a busy console, a failed pass): console → titles.
    /// Kept in [`PENDING_FILE`] ([`persist_pending`]) and read back at start.
    pending: Pending,
    /// What [`PENDING_FILE`] holds now.
    pending_saved: Pending,
    /// When a console's pending games were last tried and one failed (Unix ms): console → time.
    pending_tried: BTreeMap<String, u64>,
    /// Games closed whose check has not ended yet, with the PS5 notice asked for (#1187):
    /// console → titles. One notice when the check ends, never again for that close.
    notice_due: BTreeMap<String, BTreeSet<String>>,
}

fn shared() -> &'static Mutex<Shared> {
    static S: OnceLock<Mutex<Shared>> = OnceLock::new();
    S.get_or_init(|| {
        // What an engine that stopped still had to back up: tried at the first look.
        let pending = load_pending(local::state_file(PENDING_FILE).as_deref());
        Mutex::new(Shared {
            settings: local::load(SETTINGS_FILE),
            state: local::load(STATE_FILE),
            seen: BTreeMap::new(),
            pending_saved: pending.clone(),
            pending,
            pending_tried: BTreeMap::new(),
            notice_due: BTreeMap::new(),
        })
    })
}

fn lock() -> std::sync::MutexGuard<'static, Shared> {
    shared().lock().unwrap_or_else(|e| e.into_inner())
}

pub fn settings() -> ServerSettings {
    lock().settings.clone()
}

/// A server is set: restores from it can run, and a save replaced by one is backed up there.
pub fn configured() -> bool {
    !settings().target.trim().is_empty()
}

fn persist(g: &Shared) {
    if let Err(e) = local::save(STATE_FILE, &g.state) {
        crate::log_warn!("save backup to server: {e}");
    }
}

/// The consoles a pass covers: the chosen ones, or every console the app knows. Not only those the
/// backups to this computer cover: with none chosen there, no console was looked at, and the
/// backup ended at once as if nothing had changed (#1437).
fn hosts_of(s: &ServerSettings) -> Vec<String> {
    if s.hosts.is_empty() {
        every_host(crate::consoles_api::saved_hosts(), local::settings().hosts)
    } else {
        s.hosts.clone()
    }
}

/// `listed`, and those of `backed_up_here` that are not in it.
fn every_host(mut listed: Vec<String>, backed_up_here: Vec<String>) -> Vec<String> {
    for h in backed_up_here {
        if !listed.contains(&h) {
            listed.push(h);
        }
    }
    listed
}

/// What "Back up now" answers when there is no console to look at.
const NO_CONSOLE: &str = "no PS5 to back up: add your PS5 in PS5Upload first";

// ── the server ──────────────────────────────────────────────────────────

/// The session for `target` and the folder inside it.
pub(crate) async fn open_target(target: &str) -> Result<(Arc<dyn RemoteFs>, String), String> {
    let rp = remote::path::parse(target.trim()).map_err(|e| e.to_string())?;
    let r = remote::pool::global().map_err(|e| e.to_string())?;
    let fs = r
        .pool
        .fs(&r.store, &rp.connection_id)
        .await
        .map_err(|e| e.to_string())?;
    Ok((fs, rp.path.trim_end_matches('/').to_string()))
}

/// Forget the pooled session for `target` (it may have broken), so the next use signs in again.
pub(crate) fn drop_session(target: &str) {
    if let (Ok(rp), Ok(r)) = (remote::path::parse(target.trim()), remote::pool::global()) {
        r.pool.invalidate(&rp.connection_id);
    }
}

fn rt() -> tokio::runtime::Handle {
    tokio::runtime::Handle::current()
}

fn quiet_progress() -> PutProgress {
    PutProgress {
        add: Box::new(|_| {}),
        cancel: Arc::new(std::sync::atomic::AtomicBool::new(false)),
    }
}

fn sha256_file(path: &Path) -> Result<(u64, String), String> {
    let mut f = std::fs::File::open(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut n = 0u64;
    loop {
        let got = f.read(&mut buf).map_err(|e| format!("read: {e}"))?;
        if got == 0 {
            break;
        }
        h.update(&buf[..got]);
        n += got as u64;
    }
    Ok((n, hex(&h.finalize())))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Unpacks every entry of the zip at `path` against its CRC (the zip reader checks it at the end
/// of each entry); the number of files in it.
pub fn check_zip(path: &Path) -> Result<u32, String> {
    let f = std::fs::File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| format!("not a readable zip: {e}"))?;
    let mut n = 0u32;
    for i in 0..z.len() {
        let mut e = z.by_index(i).map_err(|e| format!("zip entry {i}: {e}"))?;
        let name = e
            .name()
            .map(|n| n.to_string())
            .unwrap_or_else(|_| format!("entry {i}"));
        std::io::copy(&mut e, &mut std::io::sink())
            .map_err(|err| format!("{name} does not match its checksum: {err}"))?;
        if !e.is_dir() {
            n += 1;
        }
    }
    if z.is_empty() {
        return Err("the zip is empty".into());
    }
    Ok(n)
}

/// Copies the server file `path` to the local `dest`; its size and SHA-256.
pub async fn fetch_file(
    fs: &dyn RemoteFs,
    path: &str,
    dest: &Path,
) -> Result<(u64, String), String> {
    let f = fs.open(path).await.map_err(|e| e.to_string())?;
    let size = f.size();
    let mut out =
        std::fs::File::create(dest).map_err(|e| format!("write {}: {e}", dest.display()))?;
    let mut h = Sha256::new();
    let mut at = 0u64;
    while at < size {
        let want = READ_CHUNK.min(size - at);
        let bytes = f.read_at(at, want).await.map_err(|e| e.to_string())?;
        if bytes.is_empty() {
            return Err(format!("{path} ended early, at {at} of {size} bytes"));
        }
        h.update(&bytes);
        out.write_all(&bytes)
            .map_err(|e| format!("write {}: {e}", dest.display()))?;
        at += bytes.len() as u64;
    }
    Ok((at, hex(&h.finalize())))
}

/// Reads `path` back from the server into `scratch` and checks it is the zip that was sent:
/// the size the server lists, the bytes read (size and SHA-256), and every entry's CRC.
pub async fn verify_on_server(
    fs: &dyn RemoteFs,
    path: &str,
    size: u64,
    sha256: &str,
    scratch: &Path,
) -> Result<u32, String> {
    let listed = fs.stat(path).await.map_err(|e| e.to_string())?;
    if listed.size != size {
        return Err(format!(
            "the server lists {} bytes, {size} were sent",
            listed.size
        ));
    }
    let (got, sum) = fetch_file(fs, path, scratch).await?;
    if got != size {
        return Err(format!("{got} bytes read back, {size} were sent"));
    }
    if sum != sha256 {
        return Err("the copy read back differs from what was sent".into());
    }
    check_zip(scratch)
}

fn sidecar(path: &str) -> String {
    format!("{path}.sha256")
}

/// Every entry of the server folder `dir` (all pages): `(name, is_dir, size)`; none when it is
/// not there.
async fn entries_in(fs: &dyn RemoteFs, dir: &str) -> Result<layout::Entries, String> {
    let mut out = Vec::new();
    let mut cursor = None;
    loop {
        let page = match fs.list(dir, cursor).await {
            Ok(p) => p,
            Err(remote::RemoteError::NotFound(_)) => return Ok(out),
            Err(e) => return Err(e.to_string()),
        };
        out.extend(
            page.entries
                .into_iter()
                .filter(|e| e.name != "." && e.name != ".." && !e.name.contains('/'))
                .map(|e| (e.name, e.is_dir, e.size)),
        );
        match page.next_cursor {
            Some(c) => cursor = Some(c),
            None => return Ok(out),
        }
    }
}

/// Runs `f` (which looks at folders of the server folder `root` through `save_layout`'s `list`)
/// with each folder it asks for listed from the server: a round lists what the round before asked
/// for, until it asks for nothing new (the layouts are a few folders deep).
async fn with_listings<T>(fs: &dyn RemoteFs, root: &str, f: impl Fn(&layout::List) -> T) -> T {
    let mut seen: BTreeMap<String, Result<layout::Entries, String>> = BTreeMap::new();
    for _ in 0..8 {
        let (out, missing) = {
            let missing = std::cell::RefCell::new(BTreeSet::new());
            let out = f(&|rel: &str| match seen.get(rel) {
                Some(r) => r.clone(),
                None => {
                    missing.borrow_mut().insert(rel.to_string());
                    Ok(Vec::new())
                }
            });
            (out, missing.into_inner())
        };
        if missing.is_empty() {
            return out;
        }
        drop(out);
        for rel in missing {
            let listed = entries_in(fs, &layout::join(root, &rel)).await;
            seen.insert(rel, listed);
        }
    }
    f(&|rel: &str| seen.get(rel).cloned().unwrap_or(Ok(Vec::new())))
}

/// The folder (relative to `root` on the server) a new `kind` file of `owner` goes in, arranged
/// `how`. Err when the server folder can't be read: a user folder made then could be a second one.
pub async fn remote_place(
    fs: &dyn RemoteFs,
    root: &str,
    how: Layout,
    kind: Kind,
    owner: &Owner,
) -> Result<String, String> {
    if how == Layout::ByUser {
        entries_in(fs, root).await?;
    }
    with_listings(fs, root, |list| layout::place(list, how, kind, owner)).await
}

/// Writes the local backup zip `zip` to `<folder>/<rel>/<name>` on the server (`rel`: the game's
/// folder, `remote_place`), verifies it (removed again if it does not check out), writes its
/// `.sha256`, then removes this save's oldest backups of the same kind beyond `keep`, counted in
/// both layouts. `scratch` is a local file for the read-back.
#[allow(clippy::too_many_arguments)]
pub async fn store_verified(
    fs: &dyn RemoteFs,
    zip: &Path,
    folder: &str,
    rel: &str,
    title_id: &str,
    user_id: u32,
    name: &str,
    keep: u32,
    scratch: &Path,
) -> Result<Verified, String> {
    store_verified_with(
        fs,
        zip,
        folder,
        rel,
        title_id,
        user_id,
        name,
        keep,
        scratch,
        &quiet_progress(),
        &|| {},
    )
    .await
}

/// [`store_verified`], the write reporting to `progress` (and stopping when it is cancelled), and
/// `checking` called once the copy is written, before it is read back.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn store_verified_with(
    fs: &dyn RemoteFs,
    zip: &Path,
    folder: &str,
    rel: &str,
    title_id: &str,
    user_id: u32,
    name: &str,
    keep: u32,
    scratch: &Path,
    progress: &PutProgress,
    checking: &dyn Fn(),
) -> Result<Verified, String> {
    if !plain(title_id) || !plain(name) || !name.ends_with(".zip") {
        return Err("unexpected backup name".into());
    }
    if rel.is_empty()
        || rel
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err("unexpected backup folder".into());
    }
    let (size, sum) = sha256_file(zip)?;
    // A zip that does not read back here would not on the server either.
    let entries = check_zip(zip).map_err(|e| format!("the backup made here: {e}"))?;
    let dir = layout::join(folder, rel);
    crate::download_relay::make_dirs(fs, &dir)
        .await
        .map_err(|e| format!("make {dir} on the server: {e}"))?;
    let target = format!("{dir}/{name}");
    crate::download_relay::place(fs, zip, &target, progress)
        .await
        .map_err(|e| format!("write {target}: {e}"))?;
    checking();
    match verify_on_server(fs, &target, size, &sum, scratch).await {
        Ok(n) if n == entries => {}
        Ok(n) => {
            let _ = fs.remove_file(&target).await;
            return Err(format!(
                "verification failed: {n} files read back, {entries} were sent"
            ));
        }
        Err(e) => {
            let _ = fs.remove_file(&target).await;
            return Err(format!("verification failed: {e}"));
        }
    }
    // The checksum beside it: a restore checks it again before the console is touched.
    // The backup is on the server and checked by now, so a checksum file that can't be made
    // (this computer's temporary folder is full) or sent is a warning, never a failed backup:
    // failing here sent the same backup again, up to three times, each a copy beside this one.
    let sum_file = scratch.with_extension("sha256");
    let sent = match std::fs::write(&sum_file, format!("{sum}  {name}\n")) {
        Ok(()) => fs
            .put_file(&sidecar(&target), &sum_file, &quiet_progress())
            .await
            .map_err(|e| e.to_string()),
        Err(e) => Err(e.to_string()),
    };
    if let Err(e) = sent {
        crate::log_warn!("save backup to server: no checksum file for {target}: {e}");
    }
    let _ = std::fs::remove_file(&sum_file);
    // And what it is, to read there; the zip's comment says the same.
    let about_file = scratch.with_extension("about.json");
    if let (Some(text), Some(at)) = (
        crate::save_about::text_of(zip),
        crate::save_about::file_of(&target),
    ) {
        let sent = match std::fs::write(&about_file, text) {
            Ok(()) => fs
                .put_file(&at, &about_file, &quiet_progress())
                .await
                .map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        if let Err(e) = sent {
            crate::log_warn!("save backup to server: {at} was not written: {e}");
        }
        let _ = std::fs::remove_file(&about_file);
    }
    // Older backups go only once the new one is there and checked, counted in both layouts.
    // The backup is made by now: a listing that fails prunes nothing there this time, and does
    // not fail the backup (it would be sent again at the next look, a second copy beside this).
    // Only the backups of the PS5 this one is from (its folder, `rel`, says which): another
    // console's in the same share are never counted or deleted.
    let files = with_listings(fs, folder, |list| layout::backup_files(list, title_id)).await;
    let (tag, console) = (backup_tag(name), layout::console_of_rel(rel));
    for old in layout::to_prune_unread(&files, title_id, user_id, tag, keep, console, name) {
        let p = layout::join(folder, &old.rel());
        if p == target {
            continue;
        }
        let _ = fs.remove_file(&p).await;
        let _ = fs.remove_file(&sidecar(&p)).await;
        if let Some(about) = crate::save_about::file_of(&p) {
            let _ = fs.remove_file(&about).await;
        }
    }
    local::note_shared_left(folder, &files, title_id, user_id, tag, console);
    Ok(Verified {
        title_id: title_id.to_string(),
        file: name.to_string(),
        size,
        sha256: sum,
        entries,
    })
}

/// The backups of `title_id` in `folder` on the server (by game and by user), newest first.
pub async fn list_on_server(
    fs: &dyn RemoteFs,
    folder: &str,
    title_id: &str,
) -> Result<Vec<BackupFile>, String> {
    if !plain(title_id) {
        return Ok(Vec::new());
    }
    // A server that can't be read says so, rather than listing nothing.
    entries_in(fs, folder).await?;
    let files = with_listings(fs, folder, |list| layout::backup_files(list, title_id)).await;
    let mut out: Vec<BackupFile> = files
        .into_iter()
        .filter_map(|f| {
            let (user_id, stamp) = parse_backup_name(title_id, &f.name)?;
            Some(BackupFile {
                tag: backup_tag(&f.name).map(String::from),
                made_on: f.console().map(String::from),
                file: f.name,
                title_id: title_id.to_string(),
                user_id,
                stamp,
                size: f.size,
            })
        })
        .collect();
    out.sort_by(|a, b| b.stamp.cmp(&a.stamp));
    Ok(out)
}

/// Copies the backup `file` of `title_id` off the server into `dest`, checked against its
/// `.sha256` (when it has one) and its zip CRCs.
pub async fn fetch_backup(
    fs: &dyn RemoteFs,
    folder: &str,
    title_id: &str,
    file: &str,
    dest: &Path,
) -> Result<(), String> {
    if !plain(title_id) || !plain(file) || !file.ends_with(".zip") {
        return Err("unexpected backup name".into());
    }
    // Where it is, in either layout (by game when it can't be found: the error names it).
    let path = with_listings(fs, folder, |list| layout::find(list, title_id, file))
        .await
        .map(|f| layout::join(folder, &f.rel()))
        .unwrap_or_else(|| format!("{folder}/{title_id}/{file}"));
    let (_, sum) = fetch_file(fs, &path, dest).await?;
    let sum_path = dest.with_extension("sha256");
    if fetch_file(fs, &sidecar(&path), &sum_path).await.is_ok() {
        let want = std::fs::read_to_string(&sum_path).unwrap_or_default();
        let _ = std::fs::remove_file(&sum_path);
        let want = want.split_whitespace().next().unwrap_or_default();
        // A checksum file cut short (the connection dropped while it was written: it is empty,
        // or part of a sum) says nothing about the backup, as if it were not there; the zip's
        // own check below still runs. Only a whole sum that differs is a changed backup.
        let whole = want.len() == 64 && want.bytes().all(|b| b.is_ascii_hexdigit());
        if whole && !want.eq_ignore_ascii_case(&sum) {
            return Err(format!(
                "{file} on the server does not match the checksum written with it: it was changed or damaged"
            ));
        }
    }
    check_zip(dest)
        .map(|_| ())
        .map_err(|e| format!("{file} on the server is damaged: {e}"))
}

// ── backing up ──────────────────────────────────────────────────────────

/// The name of a backup of `entry` made now: `<title>_user<8 hex>_<stamp>[_<tag>].zip`.
fn backup_name(entry: &SaveEntry, tag: Option<&str>) -> String {
    let st = match tag {
        Some(t) => format!("{}_{t}", stamp(now_ms())),
        None => stamp(now_ms()),
    };
    format!(
        "{}{st}.zip",
        auto_backup_stem(&entry.title_id, entry.user_id as u32)
    )
}

/// The backup zip `zip` of `owner`'s save, written to the server as `name` (where the server
/// folder's layout puts it) and verified. `scratch` is a file to read it back into.
fn store_zip(
    s: &ServerSettings,
    owner: &Owner,
    name: &str,
    zip: &Path,
    scratch: &Path,
) -> Result<Verified, String> {
    // A connection that drops is tried again, as in a run (`save_backup_pass::Ctx::send_to`).
    pass::with_retries(&pass::asked_pauses(), name, || {
        let result = rt().block_on(async {
            let (fs, folder) = open_target(&s.target).await?;
            let rel = remote_place(fs.as_ref(), &folder, s.layout, Kind::Encrypted, owner).await?;
            store_verified(
                fs.as_ref(),
                zip,
                &folder,
                &rel,
                &owner.title_id,
                owner.user,
                name,
                s.keep,
                scratch,
            )
            .await
        });
        if result.is_err() {
            drop_session(&s.target);
        }
        result
    })
}

/// Called by a change to a save with no local backup folder: the zip just made of the save there
/// now goes to the server, so it outlives the change.
pub fn keep_on_server(host: &str, entry: &SaveEntry, zip: &Path, tag: &str) -> Result<(), String> {
    store_named(host, entry, zip, &backup_name(entry, Some(tag)))
}

/// The backup `zip` of `entry`, just made under its own name because the person asked for one and
/// chose no backup folder, on the server, and noted as that save's newest.
pub(crate) fn store_asked(host: &str, entry: &SaveEntry, zip: &Path) -> Result<(), String> {
    let name = zip
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    store_named(host, entry, zip, &name)?;
    let mut g = lock();
    note_latest(
        &mut g.state.latest,
        &entry.title_id,
        entry.user_id as u32,
        stamp(now_ms()),
    );
    persist(&g);
    Ok(())
}

fn store_named(host: &str, entry: &SaveEntry, zip: &Path, name: &str) -> Result<(), String> {
    let s = settings();
    let owner = local::owner_of(host, entry, s.arrange());
    if owner.console.is_none() {
        local::note_made(host, name);
    }
    let tmp = make_temp_dir(&entry.title_id)?;
    let result = store_zip(&s, &owner, name, zip, &tmp.join("readback.zip"));
    let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    result.map(|_| ())
}

/// A decrypted copy of the PS5 save `entry` on `host` in the user's Decrypted folder on the
/// server (#886); `with`: the openable copy of that backup, laid out as the backups are, this many
/// kept. Else one the person asked for. Read back and checked like a backup. The file's path on
/// the server.
pub(crate) fn export_decrypted(
    host: &str,
    entry: &SaveEntry,
    with: Option<(&str, u32)>,
) -> Result<String, String> {
    let s = settings();
    if s.target.trim().is_empty() {
        return Err(
            "Choose a server folder for the backups first (Saves › Backups to a network share)."
                .into(),
        );
    }
    let shared = crate::save_copy::share_file(&crate::save_copy::Live::new(host), &entry.path)?;
    let arrange = Arrange {
        layout: with.map_or(Layout::ByUser, |_| s.layout),
        game_names: s.game_names,
    };
    let mut owner = local::owner_of(host, entry, arrange);
    if with.is_none() {
        // A file the person asked for is never deleted by the app: it goes where it always did.
        owner.console = None;
    }
    let name = local::decrypted_name(with.map(|(b, _)| b), &shared.name)?;
    let scratch = shared.zip.with_file_name("readback.zip");
    let result = rt().block_on(async {
        let (fs, folder) = open_target(&s.target).await?;
        let fs = fs.as_ref();
        let rel = remote_place(fs, &folder, arrange.layout, Kind::Decrypted, &owner).await?;
        let dir = layout::join(&folder, &rel);
        crate::download_relay::make_dirs(fs, &dir)
            .await
            .map_err(|e| format!("make {dir} on the server: {e}"))?;
        let target = format!("{dir}/{name}");
        crate::download_relay::place(fs, &shared.zip, &target, &quiet_progress())
            .await
            .map_err(|e| format!("write {target}: {e}"))?;
        let (size, sum) = sha256_file(&shared.zip)?;
        if let Err(e) = verify_on_server(fs, &target, size, &sum, &scratch).await {
            let _ = fs.remove_file(&target).await;
            return Err(format!("verification failed: {e}"));
        }
        if let Some((_, keep)) = with {
            let files = with_listings(fs, &folder, |list| {
                layout::decrypted_files(list, &entry.title_id)
            })
            .await;
            let tag = Some(layout::DECRYPTED_TAG);
            let console = owner.console.as_deref();
            for old in layout::to_prune_unread(
                &files,
                &entry.title_id,
                owner.user,
                tag,
                keep,
                console,
                &name,
            ) {
                let p = layout::join(&folder, &old.rel());
                if p != target {
                    let _ = fs.remove_file(&p).await;
                }
            }
        }
        Ok(target)
    });
    if result.is_err() {
        drop_session(&s.target);
    }
    result
}

/// The titles running on `host`, upper-case; Err when the console does not answer.
pub(crate) fn running_titles(host: &str) -> Result<BTreeSet<String>, String> {
    let list = ps5upload_core::process_mgr::process_list(host).map_err(|e| format!("{e:#}"))?;
    Ok(list
        .processes
        .iter()
        .filter(|p| p.kind == "app" && crate::looks_like_title_id(&p.title_id))
        .map(|p| p.title_id.to_ascii_uppercase())
        .collect())
}

/// Holds a pass running and clears that however the pass ends: a panic used to leave it set, and
/// every later tick then returned at once, with no backup and no error until a restart.
struct PassRunning;

impl Drop for PassRunning {
    fn drop(&mut self) {
        let mut g = lock();
        g.state.status.running = false;
        if std::thread::panicking() {
            g.state.status.last_error = Some("the backup pass stopped unexpectedly".to_string());
        }
    }
}

/// Marks a pass running; `None` when one already is.
fn begin() -> Option<PassRunning> {
    let mut g = lock();
    if g.state.status.running {
        return None;
    }
    g.state.status.running = true;
    Some(PassRunning)
}

/// The share's and its PS5 drive copies' records of what each holds, kept with the status.
struct Kept;

impl Records for Kept {
    fn done(&self, place: Place) -> Done {
        let g = lock();
        match place {
            Place::Share => g.state.done.clone(),
            Place::Drive => g.state.console_done.clone(),
            Place::Local => Done::new(),
        }
    }

    fn mark(&self, place: Place, key: &str, seen: local::Seen) {
        let mut g = lock();
        match place {
            Place::Share => g.state.done.insert(key.to_string(), seen),
            Place::Drive => g.state.console_done.insert(key.to_string(), seen),
            Place::Local => return,
        };
        persist(&g);
    }
}

/// The newest backup of each game and user in `folder` on the server. Err when it can't be read.
async fn latest_in(
    fs: &dyn RemoteFs,
    folder: &str,
) -> Result<BTreeMap<(String, u32), String>, String> {
    entries_in(fs, folder).await?;
    Ok(with_listings(fs, folder, |list| {
        let mut best = BTreeMap::new();
        local::latest_from(list, &mut best);
        best
    })
    .await)
}

/// Reads once, with the first pass, what a server already held ([`Persisted::latest_read`]). A
/// server that does not answer is read with the next pass.
fn read_latest(target: &str) {
    if lock().state.latest_read {
        return;
    }
    let read = rt().block_on(async {
        let (fs, folder) = open_target(target).await?;
        latest_in(fs.as_ref(), &folder).await
    });
    match read {
        Ok(found) => {
            let mut g = lock();
            if g.settings.target != target {
                return;
            }
            crate::log_info!(
                "save backup to server: {} saves had a backup there already",
                found.len()
            );
            for ((title, user), stamp) in found {
                note_latest(&mut g.state.latest, &title, user, stamp);
            }
            g.state.latest_read = true;
            persist(&g);
        }
        Err(e) => crate::log_warn!("save backup to server: the backups there were not read: {e}"),
    }
}

/// A pass with the live consoles and server into `run` (see `save_backup_pass::share_pass`);
/// with the decrypted copies made beside the backups.
fn live_pass(s: &ServerSettings, run: RunRef<'_>, work: Work) -> (ShareOut, DecryptedStatus) {
    let target = s.target.clone();
    read_latest(&target);
    let decrypted = std::cell::RefCell::new(DecryptedStatus::default());
    let open = || rt().block_on(open_target(&target));
    let forget = || drop_session(&target);
    // The server may be changed part-way through a long pass.
    let keep_going = || settings().target == target;
    let after_share = |host: &str, entry: &SaveEntry, file: &str| {
        {
            let mut g = lock();
            note_latest(
                &mut g.state.latest,
                &entry.title_id,
                entry.user_id as u32,
                local::stamp(local::now_ms()),
            );
            persist(&g);
        }
        // A decrypted copy beside it, when asked for: never a reason the backup failed. None
        // with a helper that writes a read save back: every backup would rewrite the save.
        if local::wants_decrypted(s.decrypted_copy, s.arrange(), entry) {
            let r = crate::save_openable::with_reading_helper(
                || local::helper_reads_only(host),
                || export_decrypted(host, entry, Some((file, s.keep))),
            );
            if let Err(e) = &r {
                crate::log_warn!(
                    "save backup to server: decrypted copy of {} on {host}: {e}",
                    entry.title_id
                );
            }
            decrypted.borrow_mut().record(&r);
        }
    };
    let retry = Retry::live();
    let p = SharePass {
        s,
        console: &pass::Live,
        records: &Kept,
        retry: &retry,
        rt: rt(),
        open: &open,
        forget: &forget,
        keep_going: &keep_going,
        after_share: &after_share,
    };
    let out = share_pass(&p, run, work);
    (out, decrypted.into_inner())
}

/// Ends a pass: the status the Saves screen shows (also to an app that does not read the runs).
fn finish(trigger: &str, out: &ShareOut, decrypted: DecryptedStatus) {
    let mut g = lock();
    let st = &mut g.state.status;
    st.running = false;
    if let Some(c) = out.copies.clone() {
        st.console_copy = Some(c);
    }
    if decrypted.at > 0 {
        st.decrypted = Some(decrypted);
    }
    let now = now_ms();
    if !out.answered.is_empty() {
        st.last_check_at = now;
    }
    let sum = &out.summary;
    let share = sum.places.get(&Place::Share).cloned().unwrap_or_default();
    // Not on the share: failed there, or never got there (not read off the console, or left
    // when the run stopped). An app that reads only this counts them all as failed.
    let failed = share.failed + share.left;
    if share.verified > 0 || failed > 0 || sum.read_failed > 0 {
        st.last_at = now;
        st.last_trigger = trigger.to_string();
        st.backed_up = share.verified;
        st.verified = share.verified;
        st.failed = failed.max(sum.read_failed);
        st.last_error = sum
            .first_error
            .clone()
            .or(share.first_error)
            .or_else(|| sum.reason.clone());
        if out.last_verified.is_some() {
            st.last_verified = out.last_verified.clone();
        }
    }
    persist(&g);
}

/// After a run in after-close mode: the games whose saves are not on the share yet are tried
/// again at a later tick (`RETRY_MS`), not only when that game is closed again (#896).
fn keep_missing(s: &ServerSettings, out: &ShareOut, now: u64) {
    if s.mode != Mode::AfterClose {
        return;
    }
    let mut g = lock();
    for (host, titles) in &out.missing {
        g.pending
            .entry(host.clone())
            .or_default()
            .extend(titles.iter().cloned());
        g.pending_tried.insert(host.clone(), now);
    }
    persist_pending(&mut g);
}

// ── the notice on the PS5 after a game is closed (#1187) ─────────────────

/// How the check that followed a game's close ended on a console.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CheckEnd {
    /// A new or changed save was backed up and read back whole.
    Saved,
    /// Nothing had changed.
    NoChanges,
    /// The console could not be looked at, or a save did not get where it goes.
    Failed,
}

/// How the pass `out` ended for `host`.
pub(crate) fn check_end(out: &ShareOut, host: &str) -> CheckEnd {
    let count = out.saves.get(host).copied().unwrap_or_default();
    if !out.answered.contains(host) || out.missing.contains_key(host) || count.failed > 0 {
        CheckEnd::Failed
    } else if count.verified > 0 {
        CheckEnd::Saved
    } else {
        CheckEnd::NoChanges
    }
}

/// The notice's words, with the game's name when it is known.
pub(crate) fn notice_text(end: CheckEnd, game: Option<&str>) -> String {
    let game = game.map(str::trim).filter(|g| !g.is_empty());
    match (end, game) {
        (CheckEnd::Saved, None) => "Save backed up and verified.".to_string(),
        (CheckEnd::Saved, Some(g)) => format!("{g}: save backed up and verified."),
        (CheckEnd::NoChanges, None) => "Backup check complete. No new changes.".to_string(),
        (CheckEnd::NoChanges, Some(g)) => format!("{g}: backup check complete. No new changes."),
        (CheckEnd::Failed, None) => "Save backup failed. Check PS5Upload.".to_string(),
        (CheckEnd::Failed, Some(g)) => format!("{g}: save backup failed. Check PS5Upload."),
    }
}

/// The notices owed after a pass: one per console the pass looked at (`work`) that has a game
/// closed with its notice still due (`due`), with that game when it is the only one. None when
/// the notice is not chosen, or the pass is not one that follows a game's close.
pub(crate) fn closed_notices(
    s: &ServerSettings,
    due: &BTreeMap<String, BTreeSet<String>>,
    work: &[(String, Option<String>)],
    out: &ShareOut,
) -> Vec<(String, Option<String>, CheckEnd)> {
    if !s.close_notice || s.mode != Mode::AfterClose {
        return Vec::new();
    }
    let hosts: BTreeSet<&String> = work.iter().map(|(h, _)| h).collect();
    hosts
        .into_iter()
        .filter_map(|host| {
            let titles = due.get(host).filter(|t| !t.is_empty())?;
            let one = (titles.len() == 1)
                .then(|| titles.iter().next().cloned())
                .flatten();
            Some((host.clone(), one, check_end(out, host)))
        })
        .collect()
}

/// Puts the notices on the consoles' screens. Best effort: a notice that does not go is logged,
/// never a reason the backup failed.
fn send_closed_notices(notices: Vec<(String, Option<String>, CheckEnd)>) {
    for (host, title, end) in notices {
        let name = title.as_deref().and_then(|t| crate::title_name(&host, t));
        let req = ps5upload_core::app_lifecycle::ToastRequest {
            title: notice_text(end, name.as_deref()),
            subtitle: String::new(),
            icon: String::new(),
            action_url: String::new(),
        };
        if let Err(e) = ps5upload_core::app_lifecycle::toast_send(&host, &req) {
            crate::log_info!("save backup to server: the notice on {host} did not go: {e:#}");
        }
    }
}

/// One look: the running games (after-close mode) and any pass that is due.
pub fn tick() {
    let s = settings();
    if s.mode == Mode::Off || s.target.trim().is_empty() {
        return;
    }
    let Some(_running) = begin() else {
        return;
    };
    let now = now_ms();
    let mut checked = false;
    // Console → the games to back up there (None: every changed save).
    let mut work: Vec<(String, Option<String>)> = Vec::new();
    for host in hosts_of(&s) {
        match s.mode {
            Mode::Off => {}
            Mode::AfterClose => {
                let Ok(titles) = running_titles(&host) else {
                    continue;
                };
                {
                    let mut g = lock();
                    let closed = closed_titles(g.seen.get(&host), &titles);
                    if !closed.is_empty() {
                        crate::log_info!(
                            "save backup to server: {} closed on {host}",
                            closed.join(", ")
                        );
                    }
                    // A game just closed is tried at once, whatever failed before.
                    if !closed.is_empty() {
                        g.pending_tried.remove(&host);
                    }
                    let any_closed = !closed.is_empty();
                    if s.close_notice && any_closed {
                        g.notice_due
                            .entry(host.clone())
                            .or_default()
                            .extend(closed.iter().cloned());
                    }
                    g.pending.entry(host.clone()).or_default().extend(closed);
                    g.seen.insert(host.clone(), titles);
                    if any_closed {
                        // On disk before the backup is tried: a restart now still runs it.
                        persist_pending(&mut g);
                    }
                }
                if local::console_busy(&host) {
                    continue;
                }
                let (pending, tried): (Vec<String>, Option<u64>) = {
                    let g = lock();
                    (
                        g.pending
                            .get(&host)
                            .map(|p| p.iter().cloned().collect())
                            .unwrap_or_default(),
                        g.pending_tried.get(&host).copied(),
                    )
                };
                checked = true;
                if pending.is_empty() || !pending_due(tried, now) {
                    continue;
                }
                work.extend(pending.into_iter().map(|t| (host.clone(), Some(t))));
            }
            Mode::Interval => {
                let run = lock().state.hosts.get(&host).copied().unwrap_or_default();
                if !host_due(&run, now, s.every_ms()) || local::console_busy(&host) {
                    continue;
                }
                work.push((host.clone(), None));
            }
        }
    }
    // A game that closed because its PS5 goes to rest: its backup waits until the PS5 is back.
    let mut asleep: BTreeMap<String, bool> = BTreeMap::new();
    work.retain(|(host, _)| {
        !*asleep
            .entry(host.clone())
            .or_insert_with(|| crate::falls_asleep::resting(host))
    });
    if work.is_empty() {
        if checked {
            lock().state.status.last_check_at = now;
        }
        return;
    }
    let trigger = if s.mode == Mode::AfterClose {
        "closed"
    } else {
        "interval"
    };
    let journal = runs::global();
    let Ok(run) = journal.begin(Which::Share, trigger) else {
        return;
    };
    let settle = s.mode == Mode::Interval;
    let (out, decrypted) = live_pass(&s, run, Work::Hosts(&work, settle));
    if out.summary.total == 0 {
        // Nothing had changed: no run to show for it.
        journal.discard(Which::Share);
    }
    let notices = {
        let mut g = lock();
        for (host, title) in &work {
            let missing = out.missing.get(host);
            match (s.mode, title) {
                (Mode::AfterClose, Some(t)) => {
                    let failed = missing.is_some_and(|m| m.contains(&t.to_ascii_uppercase()))
                        || !out.answered.contains(host);
                    if failed {
                        g.pending_tried.insert(host.clone(), now);
                    } else if let Some(p) = g.pending.get_mut(host) {
                        p.remove(t);
                    }
                }
                (Mode::Interval, _) => {
                    let r = g.state.hosts.entry(host.clone()).or_default();
                    if out.answered.contains(host) {
                        r.tried_ms = now;
                        if missing.is_none() {
                            r.ok_ms = now;
                        }
                    }
                }
                _ => {}
            }
        }
        if s.mode == Mode::AfterClose {
            // A console whose games all went is not held back by an old failure.
            let cleared: Vec<String> = g
                .pending
                .iter()
                .filter(|(_, t)| t.is_empty())
                .map(|(h, _)| h.clone())
                .collect();
            for h in cleared {
                g.pending_tried.remove(&h);
            }
            persist_pending(&mut g);
        }
        persist(&g);
        // One notice per close: the check ended (whichever way), so its notice is not due again.
        let n = closed_notices(&s, &g.notice_due, &work, &out);
        for (host, _) in &work {
            g.notice_due.remove(host);
        }
        n
    };
    finish(trigger, &out, decrypted);
    send_closed_notices(notices);
}

/// "Back up now": every chosen console's changed saves, whatever the mode.
pub fn run_now() -> Result<(), String> {
    run_with("manual", None)
}

/// Continue the last run (`ids` None: what it left) or Retry some of its saves (`ids`).
pub fn run_again(ids: Option<BTreeSet<String>>) -> Result<(), String> {
    let trigger = if ids.is_some() { "retry" } else { "continue" };
    run_with(trigger, ids.as_ref())
}

fn run_with(trigger: &str, ids: Option<&BTreeSet<String>>) -> Result<(), String> {
    let s = settings();
    if s.target.trim().is_empty() {
        return Err("choose a server folder for the backups first".into());
    }
    let journal = runs::global();
    let last = journal.last(Which::Share);
    if trigger != "manual" && last.is_none() {
        return Err("there is no earlier backup to continue".into());
    }
    let hosts: Vec<(String, Option<String>)> =
        hosts_of(&s).into_iter().map(|h| (h, None)).collect();
    if hosts.is_empty() && trigger == "manual" {
        return Err(NO_CONSOLE.into());
    }
    let Some(_running) = begin() else {
        return Ok(());
    };
    let run = journal.begin(Which::Share, trigger)?;
    let work = match (&last, trigger) {
        (Some(l), "continue" | "retry") => Work::Carry(l, ids),
        _ => Work::Hosts(&hosts, false),
    };
    let (out, decrypted) = live_pass(&s, run, work);
    keep_missing(&s, &out, now_ms());
    // "After a game is closed" sees the close itself.
    if s.mode != Mode::AfterClose {
        for w in after_close(&out) {
            if let Err(e) = crate::save_backup_later::add(w) {
                crate::log_warn!("save backup to server: {e}");
            }
        }
    }
    finish(trigger, &out, decrypted);
    Ok(())
}

/// The games that ran during a pass: their changed saves go to the server once they are closed.
fn after_close(out: &ShareOut) -> Vec<crate::save_backup_later::Waiting> {
    let of = |host: &String, title: &String| crate::save_backup_later::Waiting {
        host: host.clone(),
        title_id: title.clone(),
        apps: vec![title.clone()],
        share: true,
        ..Default::default()
    };
    out.waiting
        .iter()
        .flat_map(|(h, titles)| titles.iter().map(move |t| of(h, t)))
        .collect()
}

/// Backs up the changed saves of `title` on `host`, closed since a "Back up now" left them out.
pub(crate) fn run_closed(host: &str, title: &str) -> Ended {
    let s = settings();
    if s.target.trim().is_empty() {
        return Ended::Done;
    }
    let Some(_running) = begin() else {
        return Ended::Wait;
    };
    let journal = runs::global();
    let Ok(run) = journal.begin(Which::Share, "closed") else {
        return Ended::Wait;
    };
    let work = [(host.to_string(), Some(title.to_string()))];
    let (out, decrypted) = live_pass(&s, run, Work::Hosts(&work, false));
    if out.summary.total == 0 {
        journal.discard(Which::Share);
    }
    finish("closed", &out, decrypted);
    closed_end(&out, host)
}

/// How [`run_closed`] went, for the list of saves that wait.
fn closed_end(out: &ShareOut, host: &str) -> Ended {
    if out.waiting.contains_key(host) {
        return Ended::Wait;
    }
    if out.answered.contains(host) && !out.missing.contains_key(host) {
        return Ended::Done;
    }
    let sum = &out.summary;
    let why = sum.first_error.clone().or_else(|| sum.reason.clone());
    Ended::Failed(why.unwrap_or_else(|| "the PS5 did not answer".into()))
}

pub fn spawn() {
    crate::ava1_api::spawn_periodic(TICK, tick);
    crate::ava1_api::spawn_periodic(TICK, crate::save_backup_later::tick);
}

// ── restore ─────────────────────────────────────────────────────────────

fn restore(
    host: &str,
    title_id: &str,
    file: &str,
    save_path: &str,
    user_id: u32,
) -> Result<(), String> {
    let s = settings();
    if s.target.trim().is_empty() {
        return Err("no server is set for save backups".into());
    }
    let tmp = make_temp_dir(title_id)?;
    let tmp_s = tmp.to_string_lossy().into_owned();
    let result = (|| {
        let zip: PathBuf = tmp.join("restore.zip");
        rt().block_on(async {
            let (fs, folder) = open_target(&s.target).await?;
            fetch_backup(fs.as_ref(), &folder, title_id, file, &zip).await
        })?;
        // The zip is `restore.zip` here: its name on the server says whose it is.
        let owner = parse_backup_name(title_id, file).map(|(user, _)| user);
        let get = || fetch_openable(title_id, file, &tmp.join("openable.zip"));
        local::restore_file(
            host,
            title_id,
            &zip,
            save_path,
            user_id,
            owner,
            None,
            Some(&get),
        )
    })();
    let _ = cleanup_temp_dir(&tmp_s);
    if result.is_ok() {
        crate::log_info!("save backup to server: {file} restored on {host} ({save_path})");
        mark_restored(host, save_path);
    }
    result
}

/// A save just put back from the server is already on it: the next pass need not store the same
/// content again. Best effort.
fn mark_restored(host: &str, save_path: &str) {
    let Ok(list) = local::list_saves(host) else {
        return;
    };
    let Some(entry) = list.iter().find(|e| e.path == save_path) else {
        return;
    };
    let mut g = lock();
    g.state
        .done
        .insert(done_key(host, save_path), local::Seen::of(entry));
    persist(&g);
}

/// Runs `f` with the chosen server folder's listings; Err when it can't be read.
pub(crate) fn look<T>(f: impl Fn(&layout::List) -> T) -> Result<T, String> {
    let s = settings();
    rt().block_on(async {
        let (fs, folder) = open_target(&s.target).await?;
        entries_in(fs.as_ref(), &folder).await?;
        Ok(with_listings(fs.as_ref(), &folder, f).await)
    })
}

/// What the small file at `rel` in the chosen server folder holds (a backup's `.about.json`), as
/// text: its first 64 KiB.
pub(crate) fn read_text(rel: &str) -> Result<String, String> {
    let s = settings();
    rt().block_on(async {
        let (fs, folder) = open_target(&s.target).await?;
        let f = fs
            .open(&layout::join(&folder, rel))
            .await
            .map_err(|e| e.to_string())?;
        let bytes = f
            .read_at(0, f.size().min(64 * 1024))
            .await
            .map_err(|e| e.to_string())?;
        String::from_utf8(bytes).map_err(|e| e.to_string())
    })
}

/// Copies the backup `file` of `title_id` off the server into the local file `dest` (restoring
/// one to another user, `save_copy`).
pub(crate) fn fetch_to(title_id: &str, file: &str, dest: &Path) -> Result<(), String> {
    let s = settings();
    if s.target.trim().is_empty() {
        return Err("no server is set for save backups".into());
    }
    rt().block_on(async {
        let (fs, folder) = open_target(&s.target).await?;
        fetch_backup(fs.as_ref(), &folder, title_id, file, dest).await
    })
}

/// Copies the openable copy (`save_openable`) of the backup `file` off the server into the local
/// file `dest`; None when there is none, Err when there is one that does not come over whole (or
/// the server can't be asked).
pub(crate) fn fetch_openable(
    title_id: &str,
    file: &str,
    dest: &Path,
) -> Result<Option<PathBuf>, String> {
    let s = settings();
    let got = rt().block_on(async {
        let (fs, folder) = open_target(&s.target).await?;
        openable_from(fs.as_ref(), &folder, title_id, file, dest).await
    });
    if let Err(e) = &got {
        crate::log_warn!("save backup: the openable copy of {file} could not be fetched: {e}");
    }
    got.map(|there| there.then(|| dest.to_path_buf()))
}

/// The openable copy of `file` in `folder` on the server, into `dest`; false when there is none.
async fn openable_from(
    fs: &dyn RemoteFs,
    folder: &str,
    title_id: &str,
    file: &str,
    dest: &Path,
) -> Result<bool, String> {
    let found = with_listings(fs, folder, |list| layout::openable_of(list, title_id, file)).await;
    let Some(found) = found else {
        return Ok(false);
    };
    fetch_file(fs, &layout::join(folder, &found.rel()), dest).await?;
    check_zip(dest).map(|_| true)
}

// ── HTTP ────────────────────────────────────────────────────────────────

fn view() -> Value {
    let g = lock();
    let s = &g.settings;
    // When the next interval pass is due, the soonest of the chosen consoles.
    let next_at = (s.mode == Mode::Interval && !s.target.trim().is_empty()).then(|| {
        let every = s.every_ms();
        hosts_of(s)
            .iter()
            .map(|h| {
                let r = g.state.hosts.get(h).copied().unwrap_or_default();
                if r.ok_ms == 0 {
                    0
                } else {
                    r.ok_ms + every
                }
            })
            .min()
            .unwrap_or(0)
    });
    json!({ "settings": s, "status": g.state.status, "next_at": next_at })
}

/// `GET /api/save-backup/server` — `{settings, status, next_at}`.
pub async fn get_view() -> Response {
    Json(view()).into_response()
}

#[derive(Deserialize)]
pub struct Patch {
    pub mode: Option<Mode>,
    pub target: Option<String>,
    /// Hours between interval passes, 1 to 168 (clears `every_minutes`).
    pub every_hours: Option<u32>,
    /// Minutes between interval passes, 10 to 10080 (10 min, 30 min, 1 hour, 6 hours, a day…).
    pub every_minutes: Option<u32>,
    pub keep: Option<u32>,
    pub hosts: Option<Vec<String>>,
    pub users: Option<Vec<u32>>,
    /// Console users left out of the backup (with `users` empty: everyone but these).
    pub users_skip: Option<Vec<u32>>,
    /// The PS5 drive that also gets a copy of each backup (`/data`, `/mnt/ext<N>`,
    /// `/mnt/usb<N>`); "" for none (#885).
    pub console_drive: Option<String>,
    /// Versions of each save kept on that drive, 1 to 50; 0: as many as `keep`.
    pub console_keep: Option<u32>,
    /// `by_game` or `by_user` (#886).
    pub layout: Option<Layout>,
    /// By user: name a game's new folder after the game too.
    pub game_names: Option<bool>,
    /// By user: a decrypted copy with each backup of a PS5 save.
    pub decrypted_copy: Option<bool>,
    /// Folders on the PS5 backed up with the saves (#899), each checked by `save_folders`.
    pub folders: Option<Vec<String>>,
    /// "After a game is closed": a notice on the PS5 when the check that follows ends (#1187).
    pub close_notice: Option<bool>,
}

/// Whether the engine can write in `target`: the folder is made, a small file written there
/// and removed.
async fn writable(target: &str) -> Result<(), String> {
    let (fs, folder) = open_target(target).await?;
    if folder.is_empty() || folder == "/" {
        // The top of the share is allowed; nothing to make.
    } else {
        crate::download_relay::make_dirs(fs.as_ref(), &folder)
            .await
            .map_err(|e| format!("make {folder}: {e}"))?;
    }
    let probe = std::env::temp_dir().join(format!("ps5upload-probe-{}", std::process::id()));
    std::fs::write(&probe, b"ok").map_err(|e| e.to_string())?;
    let at = format!("{folder}/.ps5upload-write-test");
    let r = fs.put_file(&at, &probe, &quiet_progress()).await;
    let _ = std::fs::remove_file(&probe);
    r.map_err(|e| format!("the engine cannot write in that folder: {e}"))?;
    let _ = fs.remove_file(&at).await;
    Ok(())
}

/// `PUT /api/save-backup/server` — change any of the settings.
pub async fn put_settings(Json(p): Json<Patch>) -> Response {
    let mut next = settings();
    let before = next.target.clone();
    let drive_before = next.console_drive.clone();
    if let Some(t) = p.target {
        next.target = t.trim().to_string();
    }
    if let Some(m) = p.mode {
        next.mode = m;
    }
    if let Some(h) = p.every_hours {
        next.every_hours = clamp_hours(h);
        next.every_minutes = 0;
    }
    if let Some(m) = p.every_minutes {
        next.every_minutes = clamp_minutes(m);
    }
    if let Some(k) = p.keep {
        next.keep = local::clamp_keep(k);
    }
    if let Some(h) = p.hosts {
        let mut h: Vec<String> = h
            .into_iter()
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
            .collect();
        h.sort();
        h.dedup();
        next.hosts = h;
    }
    if let Some(mut u) = p.users {
        u.sort_unstable();
        u.dedup();
        next.users = u;
    }
    if let Some(mut u) = p.users_skip {
        u.sort_unstable();
        u.dedup();
        next.users_skip = u;
    }
    if let Some(d) = p.console_drive {
        let d = d.trim().trim_end_matches('/').to_string();
        if !d.is_empty() && !crate::save_backup_console::drive_path_ok(&d) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "console_drive must be a PS5 drive (/data, /mnt/ext0, /mnt/usb0, …) or empty",
            );
        }
        next.console_drive = d;
    }
    if let Some(k) = p.console_keep {
        next.console_keep = if k == 0 { 0 } else { local::clamp_keep(k) };
    }
    if let Some(l) = p.layout {
        next.layout = l;
    }
    if let Some(g) = p.game_names {
        next.game_names = g;
    }
    if let Some(d) = p.decrypted_copy {
        next.decrypted_copy = d;
    }
    if let Some(n) = p.close_notice {
        next.close_notice = n;
    }
    if let Some(f) = p.folders {
        match crate::save_folders::folders_ok(&f) {
            Ok(f) => next.folders = f,
            Err(e) => return json_error(StatusCode::BAD_REQUEST, e),
        }
    }
    if next.mode != Mode::Off && next.target.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "choose a server folder for the backups first",
        );
    }
    if !next.target.is_empty() {
        if !remote::path::is_remote(&next.target) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "choose a folder on a saved server (Connections)",
            );
        }
        if next.target != before {
            if let Err(e) = writable(&next.target).await {
                drop_session(&next.target);
                return json_error(StatusCode::BAD_REQUEST, e);
            }
        }
    }
    {
        let mut g = lock();
        g.settings = next.clone();
        // A new place starts its own history.
        if next.target != before {
            g.state.done.clear();
            g.state.hosts.clear();
            g.state.latest.clear();
            g.state.latest_read = false;
            g.pending_tried.clear();
            persist(&g);
        }
        if next.console_drive != drive_before {
            g.state.console_done.clear();
            persist(&g);
        }
    }
    if let Err(e) = local::save(SETTINGS_FILE, &next) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    Json(view()).into_response()
}

/// `POST /api/save-backup/server/run` — back up now (in the background).
pub async fn post_run() -> Response {
    if !configured() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "choose a server folder for the backups first",
        );
    }
    let none = tokio::task::spawn_blocking(|| hosts_of(&settings()).is_empty()).await;
    if none.unwrap_or(false) {
        return json_error(StatusCode::BAD_REQUEST, NO_CONSOLE);
    }
    tokio::task::spawn_blocking(|| {
        if let Err(e) = run_now() {
            crate::log_warn!("save backup to server: {e}");
        }
    });
    let mut v = view();
    v["status"]["running"] = json!(true);
    (StatusCode::ACCEPTED, Json(v)).into_response()
}

#[derive(Deserialize)]
pub struct ListQuery {
    pub title_id: String,
}

/// `GET /api/save-backup/server/list?title_id=` — that game's backups on the server.
pub async fn get_list(Query(q): Query<ListQuery>) -> Response {
    let s = settings();
    if s.target.trim().is_empty() {
        return Json(json!({ "backups": [] })).into_response();
    }
    let title = q.title_id.trim().to_ascii_uppercase();
    let r = async {
        let (fs, folder) = open_target(&s.target).await?;
        list_on_server(fs.as_ref(), &folder, &title).await
    }
    .await;
    match r {
        Ok(list) => Json(json!({ "backups": crate::save_moments::tell(list) })).into_response(),
        Err(e) => {
            drop_session(&s.target);
            json_error(StatusCode::BAD_GATEWAY, e)
        }
    }
}

/// `POST /api/save-backup/server/restore` — `{addr, title_id, file, save_path, user_id}`, as the
/// local restore. The game must not be running.
pub async fn post_restore(Json(b): Json<local::RestoreBody>) -> Response {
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

#[cfg(test)]
mod tests {

    #[test]
    fn the_newest_share_backup_of_each_save_is_kept() {
        let mut l = BTreeMap::new();
        note_latest(&mut l, "ppsa01234", 0x1ea2f4d9, "2026-12-14_101500".into());
        note_latest(&mut l, "PPSA01234", 0x1ea2f4d9, "2026-12-14_091500".into()); // older: kept out
        note_latest(&mut l, "PPSA01234", 0x1ea2f4dd, "2026-12-13_080000".into());
        assert_eq!(
            latest_list(&l),
            vec![
                (
                    "PPSA01234".to_string(),
                    0x1ea2f4d9,
                    "2026-12-14_101500".to_string()
                ),
                (
                    "PPSA01234".to_string(),
                    0x1ea2f4dd,
                    "2026-12-13_080000".to_string()
                ),
            ]
        );
        note_latest(&mut l, "PPSA01234", 0x1ea2f4d9, "2026-12-15_000000".into());
        assert_eq!(latest_list(&l)[0].2, "2026-12-15_000000");
    }
    use super::*;
    use crate::remote::MemFs;
    use ps5upload_core::save_archive::zip_folder;

    fn save(path: &str, title: &str, user: u32, mtime: i64) -> SaveEntry {
        SaveEntry {
            title_id: title.into(),
            user_id: user as i32,
            path: path.into(),
            size: 1,
            mtime,
            kind: "ps5".into(),
        }
    }

    #[test]
    fn every_console_the_app_knows_is_covered_when_none_is_chosen() {
        let v = |h: &[&str]| h.iter().map(|h| h.to_string()).collect::<Vec<_>>();
        // Nothing chosen for the backups to this computer (#1437).
        assert_eq!(every_host(v(&["10.0.0.5"]), v(&[])), v(&["10.0.0.5"]));
        // Some chosen there: the others are covered as well, and nobody twice.
        assert_eq!(
            every_host(v(&["10.0.0.5", "10.0.0.6"]), v(&["10.0.0.6", "10.0.0.7"])),
            v(&["10.0.0.5", "10.0.0.6", "10.0.0.7"])
        );
        let chosen = ServerSettings {
            hosts: v(&["10.0.0.9"]),
            ..ServerSettings::default()
        };
        assert_eq!(hosts_of(&chosen), v(&["10.0.0.9"]));
    }

    #[test]
    fn a_pass_that_panics_does_not_stay_running() {
        let panicked = std::panic::catch_unwind(|| {
            let _running = begin().expect("no other pass in this test");
            panic!("a pass died");
        });
        assert!(panicked.is_err());
        let running = begin();
        assert!(running.is_some(), "the next pass can start");
        assert!(begin().is_none(), "one at a time");
        drop(running);
        assert!(!lock().state.status.running);
    }

    #[test]
    fn an_interval_pass_is_due_after_its_hours_and_retries_sooner() {
        let h = 3_600_000u64;
        // Never backed up: due at once.
        assert!(host_due(&HostRun::default(), 10 * h, 6 * h));
        // Backed up 5 h ago, every 6 h: not yet; 6 h ago: due.
        let run = HostRun {
            ok_ms: 10 * h,
            tried_ms: 10 * h,
        };
        assert!(!host_due(&run, 15 * h, 6 * h));
        assert!(host_due(&run, 16 * h, 6 * h));
        // A failed try 10 min ago waits; 30 min ago tries again, not a whole interval later.
        let failing = HostRun {
            ok_ms: 0,
            tried_ms: 10 * h,
        };
        assert!(!host_due(&failing, 10 * h + 10 * 60_000, 6 * h));
        assert!(host_due(&failing, 10 * h + RETRY_MS, 6 * h));
        // Every 10 minutes: due after 10, and a failed try waits 10, not 30.
        let m = 60_000u64;
        assert!(!host_due(&run, 10 * h + 9 * m, 10 * m));
        assert!(host_due(&run, 10 * h + 10 * m, 10 * m));
        assert!(host_due(&failing, 10 * h + 10 * m, 10 * m));
        // Never under a minute.
        assert!(!host_due(&run, 10 * h + 30_000, 0));
    }

    #[test]
    fn the_interval_is_minutes_when_chosen_else_hours() {
        let mut s = ServerSettings::default();
        assert_eq!(s.every_ms(), u64::from(DEFAULT_HOURS) * 3_600_000);
        s.every_minutes = 30;
        assert_eq!(s.every_ms(), 30 * 60_000);
        s.every_minutes = 1440;
        assert_eq!(s.every_ms(), 24 * 3_600_000);
        // Kept from 10 minutes to a week.
        s.every_minutes = 1;
        assert_eq!(s.every_ms(), 10 * 60_000);
        s.every_minutes = 1_000_000;
        assert_eq!(s.every_ms(), 7 * 24 * 3_600_000);
        assert_eq!(clamp_minutes(0), 10);
    }

    #[test]
    fn a_closed_game_that_failed_is_not_tried_again_every_minute() {
        let t = 1_700_000_000_000u64;
        assert!(pending_due(None, t));
        assert!(!pending_due(Some(t), t + 60_000));
        assert!(!pending_due(Some(t), t + RETRY_MS - 1));
        assert!(pending_due(Some(t), t + RETRY_MS));
        // Tried while this computer's clock was a year ahead, set right since: not a year's wait.
        assert!(pending_due(Some(t + 365 * 24 * 3_600_000), t));
    }

    #[test]
    fn a_game_is_closed_when_it_was_running_and_is_gone() {
        let set = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<BTreeSet<_>>();
        // The first look closes nothing: the engine cannot know what ran before it.
        assert!(closed_titles(None, &set(&["PPSA01234"])).is_empty());
        assert_eq!(
            closed_titles(
                Some(&set(&["PPSA01234", "PPSA05678"])),
                &set(&["PPSA05678"])
            ),
            vec!["PPSA01234".to_string()]
        );
        // A game that started is not a close; one still running is not either.
        assert!(closed_titles(Some(&set(&[])), &set(&["PPSA01234"])).is_empty());
        assert!(closed_titles(Some(&set(&["PPSA01234"])), &set(&["PPSA01234"])).is_empty());
    }

    #[test]
    fn due_saves_follow_users_titles_running_games_and_settling() {
        let saves = [
            save("/u1/A", "PPSA00001", 1, 1000),
            save("/u2/A", "PPSA00001", 2, 1000),
            save("/u1/B", "PPSA00002", 1, 1900),
            save("/u1/sys", "sce_backup", 1, 1000),
        ];
        let none = BTreeSet::new();
        let paths = |v: Vec<&SaveEntry>| v.into_iter().map(|e| e.path.clone()).collect::<Vec<_>>();
        let all = Pick {
            users: &[],
            users_skip: &[],
            title: None,
            settle: false,
            running: &none,
            drive_done: None,
        };
        assert_eq!(
            paths(due_saves("h", &saves, &Done::new(), 2000, &all)),
            ["/u1/A", "/u2/A", "/u1/B"]
        );
        // Settling: B was written 100 s ago.
        let settle = Pick {
            settle: true,
            ..all
        };
        assert_eq!(
            paths(due_saves("h", &saves, &Done::new(), 2000, &settle)),
            ["/u1/A", "/u2/A"]
        );
        // One user; one game (closed).
        let user = Pick { users: &[2], ..all };
        assert_eq!(
            paths(due_saves("h", &saves, &Done::new(), 2000, &user)),
            ["/u2/A"]
        );
        // Every user but one: the rest stay in, whichever console they are on.
        let skip = Pick {
            users_skip: &[1],
            ..all
        };
        assert_eq!(
            paths(due_saves("h", &saves, &Done::new(), 2000, &skip)),
            ["/u2/A"]
        );
        // Left out wins over picked.
        let both = Pick {
            users: &[1, 2],
            users_skip: &[1],
            ..all
        };
        assert_eq!(
            paths(due_saves("h", &saves, &Done::new(), 2000, &both)),
            ["/u2/A"]
        );
        let title = Pick {
            title: Some("ppsa00002"),
            ..all
        };
        assert_eq!(
            paths(due_saves("h", &saves, &Done::new(), 2000, &title)),
            ["/u1/B"]
        );
        // A running game waits.
        let running: BTreeSet<String> = ["PPSA00001".to_string()].into();
        let busy = Pick {
            running: &running,
            ..all
        };
        assert_eq!(
            paths(due_saves("h", &saves, &Done::new(), 2000, &busy)),
            ["/u1/B"]
        );
        // Already on the server at this time: not again.
        let mut done = Done::new();
        done.insert(done_key("h", "/u1/A"), local::Seen::of(&saves[0]));
        assert_eq!(
            paths(due_saves("h", &saves, &done, 2000, &all)),
            ["/u2/A", "/u1/B"]
        );
    }

    /// The times a console was last backed up and tried were written while this computer's clock
    /// was ahead (a NAS that started with a wrong date), and it was set right since: the console
    /// is due now, not when the clock gets back there. Once: the next times are right.
    #[test]
    fn a_pass_is_due_after_this_computers_clock_was_set_back() {
        let (h, now) = (3_600_000u64, 1_800_000_000_000u64);
        let ahead = HostRun {
            ok_ms: now + 365 * 24 * h,
            tried_ms: now + 365 * 24 * h,
        };
        assert!(host_due(&ahead, now, 6 * h));
        let after = HostRun {
            ok_ms: now,
            tried_ms: now,
        };
        assert!(!host_due(&after, now + h, 6 * h));
        assert!(host_due(&after, now + 6 * h, 6 * h));
    }

    /// With "wait a few minutes" on: a save stamped far in the future is not left waiting for
    /// this computer's clock to get there; and one played since the clock was set right (an
    /// earlier time than its record) is due.
    #[test]
    fn the_server_pass_does_not_trust_the_clocks_to_agree() {
        let running = BTreeSet::new();
        let pick = Pick {
            users: &[],
            users_skip: &[],
            title: None,
            settle: true,
            running: &running,
            drive_done: None,
        };
        let paths = |v: Vec<&SaveEntry>| v.iter().map(|e| e.path.clone()).collect::<Vec<_>>();
        let now = 1_800_000_000;
        let mut future = save("/u1/A", "PPSA00001", 1, now + 365 * 86_400);
        let recent = save("/u1/B", "PPSA00002", 1, now - 10);
        let saves = [future.clone(), recent];
        assert_eq!(
            paths(due_saves("h", &saves, &Done::new(), now, &pick)),
            ["/u1/A"]
        );
        let mut done = Done::new();
        done.insert(done_key("h", "/u1/A"), local::Seen::of(&future));
        assert!(due_saves("h", &saves, &done, now, &pick).is_empty());
        future.mtime = now - 3600;
        assert_eq!(
            paths(due_saves("h", &[future], &done, now, &pick)),
            ["/u1/A"]
        );
    }

    #[test]
    fn switch_saves_go_with_the_emulator() {
        let mut sw = save(
            "/data/prosperoeden/user/nand/user/save/0000000000000000/P/0100F2C0115B6000",
            "0100F2C0115B6000",
            0x1F1E_1D1C,
            1000,
        );
        sw.kind = emulator_saves::KIND.into();
        let saves = [save("/u1/A", "PPSA00001", 1, 1000), sw];
        let none = BTreeSet::new();
        let ids = |v: Vec<&SaveEntry>| v.iter().map(|e| e.title_id.clone()).collect::<Vec<_>>();
        let all = Pick {
            users: &[],
            users_skip: &[],
            title: None,
            settle: false,
            running: &none,
            drive_done: None,
        };
        // The emulator was closed: its games' saves are due, not the PS5 game's.
        let closed = Pick {
            title: Some(emulator_saves::APP),
            ..all
        };
        assert_eq!(
            ids(due_saves("h", &saves, &Done::new(), 2000, &closed)),
            ["0100F2C0115B6000"]
        );
        // They belong to none of the console's users, so a chosen user does not leave them out.
        let user = Pick { users: &[1], ..all };
        assert_eq!(
            ids(due_saves("h", &saves, &Done::new(), 2000, &user)),
            ["PPSA00001", "0100F2C0115B6000"]
        );
        // While the emulator runs, they wait.
        let running: BTreeSet<String> = [emulator_saves::APP.to_string()].into();
        let busy = Pick {
            running: &running,
            ..all
        };
        assert_eq!(
            ids(due_saves("h", &saves, &Done::new(), 2000, &busy)),
            ["PPSA00001"]
        );
        // Its mirror is the same emulator: closing it makes them due, and they wait while it runs.
        let mirror_closed = Pick {
            title: Some(emulator_saves::MIRROR),
            ..all
        };
        assert_eq!(
            ids(due_saves("h", &saves, &Done::new(), 2000, &mirror_closed)),
            ["0100F2C0115B6000"]
        );
        let mirror: BTreeSet<String> = [emulator_saves::MIRROR.to_string()].into();
        let mirror_busy = Pick {
            running: &mirror,
            ..all
        };
        assert_eq!(
            ids(due_saves("h", &saves, &Done::new(), 2000, &mirror_busy)),
            ["PPSA00001"]
        );
        // A Switch title ID on a save that is not the emulator's is not a game.
        let mut odd = saves[1].clone();
        odd.kind = "ps5".into();
        assert!(due_saves("h", &[odd], &Done::new(), 2000, &all).is_empty());
    }

    #[test]
    fn eglantine_close_and_running_do_not_select_edens_saves() {
        let profile = "1F1E1D1C1B1A19181716151413121110";
        let game = "0100F2C0115B6000";
        let saves = [emulator_saves::ROOT, emulator_saves::EGLANTINE_ROOT].map(|root| SaveEntry {
            kind: emulator_saves::KIND.into(),
            ..save(&format!("{root}/{profile}/{game}"), game, 1, 1000)
        });
        let none = BTreeSet::new();
        let pick = Pick {
            users: &[1],
            users_skip: &[],
            title: Some(emulator_saves::EGLANTINE_APP),
            settle: false,
            running: &none,
            drive_done: None,
        };
        let due = due_saves("h", &saves, &Done::new(), 2000, &pick);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].path, saves[1].path);
        let running = [emulator_saves::EGLANTINE_APP.to_string()].into();
        assert!(due_saves(
            "h",
            &saves,
            &Done::new(),
            2000,
            &Pick {
                running: &running,
                ..pick
            }
        )
        .is_empty());
        let due = due_saves(
            "h",
            &saves,
            &Done::new(),
            2000,
            &Pick {
                title: None,
                running: &running,
                ..pick
            },
        );
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].path, saves[0].path);
    }

    #[test]
    fn ps2_saves_go_with_their_emulator() {
        let ps2 = |path: &str, user| SaveEntry {
            kind: crate::ps2_saves::KIND.into(),
            ..save(path, crate::ps2_saves::CRUX2.app, user, 1000)
        };
        let saves = [
            save("/u1/A", "PPSA00001", 1, 1000),
            ps2("/data/crux2/memcards", 0),
            ps2("/data/crux2/sstates", 1),
        ];
        let none = BTreeSet::new();
        let ids = |v: Vec<&SaveEntry>| v.iter().map(|e| e.title_id.clone()).collect::<Vec<_>>();
        let all = Pick {
            users: &[],
            users_skip: &[],
            title: None,
            settle: false,
            running: &none,
            drive_done: None,
        };
        // Crux2 was closed: its cards and its saved states are due.
        let closed = Pick {
            title: Some(crate::ps2_saves::CRUX2.app),
            ..all
        };
        assert_eq!(
            ids(due_saves("h", &saves, &Done::new(), 2000, &closed)),
            [crate::ps2_saves::CRUX2.app; 2]
        );
        // They belong to no user of the console (their user number only tells them apart).
        let user = Pick { users: &[1], ..all };
        assert_eq!(due_saves("h", &saves, &Done::new(), 2000, &user).len(), 3);
        // While it runs, they wait.
        let running: BTreeSet<String> = [crate::ps2_saves::CRUX2.app.to_string()].into();
        let busy = Pick {
            running: &running,
            ..all
        };
        assert_eq!(
            ids(due_saves("h", &saves, &Done::new(), 2000, &busy)),
            ["PPSA00001"]
        );
    }

    fn scratch(name: &str) -> PathBuf {
        let d = crate::test_tmp::temp_path(format!("ps5u-srvbk-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A real backup zip of `title` with one file.
    fn make_zip(dir: &Path, title: &str, body: &[u8]) -> PathBuf {
        let src = dir.join("src");
        std::fs::create_dir_all(src.join(title)).unwrap();
        std::fs::write(src.join(title).join("save.dat"), body).unwrap();
        let zip = dir.join("backup.zip");
        zip_folder(&src, title, &zip).unwrap();
        zip
    }

    #[tokio::test]
    async fn a_backup_is_written_verified_listed_fetched_and_pruned() {
        let dir = scratch("roundtrip");
        let fs = MemFs::new(&[]);
        let zip = make_zip(&dir, "PPSA01234", b"progress");
        let stem = auto_backup_stem("PPSA01234", 0x1d);
        let mut names = Vec::new();
        for (i, s) in [
            "2026-10-01_000000",
            "2026-10-02_000000",
            "2026-10-03_000000",
        ]
        .iter()
        .enumerate()
        {
            let name = format!("{stem}{s}.zip");
            local::note_made("h", &name);
            let v = store_verified(
                &fs,
                &zip,
                "/backups",
                "PPSA01234",
                "PPSA01234",
                0x1d,
                &name,
                2,
                &dir.join(format!("rb{i}")),
            )
            .await
            .unwrap();
            assert_eq!(v.entries, 1);
            assert_eq!(v.size, std::fs::metadata(&zip).unwrap().len());
            names.push(name);
        }
        // Kept 2: the oldest went, with its checksum file.
        let p = |n: &str| format!("/backups/PPSA01234/{n}");
        assert!(fs.bytes(&p(&names[0])).is_none());
        assert!(fs.bytes(&format!("{}.sha256", p(&names[0]))).is_none());
        assert!(fs.bytes(&format!("{}.sha256", p(&names[2]))).is_some());
        let listed = list_on_server(&fs, "/backups", "PPSA01234").await.unwrap();
        assert_eq!(
            listed.iter().map(|b| b.file.clone()).collect::<Vec<_>>(),
            [names[2].clone(), names[1].clone()]
        );
        assert_eq!(listed[0].user_id, 0x1d);
        // Nothing for another game, or an odd name.
        assert!(list_on_server(&fs, "/backups", "PPSA09999")
            .await
            .unwrap()
            .is_empty());
        assert!(list_on_server(&fs, "/backups", "../x")
            .await
            .unwrap()
            .is_empty());
        // Fetched whole and checked.
        let out = dir.join("restore.zip");
        fetch_backup(&fs, "/backups", "PPSA01234", &names[2], &out)
            .await
            .unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), std::fs::read(&zip).unwrap());
        assert!(
            fetch_backup(&fs, "/backups", "PPSA01234", "../../etc.zip", &out)
                .await
                .is_err()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #886: by user on a share already holding backups by game: the new one goes under the
    /// user's folder (an existing one, found by account ID, after a rename), both list and come
    /// back, and "Versions to keep" counts both, never deleting a file the app did not make.
    #[tokio::test]
    async fn by_user_on_a_share_lists_restores_and_prunes_with_the_by_game_ones() {
        let dir = scratch("by-user");
        let stem = auto_backup_stem("PPSA01234", 0x9abc_def0);
        let old_a = format!("/b/PPSA01234/{stem}2026-10-01_000000.zip");
        let old_b = format!("/b/PPSA01234/{stem}2026-10-02_000000.zip");
        let by_hand = format!("/b/PPSA01234/{stem}copy I made.zip");
        let other = "/b/PPSA01234/PPSA01234_user00000001_2026-09-01_000000.zip".to_string();
        let fs = MemFs::new(&[
            (&old_a, b"a".as_slice()),
            (&old_b, b"b".as_slice()),
            (&by_hand, b"h".as_slice()),
            (&other, b"o".as_slice()),
            (
                "/b/Sam (old name)_9abcdef0/Decrypted/PS5/PPSA01234/keep.zip",
                b"k".as_slice(),
            ),
        ]);
        let owner = Owner {
            title_id: "PPSA01234".into(),
            user: 0x9abc_def0,
            platform: Some(layout::Platform::Ps5),
            name: Some("Sam".into()),
            game: Some("Astro Bot".into()),
            console: None,
        };
        let rel = remote_place(&fs, "/b", Layout::ByUser, Kind::Encrypted, &owner)
            .await
            .unwrap();
        assert_eq!(
            rel, "Sam (old name)_9abcdef0/Encrypted/PS5/PPSA01234 - Astro Bot",
            "the user's folder already there, by account ID"
        );
        assert_eq!(
            remote_place(&fs, "/b", Layout::ByGame, Kind::Encrypted, &owner)
                .await
                .unwrap(),
            "PPSA01234"
        );
        let zip = make_zip(&dir, "PPSA01234", b"progress");
        let name = format!("{stem}2026-11-17_101500.zip");
        for made in [&old_a, &old_b, &name] {
            local::note_made("h", made.rsplit('/').next().unwrap());
        }
        store_verified(
            &fs,
            &zip,
            "/b",
            &rel,
            "PPSA01234",
            0x9abc_def0,
            &name,
            2,
            &dir.join("rb"),
        )
        .await
        .unwrap();
        let at = format!("/b/{rel}/{name}");
        // What Save Data's "Backed up" line starts from: the newest of both layouts, per user.
        assert_eq!(
            latest_in(&fs, "/b").await.unwrap(),
            BTreeMap::from([
                (
                    ("PPSA01234".to_string(), 1),
                    "2026-09-01_000000".to_string()
                ),
                (
                    ("PPSA01234".to_string(), 0x9abc_def0),
                    "2026-11-17_101500".to_string()
                ),
            ])
        );
        assert!(fs.bytes(&at).is_some());
        assert!(fs.bytes(&format!("{at}.sha256")).is_some());
        // Keep 2 across both layouts: the oldest by-game one went; nothing else did.
        assert!(fs.bytes(&old_a).is_none());
        for kept in [&old_b, &by_hand, &other] {
            assert!(fs.bytes(kept).is_some(), "{kept}");
        }
        let listed: Vec<String> = list_on_server(&fs, "/b", "PPSA01234")
            .await
            .unwrap()
            .into_iter()
            .map(|b| b.file)
            .collect();
        assert!(listed.contains(&name));
        assert!(listed.contains(&format!("{stem}2026-10-02_000000.zip")));
        assert!(listed.contains(&"PPSA01234_user00000001_2026-09-01_000000.zip".to_string()));
        // Back from the user's folder, checked against its checksum.
        let out = dir.join("restore.zip");
        fetch_backup(&fs, "/b", "PPSA01234", &name, &out)
            .await
            .unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), std::fs::read(&zip).unwrap());
        // And from the by-game folder too.
        let back = dir.join("old.zip");
        assert!(fetch_backup(
            &fs,
            "/b",
            "PPSA01234",
            &format!("{stem}2026-10-02_000000.zip"),
            &back
        )
        .await
        .is_err_and(|e| e.contains("damaged")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_new_user_folder_is_not_made_when_the_share_cannot_be_read() {
        let fs = MemFs::new(&[]);
        let owner = Owner {
            title_id: "PPSA01234".into(),
            user: 1,
            platform: Some(layout::Platform::Ps5),
            name: Some("Alex".into()),
            game: None,
            console: None,
        };
        assert_eq!(
            remote_place(&fs, "/b", Layout::ByUser, Kind::Encrypted, &owner)
                .await
                .unwrap(),
            "Alex_00000001/Encrypted/PS5/PPSA01234"
        );
        fs.set_down(true);
        assert!(
            remote_place(&fs, "/b", Layout::ByUser, Kind::Encrypted, &owner)
                .await
                .is_err()
        );
        assert!(list_on_server(&fs, "/b", "PPSA01234").await.is_err());
    }

    /// The backup is on the server and checked by the time the folder is listed for pruning: a
    /// listing that fails then used to fail the backup, so the next look sent another copy.
    #[tokio::test]
    async fn a_failed_listing_for_the_prune_does_not_fail_a_verified_backup() {
        let dir = scratch("prune-listing");
        let fs = MemFs::new(&[]);
        let zip = make_zip(&dir, "PPSA01234", b"progress");
        let name = format!("{}2026-10-01_000000.zip", auto_backup_stem("PPSA01234", 1));
        fs.fail_next_lists(1);
        let v = store_verified(
            &fs,
            &zip,
            "/b",
            "PPSA01234",
            "PPSA01234",
            1,
            &name,
            5,
            &dir.join("rb"),
        )
        .await
        .unwrap();
        assert_eq!(v.file, name);
        assert!(fs.bytes(&format!("/b/PPSA01234/{name}")).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The checksum file is made on this computer after the backup is on the server and
    /// checked. Not being able to write it here failed the backup, which was then sent again.
    #[tokio::test]
    async fn a_checksum_file_that_cannot_be_made_here_does_not_fail_a_verified_backup() {
        let dir = scratch("no-sum-file");
        let fs = MemFs::new(&[]);
        let zip = make_zip(&dir, "PPSA01234", b"progress");
        let name = format!("{}2026-10-01_000000.zip", auto_backup_stem("PPSA01234", 1));
        // A folder where the checksum file would be written.
        std::fs::create_dir_all(dir.join("rb.sha256")).unwrap();
        let v = store_verified(
            &fs,
            &zip,
            "/b",
            "PPSA01234",
            "PPSA01234",
            1,
            &name,
            5,
            &dir.join("rb"),
        )
        .await
        .unwrap();
        assert_eq!(v.file, name);
        assert!(fs.bytes(&format!("/b/PPSA01234/{name}")).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The checksum file is written after the backup; cut short, it used to make a good backup
    /// "changed or damaged" for good.
    #[tokio::test]
    async fn a_checksum_file_cut_short_does_not_condemn_a_good_backup() {
        let dir = scratch("short-sum");
        let fs = MemFs::new(&[]);
        let zip = make_zip(&dir, "PPSA01234", b"progress");
        let name = format!("{}2026-10-01_000000.zip", auto_backup_stem("PPSA01234", 1));
        store_verified(
            &fs,
            &zip,
            "/b",
            "PPSA01234",
            "PPSA01234",
            1,
            &name,
            5,
            &dir.join("rb"),
        )
        .await
        .unwrap();
        let sum_path = format!("/b/PPSA01234/{name}.sha256");
        let whole = fs.bytes(&sum_path).unwrap();
        let out = dir.join("restore.zip");
        for cut in [&b""[..], &whole[..10]] {
            fs.add(&[(&sum_path, cut)]);
            fetch_backup(&fs, "/b", "PPSA01234", &name, &out)
                .await
                .unwrap();
        }
        // A whole sum that is another file's still refuses it.
        let other = format!("{}  {name}\n", "0".repeat(64));
        fs.add(&[(&sum_path, other.as_bytes())]);
        let e = fetch_backup(&fs, "/b", "PPSA01234", &name, &out)
            .await
            .unwrap_err();
        assert!(e.contains("changed or damaged"), "{e}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_damaged_copy_on_the_server_is_caught() {
        let dir = scratch("damaged");
        let fs = MemFs::new(&[]);
        let zip = make_zip(&dir, "PPSA01234", b"progress");
        let name = format!("{}2026-10-01_000000.zip", auto_backup_stem("PPSA01234", 1));
        store_verified(
            &fs,
            &zip,
            "/b",
            "PPSA01234",
            "PPSA01234",
            1,
            &name,
            5,
            &dir.join("rb"),
        )
        .await
        .unwrap();
        let path = format!("/b/PPSA01234/{name}");
        let (size, sum) = sha256_file(&zip).unwrap();
        // The same size, one byte changed: the hash catches it.
        let mut bytes = fs.bytes(&path).unwrap();
        let mid = bytes.len() / 2;
        bytes[mid] ^= 0xff;
        fs.add(&[(&path, &bytes)]);
        let e = verify_on_server(&fs, &path, size, &sum, &dir.join("rb2"))
            .await
            .unwrap_err();
        assert!(e.contains("differs"), "{e}");
        // Short: the size catches it.
        fs.add(&[(&path, &bytes[..10])]);
        assert!(verify_on_server(&fs, &path, size, &sum, &dir.join("rb3"))
            .await
            .unwrap_err()
            .contains("bytes"));
        // A restore refuses it too, against the checksum written beside it.
        fs.add(&[(&path, &bytes)]);
        let e = fetch_backup(&fs, "/b", "PPSA01234", &name, &dir.join("r.zip"))
            .await
            .unwrap_err();
        assert!(e.contains("checksum"), "{e}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_zip_with_a_bad_crc_does_not_check_out() {
        let dir = scratch("crc");
        let zip = make_zip(&dir, "PPSA01234", &[7u8; 4096]);
        assert_eq!(check_zip(&zip).unwrap(), 1);
        // Stored? deflated: flip a byte inside the compressed data, keeping the headers.
        let mut bytes = std::fs::read(&zip).unwrap();
        // The local header is 30 bytes + the name; the data follows it.
        let name_len = u16::from_le_bytes([bytes[26], bytes[27]]) as usize;
        let extra = u16::from_le_bytes([bytes[28], bytes[29]]) as usize;
        let data = 30 + name_len + extra;
        bytes[data + 1] ^= 0x55;
        let bad = dir.join("bad.zip");
        std::fs::write(&bad, &bytes).unwrap();
        assert!(check_zip(&bad).is_err());
        std::fs::write(&bad, b"not a zip").unwrap();
        assert!(check_zip(&bad).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_ps5_drive_copy_settings_read_old_files_and_keep_their_own_versions() {
        let s: ServerSettings =
            serde_json::from_str(r#"{"mode":"after_close","target":"remote://a/b","keep":7}"#)
                .unwrap();
        assert_eq!(s.console_drive, "");
        assert_eq!(s.drive_keep(), 7, "0 keeps as many as the share");
        let s = ServerSettings {
            console_keep: 1,
            ..s
        };
        assert_eq!(s.drive_keep(), 1);
        let s = ServerSettings {
            console_keep: 999,
            ..s
        };
        assert_eq!(s.drive_keep(), 50);
    }

    #[test]
    fn settings_default_off_and_read_old_files() {
        let s: ServerSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(s, ServerSettings::default());
        let s: ServerSettings =
            serde_json::from_str(r#"{"mode":"after_close","target":"remote://a/b"}"#).unwrap();
        assert_eq!(s.mode, Mode::AfterClose);
        assert_eq!(s.every_hours, DEFAULT_HOURS);
        assert_eq!(s.every_minutes, 0);
        assert_eq!(clamp_hours(0), 1);
        assert_eq!(clamp_hours(10_000), 168);
    }

    /// The games closed and not backed up yet outlive the engine: written when the list changes,
    /// read back at the next start, bounded, and a damaged file starts an empty list (kept
    /// aside) instead of failing.
    #[test]
    fn the_games_still_to_back_up_are_kept_across_a_restart() {
        let dir = crate::test_tmp::temp_path(format!("ps5upload-pending-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(PENDING_FILE);
        assert!(
            load_pending(Some(&file)).is_empty(),
            "no file: nothing pending"
        );
        assert!(load_pending(None).is_empty());

        let mut pending = Pending::new();
        pending
            .entry("10.0.0.5".into())
            .or_default()
            .extend(["PPSA01234".to_string(), "CUSA00001".to_string()]);
        // A console looked at with nothing closed: not worth a line in the file.
        pending.entry("10.0.0.6".into()).or_default();
        let mut saved = Pending::new();
        save_pending(Some(&file), &pending, &mut saved);
        assert!(!dir.join("save-backup-server-pending.json.tmp").exists());

        // The engine restarts: the list is what it was.
        let back = load_pending(Some(&file));
        assert_eq!(back.len(), 1);
        assert_eq!(
            back["10.0.0.5"],
            BTreeSet::from(["CUSA00001".to_string(), "PPSA01234".to_string()])
        );
        assert_eq!(saved, back);

        // Unchanged: not written again (the list is looked at every minute).
        std::fs::remove_file(&file).unwrap();
        save_pending(Some(&file), &pending, &mut saved);
        assert!(!file.exists(), "an unchanged list was written again");
        // A game backed up leaves the list, and the file follows.
        pending.get_mut("10.0.0.5").unwrap().remove("PPSA01234");
        save_pending(Some(&file), &pending, &mut saved);
        assert_eq!(
            load_pending(Some(&file))["10.0.0.5"],
            BTreeSet::from(["CUSA00001".to_string()])
        );
        pending.get_mut("10.0.0.5").unwrap().clear();
        save_pending(Some(&file), &pending, &mut saved);
        assert!(load_pending(Some(&file)).is_empty());

        // Bounded, in the file and when read back.
        let mut many = Pending::new();
        for h in 0..PENDING_HOSTS + 5 {
            let titles = many
                .entry(format!("10.1.{}.{}", h / 250, h % 250))
                .or_default();
            for t in 0..PENDING_TITLES + 5 {
                titles.insert(format!("PPSA{t:05}"));
            }
        }
        save_pending(Some(&file), &many, &mut saved);
        let back = load_pending(Some(&file));
        assert_eq!(back.len(), PENDING_HOSTS);
        assert!(back.values().all(|t| t.len() == PENDING_TITLES));
        std::fs::write(&file, serde_json::to_vec(&many).unwrap()).unwrap();
        assert_eq!(load_pending(Some(&file)).len(), PENDING_HOSTS);

        // Damaged: an empty list, the file kept aside.
        std::fs::write(&file, b"{ not json").unwrap();
        assert!(load_pending(Some(&file)).is_empty());
        assert!(dir.join(format!("{PENDING_FILE}.bad")).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #896: with "After a game is closed", a game whose save did not reach the share in a Back up
    /// now is tried again at a later tick, not only once that game is closed again.
    #[test]
    fn a_save_the_share_missed_is_tried_again_after_close_mode_too() {
        let host = "10.88.0.9";
        let out = ShareOut {
            summary: runs::Summary::default(),
            answered: [host.to_string()].into(),
            missing: [(host.to_string(), ["PPSA01234".to_string()].into())].into(),
            copies: None,
            last_verified: None,
            saves: BTreeMap::new(),
            waiting: BTreeMap::new(),
        };
        let interval = ServerSettings {
            mode: Mode::Interval,
            ..ServerSettings::default()
        };
        keep_missing(&interval, &out, 1_000);
        assert!(
            !lock().pending.contains_key(host),
            "interval mode retries by itself"
        );
        let s = ServerSettings {
            mode: Mode::AfterClose,
            ..ServerSettings::default()
        };
        keep_missing(&s, &out, 1_000);
        let (pending, tried) = {
            let g = lock();
            (
                g.pending.get(host).cloned(),
                g.pending_tried.get(host).copied(),
            )
        };
        assert!(pending.unwrap().contains("PPSA01234"));
        // Not at once (the server may be away for the night), but after RETRY_MS.
        assert!(!pending_due(tried, 1_000 + 60_000));
        assert!(pending_due(tried, 1_000 + RETRY_MS));
    }

    /// A pass's end for the notice tests: `answered`, the titles left off the share, and the
    /// console's saves verified / failed.
    fn pass_out(
        host: &str,
        answered: bool,
        missing: &[&str],
        verified: u32,
        failed: u32,
    ) -> ShareOut {
        let mut out = ShareOut {
            summary: runs::Summary::default(),
            answered: BTreeSet::new(),
            missing: BTreeMap::new(),
            copies: None,
            last_verified: None,
            saves: BTreeMap::new(),
            waiting: BTreeMap::new(),
        };
        if answered {
            out.answered.insert(host.to_string());
        }
        if !missing.is_empty() {
            out.missing.insert(
                host.to_string(),
                missing.iter().map(|t| t.to_string()).collect(),
            );
        }
        if verified + failed > 0 {
            out.saves
                .insert(host.to_string(), pass::SaveCount { verified, failed });
        }
        out
    }

    fn notice_on() -> ServerSettings {
        ServerSettings {
            mode: Mode::AfterClose,
            target: "remote://a/b".into(),
            close_notice: true,
            ..ServerSettings::default()
        }
    }

    /// #1187: one notice when the check after a game's close ends, saying how it went.
    #[test]
    fn a_closed_game_gets_one_notice_saying_how_the_check_went() {
        let h = "10.88.0.21";
        let due: BTreeMap<String, BTreeSet<String>> =
            [(h.to_string(), ["PPSA01234".to_string()].into())].into();
        let work = vec![(h.to_string(), Some("PPSA01234".to_string()))];
        let s = notice_on();
        let one = |out: &ShareOut| closed_notices(&s, &due, &work, out);
        assert_eq!(
            one(&pass_out(h, true, &[], 1, 0)),
            vec![(
                h.to_string(),
                Some("PPSA01234".to_string()),
                CheckEnd::Saved
            )]
        );
        assert_eq!(one(&pass_out(h, true, &[], 0, 0))[0].2, CheckEnd::NoChanges);
        assert_eq!(
            one(&pass_out(h, true, &["PPSA01234"], 0, 1))[0].2,
            CheckEnd::Failed
        );
        // Verified on the share, failed on the PS5 drive: still a failure to look at.
        assert_eq!(one(&pass_out(h, true, &[], 1, 1))[0].2, CheckEnd::Failed);
        // The console did not answer: the check failed.
        assert_eq!(one(&pass_out(h, false, &[], 0, 0))[0].2, CheckEnd::Failed);
    }

    #[test]
    fn no_notice_when_it_is_off_on_an_interval_or_with_no_close_due() {
        let h = "10.88.0.22";
        let due: BTreeMap<String, BTreeSet<String>> =
            [(h.to_string(), ["PPSA01234".to_string()].into())].into();
        let work = vec![(h.to_string(), Some("PPSA01234".to_string()))];
        let out = pass_out(h, true, &[], 1, 0);
        let off = ServerSettings {
            close_notice: false,
            ..notice_on()
        };
        assert!(closed_notices(&off, &due, &work, &out).is_empty());
        // Interval passes never notify, even with the setting on.
        let interval = ServerSettings {
            mode: Mode::Interval,
            ..notice_on()
        };
        let all = vec![(h.to_string(), None)];
        assert!(closed_notices(&interval, &due, &all, &out).is_empty());
        // A retry of a game whose notice already went (nothing due): no second notice.
        assert!(closed_notices(&notice_on(), &BTreeMap::new(), &work, &out).is_empty());
        // A console the pass did not look at keeps its notice for later.
        assert!(closed_notices(&notice_on(), &due, &[], &out).is_empty());
    }

    #[test]
    fn two_games_closed_on_one_console_get_one_notice_without_a_name() {
        let h = "10.88.0.23";
        let due: BTreeMap<String, BTreeSet<String>> = [(
            h.to_string(),
            ["PPSA01234".to_string(), "CUSA00001".to_string()].into(),
        )]
        .into();
        let work = vec![
            (h.to_string(), Some("PPSA01234".to_string())),
            (h.to_string(), Some("CUSA00001".to_string())),
        ];
        let n = closed_notices(&notice_on(), &due, &work, &pass_out(h, true, &[], 2, 0));
        assert_eq!(n, vec![(h.to_string(), None, CheckEnd::Saved)]);
    }

    #[test]
    fn the_notice_names_the_game_when_known() {
        assert_eq!(
            notice_text(CheckEnd::Saved, Some("LEGO 2K Drive")),
            "LEGO 2K Drive: save backed up and verified."
        );
        assert_eq!(
            notice_text(CheckEnd::Saved, None),
            "Save backed up and verified."
        );
        assert_eq!(
            notice_text(CheckEnd::NoChanges, Some("  ")),
            "Backup check complete. No new changes."
        );
        assert_eq!(
            notice_text(CheckEnd::Failed, None),
            "Save backup failed. Check PS5Upload."
        );
    }

    #[test]
    fn the_notice_setting_is_off_by_default_and_kept() {
        assert!(!ServerSettings::default().close_notice);
        let old: ServerSettings =
            serde_json::from_str(r#"{"mode":"after_close","target":"remote://a/b"}"#).unwrap();
        assert!(!old.close_notice);
        let on: ServerSettings = serde_json::from_str(
            r#"{"mode":"after_close","target":"remote://a/b","close_notice":true}"#,
        )
        .unwrap();
        assert!(on.close_notice);
    }
}
