//! The router's port for internet play: UPnP-IGD first, then PCP / NAT-PMP. The mapped address is
//! one more candidate (a peer whose own NAT is strict can still reach it). Best effort, within
//! [`BUDGET`]: a router that says nothing costs a join nothing.
//!
//! Both sides use it: the host's engine while an internet room is open (rtc.rs), and a guest that
//! joins through its own engine (bridge.rs) for as long as that join lasts, so one open side is
//! enough. Only ever for the engine's own UDP port, with a lease ([`LEASE`]) renewed at half of
//! it, and taken off the router when the room or the join ends ([`keep`]) and when the engine
//! stops ([`release_all`]).
//!
//! IPv6 has no port to map (a public address is the same inside and out), but a home router's
//! firewall drops what nobody inside asked for. Where the router speaks PCP it is asked to let
//! the engine's port in ([`pinhole`]); where it does not, both ends sending at once (ICE) opens
//! it as before.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::num::NonZeroU16;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::LazyLock;
use std::time::Duration;

use igd_next::aio::tokio::Tokio;
use igd_next::aio::Gateway;
use igd_next::{PortMappingProtocol, SearchOptions};

/// How long a mapping may take to make.
#[cfg(not(test))]
pub(crate) const BUDGET: Duration = Duration::from_secs(2);
/// The self-tests' fake router is on this machine and answers in milliseconds, but a throttled
/// test runner (the release's stress run) can starve the search past 2 s: more time there only.
#[cfg(test)]
pub(crate) const BUDGET: Duration = Duration::from_secs(5);
/// The lease asked for; renewed at half of it.
pub(crate) const LEASE: Duration = Duration::from_secs(3600);
/// How the mapping shows on the router's page.
const DESCRIPTION: &str = "PS5Upload Play Together";

/// Where to look for a router.
#[derive(Clone, Debug)]
pub(crate) struct Search {
    /// SSDP's multicast address (a test points it at its fake router).
    pub ssdp: SocketAddr,
    /// Try NAT-PMP / PCP when UPnP finds nothing.
    pub pmp: bool,
}

impl Default for Search {
    fn default() -> Self {
        Search {
            ssdp: "239.255.255.250:1900".parse().expect("address"),
            pmp: true,
        }
    }
}

pub(crate) enum Via {
    Upnp {
        gateway: Box<Gateway<Tokio>>,
        lease: u32,
    },
    Pmp(Box<crab_nat::PortMapping>),
}

/// A port held open on the router for `local`.
pub(crate) struct Mapping {
    pub local: SocketAddr,
    pub external: SocketAddr,
    pub via: Via,
}

impl Mapping {
    pub(crate) fn how(&self) -> &'static str {
        match self.via {
            Via::Upnp { .. } => "upnp",
            Via::Pmp(_) => "nat-pmp",
        }
    }
}

/// Maps `local` (an IPv4 address on this computer and the ICE socket's port) on the router: UPnP
/// first, then NAT-PMP / PCP, each within [`BUDGET`]. (Together in one budget the second was never
/// asked: a UPnP search that finds nothing takes all of it.)
pub(crate) async fn map(local: SocketAddr, search: &Search) -> Option<Mapping> {
    let IpAddr::V4(ip) = local.ip() else {
        return None;
    };
    // (The tests' fake router is on loopback.)
    if (ip.is_loopback() && !cfg!(test)) || ip.is_unspecified() {
        return None;
    }
    let mut r = within(upnp(local, search.ssdp)).await;
    if r.is_none() && search.pmp {
        r = within(pmp(local)).await;
    }
    if let Some(m) = &r {
        crate::log_at!(
            Info,
            "together",
            "join: internet port mapped on the router by {} (port {}){}",
            m.how(),
            m.external.port(),
            if super::rtc::outside_shared(m.external.ip()) {
                ", but its outside address is not the internet's: another router or the provider's shared address is in front"
            } else {
                ""
            }
        );
    } else {
        // Info: the first question when a friend can't connect (#822).
        crate::log_at!(
            Info,
            "together",
            "join: no router mapping for the internet port (no UPnP or NAT-PMP answered)"
        );
    }
    r
}

