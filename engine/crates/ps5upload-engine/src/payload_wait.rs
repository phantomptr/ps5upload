//! A payload that waits for the installs on its console (#1464): `POST /api/payload/send` with
//! `wait_for_install`. It answers with a job at once; the job sends the payload one time when no
//! install of this engine runs on that console any more, or ends without sending it.
//!
//! - It watches the engine's own record of installs ([`installing`]) and asks the PS5 nothing while
//!   it waits, except once whether an install at another address is on the same PS5.
//! - Every check is made again right before the send, under the console's loader lock.
//! - One waiting payload per console goes at a time.
//! - Cancel and the expiry hold until the send begins. A send whose end is not known is never made
//!   again: the job says so.
//! - Kept in memory only: a payload must not go out as a surprise after an engine restart.
//! - Never PS5Upload's helper: nothing replaces a running helper unattended.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use futures_util::future::BoxFuture;
use ps5upload_core::payload_lifecycle::{self as pl, Dial, SendFailure};
use serde_json::{json, Value};
use tokio::time::Instant;
use uuid::Uuid;

use crate::elfldr_guard::{Health, HealthAnswer};
use crate::pkg_install::PkgInstallStateHandle;
use crate::queue_api::{QueueState, WeakQueue};

pub(crate) const DEFAULT_WAIT_S: u64 = 60 * 60;
pub(crate) const MAX_WAIT_S: u64 = 12 * 60 * 60;
/// Payloads waiting at once, over all consoles.
const MAX_WAITING: usize = 8;
/// What they may keep in memory together. One file is 128 MiB at most.
const MAX_KEPT: u64 = if cfg!(any(target_os = "android", target_os = "ios")) {
    128 * 1024 * 1024
} else {
    256 * 1024 * 1024
};
/// How often a waiting job looks at the engine's own record and at the clock. The clock has to be
/// looked at: timers stand still while the computer sleeps.
const LOOK: Duration = Duration::from_secs(1);
/// Ended jobs kept for `/api/jobs`.
const KEEP_ENDED: usize = 64;
/// How soon a loader that was in use is looked at again (this engine's own record of it).
const LOADER_AGAIN: Duration = Duration::from_secs(1);

/// How long a job that waits for nothing it can see still counts as work ([`PayloadWaits::activity`]):
/// longer than a loader that just started is left alone.
const STILL_WORK: Duration = Duration::from_secs(5 * 60);

const INSTALL: &str = "install";
const ANOTHER_SEND: &str = "another_send";
const LOADER: &str = "loader";

/// What is sent.
pub(crate) enum Source {
    /// The file as it was when it was asked for.
    Image(Vec<u8>),
    /// A file on the PS5, read right before the send.
    OnConsole(String),
}

/// The questions put to the console right before a send. Tests answer them themselves.
#[derive(Clone, Copy)]
pub(crate) struct Checks {
    resting: fn(&str) -> bool,
    away: fn(&str) -> Option<String>,
    loader: fn(&str, u16) -> HealthAnswer,
    /// What a loader that answered no check is (`elfldr_guard::stuck_loader_hangs`).
    hangs: fn(&str) -> Option<bool>,
    running: fn(&str) -> Result<BTreeSet<String>, String>,
    /// Whether two addresses are one PS5.
    same: fn(String, String) -> BoxFuture<'static, bool>,
}

impl Default for Checks {
    fn default() -> Self {
        Self {
            resting: crate::falls_asleep::resting,
            away: crate::browser_payload::away_refusal,
            loader: crate::elfldr_guard::health_answer,
            hangs: crate::elfldr_guard::stuck_loader_hangs,
            same: |a, b| Box::pin(async move { crate::install::same_ps5(&a, &b).await }),
            running: |host| {
                crate::save_backup_server::running_titles(&crate::pkg_install::normalize_mgmt_addr(
                    host,
                ))
            },
        }
    }
}

/// A payload to send once the console is free.
pub(crate) struct Order {
    pub host: String,
    pub port: u16,
    /// The port is the console's ELF loader: its lock and its checks apply.
    pub to_loader: bool,
    /// The file's name or path, as the send knows it.
    pub label: String,
    pub source: Source,
    pub wait: Duration,
    /// Upper case.
    pub only_if_running: Option<String>,
    pub checks: Checks,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Waiting,
    Sending,
    Sent,
    Failed,
    Cancelled,
    Expired,
    /// The send broke after the loader took the connection.
    Unknown,
}

