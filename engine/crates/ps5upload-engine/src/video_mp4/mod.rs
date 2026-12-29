//! A downloaded PS5 video clip (.webm: VP9 + Opus) saved as an .mp4 (H.264 + AAC) that phones,
//! editors and messengers take (#1260). On a computer the verified ffmpeg does it
//! (`ffmpeg_tool.rs`, the one Go live downloads); on Android the phone's own codecs
//! (`android.rs`), so nothing is downloaded there.
//!
//! * `GET  /api/video/mp4` → `{available, by, ffmpeg}`: whether this machine can, and with what.
//! * `POST /api/video/mp4 {path, remove_source?}` → `{id}`: converts a .webm on this machine into
//!   an .mp4 beside it. `remove_source`: deletes the .webm once the .mp4 is whole.
//! * `GET  /api/video/mp4/job?id=` → `{state, percent, out, error, message}`.
//! * `POST /api/video/mp4/stop {id}`.
//!
//! The result is written as `<name>.mp4.part` and renamed at the end, under a name that is free:
//! no file is ever replaced. One conversion runs at a time; the next ones wait.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;

#[cfg(target_os = "android")]
mod android;
#[cfg(not(target_os = "android"))]
mod desktop;

#[cfg(target_os = "android")]
use android as backend;
#[cfg(not(target_os = "android"))]
use desktop as backend;

/// Ended jobs kept for a page that asks late.
const KEPT: usize = 32;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum State {
    Waiting,
    Running,
    Done,
    Stopped,
    Failed,
}

impl State {
    fn word(self) -> &'static str {
        match self {
            State::Waiting => "waiting",
            State::Running => "running",
            State::Done => "done",
            State::Stopped => "stopped",
            State::Failed => "failed",
        }
    }
}

struct Job {
    id: u64,
    state: Mutex<(State, Option<PathBuf>, Option<Failure>)>,
    ctl: Control,
}

/// What a backend reports to and asks of the job.
#[derive(Default)]
pub(crate) struct Control {
    stop: AtomicBool,
    /// Per mille done + 1; 0 while not known.
    permille: AtomicU32,
}

impl Control {
    pub(crate) fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }
    /// `done` of `total` in any one unit.
    pub(crate) fn progress(&self, done: f64, total: f64) {
        if total > 0.0 && done >= 0.0 {
            let p = (done / total * 1000.0).clamp(0.0, 1000.0) as u32;
            self.permille.store(p + 1, Ordering::Relaxed);
        }
    }
    fn percent(&self) -> Option<f64> {
        match self.permille.load(Ordering::Relaxed) {
            0 => None,
            p => Some(f64::from(p - 1) / 10.0),
        }
    }
}

/// Why a conversion failed: a word the app translates, and the detail for the log.
#[derive(Clone, Debug)]
pub(crate) struct Failure {
    pub code: &'static str,
    pub message: String,
}

pub(crate) fn failure(code: &'static str, message: impl Into<String>) -> Failure {
    Failure {
        code,
        message: message.into(),
    }
}

static JOBS: Mutex<Vec<Arc<Job>>> = Mutex::new(Vec::new());
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
/// Held by the conversion that runs.
static TURN: Mutex<()> = Mutex::new(());

fn refused(status: StatusCode, f: &Failure) -> Response {
    (
        status,
        Json(json!({ "error": f.message, "reason": f.code })),
    )
        .into_response()
}

/// The clip to convert: an absolute path of a regular .webm file.
fn source(path: &str) -> Result<PathBuf, Failure> {
    let p = PathBuf::from(path.trim());
    let webm = p
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("webm"));
    if !p.is_absolute() || !webm {
        return Err(failure("not_webm", "path must name a .webm file"));
    }
    match std::fs::metadata(&p) {
        Ok(m) if m.is_file() => Ok(p),
        Ok(_) => Err(failure("not_webm", "path is not a file")),
        Err(e) => Err(failure("missing", format!("{}: {e}", p.display()))),
    }
}

/// A free name beside `src`: `clip.mp4`, `clip (2).mp4`…
fn free_name(src: &Path) -> Option<PathBuf> {
    let stem = src.file_stem()?.to_string_lossy().into_owned();
    (1..1000)
        .map(|n| {
            src.with_file_name(if n == 1 {
                format!("{stem}.mp4")
            } else {
                format!("{stem} ({n}).mp4")
            })
        })
        .find(|p| !p.exists())
}

/// Removes the half-written file unless it was finished.
struct Part(Option<PathBuf>);

impl Drop for Part {
    fn drop(&mut self) {
        if let Some(p) = &self.0 {
            let _ = std::fs::remove_file(p);
        }
    }
}

