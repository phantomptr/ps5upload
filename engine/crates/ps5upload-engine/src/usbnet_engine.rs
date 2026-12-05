//! The console's USB Ethernet adapter (EXPERIMENTAL), the engine's side: which consoles have
//! one serving, whether this computer reaches it, and whether transfers use it.
//!
//! * The helper drives the adapter and serves its AVA1 port (9120) on the adapter's own address
//!   (`ps5upload_core::usbnet`). The engine learns that address from the helper: node.status's
//!   `usbnet` brief where the helper sends one, and the `usbnet` method's status (the usbnet
//!   GET route, and a read of its own after a status check, every [`ASK_SERVING`] while the
//!   adapter serves and every [`ASK_IDLE`] while it does not; an older helper is asked again
//!   after [`ASK_OLD`]).
//! * A quick TCP connect to that address ([`PROBE_TIMEOUT`]) when it is new or changed, and on
//!   the prober's cadence ([`PROBE_EVERY`]) while the adapter serves, says whether this
//!   computer reaches it. A computer on another network, or on a network the adapter's cable
//!   does not reach, never uses it.
//! * [`decide`]: the router dials the helper's AVA1 port at the adapter while its probe passes
//!   and the console is reached at home (the tailnet's decision is the LAN): never in place of
//!   a tailnet route. Remote Play and every other port keep the console's own address, and
//!   Minion's 9180 on the adapter is for a browser, never dialled by the engine.
//! * A handshake through the adapter that fails, or a session through it that ends under its
//!   users, lets it go at once (the next attempt dials the console's own address) and holds it
//!   back for a while ([`hold_for`], doubling to [`HOLD_MAX`]); a handshake through it that
//!   works ends the hold. Failures count "in a row" while each comes within [`FAIL_RUN_GAP`] of
//!   the one before's hold ending: a handshake that works and a session that then dies at once
//!   is the same broken path (large packets lost on the way), so the hold keeps growing rather
//!   than starting again at 10 s each time. Nothing about it is ever an error the user sees: the fallback is silent.
//! * When the choice changes, the AVA1 pool drops the console's cached session once nothing but
//!   reads uses it (`Pool::forget_idle_if_moved`, every prober tick and at each transfer's
//!   start), so the next handshake takes the new path; a read in flight (the console journal's
//!   long-poll) is sent again on the new session, and a running transfer keeps the session it
//!   has (#986). One log line and one `usbnet` event per change.
//! * All of it is in memory: `GET /api/ps5/usbnet` adds `route` to the helper's answer.
//! * Large packets (experimental, off unless the user turns them on): nothing here depends on
//!   them. What the helper says of the adapter's packets (its MTU, whether large packets are in
//!   use and why not, its counters) is kept for a bug report ([`Table::diag`]), with where the
//!   adapter's last busy stretch spent its time (`perf`, #986); while the brief says the adapter
//!   serves, the engine reads the full status itself every [`PACKETS_EVERY`], so the report's
//!   figures are recent.

use std::collections::HashMap;
use std::net::{SocketAddr, TcpStream};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use ps5upload_core::route::UsbLink;
use ps5upload_core::usbnet::{self as un, Brief, Seen};
use serde_json::{json, Value};

/// The one port the engine sends through the adapter: the helper's AVA1 port.
pub const ROUTED_PORT: u16 = 9120;
pub const PROBE_EVERY: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_millis(600);
/// How long an adapter that failed is held back the first time, and at most.
const HOLD_FIRST: Duration = Duration::from_secs(10);
pub const HOLD_MAX: Duration = Duration::from_secs(5 * 60);
/// A failure this long after the previous one's hold ended starts a new run (1 in a row).
const FAIL_RUN_GAP: Duration = Duration::from_secs(3 * 60);
/// How often the engine reads the helper's `usbnet` status itself, after a status check.
pub const ASK_SERVING: Duration = Duration::from_secs(15);
pub const ASK_IDLE: Duration = Duration::from_secs(60);
pub const ASK_OLD: Duration = Duration::from_secs(10 * 60);
/// How often the engine reads the adapter's packet counters and stage timings while it serves.
pub const PACKETS_EVERY: Duration = Duration::from_secs(60);

/// What the router knows about one console's adapter at a moment: the pure input of
/// [`decide`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Inputs {
    /// The console is reached at home (the tailnet's decision is the LAN).
    pub home: bool,
    /// The adapter's AVA1 address while it serves.
    pub addr: Option<SocketAddr>,
    /// This computer's last probe of it (None: not probed yet).
    pub reachable: Option<bool>,
    /// Held back after a failure.
    pub held: bool,
}

