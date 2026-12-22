//! What a save backup was: the game's own words for the save ("Slot 1 [Auto] Find Clank · Follow
//! the Phantom"), a picture and the play time, so the moment to go back to can be picked by looking
//! instead of by date.
//!
//! All of it is read off the console right after a backup is made, and none of it opens the save:
//! - the words and the icon sit beside the sealed save, in `savedata_prospero_meta/user/<TITLE>`
//!   (`savedata_meta/user/<TITLE>` for a PS4 game): `<name>.sfo` and `<name>_icon0.png`, sometimes
//!   only as the system's `sce_bu_` copies (measured on 13.60);
//! - a screenshot of the game taken around then is a better picture than the icon, which many
//!   games never change (an HDR one is JPEG XR, which the engine can't open: the icon it is);
//! - the play time is the console's own total.
//!
//! Kept on this computer, by the backup's file name, in `save-moments/` of the state folder: the
//! backups themselves are not touched, so nothing about restoring them changes. Nothing here can
//! fail or hold up a backup: what can't be read is left out.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::Query;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use ps5upload_core::saves::{SaveEntry, ScreenshotEntry};
use serde::{Deserialize, Serialize};

use crate::save_backup::{self as local, BackupFile};

/// Backups remembered; the oldest go first.
const KEEP: usize = 3000;
/// A screenshot this long before the save (or this little after it) shows the same moment.
const SHOT_BEFORE_SECS: i64 = 2 * 3600;
const SHOT_AFTER_SECS: i64 = 10 * 60;
/// The largest picture read off the console, and how wide it is kept.
const PICTURE_MAX: u64 = 6 * 1024 * 1024;
const PICTURE_SIDE: u32 = 480;
/// The longest description kept, in characters.
const WORDS_MAX: usize = 140;
/// The screenshots and play time of a console are read once for a run of backups.
const FRESH: Duration = Duration::from_secs(45);

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Moment {
    /// What the game says about the save.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub words: Option<String>,
    /// When the game wrote the save (unix seconds, the console's clock).
    #[serde(default)]
    pub saved_at: i64,
    /// The game's play time by then, as the console counts it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub play_secs: Option<u64>,
    /// The picture's name, for `GET /api/save-backup/picture?name=`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<String>,
    /// The picture is a screenshot, not the save's icon.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub screenshot: bool,
}

/// A backup with what is known about its moment.
#[derive(Debug, Serialize)]
pub(crate) struct Told {
    #[serde(flatten)]
    pub backup: BackupFile,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moment: Option<Moment>,
}

// ── reading a console ───────────────────────────────────────────────────

/// A file in a folder on the console.
#[derive(Clone, Debug)]
struct Found {
    name: String,
    size: u64,
    mtime: i64,
}

/// What is read from the console; tests bring their own.
trait Look {
    fn files(&self, dir: &str) -> Vec<Found>;
    fn read(&self, path: &str, max: u64) -> Option<Vec<u8>>;
    fn screenshots(&self) -> Vec<ScreenshotEntry>;
    fn play_secs(&self, title_id: &str) -> Option<u64>;
}

struct Live<'a>(&'a str);

/// What is the same for every save of a console, read once per run.
#[derive(Clone, Default)]
struct Shared {
    shots: Vec<ScreenshotEntry>,
    played: BTreeMap<String, u64>,
}

impl Live<'_> {
    fn shared(&self) -> Shared {
        static LAST: Mutex<Option<(String, Instant, Shared)>> = Mutex::new(None);
        let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((host, at, s)) = last.as_ref() {
            if host == self.0 && at.elapsed() < FRESH {
                return s.clone();
            }
        }
        let s = Shared {
            shots: ps5upload_core::saves::list_screenshots(self.0)
                .map(|l| l.items)
                .unwrap_or_default(),
            played: ps5upload_core::activity::activity_db_query(self.0, "play_time")
                .inspect(|r| {
                    crate::play_history::note(self.0, r);
                })
                .map(|r| {
                    r.rows
                        .into_iter()
                        .filter_map(|r| {
                            let secs = u64::try_from(r.total_seconds?).ok()?;
                            (secs > 0).then_some((r.title_id, secs))
                        })
                        .collect()
                })
                .unwrap_or_default(),
        };
        *last = Some((self.0.to_string(), Instant::now(), s.clone()));
        s
    }
}

