//! A virtual DualSense for automation, with no Remote Play session: `POST /api/ps5/pad/press`
//! and `POST /api/ps5/pad/release`.
//!
//! It is one of the helper's Play Together pads (`vpad.*`, `payload/include/vpad.h`): the engine
//! takes a free player slot (4, then 3, then 2, so guests keep the low ones), makes the pad for a
//! signed-in user, holds each step's buttons, sticks and triggers for its time, then lets go. The
//! pad is kept `keep_s` seconds (default 15, at most 90) so a run of presses is one controller,
//! then removed; `release` removes it at once. If the engine stops, the helper removes a pad that
//! hears nothing for 90 s, so a pad never stays connected.
//!
//! The user: the one in front by default, or a user id or name from the console's signed-in
//! users (while nobody is in front, the only signed-in user). A new pad is made for that user;
//! the console asks "Who's using this controller?" at its first press of any button (measured on
//! the Fat, 13.60: a plain "down" brought the dialog up). `bind: true` seats it in that user at once
//! through the helper's input companion, so the console does not ask (Play Together's "Guests
//! play as"); when the seat cannot be made the pad is made unseated and `bound` says false.
//!
//! Run on the Fat (13.60, 2026-11-30): with `bind: true` down and up moved the home screen's
//! focus, and after `release` the helper's vpad.status listed every guest place closed.

// The helpers answer an HTTP refusal as their error, built once where the cause is known; a
// Response is large, but these run once per request, never in a loop.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use ps5upload_core::vpad::{self, button, Bind, ConsoleUser, PadState, StateItem};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::console_automation_api::{fail, no_addr, required_addr};

/// A held step is sent again this often: the helper rests a pad that hears nothing for 400 ms.
const RESEND: Duration = Duration::from_millis(150);
const MAX_STEPS: usize = 64;
const MAX_STEP_MS: u64 = 5000;
const MAX_TOTAL_MS: u64 = 60_000;
const DEFAULT_KEEP_S: u64 = 15;
const MAX_KEEP_S: u64 = 90;

/// The pad this engine holds on a console.
#[derive(Clone, Debug)]
struct Lease {
    slot: u8,
    token: String,
    seq: u32,
    user: u32,
    bound: Option<bool>,
    until: Instant,
}

fn leases() -> &'static Mutex<HashMap<String, Lease>> {
    static L: OnceLock<Mutex<HashMap<String, Lease>>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(HashMap::new()))
}

/// One press at a time per engine: two runs on the same pad would interleave their states.
fn run_lock() -> &'static tokio::sync::Mutex<()> {
    static R: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    R.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn mgmt(addr: &str) -> String {
    addr.to_string()
}

fn token() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// A button name as `rp_input` spells it.
pub(crate) fn button_bit(name: &str) -> Option<u32> {
    Some(match name {
        "cross" => button::CROSS,
        "circle" => button::CIRCLE,
        "square" => button::SQUARE,
        "triangle" => button::TRIANGLE,
        "up" => button::UP,
        "down" => button::DOWN,
        "left" => button::LEFT,
        "right" => button::RIGHT,
        "l1" => button::L1,
        "r1" => button::R1,
        "l2" => button::L2,
        "r2" => button::R2,
        "l3" => button::L3,
        "r3" => button::R3,
        "options" => button::OPTIONS,
        "create" | "share" => button::CREATE,
        "touchpad" => button::TOUCHPAD,
        "ps" => button::PS,
        _ => return None,
    })
}

/// A stick axis, -1 (left or up) to 1 (right or down), as the pad's byte.
fn axis(v: f64) -> u8 {
    let v = if v.is_finite() {
        v.clamp(-1.0, 1.0)
    } else {
        0.0
    };
    ((v + 1.0) * 127.5).round().clamp(0.0, 255.0) as u8
}

fn trigger(v: f64) -> u8 {
    let v = if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        0.0
    };
    (v * 255.0).round() as u8
}

#[derive(Deserialize, Clone, Default)]
pub(crate) struct PadStep {
    #[serde(default)]
    buttons: Vec<String>,
    #[serde(default)]
    left: Option<[f64; 2]>,
    #[serde(default)]
    right: Option<[f64; 2]>,
    #[serde(default)]
    l2: Option<f64>,
    #[serde(default)]
    r2: Option<f64>,
    #[serde(default)]
    duration_ms: Option<u64>,
}