/// The rule: the adapter while it serves, this computer reaches it, the console is at home and
/// no failure holds it back; the console's own address otherwise.
pub fn decide(i: Inputs) -> Option<SocketAddr> {
    if i.home && i.reachable == Some(true) && !i.held {
        i.addr
    } else {
        None
    }
}

/// Why [`decide`] keeps the console's own address, in words for the log (None: the adapter is
/// chosen). The first reason that holds, in the order `decide` checks them (#986: a report has to
/// say why an upload went over the console's own port).
/// `fails`: the failures in a row behind a hold (each doubles it, [`hold_for`]).
pub fn why_not(i: Inputs, hold_left: Option<Duration>, fails: u32) -> Option<String> {
    if decide(i).is_some() {
        return None;
    }
    Some(if !i.home {
        "the console is reached away from home (the tailnet's route stands)".into()
    } else if i.addr.is_none() {
        "the adapter has no address yet (not serving)".into()
    } else if i.held {
        let after = if fails > 1 {
            format!("{fails} connections through it in a row failed or ended")
        } else {
            "a connection through it failed".into()
        };
        match hold_left {
            Some(d) => format!("held back {} s more after {after}", d.as_secs().max(1)),
            None => format!("held back after {after}"),
        }
    } else if i.reachable.is_none() {
        "this computer has not tried the adapter's address yet".into()
    } else {
        "this computer could not connect to the adapter's address".into()
    })
}

/// Where to dial `port` given the decision: only the helper's AVA1 port over TCP is routed.
pub fn dial_for(port: u16, udp: bool, preferred: Option<SocketAddr>) -> Option<SocketAddr> {
    if udp || port != ROUTED_PORT {
        return None;
    }
    preferred
}

/// How long an adapter is held back after `fails` failures in a row (1 or more).
pub fn hold_for(fails: u32) -> Duration {
    let doublings = fails.saturating_sub(1).min(16);
    HOLD_FIRST.saturating_mul(1 << doublings).min(HOLD_MAX)
}

#[derive(Clone, Debug, Default)]
struct State {
    /// The adapter while it serves.
    brief: Option<Brief>,
    /// It served at least once (this run): the console has two links, so jobs say which.
    seen: bool,
    reachable: Option<bool>,
    checked: Option<Instant>,
    fails: u32,
    held_until: Option<Instant>,
    /// When the last failure's hold ended (or would have).
    last_fail_end: Option<Instant>,
    /// The choice last told (log line, event, pool).
    preferred: bool,
    /// The engine's own `usbnet` read: when, and when the next is due.
    asked: Option<Instant>,
    ask_every: Duration,
    /// node.status carries the brief: no read of its own is needed.
    in_status: bool,
    /// What the helper last said of the adapter's packets, and when its full status (with the
    /// setting and the counters) was last read or asked for.
    packets: Option<un::Packets>,
    packets_at: Option<Instant>,
    packets_asked: Option<Instant>,
}

impl State {
    fn addr(&self) -> Option<SocketAddr> {
        self.brief
            .as_ref()
            .map(|b| SocketAddr::from((b.ip, b.port)))
    }

    fn held(&self, now: Instant) -> bool {
        self.held_until.is_some_and(|t| now < t)
    }

    fn inputs(&self, home: bool, now: Instant) -> Inputs {
        Inputs {
            home,
            addr: self.addr(),
            reachable: self.reachable,
            held: self.held(now),
        }
    }
}

/// Every console's adapter, keyed by the console's bare host (`events::console_host`).
#[derive(Default)]
pub struct Table {
    m: Mutex<HashMap<String, State>>,
}

fn host_key(console: &str) -> String {
    ps5upload_core::events::console_host(console)
}

