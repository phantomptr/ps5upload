//! The connection check (`GET /api/join/netcheck`): how well friends on other networks can reach
//! this computer, before a room is opened and again by itself when one opens.
//!
//! **The word.** One of:
//! * `open`: a port is open to the internet (`open_by`: `mapped` the router holds one for the
//!   engine now, `router` the router answers UPnP or NAT-PMP with a public address and will be
//!   asked when a room opens, `direct` this computer has a public address itself, `forwarded` a
//!   packet sent to this engine's own outside address came back in, which is what a port forwarded
//!   by hand looks like on a router that loops such packets back). Anyone can connect.
//! * `moderate`: the router gives this engine one outside address whoever it talks to, so both
//!   sides sending at once (ICE) gets through with most guests.
//! * `strict`: the outside address or port changes with the destination. Only a guest with an
//!   open side gets in.
//! * `unknown`: not enough answers to tell (`tell` says which: `one_server` or `no_answer`).
//!
//! **How it is told.** STUN binding requests go from one IPv4 socket to every STUN server in the
//! settings (two by default). Two servers at different addresses that report the same outside
//! address and port: `moderate`. Any two answers that differ: `strict`. With a single server
//! address the check can tell that UDP works, whether there is a NAT at all, and (two ports of one
//! address answering differently) that the NAT is strict; it cannot tell `moderate` from a NAT
//! that changes its mapping by address, so it says `unknown` with `tell: "one_server"`.
//!
//! **What else it reports**: whether the router answered UPnP or NAT-PMP (asked read-only: the
//! check maps nothing), whether the address the router holds is the internet's or one shared by
//! the provider, whether this computer has a public IPv6 address and a STUN server answered over
//! it, what the computer's own firewall says about this program (Windows: its rules for the
//! engine's program; macOS: the application firewall's state), and the UDP port in use, with
//! whether the port in the settings was taken by another program.
//!
//! **What it never does**: change a firewall rule, map a port, keep a socket open afterwards, or
//! put an address in its answer (the report holds counts and words only).
//!
//! The failure reasons ([`why_failed`]) live here too: both ends work out, from the kinds of
//! candidates each had and each side's word, why a connection could not be made.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::net::UdpSocket;
use tokio::sync::mpsc;

use super::{nat, rtc, stun};

/// How reachable a side is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Tier {
    Open,
    Moderate,
    Strict,
    Unknown,
}

impl Tier {
    /// The one character a room's card and the signalling carry (`o`, `m`, `s`); None: unknown.
    pub(crate) fn letter(self) -> Option<&'static str> {
        match self {
            Tier::Open => Some("o"),
            Tier::Moderate => Some("m"),
            Tier::Strict => Some("s"),
            Tier::Unknown => None,
        }
    }

    /// From that character (anything else: unknown).
    pub(crate) fn from_letter(s: &str) -> Tier {
        match s {
            "o" => Tier::Open,
            "m" => Tier::Moderate,
            "s" => Tier::Strict,
            _ => Tier::Unknown,
        }
    }
}

/// One STUN answer: which server told which socket its outside address.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Answer {
    pub server: SocketAddr,
    pub base: SocketAddr,
    pub mapped: SocketAddr,
}

/// What the word is made from.
#[derive(Clone, Debug, Default)]
pub(crate) struct Facts {
    pub answers: Vec<Answer>,
    /// The router holds a port for the engine now, on an address the internet can reach.
    pub mapped_public: bool,
    /// No room is open, and the router answered UPnP or NAT-PMP with such an address.
    pub router_public: bool,
    /// A packet sent to this engine's own outside address came back in.
    pub looped: bool,
}

/// The word, how the side is open (when it is), and how much the STUN answers could tell
/// (`full`, `one_server`, `no_answer`).
pub(crate) fn classify(f: &Facts) -> (Tier, Option<&'static str>, &'static str) {
    let v4: Vec<&Answer> = f.answers.iter().filter(|a| a.base.is_ipv4()).collect();
    // One socket's answers: the one that heard the most servers.
    let base = v4
        .iter()
        .map(|a| a.base)
        .max_by_key(|b| v4.iter().filter(|a| a.base == *b).count());
    let group: Vec<&Answer> = v4
        .iter()
        .filter(|a| Some(a.base) == base)
        .copied()
        .collect();
    let mut ips: Vec<IpAddr> = group.iter().map(|a| a.server.ip()).collect();
    ips.sort();
    ips.dedup();
    let tell = match (group.len(), ips.len()) {
        (0, _) => "no_answer",
        (_, n) if n >= 2 => "full",
        _ => "one_server",
    };
    let open = if f.mapped_public {
        Some("mapped")
    } else if group.iter().any(|a| a.mapped == a.base) {
        Some("direct")
    } else if f.looped {
        Some("forwarded")
    } else if f.router_public {
        Some("router")
    } else {
        None
    };
    if open.is_some() {
        return (Tier::Open, open, tell);
    }
    let differ = group.iter().any(|a| a.mapped != group[0].mapped);
    let tier = if differ {
        Tier::Strict
    } else if tell == "full" {
        Tier::Moderate
    } else {
        Tier::Unknown
    };
    (tier, None, tell)
}

// ── Why a connection could not be made ──────────────────────────────────────────────────────────

/// How many candidates of each kind a side had. No address is kept: this is what a bug report
/// carries.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Kinds {
    /// This computer's own addresses: on the home network, public IPv4, public IPv6, a tailnet.
    pub lan: u8,
    pub pub4: u8,
    pub v6: u8,
    pub tail: u8,
    /// Outside addresses a STUN server saw, by family.
    pub stun4: u8,
    pub stun6: u8,
    /// The router's mapped port (only the side that made it knows it from a STUN one).
    pub router: u8,
    /// Addresses hidden behind a name (a browser's `.local`), and anything else.
    pub hidden: u8,
    pub other: u8,
}

impl Kinds {
    /// Counts one candidate (`router`: this side's own mapped port).
    pub(crate) fn note(&mut self, c: &str0m::Candidate, router: bool) {
        use str0m::CandidateKind as K;
        let ip = c.addr().ip();
        let bump = |n: &mut u8| *n = n.saturating_add(1);
        match c.kind() {
            _ if router => bump(&mut self.router),
            K::Host => match rtc::reach_rank(ip) {
                1 => bump(&mut self.tail),
                0 => bump(&mut self.lan),
                _ if ip.is_ipv6() => bump(&mut self.v6),
                _ => bump(&mut self.pub4),
            },
            K::ServerReflexive | K::PeerReflexive if ip.is_ipv6() => bump(&mut self.stun6),
            K::ServerReflexive | K::PeerReflexive => bump(&mut self.stun4),
            _ => bump(&mut self.other),
        }
    }

