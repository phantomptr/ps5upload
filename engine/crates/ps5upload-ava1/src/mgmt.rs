//! The AVA1 implementation of `ps5upload_core::mgmt::MgmtTransport`.
//!
//! One pooled session per console (`pool().session`), shared with every transfer: a
//! second session for the same identity would evict the first (SPEC.md section 8), so this
//! module never connects on its own. Calls take a permit from a per-console gate that
//! holds back two of the eight in-flight slots for `node.status`, `job.status`,
//! `job.cancel` and `job.list`, so a flood of slow calls can never hide a cancel or
//! liveness (SPEC.md section 7.4).
//!
//! Callers keep the legacy bodies; `mgmt_convert` maps them to the typed ones, large reads
//! loop on `eof` and large writes go in `FsWrite` chunks.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::gen::{self, MgmtText};
use anyhow::Result;
use ava1::wire::Message;
use ava1::Ava1Error;
use ps5upload_core::mgmt::{
    self, ops, JobCall, JobOp, JobProgress, Method, MgmtError, MgmtTransport,
};
use tokio::sync::{Semaphore, SemaphorePermit};

#[path = "mgmt_paged.rs"]
mod paged;

use crate::mgmt_convert as conv;
use crate::pool::{host_of, pool, Pool};

/// In-flight calls the payload allows per session (`RPC_WORKERS`, SPEC.md section 7.4).
pub const IN_FLIGHT: usize = ava1::server::RPC_WORKERS;
/// Slots only `node.status`, `job.status`, `job.cancel` and `job.list` may use.
pub const RESERVED: usize = 2;
/// Slots every other method shares.
pub const GENERAL: usize = IN_FLIGHT - RESERVED;
/// `ERR_BUSY` is retried this many times, with these pauses, and never surfaced as a
/// payload failure while a retry is left.
/// How long the connect that checks a quiet session's console may take (`status_rpc`).
pub const LIVENESS_CONNECT: Duration = Duration::from_millis(500);
/// A pooled session that has heard nothing from its console for this long (no Pong to the
/// Pings the link sends every 2 s, no reply) while a status call waits is dead, not busy.
pub const STALE_SILENCE: Duration = Duration::from_secs(4);
/// The status route's bound on one `node.status` attempt: a helper answers it in milliseconds,
/// so waiting longer only holds a client that is trying to show whether the console is there.
pub const STATUS_TIMEOUT: Duration = Duration::from_secs(2);
/// The same through Tailscale: a relay from a phone on mobile data took 0.5 to 1.2 s per round
/// trip (#1055: every status timed out at 2 s right after a session through it connected, and
/// the app showed the PS5 as not answering).
pub const STATUS_TIMEOUT_TAILNET: Duration = Duration::from_secs(8);
/// [`STALE_SILENCE`] through Tailscale: the 2 s pings' answers come late and bunched there.
pub const STALE_SILENCE_TAILNET: Duration = Duration::from_secs(10);

/// The status wait and the silence that ends a session, for `addr` the way the router sends it
/// now: `timeout` (the caller's home-sized wait) and [`STALE_SILENCE`] at home, the longer
/// Tailscale ones through it.
fn status_waits(addr: &str, timeout: Duration) -> (Duration, Duration) {
    let via = ps5upload_core::route::via(&ps5upload_core::events::console_host(addr));
    status_waits_by(&via, timeout)
}

fn status_waits_by(via: &ps5upload_core::route::Via, timeout: Duration) -> (Duration, Duration) {
    (
        ps5upload_core::route::wait_by(via, timeout, STATUS_TIMEOUT_TAILNET),
        ps5upload_core::route::wait_by(via, STALE_SILENCE, STALE_SILENCE_TAILNET),
    )
}
/// The reason token of a status call that timed out on a session whose console is still
/// talking (its port answers, its Pongs keep coming): the helper is busy, not gone. Not a
/// verdict about the console.
pub const STATUS_SLOW: &str = "status_slow";

pub const BUSY_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(100),
    Duration::from_millis(300),
    Duration::from_millis(900),
];

/// True for the methods the reserved slots exist for.
pub fn is_priority(method: u16) -> bool {
    matches!(
        method,
        gen::METHOD_NODE_STATUS
            | gen::METHOD_JOB_STATUS
            | gen::METHOD_JOB_CANCEL
            | gen::METHOD_JOB_LIST
    )
}

/// Methods that change nothing, so a call lost with its session may be sent again on the
/// next session. Everything else is never repeated: it may already have run. `net.speedtest`
/// changes nothing but takes seconds of link time, so it is not resent either (review 005 section 3).
/// `log.klog` is a consuming read of `/dev/klog`: a lost first call may have drained it, and
/// the resend would then return an empty log as the answer, so it is not resent either.
/// A session as an RPC holds it: as a read ([`crate::pool::ReadHold`]) or a plain use.
enum Held {
    Read(crate::pool::ReadHold),
    Use(std::sync::Arc<ava1::session::Session>),
}

impl std::ops::Deref for Held {
    type Target = std::sync::Arc<ava1::session::Session>;
    fn deref(&self) -> &Self::Target {
        match self {
            Held::Read(r) => r,
            Held::Use(s) => s,
        }
    }
}