impl Table {
    /// Every console's adapter for a bug report (`/api/diag/features`): states and the chip, never
    /// a console's or the adapter's address.
    pub fn diag(&self) -> Value {
        let now = Instant::now();
        let m = self.m.lock().unwrap_or_else(|p| p.into_inner());
        let consoles: Vec<Value> = m
            .values()
            .map(|st| {
                let p = st.packets.as_ref();
                let count = |i: usize| p.and_then(|p| p.counts).map(|c| c[i]);
                json!({
                    "serving": st.brief.is_some(),
                    "chip": st.brief.as_ref().map(|b| b.chip.clone()),
                    "mbps": st.brief.as_ref().map(|b| b.mbps),
                    "seen": st.seen,
                    "reachable": st.reachable,
                    "fails": st.fails,
                    "held": st.held(now),
                    "preferred": st.preferred,
                    // Large packets (experimental): null where the helper did not say.
                    "mtu": p.map(|p| p.mtu),
                    "large_packets": p.and_then(|p| p.wanted),
                    "large_active": p.map(|p| p.active),
                    "large_error": p.map(|p| p.error.clone()),
                    "rx_too_large": count(0),
                    "rx_checksum_chip": count(1),
                    "rx_checksum_software": count(2),
                    "packets_age_s": st.packets_at.map(|t| now.saturating_duration_since(t).as_secs()),
                    // Where the adapter's last busy stretch spent its time (#986): null before one.
                    "perf": p.and_then(|p| p.perf.clone()),
                    // The receive path (#986): the tuning setting and what the adapter runs.
                    "receive": p.and_then(|p| p.receive.clone()),
                    "small_frames": p.map(un::small_frames),
                })
            })
            .collect();
        json!({ "consoles": consoles })
    }

    fn with<R>(&self, host: &str, f: impl FnOnce(&mut State) -> R) -> R {
        let mut m = self.m.lock().unwrap_or_else(|p| p.into_inner());
        f(m.entry(host_key(host)).or_default())
    }

    fn get<R>(&self, host: &str, f: impl FnOnce(&State) -> R) -> Option<R> {
        let m = self.m.lock().unwrap_or_else(|p| p.into_inner());
        m.get(&host_key(host)).map(f)
    }

    /// What a status said. Returns the adapter's address when it is new or moved (to probe
    /// now); `Seen::Absent` changes nothing.
    pub fn learn(&self, host: &str, seen: &Seen) -> Option<SocketAddr> {
        let brief = match seen {
            Seen::Absent => return None,
            Seen::NotServing => None,
            Seen::Serving(b) => Some(b.clone()),
        };
        self.with(host, |s| {
            let before = s.addr();
            s.seen |= brief.is_some();
            s.brief = brief;
            let now = s.addr();
            if now != before {
                crate::log_at!(
                    Info,
                    "usbnet",
                    "usbnet: {host}: adapter address {} (was {})",
                    now.map_or("none".into(), |a| a.to_string()),
                    before.map_or("none".into(), |a| a.to_string())
                );
                // A new address says nothing of the old one's probe or failures.
                s.reachable = None;
                s.checked = None;
                s.fails = 0;
                s.held_until = None;
                s.last_fail_end = None;
            }
            now.filter(|_| now != before)
        })
    }

    /// A probe of `addr` answered or not (ignored when the adapter moved meanwhile).
    pub fn probed(&self, host: &str, addr: SocketAddr, ok: bool) {
        self.with(host, |s| {
            if s.addr() == Some(addr) {
                if s.reachable != Some(ok) {
                    crate::log_at!(
                        Info,
                        "usbnet",
                        "usbnet: {host}: this computer {} the adapter at {addr}",
                        if ok { "reaches" } else { "cannot connect to" }
                    );
                }
                s.reachable = Some(ok);
                s.checked = Some(Instant::now());
            }
        });
    }

    /// A connection through `to` worked or failed (`Router::dialed`): only the adapter's own
    /// address counts. A failure lets it go now and holds it back for [`hold_for`].
    pub fn dialed(&self, host: &str, to: SocketAddr, ok: bool, now: Instant) {
        self.with(host, |s| {
            if s.addr() != Some(to) {
                return;
            }
            if ok {
                // A handshake proves little: a path that drops large packets connects and then
                // stalls (Discord report: every session through the adapter died within a minute
                // or two, each held back 10 s only). The run of failures is kept.
                s.held_until = None;
            } else {
                let new_run = s
                    .last_fail_end
                    .is_none_or(|end| now.saturating_duration_since(end) > FAIL_RUN_GAP);
                if new_run {
                    s.fails = 0;
                }
                s.fails = s.fails.saturating_add(1);
                s.reachable = Some(false);
                s.checked = Some(now);
                s.held_until = Some(now + hold_for(s.fails));
                s.last_fail_end = s.held_until;
                crate::log_at!(
                    Info,
                    "usbnet",
                    "usbnet: {host}: a connection through the adapter at {to} failed or ended \
                     ({} in a row): held back {} s",
                    s.fails,
                    hold_for(s.fails).as_secs()
                );
            }
        });
    }

    /// Where the router dials the console's AVA1 port now (None: its own address).
    pub fn pick(&self, host: &str, home: bool, now: Instant) -> Option<SocketAddr> {
        self.get(host, |s| decide(s.inputs(home, now))).flatten()
    }