async fn within<T>(f: impl std::future::Future<Output = Option<T>>) -> Option<T> {
    tokio::time::timeout(BUDGET, f).await.ok().flatten()
}

/// The UPnP search from `local`'s address to `ssdp`, within BUDGET. (SearchOptions is
/// non-exhaustive: built from its defaults.)
fn search_opts(local: SocketAddr, ssdp: SocketAddr) -> SearchOptions {
    let mut opts = SearchOptions::default();
    opts.bind_addr = SocketAddr::new(local.ip(), 0);
    opts.broadcast_address = ssdp;
    opts.timeout = Some(BUDGET);
    opts.single_search_timeout = Some(BUDGET);
    // igd-next trusts no router address on loopback; the self-tests' fake router lives there.
    #[cfg(test)]
    opts.allowed_gateway_ips
        .push(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));
    opts
}

async fn upnp(local: SocketAddr, ssdp: SocketAddr) -> Option<Mapping> {
    let opts = search_opts(local, ssdp);
    let gateway = igd_next::aio::tokio::search_gateway(opts).await.ok()?;
    let ext_ip = gateway.get_external_ip().await.ok()?;
    if ext_ip.is_unspecified() {
        return None;
    }
    // The same port outside as inside, when the router allows: then the host candidate and the
    // mapped one differ only in the address.
    let mut lease = LEASE.as_secs() as u32;
    let mut r = gateway
        .add_port(
            PortMappingProtocol::UDP,
            local.port(),
            local,
            lease,
            DESCRIPTION,
        )
        .await;
    if matches!(r, Err(igd_next::AddPortError::OnlyPermanentLeasesSupported)) {
        lease = 0; // removed on close
        r = gateway
            .add_port(
                PortMappingProtocol::UDP,
                local.port(),
                local,
                lease,
                DESCRIPTION,
            )
            .await;
    }
    r.ok()?;
    Some(Mapping {
        local,
        external: SocketAddr::new(ext_ip, local.port()),
        via: Via::Upnp {
            gateway: Box::new(gateway),
            lease,
        },
    })
}

/// The router as NAT-PMP and PCP reach it: the subnet's first address (a home router nearly always
/// is), from the interface `local` is on.
pub(crate) fn gateway_guess(local: Ipv4Addr) -> Option<Ipv4Addr> {
    if_addrs::get_if_addrs().ok()?.into_iter().find_map(|i| {
        let if_addrs::IfAddr::V4(v4) = i.addr else {
            return None;
        };
        (v4.ip == local).then(|| first_host(v4.ip, v4.netmask))?
    })
}

fn first_host(ip: Ipv4Addr, mask: Ipv4Addr) -> Option<Ipv4Addr> {
    let m = u32::from(mask);
    if m.leading_ones() > 30 {
        return None;
    }
    let gw = Ipv4Addr::from((u32::from(ip) & m) + 1);
    (gw != ip).then_some(gw)
}

async fn pmp(local: SocketAddr) -> Option<Mapping> {
    let IpAddr::V4(ip) = local.ip() else {
        return None;
    };
    let gw = gateway_guess(ip)?;
    let port = NonZeroU16::new(local.port())?;
    let timeout_config = Some(pmp_timeouts());
    let m = crab_nat::PortMapping::new(
        gw.into(),
        local.ip(),
        crab_nat::InternetProtocol::Udp,
        port,
        crab_nat::PortMappingOptions {
            external_port: Some(port),
            lifetime_seconds: Some(LEASE.as_secs() as u32),
            timeout_config,
        },
    )
    .await
    .ok()?;
    let ext_ip = match m.mapping_type() {
        crab_nat::PortMappingType::Pcp { external_ip, .. } => external_ip,
        crab_nat::PortMappingType::NatPmp => IpAddr::V4(
            crab_nat::natpmp::external_address(gw.into(), timeout_config)
                .await
                .ok()?,
        ),
    };
    Some(Mapping {
        local,
        external: SocketAddr::new(ext_ip, m.external_port().get()),
        via: Via::Pmp(Box::new(m)),
    })
}

