//! "Before you reset this PS5" (Backup & Restore): which of its saves a reset would lose, because
//! no backup is away from the PS5 or the save changed after it, and which have no copy for other
//! PS5s (`save_openable`).
//!
//! It only looks. Looked at: the backup folders, the network share, the PS5's USB drives that get
//! copies, the backups made to the USB save path, and whole-PS5 backups in the folder the app
//! names. A place that can't be read is said: a save is never called safe or lost for it
//! without the person knowing. A backup in a place nobody told of counts as none, and so does one
//! that is only on the PS5's M.2 drive, which a reset can take too (`not_counted` names it).
//!
//! Whether a backup is of the save as it is now is asked of the PS5 alone where it can be. A
//! backup made from 14.0.21 on notes the save's time and size as the PS5 listed them a moment
//! before it was read (`save_about::Listed`); the save is that backup's when it lists the same
//! now. A backup without that note has only the time in its name, which is this computer's
//! clock, while a save's time is the PS5's. So the PS5's clock is read once, and the backup's
//! time is taken over into it before the two are compared.
//!
//! What it costs: one listing of each PS5 or PS4 game's save folder, one read of the PS5's clock,
//! and at most two small reads per save (the note of its newest backup, and of its newest backup
//! with a copy for other PS5s when that is another one).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::save_archive::backup_tag;
use ps5upload_core::saves::SaveEntry;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::save_about::{self as about, Listed};
use crate::save_backup::{self as local, json_error, parse_backup_name};
use crate::save_backup_console::{self as console, Drive};
use crate::save_layout::{self as layout, List};

/// Where a backup says what it is (`save_about`). Read only for the backups that decide a save.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Note {
    /// Nowhere that can be read from here.
    #[default]
    None,
    /// In its own comment: a zip on this computer.
    Zip(PathBuf),
    /// In the small file beside it on the network share: its path in the chosen folder there.
    Server(String),
    /// In the small file beside it on a drive of the PS5.
    Console(String),
}

/// One backup of a save.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Backup {
    /// When it was made, by its name: seconds since 1970. None for a time that is still to come:
    /// the computer that named it had its clock ahead. It is a backup, but its name says nothing
    /// about which save it is of.
    pub at: Option<i64>,
    /// Named in the local time of the device that made it (a backup made to the USB save path):
    /// `at` is worked out with today's time zone of the device that asks, so it can be off by a
    /// daylight-saving hour.
    pub local_time: bool,
    pub note: Note,
}

/// The newest backup of a save, and its newest with a copy for other PS5s.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Kept {
    pub backup: Option<Backup>,
    pub openable: Option<Backup>,
}

/// `(title, user)` → what is kept of it.
pub type Seen = BTreeMap<(String, u32), Kept>;

/// What a reset would do to one save.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Backed up as it is now, with a copy for other PS5s (or its backup is plain files).
    Ok,
    /// No backup away from the PS5.
    None,
    /// The save changed after its last backup, or it can't be told that it did not.
    Old,
    /// Backed up as it is now, but only sealed.
    Sealed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Row {
    pub title_id: String,
    pub user_id: u32,
    pub state: State,
    /// Unix seconds, by the PS5's clock.
    pub changed_at: i64,
    /// Unix seconds, by the clock of the computer that made the backup. None with no backup, and
    /// for one whose name is a time still to come.
    pub backup_at: Option<i64>,
    /// What told whether its newest backup is of the save as it is now (counted in the engine
    /// log and the bug report).
    #[serde(skip)]
    pub by: By,
}

/// What told whether a save's newest backup is of the save as it is now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum By {
    /// Nothing to compare: no backup that counts, or a save that could not be measured.
    #[default]
    Nothing,
    /// What the backup notes the save was.
    Note,
    /// The backup's time against the save's.
    Time,
}

/// A place that could not be looked at.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Unread {
    pub place: String,
    pub why: String,
    /// What kind of place it is: the engine log and the bug report say that, not `place`, which
    /// can be a folder on someone's computer.
    #[serde(skip)]
    pub kind: &'static str,
}

/// The kinds of places a check looks at.
const BACKUP_FOLDER: &str = "backup folder";
const NETWORK_SHARE: &str = "network share";
const PS5_DRIVE: &str = "PS5 drive";
const USB_SAVE_PATH: &str = "USB save path";
const WHOLE_BACKUP: &str = "whole-PS5 backup";

/// A save, and what it is now by its own folder's listing; None when that could not be told.
#[derive(Clone, Debug)]
pub struct Measured {
    pub entry: SaveEntry,
    pub now: Option<Listed>,
}

/// A backup's name this far ahead of now is no time it can have been made at (as
/// `save_layout::ahead_of`, which keeps such a one from outliving the real backups).
const AHEAD_SECS: i64 = local::CLOCK_AHEAD_SECS;

/// A backup named in local time counts as made this much earlier than its name says: a
/// daylight-saving change since then moves it by an hour, and a time zone by more.
const LOCAL_TIME_SECS: i64 = 2 * 3600;