    /// Counts a candidate line as a page or an SDP gives it (`candidate:…` or `a=candidate:…`).
    pub(crate) fn note_line(&mut self, line: &str) {
        let l = line.trim();
        let l = l.strip_prefix("a=").unwrap_or(l);
        if !l.starts_with("candidate:") {
            return;
        }
        if l.contains(".local ") {
            self.hidden = self.hidden.saturating_add(1);
        } else if let Ok(c) = str0m::Candidate::from_sdp_string(l) {
            self.note(&c, false);
        } else {
            self.other = self.other.saturating_add(1);
        }
    }

    /// Every candidate line of an offer or an answer.
    pub(crate) fn of_sdp(sdp: &str) -> Kinds {
        let mut k = Kinds::default();
        for l in sdp.lines() {
            k.note_line(l);
        }
        k
    }

    /// The side has an address someone on another network could send to: UDP works there and
    /// something (a STUN server, the router) told it its outside address, or it has a public one.
    pub(crate) fn outside(&self) -> bool {
        self.pub4 + self.v6 + self.stun4 + self.stun6 + self.router > 0
    }

    /// The side gave any candidate at all (one that gave none says nothing about its network).
    pub(crate) fn any(&self) -> bool {
        self.outside() || self.lan + self.tail + self.hidden + self.other > 0
    }

    /// This side of a connection that could not be made, with its word for its network.
    pub(crate) fn side(&self, tier: Tier) -> Side {
        Side {
            tier,
            outside: self.outside(),
            seen: self.any(),
        }
    }

    /// `lan:2 v6:1 stun4:1 router:1` (only what there is; `none` for nothing).
    pub(crate) fn words(&self) -> String {
        let parts: Vec<String> = [
            ("lan", self.lan),
            ("pub4", self.pub4),
            ("v6", self.v6),
            ("tail", self.tail),
            ("stun4", self.stun4),
            ("stun6", self.stun6),
            ("router", self.router),
            ("hidden", self.hidden),
            ("other", self.other),
        ]
        .iter()
        .filter(|(_, n)| *n > 0)
        .map(|(k, n)| format!("{k}:{n}"))
        .collect();
        if parts.is_empty() {
            "none".into()
        } else {
            parts.join(" ")
        }
    }
}

/// One side of a connection that could not be made.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Side {
    pub tier: Tier,
    /// [`Kinds::outside`].
    pub outside: bool,
    /// [`Kinds::any`]: its candidates were seen at all.
    pub seen: bool,
}

/// Why ICE ended without a working pair, in one word both ends show in plain language
/// (client/src/lib/room/netWhy.ts has the same table):
/// * `guest_udp` / `host_udp`: that side found no outside address at all: its network blocks UDP
///   (an office, a hotel, some mobile lines) or the STUN servers;
/// * `both_strict`: both routers change the port per destination, so neither can guess the other's;
/// * `host_firewall` / `guest_firewall`: that side's router has a port open, the other side has
///   working UDP, and still nothing got through: the computer's own firewall or security software
///   is the likely block (`heard`: the host saw the guest's packets arrive, which rules it out);
/// * `host_strict` / `guest_strict`: one strict router and no open side;
/// * `unknown`: none of these can be shown (also when a side's candidates were never seen: it
///   left before gathering any, and nothing is known of its network).
pub(crate) fn why_failed(host: Side, guest: Side, heard: Option<bool>) -> &'static str {
    if !guest.seen || !host.seen {
        "unknown"
    } else if !guest.outside {
        "guest_udp"
    } else if !host.outside {
        "host_udp"
    } else if host.tier == Tier::Strict && guest.tier == Tier::Strict {
        "both_strict"
    } else if host.tier == Tier::Open && heard != Some(true) {
        "host_firewall"
    } else if guest.tier == Tier::Open && host.tier != Tier::Open {
        "guest_firewall"
    } else if host.tier == Tier::Strict {
        "host_strict"
    } else if guest.tier == Tier::Strict {
        "guest_strict"
    } else {
        "unknown"
    }
}

// ── The report ───────────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, serde::Serialize)]
pub(crate) struct Report {
    pub tier: Tier,
    pub open_by: Option<&'static str>,
    /// `full`, `one_server` or `no_answer`.
    pub tell: &'static str,
    pub stun: StunSeen,
    pub router: RouterSeen,
    pub ipv6: V6Seen,
    pub firewall: Firewall,
    pub port: PortSeen,
    /// An internet room is open on this engine now.
    pub room_open: bool,
    /// The engine runs in Docker Desktop's virtual machine (Mac, Windows): even its host
    /// networking is the VM's, so it can't open a port on the home router (see `docker_desktop()`).
    pub docker_desktop: bool,
}

#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
pub(crate) struct StunSeen {
    /// Server addresses asked over IPv4, how many answered, and at how many different addresses.
    pub asked: usize,
    pub answered: usize,
    pub addresses: usize,
}

#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
pub(crate) struct RouterSeen {
    /// "Open a port on my router" is on in the settings.
    pub asked: bool,
    pub upnp: bool,
    pub pmp: bool,
    /// The engine holds a port on the router now (`via`: `upnp` or `nat-pmp`).
    pub mapped: bool,
    pub via: Option<&'static str>,
    /// The router's own outside address is not the internet's: another router or the provider's
    /// shared address (CGNAT) is in front, so a port opened or forwarded on it reaches nobody.
    pub shared: bool,
}

