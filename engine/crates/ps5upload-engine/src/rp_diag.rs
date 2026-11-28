//! What Remote Play sends the console's controller, and how the last pairings went: for a bug
//! report (`rp_stream_api::diag_summary`), the log, and an agent (`GET /api/ps5/rp/controller`,
//! `GET /api/ps5/rp/pair/attempts`, MCP `rp_controller` and `rp_pair_attempts`).
//!
//! Two field reports were slow to pin down without this: L2/R2 reaching the PS5 as 0 or 255 only
//! (the page read a trigger the browser called "pressed" as pulled all the way), and pairing
//! refused with 80108b03 on a PS5 whose user was not signed in. Here each controller's last state
//! and its trigger peaks show the first at a glance ("half-press L2: did 128 arrive?"), and each
//! pairing try keeps its code, reason and what the console last said about its user and Remote
//! Play switch.
//!
//! Kept in memory only, and only read when asked: the controller's few fields are updated in place
//! as input comes (no log line, no background work); a pairing try logs one line and the last 5
//! are kept. Never a PIN, a key or an account id: a pairing's error text is scrubbed of anything
//! that could be one before it is kept or logged ([`scrub`]).

use std::collections::{BTreeMap, VecDeque};
use std::sync::{LazyLock, Mutex};
use std::time::Instant;

use ps5upload_core::rp_stream::{button, ControllerState};
use serde_json::{json, Value};

// ── Controller ─────────────────────────────────────────────────────────────────────────────

/// One controller's latest state in a session, and how far its triggers went.
#[derive(Debug, Clone)]
struct Seen {
    state: ControllerState,
    peak_l2: u8,
    peak_r2: u8,
    /// The trigger levels seen other than 0 and 255, up to [`LEVELS_KEPT`]: none after pulls
    /// means the triggers arrive as a button would.
    between: Vec<u8>,
    /// Pulls seen (a trigger going from 0 to more).
    pulls: u32,
    updates: u64,
    at: Instant,
    /// Let go (the controller left), not just at rest.
    gone: bool,
}

const LEVELS_KEPT: usize = 8;
/// Controllers kept per session. Each phone connection is a source of its own (a new id on every
/// reconnect), so a long session, or a phone that keeps connecting, would add one each time: past
/// this many, the one gone the longest (else the one quiet the longest) makes room.
const SOURCES_KEPT: usize = 16;

impl Seen {
    fn new(state: ControllerState) -> Self {
        let mut s = Seen {
            state: ControllerState::default(),
            peak_l2: 0,
            peak_r2: 0,
            between: Vec::new(),
            pulls: 0,
            updates: 0,
            at: Instant::now(),
            gone: false,
        };
        s.take(state);
        s
    }

    fn take(&mut self, state: ControllerState) {
        let prev = self.state;
        for (was, now) in [(prev.l2, state.l2), (prev.r2, state.r2)] {
            if was == 0 && now > 0 {
                self.pulls = self.pulls.saturating_add(1);
            }
            if now > 0
                && now < 255
                && !self.between.contains(&now)
                && self.between.len() < LEVELS_KEPT
            {
                self.between.push(now);
            }
        }
        self.peak_l2 = self.peak_l2.max(state.l2);
        self.peak_r2 = self.peak_r2.max(state.r2);
        self.state = state;
        self.updates += 1;
        self.at = Instant::now();
        self.gone = false;
    }

    /// Whether the triggers came through as analog: true once a level between 0 and 255 came,
    /// false after a few pulls that were all 0 or 255, null before that.
    fn analog(&self) -> Value {
        if !self.between.is_empty() {
            Value::Bool(true)
        } else if self.pulls >= 3 {
            Value::Bool(false)
        } else {
            Value::Null
        }
    }

    fn json(&self) -> Value {
        json!({
            "state": state_json(&self.state),
            "peak_l2": self.peak_l2,
            "peak_r2": self.peak_r2,
            "trigger_pulls": self.pulls,
            "trigger_levels_between": self.between,
            "triggers_analog": self.analog(),
            "updates": self.updates,
            "age_ms": self.at.elapsed().as_millis() as u64,
            "gone": self.gone,
        })
    }
}