impl State {
    fn word(self) -> &'static str {
        match self {
            State::Waiting => "waiting",
            State::Sending => "sending",
            State::Sent => "sent",
            State::Failed => "failed",
            State::Cancelled => "cancelled",
            State::Expired => "expired",
            State::Unknown => "unknown",
        }
    }

    /// The state as every job has it.
    fn status(self) -> &'static str {
        match self {
            State::Waiting | State::Sending => "running",
            State::Sent => "done",
            _ => "failed",
        }
    }

    fn over(self) -> bool {
        self.status() != "running"
    }
}

/// How a job ended, other than sent.
struct Ending {
    state: State,
    reason: &'static str,
    error: String,
}

impl Ending {
    fn failed(reason: &'static str, error: impl Into<String>) -> Self {
        Self {
            state: State::Failed,
            reason,
            error: error.into(),
        }
    }
}

struct Job {
    state: State,
    waiting_for: Option<&'static str>,
    console: String,
    port: u16,
    payload: String,
    only_if_running: Option<String>,
    started_at_ms: u64,
    expires_at_ms: u64,
    deadline: Instant,
    /// Until when it keeps the computer awake while it waits.
    work_until: Instant,
    /// The bytes of its file in memory.
    kept: u64,
    ended_at_ms: Option<u64>,
    bytes_sent: u64,
    reason: Option<&'static str>,
    error: Option<String>,
}

impl Job {
    /// By the timer or by the clock, whichever comes first.
    fn time_is_up(&self) -> bool {
        Instant::now() >= self.deadline || crate::now_ms() >= self.expires_at_ms
    }

    /// Tells everyone who follows jobs that this one is over.
    fn end_published(&self, id: Uuid) {
        publish(id, self);
        crate::activity::share_ended(
            &id.to_string(),
            "payload",
            &self.payload,
            self.state == State::Sent,
            self.state == State::Cancelled,
            self.error.clone(),
            self.bytes_sent,
            crate::now_ms().saturating_sub(self.started_at_ms),
        );
    }

    /// The job as `/api/jobs` and its event show it.
    fn view(&self) -> Value {
        let mut v = json!({
            "status": self.state.status(),
            "state": self.state.word(),
            "console": self.console,
            "port": self.port,
            "payload": self.payload,
            "started_at_ms": self.started_at_ms,
            "expires_at_ms": self.expires_at_ms,
            "bytes_sent": self.bytes_sent,
        });
        if let Some(what) = self.waiting_for.filter(|_| self.state == State::Waiting) {
            v["waiting_for"] = what.into();
        }
        if let Some(title) = &self.only_if_running {
            v["only_if_running"] = title.as_str().into();
        }
        if let Some(at) = self.ended_at_ms {
            v["completed_at_ms"] = at.into();
            v["elapsed_ms"] = at.saturating_sub(self.started_at_ms).into();
        }
        if let (Some(reason), Some(error)) = (self.reason, &self.error) {
            v["error_reason"] = reason.into();
            v["error"] = error.as_str().into();
        }
        v
    }
}

/// How a try to send ended.
enum Try {
    /// Not yet: the loader is in use.
    Later,
    /// Another install began: see which.
    Look,
    Over,
}

/// Why a payload is not sent now.
enum Held {
    /// To be asked again in a moment.
    ByLoader,
    Ends(Ending),
}

impl From<Ending> for Held {
    fn from(ending: Ending) -> Self {
        Held::Ends(ending)
    }
}

