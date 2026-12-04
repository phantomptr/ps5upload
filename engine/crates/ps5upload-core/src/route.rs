//! Where to dial a console. The home network always comes first: its own (LAN) address. Only
//! when that does not answer and the console is on Tailscale: a port on 127.0.0.1 that the
//! engine's own tailnet node carries to the console's tailnet address (`ps5upload-tailnet`), or,
//! with the system's Tailscale app on this device, the console's tailnet address itself.
//!
//! The engine installs a [`Router`] at start; every place that dials the console asks
//! [`dial`] first: the helper's AVA1 port (`ps5upload-ava1` pool), Remote Play's session
//! (TCP 9295) and stream (UDP 9296). AVA1 still checks the console's pinned key, so a path
//! through the tailnet can never stand in for another console.
//!
//! At home, a console with a USB Ethernet adapter the helper drives (`crate::usbnet`,
//! experimental) may have its AVA1 port dialled at the adapter's address instead, while this
//! computer reaches it there. That is still the home network: [`Via`] stays `Lan` for every
//! home-only check, and [`link_of`] says which of the console's links a connection used.

use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use std::time::Duration;

/// How a console is reached right now.
#[derive(Clone, Debug, PartialEq)]
pub enum Via {
    /// Its own address (the LAN).
    Lan,
    /// The tailnet, peer-to-peer (`latency_ms` from the node's disco pings).
    TailnetDirect { latency_ms: Option<f64> },
    /// The tailnet through a relay (DERP).
    TailnetRelayed,
    /// The tailnet through the system's own Tailscale app on this device (its 100.x address,
    /// dialled directly; the path inside it is the app's to choose).
    System,
}

impl Via {
    /// Not the home network.
    pub fn is_tailnet(&self) -> bool {
        *self != Via::Lan
    }
}

/// How long to wait for `host` (any address form) to answer something that takes `home` at
/// most on the home network: through Tailscale, `tailnet` when that is longer. A relay reached
/// over mobile data took 0.5 to 1.2 s per round trip (#1055), so waits sized for the home
/// network (a 2 s status, a 2 s discovery, a 10 s handshake) ran out on a path that worked.
/// Asks the router, which can probe the home address once (up to about a second): call it from
/// blocking code.
pub fn wait_for(host: &str, home: Duration, tailnet: Duration) -> Duration {
    wait_by(&via(&crate::events::console_host(host)), home, tailnet)
}

/// [`wait_for`] for a known way.
pub fn wait_by(via: &Via, home: Duration, tailnet: Duration) -> Duration {
    if via.is_tailnet() {
        home.max(tailnet)
    } else {
        home
    }
}

/// What to say when something only works on the home network and the console is reached
/// through Tailscale now. `what` is the thing that cannot ("Sending a payload").
pub fn home_only(what: &str) -> String {
    format!(
        "{what} needs your home network. This PS5 is reached through Tailscale right now, \
         which only carries Remote Play and PS5Upload's own connection."
    )
}

/// A console's USB Ethernet adapter as the router knows it (`crate::usbnet`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UsbLink {
    /// Where its AVA1 port answers while it serves; None when it does not serve now.
    pub addr: Option<SocketAddr>,
    /// The link's speed (Mb/s; 0 unknown).
    pub mbps: u32,
    pub chip: String,
}

/// Which of the console's own links a connection went through: the label of a transfer and
/// of a status check. Never a home-network check (that is [`Via`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Link {
    /// The console's own (built-in) network address.
    Console,
    /// Its USB Ethernet adapter, at `mbps` (0 unknown).
    Usb { mbps: u32 },
}

pub trait Router: Send + Sync {
    /// `Some(local)` to dial `local` in place of `host:port`; `None` for the console itself.
    fn dial(&self, host: &str, port: u16, udp: bool) -> Option<SocketAddr>;
    fn via(&self, host: &str) -> Via;
    /// A connection to `to` that [`Router::dial`] gave for `host:port` worked (`ok`) or failed
    /// (could not be opened, or ended under its user): a path that fails is let go at once.
    fn dialed(&self, _host: &str, _port: u16, _to: SocketAddr, _ok: bool) {}
    /// The console's USB adapter, once it has reported one; None for a console without.
    fn usb(&self, _host: &str) -> Option<UsbLink> {
        None
    }
    /// Why the console's AVA1 port is not dialled at its USB adapter now, in words for a log
    /// line ("held back 40 s more after 3 connections through it failed"); None when it is, or
    /// the router knows of no adapter.
    fn usb_why_not(&self, _host: &str) -> Option<String> {
        None
    }
    /// The console did not answer at its home address just now (`what` names the attempt:
    /// "discovery", "pairing", "helper"). Look again now instead of waiting for the next probe:
    /// true when the console is now reached another way, so the caller dials again (#1055: a
    /// phone that had just left Wi-Fi kept dialling the home address).
    fn home_failed(&self, _host: &str, _what: &str) -> bool {
        false
    }
}