fn convert(
    src: &Path,
    remove_source: bool,
    ctl: &Control,
    with: impl FnOnce(&Path, &Path, &Control) -> Result<(), Failure>,
) -> Result<PathBuf, Failure> {
    let out = free_name(src).ok_or_else(|| failure("disk", "no free name for the .mp4"))?;
    let mut name = out.file_name().unwrap_or_default().to_os_string();
    name.push(".part");
    let part = out.with_file_name(name);
    let mut guard = Part(Some(part.clone()));
    with(src, &part, ctl)?;
    let len = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if len == 0 {
        return Err(failure("convert", "the converter wrote nothing"));
    }
    if out.exists() {
        return Err(failure(
            "disk",
            format!("{} appeared meanwhile", out.display()),
        ));
    }
    // On the disk before the clip it was made from may go.
    crate::save_backup::sync_file(&part)
        .and_then(|()| std::fs::rename(&part, &out))
        .map_err(|e| failure("disk", e.to_string()))?;
    guard.0 = None;
    if remove_source {
        if let Err(e) = std::fs::remove_file(src) {
            crate::log_warn!("video mp4: {} stays: {e}", src.display());
        }
    }
    Ok(out)
}

fn run(job: &Job, src: &Path, remove_source: bool) {
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let r = if job.ctl.stopped() {
        Err(failure("stopped", ""))
    } else {
        job.state.lock().unwrap_or_else(|e| e.into_inner()).0 = State::Running;
        convert(src, remove_source, &job.ctl, backend::convert)
    };
    let mut g = job.state.lock().unwrap_or_else(|e| e.into_inner());
    *g = match r {
        Ok(out) => {
            crate::log_info!("video mp4: {} -> {}", src.display(), out.display());
            (State::Done, Some(out), None)
        }
        Err(_) if job.ctl.stopped() => (State::Stopped, None, None),
        Err(f) => {
            crate::log_warn!("video mp4: {} ({}): {}", src.display(), f.code, f.message);
            (State::Failed, None, Some(f))
        }
    };
}

fn find(id: u64) -> Option<Arc<Job>> {
    let g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    g.iter().find(|j| j.id == id).cloned()
}

pub(crate) async fn status() -> Response {
    match tokio::task::spawn_blocking(backend::status).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => refused(
            StatusCode::INTERNAL_SERVER_ERROR,
            &failure("failed", e.to_string()),
        ),
    }
}

#[derive(Deserialize)]
pub(crate) struct StartBody {
    path: String,
    #[serde(default)]
    remove_source: bool,
}

pub(crate) async fn start(Json(b): Json<StartBody>) -> Response {
    let checked = tokio::task::spawn_blocking(move || {
        let src = source(&b.path)?;
        if backend::status()["available"] != true {
            return Err(failure(
                "unavailable",
                "this machine has nothing to convert with yet",
            ));
        }
        Ok(src)
    });
    let src = match checked.await {
        Ok(Ok(p)) => p,
        Ok(Err(f)) => {
            let status = match f.code {
                "missing" => StatusCode::NOT_FOUND,
                "unavailable" => StatusCode::CONFLICT,
                _ => StatusCode::BAD_REQUEST,
            };
            return refused(status, &f);
        }
        Err(e) => {
            return refused(
                StatusCode::INTERNAL_SERVER_ERROR,
                &failure("failed", e.to_string()),
            )
        }
    };
    let job = Arc::new(Job {
        id: NEXT.fetch_add(1, Ordering::Relaxed),
        state: Mutex::new((State::Waiting, None, None)),
        ctl: Control::default(),
    });
    {
        let mut g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
        while g.len() >= KEPT {
            // The oldest ended one; a list full of live jobs just grows.
            let Some(i) = g.iter().position(|j| {
                !matches!(
                    j.state.lock().unwrap_or_else(|e| e.into_inner()).0,
                    State::Waiting | State::Running
                )
            }) else {
                break;
            };
            g.remove(i);
        }
        g.push(Arc::clone(&job));
    }
    let id = job.id;
    let spawned = std::thread::Builder::new()
        .name("video-mp4".into())
        .spawn(move || run(&job, &src, b.remove_source));
    match spawned {
        Ok(_) => Json(json!({ "ok": true, "id": id })).into_response(),
        Err(e) => refused(
            StatusCode::INTERNAL_SERVER_ERROR,
            &failure("failed", e.to_string()),
        ),
    }
}

#[derive(Deserialize)]
pub(crate) struct JobQuery {
    id: u64,
}

fn unknown() -> Response {
    refused(
        StatusCode::NOT_FOUND,
        &failure("unknown_job", "no such conversion"),
    )
}

