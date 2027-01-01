//! Tauri commands exposed to the renderer via `invoke('name', args)`.
//!
//! Every command is an async function with a stable signature: JSON-in /
//! JSON-out. Most are thin proxies to the ps5upload-engine HTTP API so
//! the UI can use a single `invoke()` call instead of juggling its own
//! fetch client with connection retry, auth headers, etc.
//!
//! Config/profile/queue/history persistence will also live here in a
//! later commit; the first pass (`config_load`, `config_save`) covers
//! enough for App.tsx to boot without Electron.

use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::engine;

// Generic JSON object passthrough — lets commands return heterogeneous
// responses from the engine without dragging every schema into Rust.
type JsonValue = serde_json::Value;

/// Shared HTTP client with explicit timeouts. Without these, a wedged
/// engine sidecar would leave every UI panel's invoke promise hanging
/// forever — visible to users as Library/Volumes/Stats panels stuck in
/// the loading state until app restart.
///
/// `connect_timeout` is short because the engine is local (loopback);
/// 2s is generous for "is the local sidecar up." `timeout` (60s) covers
/// the slowest expected payload-side operation for the "fast" trio of
/// endpoints (status, list-dir, volumes, etc.).
///
/// Long-running destructive endpoints (fs_delete, fs_copy, fs_move) go
/// through `http_client_long` instead — see its rationale below.
fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::engine_http::engine_client_builder()
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(60))
            .build()
            .expect("failed to build engine HTTP client")
    })
}

/// Long-deadline HTTP client for the destructive-trio endpoints
/// (fs_delete, fs_copy, fs_move). The engine's handler for those holds
/// the HTTP request open for the entire payload-side run with a 1-hour
/// deadline of its own — deleting tens of thousands of files on PS5
/// UFS (e.g. a 46k-file game folder) routinely takes many minutes,
/// well past the 60 s ceiling on `http_client`. Pre-v2.18.4 those
/// requests timed out client-side with a misleading "engine request
/// failed: error sending request" message while the engine continued
/// running and the operation actually succeeded.
///
/// Match the engine's own deadline so a real wedge still surfaces as
/// a timeout (eventually) rather than hanging forever. The
/// connect_timeout stays short — if the local sidecar isn't there,
/// fail fast regardless of which endpoint family.
fn http_client_long() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::engine_http::engine_client_builder()
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(60 * 60))
            .build()
            .expect("failed to build long-deadline engine HTTP client")
    })
}

/// A request that never got an answer, with every underlying cause.
fn request_failed(e: &reqwest::Error) -> String {
    format!(
        "engine request failed: {}",
        crate::engine_http::error_chain(e)
    )
}

/// Send one request to the engine: its status and body, whatever the status. The body is read
/// first so error responses can include the engine's own diagnostic (e.g., "payload rejected
/// FS_LIST_VOLUMES: ..."), and so a 4xx/5xx with an empty or non-JSON body doesn't collapse into
/// "engine returned invalid JSON", which hides the status the user needs to debug.
async fn send(request: reqwest::RequestBuilder) -> Result<(reqwest::StatusCode, String), String> {
    let resp = request.send().await.map_err(|e| request_failed(&e))?;
    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("engine response body read failed: {e}"))?;
    Ok((status, body))
}

/// The error for a non-success answer, the same for every verb: the engine's message when that is
/// all the body says (`{"error":"…"}`, with or without the API's `code`), else the body as it came,
/// which keeps any other field (`reason`, say) for the renderer.
fn engine_error(status: reqwest::StatusCode, body: &str) -> String {
    let message = match serde_json::from_str::<JsonValue>(body) {
        Ok(JsonValue::Object(o)) if o.keys().all(|k| k == "error" || k == "code") => {
            o.get("error").and_then(|e| e.as_str()).map(String::from)
        }
        _ => None,
    };
    let detail = message.unwrap_or_else(|| {
        if body.is_empty() {
            "(empty body)".to_string()
        } else {
            body.to_string()
        }
    });
    format!("engine HTTP {status}: {detail}")
}

/// A whole answer as JSON, or the error it means.
fn engine_json(status: reqwest::StatusCode, body: &str) -> Result<JsonValue, String> {
    if !status.is_success() {
        return Err(engine_error(status, body));
    }
    serde_json::from_str::<JsonValue>(body)
        .map_err(|e| format!("engine returned invalid JSON: {e}"))
}

async fn get_json(url: &str) -> Result<JsonValue, String> {
    let (status, body) = send(http_client().get(url)).await?;
    engine_json(status, &body)
}

async fn post_json(url: &str, body: &JsonValue) -> Result<JsonValue, String> {
    post_json_with_client(http_client(), url, body).await
}

/// `post_json` variant that uses the long-deadline client. Use for the
/// destructive trio (fs_delete, fs_copy, fs_move) whose payload-side
/// runs routinely exceed `http_client`'s 60 s ceiling on large trees.
async fn post_json_long(url: &str, body: &JsonValue) -> Result<JsonValue, String> {
    post_json_with_client(http_client_long(), url, body).await
}

async fn post_json_with_client(
    client: &reqwest::Client,
    url: &str,
    body: &JsonValue,
) -> Result<JsonValue, String> {
    let (status, text) = send(client.post(url).json(body)).await?;
    engine_json(status, &text)
}

/// Update the engine base URL the command proxies hit. The renderer
/// calls this on hydrate and whenever the Settings field changes so the
/// Rust side follows the setting live (switching the spawn mode still
/// needs an app restart). Returns the URL they hit now: a running local
/// engine stays where it is until it restarts, and the renderer follows that and says so.
#[tauri::command]
pub async fn engine_url_set(url: String) -> Result<String, String> {
    Ok(engine::set_url(url))
}

/// Return the engine base URL the command proxies currently hit. The
/// renderer calls this on startup (and on the `ps5upload-engine-ready`
/// event) to learn where the sidecar actually landed — normally
/// 127.0.0.1:19113, but possibly an OS-assigned fallback port when 19113
/// was occupied by another process. Without this the renderer's DIRECT
/// fetches (job polling, cover-art `img-src`, streaming) would keep
/// hitting the wrong port and silently fail.
#[tauri::command]
pub async fn engine_url_get() -> Result<String, String> {
    Ok(engine::url().to_string())
}

/// What the shell can measure about an engine the app cannot reach: is it answering, is the
/// sidecar process alive, is its port held, is its program on disk. Works when the engine is
/// down, which is the one time the engine's own health scan cannot run.
#[tauri::command]
pub async fn engine_diagnose(app: tauri::AppHandle) -> Result<JsonValue, String> {
    serde_json::to_value(engine::diagnose(&app).await).map_err(|e| e.to_string())
}

/// One thing the engine is working on (`GET /api/activity`'s `active`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkItem {
    pub id: String,
    /// `upload`, `download`, `install`, `share`, `payload` (one that waits for an install), or `job` (a conversion, a build…).
    pub kind: String,
    pub label: String,
}

/// What the engine is working on right now, asked by the shell.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct RunningWork {
    /// The engine answered (anything) just now.
    pub answering: bool,
    /// Its running jobs. Empty too when it could not say (an engine from before `/api/activity`).
    pub active: Vec<WorkItem>,
}