/// Renews the lease (a permanent UPnP one needs nothing). False when the router no longer takes
/// it.
pub(crate) async fn renew(m: &mut Mapping) -> bool {
    let local = m.local;
    let ext = m.external.port();
    match &mut m.via {
        Via::Upnp { lease: 0, .. } => true,
        Via::Upnp { gateway, lease } => tokio::time::timeout(
            BUDGET,
            gateway.add_port(PortMappingProtocol::UDP, ext, local, *lease, DESCRIPTION),
        )
        .await
        .is_ok_and(|r| r.is_ok()),
        Via::Pmp(p) => tokio::time::timeout(BUDGET, p.renew())
            .await
            .is_ok_and(|r| r.is_ok()),
    }
}

/// Takes the mapping off the router.
pub(crate) async fn remove(m: Mapping) {
    let ext = m.external.port();
    let ok = match m.via {
        Via::Upnp { gateway, .. } => {
            tokio::time::timeout(BUDGET, gateway.remove_port(PortMappingProtocol::UDP, ext))
                .await
                .is_ok_and(|r| r.is_ok())
        }
        Via::Pmp(p) => tokio::time::timeout(BUDGET, p.try_drop())
            .await
            .is_ok_and(|r| r.is_ok()),
    };
    crate::log_at!(
        Debug,
        "together",
        "join: internet port mapping removed from the router: {ok}"
    );
}

/// What the router said without being asked to change anything: its outside address by UPnP
/// and by NAT-PMP (None: no answer).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Seen {
    pub upnp: Option<IpAddr>,
    pub pmp: Option<IpAddr>,
}

/// Asks the router whether it answers UPnP or NAT-PMP at all, within [`BUDGET`]. Read-only:
/// nothing is mapped (the connection check runs with no room open).
pub(crate) async fn ask(local: SocketAddr, search: &Search) -> Seen {
    let IpAddr::V4(ip) = local.ip() else {
        return Seen::default();
    };
    if (ip.is_loopback() && !cfg!(test)) || ip.is_unspecified() {
        return Seen::default();
    }
    let upnp = async {
        let opts = search_opts(local, search.ssdp);
        let gateway = igd_next::aio::tokio::search_gateway(opts).await.ok()?;
        gateway.get_external_ip().await.ok()
    };
    let pmp = async {
        if !search.pmp {
            return None;
        }
        let gw = gateway_guess(ip)?;
        crab_nat::natpmp::external_address(gw.into(), Some(pmp_timeouts()))
            .await
            .ok()
            .map(IpAddr::V4)
    };
    let (upnp, pmp) = tokio::join!(
        tokio::time::timeout(BUDGET, upnp),
        tokio::time::timeout(BUDGET, pmp)
    );
    Seen {
        upnp: upnp.ok().flatten(),
        pmp: pmp.ok().flatten(),
    }
}

fn pmp_timeouts() -> crab_nat::TimeoutConfig {
    crab_nat::TimeoutConfig {
        initial_timeout: Duration::from_millis(250),
        max_retries: 2,
        max_retry_timeout: Some(Duration::from_millis(750)),
    }
}

// ── IPv6: the router's firewall ──────────────────────────────────────────────────────────────────

/// Asks the router (PCP only: UPnP's IPv6 firewall control is not something the UPnP crate in
/// use speaks, and NAT-PMP is IPv4 only) to let the internet reach `local`, a public IPv6 address
/// of this computer and the engine's UDP port. None: no PCP router, or it said no.
pub(crate) async fn pinhole(local: SocketAddr) -> Option<crab_nat::PortMapping> {
    let IpAddr::V6(ip) = local.ip() else {
        return None;
    };
    if super::rtc::outside_shared(local.ip()) {
        return None; // never for a link-local or unique-local address
    }
    let port = NonZeroU16::new(local.port())?;
    let (gw, scope) = v6_gateway().await?;
    let m = tokio::time::timeout(
        BUDGET,
        crab_nat::PortMapping::new(
            crab_nat::GatewayAddress::IpV6(gw, scope),
            IpAddr::V6(ip),
            crab_nat::InternetProtocol::Udp,
            port,
            crab_nat::PortMappingOptions {
                external_port: Some(port),
                lifetime_seconds: Some(LEASE.as_secs() as u32),
                timeout_config: Some(pmp_timeouts()),
            },
        ),
    )
    .await
    .ok()?
    .ok()?;
    crate::log_at!(
        Info,
        "together",
        "join: the router lets IPv6 in on the internet port (PCP)"
    );
    Some(m)
}

