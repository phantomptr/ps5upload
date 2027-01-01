//! `GET /api/ps5/captures/thumb?addr=&path=&size=&mtime=`: the small preview picture of one
//! screenshot or video clip, for the lists on phones and in a browser.
//!
//! The console keeps such a picture for each capture (`/user/av_contents/thumbnails/...`), and only
//! that file is read, never the capture itself. It is kept on this computer or phone, in the
//! engine's own data folder, so a list opened again asks the console for nothing. What is kept is
//! found by console, path, size and time, so a file that was replaced is never shown as the old one.
//!
//! A preview is the least important thing a console can be asked for: one is read at a time, and
//! none while a transfer, an install, a file operation or Remote Play runs there. A console that
//! does not answer is left alone for a while.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::console_file_get::{bad_path, capture_type};
use crate::{console_addr_or_default, json_err, AppState};

/// What is kept at most, for all consoles together.
const MAX_KEPT: u64 = 128 * 1024 * 1024;
/// The largest file taken for a preview picture. Real ones had about 0.5 MiB (SDR, FW 13.60).
const MAX_THUMB: usize = 4 * 1024 * 1024;
/// How long the console may take for one.
const READ_TIMEOUT: Duration = Duration::from_secs(8);
/// How long a console that did not answer is not asked again.
const SILENT_FOR: Duration = Duration::from_secs(30);
/// A kept picture's time of last use is written again only after this long.
const USED_AGAIN: Duration = Duration::from_secs(60 * 60);

const ROOT: &str = "/user/av_contents/";

#[derive(Deserialize)]
pub(crate) struct ThumbQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The screenshot or clip, as the list names it.
    path: String,
    /// Its size in bytes, from the list.
    #[serde(default)]
    size: u64,
    /// Its time (Unix seconds), from the list. Without one the picture is shown but not kept.
    #[serde(default)]
    mtime: u64,
}

/// Where the console keeps the preview of the capture at `path`, as measured on FW 13.60 (the same
/// as client lib/captureThumb.ts). A path in the thumbnails tree is its own: the console lists one
/// whose capture is gone. None for anything that is no capture.
fn thumb_path(path: &str) -> Option<String> {
    if bad_path(path) || path.split('/').skip(1).any(|s| s.is_empty() || s == ".") {
        return None;
    }
    let video = capture_type(path)?.starts_with("video/");
    let rest = path.strip_prefix(ROOT)?;
    if rest.starts_with("thumbnails/photo/") || rest.starts_with("thumbnails/video/") {
        return (!video).then(|| path.to_string());
    }
    let ext = match (rest.split_once('/')?.0, video) {
        // An SDR clip (.mp4) has a JPEG, an HDR one (.webm) a JPEG XR.
        ("video", true) if path.to_ascii_lowercase().ends_with(".mp4") => "jpeg",
        ("video", true) => "jxr",
        ("photo", false) if path.to_ascii_lowercase().ends_with(".jxr") => "jxr",
        ("photo", false) => "jpeg",
        _ => return None,
    };
    Some(format!("{ROOT}thumbnails/{rest}.{ext}"))
}

/// The media type of a picture by its first bytes. None: damaged, or no picture.
fn picture_type(b: &[u8]) -> Option<&'static str> {
    match b {
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, ..] => Some("image/png"),
        [b'I', b'I', 0xBC, 0x01, ..] | [b'M', b'M', 0xBC, 0x01, ..] => Some("image/jxr"),
        _ => None,
    }
}

/// The pictures kept on disk: `<root>/<console>/<path>-<size>-<time>.img`, the first two as hashes.
struct Kept {
    root: PathBuf,
    max: u64,
    /// The bytes kept, counted on the first write. Held while files are written or removed.
    total: Mutex<Option<u64>>,
}

fn short_hash(text: &str) -> String {
    blake3::hash(text.as_bytes()).to_hex().as_str()[..32].to_string()
}

impl Kept {
    fn new(root: PathBuf, max: u64) -> Self {
        Self {
            root,
            max,
            total: Mutex::new(None),
        }
    }

