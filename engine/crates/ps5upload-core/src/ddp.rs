//! Sony's Device Discovery Protocol — console status, and waking from standby.
//!
//! Adapted from iharosi/ps5-wake (GPL-3.0, as is this project), itself
//! descended from Darryl Sokoloski's ps4-wake.
//!
//! A plain-text, HTTP-shaped protocol over UDP 9302. Two requests:
//!
//! * `SRCH` — any console answers with its identity and whether it is awake
//!   (`200`) or in standby (`620`). No credential needed.
//! * `WAKEUP` — wakes a console in standby. Needs a `user-credential` the user
//!   captures from the PS Remote Play app.
//!
//! Both require "Enable Remote Play" on the console. With it off nothing is
//! listening and every probe times out.
//!
//! Note for anyone reaching for Wake-on-LAN: a PS5 does not wake from a magic
//! packet, on any port or broadcast address. DDP is the only network path.

use std::net::{Ipv4Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::time::Duration;

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};

/// The port the console listens on. `ps5-wake`'s README says 987, but its own
/// source defaults to 9302, and 9302 is the one that answers.
pub const DDP_PORT: u16 = 9302;
/// How long [`probe`] waits for an answer through Tailscale at least.
pub const TAILNET_WAIT: Duration = Duration::from_secs(6);

/// Protocol version string every request carries.
pub const DDP_VERSION: &str = "00030010";

/// What a console said about itself.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DdpStatus {
    /// 200 = awake, 620 = standby. Kept raw so an unknown code is reported
    /// rather than flattened into a guess. 1 is this app's own: the console is on, but seems to
    /// wait on its power loss screen (it answered 3 bytes that name no code).
    pub code: u16,
    pub status_text: String,
    /// The console's MAC without separators. A caller with this never needs to
    /// ask the console for its MAC by another route.
    pub host_id: String,
    pub host_name: String,
    pub host_type: String,
    pub system_version: String,
    pub running_app_name: String,
    pub running_app_titleid: String,
}

/// Parse a DDP reply. Unknown keys are ignored: Sony adds fields between
/// firmware versions, and a strict parser would reject a healthy console.
pub fn parse_reply(text: &str) -> Result<DdpStatus> {
    let mut lines = text.lines();
    let head = lines.next().unwrap_or_default().trim();
    // "HTTP/1.1 200 Ok"
    let mut parts = head.split_whitespace();
    let _proto = parts.next();
    let code: u16 = parts
        .next()
        .and_then(|c| c.parse().ok())
        .ok_or_else(|| anyhow!("not a DDP reply: {head:?}"))?;
    let status_text = parts.collect::<Vec<_>>().join(" ");

    let mut out = DdpStatus {
        code,
        status_text,
        ..Default::default()
    };
    for line in lines {
        let line = line.trim_end_matches('\0').trim();
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim().to_string();
        match key.trim() {
            "host-id" => out.host_id = value,
            "host-name" => out.host_name = value,
            "host-type" => out.host_type = value,
            "system-version" => out.system_version = value,
            "running-app-name" => out.running_app_name = value,
            "running-app-titleid" => out.running_app_titleid = value,
            _ => {}
        }
    }
    Ok(out)
}

/// All a console sent that sat on its "The PS5 was not turned off properly" screen after a power
/// cut, in place of a status (#1386, seen on one console).
const POWER_LOSS_REPLY: [u8; 3] = [0x70, 0xd8, 0x13];
/// The code [`DdpStatus`] carries for [`POWER_LOSS_REPLY`]: ours, the console names none.
pub const CODE_POWER_LOSS_SCREEN: u16 = 1;

/// One datagram as it came: exactly [`POWER_LOSS_REPLY`], or text for [`parse_reply`].
fn read_reply(datagram: &[u8]) -> Result<DdpStatus> {
    if datagram == POWER_LOSS_REPLY {
        return Ok(DdpStatus {
            code: CODE_POWER_LOSS_SCREEN,
            status_text: "Waiting on its power loss screen".into(),
            ..Default::default()
        });
    }
    parse_reply(&String::from_utf8_lossy(datagram))
}

fn resolve(host: &str, port: u16) -> Result<SocketAddr> {
    let bare = crate::events::console_host(host);
    let bare = bare.as_str();
    let found = (bare, port)
        .to_socket_addrs()
        .map_err(|e| anyhow!("resolving {bare}: {e}"))?;
    crate::net::ipv4_first(found).ok_or_else(|| anyhow!("{bare} resolved to nothing"))
}

