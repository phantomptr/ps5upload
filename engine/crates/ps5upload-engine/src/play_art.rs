//! The pictures of the games in the play history (#1433): each game's cover and its large
//! background, scaled down and kept in the state folder (`play-art/`), so a game deleted later
//! still looks right in "Play my year".
//!
//! `GET /api/play-history/art?addr=&title_id=&kind=cover|back[&from=]` answers the kept picture,
//! else reads the PS5's own one once (and keeps it), else fetches `from`: the picture of the game's
//! page on a title site, for a game that was gone before anything was kept.
//!
//! The PS5 is asked for one picture at a time, never while a transfer, an install or a file
//! operation runs on it, and not again for an hour for a picture it does not have.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::Query;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use ps5upload_core::internet::{self, Sites};
use serde::Deserialize;

use crate::save_backup as local;
use crate::{icon_cache, json_err};

const DIR: &str = "play-art";
/// Pictures kept at most (some 200 KB each); the oldest go first.
const MAX_KEPT: usize = 600;
/// Seen from a title site: 5 KB a cover, 230 KB a background.
const MAX_FETCHED: u64 = 3 << 20;
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
/// A picture a PS5 does not have is not asked for again for so long, ...
const MISSING_FOR: Duration = Duration::from_secs(3600);
/// ... and one it did not answer about for so long.
const SILENT_FOR: Duration = Duration::from_secs(60);
/// Games whose pictures are kept ahead of being asked for, per look at a year's play time.
const AHEAD: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ArtKind {
    Cover,
    Back,
}

impl ArtKind {
    fn name(self) -> &'static str {
        match self {
            ArtKind::Cover => "cover",
            ArtKind::Back => "back",
        }
    }
    /// The longer side it is kept at.
    fn px(self) -> u32 {
        match self {
            ArtKind::Cover => 384,
            ArtKind::Back => 1600,
        }
    }
}

fn is_title_id(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit)
}