/// The IPv6 router this computer sends to by default, with the interface's index when the
/// address is link-local (it nearly always is). From the system's own route table, read with the
/// system's own tool: there is no call for it that every platform has.
async fn v6_gateway() -> Option<(Ipv6Addr, Option<u32>)> {
    if cfg!(test) {
        return None; // the tests never ask the real network
    }
    let r = tokio::time::timeout(
        Duration::from_millis(1500),
        tokio::task::spawn_blocking(v6_gateway_blocking),
    )
    .await
    .ok()?
    .ok()??;
    let scope = match r.1 {
        Scope::None => None,
        Scope::Index(i) => Some(i),
        Scope::Name(n) => Some(
            if_addrs::get_if_addrs()
                .ok()?
                .into_iter()
                .find(|i| i.name == n)?
                .index?,
        ),
    };
    // A link-local router can only be reached with its interface named.
    if (r.0.segments()[0] & 0xffc0) == 0xfe80 && scope.is_none() {
        return None;
    }
    Some((r.0, scope))
}

/// Which interface a route goes out on, as the system's tool says it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Scope {
    None,
    Index(u32),
    Name(String),
}

fn v6_gateway_blocking() -> Option<(Ipv6Addr, Scope)> {
    let run = |cmd: &str, args: &[&str]| -> Option<String> {
        let mut c = std::process::Command::new(cmd);
        c.args(args)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000); // no console window
        }
        let out = c.output().ok()?;
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    };
    if cfg!(target_os = "macos") {
        route_bsd(&run("/sbin/route", &["-n", "get", "-inet6", "default"])?)
    } else if cfg!(target_os = "linux") {
        route_linux(&run("ip", &["-6", "route", "show", "default"])?)
    } else if cfg!(windows) {
        route_windows(&run("netsh", &["interface", "ipv6", "show", "route"])?)
    } else {
        None
    }
}

/// An address as a route table prints it, maybe with `%interface` behind it.
fn v6_with_zone(s: &str) -> Option<(Ipv6Addr, Scope)> {
    let (a, zone) = match s.split_once('%') {
        Some((a, z)) => (a, Some(z)),
        None => (s, None),
    };
    let ip: Ipv6Addr = a.parse().ok()?;
    Some((
        ip,
        match zone {
            Some(z) => match z.parse::<u32>() {
                Ok(i) => Scope::Index(i),
                Err(_) => Scope::Name(z.to_string()),
            },
            None => Scope::None,
        },
    ))
}

/// `route -n get -inet6 default`: a `gateway:` line and an `interface:` line.
pub(crate) fn route_bsd(text: &str) -> Option<(Ipv6Addr, Scope)> {
    let field = |k: &str| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix(k).map(|v| v.trim().to_string()))
    };
    let (ip, zone) = v6_with_zone(&field("gateway:")?)?;
    Some((
        ip,
        match (zone, field("interface:")) {
            (Scope::None, Some(i)) if !i.is_empty() => Scope::Name(i),
            (z, _) => z,
        },
    ))
}

/// `ip -6 route show default`: `default via <address> dev <interface> …`.
pub(crate) fn route_linux(text: &str) -> Option<(Ipv6Addr, Scope)> {
    text.lines().find_map(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.first() != Some(&"default") {
            return None;
        }
        let after = |k: &str| f.iter().position(|x| *x == k).and_then(|i| f.get(i + 1));
        let (ip, zone) = v6_with_zone(after("via")?)?;
        Some((
            ip,
            match (zone, after("dev")) {
                (Scope::None, Some(d)) => Scope::Name(d.to_string()),
                (z, _) => z,
            },
        ))
    })
}

/// `netsh interface ipv6 show route`: the row of `::/0`, whose next two columns are the
/// interface's index and the router (the words before it change with the system's language; these
/// do not).
pub(crate) fn route_windows(text: &str) -> Option<(Ipv6Addr, Scope)> {
    text.lines().find_map(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        let i = f.iter().position(|x| *x == "::/0")?;
        let idx: u32 = f.get(i + 1)?.parse().ok()?;
        let (ip, zone) = v6_with_zone(f.get(i + 2)?)?;
        Some((
            ip,
            match zone {
                Scope::None => Scope::Index(idx),
                z => z,
            },
        ))
    })
}