/// Ask a console to identify itself.
///
/// The trailing NUL is deliberate: a SRCH is sent with it and a WAKEUP without,
/// matching `ps5-wake`. The asymmetry looks like an oversight but the console
/// may depend on it, so it is preserved rather than tidied.
pub fn probe(host: &str, timeout: Duration) -> Result<DdpStatus> {
    // Home first; a console away on Tailscale answers discovery there too (UDP 9302 is on its
    // tailnet allow-list), which Remote Play's readiness check needs (`route`).
    let bare = crate::events::console_host(host);
    let bare = bare.as_str();
    let routed = crate::route::dial(bare, DDP_PORT, true);
    // Through Tailscale the question and its answer cross a relay that can take over a second
    // each way from a phone on mobile data (#1055: the answer came in 1.8 s once, and the 2 s
    // Remote Play's start waited ran out the other times).
    let away_wait = timeout.max(TAILNET_WAIT);
    let addr = match routed {
        Some(a) => {
            crate::clog!(
                Debug,
                "rp",
                "ddp: {bare}: asking through {} at {a}",
                crate::route::way(bare, &a.to_string())
            );
            a
        }
        None => resolve(host, DDP_PORT)?,
    };
    let t0 = std::time::Instant::now();
    let first_wait = if routed.is_some() { away_wait } else { timeout };
    match probe_at(addr, first_wait) {
        Err(home) if routed.is_none() => {
            // No answer at home: the router looks again now (#1055: the phone had just left the
            // home Wi-Fi), and a console it now sends through Tailscale is asked there.
            let Some(away) = crate::route::home_failed(bare, "discovery")
                .then(|| crate::route::dial(bare, DDP_PORT, true))
                .flatten()
            else {
                return Err(home);
            };
            crate::clog!(
                Info,
                "rp",
                "ddp: {bare}: no answer at home in {} ms; asking through Tailscale ({away})",
                t0.elapsed().as_millis()
            );
            probe_at(away, away_wait).map_err(|e| {
                crate::clog!(
                    Info,
                    "rp",
                    "ddp: {bare}: no answer through Tailscale either: {e:#}"
                );
                anyhow!("{home:#}; through Tailscale: {e:#}")
            })
        }
        Err(e) if routed.is_some() => Err(anyhow!(
            "through Tailscale, waited {} s: {e:#}",
            first_wait.as_secs()
        )),
        r => r,
    }
}

/// [`probe`] at one address, as it is (no routing): a local mapping of the engine's tailnet
/// node, for the Connection check.
pub fn probe_at(addr: SocketAddr, timeout: Duration) -> Result<DdpStatus> {
    let pkt = format!("SRCH * HTTP/1.1\ndevice-discovery-protocol-version:{DDP_VERSION}\n\0");
    let sockets = send_every_way(pkt.as_bytes(), addr, true, &mut Vec::new());
    if sockets.is_empty() {
        let what = format!("could not send SRCH to {addr} on any network");
        // The system's own reason stays in the chain: a VPN or a firewall that refuses it is not
        // a console that says nothing (#1450).
        let again = UdpSocket::bind("0.0.0.0:0").and_then(|s| s.send_to(pkt.as_bytes(), addr));
        return Err(match again {
            Err(e) => anyhow::Error::new(e).context(what),
            Ok(_) => anyhow!(what),
        });
    }
    ask_again(
        sockets,
        addr,
        timeout,
        PROBE_RESEND_EVERY,
        PROBE_RESENDS,
        || send_every_way(pkt.as_bytes(), addr, true, &mut Vec::new()),
    )
    .ok_or_else(|| {
        anyhow!(
            "no reply from {addr}. A console only answers when \
             Remote Play is enabled in its settings."
        )
    })
}

/// How long [`find_all`] listens at most: a console answers in milliseconds, and asking goes again
/// twice in that time.
pub const FIND_WAIT: Duration = Duration::from_secs(2);

/// Every PS5 on this machine's own networks that answers discovery, by its address: awake or in
/// rest mode, jailbroken or not, with no helper needed. The question [`probe_at`] already sends to
/// a known console's subnet, sent to each of this machine's subnets instead. Only for a search
/// someone asked for. A network that takes no broadcast (iOS without the permission, some VPNs)
/// is skipped. Blocking, for up to `wait`.
pub fn find_all(wait: Duration) -> Vec<(Ipv4Addr, DdpStatus)> {
    let ways: Vec<(Ipv4Addr, SocketAddr)> = lan_broadcasts()
        .into_iter()
        .map(|(local, bcast)| (local, SocketAddr::from((bcast, DDP_PORT))))
        .collect();
    find_at(&ways, wait, PROBE_RESEND_EVERY)
}