/// The picture's type by its first bytes; None for anything a page should not be given as one.
fn mime(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if b.len() > 12 && b.starts_with(b"RIFF") && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn file_in(dir: &Path, title: &str, kind: ArtKind) -> PathBuf {
    dir.join(format!("{title}-{}.img", kind.name()))
}

fn kept_in(dir: &Path, title: &str, kind: ArtKind) -> Option<Vec<u8>> {
    let bytes = std::fs::read(file_in(dir, title, kind)).ok()?;
    mime(&bytes).is_some().then_some(bytes)
}

/// Keeps a picture: written beside and renamed, so no reader sees half of one.
fn keep_in(dir: &Path, title: &str, kind: ArtKind, bytes: &[u8]) -> std::io::Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    std::fs::create_dir_all(dir)?;
    let to = file_in(dir, title, kind);
    let tmp = to.with_extension(format!(
        "{}-{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let written = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, &to));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    prune(dir, MAX_KEPT);
    written
}

fn prune(dir: &Path, most: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<_> = entries
        .flatten()
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    if files.len() <= most {
        return;
    }
    files.sort();
    for (_, path) in &files[..files.len() - most] {
        let _ = std::fs::remove_file(path);
    }
}

/// Where the PS5 has a game's large picture, the best first. A PS4 game's `pic0.png` is laid over
/// its `pic1.png`, which is the background.
fn back_paths(title: &str) -> Vec<String> {
    let names = if title.starts_with("CUSA") {
        ["pic1.png", "pic0.png"]
    } else {
        ["pic0.png", "pic1.png"]
    };
    names
        .iter()
        .map(|n| format!("/user/appmeta/{title}/{n}"))
        .collect()
}

/// The first of `paths` that is there. Err: one could not be asked for, so nothing is known.
fn first_of(
    paths: &[String],
    mut read: impl FnMut(&str) -> anyhow::Result<Vec<u8>>,
) -> anyhow::Result<Option<Vec<u8>>> {
    for p in paths {
        match read(p) {
            Ok(b) if !b.is_empty() => return Ok(Some(b)),
            Ok(_) => {}
            Err(e) if icon_cache::is_console_said_no(&e) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

/// A PS5's picture, scaled to what is kept. None when it is no picture that can be opened.
fn scaled(bytes: Vec<u8>, kind: ArtKind) -> Option<Vec<u8>> {
    match crate::icon_thumbnail(&bytes, kind.px()) {
        Some(small) => Some(small),
        // Small already, or not one this can read.
        None => mime(&bytes).filter(|m| *m != "image/webp").map(|_| bytes),
    }
}

/// Until when a picture is not asked for.
type Missing = Mutex<HashMap<(String, String, ArtKind), Instant>>;

fn missing() -> &'static Missing {
    static MISSING: OnceLock<Missing> = OnceLock::new();
    MISSING.get_or_init(Default::default)
}

/// The entry of a PS5 that did not answer: of no game.
fn silent(addr: &str) -> (String, String, ArtKind) {
    (addr.to_string(), String::new(), ArtKind::Cover)
}

/// Reads the PS5's own picture and keeps it. One at a time, whoever asks. Blocking.
fn from_console(dir: &Path, addr: &str, title: &str, kind: ArtKind) -> Option<Vec<u8>> {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    // Somebody else may have read it while this one waited.
    if let Some(b) = kept_in(dir, title, kind) {
        return Some(b);
    }
    let key = (addr.to_string(), title.to_string(), kind);
    {
        let mut m = missing().lock().unwrap_or_else(|e| e.into_inner());
        m.retain(|_, until| *until > Instant::now());
        // Silent for one picture, silent for all: ten of them must not wait one after another.
        if m.contains_key(&key) || m.contains_key(&silent(addr)) {
            return None;
        }
    }
    if crate::folder_sizes::console_busy(addr) {
        return None;
    }
    let found = match kind {
        ArtKind::Cover => crate::app_cover_asked(addr, title),
        ArtKind::Back => first_of(&back_paths(title), |p| {
            crate::read_picture(|at, len| ps5upload_core::fs_ops::fs_read(addr, p, at, len))
        }),
    };
    let (key, wait) = match found {
        Err(_) => (silent(addr), SILENT_FOR),
        Ok(_) => (key, MISSING_FOR),
    };
    let Some(small) = found.ok().flatten().and_then(|b| scaled(b, kind)) else {
        missing()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, Instant::now() + wait);
        return None;
    };
    if let Err(e) = keep_in(dir, title, kind, &small) {
        crate::log_warn!("play history: a game's picture could not be kept: {e}");
    }
    Some(small)
}

/// `from` when it is this game's picture on one of the two title sites, and nothing else.
fn allowed<'a>(from: &'a str, title: &str) -> Option<&'a str> {
    let rest = ["cdn.prosperopatches.com", "cdn.orbispatches.com"]
        .iter()
        .find_map(|h| from.strip_prefix("https://")?.strip_prefix(h))?;
    let (folder, file) = rest.strip_prefix("/titles/")?.split_once('/')?;
    let hash = folder.strip_prefix(title)?.strip_prefix('_')?;
    let (name, ext) = file.split_once('.')?;
    (!hash.is_empty()
        && hash.bytes().all(|b| b.is_ascii_alphanumeric())
        && matches!(name, "icon0" | "pic0" | "pic1")
        && matches!(ext, "webp" | "png" | "jpg"))
    .then_some(from)
}

fn fetch(sites: &Sites, url: &str) -> Option<Vec<u8>> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(FETCH_TIMEOUT))
        .max_redirects(0)
        .build()
        .into();
    let resp = sites
        .call(url, || {
            agent
                .get(url)
                .header(
                    "User-Agent",
                    concat!(
                        "ps5upload/",
                        env!("CARGO_PKG_VERSION"),
                        " (+https://github.com/phantomptr/ps5upload)"
                    ),
                )
                .call()
        })
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    let mut body = resp.into_body().into_reader().take(MAX_FETCHED + 1);
    body.read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX_FETCHED).then_some(bytes)
}

/// A title site's picture as it is kept: scaled when this can open it (not a WebP, which the site
/// has already made small).
fn from_site(dir: &Path, url: &str, title: &str, kind: ArtKind) -> Option<Vec<u8>> {
    let bytes = fetch(internet::sites(), url)?;
    mime(&bytes)?;
    let bytes = crate::icon_thumbnail(&bytes, kind.px()).unwrap_or(bytes);
    if let Err(e) = keep_in(dir, title, kind, &bytes) {
        crate::log_warn!("play history: a game's picture could not be kept: {e}");
    }
    Some(bytes)
}