impl Look for Live<'_> {
    fn files(&self, dir: &str) -> Vec<Found> {
        local::folder_entries(self.0, dir)
            .unwrap_or_default()
            .iter()
            .filter(|e| e.get("kind").and_then(|k| k.as_str()) == Some("file"))
            .filter_map(|e| {
                Some(Found {
                    name: e.get("name")?.as_str()?.to_string(),
                    size: e.get("size").and_then(|s| s.as_u64()).unwrap_or(0),
                    mtime: e.get("mtime").and_then(|m| m.as_i64()).unwrap_or(0),
                })
            })
            .collect()
    }

    fn read(&self, path: &str, max: u64) -> Option<Vec<u8>> {
        const PIECE: u64 = 1024 * 1024;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let piece =
                ps5upload_core::fs_ops::fs_read(self.0, path, out.len() as u64, PIECE).ok()?;
            let n = piece.len() as u64;
            out.extend_from_slice(&piece);
            if out.len() as u64 > max {
                return None;
            }
            if n < PIECE {
                return (!out.is_empty()).then_some(out);
            }
        }
    }

    fn screenshots(&self) -> Vec<ScreenshotEntry> {
        self.shared().shots
    }

    fn play_secs(&self, title_id: &str) -> Option<u64> {
        self.shared().played.get(title_id).copied()
    }
}

// ── the save's own words and icon ───────────────────────────────────────

/// Where the console keeps the details of the saves in `save_path`; None for an emulator's save.
fn details_dir(save_path: &str) -> Option<String> {
    let (home, title) = save_path.trim_end_matches('/').rsplit_once('/')?;
    let (user, kind) = home.rsplit_once('/')?;
    let meta = match kind {
        "savedata_prospero" => "savedata_prospero_meta",
        "savedata" => "savedata_meta",
        _ => return None,
    };
    (user.starts_with("/user/home/") && !title.is_empty())
        .then(|| format!("{user}/{meta}/user/{title}"))
}

const SYSTEM_COPY: &str = "sce_bu_";

/// The details files, the one the game wrote last first. The system's copy of one counts as it
/// (often it is the only one); the console's own memory save says nothing about the game.
fn newest_details(files: &[Found]) -> Vec<&Found> {
    let mut out: Vec<&Found> = files
        .iter()
        .filter(|f| f.name.ends_with(".sfo") && f.size <= 64 * 1024)
        .filter(|f| !f.name.contains("sce_sdmemory"))
        .collect();
    out.sort_by(|a, b| {
        b.mtime
            .cmp(&a.mtime)
            .then_with(|| {
                let copy = |f: &Found| f.name.starts_with(SYSTEM_COPY);
                copy(a).cmp(&copy(b))
            })
            .then_with(|| a.name.cmp(&b.name))
    });
    out
}

fn letters(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// What the game says about the save in its details: its title, then its subtitle and detail when
/// they add something. A game that only repeats the file's name, or a placeholder, says nothing.
fn words_of(sfo: &[u8]) -> Option<String> {
    let keys = ps5upload_core::game_meta::parse_sfo_string_keys(sfo).ok()?;
    let file = keys
        .get("SAVEDATA_DIRECTORY")
        .map(|s| letters(s))
        .unwrap_or_default();
    let mut parts: Vec<String> = Vec::new();
    for key in ["MAINTITLE", "SUBTITLE", "DETAIL"] {
        let Some(v) = keys.get(key) else { continue };
        let v = v.split_whitespace().collect::<Vec<_>>().join(" ");
        let same = letters(&v);
        if same.is_empty() || same == file || same == "defaultsave" || same == "saveddata" {
            continue;
        }
        if parts.iter().any(|p| letters(p) == same) {
            continue;
        }
        parts.push(v);
    }
    let all = parts.join(" · ");
    if all.is_empty() {
        return None;
    }
    if all.chars().count() <= WORDS_MAX {
        return Some(all);
    }
    let cut: String = all.chars().take(WORDS_MAX - 1).collect();
    Some(format!("{}…", cut.trim_end()))
}

/// The icon of the save whose details are `details`, among `files`.
fn icon_beside<'a>(files: &'a [Found], details: &str) -> Option<&'a Found> {
    let stem = details.strip_suffix(".sfo")?;
    let own = stem.strip_prefix(SYSTEM_COPY).unwrap_or(stem);
    [
        format!("{own}_icon0.png"),
        format!("{SYSTEM_COPY}{own}_icon0.png"),
    ]
    .iter()
    .find_map(|n| files.iter().find(|f| f.name == *n))
}