/// [`find_all`] from each `(local address, where to ask)`, asking again every `every`.
fn find_at(
    ways: &[(Ipv4Addr, SocketAddr)],
    wait: Duration,
    every: Duration,
) -> Vec<(Ipv4Addr, DdpStatus)> {
    let pkt = format!("SRCH * HTTP/1.1\ndevice-discovery-protocol-version:{DDP_VERSION}\n\0");
    let sockets: Vec<(UdpSocket, SocketAddr)> = ways
        .iter()
        .filter_map(|(local, to)| {
            let s = UdpSocket::bind((*local, 0)).ok()?;
            s.set_broadcast(true).ok()?;
            s.set_nonblocking(true).ok()?;
            Some((s, *to))
        })
        .collect();
    let mut found: Vec<(Ipv4Addr, DdpStatus)> = Vec::new();
    if sockets.is_empty() {
        return found;
    }
    let start = std::time::Instant::now();
    let mut asked = 0u32;
    let mut buf = [0u8; 4096];
    while start.elapsed() < wait {
        if asked <= PROBE_RESENDS && start.elapsed() >= every * asked {
            for (s, to) in &sockets {
                let _ = s.send_to(pkt.as_bytes(), to);
            }
            asked += 1;
        }
        for (s, _) in &sockets {
            while let Ok((n, from)) = s.recv_from(&mut buf) {
                let std::net::IpAddr::V4(ip) = from.ip() else {
                    continue;
                };
                if found.iter().any(|(known, _)| *known == ip) {
                    continue;
                }
                match parse_reply(&String::from_utf8_lossy(&buf[..n])) {
                    Ok(st) if st.host_type.eq_ignore_ascii_case("PS5") => found.push((ip, st)),
                    _ => {}
                }
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    found
}

/// This machine's private IPv4 addresses, each with its subnet's broadcast address.
fn lan_broadcasts() -> Vec<(Ipv4Addr, Ipv4Addr)> {
    let mut out: Vec<(Ipv4Addr, Ipv4Addr)> = Vec::new();
    for iface in if_addrs::get_if_addrs().unwrap_or_default() {
        let if_addrs::IfAddr::V4(v4) = &iface.addr else {
            continue;
        };
        if let Some(b) = lan_broadcast(v4.ip, v4.netmask) {
            if !out.iter().any(|(l, _)| *l == v4.ip) {
                out.push((v4.ip, b));
            }
        }
    }
    out
}

/// The broadcast address of `local`'s subnet when that is a home or office network: a private or
/// link-local address, and a mask that is neither a whole /15 or wider nor a single link.
fn lan_broadcast(local: Ipv4Addr, mask: Ipv4Addr) -> Option<Ipv4Addr> {
    let m = u32::from(mask);
    if !(local.is_private() || local.is_link_local()) || !(2..=16).contains(&m.count_zeros()) {
        return None;
    }
    Some(Ipv4Addr::from(u32::from(local) | !m))
}

/// SRCH is one UDP datagram: on Wi-Fi it, or its answer, can simply be lost, and one lost packet
/// must not read as "the PS5 does not answer". So it goes again this often, this many more times,
/// all within the caller's wait.
const PROBE_RESEND_EVERY: Duration = Duration::from_millis(500);
const PROBE_RESENDS: u32 = 2;

/// Waits for the console's answer within `timeout`, asking again with `send` every `every`.
fn ask_again(
    mut sockets: Vec<UdpSocket>,
    addr: SocketAddr,
    timeout: Duration,
    every: Duration,
    resends: u32,
    mut send: impl FnMut() -> Vec<UdpSocket>,
) -> Option<DdpStatus> {
    let end = std::time::Instant::now() + timeout;
    for _ in 0..resends {
        if end.saturating_duration_since(std::time::Instant::now()) <= every {
            break;
        }
        if let Some(s) = first_reply(&sockets, addr, every) {
            return Some(s);
        }
        sockets.extend(send());
    }
    first_reply(
        &sockets,
        addr,
        end.saturating_duration_since(std::time::Instant::now()),
    )
}

/// Sends `pkt` to `addr` every way this machine can reach it: from the default route, and
/// from each local interface on the console's subnet (unicast, plus that subnet's broadcast
/// when `broadcast` or the unicast send failed). Returns the sockets that sent something, and
/// writes down in `tries` what the system said to each.
///
/// Why: a machine on Wi-Fi and Ethernet at once routes by its default interface, and a PS5 in
/// rest mode was measured not answering over Wi-Fi at all ("Host is down", no ARP reply) while
/// answering 620 on the same LAN over Ethernet. Sending only by the default route made both
/// consoles look switched off.
fn send_every_way(
    pkt: &[u8],
    addr: SocketAddr,
    broadcast: bool,
    tries: &mut Vec<SendTry>,
) -> Vec<UdpSocket> {
    let mut out = Vec::new();
    let mut send = |s: &UdpSocket, from: Option<Ipv4Addr>, to: SocketAddr| {
        let r = s.send_to(pkt, to);
        let ok = r.is_ok();
        tries.push(SendTry {
            from: from.or_else(|| routed_from(to)).map(|a| a.to_string()),
            to: to.to_string(),
            bytes: r.as_ref().ok().copied(),
            error: r.err().map(|e| e.to_string()),
        });
        ok
    };
    if let Ok(s) = UdpSocket::bind("0.0.0.0:0") {
        if send(&s, None, addr) {
            out.push(s);
        }
    }
    if let SocketAddr::V4(v4) = addr {
        for (local, bcast) in local_ipv4_on_subnet_of(*v4.ip()) {
            let Ok(s) = UdpSocket::bind((local, 0)) else {
                continue;
            };
            let unicast = send(&s, Some(local), addr);
            let mut sent = unicast;
            if broadcast || !unicast {
                let _ = s.set_broadcast(true);
                sent |= send(&s, Some(local), (bcast, DDP_PORT).into());
            }
            if sent {
                out.push(s);
            }
        }
    }
    out
}

/// One datagram handed to the system, and what it said.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendTry {
    /// This computer's address it leaves from; empty when the system has no way there.
    pub from: Option<String>,
    pub to: String,
    /// The bytes the system took. It can still drop them before they leave.
    pub bytes: Option<usize>,
    pub error: Option<String>,
}

impl std::fmt::Display for SendTry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let from = self.from.as_deref().unwrap_or("no address");
        write!(f, "{from} -> {}: ", self.to)?;
        match (&self.error, self.bytes) {
            (Some(e), _) => write!(f, "{e}"),
            (None, n) => write!(f, "{} bytes", n.unwrap_or(0)),
        }
    }
}

/// The address the system's own routes send from towards `to`. Nothing is sent.
fn routed_from(to: SocketAddr) -> Option<Ipv4Addr> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect(to).ok()?;
    match s.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(a) if !a.is_unspecified() => Some(a),
        _ => None,
    }
}