/// Keeps the pictures of the first few of `titles` (the most played first) that have none yet, in
/// the background: they are there when the game is deleted one day. Stops when something else
/// begins on the PS5.
pub(crate) fn keep_ahead(host: &str, titles: Vec<String>) {
    static RUNNING: Mutex<()> = Mutex::new(());
    let Some(dir) = local::state_file(DIR) else {
        return;
    };
    let addr = crate::console_addr(&crate::consoles_api::resolve(host));
    let _ = std::thread::Builder::new()
        .name("play-art".into())
        .spawn(move || {
            let Ok(_one) = RUNNING.try_lock() else { return };
            let none = |t: &str, k: ArtKind| {
                let m = missing().lock().unwrap_or_else(|e| e.into_inner());
                m.get(&(addr.clone(), t.to_string(), k))
                    .is_some_and(|until| *until > Instant::now())
            };
            for title in to_keep(&dir, titles, &none) {
                for kind in [ArtKind::Cover, ArtKind::Back] {
                    if crate::folder_sizes::console_busy(&addr) {
                        return;
                    }
                    if kept_in(&dir, &title, kind).is_none() {
                        from_console(&dir, &addr, &title, kind);
                    }
                }
            }
        });
}

/// `none`: the PS5 was just asked for that picture and has none. Such a game takes no place.
fn to_keep(dir: &Path, titles: Vec<String>, none: &dyn Fn(&str, ArtKind) -> bool) -> Vec<String> {
    titles
        .into_iter()
        .filter(|t| is_title_id(t) && !t.starts_with("NPXS"))
        .filter(|t| {
            [ArtKind::Cover, ArtKind::Back]
                .iter()
                .any(|k| !file_in(dir, t, *k).exists() && !none(t, *k))
        })
        .take(AHEAD)
        .collect()
}

#[derive(Deserialize)]
pub(crate) struct ArtQuery {
    addr: String,
    title_id: String,
    /// `cover`, or `back`: the large picture behind a game.
    kind: ArtKind,
    /// Where the game's page on a title site has the picture
    /// (`https://cdn.prosperopatches.com/titles/<Game ID>_…/pic0.webp`), for a game the PS5 no
    /// longer has. Any other address is refused.
    #[serde(default)]
    from: Option<String>,
}

