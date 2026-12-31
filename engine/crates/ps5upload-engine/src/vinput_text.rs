//! Send text to the PS5 (#1446): a line typed into whatever text field is open on the console, with
//! its virtual keyboard (`vinput`), no Remote Play stream needed.
//!
//! * `GET /api/ps5/vinput/text/setup?host=`: whether it can be done now, the layouts with what each
//!   can't type, and the one the PS5's own keyboard setting names.
//! * `POST /api/ps5/vinput/text {host, text, layout, enter?, wait?}`: starts typing.
//! * `GET /api/ps5/vinput/text?host=`: how far it is. `DELETE` stops it.
//!
//! Everything is refused before the first key: a character the layout has no key for, a line that is
//! too long, a Remote Play page that owns the console's input, a keyboard session of anyone else.
//! Opening a session takes the devices from their owner, so a session that is open is never opened
//! over; when somebody else opens one later, theirs wins and the typing ends (`vinput_taken`).
//!
//! One change per report, each answered before the next is sent: the helper applies the reports of
//! one call without a pause, and the console would miss keys that are up again at once. Whatever ends
//! the typing, every key is let go of and the session is closed; the helper does both on its own
//! when the engine goes quiet for 2 s.
//!
//! The text is a secret (it can be a password): it is not in any log line, status or refusal. A
//! refusal says where a character is, not which one.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::kbd_layout::{Key, Layout, ENTER};
use ps5upload_core::registry::{self, Item, Read, Value as RegValue};
use ps5upload_core::vinput::{self, Report, SessionOp};
use serde_json::{json, Value};

use crate::vinput_api::{host_key, link_runs, new_token, HelperPort, Port};

/// Longest line: about a minute of typing.
const MAX_CHARS: usize = 500;
/// How long each change stays before the next: two frames of the console's 60 Hz.
const STEP: Duration = Duration::from_millis(35);
/// The console needs a moment to notice a new keyboard before its first key.
const SETTLE: Duration = Duration::from_millis(800);
/// Before Enter, for the field to have taken the text; and before the keyboard goes away again.
const PAUSE: Duration = Duration::from_millis(200);
/// A key down longer than this may have started to repeat: the typing ends, saying so.
const HELD_MAX: Duration = Duration::from_millis(400);
/// The console starts its keyboard process on the first use.
const START_WAIT: Duration = Duration::from_secs(15);
const START_RETRY: Duration = Duration::from_millis(300);
/// The keyboard type setting inside a user's registry block (`KEYBOARD_type`).
const KEYBOARD_TYPE: u32 = 0x9004;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Starting,
    Typing,
    Done,
    Stopped,
    Failed,
}

impl Phase {
    fn word(self) -> &'static str {
        match self {
            Phase::Starting => "starting",
            Phase::Typing => "typing",
            Phase::Done => "done",
            Phase::Stopped => "stopped",
            Phase::Failed => "failed",
        }
    }
}

/// One console's typing. No text in here.
struct Job {
    total: usize,
    typed: AtomicUsize,
    stop: AtomicBool,
    state: Mutex<(Phase, Option<String>)>,
}

impl Job {
    fn new(total: usize) -> Self {
        Job {
            total,
            typed: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
            state: Mutex::new((Phase::Starting, None)),
        }
    }

    fn set(&self, phase: Phase, err: Option<String>) {
        *self.state.lock().unwrap_or_else(|e| e.into_inner()) = (phase, err);
    }

    fn running(&self) -> bool {
        let phase = self.state.lock().unwrap_or_else(|e| e.into_inner()).0;
        matches!(phase, Phase::Starting | Phase::Typing)
    }

    fn json(&self) -> Value {
        let (phase, err) = self.state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        json!({
            "state": phase.word(),
            "typed": self.typed.load(Ordering::Relaxed),
            "total": self.total,
            "err": err,
        })
    }
}

/// The typing of each console: the one that runs, or the last one.
fn jobs() -> MutexGuard<'static, HashMap<String, Arc<Job>>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Arc<Job>>>> = OnceLock::new();
    JOBS.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// Time, as the typing sees it (a test seam).