const BUTTON_NAMES: [(u32, &str); 16] = [
    (button::CROSS, "cross"),
    (button::CIRCLE, "circle"),
    (button::SQUARE, "square"),
    (button::TRIANGLE, "triangle"),
    (button::DPAD_UP, "up"),
    (button::DPAD_DOWN, "down"),
    (button::DPAD_LEFT, "left"),
    (button::DPAD_RIGHT, "right"),
    (button::L1, "l1"),
    (button::R1, "r1"),
    (button::L3, "l3"),
    (button::R3, "r3"),
    (button::OPTIONS, "options"),
    (button::SHARE, "create"),
    (button::TOUCHPAD, "touchpad"),
    (button::PS, "ps"),
];

/// A controller state as an agent reads it: the buttons by name, triggers 0-255, sticks.
pub(crate) fn state_json(s: &ControllerState) -> Value {
    let pressed: Vec<&str> = BUTTON_NAMES
        .iter()
        .filter(|(bit, _)| s.buttons & bit != 0)
        .map(|(_, n)| *n)
        .collect();
    json!({
        "buttons": s.buttons,
        "pressed": pressed,
        "l2": s.l2,
        "r2": s.r2,
        "lx": s.lx,
        "ly": s.ly,
        "rx": s.rx,
        "ry": s.ry,
        "touch": s.touch.is_some(),
    })
}

#[derive(Default)]
struct PadDiag {
    session: u64,
    host: String,
    /// By source (the page 0, phones 1 and up, a guest, automation): see `rp_stream_api`.
    sources: BTreeMap<u64, Seen>,
    /// What the console was sent: every controller merged.
    sent: Option<Seen>,
    /// What the page says feeds its controller (see [`page_from`]).
    page_from: Option<Value>,
}

static PADS: LazyLock<Mutex<PadDiag>> = LazyLock::new(|| Mutex::new(PadDiag::default()));

fn pads_for(g: &mut PadDiag, session: u64, host: &str) {
    if g.session != session {
        *g = PadDiag {
            session,
            host: host.to_string(),
            ..PadDiag::default()
        };
    }
}

/// A controller of session `session` changed (`None`: it left); `merged` is what the console
/// gets. A few fields updated in place: nothing logged, nothing allocated once a source is known.
pub(crate) fn pad_seen(
    session: u64,
    host: &str,
    source: u64,
    state: Option<&ControllerState>,
    merged: &ControllerState,
) {
    if let Ok(mut g) = PADS.lock() {
        pad_seen_in(&mut g, session, host, source, state, merged);
    }
}

fn pad_seen_in(
    g: &mut PadDiag,
    session: u64,
    host: &str,
    source: u64,
    state: Option<&ControllerState>,
    merged: &ControllerState,
) {
    pads_for(g, session, host);
    match state {
        Some(s) => match g.sources.get_mut(&source) {
            Some(seen) => seen.take(*s),
            None => {
                if g.sources.len() >= SOURCES_KEPT {
                    let oldest = g
                        .sources
                        .iter()
                        .min_by_key(|(_, x)| (!x.gone, x.at))
                        .map(|(k, _)| *k);
                    if let Some(k) = oldest {
                        g.sources.remove(&k);
                    }
                }
                g.sources.insert(source, Seen::new(*s));
            }
        },
        None => {
            if let Some(seen) = g.sources.get_mut(&source) {
                seen.take(ControllerState::default());
                seen.gone = true;
            }
        }
    }
    match g.sent.as_mut() {
        Some(seen) => seen.take(*merged),
        None => g.sent = Some(Seen::new(*merged)),
    }
}

fn short(v: Option<&Value>, max: usize) -> Option<String> {
    v.and_then(Value::as_str)
        .map(|s| s.chars().take(max).collect::<String>())
        .filter(|s| !s.is_empty())
}

