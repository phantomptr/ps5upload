//! Cross-surface sync, the engine side (`payload/include/leases.h`, `console_events.h`,
//! `library_manifest.h`): who uses what on a console, and what happens there, for every client.
//!
//! The engine holds ONE subscription per console (a long-poll of the helper's journal, `events`
//! with `wait_ms`) while a client cares about that console, and fans it out on `GET /api/events`
//! as SSE kind `console`: `{console, event}` per journal event, or `{console, resync:true}` when
//! events may have been missed (the journal's gap, a helper restart, or the console unreachable
//! for a while). Clients keep their tick and read the cached snapshot
//! here; they never each poll the console. A subscription nobody asked about for
//! [`IDLE_STOP`] ends by itself.
//!
//! * `GET  /api/ps5/console-sync?addr=` -> `{ok, supported, leases[], rev, boot, seq, titles_rev}`
//!   (`supported: false` from a helper without `caps.leases`: old behaviour, nothing to show).
//! * `GET  /api/ps5/leases?addr=` -> `{ok, supported, rev, leases[]}` (read-only, fresh).
//! * `POST /api/ps5/leases/check {addr, keys:[{key,mode}], client}` ->
//!   `{ok, supported, free, warn[] | conflict}`: what an app asks before its own delete, move or
//!   rename on a console path, to name who is in the way in the user's language.
//! * `GET  /api/ps5/console-library?addr=` -> `{ok, supported, sources[]}` (the shared library cache);
//!   with `&source=console|<share id>[&refresh=true]` -> `{ok, supported, source, rev, result, cached}`:
//!   that source's scan result as the console's library scan wrote it (`smbd_library.h` items), read
//!   once per revision and shared by every client of this engine.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::leases::{self as ls, Lease, LeaseKey};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{console_addr_or_default, missing_console_addr, required_console_addr, AppState};

/// A console nobody asked about for this long is no longer followed.
const IDLE_STOP: Duration = Duration::from_secs(5 * 60);
/// How long one long-poll waits on the helper.
const POLL_WAIT_MS: u32 = 15_000;

#[derive(Default, Clone)]
struct Snapshot {
    supported: Option<bool>,
    leases: Vec<Lease>,
    rev: u64,
    boot: u64,
    seq: u64,
    titles_rev: u64,
}

struct Follow {
    snap: Snapshot,
    wanted: Instant,
    running: bool,
}

fn table() -> &'static Mutex<HashMap<String, Follow>> {
    static T: OnceLock<Mutex<HashMap<String, Follow>>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_of(addr: &str) -> String {
    addr.trim().to_ascii_lowercase()
}

/// The cached picture, starting a follower for `addr` when none runs.
fn want(addr: &str) -> Snapshot {
    let k = key_of(addr);
    let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
    let f = t.entry(k).or_insert_with(|| Follow {
        snap: Snapshot::default(),
        wanted: Instant::now(),
        running: false,
    });
    f.wanted = Instant::now();
    if !f.running {
        f.running = true;
        let a = addr.to_string();
        std::thread::Builder::new()
            .name("console-sync".into())
            .spawn(move || follow(a))
            .ok();
    }
    f.snap.clone()
}

fn update(addr: &str, f: impl FnOnce(&mut Snapshot)) {
    let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(e) = t.get_mut(&key_of(addr)) {
        f(&mut e.snap);
    }
}

fn refresh_leases(addr: &str) -> Option<bool> {
    match ls::list(addr) {
        Ok(Some(l)) => {
            update(addr, |s| {
                s.supported = Some(true);
                s.rev = l.rev;
                s.leases = l.leases;
            });
            Some(true)
        }
        Ok(None) => {
            update(addr, |s| {
                s.supported = Some(false);
                s.leases.clear();
            });
            Some(false)
        }
        Err(_) => None,
    }
}

/// Whether an answer means the followers may have missed news: the journal says so (`gap`), the
/// helper started again (another `boot`), or the console could not be asked for a while (`lost`:
/// the read after that starts over from the newest event, so what happened meanwhile never comes).
fn missed_news(lost: bool, gap: bool, boot_before: u64, boot_now: u64) -> bool {
    lost || gap || (boot_before != 0 && boot_now != boot_before)
}

