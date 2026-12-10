//! "Install for the PS5 page" (#1170): the console's own page (PS5Upload Minion) asks, and this
//! engine installs a package from a network share both have saved.
//!
//! A USB Ethernet adapter the helper drives only takes connections from the network, so an install
//! the console reads from a share by itself goes over its built-in port. Stream & Install from
//! this engine dials the console, and goes through the adapter when that carries the console's
//! transfers (`install/relay.rs`). So this adds no transfer of its own: a request becomes
//! `Source::Remote` on the install route.
//!
//! * Off unless turned on for a console; which ones are in `<data>/install-help.json`.
//! * While on, the engine polls that console's helper (`ps5upload_core::install_help`): every
//!   [`EVERY`], every [`EVERY_IDLE`] when no share matches, and ever more rarely up to
//!   [`EVERY_AWAY`] while the console doesn't answer. It never wakes a console or sends the helper,
//!   and asks nothing of one that is only reachable over Tailscale (installs are home only).
//! * A share matches a saved source with the same protocol, server, port and share name. The
//!   engine signs in with its own saved sign-in; the console's password never comes here.
//! * `GET /api/ps5/install-help?addr=` and `POST /api/ps5/install-help {addr, on}`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::net::{IpAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::install_help::{self as helper, Reply, Report, Request};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::install::status::{FailReason, InstallStatus, Phase};
use crate::install::{deliver::Source, InstallOptions, InstallRequest, RenameOption};
use crate::pkg_install::PkgInstallStateHandle;
use crate::remote::store::{Connection, Protocol};

const EVERY: Duration = Duration::from_secs(3);
/// While an install runs, how often the page hears how far it is.
const EVERY_RUNNING: Duration = Duration::from_secs(2);
/// The console has no share this engine has too: nothing can be asked of it.
const EVERY_IDLE: Duration = Duration::from_secs(30);
const EVERY_AWAY: Duration = Duration::from_secs(60);
/// While an install runs, the helper is told at least this often (it gives up after a minute).
const EVERY_WORKING: Duration = Duration::from_secs(10);
/// How many polls in a row may fail before the end of an install is no longer worth telling.
const GIVE_UP_TELLING: u32 = 6;
/// How often the console's saved shares are read again.
const SHARES_EVERY: Duration = Duration::from_secs(60);

/// How long until the next try after `fails` polls in a row that got no answer. Pure.
fn backoff(fails: u32) -> Duration {
    EVERY.saturating_mul(1 << fails.clamp(1, 6)).min(EVERY_AWAY)
}

// ---- which shares ----

/// A console share this engine can open.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Match {
    /// The console's id for it.
    share: String,
    /// This engine's saved source.
    connection: String,
    /// WebDAV: the folder on the server the console's paths are under.
    base: String,
}

/// One of the console's saved shares, as the helper lists it (no password).
#[derive(Debug, Deserialize)]
struct ConsoleShare {
    id: String,
    /// Absent from a helper that keeps SMB shares only.
    #[serde(default)]
    proto: String,
    host: String,
    port: u16,
    #[serde(default)]
    share: String,
    #[serde(default)]
    base: String,
    #[serde(default)]
    from_root: bool,
}

fn protocol_of(name: &str) -> Option<Protocol> {
    Some(match name {
        "" | "smb" => Protocol::Smb,
        "ftp" => Protocol::Ftp,
        "ftps" => Protocol::Ftps,
        "sftp" => Protocol::Sftp,
        "webdav" => Protocol::Webdav,
        "webdavs" => Protocol::Webdavs,
        _ => return None,
    })
}