/// The running jobs in an `/api/activity` answer.
fn parse_active(body: &JsonValue) -> Vec<WorkItem> {
    let text = |v: &JsonValue, k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    body.get("active")
        .and_then(|a| a.as_array())
        .map(|rows| {
            rows.iter()
                .filter(|r| r.get("id").is_some_and(|i| i.is_string()))
                .map(|r| WorkItem {
                    id: text(r, "id"),
                    kind: text(r, "kind"),
                    label: text(r, "label"),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Ask the engine what it is running. Two seconds at most: this stands before a restart, and an
/// engine that does not answer is the one a restart is for.
pub(crate) async fn running_work() -> RunningWork {
    // `since` past every ending: only what runs now is wanted.
    let url = format!("{}/api/activity?since={}", engine::url(), u64::MAX);
    let sent = http_client()
        .get(&url)
        .timeout(Duration::from_secs(2))
        .send()
        .await;
    match sent {
        Ok(r) if r.status().is_success() => RunningWork {
            answering: true,
            active: r
                .json::<JsonValue>()
                .await
                .map(|b| parse_active(&b))
                .unwrap_or_default(),
        },
        Ok(_) => RunningWork {
            answering: true,
            active: Vec::new(),
        },
        Err(_) => RunningWork::default(),
    }
}

/// What the engine is running, for the question before a restart: asked through the shell, so
/// it is answered even while the window's own requests to the engine wait in line (#1002).
#[tauri::command]
pub async fn engine_running_work() -> Result<RunningWork, String> {
    Ok(running_work().await)
}

/// The line for the engine log and the app's journal when the shell stops or starts the engine
/// on purpose: who asked, and what was running.
fn lifecycle_text(who: &str, action: &str, work: Option<&RunningWork>) -> String {
    let verb = match action {
        "restart" => "restarting the engine",
        "stop" => "stopping the engine",
        _ => "starting the engine",
    };
    let running = match work {
        None => "running: not asked".to_string(),
        Some(w) if !w.answering => "running: unknown (the engine did not answer)".to_string(),
        Some(w) if w.active.is_empty() => "running: nothing".to_string(),
        Some(w) => {
            let kinds: Vec<&str> = w
                .active
                .iter()
                .map(|i| {
                    if i.kind.is_empty() {
                        "job"
                    } else {
                        i.kind.as_str()
                    }
                })
                .collect();
            format!("running: {} ({})", w.active.len(), kinds.join(", "))
        }
    };
    format!("{verb}: asked by {who}; {running}")
}

/// Who may be named as the one asking for a restart; anything else is "the app".
fn restart_source(source: Option<&str>) -> &'static str {
    match source {
        Some("restart_button") => "restart button",
        Some("settings") => "settings",
        _ => "the app",
    }
}

/// Record that the shell is about to stop, start or restart the engine on purpose: one line in
/// the engine log file and one event the page puts in the app's journal, so a bug report shows
/// who asked and whether work was running (#1002).
pub(crate) fn note_engine_lifecycle<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    who: &str,
    action: &str,
    work: Option<&RunningWork>,
) {
    use tauri::Emitter;
    let text = lifecycle_text(who, action, work);
    engine::shell_note(&text);
    let _ = app.emit(
        "ps5upload-engine-lifecycle",
        serde_json::json!({
            "who": who,
            "action": action,
            "running": work.filter(|w| w.answering).map(|w| w.active.len()),
            "text": text,
        }),
    );
}

/// Stop and start the engine sidecar without restarting the app. Returns its URL. `source` is
/// which button asked (`restart_button`, `settings`), for the log.
#[tauri::command]
pub async fn engine_restart(
    app: tauri::AppHandle,
    source: Option<String>,
) -> Result<String, String> {
    use tauri::Emitter;
    let work = running_work().await;
    note_engine_lifecycle(
        &app,
        restart_source(source.as_deref()),
        "restart",
        Some(&work),
    );
    match engine::restart(&app).await {
        Ok(url) => {
            let url = url.to_string();
            let _ = app.emit("ps5upload-engine-ready", &url);
            // The watcher is only started once the engine is up; when the first start failed,
            // this restart is that moment (a no-op if it is already running).
            crate::bg_activity::spawn(&app);
            Ok(url)
        }
        Err(e) => Err(format!("{e:#}")),
    }
}

/// Turn the console's helper off (`POST /api/ps5/helper/stop`, #471). The engine's decided
/// refusals (409 busy, 502 refused / still running) come back as `{ state: "refused", reason,
/// error }` rather than an error string, so the renderer can say which; anything else that is not
/// a success is an error as usual.
#[tauri::command]
pub async fn ps5_helper_stop(addr: String) -> Result<JsonValue, String> {
    let url = format!("{}/api/ps5/helper/stop", engine::url());
    let request = http_client()
        .post(&url)
        .json(&serde_json::json!({ "addr": addr }));
    let (status, text) = send(request).await?;
    helper_stop_answer(status.as_u16(), &text)
}

/// "Remove PS5Upload from this PS5" (`POST /api/ps5/helper/uninstall`): the helper removes
/// Minion and its tile, shows the icons it hid, exits and deletes its folders. Decided refusals
/// (busy, in_use with `paths`, old_helper, not_running) come back as `{state: "refused", ..}`.
#[tauri::command]
pub async fn ps5_helper_uninstall(
    addr: String,
    keep_backups: bool,
    check: Option<bool>,
) -> Result<JsonValue, String> {
    let url = format!("{}/api/ps5/helper/uninstall", engine::url());
    let request = http_client()
        .post(&url)
        .timeout(std::time::Duration::from_secs(300))
        .json(&serde_json::json!({
            "addr": addr,
            "keep_backups": keep_backups,
            "check": check.unwrap_or(false),
        }));
    let (status, text) = send(request).await?;
    helper_stop_answer(status.as_u16(), &text)
}

/// The renderer's view of a helper-stop answer (see `ps5_helper_stop`).
fn helper_stop_answer(status: u16, body: &str) -> Result<JsonValue, String> {
    let v = serde_json::from_str::<JsonValue>(body).unwrap_or(JsonValue::Null);
    if (200..300).contains(&status) {
        return Ok(v);
    }
    let error = v
        .get("error")
        .and_then(|e| e.as_str())
        .map(String::from)
        .unwrap_or_else(|| body.to_string());
    match v.get("reason").and_then(|r| r.as_str()) {
        Some(reason) => Ok(serde_json::json!({
            "state": "refused",
            "reason": reason,
            "error": error,
            "paths": v.get("paths").cloned().unwrap_or_else(|| serde_json::json!([])),
        })),
        None => Err(format!("engine HTTP {status}: {error}")),
    }
}

#[cfg(test)]
mod engine_lifecycle_tests {
    use super::{lifecycle_text, parse_active, restart_source, RunningWork, WorkItem};

    fn job(kind: &str) -> WorkItem {
        WorkItem {
            id: "7".into(),
            kind: kind.into(),
            label: String::new(),
        }
    }

    #[test]
    fn the_running_jobs_are_read_from_an_activity_answer() {
        let body = serde_json::json!({
            "seq": 4,
            "active": [
                {"id": "7", "kind": "job", "label": "", "bytes_done": 1, "bytes_total": 2},
                {"id": "9", "kind": "upload", "label": "Astro Bot"},
                {"kind": "upload"},
            ],
            "finished": [{"id": "1", "kind": "upload"}],
        });
        let active = parse_active(&body);
        assert_eq!(active.len(), 2);
        assert_eq!(active[1].kind, "upload");
        assert_eq!(active[1].label, "Astro Bot");
        assert!(parse_active(&serde_json::json!({"error": "no"})).is_empty());
    }

    #[test]
    fn the_log_line_says_who_asked_and_what_was_running() {
        let busy = RunningWork {
            answering: true,
            active: vec![job("job"), job("upload"), job("")],
        };
        assert_eq!(
            lifecycle_text("restart button", "restart", Some(&busy)),
            "restarting the engine: asked by restart button; running: 3 (job, upload, job)"
        );
        let idle = RunningWork {
            answering: true,
            active: vec![],
        };
        assert_eq!(
            lifecycle_text("settings", "restart", Some(&idle)),
            "restarting the engine: asked by settings; running: nothing"
        );
        assert_eq!(
            lifecycle_text("data reset", "stop", Some(&RunningWork::default())),
            "stopping the engine: asked by data reset; running: unknown (the engine did not answer)"
        );
        assert_eq!(
            lifecycle_text("crash restart", "start", None),
            "starting the engine: asked by crash restart; running: not asked"
        );
    }

    #[test]
    fn only_known_buttons_are_named() {
        assert_eq!(restart_source(Some("restart_button")), "restart button");
        assert_eq!(restart_source(Some("settings")), "settings");
        assert_eq!(restart_source(Some("x\ninjected")), "the app");
        assert_eq!(restart_source(None), "the app");
    }
}

#[cfg(test)]
mod helper_stop_tests {
    use super::helper_stop_answer;

    #[test]
    fn a_decided_refusal_is_an_answer_and_anything_else_an_error() {
        let ok = helper_stop_answer(200, r#"{"state":"stopped"}"#).unwrap();
        assert_eq!(ok["state"], "stopped");
        let busy = helper_stop_answer(409, r#"{"error":"in use","reason":"busy"}"#).unwrap();
        assert_eq!(busy["state"], "refused");
        assert_eq!(busy["reason"], "busy");
        assert_eq!(busy["error"], "in use");
        assert!(helper_stop_answer(400, r#"{"error":"addr is required"}"#).is_err());
        assert!(helper_stop_answer(500, "boom").is_err());
    }
}

#[tauri::command]
pub async fn ps5_volumes(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/volumes", addr.as_deref())).await
}

/// Scan connected external/USB drives for installable `.pkg` files (header
/// parsed for platform + content id). They install in place via an on-console
/// copy to /user/data + the normal install cascade — no upload.
#[tauri::command]
pub async fn pkg_scan_external(
    addr: Option<String>,
    for_title: Option<String>,
) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/ps5/pkg/scan-external",
        &[
            ("addr", addr.as_deref()),
            ("for_title", for_title.as_deref()),
        ],
    ))
    .await
}

/// Parse one on-console pkg's content id + PARAM.SFO (title, category,
/// APP_VER) via ranged reads. Lazily enriches the External Packages listing
/// (the bulk scan stays filename-fast). Proxies GET /api/ps5/pkg/metadata.
#[tauri::command]
pub async fn pkg_metadata_console(
    addr: Option<String>,
    path: String,
    size: Option<u64>,
) -> Result<JsonValue, String> {
    let size = size.filter(|n| *n > 0).map(|n| n.to_string());
    get_json(&engine_url(
        "/api/ps5/pkg/metadata",
        &[
            ("addr", addr.as_deref()),
            ("path", Some(&path)),
            ("size", size.as_deref()),
        ],
    ))
    .await
}

/// List every installed title on the PS5, tagged by origin (registered/
/// mounted by us vs installed from a .pkg) with a system flag. Proxies
/// GET /api/ps5/apps/installed. Cover art is fetched separately by the
/// renderer via an <img> pointing at /api/ps5/app-icon (see app_icon_url
/// in the TS layer) — same cross-client pattern as game-icon.
#[tauri::command]
pub async fn ps5_apps_installed(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/apps/installed", addr.as_deref())).await
}

/// Probe whether the console is settled enough to take a .pkg install (the
/// AppListRegistered frame round-trips cleanly). Proxies GET
/// /api/ps5/readiness. Used as a pre-install + post-install gate so we don't
/// fire an install into the post-install SceShellUI recovery window.
#[tauri::command]
pub async fn ps5_readiness(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/readiness", addr.as_deref())).await
}

#[tauri::command]
pub async fn ps5_list_dir(
    path: String,
    addr: Option<String>,
    offset: Option<u64>,
    limit: Option<u64>,
) -> Result<JsonValue, String> {
    let (offset, limit) = (offset.map(|n| n.to_string()), limit.map(|n| n.to_string()));
    get_json(&engine_url(
        "/api/ps5/list-dir",
        &[
            ("path", Some(&path)),
            ("addr", addr.as_deref()),
            ("offset", offset.as_deref()),
            ("limit", limit.as_deref()),
        ],
    ))
    .await
}

/// Starts a recursive size walk of a console folder (Disk usage). The engine answers at
/// once with the walk's id; `ps5_disk_usage_status` polls it.
#[tauri::command]
pub async fn ps5_disk_usage_start(path: String, addr: Option<String>) -> Result<JsonValue, String> {
    let base = engine::url();
    let body = serde_json::json!({ "path": path, "addr": addr });
    post_json(&format!("{base}/api/ps5/disk-usage"), &body).await
}

#[tauri::command]
pub async fn ps5_disk_usage_status(id: String) -> Result<JsonValue, String> {
    let base = engine::url();
    get_json(&format!("{base}/api/ps5/disk-usage/{}", urlencoding(&id))).await
}

#[tauri::command]
pub async fn ps5_disk_usage_cancel(id: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/disk-usage/{}/cancel", urlencoding(&id));
    post_json(&url, &serde_json::json!({})).await
}

// ── Transfer jobs ───────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct TransferFileReq {
    pub src: String,
    pub dest: String,
    pub addr: Option<String>,
    pub tx_id: Option<String>,
    /// MB/s; None/0 = no cap.
    #[serde(default)]
    pub bandwidth_cap_mbps: Option<f64>,
}

#[tauri::command]
pub async fn transfer_file(req: TransferFileReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/file");
    let body = serde_json::json!({
        "src": req.src,
        "dest": req.dest,
        "addr": req.addr,
        "tx_id": req.tx_id,
        "bandwidth_cap_mbps": req.bandwidth_cap_mbps,
    });
    post_json(&url, &body).await
}

#[derive(Debug, Deserialize)]
pub struct TransferDirReq {
    pub src_dir: String,
    pub dest_root: String,
    pub addr: Option<String>,
    pub tx_id: Option<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
    /// Outbound bandwidth cap in MB/s. None or 0 means uncapped.
    #[serde(default)]
    pub bandwidth_cap_mbps: Option<f64>,
}

#[tauri::command]
pub async fn transfer_dir(req: TransferDirReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/dir");
    let body = serde_json::json!({
        "src_dir": req.src_dir,
        "dest_root": req.dest_root,
        "addr": req.addr,
        "tx_id": req.tx_id,
        "excludes": req.excludes,
        "bandwidth_cap_mbps": req.bandwidth_cap_mbps,
    });
    post_json(&url, &body).await
}

#[derive(Debug, Deserialize, Serialize)]
pub struct TransferFileListEntry {
    pub src: String,
    pub dest: String,
}

#[derive(Debug, Deserialize)]
pub struct TransferFileListReq {
    pub dest_root: String,
    pub files: Vec<TransferFileListEntry>,
    pub addr: Option<String>,
    pub tx_id: Option<String>,
    #[serde(default)]
    pub bandwidth_cap_mbps: Option<f64>,
}

/// Upload a set of files as ONE job (the Files screen's multi-file pick). Proxies the
/// engine's `/api/transfer/file-list`. Long request: the engine stats every source before it
/// answers with the job id, which on a slow disk and tens of thousands of files takes a while.
#[tauri::command]
pub async fn transfer_file_list(req: TransferFileListReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/file-list");
    let body = serde_json::json!({
        "dest_root": req.dest_root,
        "files": req.files,
        "addr": req.addr,
        "tx_id": req.tx_id,
        "bandwidth_cap_mbps": req.bandwidth_cap_mbps,
    });
    post_json_long(&url, &body).await
}

#[derive(Debug, Deserialize)]
pub struct TransferZipReq {
    pub zip_path: String,
    pub dest_root: String,
    pub addr: Option<String>,
    pub tx_id: Option<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default)]
    pub bandwidth_cap_mbps: Option<f64>,
}

/// Upload a `.zip`'s contents, decompressing on the host so files land
/// already extracted on the PS5. Proxies the engine's `/api/transfer/zip`.
///
/// Uses `post_json_long` rather than `post_json` because the engine
/// handler runs the central-directory plan synchronously **before**
/// returning a job_id — and zip-plan time scales with entry count and
/// disk-seek latency. A 70 GB game dump with 80–100k files on a slow
/// USB HDD has been observed to take >60s in plan, blowing the short
/// client timeout with the same "engine request failed: error sending
/// request" symptom that hit the destructive trio pre-2.18.4 (see
/// `http_client_long`'s rationale). Once plan completes the job is
/// asynchronous, so we only need the long deadline to cover the
/// front-loaded planning phase.
#[tauri::command]
pub async fn transfer_zip(req: TransferZipReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/zip");
    let body = serde_json::json!({
        "zip_path": req.zip_path,
        "dest_root": req.dest_root,
        "addr": req.addr,
        "tx_id": req.tx_id,
        "excludes": req.excludes,
        "bandwidth_cap_mbps": req.bandwidth_cap_mbps,
    });
    post_json_long(&url, &body).await
}

#[derive(Debug, Deserialize)]
pub struct ZipInspectReq {
    pub zip_path: String,
}

/// One progress tick from the engine's inspect-stream worker.
/// Mirrors the `data:` payload of the `progress` SSE event so the
/// renderer can show "Scanning archive… N entries" while the
/// central-directory walk is in flight.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct ZipInspectProgress {
    pub entries_seen: u64,
}

/// Preview a `.zip` (file count, compressed vs uncompressed size, embedded game metadata)
/// without extracting it: subscribes to the engine's `/api/zip/inspect/stream` SSE endpoint,
/// forwards `progress` events through a Tauri channel for live UI feedback, and returns the final
/// inspect result.
///
/// Watchdog: if no SSE chunk (including the engine's 1 s heartbeat)
/// arrives for `INSPECT_IDLE_TIMEOUT_SECS`, the call fails with
/// "engine stopped responding". That's the dead-man-switch the user
/// asked for: the success criterion is *continuous forward signal*. A genuinely wedged engine
/// (no heartbeat, no progress) fails fast; a healthy engine that's
/// legitimately taking minutes to walk a 200 k-entry CD over a slow
/// network mount stays alive as long as it keeps signalling, up to
/// `http_client_long`'s one-hour limit on the whole request.
///
/// The renderer creates the channel as `new Channel<ZipInspectProgress>(cb)`
/// and passes it as `onProgress`; this Rust handler receives a typed
/// `tauri::ipc::Channel` and `send()`s each progress event back to JS.
#[tauri::command]
pub async fn zip_inspect_stream(
    req: ZipInspectReq,
    on_progress: tauri::ipc::Channel<ZipInspectProgress>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/zip/inspect/stream");
    let body = serde_json::json!({ "zip_path": req.zip_path });
    post_sse_inspect_with_watchdog(&url, &body, on_progress).await
}

// ── .7z proxies ── mirror the zip commands. Same long-deadline / SSE-watchdog
//    rationale (the engine plans the archive header synchronously before
//    returning a job_id, and the inspect-stream uses a heartbeat watchdog).

#[derive(Debug, Deserialize)]
pub struct Transfer7zReq {
    pub archive_path: String,
    pub dest_root: String,
    pub addr: Option<String>,
    pub tx_id: Option<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default)]
    pub bandwidth_cap_mbps: Option<f64>,
}

/// Upload a `.7z`'s contents, decompressing on the host so files land already
/// extracted on the PS5 (commonly a single `.exfat` image). Proxies the
/// engine's `/api/transfer/7z`.
#[tauri::command]
pub async fn transfer_7z(req: Transfer7zReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/7z");
    let body = serde_json::json!({
        "archive_path": req.archive_path,
        "dest_root": req.dest_root,
        "addr": req.addr,
        "tx_id": req.tx_id,
        "excludes": req.excludes,
        "bandwidth_cap_mbps": req.bandwidth_cap_mbps,
    });
    post_json_long(&url, &body).await
}

#[derive(Debug, Deserialize)]
pub struct SevenzInspectReq {
    pub archive_path: String,
}

// ── .rar proxies ── desktop-only (engine returns 501 on the Android build,
//    which is feature-detected via /api/version `caps.rar`). `password` is
//    optional and only forwarded; it is never logged or persisted here.

#[derive(Debug, Deserialize)]
pub struct TransferRarReq {
    pub archive_path: String,
    pub dest_root: String,
    pub addr: Option<String>,
    pub tx_id: Option<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default)]
    pub bandwidth_cap_mbps: Option<f64>,
    #[serde(default)]
    pub password: Option<String>,
}

/// Upload a `.rar`'s contents (any volume set, optional password), extracting
/// on the host so files land already-extracted on the PS5. Proxies
/// `/api/transfer/rar`.
#[tauri::command]
pub async fn transfer_rar(req: TransferRarReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/rar");
    let body = serde_json::json!({
        "archive_path": req.archive_path,
        "dest_root": req.dest_root,
        "addr": req.addr,
        "tx_id": req.tx_id,
        "excludes": req.excludes,
        "bandwidth_cap_mbps": req.bandwidth_cap_mbps,
        "password": req.password,
    });
    post_json_long(&url, &body).await
}

#[derive(Debug, Deserialize)]
pub struct RarInspectReq {
    pub archive_path: String,
    #[serde(default)]
    pub password: Option<String>,
}

/// Preview a `.rar` (file count + uncompressed size) without extracting.
/// Proxies `/api/rar/inspect`.
#[tauri::command]
pub async fn rar_inspect(req: RarInspectReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/rar/inspect");
    let body = serde_json::json!({ "archive_path": req.archive_path, "password": req.password });
    post_json_long(&url, &body).await
}