/// What the page says feeds its controller: `{inputs: [...], pads: [{id, mapping, profile,
/// reader, axes, buttons, rest_end}]}` (lib/remotePlayStream.ts `padFrom`), sent only when it
/// changes. Only those fields are kept, short; nothing is logged.
pub(crate) fn page_from(session: u64, host: &str, v: &Value) {
    if let Ok(mut g) = PADS.lock() {
        page_from_in(&mut g, session, host, v);
    }
}

fn page_from_in(g: &mut PadDiag, session: u64, host: &str, v: &Value) {
    const INPUTS: [&str; 6] = [
        "controller",
        "keys",
        "touch",
        "phone",
        "controls",
        "touchpad",
    ];
    let inputs: Vec<&str> = v
        .get("inputs")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .filter_map(|s| INPUTS.iter().find(|k| **k == s).copied())
                .collect()
        })
        .unwrap_or_default();
    let pads: Vec<Value> = v
        .get("pads")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .take(4)
                .map(|p| {
                    // How many axes and buttons it reports (a count, capped), and the axes read
                    // as centered for resting at an end ("2,3": digits and commas only).
                    let count = |k: &str| p.get(k).and_then(Value::as_u64).map(|n| n.min(255));
                    let rest_end = short(p.get("rest_end"), 24)
                        .filter(|s| s.chars().all(|c| c.is_ascii_digit() || c == ','));
                    json!({
                        "id": short(p.get("id"), 96),
                        "mapping": short(p.get("mapping"), 16),
                        "profile": short(p.get("profile"), 16),
                        "reader": short(p.get("reader"), 16),
                        "axes": count("axes"),
                        "buttons": count("buttons"),
                        "rest_end": rest_end,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    pads_for(g, session, host);
    g.page_from = Some(json!({ "inputs": inputs, "pads": pads }));
}

/// The controllers of the running session, or of the last one when `running` is not its id.
/// `label` names a source (`page`, `phone 1`, `guest`, `automation`).
pub(crate) fn controller_json(running: Option<u64>, label: fn(u64) -> String) -> Value {
    match PADS.lock() {
        Ok(g) => controller_json_in(&g, running, label),
        Err(_) => json!({ "session": null, "running": false, "sources": [] }),
    }
}

fn controller_json_in(g: &PadDiag, running: Option<u64>, label: fn(u64) -> String) -> Value {
    let live = running == Some(g.session);
    if g.session == 0 {
        return json!({ "session": null, "running": false, "sources": [] });
    }
    let sources: Vec<Value> = g
        .sources
        .iter()
        .map(|(id, s)| {
            let mut v = s.json();
            v["source"] = label(*id).into();
            if *id == 0 {
                v["from"] = g.page_from.clone().unwrap_or(Value::Null);
            }
            v
        })
        .collect();
    json!({
        "session": g.session,
        "host": g.host,
        "running": live,
        "sent": g.sent.as_ref().map(Seen::json),
        "sources": sources,
    })
}

// ── Pairing ────────────────────────────────────────────────────────────────────────────────

/// What the console last said about Remote Play and its user, by console (remoteplay readiness).
#[derive(Debug, Clone)]
struct ConsoleSeen {
    at_unix_ms: u64,
    v: Value,
}

static READINESS: LazyLock<Mutex<BTreeMap<String, ConsoleSeen>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

static ATTEMPTS: LazyLock<Mutex<VecDeque<Value>>> = LazyLock::new(|| Mutex::new(VecDeque::new()));

/// The pairing tries kept.
const ATTEMPTS_KEPT: usize = 5;

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn host_key(host: &str) -> String {
    crate::console_snapshot::host_key(host)
}

/// The console answered a readiness check: kept (its switches and how a user was found, never the
/// account id) for the next pairing try's record, and logged when it says something new about the
/// console's user, so a bug report shows what Play's setup was reading (#864).
pub(crate) fn readiness_seen(addr: &str, r: &ps5upload_core::remoteplay::RemotePlayReadiness) {
    let v = readiness_json(r);
    let changed = if let Ok(mut g) = READINESS.lock() {
        let key = host_key(addr);
        let changed = g.get(&key).map(|c| c.v != v).unwrap_or(true);
        g.insert(
            key,
            ConsoleSeen {
                at_unix_ms: unix_ms(),
                v: v.clone(),
            },
        );
        changed
    } else {
        false
    };
    if changed {
        crate::log_at!(Info, "rp", "readiness: {addr}: {v}");
    }
}

/// What a readiness answer says about the user and Remote Play, with the helper's raw codes and
/// never the account id. `user_found` is the user pairing would use (one with an account id);
/// `user_signed_in` is anyone signed in at all.
fn readiness_json(r: &ps5upload_core::remoteplay::RemotePlayReadiness) -> Value {
    let hex = |c: Option<u32>| c.map(|c| format!("0x{c:08x}"));
    json!({
        "remote_play_on": r.service_enabled != 0,
        "user_allowed": r.user_enabled != 0,
        "user_signed_in": r.user_signed_in(),
        "user_found": r.account_uid > 0,
        "user_in_front": r.foreground_uid > 0,
        "user_found_via": r.account_via,
        "account_type": r.account_type,
        "has_account_id": r.account_id_raw != 0,
        "foreground_uid": format!("0x{:08x}", r.foreground_uid as u32),
        "account_uid": format!("0x{:08x}", r.account_uid as u32),
        "user_slot": r.user_slot,
        "signed_in_slot": r.signed_in_slot,
        "login_count": r.login_count,
        "fg_rc": hex(r.fg_rc),
        "login_rc": hex(r.login_rc),
        "registry_readable": r.registry_err == 0,
        "registry_err": format!("0x{:08x}", r.registry_err),
        // When the console booted (its own clock): a restart between two lines shows here.
        "boot_time_sec": r.boot_time_sec,
        // Every user in the registry, raw: slot, user id, account id set, type "np", login_flag,
        // user_status, NP_sub_account, online id set. A user gone after a restart, or one the
        // console does not treat as signed in, is told apart by these (#971, #990).
        "slots": r.slots.as_ref().map(|slots| {
            slots
                .iter()
                .map(|s| {
                    json!({
                        "slot": s.slot,
                        "uid": format!("0x{:08x}", s.uid as u32),
                        "account_id_set": s.acct != 0,
                        "type_np": s.np != 0,
                        "login_flag": format!("0x{:x}", s.lf as u32),
                        "user_status": s.us,
                        "np_sub_account": s.sf,
                        "online_id_set": s.oid != 0,
                    })
                })
                .collect::<Vec<_>>()
        }),
    })
}

/// The sign-in state last logged, by console and user: logged again only when it changes.
static NP_STATES: LazyLock<Mutex<BTreeMap<String, Value>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

/// The console answered what it holds of a user's PlayStation Network sign-in (the offline
/// sign-in's files and settings): logged when it says something new, so a bug report shows what
/// Play's sign-in step was reading and which part was missing (#971, #990). Never the online id.
pub(crate) fn np_state_seen(addr: &str, s: &ps5upload_core::profile::NpState) {
    let v = np_state_json(s);
    let key = format!("{}|{}", host_key(addr), s.uid);
    let changed = match NP_STATES.lock() {
        Ok(mut g) => {
            let changed = g.get(&key) != Some(&v);
            if changed {
                g.insert(key, v.clone());
            }
            changed
        }
        Err(_) => false,
    };
    if changed {
        crate::log_at!(Info, "rp", "sign-in state: {addr}: {v}");
    }
}

fn np_state_json(s: &ps5upload_core::profile::NpState) -> Value {
    json!({
        "slot": s.slot,
        "uid": format!("0x{:08x}", s.uid),
        "online_id_set": !s.online_id.trim().is_empty(),
        "auth_dat": s.auth_dat,
        "config_dat": s.config_dat,
        "np_sub_account": s.sub_account,
        "login_flag": s.login_flag.map(|f| format!("0x{:x}", f as u32)),
        "offline_adult": s.offline_adult,
        "template_birth_date": s.dob == "1983-04-12",
        "backup_kept": s.backup,
        "backup_slot": s.backup_slot,
    })
}

/// `text` with anything that could be a PIN or a key taken out: runs of 6 or more digits, and of
/// 16 or more hex digits. Codes (80108b03), ports and addresses stay.
pub(crate) fn scrub(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_hexdigit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_hexdigit() {
                i += 1;
            }
            let run = &chars[start..i];
            let digits_only = run.iter().all(char::is_ascii_digit);
            if run.len() >= 16 || (digits_only && run.len() >= 6) {
                out.push('…');
            } else {
                out.extend(run);
            }
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

/// The console's refusal code in a pairing error (`reason 80108b03`), lower case.
pub(crate) fn refusal_code(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let at = lower.find("80108b")?;
    let code: String = lower[at..].chars().take(8).collect();
    (code.len() == 8 && code.chars().all(|c| c.is_ascii_hexdigit())).then_some(code)
}

/// A pairing try ended. `with`: "helper" (one press) or "pin" (the PIN the PS5 shows). `error`:
/// None when it paired. Logged and kept, scrubbed.
pub(crate) fn pair_attempt(host: &str, with: &str, error: Option<&str>) {
    let record = attempt_record(host, with, error);
    if let Ok(mut g) = ATTEMPTS.lock() {
        keep(&mut g, record);
    }
}

/// One pairing try as kept and logged.
fn attempt_record(host: &str, with: &str, error: Option<&str>) -> Value {
    let console = READINESS
        .lock()
        .ok()
        .and_then(|g| g.get(&host_key(host)).cloned())
        .map(|c| {
            let mut v = c.v;
            v["seen_unix_ms"] = c.at_unix_ms.into();
            v
        });
    let reason = error.map(scrub);
    let code = error.and_then(refusal_code);
    let record = json!({
        "at_unix_ms": unix_ms(),
        "host": host,
        "with": with,
        "ok": error.is_none(),
        "code": code,
        "reason": reason,
        "console": console,
    });
    match &reason {
        None => crate::log_at!(Info, "rp", "pair: {host}: paired (with {with})"),
        Some(r) => crate::log_at!(
            Warn,
            "rp",
            "pair: {host}: refused (with {with}){}: {r}; console last seen: {}",
            code.as_ref().map(|c| format!(" {c}")).unwrap_or_default(),
            record["console"]
        ),
    }
    record
}

fn keep(g: &mut VecDeque<Value>, record: Value) {
    if g.len() >= ATTEMPTS_KEPT {
        g.pop_front();
    }
    g.push_back(record);
}

/// The last pairing tries, newest last.
pub(crate) fn pair_attempts() -> Vec<Value> {
    ATTEMPTS
        .lock()
        .map(|g| g.iter().cloned().collect())
        .unwrap_or_default()
}

/// `GET /api/ps5/rp/pair/attempts` — the last pairing tries (at most 5, newest last): when, which
/// console, with the helper or the PS5's PIN, whether it paired, the console's refusal code and
/// reason, and what the console last said about its user and Remote Play switch. Never a PIN or
/// a key.
pub(crate) async fn pair_attempts_handler() -> axum::Json<Value> {
    axum::Json(json!({ "attempts": pair_attempts() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(n: u64) -> String {
        if n == 0 {
            "page".into()
        } else {
            format!("phone {n}")
        }
    }

    fn st(l2: u8, r2: u8) -> ControllerState {
        ControllerState {
            l2,
            r2,
            ..ControllerState::default()
        }
    }

    #[test]
    fn a_half_pulled_trigger_shows_as_half_and_analog() {
        let mut g = PadDiag::default();
        pad_seen_in(&mut g, 7, "ps5", 0, Some(&st(128, 0)), &st(128, 0));
        pad_seen_in(&mut g, 7, "ps5", 0, Some(&st(0, 0)), &st(0, 0));
        let v = controller_json_in(&g, Some(7), label);
        assert_eq!(v["session"], 7);
        assert_eq!(v["running"], true);
        let page = &v["sources"][0];
        assert_eq!(page["source"], "page");
        assert_eq!(page["peak_l2"], 128);
        assert_eq!(page["triggers_analog"], true);
        assert_eq!(v["sent"]["peak_l2"], 128);
        // Another session starts afresh.
        pad_seen_in(&mut g, 8, "ps5", 0, Some(&st(0, 0)), &st(0, 0));
        assert_eq!(
            controller_json_in(&g, Some(8), label)["sources"][0]["peak_l2"],
            0
        );
        assert_eq!(controller_json_in(&g, None, label)["running"], false);
    }

    #[test]
    fn triggers_that_only_reach_0_or_255_are_called_out() {
        let mut g = PadDiag::default();
        for _ in 0..3 {
            pad_seen_in(&mut g, 2, "ps5", 0, Some(&st(255, 0)), &st(255, 0));
            pad_seen_in(&mut g, 2, "ps5", 0, Some(&st(0, 0)), &st(0, 0));
        }
        let v = controller_json_in(&g, None, label);
        assert_eq!(v["sources"][0]["triggers_analog"], false);
        assert_eq!(v["sources"][0]["trigger_pulls"], 3);
        // A controller that leaves is let go, and says so.
        pad_seen_in(&mut g, 2, "ps5", 1, Some(&st(0, 40)), &st(0, 40));
        pad_seen_in(&mut g, 2, "ps5", 1, None, &st(0, 0));
        let v = controller_json_in(&g, Some(2), label);
        let phone = v["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["source"] == "phone 1")
            .unwrap()
            .clone();
        assert_eq!(phone["gone"], true);
        assert_eq!(phone["peak_r2"], 40);
        assert_eq!(phone["state"]["r2"], 0);
    }

    /// A phone that keeps connecting is a new source each time: the list stays short, the
    /// controllers still there stay in it, and the newest is always in.
    #[test]
    fn a_phone_that_keeps_connecting_does_not_grow_the_list() {
        let mut g = PadDiag::default();
        pad_seen_in(&mut g, 3, "ps5", 0, Some(&st(0, 0)), &st(0, 0));
        for n in 1..=1000u64 {
            pad_seen_in(&mut g, 3, "ps5", n, Some(&st(0, 9)), &st(0, 9));
            pad_seen_in(&mut g, 3, "ps5", n, None, &st(0, 0));
        }
        assert_eq!(g.sources.len(), SOURCES_KEPT);
        assert!(g.sources.contains_key(&0), "the page, still there, stays");
        assert!(g.sources.contains_key(&1000));
        // With none gone, the quietest makes room.
        let mut g = PadDiag::default();
        for n in 0..=SOURCES_KEPT as u64 {
            pad_seen_in(&mut g, 3, "ps5", n, Some(&st(0, 0)), &st(0, 0));
        }
        assert_eq!(g.sources.len(), SOURCES_KEPT);
        assert!(!g.sources.contains_key(&0));
    }

    #[test]
    fn nothing_seen_yet_reads_as_no_session() {
        let v = controller_json_in(&PadDiag::default(), None, label);
        assert_eq!(v["session"], Value::Null);
        assert_eq!(v["sources"], json!([]));
    }

    #[test]
    fn the_page_says_what_feeds_its_controller_and_nothing_else_is_kept() {
        let mut g = PadDiag::default();
        page_from_in(
            &mut g,
            3,
            "ps5",
            &json!({
                "inputs": ["controller", "keys", "secret"],
                "pads": [{"id": "DualSense (app)", "mapping": "standard", "profile": "standard",
                          "reader": "native", "extra": "x"},
                         {"id": "Controller", "mapping": "none", "profile": "guess",
                          "reader": "browser", "axes": 6, "buttons": 9000, "rest_end": "2,5"},
                         {"id": "Odd", "axes": "six", "rest_end": "2; drop"}],
                "other": 1,
            }),
        );
        pad_seen_in(&mut g, 3, "ps5", 0, Some(&st(1, 0)), &st(1, 0));
        let v = controller_json_in(&g, Some(3), label);
        let from = &v["sources"][0]["from"];
        assert_eq!(from["inputs"], json!(["controller", "keys"]));
        assert_eq!(from["pads"][0]["reader"], "native");
        // How many axes and buttons, and the axes read as centered for resting at an end.
        assert_eq!(from["pads"][1]["mapping"], "none");
        assert_eq!(from["pads"][1]["axes"], 6);
        assert_eq!(from["pads"][1]["buttons"], 255);
        assert_eq!(from["pads"][1]["rest_end"], "2,5");
        assert_eq!(from["pads"][2]["axes"], Value::Null);
        assert_eq!(from["pads"][2]["rest_end"], Value::Null);
        assert!(from["pads"][0].get("extra").is_none());
        assert!(from.get("other").is_none());
    }

    #[test]
    fn buttons_are_named() {
        let v = state_json(&ControllerState {
            buttons: button::CROSS | button::R1,
            ..ControllerState::default()
        });
        assert_eq!(v["pressed"], json!(["cross", "r1"]));
    }

    #[test]
    fn a_pairing_try_keeps_its_code_and_what_the_console_said_never_a_pin_or_key() {
        let host = "192.0.2.77";
        let r: ps5upload_core::remoteplay::RemotePlayReadiness = serde_json::from_value(json!({
            "service_enabled": 1,
            "user_enabled": 1,
            "account_uid": -1,
            "foreground_uid": -1,
            "account_via": "none",
            "account_id_b64": "AAAAAAAAAAA=",
        }))
        .unwrap();
        readiness_seen(host, &r);
        let err = "registration failed (HTTP 403): Remote Play isn't ready (reason 80108b03); \
                   PIN 12345678 key 0123456789abcdef0123";
        let rec = attempt_record(host, "helper", Some(err));
        assert_eq!(rec["code"], "80108b03");
        assert_eq!(rec["ok"], false);
        assert_eq!(rec["with"], "helper");
        assert_eq!(rec["console"]["user_found"], false);
        assert_eq!(rec["console"]["remote_play_on"], true);
        let text = rec.to_string();
        assert!(!text.contains("12345678"), "{text}");
        assert!(!text.contains("0123456789abcdef"), "{text}");
        assert!(!text.contains("AAAAAAAAAAA"), "{text}");
        assert!(text.contains("HTTP 403"), "{text}");
        // A console never checked: nothing to say about it.
        assert_eq!(
            attempt_record("192.0.2.78", "pin", None)["console"],
            Value::Null
        );
    }

    #[test]
    fn a_signed_in_user_without_an_account_id_reads_as_signed_in() {
        // #864: an offline user with no account id yet. The helper finds no account to pair
        // with (account_uid 0), but the user is signed in and in front.
        let r: ps5upload_core::remoteplay::RemotePlayReadiness = serde_json::from_value(json!({
            "foreground_uid": 0x1000_0001,
            "account_uid": 0,
            "account_via": "none",
            "user_slot": -1,
            "fg_rc": 0,
            "login_rc": 0,
            "login_count": 1,
            "signed_in_slot": 1,
        }))
        .unwrap();
        let v = readiness_json(&r);
        assert_eq!(v["user_signed_in"], true);
        assert_eq!(v["user_found"], false);
        assert_eq!(v["user_in_front"], true);
        assert_eq!(v["foreground_uid"], "0x10000001");
        assert_eq!(v["fg_rc"], "0x00000000");
        // An error from the console is kept as its code, not read as nobody.
        let r: ps5upload_core::remoteplay::RemotePlayReadiness = serde_json::from_value(json!({
            "foreground_uid": -1,
            "account_uid": 0,
            "fg_rc": 0x8096_0002u32,
            "login_rc": 0x8096_0002u32,
            "login_count": -1,
        }))
        .unwrap();
        let v = readiness_json(&r);
        assert_eq!(v["user_signed_in"], false);
        assert_eq!(v["fg_rc"], "0x80960002");
        assert_eq!(v["foreground_uid"], "0xffffffff");
        // An older helper: no codes, nothing claimed.
        let r: ps5upload_core::remoteplay::RemotePlayReadiness =
            serde_json::from_value(json!({ "foreground_uid": -1, "account_uid": 0 })).unwrap();
        let v = readiness_json(&r);
        assert_eq!(v["fg_rc"], Value::Null);
        assert_eq!(v["login_count"], Value::Null);
        assert_eq!(v["slots"], Value::Null);
        assert_eq!(v["boot_time_sec"], Value::Null);
    }

    #[test]
    fn every_registry_user_and_the_boot_time_are_kept_without_names_or_ids() {
        // #971: the console's first user in slot 1 with no account, a new user in slot 2 the
        // offline sign-in was run for. What the helper answers, as it sends it.
        let r: ps5upload_core::remoteplay::RemotePlayReadiness = serde_json::from_str(
            r#"{"fw_magic":325058560,"has_per_user":1,"foreground_uid":334293733,
                "account_uid":334293733,"account_via":"foreground","user_slot":2,
                "account_id_b64":"eFY0EgAAAAA=","account_id_raw":305419896,"account_type":"np",
                "service_enabled":1,"user_enabled":1,"symbols_ok":1,"registry_err":0,"fg_rc":0,
                "login_rc":0,"login_count":1,"signed_in_slot":2,"boot_time_sec":1795882000,
                "slots":[{"slot":1,"uid":334293724,"acct":0,"np":0,"lf":0,"us":0,"sf":-1,"oid":0},
                         {"slot":2,"uid":334293733,"acct":1,"np":1,"lf":4098,"us":0,"sf":2,"oid":1}]}"#,
        )
        .unwrap();
        let v = readiness_json(&r);
        assert_eq!(v["boot_time_sec"], 1795882000u64);
        assert_eq!(v["slots"][0]["uid"], "0x13eceadc");
        assert_eq!(v["slots"][0]["account_id_set"], false);
        assert_eq!(v["slots"][1]["slot"], 2);
        assert_eq!(v["slots"][1]["type_np"], true);
        assert_eq!(v["slots"][1]["login_flag"], "0x1002");
        assert_eq!(v["slots"][1]["np_sub_account"], 2);
        assert_eq!(v["slots"][1]["online_id_set"], true);
        let text = v.to_string();
        assert!(!text.contains("eFY0"), "{text}");
        assert!(!text.contains("305419896"), "{text}");
    }

    #[test]
    fn a_sign_in_state_is_logged_as_what_is_there_never_the_online_id() {
        let s: ps5upload_core::profile::NpState = serde_json::from_value(json!({
            "ok": true, "slot": 2, "uid": 334293733u32, "backup": true, "backup_slot": 2,
            "online_id": "User1", "dob": "1983-04-12", "auth_dat": true, "config_dat": false,
            "sub_account": 2, "offline_adult": 0, "age": 38, "login_flag": 4098,
        }))
        .unwrap();
        let v = np_state_json(&s);
        assert_eq!(v["online_id_set"], true);
        assert_eq!(v["auth_dat"], true);
        assert_eq!(v["config_dat"], false);
        assert_eq!(v["login_flag"], "0x1002");
        assert_eq!(v["uid"], "0x13eceae5");
        assert_eq!(v["template_birth_date"], true);
        assert!(!v.to_string().contains("User1"));
    }

    #[test]
    fn scrub_keeps_codes_ports_and_addresses() {
        assert_eq!(
            scrub("connecting to 192.168.1.20:9295: reason 80108B03"),
            "connecting to 192.168.1.20:9295: reason 80108B03"
        );
        assert_eq!(scrub("the PIN 87654321 is wrong"), "the PIN … is wrong");
        assert_eq!(
            refusal_code("x (reason 80108B09)").as_deref(),
            Some("80108b09")
        );
        assert_eq!(refusal_code("timed out"), None);
    }

    #[test]
    fn at_most_ten_tries_are_kept() {
        let mut g = VecDeque::new();
        for n in 0..15 {
            keep(&mut g, json!(n));
        }
        assert_eq!(g.len(), ATTEMPTS_KEPT);
        assert_eq!(g.back(), Some(&json!(14)));
    }
}
