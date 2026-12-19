//! TorBox as a source of links for the console: sign in with a device code, list what the
//! account holds, and turn one file into a direct link. The app hands that link to the console,
//! which fetches the file itself, so this computer only ever talks to TorBox.
//!
//! The key is kept sealed in `<data>/torbox.json`, with the engine's key file (the one that seals
//! saved connection passwords). It is sent only to TorBox, as a Bearer header: never in a URL,
//! a log line or an answer from this API.
//!
//! Routes:
//! - `GET  /api/torbox/status`: `{signed_in}`.
//! - `POST /api/torbox/signin/start`: `{user_code, verify_url, expires_in, interval}`. The device
//!   code stays in this engine.
//! - `POST /api/torbox/signin/poll`: `{status}` with `pending`, `slow_down`, `expired`, `denied`
//!   or `signed_in`. Poll every `interval` seconds, more slowly after `slow_down`.
//! - `POST /api/torbox/signout`: forgets the key.
//! - `GET  /api/torbox/library?kind=torrents|webdl|usenet&offset=N`: `{items: [...]}`.
//! - `POST /api/torbox/link {kind, item_id, file_id}`: `{url}`, a direct link for the file.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::json_err;
use crate::remote::store::{load_or_create_key, open_sealed, replace_private, seal};

const DEFAULT_API: &str = "https://api.torbox.app/v1/api";
const APP_NAME: &str = "ps5upload";
const SAVED_FILE: &str = "torbox.json";
const KEY_FILE: &str = "connections.key";
const TIMEOUT: Duration = Duration::from_secs(30);
const PAGE_SIZE: u32 = 100;
const MAX_BODY: u64 = 8 * 1024 * 1024;
const SIGN_IN_PAGE: &str = "https://tor.box/link";

/// The device code of the sign-in under way. It stays here, never in an answer.
static PENDING: Mutex<Option<String>> = Mutex::new(None);

/// A failed call: the status to answer with, and a sentence for the user.
#[derive(Debug, PartialEq)]
struct Failed {
    status: StatusCode,
    message: String,
}

fn failed(status: StatusCode, message: impl Into<String>) -> Failed {
    Failed {
        status,
        message: message.into(),
    }
}

fn fail(f: Failed) -> Response {
    json_err(f.status, f.message).into_response()
}

fn signed_out() -> Failed {
    failed(StatusCode::UNAUTHORIZED, "Sign in to TorBox first.")
}

/// The API root. `PS5UPLOAD_TORBOX_API` points the tests at a local stand-in.
fn api_base() -> String {
    std::env::var("PS5UPLOAD_TORBOX_API")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_API.to_string())
}

/// The list kinds TorBox keeps, with the name its download link takes for an item.
fn valid_kind(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "torrents" => Some(("torrents", "torrent_id")),
        "webdl" => Some(("webdl", "web_id")),
        "usenet" => Some(("usenet", "usenet_id")),
        _ => None,
    }
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into()
}

/// A TorBox answer: its status and its JSON body (`Null` when the body is not JSON).
struct Answer {
    status: u16,
    body: Value,
}

