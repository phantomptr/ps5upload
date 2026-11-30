//! Driving and watching a console without Remote Play, for agents that test on a real PS5:
//! registry reads and diffs, a virtual controller, and which app has the screen.
//!
//! * `POST /api/ps5/registry/read {addr, keys?, ranges?, misses?}`: read keys (read only).
//! * `POST /api/ps5/registry/snapshot {addr, name?, users?, sweep?, global?}`: read a bounded set
//!   of keys and keep it in the engine's memory under `name` (default `default`).
//! * `POST /api/ps5/registry/diff {addr, name?, against?, update?}`: what changed since.
//! * `GET /api/ps5/registry/snapshots`: the snapshots kept.
//! * `POST /api/ps5/pad/press {addr, buttons?, left?, right?, l2?, r2?, duration_ms?, steps?,
//!   gap_ms?, user?, keep_s?}` and `POST /api/ps5/pad/release {addr}`: a virtual DualSense
//!   (`console_pad.rs`).
//! * `GET /api/ps5/ui/state?addr=`: the app that has the screen, whether that is the home screen,
//!   the signed-in users and the one in front.
//!
//! There is no screenshot without Remote Play: the console's own capture call
//! (libSceScreenShot's sceScreenShotCapture) answers 0x80be0001 when the helper makes it (measured
//! on the Fat, 13.60, 2026-11-29), and the library's other calls are not safe to guess at (one
//! took the console down). rp_frame is the way to see the screen.
//!
//! Nothing here writes a registry key. A console must be named: these never fall back to a
//! default one. Secrets in the registry come back only as a hash (the helper redacts them).

// The helpers answer an HTTP refusal as their error, built once where the cause is known; a
// Response is large, but these run once per request, never in a loop.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::{
    extract::Query,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use ps5upload_core::registry::{self, Item, Plan, Read, RegistryError, Snapshot};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::console_pad;

pub fn router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route("/api/ps5/registry/read", post(registry_read))
        .route("/api/ps5/registry/snapshot", post(registry_snapshot))
        .route("/api/ps5/registry/diff", post(registry_diff))
        .route("/api/ps5/registry/snapshots", get(registry_snapshots))
        .route("/api/ps5/pad/press", post(console_pad::press))
        .route("/api/ps5/pad/release", post(console_pad::release))
        .route("/api/ps5/ui/state", get(ui_state))
}

pub(crate) fn fail(status: StatusCode, reason: &str, error: impl Into<String>) -> Response {
    (
        status,
        Json(json!({ "error": error.into(), "reason": reason })),
    )
        .into_response()
}

pub(crate) fn required_addr(addr: &str) -> Option<String> {
    let a = crate::console_addr(addr);
    (!a.is_empty()).then_some(a)
}