/// The waiting payloads and the ones that ended lately.
#[derive(Default)]
pub struct PayloadWaits {
    jobs: Mutex<HashMap<Uuid, Job>>,
    turns: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Wakes the tasks of jobs that ended while they waited.
    ended: tokio::sync::Notify,
    queue: OnceLock<WeakQueue>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Under the jobs' lock, so the events keep the order of the changes.
fn publish(id: Uuid, job: &Job) {
    let id = id.to_string();
    let bus = crate::event_bus::bus();
    let seq = bus.publish_json("payload", &json!({ "job_id": id, "job": job.view() }));
    bus.note_job(&id, seq);
}

/// One spelling per address: the ways to write this computer and an IPv6 address are many.
fn plain(console: &str) -> String {
    let console = crate::install::console_id(console).to_ascii_lowercase();
    let ip = match console.parse::<std::net::IpAddr>() {
        Ok(ip) => ip.to_canonical(),
        Err(_) if console == "localhost" => std::net::Ipv4Addr::LOCALHOST.into(),
        Err(_) => return console,
    };
    if ip == std::net::Ipv6Addr::LOCALHOST {
        return std::net::Ipv4Addr::LOCALHOST.to_string();
    }
    ip.to_string()
}

/// The consoles that are not free, by this engine's own record: an install runs there or is being
/// checked, a stopped or given up one left Sony's call running, or one of the queue runs or is going
/// to. `answering`: not one the queue only waits for because its console does not answer.
fn installing(installs: &PkgInstallStateHandle, answering: bool) -> BTreeSet<String> {
    let waits = &installs.payload_waits;
    let queue = waits.queue.get().and_then(WeakQueue::upgrade);
    let mut all = installs.jobs.consoles();
    all.extend(installs.abandoned.consoles());
    all.extend(crate::helper_stop::installing());
    all.extend(
        queue
            .map(|q| q.installs_ahead(answering))
            .unwrap_or_default(),
    );
    all.iter().map(|console| plain(console)).collect()
}

/// Whether one of those is the console of a job. An address it can't tell is asked about once.
struct Addresses {
    console: String,
    /// When the job began.
    since_ms: u64,
    same: Mutex<HashMap<String, bool>>,
}

enum Free {
    Yes,
    No,
    /// These may be the same PS5 at another address.
    Ask(Vec<String>),
}

impl Addresses {
    fn of(console: &str, since_ms: u64) -> Self {
        let console = plain(console);
        Self {
            same: Mutex::new(HashMap::from([(console.clone(), true)])),
            console,
            since_ms,
        }
    }

    fn free(&self, installs: &PkgInstallStateHandle) -> Free {
        self.look(installs, false)
    }

    fn look(&self, installs: &PkgInstallStateHandle, answering: bool) -> Free {
        // A home-screen restore goes on after its install slot is free.
        if crate::title_restore_api::console_busy(&self.console) {
            return Free::No;
        }
        let same = lock(&self.same);
        let mut ask = Vec::new();
        for console in installing(installs, answering) {
            match same.get(&console) {
                Some(true) => return Free::No,
                Some(false) => {}
                None => ask.push(console),
            }
        }
        if ask.is_empty() {
            Free::Yes
        } else {
            Free::Ask(ask)
        }
    }

    /// Whether the last install that ended there since the job began ended without a word on whether the
    /// PS5 is done with it: it may still be going on.
    fn lost(&self, installs: &PkgInstallStateHandle) -> bool {
        use crate::install::status::{FailReason, Phase, Verdict};
        let same = lock(&self.same);
        let all = installs.jobs.all();
        let here = all.iter().filter(|st| {
            matches!(st.phase, Phase::Done | Phase::Failed)
                && st.updated_at >= self.since_ms / 1000
                && same.get(&plain(&st.ps5_addr)) == Some(&true)
        });
        here.max_by_key(|st| (st.updated_at, st.started_at))
            .is_some_and(|st| {
                st.verdict == Some(Verdict::Unverified)
                    || matches!(st.reason, Some(FailReason::ReplyLost | FailReason::Stalled))
            })
    }

    async fn learn(&self, checks: &Checks, others: Vec<String>) {
        for other in others {
            let is = (checks.same)(other.clone(), self.console.clone()).await;
            lock(&self.same).insert(other, is);
        }
    }
}

impl PayloadWaits {
    /// The queue whose installs are waited for too.
    pub(crate) fn follow_queue(&self, queue: QueueState) {
        let _ = self.queue.set(queue.downgrade());
    }

    /// What is being sent, and what waits while its console installs and a while after, for
    /// `/api/activity` and `/api/at-work`. Not one that waits for a console that is off: it would
    /// keep a computer or a phone awake for hours for nothing.
    pub(crate) fn activity(&self) -> Vec<crate::activity::Active> {
        let jobs = lock(&self.jobs);
        let now = Instant::now();
        let going = jobs.iter().filter(|(_, job)| match job.state {
            State::Sending => true,
            State::Waiting => now < job.work_until,
            _ => false,
        });
        going
            .map(|(id, job)| crate::activity::Active {
                id: id.to_string(),
                kind: "payload".into(),
                label: job.payload.clone(),
                bytes_done: 0,
                bytes_total: 0,
                started_at_ms: job.started_at_ms,
            })
            .collect()
    }