trait Clock {
    fn now(&self) -> Instant;
    fn sleep(&self, d: Duration);
}

struct RealClock;

impl Clock for RealClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }
}

/// Why the typing ended before its end.
#[derive(Debug, PartialEq, Eq)]
enum End {
    Stopped,
    Failed(String),
}

fn failed(err: &str) -> End {
    End::Failed(err.to_string())
}

struct Typist<'a, P: Port, C: Clock> {
    port: &'a P,
    clock: &'a C,
    host: &'a str,
    token: u64,
    job: &'a Job,
}

impl<P: Port, C: Clock> Typist<'_, P, C> {
    /// Types `keys`, then Enter when asked. Every key is let go of and the session closed, however
    /// it ends.
    fn run(&self, keys: &[Key], enter: bool) -> Result<(), End> {
        let r = self.open().and_then(|()| self.type_all(keys, enter));
        // Again when nothing is held: after a lost answer nobody knows what the console took. With
        // somebody else's session these are refused and change nothing.
        let _ = self.port.report(self.host, self.token, &[Report::RELEASED]);
        if r.is_ok() {
            self.clock.sleep(PAUSE);
        }
        let _ = self.port.session(self.host, SessionOp::Close, self.token);
        r
    }

    fn stopped(&self) -> Result<(), End> {
        if self.job.stop.load(Ordering::Relaxed) {
            return Err(End::Stopped);
        }
        Ok(())
    }

    fn open(&self) -> Result<(), End> {
        let until = self.clock.now() + START_WAIT;
        let want = SessionOp::Open {
            mouse: false,
            keyboard: true,
        };
        loop {
            self.stopped()?;
            match self.port.session(self.host, want, self.token) {
                Ok(Some(s)) if s.open && s.keyboard => return Ok(()),
                Ok(Some(s)) => {
                    let err = s.err.as_deref().unwrap_or("vinput_failed");
                    if err != "vinput_starting" || self.clock.now() >= until {
                        return Err(failed(err));
                    }
                }
                Ok(None) => return Err(failed("vinput_helper_old")),
                Err(_) => return Err(failed("unreachable")),
            }
            self.clock.sleep(START_RETRY);
        }
    }

    fn type_all(&self, keys: &[Key], enter: bool) -> Result<(), End> {
        self.job.set(Phase::Typing, None);
        self.clock.sleep(SETTLE);
        for &k in keys {
            self.stopped()?;
            self.press(k)?;
            self.job.typed.fetch_add(1, Ordering::Relaxed);
        }
        if enter {
            self.clock.sleep(PAUSE);
            self.stopped()?;
            self.press(Key {
                mods: 0,
                usage: ENTER,
            })?;
        }
        Ok(())
    }

    /// Modifiers down, the key down, the key up, modifiers up: as a hand does it.
    fn press(&self, k: Key) -> Result<(), End> {
        if k.mods != 0 {
            self.hold(k.mods, 0)?;
        }
        let down = self.clock.now();
        self.hold(k.mods, k.usage)?;
        self.send(k.mods, 0)?;
        // The up was answered: the key was down at most this long.
        let held = self.clock.now().duration_since(down);
        self.clock.sleep(STEP);
        if k.mods != 0 {
            self.hold(0, 0)?;
        }
        if held > HELD_MAX {
            return Err(failed("too_slow"));
        }
        Ok(())
    }

    fn hold(&self, mods: u8, usage: u8) -> Result<(), End> {
        self.send(mods, usage)?;
        self.clock.sleep(STEP);
        Ok(())
    }

    fn send(&self, mods: u8, usage: u8) -> Result<(), End> {
        let mut r = Report {
            mods,
            ..Report::RELEASED
        };
        r.keys[0] = usage;
        match self.port.report(self.host, self.token, &[r]) {
            Ok(Some(a)) if a.ok => Ok(()),
            Ok(Some(a)) => Err(failed(match a.err.as_deref() {
                Some("vinput_not_owner") => "vinput_taken",
                Some(e) => e,
                None => "vinput_failed",
            })),
            Ok(None) => Err(failed("vinput_helper_old")),
            Err(_) => Err(failed("unreachable")),
        }
    }
}

