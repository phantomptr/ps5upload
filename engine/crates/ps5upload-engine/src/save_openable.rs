//! The openable copy of a save backup: the same save's own files, as "Save as a file for a friend
//! or another PS5" makes them, kept beside the sealed backup.
//!
//! A backup holds the save image as the console keeps it, and only a PS5 opens that. Whether one
//! on another firmware does is not known, so once the PS5 a save is from is reset or gone, a
//! sealed backup may help nobody. The copy is made while that PS5 can still open the save, and a
//! restore uses it when the PS5 it goes to can't open the sealed one (`save_copy::put_backup`).
//!
//! It has the backup's own name with `_decrypted` before `.zip`, and it is never listed as a
//! backup, also not by an app from before it was made:
//!
//! ```text
//! By game:       <TITLE>/Decrypted[/PS5-<id>]/<backup>_decrypted.zip
//! By user:       <name>_<8 hex>/Decrypted/PS5/<TITLE>[ - <game>][/PS5-<id>]/<backup>_decrypted.zip
//! Back up to USB: beside the backup, <TITLE>_decrypted.zip
//! ```
//!
//! Making one opens the save on the PS5 for a moment, read-only. That can fail (the game runs,
//! a PS4 save, a save the PS5 won't open): the backup is made all the same, and says what is
//! missing.

use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;

use ps5upload_core::saves::SaveEntry;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::save_backup::{self as local, json_error};
use crate::save_backup_console::Drive;
use crate::save_layout::{self as layout, Platform};

/// What became of the openable copy of a backup the person asked for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Openable {
    pub made: bool,
    /// Why there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

impl Openable {
    pub fn of<T>(r: &Result<T, String>) -> Openable {
        Openable {
            made: r.is_ok(),
            why: r.as_ref().err().cloned(),
        }
    }
}

/// The name of the openable copy of the backup file `backup`.
pub fn name_for(backup: &str) -> Option<String> {
    let stem = backup.strip_suffix(".zip")?;
    (!stem.is_empty()).then(|| format!("{stem}_{}.zip", layout::DECRYPTED_TAG))
}

/// Why no openable copy of `entry` can be made, whatever the console says.
pub fn cannot(entry: &SaveEntry) -> Result<(), String> {
    match layout::platform_of(entry) {
        Some(Platform::Ps5) => Ok(()),
        Some(Platform::Ps4) => {
            Err("only a PS5 game's save can be opened, this is a PS4 save".into())
        }
        None => Err("an emulator's save needs none".into()),
    }
}

/// Why no openable copy is made with a helper that can't read a save without writing it back.
pub const OLD_HELPER: &str = "the helper on the PS5 is an older version that can't read a save without writing it back. Send the helper again, then back up again.";

/// Runs `make`, which opens a save only to read it, when the helper closes such a save without
/// writing it back (`reads_only`: `save_backup::helper_reads_only`). A helper from before 13.1.22
/// writes it back over the real save: it gets no save to open, and the error says what to do
/// ([`OLD_HELPER`]). One that can't be asked is not taken for one that reads only.
///
/// For the copies the app makes by itself, with a backup. A save the person opens (Copy to…, a
/// file for a friend) is opened as ever.
pub fn with_reading_helper<T>(
    reads_only: impl FnOnce() -> Result<bool, String>,
    make: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    match reads_only()? {
        true => make(),
        false => Err(OLD_HELPER.to_string()),
    }
}

/// Makes the openable copy of a backup the person asked for, with `make`, when the setting has
/// them on. None: switched off, or an emulator's save, whose backup is plain files already.
/// Whatever goes wrong is in the answer, never a failure of the backup.
///
/// `reads_only`: whether the helper closes a save that was only read without writing it back
/// (`save_backup::helper_reads_only`). These copies are made by default, of every save of a
/// whole-PS5 backup: with a helper that writes back, each backup rewrote every save image on the
/// PS5, and nobody was told. Such a helper gets no save to open here, and the answer says so.
pub fn asked(
    on: bool,
    entry: &SaveEntry,
    reads_only: impl FnOnce() -> Result<bool, String>,
    make: impl FnOnce() -> Result<String, String>,
) -> Option<Openable> {
    if !on || layout::platform_of(entry).is_none() {
        return None;
    }
    let started = std::time::Instant::now();
    let r = cannot(entry).and_then(|()| with_reading_helper(reads_only, make));
    let (title, user, ms) = (
        &entry.title_id,
        entry.user_id as u32,
        started.elapsed().as_millis(),
    );
    // One that was made is in the log with its size, by one line (`save_copy::share_file`): a
    // whole-PS5 backup makes hundreds. One that was not says why here: a PS4 save, a running
    // game, a helper that would write the save back, another save open than the one asked for,
    // the helper's own error.
    if let Err(e) = &r {
        crate::log_warn!(
            "save backup: {title} of user {user:08x}: no copy for other PS5s, after {ms} ms: {}",
            crate::save_copy::brief(e)
        );
    }
    Some(Openable::of(&r))
}

