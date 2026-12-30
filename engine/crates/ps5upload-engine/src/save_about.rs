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

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use ps5upload_core::save_archive::zip_comment;
use ps5upload_core::saves::SaveEntry;
use serde_json::{json, Value};

use crate::save_backup as local;

/// Most characters kept of a name that comes from the console.
const NAME_CHARS: usize = 100;

/// The ending of the small text file beside a backup, in place of `.zip`.
const FILE_END: &str = ".about.json";

/// What a backup says about itself; None for what nobody knew.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct About {
    pub console: Option<String>,
    pub user: Option<u32>,
    pub title_id: Option<String>,
    pub game: Option<String>,
    pub firmware: Option<String>,
    pub user_name: Option<String>,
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
        note.to_string()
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
    let note: Value = serde_json::from_str(&zip_comment(zip).ok()?).ok()?;
    (note.get("ps5upload").and_then(Value::as_str) == Some("save-backup")).then_some(note)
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
        }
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