/// `YYYY-MM-DD_HHMMSS…` (UTC) as seconds since 1970.
fn seconds(stamp: &str) -> Option<i64> {
    let n = |a: usize, b: usize| stamp.get(a..b)?.parse::<i64>().ok();
    let (y, m, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    let (h, min, s) = (n(11, 13)?, n(13, 15)?, n(15, 17)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || h > 23 || min > 59 || s > 60 {
        return None;
    }
    // Days from the civil date (Howard Hinnant's), as `ymd_from_ms` the other way round.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * 86_400 + h * 3600 + min * 60 + s)
}

/// The time a backup named `at` was made at; None when that is still to come (`now`: this
/// computer's clock).
fn made_at(at: i64, now: i64) -> Option<i64> {
    (at <= now + AHEAD_SECS).then_some(at)
}

/// Whether the file `name` of `size` bytes, named as a backup, is one of a save as it was left:
/// not an empty file, and not the copy kept of a save right before a restore, a shared save or a
/// copy replaced it (`…_beforerestore`, `_beforeshare`, `_beforecopy`, …): that one holds what
/// the save was before.
fn counts(name: &str, size: u64) -> bool {
    size > 0 && !backup_tag(name).is_some_and(|tag| tag.starts_with("before"))
}

fn newer(slot: &mut Option<Backup>, b: Backup) {
    if slot.as_ref().is_none_or(|have| b.at > have.at) {
        *slot = Some(b);
    }
}

/// What the place `list` looks into keeps of each save of the PS5 `here`. A backup known to be
/// from another PS5 does not count. `now`: this computer's clock. `note_at`: where the backup at
/// a path of the place says what it is.
pub fn seen_in(list: &List, here: Option<&str>, now: i64, note_at: &dyn Fn(&str) -> Note) -> Seen {
    let mut out = Seen::new();
    let mine = |made: Option<&str>| match (made, here) {
        (Some(made), Some(here)) => layout::same_console_id(made, here),
        _ => true,
    };
    let mut titles = BTreeSet::new();
    // The backups that count, by name: the copy made with one says what its backup says.
    let mut notes: BTreeMap<(String, String), Note> = BTreeMap::new();
    local::each_backup(list, &mut |file, title, user, stamp| {
        titles.insert(title.to_string());
        if !mine(file.console()) || !counts(&file.name, file.size) {
            return;
        }
        let Some(at) = seconds(&stamp) else { return };
        let note = note_at(&file.rel());
        notes.insert((title.to_string(), file.name.clone()), note.clone());
        let kept = out.entry((title.to_string(), user)).or_default();
        let at = made_at(at, now);
        newer(
            &mut kept.backup,
            Backup {
                at,
                local_time: false,
                note,
            },
        );
    });
    let copy_end = format!("_{}.zip", layout::DECRYPTED_TAG);
    for title in titles {
        for f in layout::decrypted_files(list, &title) {
            // Only one made with a backup says of which save and when.
            if !layout::ours(&title, &f.name) || f.size == 0 || !mine(f.console()) {
                continue;
            }
            let Some((user, stamp)) = parse_backup_name(&title, &f.name) else {
                continue;
            };
            let Some(at) = seconds(&stamp) else { continue };
            // Its backup's note, while that backup is still there.
            let sealed = f.name.strip_suffix(&copy_end).map(|s| format!("{s}.zip"));
            let note = sealed
                .and_then(|name| notes.get(&(title.clone(), name)).cloned())
                .unwrap_or_default();
            let kept = out.entry((title.clone(), user)).or_default();
            newer(
                &mut kept.openable,
                Backup {
                    at: made_at(at, now),
                    local_time: false,
                    note,
                },
            );
        }
    }
    out
}

/// What the USB save path `base` keeps of `saves`: `<TITLE>/<name>-<8 hex>/<stamp>/<TITLE>.zip`,
/// the stamp in the time of the computer that made it (`offset_min` ahead of UTC).
fn seen_on_usb(c: &dyn Drive, base: &str, offset_min: i64, saves: &[SaveEntry], now: i64) -> Seen {
    let mut out = Seen::new();
    let titles: BTreeSet<&str> = saves.iter().map(|s| s.title_id.as_str()).collect();
    let dirs = |path: &str| -> Vec<String> {
        c.list(path)
            .unwrap_or_default()
            .into_iter()
            .filter(|(_, dir, _)| *dir)
            .map(|(n, _, _)| n)
            .collect()
    };
    for title in titles {
        for who in dirs(&format!("{base}/{title}")) {
            let hex = who.rsplit('-').next().unwrap_or_default();
            let Some(user) = (hex.len() == 8)
                .then(|| u32::from_str_radix(hex, 16).ok())
                .flatten()
            else {
                continue;
            };
            let mut stamps = dirs(&format!("{base}/{title}/{who}"));
            stamps.sort_unstable_by(|a, b| b.cmp(a));
            // The newest that holds a backup says all there is to say, but for the copy.
            for stamp in stamps.iter().take(5) {
                let Some(at) = seconds(stamp).map(|s| s - offset_min * 60) else {
                    continue;
                };
                let dir = format!("{base}/{title}/{who}/{stamp}");
                let files = c.list(&dir).unwrap_or_default();
                let has = |n: &str| files.iter().any(|(f, dir, s)| f == n && !dir && *s > 0);
                let zip = format!("{title}.zip");
                if !has(&zip) {
                    continue;
                }
                let note = about::file_of(&zip)
                    .filter(|f| has(f))
                    .map_or(Note::None, |f| Note::Console(format!("{dir}/{f}")));
                let backup = Backup {
                    at: made_at(at, now),
                    local_time: true,
                    note,
                };
                let kept = out.entry((title.to_string(), user)).or_default();
                newer(&mut kept.backup, backup.clone());
                if crate::save_openable::name_for(&zip).is_some_and(|n| has(&n)) {
                    newer(&mut kept.openable, backup);
                    break;
                }
            }
        }
    }
    out
}

fn add(into: &mut Seen, from: Seen) {
    for (save, k) in from {
        let kept = into.entry(save).or_default();
        for (slot, found) in [
            (&mut kept.backup, k.backup),
            (&mut kept.openable, k.openable),
        ] {
            if let Some(found) = found {
                newer(slot, found);
            }
        }
    }
}

/// What each of `saves` is now (`about::measure`: one listing of a PS5 or PS4 game's save
/// folder, whatever time the helper gave it). The save's time is then the newest of the listed
/// one and its files': a helper from before 13.1.41 lists a PS5 save with its folder's time,
/// which stays where it was when a game rewrites its image in place, and such a save read as
/// backed up for good. A save whose folder can't be listed is never called backed up as it is
/// (it is listed with the ones to back up again); Err when the PS5 is gone.
pub fn measured(
    saves: Vec<SaveEntry>,
    list: &dyn Fn(&str) -> Result<Vec<Value>, String>,
) -> Result<Vec<Measured>, String> {
    let mut out = Vec::with_capacity(saves.len());
    for mut entry in saves {
        let now = match about::measure(list, &entry) {
            Ok(now) => now,
            Err(e) if crate::save_backup_pass::console_gone(&e) => return Err(e),
            Err(e) => {
                crate::log_warn!(
                    "save backup: the save folder {} could not be read ({e}), so the check does not call it backed up",
                    entry.path
                );
                None
            }
        };
        if let Some(now) = now {
            entry.mtime = entry.mtime.max(now.mtime);
        }
        out.push(Measured { entry, now });
    }
    Ok(out)
}

/// Whether the backup `b` is of the save `m` as it is now. `was`: what its note says the save
/// was, when it says. `skew`: how far the PS5's clock is ahead of this computer's, in seconds.
fn holds(m: &Measured, b: &Backup, was: Option<Listed>, skew: i64) -> bool {
    // A save that can't be measured, or has no time, is never called backed up as it is.
    let Some(now) = m.now.filter(|_| m.entry.mtime > 0) else {
        return false;
    };
    match was {
        // The PS5's own words then and now: nothing to do with a clock.
        Some(was) => was == now,
        // Only the backup's name says when: taken into the PS5's clock, and for one named in
        // local time, no later than it can have been.
        None => {
            let slack = if b.local_time { LOCAL_TIME_SECS } else { 0 };
            b.at.is_some_and(|at| at + skew - slack >= m.entry.mtime)
        }
    }
}

/// What a reset would do to each of `saves`, the ones to act on first. `read`: what the backup
/// whose note is there says the save was (asked of at most two backups per save).
pub fn rows(
    saves: &[Measured],
    seen: &Seen,
    skew: i64,
    read: &dyn Fn(&Note) -> Option<Listed>,
) -> Vec<Row> {
    let mut out: Vec<Row> = saves
        .iter()
        .map(|m| {
            let e = &m.entry;
            let user_id = e.user_id as u32;
            let kept = seen
                .get(&(e.title_id.clone(), user_id))
                .cloned()
                .unwrap_or_default();
            // The newest backup: whether it is of the save as it is now, and whether its own
            // note said so.
            let newest = kept.backup.as_ref().map(|b| {
                let was = read(&b.note);
                (b, holds(m, b, was, skew), was.is_some())
            });
            let state = match newest {
                None => State::None,
                Some((_, false, _)) => State::Old,
                // An emulator's save is plain files, in the backup too.
                Some(_) if layout::platform_of(e).is_none() => State::Ok,
                Some((b, ..)) => match &kept.openable {
                    // The copy made with that very backup: nothing more to ask.
                    Some(copy) if copy == b || holds(m, copy, read(&copy.note), skew) => State::Ok,
                    _ => State::Sealed,
                },
            };
            let by = match newest {
                Some(_) if m.now.is_none() || e.mtime <= 0 => By::Nothing,
                Some((_, _, true)) => By::Note,
                Some((_, _, false)) => By::Time,
                None => By::Nothing,
            };
            Row {
                title_id: e.title_id.clone(),
                user_id,
                state,
                changed_at: e.mtime,
                backup_at: kept.backup.as_ref().and_then(|b| b.at),
                by,
            }
        })
        .collect();
    let rank = |s: State| match s {
        State::None => 0,
        State::Old => 1,
        State::Sealed => 2,
        State::Ok => 3,
    };
    out.sort_by(|a, b| {
        rank(a.state)
            .cmp(&rank(b.state))
            .then_with(|| a.title_id.cmp(&b.title_id))
            .then_with(|| a.user_id.cmp(&b.user_id))
    });
    out
}

/// What was found on the PS5's own drives.
#[derive(Default)]
pub struct OnConsole {
    pub seen: Seen,
    pub unread: Vec<Unread>,
    /// Drives with backups that are not counted (the M.2).
    pub not_counted: Vec<String>,
    /// The kind of each place that was looked at.
    pub looked: Vec<&'static str>,
}

impl OnConsole {
    fn miss(&mut self, kind: &'static str, place: &str, why: String) {
        self.unread.push(Unread {
            place: place.to_string(),
            why,
            kind,
        });
    }

    fn not_counted(&mut self, drive: &str) {
        if !self.not_counted.iter().any(|d| d == drive) {
            self.not_counted.push(drive.to_string());
        }
    }
}

/// What the PS5's own drives keep of `saves`: the copies on the chosen `drives`
/// (`save_backup_console`), and the backups made to the USB save path `usb`.
///
/// The internal storage goes with a reset, and so does what it holds. The M.2 drive can go too,
/// so it is not counted either, and named instead. A USB save path whose folder is not there
/// holds no backup only when its drive is in: with the drive out, nothing is known of it.
pub fn seen_on_console(
    c: &dyn Drive,
    drives: &[String],
    usb: Option<(&str, i64)>,
    saves: &[SaveEntry],
    here: Option<&str>,
    now: i64,
) -> OnConsole {
    let mut out = OnConsole::default();
    for drive in drives {
        if drive == console::INTERNAL {
            continue;
        }
        if console::on_m2(drive) {
            out.not_counted(console::M2);
            continue;
        }
        match console::check_drive(c, drive).and_then(|()| console::root_of(drive)) {
            Ok(root) => {
                let note_at = |rel: &str| {
                    about::file_of(&layout::join(&root, rel)).map_or(Note::None, Note::Console)
                };
                let list = |rel: &str| c.list(&layout::join(&root, rel));
                add(&mut out.seen, seen_in(&list, here, now, &note_at));
                out.looked.push(PS5_DRIVE);
            }
            Err(e) => out.miss(PS5_DRIVE, drive, e),
        }
    }
    let Some((usb, offset_min)) = usb else {
        return out;
    };
    let usb = usb.trim().trim_end_matches('/');
    let Some(drive) = console::drive_of(usb) else {
        return out;
    };
    if console::on_m2(usb) {
        out.not_counted(console::M2);
        return out;
    }
    match c.list(usb) {
        Ok(_) => {
            add(&mut out.seen, seen_on_usb(c, usb, offset_min, saves, now));
            out.looked.push(USB_SAVE_PATH);
        }
        // No such folder. With its drive in, nothing was ever saved there. With the drive out,
        // the folder is missing whatever the drive holds.
        Err(e) if ps5upload_core::fs_ops::is_not_found(&e) => match c.volumes() {
            Ok(vols) if vols.iter().any(|v| v.path == drive && !v.is_placeholder) => {
                out.looked.push(USB_SAVE_PATH)
            }
            Ok(_) => out.miss(
                USB_SAVE_PATH,
                usb,
                format!("{drive} is not plugged in or not mounted"),
            ),
            Err(e) => out.miss(USB_SAVE_PATH, usb, e),
        },
        Err(e) => out.miss(USB_SAVE_PATH, usb, e),
    }
    out
}

#[derive(Deserialize)]
pub struct CheckBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    /// The app's USB save path on the PS5 (Settings), where Save to USB puts backups.
    #[serde(default)]
    pub usb: Option<String>,
    /// How far the app's clock is ahead of UTC, in minutes: those backups are named in its time.
    #[serde(default)]
    pub utc_offset_min: i64,
    /// The folder the app last kept whole-PS5 backups in.
    #[serde(default)]
    pub folder: Option<String>,
}

/// What the check found.
#[derive(Debug, Serialize)]
pub struct Answer {
    pub saves: Vec<Row>,
    pub unread: Vec<Unread>,
    /// The PS5's drives whose backups are not counted because a reset can take them too: its
    /// M.2 drive, when backups go there.
    pub not_counted: Vec<String>,
    /// Why the PS5's clock could not be read; null when it was. A backup that does not note what
    /// the save was is then compared by this computer's clock alone.
    pub clock_unread: Option<String>,
}

/// `POST /api/save-backup/reset-check` `{addr, usb?, utc_offset_min?, folder?}` — what a reset of
/// the PS5 would do to each save: `{saves: [{title_id, user_id, state, changed_at, backup_at}],
/// unread: [{place, why}], not_counted: [drive], clock_unread}`, `state` one of `none` (no backup
/// away from the PS5), `old` (changed after it), `sealed` (no copy for other PS5s) and `ok`.
/// `not_counted`: drives of the PS5 whose backups are left out because a reset can take them too
/// (the M.2). `clock_unread`: why the PS5's clock could not be read, else null. It changes
/// nothing.
pub async fn post_check(Json(b): Json<CheckBody>) -> Response {
    match tokio::task::spawn_blocking(move || check(&b)).await {
        Ok(Ok(answer)) => Json(answer).into_response(),
        Ok(Err(e)) => {
            crate::log_warn!(
                "save reset check: not done: {}",
                crate::save_copy::brief(&e)
            );
            json_error(StatusCode::BAD_GATEWAY, e)
        }
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// How far the PS5's clock is ahead of this computer's, in seconds (less when behind). This
/// computer's is read once the PS5 answered and rounded up, the PS5's comes in whole seconds:
/// what is off is off towards "the backup was made earlier", never later.
fn clock_skew(host: &str) -> Result<i64, String> {
    let ps5 = ps5upload_core::sys_time::ps5_time_get(host).map_err(|e| format!("{e:#}"))?;
    let ps5 = ps5
        .to_unix_seconds()
        .ok_or_else(|| "the PS5 did not give its date and time".to_string())?;
    Ok(ps5 - local::now_ms().div_ceil(1000) as i64)
}

/// What the backup whose note is at `note` says the save was.
fn read_note(c: &dyn Drive, note: &Note) -> Option<Listed> {
    let text = match note {
        Note::None => return None,
        Note::Zip(zip) => return about::listed_at(zip),
        Note::Server(rel) => crate::save_backup_server::read_text(rel).ok()?,
        Note::Console(path) => String::from_utf8(c.read(path).ok()?).ok()?,
    };
    about::listed_in(&about::note_in(&text)?)
}

fn check(b: &CheckBody) -> Result<Answer, String> {
    let host = b.addr.trim();
    // The whole list: a save it leaves out would not be missed by anyone.
    let listed: Vec<SaveEntry> = local::list_all_saves(host)?
        .into_iter()
        .filter(crate::emulator_saves::backs_up)
        .collect();
    let saves = measured(listed, &|path| local::folder_entries(host, path))?;
    let entries: Vec<SaveEntry> = saves.iter().map(|m| m.entry.clone()).collect();
    let (skew, clock_unread) = match clock_skew(host) {
        Ok(skew) => (skew, None),
        Err(e) => (0, Some(e)),
    };
    let now = (local::now_ms() / 1000) as i64;
    let id = local::console_identity_last(host);
    let here = id.as_deref();
    let mut seen = Seen::new();
    let mut unread = Vec::new();
    // The kind of each place that was looked at.
    let mut looked: Vec<&'static str> = Vec::new();
    let mut miss = |kind: &'static str, place: &str, why: String| {
        unread.push(Unread {
            place: place.to_string(),
            why,
            kind,
        })
    };
    for dir in local::settings().read_dirs() {
        match std::fs::read_dir(&dir) {
            Ok(_) => {
                let note_at = |rel: &str| Note::Zip(local::local_path(&dir, rel));
                add(
                    &mut seen,
                    seen_in(&local::local_list(&dir), here, now, &note_at),
                );
                looked.push(BACKUP_FOLDER);
            }
            Err(e) => miss(BACKUP_FOLDER, &dir, e.to_string()),
        }
    }
    if crate::save_backup_server::configured() {
        let note_at = |rel: &str| about::file_of(rel).map_or(Note::None, Note::Server);
        match crate::save_backup_server::look(|list| seen_in(list, here, now, &note_at)) {
            Ok(s) => {
                add(&mut seen, s);
                looked.push(NETWORK_SHARE);
            }
            Err(e) => miss(
                NETWORK_SHARE,
                &crate::save_backup_server::settings().target,
                e,
            ),
        }
    }
    let c = console::Live(host);
    let offset_min = b.utc_offset_min.clamp(-14 * 60, 14 * 60);
    let usb = b.usb.as_deref().map(|usb| (usb, offset_min));
    let on_console = seen_on_console(&c, &console::chosen_drives(), usb, &entries, here, now);
    add(&mut seen, on_console.seen);
    unread.extend(on_console.unread);
    looked.extend(on_console.looked);
    if let Some(folder) = b.folder.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
        for (root, made) in crate::console_backup::backups_of(Path::new(folder), host, here) {
            add(&mut seen, seen_whole(&root, &made, now));
            looked.push(WHOLE_BACKUP);
        }
    }
    let answer = Answer {
        saves: rows(&saves, &seen, skew, &|note| read_note(&c, note)),
        unread,
        not_counted: on_console.not_counted,
        clock_unread,
    };
    // One line for the whole check, and the same numbers for the bug report.
    let summary = Summary::of(&answer, &looked, skew, local::now_ms());
    crate::log_info!("{}", summary.line());
    *last_check().lock().unwrap_or_else(|e| e.into_inner()) = Some(summary);
    Ok(answer)
}

/// What a check found, in numbers: its one line in the engine log, and the bug report's part
/// (`/api/diag/features`). No save, no user and no place is named: places are counted by kind.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Summary {
    pub at_ms: u64,
    pub saves: usize,
    pub none: usize,
    pub old: usize,
    pub sealed: usize,
    pub ok: usize,
    /// How many were told by what their newest backup notes of the save, and by its time.
    pub by_note: usize,
    pub by_time: usize,
    /// The places looked at, and those that could not be read: how many of each kind.
    pub looked: BTreeMap<&'static str, usize>,
    pub unread: BTreeMap<&'static str, usize>,
    pub m2_not_counted: bool,
    /// Seconds the PS5's clock is ahead of this computer's (less than 0: behind), which the
    /// backups' times were moved by. None: the PS5's clock could not be read.
    pub clock_ahead_s: Option<i64>,
}