pub(crate) fn no_addr() -> Response {
    fail(
        StatusCode::BAD_REQUEST,
        "bad_request",
        "addr is required: name the console",
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The address management calls take: the host alone (the transport picks the port).
fn mgmt(addr: &str) -> String {
    addr.to_string()
}

fn registry_error(e: RegistryError) -> Response {
    match e {
        RegistryError::Unsupported => fail(
            StatusCode::NOT_IMPLEMENTED,
            "unsupported",
            "The helper on the PS5 is older than registry reads. Send the helper again.",
        ),
        RegistryError::Refused(r) => fail(
            StatusCode::BAD_REQUEST,
            &r,
            format!("the helper refused the read: {r}"),
        ),
        RegistryError::Other(e) => fail(StatusCode::BAD_GATEWAY, "console", format!("{e:#}")),
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, Response> + Send + 'static,
) -> Result<T, Response> {
    match tokio::task::spawn_blocking(f).await {
        Ok(r) => r,
        Err(e) => Err(fail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("task: {e}"),
        )),
    }
}

// ── Registry ────────────────────────────────────────────────────────────────────────────────

/// A key as a number or as `"0x…"` text.
#[derive(Deserialize)]
#[serde(untagged)]
enum RegistryKey {
    Num(u32),
    Text(String),
}

impl RegistryKey {
    fn value(&self) -> Result<u32, String> {
        match self {
            RegistryKey::Num(n) => Ok(*n),
            RegistryKey::Text(t) => {
                let t = t.trim();
                let r = match t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                    Some(h) => u32::from_str_radix(h, 16),
                    None => t.parse::<u32>(),
                };
                r.map_err(|_| format!("{t:?} is not a key: use a number or 0x hex"))
            }
        }
    }
}

#[derive(Deserialize)]
struct RegistryRange {
    start: RegistryKey,
    #[serde(default = "one")]
    count: u32,
    #[serde(default = "one")]
    step: u32,
    /// `auto` (default), `int`, `str` or `bin`.
    #[serde(default, rename = "type")]
    kind: Option<String>,
    /// A string's buffer, or a binary key's exact size (auto: try binary of this size too).
    #[serde(default)]
    size: u16,
}

fn one() -> u32 {
    1
}

fn read_of(kind: Option<&str>, size: u16) -> Result<Read, String> {
    Ok(match kind.unwrap_or("auto") {
        "auto" => Read::Auto { size },
        "int" => Read::Int,
        "str" => Read::Str { size },
        "bin" => Read::Bin { size },
        other => return Err(format!("type {other:?}: use auto, int, str or bin")),
    })
}

#[derive(Deserialize)]
struct RegistryReadReq {
    #[serde(default, alias = "console", alias = "host")]
    addr: String,
    /// Keys read as `auto`.
    #[serde(default)]
    keys: Vec<RegistryKey>,
    #[serde(default)]
    ranges: Vec<RegistryRange>,
    /// Also say what the console answered for keys that do not exist.
    #[serde(default)]
    misses: bool,
}

/// POST /api/ps5/registry/read
async fn registry_read(Json(req): Json<RegistryReadReq>) -> Response {
    let Some(addr) = required_addr(&req.addr) else {
        return no_addr();
    };
    let mut items = Vec::new();
    for k in &req.keys {
        match k.value() {
            Ok(key) => items.push(Item::one(key, Read::Auto { size: 0 })),
            Err(e) => return fail(StatusCode::BAD_REQUEST, "bad_request", e),
        }
    }
    for r in &req.ranges {
        let key = match r.start.value() {
            Ok(k) => k,
            Err(e) => return fail(StatusCode::BAD_REQUEST, "bad_request", e),
        };
        let read = match read_of(r.kind.as_deref(), r.size) {
            Ok(x) => x,
            Err(e) => return fail(StatusCode::BAD_REQUEST, "bad_request", e),
        };
        items.push(Item {
            key,
            count: r.count,
            step: r.step,
            read,
        });
    }
    if items.is_empty() {
        return fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "name keys or ranges to read",
        );
    }
    let misses = req.misses;
    let res = blocking(move || {
        registry::read(&mgmt(&addr), &items, misses).map_err(|e| match e {
            RegistryError::Other(e)
                if e.to_string().contains("asked for")
                    || e.to_string().contains("key range")
                    || e.to_string().contains("size") =>
            {
                fail(StatusCode::BAD_REQUEST, "bad_request", format!("{e:#}"))
            }
            e => registry_error(e),
        })
    })
    .await;
    match res {
        Ok(r) => Json(r).into_response(),
        Err(r) => r,
    }
}

/// Snapshots kept: (console, name) -> snapshot. In memory only, at most [`MAX_SNAPSHOTS`].
const MAX_SNAPSHOTS: usize = 16;

fn snapshots() -> &'static Mutex<HashMap<(String, String), Snapshot>> {
    static S: OnceLock<Mutex<HashMap<(String, String), Snapshot>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

fn keep_snapshot(addr: &str, name: &str, snap: Snapshot) {
    let mut m = snapshots().lock().unwrap_or_else(|e| e.into_inner());
    m.insert((addr.to_string(), name.to_string()), snap);
    while m.len() > MAX_SNAPSHOTS {
        let oldest = m
            .iter()
            .min_by_key(|(_, s)| s.taken_unix_ms)
            .map(|(k, _)| k.clone());
        match oldest {
            Some(k) => {
                m.remove(&k);
            }
            None => break,
        }
    }
}