    /// One job's state now.
    pub(crate) fn get(&self, id: Uuid) -> Option<Value> {
        lock(&self.jobs).get(&id).map(Job::view)
    }

    /// The rows of `/api/jobs`: id, start and the row without its `seq`.
    pub(crate) fn rows(&self) -> Vec<(String, u64, Value)> {
        lock(&self.jobs)
            .iter()
            .map(|(id, job)| {
                let id = id.to_string();
                let row = json!({
                    "job_id": id,
                    "kind": "payload",
                    "status": job.state.status(),
                    "job": job.view(),
                });
                (id, job.started_at_ms, row)
            })
            .collect()
    }

    /// Ends a waiting job. `Some(false)`: it is being sent or is over. None: no such job.
    pub(crate) fn cancel(&self, id: Uuid) -> Option<bool> {
        lock(&self.jobs).get(&id)?;
        Some(self.end_waiting(
            id,
            Ending {
                state: State::Cancelled,
                reason: crate::CANCELLED_REASON,
                error: "Cancelled before it was sent.".into(),
            },
        ))
    }

    /// The engine stops: what waits is never sent.
    pub(crate) fn stop_all(&self) {
        let waiting: Vec<Uuid> = lock(&self.jobs)
            .iter()
            .filter(|(_, job)| job.state == State::Waiting)
            .map(|(id, _)| *id)
            .collect();
        for id in waiting {
            self.end_waiting(
                id,
                Ending::failed("engine_stopped", "The engine stopped, so nothing was sent."),
            );
        }
    }

    fn end_waiting(&self, id: Uuid, ending: Ending) -> bool {
        self.end(id, State::Waiting, ending)
    }

    /// Ends a job that is in the state `from`.
    fn end(&self, id: Uuid, from: State, ending: Ending) -> bool {
        let mut jobs = lock(&self.jobs);
        let Some(job) = jobs.get_mut(&id).filter(|job| job.state == from) else {
            return false;
        };
        crate::log_info!(
            "payload send {id}: {} on {}: {} ({})",
            ending.state.word(),
            job.console,
            ending.reason,
            ending.error
        );
        job.state = ending.state;
        job.ended_at_ms = Some(crate::now_ms());
        job.reason = Some(ending.reason);
        job.error = Some(ending.error);
        job.end_published(id);
        drop(jobs);
        self.ended.notify_waiters();
        true
    }

    fn sent(&self, id: Uuid, bytes: u64) {
        let mut jobs = lock(&self.jobs);
        if let Some(job) = jobs.get_mut(&id) {
            crate::log_info!("payload send {id}: sent {bytes} bytes to {}", job.console);
            job.state = State::Sent;
            job.bytes_sent = bytes;
            job.ended_at_ms = Some(crate::now_ms());
            job.end_published(id);
        }
    }

    fn waits_for(&self, id: Uuid, what: &'static str) {
        let mut jobs = lock(&self.jobs);
        if let Some(job) = jobs.get_mut(&id) {
            if job.state == State::Waiting && job.waiting_for != Some(what) {
                job.waiting_for = Some(what);
                publish(id, job);
            }
        }
    }

    /// From here on the job is sent and can't be cancelled. False: it ended, or its time is up.
    fn claim(&self, id: Uuid) -> bool {
        let mut jobs = lock(&self.jobs);
        let Some(job) = jobs.get_mut(&id) else {
            return false;
        };
        if job.state != State::Waiting || job.time_is_up() {
            return false;
        }
        job.state = State::Sending;
        publish(id, job);
        true
    }

    /// The connect did not get through: the job waits again.
    fn unclaim(&self, id: Uuid) {
        let mut jobs = lock(&self.jobs);
        if let Some(job) = jobs.get_mut(&id).filter(|j| j.state == State::Sending) {
            job.state = State::Waiting;
            job.waiting_for = Some(LOADER);
            publish(id, job);
        }
    }