/// Preview a `.7z` (file count, compressed vs uncompressed size) without extracting it:
/// subscribes to the engine's `/api/7z/inspect/stream` SSE endpoint with the same watchdog +
/// progress channel as `zip_inspect_stream` (reuses `ZipInspectProgress`).
#[tauri::command]
pub async fn sevenz_inspect_stream(
    req: SevenzInspectReq,
    on_progress: tauri::ipc::Channel<ZipInspectProgress>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/7z/inspect/stream");
    let body = serde_json::json!({ "archive_path": req.archive_path });
    post_sse_inspect_with_watchdog(&url, &body, on_progress).await
}

// ── tar / .zst proxies ── the 7z commands' shape. A compressed tar's inspect decodes the
//    whole archive to list it; the engine's heartbeat keeps the idle watchdog quiet meanwhile.

/// Upload a tar (plain or compressed) or a lone `.zst`, unpacked. Proxies `/api/transfer/tar`.
#[tauri::command]
pub async fn transfer_tar(req: Transfer7zReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/tar");
    let body = serde_json::json!({
        "archive_path": req.archive_path,
        "dest_root": req.dest_root,
        "addr": req.addr,
        "tx_id": req.tx_id,
        "excludes": req.excludes,
        "bandwidth_cap_mbps": req.bandwidth_cap_mbps,
    });
    post_json_long(&url, &body).await
}

/// Preview a tar or `.zst` over `/api/tar/inspect/stream` (the zip/7z progress shape).
#[tauri::command]
pub async fn tar_inspect_stream(
    req: SevenzInspectReq,
    on_progress: tauri::ipc::Channel<ZipInspectProgress>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/tar/inspect/stream");
    let body = serde_json::json!({ "archive_path": req.archive_path });
    post_sse_inspect_with_watchdog(&url, &body, on_progress).await
}

// ─── Profile (avatar + offline-account username) ────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ProfileAddrReq {
    #[serde(default)]
    pub addr: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ProfileAvatarCurrentReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub uid: u32,
}

#[derive(Debug, Deserialize)]
pub struct ProfileUsernameReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub slot: i32,
    pub name: String,
}

#[derive(Debug, Deserialize)]
pub struct ProfileLocalUsernameReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub uid: u32,
    pub name: String,
}

#[derive(Debug, Deserialize)]
pub struct ProfileActivateReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub slot: i32,
    /// Passed through to the engine untouched. The client sends a STRING
    /// ("0x…" or decimal) because a 64-bit account id can't survive as a
    /// JavaScript number; a `u64` here rejected every real request with
    /// "invalid type: string, expected u64". The engine parses and
    /// validates both forms (`AccountIdInput`).
    #[serde(default)]
    pub id: Option<JsonValue>,
    /// The console user the slot goes with: their trophy files get the new id (#853).
    #[serde(default)]
    pub uid: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct UserDeleteReq {
    #[serde(default)]
    pub addr: Option<String>,
    /// Passed through: the engine reads it unsigned or signed, all 32 bits.
    pub uid: i64,
    #[serde(default)]
    pub wipe_saves: bool,
}

#[derive(Debug, Deserialize)]
pub struct BackupSnapshotReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub tag: String,
    pub path: String,
}

#[derive(Debug, Deserialize)]
pub struct BackupListReq {
    #[serde(default)]
    pub addr: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct BackupRestoreReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub tag: String,
    pub timestamp: i64,
}

#[derive(Debug, Deserialize)]
pub struct BackupDeleteReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub tag: String,
    pub timestamp: i64,
}

// ── Remote Play ───────────────────────────────────────────────────────
#[derive(Debug, Deserialize)]
pub struct RemotePlayReq {
    #[serde(default)]
    pub addr: Option<String>,
    #[serde(default)]
    pub manual_account_id: Option<String>,
}

// ── Notifications ─────────────────────────────────────────────────────
#[derive(Debug, Deserialize)]
pub struct NotifListReq {
    #[serde(default)]
    pub addr: Option<String>,
    #[serde(default)]
    pub since_seq: u64,
}

#[derive(Debug, Deserialize)]
pub struct ProfileAvatarReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub image_path: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub uid: Option<u32>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub crop: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
pub struct ProfilePreviewReq {
    pub image_path: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub crop: Option<serde_json::Value>,
}

/// Foreground user + local users + offline-account name slots.
/// Proxies `/api/profile/info`.
#[tauri::command]
pub async fn profile_info(req: ProfileAddrReq) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/profile/info", req.addr.as_deref())).await
}

/// Read a user's CURRENT avatar image. Proxies `/api/profile/avatar/current`.
/// Returns `{ data_url: string | null }` — null when no readable avatar exists.
#[tauri::command]
pub async fn profile_avatar_current(req: ProfileAvatarCurrentReq) -> Result<JsonValue, String> {
    let uid = req.uid.to_string();
    get_json(&engine_url(
        "/api/profile/avatar/current",
        &[("addr", req.addr.as_deref()), ("uid", Some(&uid))],
    ))
    .await
}

/// Rename an offline-account name slot. Proxies `/api/profile/username`.
#[tauri::command]
pub async fn profile_set_username(req: ProfileUsernameReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/profile/username");
    let body = serde_json::json!({ "addr": req.addr, "slot": req.slot, "name": req.name });
    post_json(&url, &body).await
}

/// Rename a local console user (active profile display name).
/// Proxies `/api/profile/local-username`.
#[tauri::command]
pub async fn profile_rename_user(req: ProfileLocalUsernameReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/profile/local-username");
    let body = serde_json::json!({ "addr": req.addr, "uid": req.uid, "name": req.name });
    post_json(&url, &body).await
}

/// Activate an offline-account slot. Proxies `/api/profile/activate`.
#[tauri::command]
pub async fn profile_activate(req: ProfileActivateReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/profile/activate");
    let body = serde_json::json!({
        "addr": req.addr,
        "slot": req.slot,
        "id": req.id,
        "uid": req.uid,
    });
    post_json(&url, &body).await
}

/// Trophy files that still name an old account id (#853): the user, their account slot and, for
/// a restore, the backup's name.
#[derive(Debug, Deserialize)]
pub struct ProfileTrophiesReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub uid: u32,
    #[serde(default)]
    pub slot: Option<i32>,
    #[serde(default)]
    pub dry_run: Option<bool>,
    #[serde(default)]
    pub backup: Option<String>,
}

/// What the trophy fix would change (`dry_run`, the default) or the fix itself. Proxies
/// `/api/profile/trophies/fix?dry_run=…`.
#[tauri::command]
pub async fn profile_trophies_fix(req: ProfileTrophiesReq) -> Result<JsonValue, String> {
    let dry = req.dry_run.unwrap_or(true);
    let url = format!("{}/api/profile/trophies/fix?dry_run={dry}", engine::url());
    let body = serde_json::json!({ "addr": req.addr, "uid": req.uid, "slot": req.slot });
    post_json(&url, &body).await
}

/// The trophy backups kept on the console. Proxies `/api/profile/trophies/backups`.
#[tauri::command]
pub async fn profile_trophies_backups(req: ProfileTrophiesReq) -> Result<JsonValue, String> {
    let url = format!("{}/api/profile/trophies/backups", engine::url());
    let body = serde_json::json!({ "addr": req.addr, "uid": req.uid });
    post_json(&url, &body).await
}

/// Puts a trophy backup back. Proxies `/api/profile/trophies/restore`.
#[tauri::command]
pub async fn profile_trophies_restore(req: ProfileTrophiesReq) -> Result<JsonValue, String> {
    let url = format!("{}/api/profile/trophies/restore", engine::url());
    let body = serde_json::json!({ "addr": req.addr, "uid": req.uid, "backup": req.backup });
    post_json(&url, &body).await
}

/// The PSN sign-in backup (np-fake-signin): the account slot and user (uid 0 = foreground).
#[derive(Debug, Deserialize)]
pub struct ProfileNpReq {
    #[serde(default)]
    pub addr: Option<String>,
    #[serde(default)]
    pub slot: i32,
    #[serde(default)]
    pub uid: u32,
}

/// The user's PSN sign-in state and whether a backup is kept. Proxies `/api/profile/np/state`.
#[tauri::command]
pub async fn profile_np_state(req: ProfileNpReq) -> Result<JsonValue, String> {
    let url = format!("{}/api/profile/np/state", engine::url());
    let body = serde_json::json!({ "addr": req.addr, "slot": req.slot, "uid": req.uid });
    post_json(&url, &body).await
}

/// Keep what np-fake-signin overwrites, before it runs. Proxies `/api/profile/np/backup`.
#[tauri::command]
pub async fn profile_np_backup(req: ProfileNpReq) -> Result<JsonValue, String> {
    let url = format!("{}/api/profile/np/backup", engine::url());
    let body = serde_json::json!({ "addr": req.addr, "slot": req.slot, "uid": req.uid });
    post_json(&url, &body).await
}

/// Put the kept sign-in state back. Proxies `/api/profile/np/restore`.
#[tauri::command]
pub async fn profile_np_restore(req: ProfileNpReq) -> Result<JsonValue, String> {
    let url = format!("{}/api/profile/np/restore", engine::url());
    let body = serde_json::json!({ "addr": req.addr, "uid": req.uid });
    post_json(&url, &body).await
}

/// Delete a local user account.
/// Proxies `/api/ps5/users/delete`.
#[tauri::command]
pub async fn user_delete(req: UserDeleteReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/users/delete");
    let body =
        serde_json::json!({ "addr": req.addr, "uid": req.uid, "wipe_saves": req.wipe_saves });
    post_json(&url, &body).await
}

/// Snapshot a file or directory tree under a backup tag.
/// Proxies `/api/ps5/backup/snapshot`.
#[tauri::command]
pub async fn backup_snapshot(req: BackupSnapshotReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/backup/snapshot");
    let body = serde_json::json!({ "addr": req.addr, "tag": req.tag, "path": req.path });
    post_json_long(&url, &body).await
}

/// List snapshots (optionally filtered by tag).
/// Proxies `/api/ps5/backup/list`.
#[tauri::command]
pub async fn backup_list(req: BackupListReq) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/ps5/backup/list",
        &[("addr", req.addr.as_deref()), ("tag", req.tag.as_deref())],
    ))
    .await
}

/// Restore a snapshot by tag + timestamp.
/// Proxies `/api/ps5/backup/restore`.
#[tauri::command]
pub async fn backup_restore(req: BackupRestoreReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/backup/restore");
    let body = serde_json::json!({ "addr": req.addr, "tag": req.tag, "timestamp": req.timestamp });
    post_json_long(&url, &body).await
}

/// Delete a snapshot by tag + timestamp.
/// Proxies `/api/ps5/backup/delete`.
#[tauri::command]
pub async fn backup_delete(req: BackupDeleteReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/backup/delete");
    let body = serde_json::json!({ "addr": req.addr, "tag": req.tag, "timestamp": req.timestamp });
    post_json_long(&url, &body).await
}

// ── Remote Play ───────────────────────────────────────────────────────
#[tauri::command]
pub async fn remoteplay_request(req: RemotePlayReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/remoteplay/request");
    let body = serde_json::json!({ "addr": req.addr, "manual_account_id": req.manual_account_id });
    post_json(&url, &body).await
}

#[tauri::command]
pub async fn remoteplay_status(addr: Option<String>) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/remoteplay/status", addr.as_deref());
    get_json(&url).await
}

#[tauri::command]
pub async fn health_scan(addr: Option<String>) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/health/scan", addr.as_deref());
    get_json(&url).await
}

#[tauri::command]
pub async fn health_junk(addr: Option<String>) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/health/junk", addr.as_deref());
    get_json(&url).await
}

#[tauri::command]
pub async fn health_fix(
    addr: Option<String>,
    action: String,
    paths: Option<Vec<String>>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/health/fix");
    post_json(
        &url,
        &serde_json::json!({ "addr": addr, "action": action, "paths": paths }),
    )
    .await
}

/// Makes the speed test's file on this computer (see the engine's `/api/speed-test/prepare`).
#[tauri::command]
pub async fn speed_test_prepare(size_mib: Option<u64>) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/speed-test/prepare");
    post_json(&url, &serde_json::json!({ "size_mib": size_mib })).await
}

#[tauri::command]
pub async fn speed_test_cleanup() -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/speed-test/cleanup");
    post_json(&url, &serde_json::json!({})).await
}

#[tauri::command]
pub async fn remoteplay_readiness(addr: Option<String>) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/remoteplay/readiness", addr.as_deref());
    get_json(&url).await
}

#[tauri::command]
pub async fn remoteplay_enable(addr: Option<String>, scope: String) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/remoteplay/enable", addr.as_deref());
    post_json(&url, &serde_json::json!({ "scope": scope })).await
}

#[tauri::command]
pub async fn remoteplay_cancel(addr: Option<String>) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/remoteplay/cancel", addr.as_deref());
    post_json(&url, &serde_json::json!({})).await
}

// ── Notifications ─────────────────────────────────────────────────────
#[tauri::command]
pub async fn local_image_attach(path: String) -> Result<JsonValue, String> {
    let base = engine::url();
    post_json(
        &format!("{base}/api/local/image/attach"),
        &serde_json::json!({ "path": path }),
    )
    .await
}

#[tauri::command]
pub async fn local_image_detach(device: String) -> Result<JsonValue, String> {
    let base = engine::url();
    post_json(
        &format!("{base}/api/local/image/detach"),
        &serde_json::json!({ "device": device }),
    )
    .await
}

#[tauri::command]
pub async fn local_image_status() -> Result<JsonValue, String> {
    let base = engine::url();
    get_json(&format!("{base}/api/local/image/status")).await
}

/// One folder of a game image or debug package on this computer (#479): its entries, sizes,
/// and what kind of image it is.
#[tauri::command]
pub async fn image_browse(path: String, dir: Option<String>) -> Result<JsonValue, String> {
    let base = engine::url();
    post_json(
        &format!("{base}/api/image/browse"),
        &serde_json::json!({ "path": path, "dir": dir }),
    )
    .await
}