impl PadStep {
    fn state(&self) -> Result<PadState, String> {
        let mut s = PadState::NEUTRAL;
        for b in &self.buttons {
            s.buttons |= button_bit(b).ok_or_else(|| format!("no button {b:?}"))?;
        }
        if let Some([x, y]) = self.left {
            s.lx = axis(x);
            s.ly = axis(y);
        }
        if let Some([x, y]) = self.right {
            s.rx = axis(x);
            s.ry = axis(y);
        }
        s.l2 = trigger(self.l2.unwrap_or(0.0));
        s.r2 = trigger(self.r2.unwrap_or(0.0));
        // A DualSense sets the trigger bits too; some games read only them.
        if s.l2 > 0 {
            s.buttons |= button::L2;
        }
        if s.r2 > 0 {
            s.buttons |= button::R2;
        }
        Ok(s)
    }

    fn ms(&self) -> u64 {
        self.duration_ms.unwrap_or(100).clamp(1, MAX_STEP_MS)
    }
}

/// A user by id, by name, or `foreground`.
#[derive(Deserialize, Clone)]
#[serde(untagged)]
pub(crate) enum PadUser {
    Id(u32),
    Name(String),
}

#[derive(Deserialize)]
pub(crate) struct PadPressReq {
    #[serde(default, alias = "console", alias = "host")]
    addr: String,
    /// One step, given at the top level.
    #[serde(flatten)]
    one: PadStep,
    /// Or a sequence: each step held for its time, then released for `gap_ms`.
    #[serde(default)]
    steps: Vec<PadStep>,
    #[serde(default)]
    gap_ms: Option<u64>,
    #[serde(default)]
    user: Option<PadUser>,
    #[serde(default)]
    bind: bool,
    #[serde(default)]
    keep_s: Option<u64>,
}

/// The steps a request means, checked.
fn plan(req: &PadPressReq) -> Result<(Vec<(PadState, u64)>, u64), String> {
    let steps: Vec<PadStep> = if req.steps.is_empty() {
        vec![req.one.clone()]
    } else {
        req.steps.clone()
    };
    if steps.len() > MAX_STEPS {
        return Err(format!("at most {MAX_STEPS} steps"));
    }
    let gap = req.gap_ms.unwrap_or(100).min(MAX_STEP_MS);
    let mut total = 0u64;
    let mut out = Vec::new();
    for s in &steps {
        let st = s.state()?;
        total += s.ms() + gap;
        out.push((st, s.ms()));
    }
    if total > MAX_TOTAL_MS {
        return Err(format!("the steps take {total} ms; at most {MAX_TOTAL_MS}"));
    }
    Ok((out, gap))
}

/// The user in front or, while nobody is, the only signed-in user. A console nobody has used a
/// controller on since the helper started has no user in front (measured on the Fat, 13.60:
/// `user.list` answered `foreground: -1` with one user signed in, until a controller was used).
pub(crate) fn front_user(users: &[ConsoleUser]) -> Option<&ConsoleUser> {
    users.iter().find(|u| u.foreground).or(match users {
        [only] => Some(only),
        _ => None,
    })
}

fn pick_user<'a>(users: &'a [ConsoleUser], want: Option<&PadUser>) -> Option<&'a ConsoleUser> {
    match want {
        None => front_user(users),
        Some(PadUser::Name(n)) if n == "foreground" => front_user(users),
        Some(PadUser::Id(id)) => users.iter().find(|u| u.id == *id),
        Some(PadUser::Name(n)) => users.iter().find(|u| u.name.eq_ignore_ascii_case(n)),
    }
}

