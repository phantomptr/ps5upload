//! Stream & Install through the console's USB Ethernet adapter (#986, EXPERIMENTAL).
//!
//! In Stream & Install the PS5's own installer fetches the package from this engine while it
//! installs, and it only knows the console's built-in port: the USB adapter is driven by the helper
//! with its own network stack. So when an adapter carries this console's transfers, the engine asks
//! the helper for a relay (`ps5upload_core::stream_relay`, `payload/include/stream_relay.h`): the
//! installer is handed a link on the console's 127.0.0.1, and the helper fetches what it reads from
//! this engine over [`LANES`] TCP "lanes" this engine dials to the adapter's address.
//!
//! * The route is decided per install ([`choose`]): the setting "Use the USB adapter for Stream &
//!   Install" (`usb_stream_install`, on by default), the kill switch `PS5UPLOAD_USB_STREAM_INSTALL=0`,
//!   a per-request override, and whether the router sends this console's transfers through its
//!   adapter right now (`usbnet_engine::adapter_now`). Anything else, or a helper without the
//!   relay, or no lane connected within [`LANE_WAIT`]: today's path, unchanged.
//! * The session is today's: the same pkg-host session serves the lanes and is the relay's fallback
//!   link, so if the adapter drops mid-install the helper fetches over the console's own network
//!   (its policy "fallback"), and a lane that comes back is used again. The installer never sees it.
//! * Delivery is judged by the installer's own reads, which the helper reports as exact byte ranges
//!   ([`watch`]): what the relay fetches ahead is movement, never progress, so the session is never
//!   released while the installer still has bytes to read.
//! * The PS5 refusing the relay's link: the same install is handed the engine's own link at once
//!   ([`retry_direct`]); the relay ends.
//! * Logged: which way each install went and why, MB/s per path, cache hits, prefetch depth,
//!   fallbacks, lane drops (one line every [`LOG_EVERY`] while it runs, a summary at its end).

use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ps5upload_core::installer_client as ic;
use ps5upload_core::stream_relay::{self as sr, Policy, StartReq, Started, Status};

use crate::pkg_install::PkgInstallStateHandle;

/// The header the helper's fallback fetches carry (they are not the installer's reads).
pub const RELAY_HEADER: &str = "x-ps5upload-relay";
/// Lanes the engine keeps dialled.
/// Six since 13.0.22 (#986): with the helper's read-ahead fixed, a loopback benchmark with a 2 ms
/// pause per chunk moved 250-310 MB/s over 4 lanes and about 455 over 6; the helper takes 8.
pub const LANES: usize = 6;
/// How long the first lane may take to come up before the install goes the usual way.
pub const LANE_WAIT: Duration = Duration::from_secs(3);
pub const LOG_EVERY: Duration = Duration::from_secs(10);
const ENV_KILL: &str = "PS5UPLOAD_USB_STREAM_INSTALL";
/// Opt-in tuning of the helper's chunk cache and read-ahead (#986), in MB / chunks. Unset: the
/// helper's defaults (64 MB since 13.1.6, 16). The helper clamps both (cache 16-64 MB, read-ahead at most the
/// cache less 8). For measuring a fast adapter: its installer waited for chunks most of the time
/// while the lanes sat a third idle, with the read-ahead budget full all through.
const ENV_CACHE_MB: &str = "PS5UPLOAD_USB_RELAY_CACHE_MB";
const ENV_READAHEAD: &str = "PS5UPLOAD_USB_RELAY_READAHEAD";
/// Range-ahead (#986): the helper asks the lanes for the whole of each installer request as soon
/// as it arrives, within its cache. On unless this is 0 / off / false / no, which keeps the
/// read-ahead the relay had before.
const ENV_RANGE_AHEAD: &str = "PS5UPLOAD_USB_RELAY_RANGE_AHEAD";

/// What the engine asks of range-ahead: off when the variable turns it off, else the helper's
/// default (on).
fn range_ahead(v: Option<String>) -> Option<bool> {
    v.as_deref().is_some_and(env_off).then_some(false)
}

/// A tuning variable's value: a positive whole number, else not set.
fn tuning(v: Option<String>) -> Option<u32> {
    v.and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|n| *n > 0)
}
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const BACKOFF_FIRST: Duration = Duration::from_millis(250);
const BACKOFF_MAX: Duration = Duration::from_secs(2);