fn bare(host: &str) -> String {
    host.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

/// The console's shares (`shares[]` of its list) this engine has saved too. `same_server` decides
/// whether two different spellings of a server are one ("nas" and its address). Pure.
fn matching(
    shares: &Value,
    saved: &[Connection],
    same_server: &mut dyn FnMut(&str, &str) -> bool,
) -> Vec<Match> {
    let list = shares.get("shares").and_then(Value::as_array);
    let mut out = Vec::new();
    for raw in list.into_iter().flatten() {
        let Ok(s) = ConsoleShare::deserialize(raw) else {
            continue;
        };
        let Some(proto) = protocol_of(&s.proto) else {
            continue;
        };
        let found = saved.iter().find(|c| {
            let typed = match c.protocol {
                // Connections saved by older versions may hold the whole address in the host.
                Protocol::Webdav | Protocol::Webdavs => {
                    let t = crate::remote::webdav_fs::parse_host(&c.host);
                    (t.host, t.port.unwrap_or(c.port))
                }
                _ => (c.host.clone(), c.port),
            };
            c.protocol == proto
                && typed.1 == s.port
                && match proto {
                    Protocol::Smb => c.share.eq_ignore_ascii_case(&s.share),
                    // Where a path starts: the same path must name the same file on both.
                    Protocol::Ftp | Protocol::Ftps | Protocol::Sftp => c.from_root == s.from_root,
                    _ => true,
                }
                && (bare(&typed.0) == bare(&s.host) || same_server(&typed.0, &s.host))
        });
        if let Some(c) = found {
            out.push(Match {
                share: s.id,
                connection: c.id.clone(),
                base: match proto {
                    Protocol::Webdav | Protocol::Webdavs => s.base,
                    _ => String::new(),
                },
            });
        }
    }
    out
}

/// The path of a package inside `m`'s saved source, as `Source::Remote` takes it, or `None` for
/// anything that isn't a plain path to a package. Pure.
fn package_path(m: &Match, rel: &str) -> Option<String> {
    let name = rel.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
    if !(name.ends_with(".pkg") || name.ends_with(".fpkg")) {
        return None;
    }
    let mut out = Vec::new();
    for seg in m.base.split('/').filter(|s| !s.is_empty()) {
        out.push(crate::remote::path::encode_segment(seg));
    }
    for seg in rel.trim_start_matches('/').split('/') {
        if seg.is_empty() || seg == "." || seg.contains(['\\', '\0']) {
            return None;
        }
        out.push(crate::remote::path::encode_segment(seg));
    }
    let path = out.join("/");
    // The one rule every remote path goes through: no "..", however it is written.
    crate::remote::path::parse(&format!("remote://{}/{path}", m.connection)).ok()?;
    Some(path)
}

/// Whether two names are one server by what they resolve to. Blocking.
fn resolves_alike(known: &mut HashMap<String, BTreeSet<IpAddr>>, a: &str, b: &str) -> bool {
    let mut of = |host: &str| -> BTreeSet<IpAddr> {
        let host = bare(host);
        known
            .entry(host.clone())
            .or_insert_with(|| {
                (host.as_str(), 0u16)
                    .to_socket_addrs()
                    .map(|it| it.map(|a| a.ip()).collect())
                    .unwrap_or_default()
            })
            .clone()
    };
    let a = of(a);
    !a.is_disjoint(&of(b))
}

// ---- the request being worked on ----

#[derive(Clone, Debug, PartialEq, Eq)]
enum Stage {
    /// Taken; not started until the helper has heard so (it may have given up on it meanwhile).
    Taken,
    /// The install of `part` is running as this job.
    Running(String),
    Done,
    Failed(String),
}

/// What to do next about the request.
#[derive(Debug, PartialEq, Eq)]
enum Next {
    Nothing,
    /// Start installing the request's current package.
    Start,
    Stop(String),
}

#[derive(Clone, Debug)]
struct Work {
    req: Request,
    /// The request's packages, as `Source::Remote` takes them.
    sources: Vec<(String, String)>,
    stage: Stage,
    part: usize,
    percent: u8,
    /// Of the current package: read by the console so far, and its size (0: not known yet).
    bytes: (u64, u64),
    note: String,
    stopping: bool,
}

impl Work {
    fn new(req: Request, matches: &[Match]) -> Self {
        let sources: Option<Vec<_>> = matches.iter().find(|m| m.share == req.share).and_then(|m| {
            req.paths
                .iter()
                .map(|p| Some((m.connection.clone(), package_path(m, p)?)))
                .collect()
        });
        let stage = match &sources {
            Some(s) if !s.is_empty() => Stage::Taken,
            _ => Stage::Failed("source_gone".into()),
        };
        Work {
            req,
            sources: sources.unwrap_or_default(),
            stage,
            part: 0,
            percent: 0,
            bytes: (0, 0),
            note: String::new(),
            stopping: false,
        }
    }

    fn ended(&self) -> bool {
        matches!(self.stage, Stage::Done | Stage::Failed(_))
    }

    fn report(&self) -> Report {
        let (state, reason) = match &self.stage {
            Stage::Taken => ("taken", String::new()),
            Stage::Running(_) => ("running", String::new()),
            Stage::Done => ("done", String::new()),
            Stage::Failed(why) => ("failed", why.clone()),
        };
        Report {
            req: self.req.id,
            state,
            percent: self.percent,
            part: self.part,
            bytes_done: self.bytes.0,
            bytes_total: self.bytes.1,
            reason,
            note: self.note.clone(),
        }
    }

    /// How the running install stands. `slot_free`: another install could start on the console.
    fn look(&mut self, st: Option<&InstallStatus>, slot_free: bool) -> Next {
        if !matches!(self.stage, Stage::Running(_)) {
            return Next::Nothing;
        }
        let Some(st) = st else {
            self.stage = Stage::Failed("lost".into());
            return Next::Nothing;
        };
        if st.rename_error.is_some() {
            self.note = "name_kept".into();
        }
        self.percent = percent_of(st, self.percent);
        self.bytes = bytes_of(st, self.bytes);
        match st.phase {
            Phase::Failed => {
                self.stage = Stage::Failed(reason_of(st.reason));
                Next::Nothing
            }
            Phase::Done if self.part + 1 < self.sources.len() => {
                if self.stopping {
                    self.stage = Stage::Failed("cancelled".into());
                    return Next::Nothing;
                }
                if !slot_free {
                    return Next::Nothing;
                }
                self.part += 1;
                self.percent = 0;
                self.bytes = (0, 0);
                Next::Start
            }
            Phase::Done => {
                self.percent = 100;
                self.stage = Stage::Done;
                Next::Nothing
            }
            _ => Next::Nothing,
        }
    }

    /// The helper's answer to a poll that carried `sent`.
    fn answered(&mut self, sent: &Report, cancel: Option<u32>) -> Next {
        if cancel == Some(self.req.id) {
            return match &self.stage {
                Stage::Running(job) => {
                    self.stopping = true;
                    Next::Stop(job.clone())
                }
                Stage::Taken => {
                    self.stage = Stage::Failed("cancelled".into());
                    Next::Nothing
                }
                _ => Next::Nothing,
            };
        }
        if self.stage == Stage::Taken && sent.state == "taken" {
            return Next::Start;
        }
        Next::Nothing
    }

    /// The install route's answer for the current package.
    fn started(&mut self, r: Result<String, String>) {
        self.stage = match r {
            Ok(job) => Stage::Running(job),
            Err(why) => Stage::Failed(why),
        };
    }

    fn install_request(&self, host: &str) -> InstallRequest {
        let (connection, path) = self.sources[self.part].clone();
        InstallRequest {
            ps5_addr: host.to_string(),
            source: Source::Remote { connection, path },
            content_id: String::new(),
            title_id: None,
            package_app_ver: None,
            category: None,
            options: InstallOptions {
                allow_destructive_reinstall: self.req.replace,
                rename: self
                    .req
                    .rename
                    .clone()
                    .filter(|n| !n.is_empty() && self.req.rename_at == self.part)
                    .map(|name| RenameOption {
                        name,
                        all_languages: self.req.rename_all,
                    }),
                ..Default::default()
            },
            mode: None,
            lease_client: None,
        }
    }
}

/// How far an install is, never going back. Pure.
fn percent_of(st: &InstallStatus, before: u8) -> u8 {
    let m = &st.metrics;
    if m.total_bytes == 0 {
        return before;
    }
    let pct = m.served_bytes.min(m.total_bytes) as u128 * 100 / m.total_bytes as u128;
    before.max(pct as u8)
}

/// How many bytes of its package the console has read, of how many, never going back; `before` while
/// the size is not known. Pure.
fn bytes_of(st: &InstallStatus, before: (u64, u64)) -> (u64, u64) {
    let m = &st.metrics;
    if m.total_bytes == 0 {
        return before;
    }
    let read = m.served_bytes.min(m.total_bytes);
    (read.max(before.0).min(m.total_bytes), m.total_bytes)
}

/// Why an install failed, as the token the helper and the page pass on.
fn reason_of(r: Option<FailReason>) -> String {
    r.and_then(|r| serde_json::to_value(r).ok())
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "failed".into())
}