/// The log line for the helper's `power.woke` event (power_phase.h): `None` for any other kind.
/// `sure: false` means no sign of rest came first, so the console's clock may only have been set
/// forward.
fn woke_line(addr: &str, e: &ls::ConsoleEvent) -> Option<String> {
    if e.kind != "power.woke" {
        return None;
    }
    let rest_s = e.data.get("rest_s").and_then(Value::as_i64).unwrap_or(0);
    let sure = e.data.get("sure").and_then(Value::as_bool).unwrap_or(true);
    Some(format!(
        "PS5 {addr} woke from rest after {rest_s} s{}",
        if sure {
            ""
        } else {
            " (unsure: no sign of rest first, its clock may have been set forward)"
        }
    ))
}

/// One console's follower: a long-poll of the journal, re-published on the engine's bus.
fn follow(addr: String) {
    let bus = crate::event_bus::bus();
    let (mut since, mut boot) = (0u64, 0u64);
    let mut fails = 0u32;
    // A read failed since the last answer: the next answer starts over (since 0).
    let mut lost = false;
    // Where the journal was before the reads failed: a wake from rest happens while the console
    // cannot be asked, so its power.woke is fetched from here once the console answers again.
    let (mut lost_since, mut lost_boot) = (0u64, 0u64);
    if refresh_leases(&addr) == Some(false) {
        stop(&addr);
        return;
    }
    loop {
        {
            let t = table().lock().unwrap_or_else(|e| e.into_inner());
            match t.get(&key_of(&addr)) {
                Some(f) if f.wanted.elapsed() < IDLE_STOP => {}
                _ => {
                    drop(t);
                    stop(&addr);
                    return;
                }
            }
        }
        let wait = if since == 0 { 0 } else { POLL_WAIT_MS };
        let asked = Instant::now();
        match ls::events_since(&addr, since, boot, wait, &[]) {
            Ok(Some(r)) => {
                fails = 0;
                // nothing, at once: the helper's waiters are all taken and it answers without
                // waiting; pause instead of asking in a tight loop
                if wait > 0
                    && r.events.is_empty()
                    && !r.gap
                    && asked.elapsed() < Duration::from_secs(1)
                {
                    std::thread::sleep(Duration::from_secs(2));
                }
                let first = since == 0;
                if missed_news(lost, r.gap, boot, r.boot) {
                    bus.publish_json("console", &json!({"console": addr, "resync": true}));
                    let _ = refresh_leases(&addr);
                } else if first {
                    // The table as of this answer's seq: a lease taken or dropped between the read
                    // before the loop and this answer has no event after it.
                    let _ = refresh_leases(&addr);
                }
                if lost && lost_since != 0 && lost_boot == r.boot {
                    // Only the power events: everything else is re-read as a snapshot (resync).
                    if let Ok(Some(p)) =
                        ls::events_since(&addr, lost_since, lost_boot, 0, &["power."])
                    {
                        for e in &p.events {
                            if let Some(line) = woke_line(&addr, e) {
                                ps5upload_core::clog!(Info, "power", "{line}");
                            }
                            bus.publish_json("console", &json!({"console": addr, "event": e}));
                        }
                    }
                }
                lost = false;
                lost_since = 0;
                let mut leases_moved = false;
                for e in &r.events {
                    if let Some(line) = woke_line(&addr, e) {
                        ps5upload_core::clog!(Info, "power", "{line}");
                    }
                    leases_moved |= e.kind.starts_with("lease.");
                    if e.kind == "titles.changed" {
                        if let Some(rev) = e.data.get("rev").and_then(Value::as_u64) {
                            update(&addr, |s| s.titles_rev = rev);
                        }
                    }
                    bus.publish_json("console", &json!({"console": addr, "event": e}));
                }
                if leases_moved {
                    let _ = refresh_leases(&addr);
                }
                since = r.seq;
                boot = r.boot;
                update(&addr, |s| {
                    s.boot = r.boot;
                    s.seq = r.seq;
                });
                if first {
                    continue;
                }
            }
            Ok(None) => {
                update(&addr, |s| s.supported = Some(false));
                stop(&addr);
                return;
            }
            Err(_) => {
                fails += 1;
                // the console asleep or away: back off, the snapshot keeps its last picture
                std::thread::sleep(Duration::from_secs(u64::from(fails.min(6)) * 5));
                if since != 0 {
                    (lost_since, lost_boot) = (since, boot);
                }
                since = 0;
                lost = true;
            }
        }
    }
}