/// How many there are of each kind.
fn by_kind(kinds: impl Iterator<Item = &'static str>) -> BTreeMap<&'static str, usize> {
    let mut out = BTreeMap::new();
    for kind in kinds {
        *out.entry(kind).or_insert(0) += 1;
    }
    out
}

impl Summary {
    fn of(answer: &Answer, looked: &[&'static str], skew: i64, at_ms: u64) -> Summary {
        let state = |s: State| answer.saves.iter().filter(|r| r.state == s).count();
        let by = |b: By| answer.saves.iter().filter(|r| r.by == b).count();
        Summary {
            at_ms,
            saves: answer.saves.len(),
            none: state(State::None),
            old: state(State::Old),
            sealed: state(State::Sealed),
            ok: state(State::Ok),
            by_note: by(By::Note),
            by_time: by(By::Time),
            looked: by_kind(looked.iter().copied()),
            unread: by_kind(answer.unread.iter().map(|u| u.kind)),
            m2_not_counted: !answer.not_counted.is_empty(),
            clock_ahead_s: answer.clock_unread.is_none().then_some(skew),
        }
    }

    /// The check's one line in the engine log.
    fn line(&self) -> String {
        let kinds = |m: &BTreeMap<&'static str, usize>| match m.is_empty() {
            true => "nothing".to_string(),
            false => m
                .iter()
                .map(|(kind, n)| format!("{n} {kind}"))
                .collect::<Vec<_>>()
                .join(", "),
        };
        let clock = match self.clock_ahead_s {
            Some(s) if s < 0 => format!(
                "the PS5's clock is {} s behind this computer's, applied",
                -s
            ),
            Some(s) => format!("the PS5's clock is {s} s ahead of this computer's, applied"),
            None => "the PS5's clock could not be read, times compared as they are".to_string(),
        };
        format!(
            "save reset check: {} save(s): {} with no backup, {} maybe older than the save, {} without a copy for other PS5s, {} backed up; told by a backup's own note: {}, by its time: {}; looked at: {}; could not read: {}; M.2 drive left out: {}; {clock}",
            self.saves,
            self.none,
            self.old,
            self.sealed,
            self.ok,
            self.by_note,
            self.by_time,
            kinds(&self.looked),
            kinds(&self.unread),
            match self.m2_not_counted {
                true => "yes",
                false => "no",
            },
        )
    }
}

fn last_check() -> &'static std::sync::Mutex<Option<Summary>> {
    static LAST: std::sync::OnceLock<std::sync::Mutex<Option<Summary>>> =
        std::sync::OnceLock::new();
    LAST.get_or_init(Default::default)
}

