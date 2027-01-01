//! A payload that waits for the installs on its console (#1464): `POST /api/payload/send` with
//! `wait_for_install`. It answers with a job at once; the job sends the payload one time when no
//! install of this engine runs on that console any more, or ends without sending it.
//!
//! - It watches the engine's own install slots and asks the PS5 nothing while it waits.
//! - Every check is made again right before the send, under the console's loader lock.
//! - One waiting payload per console goes at a time.
//! - Cancel and the expiry hold until the send begins. A send whose end is not known is never made
//!   again: the job says so.
//! - Kept in memory only: a payload must not go out as a surprise after an engine restart.
//! - Never PS5Upload's helper: nothing replaces a running helper unattended.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use ps5upload_core::payload_lifecycle::{self as pl, SendFailure};
use serde_json::{json, Value};
use tokio::time::Instant;
use uuid::Uuid;

use crate::elfldr_guard::{Health, HealthAnswer};
use crate::pkg_install::PkgInstallStateHandle;

pub(crate) const DEFAULT_WAIT_S: u64 = 60 * 60;
pub(crate) const MAX_WAIT_S: u64 = 12 * 60 * 60;
/// Payloads waiting at once, over all consoles: each keeps its file in memory.
const MAX_WAITING: usize = 8;
/// Ended jobs kept for `/api/jobs`.
const KEEP_ENDED: usize = 64;
/// How soon a loader that was in use is looked at again (this engine's own record of it).
const LOADER_AGAIN: Duration = Duration::from_secs(1);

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
    running: fn(&str) -> Result<BTreeSet<String>, String>,
}

impl Default for Checks {
    fn default() -> Self {
        Self {
            resting: crate::falls_asleep::resting,
            away: crate::browser_payload::away_refusal,
            loader: crate::elfldr_guard::health_answer,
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
    ended_at_ms: Option<u64>,
    bytes_sent: u64,
    reason: Option<&'static str>,
    error: Option<String>,
}

impl Job {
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
    /// Not yet: what it waits for.
    Again(&'static str),
    Over,
}

/// Why a payload is not sent now.
enum Held {
    /// What to wait for.
    For(&'static str),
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

impl PayloadWaits {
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
        publish(id, job);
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
            publish(id, job);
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
        if job.state != State::Waiting || Instant::now() >= job.deadline {
            return false;
        }
        job.state = State::Sending;
        publish(id, job);
        true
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

    fn turn(&self, console: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut turns = lock(&self.turns);
        turns.retain(|_, turn| Arc::strong_count(turn) > 1);
        turns
            .entry(console.to_ascii_lowercase())
            .or_default()
            .clone()
    }

    fn add(&self, id: Uuid, job: Job) -> bool {
        let mut jobs = lock(&self.jobs);
        if jobs.values().filter(|j| j.state == State::Waiting).count() >= MAX_WAITING {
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
    let job = Job {
        state: State::Waiting,
        waiting_for: installs.jobs.active_for(&console).then_some(INSTALL),
        console: console.clone(),
        port: order.port,
        payload: file_name(&order.label).to_string(),
        only_if_running: order.only_if_running.clone(),
        started_at_ms,
        expires_at_ms: started_at_ms + order.wait.as_millis() as u64,
        deadline,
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
        turn,
        deadline,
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
    turn: Arc<tokio::sync::Mutex<()>>,
    deadline: Instant,
) {
    let _end = EndOnDrop(installs.clone(), id);
    let waits = &installs.payload_waits;
    let work = async {
        let _turn = match turn.try_lock() {
            Ok(turn) => turn,
            Err(_) => {
                if !installs.jobs.active_for(&console) {
                    waits.waits_for(id, ANOTHER_SEND);
                }
                turn.lock().await
            }
        };
        loop {
            if installs.jobs.active_for(&console) {
                waits.waits_for(id, INSTALL);
                installs.jobs.free(&console).await;
            }
            let (state, order, host) = (installs.clone(), order.clone(), console.clone());
            match tokio::task::spawn_blocking(move || try_send(&state, id, &order, &host)).await {
                Ok(Try::Again(what)) => {
                    waits.waits_for(id, what);
                    if what == LOADER {
                        tokio::time::sleep(LOADER_AGAIN).await;
                    }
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
        _ = tokio::time::sleep_until(deadline) => {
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
fn try_send(installs: &PkgInstallStateHandle, id: Uuid, order: &Order, console: &str) -> Try {
    let waits = &installs.payload_waits;
    let lock = crate::elfldr_guard::loader_lock(console);
    let _loader = match order.to_loader.then(|| lock.try_lock()) {
        None => None,
        Some(Ok(held)) => Some(held),
        Some(Err(std::sync::TryLockError::Poisoned(p))) => Some(p.into_inner()),
        Some(Err(std::sync::TryLockError::WouldBlock)) => return Try::Again(LOADER),
    };
    let image = match ready(order, console) {
        Ok(image) => image,
        Err(Held::For(what)) => return Try::Again(what),
        Err(Held::Ends(ending)) => {
            waits.end_waiting(id, ending);
            return Try::Over;
        }
    };
    // Last: the checks took a moment, and an install may have begun in it.
    if installs.jobs.active_for(console) {
        return Try::Again(INSTALL);
    }
    if !waits.claim(id) {
        expire(waits, id);
        return Try::Over;
    }
    let sent = pl::send_payload_image_with(
        console,
        order.port,
        &order.label,
        &image,
        // Only a helper is stamped, and none gets here.
        &mut |_| {},
        pl::Evict::IfIdle,
        // Nobody is looking when this goes: not around a closed loader (#903).
        false,
    );
    match sent {
        Ok(sent) => waits.sent(id, sent.bytes),
        Err(e) => {
            waits.end(id, State::Sending, send_ending(&e));
        }
    }
    Try::Over
}

fn send_ending(e: &SendFailure) -> Ending {
    match e {
        SendFailure::Broke(why) => unknown(why),
        SendFailure::Invalid(why) => Ending::failed("payload_refused", why.as_str()),
        SendFailure::Refused(why) => Ending::failed("send_refused", why.as_str()),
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
        return Err(Held::For(LOADER));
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
            return Err(Held::For(LOADER));
        }
        // An absent one is tried for a few seconds by the send itself.
        if health.health == Health::Stuck {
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