    /// Ends a job that waits or is being sent.
    fn end_any(&self, id: Uuid, ending: Ending) {
        let from = match lock(&self.jobs).get(&id) {
            Some(job) => job.state,
            None => return,
        };
        if !from.over() {
            self.end(id, from, ending);
        }
    }

    /// Resolves once the job ended.
    async fn ended(&self, id: Uuid) {
        loop {
            let woken = self.ended.notified();
            tokio::pin!(woken);
            // Armed before the state is read: an end in between still wakes this.
            woken.as_mut().enable();
            if lock(&self.jobs).get(&id).is_none_or(|j| j.state.over()) {
                return;
            }
            woken.await;
        }
    }

    /// Resolves once a job's time is up, and notes meanwhile whether its console still installs.
    async fn time_is_up(&self, id: Uuid, installs: &PkgInstallStateHandle, there: &Addresses) {
        loop {
            let installing = matches!(there.look(installs, true), Free::No);
            let left = match lock(&self.jobs).get_mut(&id) {
                Some(job) if !job.time_is_up() => {
                    if installing {
                        job.work_until = Instant::now() + STILL_WORK;
                    }
                    job.deadline.saturating_duration_since(Instant::now())
                }
                _ => return,
            };
            tokio::time::sleep(left.min(LOOK)).await;
        }
    }

    fn turn(&self, console: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut turns = lock(&self.turns);
        turns.retain(|_, turn| Arc::strong_count(turn) > 1);
        turns.entry(plain(console)).or_default().clone()
    }