/// A line as keys, or why not: `(code, places of the characters it can't type)`.
fn keys_of(text: &str, layout: Layout) -> Result<Vec<Key>, (&'static str, Vec<usize>)> {
    if text.is_empty() {
        return Err(("empty", vec![]));
    }
    if text.chars().count() > MAX_CHARS {
        return Err(("too_long", vec![]));
    }
    let keys: Vec<Option<Key>> = text.chars().map(|c| layout.key(c)).collect();
    let bad: Vec<usize> = keys
        .iter()
        .enumerate()
        .filter_map(|(i, k)| k.is_none().then_some(i))
        .collect();
    if !bad.is_empty() {
        return Err(("cant_type", bad));
    }
    Ok(keys.into_iter().flatten().collect())
}

/// Why the console's keyboard can't be used now; `None` when it can.
fn blocked(caps: anyhow::Result<Option<vinput::Caps>>, link_here: bool) -> Option<&'static str> {
    match caps {
        Err(_) => Some("unreachable"),
        Ok(None) => Some("vinput_helper_old"),
        // Somebody's session: this engine's own Keyboard & mouse page (or a script), or another
        // device's. The helper does not say whose.
        Ok(Some(c)) if c.open && link_here => Some("in_use_here"),
        Ok(Some(c)) if c.open => Some("in_use_elsewhere"),
        Ok(Some(c)) if c.keyboard => None,
        Ok(Some(c)) => Some(match c.reason.as_deref() {
            Some("vinput_needs_loader") => "vinput_needs_loader",
            Some("vinput_companion_failed") => "vinput_companion_failed",
            _ => "vinput_unsupported",
        }),
    }
}

/// [`blocked`] with what this engine knows by itself first. Talks to the console.
fn blocked_now(key: &str) -> Option<&'static str> {
    if crate::rp_stream_api::page_attached(key) {
        return Some("rp_session_owns_input");
    }
    blocked(vinput::caps(key), link_runs(key))
}

fn message(code: &str) -> &'static str {
    match code {
        "unreachable" => "The helper on the PS5 does not answer.",
        "vinput_helper_old" => "The helper on the PS5 is too old for this.",
        "in_use_here" => "This engine's keyboard and mouse are in use on that PS5.",
        "in_use_elsewhere" => "Another device is using that PS5's keyboard and mouse.",
        "rp_session_owns_input" => "Play shows this PS5: type there instead.",
        "vinput_needs_loader" => "The PS5 needs a payload loader on port 9021 for this.",
        "vinput_companion_failed" => "The keyboard could not start on the PS5.",
        "text_busy" => "Another line is still being typed on that PS5.",
        "empty" => "There is no text.",
        "too_long" => "A line has at most 500 characters.",
        "cant_type" => "This keyboard layout has no key for some of the characters.",
        "bad_layout" => "layout is one of us, uk, de, fr, es, it, ja.",
        _ => "The PS5 offers no virtual keyboard: its firmware has none, or it is switched off.",
    }
}

fn refuse(status: StatusCode, code: &str, extra: Value) -> Response {
    let mut v = json!({"ok": false, "error": code, "message": message(code)});
    if let (Some(v), Some(extra)) = (v.as_object_mut(), extra.as_object()) {
        v.extend(extra.clone());
    }
    (status, Json(v)).into_response()
}

fn key_of(host: &str) -> Option<String> {
    let key = host_key(crate::consoles_api::resolve(host).trim());
    (!key.is_empty()).then_some(key)
}

fn no_host() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"ok": false, "error": "bad_request", "message": "host is required"})),
    )
        .into_response()
}

#[derive(serde::Deserialize)]
pub struct TextQuery {
    #[serde(default, alias = "addr", alias = "console")]
    host: String,
}

/// The keyboard type the user in front has set on the console; `None` when it can't be read.
fn console_keyboard_type(key: &str) -> Option<i64> {
    let users = ps5upload_core::vpad::users(key).ok()?;
    let user = crate::console_pad::front_user(&users)?;
    let slot = registry::slot_of_user(key, user.id).ok()??;
    let item = Item::one(registry::user_key(slot, KEYBOARD_TYPE), Read::Int);
    let r = registry::read(key, &[item], false).ok()?;
    match r.entries.first()?.value {
        RegValue::Int(v) => Some(v),
        _ => None,
    }
}