/// The install route's answer: the job, or the reason it was refused.
fn install_answer(status: StatusCode, body: &Value) -> Result<String, String> {
    if status.is_success() {
        if let Some(job) = body.get("job").and_then(Value::as_str) {
            return Ok(job.to_string());
        }
    }
    let token = ["reason", "error"]
        .iter()
        .filter_map(|k| body.get(*k).and_then(Value::as_str))
        .find(|t| {
            !t.is_empty()
                && t.len() < 48
                && t.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        });
    Err(match token {
        Some("restore_running") => "busy".into(),
        Some(t) => t.into(),
        None => "failed".into(),
    })
}

// ---- the consoles ----

#[derive(Default)]
struct Console {
    on: bool,
    /// A poll is under way.
    busy: bool,
    next: Option<Instant>,
    fails: u32,
    shares: Vec<Match>,
    shares_total: usize,
    shares_at: Option<Instant>,
    /// What the last poll found: `ok`, `unsupported` (the helper is older), `away` (reachable only
    /// over Tailscale), `unreachable`; "" before the first.
    state: &'static str,
    work: Option<Work>,
}

#[derive(Serialize, Deserialize, Default)]
struct Saved {
    consoles: BTreeSet<String>,
}

fn path() -> Option<PathBuf> {
    // A test must not change the user's own setting.
    if cfg!(test) {
        let dir = std::env::temp_dir().join(format!("ps5u-install-help-{}", std::process::id()));
        return Some(crate::test_scratch(dir).join("install-help.json"));
    }
    Some(ps5upload_core::state_dir::state_dir()?.join("install-help.json"))
}