    fn console_dir(&self, addr: &str) -> PathBuf {
        self.root
            .join(short_hash(&crate::helper_stop::console_key(addr)))
    }

    fn file(&self, want: &Want) -> PathBuf {
        self.console_dir(&want.addr).join(format!(
            "{}-{:x}-{:x}.img",
            short_hash(&want.path),
            want.size,
            want.mtime
        ))
    }

    fn get(&self, want: &Want) -> Option<Vec<u8>> {
        if want.mtime == 0 {
            return None;
        }
        let file = self.file(want);
        let bytes = fs::read(&file).ok()?;
        if picture_type(&bytes).is_none() {
            // Cut off by a crash or a full disk: read from the console again.
            let _ = fs::remove_file(&file);
            return None;
        }
        // The oldest go first, so one that is looked at counts as new.
        let used = fs::metadata(&file).and_then(|m| m.modified()).ok();
        if used.is_some_and(|t| t.elapsed().is_ok_and(|e| e > USED_AGAIN)) {
            if let Ok(f) = fs::File::options().write(true).open(&file) {
                let _ = f.set_modified(SystemTime::now());
            }
        }
        Some(bytes)
    }

    /// Keeps a picture, in place of any older one of the same path. Best effort: without it the
    /// next look reads the console again.
    fn put(&self, want: &Want, bytes: &[u8]) {
        if want.mtime == 0 {
            return;
        }
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let mut total = self.total.lock().unwrap_or_else(|e| e.into_inner());
        self.remove(want);
        let file = self.file(want);
        let tmp = file.with_extension(format!(
            "{}-{}.tmp",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let written = fs::create_dir_all(self.console_dir(&want.addr))
            .and_then(|()| fs::write(&tmp, bytes))
            .and_then(|()| fs::rename(&tmp, &file));
        if let Err(e) = written {
            let _ = fs::remove_file(&tmp);
            crate::log_debug!("capture preview not kept: {e}");
            return;
        }
        let now = match *total {
            Some(n) => n + bytes.len() as u64,
            None => self.files().iter().map(|f| f.1).sum(),
        };
        *total = Some(if now > self.max { self.trim() } else { now });
    }

    /// Removes what is kept for a path, whatever its size and time. The running total is then only
    /// too high, which the next clean-up puts right.
    fn remove(&self, want: &Want) {
        let prefix = format!("{}-", short_hash(&want.path));
        let Ok(files) = fs::read_dir(self.console_dir(&want.addr)) else {
            return;
        };
        for f in files.flatten() {
            if f.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = fs::remove_file(f.path());
            }
        }
    }

    /// Every kept file: path, size, last use.
    fn files(&self) -> Vec<(PathBuf, u64, SystemTime)> {
        let Ok(dirs) = fs::read_dir(&self.root) else {
            return Vec::new();
        };
        dirs.flatten()
            .filter_map(|d| fs::read_dir(d.path()).ok())
            .flat_map(|files| files.flatten())
            .filter_map(|f| {
                let m = f.metadata().ok().filter(|m| m.is_file())?;
                let used = m.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                Some((f.path(), m.len(), used))
            })
            .collect()
    }

    /// Removes the ones not looked at for the longest until a quarter is free, so that not every
    /// write afterwards has to. The bytes left.
    fn trim(&self) -> u64 {
        let mut files = self.files();
        let mut left: u64 = files.iter().map(|f| f.1).sum();
        if left <= self.max {
            return left;
        }
        files.sort_by_key(|f| f.2);
        for (path, len, _) in files {
            if left <= self.max / 4 * 3 {
                break;
            }
            if fs::remove_file(path).is_ok() {
                left -= len;
            }
        }
        left
    }
}

/// Where the pictures are kept: beside the game covers. None without a data folder.
fn kept() -> Option<&'static Kept> {
    static KEPT: OnceLock<Option<Kept>> = OnceLock::new();
    KEPT.get_or_init(|| {
        crate::icon_cache::base().map(|b| Kept::new(b.join("capture-thumbs"), MAX_KEPT))
    })
    .as_ref()
}