/// `GET /api/ps5/vinput/text/setup?host=`: whether a line can be typed on this PS5 now (`err` says
/// why not), the longest one, the keyboard layouts with the characters each can't type, and the
/// layout the PS5's own keyboard setting names (`ps5_layout`; null when it names none of these or
/// can't be read). Read only.
pub async fn setup(Query(q): Query<TextQuery>) -> Response {
    let Some(key) = key_of(&q.host) else {
        return no_host();
    };
    let (err, kind) = tokio::task::spawn_blocking(move || {
        let err = blocked_now(&key);
        let kind = (err != Some("unreachable"))
            .then(|| console_keyboard_type(&key))
            .flatten();
        (err, kind)
    })
    .await
    .unwrap_or((Some("unreachable"), None));
    let layouts: Vec<Value> = Layout::ALL
        .iter()
        .map(|l| json!({"id": l.id(), "cant_type": l.cant_type()}))
        .collect();
    Json(json!({
        "ok": true,
        "err": err,
        "max_chars": MAX_CHARS,
        "layouts": layouts,
        "ps5_layout": kind.and_then(Layout::from_console_type).map(Layout::id),
        "ps5_keyboard_type": kind,
    }))
    .into_response()
}

// No `Debug`: the text must not end up in a log line.
#[derive(serde::Deserialize)]
pub struct TextRequest {
    #[serde(default, alias = "addr", alias = "console")]
    host: String,
    /// One line of ASCII, at most 500 characters.
    #[serde(default)]
    text: String,
    /// The keyboard type set on the PS5: us, uk, de, fr, es, it or ja.
    #[serde(default)]
    layout: String,
    /// Press Enter after the text.
    #[serde(default)]
    enter: bool,
    /// Answer when the typing has ended instead of when it starts.
    #[serde(default)]
    wait: bool,
}

/// `POST /api/ps5/vinput/text`: types a line on the PS5, into whatever text field is open there.
/// Follow it with `GET`, stop it with `DELETE`.
pub async fn start(Json(r): Json<TextRequest>) -> Response {
    let Some(key) = key_of(&r.host) else {
        return no_host();
    };
    let Some(layout) = Layout::from_id(&r.layout) else {
        return refuse(StatusCode::BAD_REQUEST, "bad_layout", json!({}));
    };
    let keys = match keys_of(&r.text, layout) {
        Ok(k) => k,
        Err((code, places)) => {
            return refuse(StatusCode::BAD_REQUEST, code, json!({"places": places}))
        }
    };
    let (enter, wait) = (r.enter, r.wait);
    drop(r);
    // The place is taken before the console is asked: two sends at once are one and a refusal.
    let job = Arc::new(Job::new(keys.len()));
    {
        let mut g = jobs();
        if g.get(&key).is_some_and(|j| j.running()) {
            return refuse(StatusCode::CONFLICT, "text_busy", json!({}));
        }
        g.insert(key.clone(), job.clone());
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<&'static str>>();
    let (j, k) = (job.clone(), key.clone());
    let typing = tokio::task::spawn_blocking(move || {
        let _ended = EndsJob(&j);
        let why = blocked_now(&k);
        if let Some(code) = why {
            j.set(Phase::Failed, Some(code.to_string()));
        }
        let _ = tx.send(why);
        if why.is_some() {
            return;
        }
        let r = Typist {
            port: &HelperPort,
            clock: &RealClock,
            host: &k,
            token: new_token(),
            job: &j,
        }
        .run(&keys, enter);
        finish(&k, layout, &j, r);
    });
    match rx.await {
        Ok(None) => {}
        Ok(Some(code)) => {
            let status = if code == "unreachable" {
                StatusCode::BAD_GATEWAY
            } else {
                StatusCode::CONFLICT
            };
            return refuse(status, code, json!({}));
        }
        Err(_) => return refuse(StatusCode::BAD_GATEWAY, "unreachable", json!({})),
    }
    if wait {
        let _ = typing.await;
    }
    answer(&key, &job)
}

/// A typing thread that died still ends its job: the console is not busy for ever.
struct EndsJob<'a>(&'a Job);

