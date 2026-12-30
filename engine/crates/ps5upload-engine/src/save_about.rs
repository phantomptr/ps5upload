//! What a save backup says about itself: the game (title ID, and its name when the console gives
//! it), the firmware and PS5 it was made on, whose save it is, and the app that made it. Long
//! after that PS5 is gone this is all there is to tell a backup by, and to say why another PS5
//! can't open it.
//!
//! It is in the zip's comment, where a restore reads it, and once more as a small text file
//! beside the backup (`<backup>.about.json`) for a person to read. The comment is the one backups
//! have carried since 10.6.0 (`console`, `user`) with more fields: an older app reads those two
//! and ignores the rest, and lists no file that is not a `.zip`. A backup without any of it is
//! read as always. The openable copy, which goes to other people, carries none of it.
//!
//! From 14.0.21 it also says what the save was when the backup was made ([`Listed`]): its files
//! as the PS5 listed them a moment before it was read. "Is this save backed up as it is now"
//! (`save_reset_check`) is then asked of the PS5 alone: the same files, or not. A backup's own
//! time is this computer's clock, a save's the PS5's, and comparing the two called a save backed
//! up that had changed since.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use ps5upload_core::save_archive::zip_comment;
use ps5upload_core::saves::SaveEntry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::save_backup as local;
use crate::save_layout as layout;

/// Most characters kept of a name that comes from the console.
const NAME_CHARS: usize = 100;

/// The ending of the small text file beside a backup, in place of `.zip`.
const FILE_END: &str = ".about.json";

/// What a save is at one moment: the newest time among its files and their sizes together, as
/// the PS5 lists its folder (an emulator's save: as its saves are listed, which the engine
/// measures the same way). Two that are equal are the same save. All of it is the PS5's own:
/// nothing here is compared with a clock.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Listed {
    /// Unix seconds, by the PS5's clock.
    pub mtime: i64,
    pub size: i64,
    /// Every file's name, size and time, as one number. The newest time and the sizes together
    /// don't tell every change: a game with several save images that writes to an older one
    /// after the PS5's clock was set back leaves both as they were. 0 where the files are not
    /// listed one by one (an emulator's save).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub fingerprint: u64,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// [`Listed`] of the folder whose entries are `files` (one `list-dir` answer, every page): its
/// files only, as the saves list counts a save, whatever the helper says the folder's own time
/// is. A helper from before 13.1.41 gives a save the time of its folder, which stays when a game
/// rewrites its image in place.
pub fn listed_of(files: &[Value]) -> Listed {
    let number = |f: &Value, key: &str| f.get(key).and_then(Value::as_i64).unwrap_or(0);
    let mut files: Vec<(&str, i64, i64)> = files
        .iter()
        .filter(|f| f.get("kind").and_then(Value::as_str) != Some("dir"))
        .map(|f| {
            let name = f.get("name").and_then(Value::as_str).unwrap_or_default();
            (name, number(f, "size"), number(f, "mtime"))
        })
        .collect();
    // The same whatever order the PS5 lists them in.
    files.sort_unstable();
    let (mut mtime, mut size) = (0i64, 0i64);
    let mut all = blake3::Hasher::new();
    for (name, bytes, time) in files {
        mtime = mtime.max(time);
        size = size.saturating_add(bytes);
        all.update(format!("{name}\0{bytes}\0{time}\n").as_bytes());
    }
    // 48 bits: a number every reader of the note's JSON keeps whole.
    let mut fingerprint = [0u8; 8];
    fingerprint[..6].copy_from_slice(&all.finalize().as_bytes()[..6]);
    Listed {
        mtime,
        size,
        fingerprint: u64::from_le_bytes(fingerprint),
    }
}

/// What the save `entry` is now, with `list` answering a folder's whole listing: for a PS5 or PS4
/// game's save one listing of its folder, for an emulator's what the saves list gave (no
/// listing). None for a save without a time; Err when its folder could not be listed.
pub fn measure(
    list: &dyn Fn(&str) -> Result<Vec<Value>, String>,
    entry: &SaveEntry,
) -> Result<Option<Listed>, String> {
    let listed = match layout::platform_of(entry) {
        Some(_) => listed_of(&list(&entry.path)?),
        None => Listed {
            mtime: entry.mtime,
            size: entry.size,
            fingerprint: 0,
        },
    };
    Ok((listed.mtime > 0).then_some(listed))
}

/// [`measure`] on the console at `host`, for a backup's note: what can't be measured is left out.
pub fn listed_now(host: &str, entry: &SaveEntry) -> Option<Listed> {
    measure(&|path| local::folder_entries(host, path), entry)
        .ok()
        .flatten()
}

