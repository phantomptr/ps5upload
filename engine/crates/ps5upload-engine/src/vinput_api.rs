//! The PC's keyboard and mouse as the console's own (native keyboard & mouse).
//!
//! Pages send input two ways, both checked for authority before anything reaches this module:
//!
//! * on the Remote Play socket (`rp_stream_api.rs`): `{"kbm": {"on", "mouse", "keyboard"}}` (sent
//!   again every [`vinput::HEARTBEAT`] as the heartbeat; `on: false` turns it off) and binary
//!   `[8][16-byte report]` (`ps5upload_core::vinput::Report`). Only the page the session is shown
//!   on counts ([`Owner::Page`] with its viewer id); the engine answers `{"kbm": {...}}` with what
//!   the PS5 sees (see [`status_json`]).
//! * without a stream, on `GET /api/ps5/vinput/ws?host=` ([`ws`]): the same messages, accepted only
//!   from this machine (a loopback peer, whatever `PS5UPLOAD_ALLOW_IP` admits), and refused while a
//!   Remote Play session for that console has a page (that page owns the input).
//!
//! One link per console runs on its own thread: it opens the helper's virtual devices
//! (`vinput.session`), sends the reports in order (merged by `vinput::coalesce`, one call in flight,
//! so a slow round trip batches instead of queueing), keeps the session with a heartbeat while the
//! page's heartbeat is fresh, and closes it (the helper lets go of every key and button) when the
//! page turns it off, leaves, is replaced by another owner, or goes quiet for [`vinput::TIMEOUT`].
//! The helper lets go on its own too when the engine goes quiet.
//!
//! * over plain HTTP, for a script: `PUT /api/ps5/vinput {host, on, mouse?, keyboard?, lease_s?}`
//!   and `POST /api/ps5/vinput/report {host, report_hex | reports_hex}`. Same rules as the local
//!   socket. There is no connection to tell when the script is gone, so "on" lasts `lease_s`
//!   (30 by default, at most 300) from the last of these calls; the engine keeps the heartbeat up
//!   meanwhile. `GET /api/ps5/vinput?host=` says what the PS5 sees now.
//!
//! `GET /api/ps5/vinput/caps?addr=` says what the console can make.

use std::collections::HashMap;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::vinput::{
    self, coalesce, Report, ReportAck, SessionOp, SessionState, REPORT_LEN,
};

/// Page → engine binary kind on the Remote Play socket (and the local socket): one report.
pub(crate) const KIND_KBM: u8 = 8;
/// After a failed open (console unreachable), the next attempt waits this long.
const RETRY_AFTER: Duration = Duration::from_secs(3);
/// After the page turns the mode off, the devices stay (everything let go) this long before they
/// are removed, so switching modes back and forth does not add and remove them each time. Leaving
/// the stream, or going quiet, removes them at once.
pub(crate) const LINGER: Duration = Duration::from_secs(5);
/// While the console's keyboard & mouse process starts (`vinput_starting`), the open is asked
/// again this often.
const STARTING_RETRY: Duration = Duration::from_millis(300);
/// A link with no owner ends after this long.
const IDLE_END: Duration = Duration::from_secs(5);
/// Reports waiting for the link thread: past this the page is far ahead of the console and the
/// oldest motion is merged away (never a change of what is held).
const PENDING_MAX: usize = 1024;

/// Who sends input.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Owner {
    /// The page showing the Remote Play session (its viewer id).
    Page(u64),
    /// A page on this machine with no stream (its socket's id).
    Local(u64),
}

/// Where a link's status goes (the owner's socket).
pub(crate) type StatusFn = Arc<dyn Fn(serde_json::Value) + Send + Sync>;

/// The helper side (a test seam: [`HelperPort`] is the real one).
pub(crate) trait Port: Send + Sync + 'static {
    fn session(&self, host: &str, op: SessionOp, id: u64) -> Result<Option<SessionState>>;
    fn report(&self, host: &str, id: u64, r: &[Report]) -> Result<Option<ReportAck>>;
}

pub(crate) struct HelperPort;

impl Port for HelperPort {
    fn session(&self, host: &str, op: SessionOp, id: u64) -> Result<Option<SessionState>> {
        vinput::session(host, op, id)
    }
    fn report(&self, host: &str, id: u64, r: &[Report]) -> Result<Option<ReportAck>> {
        vinput::report(host, id, r)
    }
}

pub(crate) enum Cmd {
    /// The owner wants these devices (also its heartbeat).
    Want {
        owner: Owner,
        mouse: bool,
        keyboard: bool,
        status: StatusFn,
    },
    Report {
        owner: Owner,
        report: Report,
    },
    /// The owner is done (`why` goes to its status).
    Off {
        owner: Owner,
        why: &'static str,
    },
}

/// A fresh owner token for the helper (never 0).
pub(crate) fn new_token() -> u64 {
    let mut b = [0u8; 8];
    if getrandom::fill(&mut b).is_ok() {
        let t = u64::from_le_bytes(b);
        if t != 0 {
            return t;
        }
    }
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(1);
    (t ^ N
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        .rotate_left(32))
        | 1
}

/// What the owner's page is told: `on` (input is wanted), what the PS5 sees (`mouse`, `keyboard`:
/// its virtual devices are open), and why not (`err`: `vinput_unsupported` (this console cannot
/// make them yet), `vinput_starting` (its keyboard & mouse process is starting: asked again on its
/// own), `vinput_needs_loader`, `vinput_companion_failed`, `vinput_helper_old`, `unreachable`,
/// `vinput_failed`, `vinput_no_user` (nobody is signed in on the PS5), `rp_session_owns_input`), or why
/// it ended (`reason`: `off`, `timeout`, `taken`, `left`).
fn status_json(
    on: bool,
    s: &SessionState,
    err: Option<&str>,
    reason: Option<&str>,
) -> serde_json::Value {
    serde_json::json!({"kbm": {
        "on": on,
        "mouse": s.open && s.mouse,
        "keyboard": s.open && s.keyboard,
        "err": err,
        "reason": reason,
    }})
}

/// What one session got to the console, logged when it ends: a mouse that "does nothing" is then
/// either reports that never left this computer (0 mouse reports), ones the console refused, or
/// ones it took (the screen on the TV just doesn't use a mouse).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Sent {
    /// Reports the console took that moved the mouse, turned its wheel or changed its buttons.
    pub(crate) mouse: u64,
    /// Reports the console took that changed the keys or modifiers held.
    pub(crate) keyboard: u64,
    /// Reports the console answered with an error, or that never reached it.
    pub(crate) refused: u64,
    /// What was last taken (a report counts for the mouse or the keyboard only when it changes
    /// something there, as the console applies it).
    last: Report,
}

impl Sent {
    fn taken(&mut self, batch: &[Report]) {
        for r in batch {
            if r.dx != 0
                || r.dy != 0
                || r.wheel != 0
                || r.hwheel != 0
                || r.buttons != self.last.buttons
            {
                self.mouse += 1;
            }
            if r.mods != self.last.mods || r.keys != self.last.keys {
                self.keyboard += 1;
            }
            self.last = *r;
        }
    }

    fn any(&self) -> bool {
        self.mouse + self.keyboard + self.refused > 0
    }
}

/// One console's link: the state machine the thread drives (time passed in, for tests).
pub(crate) struct LinkState<P: Port> {
    host: String,
    port: Arc<P>,
    owner: Option<Owner>,
    status: Option<StatusFn>,
    token: u64,
    /// What the owner wants, while it wants anything.
    want: Option<(bool, bool)>,
    /// What was last asked of the helper (an open is not repeated for every heartbeat).
    asked: Option<(bool, bool)>,
    helper: SessionState,
    err: Option<String>,
    page_hb: Instant,
    helper_hb: Instant,
    retry_at: Option<Instant>,
    pending: Vec<Report>,
    last_sent: Option<String>,
    /// What the owner holds, when the console answered the report of it with an error: said again
    /// with the next heartbeat, or a button let go of then would stay down on the console.
    unsettled: Option<Report>,
    /// When the link last had an owner.
    owned_at: Instant,
    /// Turned off: the devices are removed at this time unless it is turned on again.
    linger_until: Option<Instant>,
    /// This session's reports so far (logged and reset when it ends).
    sent: Sent,
}