impl Drop for EndsJob<'_> {
    fn drop(&mut self) {
        if self.0.running() {
            self.0.set(Phase::Failed, Some("vinput_failed".into()));
        }
    }
}

/// How it ended, kept and logged: numbers only.
fn finish(key: &str, layout: Layout, job: &Job, r: Result<(), End>) {
    let (phase, err) = match r {
        Ok(()) => (Phase::Done, None),
        Err(End::Stopped) => (Phase::Stopped, None),
        Err(End::Failed(e)) => (Phase::Failed, Some(e)),
    };
    crate::log_info!("{}", log_line(key, layout, job, phase, err.as_deref()));
    job.set(phase, err);
}

fn log_line(key: &str, layout: Layout, job: &Job, phase: Phase, err: Option<&str>) -> String {
    format!(
        "vinput: text on {key} {}: {} of {} characters, layout {}{}{}",
        phase.word(),
        job.typed.load(Ordering::Relaxed),
        job.total,
        layout.id(),
        if err.is_some() { ", " } else { "" },
        err.unwrap_or_default(),
    )
}

fn answer(key: &str, job: &Job) -> Response {
    let mut v = job.json();
    v["ok"] = true.into();
    v["host"] = key.into();
    Json(v).into_response()
}

/// `GET /api/ps5/vinput/text?host=`: how the typing stands (`state`: idle, starting, typing, done,
/// stopped, failed), how many characters are typed, and why it failed. Never the text.
pub async fn status(Query(q): Query<TextQuery>) -> Response {
    let Some(key) = key_of(&q.host) else {
        return no_host();
    };
    let job = jobs().get(&key).cloned();
    match job {
        Some(j) => answer(&key, &j),
        None => Json(json!({
            "ok": true, "host": key, "state": "idle", "typed": 0, "total": 0, "err": null,
        }))
        .into_response(),
    }
}