/// What [`choose`] decides from.
#[derive(Clone, Debug)]
pub struct RouteInputs {
    /// The setting (`usb_stream_install`).
    pub setting: bool,
    /// `PS5UPLOAD_USB_STREAM_INSTALL` as set (None: unset).
    pub env: Option<String>,
    /// The request's own `usb_relay` (None: go by the setting).
    pub request: Option<bool>,
    /// The adapter's address while this console's transfers go through it, or why not.
    pub adapter: Result<SocketAddr, String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RouteChoice {
    /// Through the relay; the lanes dial this address.
    Relay(SocketAddr),
    /// The console's own port, and why.
    Direct(String),
}

fn env_off(v: &str) -> bool {
    matches!(
        v.trim().to_ascii_lowercase().as_str(),
        "0" | "off" | "false" | "no"
    )
}

/// The route for one Stream & Install. Pure.
pub fn choose(i: &RouteInputs) -> RouteChoice {
    if i.env.as_deref().is_some_and(env_off) {
        return RouteChoice::Direct(format!("turned off by {ENV_KILL}"));
    }
    match i.request {
        Some(false) => return RouteChoice::Direct("turned off for this install".into()),
        None if !i.setting => {
            return RouteChoice::Direct(
                "\"Use the USB adapter for Stream & Install\" is off".into(),
            )
        }
        _ => {}
    }
    match &i.adapter {
        Ok(a) => RouteChoice::Relay(SocketAddr::new(a.ip(), sr::LANE_PORT)),
        Err(why) => RouteChoice::Direct(why.clone()),
    }
}

/// Sony codes a full install drive gives (the app's `SPACE_SUSPECT_CODES`, lib/installSpace.ts):
/// the installer's NOSPACE, 0x80B21104 (the drive Settings › Storage › Installation location names
/// is short) and 0x80B22410, seen with a full M.2 drive but most likely our own 410 for a stopped
/// install. Another link would be refused the same way.
pub const SPACE_CODES: [u32; 3] = [0x80A3_0002, 0x80B2_1104, 0x80B2_2410];

/// The PS5 refused the relay's link: the Sony code when the same install should be handed the
/// engine's own link instead (today's path). Only a refusal Sony gave: a lost reply says nothing,
/// and the console may already be fetching; a busy or unready installer would refuse either link.
/// Not a full drive: that is no fault of the link, and retrying hid it behind a second refusal (a
/// 133 GB package with 5 GB free on the M.2 the PS5 installs to: the user saw no space message).
pub fn retry_direct(reply: &Result<ic::InstallReply, String>) -> Option<u32> {
    match reply {
        Ok(ic::InstallReply::Sony { code, .. }) if *code != 0 && !SPACE_CODES.contains(code) => {
            Some(*code)
        }
        _ => None,
    }
}

/// The file name the installer is given: the last part of the engine's own link (its name is the
/// one Sony's installer checks against the package). None for a link alias, which only redirects.
pub fn name_of(url: &str) -> Option<String> {
    if url.contains("/pkg-host/link/") {
        return None;
    }
    let name = url.rsplit('/').next()?;
    let ok = !name.is_empty()
        && name.len() <= 86
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    ok.then(|| name.to_string())
}

// ---- lanes ----

/// Reads `[start, end]` (inclusive) of the package.
pub type Reader = Box<dyn FnMut(u64, u64) -> std::io::Result<Vec<u8>> + Send>;
/// Makes one reader per lane (each keeps its own open file).
pub type ReaderFactory = Arc<dyn Fn() -> Reader + Send + Sync>;
/// Called after each chunk a lane sent, with its size.
pub type OnChunk = Arc<dyn Fn(u64) + Send + Sync>;

#[derive(Default, Debug)]
pub struct LaneStats {
    pub connects: AtomicU64,
    pub refused: AtomicU64,
    pub drops: AtomicU64,
    pub chunks: AtomicU64,
    pub bytes: AtomicU64,
    pub read_errors: AtomicU64,
}

/// The lanes of one relay: threads that dial the helper, serve its chunk requests and dial again
/// when a lane drops, until [`Lanes::stop`].
pub struct Lanes {
    stop: Arc<AtomicBool>,
    live: Arc<Mutex<Vec<Option<TcpStream>>>>,
    handles: Mutex<Vec<std::thread::JoinHandle<()>>>,
    pub stats: Arc<LaneStats>,
}

fn nap(stop: &AtomicBool, d: Duration) {
    let until = Instant::now() + d;
    while !stop.load(Ordering::Relaxed) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn serve_lane(
    s: &mut TcpStream,
    size: u64,
    reader: &mut Reader,
    stats: &LaneStats,
    on_chunk: &OnChunk,
) -> std::io::Result<()> {
    let mut h = [0u8; sr::HDR];
    loop {
        s.read_exact(&mut h)?;
        let Some(req) = sr::parse_request(&h) else {
            return Err(std::io::Error::other("lane out of step"));
        };
        let n = sr::answer_len(&req, size);
        if n == 0 {
            s.write_all(&sr::response_header(&req, 0, 1))?;
            continue;
        }
        match reader(req.offset, req.offset + n as u64 - 1) {
            Ok(data) if data.len() == n as usize => {
                s.write_all(&sr::response_header(&req, n, 0))?;
                s.write_all(&data)?;
                stats.chunks.fetch_add(1, Ordering::Relaxed);
                stats.bytes.fetch_add(n as u64, Ordering::Relaxed);
                on_chunk(n as u64);
            }
            _ => {
                stats.read_errors.fetch_add(1, Ordering::Relaxed);
                s.write_all(&sr::response_header(&req, 0, 2))?;
            }
        }
    }
}

impl Lanes {
    pub fn spawn(
        addr: SocketAddr,
        token: [u8; sr::TOKEN_BYTES],
        count: usize,
        size: u64,
        readers: ReaderFactory,
        on_chunk: OnChunk,
    ) -> Arc<Lanes> {
        let lanes = Arc::new(Lanes {
            stop: Arc::new(AtomicBool::new(false)),
            live: Arc::new(Mutex::new((0..count).map(|_| None).collect())),
            handles: Mutex::new(Vec::new()),
            stats: Arc::new(LaneStats::default()),
        });
        for i in 0..count {
            let (stop, live, stats) = (lanes.stop.clone(), lanes.live.clone(), lanes.stats.clone());
            let (readers, on_chunk) = (readers.clone(), on_chunk.clone());
            let h = std::thread::Builder::new()
                .name(format!("relay-lane-{i}"))
                .spawn(move || {
                    let mut reader = readers();
                    let mut backoff = BACKOFF_FIRST;
                    while !stop.load(Ordering::Relaxed) {
                        let mut s = match TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) {
                            Ok(s) => s,
                            Err(_) => {
                                nap(&stop, backoff);
                                backoff = (backoff * 2).min(BACKOFF_MAX);
                                continue;
                            }
                        };
                        let _ = s.set_nodelay(true);
                        let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
                        let mut ack = [0u8; 8];
                        let took = s.write_all(&sr::hello(&token)).is_ok()
                            && s.read_exact(&mut ack).is_ok()
                            && sr::ack_ok(&ack);
                        if !took {
                            stats.refused.fetch_add(1, Ordering::Relaxed);
                            nap(&stop, backoff);
                            backoff = (backoff * 2).min(BACKOFF_MAX);
                            continue;
                        }
                        // Waits for the helper's next request as long as the relay lives; stop()
                        // shuts the socket to end the wait.
                        let _ = s.set_read_timeout(None);
                        stats.connects.fetch_add(1, Ordering::Relaxed);
                        backoff = BACKOFF_FIRST;
                        if let Ok(c) = s.try_clone() {
                            live.lock().unwrap_or_else(|e| e.into_inner())[i] = Some(c);
                        }
                        if stop.load(Ordering::Relaxed) {
                            let _ = s.shutdown(Shutdown::Both);
                        }
                        let _ = serve_lane(&mut s, size, &mut reader, &stats, &on_chunk);
                        live.lock().unwrap_or_else(|e| e.into_inner())[i] = None;
                        if !stop.load(Ordering::Relaxed) {
                            stats.drops.fetch_add(1, Ordering::Relaxed);
                            nap(&stop, BACKOFF_FIRST);
                        }
                    }
                });
            if let Ok(h) = h {
                lanes
                    .handles
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(h);
            }
        }
        lanes
    }

    pub fn connected(&self) -> usize {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|s| s.is_some())
            .count()
    }