fn resolve_user(addr: &str, want: Option<&PadUser>) -> Result<(u32, bool), Response> {
    let users = vpad::users(addr)
        .map_err(|e| fail(StatusCode::BAD_GATEWAY, "console", format!("{e:#}")))?;
    match pick_user(&users, want) {
        Some(u) => Ok((u.id, u.foreground)),
        None if want.is_none() || matches!(want, Some(PadUser::Name(n)) if n == "foreground") => {
            Err(fail(
                StatusCode::CONFLICT,
                "no_user",
                format!(
                    "nobody is in front on the console: name a user; signed in: {}",
                    users
                        .iter()
                        .map(|u| format!("{} ({})", u.name, u.id))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ))
        }
        None => Err(fail(
            StatusCode::CONFLICT,
            "no_user",
            format!(
                "that user is not signed in on the console; signed in: {}",
                users
                    .iter()
                    .map(|u| format!("{} ({})", u.name, u.id))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        )),
    }
}

/// The free player slot to use, highest first; `None` when guests hold all three.
fn free_slot(status: &Value) -> Option<u8> {
    let slots = status.get("slots")?.as_array()?;
    (vpad::FIRST_SLOT..=vpad::LAST_SLOT).rev().find(|s| {
        slots.iter().any(|x| {
            x.get("slot").and_then(Value::as_u64) == Some(u64::from(*s))
                && x.get("open").and_then(Value::as_bool) == Some(false)
        })
    })
}

/// Opens a pad (blocking).
fn open(addr: &str, user: u32, foreground: bool, bind: bool) -> Result<Lease, Response> {
    let status = vpad::status(addr)
        .map_err(|e| fail(StatusCode::BAD_GATEWAY, "console", format!("{e:#}")))?
        .ok_or_else(|| {
            fail(
                StatusCode::NOT_IMPLEMENTED,
                "unsupported",
                "The helper on the PS5 has no virtual controllers. Send the helper again.",
            )
        })?;
    let slot = free_slot(&status).ok_or_else(|| {
        fail(
            StatusCode::CONFLICT,
            "no_free_pad",
            "every guest controller place (players 2-4) is in use, by Play Together guests",
        )
    })?;
    let tok = token();
    let bind_req = bind.then_some(Bind {
        user,
        owner: foreground,
    });
    let mut opened = vpad::open_with(addr, slot, &tok, Some(user), bind_req)
        .map_err(|e| fail(StatusCode::BAD_GATEWAY, "console", format!("{e:#}")))?
        .ok_or_else(|| {
            fail(
                StatusCode::NOT_IMPLEMENTED,
                "unsupported",
                "no virtual controllers",
            )
        })?;
    if !opened.ok && bind && opened.err.as_deref().is_some_and(vpad::bind_err::is_bind) {
        // The seat was refused with nothing made: make the pad unseated.
        opened = vpad::open(addr, slot, &tok, Some(user))
            .map_err(|e| fail(StatusCode::BAD_GATEWAY, "console", format!("{e:#}")))?
            .ok_or_else(|| {
                fail(
                    StatusCode::NOT_IMPLEMENTED,
                    "unsupported",
                    "no virtual controllers",
                )
            })?;
        opened.bound = Some(false);
    }
    if !opened.ok {
        let err = opened.err.unwrap_or_else(|| "vpad_failed".into());
        return Err(fail(
            StatusCode::CONFLICT,
            &err,
            format!("the console did not make the controller: {err}"),
        ));
    }
    Ok(Lease {
        slot,
        token: tok,
        seq: 0,
        user,
        bound: opened.bound,
        until: Instant::now(),
    })
}

fn send(addr: &str, lease: &mut Lease, state: &PadState) -> Result<(), Response> {
    lease.seq += 1;
    let item = StateItem {
        slot: lease.slot,
        token: lease.token.clone(),
        seq: lease.seq,
        state: state.clone(),
    };
    match vpad::state(addr, &item) {
        Ok(Some(a)) if a.ok => Ok(()),
        Ok(Some(a)) => {
            let err = a.err.unwrap_or_else(|| "vpad_failed".into());
            Err(fail(
                StatusCode::CONFLICT,
                &err,
                format!("the controller input was refused: {err}"),
            ))
        }
        Ok(None) => Err(fail(
            StatusCode::NOT_IMPLEMENTED,
            "unsupported",
            "no virtual controllers",
        )),
        Err(e) => Err(fail(StatusCode::BAD_GATEWAY, "console", format!("{e:#}"))),
    }
}

/// Holds `state` for `ms`, sending it again every [`RESEND`] (blocking).
fn hold(addr: &str, lease: &mut Lease, state: &PadState, ms: u64) -> Result<(), Response> {
    let end = Instant::now() + Duration::from_millis(ms);
    loop {
        send(addr, lease, state)?;
        let now = Instant::now();
        if now >= end {
            return Ok(());
        }
        std::thread::sleep(RESEND.min(end - now));
        if Instant::now() >= end {
            return Ok(());
        }
    }
}

fn close(addr: &str, lease: &Lease) {
    let _ = vpad::close(addr, lease.slot, &lease.token);
}

/// Removes the pad once its keep time has passed (one watcher per console).
fn watch(addr: String) {
    static WATCHING: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    let w = WATCHING.get_or_init(|| Mutex::new(Default::default()));
    if !w
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(addr.clone())
    {
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let _run = run_lock().lock().await;
            let expired = {
                let mut m = leases().lock().unwrap_or_else(|e| e.into_inner());
                match m.get(&addr) {
                    Some(l) if Instant::now() >= l.until => m.remove(&addr),
                    Some(_) => continue,
                    None => None,
                }
            };
            if let Some(l) = expired {
                let a = mgmt(&addr);
                let _ = tokio::task::spawn_blocking(move || close(&a, &l)).await;
            }
            // Nothing held now: stop watching (the next press starts a watcher again).
            let mut ws = w.lock().unwrap_or_else(|e| e.into_inner());
            if !leases()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(&addr)
            {
                ws.remove(&addr);
                return;
            }
        }
    });
}