/// (files, bytes) kept.
pub(crate) fn stats() -> (u64, u64) {
    let files = kept().map(Kept::files).unwrap_or_default();
    (files.len() as u64, files.iter().map(|f| f.1).sum())
}

/// Removes all of them. The bytes freed.
pub(crate) fn clear() -> u64 {
    let Some(k) = kept() else { return 0 };
    let mut total = k.total.lock().unwrap_or_else(|e| e.into_inner());
    let freed = k.files().iter().map(|f| f.1).sum();
    let _ = fs::remove_dir_all(&k.root);
    *total = None;
    freed
}

/// `path` was deleted on the console: its picture goes too, and a folder of captures takes all of
/// that console's.
pub(crate) fn deleted(addr: &str, path: &str) {
    if let Some(k) = kept() {
        deleted_in(k, addr, path);
    }
}

fn deleted_in(k: &Kept, addr: &str, path: &str) {
    let path = path.trim_end_matches('/');
    if !format!("{path}/").starts_with(ROOT) {
        return;
    }
    let mut total = k.total.lock().unwrap_or_else(|e| e.into_inner());
    if thumb_path(path).is_some() {
        k.remove(&Want {
            addr: addr.into(),
            path: path.into(),
            size: 0,
            mtime: 0,
        });
    } else {
        let _ = fs::remove_dir_all(k.console_dir(addr));
        *total = None;
    }
}

/// One capture as the list names it.
#[derive(Clone)]
struct Want {
    addr: String,
    path: String,
    size: u64,
    mtime: u64,
}

#[derive(Debug, PartialEq, Eq)]
enum Found {
    Picture(Vec<u8>),
    /// The console has none for it, or a damaged one.
    Nothing,
    /// Not now: the console has other work, or does not answer.
    Later,
}

/// Consoles that did not answer, and until when they are left alone.
#[derive(Default)]
struct Silent(Mutex<HashMap<String, Instant>>);

impl Silent {
    fn is(&self, addr: &str) -> bool {
        let mut m = self.0.lock().unwrap_or_else(|e| e.into_inner());
        m.retain(|_, until| *until > Instant::now());
        m.contains_key(&crate::helper_stop::console_key(addr))
    }

    fn mark(&self, addr: &str) {
        let mut m = self.0.lock().unwrap_or_else(|e| e.into_inner());
        m.insert(
            crate::helper_stop::console_key(addr),
            Instant::now() + SILENT_FOR,
        );
    }
}

/// Something runs on the console that a preview would slow down.
fn console_busy(addr: &str) -> bool {
    crate::helper_stop::is_busy(addr)
        || crate::folder_sizes::console_busy(addr)
        || crate::title_restore_api::console_busy(addr)
        || crate::rp_stream_api::live_session(addr).is_some()
}

/// Reads the picture from the console and keeps it. `read` gets the path of the console's own
/// small picture.
fn from_console(
    kept: Option<&Kept>,
    silent: &Silent,
    want: &Want,
    busy: impl Fn(&str) -> bool,
    read: impl FnOnce(&str) -> anyhow::Result<Vec<u8>>,
) -> Found {
    // Somebody else may have read it while this one waited for its turn.
    if let Some(b) = kept.and_then(|k| k.get(want)) {
        return Found::Picture(b);
    }
    let Some(thumb) = thumb_path(&want.path) else {
        return Found::Nothing;
    };
    if silent.is(&want.addr) || busy(&want.addr) {
        return Found::Later;
    }
    match read(&thumb) {
        Ok(b) if b.len() <= MAX_THUMB && picture_type(&b).is_some() => {
            if let Some(k) = kept {
                k.put(want, &b);
            }
            Found::Picture(b)
        }
        Ok(_) => Found::Nothing,
        Err(e) if console_answered(&e) => Found::Nothing,
        Err(e) => {
            crate::log_debug!("capture previews of {} wait: {e:#}", want.addr);
            silent.mark(&want.addr);
            Found::Later
        }
    }
}

/// The console itself refused (no such file, most of all), as opposed to not being reached or
/// having no time.
fn console_answered(e: &anyhow::Error) -> bool {
    e.downcast_ref::<ps5upload_core::mgmt::MgmtError>()
        .is_some_and(|m| m.status != 0 && m.status != ps5upload_ava1::gen::ERR_BUSY)
        && !crate::helper_stop::is_pairing_refusal(e)
}