fn is_read_only(method: u16) -> bool {
    matches!(
        method,
        gen::METHOD_NODE_STATUS
            | gen::METHOD_JOB_STATUS
            | gen::METHOD_JOB_LIST
            | gen::METHOD_FS_VOLUMES
            | gen::METHOD_FS_LIST
            | gen::METHOD_FS_STAT
            | gen::METHOD_FS_FREESPACE
            | gen::METHOD_FS_READ
            | gen::METHOD_LOG_SYSLOG
            | gen::METHOD_NET_INTERFACES
            | gen::METHOD_NET_REACH
            | gen::METHOD_HW_FPS
            | gen::METHOD_REG_READ
            // the console journal: a read, safe to send again
            | gen::METHOD_EVENTS
            | gen::METHOD_HW_INFO
            | gen::METHOD_HW_TEMPS
            | gen::METHOD_HW_POWER
            | gen::METHOD_HW_STORAGE
            | gen::METHOD_APP_LIST
            | gen::METHOD_APP_INFO_QUERY
            | gen::METHOD_APP_DB_QUERY
            | gen::METHOD_PROC_FOCUS
            | gen::METHOD_PROC_LIST
            | gen::METHOD_PROC_PROCESS_LIST
            | gen::METHOD_PROC_MODULES
            | gen::METHOD_SAVES_LIST
            | gen::METHOD_SHOTS_LIST
            | gen::METHOD_VIDEOS_LIST
            | gen::METHOD_INDEX_STATUS
            | gen::METHOD_INDEX_SEARCH
            // P3 Task 7: reads of the hardware, accounts, cheats, notices and Remote Play state
            | gen::METHOD_HW_DRIVE_SENSORS
            | gen::METHOD_HW_FAN_CURVE_GET
            | gen::METHOD_POWER_TELEMETRY
            | gen::METHOD_TIME_GET
            | gen::METHOD_TIME_STATE_GET
            | gen::METHOD_USER_LIST
            | gen::METHOD_PROFILE_INFO
            | gen::METHOD_BACKUP_LIST
            | gen::METHOD_CHEATS_LIST
            | gen::METHOD_CHEATS_GET
            | gen::METHOD_CHEATS_STATUS
            | gen::METHOD_SMP_META_STATS
            | gen::METHOD_SDK_SCAN
            | gen::METHOD_FWSPOOF_STATUS
            | gen::METHOD_NOTIF_LIST
            | gen::METHOD_ACTIVITY_GET
            | gen::METHOD_ACTIVITY_DB_QUERY
            | gen::METHOD_RP_STATUS
            | gen::METHOD_RP_READINESS
            | gen::METHOD_RP_DEVICES
            | gen::METHOD_FILES_PREFS_GET
            | gen::METHOD_MESH_STATE
            | gen::METHOD_MESH_DOC_GET
            | gen::METHOD_PROFILE_NP_STATE
            | gen::METHOD_VINPUT_CAPS
            | gen::METHOD_VPAD_OUTPUT
            | gen::METHOD_VPAD_STATUS
    )
}

/// The Sony-lock methods that can run for seconds (register / unregister may take 10 s or more,
/// launch is patient). The payload serialises them under `sony_api_lock`, so more than
/// [`SONY_LONG`] of them in flight would only park workers that other calls need.
pub fn is_sony_long(method: u16) -> bool {
    matches!(
        method,
        gen::METHOD_APP_REGISTER | gen::METHOD_APP_UNREGISTER | gen::METHOD_APP_LAUNCH
    )
}

/// Slots of the general pool the long Sony-lock methods may hold at once.
pub const SONY_LONG: usize = 2;

/// The per-console in-flight gate: [`GENERAL`] slots for everyone, [`RESERVED`] more for
/// the priority methods. The total never exceeds the payload's eight.
pub struct MgmtGate {
    general: Semaphore,
    reserved: Semaphore,
    sony_long: Semaphore,
}

impl Default for MgmtGate {
    fn default() -> Self {
        Self {
            general: Semaphore::new(GENERAL),
            reserved: Semaphore::new(RESERVED),
            sony_long: Semaphore::new(SONY_LONG),
        }
    }
}

/// What a call holds while it is in flight: its slot, and for the long Sony-lock methods
/// one of the [`SONY_LONG`] sub-slots as well.
pub struct CallPermit<'a> {
    _sony: Option<SemaphorePermit<'a>>,
    _slot: SemaphorePermit<'a>,
}

impl MgmtGate {
    pub async fn acquire(&self, priority: bool) -> SemaphorePermit<'_> {
        if !priority {
            return self.general.acquire().await.expect("gate is never closed");
        }
        if let Ok(p) = self.general.try_acquire() {
            return p;
        }
        tokio::select! {
            biased;
            p = self.general.acquire() => p.expect("gate is never closed"),
            p = self.reserved.acquire() => p.expect("gate is never closed"),
        }
    }

    /// The permit for `method`: the sub-limit first (long Sony-lock methods only), then the slot.
    /// Priority methods never take the sub-limit, so it cannot delay a cancel.
    pub async fn acquire_for(&self, method: u16) -> CallPermit<'_> {
        let sony = if is_sony_long(method) {
            Some(
                self.sony_long
                    .acquire()
                    .await
                    .expect("gate is never closed"),
            )
        } else {
            None
        };
        CallPermit {
            _sony: sony,
            _slot: self.acquire(is_priority(method)).await,
        }
    }

    /// Calls currently holding a slot.
    pub fn in_flight(&self) -> usize {
        let (g, r) = self.available();
        (GENERAL + RESERVED).saturating_sub(g + r)
    }

    /// Free general / reserved slots (test seam).
    pub fn available(&self) -> (usize, usize) {
        (
            self.general.available_permits(),
            self.reserved.available_permits(),
        )
    }
}

/// The text of an RPC timeout. `behind` is set when the call never got a gate slot: it
/// queued behind that many calls instead of being slow itself (review L4).
/// The reason token of a call whose request is larger than one AVA1 request may be.
pub const REQUEST_TOO_LARGE: &str = "request_too_large";

/// A request body the console would never accept: larger than `RPC_REQUEST_MAX` (SPEC.md §7.4).
/// Sent anyway, its frame is over the console's 64 KiB control limit and the console ends the
/// whole session for it, taking every transfer and call on that session with it, and a session
/// through the console's USB adapter then reads as a failed adapter (#986). So it is refused
/// here, before it is sent, as the call's own error.
pub(crate) fn too_large(label: &str, len: usize) -> Option<anyhow::Error> {
    (len > ava1::frame::RPC_REQUEST_MAX).then(|| {
        MgmtError {
            label: label.to_string(),
            status: gen::ERR_PROTOCOL,
            cause: format!(
                "{REQUEST_TOO_LARGE}: {len} bytes (at most {})",
                ava1::frame::RPC_REQUEST_MAX
            ),
        }
        .into()
    })
}