    /// The adapter's AVA1 address while the router would send through it now, or why not (in
    /// words for the log). Stream & Install's relay asks this (`install::relay`).
    pub fn choice(&self, host: &str, home: bool, now: Instant) -> Result<SocketAddr, String> {
        let s = self.get(host, Clone::clone).unwrap_or_default();
        if !s.seen && s.brief.is_none() {
            return Err("no USB adapter has served on this console".into());
        }
        let i = s.inputs(home, now);
        decide(i).ok_or_else(|| {
            why_not(
                i,
                s.held_until.map(|t| t.saturating_duration_since(now)),
                s.fails,
            )
            .unwrap_or_default()
        })
    }

    pub fn usb(&self, host: &str) -> Option<UsbLink> {
        self.get(host, |s| {
            s.seen.then(|| UsbLink {
                addr: s.addr(),
                mbps: s.brief.as_ref().map_or(0, |b| b.mbps),
                chip: s.brief.as_ref().map_or(String::new(), |b| b.chip.clone()),
            })
        })
        .flatten()
    }

    /// The consoles whose adapter serves: (host, its address).
    fn serving(&self) -> Vec<(String, SocketAddr)> {
        let m = self.m.lock().unwrap_or_else(|p| p.into_inner());
        m.iter()
            .filter_map(|(h, s)| s.addr().map(|a| (h.clone(), a)))
            .collect()
    }

    /// The consoles that ever had one (the pool may hold a session through it).
    fn seen(&self) -> Vec<String> {
        let m = self.m.lock().unwrap_or_else(|p| p.into_inner());
        m.iter()
            .filter(|(_, s)| s.seen)
            .map(|(h, _)| h.clone())
            .collect()
    }

    /// Records the choice now; `Some((new, why not))` when it changed, with the reason the
    /// adapter is not used when it is not.
    fn settle(&self, host: &str, home: bool, now: Instant) -> Option<(bool, Option<String>)> {
        self.with(host, |s| {
            let i = s.inputs(home, now);
            let p = decide(i).is_some();
            (p != s.preferred).then(|| {
                s.preferred = p;
                let left = s.held_until.map(|t| t.saturating_duration_since(now));
                (p, why_not(i, left, s.fails))
            })
        })
    }

    /// The engine's own `usbnet` read is due (and is marked as started).
    fn ask_due(&self, host: &str, now: Instant) -> bool {
        self.with(host, |s| {
            let due = !s.in_status && s.asked.is_none_or(|t| now >= t + s.ask_every);
            if due {
                s.asked = Some(now);
                s.ask_every = ASK_IDLE;
            }
            due
        })
    }

    fn asked(&self, host: &str, every: Duration) {
        self.with(host, |s| s.ask_every = every);
    }

    /// The `usbnet` method's own word on the adapter's packets (the setting and the counters).
    fn packets_read(&self, host: &str, p: Option<un::Packets>, now: Instant) {
        self.with(host, |s| {
            // The PC sent small frames over a large-packet lane (#986): said once per change, so
            // the log of a slow upload names the likely cause (its Jumbo Packet setting).
            let small = p.as_ref().is_some_and(un::small_frames);
            if small != s.packets.as_ref().is_some_and(un::small_frames) && small {
                crate::log_at!(
                    Warn,
                    "usbnet",
                    "usbnet: {host}: this PC sends small frames over the adapter although large packets are on (frames of {} bytes on average): set Jumbo Packet on the PC's network adapter",
                    p.as_ref()
                        .and_then(|p| p.perf.as_ref())
                        .and_then(|v| v.get("frame_avg"))
                        .and_then(Value::as_f64)
                        .map_or(0, |f| f.round() as u64)
                );
            }
            s.packets = p;
            s.packets_at = Some(now);
        });
    }

    /// node.status's brief: the MTU and whether large packets are in use. The setting, the reason
    /// and the counters of the last full read stay. Returns whether a full read is due: while the
    /// adapter serves (the brief is there), every [`PACKETS_EVERY`] (and is then marked as
    /// started), so the report has the counters and where the last busy stretch's time went.
    fn packets_brief(&self, host: &str, brief: Option<un::Packets>, now: Instant) -> bool {
        self.with(host, |s| {
            let Some(b) = brief else {
                return false;
            };
            match s.packets.as_mut() {
                Some(p) => {
                    p.mtu = b.mtu;
                    p.active = b.active;
                }
                None => s.packets = Some(b),
            }
            let last = s.packets_at.max(s.packets_asked);
            let due = last.is_none_or(|t| now >= t + PACKETS_EVERY);
            if due {
                s.packets_asked = Some(now);
            }
            due
        })
    }