/// Whether edits can go into a game image itself (in place), without writing anything.
#[tauri::command]
pub async fn image_edit_check(path: String, edits: Option<JsonValue>) -> Result<JsonValue, String> {
    let base = engine::url();
    post_json(
        &format!("{base}/api/image/edit/check"),
        &serde_json::json!({ "path": path, "edits": edits.unwrap_or_else(|| serde_json::json!([])) }),
    )
    .await
}

#[tauri::command]
pub async fn activity_reset(addr: Option<String>) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/activity/reset", addr.as_deref());
    post_json(&url, &serde_json::json!({})).await
}

#[tauri::command]
pub async fn notif_clear(addr: Option<String>) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/notif/clear", addr.as_deref());
    post_json(&url, &serde_json::json!({})).await
}

#[tauri::command]
pub async fn notif_list(req: NotifListReq) -> Result<JsonValue, String> {
    let since_seq = req.since_seq.to_string();
    get_json(&engine_url(
        "/api/ps5/notif/list",
        &[
            ("addr", req.addr.as_deref()),
            ("since_seq", Some(&since_seq)),
        ],
    ))
    .await
}

// ── Cheat engine ─────────────────────────────────────────────────────
#[derive(Debug, Deserialize)]
pub struct CheatsAddrReq {
    #[serde(default)]
    pub addr: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CheatsGetReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub title_id: String,
}

#[derive(Debug, Deserialize)]
pub struct CheatsToggleReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub title_id: String,
    pub index: i32,
    #[serde(default = "crate::commands::default_true")]
    pub on: bool,
}

#[derive(Debug, Deserialize)]
pub struct CheatsDeleteReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub title_id: String,
}

#[derive(Debug, Deserialize)]
pub struct CheatsDeleteFileReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub title_id: String,
    pub file: String,
}

#[derive(Debug, Deserialize)]
pub struct CheatsEngineSetReq {
    #[serde(default)]
    pub addr: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub code_cheats: Option<bool>,
}

#[tauri::command]
pub async fn cheats_list(req: CheatsAddrReq) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/cheats/list", req.addr.as_deref());
    get_json(&url).await
}

#[tauri::command]
pub async fn cheats_get(req: CheatsGetReq) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/ps5/cheats/get",
        &[
            ("addr", req.addr.as_deref()),
            ("title_id", Some(&req.title_id)),
        ],
    ))
    .await
}

#[tauri::command]
pub async fn cheats_toggle(req: CheatsToggleReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/cheats/toggle");
    post_json(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "title_id": req.title_id,
            "index": req.index,
            "on": req.on,
        }),
    )
    .await
}

#[tauri::command]
pub async fn cheats_delete(req: CheatsDeleteReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/cheats/delete");
    post_json(
        &url,
        &serde_json::json!({ "addr": req.addr, "title_id": req.title_id }),
    )
    .await
}

#[tauri::command]
pub async fn cheats_delete_file(req: CheatsDeleteFileReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/cheats/delete-file");
    post_json(
        &url,
        &serde_json::json!({ "addr": req.addr, "title_id": req.title_id, "file": req.file }),
    )
    .await
}

#[tauri::command]
pub async fn cheats_reload(req: CheatsAddrReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/cheats/reload");
    post_json(&url, &serde_json::json!({ "addr": req.addr })).await
}

#[tauri::command]
pub async fn cheats_status(req: CheatsAddrReq) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/cheats/status", req.addr.as_deref());
    get_json(&url).await
}

#[tauri::command]
pub async fn cheats_engine_set(req: CheatsEngineSetReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/cheats/engine-set");
    post_json(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "enabled": req.enabled,
            "code_cheats": req.code_cheats,
        }),
    )
    .await
}

// ── Community cheat repo browse + download ────────────────────────────
#[derive(Debug, Deserialize)]
pub struct CheatsRepoSearchReq {
    #[serde(default)]
    pub query: String,
    /// The user asked for this search: ask a site that gave no answer a moment ago again.
    #[serde(default)]
    pub retry: bool,
}

#[derive(Debug, Deserialize)]
pub struct CheatsRepoDownloadReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub repo_id: String,
    pub filename: String,
    pub title_id: String,
}

#[tauri::command]
pub async fn cheats_repos_list() -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/cheats/repos/list");
    get_json(&url).await
}

#[tauri::command]
pub async fn cheats_repos_search(req: CheatsRepoSearchReq) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/ps5/cheats/repos/search",
        &[
            ("query", Some(&req.query)),
            ("retry", req.retry.then_some("1")),
        ],
    ))
    .await
}

#[tauri::command]
pub async fn cheats_repos_download(req: CheatsRepoDownloadReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/cheats/repos/download");
    post_json(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "repo_id": req.repo_id,
            "filename": req.filename,
            "title_id": req.title_id,
        }),
    )
    .await
}

// ── Activity tracker ─────────────────────────────────────────────────
#[derive(Debug, Deserialize)]
pub struct ActivityDbQueryReq {
    #[serde(default)]
    pub addr: Option<String>,
    #[serde(default = "default_db_query")]
    pub query: String,
}

fn default_db_query() -> String {
    "recently_played".to_string()
}

#[tauri::command]
pub async fn activity_get(req: CheatsAddrReq) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/activity/get", req.addr.as_deref());
    get_json(&url).await
}

#[tauri::command]
pub async fn activity_db_query(req: ActivityDbQueryReq) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/ps5/activity/db-query",
        &[("addr", req.addr.as_deref()), ("query", Some(&req.query))],
    ))
    .await
}

// ── SDK Changer ──────────────────────────────────────────────────────
#[derive(Debug, Deserialize)]
pub struct SdkPatchReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub title_id: String,
    pub target_sdk: String,
    /// Opt-in libc.prx symbol swap. Off unless the user asked: it helps some
    /// titles and breaks others.
    #[serde(default)]
    pub patch_libc: bool,
}

fn sdk_patch_body(req: &SdkPatchReq) -> JsonValue {
    serde_json::json!({
        "addr": req.addr,
        "title_id": req.title_id,
        "target_sdk": req.target_sdk,
        "patch_libc": req.patch_libc,
    })
}

#[tauri::command]
pub async fn sdk_scan(req: CheatsAddrReq) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/sdk/scan", req.addr.as_deref());
    get_json(&url).await
}

#[tauri::command]
pub async fn sdk_patch(req: SdkPatchReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/sdk/patch");
    post_json(&url, &sdk_patch_body(&req)).await
}

#[derive(Debug, Deserialize)]
pub struct SdkRestoreReq {
    #[serde(default)]
    pub addr: Option<String>,
    pub title_id: String,
}

#[tauri::command]
pub async fn sdk_restore(req: SdkRestoreReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/sdk/restore");
    post_json(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "title_id": req.title_id,
        }),
    )
    .await
}

// ── FW Spoof detection ───────────────────────────────────────────────
#[tauri::command]
pub async fn fw_spoof_status(req: CheatsAddrReq) -> Result<JsonValue, String> {
    let url = addr_url("/api/ps5/fw-spoof/status", req.addr.as_deref());
    get_json(&url).await
}

/// Render a 440² crop/fit preview (returns `{ "data_url": "data:image/png;..." }`).
/// Proxies `/api/profile/avatar/preview`.
#[tauri::command]
pub async fn profile_avatar_preview(req: ProfilePreviewReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/profile/avatar/preview");
    let body =
        serde_json::json!({ "image_path": req.image_path, "mode": req.mode, "crop": req.crop });
    post_json(&url, &body).await
}

/// Build + stage + apply a profile avatar (long-running: decode/resize/encode +
/// stage 11 files + privileged copy). Proxies `/api/profile/avatar`.
#[tauri::command]
pub async fn profile_apply_avatar(req: ProfileAvatarReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/profile/avatar");
    let body = serde_json::json!({
        "addr": req.addr,
        "image_path": req.image_path,
        "mode": req.mode,
        "crop": req.crop,
        "uid": req.uid,
        "username": req.username,
    });
    post_json_long(&url, &body).await
}

/// How long to wait for ANY SSE chunk (event or heartbeat) before
/// declaring the engine wedged. The engine's `KeepAlive::interval(1s)`
/// makes 30 s = 30× the expected heartbeat cadence, which leaves room
/// for a momentarily-blocked tokio runtime without triggering a false
/// "stopped responding" while still cutting off a real wedge promptly.
const INSPECT_IDLE_TIMEOUT_SECS: u64 = 30;

/// Drive the engine's `/api/zip/inspect/stream` SSE response with a
/// per-chunk idle watchdog.
///
/// `reqwest`'s `bytes_stream()` is byte-level, not event-level, so we
/// run a small SSE state machine here: accumulate bytes into a buffer,
/// look for the spec-defined `\n\n` event-boundary, split, parse the
/// `event:`/`data:` fields, and dispatch. Comments (`:` lines, which
/// is what our heartbeat is) reset the watchdog without invoking any
/// callback — that's exactly the "engine still alive" signal we need.
async fn post_sse_inspect_with_watchdog(
    url: &str,
    body: &serde_json::Value,
    on_progress: tauri::ipc::Channel<ZipInspectProgress>,
) -> Result<JsonValue, String> {
    use futures_util::StreamExt;

    let resp = http_client_long()
        .post(url)
        .header("accept", "text/event-stream")
        .json(body)
        .send()
        .await
        .map_err(|e| request_failed(&e))?;

    let status = resp.status();
    if !status.is_success() {
        // The streaming endpoint sends errors as a final `event: error`
        // line with HTTP 200, but a non-200 here means the engine
        // rejected the request shape outright (or the local sidecar is
        // down). Surface the body so the user sees the engine's own
        // message instead of an opaque status code.
        let body_text = resp
            .text()
            .await
            .map_err(|e| format!("engine response body read failed: {e}"))?;
        return Err(engine_error(status, &body_text));
    }

    let mut stream = resp.bytes_stream();
    let idle = Duration::from_secs(INSPECT_IDLE_TIMEOUT_SECS);
    let mut buf: Vec<u8> = Vec::with_capacity(4096);

    loop {
        let chunk = match tokio::time::timeout(idle, stream.next()).await {
            Ok(Some(Ok(bytes))) => bytes,
            Ok(Some(Err(e))) => return Err(format!("engine stream error: {e}")),
            Ok(None) => {
                return Err(
                    "engine closed the inspect stream before sending a done/error event"
                        .to_string(),
                );
            }
            Err(_) => {
                return Err(format!(
                    "engine stopped responding (no SSE event for {INSPECT_IDLE_TIMEOUT_SECS}s)"
                ));
            }
        };
        buf.extend_from_slice(&chunk);

        // SSE event boundary is a blank line, i.e. two consecutive
        // newlines. Some servers (and our axum one) only emit `\n\n`,
        // but we accept `\r\n\r\n` too for safety against any future
        // proxy that rewrites line endings.
        while let Some(end) = find_event_boundary(&buf) {
            let event_bytes = buf.drain(..end.end).collect::<Vec<u8>>();
            // Strip the boundary itself before parsing.
            let block_bytes = &event_bytes[..end.start];
            let block = std::str::from_utf8(block_bytes)
                .map_err(|e| format!("engine sent non-UTF-8 SSE block: {e}"))?;
            if let Some(parsed) = parse_sse_block(block) {
                match parsed.event.as_deref() {
                    Some("progress") => {
                        if let Ok(p) = serde_json::from_str::<ZipInspectProgress>(&parsed.data) {
                            // Channel send is fire-and-forget: if the
                            // renderer is gone, we still let the inspect
                            // complete so the caller's awaited future
                            // resolves rather than dangling.
                            let _ = on_progress.send(p);
                        }
                    }
                    Some("done") => {
                        return serde_json::from_str::<JsonValue>(&parsed.data).map_err(|e| {
                            format!(
                                "engine sent invalid `done` JSON: {e} — body={}",
                                parsed.data
                            )
                        });
                    }
                    Some("error") => {
                        // Pull the {"error": "..."} envelope; fall back
                        // to the raw data if it doesn't parse.
                        let msg = serde_json::from_str::<JsonValue>(&parsed.data)
                            .ok()
                            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
                            .unwrap_or_else(|| parsed.data.clone());
                        return Err(format!("engine reported: {msg}"));
                    }
                    _ => {
                        // Unknown event type — ignore but keep the
                        // watchdog reset (which already happened via
                        // chunk receipt).
                    }
                }
            }
        }
    }
}

/// Where in `buf` the next event-boundary lives, and where the boundary
/// itself ends. `start` excludes the boundary so the caller can slice
/// the block; `end` is past-the-end of the boundary so the caller can
/// drain.
struct EventBoundary {
    start: usize,
    end: usize,
}

fn find_event_boundary(buf: &[u8]) -> Option<EventBoundary> {
    if let Some(i) = memchr_pair(buf, b"\n\n") {
        return Some(EventBoundary {
            start: i,
            end: i + 2,
        });
    }
    if let Some(i) = memchr_pair(buf, b"\r\n\r\n") {
        return Some(EventBoundary {
            start: i,
            end: i + 4,
        });
    }
    None
}

fn memchr_pair(buf: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || buf.len() < needle.len() {
        return None;
    }
    buf.windows(needle.len()).position(|w| w == needle)
}

struct ParsedSseEvent {
    event: Option<String>,
    data: String,
}

/// Parse one SSE event block (everything between two blank lines).
/// We only need `event:` and `data:` for the inspect protocol; `id:`
/// and `retry:` aren't used. `data:` lines are joined with `\n` per
/// spec, in case the engine ever splits a long JSON payload.
fn parse_sse_block(block: &str) -> Option<ParsedSseEvent> {
    let mut event_name: Option<String> = None;
    let mut data_parts: Vec<String> = Vec::new();
    for line in block.split('\n') {
        // Tolerate CR left over by \r\n line endings.
        let line = line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        if let Some(value) = line.strip_prefix("event:") {
            event_name = Some(value.trim_start_matches(' ').to_string());
        } else if let Some(value) = line.strip_prefix("data:") {
            data_parts.push(value.trim_start_matches(' ').to_string());
        }
    }
    if event_name.is_none() && data_parts.is_empty() {
        return None;
    }
    Some(ParsedSseEvent {
        event: event_name,
        data: data_parts.join("\n"),
    })
}