fn load(path: &Path) -> Saved {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn store(path: &Path, saved: &Saved) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    crate::settings_store::write_atomic(path, &serde_json::to_vec_pretty(saved)?)
}

type Consoles = BTreeMap<String, Console>;

fn consoles() -> MutexGuard<'static, Consoles> {
    static C: OnceLock<Mutex<Consoles>> = OnceLock::new();
    C.get_or_init(|| {
        let saved = path().map(|p| load(&p)).unwrap_or_default();
        Mutex::new(
            saved
                .consoles
                .into_iter()
                .map(|h| {
                    (
                        h,
                        Console {
                            on: true,
                            ..Default::default()
                        },
                    )
                })
                .collect(),
        )
    })
    .lock()
    .unwrap_or_else(|e| e.into_inner())
}

/// The console's host: the record's key.
fn key(addr: &str) -> String {
    crate::required_console_addr(Some(addr.to_string()))
        .map(|a| ps5upload_core::events::console_host(&a))
        .unwrap_or_default()
}

/// This engine as the consoles know it: the first half of its identity.
fn engine_id() -> Option<String> {
    crate::mesh_api::id_hex().map(|h| h.chars().take(32).collect())
}

/// What one poll is made of, and what it found. Blocking.
struct Poll {
    host: String,
    id: String,
    on: bool,
    shares: Vec<Match>,
    read_shares: bool,
    report: Option<Report>,
}

enum Found {
    Away,
    Unsupported,
    Reply {
        reply: Reply,
        /// The shares, when they were read, and how many the console has.
        shares: Option<(Vec<Match>, usize)>,
    },
}

impl Poll {
    fn run(&self) -> anyhow::Result<Found> {
        if ps5upload_core::route::via(&self.host).is_tailnet() {
            return Ok(Found::Away);
        }
        let addr = crate::pkg_install::normalize_mgmt_addr(&self.host);
        let mut read = None;
        if self.on && self.read_shares {
            let list = match ps5upload_core::console_shares::list(&addr) {
                Err(e) if ps5upload_core::console_files::is_unsupported(&e) => {
                    return Ok(Found::Unsupported)
                }
                r => r?,
            };
            let saved: Vec<Connection> = crate::remote::pool::global()
                .map(|r| r.store.list().into_iter().map(|v| v.conn).collect())
                .unwrap_or_default();
            let mut known = HashMap::new();
            let found = matching(&list, &saved, &mut |a, b| resolves_alike(&mut known, a, b));
            let total = list["shares"].as_array().map_or(0, Vec::len);
            read = Some((found, total));
        }
        let offered: Vec<String> = if self.on {
            read.as_ref()
                .map_or(&self.shares, |(m, _)| m)
                .iter()
                .map(|m| m.share.clone())
                .collect()
        } else {
            Vec::new()
        };
        let name = Some(crate::mesh_api::device_name())
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| "PS5Upload".into());
        Ok(
            match helper::poll(&addr, &self.id, &name, &offered, self.report.as_ref())? {
                None => Found::Unsupported,
                Some(reply) => Found::Reply {
                    reply,
                    shares: read,
                },
            },
        )
    }
}