    /// Ends every lane and waits for its thread (each notices within a connect timeout).
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
        for s in self
            .live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .flatten()
        {
            let _ = s.shutdown(Shutdown::Both);
        }
        let handles: Vec<_> =
            std::mem::take(&mut *self.handles.lock().unwrap_or_else(|e| e.into_inner()));
        for h in handles {
            let _ = h.join();
        }
    }
}

// ---- one install's relay ----

struct Inner {
    tag: String,
    mgmt: String,
    sid: String,
    started: Started,
    lanes: Arc<Lanes>,
    lane_addr: SocketAddr,
    stopped: AtomicBool,
    last: Mutex<Option<Status>>,
    began: Instant,
}

/// A relay serving one install. Cheap to clone.
#[derive(Clone)]
pub struct Run(Arc<Inner>);

impl Run {
    /// The link the installer is handed.
    pub fn url(&self) -> &str {
        &self.0.started.url
    }

    pub fn id(&self) -> &str {
        &self.0.started.id
    }

    /// Ends the relay (once): the lanes, then the helper's side, and logs its summary.
    pub async fn stop(&self, why: &str) {
        if self.0.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        let inner = self.0.clone();
        let last = tokio::task::spawn_blocking(move || {
            inner.lanes.stop();
            sr::stop(&inner.mgmt, &inner.started.id)
        })
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .or_else(|| {
            self.0
                .last
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        });
        let s = last.unwrap_or_default();
        crate::log_at!(
            Info,
            "install",
            "{}: USB relay {} ended ({why}) after {} s: the installer read {} MB ({} MB distinct of {} MB) in {} requests; \
             adapter lanes {} MB at {:.1} MB/s ({} connects, {} drops); console network {} MB at {:.1} MB/s ({} fallbacks); \
             cache {} MB: {} hits, {} misses, {} prefetched, {} evicted unread, {} retried; \
             fetched again {} MB ({} chunks: {} thrown away unread, {} read before); {} timeouts, {} truncated; \
             installer: {} sequential / {} jumps, at most {} connections, waited {} ms for chunks; lanes waited {} ms for work, \
             {} requests sent ahead of an answer; range-ahead {}: {} chunks asked, {} given back, {} requests ended early",
            self.0.tag,
            self.0.started.id,
            self.0.began.elapsed().as_secs(),
            s.installer_bytes / 1_000_000,
            s.installer_covered / 1_000_000,
            s.size / 1_000_000,
            s.installer_requests,
            s.lane_bytes / 1_000_000,
            s.lane_mbps,
            self.0.lanes.stats.connects.load(Ordering::Relaxed),
            s.lane_drops,
            s.fallback_bytes / 1_000_000,
            s.fallback_mbps,
            s.fallback_starts,
            s.cache_mb,
            s.hits,
            s.misses,
            s.prefetched,
            s.evicted_unread,
            s.retried,
            s.refetched_bytes / 1_000_000,
            s.refetched,
            s.refetched_unread,
            s.refetched_read,
            s.timeouts,
            s.truncated,
            s.installer_sequential,
            s.installer_jumps,
            s.installer_conns_max,
            s.installer_wait_ms,
            s.lane_idle_ms,
            s.lane_pipelined,
            if s.range_ahead { "on" } else { "off" },
            s.range_asked,
            s.range_given_back,
            s.range_ended_early,
        );
    }
}