/// Waits up to `timeout` for the console at `addr` to answer on any of `sockets`, and parses
/// the first reply. Only the console's own reply counts, not another console's answer to a
/// broadcast or a stray datagram.
fn first_reply(sockets: &[UdpSocket], addr: SocketAddr, timeout: Duration) -> Option<DdpStatus> {
    let until = std::time::Instant::now() + timeout;
    for s in sockets {
        s.set_nonblocking(true).ok()?;
    }
    let mut buf = [0u8; 4096];
    loop {
        for s in sockets {
            while let Ok((n, from)) = s.recv_from(&mut buf) {
                if from.ip() == addr.ip() {
                    if let Ok(st) = read_reply(&buf[..n]) {
                        return Some(st);
                    }
                }
            }
        }
        if std::time::Instant::now() >= until {
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// This machine's IPv4 addresses on the same subnet as `dst`, with that subnet's broadcast
/// address, one per interface that is up.
#[cfg(unix)]
fn local_ipv4_on_subnet_of(dst: Ipv4Addr) -> Vec<(Ipv4Addr, Ipv4Addr)> {
    let mut out = Vec::new();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `head` with a list we only read and then free once.
    if unsafe { libc::getifaddrs(&mut head) } != 0 {
        return out;
    }
    let mut cur = head;
    while !cur.is_null() {
        // SAFETY: `cur` is a node of the list getifaddrs returned, not yet freed.
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;
        let up = ifa.ifa_flags & (libc::IFF_UP as libc::c_uint) != 0;
        let loopback = ifa.ifa_flags & (libc::IFF_LOOPBACK as libc::c_uint) != 0;
        if !up || loopback || ifa.ifa_addr.is_null() || ifa.ifa_netmask.is_null() {
            continue;
        }
        // SAFETY: both pointers are non-null and point at sockaddrs owned by the list.
        let (fam, addr, mask) = unsafe {
            (
                (*ifa.ifa_addr).sa_family as i32,
                std::ptr::read_unaligned(ifa.ifa_addr as *const libc::sockaddr_in),
                std::ptr::read_unaligned(ifa.ifa_netmask as *const libc::sockaddr_in),
            )
        };
        if fam != libc::AF_INET {
            continue;
        }
        let local = Ipv4Addr::from(u32::from_be(addr.sin_addr.s_addr));
        let mask = Ipv4Addr::from(u32::from_be(mask.sin_addr.s_addr));
        if let Some(b) = same_subnet_broadcast(local, mask, dst) {
            if !out.iter().any(|(l, _)| *l == local) {
                out.push((local, b));
            }
        }
    }
    // SAFETY: `head` came from a successful getifaddrs and is freed exactly once.
    unsafe { libc::freeifaddrs(head) };
    out
}

/// Windows: an adapter that is down is listed too; binding to its address fails, and
/// [`send_every_way`] goes on with the next.
#[cfg(not(unix))]
fn local_ipv4_on_subnet_of(dst: Ipv4Addr) -> Vec<(Ipv4Addr, Ipv4Addr)> {
    let mut out: Vec<(Ipv4Addr, Ipv4Addr)> = Vec::new();
    for iface in if_addrs::get_if_addrs().unwrap_or_default() {
        let if_addrs::IfAddr::V4(v4) = &iface.addr else {
            continue;
        };
        if v4.ip.is_loopback() || out.iter().any(|(l, _)| *l == v4.ip) {
            continue;
        }
        if let Some(b) = same_subnet_broadcast(v4.ip, v4.netmask, dst) {
            out.push((v4.ip, b));
        }
    }
    out
}

/// The broadcast address of `local`/`mask` when `dst` is on that subnet; `None` otherwise, or
/// for a mask too wide or too narrow to be a LAN (/0, /31, /32).
fn same_subnet_broadcast(local: Ipv4Addr, mask: Ipv4Addr, dst: Ipv4Addr) -> Option<Ipv4Addr> {
    let (l, m, d) = (u32::from(local), u32::from(mask), u32::from(dst));
    if m == 0 || m.count_zeros() < 2 || (l & m) != (d & m) || l == d {
        return None;
    }
    Some(Ipv4Addr::from(l | !m))
}

/// `EHOSTDOWN` ("Host is down"): the console gave no ARP reply. std has no `ErrorKind` for it.
/// Seen on a Mac whose default route was Wi-Fi while both consoles slept, so callers treat it
/// like a timeout (ask DDP why), not as a broken helper.
pub fn host_is_down(io: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        io.raw_os_error() == Some(libc::EHOSTDOWN)
    }
    #[cfg(not(unix))]
    {
        let _ = io;
        false
    }
}

/// The DDP code of a console in rest mode (`HTTP/1.1 620 Server Standby`).
pub const CODE_STANDBY: u16 = 620;
/// The DDP code of an awake console (`HTTP/1.1 200 Ok`).
pub const CODE_AWAKE: u16 = 200;

/// Where a console stands, power-wise, as the engine reports it (`power` in a status failure).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Power {
    /// DDP answered 200.
    Awake,
    /// DDP answered 620: rest mode with its network features on.
    Rest,
    /// Nothing answered, neither DDP nor TCP: off, on another network, or in rest mode with
    /// its network features off (the three look the same from here).
    Unreachable,
}

impl Power {
    /// The wire spelling: `"awake"`, `"rest"`, `"unreachable"`.
    pub fn as_str(self) -> &'static str {
        match self {
            Power::Awake => "awake",
            Power::Rest => "rest",
            Power::Unreachable => "unreachable",
        }
    }
}