    fn add(&self, id: Uuid, job: Job) -> bool {
        let mut jobs = lock(&self.jobs);
        let waiting = jobs.values().filter(|j| j.state == State::Waiting).count();
        let going = jobs.values().filter(|j| !j.state.over());
        let kept: u64 = going.map(|j| j.kept).sum();
        if waiting >= MAX_WAITING || kept + job.kept > MAX_KEPT {
            return false;
        }
        let mut ended: Vec<(u64, Uuid)> = jobs
            .iter()
            .filter_map(|(id, j)| j.ended_at_ms.map(|at| (at, *id)))
            .collect();
        ended.sort();
        let excess = (ended.len() + 1).saturating_sub(KEEP_ENDED);
        for (_, old) in ended.into_iter().take(excess) {
            jobs.remove(&old);
        }
        publish(id, &job);
        jobs.insert(id, job);
        true
    }
}

/// Starts a waiting send. None: too many wait already.
pub(crate) fn start(installs: &PkgInstallStateHandle, order: Order) -> Option<(Uuid, Value)> {
    let id = Uuid::new_v4();
    let console = crate::install::console_id(&order.host);
    let started_at_ms = crate::now_ms();
    let deadline = Instant::now() + order.wait;
    let waits = &installs.payload_waits;
    let turn = waits.turn(&console);
    let addresses = Arc::new(Addresses::of(&console, started_at_ms));
    let job = Job {
        state: State::Waiting,
        waiting_for: matches!(addresses.free(installs), Free::No).then_some(INSTALL),
        console: console.clone(),
        port: order.port,
        payload: file_name(&order.label).to_string(),
        only_if_running: order.only_if_running.clone(),
        started_at_ms,
        expires_at_ms: started_at_ms + order.wait.as_millis() as u64,
        deadline,
        work_until: Instant::now() + STILL_WORK,
        kept: match &order.source {
            Source::Image(image) => image.len() as u64,
            Source::OnConsole(_) => 0,
        },
        ended_at_ms: None,
        bytes_sent: 0,
        reason: None,
        error: None,
    };
    let view = job.view();
    if !waits.add(id, job) {
        return None;
    }
    tokio::spawn(run(
        installs.clone(),
        id,
        Arc::new(order),
        console,
        addresses,
        turn,
    ));
    Some((id, view))
}

fn file_name(label: &str) -> &str {
    label.rsplit(['/', '\\']).next().unwrap_or(label)
}

/// A job whose task is gone (it panicked) does not stay running.
struct EndOnDrop(PkgInstallStateHandle, Uuid);

impl Drop for EndOnDrop {
    fn drop(&mut self) {
        let waits = &self.0.payload_waits;
        let stopped = "The send stopped unexpectedly (see the engine log)";
        if !waits.end_waiting(
            self.1,
            Ending::failed("internal", format!("{stopped}. Nothing was sent.")),
        ) {
            waits.end(self.1, State::Sending, unknown(stopped));
        }
    }
}

fn unknown(why: &str) -> Ending {
    Ending {
        state: State::Unknown,
        reason: "outcome_unknown",
        error: format!(
            "It is not known whether the PS5 runs this payload, and it is not sent again. Check \
             the PS5 before you send it again. ({why})"
        ),
    }
}

async fn run(
    installs: PkgInstallStateHandle,
    id: Uuid,
    order: Arc<Order>,
    console: String,
    addresses: Arc<Addresses>,
    turn: Arc<tokio::sync::Mutex<()>>,
) {
    let _end = EndOnDrop(installs.clone(), id);
    let waits = &installs.payload_waits;
    let work = async {
        let _turn = match turn.try_lock() {
            Ok(turn) => turn,
            Err(_) => {
                if !matches!(addresses.free(&installs), Free::No) {
                    waits.waits_for(id, ANOTHER_SEND);
                }
                turn.lock().await
            }
        };
        loop {
            match addresses.free(&installs) {
                Free::Yes => {}
                Free::No => {
                    waits.waits_for(id, INSTALL);
                    tokio::time::sleep(LOOK).await;
                    continue;
                }
                Free::Ask(others) => {
                    addresses.learn(&order.checks, others).await;
                    continue;
                }
            }
            if addresses.lost(&installs) {
                waits.end_waiting(id, install_lost());
                return;
            }
            let (state, order) = (installs.clone(), order.clone());
            let (host, addresses) = (console.clone(), addresses.clone());
            let sending = move || try_send(&state, id, &order, &host, &addresses);
            match tokio::task::spawn_blocking(sending).await {
                Ok(Try::Look) => {}
                Ok(Try::Later) => {
                    waits.waits_for(id, LOADER);
                    tokio::time::sleep(LOADER_AGAIN).await;
                }
                Ok(Try::Over) | Err(_) => return,
            }
        }
    };
    tokio::pin!(work);
    tokio::select! {
        biased;
        _ = &mut work => {}
        _ = waits.ended(id) => {}
        _ = waits.time_is_up(id, &installs, &addresses) => {
            if !expire(waits, id) {
                // It is being sent: the turn is held until that is over.
                work.await;
            }
        }
    }
}

fn expire(waits: &PayloadWaits, id: Uuid) -> bool {
    waits.end_waiting(
        id,
        Ending {
            state: State::Expired,
            reason: "expired",
            error: "The PS5 was not free in time, so nothing was sent.".into(),
        },
    )
}

/// One try: every check, then the send. Blocking; the loader's lock is held throughout.
fn try_send(
    installs: &PkgInstallStateHandle,
    id: Uuid,
    order: &Order,
    console: &str,
    addresses: &Addresses,
) -> Try {
    let waits = &installs.payload_waits;
    // Counted as any other work on that console: no automation puts it to rest and nothing stops its
    // helper in the middle of this, and the queue starts nothing there. None: that is going on now.
    let Some(_busy) = crate::helper_stop::try_enter(console) else {
        return Try::Later;
    };
    let in_use = crate::elfldr_guard::loader_lock(console);
    let _loader = match order.to_loader.then(|| in_use.try_lock()) {
        None => None,
        Some(Ok(held)) => Some(held),
        Some(Err(std::sync::TryLockError::Poisoned(p))) => Some(p.into_inner()),
        Some(Err(std::sync::TryLockError::WouldBlock)) => return Try::Later,
    };
    let image = match ready(order, console) {
        Ok(image) => image,
        Err(Held::ByLoader) => return Try::Later,
        Err(Held::Ends(ending)) => {
            waits.end_waiting(id, ending);
            return Try::Over;
        }
    };
    // Asked right before each connect: the checks took a moment, a closed loader is tried for
    // seconds, and an install may have begun meanwhile.
    let mut gate = |dial| match dial {
        Dial::Now => {
            matches!(addresses.free(installs), Free::Yes)
                && !addresses.lost(installs)
                && waits.claim(id)
        }
        Dial::Failed => {
            waits.unclaim(id);
            true
        }
    };
    let sent = pl::send_payload_image_gated(
        console,
        order.port,
        &order.label,
        &image,
        // Only a helper is stamped, and none gets here.
        &mut |_| {},
        pl::Evict::IfIdle,
        // Nobody is looking when this goes: not around a closed loader (#903).
        false,
        &mut gate,
    );
    match sent {
        Ok(sent) => waits.sent(id, sent.bytes),
        Err(SendFailure::Held) => {
            if !matches!(addresses.free(installs), Free::Yes) {
                return Try::Look;
            }
            if addresses.lost(installs) {
                waits.end_waiting(id, install_lost());
            } else {
                // Cancelled, or its time is up.
                expire(waits, id);
            }
        }
        Err(e) => waits.end_any(id, send_ending(&e)),
    }
    Try::Over
}

fn install_lost() -> Ending {
    Ending::failed(
        "install_lost",
        "The install ended without this app knowing whether the PS5 is done with it. It may still be \
         going on there, so nothing was sent. Look at the PS5, then send the payload again.",
    )
}

fn send_ending(e: &SendFailure) -> Ending {
    match e {
        SendFailure::Broke(why) => unknown(why),
        SendFailure::Invalid(why) => Ending::failed("payload_refused", why.as_str()),
        SendFailure::Refused(why) => Ending::failed("send_refused", why.as_str()),
        SendFailure::Held => Ending::failed("send_refused", e.message()),
        SendFailure::Unreached(why) | SendFailure::LoaderClosed(why) => Ending::failed(
            "loader_unreachable",
            format!("The PS5's payload loader did not answer, so nothing was sent. ({why})"),
        ),
    }
}

/// The checks, and the image to send.
fn ready<'a>(order: &'a Order, console: &str) -> Result<Cow<'a, [u8]>, Held> {
    let checks = &order.checks;
    let quiet = || order.to_loader && ps5upload_core::loader_gate::quiet(console).is_some();
    if quiet() {
        return Err(Held::ByLoader);
    }
    if (checks.resting)(console) {
        return Err(Ending::failed(
            "console_resting",
            "The PS5 is in rest mode, so nothing was sent.",
        )
        .into());
    }
    if let Some(why) = (checks.away)(console) {
        return Err(Ending::failed("tailnet_away", why).into());
    }
    let image = match &order.source {
        Source::Image(image) => Cow::Borrowed(image.as_slice()),
        Source::OnConsole(path) => {
            let mgmt = crate::pkg_install::normalize_mgmt_addr(console);
            let image = crate::console_payload::read_console_file(&mgmt, path).map_err(|e| {
                Ending::failed("payload_unreadable", format!("{e}. Nothing was sent."))
            })?;
            if let Some(code) = crate::console_payload::refusal(&image) {
                let why = crate::browser_payload::console_file_problem(path, code);
                return Err(Ending::failed(code, why).into());
            }
            Cow::Owned(image)
        }
    };
    if pl::is_ps5upload_payload(&order.label, &image) {
        return Err(Ending::failed("payload_is_helper", HELPER_NEVER_WAITS).into());
    }
    if let Some(title) = &order.only_if_running {
        let running = (checks.running)(console).map_err(|why| {
            Ending::failed(
                "running_game_unknown",
                format!("The PS5 did not say which game runs, so nothing was sent. ({why})"),
            )
        })?;
        if !running.contains(title) {
            return Err(Held::Ends(Ending {
                state: State::Cancelled,
                reason: "game_not_running",
                error: format!("{title} is not the running game, so nothing was sent."),
            }));
        }
    }
    if order.to_loader {
        let health = (checks.loader)(console, order.port);
        // A loader that was away and is back is starting: the console may load its own payloads.
        if !health.probed || quiet() {
            return Err(Held::ByLoader);
        }
        // An absent one is tried for a few seconds by the send itself. One that answers no check is
        // sent to only when it is known not to hang: a payload would vanish in a hung one.
        if health.health == Health::Stuck && (checks.hangs)(console) != Some(false) {
            return Err(Ending::failed(
                "loader_stuck",
                "The PS5's payload loader takes connections but does not answer, so nothing was \
                 sent.",
            )
            .into());
        }
    }
    Ok(image)
}

/// Why a helper is not taken.
pub(crate) const HELPER_NEVER_WAITS: &str =
    "PS5Upload's own helper can't wait for an install: a running helper is never replaced while \
     nobody is looking. Send it yourself once the install has finished.";

#[cfg(test)]
#[path = "payload_wait_tests.rs"]
mod tests;