impl<P: Port> LinkState<P> {
    pub(crate) fn new(host: &str, port: Arc<P>, now: Instant) -> Self {
        LinkState {
            host: host.to_string(),
            port,
            owner: None,
            status: None,
            token: 0,
            want: None,
            asked: None,
            helper: SessionState::default(),
            err: None,
            page_hb: now,
            helper_hb: now,
            retry_at: None,
            pending: Vec::new(),
            last_sent: None,
            unsettled: None,
            owned_at: now,
            linger_until: None,
            sent: Sent::default(),
        }
    }

    /// This session's reports so far.
    #[cfg(test)]
    pub(crate) fn sent(&self) -> Sent {
        self.sent
    }

    fn tell(&mut self, reason: Option<&str>) {
        let Some(st) = self.status.clone() else {
            return;
        };
        let v = status_json(
            self.want.is_some(),
            &self.helper,
            self.err.as_deref(),
            reason,
        );
        let s = v.to_string();
        if self.last_sent.as_deref() == Some(s.as_str()) {
            return;
        }
        self.last_sent = Some(s);
        st(v);
    }

    /// Lets go of the helper's session (it lets go of every key and button) and forgets the owner.
    fn end(&mut self, reason: &'static str) {
        if self.sent.any() || self.helper.open {
            crate::log_info!(
                "vinput: {} session ended ({reason}): the console took {} mouse and {} keyboard reports, {} refused or lost (mouse {}, keyboard {})",
                self.host,
                self.sent.mouse,
                self.sent.keyboard,
                self.sent.refused,
                if self.helper.mouse { "on" } else { "off" },
                if self.helper.keyboard { "on" } else { "off" },
            );
        }
        self.sent = Sent::default();
        if self.helper.open || self.asked.is_some() {
            let _ = self.port.session(&self.host, SessionOp::Close, self.token);
        }
        self.pending.clear();
        self.unsettled = None;
        self.helper = SessionState::default();
        self.want = None;
        self.asked = None;
        self.retry_at = None;
        self.err = None;
        self.linger_until = None;
        self.tell(Some(reason));
        self.owner = None;
        self.status = None;
        self.last_sent = None;
    }

    fn open(&mut self, mouse: bool, keyboard: bool, now: Instant) {
        if self.retry_at.is_some_and(|t| now < t) {
            return;
        }
        self.asked = Some((mouse, keyboard));
        self.retry_at = None;
        match self
            .port
            .session(&self.host, SessionOp::Open { mouse, keyboard }, self.token)
        {
            Ok(Some(s)) if s.err.as_deref() == Some("vinput_starting") && !s.open => {
                // The console starts its keyboard & mouse process: ask again shortly.
                self.err = s.err.clone();
                self.helper = s;
                self.asked = None;
                self.retry_at = Some(now + STARTING_RETRY);
            }
            Ok(Some(s)) if s.err.as_deref() == Some("vinput_no_user") && !s.open => {
                // Nobody is signed in on the PS5 yet: ask again, for when someone is.
                self.err = s.err.clone();
                self.helper = s;
                self.asked = None;
                self.retry_at = Some(now + RETRY_AFTER);
            }
            Ok(Some(s)) => {
                self.err = s.err.clone();
                self.helper = s;
                self.helper_hb = now;
            }
            Ok(None) => {
                self.helper = SessionState::default();
                self.err = Some("vinput_helper_old".into());
            }
            Err(e) => {
                crate::log_info!("vinput: open on {} failed: {e:#}", self.host);
                self.helper = SessionState::default();
                self.err = Some("unreachable".into());
                self.asked = None;
                self.retry_at = Some(now + RETRY_AFTER);
            }
        }
    }

    /// The helper no longer has our session (it timed out, or was taken): open again on the next
    /// heartbeat.
    fn lost(&mut self, err: Option<String>) {
        self.helper = SessionState::default();
        self.asked = None;
        self.pending.clear();
        self.unsettled = None;
        self.err = err;
    }

    /// The helper answered that our session is gone: it timed out (opened again with the next
    /// heartbeat), or another computer took the devices (`vinput_taken`: not taken back on our own,
    /// which would only take turns with it; turning the mode off and on again does).
    fn lost_session(&mut self, err: Option<String>) {
        match err.as_deref() {
            Some("vinput_not_owner") => {
                let asked = self.asked;
                self.lost(Some("vinput_taken".into()));
                self.asked = asked;
            }
            Some("vinput_not_open") | None => self.lost(None),
            Some(_) => self.lost(err),
        }
    }

    pub(crate) fn on_cmd(&mut self, cmd: Cmd, now: Instant) {
        match cmd {
            Cmd::Want {
                owner,
                mouse,
                keyboard,
                status,
            } => {
                if self.owner != Some(owner) {
                    if self.owner.is_some() {
                        self.end("taken");
                    }
                    self.owner = Some(owner);
                    self.token = new_token();
                }
                self.status = Some(status);
                self.owned_at = now;
                if !mouse && !keyboard {
                    self.end("off");
                    return;
                }
                self.page_hb = now;
                self.want = Some((mouse, keyboard));
                self.linger_until = None;
                if self.asked != Some((mouse, keyboard)) {
                    self.open(mouse, keyboard, now);
                }
                self.tell(None);
            }
            Cmd::Report { owner, report } => {
                if self.owner != Some(owner) || !self.helper.open || self.want.is_none() {
                    return;
                }
                if self.pending.len() >= PENDING_MAX {
                    let merged = coalesce(self.pending.drain(..));
                    self.pending = merged;
                }
                self.pending.push(report);
            }
            Cmd::Off { owner, why } => {
                if self.owner != Some(owner) {
                    return;
                }
                if why == "off" && self.helper.open {
                    self.linger(now);
                } else {
                    self.end(why);
                }
            }
        }
    }

    /// Turned off: everything is let go now (what was queued is dropped), the devices stay for
    /// [`LINGER`].
    fn linger(&mut self, now: Instant) {
        self.pending.clear();
        // A refusal is said again (`unsettled`): the devices stay, and so would what was held.
        self.unsettled = match self
            .port
            .report(&self.host, self.token, &[Report::RELEASED])
        {
            Ok(Some(a)) if a.ok => None,
            _ => Some(Report::RELEASED),
        };
        self.want = None;
        self.linger_until = Some(now + LINGER);
        self.helper_hb = now;
        self.tell(Some("off"));
    }