#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
pub(crate) struct V6Seen {
    /// This computer has a public IPv6 address.
    pub address: bool,
    /// A STUN server answered over it (None: none was asked).
    pub works: Option<bool>,
    /// The router lets IPv6 in on the engine's port (PCP); None: not asked (no room open), or the
    /// router has no PCP.
    pub pinhole: Option<bool>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub(crate) struct Firewall {
    /// `allowed`, `blocked`, `no_rule` (on, with no rule for this program: it blocks until the
    /// person allows it), `off`, or `unknown` (this system has no way to ask without more rights).
    pub state: &'static str,
    /// `windows`, `macos`, `linux`, … (`std::env::consts::OS`).
    pub os: &'static str,
    /// The program to allow, by file name (its folder names the person's account).
    pub program: String,
}

#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
pub(crate) struct PortSeen {
    /// The port in the settings (0: the engine picks), the one in use (0: none yet), and whether
    /// the wanted one was taken by another program.
    pub wanted: u16,
    pub local: u16,
    pub taken: bool,
}

/// What a check works with (the tests give their own).
#[derive(Clone, Debug)]
pub(crate) struct Cfg {
    pub stun: Vec<String>,
    pub search: Option<nat::Search>,
    pub upnp: bool,
    pub port: u16,
    pub firewall: bool,
    /// Asks from the running driver's sockets and reads its state (room open, router mapping,
    /// port): the engine's own check. A check that stands alone (the tests': other tests in the
    /// same process run a driver of their own) uses only its own sockets.
    pub live: bool,
}

impl Cfg {
    fn now() -> Cfg {
        let s = crate::join::settings();
        Cfg {
            stun: s.stun,
            search: rtc::nat_search(),
            upnp: s.upnp,
            port: if cfg!(test) { 0 } else { s.port },
            firewall: !cfg!(test),
            live: true,
        }
    }
}

/// The last report and when it was made.
static LAST: Mutex<Option<(Report, Instant)>> = Mutex::new(None);
/// One check at a time.
static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// A check asked for by the engine itself is waiting to start.
static PENDING: AtomicBool = AtomicBool::new(false);

/// A report this old says nothing about the network the computer is on now.
const FRESH: Duration = Duration::from_secs(6 * 3600);
/// The engine's own check waits this long after a room opened (the router has had its budget).
const SETTLE: Duration = Duration::from_secs(3);
/// All the STUN answers are waited for this long at most.
const STUN_FOR: Duration = Duration::from_millis(2000);
/// The packet to this engine's own outside address is waited for this long.
const LOOP_FOR: Duration = Duration::from_millis(500);

/// The last report (None: never run, or too old to mean anything), with its age in seconds.
pub(crate) fn last() -> Option<(Report, u64)> {
    let g = LAST.lock().unwrap_or_else(|e| e.into_inner());
    g.as_ref()
        .filter(|(_, at)| at.elapsed() < FRESH)
        .map(|(r, at)| (r.clone(), at.elapsed().as_secs()))
}

/// Held by a test that sets the last report and reads what follows from it: the report is one
/// for the whole process, and tests run side by side.
#[cfg(test)]
pub(crate) static LAST_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The tests' own last report: just the word (None: as before any check).
#[cfg(test)]
pub(crate) fn set_last(tier: Option<Tier>) {
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = tier.map(|tier| {
        (
            Report {
                tier,
                open_by: None,
                tell: "full",
                stun: StunSeen::default(),
                router: RouterSeen::default(),
                ipv6: V6Seen::default(),
                firewall: Firewall {
                    state: "unknown",
                    os: std::env::consts::OS,
                    program: String::new(),
                },
                port: PortSeen::default(),
                room_open: false,
                docker_desktop: false,
            },
            Instant::now(),
        )
    });
}

/// This side's word now (unknown before the first check).
pub(crate) fn tier_now() -> Tier {
    last().map_or(Tier::Unknown, |(r, _)| r.tier)
}

/// Puts this host's word on its room's card for the hub (`"net": "o" | "m" | "s"`); an unknown
/// one is left out (the hub and the viewers then show nothing for it).
pub(crate) fn card_net(ad: &mut serde_json::Value, tier: Tier) {
    if let (Some(l), Some(o)) = (tier.letter(), ad.as_object_mut()) {
        o.insert("net".into(), l.into());
    }
}

/// A room opened, or the router's mapping changed: check again soon (once, however often asked).
pub(crate) fn kick() {
    if cfg!(test) || PENDING.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async {
        tokio::time::sleep(SETTLE).await;
        PENDING.store(false, Ordering::SeqCst);
        run().await;
    });
}

/// Runs the check (a few seconds) and keeps its report.
pub(crate) async fn run() -> Report {
    let _one = RUNNING.lock().await;
    let r = run_with(&Cfg::now()).await;
    crate::log_at!(
        Info,
        "together",
        "join: connection check: {:?}{} (STUN {}/{} at {} address(es); router UPnP {} NAT-PMP {} mapped {}{}; IPv6 address {} works {:?}; firewall {}; port {}{})",
        r.tier,
        r.open_by.map(|b| format!(" by {b}")).unwrap_or_default(),
        r.stun.answered,
        r.stun.asked,
        r.stun.addresses,
        r.router.upnp,
        r.router.pmp,
        r.router.mapped,
        if r.router.shared { ", shared address" } else { "" },
        r.ipv6.address,
        r.ipv6.works,
        r.firewall.state,
        r.port.local,
        if r.port.taken { ", the wanted one is taken" } else { "" },
    );
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = Some((r.clone(), Instant::now()));
    r
}

/// The query of `GET /api/join/netcheck`.
#[derive(serde::Deserialize)]
pub struct RunQuery {
    /// `1`: run the check now (a few seconds) and answer its report.
    #[serde(default)]
    run: Option<String>,
}

/// `GET /api/join/netcheck?run=1`: Play Rooms' connection check, for friends on other networks
/// (this computer only). Answers the last report: `{"ran": true, "age_s": n, "tier": "open" |
/// "moderate" | "strict" | "unknown", "open_by", "tell", "stun", "router", "ipv6", "firewall",
/// "port", "room_open", "docker_desktop"}`, or `{"ran": false}` before the first check
/// (`docker_desktop`: the engine runs in Docker Desktop's VM and can't open a port on the router).
/// With `run=1` it checks first.
/// Read-only: nothing is changed on the router or the computer, and no address is in the answer.
pub(crate) async fn route(
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    axum::extract::Query(q): axum::extract::Query<RunQuery>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    if let Some(r) = crate::join::host_only(&peer, &headers) {
        return r;
    }
    if q.run.as_deref().is_some_and(|v| v == "1" || v == "true") {
        run().await;
    }
    axum::Json(json()).into_response()
}

/// The last report as the route answers it.
pub(crate) fn json() -> serde_json::Value {
    match last() {
        Some((r, age)) => {
            let mut v = serde_json::to_value(&r).unwrap_or_default();
            v["ran"] = true.into();
            v["age_s"] = age.into();
            v
        }
        None => serde_json::json!({"ran": false}),
    }
}

// ── The check's sockets ──────────────────────────────────────────────────────────────────────────

type Pkt = (SocketAddr, SocketAddr, Vec<u8>);

/// While a check runs on the driver's sockets: the transaction ids it waits for, and where the
/// driver hands their answers ([`take`]).
struct Hook {
    txs: std::collections::HashSet<[u8; 12]>,
    to: mpsc::UnboundedSender<Pkt>,
}
static HOOK: Mutex<Option<Hook>> = Mutex::new(None);

/// The driver's: is this STUN answer (arrived on the socket at `base`) the running check's?
pub(crate) fn take(base: SocketAddr, from: SocketAddr, data: &[u8]) -> bool {
    let Some(tx) = stun::response_tx(data) else {
        return false;
    };
    let g = HOOK.lock().unwrap_or_else(|e| e.into_inner());
    match g.as_ref() {
        Some(h) if h.txs.contains(&tx) => {
            let _ = h.to.send((base, from, data.to_vec()));
            true
        }
        _ => false,
    }
}