/// PS5 → host download. The engine walks the remote tree (or single
/// file) and pulls bytes via FS_READ on the management port. Response
/// is the standard `{ job_id }` shape — poll job_status to see
/// progress + errors. `kind` is the caller's known classification
/// ("file" | "folder") — saves a round-trip vs having the engine stat.
#[derive(Debug, Deserialize)]
pub struct TransferDownloadReq {
    pub src_path: String,
    pub dest_dir: String,
    pub addr: Option<String>,
    pub kind: String,
    /// When true, allows reading files outside the normal payload path
    /// allow-list (e.g. /system, /system_data). Read-only; destructive
    /// ops never honor this flag. Default false.
    #[serde(default)]
    pub unsafe_read: bool,
    /// A move to a saved server: the engine deletes the source once the copy is checked there.
    #[serde(default)]
    pub remove_source: bool,
}

/// PS5 → host download streamed straight into a `.zip` (one pass, no scratch
/// dir). `dest_zip` is the full path of the archive to create. Same `{ job_id }`
/// response — poll job_status for progress.
#[derive(Debug, Deserialize)]
pub struct TransferDownloadZipReq {
    pub src_path: String,
    pub dest_zip: String,
    pub addr: Option<String>,
    pub kind: String,
    /// When true, allows reading files outside the normal payload path
    /// allow-list (e.g. /system, /system_data). Read-only. Default false.
    #[serde(default)]
    pub unsafe_read: bool,
    /// `replace`: the person chose to overwrite a file already at `dest_zip`. Without it the
    /// engine refuses one with a 409.
    #[serde(default)]
    pub existing: Option<String>,
}

#[tauri::command]
pub async fn transfer_download_zip(req: TransferDownloadZipReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/download-zip");
    let body = serde_json::json!({
        "src_path": req.src_path,
        "dest_zip": req.dest_zip,
        "addr": req.addr,
        "kind": req.kind,
        "unsafe_read": req.unsafe_read,
        "existing": req.existing,
    });
    post_json(&url, &body).await
}

#[tauri::command]
pub async fn transfer_download(req: TransferDownloadReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/download");
    let body = serde_json::json!({
        "src_path": req.src_path,
        "dest_dir": req.dest_dir,
        "addr": req.addr,
        "kind": req.kind,
        "unsafe_read": req.unsafe_read,
        "remove_source": req.remove_source,
    });
    post_json(&url, &body).await
}

/// Resume-friendly folder upload: the engine reconciles local source
/// against PS5 destination first and only sends the delta. `mode` is
/// `"fast"` (size-only, default) or `"safe"` (size + BLAKE3). Response
/// is `{ job_id }` just like the other transfer handlers — poll via
/// `job_status` to see progress on the delta.
#[derive(Debug, Deserialize)]
pub struct TransferDirReconcileReq {
    pub src_dir: String,
    pub dest_root: String,
    pub addr: Option<String>,
    pub tx_id: Option<String>,
    pub mode: Option<String>, // "fast" | "safe"
    #[serde(default)]
    pub excludes: Vec<String>,
    /// Outbound bandwidth cap in MB/s. None or 0 means uncapped.
    #[serde(default)]
    pub bandwidth_cap_mbps: Option<f64>,
}

// ── Destructive FS ops ──────────────────────────────────────────────────────
//
// Thin wrappers over the engine's /api/ps5/fs/* endpoints. Each one
// takes the JSON request body as-is and proxies to the engine, which
// does the actual payload round-trip on the PS5 mgmt port.

#[derive(Debug, Deserialize)]
pub struct FsPathReq {
    pub addr: Option<String>,
    pub path: String,
    /// Optional unique 64-bit id the client generates so it can poll
    /// progress / cancel the in-flight delete. Forwarded to the engine
    /// which forwards to the payload as the FS_DELETE frame's
    /// trace_id. Only used by `ps5_fs_delete`; other handlers that
    /// share this struct (e.g. `ps5_fs_mkdir`) ignore it.
    #[serde(default)]
    pub op_id: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct FsMoveReq {
    pub addr: Option<String>,
    pub from: String,
    pub to: String,
    /// Merge into an existing destination rather than refusing it. Only set
    /// by a caller that has asked the user; see the engine's FsMoveReq.
    #[serde(default)]
    pub overwrite: Option<bool>,
    /// Optional unique 64-bit id the client generates so it can poll
    /// progress / cancel the in-flight copy. Forwarded to the engine
    /// which forwards to the payload as the FS_COPY frame's trace_id.
    /// Omit (or 0) for ops where progress/cancel isn't needed.
    #[serde(default)]
    pub op_id: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct FsOpRefReq {
    pub addr: Option<String>,
    pub op_id: u64,
}

#[derive(Debug, Deserialize)]
pub struct FsChmodReq {
    pub addr: Option<String>,
    pub path: String,
    pub mode: String,
    pub recursive: Option<bool>,
}

#[tauri::command]
pub async fn ps5_fs_delete(req: FsPathReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/fs/delete");
    post_json_long(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "path": req.path,
            "op_id": req.op_id.unwrap_or(0),
        }),
    )
    .await
}

#[tauri::command]
pub async fn ps5_fs_move(req: FsMoveReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/fs/move");
    post_json_long(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "from": req.from,
            "to": req.to,
            "op_id": req.op_id.unwrap_or(0),
            "overwrite": req.overwrite.unwrap_or(false),
        }),
    )
    .await
}

#[tauri::command]
pub async fn ps5_fs_copy(req: FsMoveReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/fs/copy");
    post_json_long(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "from": req.from,
            "to": req.to,
            "op_id": req.op_id.unwrap_or(0),
            "overwrite": req.overwrite.unwrap_or(false),
        }),
    )
    .await
}

/// Snapshot the in-flight FS op identified by `op_id`. Returns the
/// payload's bytes_copied / total_bytes / cancel_requested so the
/// client can drive a per-byte progress + speed indicator while the
/// fs/copy call is still blocked. 404 from the engine surfaces as
/// an error string here so callers can stop polling.
#[tauri::command]
pub async fn ps5_fs_op_status(req: FsOpRefReq) -> Result<JsonValue, String> {
    let op_id = req.op_id.to_string();
    get_json(&engine_url(
        "/api/ps5/fs/op-status",
        &[("op_id", Some(&op_id)), ("addr", req.addr.as_deref())],
    ))
    .await
}

/// Ask the payload to cancel the in-flight FS op identified by
/// `op_id`. Returns `{ cancelled: bool }` — `false` means the op
/// already finished (or was never running), which is fine from the
/// client's perspective: the goal of "stop that copy" is met either
/// way.
#[tauri::command]
pub async fn ps5_fs_op_cancel(req: FsOpRefReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/fs/op-cancel");
    post_json(
        &url,
        &serde_json::json!({ "addr": req.addr, "op_id": req.op_id }),
    )
    .await
}

#[derive(serde::Deserialize)]
pub struct FsMountReq {
    pub addr: Option<String>,
    pub image_path: String,
    /// Optional leaf name under `/mnt/ps5upload/`. Mutually exclusive
    /// with `mount_point` — if both are provided, the engine prefers
    /// `mount_point` (full path wins over leaf). Kept for backward
    /// compatibility with 2.2.24 and earlier callers.
    #[serde(default)]
    pub mount_name: Option<String>,
    /// Optional full mount path. New in 2.2.25. When provided, the
    /// payload mounts at this exact path instead of the legacy
    /// `/mnt/ps5upload/<derived-name>/` location. Path must be under
    /// a writable root the payload's `is_path_allowed` accepts
    /// (`/data`, `/mnt/ext*`, `/mnt/usb*`, `/mnt/ps5upload/*`).
    #[serde(default)]
    pub mount_point: Option<String>,
    /// Mount the image read-only. New in 2.2.26. Default false (RW).
    /// When true, payload selects the RO LVD attach flag and the RO
    /// nmount third-arg flag (UFS magic 0x10000001 / MNT_RDONLY for
    /// exfatfs and pfs).
    #[serde(default)]
    pub read_only: Option<bool>,
}

#[tauri::command]
pub async fn ps5_fs_mount(req: FsMountReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/fs/mount");
    post_json(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "image_path": req.image_path,
            "mount_name": req.mount_name,
            "mount_point": req.mount_point,
            "read_only": req.read_only,
        }),
    )
    .await
}

#[derive(serde::Deserialize)]
pub struct FsUnmountReq {
    pub addr: Option<String>,
    pub mount_point: String,
}

/// Launch a registered title (re-exposed in 2.2.26). Payload-side
/// `launch_title` runs the triple-strategy chain
/// (`sceLncUtilLaunchApp` zeroed-param → NULL-param →
/// `sceSystemServiceLaunchApp`); errors here surface the composite
/// reason from that chain so the user can tell whether it was a
/// title-not-found or a kernel-side wedge.
#[derive(serde::Deserialize)]
pub struct AppLaunchReq {
    pub addr: Option<String>,
    pub title_id: String,
}

#[tauri::command]
pub async fn ps5_app_launch(req: AppLaunchReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/app/launch");
    // A proxy deadline must exceed the engine's own 60 s for this call, or a launch that worked
    // reads as failed. The same for register and unregister.
    post_json_long(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "title_id": req.title_id,
        }),
    )
    .await
}

/// Stage + register a game folder so it appears in the PS5 XMB
/// (re-exposed in 2.2.26). `src_path` is the directory that contains
/// `sce_sys/param.json` or `param.sfo` — works for direct folders
/// AND content under a mounted `/mnt/ps5upload/<name>/`. The payload
/// reports `{title_id, title_name, used_nullfs}` on the way back.
#[derive(serde::Deserialize)]
pub struct AppRegisterReq {
    pub addr: Option<String>,
    pub src_path: String,
    /// 2.2.26 opt-in DRM-type patcher.
    pub patch_drm_type: Option<bool>,
}

#[tauri::command]
pub async fn ps5_app_register(req: AppRegisterReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/app/register");
    post_json_long(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "src_path": req.src_path,
            "patch_drm_type": req.patch_drm_type,
        }),
    )
    .await
}

/// Reverse of `app_register`, and a package's uninstall. The engine's reply
/// says whether Sony refused and whether the title is still on the console.
#[derive(serde::Deserialize)]
pub struct AppUnregisterReq {
    pub addr: Option<String>,
    pub title_id: String,
    /// Only a folder or image registration: the helper refuses the console's own install of the
    /// same title id instead of uninstalling it (#884).
    #[serde(default)]
    pub registration_only: bool,
}

/// Restore to home screen (#961): one command for the engine's `/api/ps5/app/restore*` routes.
/// `op` is `check`, `candidates` or `status` (GET, `addr` and `title_id` in the query), `start`
/// or `finish` (POST, `req` is the body).
#[derive(Debug, Deserialize)]
pub struct AppRestoreReq {
    pub addr: String,
    #[serde(default)]
    pub title_id: Option<String>,
    #[serde(default)]
    pub title_ids: Option<Vec<String>>,
    #[serde(default)]
    pub rollback: bool,
    #[serde(default)]
    pub install_ended: bool,
    /// finish: remove what a failed install left on the console first (Sony's uninstall).
    #[serde(default)]
    pub clear: bool,
}

#[tauri::command]
pub async fn ps5_app_restore(op: String, req: AppRestoreReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let query = |path: &str| {
        let mut url = format!("{base}{path}?addr={}", urlencoding(&req.addr));
        if let Some(t) = &req.title_id {
            url.push_str(&format!("&title_id={}", urlencoding(t)));
        }
        url
    };
    match op.as_str() {
        "check" => get_json(&query("/api/ps5/app/restore/check")).await,
        "candidates" => get_json(&query("/api/ps5/app/restore/candidates")).await,
        "status" => get_json(&query("/api/ps5/app/restore/status")).await,
        "start" => {
            post_json_long(
                &format!("{base}/api/ps5/app/restore"),
                &serde_json::json!({
                    "addr": req.addr,
                    "title_id": req.title_id,
                    "title_ids": req.title_ids,
                }),
            )
            .await
        }
        "finish" => {
            // Long: a clear runs Sony's uninstall and waits for it to remove the console's copy.
            post_json_long(
                &format!("{base}/api/ps5/app/restore/finish"),
                &serde_json::json!({
                    "addr": req.addr,
                    "title_id": req.title_id,
                    "rollback": req.rollback,
                    "install_ended": req.install_ended,
                    "clear": req.clear,
                }),
            )
            .await
        }
        other => Err(format!("unknown restore step {other:?}")),
    }
}

#[tauri::command]
pub async fn ps5_app_unregister(req: AppUnregisterReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/app/unregister");
    post_json_long(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "title_id": req.title_id,
            "registration_only": req.registration_only,
        }),
    )
    .await
}

#[tauri::command]
pub async fn ps5_fs_unmount(req: FsUnmountReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/fs/unmount");
    post_json(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "mount_point": req.mount_point,
        }),
    )
    .await
}

#[tauri::command]
pub async fn ps5_fs_chmod(req: FsChmodReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/fs/chmod");
    // The long client: the engine holds a recursive chmod open for up to 10 minutes.
    post_json_long(
        &url,
        &serde_json::json!({
            "addr": req.addr,
            "path": req.path,
            "mode": req.mode,
            "recursive": req.recursive.unwrap_or(false),
        }),
    )
    .await
}

#[tauri::command]
pub async fn ps5_fs_mkdir(req: FsPathReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/fs/mkdir");
    post_json(
        &url,
        &serde_json::json!({ "addr": req.addr, "path": req.path }),
    )
    .await
}

/* Hardware monitoring ---- */
fn addr_url(path: &str, addr: Option<&str>) -> String {
    engine_url(path, &[("addr", addr)])
}

#[tauri::command]
pub async fn ps5_hw_info(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/hw/info", addr.as_deref())).await
}

/// `extended = Some(true)` requests the on-demand telemetry (SoC power /
/// CPU usage / fan duty / product shape) used by the explicit "Read
/// sensors" click. The Dashboard's auto-poll omits it (or passes false),
/// so its 5 s tick only ever triggers the basic, always-safe read.
/// `clocks = Some(true)` also reads the GPU and per-core CPU clocks (`/dev/mp1`): the
/// Hardware screen's Read sensors click only.
#[tauri::command]
pub async fn ps5_hw_temps(
    addr: Option<String>,
    extended: Option<bool>,
    clocks: Option<bool>,
) -> Result<JsonValue, String> {
    let mut url = addr_url("/api/ps5/hw/temps", addr.as_deref());
    for (on, param) in [(extended, "extended=1"), (clocks, "clocks=1")] {
        if on.unwrap_or(false) {
            let sep = if url.contains('?') { '&' } else { '?' };
            url.push(sep);
            url.push_str(param);
        }
    }
    get_json(&url).await
}