/// The route decision's inputs for this console now.
pub fn inputs_for(ps5_addr: &str, request: Option<bool>) -> RouteInputs {
    let host = ps5upload_core::events::console_host(ps5_addr);
    RouteInputs {
        setting: crate::settings_api::flag("usb_stream_install"),
        env: std::env::var(ENV_KILL).ok(),
        request,
        adapter: crate::usbnet_engine::adapter_now(&host),
    }
}

/// Starts the relay for session `sid` (served at the engine's own `url`) when [`choose`] says so
/// and it comes up: Some(run) with the link to hand the installer, None for today's path. Says
/// which in the log either way.
pub async fn begin(
    state: &PkgInstallStateHandle,
    tag: &str,
    ps5_addr: &str,
    request: Option<bool>,
    sid: &str,
    url: &str,
) -> Option<Run> {
    let lane = match choose(&inputs_for(ps5_addr, request)) {
        RouteChoice::Relay(a) => a,
        RouteChoice::Direct(why) => {
            if !why.is_empty() {
                crate::log_at!(
                    Info,
                    "install",
                    "{tag}: Stream & Install over the console's own port: {why}"
                );
            }
            return None;
        }
    };
    let Some(name) = name_of(url) else {
        crate::log_at!(
            Info,
            "install",
            "{tag}: Stream & Install over the console's own port: its link is not one the relay can serve"
        );
        return None;
    };
    let session = crate::pkg_install::session_for_reading(state, sid)?;
    let mgmt = crate::pkg_install::normalize_mgmt_addr(ps5_addr);
    let req = StartReq {
        size: session.total_size,
        name,
        fallback: url.to_string(),
        policy: Policy::Fallback,
        cache_mb: tuning(std::env::var(ENV_CACHE_MB).ok()),
        readahead: tuning(std::env::var(ENV_READAHEAD).ok()),
        range_ahead: range_ahead(std::env::var(ENV_RANGE_AHEAD).ok()),
    };
    let m = mgmt.clone();
    let started = match tokio::task::spawn_blocking(move || sr::start(&m, &req)).await {
        Ok(Ok(Some(s))) => s,
        Ok(Ok(None)) => {
            crate::log_at!(
                Info,
                "install",
                "{tag}: Stream & Install over the console's own port: the helper has no USB relay (update it)"
            );
            return None;
        }
        Ok(Err(e)) => {
            crate::log_at!(
                Warn,
                "install",
                "{tag}: Stream & Install over the console's own port: the USB relay did not start: {e:#}"
            );
            return None;
        }
        Err(_) => return None,
    };
    let lane_addr = SocketAddr::new(lane.ip(), started.lane_port);
    let size = session.total_size;
    let session = Arc::new(session);
    let readers: ReaderFactory = Arc::new(move || {
        let s = session.clone();
        let mut open = None;
        Box::new(move |a, b| crate::pkg_install::read_session_range(&s, a, b, &mut open))
    });
    let on_chunk: OnChunk = {
        let (st, sid) = (state.clone(), sid.to_string());
        Arc::new(move |n| crate::pkg_install::note_relay_fetch(&st, &sid, n))
    };
    let lanes = Lanes::spawn(lane_addr, started.token, LANES, size, readers, on_chunk);
    let run = Run(Arc::new(Inner {
        tag: tag.to_string(),
        mgmt,
        sid: sid.to_string(),
        started,
        lanes,
        lane_addr,
        stopped: AtomicBool::new(false),
        last: Mutex::new(None),
        began: Instant::now(),
    }));
    let until = Instant::now() + LANE_WAIT;
    while run.0.lanes.connected() == 0 && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if run.0.lanes.connected() == 0 {
        crate::log_at!(
            Warn,
            "install",
            "{tag}: Stream & Install over the console's own port: no lane to the adapter at {lane_addr} came up within {} s",
            LANE_WAIT.as_secs()
        );
        run.stop("no lane came up").await;
        return None;
    }
    crate::log_at!(
        Info,
        "install",
        "{tag}: Stream & Install through the USB adapter: relay {} ({} lanes to {lane_addr}, cache {} MB, read-ahead {} MB, \
         range-ahead {}); the console's own network takes over if the adapter drops",
        run.id(),
        LANES,
        run.0.started.cache_mb,
        run.0.started.readahead,
        if run.0.started.range_ahead {
            "on"
        } else {
            "off"
        },
    );
    watch(state.clone(), run.clone());
    Some(run)
}