/// What a backup says about itself; None for what nobody knew.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct About {
    pub console: Option<String>,
    pub user: Option<u32>,
    pub title_id: Option<String>,
    pub game: Option<String>,
    pub firmware: Option<String>,
    pub user_name: Option<String>,
    /// What the save was a moment before it was read for the backup.
    pub save: Option<Listed>,
}

impl About {
    /// The zip's comment. "" when neither the PS5 nor the user is known, as ever.
    pub fn note(&self) -> String {
        let base = local::backup_note(self.console.as_deref(), self.user);
        let Ok(mut note) = serde_json::from_str::<Value>(&base) else {
            return String::new();
        };
        let short = |s: &String| s.chars().take(NAME_CHARS).collect::<String>();
        for (key, value) in [
            ("title_id", self.title_id.clone()),
            ("game", self.game.as_ref().map(short)),
            ("firmware", self.firmware.clone()),
            ("user_name", self.user_name.as_ref().map(short)),
            ("app", Some(env!("CARGO_PKG_VERSION").to_string())),
        ] {
            if let Some(v) = value {
                note[key] = json!(v);
            }
        }
        if let Some(save) = self.save {
            note["save"] = json!(save);
        }
        note.to_string()
    }

    /// As it is, saying what the save was (`save`, measured before it was read).
    pub fn with(self, save: Option<Listed>) -> About {
        About { save, ..self }
    }
}

/// What a backup of `entry` made now on `host` says about itself. Nothing here holds a backup up:
/// what the console does not answer is left out.
pub fn of(host: &str, entry: &SaveEntry) -> About {
    let user = entry.user_id as u32;
    About {
        console: local::console_identity(host),
        user: Some(user),
        title_id: Some(entry.title_id.clone()),
        game: local::game_name(host, &entry.title_id),
        firmware: firmware(host),
        user_name: local::user_name(host, user),
        save: None,
    }
}

/// The firmware of the console at `host` (`13.60`), kept a while whether it said or not.
pub fn firmware(host: &str) -> Option<String> {
    use std::collections::BTreeMap;
    use std::sync::{Mutex, OnceLock};
    type Seen = Mutex<BTreeMap<String, (Option<String>, Instant)>>;
    static SEEN: OnceLock<Seen> = OnceLock::new();
    let seen = SEEN.get_or_init(Mutex::default);
    if let Some((fw, at)) = seen.lock().ok()?.get(host) {
        let keep = Duration::from_secs(if fw.is_some() { 600 } else { 60 });
        if at.elapsed() < keep {
            return fw.clone();
        }
    }
    let fw = crate::game_doctor::console_firmware(host).map(|f| f.to_string());
    if let Ok(mut g) = seen.lock() {
        g.insert(host.to_string(), (fw.clone(), Instant::now()));
    }
    fw
}