#[tauri::command]
pub async fn ps5_hw_power(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/hw/power", addr.as_deref())).await
}

/// Recent PS5 kernel log (sysctl kern.msgbuf). Returned as
/// `{"text": "..."}` — UI renders verbatim in a scrollable monospace
/// area for diagnosing "why did the helper fail / what silently broke"
/// without making the user FTP/ssh into the console.
#[tauri::command]
pub async fn ps5_syslog_tail(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/syslog/tail", addr.as_deref())).await
}

/// Which application currently owns the screen, plus which focus symbols
/// this firmware exports. Read-only; the payload answers via dlsym and never
/// ptraces ShellUI. Newer helpers only — an older payload rejects the frame,
/// which callers record as a per-probe error.
#[tauri::command]
pub async fn ps5_focus(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/focus", addr.as_deref())).await
}

/// Cover art fetched through the Rust shell and returned as a `data:` URL.
///
/// Why this exists, when the renderer can already point an `<img>` straight
/// at `/api/ps5/app-icon`: in the desktop webview that direct load is the
/// ONLY part of the UI that leaves the renderer over plain HTTP. Everything
/// else goes through this IPC. When the webview refuses that load — a CSP
/// or mixed-content decision made by whatever WebKit ships with the user's
/// OS, not by us — every cover in the app silently falls back to a
/// controller glyph, while the engine logs a perfectly healthy 200.
///
/// That is exactly the failure we could not reproduce anywhere else: the
/// route returns real PNG bytes to `curl` and renders correctly in Chrome,
/// and still shows nothing in the packaged app.
///
/// So this routes the same bytes over the channel that demonstrably works,
/// and the CSP already allows `data:` in `img-src`. It is a fallback, not
/// the default: the direct URL is cheaper (no base64 inflation, browser
/// caching) and is still tried first.
async fn engine_icon_data_url(url: String) -> Result<String, String> {
    let resp = http_client()
        .get(&url)
        .send()
        .await
        .map_err(|e| request_failed(&e))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(engine_error(status, &body));
    }
    let mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png")
        .to_string();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("engine response body read failed: {e}"))?;
    if bytes.is_empty() {
        return Err("empty image".into());
    }
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:{mime};base64,{b64}"))
}

/// Cover art for an installed title, as a `data:` URL. See
/// [`engine_icon_data_url`].
#[tauri::command]
pub async fn ps5_app_icon_data(
    addr: Option<String>,
    title_id: String,
    size: Option<u32>,
) -> Result<String, String> {
    let size = size.map(|px| px.to_string());
    engine_icon_data_url(engine_url(
        "/api/ps5/app-icon",
        &[
            ("addr", addr.as_deref()),
            ("title_id", Some(&title_id)),
            ("size", size.as_deref()),
        ],
    ))
    .await
}

/// Cover art for an on-console game folder, as a `data:` URL. See
/// [`engine_icon_data_url`].
#[tauri::command]
pub async fn ps5_game_icon_data(
    addr: Option<String>,
    path: String,
    size: Option<u32>,
) -> Result<String, String> {
    let size = size.map(|px| px.to_string());
    engine_icon_data_url(engine_url(
        "/api/ps5/game-icon",
        &[
            ("addr", addr.as_deref()),
            ("path", Some(&path)),
            ("size", size.as_deref()),
        ],
    ))
    .await
}

/// A Collection game's cover, as a `data:` URL. The webview's own `<img>` load of
/// `/api/collection/games/<id>/cover` is refused by the engine's cross-site guard (WebKit sends
/// it with no Origin and no Referer), so the bytes come over the IPC. See
/// [`engine_icon_data_url`].
#[tauri::command]
pub async fn collection_cover_data(game_id: String, size: Option<u32>) -> Result<String, String> {
    let query = size.map(|s| format!("?size={s}")).unwrap_or_default();
    engine_icon_data_url(format!(
        "{}/api/collection/games/{}/cover{query}",
        engine::url(),
        urlencoding(&game_id)
    ))
    .await
}

/// How much disk the engine's artwork cache is using.
#[tauri::command]
pub async fn cache_artwork_stats() -> Result<JsonValue, String> {
    get_json(&format!("{}/api/cache/artwork", engine::url())).await
}

/// Delete every cached cover. Safe at any time — the cache is an
/// optimisation, so the next render reads from the console again.
#[tauri::command]
pub async fn cache_artwork_clear() -> Result<JsonValue, String> {
    let request = http_client().delete(format!("{}/api/cache/artwork", engine::url()));
    let (status, body) = send(request).await?;
    engine_json(status, &body)
}

/// Per-title rows from appinfo.db — the database behind Settings →
/// Storage. Read-only.
///
/// Worth having alongside the app.db view: the two databases can disagree
/// with each other and with what is on disk, and telling those apart is
/// the whole diagnosis when a title lists but will not launch or delete.
#[tauri::command]
pub async fn ps5_appinfo_query(
    addr: Option<String>,
    title_id: String,
    keys: Option<String>,
) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/ps5/appinfo",
        &[
            ("addr", addr.as_deref()),
            ("title_id", Some(&title_id)),
            ("keys", keys.as_deref()),
        ],
    ))
    .await
}

/// Read the PS5's current system clock. Cheap; safe to call once on
/// the Hardware screen render and again right after a sync.
#[tauri::command]
pub async fn ps5_time_get(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/time/get", addr.as_deref())).await
}

/// Set the PS5's system clock to `target_unix_seconds` (UTC). The
/// payload bookends the set with a get-before + get-after so the
/// response can flag the "rc=0 but the clock didn't move" SDK-stub
/// no-op case (response field `stub_no_op: true`). Caller typically
/// passes `Math.floor(Date.now() / 1000)` to sync to PC time.
#[tauri::command]
pub async fn ps5_time_sync(
    addr: Option<String>,
    target_unix_seconds: Option<i64>,
    use_ntp: Option<bool>,
    ntp_server: Option<String>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/time/sync");
    let use_ntp = use_ntp.unwrap_or(false);
    let mut body = serde_json::json!({ "addr": addr, "use_ntp": use_ntp });
    if use_ntp {
        // Only forward a server the user actually chose; absent means
        // "use the engine's default list".
        if let Some(s) = ntp_server {
            body["ntp_server"] = serde_json::Value::from(s);
        }
    } else {
        // Omitted rather than defaulted to 0 — a 0 here would ask the
        // console to set its clock to 1970.
        body["target_unix_seconds"] = serde_json::Value::from(
            target_unix_seconds.ok_or("target_unix_seconds is required unless use_ntp is set")?,
        );
    }
    post_json(&url, &body).await
}

/// "Console Storage" aggregate matching what PS5 Settings shows
/// (added in 2.2.26). Returns total/free/used/reserved across
/// `/user effective + /system_data + /system_ex` plus per-partition
/// breakdown.
#[tauri::command]
pub async fn ps5_hw_storage(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/hw/storage", addr.as_deref())).await
}

/// Drive SMART / temperature sensors. Returns per-drive temp, capacity,
/// ident, and filesystem usage for `/dev/daN` disks, plus fixed-storage
/// summaries (internal SSD + M.2 expansion).
#[tauri::command]
pub async fn ps5_hw_drive_sensors(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/hw/drive-sensors", addr.as_deref())).await
}

/// Write the PS5 fan-turbo threshold. `threshold_c` is clamped on the
/// engine side (returns 400 BAD_REQUEST if out of the safe [45, 85]
/// range; 0 asks for the console's own setting back) before ever reaching the payload, so the UI gets a clear
/// error rather than a silent clamp.
#[tauri::command]
pub async fn ps5_hw_set_fan_threshold(
    addr: Option<String>,
    threshold_c: u8,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/hw/fan-threshold");
    post_json(
        &url,
        &serde_json::json!({ "addr": addr, "threshold_c": threshold_c }),
    )
    .await
}

/// ShadowMountPlus metadata self-healer control. `action` must be one
/// of `"start"`, `"run_now"`, `"set_poll"` — anything else is silently
/// a no-op inside the payload. `interval` is only consulted on
/// `set_poll`; clamped to [5, 600] by the payload. The UI calls this
/// the first time the user clicks "Enable" in the SMP Meta Heal panel
/// (action=start), then occasionally on slider changes (set_poll) or
/// manual triggers (run_now).
#[tauri::command]
pub async fn ps5_smp_meta_control(
    addr: Option<String>,
    action: String,
    interval: Option<i32>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/smp-meta/control");
    let mut body = serde_json::Map::new();
    if let Some(a) = addr {
        body.insert("addr".into(), serde_json::Value::String(a));
    }
    body.insert("action".into(), serde_json::Value::String(action));
    if let Some(v) = interval {
        body.insert("interval".into(), serde_json::Value::Number(v.into()));
    }
    post_json(&url, &serde_json::Value::Object(body)).await
}

/// Snapshot of the SMP-meta worker's stats. Safe to call even before
/// the worker is started — returns `running:false` with zeroed
/// counters. The panel polls this on a slow tick (10–30 s) so the
/// user can see "N icons healed this sweep" land without manually
/// refreshing.
#[tauri::command]
pub async fn ps5_smp_meta_stats(addr: Option<String>) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/smp-meta/stats", addr.as_deref())).await
}

#[tauri::command]
pub async fn transfer_dir_reconcile(req: TransferDirReconcileReq) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/transfer/dir-reconcile");
    let body = serde_json::json!({
        "src_dir": req.src_dir,
        "dest_root": req.dest_root,
        "addr": req.addr,
        "tx_id": req.tx_id,
        "mode": req.mode,
        "excludes": req.excludes,
        "bandwidth_cap_mbps": req.bandwidth_cap_mbps,
    });
    post_json(&url, &body).await
}

/// What a package, image or game folder is: identity, specs, PARAM, images.
/// POST /api/game/inspect.
#[tauri::command]
pub async fn game_inspect(path: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/game/inspect");
    post_json(&url, &serde_json::json!({ "path": path })).await
}

/// One image of an inspected source, as base64. GET /api/game/inspect/image.
#[tauri::command]
pub async fn game_inspect_image(token: String, name: String) -> Result<JsonValue, String> {
    use base64::Engine as _;
    let url = engine_url(
        "/api/game/inspect/image",
        &[("token", Some(&token)), ("name", Some(&name))],
    );
    let resp = http_client()
        .get(url)
        .send()
        .await
        .map_err(|e| request_failed(&e))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(engine_error(status, &body));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("engine response body read failed: {e}"))?;
    Ok(serde_json::json!({
        "base64": base64::engine::general_purpose::STANDARD.encode(&bytes)
    }))
}

/// The Files tab of the package viewer: entries or files of an inspected source.
/// GET /api/game/inspect/files.
#[tauri::command]
pub async fn game_inspect_files(token: String) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/game/inspect/files",
        &[("token", Some(&token))],
    ))
    .await
}

/// What a game source is, before converting it: readiness, size and cost.
/// Remote image metadata reads may exceed the standard 60-second request limit.
/// POST /api/fpkg/inspect.
#[tauri::command]
pub async fn fpkg_inspect(
    source: String,
    output_dir: Option<String>,
    // A PS4 update to look at merged into the game `source`.
    update: Option<String>,
    // The work folder, whose free room the answer reports too.
    work_dir: Option<String>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/inspect");
    post_json_long(
        &url,
        &serde_json::json!({
            "source": source,
            "output_dir": output_dir,
            "update": update,
            "work_dir": work_dir,
        }),
    )
    .await
}

/// Start converting a game source into an installable FPKG. Returns a job id
/// to poll with `job_status`; the finished job carries the package's path.
/// POST /api/fpkg/build.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fpkg_build(
    source: String,
    output_dir: Option<String>,
    content_id: Option<String>,
    name: Option<String>,
    compression: Option<String>,
    firmware: Option<String>,
    // The connected console's firmware: the package's size is checked against what it opens.
    console_firmware: Option<String>,
    language: Option<String>,
    // Read everything back to verify; absent means the fast, sampled check.
    full_verify: Option<bool>,
    // A name already taken in the output folder is numbered instead of refused.
    keep_both: Option<bool>,
    // A PS4 update merged into the PS4 game `source` first: a PS4 package of the merged game.
    update: Option<String>,
    // A game in asset packs is packaged as plain files (#933).
    unpack_packs: Option<bool>,
    // With unpack_packs: the AMPR emulator choice, as an image build takes it.
    add_ampr_emu: Option<bool>,
    ampr_emu_build: Option<String>,
    // With unpack_packs: the AMPR emulator is left out of the package.
    leave_out_ampr_emu: Option<bool>,
    // The backport libraries in the game's fakelib are left out of the package.
    remove_backport: Option<bool>,
    // A PS4 folder or image that says update is the whole game: a game package at its version.
    ps4_whole_game: Option<bool>,
    // The work folder: built and checked there, then placed in the output folder.
    work_dir: Option<String>,
    // What the user chose, when `source` is a copy made for this run (see the engine's
    // `work_dir::fingerprint`).
    origin: Option<String>,
    // Only ask for a build a stopped move left in the work folder: a job moving it, or
    // `{"kept": false}`.
    resume_only: Option<bool>,
    // Languages whose files stay out (#1221); sent only when some were picked.
    leave_out_languages: Option<Vec<String>>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/build");
    post_json_long(
        &url,
        &with_languages(
            serde_json::json!({
                "source": source,
                "output_dir": output_dir,
                "work_dir": work_dir,
                "origin": origin,
                "resume_only": resume_only.unwrap_or(false),
                "content_id": content_id,
                "name": name,
                "compression": compression,
                "firmware": firmware,
                "console_firmware": console_firmware,
                "language": language,
                "full_verify": full_verify.unwrap_or(false),
                "keep_both": keep_both.unwrap_or(false),
                "update": update,
                "unpack_packs": unpack_packs.unwrap_or(false),
                "add_ampr_emu": add_ampr_emu.unwrap_or(true),
                "ampr_emu_build": ampr_emu_build,
                "leave_out_ampr_emu": leave_out_ampr_emu.unwrap_or(false),
                "remove_backport": remove_backport.unwrap_or(false),
                "ps4_whole_game": ps4_whole_game.unwrap_or(false),
            }),
            leave_out_languages,
        ),
    )
    .await
}