/// `GET /api/play-history/art?addr=&title_id=&kind=cover|back[&from=]`: a game's picture for the
/// play history, as an image. The one kept on this computer; else the PS5's own, scaled down and
/// kept, unless something runs on the PS5; else `from`, kept too. 404 when there is none.
pub(crate) async fn get_art(Query(q): Query<ArtQuery>) -> Response {
    if !is_title_id(&q.title_id) {
        return json_err(StatusCode::BAD_REQUEST, "title_id is not a Game ID").into_response();
    }
    if q.addr.trim().is_empty() {
        return crate::missing_console_addr();
    }
    let from = match &q.from {
        None => None,
        Some(u) => match allowed(u, &q.title_id) {
            Some(u) => Some(u.to_string()),
            None => {
                return json_err(StatusCode::BAD_REQUEST, "from is not this game's picture")
                    .into_response()
            }
        },
    };
    let run = move || {
        let dir = local::state_file(DIR)?;
        kept_in(&dir, &q.title_id, q.kind)
            .or_else(|| {
                let addr = crate::console_addr(&crate::consoles_api::resolve(q.addr.trim()));
                from_console(&dir, &addr, &q.title_id, q.kind)
            })
            .or_else(|| from_site(&dir, &from?, &q.title_id, q.kind))
    };
    let found = tokio::task::spawn_blocking(run).await.ok().flatten();
    match found.and_then(|b| Some((mime(&b)?, b))) {
        Some((mime, bytes)) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::CACHE_CONTROL, "private, max-age=86400"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            bytes,
        )
            .into_response(),
        None => json_err(StatusCode::NOT_FOUND, "no picture").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GAME: &str = "PPSA02015";

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("p5u-play-art-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn png(w: u32, h: u32) -> Vec<u8> {
        let mut out = Vec::new();
        image::DynamicImage::new_rgb8(w, h)
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn only_this_games_picture_on_the_title_sites_is_fetched() {
        for good in [
            "https://cdn.prosperopatches.com/titles/PPSA02015_d9bb/pic0.webp",
            "https://cdn.orbispatches.com/titles/PPSA02015_0/icon0.webp",
        ] {
            assert_eq!(allowed(good, GAME), Some(good));
        }
        for bad in [
            "http://cdn.prosperopatches.com/titles/PPSA02015_d9bb/pic0.webp",
            "https://cdn.prosperopatches.com.evil.example/titles/PPSA02015_d9bb/pic0.webp",
            "https://evil.example/titles/PPSA02015_d9bb/pic0.webp",
            "https://u@cdn.prosperopatches.com/titles/PPSA02015_d9bb/pic0.webp",
            "https://cdn.prosperopatches.com:8443/titles/PPSA02015_d9bb/pic0.webp",
            "https://cdn.prosperopatches.com/titles/PPSA99999_d9bb/pic0.webp",
            "https://cdn.prosperopatches.com/titles/PPSA02015_/pic0.webp",
            "https://cdn.prosperopatches.com/titles/PPSA02015_a/../pic0.webp",
            "https://cdn.prosperopatches.com/titles/PPSA02015_d9bb/pic0.webp?x=1",
            "https://cdn.prosperopatches.com/titles/PPSA02015_d9bb/other.webp",
            "",
        ] {
            assert_eq!(allowed(bad, GAME), None, "{bad}");
        }
    }

    #[test]
    fn a_kept_picture_is_small_and_read_back_and_the_oldest_go_first() {
        let d = temp("kept");
        assert!(kept_in(&d, GAME, ArtKind::Back).is_none());
        let small = scaled(png(3840, 2160), ArtKind::Back).unwrap();
        assert_eq!(mime(&small), Some("image/jpeg"));
        assert_eq!(image::load_from_memory(&small).unwrap().width(), 1600);
        keep_in(&d, GAME, ArtKind::Back, &small).unwrap();
        assert_eq!(kept_in(&d, GAME, ArtKind::Back), Some(small));
        assert!(kept_in(&d, GAME, ArtKind::Cover).is_none());
        // One that is small enough stays as it is; what is no picture is not kept.
        assert_eq!(scaled(png(40, 40), ArtKind::Cover), Some(png(40, 40)));
        assert_eq!(scaled(b"<html>".to_vec(), ArtKind::Cover), None);

        for n in 0..4 {
            let f = file_in(&d, &format!("PPSA0000{n}"), ArtKind::Cover);
            std::fs::write(&f, png(2, 2)).unwrap();
            let old = std::time::SystemTime::now() - Duration::from_secs(1000 - n);
            let f = std::fs::File::options().write(true).open(f).unwrap();
            f.set_modified(old).unwrap();
        }
        prune(&d, 2);
        let mut left: Vec<_> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, ["PPSA00003-cover.img", "PPSA02015-back.img"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_first_picture_there_is_taken_and_a_silent_ps5_is_not_asked_on() {
        let paths = back_paths("CUSA00001");
        assert!(paths[0].ends_with("/CUSA00001/pic1.png"));
        let mut asked = Vec::new();
        let got = first_of(&paths, |p| {
            asked.push(p.to_string());
            Ok(if asked.len() == 1 { vec![] } else { vec![7] })
        });
        assert_eq!((got.unwrap(), asked.len()), (Some(vec![7]), 2));
        let mut asked = 0;
        let got = first_of(&paths, |_| {
            asked += 1;
            anyhow::bail!("timed out")
        });
        assert!(got.is_err());
        assert_eq!(asked, 1);
    }

    #[test]
    fn only_a_few_games_without_pictures_are_kept_ahead() {
        let d = temp("ahead");
        for k in [ArtKind::Cover, ArtKind::Back] {
            keep_in(&d, "PPSA00001", k, &png(2, 2)).unwrap();
        }
        keep_in(&d, "PPSA00002", ArtKind::Cover, &png(2, 2)).unwrap();
        let ids = [
            "NPXS40028",
            "PPSA00001",
            "PPSA00002",
            "x",
            "PPSA00003",
            "PPSA00004",
            "PPSA00005",
        ];
        let got = to_keep(&d, ids.map(String::from).to_vec(), &|_, _| false);
        assert_eq!(got, ["PPSA00002", "PPSA00003", "PPSA00004"]);
        // Games the PS5 has no picture of leave their place to the next.
        let none = |t: &str, k| t == "PPSA00003" || (t == "PPSA00002" && k == ArtKind::Back);
        let got = to_keep(&d, ids.map(String::from).to_vec(), &none);
        assert_eq!(got, ["PPSA00004", "PPSA00005"]);
        let _ = std::fs::remove_dir_all(&d);
    }
}