fn snapshot_of(addr: &str, name: &str) -> Option<Snapshot> {
    snapshots()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&(addr.to_string(), name.to_string()))
        .cloned()
}

/// Which users' blocks: `foreground` (default), `signed_in`, or a list of slots 1-16.
#[derive(Deserialize)]
#[serde(untagged)]
enum RegistryUsers {
    Which(String),
    Slots(Vec<u8>),
}

#[derive(Deserialize)]
struct RegistrySnapshotReq {
    #[serde(default, alias = "console", alias = "host")]
    addr: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    users: Option<RegistryUsers>,
    /// Probe the users' whole blocks for keys no list names (default true).
    #[serde(default)]
    sweep: Option<bool>,
    /// Also read the keys that exist once, and sweep the system and accessibility settings
    /// (default true).
    #[serde(default)]
    global: Option<bool>,
}

fn snapshot_name(n: Option<&str>) -> Result<String, Response> {
    let n = n.unwrap_or("default").trim();
    if n.is_empty()
        || n.len() > 64
        || !n
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
    {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "a snapshot name is 1-64 letters, digits, '-', '_' or '.'",
        ));
    }
    Ok(n.to_string())
}

/// The user slots a request means (blocking: asks the console).
fn resolve_slots(mgmt_addr: &str, users: Option<&RegistryUsers>) -> Result<Vec<u8>, Response> {
    let which = match users {
        Some(RegistryUsers::Slots(s)) => {
            if s.is_empty() || s.iter().any(|x| !(1..=registry::USER_SLOTS).contains(x)) {
                return Err(fail(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    "user slots are 1 to 16",
                ));
            }
            let mut s = s.clone();
            s.sort_unstable();
            s.dedup();
            return Ok(s);
        }
        Some(RegistryUsers::Which(w)) => w.as_str(),
        None => "foreground",
    };
    if which != "foreground" && which != "signed_in" {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "users is foreground, signed_in or a list of slots",
        ));
    }
    let users = ps5upload_core::vpad::users(mgmt_addr)
        .map_err(|e| fail(StatusCode::BAD_GATEWAY, "console", format!("{e:#}")))?;
    let chosen: Vec<&ps5upload_core::vpad::ConsoleUser> = if which == "signed_in" {
        users.iter().collect()
    } else {
        console_pad::front_user(&users).into_iter().collect()
    };
    if chosen.is_empty() && !users.is_empty() {
        return Err(fail(
            StatusCode::CONFLICT,
            "no_user",
            "nobody is in front on the console and several users are signed in: pass users \
             signed_in or the user slots",
        ));
    }
    let mut slots = Vec::new();
    for u in chosen {
        if let Some(s) = registry::slot_of_user(mgmt_addr, u.id).map_err(registry_error)? {
            slots.push(s);
        }
    }
    if slots.is_empty() {
        return Err(fail(
            StatusCode::CONFLICT,
            "no_user",
            "no signed-in user was found in the registry's user slots",
        ));
    }
    slots.sort_unstable();
    slots.dedup();
    Ok(slots)
}

fn take(mgmt_addr: &str, plan: Plan) -> Result<Snapshot, Response> {
    let items = plan.items();
    let r = registry::read(mgmt_addr, &items, false).map_err(registry_error)?;
    Ok(Snapshot::from_read(plan, r, now_ms()))
}

fn summary(name: &str, s: &Snapshot) -> Value {
    json!({
        "name": name,
        "slots": s.plan.slots,
        "sweep": s.plan.sweep,
        "global": s.plan.global,
        "keys": s.entries.len(),
        "probed": s.probed,
        "elapsed_ms": s.elapsed_ms,
        "taken_unix_ms": s.taken_unix_ms,
    })
}