/// Polls `host` once and does what it asks for.
async fn step(host: String, installs: PkgInstallStateHandle) {
    let Some(id) = engine_id() else {
        return finish(&host, EVERY_AWAY);
    };
    // How the running install stands, first: that is what this poll reports.
    let next = {
        let mut map = consoles();
        match map.get_mut(&host).and_then(|c| c.work.as_mut()) {
            Some(w) => {
                let st = match &w.stage {
                    Stage::Running(job) => installs.jobs.get(job),
                    _ => None,
                };
                w.look(st.as_ref(), !installs.jobs.active_for(&host))
            }
            None => Next::Nothing,
        }
    };
    act(&host, next, &installs).await;
    let poll = {
        let map = consoles();
        let Some(c) = map.get(&host) else { return };
        Poll {
            host: host.clone(),
            id,
            on: c.on,
            shares: c.shares.clone(),
            read_shares: c.shares_at.is_none_or(|t| t.elapsed() >= SHARES_EVERY),
            report: c.work.as_ref().map(Work::report),
        }
    };
    let (found, poll) = match tokio::task::spawn_blocking(move || (poll.run(), poll)).await {
        Ok(x) => x,
        Err(_) => return finish(&host, EVERY_AWAY),
    };
    let next = {
        let mut map = consoles();
        match map.get_mut(&host) {
            Some(c) => settle(c, &poll, found),
            None => return,
        }
    };
    act(&host, next, &installs).await;
    let wait = consoles().get(&host).map_or(EVERY_AWAY, wait_for);
    finish(&host, wait);
}

/// What the poll found, taken in. Pure but for `c`.
fn settle(c: &mut Console, poll: &Poll, found: anyhow::Result<Found>) -> Next {
    let (reply, shares) = match found {
        Ok(Found::Reply { reply, shares }) => (reply, shares),
        other => {
            c.fails = c.fails.saturating_add(1);
            c.state = match other {
                Ok(Found::Away) => "away",
                Ok(Found::Unsupported) => "unsupported",
                _ => "unreachable",
            };
            // Nobody left to tell how it ended (the console was turned off): not worth asking for.
            if c.fails >= GIVE_UP_TELLING && c.work.as_ref().is_some_and(Work::ended) {
                c.work = None;
            }
            return Next::Nothing;
        }
    };
    c.fails = 0;
    c.state = "ok";
    if let Some((found, total)) = shares {
        c.shares = found;
        c.shares_total = total;
        c.shares_at = Some(Instant::now());
    }
    let next = match (c.work.as_mut(), &poll.report) {
        (Some(w), Some(sent)) => w.answered(sent, reply.cancel),
        _ => Next::Nothing,
    };
    // Its end was told: the request is over.
    if let (Some(w), Some(sent)) = (&c.work, &poll.report) {
        if w.ended() && matches!(sent.state, "done" | "failed") {
            c.work = None;
        }
    }
    if c.work.is_none() && c.on {
        if let Some(req) = reply.request {
            c.work = Some(Work::new(req, &c.shares));
        }
    }
    next
}

/// How long until this console's next poll. Pure.
fn wait_for(c: &Console) -> Duration {
    match &c.work {
        // Taken, ended: the helper is told at once.
        Some(w) if c.fails == 0 && (w.ended() || w.stage == Stage::Taken) => Duration::ZERO,
        Some(_) if c.fails == 0 => EVERY_RUNNING,
        Some(_) => backoff(c.fails).min(EVERY_WORKING),
        None if c.fails > 0 => match c.state {
            "unreachable" => backoff(c.fails),
            _ => EVERY_AWAY,
        },
        None if c.shares.is_empty() => EVERY_IDLE,
        None => EVERY,
    }
}

fn finish(host: &str, wait: Duration) {
    let mut map = consoles();
    let Some(c) = map.get_mut(host) else { return };
    c.busy = false;
    c.next = Some(Instant::now() + wait);
    if !c.on && c.work.is_none() {
        map.remove(host);
    }
}

async fn act(host: &str, next: Next, installs: &PkgInstallStateHandle) {
    match next {
        Next::Nothing => {}
        Next::Stop(job) => {
            crate::log_at!(Info, "install", "install[{job}]: stopped on the PS5's page");
            installs.jobs.request_cancel(&job);
        }
        Next::Start => {
            let Some(req) = consoles()
                .get(host)
                .and_then(|c| c.work.as_ref())
                .map(|w| w.install_request(host))
            else {
                return;
            };
            let resp = crate::install::install_handler(State(installs.clone()), Json(req)).await;
            let status = resp.status();
            let body = axum::body::to_bytes(resp.into_body(), 64 * 1024)
                .await
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or(Value::Null);
            let answer = install_answer(status, &body);
            match &answer {
                Ok(job) => crate::log_at!(
                    Info,
                    "install",
                    "install[{job}]: asked for on the PS5's page ({host})"
                ),
                Err(why) => crate::log_at!(
                    Warn,
                    "install",
                    "an install the PS5's page asked for ({host}) did not start: {why}"
                ),
            }
            if let Some(w) = consoles().get_mut(host).and_then(|c| c.work.as_mut()) {
                w.started(answer);
            }
        }
    }
}