/// The budget of [`standby_probe`] on a failure path: short, because it only runs after a
/// connection already failed, and a sleeping console must not slow the answer much.
pub const STANDBY_PROBE_BUDGET: Duration = Duration::from_millis(800);
/// How many SRCH datagrams [`standby_probe`] sends within its budget (UDP can drop one).
pub const STANDBY_PROBE_SENDS: u32 = 2;

/// Asks a console for its DDP status with `sends` SRCH datagrams spread over `budget`.
/// `Some(code)` is the first reply's code (200 awake, 620 rest mode,
/// [`CODE_POWER_LOSS_SCREEN`]); `None` is no reply at all, or a host that does not resolve. Never an error: callers use it only to explain a
/// failure they already have. Blocking.
pub fn standby_probe(host: &str, budget: Duration, sends: u32) -> Option<u16> {
    let r = standby_probe_inner(host, budget, sends);
    crate::clog!(
        Trace,
        "wake",
        "ddp: {host}: standby probe ({sends} send(s), {} ms): {}",
        budget.as_millis(),
        r.map_or("no answer".to_string(), |c| format!("DDP {c}"))
    );
    r
}

fn standby_probe_inner(host: &str, budget: Duration, sends: u32) -> Option<u16> {
    // A console reached through Tailscale is asked there (#1055): its home address says nothing
    // away from home, and "no answer" there read as "off or on another network".
    let bare = crate::events::console_host(host);
    let bare = bare.as_str();
    if let Some(away) = crate::route::dial(bare, DDP_PORT, true) {
        return probe_at(away, budget).ok().map(|s| s.code);
    }
    let addr = resolve(host, DDP_PORT).ok()?;

    let pkt = format!("SRCH * HTTP/1.1\ndevice-discovery-protocol-version:{DDP_VERSION}\n\0");
    let sends = sends.max(1);
    let slice = (budget / sends).max(Duration::from_millis(1));
    for _ in 0..sends {
        let sockets = send_every_way(pkt.as_bytes(), addr, true, &mut Vec::new());
        if sockets.is_empty() {
            return None;
        }
        if let Some(s) = first_reply(&sockets, addr, slice) {
            return Some(s.code);
        }
    }
    None
}

/// Wake a console in standby.
///
/// `credential` is the `user-credential` from the PS Remote Play app's own
/// traffic; there is no way to derive it here, and a console ignores a WAKEUP
/// carrying the wrong one. A successful return means the system took the datagram and nothing
/// more: a console that wakes answers `200 Ok`, but only seconds later.
///
/// It is sent [`WAKE_SENDS`] times, [`WAKE_GAP`] apart, the first before this returns and the
/// rest in the background, and the sockets stay open meanwhile. One datagram was not seen on the
/// wire on a Windows PC with many adapters and four filter drivers although the send succeeded
/// (#1386), while a status question to the same console, whose socket waits for the answer, was.
/// Why is not known: the same datagram sent once by hand from a socket closed 6 ms later did go
/// out. A console that is already awake ignores the repeats.
pub fn wake(host: &str, credential: &str) -> Result<()> {
    wake_tries(host, credential).map(|_| ())
}

/// How often a WAKEUP is sent, and how far apart.
pub const WAKE_SENDS: u32 = 4;
pub const WAKE_GAP: Duration = Duration::from_millis(600);

/// [`wake`], and what the system said to each datagram of the first round.
pub fn wake_tries(host: &str, credential: &str) -> Result<Vec<SendTry>> {
    if credential.trim().is_empty() {
        return Err(anyhow!(
            "a user-credential is required to wake a console; capture it from \
             the PS Remote Play app"
        ));
    }
    let addr = resolve(host, DDP_PORT)?;

    // Byte-for-byte the WAKEUP verified to wake these consoles. Two details matter and both were wrong before:
    // `model:w` (not `m`), and the trailing NUL — the datagram carries the
    // formatted string *plus* its terminator (`len + 1` bytes). Without the
    // NUL the console's standby responder reads past the datagram and stops
    // answering discovery entirely, rather than waking.
    let pkt = format!(
        "WAKEUP * HTTP/1.1\nclient-type:vr\nauth-type:R\nmodel:w\napp-type:r\n\
         user-credential:{}\ndevice-discovery-protocol-version:{DDP_VERSION}\n\0",
        credential.trim()
    );
    // Every way the console can be reached, like a SRCH (see `send_every_way`). The
    // credential goes to the subnet's broadcast only from an interface whose unicast send
    // failed: it stays off the rest of the LAN whenever it can.
    send_wake(pkt.into_bytes(), addr, WAKE_GAP)
}