/// POST /api/ps5/pad/press
pub(crate) async fn press(Json(req): Json<PadPressReq>) -> Response {
    let Some(addr) = required_addr(&req.addr) else {
        return no_addr();
    };
    let (steps, gap) = match plan(&req) {
        Ok(p) => p,
        Err(e) => return fail(StatusCode::BAD_REQUEST, "bad_request", e),
    };
    let keep = Duration::from_secs(req.keep_s.unwrap_or(DEFAULT_KEEP_S).min(MAX_KEEP_S));
    let _run = run_lock().lock().await;
    let held = leases()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&addr);
    let want_user = req.user.clone();
    let bind = req.bind;
    let a = addr.clone();
    let res = tokio::task::spawn_blocking(
        move || -> Result<(Lease, Value), (Option<Lease>, Response)> {
            let m = mgmt(&a);
            let (user, foreground) =
                resolve_user(&m, want_user.as_ref()).map_err(|r| (held.clone(), r))?;
            // A held pad for another user is replaced; the same user's is reused.
            let (mut lease, made) = match held {
                Some(l) if l.user == user => (l, false),
                other => {
                    if let Some(l) = other {
                        close(&m, &l);
                    }
                    (
                        open(&m, user, foreground, bind).map_err(|r| (None, r))?,
                        true,
                    )
                }
            };
            let started = Instant::now();
            let mut sent = 0usize;
            for (state, ms) in &steps {
                if let Err(r) = hold(&m, &mut lease, state, *ms) {
                    let _ = send(&m, &mut lease, &PadState::NEUTRAL);
                    return Err((Some(lease), r));
                }
                sent += 1;
                if let Err(r) = hold(&m, &mut lease, &PadState::NEUTRAL, gap.max(1)) {
                    return Err((Some(lease), r));
                }
            }
            let body = json!({
                "ok": true,
                "slot": lease.slot,
                "player": lease.slot,
                "user": lease.user,
                "bound": lease.bound,
                "new_pad": made,
                "steps": sent,
                "took_ms": started.elapsed().as_millis() as u64,
            });
            Ok((lease, body))
        },
    )
    .await;
    let (lease, mut body) = match res {
        Ok(Ok(x)) => x,
        Ok(Err((lease, r))) => {
            if let Some(mut l) = lease {
                l.until = Instant::now() + keep;
                leases()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(addr.clone(), l);
                watch(addr);
            }
            return r;
        }
        Err(e) => {
            return fail(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                format!("task: {e}"),
            )
        }
    };
    let mut lease = lease;
    lease.until = Instant::now() + keep;
    body["kept_s"] = keep.as_secs().into();
    leases()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(addr.clone(), lease);
    watch(addr);
    Json(body).into_response()
}

#[derive(Deserialize)]
pub(crate) struct PadReleaseReq {
    #[serde(default, alias = "console", alias = "host")]
    addr: String,
}