/// POST /api/ps5/registry/snapshot
async fn registry_snapshot(Json(req): Json<RegistrySnapshotReq>) -> Response {
    let Some(addr) = required_addr(&req.addr) else {
        return no_addr();
    };
    let name = match snapshot_name(req.name.as_deref()) {
        Ok(n) => n,
        Err(r) => return r,
    };
    let sweep = req.sweep.unwrap_or(true);
    let global = req.global.unwrap_or(true);
    let a = addr.clone();
    let res = blocking(move || {
        let m = mgmt(&a);
        let slots = resolve_slots(&m, req.users.as_ref())?;
        take(
            &m,
            Plan {
                slots,
                sweep,
                global,
            },
        )
    })
    .await;
    match res {
        Ok(snap) => {
            let body = summary(&name, &snap);
            keep_snapshot(&addr, &name, snap);
            Json(body).into_response()
        }
        Err(r) => r,
    }
}

#[derive(Deserialize)]
struct RegistryDiffReq {
    #[serde(default, alias = "console", alias = "host")]
    addr: String,
    #[serde(default)]
    name: Option<String>,
    /// Diff against this other snapshot instead of reading the console now.
    #[serde(default)]
    against: Option<String>,
    /// Keep the new read as `name`, so the next diff starts from here.
    #[serde(default)]
    update: bool,
}

/// POST /api/ps5/registry/diff
async fn registry_diff(Json(req): Json<RegistryDiffReq>) -> Response {
    let Some(addr) = required_addr(&req.addr) else {
        return no_addr();
    };
    let name = match snapshot_name(req.name.as_deref()) {
        Ok(n) => n,
        Err(r) => return r,
    };
    let Some(before) = snapshot_of(&addr, &name) else {
        return fail(
            StatusCode::NOT_FOUND,
            "no_snapshot",
            format!(
                "no snapshot {name:?} of this console: take one with /api/ps5/registry/snapshot"
            ),
        );
    };
    let after = match &req.against {
        Some(other) => {
            let other = match snapshot_name(Some(other)) {
                Ok(n) => n,
                Err(r) => return r,
            };
            match snapshot_of(&addr, &other) {
                Some(s) => s,
                None => {
                    return fail(
                        StatusCode::NOT_FOUND,
                        "no_snapshot",
                        format!("no snapshot {other:?} of this console"),
                    )
                }
            }
        }
        None => {
            let plan = before.plan.clone();
            let a = addr.clone();
            match blocking(move || take(&mgmt(&a), plan)).await {
                Ok(s) => s,
                Err(r) => return r,
            }
        }
    };
    let changes = registry::diff(&before, &after);
    let body = json!({
        "name": name,
        "before_unix_ms": before.taken_unix_ms,
        "after_unix_ms": after.taken_unix_ms,
        "keys_before": before.entries.len(),
        "keys_after": after.entries.len(),
        "count": changes.len(),
        "changes": changes,
    });
    if req.update && req.against.is_none() {
        keep_snapshot(&addr, &name, after);
    }
    Json(body).into_response()
}

/// GET /api/ps5/registry/snapshots
async fn registry_snapshots() -> Response {
    let m = snapshots().lock().unwrap_or_else(|e| e.into_inner());
    let mut list: Vec<Value> = m
        .iter()
        .map(|((addr, name), s)| {
            let mut v = summary(name, s);
            v["addr"] = addr.clone().into();
            v
        })
        .collect();
    list.sort_by_key(|v| v["taken_unix_ms"].as_u64().unwrap_or(0));
    Json(json!({ "snapshots": list })).into_response()
}

// ── What is on the screen ───────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct UiStateQuery {
    #[serde(default, alias = "console", alias = "host")]
    addr: String,
}

/// The home screen's title id (SceShellUI).
const HOME_SCREEN_TITLE: &str = "NPXS40087";

