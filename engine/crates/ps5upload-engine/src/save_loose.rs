//! Save files that are in no backup of this app's: a folder with the PS5's own save images
//! (`sdimg_…`) on a drive of the PS5 or on this computer, copied there by hand or by another
//! program. They are recognised by their names wherever they lie, and restored like a backup made
//! on another PS5 (`save_copy::restore_to_console`): opened on the PS5 first, away from the
//! saves, then made the chosen user's, with the save there now backed up first and put back if a
//! step fails.
//!
//! An image does not say outside which game it is of. The title ID is taken from the names of the
//! folders above it, the nearest one that has it; when none does, the person is asked, and nothing
//! is guessed. A folder's name and a person can both be wrong, and most games call their main
//! image the same, so once the files are on the PS5 to be tried the save itself is asked: one that
//! names another game is refused there, before the save of the game asked for is touched
//! (`save_copy::restore_files_to_console`).

use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::save_archive::{auto_backup_stem, cleanup_temp_dir, make_temp_dir, zip_folder};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::save_backup::{self as local, is_console_backup_image, json_error};
use crate::save_backup_console::{Drive, Live};
use crate::save_copy::{self, Failed};
use crate::save_layout::{self as layout, List};

/// How far below the folder asked for save files are looked for, and in how many folders at most:
/// a drive full of games has thousands.
const DEPTH: usize = 6;
const FOLDERS: usize = 500;

/// A folder with save files.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Loose {
    /// The folder.
    pub path: String,
    /// Its save images, without the console's own backup copies.
    pub images: Vec<String>,
    pub size: u64,
    /// The game, when a folder's name says it.
    pub title_id: Option<String>,
    /// The user's ID on the PS5 it is from, for a copy of its `home` folder.
    pub user: Option<String>,
}

/// Whether `name` is a save image a restore can use.
fn is_image(name: &str) -> bool {
    name.starts_with("sdimg_")
        && name.len() > "sdimg_".len()
        && !name.ends_with(".bin")
        && !name.contains(['/', '\\', ':'])
        && !is_console_backup_image(name)
}

fn parts(path: &str) -> Vec<&str> {
    path.split(['/', '\\']).filter(|p| !p.is_empty()).collect()
}

/// The title ID in the nearest folder name of `path` that starts with one (`PPSA01234`,
/// `PPSA01234 - Game`, `PPSA01234_backup`).
pub fn title_in(path: &str) -> Option<String> {
    parts(path).iter().rev().find_map(|p| {
        let id = p.get(..9)?;
        let ends = !p[9..].starts_with(|c: char| c.is_alphanumeric());
        (ends && crate::looks_like_title_id(id)).then(|| id.to_string())
    })
}

/// The user of a copy of the console's own folders (`…/<8 hex>/savedata_prospero/…`).
fn user_in(path: &str) -> Option<String> {
    let parts = parts(path);
    let at = parts.iter().position(|p| *p == "savedata_prospero")?;
    let hex = parts.get(at.checked_sub(1)?)?;
    (hex.len() == 8 && hex.bytes().all(|b| b.is_ascii_hexdigit())).then(|| hex.to_lowercase())
}

/// The folders with save files under `root` (seen through `list`), and whether there was more to
/// look at than is looked at. A PS4 game's are left out: they can't be put on this way.
pub fn find(root: &str, list: &List) -> Result<(Vec<Loose>, bool), String> {
    let mut found = Vec::new();
    let mut cut = false;
    let mut next = std::collections::VecDeque::from([(String::new(), 0usize)]);
    let mut looked = 0;
    while let Some((rel, depth)) = next.pop_front() {
        if looked == FOLDERS {
            cut = true;
            break;
        }
        looked += 1;
        // The folder asked for has to be there; one inside it that can't be read is passed over.
        let entries = match list(&rel) {
            Ok(e) => e,
            Err(e) if rel.is_empty() => return Err(e),
            Err(_) => continue,
        };
        let mut images: Vec<(&str, u64)> = entries
            .iter()
            .filter(|(n, dir, size)| !dir && *size > 0 && is_image(n))
            .map(|(n, _, size)| (n.as_str(), *size))
            .collect();
        if !images.is_empty() {
            images.sort();
            let path = layout::join(root, &rel);
            let title_id = title_in(&path);
            if !title_id.as_deref().is_some_and(|t| t.starts_with("CUSA")) {
                found.push(Loose {
                    images: images.iter().map(|(n, _)| n.to_string()).collect(),
                    size: images.iter().map(|(_, s)| s).sum(),
                    user: user_in(&path),
                    title_id,
                    path,
                });
            }
            continue;
        }
        // A game's own folder holds thousands of folders and no saves.
        if entries.iter().any(|(n, dir, _)| !dir && n == "eboot.bin") {
            continue;
        }
        let mut dirs: Vec<&str> = entries
            .iter()
            .filter(|(n, dir, _)| {
                *dir && !n.starts_with(['.', '$']) && n != "System Volume Information"
            })
            .map(|(n, _, _)| n.as_str())
            .collect();
        dirs.sort_unstable();
        if depth == DEPTH {
            cut |= !dirs.is_empty();
            continue;
        }
        next.extend(dirs.iter().map(|d| (layout::join(&rel, d), depth + 1)));
    }
    Ok((found, cut))
}