fn send(result: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Answer, Failed> {
    let mut r = result.map_err(|_| {
        failed(
            StatusCode::BAD_GATEWAY,
            "could not reach TorBox (check this computer's internet connection)",
        )
    })?;
    let status = r.status().as_u16();
    let text = r
        .body_mut()
        .with_config()
        .limit(MAX_BODY)
        .read_to_string()
        .unwrap_or_default();
    Ok(Answer {
        status,
        body: serde_json::from_str(&text).unwrap_or(Value::Null),
    })
}

fn call_get(base: &str, path: &str, key: Option<&str>) -> Result<Answer, Failed> {
    let mut req = agent().get(&format!("{base}/{path}"));
    if let Some(key) = key {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    send(req.call())
}

fn post_json(base: &str, path: &str, body: &Value) -> Result<Answer, Failed> {
    send(
        agent()
            .post(&format!("{base}/{path}"))
            .header("content-type", "application/json")
            .send(body.to_string()),
    )
}

/// The `data` of a successful answer.
fn data_of(a: &Answer) -> Result<&Value, Failed> {
    if a.status == 200 && a.body.get("success") == Some(&Value::Bool(true)) {
        if let Some(data) = a.body.get("data") {
            return Ok(data);
        }
    }
    Err(api_failure(a))
}

/// What a TorBox refusal means for the app.
fn api_failure(a: &Answer) -> Failed {
    let detail = ["detail", "error"].iter().find_map(|f| {
        a.body
            .get(*f)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    });
    match a.status {
        401 | 403 => failed(
            StatusCode::UNAUTHORIZED,
            "TorBox rejected the saved key. Sign in to TorBox again.",
        ),
        404 => failed(StatusCode::NOT_FOUND, "TorBox has no such item."),
        429 => failed(
            StatusCode::TOO_MANY_REQUESTS,
            "TorBox is busy: try again in a minute.",
        ),
        status => failed(
            StatusCode::BAD_GATEWAY,
            match detail {
                Some(detail) => format!("TorBox answered HTTP {status}: {detail}"),
                None => format!("TorBox answered HTTP {status}."),
            },
        ),
    }
}

// ---------- signing in ----------

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct DeviceCode {
    user_code: String,
    verify_url: String,
    expires_in: u64,
    interval: u64,
}

/// The sign-in page the user opens: TorBox's own, or the default one when TorBox names another.
fn trusted_verify_url(candidate: &str) -> String {
    let trusted = [
        "https://torbox.app/",
        "https://www.torbox.app/",
        "https://tor.box/",
    ];
    if trusted.iter().any(|p| candidate.starts_with(p)) {
        candidate.to_string()
    } else {
        SIGN_IN_PAGE.to_string()
    }
}

/// Starts a device-code sign-in: the device code (kept here) and what the user sees.
fn start_signin(base: &str) -> Result<(String, DeviceCode), Failed> {
    let a = call_get(
        base,
        &format!("user/auth/device/start?app={APP_NAME}"),
        None,
    )?;
    let d = data_of(&a)?;
    let text = |f: &str| d.get(f).and_then(Value::as_str).unwrap_or("").to_string();
    let (device_code, user_code) = (text("device_code"), text("code"));
    if device_code.is_empty() || user_code.is_empty() {
        return Err(failed(
            StatusCode::BAD_GATEWAY,
            "TorBox could not start the sign-in: try again",
        ));
    }
    let complete = text("verification_url_complete");
    let page = if complete.is_empty() {
        text("verification_url")
    } else {
        complete
    };
    Ok((
        device_code,
        DeviceCode {
            user_code,
            verify_url: trusted_verify_url(&page),
            expires_in: d.get("expires_in").and_then(Value::as_u64).unwrap_or(600),
            interval: d.get("interval").and_then(Value::as_u64).unwrap_or(5),
        },
    ))
}

#[derive(Debug, PartialEq)]
enum Poll {
    Pending,
    SlowDown,
    Expired,
    Denied,
    Approved(String),
}

/// The key in an approved sign-in's `data`: a string, or an object with the key in one field.
fn key_from(data: &Value) -> Option<String> {
    let key = match data {
        Value::String(s) => Some(s.as_str()),
        Value::Object(_) => ["access_token", "token", "api_key", "apikey", "key"]
            .iter()
            .find_map(|f| data.get(*f).and_then(Value::as_str)),
        _ => None,
    }?;
    let key = key.trim();
    (!key.is_empty()).then(|| key.to_string())
}

fn poll_signin(base: &str, device_code: &str) -> Result<Poll, Failed> {
    let a = post_json(
        base,
        "user/auth/device/token",
        &json!({ "device_code": device_code }),
    )?;
    let error = a
        .body
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if a.status == 200 && a.body.get("success") == Some(&Value::Bool(true)) && error.is_empty() {
        let key = a.body.get("data").and_then(key_from).ok_or_else(|| {
            failed(
                StatusCode::BAD_GATEWAY,
                "TorBox approved the sign-in, but its answer holds no key",
            )
        })?;
        return Ok(Poll::Approved(key));
    }
    if a.status == 429 {
        return Ok(Poll::SlowDown);
    }
    if a.status >= 500 {
        return Err(failed(StatusCode::BAD_GATEWAY, "TorBox is busy: try again"));
    }
    match error.as_str() {
        "device_code_not_used" => Ok(Poll::Pending),
        "access_denied" => Ok(Poll::Denied),
        "device_code_used" => Err(failed(
            StatusCode::BAD_GATEWAY,
            "this code was already used: start the sign-in again",
        )),
        _ if a.status == 404 || error == "item_not_found" => Ok(Poll::Expired),
        _ => Err(failed(
            StatusCode::BAD_GATEWAY,
            "TorBox stopped the sign-in: try again",
        )),
    }
}

// ---------- the library and links ----------

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct Item {
    id: i64,
    name: String,
    size: i64,
    /// The download is complete: only a finished item has links.
    finished: bool,
    files: Vec<FileOut>,
}

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct FileOut {
    id: i64,
    name: String,
    size: i64,
}

fn text_of(v: &Value, field: &str) -> String {
    v.get(field)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// A file's name as the list shows it: TorBox's short name, else the last part of its path.
fn file_from(v: &Value) -> Option<FileOut> {
    let short = text_of(v, "short_name");
    let name = if short.is_empty() {
        text_of(v, "name")
            .rsplit('/')
            .next()
            .unwrap_or("")
            .to_string()
    } else {
        short
    };
    Some(FileOut {
        id: v.get("id")?.as_i64()?,
        name,
        size: v.get("size").and_then(Value::as_i64).unwrap_or(0),
    })
}

fn item_from(v: &Value) -> Option<Item> {
    Some(Item {
        id: v.get("id")?.as_i64()?,
        name: text_of(v, "name"),
        size: v.get("size").and_then(Value::as_i64).unwrap_or(0),
        finished: v.get("download_finished") == Some(&Value::Bool(true)),
        files: v
            .get("files")
            .and_then(Value::as_array)
            .map(|files| files.iter().filter_map(file_from).collect())
            .unwrap_or_default(),
    })
}

fn list(base: &str, key: &str, kind: &str, offset: u32) -> Result<Vec<Item>, Failed> {
    let a = call_get(
        base,
        &format!("{kind}/mylist?limit={PAGE_SIZE}&offset={offset}"),
        Some(key),
    )?;
    let items = data_of(&a)?.as_array().ok_or_else(|| {
        failed(
            StatusCode::BAD_GATEWAY,
            "TorBox sent a library that is not a list",
        )
    })?;
    Ok(items.iter().filter_map(item_from).collect())
}

/// A direct link for one file of an item. The key goes in the header only.
fn request_link(
    base: &str,
    key: &str,
    kind: &str,
    item_id: i64,
    file_id: i64,
) -> Result<String, Failed> {
    let (kind, id_name) =
        valid_kind(kind).ok_or_else(|| failed(StatusCode::BAD_REQUEST, "unknown kind"))?;
    let a = call_get(
        base,
        &format!(
            "{kind}/requestdl?{id_name}={item_id}&file_id={file_id}&redirect=false&zip_link=false"
        ),
        Some(key),
    )?;
    data_of(&a)?
        .as_str()
        .filter(|url| crate::valid_link_url(url))
        .map(str::to_string)
        .ok_or_else(|| {
            failed(
                StatusCode::BAD_GATEWAY,
                "TorBox did not give a link for that file.",
            )
        })
}

// ---------- the saved key ----------

#[derive(Serialize, Deserialize)]
struct Saved {
    /// The key, sealed by the engine's key file.
    sealed: String,
}

fn data_dir() -> Result<PathBuf, Failed> {
    ps5upload_core::state_dir::state_dir().ok_or_else(|| {
        failed(
            StatusCode::INTERNAL_SERVER_ERROR,
            "no folder to keep the TorBox sign-in in; set PS5UPLOAD_DATA_DIR",
        )
    })
}

/// The saved key, or `None` when there is none or it does not open with this engine's key.
fn saved_key(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join(SAVED_FILE)).ok()?;
    let saved: Saved = serde_json::from_str(&text).ok()?;
    let key = load_or_create_key(&dir.join(KEY_FILE)).ok()?;
    String::from_utf8(open_sealed(&key, &saved.sealed)?).ok()
}

fn save_key(dir: &Path, key: &str) -> anyhow::Result<()> {
    std::fs::create_dir_all(dir)?;
    let sealed = seal(&load_or_create_key(&dir.join(KEY_FILE))?, key.as_bytes())?;
    replace_private(
        &dir.join(SAVED_FILE),
        &serde_json::to_vec(&Saved { sealed })?,
    )
}

fn forget_key(dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(dir.join(SAVED_FILE)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

fn set_pending(device_code: Option<String>) {
    *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = device_code;
}

// ---------- routes ----------

/// Runs a blocking TorBox call (the HTTP client blocks) off the async runtime.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, Failed> + Send + 'static,
) -> Result<T, Failed> {
    tokio::task::spawn_blocking(f).await.unwrap_or_else(|e| {
        Err(failed(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("TorBox task failed: {e}"),
        ))
    })
}

async fn status_handler() -> Response {
    let signed_in = data_dir()
        .map(|dir| saved_key(&dir).is_some())
        .unwrap_or(false);
    Json(json!({ "signed_in": signed_in })).into_response()
}

async fn signin_start_handler() -> Response {
    match blocking(|| start_signin(&api_base())).await {
        Ok((device_code, code)) => {
            set_pending(Some(device_code));
            Json(code).into_response()
        }
        Err(f) => fail(f),
    }
}

async fn signin_poll_handler() -> Response {
    let pending = PENDING.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let Some(device_code) = pending else {
        return json_err(StatusCode::CONFLICT, "start the sign-in first").into_response();
    };
    let result = blocking(move || {
        let dir = data_dir()?;
        let poll = poll_signin(&api_base(), &device_code)?;
        if let Poll::Approved(key) = &poll {
            save_key(&dir, key).map_err(|e| {
                failed(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("could not keep the TorBox sign-in: {e}"),
                )
            })?;
        }
        Ok(poll)
    })
    .await;
    match result {
        Ok(poll) => {
            let status = match poll {
                Poll::Pending => "pending",
                Poll::SlowDown => "slow_down",
                Poll::Expired => "expired",
                Poll::Denied => "denied",
                Poll::Approved(_) => "signed_in",
            };
            if !matches!(poll, Poll::Pending | Poll::SlowDown) {
                set_pending(None);
            }
            Json(json!({ "status": status })).into_response()
        }
        Err(f) => fail(f),
    }
}

async fn signout_handler() -> Response {
    set_pending(None);
    let result = data_dir().and_then(|dir| {
        forget_key(&dir).map_err(|e| {
            failed(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("could not forget the TorBox sign-in: {e}"),
            )
        })
    });
    match result {
        Ok(()) => Json(json!({ "signed_in": false })).into_response(),
        Err(f) => fail(f),
    }
}

#[derive(Deserialize)]
struct LibraryQuery {
    kind: String,
    #[serde(default)]
    offset: u32,
}

async fn library_handler(Query(q): Query<LibraryQuery>) -> Response {
    let Some((kind, _)) = valid_kind(&q.kind) else {
        return json_err(
            StatusCode::BAD_REQUEST,
            "kind must be torrents, webdl or usenet",
        )
        .into_response();
    };
    let offset = q.offset;
    let result = blocking(move || {
        let key = saved_key(&data_dir()?).ok_or_else(signed_out)?;
        list(&api_base(), &key, kind, offset)
    })
    .await;
    match result {
        Ok(items) => Json(json!({ "items": items })).into_response(),
        Err(f) => fail(f),
    }
}

#[derive(Deserialize)]
struct LinkReq {
    kind: String,
    item_id: i64,
    file_id: i64,
}

async fn link_handler(Json(req): Json<LinkReq>) -> Response {
    if valid_kind(&req.kind).is_none() || req.item_id <= 0 || req.file_id < 0 {
        return json_err(
            StatusCode::BAD_REQUEST,
            "kind, item_id and file_id are required",
        )
        .into_response();
    }
    let result = blocking(move || {
        let key = saved_key(&data_dir()?).ok_or_else(signed_out)?;
        request_link(&api_base(), &key, &req.kind, req.item_id, req.file_id)
    })
    .await;
    match result {
        Ok(url) => Json(json!({ "url": url })).into_response(),
        Err(f) => fail(f),
    }
}

pub(crate) fn router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route("/api/torbox/status", get(status_handler))
        .route("/api/torbox/signin/start", post(signin_start_handler))
        .route("/api/torbox/signin/poll", post(signin_poll_handler))
        .route("/api/torbox/signout", post(signout_handler))
        .route("/api/torbox/library", get(library_handler))
        .route("/api/torbox/link", post(link_handler))
}

#[cfg(test)]
#[path = "torbox_api_tests.rs"]
mod tests;