    /// The engine's view for the usbnet route: `{reachable, preferred, checked_ms_ago}`.
    pub fn route_json(&self, host: &str, home: bool, now: Instant) -> Value {
        let s = self.get(host, Clone::clone).unwrap_or_default();
        json!({
            "reachable": s.reachable == Some(true),
            "preferred": decide(s.inputs(home, now)).is_some(),
            "checked_ms_ago": s.checked.map(|t| now.saturating_duration_since(t).as_millis() as u64),
        })
    }
}

pub fn table() -> &'static Table {
    static T: OnceLock<Table> = OnceLock::new();
    T.get_or_init(Table::default)
}

fn home(host: &str) -> bool {
    crate::tailnet_engine::engine().decision(&host_key(host))
        == crate::tailnet_engine::Decision::Lan
}

/// The router's question (`TailnetEngine::dial` while the console is at home).
pub fn dial(host: &str, port: u16, udp: bool) -> Option<SocketAddr> {
    dial_for(port, udp, table().pick(host, true, Instant::now()))
}

/// Stream & Install's question (`install::relay`): the adapter's address while transfers to `host`
/// go through it now, or why they do not.
pub fn adapter_now(host: &str) -> Result<SocketAddr, String> {
    table().choice(host, home(host), Instant::now())
}

fn probe(addr: SocketAddr) -> bool {
    TcpStream::connect_timeout(&addr, PROBE_TIMEOUT).is_ok()
}

/// The engine's runtime, for the pool calls the prober's threads make (its sessions' tasks run
/// there).
static RUNTIME: OnceLock<tokio::runtime::Handle> = OnceLock::new();

fn block_on<F: std::future::Future>(f: F) -> F::Output {
    match RUNTIME.get() {
        Some(h) => h.block_on(f),
        None => ps5upload_ava1::block_on(f),
    }
}

/// At engine start, on its runtime (after the router is installed, which
/// `tailnet_engine::boot` does whether Tailscale is on or not): the prober.
pub fn boot() {
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        let _ = RUNTIME.set(h);
    }
    let _ = std::thread::Builder::new()
        .name("usbnet-prober".into())
        .spawn(|| loop {
            probe_all();
            std::thread::sleep(PROBE_EVERY);
        });
}

fn probe_all() {
    let t = table();
    for (host, addr) in t.serving() {
        t.probed(&host, addr, probe(addr));
    }
    for host in t.seen() {
        settle(&host);
    }
}

/// The choice for `host` now: one log line and one event when it changed, and the pool's
/// cached session dropped when it was made on the other path and nothing uses it (tried again
/// every tick until it can be).
fn settle(host: &str) {
    let t = table();
    if let Some((on, why)) = t.settle(host, home(host), Instant::now()) {
        let u = t.usb(host);
        let (addr, chip, mbps) = u
            .as_ref()
            .map(|u| (u.addr, u.chip.clone(), u.mbps))
            .unwrap_or_default();
        if on {
            crate::log_at!(
                Info,
                "usbnet",
                "usbnet: {host}: transfers go through its USB adapter at {} ({chip}, {mbps} Mb/s)",
                addr.map(|a| a.to_string()).unwrap_or_default()
            );
        } else {
            crate::log_at!(
                Info,
                "usbnet",
                "usbnet: {host}: transfers use its own address: {}",
                why.unwrap_or_default()
            );
        }
        crate::event_bus::bus().publish_json(
            "usbnet",
            &json!({ "host": host, "link": if on { "usb" } else { "console" }, "mbps": if on { mbps } else { 0 } }),
        );
    }
    let host = host.to_string();
    block_on(async move {
        ps5upload_ava1::pool::pool()
            .forget_idle_if_moved(&host)
            .await
    });
}

/// Something new about `host`'s adapter: probe a new address at once (off the caller's
/// thread), then settle the choice.
fn learned(host: &str, seen: &Seen) {
    let t = table();
    let before = t.get(host, State::addr).flatten();
    let fresh = t.learn(host, seen);
    if t.get(host, State::addr).flatten() == before {
        // Nothing moved: the prober's next tick keeps it fresh.
        return;
    }
    let host = host_key(host);
    let _ = std::thread::Builder::new()
        .name("usbnet-probe".into())
        .spawn(move || {
            if let Some(addr) = fresh {
                table().probed(&host, addr, probe(addr));
            }
            settle(&host);
        });
}