/// `body` with `leave_out_languages` when some were picked; as it was otherwise, so a build
/// with none picked sends exactly what it always did (#1221).
fn with_languages(mut body: JsonValue, languages: Option<Vec<String>>) -> JsonValue {
    if let Some(codes) = languages.filter(|c| !c.is_empty()) {
        body["leave_out_languages"] = serde_json::json!(codes);
    }
    body
}

/// The languages a game's file and folder names name, with sizes (#1221).
/// POST /api/fpkg/languages.
#[tauri::command]
pub async fn fpkg_languages(
    source: String,
    archive_password: Option<String>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/languages");
    post_json_long(
        &url,
        &serde_json::json!({ "source": source, "archive_password": archive_password }),
    )
    .await
}

/// Whether the console's loader on :9021 answers. GET /api/ps5/elfldr/health.
#[tauri::command]
pub async fn ps5_elfldr_health(host: String) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/ps5/elfldr/health",
        &[("host", Some(host.trim()))],
    ))
    .await
}

/// Swap the console's stock elfldr for the patched build. POST /api/ps5/elfldr/ensure.
#[tauri::command]
pub async fn ps5_elfldr_ensure(host: String, asked: bool) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/elfldr/ensure");
    post_json(&url, &serde_json::json!({ "host": host, "asked": asked })).await
}

/// Send a payload already on the console to its loader. POST /api/ps5/payload/load-console.
#[tauri::command]
pub async fn ps5_payload_load_console(host: String, path: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/ps5/payload/load-console");
    post_json(&url, &serde_json::json!({ "host": host, "path": path })).await
}

/// Package size and time at each compression level for a game. POST /api/fpkg/estimate.
#[tauri::command]
pub async fn fpkg_estimate(
    source: String,
    output_dir: Option<String>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/estimate");
    post_json_long(
        &url,
        &serde_json::json!({ "source": source, "output_dir": output_dir }),
    )
    .await
}

/// Delete a package the converter built; the engine refuses any other file.
/// POST /api/fpkg/delete.
#[tauri::command]
pub async fn fpkg_delete(path: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/delete");
    post_json(&url, &serde_json::json!({ "path": path })).await
}

/// Check a package that was written in full but never checked, and give it its name, as an
/// engine job. POST /api/fpkg/finish.
#[tauri::command]
pub async fn fpkg_finish(path: String, full_verify: Option<bool>) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/finish");
    post_json(
        &url,
        &serde_json::json!({ "path": path, "full_verify": full_verify.unwrap_or(false) }),
    )
    .await
}

/// Packages in the output folder that were written in full but never checked.
/// GET /api/fpkg/unchecked.
#[tauri::command]
pub async fn fpkg_unchecked(output_dir: Option<String>) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = match output_dir.filter(|d| !d.trim().is_empty()) {
        Some(dir) => format!("{base}/api/fpkg/unchecked?dir={}", urlencoding(&dir)),
        None => format!("{base}/api/fpkg/unchecked"),
    };
    get_json(&url).await
}

/// Rebuild a libSceAmpr game folder's `ampr_emu.index` where it is (this computer or a
/// `ps5://` folder); runs as an engine job. POST /api/fpkg/ampr-index.
#[tauri::command]
pub async fn fpkg_ampr_emu(source: String, build: Option<String>) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/ampr-emu");
    post_json(
        &url,
        &serde_json::json!({ "source": source, "build": build }),
    )
    .await
}

/// A zstd-packed game gets the newest ampr-emu-ng where it stands. POST /api/fpkg/zstd-runtime.
#[tauri::command]
pub async fn fpkg_zstd_runtime(source: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/zstd-runtime");
    post_json(&url, &serde_json::json!({ "source": source })).await
}

/// Whether ShadowMount+ swaps zstd-packed games' runtime for one that won't run them.
/// GET /api/ps5/smp-emulator.
#[tauri::command]
pub async fn ps5_smp_emulator(addr: String) -> Result<JsonValue, String> {
    get_json(&addr_url("/api/ps5/smp-emulator", Some(&addr))).await
}

#[tauri::command]
pub async fn fpkg_ampr_index(source: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/ampr-index");
    post_json(&url, &serde_json::json!({ "source": source })).await
}

/// Unpack a game archive into the output folder; runs as an engine job whose `dest` is the
/// game found inside. With `free_archive` the archive is deleted as it unpacks (asked for
/// and confirmed on the screen, never on by itself). POST /api/fpkg/extract.
#[tauri::command]
pub async fn fpkg_extract(
    source: String,
    output_dir: Option<String>,
    password: Option<String>,
    free_archive: Option<bool>,
    // The work folder: the archive is unpacked there instead of in the output folder.
    work_dir: Option<String>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/extract");
    post_json(
        &url,
        &serde_json::json!({
            "source": source,
            "output_dir": output_dir,
            "work_dir": work_dir,
            "password": password,
            "free_archive": free_archive.unwrap_or(false),
        }),
    )
    .await
}

/// Whether an archive can be unpacked with its own space given back, and how; changes
/// nothing. POST /api/fpkg/extract/free-check.
#[tauri::command]
pub async fn fpkg_extract_free_check(
    source: String,
    output_dir: Option<String>,
    password: Option<String>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/extract/free-check");
    post_json(
        &url,
        &serde_json::json!({
            "source": source,
            "output_dir": output_dir,
            "password": password,
        }),
    )
    .await
}

/// Remove an archive's unpack folder; with `kept`, the folder an unpack that freed its archive
/// kept. POST /api/fpkg/extract/cleanup.
#[tauri::command]
pub async fn fpkg_extract_cleanup(path: String, kept: Option<bool>) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/fpkg/extract/cleanup");
    post_json(
        &url,
        &serde_json::json!({ "path": path, "kept": kept.unwrap_or(false) }),
    )
    .await
}

/// Workshop jobs the engine is running now, whoever started them.
#[tauri::command]
pub async fn workshop_jobs() -> Result<JsonValue, String> {
    let base = engine::url();
    get_json(&format!("{base}/api/workshop/jobs")).await
}

/// Write a game folder as one `.exfat` image for ShadowMountPlus; runs as an engine job.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn exfat_build(
    source: String,
    output_dir: Option<String>,
    format: Option<String>,
    compress: Option<bool>,
    // AMPR LZ4 asset packs, passed through as the engine takes them ({level, profile_toml}).
    ampr_lz4: Option<JsonValue>,
    // The read-back check's chunk in KiB; the engine's default when absent.
    verify_chunk_kib: Option<u32>,
    full_verify: Option<bool>,
    // What to call the image instead of the source's name (a game unpacked from an archive).
    name: Option<String>,
    // How hard a .ffpfsc is compressed: fast, balanced or smallest; the engine's default when absent.
    ffpfsc_level: Option<String>,
    // An edited copy of the image `source`: [{op: "delete"|"put"|"rename"|"mkdir", path?, from?, to?}], passed through.
    edits: Option<JsonValue>,
    // A name already taken in the output folder is numbered instead of refused.
    keep_both: Option<bool>,
    // An edited copy whose one change is a regenerated ampr_emu.index (#621).
    rebuild_ampr_index: Option<bool>,
    // Add ampr_emu to a libSceAmpr game with no emulator; the engine's default (on) when absent.
    add_ampr_emu: Option<bool>,
    // zstd asset packs: {level}. A plain image, not with ampr_lz4.
    ampr_zstd: Option<JsonValue>,
    // Which emulator add_ampr_emu adds: ampr_emu, the default, or ampr-emu-ng.
    ampr_emu_build: Option<String>,
    // Straight to a PS5: {kind: "console", addr, dir}, passed through; the output folder when absent.
    destination: Option<JsonValue>,
    // A PS4 update merged into the PS4 game `source`.
    update: Option<String>,
    // Leave the backport libraries in the game's fakelib out of the image.
    remove_backport: Option<bool>,
    // Move `source` to the Trash once the image is read back in full and in place.
    delete_source: Option<bool>,
    // A game in asset packs is written as plain files again.
    unpack_packs: Option<bool>,
    // With edits: change the image itself instead of writing an edited copy.
    in_place: Option<bool>,
    // The password of a .rar source read in place; passed through, never logged.
    archive_password: Option<String>,
    // The work folder: built and checked there, then placed in the output folder.
    work_dir: Option<String>,
    // What the user chose, when `source` is a copy made for this run (see the engine's
    // `work_dir::fingerprint`).
    origin: Option<String>,
    // Only ask for a build a stopped move left in the work folder: a job moving it, or
    // `{"kept": false}`.
    resume_only: Option<bool>,
    // Languages whose files stay out (#1221); sent only when some were picked.
    leave_out_languages: Option<Vec<String>>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/exfat/build");
    post_json(
        &url,
        &with_languages(
            serde_json::json!({
                "source": source,
                "output_dir": output_dir,
                "work_dir": work_dir,
                "origin": origin,
                "resume_only": resume_only.unwrap_or(false),
                "format": format,
                "compress": compress.unwrap_or(false),
                "ampr_lz4": ampr_lz4,
                "verify_chunk_kib": verify_chunk_kib,
                "full_verify": full_verify.unwrap_or(false),
                "name": name,
                "ffpfsc_level": ffpfsc_level,
                "edits": edits.unwrap_or_else(|| serde_json::json!([])),
                "keep_both": keep_both.unwrap_or(false),
                "rebuild_ampr_index": rebuild_ampr_index.unwrap_or(false),
                "add_ampr_emu": add_ampr_emu.unwrap_or(true),
                "ampr_zstd": ampr_zstd,
                "ampr_emu_build": ampr_emu_build,
                "destination": destination,
                "update": update,
                "remove_backport": remove_backport.unwrap_or(false),
                "delete_source": delete_source.unwrap_or(false),
                "unpack_packs": unpack_packs.unwrap_or(false),
                "in_place": in_place.unwrap_or(false),
                "archive_password": archive_password,
            }),
            leave_out_languages,
        ),
    )
    .await
}

/// Unpack a game image or a debug-key package into a plain folder; runs as an engine job.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn folder_build(
    source: String,
    output_dir: Option<String>,
    name: Option<String>,
    full_verify: Option<bool>,
    // Only this file or folder of the image (the image browser's Save).
    entry: Option<String>,
    // A name already taken in the output folder is numbered instead of refused.
    keep_both: Option<bool>,
    // zstd asset packs: {level, runtime}. The source may then also be a game folder.
    ampr_zstd: Option<JsonValue>,
    // AMPR LZ4 asset packs: {level, profile_toml, install_runtime}. Not with ampr_zstd.
    ampr_lz4: Option<JsonValue>,
    // A PS4 update merged into the PS4 game `source` (which may then also be a folder).
    update: Option<String>,
    // Where the folder goes: {"kind":"local"} (the default) or {"kind":"server",...}.
    destination: Option<JsonValue>,
    // Leave the backport libraries in the game's fakelib out of the folder.
    remove_backport: Option<bool>,
    // Move `source` to the Trash once the folder is read back in full and in place.
    delete_source: Option<bool>,
    // A game in asset packs is written as plain files again; the source may then be a folder.
    unpack_packs: Option<bool>,
    // With unpack_packs: the AMPR emulator choice, as an image build takes it.
    add_ampr_emu: Option<bool>,
    ampr_emu_build: Option<String>,
    // The password of a .rar source read in place; passed through, never logged.
    archive_password: Option<String>,
    // The work folder: built and checked there, then placed in the output folder.
    work_dir: Option<String>,
    // What the user chose, when `source` is a copy made for this run (see the engine's
    // `work_dir::fingerprint`).
    origin: Option<String>,
    // Only ask for a build a stopped move left in the work folder: a job moving it, or
    // `{"kept": false}`.
    resume_only: Option<bool>,
    // Languages whose files stay out (#1221); sent only when some were picked.
    leave_out_languages: Option<Vec<String>>,
) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/folder/build");
    post_json(
        &url,
        &with_languages(
            serde_json::json!({
                "source": source,
                "output_dir": output_dir,
                "work_dir": work_dir,
                "origin": origin,
                "resume_only": resume_only.unwrap_or(false),
                "name": name,
                "full_verify": full_verify.unwrap_or(false),
                "entry": entry,
                "keep_both": keep_both.unwrap_or(false),
                "ampr_zstd": ampr_zstd,
                "ampr_lz4": ampr_lz4,
                "update": update,
                "destination": destination,
                "remove_backport": remove_backport.unwrap_or(false),
                "delete_source": delete_source.unwrap_or(false),
                "unpack_packs": unpack_packs.unwrap_or(false),
                "add_ampr_emu": add_ampr_emu.unwrap_or(true),
                "ampr_emu_build": ampr_emu_build,
                "archive_password": archive_password,
            }),
            leave_out_languages,
        ),
    )
    .await
}

#[tauri::command]
pub async fn job_status(job_id: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/jobs/{}", urlencoding(&job_id));
    get_json(&url).await
}

/// Truly stop a running transfer job: POST /api/jobs/{id}/cancel flips the
/// engine's cancel flag so the transfer aborts at its next shard boundary
/// (partial tx left resumable). Idempotent — a finished/unknown job is a no-op.
#[tauri::command]
pub async fn job_cancel(job_id: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/jobs/{}/cancel", urlencoding(&job_id));
    post_json(&url, &serde_json::json!({})).await
}

/// Hold a running Workshop job (a conversion or an archive extraction) where it is:
/// POST /api/jobs/{id}/pause. Its workers stop at their next chunk until resumed (#631).
#[tauri::command]
pub async fn job_pause(job_id: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/jobs/{}/pause", urlencoding(&job_id));
    post_json(&url, &serde_json::json!({})).await
}

/// Let a paused Workshop job go on: POST /api/jobs/{id}/resume.
#[tauri::command]
pub async fn job_resume(job_id: String) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/jobs/{}/resume", urlencoding(&job_id));
    post_json(&url, &serde_json::json!({})).await
}

/// "Use less of this computer" (#632), the engine's own setting: GET /api/workshop/settings.
#[tauri::command]
pub async fn workshop_settings_get() -> Result<JsonValue, String> {
    let base = engine::url();
    get_json(&format!("{base}/api/workshop/settings")).await
}

/// Turn "use less of this computer" on or off: POST /api/workshop/settings.
#[tauri::command]
pub async fn workshop_settings_set(gentle: bool) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/workshop/settings");
    post_json(&url, &serde_json::json!({ "gentle": gentle })).await
}