fn timeout_message(label: &str, timeout: Duration, behind: Option<usize>) -> String {
    match behind {
        Some(n) => format!("{label}: timed out after {timeout:?} waiting behind {n} calls"),
        None => format!("{label}: timed out after {timeout:?}"),
    }
}

enum PoolRef {
    Global,
    Fixed(&'static Pool),
}

/// First line of a `log.klog` / `log.syslog` reply the console had to clamp (SPEC.md section 7.3).
pub const TAIL_CLIPPED: &str =
    "[earlier log text omitted: the console returned only the newest part of this log]\n";

pub struct AvaTransport {
    pool: PoolRef,
    gates: Mutex<HashMap<String, Arc<MgmtGate>>>,
    busy_delays: [Duration; 3],
}

/// Registers the AVA1 transport for this process (the engine calls it once at start).
pub fn install() {
    mgmt::set_transport(Arc::new(AvaTransport::global()));
}

impl AvaTransport {
    /// Over the process's pool, the one every transfer shares.
    pub fn global() -> Self {
        Self::with(PoolRef::Global)
    }

    /// Over an explicit pool (tests). The pool must outlive every call; leak it.
    pub fn with_pool(pool: &'static Pool) -> Self {
        Self::with(PoolRef::Fixed(pool))
    }

    fn with(pool: PoolRef) -> Self {
        Self {
            pool,
            gates: Mutex::default(),
            busy_delays: BUSY_RETRY_DELAYS,
        }
    }

    /// Test seam: shorter `ERR_BUSY` pauses.
    pub fn with_busy_delays(mut self, d: [Duration; 3]) -> Self {
        self.busy_delays = d;
        self
    }

    pub(crate) fn pool(&self) -> &Pool {
        match &self.pool {
            PoolRef::Global => pool(),
            PoolRef::Fixed(p) => p,
        }
    }

    /// The gate of a console, keyed by host like the pool's sessions: two ports of one console
    /// share one gate of eight.
    pub fn gate(&self, console: &str) -> Arc<MgmtGate> {
        self.gates
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(host_of(console))
            .or_default()
            .clone()
    }

    /// Whether this console can be used for management at all: a paired AVA1 session exists (or
    /// opens now) and its node advertises `CAP_MGMT` (the node says so in its `ServerInfo`;
    /// nothing is sent to find out). Anything else is the error the person can act on
    /// (`helper_not_ava1`: nothing listening or an older helper; `not_paired`).
    pub(crate) fn ensure(&self, console: &str, label: &str) -> Result<()> {
        self.ensure_traced(console, label, &mut crate::console::SessionTrace::default())
    }

    /// [`ensure`](Self::ensure), saying in `trace` what it did (for the connect timings).
    fn ensure_traced(
        &self,
        console: &str,
        label: &str,
        trace: &mut crate::console::SessionTrace,
    ) -> Result<()> {
        use crate::console::{
            require_in_traced, AVA1_UNREACHABLE, CONSOLE_REST_MODE, HELPER_ALIVE_UNREADABLE,
            HELPER_NOT_AVA1, HELPER_TOO_NEW, NOT_PAIRED,
        };
        require_in_traced(self.pool(), console, gen::CAP_MGMT, trace).map_err(|f| {
            match f.reason.as_str() {
                HELPER_NOT_AVA1 => mgmt::helper_not_ava1_because(label, &f.detail),
                // The token leads the text so a status route can name it (`reason`). A helper
                // that answered but cannot be used says so (12.6.15): it is running.
                CONSOLE_REST_MODE | AVA1_UNREACHABLE | HELPER_ALIVE_UNREADABLE | HELPER_TOO_NEW => {
                    mgmt::console_unusable(label, &f.reason, &f.detail)
                }
                NOT_PAIRED => MgmtError {
                    label: label.to_string(),
                    status: gen::ERR_NOT_PAIRED,
                    cause: NOT_PAIRED.into(),
                }
                .into(),
                _ => anyhow::anyhow!("management call {label} failed: {}", f.detail),
            }
        })
    }

    /// One RPC: gate permit, `ERR_BUSY` retries, one resend on a lost session for
    /// read-only methods. `Ok` is the body of a status-0 reply; a non-zero status is a
    /// [`MgmtError`] carrying the legacy token.
    pub(crate) async fn rpc(
        &self,
        console: &str,
        method: u16,
        label: &str,
        body: &[u8],
        timeout: Duration,
    ) -> Result<Vec<u8>> {
        if let Some(e) = too_large(label, body.len()) {
            return Err(e);
        }
        let gate = self.gate(console);
        let mut busy = 0usize;
        let mut resent = false;
        loop {
            let queued = std::sync::atomic::AtomicBool::new(false);
            let attempt = tokio::time::timeout(timeout, async {
                // A read is sent again on a lost session (below), so it holds the session as a
                // read: a route change may let the session go under it (#986: the journal's
                // long-poll kept every upload off the console's USB adapter).
                let session = if is_read_only(method) {
                    Held::Read(self.pool().session_for_read(console).await?)
                } else {
                    Held::Use(self.pool().session(console).await?)
                };
                queued.store(true, std::sync::atomic::Ordering::Relaxed);
                let _permit = gate.acquire_for(method).await;
                queued.store(false, std::sync::atomic::Ordering::Relaxed);
                // The caller's bound, not the session default, is the limit a long call (a big
                // hash, a calibration) meets. The inner bound sits just past it so the outer
                // timeout always fires first and keeps its own error and accounting.
                session
                    .rpc_within(method, body, timeout + Duration::from_secs(1))
                    .await
            })
            .await;
            let reply = match attempt {
                Err(_) => {
                    let behind = queued
                        .load(std::sync::atomic::Ordering::Relaxed)
                        .then(|| gate.in_flight());
                    return Err(anyhow::anyhow!(
                        "{}",
                        timeout_message(label, timeout, behind)
                    ));
                }
                Ok(Err(e)) => {
                    let lost =
                        matches!(e, Ava1Error::Lost(_) | Ava1Error::Closed | Ava1Error::Io(_));
                    if lost && is_read_only(method) && !resent {
                        resent = true;
                        continue;
                    }
                    return Err(map_transport_error(label, e));
                }
                Ok(Ok(r)) => r,
            };
            // Any reply is the console talking: the session is alive (see `Pool::silent_for`).
            self.pool().note_alive(console).await;
            if reply.status == gen::STATUS_OK {
                return Ok(reply.body);
            }
            if reply.status == gen::ERR_BUSY
                && busy < self.busy_delays.len()
                && !falls_asleep(&reply.body)
            {
                tokio::time::sleep(self.busy_delays[busy]).await;
                busy += 1;
                continue;
            }
            return Err(refusal(label, reply.status, &reply.body).into());
        }
    }