/// The helper's `usbnet` answer for `host` (the route's, or the engine's own read).
pub fn note_answer(host: &str, answer: &Value) {
    let seen = un::from_status(answer);
    let every = if matches!(seen, Seen::Serving(_)) {
        ASK_SERVING
    } else {
        ASK_IDLE
    };
    table().asked(host, every);
    table().packets_read(host, un::packets_from_status(answer), Instant::now());
    learned(host, &seen);
}

/// The engine's own read of the helper's `usbnet` status, in the background.
fn ask(console: &str) {
    let console = console.to_string();
    let _ = std::thread::Builder::new()
        .name("usbnet-ask".into())
        .spawn(move || match un::console(&console, &un::Op::Status) {
            Ok(Some(v)) => note_answer(&console, &v),
            // An older helper: ask again much later (it may be replaced by then).
            Ok(None) => table().asked(&console, ASK_OLD),
            Err(e) => crate::log_at!(
                Debug,
                "usbnet",
                "usbnet: {console}: status read failed ({e:#})"
            ),
        });
}

/// After a status check that answered (`lib.rs::ps5_status`): node.status's brief where the
/// helper sends one; else the engine's own `usbnet` read when one is due (in the background).
pub fn after_status(console: &str, status: &Value) {
    let seen = un::from_node_status(status);
    if seen != Seen::Absent {
        table().with(console, |s| s.in_status = true);
        learned(console, &seen);
        // With large packets in use, the counters a bug report carries are read now and then.
        let brief = un::packets_from_node_status(status);
        if table().packets_brief(console, brief, Instant::now()) {
            ask(console);
        }
        return;
    }
    if table().ask_due(console, Instant::now()) {
        ask(console);
    }
}