/// The polling, for as long as the engine runs: a tick a second, at most one poll per console.
pub fn spawn(installs: PkgInstallStateHandle) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let now = Instant::now();
            let due: Vec<String> = consoles()
                .iter_mut()
                .filter(|(_, c)| !c.busy && c.next.is_none_or(|t| t <= now))
                .map(|(h, c)| {
                    c.busy = true;
                    h.clone()
                })
                .collect();
            for host in due {
                tokio::spawn(step(host, installs.clone()));
            }
        }
    });
}

// ---- the routes ----

#[derive(Deserialize)]
pub struct AddrQuery {
    #[serde(alias = "console", alias = "host")]
    addr: String,
}

#[derive(Deserialize)]
pub struct InstallHelpSetReq {
    #[serde(alias = "console", alias = "host")]
    addr: String,
    on: bool,
}

fn view(host: &str) -> Value {
    match consoles().get(host).filter(|c| c.on) {
        Some(c) => json!({
            "on": true,
            "state": c.state,
            "shares": c.shares.len(),
            "shares_total": c.shares_total,
            "installing": c.work.is_some(),
        }),
        None => json!({ "on": false }),
    }
}

fn no_addr() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": "addr is required: name the console", "reason": "bad_request" })),
    )
        .into_response()
}

/// `GET /api/ps5/install-help?addr=`: whether this engine installs packages the PS5's own page
/// asks for (off unless turned on): `{on}`, and while on `state` (what the last look at the
/// console found: `ok`, `unsupported` for an older helper, `away` when it is reachable only over
/// Tailscale, `unreachable`, or "" before the first), `shares` (how many of the console's saved
/// shares are saved on this engine too), `shares_total` (how many it has) and `installing`.
/// Answers from memory: nothing is sent to the console.
pub async fn get(Query(q): Query<AddrQuery>) -> Response {
    let host = key(&q.addr);
    if host.is_empty() {
        return no_addr();
    }
    Json(view(&host)).into_response()
}

/// `POST /api/ps5/install-help {addr, on}`: turns it on or off for that console; kept in the
/// engine's data folder. The same answer as the GET. An install under way goes on.
pub async fn set(Json(req): Json<InstallHelpSetReq>) -> Response {
    let host = key(&req.addr);
    if host.is_empty() {
        return no_addr();
    }
    let saved = {
        let mut map = consoles();
        let mut wanted: BTreeSet<String> = map
            .iter()
            .filter(|(_, c)| c.on)
            .map(|(h, _)| h.clone())
            .collect();
        if req.on {
            wanted.insert(host.clone());
        } else {
            wanted.remove(&host);
        }
        // Saved first: a setting that can't be kept isn't changed.
        let saved = match path() {
            Some(p) => store(&p, &Saved { consoles: wanted }),
            None => Ok(()),
        };
        if saved.is_ok() {
            if req.on {
                let c = map.entry(host.clone()).or_default();
                if !c.on {
                    *c = Console {
                        on: true,
                        busy: c.busy,
                        work: c.work.take(),
                        ..Default::default()
                    };
                }
            } else if let Some(c) = map.get_mut(&host) {
                c.on = false;
                if c.work.is_none() && !c.busy {
                    map.remove(&host);
                }
            }
        }
        saved
    };
    if let Err(e) = saved {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("the setting could not be saved: {e}"), "reason": "save_failed" })),
        )
            .into_response();
    }
    crate::log_info!(
        "install for the PS5 page: {host} {}",
        if req.on { "on" } else { "off" }
    );
    if !req.on {
        // The page stops offering it now rather than in half a minute. Best effort.
        let (h, id) = (host.clone(), engine_id());
        tokio::task::spawn_blocking(move || {
            if let Some(id) = id {
                let _ = helper::bye(&crate::pkg_install::normalize_mgmt_addr(&h), &id);
            }
        });
    }
    Json(view(&host)).into_response()
}

#[cfg(test)]
#[path = "install_help_tests.rs"]
mod tests;