/// The bug report's part: the last check since the engine started, or null.
pub(crate) fn diag_summary() -> Value {
    serde_json::json!(*last_check().lock().unwrap_or_else(|e| e.into_inner()))
}

/// What the whole-PS5 backup `made` in `root` keeps: the saves whose files are really there.
fn seen_whole(root: &Path, made: &[crate::console_backup::SavedGame], now: i64) -> Seen {
    let mut out = Seen::new();
    for s in made {
        let Some(zip) = crate::console_backup::zip_of(root, s) else {
            continue;
        };
        let size = std::fs::metadata(&zip).map(|m| m.len()).unwrap_or(0);
        let at = parse_backup_name(&s.title_id, &s.file).and_then(|(_, stamp)| seconds(&stamp));
        let Some(at) = at.filter(|_| counts(&s.file, size)) else {
            continue;
        };
        let backup = Backup {
            at: made_at(at, now),
            local_time: false,
            note: Note::Zip(zip.clone()),
        };
        let kept = out.entry((s.title_id.clone(), s.user_id)).or_default();
        newer(&mut kept.backup, backup.clone());
        if crate::save_openable::beside(&zip, &s.title_id).is_some() {
            newer(&mut kept.openable, backup);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::save_backup_console::tests::{vol, Fake};
    use crate::save_layout::tests::Tree;
    use serde_json::json;
    use std::cell::Cell;

    const T: &str = "PPSA01234";
    const HERE: &str = "F8461C0A0B01";
    /// Well after every backup the tests name.
    const NOW: i64 = 1_900_000_000;

    fn save(title: &str, user: u32, mtime: i64) -> SaveEntry {
        SaveEntry {
            title_id: title.into(),
            user_id: user as i32,
            path: format!("/user/home/{user:08x}/savedata_prospero/{title}"),
            size: 1,
            mtime,
            kind: "ps5".into(),
        }
    }

    /// `e`, measured as what the saves list says of it.
    fn as_listed(e: SaveEntry) -> Measured {
        let now = Some(Listed {
            mtime: e.mtime,
            size: e.size,
            fingerprint: 0,
        });
        Measured { entry: e, now }
    }

    fn at(stamp: &str) -> i64 {
        seconds(stamp).unwrap()
    }

    /// No backup says what its save was.
    fn silent(_: &Note) -> Option<Listed> {
        None
    }

    fn no_note(_: &str) -> Note {
        Note::None
    }

    /// The state of the one save of `T`, user 1.
    fn state_of(
        e: SaveEntry,
        seen: &Seen,
        skew: i64,
        read: &dyn Fn(&Note) -> Option<Listed>,
    ) -> Row {
        rows(&[as_listed(e)], seen, skew, read).remove(0)
    }

    #[test]
    fn a_stamp_is_the_time_the_backups_are_named_with() {
        for ms in [0u64, 951_782_400_000, 1_798_653_571_000] {
            assert_eq!(seconds(&local::stamp(ms)), Some(ms as i64 / 1000), "{ms}");
        }
        assert_eq!(seconds("2026-13-01_000000"), None);
        assert_eq!(seconds("my copy"), None);
    }

    /// What a reset would lose is told apart from what only another PS5 couldn't use; a backup
    /// from before the save last changed is not taken for one of it.
    #[test]
    fn each_save_is_told_by_its_newest_backup() {
        let day = "2026-12-01_101500";
        let tree = Tree::with(&[
            "PPSA00001/PPSA00001_user00000001_2026-12-01_101500.zip",
            "PPSA00001/Decrypted/PPSA00001_user00000001_2026-12-01_101500_decrypted.zip",
            "PPSA00002/PPSA00002_user00000001_2026-12-01_101500.zip",
            "PPSA00003/PPSA00003_user00000001_2026-12-01_101500.zip",
            "PPSA00003/Decrypted/PPSA00003_user00000001_2026-11-01_101500_decrypted.zip",
            "PPSA00004/PPSA00004_user00000001_2026-12-01_101500.zip",
            "PPSA00004/Decrypted/PPSA00004_user00000001_2026-12-01_101500_decrypted.zip",
            // Another PS5's backup, and another user's, are not this save's.
            "PPSA00005/PS5-AAAA/PPSA00005_user00000001_2026-12-01_101500.zip",
            "PPSA00005/PPSA00005_user00000002_2026-12-01_101500.zip",
        ]);
        let seen = seen_in(&|r| tree.list(r), Some(HERE), NOW, &no_note);
        let changed = at(day) - 60;
        let mut saves: Vec<SaveEntry> = (1..=5)
            .map(|n| save(&format!("PPSA0000{n}"), 1, changed))
            .collect();
        saves[3].mtime = at(day) + 1;
        let saves: Vec<Measured> = saves.into_iter().map(as_listed).collect();
        let got: Vec<(String, State)> = rows(&saves, &seen, 0, &silent)
            .into_iter()
            .map(|r| (r.title_id, r.state))
            .collect();
        assert_eq!(
            got,
            [
                ("PPSA00005".to_string(), State::None),
                ("PPSA00004".to_string(), State::Old),
                ("PPSA00002".to_string(), State::Sealed),
                // Its copy is of an older version of the save.
                ("PPSA00003".to_string(), State::Sealed),
                ("PPSA00001".to_string(), State::Ok),
            ]
        );
    }

    /// A place holding `files`.
    fn tree(files: &[String]) -> Tree {
        Tree(files.iter().map(|f| (f.clone(), 1)).collect())
    }

    /// One backup of `T`, user 1, made at `stamp` (and its copy for other PS5s), in a folder.
    fn one_backup(stamp: &str) -> Tree {
        tree(&[
            format!("{T}/{T}_user00000001_{stamp}.zip"),
            format!("{T}/Decrypted/{T}_user00000001_{stamp}_decrypted.zip"),
        ])
    }

    /// A backup's time is this computer's clock, a save's the PS5's. With the PS5's clock five
    /// minutes behind, a save changed four minutes after its backup carries a time before the
    /// backup's, and read as backed up. The backup's time is taken into the PS5's clock first.
    #[test]
    fn a_save_changed_after_its_backup_is_old_whatever_the_ps5s_clock_says() {
        let tree = one_backup("2026-12-01_200000");
        let seen = seen_in(&|r| tree.list(r), Some(HERE), NOW, &no_note);
        let backed_up = at("2026-12-01_200000");
        // Four minutes later, written down by a clock five minutes behind.
        let changed = save(T, 1, backed_up + 240 - 300);
        assert_eq!(
            state_of(changed.clone(), &seen, -300, &silent).state,
            State::Old
        );
        // The clocks agreeing, that time is before the backup.
        assert_eq!(state_of(changed, &seen, 0, &silent).state, State::Ok);
        // A PS5 an hour ahead (a wrong daylight-saving switch): a save from before the backup
        // is not called changed for it.
        let before = save(T, 1, backed_up - 60 + 3600);
        assert_eq!(
            state_of(before.clone(), &seen, 3600, &silent).state,
            State::Ok
        );
        assert_eq!(state_of(before, &seen, 0, &silent).state, State::Old);
    }

    /// A backup named while the computer's clock ran ahead covered every later change of its
    /// save for good. It is a backup, but its name says nothing: the save is not called backed
    /// up as it is, and no time of 1970 (or of next year) is shown for it.
    #[test]
    fn a_backup_dated_in_the_future_covers_nothing() {
        let tree = one_backup("2027-12-01_200000");
        let now = at("2026-12-01_200000");
        let seen = seen_in(&|r| tree.list(r), Some(HERE), now, &no_note);
        let row = state_of(save(T, 1, now - 3600), &seen, 0, &silent);
        assert_eq!((row.state, row.backup_at), (State::Old, None));
        // A real one beside it decides, and is the time shown.
        let mut both = one_backup("2026-12-01_190000");
        both.0.extend(one_backup("2027-12-01_200000").0);
        let seen = seen_in(&|r| both.list(r), Some(HERE), now, &no_note);
        let row = state_of(save(T, 1, now - 7200), &seen, 0, &silent);
        assert_eq!(
            (row.state, row.backup_at),
            (State::Ok, Some(at("2026-12-01_190000")))
        );
        // A clock that is a little ahead is no reason: up to a day counts.
        let tree = one_backup("2026-12-02_100000");
        let seen = seen_in(&|r| tree.list(r), Some(HERE), now, &no_note);
        assert_eq!(
            state_of(save(T, 1, now), &seen, 0, &silent).state,
            State::Ok
        );
    }

    /// An empty file under a backup's name is no backup, and the copy kept of a save right
    /// before a restore, a shared save or a copy replaced it holds the save from before.
    #[test]
    fn an_empty_zip_and_a_copy_from_before_a_restore_are_no_backup() {
        let name = |end: &str| format!("{T}/{T}_user00000001_2026-12-01_101500{end}.zip");
        let mut empty = tree(&[name("")]);
        empty.0.insert(name(""), 0);
        let e = save(T, 1, at("2026-12-01_101500") - 60);
        let state = |place: &Tree| {
            let seen = seen_in(&|r| place.list(r), Some(HERE), NOW, &no_note);
            state_of(e.clone(), &seen, 0, &silent).state
        };
        assert_eq!(state(&empty), State::None);
        for tag in [
            "beforerestore",
            "beforeshare",
            "beforecopy",
            "beforeconvert",
            "beforeps",
        ] {
            let only = tree(&[name(&format!("_{tag}"))]);
            assert_eq!(state(&only), State::None, "{tag}");
        }
        // The other kinds are backups of the save as it was left.
        for end in ["", "_snap", "_copysource", "_syncconflict"] {
            assert_eq!(state(&tree(&[name(end)])), State::Sealed, "{end}");
        }
        // One from before a restore beside a real, older one: the real one decides.
        let both = tree(&[
            name("_beforerestore"),
            format!("{T}/{T}_user00000001_2026-11-01_101500.zip"),
        ]);
        assert_eq!(state(&both), State::Old);
    }

    /// A backup that notes what the save was decides by that alone: the same time and size now
    /// is the same save, whatever the two clocks say, and another is a changed save even when
    /// the backup's time is later than the save's.
    #[test]
    fn a_backup_that_says_what_the_save_was_decides_by_that() {
        let tree = one_backup("2026-12-01_200000");
        let note_at = |rel: &str| Note::Server(rel.to_string());
        let seen = seen_in(&|r| tree.list(r), Some(HERE), NOW, &note_at);
        let backed_up = at("2026-12-01_200000");
        let reads = Cell::new(0);
        let reads = &reads;
        let says = |was: Listed| {
            move |note: &Note| {
                reads.set(reads.get() + 1);
                assert_eq!(
                    note,
                    &Note::Server(format!("{T}/{T}_user00000001_2026-12-01_200000.zip"))
                );
                Some(was)
            }
        };
        let e = |mtime: i64, size: i64| SaveEntry {
            size,
            ..save(T, 1, mtime)
        };
        let was = Listed {
            mtime: backed_up + 86_400,
            size: 7,
            fingerprint: 0,
        };
        // The save's time is a day after the backup's (the PS5's clock is far ahead), and the
        // PS5 is said to be a year behind: it is the save the backup noted, so it is backed up.
        for skew in [0, -31_536_000, 31_536_000] {
            let row = state_of(e(was.mtime, 7), &seen, skew, &says(was));
            assert_eq!(row.state, State::Ok, "{skew}");
        }
        // The copy for other PS5s is of that very backup: one read, not two.
        assert_eq!(reads.get(), 3);
        // Another time or another size is another save, though the backup is the later one.
        let earlier = Listed {
            mtime: backed_up - 3600,
            size: 7,
            fingerprint: 0,
        };
        assert_eq!(
            state_of(e(earlier.mtime, 7), &seen, 0, &says(earlier)).state,
            State::Ok
        );
        let rewritten = e(earlier.mtime + 1, 7);
        assert_eq!(
            state_of(rewritten, &seen, 0, &says(earlier)).state,
            State::Old
        );
        let grown = e(earlier.mtime, 8);
        assert_eq!(state_of(grown, &seen, 0, &says(earlier)).state, State::Old);
        // Without the note the same backup would cover both.
        assert_eq!(
            state_of(e(earlier.mtime + 1, 7), &seen, 0, &silent).state,
            State::Ok
        );
    }

    /// A game with two save images, backed up. Then the PS5's clock is set back an hour and the
    /// older image is saved to again: the newest time among the files and their sizes are what
    /// the backup noted, and the backup is the later one by either clock. Every file's own time
    /// is in what the backup noted, so the save is still told as changed.
    #[test]
    fn a_save_written_after_the_clock_was_set_back_is_not_called_backed_up() {
        let image = |name: &str, mtime: i64| json!({ "name": name, "kind": "file", "size": 64, "mtime": mtime });
        let backed_up = at("2026-12-01_200000");
        let then = vec![
            image("sdimg_slot1", backed_up - 600),
            image("sdimg_slot2", backed_up - 7200),
        ];
        // Half an hour after the backup, by a clock an hour back.
        let later = vec![
            image("sdimg_slot1", backed_up - 600),
            image("sdimg_slot2", backed_up - 1800),
        ];
        let was = about::listed_of(&then);
        let tree = one_backup("2026-12-01_200000");
        let note_at = |rel: &str| Note::Server(rel.to_string());
        let seen = seen_in(&|r| tree.list(r), Some(HERE), NOW, &note_at);
        let state = |files: &Vec<Value>| {
            let listed = save(T, 1, backed_up - 600);
            let saves = measured(vec![listed], &|_| Ok(files.clone())).unwrap();
            rows(&saves, &seen, 0, &|_| Some(was))[0].state
        };
        assert_eq!(state(&then), State::Ok);
        assert_eq!(state(&later), State::Old);
    }

    /// The check's one line in the engine log, and the same numbers for the bug report: how many
    /// saves in each state, how many were told by a backup's own note and how many by its time,
    /// the places by kind, and what was done about the two clocks. No save's name, no user and
    /// no folder of someone's computer: the bug report is posted in public.
    #[test]
    fn the_check_says_in_one_line_what_it_found() {
        let stamp = "2026-12-01_200000";
        let files: Vec<String> = ["PPSA00001", "PPSA00002", "PPSA00004"]
            .iter()
            .flat_map(|t| {
                [
                    format!("{t}/{t}_user00000001_{stamp}.zip"),
                    format!("{t}/Decrypted/{t}_user00000001_{stamp}_decrypted.zip"),
                ]
            })
            .collect();
        let place = tree(&files);
        let note_at = |rel: &str| Note::Server(rel.to_string());
        let seen = seen_in(&|r| place.list(r), Some(HERE), NOW, &note_at);
        // 1: its backup notes what the save was. 2: a backup from before 14.0.21, by its time.
        // 3: no backup. 4: its folder could not be listed.
        let mut saves: Vec<Measured> = (1..=4)
            .map(|n| as_listed(save(&format!("PPSA0000{n}"), 1, at(stamp) - 60)))
            .collect();
        saves[3].now = None;
        let was = saves[0].now;
        let read = |note: &Note| match note {
            Note::Server(rel) if rel.starts_with("PPSA00001/") => was,
            _ => None,
        };
        let rows = rows(&saves, &seen, 0, &read);
        let told: Vec<(&str, State, By)> = rows
            .iter()
            .map(|r| (r.title_id.as_str(), r.state, r.by))
            .collect();
        assert_eq!(
            told,
            [
                ("PPSA00003", State::None, By::Nothing),
                ("PPSA00004", State::Old, By::Nothing),
                ("PPSA00001", State::Ok, By::Note),
                ("PPSA00002", State::Ok, By::Time),
            ]
        );
        // How it was told is the engine's own: the app gets the rows as before.
        assert!(serde_json::to_value(&rows[2]).unwrap().get("by").is_none());
        let mut answer = Answer {
            saves: rows,
            unread: vec![Unread {
                place: "/home/alex/save backups".into(),
                why: "permission denied".into(),
                kind: BACKUP_FOLDER,
            }],
            not_counted: vec![console::M2.to_string()],
            clock_unread: None,
        };
        let looked = [
            BACKUP_FOLDER,
            NETWORK_SHARE,
            PS5_DRIVE,
            PS5_DRIVE,
            WHOLE_BACKUP,
        ];
        let summary = Summary::of(&answer, &looked, -300, 7);
        assert_eq!(
            summary.line(),
            "save reset check: 4 save(s): 1 with no backup, 1 maybe older than the save, 0 without a copy for other PS5s, 2 backed up; told by a backup's own note: 1, by its time: 1; looked at: 2 PS5 drive, 1 backup folder, 1 network share, 1 whole-PS5 backup; could not read: 1 backup folder; M.2 drive left out: yes; the PS5's clock is 300 s behind this computer's, applied"
        );
        let json = serde_json::to_value(&summary).unwrap();
        assert_eq!(
            (&json["by_note"], &json["by_time"], &json["clock_ahead_s"]),
            (&json!(1), &json!(1), &json!(-300))
        );
        assert_eq!(json["unread"], json!({ "backup folder": 1 }));
        for text in [summary.line(), json.to_string()] {
            assert!(!text.contains("alex") && !text.contains("PPSA"), "{text}");
        }
        // A clock that could not be read is said, and nothing is called applied.
        answer.clock_unread = Some("timed out".into());
        answer.not_counted.clear();
        answer.unread.clear();
        let summary = Summary::of(&answer, &[], 0, 7);
        assert!(
            summary.line().ends_with(
                "looked at: nothing; could not read: nothing; M.2 drive left out: no; the PS5's clock could not be read, times compared as they are"
            ),
            "{}",
            summary.line()
        );
        assert_eq!(
            serde_json::to_value(&summary).unwrap()["clock_ahead_s"],
            Value::Null
        );
    }

    /// At most two notes are read for a save: its newest backup's, and that of its newest backup
    /// with a copy for other PS5s when that is an older one.
    #[test]
    fn at_most_two_notes_are_read_for_a_save() {
        let mut tree = one_backup("2026-11-01_101500");
        for day in ["02", "03", "04"] {
            let later = format!("{T}/{T}_user00000001_2026-12-{day}_101500.zip");
            tree.0.insert(later, 1);
        }
        let note_at = |rel: &str| Note::Server(rel.to_string());
        let seen = seen_in(&|r| tree.list(r), Some(HERE), NOW, &note_at);
        let was = Listed {
            mtime: 5,
            size: 1,
            fingerprint: 0,
        };
        let read = Cell::new(Vec::new());
        let says = |note: &Note| {
            let mut all = read.take();
            all.push(note.clone());
            read.set(all);
            Some(was)
        };
        assert_eq!(state_of(save(T, 1, 5), &seen, 0, &says).state, State::Ok);
        let name = |stamp: &str| Note::Server(format!("{T}/{T}_user00000001_{stamp}.zip"));
        assert_eq!(
            read.take(),
            [name("2026-12-04_101500"), name("2026-11-01_101500")]
        );
        // The newest is of another save: nothing more is asked.
        let asked = Cell::new(0);
        let other = |_: &Note| {
            asked.set(asked.get() + 1);
            Some(Listed {
                mtime: 4,
                size: 1,
                fingerprint: 0,
            })
        };
        assert_eq!(state_of(save(T, 1, 5), &seen, 0, &other).state, State::Old);
        assert_eq!(asked.get(), 1);
    }

    /// A save whose time is not known, or that could not be measured, is never called backed up.
    #[test]
    fn a_save_without_a_time_is_never_called_backed_up() {
        let tree = one_backup("2026-12-01_200000");
        let seen = seen_in(&|r| tree.list(r), Some(HERE), NOW, &no_note);
        assert_eq!(state_of(save(T, 1, 0), &seen, 0, &silent).state, State::Old);
        // Nor by a note that says "time 0" too.
        let zero = |_: &Note| {
            Some(Listed {
                mtime: 0,
                size: 1,
                fingerprint: 0,
            })
        };
        assert_eq!(state_of(save(T, 1, 0), &seen, 0, &zero).state, State::Old);
        let unmeasured = Measured {
            entry: save(T, 1, 5),
            now: None,
        };
        assert_eq!(rows(&[unmeasured], &seen, 0, &silent)[0].state, State::Old);
        // With no backup it is none, as any other.
        assert_eq!(
            state_of(save(T, 1, 0), &Seen::new(), 0, &silent).state,
            State::None
        );
    }

    /// A helper from before 13.1.41 lists a PS5 save with its folder's time, which stays where
    /// it was when a game rewrites its image in place. The save's files are listed, and the
    /// newest of them counts.
    #[test]
    fn a_ps5_saves_time_is_its_newest_files() {
        let files = |_: &str| {
            Ok(vec![
                json!({ "name": "sdimg_sce_sdmemory", "kind": "file", "size": 70, "mtime": 200 }),
                json!({ "name": "sdimg_sce_bu_sce_sdmemory", "kind": "file", "size": 30, "mtime": 150 }),
                json!({ "name": "sce_sys", "kind": "dir", "size": 9, "mtime": 900 }),
            ])
        };
        let got = measured(vec![save(T, 1, 100)], &files).unwrap();
        assert_eq!(got[0].entry.mtime, 200);
        assert_eq!(got[0].now.map(|l| (l.mtime, l.size)), Some((200, 100)));
        // A helper that says it right is believed: its time counts when it is the later one.
        let got = measured(vec![save(T, 1, 300)], &files).unwrap();
        assert_eq!((got[0].entry.mtime, got[0].now.unwrap().mtime), (300, 200));
        // So a backup from between the two times, which covered the save by its folder's time,
        // does not cover it; one from after the newest file does.
        let by_folder = [as_listed(save(T, 1, 100))];
        let by_files = measured(vec![save(T, 1, 100)], &files).unwrap();
        let state = |saves: &[Measured], made_at_secs: u64| {
            let place = one_backup(&local::stamp(made_at_secs * 1000));
            let seen = seen_in(&|r| place.list(r), Some(HERE), NOW, &no_note);
            rows(saves, &seen, 0, &silent)[0].state
        };
        assert_eq!(state(&by_folder, 150), State::Ok);
        assert_eq!(state(&by_files, 150), State::Old);
        assert_eq!(state(&by_files, 250), State::Ok);
    }

    /// A save whose folder can't be listed is not called backed up, whatever its backups say; a
    /// PS5 that is gone ends the check. An emulator's save is measured by the saves list alone.
    #[test]
    fn a_save_whose_folder_cant_be_read_is_not_called_backed_up() {
        let denied = |_: &str| Err("fs_list_dir_opendir_errno_13".to_string());
        let got = measured(vec![save(T, 1, 100)], &denied).unwrap();
        assert_eq!((got[0].entry.mtime, got[0].now), (100, None));
        let place = one_backup("2026-12-01_200000");
        let seen = seen_in(&|r| place.list(r), Some(HERE), NOW, &no_note);
        assert_eq!(rows(&got, &seen, 0, &silent)[0].state, State::Old);
        let gone = |_: &str| Err("the PS5 isn't answering".to_string());
        assert!(measured(vec![save(T, 1, 100)], &gone).is_err());
        let mut emulator = save("PPSA99008", 1, 5);
        emulator.kind = crate::emulator_saves::KIND.into();
        emulator.size = 9;
        let got = measured(vec![emulator], &|_| panic!("listed")).unwrap();
        assert_eq!(
            got[0].now,
            Some(Listed {
                mtime: 5,
                size: 9,
                fingerprint: 0
            })
        );
    }

    #[test]
    fn a_backup_on_usb_counts_in_the_time_it_is_named_with() {
        let fake = crate::save_backup_console::tests::with_m2();
        let base = "/mnt/usb0/saves";
        let dir = format!("{base}/{T}/Al-00000001/2026-12-01_101500");
        fake.files
            .borrow_mut()
            .insert(format!("{dir}/{T}.zip"), b"z".to_vec());
        let saves = [save(T, 1, 0)];
        let seen = seen_on_usb(&fake, base, 60, &saves, NOW);
        let kept = seen[&(T.to_string(), 1)].clone();
        let backup = kept.backup.unwrap();
        assert_eq!(backup.at, Some(at("2026-12-01_091500")));
        assert!(backup.local_time);
        assert_eq!((backup.note, kept.openable), (Note::None, None));
        fake.files
            .borrow_mut()
            .insert(format!("{dir}/{T}_decrypted.zip"), b"z".to_vec());
        fake.files
            .borrow_mut()
            .insert(format!("{dir}/{T}.about.json"), b"{}".to_vec());
        let kept = seen_on_usb(&fake, base, 60, &saves, NOW)[&(T.to_string(), 1)].clone();
        assert_eq!(kept.openable, kept.backup);
        assert_eq!(
            kept.backup.unwrap().note,
            Note::Console(format!("{dir}/{T}.about.json"))
        );
    }

    /// A USB backup is named in the local time of the device that made it, and the time zone of
    /// the device that asks is taken off: after a daylight-saving change, a save made up to an
    /// hour after the backup read as covered. One without a note only covers a save from two
    /// hours before it or earlier; one with a note decides by that.
    #[test]
    fn a_usb_backup_without_a_note_covers_only_what_is_well_before_it() {
        let fake = crate::save_backup_console::tests::with_m2();
        let dir = format!("/mnt/usb0/saves/{T}/Al-00000001/2026-12-01_101500");
        for name in [format!("{T}.zip"), format!("{T}_decrypted.zip")] {
            fake.files
                .borrow_mut()
                .insert(format!("{dir}/{name}"), b"z".to_vec());
        }
        let saves = [save(T, 1, 0)];
        let seen = seen_on_usb(&fake, "/mnt/usb0/saves", 60, &saves, NOW);
        let named = at("2026-12-01_091500");
        let state = |mtime: i64| state_of(save(T, 1, mtime), &seen, 0, &silent).state;
        // Half an hour after the backup by a summer-time name read in winter: not covered.
        assert_eq!(state(named - 1800), State::Old);
        assert_eq!(state(named - 7199), State::Old);
        assert_eq!(state(named - 7200), State::Ok);
        // A folder backup of the same time covers a save from a minute before it.
        let tree = one_backup("2026-12-01_091500");
        let folder = seen_in(&|r| tree.list(r), Some(HERE), NOW, &no_note);
        assert_eq!(
            state_of(save(T, 1, named - 60), &folder, 0, &silent).state,
            State::Ok
        );
        // With a note, the USB backup is asked nothing about time.
        fake.files
            .borrow_mut()
            .insert(format!("{dir}/{T}.about.json"), b"{}".to_vec());
        let seen = seen_on_usb(&fake, "/mnt/usb0/saves", 60, &saves, NOW);
        let was = Listed {
            mtime: named - 1800,
            size: 1,
            fingerprint: 0,
        };
        let row = state_of(save(T, 1, was.mtime), &seen, 0, &|_| Some(was));
        assert_eq!(row.state, State::Ok);
    }

    /// A drive with these files, and these drives in.
    fn ps5_with(vols: &[&str], files: &[String]) -> Fake {
        let fake = Fake {
            vols: vols.iter().map(|v| vol(v, "/dev/da0s1")).collect(),
            ..Fake::default()
        };
        for f in files {
            fake.files.borrow_mut().insert(f.clone(), b"z".to_vec());
        }
        fake
    }

    /// A reset of the PS5 can take what is on its M.2 drive too (Sony's own advice is to take
    /// it out first). A backup that is only there is not counted, as a chosen drive or as the
    /// USB save path, and the drive is named. USB extended storage and USB drives count.
    #[test]
    fn a_backup_only_on_the_m2_drive_is_not_counted_and_the_drive_is_named() {
        let copy = |drive: &str| {
            format!("{drive}/ps5upload/save-backups/{T}/{T}_user00000001_2026-12-01_101500.zip")
        };
        let e = save(T, 1, at("2026-12-01_101500") - 60);
        let saves = [e.clone()];
        let look = |fake: &Fake, drives: &[&str], usb: Option<&str>| {
            let drives: Vec<String> = drives.iter().map(|d| d.to_string()).collect();
            seen_on_console(fake, &drives, usb.map(|u| (u, 0)), &saves, Some(HERE), NOW)
        };
        let all = ["/data", "/mnt/ext0", "/mnt/ext1", "/mnt/usb0"];
        let fake = ps5_with(&all, &[copy("/mnt/ext1")]);
        let found = look(&fake, &["/mnt/ext1"], None);
        assert_eq!(found.not_counted, ["/mnt/ext1"]);
        assert!(found.unread.is_empty());
        assert_eq!(
            state_of(e.clone(), &found.seen, 0, &silent).state,
            State::None
        );
        // The same on USB extended storage, or a USB drive: counted, and nothing to name.
        for drive in ["/mnt/ext0", "/mnt/usb0"] {
            let fake = ps5_with(&all, &[copy(drive)]);
            let found = look(&fake, &[drive], None);
            assert!(found.not_counted.is_empty(), "{drive}");
            assert_eq!(
                state_of(e.clone(), &found.seen, 0, &silent).state,
                State::Sealed,
                "{drive}"
            );
        }
        // The USB save path on the M.2: named once, with the chosen drive.
        let on_m2 = format!("/mnt/ext1/savedata/{T}/Al-00000001/2026-12-01_101500/{T}.zip");
        let fake = ps5_with(&all, &[on_m2, copy("/mnt/ext1")]);
        let found = look(&fake, &["/mnt/ext1"], Some("/mnt/ext1/savedata/"));
        assert_eq!(found.not_counted, ["/mnt/ext1"]);
        assert!(found.seen.is_empty() && found.unread.is_empty());
        // The internal storage goes with the reset: not looked at, and nothing to say.
        let found = look(&fake, &["/data"], Some("/data/savedata"));
        assert!(found.seen.is_empty() && found.not_counted.is_empty());
        assert!(found.unread.is_empty());
    }

    /// A USB save path whose drive is not plugged in says nothing about the backups on it: it
    /// is named as a place that could not be looked at. With the drive in and no folder yet,
    /// nothing was ever saved there, and there is nothing to say.
    #[test]
    fn a_usb_save_path_whose_drive_is_out_is_said() {
        let saves = [save(T, 1, 5)];
        let usb = "/mnt/usb0/savedata";
        let look = |fake: &Fake| seen_on_console(fake, &[], Some((usb, 0)), &saves, None, NOW);
        // No drive there at all, or only its empty slot.
        let out = look(&ps5_with(&["/data"], &[]));
        assert_eq!(out.unread.len(), 1, "{:?}", out.unread);
        assert_eq!(out.unread[0].place, usb);
        assert!(out.unread[0].why.contains("/mnt/usb0 is not plugged in"));
        let mut slot = ps5_with(&["/data"], &[]);
        slot.vols.push(
            serde_json::from_value(json!({
                "path": "/mnt/usb0", "fs_type": "tmpfs", "total_bytes": 0, "free_bytes": 0,
                "writable": true, "is_placeholder": true,
            }))
            .unwrap(),
        );
        assert_eq!(look(&slot).unread.len(), 1);
        // The drive is in, and nothing was saved to it yet.
        let out = look(&ps5_with(&["/data", "/mnt/usb0"], &[]));
        assert!(out.unread.is_empty() && out.seen.is_empty());
        // And with a backup on it, that counts.
        let zip = format!("{usb}/{T}/Al-00000001/1970-01-01_000100/{T}.zip");
        let out = look(&ps5_with(&["/data", "/mnt/usb0"], &[zip]));
        assert!(out.unread.is_empty());
        assert_eq!(out.seen.len(), 1);
    }

    /// A whole-PS5 backup counts by the files that are there, not by what its list says.
    #[test]
    fn a_whole_backup_counts_only_what_is_there() {
        crate::save_openable::in_temp(|tmp| {
            let game = |file: &str| crate::console_backup::SavedGame {
                title_id: T.into(),
                user_id: 1,
                path: String::new(),
                file: file.into(),
                bytes: 1,
                openable: Some(true),
            };
            let there = game("PPSA01234_user00000001_2026-12-01_101500.zip");
            let gone = game("PPSA01234_user00000001_2026-12-02_101500.zip");
            let empty = game("PPSA01234_user00000001_2026-12-03_101500.zip");
            let dir = tmp.join("saves").join(T);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(&there.file), b"z").unwrap();
            std::fs::write(dir.join(&empty.file), b"").unwrap();
            let kept =
                seen_whole(tmp, &[there.clone(), gone, empty], NOW)[&(T.to_string(), 1)].clone();
            let backup = kept.backup.unwrap();
            assert_eq!(backup.at, Some(at("2026-12-01_101500")));
            assert_eq!(backup.note, Note::Zip(dir.join(&there.file)));
            assert_eq!(kept.openable, None);
        });
    }

    /// What a backup made by this version says of its save is read back from its own comment.
    #[test]
    fn a_backups_own_note_is_read_from_its_comment() {
        crate::save_openable::in_temp(|tmp| {
            std::fs::create_dir_all(tmp.join(T)).unwrap();
            std::fs::write(tmp.join(T).join("sdimg_x"), b"x").unwrap();
            let was = Listed {
                mtime: 1_798_000_000,
                size: 4096,
                fingerprint: 0,
            };
            let noted = about::About {
                user: Some(1),
                save: Some(was),
                ..Default::default()
            };
            let zip = tmp.join("noted.zip");
            ps5upload_core::save_archive::zip_folder_noted(tmp, T, &zip, &noted.note()).unwrap();
            let fake = Fake::default();
            assert_eq!(read_note(&fake, &Note::Zip(zip)), Some(was));
            // One from before says nothing, and neither does a file that is no note.
            let old = tmp.join("old.zip");
            let before = local::backup_note(None, Some(1));
            ps5upload_core::save_archive::zip_folder_noted(tmp, T, &old, &before).unwrap();
            assert_eq!(read_note(&fake, &Note::Zip(old)), None);
            assert_eq!(read_note(&fake, &Note::None), None);
            // The small file beside a backup on a drive of the PS5.
            let at = "/mnt/usb0/b/PPSA01234.about.json";
            let text = about::text(&about::note_in(&noted.note()).unwrap()).unwrap();
            fake.files.borrow_mut().insert(at.into(), text.into_bytes());
            assert_eq!(read_note(&fake, &Note::Console(at.into())), Some(was));
            fake.files
                .borrow_mut()
                .insert(at.into(), b"{\"save\":{}}".to_vec());
            assert_eq!(read_note(&fake, &Note::Console(at.into())), None);
        });
    }

    #[test]
    fn an_emulators_backup_is_plain_files() {
        let mut e = save("PPSA99008", 1, 5);
        e.kind = crate::emulator_saves::KIND.into();
        let seen = Seen::from([(
            ("PPSA99008".to_string(), 1),
            Kept {
                backup: Some(Backup {
                    at: Some(6),
                    local_time: false,
                    note: Note::None,
                }),
                openable: None,
            },
        )]);
        assert_eq!(rows(&[as_listed(e)], &seen, 0, &silent)[0].state, State::Ok);
    }
}