/// The sockets a check asks from: the driver's own when it runs (the engine's real port), else
/// sockets of its own for the length of the check, on the port in the settings when it is free.
struct Probe {
    socks: Vec<(Arc<UdpSocket>, SocketAddr)>,
    rx: mpsc::UnboundedReceiver<Pkt>,
    /// The driver's sockets are in use (answers come through [`take`]).
    driver: bool,
    /// The port in the settings could not be bound: another program has it.
    taken: bool,
    /// No port was set and the check bound one of its own: the one it got.
    picked: Option<u16>,
    readers: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for Probe {
    fn drop(&mut self) {
        if self.driver {
            *HOOK.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        for r in &self.readers {
            r.abort();
        }
    }
}

impl Probe {
    async fn open(port: u16, live: bool) -> Probe {
        let (to, rx) = mpsc::unbounded_channel();
        let driver = if live {
            rtc::driver_socks().await
        } else {
            None
        };
        if let Some(socks) = driver {
            *HOOK.lock().unwrap_or_else(|e| e.into_inner()) = Some(Hook {
                txs: Default::default(),
                to,
            });
            return Probe {
                socks,
                rx,
                driver: true,
                taken: false,
                picked: None,
                readers: Vec::new(),
            };
        }
        let mut socks = Vec::new();
        let mut taken = false;
        // No port set yet: the first socket's is used for the others too, as the driver does.
        let wanted = port;
        let mut port = port;
        for ip in rtc::local_ips() {
            let s = match UdpSocket::bind((ip, port)).await {
                Ok(s) => s,
                Err(e) => {
                    taken |= port != 0 && e.kind() == std::io::ErrorKind::AddrInUse;
                    match UdpSocket::bind((ip, 0)).await {
                        Ok(s) => s,
                        Err(_) => continue,
                    }
                }
            };
            if let Ok(a) = s.local_addr() {
                if port == 0 {
                    port = a.port();
                }
                socks.push((Arc::new(s), a));
            }
        }
        let picked = (wanted == 0 && port != 0).then_some(port);
        let readers = socks
            .iter()
            .map(|(s, base)| {
                let (s, base, to) = (s.clone(), *base, to.clone());
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 2048];
                    loop {
                        match s.recv_from(&mut buf).await {
                            Ok((n, from)) => {
                                if to.send((base, from, buf[..n].to_vec())).is_err() {
                                    return;
                                }
                            }
                            Err(_) => tokio::time::sleep(Duration::from_millis(5)).await,
                        }
                    }
                })
            })
            .collect();
        Probe {
            socks,
            rx,
            driver: false,
            taken,
            picked,
            readers,
        }
    }

    /// Ends the check and lets its own sockets go before returning: an aborted reader drops its
    /// socket only when the runtime next gets to it, and a check run right after would find its
    /// own port still taken (the settings' port reported as held by another program).
    async fn close(mut self) {
        for r in std::mem::take(&mut self.readers) {
            r.abort();
            let _ = r.await;
        }
    }

    /// A new transaction id whose answer this check wants.
    fn expect(&self) -> Option<[u8; 12]> {
        let mut tx = [0u8; 12];
        getrandom::fill(&mut tx).ok()?;
        if self.driver {
            if let Some(h) = HOOK.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                h.txs.insert(tx);
            }
        }
        Some(tx)
    }

    /// The socket the word is made on: the first IPv4 one that is not a tailnet's.
    fn v4(&self) -> Option<(Arc<UdpSocket>, SocketAddr)> {
        self.socks
            .iter()
            .find(|(_, a)| a.is_ipv4() && rtc::reach_rank(a.ip()) != 1)
            .cloned()
    }

    /// A public IPv6 socket (the tests: loopback's).
    fn v6(&self) -> Option<(Arc<UdpSocket>, SocketAddr)> {
        self.socks
            .iter()
            .find(|(_, a)| a.is_ipv6() && (cfg!(test) || !rtc::outside_shared(a.ip())))
            .cloned()
    }
}

/// The STUN servers' addresses: for each name in the settings (four at most) up to two IPv4
/// addresses and one IPv6. The tests never look a name up.
async fn servers(names: &[String]) -> Vec<SocketAddr> {
    let looks = names
        .iter()
        .take(4)
        .filter(|s| !cfg!(test) || s.parse::<SocketAddr>().is_ok())
        .map(|s| async move {
            match tokio::time::timeout(Duration::from_secs(2), tokio::net::lookup_host(s.as_str()))
                .await
            {
                Ok(Ok(found)) => {
                    let found: Vec<SocketAddr> = found.collect();
                    let mut out: Vec<SocketAddr> = found
                        .iter()
                        .filter(|a| a.is_ipv4())
                        .take(2)
                        .copied()
                        .collect();
                    out.extend(found.iter().find(|a| a.is_ipv6()).copied());
                    out
                }
                _ => Vec::new(),
            }
        });
    let mut all: Vec<SocketAddr> = futures_util::future::join_all(looks)
        .await
        .into_iter()
        .flatten()
        .collect();
    all.sort();
    all.dedup();
    all
}

/// Asks every server from the IPv4 socket and the IPv6 one, each request again while unanswered,
/// for [`STUN_FOR`] at most. Returns the answers and how many IPv4 and IPv6 servers were asked.
async fn ask_stun(p: &mut Probe, servers: &[SocketAddr]) -> (Vec<Answer>, usize, usize) {
    let mut pending: HashMap<[u8; 12], (Arc<UdpSocket>, SocketAddr, SocketAddr)> = HashMap::new();
    let (mut asked4, mut asked6) = (0, 0);
    for (sock, base) in [p.v4(), p.v6()].into_iter().flatten() {
        for server in servers.iter().filter(|a| a.is_ipv6() == base.is_ipv6()) {
            if let Some(tx) = p.expect() {
                pending.insert(tx, (sock.clone(), base, *server));
                if base.is_ipv4() {
                    asked4 += 1;
                } else {
                    asked6 += 1;
                }
            }
        }
    }
    let mut answers = Vec::new();
    let end = tokio::time::Instant::now() + STUN_FOR;
    for wait in [400u64, 600, 1000] {
        if pending.is_empty() {
            break;
        }
        for (tx, (sock, _, server)) in &pending {
            let _ = tokio::time::timeout(
                Duration::from_millis(300),
                sock.send_to(&stun::request(*tx), server),
            )
            .await;
        }
        let until = (tokio::time::Instant::now() + Duration::from_millis(wait)).min(end);
        while !pending.is_empty() {
            let Ok(Some((_, _, data))) = tokio::time::timeout_at(until, p.rx.recv()).await else {
                break;
            };
            let Some(tx) = stun::response_tx(&data) else {
                continue;
            };
            if let Some((_, base, server)) = pending.remove(&tx) {
                if let Some(mapped) = stun::mapped(&data).filter(|m| m.is_ipv4() == base.is_ipv4())
                {
                    answers.push(Answer {
                        server,
                        base,
                        mapped,
                    });
                }
            }
        }
    }
    (answers, asked4, asked6)
}