    /// Sends what is waiting, keeps the helper's session, and ends one whose page went quiet.
    pub(crate) fn tick(&mut self, now: Instant) {
        if self.owner.is_some() {
            self.owned_at = now;
        }
        if let Some(t) = self.linger_until {
            if now >= t {
                self.end("off");
                return;
            }
        }
        if self.want.is_some() && now.duration_since(self.page_hb) > vinput::TIMEOUT {
            self.end("timeout");
            return;
        }
        // A failed open is tried again once its wait is over.
        if let (Some((m, k)), None) = (self.want, self.asked) {
            if self.retry_at.is_some_and(|t| now >= t) {
                self.open(m, k, now);
                self.tell(None);
            }
        }
        if !self.helper.open {
            return;
        }
        if self.pending.is_empty() && now.duration_since(self.helper_hb) >= vinput::HEARTBEAT {
            self.pending.extend(self.unsettled);
        }
        if !self.pending.is_empty() {
            let batch = coalesce(self.pending.drain(..));
            let answer = self.port.report(&self.host, self.token, &batch);
            match &answer {
                Ok(Some(a)) if a.ok => self.sent.taken(&batch),
                _ => self.sent.refused += batch.len() as u64,
            }
            match answer {
                Ok(Some(a)) if a.ok => {
                    self.helper_hb = now;
                    self.err = None;
                    self.unsettled = None;
                }
                Ok(Some(a)) => {
                    let err = a.err.unwrap_or_else(|| "vinput_failed".into());
                    if err == "vinput_not_open" || err == "vinput_not_owner" {
                        self.lost_session(Some(err));
                    } else {
                        self.err = Some(err);
                        self.helper_hb = now;
                        self.unsettled = batch.last().map(|r| Report {
                            dx: 0,
                            dy: 0,
                            wheel: 0,
                            hwheel: 0,
                            ..*r
                        });
                    }
                }
                Ok(None) => self.lost(Some("vinput_helper_old".into())),
                Err(_) => self.lost(Some("unreachable".into())),
            }
            self.tell(None);
            return;
        }
        if now.duration_since(self.helper_hb) >= vinput::HEARTBEAT {
            match self
                .port
                .session(&self.host, SessionOp::Heartbeat, self.token)
            {
                Ok(Some(s)) if s.ok => {
                    // Still ours; `vinput_starting` while the console restarts its process.
                    self.helper_hb = now;
                    self.err = s.err;
                }
                Ok(Some(s)) => self.lost_session(s.err),
                Ok(None) => self.lost(Some("vinput_helper_old".into())),
                Err(_) => self.lost(Some("unreachable".into())),
            }
            self.tell(None);
        }
    }

    fn idle_for(&self, now: Instant) -> Option<Duration> {
        self.owner
            .is_none()
            .then(|| now.duration_since(self.owned_at))
    }
}

/// The running links, by console host.
/// A running link: its generation (to tell a newer one apart) and its queue.
type LinkTx = (u64, mpsc::Sender<Cmd>);
static LINKS: Mutex<Option<HashMap<String, LinkTx>>> = Mutex::new(None);

fn spawn_link(host: &str) -> LinkTx {
    static GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let gen = GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<Cmd>();
    let h = host.to_string();
    std::thread::Builder::new()
        .name("ps5upload-vinput".into())
        .spawn(move || run_link(h, gen, rx))
        .ok();
    (gen, tx)
}

fn run_link(host: String, gen: u64, rx: mpsc::Receiver<Cmd>) {
    let mut st = LinkState::new(&host, Arc::new(HelperPort), Instant::now());
    loop {
        let wait = if st.owner.is_some() {
            Duration::from_millis(50)
        } else {
            Duration::from_secs(1)
        };
        match rx.recv_timeout(wait) {
            Ok(c) => {
                st.on_cmd(c, Instant::now());
                // Everything already waiting goes in the same batch.
                while let Ok(c) = rx.try_recv() {
                    st.on_cmd(c, Instant::now());
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                st.end("left");
                return;
            }
        }
        st.tick(Instant::now());
        if st.idle_for(Instant::now()).is_some_and(|d| d > IDLE_END) {
            let mut g = LINKS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = g.as_mut() {
                if map.get(&host).is_some_and(|(g2, _)| *g2 == gen) {
                    map.remove(&host);
                }
            }
            drop(g);
            // Anything sent between the last look and the removal is still served.
            while let Ok(c) = rx.try_recv() {
                st.on_cmd(c, Instant::now());
            }
            if st.owner.is_none() {
                return;
            }
        }
    }
}

/// The console without a port: `10.0.0.2` and `10.0.0.2:9120` are one console (one link).
pub(crate) fn host_key(console: &str) -> String {
    if let Some(rest) = console.strip_prefix('[') {
        if let Some(i) = rest.find(']') {
            return format!("[{}]", &rest[..i]);
        }
        return console.to_string();
    }
    match console.split_once(':') {
        Some((h, port)) if !port.contains(':') => h.to_string(),
        _ => console.to_string(),
    }
}

/// Sends `cmd` to `host`'s link; `spawn` starts one when none runs.
fn send(host: &str, cmd: Cmd, spawn: bool) {
    let host = host_key(host);
    let host = host.as_str();
    let mut g = LINKS.lock().unwrap_or_else(|e| e.into_inner());
    let map = g.get_or_insert_with(HashMap::new);
    let cmd = match map.get(host) {
        Some((_, tx)) => match tx.send(cmd) {
            Ok(()) => return,
            Err(mpsc::SendError(c)) => c, // that link ended: start another
        },
        None => cmd,
    };
    if !spawn {
        return;
    }
    let (gen, tx) = spawn_link(host);
    let _ = tx.send(cmd);
    map.insert(host.to_string(), (gen, tx));
}

/// This engine has a link to `host`: a page or a script here uses (or just used) its devices.
pub(crate) fn link_runs(host: &str) -> bool {
    let g = LINKS.lock().unwrap_or_else(|e| e.into_inner());
    g.as_ref().is_some_and(|m| m.contains_key(&host_key(host)))
}

/// The owner wants input sent to `host` (also its heartbeat); both false turns it off.
pub(crate) fn want(host: &str, owner: Owner, mouse: bool, keyboard: bool, status: StatusFn) {
    send(
        host,
        Cmd::Want {
            owner,
            mouse,
            keyboard,
            status,
        },
        true,
    );
}

/// One report from the owner (binary `[8][16 bytes]` without the kind). False when malformed.
pub(crate) fn report(host: &str, owner: Owner, bytes: &[u8]) -> bool {
    let Some(report) = Report::from_bytes(bytes) else {
        return false;
    };
    send(host, Cmd::Report { owner, report }, false);
    true
}

/// The owner is done (left, or turned it off).
pub(crate) fn off(host: &str, owner: Owner, why: &'static str) {
    send(host, Cmd::Off { owner, why }, false);
}

/// A `{"kbm": {...}}` message from a page: `on` false (or both devices false) turns it off.
#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct KbmMsg {
    #[serde(default)]
    pub on: bool,
    #[serde(default)]
    pub mouse: bool,
    #[serde(default)]
    pub keyboard: bool,
}

/// Applies a page's `{"kbm": ...}` for `owner`.
pub(crate) fn control(host: &str, owner: Owner, m: &KbmMsg, status: StatusFn) {
    if m.on && (m.mouse || m.keyboard) {
        want(host, owner, m.mouse, m.keyboard, status);
    } else {
        off(host, owner, "off");
    }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, serde::Deserialize)]
pub struct CapsQuery {
    #[serde(alias = "console", alias = "host")]
    addr: String,
}