/// Puts the openable copy of the save folder `entry` beside the backup `backup`, a file on a
/// drive of the console, and checks it there.
fn put_beside(host: &str, entry: &SaveEntry, backup: &str) -> Result<String, String> {
    let shared = crate::save_copy::share_file(&crate::save_copy::Live::new(host), &entry.path)?;
    send_beside(&crate::save_backup_console::Live(host), &shared.zip, backup)
}

/// The local file `zip` as the openable copy of the console file `backup`: sent, then hashed there
/// and compared; one that does not match is deleted.
pub(crate) fn send_beside(c: &dyn Drive, zip: &Path, backup: &str) -> Result<String, String> {
    let (dir, file) = backup.rsplit_once('/').ok_or("unexpected backup path")?;
    let dest = format!("{dir}/{}", name_for(file).ok_or("unexpected backup name")?);
    crate::save_backup_console::send_checked(c, zip, dir, &dest)?;
    Ok(dest)
}

#[derive(Deserialize)]
pub struct BesideBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    /// The PS5 save folder that was backed up.
    pub folder: String,
    /// The backup, a `.zip` on a USB or M.2 drive of the PS5 or its `/data`.
    pub backup: String,
    /// The comment the app wrote into the backup (`GET /api/save-backup/note`), which the small
    /// file beside it then repeats: it was asked for before the save was read, so it says what
    /// the save was then. Left out, the file says what can be told now.
    #[serde(default)]
    pub note: Option<String>,
}

/// Most bytes of a note taken from a request.
const NOTE_BYTES: usize = 4096;

/// Whose save of which game the folder `path` holds, when its path says so: a console's own save
/// folder, `/user/home/<8 hex>/<savedata…>/<TITLE>`. None for any other (an emulator's): its last
/// name is no game's ID, and no user is in it.
fn owner_in(path: &str) -> Option<(String, u32)> {
    let parts: Vec<&str> = path.split('/').collect();
    match parts.as_slice() {
        ["", "user", "home", user, "savedata_prospero" | "savedata", title]
            if user.len() == 8 && crate::looks_like_title_id(title) =>
        {
            Some((title.to_string(), u32::from_str_radix(user, 16).ok()?))
        }
        _ => None,
    }
}

/// The save in the folder `path`, of any kind: an emulator's has no game and no user to its name.
fn entry_of(path: String) -> SaveEntry {
    let (title_id, user) = owner_in(&path).unwrap_or_default();
    SaveEntry {
        title_id,
        user_id: user as i32,
        path,
        size: 0,
        mtime: 0,
        kind: String::new(),
    }
}

/// What the small file beside a backup of the save folder `folder` says when the app did not
/// send the backup's own note: the PS5 and its firmware, and the game and user only where the
/// folder says them. For an emulator's save it said "user 0" and the folder's last name.
fn about_now(host: &str, folder: &str) -> crate::save_about::About {
    match owner_in(folder) {
        Some(_) => crate::save_about::of(host, &entry_of(folder.to_string())),
        None => crate::save_about::About {
            console: local::console_identity(host),
            firmware: crate::save_about::firmware(host),
            ..Default::default()
        },
    }
}

/// Whether `backup` can be a backup on a drive of the console: a plain full path of a `.zip`
/// under `/mnt/` or `/data/`.
fn backup_path_ok(backup: &str) -> bool {
    (backup.starts_with("/mnt/") || backup.starts_with("/data/"))
        && backup.ends_with(".zip")
        && !backup.contains('\\')
        && !backup.chars().any(char::is_control)
        && backup
            .split('/')
            .skip(1)
            .all(|p| !p.is_empty() && p != "." && p != "..")
}