    /// `node.status`, the liveness check every client polls, failing fast on a pooled session
    /// that went quiet.
    ///
    /// A session to a console that went into rest mode, was switched off or lost its network
    /// looks open for up to 12 s (the link's own dead-peer limit), and every call on it waits
    /// that long: a status poll answered "the engine did not answer" (the client gives up
    /// first), and the console stayed "checking" well after it was back. So when the call does
    /// not answer within `timeout`:
    ///
    /// - a plain connect to the helper's port is refused or unanswered: the console is gone.
    ///   The session is dropped and the answer is `ava1_unreachable` at once (the next check
    ///   asks DDP whether it is resting);
    /// - the port answers but the session has heard nothing from the console (no Pong, no
    ///   reply) for [`STALE_SILENCE`]: the session is dead. It is dropped and the call made once
    ///   more on a new one;
    /// - otherwise the helper is alive and only slow (a long scan): the timeout is the answer,
    ///   and the session, which transfers may be using, is kept.
    async fn status_rpc(
        &self,
        console: &str,
        label: &str,
        timeout: Duration,
        stale: Duration,
        tr: &mut crate::timings::ConnectTiming,
    ) -> Result<Vec<u8>> {
        let id = gen::METHOD_NODE_STATUS;
        let gate = self.gate(console);
        let mut renewed = false;
        let mut busy = 0usize;
        loop {
            let t = std::time::Instant::now();
            let session = match tokio::time::timeout(timeout, self.pool().session_for_read(console))
                .await
            {
                Err(_) => return Err(anyhow::anyhow!("{}", timeout_message(label, timeout, None))),
                Ok(Err(e)) => return Err(map_transport_error(label, e)),
                Ok(Ok(s)) => s,
            };
            if renewed && tr.handshake_ms.is_none() {
                tr.handshake_ms = Some(t.elapsed().as_millis() as u64);
            }
            let t = std::time::Instant::now();
            let attempt = tokio::time::timeout(timeout, async {
                let _permit = gate.acquire_for(id).await;
                session
                    .rpc_within(id, &[], timeout + Duration::from_secs(1))
                    .await
            })
            .await;
            tr.status_ms = Some(t.elapsed().as_millis() as u64);
            let reply = match attempt {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    let lost =
                        matches!(e, Ava1Error::Lost(_) | Ava1Error::Closed | Ava1Error::Io(_));
                    if lost && !renewed {
                        renewed = true;
                        self.pool().forget_if(console, &session).await;
                        continue;
                    }
                    return Err(map_transport_error(label, e));
                }
                Err(_) if !renewed => {
                    let t = std::time::Instant::now();
                    let dial = self.pool().dial_addr(console);
                    let answers = matches!(
                        tokio::time::timeout(
                            LIVENESS_CONNECT,
                            tokio::net::TcpStream::connect(&dial)
                        )
                        .await,
                        Ok(Ok(_))
                    );
                    tr.tcp_ms = Some(t.elapsed().as_millis() as u64);
                    tr.tcp_ok = Some(answers);
                    if !answers {
                        self.pool().forget_if(console, &session).await;
                        tr.stale_session_dropped = true;
                        return Err(mgmt::console_unusable(
                            label,
                            crate::console::AVA1_UNREACHABLE,
                            "the console stopped answering on its open connection",
                        ));
                    }
                    let quiet = self.pool().silent_for(console, &session).await;
                    if quiet.is_some_and(|q| q >= stale) {
                        self.pool().forget_if(console, &session).await;
                        tr.stale_session_dropped = true;
                        renewed = true;
                        continue;
                    }
                    // Alive and talking, only slow: a client holds what it knew (`STATUS_SLOW`).
                    return Err(mgmt::console_unusable(
                        label,
                        STATUS_SLOW,
                        &timeout_message(label, timeout, None),
                    ));
                }
                Err(_) => return Err(anyhow::anyhow!("{}", timeout_message(label, timeout, None))),
            };
            self.pool().note_alive(console).await;
            if reply.status == gen::STATUS_OK {
                return Ok(reply.body);
            }
            if reply.status == gen::ERR_BUSY
                && busy < self.busy_delays.len()
                && !falls_asleep(&reply.body)
            {
                tokio::time::sleep(self.busy_delays[busy]).await;
                busy += 1;
                continue;
            }
            return Err(refusal(label, reply.status, &reply.body).into());
        }
    }