/// Sends a packet to this engine's own outside address, from another socket, and says whether it
/// came back in on the engine's: a forwarded port (or a router that lets anyone in on the mapped
/// one) on a router that loops such packets back. No answer proves nothing: many routers never
/// loop.
async fn loops_back(p: &mut Probe, answers: &[Answer]) -> bool {
    let Some(a) = answers.iter().find(|a| {
        a.base.is_ipv4()
            && a.mapped != a.base
            && (cfg!(test) || !rtc::outside_shared(a.mapped.ip()))
    }) else {
        return false;
    };
    let (Some(tx), Ok(from)) = (p.expect(), UdpSocket::bind((a.base.ip(), 0)).await) else {
        return false;
    };
    let probe = stun::probe(tx);
    let mut to = vec![SocketAddr::new(a.mapped.ip(), a.base.port())];
    if a.mapped.port() != a.base.port() {
        to.push(a.mapped);
    }
    for t in to {
        let _ = tokio::time::timeout(Duration::from_millis(200), from.send_to(&probe, t)).await;
    }
    let until = tokio::time::Instant::now() + LOOP_FOR;
    while let Ok(Some((_, _, data))) = tokio::time::timeout_at(until, p.rx.recv()).await {
        if stun::response_tx(&data) == Some(tx) {
            return true;
        }
    }
    false
}

pub(crate) async fn run_with(cfg: &Cfg) -> Report {
    let live = cfg.live;
    let mut p = Probe::open(cfg.port, live).await;
    let servers = servers(&cfg.stun).await;
    let room_open = live && rtc::internet_room_open();
    let held = if live {
        *rtc::NET_MAPPED.lock().unwrap_or_else(|e| e.into_inner())
    } else {
        None
    };
    let v4 = p.v4().map(|s| s.1);
    // The router is asked (read-only) and the firewall read while the STUN answers come.
    let router = async {
        match (&cfg.search, v4, held) {
            (Some(search), Some(local), None) if cfg.upnp => nat::ask(local, search).await,
            _ => nat::Seen::default(),
        }
    };
    let firewall = async {
        if !cfg.firewall {
            return "unknown";
        }
        tokio::time::timeout(
            Duration::from_secs(8),
            tokio::task::spawn_blocking(firewall_state),
        )
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or("unknown")
    };
    let stun = async {
        let (answers, asked4, asked6) = ask_stun(&mut p, &servers).await;
        let looped = loops_back(&mut p, &answers).await;
        (answers, asked4, asked6, looped)
    };
    let (seen, fw, (answers, asked4, asked6, looped)) = tokio::join!(router, firewall, stun);
    let taken = p.taken || (live && rtc::port_taken());
    // No port was set: the one the check asked from is kept as the engine's (as the driver keeps
    // the one it picks on its first run), so the advice can name a port to forward before any
    // room was ever opened.
    let wanted = match (cfg.port, p.picked) {
        (0, Some(picked)) => {
            crate::join::keep_picked_port(picked);
            picked
        }
        (w, _) => w,
    };
    p.close().await;

    let router_ip = held.map(|(a, _)| a.ip()).or(seen.upnp).or(seen.pmp);
    let stun_ip = answers
        .iter()
        .find(|a| a.base.is_ipv4())
        .map(|a| a.mapped.ip());
    // Another router or the provider's shared address in front: the router's own outside address
    // is private, or it is not the one the internet sees.
    let shared =
        router_ip.is_some_and(|ip| rtc::outside_shared(ip) || stun_ip.is_some_and(|s| s != ip));
    let asked_router = live && rtc::NET_ASKED.load(Ordering::Relaxed);
    let facts = Facts {
        mapped_public: held.is_some() && !shared,
        router_public: held.is_none()
            && !(room_open && asked_router)
            && cfg.upnp
            && router_ip.is_some()
            && !shared,
        looped,
        answers,
    };
    let (tier, open_by, tell) = classify(&facts);
    let v4_answers: Vec<&Answer> = facts.answers.iter().filter(|a| a.base.is_ipv4()).collect();
    let mut ips: Vec<IpAddr> = v4_answers.iter().map(|a| a.server.ip()).collect();
    ips.sort();
    ips.dedup();
    let has_v6 = rtc::local_ips()
        .iter()
        .any(|ip| ip.is_ipv6() && !rtc::outside_shared(*ip));
    let exe = std::env::current_exe().ok();
    Report {
        tier,
        open_by,
        tell,
        stun: StunSeen {
            asked: asked4,
            answered: v4_answers.len(),
            addresses: ips.len(),
        },
        router: RouterSeen {
            asked: cfg.upnp,
            upnp: seen.upnp.is_some() || held.is_some_and(|(_, how)| how == "upnp"),
            pmp: seen.pmp.is_some() || held.is_some_and(|(_, how)| how == "nat-pmp"),
            mapped: held.is_some(),
            via: held.map(|(_, how)| how),
            shared,
        },
        ipv6: V6Seen {
            address: has_v6,
            works: (asked6 > 0).then(|| facts.answers.iter().any(|a| a.base.is_ipv6())),
            pinhole: if live { rtc::pinhole() } else { None },
        },
        firewall: Firewall {
            state: fw,
            os: std::env::consts::OS,
            program: exe
                .as_ref()
                .and_then(|p| p.file_name())
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "ps5upload-engine".into()),
        },
        port: PortSeen {
            wanted,
            local: if live {
                rtc::NET_PORT.load(Ordering::Relaxed)
            } else {
                0
            },
            taken,
        },
        room_open,
        docker_desktop: docker_desktop_here(),
    }
}

/// [`docker_desktop`] for this engine (asked once: a container keeps its VM for its life).
pub(crate) fn docker_desktop_here() -> bool {
    static ONCE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    let ask = || docker_desktop(crate::pkg_install::in_container(), &rtc::local_ips());
    if cfg!(test) {
        return ask();
    }
    *ONCE.get_or_init(ask)
}

/// Docker Desktop's virtual machine hands its containers addresses in 192.168.65.0/24, host
/// networking included: an engine in a container with one of those runs behind Docker Desktop
/// (Mac, Windows), whose VM can't reach the home router's UPnP or NAT-PMP. A container on a
/// Linux server with host networking has the server's own addresses instead.
pub(crate) fn docker_desktop(in_container: bool, ips: &[IpAddr]) -> bool {
    in_container
        && ips
            .iter()
            .any(|ip| matches!(ip, IpAddr::V4(v4) if v4.octets()[..3] == [192, 168, 65]))
}

// ── The computer's own firewall ──────────────────────────────────────────────────────────────────