/// POST /api/ps5/pad/release
pub(crate) async fn release(Json(req): Json<PadReleaseReq>) -> Response {
    let Some(addr) = required_addr(&req.addr) else {
        return no_addr();
    };
    let _run = run_lock().lock().await;
    let held = leases()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&addr);
    let Some(l) = held else {
        return Json(json!({"ok": true, "removed": false})).into_response();
    };
    let slot = l.slot;
    let m = mgmt(&addr);
    let _ = tokio::task::spawn_blocking(move || close(&m, &l)).await;
    Json(json!({"ok": true, "removed": true, "slot": slot})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(v: Value) -> PadPressReq {
        serde_json::from_value(v).unwrap()
    }

    fn user(id: u32, name: &str, foreground: bool) -> ConsoleUser {
        ConsoleUser {
            id,
            name: name.into(),
            foreground,
        }
    }

    #[test]
    fn nobody_in_front_falls_back_to_the_only_signed_in_user() {
        // The Fat (13.60) answered user.list with one user and nobody in front until a controller
        // was used; console_pad and registry_snapshot refused with no_user.
        let one = [user(353, "Ann", false)];
        assert_eq!(pick_user(&one, None).map(|u| u.id), Some(353));
        let fg = PadUser::Name("foreground".into());
        assert_eq!(pick_user(&one, Some(&fg)).map(|u| u.id), Some(353));
        // Two users and nobody in front: no guess.
        let two = [user(1, "Ann", false), user(2, "Bob", false)];
        assert!(pick_user(&two, None).is_none());
        // The one in front wins over the others.
        let front = [user(1, "Ann", false), user(2, "Bob", true)];
        assert_eq!(pick_user(&front, None).map(|u| u.id), Some(2));
        // A named user is never replaced by the fallback.
        let other = PadUser::Name("Cat".into());
        assert!(pick_user(&one, Some(&other)).is_none());
        assert!(front_user(&[]).is_none());
    }

    #[test]
    fn axes_and_triggers_map_to_bytes() {
        assert_eq!(axis(0.0), 128);
        assert_eq!(axis(-1.0), 0);
        assert_eq!(axis(1.0), 255);
        assert_eq!(axis(f64::NAN), 128);
        assert_eq!(trigger(1.0), 255);
        assert_eq!(trigger(-3.0), 0);
    }

    #[test]
    fn one_step_at_the_top_level() {
        let r = req(
            json!({"addr": "1.2.3.4", "buttons": ["cross", "l1"], "left": [1.0, 0.0], "r2": 1.0, "duration_ms": 250}),
        );
        let (steps, gap) = plan(&r).unwrap();
        assert_eq!(steps.len(), 1);
        let (s, ms) = &steps[0];
        assert_eq!(*ms, 250);
        assert_eq!(gap, 100);
        assert_eq!(s.buttons, button::CROSS | button::L1 | button::R2);
        assert_eq!((s.lx, s.ly, s.r2), (255, 128, 255));
    }

    #[test]
    fn sequences_are_bounded_and_names_checked() {
        let r = req(
            json!({"addr": "a", "steps": [{"buttons": ["down"]}, {"buttons": ["cross"], "duration_ms": 50}], "gap_ms": 200}),
        );
        let (steps, gap) = plan(&r).unwrap();
        assert_eq!(steps.len(), 2);
        assert_eq!(gap, 200);
        assert_eq!(steps[0].1, 100);
        assert!(plan(&req(json!({"addr": "a", "buttons": ["jump"]}))).is_err());
        let long: Vec<Value> = (0..20).map(|_| json!({"duration_ms": 5000})).collect();
        assert!(plan(&req(json!({"addr": "a", "steps": long}))).is_err());
        let many: Vec<Value> = (0..65).map(|_| json!({})).collect();
        assert!(plan(&req(json!({"addr": "a", "steps": many}))).is_err());
    }

    #[test]
    fn free_slot_takes_the_highest_free_place() {
        let s = json!({"ok": true, "slots": [{"slot": 2, "open": false}, {"slot": 3, "open": false}, {"slot": 4, "open": true}]});
        assert_eq!(free_slot(&s), Some(3));
        let full = json!({"ok": true, "slots": [{"slot": 2, "open": true}, {"slot": 3, "open": true}, {"slot": 4, "open": true}]});
        assert_eq!(free_slot(&full), None);
    }

    #[test]
    fn users_parse_by_id_or_name() {
        let r = req(json!({"addr": "a", "user": 353137057}));
        assert!(matches!(r.user, Some(PadUser::Id(353137057))));
        let r = req(json!({"addr": "a", "user": "Player"}));
        assert!(matches!(r.user, Some(PadUser::Name(_))));
    }
}