/// Reads every page of the relay's status; marks the installer's reads into the session. None:
/// the relay is gone (Err: the call failed).
/// A status and every range the installer read (all pages).
type FullStatus = (Status, Vec<(u64, u64)>);

fn read_status(mgmt: &str, id: &str) -> anyhow::Result<Option<FullStatus>> {
    let mut from = 0u64;
    let mut ranges = Vec::new();
    let mut first: Option<Status> = None;
    for _ in 0..64 {
        let Some(s) = sr::status(mgmt, id, from)? else {
            return Ok(None);
        };
        ranges.extend_from_slice(&s.ranges);
        let next = s.ranges_next;
        if first.is_none() {
            first = Some(s);
        }
        if next == 0 || next <= from {
            break;
        }
        from = next;
    }
    Ok(first.map(|s| (s, ranges)))
}

/// Follows the relay while its session lives: the installer's reads into the session's coverage
/// every second, a log line every [`LOG_EVERY`], the switch to and from the console's network, and
/// the end once the session is released.
fn watch(state: PkgInstallStateHandle, run: Run) {
    tokio::spawn(async move {
        let inner = run.0.clone();
        let mut last_log = Instant::now();
        let mut fallback_starts = 0u64;
        let mut failures = 0u32;
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if inner.stopped.load(Ordering::SeqCst) {
                return;
            }
            if !crate::pkg_install::session_live(&state, &inner.sid) {
                run.stop("the install's session ended").await;
                return;
            }
            let (m, id) = (inner.mgmt.clone(), inner.started.id.clone());
            let got = tokio::task::spawn_blocking(move || read_status(&m, &id)).await;
            let (s, ranges) = match got {
                Ok(Ok(Some(x))) => {
                    failures = 0;
                    x
                }
                Ok(Ok(None)) => {
                    crate::log_at!(
                        Warn,
                        "install",
                        "{}: the console's USB relay {} is gone (the helper restarted?): the installer's link no longer answers",
                        inner.tag,
                        inner.started.id
                    );
                    run.stop("the helper ended it").await;
                    return;
                }
                _ => {
                    failures += 1;
                    if failures == 5 {
                        crate::log_at!(
                            Warn,
                            "install",
                            "{}: the USB relay's status has not answered for {failures} s",
                            inner.tag
                        );
                    }
                    continue;
                }
            };
            crate::pkg_install::note_relay_reads(&state, &inner.sid, &ranges);
            if s.fallback_starts > fallback_starts {
                fallback_starts = s.fallback_starts;
                crate::log_at!(
                    Warn,
                    "install",
                    "{}: the adapter's lanes to {} dropped: the console fetches over its own network until they are back ({} so far)",
                    inner.tag,
                    inner.lane_addr,
                    s.fallback_starts
                );
            }
            if last_log.elapsed() >= LOG_EVERY {
                last_log = Instant::now();
                crate::log_at!(
                    Info,
                    "install",
                    "{}: USB relay: installer {} of {} MB; lanes {} up, {} MB at {:.1} MB/s; console network {} ({} MB at {:.1} MB/s); \
                     cache {} hits / {} misses, prefetch depth {}; installer waited {} ms, lanes idle {} ms",
                    inner.tag,
                    s.installer_covered / 1_000_000,
                    s.size / 1_000_000,
                    s.lanes_live,
                    s.lane_bytes / 1_000_000,
                    s.lane_mbps,
                    if s.fallback_active { "in use" } else { "idle" },
                    s.fallback_bytes / 1_000_000,
                    s.fallback_mbps,
                    s.hits,
                    s.misses,
                    s.depth,
                    s.installer_wait_ms,
                    s.lane_idle_ms,
                );
            }
            *inner.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(s);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn addr() -> SocketAddr {
        "192.168.1.77:9120".parse().unwrap()
    }

    #[test]
    fn range_ahead_is_on_unless_turned_off() {
        assert_eq!(range_ahead(None), None);
        assert_eq!(range_ahead(Some("1".into())), None);
        assert_eq!(range_ahead(Some("on".into())), None);
        assert_eq!(range_ahead(Some("0".into())), Some(false));
        assert_eq!(range_ahead(Some(" Off ".into())), Some(false));
        assert_eq!(range_ahead(Some("false".into())), Some(false));
    }

    #[test]
    fn relay_tuning_is_a_positive_number_or_the_helpers_default() {
        assert_eq!(tuning(None), None);
        assert_eq!(tuning(Some("48".into())), Some(48));
        assert_eq!(tuning(Some(" 32 ".into())), Some(32));
        assert_eq!(tuning(Some("0".into())), None);
        assert_eq!(tuning(Some("-4".into())), None);
        assert_eq!(tuning(Some("lots".into())), None);
    }

    fn inputs(setting: bool, env: Option<&str>, request: Option<bool>, up: bool) -> RouteInputs {
        RouteInputs {
            setting,
            env: env.map(str::to_string),
            request,
            adapter: if up {
                Ok(addr())
            } else {
                Err("this computer could not connect to the adapter's address".into())
            },
        }
    }

    #[test]
    fn the_relay_is_used_only_while_the_adapter_carries_transfers_and_nothing_turned_it_off() {
        let lane: SocketAddr = "192.168.1.77:9186".parse().unwrap();
        assert_eq!(
            choose(&inputs(true, None, None, true)),
            RouteChoice::Relay(lane)
        );
        // the adapter is not in use: today's path, with the router's reason
        assert_eq!(
            choose(&inputs(true, None, None, false)),
            RouteChoice::Direct("this computer could not connect to the adapter's address".into())
        );
        // the setting
        assert!(matches!(
            choose(&inputs(false, None, None, true)),
            RouteChoice::Direct(w) if w.contains("is off")
        ));
        // a request may ask for it although the setting is off, or turn it off
        assert_eq!(
            choose(&inputs(false, None, Some(true), true)),
            RouteChoice::Relay(lane)
        );
        assert!(matches!(
            choose(&inputs(true, None, Some(false), true)),
            RouteChoice::Direct(_)
        ));
        // the kill switch wins over everything
        for off in ["0", "off", "FALSE", " no "] {
            assert!(
                matches!(choose(&inputs(true, Some(off), Some(true), true)), RouteChoice::Direct(w) if w.contains(ENV_KILL)),
                "{off}"
            );
        }
        assert_eq!(
            choose(&inputs(true, Some("1"), None, true)),
            RouteChoice::Relay(lane)
        );
    }

    #[test]
    fn a_sony_refusal_of_the_relay_link_retries_with_the_engines_own_link() {
        let sony = |code| Ok(ic::InstallReply::Sony { code, hint: None });
        assert_eq!(retry_direct(&sony(0x80B2_116F)), Some(0x80B2_116F));
        assert_eq!(retry_direct(&sony(0x8043_1064)), Some(0x8043_1064));
        assert_eq!(retry_direct(&sony(0)), None);
        // A full install drive or a stopped install is not the link's fault: reported, not retried.
        for code in SPACE_CODES {
            assert_eq!(retry_direct(&sony(code)), None, "{code:08X}");
        }
        assert_eq!(retry_direct(&Err("rpc lost".into())), None);
        assert_eq!(
            retry_direct(&Ok(ic::InstallReply::Busy { job: "j".into() })),
            None
        );
    }

    #[test]
    fn the_installer_gets_the_engine_links_own_name() {
        assert_eq!(
            name_of("http://10.0.0.2:41237/pkg-host/abc/UP0000-TEST00000_00-0000000000000000.pkg")
                .as_deref(),
            Some("UP0000-TEST00000_00-0000000000000000.pkg")
        );
        assert_eq!(name_of("http://10.0.0.2:4/pkg-host/link/0011.pkg"), None);
        assert_eq!(name_of("http://10.0.0.2:4/pkg-host/s/a b.pkg"), None);
        let long = format!("http://10.0.0.2:4/pkg-host/s/{}.pkg", "x".repeat(90));
        assert_eq!(name_of(&long), None);
        // the longest name still makes a link the installer takes
        let name = "x".repeat(86);
        let link = format!("http://127.0.0.1:9187/r/0011223344556677/{name}");
        assert!(link.len() <= sr::URL_LIMIT, "{}", link.len());
    }

    fn pat(i: u64) -> u8 {
        (i.wrapping_mul(2_654_435_761) >> 11) as u8 ^ (i >> 20) as u8
    }

    fn pattern_readers(size: u64) -> ReaderFactory {
        Arc::new(move || {
            Box::new(move |a: u64, b: u64| {
                if b >= size {
                    return Err(std::io::Error::other("past the end"));
                }
                Ok((a..=b).map(pat).collect())
            })
        })
    }

    /// A stand-in for the helper's side of a lane: takes the hello, asks for `asks`, checks every
    /// byte, then hangs up.
    fn helper_side(l: &TcpListener, token: [u8; 16], asks: &[(u64, u32)]) -> Vec<(u32, u32)> {
        let (mut s, _) = l.accept().unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut h = [0u8; sr::HDR];
        s.read_exact(&mut h).unwrap();
        let ok = &h[..4] == b"SRL1" && h[8..24] == token;
        s.write_all(if ok {
            b"SRLA\0\0\0\0"
        } else {
            b"SRLA\x01\0\0\0"
        })
        .unwrap();
        if !ok {
            return Vec::new();
        }
        let mut out = Vec::new();
        for (i, &(off, len)) in asks.iter().enumerate() {
            let mut q = [0u8; sr::HDR];
            q[..4].copy_from_slice(b"SRQ1");
            q[4..8].copy_from_slice(&(i as u32).to_le_bytes());
            q[8..16].copy_from_slice(&off.to_le_bytes());
            q[16..20].copy_from_slice(&len.to_le_bytes());
            s.write_all(&q).unwrap();
            s.read_exact(&mut h).unwrap();
            assert_eq!(&h[..4], b"SRP1");
            assert_eq!(u64::from_le_bytes(h[8..16].try_into().unwrap()), off);
            let n = u32::from_le_bytes(h[16..20].try_into().unwrap());
            let status = u32::from_le_bytes(h[20..24].try_into().unwrap());
            let mut body = vec![0u8; n as usize];
            s.read_exact(&mut body).unwrap();
            for (k, b) in body.iter().enumerate() {
                assert_eq!(*b, pat(off + k as u64), "byte {}", off + k as u64);
            }
            out.push((n, status));
        }
        out
    }

    #[test]
    fn a_lane_serves_chunks_dials_again_after_a_drop_and_stops() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let at = l.local_addr().unwrap();
        let token = [5u8; 16];
        let size = 3 * sr::CHUNK as u64 + 10;
        let sent = Arc::new(AtomicU64::new(0));
        let on: OnChunk = {
            let sent = sent.clone();
            Arc::new(move |n| {
                sent.fetch_add(n, Ordering::Relaxed);
            })
        };
        let lanes = Lanes::spawn(at, token, 1, size, pattern_readers(size), on);
        // first connection: two chunks, the short tail, one past the end; then it drops
        let got = helper_side(
            &l,
            token,
            &[
                (0, sr::CHUNK),
                (sr::CHUNK as u64, sr::CHUNK),
                (3 * sr::CHUNK as u64, sr::CHUNK),
                (size, sr::CHUNK),
            ],
        );
        assert_eq!(
            got,
            vec![(sr::CHUNK, 0), (sr::CHUNK, 0), (10, 0), (0, 1)],
            "a request past the end is answered with an error, not bytes"
        );
        // the lane dials again by itself
        let again = helper_side(&l, token, &[(2 * sr::CHUNK as u64, sr::CHUNK)]);
        assert_eq!(again, vec![(sr::CHUNK, 0)]);
        assert_eq!(
            sent.load(Ordering::Relaxed),
            3 * sr::CHUNK as u64 + 10,
            "every chunk sent is counted"
        );
        assert!(lanes.stats.drops.load(Ordering::Relaxed) >= 1);
        assert_eq!(lanes.stats.connects.load(Ordering::Relaxed), 2);
        lanes.stop();
        assert_eq!(lanes.connected(), 0);
    }

    #[test]
    fn a_lane_the_helper_refuses_is_counted_and_tried_again() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let at = l.local_addr().unwrap();
        let lanes = Lanes::spawn(
            at,
            [1u8; 16],
            1,
            100,
            pattern_readers(100),
            Arc::new(|_| {}),
        );
        assert!(helper_side(&l, [2u8; 16], &[]).is_empty(), "wrong token");
        let ok = helper_side(&l, [1u8; 16], &[(0, 100)]);
        assert_eq!(ok, vec![(100, 0)]);
        assert!(lanes.stats.refused.load(Ordering::Relaxed) >= 1);
        lanes.stop();
    }

    /// The engine's lanes against the helper's real relay (C), built on this computer:
    ///   cc -pthread -Ipayload/include -o /tmp/relay-driver payload/tests/stream_relay_driver.c \
    ///      payload/src/stream_relay.c payload/installer/http_range.c payload/smb/smbd_json.c
    ///   PS5U_RELAY_DRIVER=/tmp/relay-driver cargo nextest run -p ps5upload-engine \
    ///      --run-ignored only the_helpers_relay --no-capture
    /// As a loopback benchmark: PS5U_RELAY_SIZE_MB=1024 PS5U_RELAY_REQ_KIB=256 (the driver's knobs),
    /// PS5U_RELAY_LANES=n and PS5U_RELAY_DELAY_US=n (a pause per chunk, standing in for the link).
    #[test]
    #[ignore = "needs the helper's relay built as a host program (PS5U_RELAY_DRIVER)"]
    fn the_helpers_relay_reads_the_whole_package_through_these_lanes() {
        use std::io::BufRead;
        let driver = std::env::var("PS5U_RELAY_DRIVER").expect("PS5U_RELAY_DRIVER");
        let mut child = std::process::Command::new(driver)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let w: Vec<&str> = line.split_whitespace().collect();
        assert_eq!((w[0], w[2], w[4]), ("LANE", "TOKEN", "SIZE"), "{line}");
        let port: u16 = w[1].parse().unwrap();
        let mut token = [0u8; 16];
        for (i, t) in token.iter_mut().enumerate() {
            *t = u8::from_str_radix(&w[3][2 * i..2 * i + 2], 16).unwrap();
        }
        let size: u64 = w[5].parse().unwrap();
        // Benchmark knobs (the driver has its own, in its header): the lanes, and a pause per
        // chunk standing in for the USB link's time per request.
        let env = |k: &str| std::env::var(k).ok().and_then(|v| v.parse::<u64>().ok());
        let count = env("PS5U_RELAY_LANES").map_or(LANES, |n| n as usize);
        let delay = Duration::from_micros(env("PS5U_RELAY_DELAY_US").unwrap_or(0));
        let inner = pattern_readers(size);
        let readers: ReaderFactory = Arc::new(move || {
            let mut r = inner();
            Box::new(move |a: u64, b: u64| {
                if !delay.is_zero() {
                    std::thread::sleep(delay);
                }
                r(a, b)
            })
        });
        let lanes = Lanes::spawn(
            SocketAddr::from(([127, 0, 0, 1], port)),
            token,
            count,
            size,
            readers,
            Arc::new(|_| {}),
        );
        let status = child.wait().unwrap();
        lanes.stop();
        assert!(status.success(), "the driver read the package: {status}");
        assert!(lanes.stats.bytes.load(Ordering::Relaxed) >= size);
        assert!(lanes.stats.connects.load(Ordering::Relaxed) >= 1);
    }

    #[test]
    fn stop_ends_a_lane_that_cannot_connect() {
        // a port nothing listens on
        let at = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap()
        };
        let lanes = Lanes::spawn(at, [0u8; 16], 2, 10, pattern_readers(10), Arc::new(|_| {}));
        std::thread::sleep(Duration::from_millis(300));
        let t = Instant::now();
        lanes.stop();
        assert!(t.elapsed() < Duration::from_secs(3));
        assert_eq!(lanes.stats.connects.load(Ordering::Relaxed), 0);
    }
}
