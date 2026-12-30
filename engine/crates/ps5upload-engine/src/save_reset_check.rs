//! "Before you reset this PS5" (Backup & Restore): which of its saves a reset would lose, because
//! no backup is away from the internal drive or the save changed after it, and which have no copy
//! that another PS5 could open (`save_openable`).
//!
//! It only looks. Looked at: the backup folders, the network share, the PS5's M.2 and USB drives
//! that get copies, the backups made to the USB save path, and whole-PS5 backups in the folder the
//! app names. A place that can't be read is said: a save is never called safe or lost for it
//! without the person knowing. A backup in a place nobody told of counts as none.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::saves::SaveEntry;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::save_backup::{self as local, json_error, parse_backup_name};
use crate::save_backup_console::{self as console, Drive};
use crate::save_layout::{self as layout, List};

/// When a save was last backed up, and when last with an openable copy: seconds since 1970.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Kept {
    pub backup: Option<i64>,
    pub openable: Option<i64>,
}

/// `(title, user)` → what is kept of it.
pub type Seen = BTreeMap<(String, u32), Kept>;

/// What a reset would do to one save.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Backed up as it is now, with a copy another PS5 can open (or its backup is plain files).
    Ok,
    /// No backup away from the internal drive.
    None,
    /// The save changed after its last backup.
    Old,
    /// Backed up as it is now, but only sealed.
    Sealed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Row {
    pub title_id: String,
    pub user_id: u32,
    pub state: State,
    /// Unix seconds.
    pub changed_at: i64,
    pub backup_at: Option<i64>,
}

/// A place that could not be looked at.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Unread {
    pub place: String,
    pub why: String,
}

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

fn newer(at: &mut Option<i64>, than: Option<i64>) {
    *at = (*at).max(than);
}

/// What the place `list` looks into keeps of each save of the PS5 `here`. A backup known to be
/// from another PS5 does not count.
pub fn seen_in(list: &List, here: Option<&str>) -> Seen {
    let mut out = Seen::new();
    let mine = |made: Option<&str>| match (made, here) {
        (Some(made), Some(here)) => layout::same_console_id(made, here),
        _ => true,
    };
    let mut titles = BTreeSet::new();
    local::each_backup(list, &mut |title, user, stamp, made| {
        titles.insert(title.to_string());
        if mine(made) {
            let kept = out.entry((title.to_string(), user)).or_default();
            newer(&mut kept.backup, seconds(&stamp));
        }
    });
    for title in titles {
        for f in layout::decrypted_files(list, &title) {
            // Only one made with a backup says of which save and when.
            if !layout::ours(&title, &f.name) || f.size == 0 || !mine(f.console()) {
                continue;
            }
            if let Some((user, stamp)) = parse_backup_name(&title, &f.name) {
                let kept = out.entry((title.clone(), user)).or_default();
                newer(&mut kept.openable, seconds(&stamp));
            }
        }
    }
    out
}

/// What the USB save path `base` keeps of `saves`: `<TITLE>/<name>-<8 hex>/<stamp>/<TITLE>.zip`,
/// the stamp in the time of the computer that made it (`offset_min` ahead of UTC).
fn seen_on_usb(c: &dyn Drive, base: &str, offset_min: i64, saves: &[SaveEntry]) -> Seen {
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
                let files = c
                    .list(&format!("{base}/{title}/{who}/{stamp}"))
                    .unwrap_or_default();
                let has = |n: &str| files.iter().any(|(f, dir, s)| f == n && !dir && *s > 0);
                let zip = format!("{title}.zip");
                if !has(&zip) {
                    continue;
                }
                let kept = out.entry((title.to_string(), user)).or_default();
                newer(&mut kept.backup, Some(at));
                if crate::save_openable::name_for(&zip).is_some_and(|n| has(&n)) {
                    newer(&mut kept.openable, Some(at));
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
        newer(&mut kept.backup, k.backup);
        newer(&mut kept.openable, k.openable);
    }
}