/// `GET /api/ps5/usbnet`'s `route`.
pub fn route_json(host: &str) -> Value {
    table().route_json(host, home(host), Instant::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "192.0.2.40";

    fn brief(ip: &str) -> Seen {
        Seen::Serving(Brief {
            ip: ip.parse().unwrap(),
            port: 9120,
            mbps: 2500,
            chip: "RTL8156B".into(),
        })
    }

    fn adapter() -> SocketAddr {
        "198.51.100.20:9120".parse().unwrap()
    }

    #[test]
    fn the_log_says_why_the_adapter_was_not_chosen() {
        let base = Inputs {
            home: true,
            addr: Some(adapter()),
            reachable: Some(true),
            held: false,
        };
        assert_eq!(why_not(base, None, 0), None);
        let w = |i: Inputs, left| why_not(i, left, 1).unwrap();
        assert!(w(Inputs { addr: None, ..base }, None).contains("no address yet"));
        assert!(w(
            Inputs {
                reachable: None,
                ..base
            },
            None
        )
        .contains("not tried"));
        assert!(w(
            Inputs {
                reachable: Some(false),
                ..base
            },
            None
        )
        .contains("could not connect"));
        assert_eq!(
            w(Inputs { held: true, ..base }, Some(Duration::from_secs(40))),
            "held back 40 s more after a connection through it failed"
        );
        // #986: a doubled hold names the run behind it.
        assert_eq!(
            why_not(
                Inputs { held: true, ..base },
                Some(Duration::from_secs(80)),
                3
            )
            .unwrap(),
            "held back 80 s more after 3 connections through it in a row failed or ended"
        );
        // Away from home wins over everything else.
        assert!(w(
            Inputs {
                home: false,
                held: true,
                ..base
            },
            None
        )
        .contains("away from home"));
    }

    #[test]
    fn the_adapter_is_used_only_at_home_while_it_answers() {
        let base = Inputs {
            home: true,
            addr: Some(adapter()),
            reachable: Some(true),
            held: false,
        };
        assert_eq!(decide(base), Some(adapter()));
        // Not reached from this computer, or not probed yet.
        for reachable in [Some(false), None] {
            assert_eq!(decide(Inputs { reachable, ..base }), None);
        }
        // Away: the tailnet route stands, never the adapter.
        assert_eq!(
            decide(Inputs {
                home: false,
                ..base
            }),
            None
        );
        // Held back after a failure.
        assert_eq!(decide(Inputs { held: true, ..base }), None);
        // Not serving.
        assert_eq!(decide(Inputs { addr: None, ..base }), None);
    }

    #[test]
    fn only_the_helpers_ava1_port_is_routed() {
        let p = Some(adapter());
        assert_eq!(dial_for(9120, false, p), p);
        // Minion on the adapter is a browser's; Remote Play and UDP keep the console's address.
        assert_eq!(dial_for(9180, false, p), None);
        assert_eq!(dial_for(9295, false, p), None);
        assert_eq!(dial_for(9120, true, p), None);
        assert_eq!(dial_for(9120, false, None), None);
    }

    #[test]
    fn a_failure_falls_back_at_once_and_holds_it_back_for_longer_each_time() {
        let t = Table::default();
        let now = Instant::now();
        assert_eq!(t.learn(AT, &brief("198.51.100.20")), Some(adapter()));
        // Not probed yet: the console's own address.
        assert_eq!(t.pick(AT, true, now), None);
        t.probed(AT, adapter(), true);
        assert_eq!(t.pick(AT, true, now), Some(adapter()));
        assert_eq!(t.pick(AT, false, now), None, "away");
        // A dial elsewhere (the console's own address) says nothing about the adapter.
        t.dialed(AT, "192.0.2.40:9120".parse().unwrap(), false, now);
        assert_eq!(t.pick(AT, true, now), Some(adapter()));
        // A handshake through it failed: the next attempt uses the console's address...
        t.dialed(AT, adapter(), false, now);
        assert_eq!(t.pick(AT, true, now), None);
        // ...even once a probe answers again, until the hold ends.
        t.probed(AT, adapter(), true);
        assert_eq!(t.pick(AT, true, now), None);
        assert_eq!(t.pick(AT, true, now + hold_for(1)), Some(adapter()));
        // A second failure in a row holds it back twice as long; one that works ends the hold.
        t.dialed(AT, adapter(), false, now);
        t.probed(AT, adapter(), true);
        assert_eq!(t.pick(AT, true, now + hold_for(1)), None);
        assert_eq!(t.pick(AT, true, now + hold_for(2)), Some(adapter()));
        t.dialed(AT, adapter(), true, now);
        assert_eq!(t.pick(AT, true, now), Some(adapter()));
        assert_eq!(hold_for(1), HOLD_FIRST);
        assert_eq!(hold_for(2), HOLD_FIRST * 2);
        assert_eq!(hold_for(40), HOLD_MAX);
    }

    #[test]
    fn a_path_that_connects_then_dies_is_held_back_longer_each_time() {
        let t = Table::default();
        let t0 = Instant::now();
        t.learn(AT, &brief("198.51.100.20"));
        t.probed(AT, adapter(), true);
        // Each round: the hold ends, a handshake works, the session dies a minute later.
        let mut now = t0;
        for round in 1..=4u32 {
            t.dialed(AT, adapter(), true, now);
            now += Duration::from_secs(60);
            t.dialed(AT, adapter(), false, now);
            assert_eq!(t.get(AT, |s| s.fails), Some(round), "round {round}");
            t.probed(AT, adapter(), true); // the prober finds it answering again
            assert_eq!(
                t.pick(AT, true, now + hold_for(round) - Duration::from_secs(1)),
                None
            );
            now += hold_for(round);
            assert_eq!(t.pick(AT, true, now), Some(adapter()));
        }
        // A failure long after the last hold ended starts a new run.
        now += FAIL_RUN_GAP + Duration::from_secs(1);
        t.dialed(AT, adapter(), false, now);
        assert_eq!(t.get(AT, |s| s.fails), Some(1));
    }

    #[test]
    fn what_the_helper_says_moves_the_choice() {
        let t = Table::default();
        let now = Instant::now();
        // An older helper says nothing: nothing is known, and jobs show no link.
        assert_eq!(t.learn(AT, &Seen::Absent), None);
        assert_eq!(t.usb(AT), None);
        t.learn(AT, &brief("198.51.100.20"));
        t.probed(AT, adapter(), true);
        assert_eq!(t.pick(AT, true, now), Some(adapter()));
        let u = t.usb(AT).unwrap();
        assert_eq!(
            (u.addr, u.mbps, u.chip.as_str()),
            (Some(adapter()), 2500, "RTL8156B")
        );
        // The same brief again changes nothing (no new probe).
        assert_eq!(t.learn(AT, &brief("198.51.100.20")), None);
        assert_eq!(t.pick(AT, true, now), Some(adapter()));
        // Unplugged: not used, but the console still has two links to tell apart.
        t.learn(AT, &Seen::NotServing);
        assert_eq!(t.pick(AT, true, now), None);
        assert_eq!(t.usb(AT).unwrap().addr, None);
        // A new address is probed afresh; a probe of the old one counts for nothing.
        let moved: SocketAddr = "198.51.100.21:9120".parse().unwrap();
        assert_eq!(t.learn(AT, &brief("198.51.100.21")), Some(moved));
        t.probed(AT, adapter(), true);
        assert_eq!(t.pick(AT, true, now), None);
        t.probed(AT, moved, true);
        assert_eq!(t.pick(AT, true, now), Some(moved));
        // The host is the console's bare host, whatever form the address came in.
        assert_eq!(t.pick("192.0.2.40:9120", true, now), Some(moved));
    }

    #[test]
    fn the_choice_is_told_once_per_change() {
        let t = Table::default();
        let now = Instant::now();
        t.learn(AT, &brief("198.51.100.20"));
        assert_eq!(t.settle(AT, true, now), None, "not probed: unchanged");
        t.probed(AT, adapter(), true);
        assert_eq!(t.settle(AT, true, now), Some((true, None)));
        assert_eq!(t.settle(AT, true, now), None);
        assert_eq!(
            t.settle(AT, false, now),
            Some((
                false,
                Some("the console is reached away from home (the tailnet's route stands)".into())
            ))
        );
        let v = t.route_json(AT, true, now);
        assert_eq!(v["reachable"], true);
        assert_eq!(v["preferred"], true);
        assert!(v["checked_ms_ago"].is_u64());
        let none = t.route_json("192.0.2.41", true, now);
        assert_eq!(none["reachable"], false);
        assert!(none["checked_ms_ago"].is_null());
    }

    #[test]
    fn packet_counters_are_read_every_minute_while_the_adapter_serves() {
        let t = Table::default();
        let now = Instant::now();
        let brief = |mtu: u64, large: bool| {
            un::packets_from_node_status(
                &json!({ "usbnet": { "ip": "198.51.100.20", "mtu": mtu, "large": large } }),
            )
        };
        // An older helper's brief (or none: not serving): never a read of the engine's own.
        assert!(!t.packets_brief(AT, None, now));
        // Serving, large packets off: read too (#986: where an upload's time went is kept with
        // either packet size), one read now, the next a minute later.
        assert!(t.packets_brief(AT, brief(1500, false), now));
        assert_eq!(t.diag()["consoles"][0]["mtu"], 1500);
        assert_eq!(t.diag()["consoles"][0]["large_active"], false);
        assert!(t.diag()["consoles"][0]["rx_too_large"].is_null());
        assert!(t.diag()["consoles"][0]["perf"].is_null());
        assert!(!t.packets_brief(AT, brief(9000, true), now + Duration::from_secs(5)));
        t.packets_read(
            AT,
            un::packets_from_status(&json!({
                "mtu": 9000, "large_packets": true, "large_active": true, "large_error": "",
                "rx_too_large": 1, "rx_csum_chip": 900, "rx_csum_soft": 12,
                "perf": { "secs": 64, "ago_s": 3, "rx_mb_s": 221.4, "rx_lwip_pct": 38.5 },
            })),
            now + Duration::from_secs(6),
        );
        assert_eq!(t.diag()["consoles"][0]["perf"]["rx_mb_s"], 221.4);
        assert_eq!(t.diag()["consoles"][0]["perf"]["secs"], 64);
        assert!(!t.packets_brief(AT, brief(9000, true), now + Duration::from_secs(30)));
        assert!(t.packets_brief(
            AT,
            brief(9000, true),
            now + Duration::from_secs(6) + PACKETS_EVERY
        ));
        let d = t.diag();
        let c = &d["consoles"][0];
        assert_eq!(c["mtu"], 9000);
        assert_eq!(c["large_packets"], true);
        assert_eq!(c["large_active"], true);
        assert_eq!(c["rx_too_large"], 1);
        assert_eq!(c["rx_checksum_chip"], 900);
        assert_eq!(c["rx_checksum_software"], 12);
        // The brief moves the MTU; the counters of the last read stay until the next.
        assert!(!t.packets_brief(AT, brief(1500, false), now + Duration::from_secs(40)));
        let d = t.diag();
        assert_eq!(d["consoles"][0]["mtu"], 1500);
        assert_eq!(d["consoles"][0]["large_active"], false);
        assert_eq!(d["consoles"][0]["rx_checksum_chip"], 900);
    }

    #[test]
    fn the_engine_asks_the_helper_itself_only_when_due() {
        let t = Table::default();
        let now = Instant::now();
        assert!(t.ask_due(AT, now));
        assert!(!t.ask_due(AT, now + Duration::from_secs(1)));
        t.asked(AT, ASK_SERVING);
        assert!(t.ask_due(AT, now + ASK_SERVING));
        t.asked(AT, ASK_OLD);
        assert!(!t.ask_due(AT, now + ASK_SERVING + ASK_IDLE));
        // A helper whose node.status carries the brief is never asked.
        t.with(AT, |s| s.in_status = true);
        assert!(!t.ask_due(AT, now + ASK_OLD * 3));
    }
}