/// What this computer's firewall says about the engine's program (blocking: it runs a system
/// tool). It only reads.
fn firewall_state() -> &'static str {
    #[cfg(windows)]
    {
        crate::win_net::udp_firewall_state().unwrap_or("unknown")
    }
    #[cfg(target_os = "macos")]
    {
        let tool = "/usr/libexec/ApplicationFirewall/socketfilterfw";
        let run = |args: &[&str]| -> String {
            std::process::Command::new(tool)
                .args(args)
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default()
        };
        let exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        mac_firewall(
            &run(&["--getglobalstate"]),
            &run(&["--getblockall"]),
            &run(&["--getappblocked", &exe]),
        )
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        "unknown"
    }
}

/// macOS's application firewall, from what its own tool prints: the global state, "block all
/// incoming connections", and what it says about this program.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn mac_firewall(global: &str, block_all: &str, app: &str) -> &'static str {
    let (global, block_all, app) = (
        global.to_ascii_lowercase(),
        block_all.to_ascii_lowercase(),
        app.to_ascii_lowercase(),
    );
    if global.trim().is_empty() {
        "unknown"
    } else if global.contains("disabled") || global.contains("state = 0") {
        "off"
    } else if (!block_all.trim().is_empty() && !block_all.contains("disabled"))
        || app.contains("blocked")
    {
        "blocked"
    } else if app.contains("permitted") {
        "allowed"
    } else {
        "no_rule"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docker_desktop_needs_a_container_and_its_vm_address() {
        let vm: IpAddr = "192.168.65.3".parse().unwrap();
        let lan: IpAddr = "192.168.1.20".parse().unwrap();
        let v6: IpAddr = "fd00::65".parse().unwrap();
        // Docker Desktop: in a container, with the VM's address (the LAN one may be there too).
        assert!(docker_desktop(true, &[lan, vm]));
        assert!(docker_desktop(true, &[vm]));
        // A container on a Linux server with host networking: only the server's own addresses.
        assert!(!docker_desktop(true, &[lan, v6]));
        assert!(!docker_desktop(true, &[]));
        // Not in a container: a home network that happens to use 192.168.65.x is just a LAN.
        assert!(!docker_desktop(false, &[vm]));
        // Next door to the range is not in it.
        assert!(!docker_desktop(true, &["192.168.64.3".parse().unwrap()]));
        assert!(!docker_desktop(true, &["192.168.66.3".parse().unwrap()]));
    }

    fn a(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    fn ans(server: &str, mapped: &str) -> Answer {
        Answer {
            server: a(server),
            base: a("192.168.1.10:5000"),
            mapped: a(mapped),
        }
    }

    #[test]
    fn two_servers_tell_moderate_from_strict() {
        let moderate = Facts {
            answers: vec![
                ans("198.51.100.1:3478", "203.0.113.5:40000"),
                ans("198.51.100.2:19302", "203.0.113.5:40000"),
            ],
            ..Default::default()
        };
        assert_eq!(classify(&moderate), (Tier::Moderate, None, "full"));
        // The port changes with the server: the router maps per destination.
        let strict = Facts {
            answers: vec![
                ans("198.51.100.1:3478", "203.0.113.5:40000"),
                ans("198.51.100.2:19302", "203.0.113.5:40001"),
            ],
            ..Default::default()
        };
        assert_eq!(classify(&strict), (Tier::Strict, None, "full"));
        // So does a changing address (a provider's pool of shared addresses).
        let pool = Facts {
            answers: vec![
                ans("198.51.100.1:3478", "203.0.113.5:40000"),
                ans("198.51.100.2:19302", "203.0.113.6:40000"),
            ],
            ..Default::default()
        };
        assert_eq!(classify(&pool).0, Tier::Strict);
    }

    #[test]
    fn one_server_address_cannot_tell_moderate() {
        // One answer: UDP works, and that is all.
        let one = Facts {
            answers: vec![ans("198.51.100.1:3478", "203.0.113.5:40000")],
            ..Default::default()
        };
        assert_eq!(classify(&one), (Tier::Unknown, None, "one_server"));
        // Two ports of one address agreeing: still not known (the router may map per address).
        let same = Facts {
            answers: vec![
                ans("198.51.100.1:3478", "203.0.113.5:40000"),
                ans("198.51.100.1:3479", "203.0.113.5:40000"),
            ],
            ..Default::default()
        };
        assert_eq!(classify(&same), (Tier::Unknown, None, "one_server"));
        // Two ports of one address disagreeing: strict for certain.
        let differ = Facts {
            answers: vec![
                ans("198.51.100.1:3478", "203.0.113.5:40000"),
                ans("198.51.100.1:3479", "203.0.113.5:40777"),
            ],
            ..Default::default()
        };
        assert_eq!(classify(&differ), (Tier::Strict, None, "one_server"));
        assert_eq!(
            classify(&Facts::default()),
            (Tier::Unknown, None, "no_answer")
        );
    }

    #[test]
    fn an_open_side_is_open_however_the_router_maps() {
        let strict = vec![
            ans("198.51.100.1:3478", "203.0.113.5:40000"),
            ans("198.51.100.2:19302", "203.0.113.5:40001"),
        ];
        for (f, by) in [
            (
                Facts {
                    mapped_public: true,
                    answers: strict.clone(),
                    ..Default::default()
                },
                "mapped",
            ),
            (
                Facts {
                    looped: true,
                    answers: strict.clone(),
                    ..Default::default()
                },
                "forwarded",
            ),
            (
                Facts {
                    router_public: true,
                    answers: strict.clone(),
                    ..Default::default()
                },
                "router",
            ),
        ] {
            assert_eq!(classify(&f), (Tier::Open, Some(by), "full"), "{by}");
        }
        // No NAT at all: the server sees the socket's own address.
        let direct = Facts {
            answers: vec![Answer {
                server: a("198.51.100.1:3478"),
                base: a("203.0.113.5:5000"),
                mapped: a("203.0.113.5:5000"),
            }],
            ..Default::default()
        };
        assert_eq!(
            classify(&direct),
            (Tier::Open, Some("direct"), "one_server")
        );
        // An IPv6 answer never makes the IPv4 word.
        let v6_only = Facts {
            answers: vec![Answer {
                server: a("[2001:db8::1]:3478"),
                base: a("[2001:db8:1::5]:5000"),
                mapped: a("[2001:db8:1::5]:5000"),
            }],
            ..Default::default()
        };
        assert_eq!(classify(&v6_only), (Tier::Unknown, None, "no_answer"));
    }

    /// The apps ask the hub's list through the engine: its filter on the host's letter goes
    /// through with the other known keys.
    #[test]
    fn the_rooms_proxy_passes_the_network_filter_on() {
        assert_eq!(
            crate::join::room_api::rooms_path(Some("net=o&free=1&evil=1")).as_deref(),
            Some("/rooms?net=o&free=1")
        );
    }

    /// The card's letter is one the hub keeps; an unknown word adds nothing to the card.
    #[test]
    fn the_card_carries_the_letter_the_hub_takes() {
        let card = || {
            serde_json::json!({"listed": true, "name": "Couch chaos", "host": "Sam", "tag": "4F2A",
                "proto": 2, "ver": "13.0.8", "slots": [1, 4], "pw": false})
        };
        for (tier, letter) in [
            (Tier::Open, Some("o")),
            (Tier::Moderate, Some("m")),
            (Tier::Strict, Some("s")),
            (Tier::Unknown, None),
        ] {
            let mut ad = card();
            card_net(&mut ad, tier);
            assert_eq!(ad.get("net").and_then(|v| v.as_str()), letter);
            let kept = ps5upload_hub::rooms::parse_card(&ad, &[]).expect("the hub takes it");
            assert_eq!(kept.net, letter);
            // At most ten bytes on the card.
            assert!(ad.to_string().len() - card().to_string().len() <= 10);
        }
    }

    #[test]
    fn the_letter_goes_both_ways() {
        for t in [Tier::Open, Tier::Moderate, Tier::Strict] {
            assert_eq!(Tier::from_letter(t.letter().unwrap()), t);
        }
        assert_eq!(Tier::Unknown.letter(), None);
        assert_eq!(Tier::from_letter("x"), Tier::Unknown);
        assert_eq!(Tier::from_letter(""), Tier::Unknown);
    }

    #[test]
    fn candidate_kinds_are_counted_without_keeping_an_address() {
        let sdp = "v=0\r\n\
a=candidate:1 1 udp 2130706431 192.168.1.20 50000 typ host\r\n\
a=candidate:2 1 udp 2130706431 2001:db8:1::20 50001 typ host\r\n\
a=candidate:3 1 udp 1694498815 203.0.113.9 41000 typ srflx raddr 192.168.1.20 rport 50000\r\n\
a=candidate:4 1 udp 2130706431 0f1e2d3c-aaaa-bbbb-cccc-000000000001.local 50002 typ host\r\n\
a=candidate:5 1 udp 2130706431 fd00::20 50003 typ host\r\n\
a=candidate:6 1 udp 2130706431 100.100.0.2 50004 typ host\r\n\
a=mid:0\r\n";
        let k = Kinds::of_sdp(sdp);
        assert_eq!(
            k,
            Kinds {
                lan: 2,
                v6: 1,
                stun4: 1,
                hidden: 1,
                tail: 1,
                ..Default::default()
            }
        );
        assert!(k.outside());
        let words = k.words();
        assert_eq!(words, "lan:2 v6:1 tail:1 stun4:1 hidden:1");
        assert!(!words.contains('.') && !words.contains("2001"), "{words}");
        // Only home-network and hidden addresses: nothing anyone outside could send to.
        let inside = Kinds::of_sdp(
            "a=candidate:1 1 udp 2130706431 192.168.1.20 50000 typ host\r\n\
a=candidate:4 1 udp 2130706431 x.local 50002 typ host\r\n",
        );
        assert!(!inside.outside());
        assert_eq!(Kinds::default().words(), "none");
        // The router's own port is told apart on the side that made it.
        let mut own = Kinds::default();
        let c = str0m::Candidate::server_reflexive(
            a("203.0.113.9:41000"),
            a("192.168.1.20:50000"),
            "udp",
        )
        .unwrap();
        own.note(&c, true);
        own.note(&c, false);
        assert_eq!((own.router, own.stun4), (1, 1));
    }

    #[test]
    fn a_failed_connection_gets_its_reason_from_both_sides() {
        let side = |tier, outside| Side {
            tier,
            outside,
            seen: true,
        };
        use Tier::*;
        // A side whose candidates were never seen says nothing about its network.
        let unseen = Side {
            tier: Unknown,
            outside: false,
            seen: false,
        };
        assert_eq!(why_failed(side(Open, true), unseen, None), "unknown");
        assert_eq!(why_failed(unseen, side(Strict, true), None), "unknown");
        assert!(!Kinds::default().side(Strict).seen);
        // A network that blocks UDP found no outside address, whatever else is true.
        assert_eq!(
            why_failed(side(Open, true), side(Unknown, false), None),
            "guest_udp"
        );
        assert_eq!(
            why_failed(side(Unknown, false), side(Moderate, true), None),
            "host_udp"
        );
        assert_eq!(
            why_failed(side(Strict, true), side(Strict, true), Some(false)),
            "both_strict"
        );
        // The host's port is open, the guest's UDP works, and nothing arrived: the computer's
        // own firewall. Once the guest's packets were seen arriving, it is not that.
        assert_eq!(
            why_failed(side(Open, true), side(Moderate, true), Some(false)),
            "host_firewall"
        );
        assert_eq!(
            why_failed(side(Open, true), side(Unknown, true), None),
            "host_firewall"
        );
        assert_eq!(
            why_failed(side(Open, true), side(Moderate, true), Some(true)),
            "unknown"
        );
        assert_eq!(
            why_failed(side(Strict, true), side(Open, true), None),
            "guest_firewall"
        );
        assert_eq!(
            why_failed(side(Strict, true), side(Moderate, true), None),
            "host_strict"
        );
        assert_eq!(
            why_failed(side(Strict, true), side(Unknown, true), None),
            "host_strict"
        );
        assert_eq!(
            why_failed(side(Moderate, true), side(Strict, true), None),
            "guest_strict"
        );
        assert_eq!(
            why_failed(side(Moderate, true), side(Moderate, true), None),
            "unknown"
        );
    }

    #[test]
    fn the_mac_firewall_is_read_from_its_own_tools_words() {
        let on = "Firewall is enabled. (State = 1)\n";
        let no_block = "Firewall has block all state set to disabled.\n";
        assert_eq!(
            mac_firewall("Firewall is disabled. (State = 0)\n", no_block, ""),
            "off"
        );
        assert_eq!(
            mac_firewall(
                on,
                no_block,
                "Incoming connection to /Applications/PS5Upload.app/x is permitted.\n"
            ),
            "allowed"
        );
        assert_eq!(
            mac_firewall(
                on,
                no_block,
                "Incoming connection to /Applications/PS5Upload.app/x is blocked.\n"
            ),
            "blocked"
        );
        assert_eq!(
            mac_firewall(
                on,
                "Firewall has block all state set to enabled.\n",
                "Incoming connection to x is permitted.\n"
            ),
            "blocked"
        );
        assert_eq!(
            mac_firewall(
                on,
                no_block,
                "The application is not part of the firewall\n"
            ),
            "no_rule"
        );
        assert_eq!(mac_firewall("", "", ""), "unknown");
    }

    /// A STUN server that tells everyone the address `say` gives for the port they asked from.
    async fn fake_stun(say: impl Fn(SocketAddr) -> SocketAddr + Send + 'static) -> SocketAddr {
        let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let at = s.local_addr().unwrap();
        tokio::spawn(async move {
            let mut buf = [0u8; 512];
            while let Ok((n, from)) = s.recv_from(&mut buf).await {
                if n >= 20 {
                    let tx: [u8; 12] = buf[8..20].try_into().unwrap();
                    let _ = s.send_to(&stun::answer(tx, say(from)), from).await;
                }
            }
        });
        at
    }

    fn cfg(stun: Vec<SocketAddr>) -> Cfg {
        Cfg {
            stun: stun.iter().map(|a| a.to_string()).collect(),
            search: None,
            upnp: true,
            port: 0,
            firewall: false,
            // Other join_net tests in this process open rooms on a driver of their own.
            live: false,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn scripted_stun_answers_that_differ_say_strict() {
        // Each server sees another outside port: a router that maps per destination.
        let s1 = fake_stun(|_| "203.0.113.5:40000".parse().unwrap()).await;
        let s2 = fake_stun(|_| "203.0.113.5:40001".parse().unwrap()).await;
        let r = run_with(&cfg(vec![s1, s2])).await;
        assert_eq!(r.tier, Tier::Strict, "{r:?}");
        assert_eq!((r.stun.asked, r.stun.answered), (2, 2));
        // Both fake servers are at one address (this computer's).
        assert_eq!((r.stun.addresses, r.tell), (1, "one_server"));
        assert!(!r.port.taken && !r.router.mapped && !r.room_open);
        // No port was set: the report names the one the check used (kept for the engine).
        assert!(r.port.wanted >= 1024, "{r:?}");
        // The report holds no address.
        let text = serde_json::to_string(&r).unwrap();
        assert!(
            !text.contains("203.0.113") && !text.contains("127.0.0.1"),
            "{text}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn scripted_stun_answers_from_one_address_that_agree_say_unknown() {
        let s1 = fake_stun(|_| "203.0.113.5:40000".parse().unwrap()).await;
        let s2 = fake_stun(|_| "203.0.113.5:40000".parse().unwrap()).await;
        let r = run_with(&cfg(vec![s1, s2])).await;
        assert_eq!((r.tier, r.tell), (Tier::Unknown, "one_server"), "{r:?}");
        assert_eq!(r.open_by, None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_stun_answer_says_so_within_the_wait() {
        // A server that never answers.
        let quiet = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let t0 = Instant::now();
        let r = run_with(&cfg(vec![quiet.local_addr().unwrap()])).await;
        assert_eq!((r.tier, r.tell), (Tier::Unknown, "no_answer"));
        assert_eq!((r.stun.asked, r.stun.answered), (1, 0));
        assert!(t0.elapsed() < STUN_FOR + Duration::from_secs(2));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_packet_that_comes_back_in_from_outside_says_forwarded() {
        // The "outside" address is this computer's own, at another port: the packet sent to the
        // check's own port there arrives, as on a router that loops a forwarded port back.
        let s1 =
            fake_stun(|from| SocketAddr::new(from.ip(), from.port().wrapping_add(1).max(1024)))
                .await;
        let r = run_with(&cfg(vec![s1])).await;
        assert_eq!(
            (r.tier, r.open_by),
            (Tier::Open, Some("forwarded")),
            "{r:?}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_router_that_answers_upnp_counts_as_open_before_a_room() {
        // The router's own outside address is the one the STUN servers see: no second router.
        let igd = nat::tests::FakeIgd::start("203.0.113.5").await;
        let s1 = fake_stun(|_| "203.0.113.5:40000".parse().unwrap()).await;
        let s2 = fake_stun(|_| "203.0.113.5:40001".parse().unwrap()).await;
        let mut c = cfg(vec![s1, s2]);
        c.search = Some(nat::Search {
            ssdp: igd.ssdp,
            pmp: false,
        });
        let r = run_with(&c).await;
        assert_eq!((r.tier, r.open_by), (Tier::Open, Some("router")), "{r:?}");
        assert!(r.router.upnp && !r.router.pmp && !r.router.mapped && !r.router.shared);
        // Asked, never mapped: the check opens nothing.
        assert_eq!(igd.calls(), vec!["GetExternalIPAddress".to_string()]);
        // With "open a port on my router" off the router is not asked at all.
        let igd2 = nat::tests::FakeIgd::start("203.0.113.5").await;
        c.search = Some(nat::Search {
            ssdp: igd2.ssdp,
            pmp: false,
        });
        c.upnp = false;
        let r = run_with(&c).await;
        assert_eq!(r.tier, Tier::Strict);
        assert!(igd2.calls().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_router_whose_own_address_is_shared_opens_nothing() {
        // The router's outside address is the provider's shared range (CGNAT).
        let igd = nat::tests::FakeIgd::start("100.64.3.9").await;
        let s1 = fake_stun(|_| "203.0.113.5:40000".parse().unwrap()).await;
        let mut c = cfg(vec![s1]);
        c.search = Some(nat::Search {
            ssdp: igd.ssdp,
            pmp: false,
        });
        let r = run_with(&c).await;
        assert!(r.router.upnp && r.router.shared, "{r:?}");
        assert_ne!(r.tier, Tier::Open);
        // A public-looking address that is not the one the internet sees: a second router too.
        let igd = nat::tests::FakeIgd::start("198.51.100.7").await;
        c.search = Some(nat::Search {
            ssdp: igd.ssdp,
            pmp: false,
        });
        let r = run_with(&c).await;
        assert!(r.router.upnp && r.router.shared, "{r:?}");
        assert_ne!(r.tier, Tier::Open);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_port_another_program_holds_is_reported_as_taken() {
        let theirs = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let port = theirs.local_addr().unwrap().port();
        let s1 = fake_stun(|_| "203.0.113.5:40000".parse().unwrap()).await;
        let mut c = cfg(vec![s1]);
        c.port = port;
        let r = run_with(&c).await;
        assert!(r.port.taken, "{r:?}");
        assert_eq!(r.port.wanted, port);
        // The check still ran, from another port.
        assert_eq!(r.stun.answered, 1);
        drop(theirs);
        // Free again: not taken, and the check asked from that very port.
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        let s2 = fake_stun(move |from| {
            seen2.lock().unwrap().push(from.port());
            "203.0.113.5:40000".parse().unwrap()
        })
        .await;
        c.stun = vec![s2.to_string()];
        let r = run_with(&c).await;
        assert!(!r.port.taken, "{r:?}");
        assert!(seen.lock().unwrap().contains(&port));
    }
}