    /// The whole `node.status` call through [`status_rpc`](Self::status_rpc), recorded as the
    /// console's last check (`crate::timings`).
    fn status_call(&self, addr: &str, label: &str, timeout: Duration) -> Result<Option<Vec<u8>>> {
        let t0 = std::time::Instant::now();
        let mut tr = crate::timings::ConnectTiming {
            console: host_of(addr),
            at_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
            ..Default::default()
        };
        let mut st = crate::console::SessionTrace::default();
        let r = run_blocking(|| {
            let (timeout, stale) = status_waits(addr, timeout);
            self.ensure_traced(addr, label, &mut st)?;
            let body = crate::block_on(self.status_rpc(addr, label, timeout, stale, &mut tr))?;
            let status = gen::NodeStatus::decode(&body)?;
            tr.version = Some(status.version.clone()).filter(|v| !v.is_empty());
            Ok::<_, anyhow::Error>(Some(serde_json::to_vec(&conv::node_status_json(&status))?))
        });
        tr.reused_session = st.reused;
        tr.cached_verdict = st.cached_verdict;
        if tr.handshake_ms.is_none() {
            tr.handshake_ms = st.handshake_ms;
        }
        if let Some((ok, ms)) = st.recheck {
            if tr.tcp_ms.is_none() {
                tr.tcp_ms = Some(ms);
                tr.tcp_ok = Some(ok);
            }
        }
        tr.total_ms = t0.elapsed().as_millis() as u64;
        tr.ok = r.is_ok();
        if let Err(e) = &r {
            tr.reason = Some(mgmt::error_token(e).unwrap_or_else(|| format!("{e:#}")));
        }
        crate::timings::record(tr);
        log_outcome(addr, label, t0, &r);
        r
    }

    /// One `MgmtText` call: the reply's body and its `more` flag (a paged reply is not the whole answer).
    async fn text_page(
        &self,
        console: &str,
        method: Method,
        label: &str,
        body: &[u8],
        timeout: Duration,
    ) -> Result<MgmtText> {
        let req = MgmtText {
            body: body.to_vec(),
            more: None,
        }
        .to_bytes()?;
        let reply = self.rpc(console, method.id, label, &req, timeout).await?;
        Ok(MgmtText::decode(&reply)?)
    }

    async fn text(
        &self,
        console: &str,
        method: Method,
        label: &str,
        body: &[u8],
        timeout: Duration,
    ) -> Result<Vec<u8>> {
        let t = self
            .text_page(console, method, label, body, timeout)
            .await?;
        // A paged reply is not the whole answer. The two log tails are clamped reads whose
        // `more` only says older text exists, which the legacy handlers never reported.
        let tail = matches!(method.id, gen::METHOD_LOG_KLOG | gen::METHOD_LOG_SYSLOG);
        if t.more.unwrap_or(0) != 0 && !tail {
            return Err(MgmtError {
                label: label.to_string(),
                status: gen::ERR_INTERNAL,
                cause: "reply_paged".into(),
            }
            .into());
        }
        if tail && t.more.unwrap_or(0) != 0 {
            // Say so in the text itself: a bug report that quietly starts mid-log reads as if
            // the console had nothing older (the legacy reply had no such limit).
            let mut v = TAIL_CLIPPED.as_bytes().to_vec();
            v.extend_from_slice(&t.body);
            return Ok(v);
        }
        Ok(t.body)
    }

    /// The whole call. `Ok(None)` is a helper that cannot serve it (`helper_not_ava1`).
    async fn run(
        &self,
        console: &str,
        method: Method,
        label: &str,
        body: &[u8],
        timeout: Duration,
    ) -> Result<Option<Vec<u8>>> {
        let r = self.dispatch(console, method, label, body, timeout).await;
        // The two methods that run as job.run ops: see run_job (a CAP_MGMT helper without job.run).
        if matches!(method.id, gen::METHOD_NODE_CLEANUP | gen::METHOD_SDK_SCAN)
            && is_unknown_method(&r)
        {
            // Still a CAP_MGMT helper: ask for the plain method (Task 7 serves sdk.scan as one too).
            let plain = self.text(console, method, label, body, timeout).await;
            return match plain {
                Ok(b) => Ok(Some(b)),
                Err(_) => Ok(None),
            };
        }
        r
    }