// ── the screenshot ──────────────────────────────────────────────────────

/// The screenshot of `title_id` closest to when the save was written, of those that open here.
fn shot_near<'a>(
    shots: &'a [ScreenshotEntry],
    title_id: &str,
    saved_at: i64,
) -> Option<&'a ScreenshotEntry> {
    let folder = format!("/{title_id}/");
    shots
        .iter()
        .filter(|s| s.path.contains(&folder) && s.path.contains("/av_contents/photo/"))
        .filter(|s| is_plain_picture(&s.path))
        .filter(|s| {
            let after = s.mtime.saturating_sub(saved_at);
            (-SHOT_BEFORE_SECS..=SHOT_AFTER_SECS).contains(&after)
        })
        .min_by_key(|s| s.mtime.saturating_sub(saved_at).unsigned_abs())
}

/// The console's small copy of an ordinary screenshot (as the app's `captureThumb.ts` has it).
fn small_copy(shot: &str) -> String {
    let small = shot.replacen("/av_contents/photo/", "/av_contents/thumbnails/photo/", 1);
    format!("{small}.jpeg")
}

fn is_plain_picture(path: &str) -> bool {
    let p = path.to_ascii_lowercase();
    [".jpg", ".jpeg", ".png"].iter().any(|e| p.ends_with(e))
}

/// The picture as it is kept: a small JPEG. None when it does not open.
fn kept_picture(bytes: Vec<u8>) -> Option<Vec<u8>> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().ok()?;
    let img = if img.width() > PICTURE_SIDE || img.height() > PICTURE_SIDE {
        img.thumbnail(PICTURE_SIDE, PICTURE_SIDE)
    } else {
        img
    };
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82)
        .encode_image(&img.to_rgb8())
        .ok()?;
    Some(out)
}

/// Everything about the save `entry` as it is now, and its picture.
fn look(at: &dyn Look, entry: &SaveEntry) -> (Moment, Option<Vec<u8>>) {
    let mut m = Moment {
        saved_at: entry.mtime,
        play_secs: at.play_secs(&entry.title_id),
        ..Moment::default()
    };
    let mut icon: Option<String> = None;
    if let Some(dir) = details_dir(&entry.path) {
        let files = at.files(&dir);
        let details = newest_details(&files);
        if let Some(last) = details.first() {
            m.words = at
                .read(&format!("{dir}/{}", last.name), 64 * 1024)
                .and_then(|b| words_of(&b));
            icon = icon_beside(&files, &last.name)
                .filter(|f| f.size <= PICTURE_MAX)
                .map(|f| format!("{dir}/{}", f.name));
        }
    }
    let shots = at.screenshots();
    let shot = shot_near(&shots, &entry.title_id, entry.mtime).and_then(|s| {
        at.read(&small_copy(&s.path), PICTURE_MAX)
            .and_then(kept_picture)
            .or_else(|| {
                // No small copy (yet): the screenshot itself.
                at.read(&s.path, PICTURE_MAX).and_then(kept_picture)
            })
    });
    m.screenshot = shot.is_some();
    let picture = shot.or_else(|| {
        icon.and_then(|p| at.read(&p, PICTURE_MAX))
            .and_then(kept_picture)
    });
    (m, picture)
}