fn picture(bytes: Vec<u8>) -> Response {
    let Some(kind) = picture_type(&bytes) else {
        return StatusCode::NO_CONTENT.into_response();
    };
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
    // Kept here, where deleting a capture removes it, and not in the browser as well.
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    (h, bytes).into_response()
}

/// `GET /api/ps5/captures/thumb?addr=&path=&size=&mtime=`: the console's own small preview picture
/// of a screenshot or clip (JPEG XR or JPEG), from this computer when it was read before. `path`,
/// `size` and `mtime` are the capture's, as its list gives them. 204 when the console has none, 503
/// while the console is busy or does not answer: ask again later. Only reads, and only captures.
pub(crate) async fn handler(
    State(state): State<AppState>,
    Query(q): Query<ThumbQuery>,
) -> Response {
    static ONE: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    static SILENT: OnceLock<Silent> = OnceLock::new();
    if thumb_path(&q.path).is_none() {
        return json_err(StatusCode::BAD_REQUEST, "bad_path").into_response();
    }
    let want = Want {
        addr: console_addr_or_default(q.addr, &state.default_ps5_addr),
        path: q.path,
        size: q.size,
        mtime: q.mtime,
    };
    let w = want.clone();
    if let Ok(Some(b)) = tokio::task::spawn_blocking(move || kept()?.get(&w)).await {
        return picture(b);
    }
    // One at a time, whoever asks. A page that went meanwhile drops this request here, and its
    // picture is never asked for.
    let one = ONE.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(1)));
    let Ok(turn) = one.clone().acquire_owned().await else {
        return StatusCode::NO_CONTENT.into_response();
    };
    let found = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        from_console(
            kept(),
            SILENT.get_or_init(Silent::default),
            &want,
            console_busy,
            |thumb| {
                // One byte more than is taken tells a file that is too large.
                let most = MAX_THUMB as u64 + 1;
                ps5upload_core::fs_ops::fs_read_with_timeout(
                    &want.addr,
                    thumb,
                    0,
                    most,
                    Some(READ_TIMEOUT),
                    false,
                )
            },
        )
    })
    .await;
    match found {
        Ok(Found::Picture(b)) => picture(b),
        Ok(Found::Nothing) => StatusCode::NO_CONTENT.into_response(),
        Ok(Found::Later) => json_err(StatusCode::SERVICE_UNAVAILABLE, "busy").into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ps5upload_core::mgmt::MgmtError;

    const SHOT: &str = "/user/av_contents/photo/NPXS40087/PPSA22453/0ff/a.jxr";
    const JXR: &[u8] = b"II\xBC\x01picture";

    fn want(path: &str) -> Want {
        Want {
            addr: "192.0.2.5:9114".into(),
            path: path.into(),
            size: 10,
            mtime: 100,
        }
    }

    fn kept_at(name: &str, max: u64) -> Kept {
        let dir = crate::test_tmp::temp_path(format!("capthumb-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        Kept::new(dir, max)
    }

    fn ask(k: &Kept, s: &Silent, w: &Want, answer: anyhow::Result<Vec<u8>>) -> Found {
        from_console(Some(k), s, w, |_| false, |_| answer)
    }

    fn refused(status: u16, cause: &str) -> anyhow::Error {
        MgmtError {
            label: "FS_READ".into(),
            status,
            cause: cause.into(),
        }
        .into()
    }

    #[test]
    fn names_the_consoles_own_picture_and_nothing_outside_the_captures() {
        let t = "/user/av_contents/thumbnails";
        for (rest, want) in [
            ("photo/A/b/x.jxr", "photo/A/b/x.jxr.jxr"),
            ("photo/A/b/x.jpg", "photo/A/b/x.jpg.jpeg"),
            ("video/A/b/x.webm", "video/A/b/x.webm.jxr"),
            ("video/A/b/x.mp4", "video/A/b/x.mp4.jpeg"),
            ("thumbnails/photo/A/x.jxr.jxr", "photo/A/x.jxr.jxr"),
        ] {
            let got = thumb_path(&format!("/user/av_contents/{rest}"));
            assert_eq!(got, Some(format!("{t}/{want}")), "{rest}");
        }
        for bad in [
            "/data/photo/x.jpg",
            "/user/av_contents/../home/x.jpg",
            "/user/av_contents/photo/../../home/x.jpg",
            "/user/av_contents/photo/./x.jpg",
            "/user/av_contents/photo//x.jpg",
            "/user/av_contents/x.jpg",
            "/user/av_contents/other/x.jpg",
            "/user/av_contents/thumbnails/other/x.jpg",
            "/user/av_contents/photo/x.webm",
            "/user/av_contents/video/x.jpg",
            "/user/av_contents/photo/x.sfo",
            "/user/av_contents/photo/",
            "user/av_contents/photo/x.jpg",
            "",
        ] {
            assert_eq!(thumb_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_picture_is_read_once_and_then_there_without_the_console() {
        let (k, s, w) = (kept_at("once", 1000), Silent::default(), want(SHOT));
        let mut read = String::new();
        let got = from_console(
            Some(&k),
            &s,
            &w,
            |_| false,
            |p| {
                read = p.into();
                Ok(JXR.to_vec())
            },
        );
        assert_eq!(got, Found::Picture(JXR.to_vec()));
        assert_eq!(
            read,
            "/user/av_contents/thumbnails/photo/NPXS40087/PPSA22453/0ff/a.jxr.jxr"
        );
        // Off, and busy: what is kept is still shown.
        s.mark(&w.addr);
        let again = from_console(Some(&k), &s, &w, |_| true, |_| panic!("asked again"));
        assert_eq!(again, Found::Picture(JXR.to_vec()));
    }

    #[test]
    fn kept_by_console_path_size_and_time() {
        let (k, w) = (kept_at("keys", 1000), want(SHOT));
        k.put(&w, JXR);
        // The port is not part of the console.
        let same = Want {
            addr: "192.0.2.5".into(),
            ..w.clone()
        };
        assert!(k.get(&same).is_some());
        for other in [
            Want {
                addr: "192.0.2.6".into(),
                ..w.clone()
            },
            want("/user/av_contents/photo/b.jxr"),
            Want {
                size: 11,
                ..w.clone()
            },
            Want {
                mtime: 101,
                ..w.clone()
            },
        ] {
            assert!(k.get(&other).is_none());
        }
        // Replaced on the console: the old one goes when the new one comes.
        let newer = Want { mtime: 101, ..w };
        k.put(&newer, JXR);
        assert!(k.get(&newer).is_some());
        assert_eq!(k.files().len(), 1);
        // A file without a time can't be told from the one that replaces it: never kept.
        let timeless = Want { mtime: 0, ..newer };
        k.put(&timeless, JXR);
        assert!(k.get(&timeless).is_none());
    }

    #[test]
    fn over_the_limit_the_ones_not_looked_at_longest_go() {
        let k = kept_at("limit", 40);
        let hours = |w: &Want, h: u64| {
            let f = fs::File::options().write(true).open(k.file(w)).unwrap();
            f.set_modified(SystemTime::now() - Duration::from_secs(h * 3600))
                .unwrap();
        };
        let all: Vec<Want> = (0..4)
            .map(|i| want(&format!("/user/av_contents/photo/{i}.jxr")))
            .collect();
        for (i, w) in all.iter().take(3).enumerate() {
            k.put(w, &[JXR, b"x"].concat());
            hours(w, 10 - i as u64);
        }
        // The oldest is looked at, so it is the newest now.
        assert!(k.get(&all[0]).is_some());
        k.put(&all[3], &[JXR, b"x"].concat());
        let there: Vec<bool> = all.iter().map(|w| k.file(w).exists()).collect();
        assert_eq!(there, [true, false, false, true]);
        assert!(k.files().iter().map(|f| f.1).sum::<u64>() <= 40);
    }

    #[test]
    fn a_damaged_or_huge_file_is_no_picture_and_is_not_kept() {
        let (k, s, w) = (kept_at("damaged", 1 << 30), Silent::default(), want(SHOT));
        for bad in [Vec::new(), b"<html>".to_vec(), {
            let mut b = JXR.to_vec();
            b.resize(MAX_THUMB + 1, 0);
            b
        }] {
            assert_eq!(ask(&k, &s, &w, Ok(bad)), Found::Nothing);
        }
        assert!(k.files().is_empty());
        // One damaged on this disk is dropped and read again.
        k.put(&w, JXR);
        fs::write(k.file(&w), [0u8; 20]).unwrap();
        assert!(k.get(&w).is_none());
        assert!(!k.file(&w).exists());
        assert_eq!(
            ask(&k, &s, &w, Ok(JXR.to_vec())),
            Found::Picture(JXR.to_vec())
        );
    }

    #[test]
    fn a_missing_picture_is_an_answer_and_a_silent_console_is_left_alone() {
        let (k, s, w) = (kept_at("silent", 1000), Silent::default(), want(SHOT));
        let gone = refused(7, "fs_read_open_failed_errno_2");
        assert_eq!(ask(&k, &s, &w, Err(gone)), Found::Nothing);
        assert!(!s.is(&w.addr));

        // Status 0 is the engine's own word for a console it could not ask.
        let off = refused(0, "ava1_unreachable");
        assert_eq!(ask(&k, &s, &w, Err(off)), Found::Later);
        let next = from_console(Some(&k), &s, &w, |_| false, |_| panic!("asked again"));
        assert_eq!(next, Found::Later);
        assert!(!s.is("192.0.2.6"));

        for status in [
            ps5upload_ava1::gen::ERR_BUSY,
            ps5upload_ava1::gen::ERR_NOT_PAIRED,
        ] {
            let s = Silent::default();
            assert_eq!(ask(&k, &s, &w, Err(refused(status, "no"))), Found::Later);
        }
    }

    #[test]
    fn a_picture_goes_out_under_its_own_type_and_is_not_kept_twice() {
        for (bytes, kind) in [(JXR, "image/jxr"), (b"\xFF\xD8\xFF\xE0", "image/jpeg")] {
            let r = picture(bytes.to_vec());
            assert_eq!(r.status(), StatusCode::OK);
            assert_eq!(r.headers()[header::CONTENT_TYPE], kind);
            assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(r.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        }
    }

    #[test]
    fn a_busy_console_is_not_asked() {
        let (k, w) = (kept_at("busy", 1000), want(SHOT));
        let got = from_console(
            Some(&k),
            &Silent::default(),
            &w,
            |_| true,
            |_| panic!("asked"),
        );
        assert_eq!(got, Found::Later);

        let addr = "192.0.2.77:9114";
        assert!(!console_busy(addr));
        let job = crate::helper_stop::enter(addr);
        assert!(console_busy(addr));
        drop(job);
        assert!(!console_busy(addr));
    }

    #[test]
    fn remote_play_on_the_console_holds_previews_back() {
        let _lock = crate::rp_stream_api::LIVE_TEST_LOCK.blocking_lock();
        let session = crate::rp_stream_api::test_live::Session::start("192.0.2.78");
        assert!(console_busy("192.0.2.78:9114"));
        assert!(!console_busy("192.0.2.79:9114"));
        drop(session);
    }

    #[test]
    fn a_deleted_capture_takes_its_picture_along() {
        let k = kept_at("deleted", 1000);
        let (a, b) = (want(SHOT), want("/user/av_contents/photo/b.jxr"));
        let other = Want {
            addr: "192.0.2.6".into(),
            ..a.clone()
        };
        for w in [&a, &b, &other] {
            k.put(w, JXR);
        }
        deleted_in(&k, &a.addr, "/data/av_contents/photo/b.jxr");
        deleted_in(&k, &a.addr, SHOT);
        assert!(k.get(&a).is_none());
        assert!(k.get(&b).is_some() && k.get(&other).is_some());
        // A whole folder of them.
        deleted_in(&k, &a.addr, "/user/av_contents/photo/");
        assert!(k.get(&b).is_none());
        assert!(k.get(&other).is_some());
    }
}