    async fn dispatch(
        &self,
        console: &str,
        method: Method,
        label: &str,
        body: &[u8],
        timeout: Duration,
    ) -> Result<Option<Vec<u8>>> {
        let id = method.id;
        let json =
            |v: serde_json::Value| -> Result<Option<Vec<u8>>> { Ok(Some(serde_json::to_vec(&v)?)) };
        match id {
            gen::METHOD_NODE_STATUS => {
                let r = self.rpc(console, id, label, &[], timeout).await?;
                json(conv::node_status_json(&gen::NodeStatus::decode(&r)?))
            }
            gen::METHOD_FS_LIST => {
                let req = conv::fs_list_request(body, label)?;
                let path = req.path.clone();
                let r = self
                    .rpc(console, id, label, &req.to_bytes()?, timeout)
                    .await?;
                json(conv::fs_list_reply(&path, &gen::FsListResult::decode(&r)?))
            }
            gen::METHOD_FS_STAT => {
                let req = conv::fs_path_request(body, label)?;
                let r = self
                    .rpc(console, id, label, &req.to_bytes()?, timeout)
                    .await?;
                json(conv::fs_stat_reply(&gen::FsStat::decode(&r)?))
            }
            gen::METHOD_FS_FREESPACE => {
                let req = conv::fs_path_request(body, label)?;
                let r = self
                    .rpc(console, id, label, &req.to_bytes()?, timeout)
                    .await?;
                json(conv::fs_freespace_reply(&gen::FsFreeSpace::decode(&r)?))
            }
            gen::METHOD_NODE_SHUTDOWN => {
                // An empty reply; the legacy ack was `{}`. A body (`{"if_idle":true}`) goes as
                // MgmtText: a helper of 12.6.15 or later reads it and refuses while busy, an older
                // one ignores the request body and exits.
                let req = if body.is_empty() {
                    Vec::new()
                } else {
                    MgmtText {
                        body: body.to_vec(),
                        more: None,
                    }
                    .to_bytes()?
                };
                self.rpc(console, id, label, &req, timeout).await?;
                Ok(Some(b"{}".to_vec()))
            }
            gen::METHOD_FS_MKDIR => {
                let req = conv::fs_mkdir_request(body, label)?;
                self.rpc(console, id, label, &req.to_bytes()?, timeout)
                    .await?;
                Ok(Some(Vec::new()))
            }
            gen::METHOD_FS_RENAME => {
                let req = conv::fs_rename_request(body, label)?;
                self.rpc(console, id, label, &req.to_bytes()?, timeout)
                    .await?;
                Ok(Some(Vec::new()))
            }
            gen::METHOD_FS_CHMOD => match conv::fs_chmod_request(body, label)? {
                // Recursive chmod is a job.run op: progress, cancel, no socket held for minutes.
                None => {
                    let call = JobCall {
                        op_id: 0,
                        subject: "",
                        deadline: timeout,
                    };
                    self.run_job_async(console, ops::CHMOD_R, label, body, &call)
                        .await
                        .map(|_| Some(Vec::new()))
                }
                Some(req) => {
                    self.rpc(console, id, label, &req.to_bytes()?, timeout)
                        .await?;
                    Ok(Some(Vec::new()))
                }
            },
            gen::METHOD_FS_READ => {
                let ask = conv::fs_read_request(body, label)?;
                self.read_loop(console, label, &ask, timeout)
                    .await
                    .map(Some)
            }
            gen::METHOD_FS_WRITE => {
                let ask = conv::fs_write_request(body, label)?;
                let size = self.write_chunks(console, label, &ask, timeout).await?;
                json(serde_json::json!({ "ok": true, "size": size }))
            }
            // The two methods whose work can take minutes (a whole tree removed, every title
            // scanned) run as jobs; the caller keeps the legacy body and reply.
            gen::METHOD_NODE_CLEANUP | gen::METHOD_SDK_SCAN => {
                let op = if id == gen::METHOD_NODE_CLEANUP {
                    ops::CLEANUP
                } else {
                    ops::SDK_SCAN
                };
                let call = JobCall {
                    op_id: 0,
                    subject: "",
                    deadline: timeout,
                };
                self.run_job_async(console, op, label, body, &call).await
            }
            gen::METHOD_APP_LIST
            | gen::METHOD_SAVES_LIST
            | gen::METHOD_SHOTS_LIST
            | gen::METHOD_VIDEOS_LIST => self
                .paged_text(console, method, label, body, timeout)
                .await
                .map(Some),
            _ => self
                .text(console, method, label, body, timeout)
                .await
                .map(Some),
        }
    }

    /// Reads up to `ask.limit` bytes: `fs.read` calls of at most `FS_READ_MAX` each, until the
    /// bytes asked for arrived, `eof` was set, or the node had nothing more to give.
    async fn read_loop(
        &self,
        console: &str,
        label: &str,
        ask: &conv::ReadAsk,
        timeout: Duration,
    ) -> Result<Vec<u8>> {
        let mut out: Vec<u8> = Vec::new();
        let want = ask.limit;
        loop {
            let left = want - out.len() as u64;
            // A zero-length ask is still one call: it answers path errors and existence.
            if left == 0 && !(want == 0 && out.is_empty()) {
                break;
            }
            let req = gen::FsRead {
                path: ask.path.clone(),
                offset: ask.offset + out.len() as u64,
                len: left.min(gen::FS_READ_MAX as u64) as u32,
                flags: ask.flags,
            };
            let r = self
                .rpc(
                    console,
                    gen::METHOD_FS_READ,
                    label,
                    &req.to_bytes()?,
                    timeout,
                )
                .await?;
            let r = gen::FsReadResult::decode(&r)?;
            let got = r.data.len();
            // Never more than was asked: a reply over it made `want - out.len()` underflow
            // (a panic in a debug build, a read on to the end of the file in a release one).
            let take = got.min(usize::try_from(left).unwrap_or(usize::MAX));
            out.extend_from_slice(&r.data[..take]);
            if r.eof != 0 || got == 0 || want == 0 {
                break;
            }
        }
        Ok(out)
    }

    /// Writes `ask.data` as one atomic call, or as `FSW_CHUNK_MAX` chunks at their offsets
    /// with `COMMIT` on the last. A chunk that fails after an earlier one was accepted leaves
    /// `<path>.ps5upload.tmp` on the console; it is removed best-effort (a `job.run` DELETE),
    /// and if that fails too the next write at offset 0 truncates it (SPEC.md section 7.5).
    async fn write_chunks(
        &self,
        console: &str,
        label: &str,
        ask: &conv::WriteAsk,
        timeout: Duration,
    ) -> Result<usize> {
        let chunk = gen::FSW_CHUNK_MAX as usize;
        let total = ask.data.len().div_ceil(chunk).max(1);
        for i in 0..total {
            let lo = i * chunk;
            let hi = (lo + chunk).min(ask.data.len());
            let req = gen::FsWrite {
                path: ask.path.clone(),
                offset: lo as u64,
                flags: conv::write_chunk_flags(ask.create_only, i, total),
                data: ask.data[lo..hi].to_vec(),
                mode: None,
            };
            if let Err(e) = self
                .rpc(
                    console,
                    gen::METHOD_FS_WRITE,
                    label,
                    &req.to_bytes()?,
                    timeout,
                )
                .await
            {
                // Only after a chunk was accepted is there a temporary file of ours to remove:
                // a refusal of the first chunk may name someone else's.
                if i > 0 {
                    self.remove_tmp(console, &ask.path).await;
                }
                return Err(e);
            }
        }
        Ok(ask.data.len())
    }

    /// Best effort: deletes `<path>.ps5upload.tmp`. Never fails the caller, who is already
    /// reporting the write's own error.
    async fn remove_tmp(&self, console: &str, path: &str) {
        let body = serde_json::json!({ "path": format!("{path}.ps5upload.tmp") }).to_string();
        let call = JobCall {
            op_id: 0,
            subject: "",
            deadline: Duration::from_secs(5),
        };
        let _ = self
            .run_job_async(
                console,
                ops::DELETE,
                "FS_WRITE_BYTES",
                body.as_bytes(),
                &call,
            )
            .await;
    }
}