// ── keeping them ────────────────────────────────────────────────────────

/// One reader-changer-writer of the index at a time.
static INDEX: Mutex<()> = Mutex::new(());

fn folder() -> Option<PathBuf> {
    local::state_file("save-moments")
}

type Index = BTreeMap<String, Moment>;

fn read_index(dir: &Path) -> Index {
    local::load_from(&dir.join("index.json"))
}

/// Remembers `m` for the backup `file`, drops the oldest past [`KEEP`], and the pictures nothing
/// names any more.
fn keep(dir: &Path, file: &str, mut m: Moment, picture: Option<Vec<u8>>) -> std::io::Result<()> {
    use sha2::{Digest, Sha256};
    let _one = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    std::fs::create_dir_all(dir)?;
    if let Some(bytes) = picture {
        // Named after what it shows: an icon a game never changes is kept once.
        let sum = Sha256::digest(&bytes);
        let hex: String = sum.iter().take(16).map(|b| format!("{b:02x}")).collect();
        let name = format!("{hex}.jpg");
        let to = dir.join(&name);
        if !to.exists() {
            let part = dir.join(format!("{name}.part"));
            std::fs::write(&part, &bytes)?;
            std::fs::rename(&part, &to)?;
        }
        m.picture = Some(name);
    }
    let mut index = read_index(dir);
    index.insert(file.to_string(), m);
    if index.len() > KEEP {
        let mut by_age: Vec<(i64, String)> =
            index.iter().map(|(f, m)| (m.saved_at, f.clone())).collect();
        by_age.sort();
        for (_, f) in by_age.iter().take(index.len() - KEEP) {
            index.remove(f);
        }
    }
    local::save_to(&dir.join("index.json"), &index)?;
    let named: BTreeSet<&str> = index
        .values()
        .filter_map(|m| m.picture.as_deref())
        .collect();
    for e in std::fs::read_dir(dir)?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if is_picture(&name) && !named.contains(name.as_str()) {
            let _ = std::fs::remove_file(e.path());
        }
    }
    Ok(())
}

/// Called once the backup `file` of `entry` is made. Best effort: a backup is never the worse for
/// it.
pub(crate) fn note(host: &str, entry: &SaveEntry, file: &str) {
    let Some(dir) = folder() else { return };
    let (m, picture) = look(&Live(host), entry);
    if m.words.is_none() && m.play_secs.is_none() && picture.is_none() {
        return;
    }
    if let Err(e) = keep(&dir, file, m, picture) {
        crate::log_warn!("save backup: what {file} shows could not be kept: {e}");
    }
}

/// The backups with what is known about each.
pub(crate) fn tell(backups: Vec<BackupFile>) -> Vec<Told> {
    let index = folder().map(|d| read_index(&d)).unwrap_or_default();
    told(backups, &index)
}

fn told(backups: Vec<BackupFile>, index: &Index) -> Vec<Told> {
    backups
        .into_iter()
        .map(|backup| Told {
            moment: index.get(&backup.file).cloned(),
            backup,
        })
        .collect()
}

/// Whether `name` is one of the pictures kept here (and so only a name, never a path).
fn is_picture(name: &str) -> bool {
    name.strip_suffix(".jpg").is_some_and(|stem| {
        stem.len() == 32 && stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

#[derive(Deserialize)]
pub struct PictureQuery {
    pub name: String,
}

/// `GET /api/save-backup/picture?name=` — the picture of a backup's moment, as the lists name it.
pub async fn get_picture(Query(q): Query<PictureQuery>) -> Response {
    let gone = || local::json_error(StatusCode::NOT_FOUND, "no such picture");
    let Some(dir) = folder().filter(|_| is_picture(&q.name)) else {
        return gone();
    };
    match tokio::fs::read(dir.join(&q.name)).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                // Its name is made from what it shows: it never changes.
                (
                    header::CACHE_CONTROL,
                    "private, max-age=31536000, immutable",
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => gone(),
    }
}

#[cfg(test)]
#[path = "save_moments_tests.rs"]
mod tests;