/// The firmware the backup `zip` says it was made on; None for one from before backups said.
pub fn firmware_of(zip: &Path) -> Option<String> {
    let note = noted(zip)?;
    let fw = note.get("firmware")?.as_str()?.trim();
    // Shown to people, from a file that may be anybody's.
    (!fw.is_empty() && fw.len() <= 8 && fw.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
        .then(|| fw.to_string())
}

/// The note in the comment of the backup `zip`; None for a zip this app did not make as one.
fn noted(zip: &Path) -> Option<Value> {
    note_in(&zip_comment(zip).ok()?)
}

/// The note `text` is (a backup's comment, or its small text file); None for anything else.
pub fn note_in(text: &str) -> Option<Value> {
    let note: Value = serde_json::from_str(text).ok()?;
    (note.get("ps5upload").and_then(Value::as_str) == Some("save-backup")).then_some(note)
}

/// What the save was when the backup that says `note` was made; None for one that does not say
/// (made before 14.0.21, or of a save that could not be measured).
pub fn listed_in(note: &Value) -> Option<Listed> {
    serde_json::from_value(note.get("save")?.clone()).ok()
}

/// [`listed_in`] the comment of the backup `zip` on this computer.
pub fn listed_at(zip: &Path) -> Option<Listed> {
    listed_in(&noted(zip)?)
}

/// The small text file of the backup file or path `backup`.
pub fn file_of(backup: &str) -> Option<String> {
    Some(format!("{}{FILE_END}", backup.strip_suffix(".zip")?))
}

fn path_of(zip: &Path) -> Option<PathBuf> {
    Some(zip.with_file_name(file_of(zip.file_name()?.to_str()?)?))
}

/// What the small text file of the backup `zip` holds; None for a backup that says nothing.
pub fn text_of(zip: &Path) -> Option<String> {
    text(&noted(zip)?)
}

/// `note` as the small text file has it.
pub fn text(note: &Value) -> Option<String> {
    serde_json::to_string_pretty(note)
        .ok()
        .map(|t| format!("{t}\n"))
}

/// Writes the small text file beside the backup `zip` on this computer. One that can't be written
/// is only logged: the backup is there, and says the same in its comment.
pub fn write_beside(zip: &Path) {
    let (Some(text), Some(at)) = (text_of(zip), path_of(zip)) else {
        return;
    };
    if let Err(e) = std::fs::write(&at, text) {
        crate::log_warn!("save backup: {} was not written: {e}", at.display());
    }
}

/// Removes the backup `zip` on this computer, and its small text file.
pub fn remove(zip: &Path) {
    if std::fs::remove_file(zip).is_ok() {
        if let Some(at) = path_of(zip) {
            let _ = std::fs::remove_file(at);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::save_openable::in_temp;

    const T: &str = "PPSA01234";

    fn about() -> About {
        About {
            console: Some("A0B1C2D3E4F5".into()),
            user: Some(0x1a2b_3c4d),
            title_id: Some(T.into()),
            game: Some("Astro Bot".into()),
            firmware: Some("14.42".into()),
            user_name: Some("Alex".into()),
            save: Some(WAS),
        }
    }

    const WAS: Listed = Listed {
        mtime: 1_798_653_571,
        size: 4096,
        fingerprint: 0,
    };

    fn entry(kind: &str, mtime: i64, size: i64) -> SaveEntry {
        SaveEntry {
            title_id: T.into(),
            user_id: 1,
            path: "/user/home/00000001/savedata_prospero/PPSA01234".into(),
            size,
            mtime,
            kind: kind.into(),
        }
    }

    /// A backup notes what its save was, where a check reads it back: in the zip's comment and
    /// in the small file beside it. A backup from before says nothing of it.
    #[test]
    fn a_backup_says_what_its_save_was() {
        in_temp(|tmp| {
            let zip = zip_with(tmp, &about().note());
            assert_eq!(listed_at(&zip), Some(WAS));
            let text = text_of(&zip).unwrap();
            assert_eq!(listed_in(&note_in(&text).unwrap()), Some(WAS));
            // What every version since 10.6.0 reads is still there.
            assert_eq!(local::backup_user(&zip, T), Some(0x1a2b_3c4d));
            let before = zip_with(tmp, &about().with(None).note());
            assert_eq!(listed_at(&before), None);
            assert_eq!(firmware_of(&before).as_deref(), Some("14.42"));
        });
        // A file that is no note of this app's says nothing, whatever it holds.
        assert_eq!(note_in(r#"{"save":{"mtime":1,"size":1}}"#), None);
        assert_eq!(note_in("not json"), None);
        let odd = note_in(r#"{"ps5upload":"save-backup","save":"yesterday"}"#).unwrap();
        assert_eq!(listed_in(&odd), None);
    }

    /// What a save is now is its own files, as one listing of its folder gives them: the newest
    /// time among them and their sizes together. The folder's own time and a folder inside it
    /// are not asked: the first stays where it was when a game rewrites its image in place.
    #[test]
    fn a_save_is_measured_by_its_files() {
        let files = [
            json!({ "name": "sdimg_sce_sdmemory", "kind": "file", "size": 70, "mtime": 200 }),
            json!({ "name": "sdimg_sce_bu_sce_sdmemory", "kind": "file", "size": 30, "mtime": 150 }),
            json!({ "name": "sce_sys", "kind": "dir", "size": 9, "mtime": 900 }),
        ];
        let want = listed_of(&files);
        assert_eq!((want.mtime, want.size), (200, 100));
        assert_ne!(want.fingerprint, 0);
        let asked = std::cell::RefCell::new(Vec::new());
        let list = |path: &str| {
            asked.borrow_mut().push(path.to_string());
            Ok(files.to_vec())
        };
        // Whatever the saves list said of it, and one listing, of its own folder.
        for kind in ["ps5", "ps4", ""] {
            assert_eq!(
                measure(&list, &entry(kind, 100, 1)),
                Ok(Some(want)),
                "{kind}"
            );
        }
        assert_eq!(asked.borrow().len(), 3);
        assert!(asked.borrow().iter().all(|p| p == &entry("", 0, 0).path));
        // An emulator's save is listed by the engine itself: taken as listed, nothing asked.
        let emulator = entry(crate::emulator_saves::KIND, 5, 9);
        let never = |_: &str| panic!("listed");
        assert_eq!(
            measure(&never, &emulator),
            Ok(Some(Listed {
                mtime: 5,
                size: 9,
                fingerprint: 0
            }))
        );
        assert_eq!(
            measure(&never, &entry(crate::emulator_saves::KIND, 0, 9)),
            Ok(None)
        );
        // No file with a time, or a folder that can't be listed.
        assert_eq!(
            measure(&|_| Ok(Vec::new()), &entry("ps5", 100, 1)),
            Ok(None)
        );
        assert!(measure(&|_| Err("gone".into()), &entry("ps5", 100, 1)).is_err());
    }

    /// The newest time and the sizes together don't tell every change. A game with several save
    /// images writes to an older one after the PS5's clock was set back: the newest time stays,
    /// and an image keeps its size. Every file's own time is in what a save is, so that is seen.
    #[test]
    fn a_file_written_while_the_clock_was_set_back_makes_another_save() {
        let file = |name: &str, mtime: i64| json!({ "name": name, "kind": "file", "size": 64, "mtime": mtime });
        let before = listed_of(&[file("sdimg_slot1", 2000), file("sdimg_slot2", 1000)]);
        // Slot 2 saved again, by a clock an hour back: still older than slot 1.
        let after = listed_of(&[file("sdimg_slot1", 2000), file("sdimg_slot2", 1500)]);
        assert_eq!((before.mtime, before.size), (after.mtime, after.size));
        assert_ne!(before, after);
        // The same files are the same save, in whatever order the PS5 lists them and whatever
        // folders are beside them.
        let again = listed_of(&[
            json!({ "name": "sce_sys", "kind": "dir", "size": 1, "mtime": 9000 }),
            file("sdimg_slot2", 1000),
            file("sdimg_slot1", 2000),
        ]);
        assert_eq!(before, again);
        // A slot's name counts too: one removed and one added of the same size and time.
        assert_ne!(
            before,
            listed_of(&[file("sdimg_slot1", 2000), file("sdimg_slot3", 1000)])
        );
        // It goes through the note as it is, and a note without one reads as before.
        let note = about().with(Some(before)).note();
        assert_eq!(listed_in(&note_in(&note).unwrap()), Some(before));
        assert!(!about().note().contains("fingerprint"));
    }

    fn zip_with(dir: &Path, note: &str) -> PathBuf {
        std::fs::create_dir_all(dir.join(T)).unwrap();
        std::fs::write(dir.join(T).join("sdimg_x"), b"x").unwrap();
        let zip = dir.join(format!("{T}_user1a2b3c4d_2026-12-01_101500.zip"));
        ps5upload_core::save_archive::zip_folder_noted(dir, T, &zip, note).unwrap();
        zip
    }

    #[test]
    fn a_backup_says_what_it_is_and_older_readers_still_find_their_fields() {
        in_temp(|tmp| {
            let zip = zip_with(tmp, &about().note());
            assert_eq!(firmware_of(&zip).as_deref(), Some("14.42"));
            // What every version since 10.6.0 reads.
            assert_eq!(local::backup_console(&zip).as_deref(), Some("A0B1C2D3E4F5"));
            assert_eq!(local::backup_user(&zip, T), Some(0x1a2b_3c4d));
            assert!(local::noted_backup(&zip));
            write_beside(&zip);
            let file = tmp.join(format!("{T}_user1a2b3c4d_2026-12-01_101500.about.json"));
            let text = std::fs::read_to_string(&file).unwrap();
            for part in [T, "Astro Bot", "14.42", "Alex", "1a2b3c4d"] {
                assert!(text.contains(part), "{part} in {text}");
            }
            assert!(text.contains(env!("CARGO_PKG_VERSION")));
            // It is no backup, and goes with the one it is about.
            assert!(!crate::save_layout::ours(
                T,
                "PPSA01234_user1a2b3c4d_2026-12-01_101500.about.json"
            ));
            remove(&zip);
            assert!(!zip.exists() && !file.exists());
        });
    }

    #[test]
    fn a_backup_from_before_says_nothing_and_is_read_as_always() {
        in_temp(|tmp| {
            let zip = zip_with(tmp, &local::backup_note(Some("A0B1"), Some(7)));
            assert_eq!(firmware_of(&zip), None);
            assert_eq!(local::backup_user(&zip, T), Some(7));
            let bare = zip_with(tmp, "");
            assert_eq!((firmware_of(&bare), text_of(&bare)), (None, None));
            write_beside(&bare);
            // Not a firmware: it would be shown to people as one.
            let odd = About {
                firmware: Some("13.60 <b>".into()),
                ..about()
            };
            assert_eq!(firmware_of(&zip_with(tmp, &odd.note())), None);
        });
    }

    #[test]
    fn what_is_not_known_is_left_out() {
        let some = About {
            user: Some(1),
            ..About::default()
        };
        let note: Value = serde_json::from_str(&some.note()).unwrap();
        assert!(note.get("game").is_none() && note.get("firmware").is_none());
        assert_eq!(About::default().note(), "");
    }
}