impl MgmtTransport for AvaTransport {
    fn call(
        &self,
        addr: &str,
        method: Method,
        label: &str,
        body: &[u8],
        timeout: Duration,
    ) -> Result<Option<Vec<u8>>> {
        let t0 = std::time::Instant::now();
        ps5upload_core::clog!(
            Trace,
            "helper",
            "mgmt {addr}: {label} -> ({} bytes, timeout {} ms)",
            body.len(),
            timeout.as_millis()
        );
        if method.id == gen::METHOD_NODE_STATUS {
            return self.status_call(addr, label, timeout);
        }
        let r = run_blocking(|| {
            self.ensure(addr, label)?;
            crate::block_on(self.run(addr, method, label, body, timeout))
        });
        log_outcome(addr, label, t0, &r);
        r
    }

    fn run_job(
        &self,
        addr: &str,
        op: JobOp,
        label: &str,
        body: &[u8],
        call: &JobCall<'_>,
    ) -> Result<Option<Vec<u8>>> {
        let t0 = std::time::Instant::now();
        ps5upload_core::clog!(
            Debug,
            "helper",
            "mgmt {addr}: job {label} starts ({} bytes, deadline {} s)",
            body.len(),
            call.deadline.as_secs()
        );
        let r = run_blocking(|| {
            self.ensure(addr, label)?;
            let r = crate::block_on(self.run_job_async(addr, op, label, body, call));
            if is_unknown_method(&r) {
                // A helper that advertises CAP_MGMT but predates `job.run` (the Task 2-4 payloads)
                // answers ERR_UNKNOWN_METHOD: it is too old, and the person re-sends the helper.
                return Ok(None);
            }
            r
        });
        log_outcome(addr, label, t0, &r);
        r
    }

    fn job_progress(&self, addr: &str, op_id: u64) -> Result<Option<Option<JobProgress>>> {
        run_blocking(|| {
            self.ensure(addr, "JOB_STATUS")?;
            crate::block_on(self.job_progress_async(addr, op_id)).map(Some)
        })
    }

    fn job_cancel(&self, addr: &str, op_id: u64) -> Result<Option<bool>> {
        run_blocking(|| {
            self.ensure(addr, "JOB_CANCEL")?;
            crate::block_on(self.job_cancel_async(addr, op_id)).map(Some)
        })
    }
}

/// One helper call's outcome: its time and reply size at trace, a refusal or failure at debug
/// (the caller decides whether it is worth a warning; many refusals are answers).
fn log_outcome(addr: &str, label: &str, t0: std::time::Instant, r: &Result<Option<Vec<u8>>>) {
    let ms = t0.elapsed().as_millis();
    match r {
        Ok(Some(reply)) => ps5upload_core::clog!(
            Trace,
            "helper",
            "mgmt {addr}: {label} <- {} bytes in {ms} ms",
            reply.len()
        ),
        Ok(None) => ps5upload_core::clog!(
            Debug,
            "helper",
            "mgmt {addr}: {label}: the helper does not know this call ({ms} ms)"
        ),
        Err(e) => match e.downcast_ref::<MgmtError>() {
            Some(m) => ps5upload_core::clog!(
                Debug,
                "helper",
                "mgmt {addr}: {label} refused in {ms} ms: status {} ({})",
                m.status,
                m.cause
            ),
            None => ps5upload_core::clog!(
                Debug,
                "helper",
                "mgmt {addr}: {label} failed in {ms} ms: {e:#}"
            ),
        },
    }
}

/// Runs blocking work (which itself `block_on`s) without panicking when the caller sits on an
/// async worker: a multi-thread runtime worker hands its role over (`block_in_place`); a
/// current-thread runtime cannot, so the work runs on a helper thread while this one waits.
/// Threads outside any runtime, and `spawn_blocking` threads (the engine's normal case), run it
/// directly.
fn run_blocking<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    use tokio::runtime::{Handle, RuntimeFlavor};
    match Handle::try_current().map(|h| h.runtime_flavor()) {
        Ok(RuntimeFlavor::MultiThread) => tokio::task::block_in_place(f),
        Ok(_) => std::thread::scope(|s| {
            s.spawn(f)
                .join()
                .unwrap_or_else(|p| std::panic::resume_unwind(p))
        }),
        Err(_) => f(),
    }
}

fn is_unknown_method<T>(r: &Result<T>) -> bool {
    r.as_ref().err().is_some_and(|e| {
        e.downcast_ref::<MgmtError>()
            .is_some_and(|m| m.status == gen::ERR_UNKNOWN_METHOD)
    })
}

/// A non-zero reply status as the error callers know: the body is the legacy token.
/// The helper starts nothing new: its console is going to rest or turning off (payload
/// `power_phase_falling_asleep`). Asking again within seconds is no use, unlike any other "busy".
pub(crate) fn falls_asleep(body: &[u8]) -> bool {
    body.starts_with(b"falling_asleep")
}

fn refusal(label: &str, status: u16, body: &[u8]) -> MgmtError {
    let cause = conv::cause_text(body);
    MgmtError {
        label: label.to_string(),
        status,
        cause: if cause.is_empty() {
            conv::default_cause(status).to_string()
        } else {
            cause
        },
    }
}

/// A session or network failure. Not being paired is its own refusal: the UI keys on the
/// `not_paired` cause to show the pairing prompt.
fn map_transport_error(label: &str, e: Ava1Error) -> anyhow::Error {
    match e {
        Ava1Error::NotPaired => MgmtError {
            label: label.to_string(),
            status: gen::ERR_NOT_PAIRED,
            cause: "not_paired".into(),
        }
        .into(),
        Ava1Error::Refused { code, message } => MgmtError {
            label: label.to_string(),
            status: code,
            cause: message,
        }
        .into(),
        e => anyhow::Error::new(e).context(format!("management call {label} failed")),
    }
}