pub(crate) async fn job(Query(q): Query<JobQuery>) -> Response {
    let Some(j) = find(q.id) else {
        return unknown();
    };
    let g = j.state.lock().unwrap_or_else(|e| e.into_inner());
    Json(json!({
        "id": j.id,
        "state": g.0.word(),
        "percent": j.ctl.percent(),
        "out": g.1.as_ref().map(|p| p.to_string_lossy().into_owned()),
        "error": g.2.as_ref().map(|f| f.code),
        "message": g.2.as_ref().map(|f| f.message.clone()),
    }))
    .into_response()
}

pub(crate) async fn stop(Json(q): Json<JobQuery>) -> Response {
    let Some(j) = find(q.id) else {
        return unknown();
    };
    j.ctl.stop.store(true, Ordering::Relaxed);
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ps5u-mp4-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn only_a_webm_file_is_taken() {
        let d = dir("src");
        let clip = d.join("a.WEBM");
        std::fs::write(&clip, b"x").unwrap();
        std::fs::write(d.join("b.mkv"), b"x").unwrap();
        std::fs::create_dir(d.join("c.webm")).unwrap();
        assert_eq!(source(clip.to_str().unwrap()).unwrap(), clip);
        assert_eq!(source("a.webm").unwrap_err().code, "not_webm");
        for (f, code) in [
            ("b.mkv", "not_webm"),
            ("c.webm", "not_webm"),
            ("no.webm", "missing"),
        ] {
            assert_eq!(
                source(d.join(f).to_str().unwrap()).unwrap_err().code,
                code,
                "{f}"
            );
        }
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn nothing_is_replaced_and_the_clip_goes_only_when_the_mp4_is_whole() {
        let d = dir("out");
        let clip = d.join("My clip.webm");
        let names = || {
            let mut v: Vec<String> = std::fs::read_dir(&d)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            v.sort();
            v
        };
        std::fs::write(&clip, b"webm").unwrap();
        std::fs::write(d.join("My clip.mp4"), b"mine").unwrap();
        let ctl = Control::default();

        // It fails half way, or writes nothing: the clip stays, no half file is left.
        let e = convert(&clip, true, &ctl, |_, part, _| {
            std::fs::write(part, b"half").unwrap();
            Err(failure("convert", "x"))
        });
        assert_eq!(e.unwrap_err().code, "convert");
        let e = convert(&clip, true, &ctl, |_, part, _| {
            std::fs::write(part, b"").unwrap();
            Ok(())
        });
        assert_eq!(e.unwrap_err().code, "convert");
        assert_eq!(names(), ["My clip.mp4", "My clip.webm"]);

        let out = convert(&clip, false, &ctl, |_, part, _| {
            std::fs::write(part, b"mp4").unwrap();
            Ok(())
        });
        assert_eq!(out.unwrap(), d.join("My clip (2).mp4"));
        let out = convert(&clip, true, &ctl, |_, part, _| {
            std::fs::write(part, b"mp4").unwrap();
            Ok(())
        });
        assert_eq!(out.unwrap(), d.join("My clip (3).mp4"));
        assert_eq!(
            names(),
            ["My clip (2).mp4", "My clip (3).mp4", "My clip.mp4"]
        );
        assert_eq!(std::fs::read(d.join("My clip.mp4")).unwrap(), b"mine");
        std::fs::remove_dir_all(&d).unwrap();
    }

    /// The clip goes only once the .mp4 is on the disk. A folder in the .mp4's place is what can't be
    /// flushed here: it has a size and can be renamed, but not opened for writing.
    #[cfg(unix)]
    #[test]
    fn an_mp4_that_cannot_be_flushed_is_a_failure_and_the_clip_stays() {
        let d = dir("flush");
        let clip = d.join("clip.webm");
        std::fs::write(&clip, b"webm").unwrap();
        let e = convert(&clip, true, &Control::default(), |_, part, _| {
            std::fs::create_dir(part).unwrap();
            std::fs::write(part.join("x"), b"x").unwrap();
            Ok(())
        });
        assert_eq!(e.unwrap_err().code, "disk");
        assert!(clip.exists() && !d.join("clip.mp4").exists());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn progress_is_unknown_until_told() {
        let c = Control::default();
        assert_eq!(c.percent(), None);
        c.progress(1.0, 0.0);
        assert_eq!(c.percent(), None);
        c.progress(0.0, 8.0);
        assert_eq!(c.percent(), Some(0.0));
        c.progress(5.0, 8.0);
        assert_eq!(c.percent(), Some(62.5));
        c.progress(9.0, 8.0);
        assert_eq!(c.percent(), Some(100.0));
    }
}