/// Pull recent engine log lines from the sidecar's in-memory ring so the
/// renderer can mirror them into its Log tab. `since` is the highest
/// `seq` the caller has already seen; pass `0` on first call. Response
/// shape: `{ entries: [...], next_seq: N }`.
#[tauri::command]
pub async fn engine_logs_tail(since: u64) -> Result<JsonValue, String> {
    let base = engine::url();
    let url = format!("{base}/api/engine-logs?since={since}");
    get_json(&url).await
}

// ── PKG install ─────────────────────────────────────────────────────────────

/// Parse a `.pkg` header (content_id, PARAM.SFO title, category,
/// ICON0.PNG, warnings) and auto-detect sibling split parts
/// (`<root>.0`, `<root>.1`, ...) in the same directory, returning the
/// assembled total size + per-part list.
#[tauri::command]
pub async fn pkg_metadata_split(path: String) -> Result<JsonValue, String> {
    let url = format!("{}/api/pkg/parse-split", engine::url());
    post_json(&url, &serde_json::json!({ "path": path })).await
}

/// Pre-flight folder diff: walks local + remote, returns the
/// "what would actually change" stats without uploading. UI uses
/// this to show "X new, Y replaced" before the user commits to a
/// multi-GB transfer.
#[tauri::command]
pub async fn transfer_dir_diff_preview(
    src_dir: String,
    dest_root: String,
    addr: String,
    excludes: Vec<String>,
) -> Result<JsonValue, String> {
    let url = format!("{}/api/transfer/dir-diff-preview", engine::url());
    // The long client: the engine walks both sides before it answers, and on a NAS that takes
    // minutes. An upload that wants the same source or console makes it stop early.
    post_json_long(
        &url,
        &serde_json::json!({
            "src_dir": src_dir,
            "dest_root": dest_root,
            "addr": addr,
            "excludes": excludes,
        }),
    )
    .await
}

/// Inspect a local UFS2 image file (`.ffpkg`, `.ufs`) without
/// uploading. Returns superblock info, root directory contents, and
/// PARAM.SFO metadata when sce_sys/param.sfo exists. Read-only —
/// safe to run on any file the user picks.
#[tauri::command]
pub async fn ffpkg_inspect(path: String) -> Result<JsonValue, String> {
    let url = format!("{}/api/ffpkg/inspect", engine::url());
    post_json(&url, &serde_json::json!({ "path": path })).await
}

/// Extract a file or subtree from a local `.ffpkg` to a local dir.
/// `inner_path` is slash-separated and refers to the path inside the
/// image (empty string = whole image root). Read-only on the image.
#[tauri::command]
pub async fn ffpkg_extract(
    ffpkg_path: String,
    inner_path: String,
    dest_dir: String,
) -> Result<JsonValue, String> {
    let url = format!("{}/api/ffpkg/extract", engine::url());
    post_json(
        &url,
        &serde_json::json!({
            "ffpkg_path": ffpkg_path,
            "inner_path": inner_path,
            "dest_dir": dest_dir,
        }),
    )
    .await
}

/// Category-aware inventory of installed package artifacts for one title.
/// Returns base app.pkg, patch.pkg, and DLC package files with sampled
/// fingerprints so the UI can identify the exact staged variant.
#[tauri::command]
pub async fn pkg_installed_inventory(addr: String, title_id: String) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/pkg/installed",
        &[("addr", Some(&addr)), ("title_id", Some(&title_id))],
    ))
    .await
}

/// Ask the engine what the console already has for this package, using the
/// same artifact matching its completion check uses. Answers "already
/// installed" for a PS5 debug package, whose console artifact is the inner
/// image — a comparison the client cannot make from fingerprints alone.
#[tauri::command]
pub async fn pkg_install_preflight(
    addr: String,
    content_id: String,
    package_type: Option<String>,
    expected_size: Option<u64>,
    package_fingerprint: Option<String>,
) -> Result<JsonValue, String> {
    // The engine reads a value left out as empty or 0.
    let expected_size = expected_size.map(|n| n.to_string());
    get_json(&engine_url(
        "/api/pkg/install/preflight",
        &[
            ("addr", Some(&addr)),
            ("content_id", Some(&content_id)),
            ("package_type", package_type.as_deref()),
            ("expected_size", expected_size.as_deref()),
            ("package_fingerprint", package_fingerprint.as_deref()),
        ],
    ))
    .await
}

// A link download is started over the engine's HTTP API directly (lib/linkDownload.ts): this
// path keeps only the error text, and its two refusals carry the id and the sizes the caller needs.

/// Progress of a link download: bytes written, whether it finished, and the
/// error if it did not.
#[tauri::command]
pub async fn pkg_remote_download_status(id: String) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/pkg/remote/download/status",
        &[("id", Some(&id))],
    ))
    .await
}

/// Stop a link download and delete the partial file.
#[tauri::command]
pub async fn pkg_remote_download_cancel(id: String) -> Result<JsonValue, String> {
    let endpoint = format!("{}/api/pkg/remote/download/cancel", engine::url());
    post_json(&endpoint, &serde_json::json!({ "id": id })).await
}

/// Identify the package behind an HTTP(S) link without downloading it, so the
/// UI can show what it is (and reject a share page) before the user commits to
/// a multi-hour install. Reads only a few byte ranges from the origin.
#[tauri::command]
pub async fn pkg_remote_probe(
    url: String,
    insecure_tls: Option<bool>,
) -> Result<JsonValue, String> {
    let endpoint = format!("{}/api/pkg/remote/probe", engine::url());
    post_json(
        &endpoint,
        &serde_json::json!({ "url": url, "insecure_tls": insecure_tls.unwrap_or(false) }),
    )
    .await
}
/// What an HTTP(S) link actually serves (R4, #368): a package, some other real file, or
/// something that is not a download. Decided by the engine from the redirected response.
/// Proxies `/api/link/probe`.
#[tauri::command]
pub async fn link_probe(url: String, insecure_tls: Option<bool>) -> Result<JsonValue, String> {
    let endpoint = format!("{}/api/link/probe", engine::url());
    post_json(
        &endpoint,
        &serde_json::json!({ "url": url, "insecure_tls": insecure_tls.unwrap_or(false) }),
    )
    .await
}

/// Download a link's file to a console folder over AVA1 (R4, #368). `req` is the engine's
/// `/api/link/download` body (url, dest_dir, addr, file_name, insecure_tls, ...).
#[tauri::command]
pub async fn link_download(req: JsonValue) -> Result<JsonValue, String> {
    let endpoint = format!("{}/api/link/download", engine::url());
    post_json_long(&endpoint, &req).await
}

/// The `.pkg` entries of a RAR, from its headers (R6, #370). Proxies `/api/rar/packages`.
#[tauri::command]
pub async fn rar_packages(req: RarInspectReq) -> Result<JsonValue, String> {
    let endpoint = format!("{}/api/rar/packages", engine::url());
    let body = serde_json::json!({ "archive_path": req.archive_path, "password": req.password });
    post_json_long(&endpoint, &body).await
}

/// Identify a package already on the console (R6, #370). Proxies `/api/pkg/console-probe`.
#[tauri::command]
pub async fn pkg_console_probe(
    host: String,
    path: String,
    parts: Option<bool>,
) -> Result<JsonValue, String> {
    let endpoint = format!("{}/api/pkg/console-probe", engine::url());
    post_json_long(
        &endpoint,
        &serde_json::json!({ "host": host, "path": path, "parts": parts.unwrap_or(false) }),
    )
    .await
}

/// Unified install (spec 2): start an install through the one engine
/// endpoint. `req` is the full InstallRequest object (ps5_addr, source,
/// content_id, title_id, package_app_ver, category, options).
#[tauri::command]
pub async fn pkg_install(req: JsonValue) -> Result<JsonValue, String> {
    let url = format!("{}/api/pkg/install", engine::url());
    post_json_long(&url, &req).await
}

/// Stop a running install (the user cancelled it here or on the PS5).
#[tauri::command]
pub async fn pkg_install_stop(job: String) -> Result<JsonValue, String> {
    let url = format!("{}/api/pkg/install/stop", engine::url());
    post_json(&url, &serde_json::json!({ "job": job })).await
}

/// Poll a unified install job by id. Cheap; called every 1-2s.
#[tauri::command]
pub async fn pkg_install_status_v2(job: String) -> Result<JsonValue, String> {
    get_json(&engine_url(
        "/api/pkg/install/status",
        &[("job", Some(&job))],
    ))
    .await
}

/// Windows: open Settings at the network page of the adapter that faces the console, so the
/// person can make that network Private (F2.1). Proxies `/api/host-net/open-settings`; the engine
/// is the process that runs on the computer the console talks to.
#[tauri::command]
pub async fn host_net_open_settings(adapter: String) -> Result<JsonValue, String> {
    let url = format!("{}/api/host-net/open-settings", engine::url());
    post_json(&url, &serde_json::json!({ "adapter": adapter })).await
}

/// Windows: allow ps5upload inbound on one network profile through an elevated `netsh` (Windows
/// asks for consent). `confirm` must be true: the UI sets it only after the person said yes, and
/// the engine refuses the request otherwise. Proxies `/api/host-net/allow-firewall`.
#[tauri::command]
pub async fn host_net_allow_firewall(profile: String, confirm: bool) -> Result<JsonValue, String> {
    let url = format!("{}/api/host-net/allow-firewall", engine::url());
    // the consent prompt waits for a person: use the long-timeout poster
    post_json_long(
        &url,
        &serde_json::json!({ "profile": profile, "confirm": confirm }),
    )
    .await
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/// `{engine}{path}?k=v&…` with each value encoded and a pair without a value left out, an empty
/// one included. An empty `addr` so reads as no `addr` on every route; sent as `addr=`, the engine
/// took it for a console with no name instead of its default one.
fn engine_url(path: &str, query: &[(&str, Option<&str>)]) -> String {
    format!("{}{path}{}", engine::url(), query_string(query))
}

fn query_string(query: &[(&str, Option<&str>)]) -> String {
    let mut out = String::new();
    let mut separator = '?';
    for (key, value) in query {
        if let Some(value) = value.filter(|v| !v.is_empty()) {
            out.push(separator);
            out.push_str(key);
            out.push('=');
            out.push_str(&urlencoding(value));
            separator = '&';
        }
    }
    out
}

/// Tiny URL-encode that handles the characters we feed into query strings
/// (slashes, colons, spaces). We don't take a dep on the `urlencoding`
/// crate — a 15-char allow-set is plenty.
pub(crate) fn urlencoding(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_.~".contains(c) {
                c.to_string()
            } else {
                let mut buf = [0u8; 4];
                c.encode_utf8(&mut buf)
                    .as_bytes()
                    .iter()
                    .map(|b| format!("%{b:02X}"))
                    .collect::<String>()
            }
        })
        .collect()
}

#[cfg(test)]
mod request_shape_tests {
    use super::{engine_error, engine_json, query_string, urlencoding};
    use reqwest::StatusCode;

    #[test]
    fn a_query_encodes_its_values_and_leaves_out_what_has_none() {
        assert_eq!(query_string(&[]), "");
        assert_eq!(query_string(&[("addr", None)]), "");
        // F33: `addr=` reached the engine as a console with no name.
        assert_eq!(query_string(&[("addr", Some(""))]), "");
        assert_eq!(
            query_string(&[("addr", Some("")), ("path", Some("/a b/c&d"))]),
            "?path=%2Fa%20b%2Fc%26d"
        );
        assert_eq!(
            query_string(&[("addr", Some("192.168.1.5:9021")), ("uid", Some("7"))]),
            "?addr=192.168.1.5%3A9021&uid=7"
        );
    }

    #[test]
    fn a_job_id_cannot_change_the_path_it_goes_in() {
        assert_eq!(urlencoding("../x?y"), "..%2Fx%3Fy");
    }

    #[test]
    fn every_verb_reports_the_engines_message_the_same_way() {
        // F17: a GET showed the raw JSON body where the POST of the same failure showed text.
        let status = StatusCode::BAD_GATEWAY;
        assert_eq!(
            engine_error(status, r#"{"error":"payload rejected FS_LIST"}"#),
            "engine HTTP 502 Bad Gateway: payload rejected FS_LIST"
        );
        assert_eq!(
            engine_error(status, "plain text"),
            "engine HTTP 502 Bad Gateway: plain text"
        );
        assert_eq!(
            engine_error(StatusCode::NOT_FOUND, ""),
            "engine HTTP 404 Not Found: (empty body)"
        );
        // JSON without an `error` string: the body as it came, so nothing is lost.
        assert_eq!(
            engine_error(status, r#"{"state":"x"}"#),
            r#"engine HTTP 502 Bad Gateway: {"state":"x"}"#
        );
    }

    #[test]
    fn a_success_must_be_json() {
        assert_eq!(
            engine_json(StatusCode::OK, r#"{"ok":true}"#).unwrap(),
            serde_json::json!({ "ok": true })
        );
        assert!(engine_json(StatusCode::OK, "not json")
            .unwrap_err()
            .contains("invalid JSON"));
        assert!(engine_json(StatusCode::BAD_GATEWAY, r#"{"error":"x"}"#)
            .unwrap_err()
            .ends_with(": x"));
    }
}

#[cfg(test)]
mod profile_activate_req_tests {
    use super::ProfileActivateReq;

    /// The client sends the account id as a string: a 64-bit id does not fit
    /// a JavaScript number. A `u64` field rejected every such request.
    #[test]
    fn accepts_a_hex_string_id_and_passes_it_through() {
        let req: ProfileActivateReq = serde_json::from_value(serde_json::json!({
            "addr": null, "slot": 1, "id": "0x1122334455667788"
        }))
        .expect("string id must deserialize");
        assert_eq!(req.id, Some(serde_json::json!("0x1122334455667788")));
    }

    #[test]
    fn accepts_a_number_or_no_id() {
        let n: ProfileActivateReq =
            serde_json::from_value(serde_json::json!({ "slot": 0, "id": 42 })).unwrap();
        assert_eq!(n.id, Some(serde_json::json!(42)));
        let none: ProfileActivateReq =
            serde_json::from_value(serde_json::json!({ "slot": 0, "id": null })).unwrap();
        assert_eq!(none.id, None);
    }
}