/// What a reset would do to each of `saves`, the ones to act on first.
pub fn rows(saves: &[SaveEntry], seen: &Seen) -> Vec<Row> {
    let mut out: Vec<Row> = saves
        .iter()
        .map(|e| {
            let user_id = e.user_id as u32;
            let kept = seen
                .get(&(e.title_id.clone(), user_id))
                .copied()
                .unwrap_or_default();
            let holds = |at: Option<i64>| at.is_some_and(|at| at >= e.mtime);
            let state = match kept.backup {
                None => State::None,
                Some(_) if !holds(kept.backup) => State::Old,
                // An emulator's save is plain files, in the backup too.
                _ if holds(kept.openable) || layout::platform_of(e).is_none() => State::Ok,
                _ => State::Sealed,
            };
            Row {
                title_id: e.title_id.clone(),
                user_id,
                state,
                changed_at: e.mtime,
                backup_at: kept.backup,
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

/// `POST /api/save-backup/reset-check` `{addr, usb?, utc_offset_min?, folder?}` — what a reset of
/// the PS5 would do to each save: `{saves: [{title_id, user_id, state, changed_at, backup_at}],
/// unread: [{place, why}]}`, `state` one of `none` (no backup away from the internal drive), `old`
/// (changed after it), `sealed` (no copy another PS5 can open) and `ok`. It changes nothing.
pub async fn post_check(Json(b): Json<CheckBody>) -> Response {
    match tokio::task::spawn_blocking(move || check(&b)).await {
        Ok(Ok((saves, unread))) => {
            Json(json!({ "saves": saves, "unread": unread })).into_response()
        }
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

fn check(b: &CheckBody) -> Result<(Vec<Row>, Vec<Unread>), String> {
    let host = b.addr.trim();
    // The whole list: a save it leaves out would not be missed by anyone.
    let saves: Vec<SaveEntry> = local::list_all_saves(host)?
        .into_iter()
        .filter(crate::emulator_saves::backs_up)
        .collect();
    let id = local::console_identity_last(host);
    let here = id.as_deref();
    let mut seen = Seen::new();
    let mut unread = Vec::new();
    let mut miss = |place: &str, why: String| {
        unread.push(Unread {
            place: place.to_string(),
            why,
        })
    };
    for dir in local::settings().read_dirs() {
        match std::fs::read_dir(&dir) {
            Ok(_) => add(&mut seen, seen_in(&local::local_list(&dir), here)),
            Err(e) => miss(&dir, e.to_string()),
        }
    }
    if crate::save_backup_server::configured() {
        match crate::save_backup_server::look(|list| seen_in(list, here)) {
            Ok(s) => add(&mut seen, s),
            Err(e) => miss(&crate::save_backup_server::settings().target, e),
        }
    }
    let c = console::Live(host);
    for drive in console::chosen_drives() {
        if drive == console::INTERNAL {
            continue;
        }
        match console::check_drive(&c, &drive).and_then(|()| console::root_of(&drive)) {
            Ok(root) => add(
                &mut seen,
                seen_in(&|rel| c.list(&layout::join(&root, rel)), here),
            ),
            Err(e) => miss(&drive, e),
        }
    }
    // A save path on the internal storage goes with the reset, and so does what it holds.
    if let Some(usb) = b.usb.as_deref().map(|u| u.trim().trim_end_matches('/')) {
        if usb.starts_with("/mnt/") {
            match c.list(usb) {
                Ok(_) => add(&mut seen, seen_on_usb(&c, usb, b.utc_offset_min, &saves)),
                // Nothing was ever saved there, or no such drive: it holds no backup.
                Err(e) if ps5upload_core::fs_ops::is_not_found(&e) => {}
                Err(e) => miss(usb, e),
            }
        }
    }
    if let Some(folder) = b.folder.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
        for (root, made) in crate::console_backup::backups_of(Path::new(folder), host, here) {
            add(&mut seen, seen_whole(&root, &made));
        }
    }
    Ok((rows(&saves, &seen), unread))
}

/// What the whole-PS5 backup `made` in `root` keeps: the saves whose files are really there.
fn seen_whole(root: &Path, made: &[crate::console_backup::SavedGame]) -> Seen {
    let mut out = Seen::new();
    for s in made {
        let Some(zip) = crate::console_backup::zip_of(root, s) else {
            continue;
        };
        let at = parse_backup_name(&s.title_id, &s.file).and_then(|(_, stamp)| seconds(&stamp));
        let kept = out.entry((s.title_id.clone(), s.user_id)).or_default();
        newer(&mut kept.backup, at);
        if crate::save_openable::beside(&zip, &s.title_id).is_some() {
            newer(&mut kept.openable, at);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::save_layout::tests::Tree;

    const T: &str = "PPSA01234";
    const HERE: &str = "F8461C0A0B01";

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

    fn at(stamp: &str) -> i64 {
        seconds(stamp).unwrap()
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
        let seen = seen_in(&|r| tree.list(r), Some(HERE));
        let changed = at(day) - 60;
        let mut saves: Vec<SaveEntry> = (1..=5)
            .map(|n| save(&format!("PPSA0000{n}"), 1, changed))
            .collect();
        saves[3].mtime = at(day) + 1;
        let got: Vec<(String, State)> = rows(&saves, &seen)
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

    #[test]
    fn a_backup_on_usb_counts_in_the_time_it_is_named_with() {
        let fake = crate::save_backup_console::tests::with_m2();
        let base = "/mnt/usb0/saves";
        let dir = format!("{base}/{T}/Al-00000001/2026-12-01_101500");
        fake.files
            .borrow_mut()
            .insert(format!("{dir}/{T}.zip"), b"z".to_vec());
        let saves = [save(T, 1, 0)];
        let seen = seen_on_usb(&fake, base, 60, &saves);
        let kept = seen[&(T.to_string(), 1)];
        assert_eq!(kept.backup, Some(at("2026-12-01_091500")));
        assert_eq!(kept.openable, None);
        fake.files
            .borrow_mut()
            .insert(format!("{dir}/{T}_decrypted.zip"), b"z".to_vec());
        let kept = seen_on_usb(&fake, base, 60, &saves)[&(T.to_string(), 1)];
        assert_eq!(kept.openable, kept.backup);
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
            let dir = tmp.join("saves").join(T);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(&there.file), b"z").unwrap();
            let kept = seen_whole(tmp, &[there, gone])[&(T.to_string(), 1)];
            assert_eq!(kept.backup, Some(at("2026-12-01_101500")));
            assert_eq!(kept.openable, None);
        });
    }

    #[test]
    fn an_emulators_backup_is_plain_files() {
        let mut e = save("PPSA99008", 1, 5);
        e.kind = crate::emulator_saves::KIND.into();
        let seen = Seen::from([(
            ("PPSA99008".to_string(), 1),
            Kept {
                backup: Some(6),
                openable: None,
            },
        )]);
        assert_eq!(rows(&[e], &seen)[0].state, State::Ok);
    }
}