static ROUTER: RwLock<Option<Arc<dyn Router>>> = RwLock::new(None);

pub fn install(r: Arc<dyn Router>) {
    *ROUTER.write().unwrap_or_else(|e| e.into_inner()) = Some(r);
}

fn current() -> Option<Arc<dyn Router>> {
    ROUTER.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Where to dial `host:port` (`host` without a port, as `events::console_host` gives it).
pub fn dial(host: &str, port: u16, udp: bool) -> Option<SocketAddr> {
    current()?.dial(host, port, udp)
}

pub fn via(host: &str) -> Via {
    current().map_or(Via::Lan, |r| r.via(host))
}

/// A connection that [`dial_str`] routed (`to`, not the console's own address) worked or not.
/// Unparsable addresses are ignored.
pub fn dialed(host: &str, port: u16, to: &str, ok: bool) {
    let (Some(r), Ok(to)) = (current(), to.parse::<SocketAddr>()) else {
        return;
    };
    r.dialed(host, port, to, ok);
}

/// `host` (no port) did not answer at its home address for `what`: true when the router now
/// sends it another way (dial again with [`dial`]).
pub fn home_failed(host: &str, what: &str) -> bool {
    current().is_some_and(|r| r.home_failed(host, what))
}

/// The console's USB adapter, once it has reported one.
pub fn usb(host: &str) -> Option<UsbLink> {
    current()?.usb(host)
}

/// Why `host`'s AVA1 port is not dialled at its USB adapter now ([`Router::usb_why_not`]).
pub fn usb_why_not(host: &str) -> Option<String> {
    current()?.usb_why_not(host)
}

/// Which link a connection that dialled `dialed` ("ip:port") went through. None for a console
/// that never reported a USB adapter: then it has one link and there is nothing to say.
pub fn link_of(host: &str, dialed: &str) -> Option<Link> {
    let u = usb(host)?;
    Some(match (u.addr, dialed.parse::<SocketAddr>()) {
        (Some(a), Ok(d)) if a == d => Link::Usb { mbps: u.mbps },
        _ => Link::Console,
    })
}

type ChangeHook = Arc<dyn Fn(&str) + Send + Sync>;
static ON_CHANGE: RwLock<Vec<ChangeHook>> = RwLock::new(Vec::new());

/// Told (with the console's host, no port) each time the router starts sending a console
/// another way: home to Tailscale or back. What a connection remembered about the old way (the
/// AVA1 pool's "it does not answer", a session dialled there) is let go then (#1055).
pub fn on_change(f: impl Fn(&str) + Send + Sync + 'static) {
    ON_CHANGE
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .push(Arc::new(f));
}

/// The router sends `host` another way now: tells every [`on_change`] listener.
pub fn changed(host: &str) {
    let hooks = ON_CHANGE.read().unwrap_or_else(|e| e.into_inner()).clone();
    for f in hooks {
        f(host);
    }
}

/// Which way a connection to `host` that dialled `dialed` ("ip:port") went, for a log line: the
/// home network, the console's USB adapter, or Tailscale (this app's own node, or the Tailscale
/// app). Addresses only, never names or keys.
pub fn way(host: &str, dialed: &str) -> &'static str {
    let to = dialed.parse::<SocketAddr>().ok();
    let own = host.parse::<std::net::IpAddr>().ok();
    if to.is_some_and(|t| Some(t.ip()) == own) || to.is_none() {
        return "the home network";
    }
    if link_of(host, dialed).is_some_and(|l| matches!(l, Link::Usb { .. })) {
        return "its USB adapter";
    }
    match via(host) {
        Via::TailnetDirect { .. } => "Tailscale (this app's own, direct)",
        Via::TailnetRelayed => "Tailscale (this app's own, relayed)",
        Via::System => "Tailscale (the Tailscale app)",
        // Routed, yet the router says home now: it changed its mind since the dial.
        Via::Lan if to.is_some_and(|t| t.ip().is_loopback()) => "Tailscale (this app's own)",
        Via::Lan => "another address",
    }
}