fn send_wake(pkt: Vec<u8>, addr: SocketAddr, gap: Duration) -> Result<Vec<SendTry>> {
    let mut tries = Vec::new();
    let sent = send_every_way(&pkt, addr, false, &mut tries);
    // Never the credential: only where it went, and what the system said.
    let said = |tries: &[SendTry]| {
        let each: Vec<_> = tries.iter().map(|t| t.to_string()).collect();
        each.join("; ")
    };
    if sent.is_empty() {
        let why = said(&tries);
        crate::clog!(Info, "wake", "ddp: {addr}: WAKEUP not sent: {why}");
        return Err(anyhow!(
            "could not send WAKEUP to {addr}: no network on this computer reaches it ({why})"
        ));
    }
    // In every log, not only the detailed one: where it went is the first question when a PS5
    // stays asleep (#1386).
    crate::clog!(
        Info,
        "wake",
        "ddp: {addr}: WAKEUP 1 of {WAKE_SENDS} handed to the system: {}",
        said(&tries)
    );
    let again = move || {
        // Kept open to the end: closing one can drop what it still has to send.
        let mut open = sent;
        for n in 2..=WAKE_SENDS {
            std::thread::sleep(gap);
            let mut tries = Vec::new();
            open.extend(send_every_way(&pkt, addr, false, &mut tries));
            crate::clog!(
                Debug,
                "wake",
                "ddp: {addr}: WAKEUP {n} of {WAKE_SENDS}: {}",
                said(&tries)
            );
        }
        std::thread::sleep(gap);
    };
    if let Err(e) = std::thread::Builder::new()
        .name("ddp-wake".into())
        .spawn(again)
    {
        crate::clog!(Warn, "wake", "ddp: {addr}: WAKEUP sent once only: {e}");
    }
    Ok(tries)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A real reply from a PS5.
    const AWAKE: &str = "HTTP/1.1 200 Ok\nhost-id:A0B1C2D3E4F5\nhost-type:PS5\n\
host-name:Living Room PS5\nhost-request-port:997\n\
device-discovery-protocol-version:00030010\nsystem-version:09600004\n";

    #[test]
    fn reads_a_real_awake_reply() {
        let s = parse_reply(AWAKE).unwrap();
        assert_eq!(s.code, 200);
        assert_eq!(s.status_text, "Ok");
        assert_eq!(s.host_name, "Living Room PS5");
        assert_eq!(s.host_type, "PS5");
        assert_eq!(s.system_version, "09600004");
    }

    #[test]
    fn the_host_id_is_the_mac_without_separators() {
        // Discovery already carries the MAC, and works whether or not the
        // payload is running — so nothing else needs to look it up.
        let s = parse_reply(AWAKE).unwrap();
        assert_eq!(s.host_id, "A0B1C2D3E4F5");
        assert_eq!(s.host_id.len(), 12);
    }

    #[test]
    fn reads_a_standby_reply_and_the_running_game() {
        let s = parse_reply(
            "HTTP/1.1 620 Server Standby\nhost-id:F5E4D3C2B1A0\nhost-type:PS5\n\
             running-app-name:Black Myth: Wukong\nrunning-app-titleid:PPSA23226\n",
        )
        .unwrap();
        assert_eq!(s.code, 620);
        assert_eq!(s.status_text, "Server Standby");
        // A colon inside the value must survive: split on the FIRST colon only.
        assert_eq!(s.running_app_name, "Black Myth: Wukong");
        assert_eq!(s.running_app_titleid, "PPSA23226");
    }

    #[test]
    fn an_unknown_code_is_reported_rather_than_guessed() {
        let s = parse_reply("HTTP/1.1 500 Kaboom\n").unwrap();
        assert_eq!(s.code, 500);
    }

    #[test]
    fn tolerates_unknown_keys_and_trailing_nuls() {
        // Sony adds fields between firmware versions.
        let s = parse_reply("HTTP/1.1 200 Ok\nsomething-new:42\nhost-name:PS5\0\n").unwrap();
        assert_eq!(s.host_name, "PS5");
        assert_eq!(s.code, 200);
    }

    #[test]
    fn refuses_garbage_instead_of_inventing_a_status() {
        assert!(parse_reply("").is_err());
        assert!(parse_reply("hello there\n").is_err());
    }

    /// #1386: a PS5 on its "not turned off properly" screen answers three bytes. Only exactly
    /// those are read as that; every other odd answer stays an error.
    #[test]
    fn the_answer_of_the_power_loss_screen_is_its_own_state() {
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = console.local_addr().unwrap();
        let answering = std::thread::spawn(move || {
            let mut buf = [0u8; 256];
            let (_, from) = console.recv_from(&mut buf).unwrap();
            console.send_to(&[0x70, 0xd8, 0x13], from).unwrap();
        });
        let s = probe_at(addr, Duration::from_secs(10)).unwrap();
        answering.join().unwrap();
        assert_eq!(s.code, CODE_POWER_LOSS_SCREEN);
        assert!(s.host_id.is_empty());
        for odd in [
            &[0x70, 0xd8][..],
            &[0x70, 0xd8, 0x13, 0x00],
            &[0x70, 0xd8, 0x14],
            &[0x13, 0xd8, 0x70],
            b"",
        ] {
            assert!(read_reply(odd).is_err(), "{odd:02x?}");
        }
        assert_eq!(read_reply(AWAKE.as_bytes()).unwrap().code, CODE_AWAKE);
    }

    /// #1386: one datagram got lost on the way out of a Windows PC.
    #[test]
    fn a_wake_is_sent_again_and_says_where_it_went() {
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        console
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let addr = console.local_addr().unwrap();
        let tries = send_wake(b"WAKEUP\0".to_vec(), addr, Duration::from_millis(5)).unwrap();
        assert_eq!(tries.len(), 1, "{tries:?}");
        assert_eq!(tries[0].from.as_deref(), Some("127.0.0.1"));
        assert_eq!(tries[0].bytes, Some(7));
        assert_eq!(
            tries[0].to_string(),
            format!("127.0.0.1 -> {addr}: 7 bytes")
        );
        let mut buf = [0u8; 64];
        for _ in 0..WAKE_SENDS {
            let n = console.recv(&mut buf).unwrap();
            assert_eq!(&buf[..n], b"WAKEUP\0");
        }
        console
            .set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        assert!(console.recv(&mut buf).is_err(), "no more than WAKE_SENDS");
    }

    /// A send the system refuses is an error with its reason, never "sent".
    #[test]
    fn a_wake_that_cannot_leave_is_an_error() {
        // An IPv4 socket has no way to an IPv6 address, on every system.
        let addr: SocketAddr = "[2001:db8::1]:9302".parse().unwrap();
        let e = send_wake(b"WAKEUP\0".to_vec(), addr, Duration::ZERO).unwrap_err();
        let e = format!("{e:#}");
        assert!(e.contains("no network on this computer reaches it"), "{e}");
        assert!(e.contains("no address -> [2001:db8::1]:9302: "), "{e}");
    }

    #[test]
    fn the_console_subnet_picks_the_interface_and_its_broadcast() {
        let ip = |s: &str| s.parse::<Ipv4Addr>().unwrap();
        let m24 = ip("255.255.255.0");
        assert_eq!(
            same_subnet_broadcast(ip("192.0.2.199"), m24, ip("192.0.2.99")),
            Some(ip("192.0.2.255"))
        );
        // Another subnet, the console itself, and point-to-point masks are not routes to it.
        assert_eq!(
            same_subnet_broadcast(ip("10.0.0.2"), m24, ip("192.0.2.99")),
            None
        );
        assert_eq!(
            same_subnet_broadcast(ip("192.0.2.99"), m24, ip("192.0.2.99")),
            None
        );
        for m in ["255.255.255.255", "255.255.255.254", "0.0.0.0"] {
            assert_eq!(
                same_subnet_broadcast(ip("192.0.2.1"), ip(m), ip("192.0.2.99")),
                None
            );
        }
        assert_eq!(
            same_subnet_broadcast(ip("10.1.2.3"), ip("255.255.0.0"), ip("10.1.200.4")),
            Some(ip("10.1.255.255"))
        );
    }

    #[test]
    fn a_srch_reaches_a_local_responder_and_only_its_reply_counts() {
        // A fake console on loopback answers like a sleeping PS5.
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = console.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut b = [0u8; 512];
            let (_, from) = console.recv_from(&mut b).unwrap();
            console
                .send_to(b"HTTP/1.1 620 Server Standby\nhost-type:PS5\n", from)
                .unwrap();
        });
        let socks = send_every_way(b"SRCH * HTTP/1.1\n\0", addr, true, &mut Vec::new());
        assert!(!socks.is_empty());
        let st = first_reply(&socks, addr, Duration::from_secs(2)).unwrap();
        assert_eq!(st.code, CODE_STANDBY);
        t.join().unwrap();
    }

    /// #1055: the phone had just left the home Wi-Fi. Discovery got no answer at home, the router
    /// then said the console is reached through Tailscale, and discovery asks there at once
    /// instead of reporting "the PS5 does not answer on the network".
    #[test]
    fn discovery_with_no_answer_at_home_asks_the_way_the_router_finds() {
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        let away = console.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut b = [0u8; 512];
            let (_, from) = console.recv_from(&mut b).unwrap();
            console
                .send_to(b"HTTP/1.1 200 Ok\nhost-type:PS5\n", from)
                .unwrap();
        });
        // TEST-NET: nothing answers at "home".
        crate::route::tests::away_after_home_fails("192.0.2.248", away);
        let st = probe("192.0.2.248", Duration::from_millis(600)).expect("answered away");
        assert_eq!(st.code, 200);
        t.join().unwrap();
        // A console the router has no other way to: the home error, as before.
        let e = probe("192.0.2.247", Duration::from_millis(300)).unwrap_err();
        assert!(!format!("{e:#}").contains("Tailscale"), "{e:#}");
    }

    /// #1055: through a relay from a phone on mobile data the answer took close to 2 s, and
    /// Remote Play's start asked with a 2 s wait. Through Tailscale discovery waits
    /// [`TAILNET_WAIT`] at least, whatever the caller's home-sized wait.
    #[test]
    fn discovery_through_tailscale_waits_for_a_slow_relay() {
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        let away = console.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut b = [0u8; 512];
            let (_, from) = console.recv_from(&mut b).unwrap();
            // Slower than the caller's wait (300 ms), well within the Tailscale one (6 s), with
            // room for a slow runner that wakes this thread late.
            std::thread::sleep(Duration::from_millis(700));
            console
                .send_to(b"HTTP/1.1 200 Ok\nhost-type:PS5\n", from)
                .unwrap();
        });
        crate::route::tests::away_after_home_fails("192.0.2.244", away);
        let st = probe("192.0.2.244", Duration::from_millis(300)).expect("a slow relay answers");
        assert_eq!(st.code, 200);
        t.join().unwrap();
    }

    /// #1055: after a failed connection the AVA1 pool asks DDP whether the console rests. A
    /// console the router sends through Tailscale is asked there, not at its home address.
    #[test]
    fn the_standby_probe_goes_the_way_the_router_says() {
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        let away = console.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut b = [0u8; 512];
            let (_, from) = console.recv_from(&mut b).unwrap();
            console
                .send_to(b"HTTP/1.1 620 Server Standby\nhost-type:PS5\n", from)
                .unwrap();
        });
        crate::route::tests::away_after_home_fails("192.0.2.245", away);
        assert!(crate::route::home_failed("192.0.2.245", "test"));
        assert_eq!(
            standby_probe("192.0.2.245", Duration::from_millis(800), 2),
            Some(CODE_STANDBY)
        );
        t.join().unwrap();
    }

    #[test]
    fn only_home_and_office_networks_are_asked() {
        let ip = |s: &str| s.parse::<Ipv4Addr>().unwrap();
        let m24 = ip("255.255.255.0");
        assert_eq!(
            lan_broadcast(ip("192.168.1.20"), m24),
            Some(ip("192.168.1.255"))
        );
        assert_eq!(
            lan_broadcast(ip("10.1.2.3"), ip("255.255.0.0")),
            Some(ip("10.1.255.255"))
        );
        // Loopback, a public address, Tailscale, a point-to-point link, a /8.
        for (a, m) in [
            ("127.0.0.1", "255.0.0.0"),
            ("203.0.113.9", "255.255.255.0"),
            ("100.101.4.7", "255.255.255.255"),
            ("10.8.0.2", "255.255.255.255"),
            ("10.1.2.3", "255.0.0.0"),
        ] {
            assert_eq!(lan_broadcast(ip(a), ip(m)), None, "{a}");
        }
    }

    /// Two consoles answer one question (one of them only the second time it is asked), a PS4 and
    /// noise do not count, and a network that takes no send is skipped.
    #[test]
    fn a_search_lists_every_ps5_that_answers_once() {
        fn responder(ip: &str, skip: usize, reply: &'static [u8]) -> SocketAddr {
            let s = UdpSocket::bind((ip, 0)).unwrap();
            let at = s.local_addr().unwrap();
            s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            std::thread::spawn(move || {
                let mut b = [0u8; 512];
                let mut n = 0;
                while let Ok((len, from)) = s.recv_from(&mut b) {
                    assert!(b[..len].starts_with(b"SRCH * HTTP/1.1\n") && b[len - 1] == 0);
                    n += 1;
                    if n > skip {
                        let _ = s.send_to(reply, from);
                    }
                }
            });
            at
        }
        let lo = Ipv4Addr::LOCALHOST;
        let ways = [
            (lo, responder("127.0.0.1", 0, AWAKE.as_bytes())),
            // Not an address of this machine: the bind fails, the others still go.
            (
                Ipv4Addr::new(192, 0, 2, 1),
                SocketAddr::from(([192, 0, 2, 255], DDP_PORT)),
            ),
        ];
        let got = find_at(
            &ways,
            Duration::from_millis(900),
            Duration::from_millis(100),
        );
        assert_eq!(got.len(), 1, "asked three times, listed once: {got:?}");
        assert_eq!(got[0].0, lo);
        assert_eq!(got[0].1.host_id, "A0B1C2D3E4F5");

        let late = responder(
            "127.0.0.1",
            1,
            b"HTTP/1.1 620 Server Standby\nhost-type:PS5\nhost-name:Office\n",
        );
        let got = find_at(
            &[(lo, late)],
            Duration::from_millis(900),
            Duration::from_millis(100),
        );
        assert_eq!(got[0].1.code, CODE_STANDBY);
        for other in [&b"HTTP/1.1 200 Ok\nhost-type:PS4\n"[..], &b"hello"[..]] {
            let to = responder("127.0.0.1", 0, other);
            let got = find_at(
                &[(lo, to)],
                Duration::from_millis(300),
                Duration::from_millis(100),
            );
            assert!(got.is_empty(), "{got:?}");
        }
        assert!(find_at(&[], Duration::from_secs(5), Duration::from_millis(100)).is_empty());
    }

    /// One lost datagram: the first SRCH gets no answer, the next does.
    #[test]
    fn a_lost_search_is_asked_again_within_the_wait() {
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = console.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut b = [0u8; 512];
            let _lost = console.recv_from(&mut b).unwrap();
            let (_, from) = console.recv_from(&mut b).unwrap();
            console
                .send_to(b"HTTP/1.1 200 Ok\nhost-type:PS5\n", from)
                .unwrap();
        });
        let send = || {
            let s = UdpSocket::bind("127.0.0.1:0").unwrap();
            s.send_to(b"SRCH", addr).unwrap();
            vec![s]
        };
        let st = ask_again(
            send(),
            addr,
            Duration::from_secs(2),
            Duration::from_millis(100),
            2,
            send,
        )
        .expect("the second one is answered");
        assert_eq!(st.code, 200);
        t.join().unwrap();
    }

    #[test]
    fn nothing_answering_still_ends_when_the_wait_does() {
        let quiet = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = quiet.local_addr().unwrap();
        let t0 = std::time::Instant::now();
        let mut sends = 0;
        let r = ask_again(
            Vec::new(),
            addr,
            Duration::from_millis(1500),
            Duration::from_millis(100),
            2,
            || {
                sends += 1;
                Vec::new()
            },
        );
        assert!(r.is_none());
        // Both resends fit well inside the wait even when timers run late on a slow runner.
        assert_eq!(sends, 2);
        // Ends with the wait, not long after it. The bound is generous because a throttled
        // runner (macOS background priority) was measured taking over 6 s for this 1.5 s wait.
        assert!(t0.elapsed() < Duration::from_secs(30));
    }

    #[test]
    fn waking_without_a_credential_is_refused_up_front() {
        // The console silently ignores a credential-less WAKEUP, so refusing
        // here is the only way the caller learns what is missing.
        assert!(wake("192.168.1.50", "").is_err());
        assert!(wake("192.168.1.50", "   ").is_err());
    }
}