#[cfg(test)]
mod tests {
    /// #1055: right after a session through Tailscale connected, every status timed out at 2 s
    /// ("status_slow") and the app showed the PS5 as not answering. Through Tailscale the status
    /// waits 8 s and a session may be quiet 10 s; at home both are as they were.
    #[test]
    fn a_status_through_tailscale_waits_for_the_relay() {
        use ps5upload_core::route::Via;
        assert_eq!(
            status_waits_by(&Via::TailnetRelayed, STATUS_TIMEOUT),
            (STATUS_TIMEOUT_TAILNET, STALE_SILENCE_TAILNET)
        );
        assert_eq!(
            status_waits_by(&Via::System, STATUS_TIMEOUT),
            (STATUS_TIMEOUT_TAILNET, STALE_SILENCE_TAILNET)
        );
        assert_eq!(
            status_waits_by(&Via::Lan, STATUS_TIMEOUT),
            (STATUS_TIMEOUT, STALE_SILENCE)
        );
        // A caller's longer wait is kept.
        let long = Duration::from_secs(30);
        assert_eq!(status_waits_by(&Via::TailnetRelayed, long).0, long);
    }

    #[test]
    fn a_lost_speedtest_is_not_resent_but_a_read_is() {
        assert!(!is_read_only(gen::METHOD_NET_SPEEDTEST));
        assert!(is_read_only(gen::METHOD_NET_REACH));
        assert!(is_read_only(gen::METHOD_JOB_STATUS));
    }

    use super::*;

    #[test]
    fn a_request_over_the_limit_is_refused_and_one_at_it_is_not() {
        let max = ava1::frame::RPC_REQUEST_MAX;
        assert!(too_large("MESH_DOC_PUT", max).is_none());
        let e = too_large("MESH_DOC_PUT", max + 1).expect("refused");
        let m = e.downcast_ref::<MgmtError>().unwrap();
        assert_eq!(m.status, gen::ERR_PROTOCOL);
        assert!(m.cause.starts_with(REQUEST_TOO_LARGE), "{}", m.cause);
        // The frame it would make, sealed, fits the console's control limit at the most.
        assert!(max + ava1::keys::MAC_LEN + 64 <= ava1::frame::CONTROL_MAX_BODY as usize);
    }

    /// #986: a 104 KB settings copy was sent as one request; the console ended the session for
    /// it. It is refused before any session is looked for (this console does not exist).
    #[tokio::test]
    async fn an_oversized_request_never_reaches_the_console() {
        let t = AvaTransport::global();
        let body = vec![b'x'; 104 * 1024];
        let started = std::time::Instant::now();
        let e = t
            .rpc(
                "192.0.2.1",
                gen::METHOD_NODE_STATUS,
                "MESH_DOC_PUT",
                &body,
                Duration::from_secs(10),
            )
            .await
            .unwrap_err();
        assert!(e.to_string().contains(REQUEST_TOO_LARGE), "{e}");
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn being_unpaired_is_the_pairing_error_the_ui_keys_on() {
        let e = map_transport_error("HW_INFO", Ava1Error::NotPaired);
        let m = e.downcast_ref::<MgmtError>().unwrap();
        assert_eq!(m.status, gen::ERR_NOT_PAIRED);
        assert_eq!(m.cause, "not_paired");
        assert_eq!(e.to_string(), "payload rejected HW_INFO: not_paired");
    }

    #[test]
    fn a_network_failure_is_not_a_payload_refusal() {
        let e = map_transport_error("HW_INFO", Ava1Error::Lost("reset".into()));
        assert!(e.downcast_ref::<MgmtError>().is_none());
        assert!(e.to_string().contains("HW_INFO"), "{e}");
    }

    #[test]
    fn the_gate_is_eight_slots_with_two_held_back() {
        assert_eq!((GENERAL, RESERVED, IN_FLIGHT), (6, 2, 8));
        for id in [
            gen::METHOD_NODE_STATUS,
            gen::METHOD_JOB_STATUS,
            gen::METHOD_JOB_CANCEL,
            gen::METHOD_JOB_LIST,
        ] {
            assert!(is_priority(id));
        }
        assert!(!is_priority(gen::METHOD_HW_INFO));
    }

    #[tokio::test]
    async fn priority_calls_use_the_reserve_after_the_general_slots_are_taken() {
        let g = MgmtGate::default();
        let mut held = Vec::new();
        for _ in 0..GENERAL {
            held.push(g.acquire(false).await);
        }
        assert_eq!(g.available(), (0, RESERVED));
        // A seventh ordinary call waits.
        assert!(
            tokio::time::timeout(Duration::from_millis(50), g.acquire(false))
                .await
                .is_err()
        );
        // Two priority calls pass, a third waits.
        held.push(g.acquire(true).await);
        held.push(g.acquire(true).await);
        assert_eq!(g.available(), (0, 0));
        assert!(
            tokio::time::timeout(Duration::from_millis(50), g.acquire(true))
                .await
                .is_err()
        );
        drop(held);
        assert_eq!(g.available(), (GENERAL, RESERVED));
    }

    #[tokio::test]
    async fn a_gate_wait_timeout_says_it_waited_behind_calls() {
        let g = MgmtGate::default();
        let mut held = Vec::new();
        for _ in 0..GENERAL {
            held.push(g.acquire(false).await);
        }
        assert_eq!(g.in_flight(), GENERAL);
        let m = timeout_message("HW_INFO", Duration::from_secs(30), Some(g.in_flight()));
        assert_eq!(m, "HW_INFO: timed out after 30s waiting behind 6 calls");
        assert!(!timeout_message("HW_INFO", Duration::from_secs(30), None).contains("behind"));
    }

    #[tokio::test]
    async fn a_priority_call_prefers_a_general_slot_so_the_reserve_stays_free() {
        let g = MgmtGate::default();
        let _p = g.acquire(true).await;
        assert_eq!(g.available(), (GENERAL - 1, RESERVED));
    }
}