/// `host:port` for a dial, through the router when it says so: the AVA1 pool's form.
pub fn dial_str(addr: &str, port: u16) -> String {
    let host = crate::events::console_host(addr);
    match dial(&host, port, false) {
        Some(a) => a.to_string(),
        None => addr.to_string(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    /// Consoles that leave home once a use reports home silent ([`away_after_home_fails`]):
    /// host -> (where the router sends them then, has home failed yet).
    type Away = HashMap<String, (SocketAddr, bool)>;
    static AWAY: Mutex<Option<Away>> = Mutex::new(None);

    /// Test seam for the dial-time fallback (#1055): `host` is dialled at home (None) until a use
    /// calls [`home_failed`] for it; from then on every port goes to `to`. Installs the shared
    /// test router (every test in this crate installs the same one, so they do not race).
    pub(crate) fn away_after_home_fails(host: &str, to: SocketAddr) {
        AWAY.lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(host.to_string(), (to, false));
        install(Arc::new(Fake));
    }

    pub(crate) struct Fake;
    impl Router for Fake {
        fn home_failed(&self, host: &str, _what: &str) -> bool {
            let mut g = AWAY.lock().unwrap();
            match g.as_mut().and_then(|m| m.get_mut(host)) {
                Some(e) => {
                    e.1 = true;
                    true
                }
                None => false,
            }
        }
        fn usb(&self, host: &str) -> Option<UsbLink> {
            (host == "192.0.2.252").then(|| UsbLink {
                addr: Some("198.51.100.9:9120".parse().unwrap()),
                mbps: 2500,
                chip: "RTL8156B".into(),
            })
        }
        fn dial(&self, host: &str, port: u16, udp: bool) -> Option<SocketAddr> {
            if let Some((to, true)) = AWAY
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|m| m.get(host).copied())
            {
                return Some(to);
            }
            (host == "192.0.2.250")
                .then(|| SocketAddr::from(([127, 0, 0, 1], port + if udp { 1000 } else { 0 })))
        }
        fn via(&self, host: &str) -> Via {
            if host == "192.0.2.250" {
                Via::TailnetRelayed
            } else {
                Via::Lan
            }
        }
    }

    #[test]
    fn routes_only_what_the_router_takes() {
        install(Arc::new(Fake));
        assert_eq!(
            dial("192.0.2.250", 9295, false),
            Some("127.0.0.1:9295".parse().unwrap())
        );
        assert_eq!(
            dial("192.0.2.250", 9296, true),
            Some("127.0.0.1:10296".parse().unwrap())
        );
        assert_eq!(dial("192.0.2.251", 9295, false), None);
        assert_eq!(dial_str("192.0.2.250:9120", 9120), "127.0.0.1:9120");
        assert_eq!(dial_str("192.0.2.251:9120", 9120), "192.0.2.251:9120");
        assert_eq!(via("192.0.2.250"), Via::TailnetRelayed);
        // The link label: only for a console with an adapter, and USB only at its address.
        assert_eq!(link_of("192.0.2.251", "192.0.2.251:9120"), None);
        assert_eq!(
            link_of("192.0.2.252", "198.51.100.9:9120"),
            Some(Link::Usb { mbps: 2500 })
        );
        assert_eq!(
            link_of("192.0.2.252", "192.0.2.252:9120"),
            Some(Link::Console)
        );
        assert!(!via("192.0.2.252").is_tailnet());
    }

    /// #1055: waits sized for the home network ran out through a relay that worked. Through
    /// Tailscale a wait is the longer one; at home it stays as it was.
    #[test]
    fn waits_are_longer_only_through_tailscale() {
        install(Arc::new(Fake));
        let (home, tail) = (Duration::from_secs(2), Duration::from_secs(8));
        assert_eq!(wait_for("192.0.2.250", home, tail), tail);
        assert_eq!(wait_for("192.0.2.250:9120", home, tail), tail);
        assert_eq!(wait_for("192.0.2.251", home, tail), home);
        // Never shorter than the home wait.
        assert_eq!(wait_for("192.0.2.250", tail, home), tail);
        assert_eq!(wait_by(&Via::System, home, tail), tail);
        assert_eq!(wait_by(&Via::Lan, home, tail), home);
    }

    #[test]
    fn the_log_names_the_way_each_connection_went() {
        install(Arc::new(Fake));
        assert_eq!(
            way("192.0.2.250", "127.0.0.1:41000"),
            "Tailscale (this app's own, relayed)"
        );
        assert_eq!(way("192.0.2.250", "192.0.2.250:9120"), "the home network");
        assert_eq!(way("192.0.2.252", "198.51.100.9:9120"), "its USB adapter");
        assert_eq!(way("192.0.2.251", "192.0.2.251:9120"), "the home network");
    }

    #[test]
    fn a_way_change_reaches_every_listener() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static SEEN: AtomicUsize = AtomicUsize::new(0);
        on_change(|h| {
            if h == "192.0.2.240" {
                SEEN.fetch_add(1, Ordering::SeqCst);
            }
        });
        changed("192.0.2.240");
        changed("192.0.2.241");
        assert_eq!(SEEN.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_use_that_finds_home_silent_asks_the_router_again() {
        let to: SocketAddr = "127.0.0.1:41000".parse().unwrap();
        away_after_home_fails("192.0.2.249", to);
        // At home until something says home is silent.
        assert_eq!(dial("192.0.2.249", 9302, true), None);
        assert!(home_failed("192.0.2.249", "discovery"));
        assert_eq!(dial("192.0.2.249", 9302, true), Some(to));
        // A console the router has no other way to: still home, and the caller gives up.
        assert!(!home_failed("192.0.2.251", "discovery"));
        assert_eq!(dial("192.0.2.251", 9302, true), None);
    }
}