/// GET /api/ps5/ui/state?addr=
async fn ui_state(Query(q): Query<UiStateQuery>) -> Response {
    let Some(addr) = required_addr(&q.addr) else {
        return no_addr();
    };
    let res = blocking(move || {
        let m = mgmt(&addr);
        let focus = ps5upload_core::focus::focus_probe(&m)
            .map_err(|e| fail(StatusCode::BAD_GATEWAY, "console", format!("{e:#}")))?;
        let users = ps5upload_core::vpad::users(&m).unwrap_or_default();
        Ok(ui_state_json(&focus, &users))
    })
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(r) => r,
    }
}

fn ui_state_json(
    focus: &ps5upload_core::focus::FocusProbe,
    users: &[ps5upload_core::vpad::ConsoleUser],
) -> Value {
    let app_of = |id: i64| {
        focus
            .apps
            .iter()
            .find(|a| i64::from(a.app_id) == id && id > 0)
    };
    let focused = if focus.focus_available {
        app_of(focus.focus_app_id)
    } else {
        None
    };
    let running_game = app_of(i64::from(focus.big_app_id));
    let home = focused.map(|a| a.title_id == HOME_SCREEN_TITLE);
    let fg = users.iter().find(|u| u.foreground);
    json!({
        "focus_known": focus.focus_available,
        "focus": focused.map(|a| json!({"title_id": a.title_id, "app_id": a.app_id, "pid": a.pid})),
        "focus_app_id": focus.focus_app_id,
        "home_screen": home,
        "running_game": running_game.map(|a| json!({"title_id": a.title_id, "app_id": a.app_id, "pid": a.pid})),
        "users": users.iter().map(|u| json!({"id": u.id, "name": u.name, "foreground": u.foreground})).collect::<Vec<_>>(),
        "foreground_user": fg.map(|u| json!({"id": u.id, "name": u.name})),
        "monotonic_ms": focus.monotonic_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ps5upload_core::focus::{AppState, FocusProbe};
    use ps5upload_core::vpad::ConsoleUser;

    #[test]
    fn keys_parse_as_numbers_or_hex() {
        assert_eq!(RegistryKey::Num(5).value(), Ok(5));
        assert_eq!(
            RegistryKey::Text("0x07806c02".into()).value(),
            Ok(0x07806c02)
        );
        assert_eq!(RegistryKey::Text("125856770".into()).value(), Ok(125856770));
        assert!(RegistryKey::Text("x".into()).value().is_err());
    }

    #[test]
    fn snapshot_names_are_plain() {
        assert!(snapshot_name(None).is_ok());
        assert!(snapshot_name(Some("before-988")).is_ok());
        assert!(snapshot_name(Some("../x")).is_err());
        assert!(snapshot_name(Some("")).is_err());
    }

    #[test]
    fn ui_state_names_the_home_screen_and_the_user_in_front() {
        let focus = FocusProbe {
            ok: true,
            focus_available: true,
            focus_app_id: 16391,
            big_app_id: 0,
            apps: vec![AppState {
                pid: 129,
                title_id: "NPXS40087".into(),
                app_id: 16391,
                ..Default::default()
            }],
            ..Default::default()
        };
        let users = vec![ConsoleUser {
            id: 7,
            name: "One".into(),
            foreground: true,
        }];
        let v = ui_state_json(&focus, &users);
        assert_eq!(v["home_screen"], true);
        assert_eq!(v["focus"]["title_id"], "NPXS40087");
        assert_eq!(v["foreground_user"]["name"], "One");
        assert!(v["running_game"].is_null());
        let unknown = FocusProbe {
            focus_available: false,
            ..focus
        };
        assert!(ui_state_json(&unknown, &users)["home_screen"].is_null());
    }

    #[test]
    fn snapshots_are_bounded() {
        let plan = Plan {
            slots: vec![1],
            sweep: false,
            global: false,
        };
        for i in 0..(MAX_SNAPSHOTS + 4) {
            keep_snapshot(
                "test-bound",
                &format!("s{i}"),
                Snapshot::from_read(plan.clone(), Default::default(), i as u64),
            );
        }
        let m = snapshots().lock().unwrap();
        assert!(m.len() <= MAX_SNAPSHOTS);
        assert!(!m.contains_key(&("test-bound".to_string(), "s0".to_string())));
    }
}