fn stop(addr: &str) {
    let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(f) = t.get_mut(&key_of(addr)) {
        f.running = false;
    }
}

#[derive(Deserialize)]
pub(crate) struct AddrQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

pub(crate) async fn snapshot(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> Response {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let s = tokio::task::spawn_blocking(move || want(&addr))
        .await
        .unwrap_or_default();
    Json(json!({
        "ok": true,
        "supported": s.supported.unwrap_or(false),
        "known": s.supported.is_some(),
        "leases": s.leases,
        "rev": s.rev,
        "boot": s.boot,
        "seq": s.seq,
        "titles_rev": s.titles_rev,
    }))
    .into_response()
}

fn failure(e: &anyhow::Error) -> Response {
    (
        StatusCode::BAD_GATEWAY,
        Json(json!({ "error": format!("{e:#}"), "reason": "unreachable" })),
    )
        .into_response()
}

pub(crate) async fn list(State(state): State<AppState>, Query(q): Query<AddrQuery>) -> Response {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    match tokio::task::spawn_blocking(move || ls::list(&addr)).await {
        Ok(Ok(Some(l))) => {
            Json(json!({"ok": true, "supported": true, "rev": l.rev, "leases": l.leases}))
                .into_response()
        }
        Ok(Ok(None)) => {
            Json(json!({"ok": true, "supported": false, "rev": 0, "leases": []})).into_response()
        }
        Ok(Err(e)) => failure(&e),
        Err(e) => failure(&anyhow::anyhow!("{e}")),
    }
}

#[derive(Deserialize)]
pub(crate) struct CheckBody {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    keys: Vec<LeaseKey>,
    #[serde(default)]
    client: String,
}

pub(crate) async fn check(Json(req): Json<CheckBody>) -> Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    if req.keys.is_empty() || req.keys.len() > 16 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "keys: 1 to 16", "reason": "bad_keys"})),
        )
            .into_response();
    }
    let (keys, client) = (req.keys, req.client);
    match tokio::task::spawn_blocking(move || ls::check(&addr, &keys, &client)).await {
        Ok(Ok(Some(ls::Check::Free { warn }))) => {
            Json(json!({"ok": true, "supported": true, "free": true, "warn": warn})).into_response()
        }
        Ok(Ok(Some(ls::Check::InUse(hit)))) => {
            Json(json!({"ok": true, "supported": true, "free": false, "conflict": hit}))
                .into_response()
        }
        // An older helper checks nothing: free, as before (the app adds its one-line note).
        Ok(Ok(None)) => {
            Json(json!({"ok": true, "supported": false, "free": true, "warn": []})).into_response()
        }
        Ok(Err(e)) => failure(&e),
        Err(e) => failure(&anyhow::anyhow!("{e}")),
    }
}

#[derive(Deserialize)]
pub(crate) struct LibraryQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// One source's items (`console` or a saved share's id); none: the list of sources.
    source: Option<String>,
    /// Ask the console to rescan this source when its scan is older than 6 hours.
    #[serde(default)]
    refresh: bool,
}

type LibraryCache = HashMap<(String, String), (u64, Value)>;