/// `DELETE /api/ps5/vinput/text?host=`: stops the typing after the key it is on, with every key let
/// go. What is typed already stays in the field.
pub async fn stop(Query(q): Query<TextQuery>) -> Response {
    let Some(key) = key_of(&q.host) else {
        return no_host();
    };
    let job = jobs().get(&key).cloned();
    if let Some(j) = &job {
        j.stop.store(true, Ordering::Relaxed);
    }
    Json(json!({"ok": true, "host": key, "running": job.is_some_and(|j| j.running())}))
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ps5upload_core::vinput::{Caps, ReportAck, SessionState};

    /// A console with a clock of its own: what it is told, and when.
    #[derive(Default)]
    struct Fake {
        t0: Mutex<Option<Instant>>,
        at: Mutex<Duration>,
        /// `(when, modifiers, key)` of each report it took.
        took: Mutex<Vec<(Duration, u8, u8)>>,
        sessions: Mutex<Vec<String>>,
        /// Opens answered `vinput_starting` first.
        starting: AtomicUsize,
        /// What an open answers instead of a keyboard.
        no_open: Option<&'static str>,
        /// The report with this number (from 0) fails so; every later one works.
        fail: Option<(usize, Option<&'static str>)>,
        /// Reports so far.
        n: AtomicUsize,
        /// Each report takes this long.
        slow: Duration,
        /// Press Stop during this report.
        stop_at: Option<(usize, Arc<Job>)>,
    }

    impl Clock for Fake {
        fn now(&self) -> Instant {
            *self.t0.lock().unwrap().get_or_insert_with(Instant::now) + *self.at.lock().unwrap()
        }
        fn sleep(&self, d: Duration) {
            *self.at.lock().unwrap() += d;
        }
    }

    impl Port for Fake {
        fn session(&self, _: &str, op: SessionOp, _: u64) -> anyhow::Result<Option<SessionState>> {
            self.sessions.lock().unwrap().push(format!("{op:?}"));
            let mut s = SessionState::default();
            if let SessionOp::Open { mouse, keyboard } = op {
                assert!(keyboard && !mouse, "only a keyboard is made");
                if self.starting.load(Ordering::Relaxed) > 0 {
                    self.starting.fetch_sub(1, Ordering::Relaxed);
                    s.err = Some("vinput_starting".into());
                } else if let Some(e) = self.no_open {
                    s.err = Some(e.into());
                } else {
                    (s.ok, s.open, s.keyboard) = (true, true, true);
                }
            }
            Ok(Some(s))
        }
        fn report(&self, _: &str, _: u64, r: &[Report]) -> anyhow::Result<Option<ReportAck>> {
            assert_eq!(
                r.len(),
                1,
                "one change a call: the helper has no pause between two"
            );
            let n = self.n.fetch_add(1, Ordering::Relaxed);
            *self.at.lock().unwrap() += self.slow;
            if let Some((at, job)) = &self.stop_at {
                if n == *at {
                    job.stop.store(true, Ordering::Relaxed);
                }
            }
            if let Some((at, how)) = self.fail {
                if n == at {
                    let Some(e) = how else {
                        anyhow::bail!("no route");
                    };
                    return Ok(Some(ReportAck {
                        ok: false,
                        applied: 0,
                        err: Some(e.into()),
                    }));
                }
            }
            self.took
                .lock()
                .unwrap()
                .push((*self.at.lock().unwrap(), r[0].mods, r[0].keys[0]));
            assert!(r[0].keys[1..].iter().all(|&k| k == 0) && r[0].buttons == 0);
            Ok(Some(ReportAck {
                ok: true,
                applied: 1,
                err: None,
            }))
        }
    }

    fn go(f: &Fake, job: &Job, text: &str, layout: Layout, enter: bool) -> Result<(), End> {
        let keys = keys_of(text, layout).unwrap();
        Typist {
            port: f,
            clock: f,
            host: "10.0.0.2",
            token: 7,
            job,
        }
        .run(&keys, enter)
    }

    fn states(f: &Fake) -> Vec<(u8, u8)> {
        let took = f.took.lock().unwrap();
        took.iter().map(|&(_, m, k)| (m, k)).collect()
    }

    /// Reads the presses back as text, as the console does: a key counts when it goes down.
    fn read_back(f: &Fake, layout: Layout) -> String {
        let mut last = 0;
        let mut out = String::new();
        for (mods, usage) in states(f) {
            if usage != 0 && last == 0 {
                let k = Key { mods, usage };
                out.push((' '..='~').find(|&c| layout.key(c) == Some(k)).unwrap());
            }
            last = usage;
        }
        out
    }

    #[test]
    fn every_character_of_every_layout_arrives_and_nothing_stays_held() {
        for l in Layout::ALL {
            let text: String = (' '..='~').filter(|&c| l.key(c).is_some()).collect();
            let (f, job) = (Fake::default(), Job::new(text.len()));
            assert_eq!(go(&f, &job, &text, l, false), Ok(()));
            assert_eq!(read_back(&f, l), text, "{l:?}");
            assert_eq!(states(&f).last(), Some(&(0, 0)));
            assert_eq!(job.typed.load(Ordering::Relaxed), text.len());
        }
    }

    #[test]
    fn a_key_goes_down_and_up_inside_its_modifiers_with_time_between() {
        let (f, job) = (Fake::default(), Job::new(3));
        go(&f, &job, "aa:", Layout::Us, true).unwrap();
        assert_eq!(
            states(&f),
            vec![
                (0, 0x04),
                (0, 0),
                (0, 0x04), // the same letter twice: up in between
                (0, 0),
                (0x02, 0),
                (0x02, 0x33),
                (0x02, 0),
                (0, 0),
                (0, ENTER),
                (0, 0),
                (0, 0), // the last let-go
            ]
        );
        let took = f.took.lock().unwrap();
        assert!(
            took[0].0 >= SETTLE,
            "the console first notices the keyboard"
        );
        let n = took.len() - 1;
        for w in took[..n].windows(2) {
            assert!(w[1].0 - w[0].0 >= STEP, "{w:?}");
            assert!(w[1].0 - w[0].0 < vinput::TIMEOUT, "the session is kept");
        }
        let s = f.sessions.lock().unwrap();
        assert_eq!((s.len(), s[1].as_str()), (2, "Close"));
    }

    #[test]
    fn enter_is_pressed_only_when_asked() {
        for enter in [false, true] {
            let (f, job) = (Fake::default(), Job::new(1));
            go(&f, &job, "a", Layout::Us, enter).unwrap();
            assert_eq!(states(&f).contains(&(0, ENTER)), enter);
        }
    }

    /// Wherever it breaks (a lost answer, a refusal, Stop), the last thing the console takes is
    /// "nothing held", and the session is closed.
    #[test]
    fn whatever_ends_it_the_keys_are_let_go_and_the_session_closed() {
        for at in 0..8 {
            for how in [None, Some("vinput_failed")] {
                let f = Fake {
                    fail: Some((at, how)),
                    ..Default::default()
                };
                let job = Job::new(2);
                let end = go(&f, &job, "A@", Layout::Us, false);
                let why = how.unwrap_or("unreachable");
                assert_eq!(end, Err(failed(why)), "report {at}");
                assert_eq!(states(&f).last(), Some(&(0, 0)), "report {at}");
                assert_eq!(f.sessions.lock().unwrap().last().unwrap(), "Close");
                assert_eq!(job.typed.load(Ordering::Relaxed), at / 4);
            }
        }
        // Stop, with Shift and a key down: this character is finished, the next one never starts.
        let job = Arc::new(Job::new(3));
        let f = Fake {
            stop_at: Some((1, job.clone())),
            ..Default::default()
        };
        assert_eq!(go(&f, &job, "ABC", Layout::Us, true), Err(End::Stopped));
        assert_eq!(read_back(&f, Layout::Us), "A");
        assert_eq!(states(&f).last(), Some(&(0, 0)));
        assert_eq!(f.sessions.lock().unwrap().last().unwrap(), "Close");
    }

    #[test]
    fn somebody_else_taking_the_keyboard_ends_it() {
        let f = Fake {
            fail: Some((2, Some("vinput_not_owner"))),
            ..Default::default()
        };
        assert_eq!(
            go(&f, &Job::new(2), "ab", Layout::Us, false),
            Err(failed("vinput_taken"))
        );
        // Not opened again: that would take it back.
        assert_eq!(f.sessions.lock().unwrap().len(), 2);
    }

    #[test]
    fn a_connection_that_would_make_keys_repeat_ends_it() {
        let f = Fake {
            slow: Duration::from_millis(300),
            ..Default::default()
        };
        let job = Job::new(2);
        assert_eq!(
            go(&f, &job, "ab", Layout::Us, false),
            Err(failed("too_slow"))
        );
        assert_eq!(states(&f), vec![(0, 0x04), (0, 0), (0, 0)]);
    }

    #[test]
    fn a_starting_console_is_waited_for_and_a_refusing_one_is_not() {
        let f = Fake {
            starting: 3.into(),
            ..Default::default()
        };
        assert_eq!(go(&f, &Job::new(1), "a", Layout::Us, false), Ok(()));
        let f = Fake {
            starting: usize::MAX.into(),
            ..Default::default()
        };
        assert_eq!(
            go(&f, &Job::new(1), "a", Layout::Us, false),
            Err(failed("vinput_starting"))
        );
        let f = Fake {
            no_open: Some("vinput_no_user"),
            ..Default::default()
        };
        assert_eq!(
            go(&f, &Job::new(1), "a", Layout::Us, false),
            Err(failed("vinput_no_user"))
        );
        assert_eq!(states(&f), vec![(0, 0)], "no key without a keyboard");
    }

    #[test]
    fn who_has_the_keyboard_and_why_there_is_none() {
        let caps = |keyboard, open, reason: Option<&str>| {
            Ok(Some(Caps {
                keyboard,
                open,
                reason: reason.map(str::to_string),
                ..Default::default()
            }))
        };
        assert_eq!(blocked(caps(true, false, None), false), None);
        // This engine's page left a moment ago: its link still runs, the console is free.
        assert_eq!(blocked(caps(true, false, None), true), None);
        assert_eq!(blocked(caps(true, true, None), true), Some("in_use_here"));
        assert_eq!(
            blocked(caps(true, true, None), false),
            Some("in_use_elsewhere")
        );
        for why in [
            "vinput_unsupported",
            "vinput_needs_loader",
            "vinput_companion_failed",
        ] {
            assert_eq!(blocked(caps(false, false, Some(why)), false), Some(why));
        }
        assert_eq!(blocked(Ok(None), false), Some("vinput_helper_old"));
        assert_eq!(
            blocked(Err(anyhow::anyhow!("no route")), false),
            Some("unreachable")
        );
    }

    #[test]
    fn a_line_that_cant_be_typed_is_refused_whole() {
        assert_eq!(keys_of("", Layout::Us), Err(("empty", vec![])));
        assert_eq!(
            keys_of(&"a".repeat(MAX_CHARS + 1), Layout::Us),
            Err(("too_long", vec![]))
        );
        assert_eq!(
            keys_of(&"a".repeat(MAX_CHARS), Layout::Us).unwrap().len(),
            MAX_CHARS
        );
        // Places count characters, not bytes.
        assert_eq!(
            keys_of("é~\nb", Layout::German),
            Err(("cant_type", vec![0, 2]))
        );
        assert_eq!(
            keys_of("a^b`", Layout::German),
            Err(("cant_type", vec![1, 3]))
        );
    }

    const SECRET: &str = "Hunter2~";

    async fn post(host: &str, text: &str, layout: &str) -> (StatusCode, String) {
        let r = start(Json(TextRequest {
            host: host.into(),
            text: text.into(),
            layout: layout.into(),
            enter: false,
            wait: false,
        }))
        .await;
        let status = r.status();
        let body = axum::body::to_bytes(r.into_body(), 1 << 16).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn refusals_come_before_the_console_is_asked_and_never_repeat_the_text() {
        for (host, layout, code) in [
            ("10.0.0.201", "xx", "bad_layout"),
            ("10.0.0.201", "", "bad_layout"),
            ("10.0.0.201", "fr", "cant_type"),
        ] {
            let (status, body) = post(host, SECRET, layout).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(body.contains(code), "{body}");
            assert!(!body.contains("Hunter") && !body.contains('~'), "{body}");
        }
        assert!(jobs().get("10.0.0.201").is_none(), "nothing was started");
        // A line on its way: a second one is refused, and the first is left alone.
        let running = Arc::new(Job::new(9));
        jobs().insert("10.0.0.202".into(), running.clone());
        let (status, body) = post("10.0.0.202:9120", SECRET, "us").await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body.contains("text_busy"), "{body}");
        assert!(Arc::ptr_eq(&jobs()["10.0.0.202"], &running));
        stop(Query(TextQuery {
            host: "10.0.0.202".into(),
        }))
        .await;
        assert!(running.stop.load(Ordering::Relaxed));
        jobs().remove("10.0.0.202");
    }

    /// A console nobody can talk to: the refusal, the status and the log line have numbers only.
    #[tokio::test]
    async fn the_text_is_in_no_answer_status_or_log_line() {
        // (No transport is registered in this test program: every call to a console fails.)
        let (status, body) = post("10.0.0.203", SECRET, "us").await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
        let job = jobs()["10.0.0.203"].clone();
        assert!(!job.running(), "the next line is not refused as busy");
        let line = log_line("h", Layout::Us, &job, Phase::Failed, Some("unreachable"));
        assert_eq!(
            line,
            "vinput: text on h failed: 0 of 8 characters, layout us, unreachable"
        );
        for said in [body, job.json().to_string(), line] {
            assert!(!said.contains("Hunter"), "{said}");
        }
    }

    #[test]
    fn a_typing_thread_that_dies_ends_its_job() {
        let job = Job::new(1);
        drop(EndsJob(&job));
        assert_eq!(job.json()["state"], "failed");
        let job = Job::new(1);
        job.set(Phase::Done, None);
        drop(EndsJob(&job));
        assert_eq!(job.json()["state"], "done");
    }
}