/// `POST /api/save-backup/openable` `{addr, folder, backup}` — what goes beside a backup just made
/// to a drive of the PS5 (Saves › Back up to USB): the small file saying what it is
/// (`save_about`), and its openable copy: `{openable: {made, why?}}`,
/// null when they are switched off or the save needs none. Never an error for a save that can't
/// be opened: the backup itself is there.
pub async fn post_beside(Json(b): Json<BesideBody>) -> Response {
    let backup = b.backup.trim().to_string();
    if !backup_path_ok(&backup) {
        return json_error(StatusCode::BAD_REQUEST, "unexpected backup path");
    }
    let r = tokio::task::spawn_blocking(move || {
        let host = b.addr.trim();
        let folder = b.folder.trim().trim_end_matches('/').to_string();
        let sent = b.note.as_deref().filter(|n| n.len() <= NOTE_BYTES);
        let text = sent
            .and_then(crate::save_about::note_in)
            .or_else(|| crate::save_about::note_in(&about_now(host, &folder).note()))
            .and_then(|n| crate::save_about::text(&n));
        let entry = entry_of(folder);
        let live = crate::save_backup_console::Live(host);
        crate::save_backup_console::put_about(&live, text, &backup);
        asked(
            local::settings().asked_openable,
            &entry,
            || local::helper_reads_only(host),
            || put_beside(host, &entry, &backup),
        )
    })
    .await;
    match r {
        Ok(openable) => Json(json!({ "openable": openable })).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Copies the openable copy at `from`, on a drive of the console, into the local file `to`; None
/// when there is none, Err when there is one that does not come over whole (or its folder can't
/// be looked into).
pub fn fetch(host: &str, from: &str, to: &Path) -> Result<Option<PathBuf>, String> {
    fetch_with(&crate::save_backup_console::Live(host), from, to)
}

fn fetch_with(c: &dyn Drive, from: &str, to: &Path) -> Result<Option<PathBuf>, String> {
    let from = from.trim();
    let Some((dir, name)) = from.rsplit_once('/').filter(|_| backup_path_ok(from)) else {
        return Ok(None);
    };
    // Most backups from before these copies have none, which is no error.
    let there = match c.list(dir) {
        Ok(files) => files.iter().any(|(n, is_dir, _)| n == name && !is_dir),
        Err(e) if ps5upload_core::fs_ops::is_not_found(&e) => false,
        Err(e) => return Err(e),
    };
    if !there {
        return Ok(None);
    }
    crate::save_backup_console::bring(c, from, to)
        .map(Some)
        .inspect_err(|e| crate::log_warn!("save backup: the openable copy was not fetched: {e}"))
}

/// The openable copy of the backup `zip` on this computer, wherever the backup is kept: beside it
/// (a USB backup, one fetched from a server), or in the `Decrypted` folder of its place.
pub fn beside(zip: &Path, title_id: &str) -> Option<PathBuf> {
    let name = name_for(zip.file_name()?.to_str()?)?;
    let dir = zip.parent()?;
    let next = dir.join(&name);
    if next.is_file() {
        return Some(next);
    }
    let leaf = |p: &Path| p.file_name().and_then(|n| n.to_str()).map(str::to_string);
    let console = leaf(dir).filter(|n| layout::console_of_dir(n).is_some());
    let game = if console.is_some() {
        dir.parent()?
    } else {
        dir
    };
    // By game: `<TITLE>/`, so the place is the folder above; by user
    // `<user>/Encrypted/<PS5>/<TITLE>/`, four above.
    let by_user = game
        .ancestors()
        .nth(2)
        .filter(|e| leaf(e).as_deref() == Some(layout::Kind::Encrypted.dir()))
        .and_then(|e| e.ancestors().nth(2));
    let place = by_user.or_else(|| game.parent())?.to_str()?;
    layout::openable_of(
        &local::local_list(place),
        title_id,
        zip.file_name()?.to_str()?,
    )
    .map(|f| local::local_path(place, &f.rel()))
    .filter(|p| p.is_file())
}

/// Runs `f` with a temporary folder that is gone afterwards.
#[cfg(test)]
pub(crate) fn in_temp<T>(f: impl FnOnce(&Path) -> T) -> T {
    use ps5upload_core::save_archive::{cleanup_temp_dir, make_temp_dir};
    let tmp = make_temp_dir("openable-test").unwrap();
    let r = f(&tmp);
    let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: &str = "PPSA01234";
    const B: &str = "PPSA01234_user1a2b3c4d_2026-12-01_101500.zip";

    fn save(kind: &str, path: &str) -> SaveEntry {
        SaveEntry {
            title_id: T.into(),
            user_id: 1,
            path: path.into(),
            size: 1,
            mtime: 1,
            kind: kind.into(),
        }
    }

    #[test]
    fn the_copy_carries_the_backups_name_and_no_app_lists_it_as_a_backup() {
        let n = name_for(B).unwrap();
        assert_eq!(n, "PPSA01234_user1a2b3c4d_2026-12-01_101500_decrypted.zip");
        assert!(layout::ours(T, &n));
        assert_eq!(name_for("notes.txt"), None);
        in_temp(|tmp| {
            let dir = tmp.join(T);
            std::fs::create_dir_all(dir.join("Decrypted/PS5-A1")).unwrap();
            std::fs::create_dir_all(dir.join("PS5-A1")).unwrap();
            std::fs::write(dir.join("PS5-A1").join(B), b"z").unwrap();
            std::fs::write(dir.join("Decrypted/PS5-A1").join(&n), b"z").unwrap();
            let list = local::list_backups(&tmp.to_string_lossy(), T);
            assert_eq!(list.iter().map(|b| &b.file).collect::<Vec<_>>(), [B]);
        });
    }

    /// Found again from the backup's own path in every place one is kept.
    #[test]
    fn the_copy_is_found_from_its_backup_in_every_layout() {
        let n = name_for(B).unwrap();
        for (backup, copy) in [
            (format!("usb/{B}"), format!("usb/{n}")),
            (format!("{T}/{B}"), format!("{T}/Decrypted/{n}")),
            (
                format!("{T}/PS5-A1/{B}"),
                format!("{T}/Decrypted/PS5-A1/{n}"),
            ),
            (
                format!("Al_1a2b3c4d/Encrypted/PS5/{T} - Game/PS5-A1/{B}"),
                format!("Al_1a2b3c4d/Decrypted/PS5/{T}/PS5-A1/{n}"),
            ),
        ] {
            in_temp(|tmp| {
                let (z, o) = (tmp.join(&backup), tmp.join(&copy));
                std::fs::create_dir_all(z.parent().unwrap()).unwrap();
                std::fs::write(&z, b"z").unwrap();
                assert_eq!(beside(&z, T), None, "{backup}");
                std::fs::create_dir_all(o.parent().unwrap()).unwrap();
                // Another backup's copy is not this one's.
                let other =
                    o.with_file_name("PPSA01234_user1a2b3c4d_2026-11-01_000000_decrypted.zip");
                std::fs::write(other, b"z").unwrap();
                assert_eq!(beside(&z, T), None, "{backup}");
                std::fs::write(&o, b"z").unwrap();
                assert_eq!(beside(&z, T), Some(o), "{backup}");
            });
        }
    }

    #[test]
    fn a_save_that_cant_be_opened_says_so_and_fails_nothing() {
        let ps5 = save("ps5", "/user/home/1/savedata_prospero/PPSA01234");
        let made = asked(true, &ps5, || Ok(true), || Ok("x.zip".into())).unwrap();
        assert_eq!((made.made, made.why), (true, None));
        let would_not = || Err("the save image would not open".into());
        let failed = asked(true, &ps5, || Ok(true), would_not).unwrap();
        assert!(!failed.made);
        assert_eq!(failed.why.as_deref(), Some("the save image would not open"));
        // Switched off: nothing is opened or asked, and nothing is said to be missing.
        let none = asked(false, &ps5, || panic!("asked"), || panic!("opened"));
        assert_eq!(none, None);
        let ps4 = save("ps4", "/user/home/1/savedata/CUSA01234");
        let no = asked(true, &ps4, || panic!("asked"), || panic!("opened")).unwrap();
        assert!(!no.made && no.why.unwrap().contains("PS4 save"));
    }

    /// A helper from before 13.1.22 ignores "read only" and writes the save it opened back over
    /// the real one when it closes it. These copies are on by default, for every save of a whole
    /// backup: with such a helper no save is opened at all, and the answer says what to do.
    #[test]
    fn a_helper_that_writes_a_read_save_back_gets_no_save_to_open() {
        let ps5 = save("ps5", "/user/home/1/savedata_prospero/PPSA01234");
        let old = asked(true, &ps5, || Ok(false), || panic!("opened")).unwrap();
        assert!(!old.made);
        let why = old.why.unwrap();
        assert!(
            why.contains("older version") && why.contains("Send the helper again"),
            "{why}"
        );
        // One that can't be asked is not taken for one that reads only.
        let gone = asked(
            true,
            &ps5,
            || Err("not answering".into()),
            || panic!("opened"),
        )
        .unwrap();
        assert_eq!(
            (gone.made, gone.why.as_deref()),
            (false, Some("not answering"))
        );
        // The decrypted copies automatic backups make go the same way: with such a helper each
        // backup of a changed save rewrote that save on the PS5.
        let made = std::cell::Cell::new(0);
        let make = || {
            made.set(made.get() + 1);
            Ok::<_, String>("copy.zip".to_string())
        };
        assert_eq!(
            with_reading_helper(|| Ok(false), make),
            Err(OLD_HELPER.to_string())
        );
        assert_eq!(
            with_reading_helper(|| Err("not answering".into()), make),
            Err("not answering".to_string())
        );
        assert_eq!(made.get(), 0);
        assert_eq!(
            with_reading_helper(|| Ok(true), make),
            Ok("copy.zip".to_string())
        );
        assert_eq!(made.get(), 1);
    }

    /// One that is not there is no error (most backups from before have none). One that is there
    /// and does not come over whole is: a restore must not call that "this backup has no copy".
    #[test]
    fn a_copy_on_a_drive_is_fetched_only_whole() {
        let fake = crate::save_backup_console::tests::with_m2();
        let at = "/mnt/usb0/b/PPSA01234_decrypted.zip";
        in_temp(|tmp| {
            let to = tmp.join("got.zip");
            assert_eq!(fetch_with(&fake, at, &to), Ok(None));
            // The backup is there, without a copy.
            let beside = "/mnt/usb0/b/PPSA01234.zip";
            fake.files.borrow_mut().insert(beside.into(), b"z".to_vec());
            assert_eq!(fetch_with(&fake, at, &to), Ok(None));
            std::fs::create_dir_all(tmp.join(T)).unwrap();
            std::fs::write(tmp.join(T).join("GAME.DAT"), b"x").unwrap();
            let zip = tmp.join("z.zip");
            ps5upload_core::save_archive::zip_folder(tmp, T, &zip).unwrap();
            let whole = std::fs::read(&zip).unwrap();
            fake.files.borrow_mut().insert(at.into(), b"cut".to_vec());
            assert!(fetch_with(&fake, at, &to).is_err());
            fake.files.borrow_mut().insert(at.into(), whole.clone());
            assert_eq!(fetch_with(&fake, at, &to), Ok(Some(to.clone())));
            assert_eq!(std::fs::read(&to).unwrap(), whole);
        });
    }

    #[test]
    fn a_save_folder_says_whose_save_of_which_game_it_is() {
        let e = entry_of("/user/home/9abcdef0/savedata_prospero/PPSA01234".into());
        assert_eq!((e.title_id.as_str(), e.user_id as u32), (T, 0x9abc_def0));
        assert_eq!(layout::platform_of(&e), Some(Platform::Ps5));
        let ps4 = owner_in("/user/home/1a2b3c4d/savedata/CUSA01234");
        assert_eq!(ps4, Some(("CUSA01234".to_string(), 0x1a2b_3c4d)));
    }

    /// An emulator's save is in a folder of its own, which names no game and belongs to no user.
    /// The small file beside its USB backup said "user 00000000" and that folder's last name as
    /// the game: now it leaves both out.
    #[test]
    fn an_emulators_folder_names_no_game_and_no_user() {
        for folder in [
            "/mnt/ext1/homebrew/PPSA99249/memcards",
            "/data/homebrew/switch/saves/0001/0100ABCD",
            "/user/home/1a2b3c4d/savedata_prospero",
            "/user/home/1a2b3c4d/savedata_prospero/PPSA01234/more",
        ] {
            assert_eq!(owner_in(folder), None, "{folder}");
            let e = entry_of(folder.to_string());
            assert_eq!((e.title_id.as_str(), e.user_id), ("", 0), "{folder}");
        }
        // What is then written: the PS5 and firmware, when they are known, and nothing else.
        let about = crate::save_about::About {
            console: Some("A0B1C2D3E4F5".into()),
            firmware: Some("13.60".into()),
            ..Default::default()
        };
        let note = crate::save_about::note_in(&about.note()).unwrap();
        assert!(
            note.get("user").is_none() && note.get("title_id").is_none(),
            "{note}"
        );
        assert_eq!(note["firmware"], "13.60");
    }

    #[test]
    fn only_a_backup_on_a_drive_of_the_console_gets_a_copy_beside_it() {
        assert!(backup_path_ok(
            "/mnt/usb0/saves/PPSA01234/u-1/2026/PPSA01234.zip"
        ));
        for bad in [
            "/user/home/1/savedata_prospero/PPSA01234/x.zip",
            "/mnt/usb0/../../system/x.zip",
            "/mnt/usb0/x.bin",
            "x.zip",
            "/mnt//x.zip",
        ] {
            assert!(!backup_path_ok(bad), "{bad}");
        }
    }
}