/// `GET /api/ps5/vinput/caps?addr=`: `{"supported": true, "mouse", "keyboard", "open", "backend",
/// "reason"?}`, or `{"supported": false}` from a helper without the methods.
pub async fn caps(Query(q): Query<CapsQuery>) -> Response {
    let addr = q.addr;
    match tokio::task::spawn_blocking(move || vinput::caps(&addr)).await {
        Ok(Ok(Some(c))) => {
            let mut v = serde_json::to_value(c).unwrap_or_default();
            v["supported"] = true.into();
            Json(v).into_response()
        }
        Ok(Ok(None)) => Json(serde_json::json!({"supported": false})).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({"error": format!("{e:#}")})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
pub struct WsQuery {
    #[serde(alias = "console", alias = "addr")]
    host: String,
}

/// `PS5UPLOAD_ALLOW_AUTOMATION` is on: the operator of a self-hosted engine opened the routes that
/// otherwise answer to this computer alone (a stream, input, the live feed) to the addresses
/// `PS5UPLOAD_ALLOW_IP` lets in. Off by default, and read once.
fn automation_opened() -> bool {
    static OPENED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OPENED.get_or_init(|| {
        std::env::var("PS5UPLOAD_ALLOW_AUTOMATION")
            .is_ok_and(|v| matches!(v.trim(), "1" | "true" | "on" | "yes"))
    })
}

/// Only this machine may send input without a stream, unless the operator opened it. Requests only
/// get this far past the engine's own address check (`loopback_allows`, `PS5UPLOAD_ALLOW_IP`), and
/// none of the routes that ask here are among the few that check lets everyone reach.
pub(crate) fn local_allowed(peer: std::net::IpAddr) -> bool {
    peer.is_loopback() || automation_opened()
}

/// With automation opened: a `Host` no outside page can make its own by re-pointing a name (DNS
/// rebinding). An IP literal cannot be re-pointed; a name counts only when the operator listed it in
/// `PS5UPLOAD_ALLOW_HOST` (`name`, `*.domain` or `*`).
fn opened_host_allowed(name: &str, allow_hosts: &str) -> bool {
    let name = name.trim().trim_end_matches('.').to_ascii_lowercase();
    if name.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    allow_hosts.split(',').map(str::trim).any(|e| {
        let e = e.to_ascii_lowercase();
        e == "*"
            || e == name
            || e.strip_prefix("*.").is_some_and(|s| {
                name == s || name.strip_suffix(s).is_some_and(|r| r.ends_with('.'))
            })
    })
}

/// The request addresses this computer by a loopback name (`localhost`, `127.0.0.1`, `[::1]`,
/// any port), as the app and a local script do (the app fetches `http://127.0.0.1:<port>`).
/// The peer being loopback is not enough on its own: a page whose own name was re-pointed at
/// 127.0.0.1 (DNS rebinding) reaches the engine from this computer as its own origin, but its
/// requests still carry its own name. Only for the routes that answer to this computer alone;
/// the web UI elsewhere is reached by any name (a NAS hostname, a reverse proxy).
pub(crate) fn host_is_local(headers: &axum::http::HeaderMap) -> bool {
    let Some(host) = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let host = host.trim();
    let (name, port) = match host.strip_prefix('[') {
        Some(rest) => match rest.split_once(']') {
            Some((name, "")) => (name, None),
            Some((name, port)) => match port.strip_prefix(':') {
                Some(p) => (name, Some(p)),
                None => return false,
            },
            None => return false,
        },
        None => match host.split_once(':') {
            Some((name, p)) => (name, Some(p)),
            None => (host, None),
        },
    };
    let port_ok = port.is_none_or(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    if !port_ok {
        return false;
    }
    name.eq_ignore_ascii_case("localhost")
        || name == "127.0.0.1"
        || name == "::1"
        || (automation_opened()
            && opened_host_allowed(
                name,
                &std::env::var("PS5UPLOAD_ALLOW_HOST").unwrap_or_default(),
            ))
}

/// The refusal of a request that does not address this computer by a loopback name, for the
/// routes that act as the user (automation, keyboard and mouse): a name the operator lists opens
/// them only together with `PS5UPLOAD_ALLOW_AUTOMATION=1`.
pub(crate) fn host_not_local(headers: &axum::http::HeaderMap) -> Response {
    let name = refused_name(headers);
    let message = format!(
        "This works only from the computer the engine runs on, addressed as localhost or \
         127.0.0.1. This request came in as {name}. To use it from another device, restart the \
         engine with PS5UPLOAD_ALLOW_AUTOMATION=1 and PS5UPLOAD_ALLOW_HOST={name}."
    );
    refusal(&name, "PS5UPLOAD_ALLOW_AUTOMATION", message)
}

/// The name a refused request used (`Host`, no port), "" when it sent none.
pub(crate) fn refused_name(headers: &axum::http::HeaderMap) -> String {
    headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(crate::host_guard::name_of)
        .unwrap_or_default()
}

/// `{"error": "host_not_local", "host", "setting", "message"}`: what was refused and the setting
/// that changes it. `error` is the word every client already knows.
pub(crate) fn refusal(name: &str, setting: &str, message: String) -> Response {
    (
        StatusCode::FORBIDDEN,
        axum::Json(serde_json::json!({
            "error": "host_not_local",
            "host": name,
            "setting": setting,
            "message": message,
        })),
    )
        .into_response()
}

/// `GET /api/ps5/vinput/ws?host=`: this computer as the console's keyboard and mouse with no
/// stream. Loopback peers only, addressing it as localhost.
pub async fn ws(
    upgrade: WebSocketUpgrade,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: axum::http::HeaderMap,
    Query(q): Query<WsQuery>,
) -> Response {
    if !host_is_local(&headers) {
        return host_not_local(&headers);
    }
    if !local_allowed(peer.ip()) {
        return (
            StatusCode::FORBIDDEN,
            "keyboard and mouse input is accepted from this computer only",
        )
            .into_response();
    }
    upgrade.on_upgrade(move |s| local_session(s, q.host))
}

async fn local_session(mut socket: WebSocket, host: String) {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let owner = Owner::Local(NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let (tx, mut rx) = tokio::sync::mpsc::channel::<serde_json::Value>(32);
    let status: StatusFn = Arc::new(move |v| {
        let _ = tx.try_send(v);
    });
    loop {
        tokio::select! {
            out = rx.recv() => match out {
                Some(v) => {
                    if socket.send(Message::Text(v.to_string().into())).await.is_err() {
                        break;
                    }
                }
                None => break,
            },
            inc = socket.recv() => match inc {
                Some(Ok(Message::Text(t))) => {
                    #[derive(serde::Deserialize)]
                    struct M {
                        kbm: Option<KbmMsg>,
                    }
                    let Ok(M { kbm: Some(m) }) = serde_json::from_str::<M>(t.as_str()) else {
                        continue;
                    };
                    // A Remote Play page showing this console owns its input.
                    if m.on && crate::rp_stream_api::page_attached(&host) {
                        off(&host, owner, "off");
                        let v = status_json(false, &SessionState::default(), Some("rp_session_owns_input"), None);
                        if socket.send(Message::Text(v.to_string().into())).await.is_err() {
                            break;
                        }
                        continue;
                    }
                    control(&host, owner, &m, status.clone());
                }
                Some(Ok(Message::Binary(b))) if b.first() == Some(&KIND_KBM) && b.len() == 1 + REPORT_LEN => {
                    report(&host, owner, &b[1..]);
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
        }
    }
    off(&host, owner, "left");
}

// ── The same without a socket, for a script ─────────────────────────────────────────────────────

/// How long "on" lasts after the last call, unless the call says.
const LEASE_DEFAULT: Duration = Duration::from_secs(30);
const LEASE_MAX: Duration = Duration::from_secs(300);
/// How long `PUT /api/ps5/vinput` waits to say what the PS5 sees (opening takes a moment).
const PUT_WAIT: Duration = Duration::from_secs(2);
/// Reports accepted in one call: about a second of mouse motion at 250 Hz.
const MAX_REPORTS: usize = 256;
/// The script's owner id. One per console: a second script is the same script.
const HTTP_OWNER: Owner = Owner::Local(u64::MAX);

/// One console's HTTP input.
struct Lease {
    until: Instant,
    /// How long it lasts from the last call.
    length: Duration,
    /// A newer `on` replaces this one's keeper.
    gen: u64,
    /// What the link last said, as `{"kbm": {...}}`.
    status: serde_json::Value,
}

static LEASES: Mutex<Option<HashMap<String, Lease>>> = Mutex::new(None);

fn leases() -> std::sync::MutexGuard<'static, Option<HashMap<String, Lease>>> {
    LEASES.lock().unwrap_or_else(|e| e.into_inner())
}

fn fail(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({"error": code, "message": message})),
    )
        .into_response()
}

fn http_gate(peer: std::net::IpAddr, headers: &axum::http::HeaderMap) -> Option<Response> {
    if !host_is_local(headers) {
        return Some(host_not_local(headers));
    }
    if !local_allowed(peer) {
        return Some(fail(
            StatusCode::FORBIDDEN,
            "local_only",
            "Keyboard and mouse input is accepted from this computer only.",
        ));
    }
    None
}

/// A call from the script: its input stays on for another lease. False when it is not on.
fn renew(key: &str) -> bool {
    let mut g = leases();
    let Some(l) = g.as_mut().and_then(|m| m.get_mut(key)) else {
        return false;
    };
    l.until = Instant::now() + l.length;
    true
}

/// What the link says now for an answer: `{on, mouse, keyboard, err, reason}`.
fn status_of(key: &str) -> serde_json::Value {
    let g = leases();
    let held = g.as_ref().and_then(|m| m.get(key));
    let mut v = held
        .and_then(|l| l.status.get("kbm").cloned())
        .unwrap_or_else(|| serde_json::json!({"on": false, "mouse": false, "keyboard": false}));
    v["lease_s"] = held
        .map(|l| {
            l.until
                .saturating_duration_since(Instant::now())
                .as_secs()
                .into()
        })
        .unwrap_or(serde_json::Value::Null);
    v
}

#[derive(serde::Deserialize)]
pub struct HttpWant {
    #[serde(default, alias = "addr", alias = "console")]
    host: String,
    #[serde(default)]
    on: bool,
    /// Left out with `on`: both.
    #[serde(default)]
    mouse: Option<bool>,
    #[serde(default)]
    keyboard: Option<bool>,
    #[serde(default)]
    lease_s: Option<u64>,
}

/// `PUT /api/ps5/vinput`.
pub async fn http_put(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: axum::http::HeaderMap,
    Json(r): Json<HttpWant>,
) -> Response {
    if let Some(res) = http_gate(peer.ip(), &headers) {
        return res;
    }
    let host = crate::consoles_api::resolve(&r.host);
    let key = host_key(host.trim());
    if key.is_empty() {
        return fail(StatusCode::BAD_REQUEST, "bad_request", "host is required");
    }
    let (mouse, keyboard) = (r.mouse.unwrap_or(true), r.keyboard.unwrap_or(true));
    if !r.on || (!mouse && !keyboard) {
        off(&key, HTTP_OWNER, "off");
        if let Some(m) = leases().as_mut() {
            m.remove(&key);
        }
        return Json(serde_json::json!({"ok": true, "host": key, "on": false})).into_response();
    }
    // A Remote Play page showing this console owns its input.
    if crate::rp_stream_api::page_attached(&key) {
        return fail(
            StatusCode::CONFLICT,
            "rp_session_owns_input",
            "A Remote Play page shows this console, and it owns the keyboard and mouse.",
        );
    }
    let lease = r
        .lease_s
        .map(Duration::from_secs)
        .unwrap_or(LEASE_DEFAULT)
        .clamp(Duration::from_secs(1), LEASE_MAX);
    static GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let gen = GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    leases().get_or_insert_with(HashMap::new).insert(
        key.clone(),
        Lease {
            until: Instant::now() + lease,
            length: lease,
            gen,
            status: status_json(true, &SessionState::default(), None, None),
        },
    );
    let status: StatusFn = {
        let key = key.clone();
        Arc::new(move |v| {
            let ended = v["kbm"]["reason"]
                .as_str()
                .is_some_and(|r| r == "taken" || r == "timeout" || r == "left");
            let mut g = leases();
            if let Some(m) = g.as_mut() {
                if ended {
                    if m.get(&key).is_some_and(|l| l.gen == gen) {
                        m.remove(&key);
                    }
                } else if let Some(l) = m.get_mut(&key).filter(|l| l.gen == gen) {
                    l.status = v;
                }
            }
        })
    };
    want(&key, HTTP_OWNER, mouse, keyboard, status.clone());
    // The heartbeat the socket's page would send, until the lease runs out.
    {
        let key = key.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(vinput::HEARTBEAT).await;
                let expired = {
                    let g = leases();
                    match g
                        .as_ref()
                        .and_then(|m| m.get(&key))
                        .filter(|l| l.gen == gen)
                    {
                        Some(l) => Instant::now() >= l.until,
                        None => return, // turned off, or a newer `on`.
                    }
                };
                if expired || crate::rp_stream_api::page_attached(&key) {
                    off(&key, HTTP_OWNER, "left");
                    if let Some(m) = leases().as_mut() {
                        if m.get(&key).is_some_and(|l| l.gen == gen) {
                            m.remove(&key);
                        }
                    }
                    return;
                }
                want(&key, HTTP_OWNER, mouse, keyboard, status.clone());
            }
        });
    }
    // Say what the PS5 sees once the open is answered.
    let until = Instant::now() + PUT_WAIT;
    loop {
        let v = status_of(&key);
        let settled = v["mouse"] == true
            || v["keyboard"] == true
            || (v["err"].is_string() && v["err"] != "vinput_starting");
        if settled || Instant::now() >= until {
            let mut out = v;
            out["ok"] = true.into();
            out["host"] = key.clone().into();
            return Json(out).into_response();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[derive(serde::Deserialize)]
pub struct HttpStatusQuery {
    #[serde(default, alias = "addr", alias = "console")]
    host: String,
}

/// `GET /api/ps5/vinput?host=`.
pub async fn http_get(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HttpStatusQuery>,
) -> Response {
    if let Some(res) = http_gate(peer.ip(), &headers) {
        return res;
    }
    let host = crate::consoles_api::resolve(&q.host);
    let key = host_key(host.trim());
    let mut v = status_of(&key);
    v["host"] = key.into();
    Json(v).into_response()
}

#[derive(serde::Deserialize)]
pub struct HttpReport {
    #[serde(default, alias = "addr", alias = "console")]
    host: String,
    /// One 16-byte report as 32 hex characters: buttons, modifiers, dx (i16 LE), dy (i16 LE),
    /// wheel, hwheel, then up to 8 HID usage IDs held.
    #[serde(default)]
    report_hex: Option<String>,
    /// Several, in order.
    #[serde(default)]
    reports_hex: Vec<String>,
}

fn parse_report(hex: &str) -> Option<[u8; REPORT_LEN]> {
    let hex = hex.trim();
    if hex.len() != REPORT_LEN * 2 || !hex.is_ascii() {
        return None;
    }
    let mut out = [0u8; REPORT_LEN];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

/// `POST /api/ps5/vinput/report`.
pub async fn http_report(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: axum::http::HeaderMap,
    Json(r): Json<HttpReport>,
) -> Response {
    if let Some(res) = http_gate(peer.ip(), &headers) {
        return res;
    }
    let host = crate::consoles_api::resolve(&r.host);
    let key = host_key(host.trim());
    let hexes: Vec<&str> = r
        .report_hex
        .iter()
        .chain(r.reports_hex.iter())
        .map(String::as_str)
        .collect();
    if hexes.is_empty() || hexes.len() > MAX_REPORTS {
        return fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "send report_hex, or at most 256 in reports_hex",
        );
    }
    let mut reports = Vec::with_capacity(hexes.len());
    for h in hexes {
        match parse_report(h) {
            Some(b) => reports.push(b),
            None => {
                return fail(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    "a report is 16 bytes as 32 hex characters",
                )
            }
        }
    }
    // Only while this script has it on: a report never turns anything on by itself.
    if !renew(&key) {
        return fail(
            StatusCode::CONFLICT,
            "not_on",
            "Turn input on first with PUT /api/ps5/vinput.",
        );
    }
    let n = reports.len();
    for b in &reports {
        report(&key, HTTP_OWNER, b);
    }
    let mut v = status_of(&key);
    v["ok"] = true.into();
    v["sent"] = n.into();
    Json(v).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_report_is_sixteen_bytes_in_hex() {
        let r = parse_report("01020304050607080900000000000000").unwrap();
        assert_eq!(r[0], 1);
        assert_eq!(r[8], 9);
        assert!(Report::from_bytes(&r).is_some());
        assert_eq!(
            parse_report("  ffffffffffffffffffffffffffffffff\n"),
            Some([0xff; 16])
        );
        for bad in [
            "",
            "01",
            "zz020304050607080900000000000000",
            "é1020304050607080900000000000000",
        ] {
            assert_eq!(parse_report(bad), None, "{bad}");
        }
    }

    /// With automation opened, a page still cannot reach it by re-pointing its own name.
    #[test]
    fn an_opened_engine_takes_ip_literals_and_listed_names_only() {
        for (name, list, ok) in [
            ("192.168.1.10", "", true),
            ("::1", "", true),
            ("evil.example", "", false),
            ("nas.local", "", false),
            ("nas.local", "nas.local", true),
            ("NAS.local.", "nas.local", true),
            ("nas.local", "other, nas.local", true),
            ("ps5.example.com", "*.example.com", true),
            ("example.com", "*.example.com", true),
            ("badexample.com", "*.example.com", false),
            ("anything", "*", true),
        ] {
            assert_eq!(opened_host_allowed(name, list), ok, "{name} with {list:?}");
        }
    }

    #[tokio::test]
    async fn a_report_never_turns_input_on_by_itself() {
        assert!(!renew("10.0.0.123"));
        let v = status_of("10.0.0.123");
        assert_eq!(v["on"], false);
        assert!(v["lease_s"].is_null());
    }

    fn with_host(h: Option<&str>) -> axum::http::HeaderMap {
        let mut m = axum::http::HeaderMap::new();
        if let Some(h) = h {
            m.insert(axum::http::header::HOST, h.parse().unwrap());
        }
        m
    }

    /// Loopback names at any port only: a rebound name (DNS rebinding), a LAN address or
    /// none at all is refused.
    #[test]
    fn only_a_loopback_host_is_local() {
        for h in [
            "localhost",
            "LOCALHOST:19113",
            "127.0.0.1",
            "127.0.0.1:19114",
            "[::1]",
            "[::1]:19113",
        ] {
            assert!(host_is_local(&with_host(Some(h))), "{h}");
        }
        for h in [
            "evil.example:19113",
            "evil.example",
            "localhost.evil.example",
            "127.0.0.1.nip.io:19113",
            "192.168.1.10:19113",
            "nas.local:19113",
            "tauri.localhost",
            "127.0.0.2:19113",
            "[::2]:19113",
            "[::1]x",
            "::1",
            "localhost:",
            "localhost:80x",
            "",
        ] {
            assert!(!host_is_local(&with_host(Some(h))), "{h}");
        }
        assert!(!host_is_local(&with_host(None)));
        assert_eq!(
            host_not_local(&with_host(None)).status(),
            StatusCode::FORBIDDEN
        );
    }

    #[derive(Default)]
    struct Fake {
        log: Mutex<Vec<String>>,
        /// What the helper can make.
        can: Mutex<(bool, bool)>,
        unreachable: Mutex<bool>,
        old: Mutex<bool>,
        /// The helper forgot the session (it timed out).
        forgot: Mutex<bool>,
        /// Opens still answered `vinput_starting` (the console's process is starting).
        starting: Mutex<u32>,
        /// Heartbeats say the process is being started again.
        restarting: Mutex<bool>,
        /// Nobody is signed in on the console.
        no_user: Mutex<bool>,
        /// Reports are answered with an error.
        refuse: Mutex<bool>,
    }

    impl Fake {
        fn log(&self) -> Vec<String> {
            std::mem::take(&mut *self.log.lock().unwrap())
        }
    }

    impl Port for Fake {
        fn session(&self, _h: &str, op: SessionOp, id: u64) -> Result<Option<SessionState>> {
            assert_ne!(id, 0);
            self.log.lock().unwrap().push(format!("{op:?}"));
            if *self.unreachable.lock().unwrap() {
                anyhow::bail!("no route");
            }
            if *self.old.lock().unwrap() {
                return Ok(None);
            }
            let (cm, ck) = *self.can.lock().unwrap();
            Ok(Some(match op {
                SessionOp::Open { .. } if *self.starting.lock().unwrap() > 0 => {
                    *self.starting.lock().unwrap() -= 1;
                    SessionState {
                        err: Some("vinput_starting".into()),
                        ..Default::default()
                    }
                }
                SessionOp::Open { .. } if *self.no_user.lock().unwrap() => SessionState {
                    err: Some("vinput_no_user".into()),
                    ..Default::default()
                },
                SessionOp::Heartbeat if *self.restarting.lock().unwrap() => SessionState {
                    ok: true,
                    open: true,
                    mouse: cm,
                    keyboard: ck,
                    err: Some("vinput_starting".into()),
                },
                SessionOp::Open { mouse, keyboard } => {
                    let (m, k) = (mouse && cm, keyboard && ck);
                    SessionState {
                        ok: m == mouse && k == keyboard,
                        open: m || k,
                        mouse: m,
                        keyboard: k,
                        err: (m != mouse || k != keyboard).then(|| "vinput_unsupported".into()),
                    }
                }
                SessionOp::Heartbeat if *self.forgot.lock().unwrap() => SessionState {
                    err: Some("vinput_not_open".into()),
                    ..Default::default()
                },
                SessionOp::Heartbeat => SessionState {
                    ok: true,
                    open: true,
                    mouse: cm,
                    keyboard: ck,
                    err: None,
                },
                SessionOp::Close => SessionState {
                    ok: true,
                    ..Default::default()
                },
            }))
        }
        fn report(&self, _h: &str, _id: u64, r: &[Report]) -> Result<Option<ReportAck>> {
            self.log
                .lock()
                .unwrap()
                .push(format!("report {}", vinput::to_hex(r)));
            if *self.refuse.lock().unwrap() {
                return Ok(Some(ReportAck {
                    ok: false,
                    applied: 0,
                    err: Some("vinput_failed".into()),
                }));
            }
            Ok(Some(ReportAck {
                ok: true,
                applied: r.len() as u32,
                err: None,
            }))
        }
    }

    type Seen = Arc<Mutex<Vec<serde_json::Value>>>;

    fn sink() -> (StatusFn, Seen) {
        let seen: Seen = Default::default();
        let s = seen.clone();
        (
            Arc::new(move |v| s.lock().unwrap().push(v["kbm"].clone())),
            seen,
        )
    }

    fn want_cmd(owner: Owner, m: bool, k: bool, st: &StatusFn) -> Cmd {
        Cmd::Want {
            owner,
            mouse: m,
            keyboard: k,
            status: st.clone(),
        }
    }

    fn rep(buttons: u8, dx: i16) -> Report {
        Report {
            buttons,
            dx,
            ..Default::default()
        }
    }

    const P1: Owner = Owner::Page(1);

    #[test]
    fn a_starting_console_is_asked_again_until_its_devices_open() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        *port.starting.lock().unwrap() = 2;
        let t0 = Instant::now();
        let mut l = LinkState::new("10.0.0.2", port.clone(), t0);
        let (st, seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        let s = seen.lock().unwrap().last().cloned().unwrap();
        assert_eq!(s["err"], "vinput_starting");
        assert_eq!(s["mouse"], false);
        // a heartbeat right away does not ask again; after the wait it does, twice
        l.on_cmd(
            want_cmd(P1, true, true, &st),
            t0 + Duration::from_millis(100),
        );
        l.tick(t0 + Duration::from_millis(100));
        assert_eq!(port.log().len(), 1);
        let mut now = t0;
        for _ in 0..4 {
            now += STARTING_RETRY;
            l.on_cmd(want_cmd(P1, true, true, &st), now);
            l.tick(now);
        }
        assert_eq!(
            port.log().iter().filter(|e| e.starts_with("Open")).count(),
            2
        );
        let s = seen.lock().unwrap().last().cloned().unwrap();
        assert_eq!(s["mouse"], true);
        assert_eq!(s["keyboard"], true);
        assert!(s["err"].is_null());
        // the console restarting its process: the session stays, the page sees it, then it clears
        *port.restarting.lock().unwrap() = true;
        now += vinput::HEARTBEAT;
        l.on_cmd(want_cmd(P1, true, true, &st), now);
        l.tick(now);
        assert_eq!(
            seen.lock().unwrap().last().unwrap()["err"],
            "vinput_starting"
        );
        assert_eq!(seen.lock().unwrap().last().unwrap()["mouse"], true);
        *port.restarting.lock().unwrap() = false;
        l.on_cmd(
            Cmd::Report {
                owner: P1,
                report: rep(1, 3),
            },
            now,
        );
        l.tick(now);
        assert!(seen.lock().unwrap().last().unwrap()["err"].is_null());
    }

    #[test]
    fn someone_signing_in_on_the_console_turns_the_devices_on() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        *port.no_user.lock().unwrap() = true;
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        assert_eq!(
            seen.lock().unwrap().last().unwrap()["err"],
            "vinput_no_user"
        );
        // Not asked for every heartbeat.
        let soon = t0 + Duration::from_millis(500);
        l.on_cmd(want_cmd(P1, true, true, &st), soon);
        l.tick(soon);
        assert_eq!(port.log().len(), 1);
        *port.no_user.lock().unwrap() = false;
        let later = t0 + RETRY_AFTER;
        l.on_cmd(want_cmd(P1, true, true, &st), later);
        l.tick(later);
        let s = seen.lock().unwrap().last().cloned().unwrap();
        assert_eq!(s["mouse"], true);
        assert!(s["err"].is_null());
    }

    #[test]
    fn a_release_the_console_refused_is_said_again() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, _) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        let held = |buttons, dx| Cmd::Report {
            owner: P1,
            report: rep(buttons, dx),
        };
        l.on_cmd(held(1, 0), t0);
        l.tick(t0);
        port.log();
        *port.refuse.lock().unwrap() = true;
        l.on_cmd(held(0, 5), t0);
        l.tick(t0);
        l.tick(t0 + Duration::from_millis(50));
        assert_eq!(port.log().len(), 1, "not again at once");
        *port.refuse.lock().unwrap() = false;
        let mut now = t0 + vinput::HEARTBEAT;
        l.tick(now);
        // Let go, without the motion a second time; then only heartbeats.
        assert_eq!(
            port.log(),
            vec![format!("report {}", vinput::to_hex(&[rep(0, 0)]))]
        );
        now += vinput::HEARTBEAT;
        l.tick(now);
        assert_eq!(port.log(), vec!["Heartbeat".to_string()]);
        // Turned off while something is held: the same.
        l.on_cmd(want_cmd(P1, true, true, &st), now);
        l.on_cmd(held(1, 0), now);
        l.tick(now);
        *port.refuse.lock().unwrap() = true;
        l.on_cmd(
            Cmd::Off {
                owner: P1,
                why: "off",
            },
            now,
        );
        *port.refuse.lock().unwrap() = false;
        port.log();
        l.tick(now + vinput::HEARTBEAT);
        assert_eq!(
            port.log(),
            vec![format!("report {}", vinput::to_hex(&[Report::RELEASED]))]
        );
    }

    /// Whatever ends a client (its socket, the stream, another one), what it held goes with the
    /// session: the helper lets go of everything on close.
    #[test]
    fn a_client_that_leaves_with_a_button_held_closes_the_session() {
        for why in ["left", "timeout", "taken"] {
            let port = Arc::new(Fake::default());
            *port.can.lock().unwrap() = (true, true);
            let t0 = Instant::now();
            let mut l = LinkState::new("h", port.clone(), t0);
            let (st, seen) = sink();
            l.on_cmd(want_cmd(P1, true, true, &st), t0);
            l.on_cmd(
                Cmd::Report {
                    owner: P1,
                    report: rep(1, 0),
                },
                t0,
            );
            l.tick(t0);
            port.log();
            match why {
                "left" => l.on_cmd(Cmd::Off { owner: P1, why }, t0),
                "timeout" => l.tick(t0 + vinput::TIMEOUT + Duration::from_millis(1)),
                _ => l.on_cmd(want_cmd(Owner::Page(2), true, true, &st), t0),
            }
            assert_eq!(port.log()[0], "Close", "{why}");
            assert!(seen.lock().unwrap().iter().any(|v| v["reason"] == why));
        }
    }

    #[test]
    fn the_stub_console_says_not_supported_and_nothing_is_sent() {
        let port = Arc::new(Fake::default()); // can make nothing: today's helper
        let t0 = Instant::now();
        let mut l = LinkState::new("10.0.0.2", port.clone(), t0);
        let (st, seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        assert_eq!(
            port.log(),
            vec!["Open { mouse: true, keyboard: true }".to_string()]
        );
        let s = seen.lock().unwrap().last().cloned().unwrap();
        assert_eq!(s["on"], true);
        assert_eq!(s["mouse"], false);
        assert_eq!(s["keyboard"], false);
        assert_eq!(s["err"], "vinput_unsupported");
        // heartbeats do not ask again, reports go nowhere, and nothing is kept open
        for i in 1..5 {
            let now = t0 + Duration::from_millis(500 * i);
            l.on_cmd(want_cmd(P1, true, true, &st), now);
            l.on_cmd(
                Cmd::Report {
                    owner: P1,
                    report: rep(1, 3),
                },
                now,
            );
            l.tick(now);
        }
        assert!(port.log().is_empty());
        // one status, not one per heartbeat
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn reports_go_in_order_merged_and_the_session_is_kept_then_closed() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, seen) = sink();
        l.on_cmd(want_cmd(P1, true, false, &st), t0);
        assert_eq!(seen.lock().unwrap().last().unwrap()["mouse"], true);
        port.log();
        for r in [rep(0, 1), rep(0, 2), rep(1, 0), rep(0, 0)] {
            l.on_cmd(
                Cmd::Report {
                    owner: P1,
                    report: r,
                },
                t0,
            );
        }
        // another owner's report is dropped
        l.on_cmd(
            Cmd::Report {
                owner: Owner::Page(2),
                report: rep(4, 9),
            },
            t0,
        );
        l.tick(t0);
        let log = port.log();
        assert_eq!(log.len(), 1);
        assert_eq!(
            log[0],
            format!(
                "report {}",
                vinput::to_hex(&[rep(0, 3), rep(1, 0), rep(0, 0)])
            )
        );
        // quiet but wanted: a heartbeat every 500 ms
        l.on_cmd(
            want_cmd(P1, true, false, &st),
            t0 + Duration::from_millis(400),
        );
        l.tick(t0 + Duration::from_millis(400));
        assert!(port.log().is_empty());
        l.tick(t0 + Duration::from_millis(500));
        assert_eq!(port.log(), vec!["Heartbeat".to_string()]);
        // off: everything is let go at once, the devices stay 5 s (kept alive), then go
        let t1 = t0 + Duration::from_millis(600);
        l.on_cmd(
            Cmd::Off {
                owner: P1,
                why: "off",
            },
            t1,
        );
        assert_eq!(
            port.log(),
            vec![format!("report {}", vinput::to_hex(&[Report::RELEASED]))]
        );
        let last = seen.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last["on"], false);
        assert_eq!(last["reason"], "off");
        // reports while off go nowhere
        l.on_cmd(
            Cmd::Report {
                owner: P1,
                report: rep(1, 1),
            },
            t1,
        );
        l.tick(t1 + vinput::HEARTBEAT);
        assert_eq!(port.log(), vec!["Heartbeat".to_string()]);
        l.tick(t1 + LINGER);
        assert_eq!(port.log(), vec!["Close".to_string()]);
    }

    #[test]
    fn a_session_counts_the_mouse_and_keyboard_reports_the_console_took() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, _seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        let send = |l: &mut LinkState<Fake>, r: Report, at: Instant| {
            l.on_cmd(
                Cmd::Report {
                    owner: P1,
                    report: r,
                },
                at,
            );
            l.tick(at);
        };
        // motion, a click (down and up), a wheel notch: four mouse reports
        send(&mut l, rep(0, 5), t0);
        send(&mut l, rep(1, 0), t0);
        send(&mut l, rep(0, 0), t0);
        send(
            &mut l,
            Report {
                wheel: -1,
                ..Default::default()
            },
            t0,
        );
        // a key down and up: two keyboard reports, no mouse
        let mut key = Report::default();
        key.keys[0] = 0x28;
        send(&mut l, key, t0);
        send(&mut l, Report::default(), t0);
        let s = l.sent();
        assert_eq!((s.mouse, s.keyboard, s.refused), (4, 2, 0));
        // the console refusing: counted apart, never as taken
        *port.refuse.lock().unwrap() = true;
        send(&mut l, rep(0, 7), t0);
        let s = l.sent();
        assert_eq!((s.mouse, s.keyboard, s.refused), (4, 2, 1));
        // the session ends: the counts start again for the next one
        l.on_cmd(
            Cmd::Off {
                owner: P1,
                why: "left",
            },
            t0,
        );
        assert_eq!(l.sent(), Sent::default());
    }

    #[test]
    fn turned_on_again_within_five_seconds_the_devices_are_kept() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, _seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        l.on_cmd(
            Cmd::Off {
                owner: P1,
                why: "off",
            },
            t0,
        );
        port.log();
        l.on_cmd(want_cmd(P1, true, true, &st), t0 + Duration::from_secs(2));
        assert!(port.log().is_empty(), "no new open");
        let t6 = t0 + LINGER + Duration::from_secs(1);
        l.on_cmd(want_cmd(P1, true, true, &st), t6);
        l.tick(t6);
        assert!(!port.log().contains(&"Close".to_string()));
        // leaving the stream removes them at once
        l.on_cmd(
            Cmd::Off {
                owner: P1,
                why: "left",
            },
            t0 + Duration::from_secs(7),
        );
        assert_eq!(port.log(), vec!["Close".to_string()]);
    }

    #[test]
    fn a_page_that_goes_quiet_is_let_go_after_two_seconds() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        port.log();
        let mut t = t0;
        // the engine keeps the helper alive only while the page's heartbeat is fresh
        while t < t0 + Duration::from_millis(1900) {
            t += Duration::from_millis(100);
            l.tick(t);
        }
        assert!(port.log().iter().all(|s| s == "Heartbeat"));
        l.tick(t0 + vinput::TIMEOUT + Duration::from_millis(1));
        assert_eq!(port.log(), vec!["Close".to_string()]);
        assert_eq!(seen.lock().unwrap().last().unwrap()["reason"], "timeout");
        assert!(l.idle_for(t0 + Duration::from_secs(3)).is_some());
    }

    #[test]
    fn a_new_owner_takes_over_and_the_old_one_is_let_go_first() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (a, seen_a) = sink();
        let (b, seen_b) = sink();
        l.on_cmd(want_cmd(P1, true, true, &a), t0);
        let first = l.token;
        port.log();
        l.on_cmd(want_cmd(Owner::Local(5), true, false, &b), t0);
        assert_eq!(
            port.log(),
            vec![
                "Close".to_string(),
                "Open { mouse: true, keyboard: false }".to_string()
            ]
        );
        assert_ne!(l.token, first, "a new owner gets a new token");
        assert_eq!(seen_a.lock().unwrap().last().unwrap()["reason"], "taken");
        assert_eq!(seen_b.lock().unwrap().last().unwrap()["mouse"], true);
        // the old owner's off does nothing now
        l.on_cmd(
            Cmd::Off {
                owner: P1,
                why: "left",
            },
            t0,
        );
        assert!(port.log().is_empty());
    }

    #[test]
    fn an_older_helper_and_an_unreachable_one_are_said_plainly() {
        let port = Arc::new(Fake::default());
        *port.old.lock().unwrap() = true;
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        assert_eq!(
            seen.lock().unwrap().last().unwrap()["err"],
            "vinput_helper_old"
        );

        let port = Arc::new(Fake::default());
        *port.unreachable.lock().unwrap() = true;
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        assert_eq!(seen.lock().unwrap().last().unwrap()["err"], "unreachable");
        port.log();
        // not asked again on every heartbeat, but after the wait
        l.on_cmd(
            want_cmd(P1, true, true, &st),
            t0 + Duration::from_millis(500),
        );
        l.tick(t0 + Duration::from_millis(500));
        assert!(port.log().is_empty());
        *port.unreachable.lock().unwrap() = false;
        *port.can.lock().unwrap() = (true, true);
        l.on_cmd(want_cmd(P1, true, true, &st), t0 + RETRY_AFTER);
        l.tick(t0 + RETRY_AFTER);
        assert!(port.log().iter().any(|s| s.starts_with("Open")));
        let last = seen.lock().unwrap().last().cloned().unwrap();
        assert_eq!(
            (last["mouse"].clone(), last["err"].clone()),
            (true.into(), serde_json::Value::Null)
        );
    }

    #[test]
    fn a_helper_that_forgot_the_session_is_opened_again() {
        let port = Arc::new(Fake::default());
        *port.can.lock().unwrap() = (true, true);
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, _seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        *port.forgot.lock().unwrap() = true;
        l.tick(t0 + vinput::HEARTBEAT);
        assert!(!l.helper.open);
        *port.forgot.lock().unwrap() = false;
        port.log();
        l.on_cmd(want_cmd(P1, true, true, &st), t0 + vinput::HEARTBEAT);
        assert_eq!(
            port.log(),
            vec!["Open { mouse: true, keyboard: true }".to_string()]
        );
    }

    #[test]
    fn another_computer_taking_the_devices_is_not_fought_over() {
        struct Taken(Mutex<Vec<String>>);
        impl Port for Taken {
            fn session(&self, _h: &str, op: SessionOp, _id: u64) -> Result<Option<SessionState>> {
                self.0.lock().unwrap().push(format!("{op:?}"));
                Ok(Some(match op {
                    SessionOp::Open { .. } => SessionState {
                        ok: true,
                        open: true,
                        mouse: true,
                        keyboard: true,
                        err: None,
                    },
                    _ => SessionState {
                        err: Some("vinput_not_owner".into()),
                        ..Default::default()
                    },
                }))
            }
            fn report(&self, _h: &str, _id: u64, _r: &[Report]) -> Result<Option<ReportAck>> {
                Ok(None)
            }
        }
        let port = Arc::new(Taken(Mutex::new(vec![])));
        let t0 = Instant::now();
        let mut l = LinkState::new("h", port.clone(), t0);
        let (st, seen) = sink();
        l.on_cmd(want_cmd(P1, true, true, &st), t0);
        l.tick(t0 + vinput::HEARTBEAT);
        assert_eq!(seen.lock().unwrap().last().unwrap()["err"], "vinput_taken");
        port.0.lock().unwrap().clear();
        l.on_cmd(want_cmd(P1, true, true, &st), t0 + vinput::HEARTBEAT);
        assert!(
            port.0.lock().unwrap().is_empty(),
            "not opened again by itself"
        );
    }

    #[test]
    fn a_console_is_one_link_with_or_without_its_port() {
        assert_eq!(host_key("10.0.0.2:9120"), "10.0.0.2");
        assert_eq!(host_key("10.0.0.2"), "10.0.0.2");
        assert_eq!(host_key("[fe80::1]:9120"), "[fe80::1]");
        assert_eq!(host_key("fe80::1"), "fe80::1");
    }

    #[test]
    fn only_this_machine_may_send_input_without_a_stream() {
        assert!(local_allowed("127.0.0.1".parse().unwrap()));
        assert!(local_allowed("::1".parse().unwrap()));
        assert!(!local_allowed("192.168.1.20".parse().unwrap()));
    }

    #[test]
    fn a_kbm_message_with_nothing_wanted_is_off() {
        let m: KbmMsg = serde_json::from_str(r#"{"on":true}"#).unwrap();
        assert!(m.on && !m.mouse && !m.keyboard);
    }
}