/// The items of each (console, source) at the revision read: a scan read once is reused by every
/// client until the console says its revision moved.
fn library_cache() -> &'static Mutex<LibraryCache> {
    static C: OnceLock<Mutex<LibraryCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn library_items(addr: &str, source: &str, refresh: bool) -> anyhow::Result<Option<Value>> {
    let key = (key_of(addr), source.to_string());
    let held = library_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .map(|(rev, _)| *rev)
        .unwrap_or(0);
    let src = match ls::library_get(addr, source, held, refresh)? {
        None => return Ok(None),
        Some(ls::LibraryGet::NotModified { rev }) => {
            let c = library_cache().lock().unwrap_or_else(|e| e.into_inner());
            let items = c.get(&key).map(|(_, v)| v.clone()).unwrap_or(Value::Null);
            return Ok(Some(
                json!({"source": source, "rev": rev, "result": items, "cached": true}),
            ));
        }
        Some(ls::LibraryGet::Changed(s)) => s,
    };
    let result = if src.bytes > 0 {
        ls::library_read(addr, &src)?
    } else {
        Value::Null
    };
    library_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, (src.rev, result.clone()));
    Ok(Some(
        json!({"source": src, "rev": src.rev, "result": result, "cached": false}),
    ))
}

pub(crate) async fn library(
    State(state): State<AppState>,
    Query(q): Query<LibraryQuery>,
) -> Response {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    if let Some(source) = q.source {
        let refresh = q.refresh;
        return match tokio::task::spawn_blocking(move || library_items(&addr, &source, refresh))
            .await
        {
            Ok(Ok(Some(v))) => {
                let mut v = v;
                v["ok"] = json!(true);
                v["supported"] = json!(true);
                Json(v).into_response()
            }
            Ok(Ok(None)) => Json(json!({"ok": true, "supported": false})).into_response(),
            Ok(Err(e)) => failure(&e),
            Err(e) => failure(&anyhow::anyhow!("{e}")),
        };
    }
    match tokio::task::spawn_blocking(move || ls::library_list(&addr)).await {
        Ok(Ok(Some(s))) => {
            Json(json!({"ok": true, "supported": true, "sources": s})).into_response()
        }
        Ok(Ok(None)) => {
            Json(json!({"ok": true, "supported": false, "sources": []})).into_response()
        }
        Ok(Err(e)) => failure(&e),
        Err(e) => failure(&anyhow::anyhow!("{e}")),
    }
}

/// For the engine queue: who holds the install slot on `addr` now (a holder other than this
/// engine's own running install, which the queue already waits on). `None`: free, or a helper
/// that keeps no leases.
pub(crate) fn install_holder(addr: &str) -> Option<ls::LeaseHit> {
    match ls::check(
        addr,
        &[LeaseKey::new("slot:install", "exclusive")],
        "engine_queue",
    ) {
        Ok(Some(ls::Check::InUse(hit))) => Some(hit),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wake_from_rest_is_one_plain_log_line() {
        let ev = |kind: &str, data: Value| ls::ConsoleEvent {
            seq: 1,
            at: 0,
            kind: kind.into(),
            data,
        };
        assert_eq!(
            woke_line(
                "10.0.0.2",
                &ev(
                    "power.woke",
                    json!({"rest_s": 3600, "sure": true, "wakes": 1})
                )
            ),
            Some("PS5 10.0.0.2 woke from rest after 3600 s".into())
        );
        let unsure = woke_line(
            "10.0.0.2",
            &ev("power.woke", json!({"rest_s": 7196, "sure": false})),
        );
        assert!(unsure.unwrap().contains("clock may have been set forward"));
        assert_eq!(woke_line("10.0.0.2", &ev("task.ended", json!({}))), None);
    }

    #[test]
    fn a_wanted_console_is_remembered_by_its_lower_case_name() {
        assert_eq!(key_of(" PS5.Local "), "ps5.local");
    }

    #[test]
    fn news_missed_while_the_console_was_away_is_a_resync() {
        // the first answer ever: nothing was followed before it
        assert!(!missed_news(false, false, 0, 7));
        // a quiet answer from the same helper
        assert!(!missed_news(false, false, 7, 7));
        // the journal's own gap, and a helper started again
        assert!(missed_news(false, true, 7, 7));
        assert!(missed_news(false, false, 7, 8));
        // the console could not be asked (asleep, away): the answer after that starts from the
        // newest event, so leases taken or dropped meanwhile must be read again, same helper or not
        assert!(missed_news(true, false, 7, 7));
    }
}