/// Whether `path` is a folder on a drive of the console that may be looked through.
fn console_path_ok(path: &str) -> bool {
    let drive = path == "/data" || ["/mnt/", "/data/"].iter().any(|r| path.starts_with(r));
    drive
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .skip(1)
            .all(|p| !p.is_empty() && p != "." && p != "..")
}

fn check_path(on_console: bool, path: &str) -> Result<String, String> {
    let path = path.trim();
    // "/" and "C:\" stay whole.
    let cut = path.trim_end_matches(['/', '\\']);
    let path = match cut.is_empty() || cut.ends_with(':') {
        true => path,
        false => cut,
    };
    let ok = match on_console {
        true => console_path_ok(path),
        false => Path::new(path).is_absolute(),
    };
    match ok {
        true => Ok(path.to_string()),
        false => Err(format!(
            "{path} is not a folder save files can be looked for in"
        )),
    }
}

#[derive(Deserialize)]
pub struct FindBody {
    #[serde(default, alias = "console", alias = "host")]
    pub addr: String,
    /// The folder to look in.
    pub path: String,
    /// It is on a drive of the PS5 at `addr`, else on the computer the engine runs on.
    #[serde(default)]
    pub on_console: bool,
}

/// `POST /api/save-backup/loose` `{addr, path, on_console}` — the folders with PS5 save files
/// (`sdimg_…`) in `path` or below it: `{found: [{path, images, size, title_id, user}], cut}`.
/// `title_id` is null when no folder's name says it; `cut`: not every folder was looked at.
pub async fn post_find(Json(b): Json<FindBody>) -> Response {
    let on_console = b.on_console;
    let r = tokio::task::spawn_blocking(move || {
        let path = check_path(b.on_console, &b.path)?;
        if b.on_console {
            let c = Live(b.addr.trim());
            find(&path, &|rel| c.list(&layout::join(&path, rel)))
        } else {
            find(&path, &local::local_list(&path))
        }
    })
    .await;
    match r {
        Ok(Ok((found, cut))) => {
            crate::log_info!("{}", found_line(&found, cut, on_console));
            Json(json!({ "found": found, "cut": cut })).into_response()
        }
        Ok(Err(e)) => json_error(StatusCode::BAD_REQUEST, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// What a look for save files found, for the engine log: counts, no folder and no name.
fn found_line(found: &[Loose], cut: bool, on_console: bool) -> String {
    let images: usize = found.iter().map(|f| f.images.len()).sum();
    let named = found.iter().filter(|f| f.title_id.is_some()).count();
    format!(
        "save loose files: {} folder(s) with {images} save image(s) found {}, {named} with the game in a folder's name{}",
        found.len(),
        match on_console {
            true => "on a drive of the PS5",
            false => "on this computer",
        },
        match cut {
            true => "; not every folder was looked at",
            false => "",
        }
    )
}

/// Makes the save files in the folder `from` (its images, brought into a folder here by `bring`)
/// a backup zip of `title_id` in `tmp`; its path. No note says where it is from: nobody knows.
fn as_backup(
    tmp: &Path,
    title_id: &str,
    user: u32,
    images: &[String],
    bring: &dyn Fn(&str, &Path) -> Result<(), String>,
) -> Result<PathBuf, String> {
    if images.is_empty() {
        return Err("there are no PS5 save files (sdimg_…) in this folder".into());
    }
    let src = tmp.join("files");
    let dir = src.join(title_id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("copy: {e}"))?;
    for name in images {
        bring(name, &dir)?;
    }
    let name = format!(
        "{}{}.zip",
        auto_backup_stem(title_id, user),
        local::stamp(local::now_ms())
    );
    let zip = tmp.join(name);
    zip_folder(&src, title_id, &zip).map_err(|e| format!("zip: {e:#}"))?;
    Ok(zip)
}

#[derive(Deserialize)]
pub struct RestoreBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    /// The folder with the save files.
    pub path: String,
    #[serde(default)]
    pub on_console: bool,
    /// The game they are of: from `loose`, or as the person says.
    pub title_id: String,
    pub to_user: u32,
}

/// `POST /api/save-backup/loose/restore` `{addr, path, on_console, title_id, to_user}` — the save
/// files in `path` into `to_user`'s save of the game, as a backup from another PS5 goes in: opened
/// on the PS5 first, away from the saves, the save there now backed up first and put back if a
/// step fails. The files are never changed. PS5 saves only. Files that say they are of another
/// game than `title_id` are refused with nothing changed; `game: {title_id, name}` in the answer
/// is the game they name, when they name one.
pub async fn post_restore(Json(b): Json<RestoreBody>) -> Response {
    save_copy::blocking(move || restore(&b), save_copy::done_json).await
}

fn restore(b: &RestoreBody) -> Result<save_copy::Done, Failed> {
    let title_id = b.title_id.trim().to_ascii_uppercase();
    if !crate::looks_like_title_id(&title_id) {
        return Err("Pick the game these save files are from.".into());
    }
    let path = check_path(b.on_console, &b.path)?;
    let host = b.addr.trim();
    let c = Live(host);
    let entries = match b.on_console {
        true => c.list(&path)?,
        false => local::local_list(&path)("")?,
    };
    let mut images: Vec<String> = entries
        .into_iter()
        .filter(|(n, dir, size)| !dir && *size > 0 && is_image(n))
        .map(|(n, _, _)| n)
        .collect();
    images.sort();
    let user = user_in(&path)
        .and_then(|h| u32::from_str_radix(&h, 16).ok())
        .unwrap_or(0);
    let tmp = make_temp_dir(&title_id)?;
    let bring = |name: &str, dir: &Path| match b.on_console {
        true => c.download(&format!("{path}/{name}"), dir),
        false => {
            let from = Path::new(&path).join(name);
            std::fs::copy(&from, dir.join(name))
                .map(|_| ())
                .map_err(|e| format!("{}: {e}", from.display()))
        }
    };
    crate::log_info!(
        "save loose files: {} save image(s) {} to restore as {title_id} for user {:08x}",
        images.len(),
        match b.on_console {
            true => "on a drive of the PS5",
            false => "on this computer",
        },
        b.to_user
    );
    let r = as_backup(&tmp, &title_id, user, &images, &bring)
        .map_err(|e| {
            // A restore that starts says itself how it ends (`save_copy`).
            crate::log_warn!(
                "save loose files: {title_id}: the files could not be taken to restore them: {}",
                save_copy::brief(&e)
            );
            Failed::from(e)
        })
        .and_then(|zip| {
            let file = zip
                .file_name()
                .map(|f| f.to_string_lossy().into_owned())
                .unwrap_or_default();
            save_copy::restore_files_to_console(
                &save_copy::Live::new(host),
                &title_id,
                &file,
                &zip,
                b.to_user,
            )
        });
    let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    let d = r?;
    crate::log_info!(
        "save loose files: {title_id}: restored into {} on {host} (the save itself names {})",
        d.to,
        d.game.as_ref().map_or("no game", |g| g.title_id.as_str())
    );
    Ok(d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::save_layout::tests::Tree;
    use crate::save_openable::in_temp;

    /// What a look found goes into the engine log as counts: a folder on someone's computer
    /// carries their name.
    #[test]
    fn what_was_found_is_logged_as_counts() {
        let loose = |path: &str, images: &[&str], title: Option<&str>| Loose {
            path: path.into(),
            images: images.iter().map(|i| i.to_string()).collect(),
            size: 1,
            title_id: title.map(String::from),
            user: None,
        };
        let found = [
            loose("/home/alex/my save", &["sdimg_a", "sdimg_b"], None),
            loose("/home/alex/PPSA01234", &["sdimg_a"], Some("PPSA01234")),
        ];
        let line = found_line(&found, true, false);
        assert_eq!(
            line,
            "save loose files: 2 folder(s) with 3 save image(s) found on this computer, 1 with the game in a folder's name; not every folder was looked at"
        );
        assert_eq!(
            found_line(&[], false, true),
            "save loose files: 0 folder(s) with 0 save image(s) found on a drive of the PS5, 0 with the game in a folder's name"
        );
    }

    #[test]
    fn save_files_are_found_wherever_they_lie_and_no_game_is_guessed() {
        let tree = Tree::with(&[
            // By hand, one folder.
            "my save/sdimg_sce_sdmemory",
            "my save/sdimg_sce_bu_sce_sdmemory",
            "my save/readme.txt",
            // The game's ID in a folder above; the nearest one counts.
            "PPSA09999/old/PPSA01234 - Game/x/sdimg_STARBOARD",
            // A copy of the console's own folders.
            "home/1A2B3C4D/savedata_prospero/PPSA05678/sdimg_A",
            // Not save files, a PS4 game's, only the console's backup copy, a game.
            "PPSA01111/PPSA01111.zip",
            "CUSA01234/sdimg_SAVEDATA00",
            "bu/sdimg_sce_bu_A",
            "game/eboot.bin",
            "game/a/sdimg_B",
            ".hidden/sdimg_C",
        ]);
        let (found, cut) = find("/mnt/usb0", &|r| tree.list(r)).unwrap();
        assert!(!cut);
        let mut got: Vec<_> = found
            .iter()
            .map(|f| (f.path.as_str(), f.title_id.as_deref(), f.user.as_deref()))
            .collect();
        got.sort();
        assert_eq!(
            got,
            [
                (
                    "/mnt/usb0/PPSA09999/old/PPSA01234 - Game/x",
                    Some("PPSA01234"),
                    None
                ),
                (
                    "/mnt/usb0/home/1A2B3C4D/savedata_prospero/PPSA05678",
                    Some("PPSA05678"),
                    Some("1a2b3c4d")
                ),
                ("/mnt/usb0/my save", None, None),
            ]
        );
        let mine = found.iter().find(|f| f.title_id.is_none()).unwrap();
        assert_eq!(mine.images, ["sdimg_sce_sdmemory"]);
        // The folder picked can be the save's own.
        assert_eq!(
            title_in("C:\\Users\\a\\PPSA01234").as_deref(),
            Some("PPSA01234")
        );
        assert_eq!(title_in("/b/PPSA012345/x"), None);
        assert!(find("/mnt/usb0", &|_| Err("gone".into())).is_err());
    }

    #[test]
    fn a_big_drive_is_looked_through_only_so_far_and_says_so() {
        let many = |rel: &str| {
            Ok((0..FOLDERS)
                .map(|i| (format!("{i}"), true, 0))
                .filter(|_| rel.is_empty())
                .collect())
        };
        assert!(find("/data", &many).unwrap().1);
        let deep = |_: &str| Ok(vec![("d".to_string(), true, 0)]);
        assert!(find("/data", &deep).unwrap().1);
    }

    #[test]
    fn loose_files_become_a_backup_that_claims_no_origin() {
        in_temp(|tmp| {
            let from = tmp.join("usb");
            std::fs::create_dir_all(&from).unwrap();
            std::fs::write(from.join("sdimg_A"), b"sealed").unwrap();
            let bring = |n: &str, dir: &Path| {
                std::fs::copy(from.join(n), dir.join(n))
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            };
            let zip = as_backup(tmp, "PPSA01234", 0, &["sdimg_A".into()], &bring).unwrap();
            let name = zip.file_name().unwrap().to_str().unwrap();
            assert!(layout::ours("PPSA01234", name), "{name}");
            assert_eq!(local::backup_console(&zip), None);
            let out = tmp.join("out");
            std::fs::create_dir_all(&out).unwrap();
            ps5upload_core::save_archive::unzip_strict(&zip, &out, "PPSA01234").unwrap();
            assert_eq!(
                std::fs::read(out.join("PPSA01234/sdimg_A")).unwrap(),
                b"sealed"
            );
            assert!(from.join("sdimg_A").exists());
            assert!(as_backup(tmp, "PPSA01234", 0, &[], &bring).is_err());
        });
    }

    #[test]
    fn only_drives_and_whole_paths_are_looked_through() {
        assert_eq!(check_path(true, "/mnt/usb0/").unwrap(), "/mnt/usb0");
        for bad in ["/user/home", "/mnt/usb0/../x", "/system_data", "usb0", ""] {
            assert!(check_path(true, bad).is_err(), "{bad}");
        }
        assert!(check_path(false, "saves").is_err());
    }
}