// ── Keeping a mapping for as long as it is wanted ───────────────────────────────────────────────

/// What a keeper tells whoever started it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Change {
    /// The first try is over, mapped or not.
    Asked,
    /// The router holds `external` for `local`.
    Mapped {
        external: SocketAddr,
        local: SocketAddr,
        how: &'static str,
    },
    /// The mapping is gone (the router no longer renews it, or the keeper ended).
    Lost,
    /// The router lets IPv6 in on the engine's port (PCP), or no longer does.
    Pinhole(bool),
}

/// Keepers running now, and the signal that ends them all ([`release_all`]).
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static STOP: LazyLock<tokio::sync::watch::Sender<u64>> =
    LazyLock::new(|| tokio::sync::watch::channel(0).0);

struct Running;
impl Running {
    fn new() -> Running {
        ACTIVE.fetch_add(1, Ordering::SeqCst);
        Running
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Keeps the router open for the engine's UDP port while `want` says so: `v4` (the socket toward
/// the home network) mapped within the budget, each of `v6` (public IPv6 sockets) let through
/// the router's firewall where it speaks PCP, both renewed at half the lease, and everything taken
/// off the router at the end: when `want` turns false, when its sender is dropped (a guest's join
/// ended), or when the engine stops ([`release_all`]).
pub(crate) async fn keep(
    v4: Option<SocketAddr>,
    v6: Vec<SocketAddr>,
    search: Search,
    mut want: tokio::sync::watch::Receiver<bool>,
    on: impl Fn(Change),
) {
    let _running = Running::new();
    let mut stop = STOP.subscribe();
    let told = |m: &Mapping| Change::Mapped {
        external: m.external,
        local: m.local,
        how: m.how(),
    };
    let mut m = match v4 {
        Some(a) => map(a, &search).await,
        None => None,
    };
    on(Change::Asked);
    if let Some(mm) = &m {
        on(told(mm));
    }
    let v6: Vec<SocketAddr> = if search.pmp { v6 } else { Vec::new() };
    let mut holes = Vec::new();
    for a in &v6 {
        if let Some(h) = pinhole(*a).await {
            holes.push(h);
        }
    }
    if !v6.is_empty() {
        on(Change::Pinhole(!holes.is_empty()));
    }
    loop {
        tokio::select! {
            r = want.changed() => {
                if r.is_err() || !*want.borrow() {
                    break;
                }
            }
            _ = stop.changed() => break,
            _ = tokio::time::sleep(LEASE / 2) => {
                match &mut m {
                    Some(mm) => {
                        if !renew(mm).await {
                            m = None;
                            on(Change::Lost);
                        }
                    }
                    None => {
                        if let Some(a) = v4 {
                            m = map(a, &search).await;
                        }
                        if let Some(mm) = &m {
                            on(told(mm));
                        }
                    }
                }
                if !v6.is_empty() {
                    let mut kept = Vec::new();
                    for mut h in holes.drain(..) {
                        if tokio::time::timeout(BUDGET, h.renew()).await.is_ok_and(|r| r.is_ok()) {
                            kept.push(h);
                        }
                    }
                    holes = kept;
                    if holes.is_empty() {
                        for a in &v6 {
                            if let Some(h) = pinhole(*a).await {
                                holes.push(h);
                            }
                        }
                    }
                    on(Change::Pinhole(!holes.is_empty()));
                }
            }
        }
    }
    if let Some(mm) = m {
        remove(mm).await;
    }
    for h in holes {
        let _ = tokio::time::timeout(BUDGET, h.try_drop()).await;
    }
    on(Change::Lost);
    if !v6.is_empty() {
        on(Change::Pinhole(false));
    }
}

/// The engine is stopping: every mapping it holds is taken off the router now (each within the
/// budget), so no port stays open behind it until its lease runs out.
pub(crate) async fn release_all() {
    if ACTIVE.load(Ordering::SeqCst) == 0 {
        return;
    }
    STOP.send_modify(|n| *n += 1);
    let until = tokio::time::Instant::now() + BUDGET + Duration::from_millis(500);
    while ACTIVE.load(Ordering::SeqCst) > 0 && tokio::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn the_router_is_guessed_as_the_subnets_first_address() {
        let ip = |s: &str| s.parse::<Ipv4Addr>().unwrap();
        assert_eq!(
            first_host(ip("192.168.1.37"), ip("255.255.255.0")),
            Some(ip("192.168.1.1"))
        );
        assert_eq!(
            first_host(ip("10.0.5.9"), ip("255.255.0.0")),
            Some(ip("10.0.0.1"))
        );
        assert_eq!(first_host(ip("10.0.0.1"), ip("255.255.255.0")), None);
        assert_eq!(first_host(ip("10.0.0.7"), ip("255.255.255.255")), None);
    }

    /// A router on this computer that answers SSDP and IGD's SOAP calls, and records them.
    pub(crate) struct FakeIgd {
        pub ssdp: SocketAddr,
        pub calls: Arc<Mutex<Vec<String>>>,
    }

    const DESC: &str = r#"<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0"><device>
<deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>
<deviceList><device><deviceType>urn:schemas-upnp-org:device:WANDevice:1</deviceType>
<deviceList><device><deviceType>urn:schemas-upnp-org:device:WANConnectionDevice:1</deviceType>
<serviceList><service>
<serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
<serviceId>urn:upnp-org:serviceId:WANIPConn1</serviceId>
<SCPDURL>/scpd.xml</SCPDURL><controlURL>/ctl</controlURL><eventSubURL>/evt</eventSubURL>
</service></serviceList></device></deviceList></device></deviceList></device></root>"#;

    fn scpd() -> String {
        let arg =
            |n: &str| format!("<argument><name>{n}</name><direction>in</direction></argument>");
        let add = [
            "NewRemoteHost",
            "NewExternalPort",
            "NewProtocol",
            "NewInternalPort",
            "NewInternalClient",
            "NewEnabled",
            "NewPortMappingDescription",
            "NewLeaseDuration",
        ]
        .map(arg)
        .concat();
        let del = ["NewRemoteHost", "NewExternalPort", "NewProtocol"]
            .map(arg)
            .concat();
        format!(
            r#"<?xml version="1.0"?><scpd xmlns="urn:schemas-upnp-org:service-1-0"><actionList>
<action><name>AddPortMapping</name><argumentList>{add}</argumentList></action>
<action><name>DeletePortMapping</name><argumentList>{del}</argumentList></action>
<action><name>GetExternalIPAddress</name><argumentList><argument><name>NewExternalIPAddress</name><direction>out</direction></argument></argumentList></action>
</actionList></scpd>"#
        )
    }

    fn soap(inner: &str) -> String {
        format!(
            r#"<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>{inner}</s:Body></s:Envelope>"#
        )
    }

    impl FakeIgd {
        pub(crate) async fn start(external_ip: &'static str) -> FakeIgd {
            use axum::routing::{get, post};
            let calls = Arc::new(Mutex::new(Vec::new()));
            let http = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let http_addr = http.local_addr().unwrap();
            let c = calls.clone();
            let app = axum::Router::new()
                .route("/desc.xml", get(|| async { DESC }))
                .route("/scpd.xml", get(|| async { scpd() }))
                .route(
                    "/ctl",
                    post(move |headers: axum::http::HeaderMap, body: String| {
                        let c = c.clone();
                        async move {
                            let action = headers
                                .get("soapaction")
                                .and_then(|v| v.to_str().ok())
                                .and_then(|v| v.trim_matches('"').rsplit('#').next())
                                .unwrap_or("")
                                .to_string();
                            let field = |n: &str| {
                                body.split(&format!("<{n}>"))
                                    .nth(1)
                                    .and_then(|r| r.split(&format!("</{n}>")).next())
                                    .unwrap_or("")
                                    .to_string()
                            };
                            let line = match action.as_str() {
                                "AddPortMapping" => format!(
                                    "add {} {} {}:{} lease={}",
                                    field("NewProtocol"),
                                    field("NewExternalPort"),
                                    field("NewInternalClient"),
                                    field("NewInternalPort"),
                                    field("NewLeaseDuration")
                                ),
                                "DeletePortMapping" => format!(
                                    "delete {} {}",
                                    field("NewProtocol"),
                                    field("NewExternalPort")
                                ),
                                a => a.to_string(),
                            };
                            c.lock().unwrap().push(line);
                            let ns = "urn:schemas-upnp-org:service:WANIPConnection:1";
                            soap(&match action.as_str() {
                                "GetExternalIPAddress" => format!(
                                    r#"<u:GetExternalIPAddressResponse xmlns:u="{ns}"><NewExternalIPAddress>{external_ip}</NewExternalIPAddress></u:GetExternalIPAddressResponse>"#
                                ),
                                a => format!(r#"<u:{a}Response xmlns:u="{ns}"></u:{a}Response>"#),
                            })
                        }
                    }),
                );
            tokio::spawn(async move {
                let _ = axum::serve(http, app).await;
            });
            let udp = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let ssdp = udp.local_addr().unwrap();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                while let Ok((n, from)) = udp.recv_from(&mut buf).await {
                    if !String::from_utf8_lossy(&buf[..n]).starts_with("M-SEARCH") {
                        continue;
                    }
                    let answer = format!(
                        "HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=120\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nUSN: uuid:fake::urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nLOCATION: http://{http_addr}/desc.xml\r\n\r\n"
                    );
                    let _ = udp.send_to(answer.as_bytes(), from).await;
                }
            });
            FakeIgd { ssdp, calls }
        }

        pub(crate) fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn upnp_maps_the_ice_port_renews_and_removes_it() {
        let igd = FakeIgd::start("198.51.100.7").await;
        // An address that is not loopback (map() leaves loopback alone); the fake router is asked
        // from 127.0.0.1 regardless, since the search binds to the address given.
        let local: SocketAddr = "127.0.0.1:41234".parse().unwrap();
        let mut m = upnp(local, igd.ssdp).await.expect("mapped");
        assert_eq!(m.external, "198.51.100.7:41234".parse().unwrap());
        assert_eq!(m.how(), "upnp");
        assert!(renew(&mut m).await);
        remove(m).await;
        let calls = igd.calls();
        let lease = LEASE.as_secs();
        assert_eq!(
            calls,
            vec![
                "GetExternalIPAddress".to_string(),
                format!("add UDP 41234 127.0.0.1:41234 lease={lease}"),
                format!("add UDP 41234 127.0.0.1:41234 lease={lease}"),
                "delete UDP 41234".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn no_router_costs_at_most_the_budget() {
        // An SSDP address nobody answers on: nothing mapped, and quickly.
        let quiet = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let t0 = std::time::Instant::now();
        let s = Search {
            ssdp: quiet.local_addr().unwrap(),
            pmp: false,
        };
        assert!(map("192.0.2.10:5000".parse().unwrap(), &s).await.is_none());
        assert!(t0.elapsed() < BUDGET + Duration::from_secs(1));
    }

    #[tokio::test]
    async fn a_first_way_that_takes_all_its_time_leaves_the_second_its_own() {
        let slow = within(async {
            tokio::time::sleep(BUDGET * 2).await;
            Some(1)
        });
        let t0 = std::time::Instant::now();
        assert_eq!(slow.await, None);
        assert!(t0.elapsed() >= BUDGET);
        assert_eq!(within(async { Some(2) }).await, Some(2));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_router_is_asked_without_mapping_anything() {
        let igd = FakeIgd::start("198.51.100.7").await;
        let s = Search {
            ssdp: igd.ssdp,
            pmp: false,
        };
        let seen = ask("127.0.0.1:41235".parse().unwrap(), &s).await;
        assert_eq!(seen.upnp, Some("198.51.100.7".parse().unwrap()));
        assert_eq!(seen.pmp, None);
        assert_eq!(igd.calls(), vec!["GetExternalIPAddress".to_string()]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_kept_mapping_is_told_and_removed_when_no_longer_wanted() {
        let _turn = crate::join_net::rtc::ROUTER_TURN.lock().await;
        let igd = FakeIgd::start("198.51.100.7").await;
        let s = Search {
            ssdp: igd.ssdp,
            pmp: false,
        };
        let local: SocketAddr = "127.0.0.1:41236".parse().unwrap();
        let said = Arc::new(Mutex::new(Vec::new()));
        let (want, rx) = tokio::sync::watch::channel(true);
        let said2 = said.clone();
        let task = tokio::spawn(keep(Some(local), Vec::new(), s, rx, move |c| {
            said2.lock().unwrap().push(c)
        }));
        for _ in 0..(BUDGET.as_millis() / 10 + 200) {
            if said.lock().unwrap().len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            *said.lock().unwrap(),
            vec![
                Change::Asked,
                Change::Mapped {
                    external: "198.51.100.7:41236".parse().unwrap(),
                    local,
                    how: "upnp"
                }
            ]
        );
        // The sender going away (a guest's join ended) is as good as "no longer wanted".
        drop(want);
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("the keeper ends")
            .unwrap();
        assert_eq!(said.lock().unwrap().last(), Some(&Change::Lost));
        assert_eq!(
            igd.calls().last().map(String::as_str),
            Some("delete UDP 41236")
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_engine_stopping_takes_every_mapping_off_the_router() {
        let _turn = crate::join_net::rtc::ROUTER_TURN.lock().await;
        let igd = FakeIgd::start("198.51.100.7").await;
        let s = Search {
            ssdp: igd.ssdp,
            pmp: false,
        };
        let (_want, rx) = tokio::sync::watch::channel(true);
        let task = tokio::spawn(keep(
            Some("127.0.0.1:41237".parse().unwrap()),
            Vec::new(),
            s,
            rx,
            |_| {},
        ));
        for _ in 0..(BUDGET.as_millis() / 10 + 200) {
            if igd.calls().iter().any(|c| c.starts_with("add UDP 41237")) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        release_all().await;
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("the keeper ends")
            .unwrap();
        assert!(
            igd.calls().contains(&"delete UDP 41237".to_string()),
            "{:?}",
            igd.calls()
        );
    }

    #[tokio::test]
    async fn no_pinhole_is_asked_for_an_address_the_internet_cannot_reach() {
        for a in ["[fe80::1]:5000", "[fd00::5]:5000", "[::1]:5000"] {
            assert!(pinhole(a.parse().unwrap()).await.is_none(), "{a}");
        }
    }

    #[test]
    fn the_ipv6_router_is_read_from_each_systems_route_table() {
        let ip = |s: &str| s.parse::<Ipv6Addr>().unwrap();
        let mac = "   route to: default\ndestination: default\n       mask: default\n    gateway: fe80::1213:31ff:fe2a:9c70%en0\n  interface: en0\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>\n";
        assert_eq!(
            route_bsd(mac),
            Some((ip("fe80::1213:31ff:fe2a:9c70"), Scope::Name("en0".into())))
        );
        assert_eq!(
            route_bsd("    gateway: fe80::1\n  interface: en7\n"),
            Some((ip("fe80::1"), Scope::Name("en7".into())))
        );
        assert_eq!(
            route_bsd("route: writing to routing socket: not in table\n"),
            None
        );
        assert_eq!(
            route_linux("default via fe80::1 dev wlan0 proto ra metric 600 pref medium\n"),
            Some((ip("fe80::1"), Scope::Name("wlan0".into())))
        );
        assert_eq!(route_linux(""), None);
        assert_eq!(route_linux("default dev tun0 metric 1024\n"), None);
        let win = "Publish  Type      Met  Prefix                    Idx  Gateway/Interface Name\n-------  --------  ---  ------------------------  ---  ------------------------\nNo       Manual    256  ::/0                       12  fe80::1213:31ff:fe2a:9c70\nNo       System    256  ::1/128                     1  Loopback Pseudo-Interface 1\n";
        assert_eq!(
            route_windows(win),
            Some((ip("fe80::1213:31ff:fe2a:9c70"), Scope::Index(12)))
        );
        // Another language's words in the first columns change nothing.
        assert_eq!(
            route_windows("Nein     Manuell   256  ::/0                       7  fe80::1\n"),
            Some((ip("fe80::1"), Scope::Index(7)))
        );
        assert_eq!(
            route_windows("No  System  256  ::1/128  1  Loopback\n"),
            None
        );
    }
}
