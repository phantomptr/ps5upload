//! The engine's own tailnet node (Settings › Tailscale), the system's Tailscale app, and "use
//! the tailnet when away".
//!
//! * Settings and keys live in `<data>/tailnet-app/` (`settings.json`, the core's
//!   `tailnet-state.json`). The auth key is used once and never stored.
//! * Consoles put on Tailscale ("Put this PS5 on Tailscale", `tailnet_api.rs`) are remembered
//!   with their tailnet address in `consoles.json`, keyed by their LAN address.
//! * The home network always comes first. A prober checks every remembered console's LAN
//!   address (TCP 9120) every few seconds while a tailnet way exists. Only when the LAN does not
//!   answer and the console is on the tailnet does [`ps5upload_core::route`] send the helper
//!   (9120), Remote Play (9295/TCP, 9296/UDP), pairing (9295/UDP) and discovery (9302/UDP) to its tailnet address:
//!   through local mappings of the engine's own node (`builtin`), or straight to the 100.x
//!   address when the system's Tailscale app carries this device (`system`, see
//!   `tailnet_system.rs`).
//! * Everything about the decision stays in memory: `GET /api/tailnet/route?addr=` explains it.
//!   One log line and one `tailnet` event when a console switches path; nothing periodic.
//! * Inbound: the engine's own node serves ONE TCP port, the engine's HTTP port on its tailnet
//!   address, so a friend's PS5 running PS5Upload Play reaches Play Together and the app channel
//!   over Tailscale with no Tailscale app here. The core splices it to the guest listener
//!   ([`crate::tailnet_guest`], 127.0.0.1 at a port of its own, never the main listener) with a
//!   PROXY line naming the peer; that listener serves only `/api/join/ws` and `/api/play/app`.
//!   Nothing else on the tailnet reaches this device through the node: it accepts new connections
//!   to that port alone (and only what the tailnet's access rules allow), plus the replies on its
//!   own mappings. `status` says which port it serves (`guest_port`, 0 for none).

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use ps5upload_core::route::{Router, Via};
use ps5upload_tailnet as tn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::tailnet_system as sys;

pub const DEFAULT_CONTROL_URL: &str = ps5upload_core::tailnet::DEFAULT_CONTROL_URL;
const PROBE_EVERY: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_millis(900);
/// The console's tailnet address through the system app: a first contact can go through a relay
/// and wait for the WireGuard handshake, well past a home connect (#1055).
const TAIL_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// A use that got no answer at home looks again at once ([`Router::home_failed`]), unless home
/// was looked at this recently.
const RECHECK_MIN: Duration = Duration::from_secs(3);
/// Such a use writes an Info line at most this often per console (Debug in between).
const HOME_FAIL_LOG_EVERY: Duration = Duration::from_secs(30);
/// The ports a console serves to the tailnet (payload/src/tailnet_node.c): (port, udp).
/// UDP 9295 is pairing's search (SRC3): a helper serves it to the tailnet since #1055;
/// an older one drops it, and pairing over Tailscale says to send the helper again.
pub const ROUTED: &[(u16, bool)] = &[
    (9120, false),
    (9295, false),
    (9295, true),
    (9296, true),
    (9302, true),
];
/// What a wake says when the PS5 may be away from this device's network.
pub const WAKE_AWAY_NOTE: &str = "If this PS5 is not on the same network as this device, it can't be woken from here: a PS5 in rest mode is off Tailscale, and waking works only on its home network.";
/// After this device's network went away, how long it must be healthy before this app's own
/// Tailscale comes back by itself (doubled each time in a row, up to 5 min; the node's default
/// is 30 s). A phone that turns Wi-Fi off has mobile data at once: the 30 s, then 60 s and 120 s
/// as the person tried again, were that long with nothing reaching the PS5 (#1055).
pub const RESUME_AFTER: Duration = Duration::from_secs(2);
/// "Test it now": how long a console is sent through Tailscale on demand at most.
const TEST_PATH_MAX: Duration = Duration::from_secs(15 * 60);

/// What the node serves: the engine's HTTP port on its tailnet address, spliced to the guest
/// listener's port on 127.0.0.1 (tailnet_guest.rs). Set once at engine start, before the node.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GuestPort {
    pub tailnet_port: u16,
    pub local_port: u16,
}

static GUEST_PORT: Mutex<Option<GuestPort>> = Mutex::new(None);

/// Engine start (tailnet_guest::boot): the engine's HTTP port, and the guest listener's port
/// (None: it could not be bound, and the node serves nothing).
pub fn set_guest_port(http_port: u16, local_port: Option<u16>) {
    *lock(&GUEST_PORT) = local_port
        .filter(|&l| l != 0 && http_port != 0)
        .map(|local_port| GuestPort {
            tailnet_port: http_port,
            local_port,
        });
}

fn guest_port() -> Option<GuestPort> {
    *lock(&GUEST_PORT)
}

/// The node's serve rules: the guest port alone, with the PROXY line on (the guest listener
/// refuses a connection without one), or nothing.
pub(crate) fn serve_rules(guest: Option<GuestPort>) -> Vec<tn::Serve> {
    guest
        .map(|g| tn::Serve {
            proto: tn::Proto::Tcp,
            port: g.tailnet_port,
            local_port: g.local_port,
            proxy_v1: true,
        })
        .into_iter()
        .collect()
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Settings {
    pub enabled: bool,
    #[serde(default)]
    pub control_url: String,
    #[serde(default)]
    pub hostname: String,
    /// With the system's Tailscale app on this device: "" not asked yet, "system" use it,
    /// "own" sign PS5Upload in as its own device.
    #[serde(default)]
    pub system_choice: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct KnownConsole {
    /// The console's LAN address as the app knows it.
    pub host: String,
    pub ip: Ipv4Addr,
    #[serde(default)]
    pub name: String,
    /// When "Try Tailscale now" last reached this console through Tailscale (unix ms; 0 never):
    /// the Connection panel's step 3 stays done.
    #[serde(default)]
    pub tested_at: u64,
}

/// A device in this device's tailnet peer list, from the engine's own node or the system app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeerSeen {
    /// The MagicDNS name's first label ("living-room-ps5u").
    pub name: String,
    pub ip: Ipv4Addr,
    pub online: bool,
    /// "builtin" or "system".
    pub source: &'static str,
    /// The OS the peer's Tailscale reports, where this device's list carries it (the system app's;
    /// the engine's own node does not): "ps5" for a PS5's helper node, "android", "macOS", ... Empty
    /// when unknown.
    pub os: String,
}

/// Which tailnet way this device has right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend {
    /// The engine's own node runs.
    Builtin,
    /// The system's Tailscale app carries this device (and the user did not pick "own").
    System,
    None,
}

impl Backend {
    fn as_str(self) -> &'static str {
        match self {
            Backend::Builtin => "builtin",
            Backend::System => "system",
            Backend::None => "none",
        }
    }
}

/// What the router knows about one console at a moment: the pure input of [`decide`].
#[derive(Clone, Copy, Debug, Default)]
pub struct Inputs {
    /// The home address answered (None: not probed yet).
    pub lan_ok: Option<bool>,
    /// "Test it now": go through the tailnet even though home answers.
    pub forced: bool,
    pub tailnet_ip: Option<Ipv4Addr>,
    /// Is the console online on the tailnet: the node's peer list, the system CLI's, or the
    /// system probe (None: unknown).
    pub online: Option<bool>,
}

/// Where a console goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Lan,
    Builtin(Ipv4Addr),
    System(Ipv4Addr),
}

/// The routing rule: home first, always; the tailnet only when home does not answer (or a test
/// asks for it) and the console is on the tailnet. The built-in node needs the console online
/// in its netmap; the system app is used unless something says the console is offline.
pub fn decide(backend: Backend, i: Inputs) -> Decision {
    if i.lan_ok != Some(false) && !i.forced {
        return Decision::Lan;
    }
    let Some(ip) = i.tailnet_ip else {
        return Decision::Lan;
    };
    match backend {
        Backend::None => Decision::Lan,
        Backend::Builtin if i.online == Some(true) => Decision::Builtin(ip),
        Backend::Builtin => Decision::Lan,
        Backend::System if i.online != Some(false) => Decision::System(ip),
        Backend::System => Decision::Lan,
    }
}

#[derive(Default)]
struct ConsoleState {
    /// None: not probed yet.
    lan_ok: Option<bool>,
    checked: Option<Instant>,
    /// System mode: whether the console's tailnet address answered on 9120.
    tail_ok: Option<bool>,
    maps: HashMap<(u16, bool), u16>,
    /// The last path told ("lan", "builtin", "system"), its switch time (unix ms).
    path: Option<&'static str>,
    switched_ms: u64,
    /// "Test it now" until then.
    forced_until: Option<Instant>,
    /// The last Info line about a use that got no answer at home.
    fail_logged: Option<Instant>,
    /// The last Warn line about a port the node could not map.
    map_fail_logged: Option<Instant>,
}

pub struct TailnetEngine {
    dir: Option<PathBuf>,
    node: Mutex<Option<Arc<tn::Node>>>,
    /// The guest port the running node serves (None: it serves nothing).
    serving: Mutex<Option<GuestPort>>,
    settings: Mutex<Settings>,
    known: Mutex<Vec<KnownConsole>>,
    state: Mutex<HashMap<String, ConsoleState>>,
    /// The node's last error (a refused sign-in, an unreachable control server), cleared once it
    /// runs: Settings › Tailscale says it in plain words instead of spinning on "Connecting…".
    last_error: Mutex<String>,
    /// Something the user should know while it runs (the key expires soon, or has).
    last_warning: Mutex<String>,
    /// One op at a time: two (a rename and an enable) interleaving their stop and start ran a
    /// second node beside the first.
    ops: Mutex<()>,
    /// Does `host:port` take a TCP connection within the wait: the home and tailnet probes (a
    /// test seam; [`tcp_answers_within`] for real).
    connects: fn(&str, u16, Duration) -> bool,
    /// Tests: the tailnet way this device has, without a node or a system app.
    #[cfg(test)]
    fake_backend: Mutex<Option<Backend>>,
}

/// How long a stop waits for the node's last borrower (a status read, a dial) to let go, so it
/// is gone before another starts under the same keys.
const NODE_RELEASE_WAIT: Duration = Duration::from_secs(3);

/// Drops `shared` once nothing else holds it, waiting up to `wait`: true when this was the last
/// owner (its drop ran here). Past `wait` the last borrower drops it instead.
fn drop_when_last<T>(mut shared: Arc<T>, wait: Duration) -> bool {
    let from = Instant::now();
    loop {
        match Arc::try_unwrap(shared) {
            Ok(inner) => {
                drop(inner);
                return true;
            }
            Err(back) if from.elapsed() < wait => {
                shared = back;
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return false,
        }
    }
}

static ENGINE: OnceLock<Arc<TailnetEngine>> = OnceLock::new();

pub fn engine() -> &'static Arc<TailnetEngine> {
    ENGINE.get_or_init(|| {
        let dir = ps5upload_core::state_dir::state_dir().map(|d| d.join("tailnet-app"));
        Arc::new(TailnetEngine::new(dir))
    })
}

fn load<T: for<'de> Deserialize<'de>>(dir: &Option<PathBuf>, name: &str) -> Option<T> {
    let text = std::fs::read_to_string(dir.as_ref()?.join(name)).ok()?;
    serde_json::from_str(&text).ok()
}

fn save<T: Serialize>(dir: &Option<PathBuf>, name: &str, v: &T) {
    let Some(dir) = dir else { return };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let tmp = dir.join(format!("{name}.tmp"));
    if let Ok(text) = serde_json::to_vec_pretty(v) {
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, dir.join(name));
        }
    }
}

/// At engine start: run the node if the user turned it on, install the router, start the prober.
pub fn boot() {
    let e = engine().clone();
    ps5upload_core::route::install(e.clone());
    if e.settings.lock().unwrap_or_else(|p| p.into_inner()).enabled {
        if let Err(err) = e.start("") {
            crate::log_at!(Warn, "tailnet", "tailnet: not started: {err:#}");
        }
    }
    let prober = e.clone();
    let _ = std::thread::Builder::new()
        .name("tailnet-prober".into())
        .spawn(move || loop {
            prober.probe_all();
            std::thread::sleep(PROBE_EVERY);
        });
}

fn tcp_answers_within(host: &str, port: u16, wait: Duration) -> bool {
    let Ok(addrs) = (host, port).to_socket_addrs() else {
        return false;
    };
    addrs
        .into_iter()
        .any(|a| TcpStream::connect_timeout(&a, wait).is_ok())
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl TailnetEngine {
    fn new(dir: Option<PathBuf>) -> Self {
        TailnetEngine {
            settings: Mutex::new(load(&dir, "settings.json").unwrap_or_default()),
            known: Mutex::new(load(&dir, "consoles.json").unwrap_or_default()),
            dir,
            node: Mutex::new(None),
            serving: Mutex::new(None),
            state: Mutex::new(HashMap::new()),
            last_error: Mutex::new(String::new()),
            last_warning: Mutex::new(String::new()),
            ops: Mutex::new(()),
            connects: tcp_answers_within,
            #[cfg(test)]
            fake_backend: Mutex::new(None),
        }
    }

    /// Does the console's home address answer (its helper, TCP 9120)?
    fn lan_answers(&self, host: &str) -> bool {
        (self.connects)(host, 9120, PROBE_TIMEOUT)
    }

    fn node(&self) -> Option<Arc<tn::Node>> {
        lock(&self.node).clone()
    }

    /// This device's tailnet way now: the engine's own node first (the user set it up), else
    /// the system app unless the user chose "own".
    pub fn backend(&self) -> Backend {
        #[cfg(test)]
        if let Some(b) = *lock(&self.fake_backend) {
            return b;
        }
        if self.node().is_some() {
            return Backend::Builtin;
        }
        if lock(&self.settings).system_choice != "own" && sys::detect().detected {
            return Backend::System;
        }
        Backend::None
    }

    /// The name this device asks for: the one set, else its own name + "-ps5u".
    fn effective_hostname(s: &Settings) -> String {
        if s.hostname.trim().is_empty() {
            sys::default_device_name()
        } else {
            s.hostname.clone()
        }
    }

    fn start(&self, authkey: &str) -> anyhow::Result<()> {
        let mut slot = lock(&self.node);
        if slot.is_some() {
            return Ok(());
        }
        let Some(dir) = self.dir.clone() else {
            anyhow::bail!("no data folder for the tailnet keys; set PS5UPLOAD_DATA_DIR");
        };
        let s = lock(&self.settings).clone();
        let cfg = tn::Config {
            state_dir: dir,
            control_url: if s.control_url.is_empty() {
                DEFAULT_CONTROL_URL.to_string()
            } else {
                s.control_url.clone()
            },
            auth_key: authkey.to_string(),
            hostname: Self::effective_hostname(&s),
            os: tn::os_name().to_string(),
            // Test beds and private Headscale servers with their own CA; DERP-only for tests.
            ca_file: std::env::var_os("PS5UPLOAD_TAILNET_CA_FILE").map(PathBuf::from),
            no_direct: std::env::var("PS5UPLOAD_TAILNET_NO_DIRECT").is_ok_and(|v| v == "1"),
            serve: serve_rules(guest_port()),
            ..Default::default()
        };
        // A fresh start says nothing of the last run's trouble.
        self.clear_problems();
        let serving = match Self::start_node(&cfg) {
            Ok(node) => {
                *slot = Some(Arc::new(node));
                guest_port()
            }
            // Serving failed where a client would not (an old node still held lwIP): the
            // consoles still work through a client, only friends cannot come in.
            Err(e) if !cfg.serve.is_empty() => {
                crate::log_at!(
                    Warn,
                    "tailnet",
                    "tailnet: could not serve the guest port ({e}); started without it"
                );
                let cfg = tn::Config {
                    serve: Vec::new(),
                    ..cfg
                };
                *slot = Some(Arc::new(Self::start_node(&cfg)?));
                None
            }
            Err(e) => return Err(e),
        };
        *lock(&self.serving) = serving;
        Ok(())
    }

    fn start_node(cfg: &tn::Config) -> anyhow::Result<tn::Node> {
        let node = tn::Node::start(cfg, |ev| match ev {
            tn::Event::State(s) => {
                crate::log_at!(Info, "tailnet", "tailnet: {s}");
                if s == "running" {
                    // In: the error that kept it out (a retry got through) is over.
                    lock(&engine().last_error).clear();
                }
            }
            tn::Event::Path(p) => crate::log_at!(Info, "tailnet", "tailnet: {p}"),
            tn::Event::Warning(w) => {
                crate::log_at!(Warn, "tailnet", "tailnet: {w}");
                *lock(&engine().last_warning) = w;
            }
            tn::Event::Error(w) => {
                crate::log_at!(Warn, "tailnet", "tailnet: {w}");
                *lock(&engine().last_error) = w;
            }
            tn::Event::Log(l) => crate::log_at!(Debug, "tailnet", "tailnet: {l}"),
            tn::Event::LoginUrl(_) => {
                crate::log_at!(Info, "tailnet", "tailnet: waiting for sign-in")
            }
            tn::Event::NetmapChanged => {}
        })
        .map_err(|e| anyhow::anyhow!("{e}"))?;
        node.set_resume_after(RESUME_AFTER);
        Ok(node)
    }

    fn clear_problems(&self) {
        lock(&self.last_error).clear();
        lock(&self.last_warning).clear();
    }

    fn stop(&self) {
        // Left before anything starts again: a node a status read still held stayed on the
        // tailnet beside the one a rename started under the same keys.
        *lock(&self.serving) = None;
        // Taken first, so the lock is not held while the last reader lets go of it.
        let node = lock(&self.node).take();
        if let Some(node) = node {
            if !drop_when_last(node, NODE_RELEASE_WAIT) {
                crate::log_at!(
                    Warn,
                    "tailnet",
                    "tailnet: the old node was still in use after {} s; it leaves when let go",
                    NODE_RELEASE_WAIT.as_secs()
                );
            }
        }
        for st in lock(&self.state).values_mut() {
            st.maps.clear();
        }
    }

    /// enable / disable / logout / rename / renew / system_choice from Settings › Tailscale.
    /// `choice` is op `system_choice`'s "system" or "own".
    pub fn op(
        &self,
        op: &str,
        control_url: &str,
        hostname: &str,
        authkey: &str,
        choice: &str,
    ) -> anyhow::Result<Value> {
        let _one = lock(&self.ops);
        match op {
            "enable" => {
                let changed = {
                    let mut s = lock(&self.settings);
                    let url = control_url.trim();
                    if !url.is_empty()
                        && !url.starts_with("https://")
                        && !url.starts_with("http://")
                    {
                        anyhow::bail!("control URL must be http:// or https://");
                    }
                    let changed = (!url.is_empty() && url != s.control_url)
                        || (!hostname.trim().is_empty() && hostname.trim() != s.hostname);
                    if !url.is_empty() {
                        s.control_url = url.to_string();
                    }
                    if !hostname.trim().is_empty() {
                        s.hostname = hostname.trim().to_string();
                    }
                    s.enabled = true;
                    // Signing PS5Upload in is the "own device" answer to the system app question.
                    if s.system_choice.is_empty() && sys::detect().detected {
                        s.system_choice = "own".into();
                    }
                    save(&self.dir, "settings.json", &*s);
                    changed
                };
                if changed || !authkey.is_empty() {
                    self.stop();
                }
                self.start(authkey.trim())?;
            }
            // Off keeps the sign-in (a pause); logout forgets it. `enabled` is saved either way,
            // so a restart keeps it off.
            "disable" | "logout" => {
                self.stop();
                let mut s = lock(&self.settings);
                s.enabled = false;
                save(&self.dir, "settings.json", &*s);
                if op == "logout" {
                    if let Some(d) = &self.dir {
                        let _ = std::fs::remove_file(d.join("tailnet-state.json"));
                    }
                }
            }
            // This device's name on the tailnet, any time: kept while off, and applied now
            // (the node starts again under it) while on. The address does not change.
            "rename" => {
                let name = hostname.trim();
                if name.is_empty() || name.len() > 63 {
                    anyhow::bail!("a device name is 1 to 63 characters");
                }
                let restart = {
                    let mut s = lock(&self.settings);
                    if s.hostname == name {
                        false
                    } else {
                        s.hostname = name.to_string();
                        save(&self.dir, "settings.json", &*s);
                        s.enabled
                    }
                };
                if restart {
                    self.stop();
                    self.start("")?;
                }
            }
            // Renew the sign-in, same node: a login URL follows in the status.
            "renew" => {
                let Some(node) = self.node() else {
                    anyhow::bail!("Tailscale is not on for this device");
                };
                node.reauth().map_err(|e| anyhow::anyhow!("{e}"))?;
                std::thread::sleep(Duration::from_millis(300));
            }
            "system_choice" => {
                if choice != "system" && choice != "own" {
                    anyhow::bail!("choice must be \"system\" or \"own\"");
                }
                let mut s = lock(&self.settings);
                s.system_choice = choice.to_string();
                save(&self.dir, "settings.json", &*s);
            }
            "status" | "" => {}
            // Done by the route before this (tailnet_api::engine_op): here they only answer the
            // status, like "status".
            "remember" | "test_path" => {}
            other => anyhow::bail!("unknown op {other:?}"),
        }
        Ok(self.status_json())
    }

    /// Where the engine would dial `host:port` now: a mapping or a tailnet address when away,
    /// else None.
    pub fn route(&self, host: &str, port: u16, udp: bool) -> Option<SocketAddr> {
        Router::dial(self, &ps5upload_core::events::console_host(host), port, udp)
    }

    /// A console put on Tailscale: remember its tailnet address for when it is away. An empty
    /// `name` keeps the one remembered. A console first added away at its tailnet address
    /// (`host` = that address) and now remembered under its home address is one console: the
    /// tailnet-address entry goes, its test result kept.
    pub fn remember(&self, host: &str, ip: Ipv4Addr, name: &str) {
        let host = ps5upload_core::events::console_host(host);
        let mut known = lock(&self.known);
        let placeholder = ip.to_string();
        let name = if name.is_empty() {
            known
                .iter()
                .find(|k| k.ip == ip && !k.name.is_empty())
                .map(|k| k.name.clone())
                .unwrap_or_default()
        } else {
            name.to_string()
        };
        let stale_placeholder = host != placeholder && known.iter().any(|k| k.host == placeholder);
        if !stale_placeholder
            && known
                .iter()
                .any(|k| k.host == host && k.ip == ip && k.name == name)
        {
            return;
        }
        let moved = known.iter().any(|k| k.host == host && k.ip != ip);
        let tested_at = known
            .iter()
            .filter(|k| k.ip == ip && (k.host == host || k.host == placeholder))
            .map(|k| k.tested_at)
            .max()
            .unwrap_or(0);
        known.retain(|k| k.host != host && !(stale_placeholder && k.host == placeholder));
        known.push(KnownConsole {
            host: host.clone(),
            ip,
            name,
            tested_at,
        });
        save(&self.dir, "consoles.json", &*known);
        drop(known);
        if moved {
            // A new tailnet address: the mappings made for the old one would dial nobody.
            if let Some(s) = lock(&self.state).get_mut(&host) {
                s.maps.clear();
            }
        }
    }

    /// Every address this console (by its tailnet address) is remembered under.
    pub fn known_hosts_for(&self, ip: Ipv4Addr) -> Vec<String> {
        lock(&self.known)
            .iter()
            .filter(|k| k.ip == ip)
            .map(|k| k.host.clone())
            .collect()
    }

    /// The name remembered for a tailnet address, if any.
    pub fn known_name_for(&self, ip: Ipv4Addr) -> String {
        lock(&self.known)
            .iter()
            .find(|k| k.ip == ip && !k.name.is_empty())
            .map(|k| k.name.clone())
            .unwrap_or_default()
    }

    /// The peers this device sees on the tailnet: the engine's own node's, and the system app's
    /// where its CLI can be read (never on a phone). `true` when some list could be read at all.
    pub fn peers_seen(&self) -> (Vec<PeerSeen>, bool) {
        let mut out = Vec::new();
        let mut readable = false;
        if let Some(node) = self.node() {
            let st = node.status();
            readable = st.state == "running";
            for p in st.peers {
                if let Some(ip) = p.ip {
                    out.push(PeerSeen {
                        name: p.name.split('.').next().unwrap_or("").to_string(),
                        ip,
                        online: p.online,
                        source: "builtin",
                        os: String::new(),
                    });
                }
            }
        }
        if let Some(st) = sys::status() {
            readable = true;
            for p in st.peers {
                if let Some(ip) = p.ipv4 {
                    if let Some(o) = out.iter_mut().find(|o| o.ip == ip) {
                        // The engine's own node has no OS for its peers: the system app's word.
                        if o.os.is_empty() {
                            o.os = p.os;
                        }
                    } else {
                        out.push(PeerSeen {
                            name: p.name,
                            ip,
                            online: p.online,
                            source: "system",
                            os: p.os,
                        });
                    }
                }
            }
        }
        (out, readable)
    }

    /// Where to dial a tailnet address's `port` from this device, and which way: a local mapping
    /// of the engine's own node, or the address itself through the system app. None without a
    /// tailnet way.
    pub fn tailnet_dial(&self, ip: Ipv4Addr, port: u16) -> Option<(SocketAddr, &'static str)> {
        if let Some(node) = self.node() {
            if let Ok(p) = node.map(tn::Proto::Tcp, ip, port, 0) {
                return Some((SocketAddr::from(([127, 0, 0, 1], p)), "builtin"));
            }
        }
        if sys::detect().detected {
            return Some((SocketAddr::from((ip, port)), "system"));
        }
        None
    }

    pub fn known_ip(&self, host: &str) -> Option<Ipv4Addr> {
        let host = ps5upload_core::events::console_host(host);
        lock(&self.known)
            .iter()
            .find(|k| k.host == host)
            .map(|k| k.ip)
    }

    /// A console on Tailscale whose home address did not answer the last probe: asleep, or away
    /// from this device's network (the router cannot tell which while it rests).
    pub fn home_silent(&self, host: &str) -> bool {
        let host = ps5upload_core::events::console_host(host);
        self.known_ip(&host).is_some()
            && lock(&self.state).get(&host).and_then(|s| s.lan_ok) == Some(false)
    }

    fn known_name(&self, host: &str) -> String {
        lock(&self.known)
            .iter()
            .find(|k| k.host == host)
            .map(|k| k.name.clone())
            .unwrap_or_default()
    }

    /// This device's own tailnet IPv4, from whichever way it has (for the console's allow-list).
    pub fn self_ip(&self) -> Option<Ipv4Addr> {
        match self.backend() {
            Backend::Builtin => self.node()?.status().ip,
            Backend::System => sys::detect().ipv4,
            Backend::None => None,
        }
    }

    /// "Test it now": send `host` through the tailnet for a while even though home answers
    /// (`secs` 0 ends it). Needs a tailnet way and the console's tailnet address.
    pub fn test_path(&self, host: &str, secs: u64) -> anyhow::Result<()> {
        let host = ps5upload_core::events::console_host(host);
        if secs > 0 {
            if self.backend() == Backend::None {
                anyhow::bail!("this device is not on Tailscale: sign in first");
            }
            if self.known_ip(&host).is_none() {
                anyhow::bail!("this PS5 is not on Tailscale yet: put it on Tailscale first");
            }
        }
        let until =
            (secs > 0).then(|| Instant::now() + Duration::from_secs(secs).min(TEST_PATH_MAX));
        {
            let mut st = lock(&self.state);
            let s = st.entry(host.clone()).or_default();
            s.forced_until = until;
            if until.is_some() {
                // Asked to try now: what an earlier try away from home said must not stop it, and
                // at home nothing asks the tailnet address again.
                s.tail_ok = None;
            }
        }
        self.note_path(&host);
        Ok(())
    }

    fn forced(&self, host: &str) -> bool {
        let mut st = lock(&self.state);
        let Some(s) = st.get_mut(host) else {
            return false;
        };
        match s.forced_until {
            Some(t) if Instant::now() < t => true,
            Some(_) => {
                s.forced_until = None;
                false
            }
            None => false,
        }
    }

    fn probe_all(&self) {
        let backend = self.backend();
        if backend == Backend::None {
            return;
        }
        let known: Vec<KnownConsole> = lock(&self.known).clone();
        for k in known {
            self.look_again(backend, &k.host);
            self.note_path(&k.host);
        }
    }

    /// One log line and one `tailnet` event when a console switches path; nothing otherwise.
    fn note_path(&self, host: &str) {
        let path = match self.decision(host) {
            Decision::Lan => "lan",
            Decision::Builtin(_) => "builtin",
            Decision::System(_) => "system",
        };
        // Once per console: the probe (a connect, for the system app) runs only until it worked.
        if path != "lan"
            && self.forced(host)
            && self.tested_at(host) == 0
            && self.tailnet_answers(host)
        {
            self.note_tested(host);
        }
        let prev = {
            let mut st = lock(&self.state);
            let s = st.entry(host.to_string()).or_default();
            let prev = s.path.replace(path);
            if prev != Some(path) {
                s.switched_ms = crate::now_ms();
            }
            prev
        };
        if prev.is_some_and(|p| p != path) || (prev.is_none() && path != "lan") {
            // What connections learnt the old way (a "does not answer", an idle session) goes.
            ps5upload_core::route::changed(host);
            let name = self.known_name(host);
            crate::log_at!(
                Info,
                "tailnet",
                "tailnet: {host} {}",
                if path == "lan" {
                    "is back on the home network"
                } else {
                    "does not answer at home: using Tailscale"
                }
            );
            crate::event_bus::bus().publish_json(
                "tailnet",
                &json!({ "host": host, "name": name.split('.').next().unwrap_or(""), "path": path }),
            );
        }
    }

    fn tested_at(&self, host: &str) -> u64 {
        lock(&self.known)
            .iter()
            .find(|k| k.host == host)
            .map(|k| k.tested_at)
            .unwrap_or(0)
    }

    /// "Try Tailscale now" reached it: say so for good (the panel's step 3 stays done).
    fn note_tested(&self, host: &str) {
        let mut known = lock(&self.known);
        let mut changed = false;
        for k in known.iter_mut().filter(|k| k.host == host) {
            if k.tested_at == 0 {
                changed = true;
            }
            k.tested_at = crate::now_ms();
        }
        if changed {
            save(&self.dir, "consoles.json", &*known);
        }
    }

    /// Does the console answer through Tailscale now: online in the node's netmap, or (system
    /// app) its tailnet address takes a connection on 9120.
    fn tailnet_answers(&self, host: &str) -> bool {
        let Some(ip) = self.known_ip(host) else {
            return false;
        };
        match self.backend() {
            Backend::Builtin => self.online(Backend::Builtin, host, ip) == Some(true),
            Backend::System => (self.connects)(&ip.to_string(), 9120, TAIL_PROBE_TIMEOUT),
            Backend::None => false,
        }
    }

    /// [`Router::home_failed`]: look at home again now (and, through the system app, at the
    /// tailnet address), then say where the console goes and why, in the log.
    fn recheck_after_home_failed(&self, host: &str, what: &str) -> bool {
        let host = ps5upload_core::events::console_host(host);
        let backend = self.backend();
        let ip = self.known_ip(&host);
        if ip.is_none() && backend == Backend::None {
            // No Tailscale anywhere here: nothing else to try, and nothing to say (a console
            // that is off would write this for every user on every poll).
            return false;
        }
        if ip.is_some() && backend != Backend::None {
            let fresh = lock(&self.state)
                .get(&host)
                .and_then(|s| s.checked)
                .is_some_and(|t| t.elapsed() < RECHECK_MIN);
            if !fresh {
                self.look_again(backend, &host);
            }
            self.note_path(&host);
        }
        let d = if backend == Backend::None {
            Decision::Lan
        } else {
            self.decision(&host)
        };
        let line = self.home_failed_line(&host, what, backend, ip, d);
        let info = {
            let mut st = lock(&self.state);
            let s = st.entry(host.clone()).or_default();
            let due = s
                .fail_logged
                .is_none_or(|t| t.elapsed() >= HOME_FAIL_LOG_EVERY);
            if due {
                s.fail_logged = Some(Instant::now());
            }
            due
        };
        if info {
            crate::log_at!(Info, "tailnet", "{line}");
        } else {
            crate::log_at!(Debug, "tailnet", "{line}");
        }
        d != Decision::Lan
    }

    /// One look at home (TCP 9120), and through the system app at the console's tailnet address
    /// when home is silent: the prober's step, for one console, now.
    fn look_again(&self, backend: Backend, host: &str) {
        let ok = self.lan_answers(host);
        let tail = match (backend, ok, self.known_ip(host)) {
            (Backend::System, false, Some(ip)) => {
                Some((self.connects)(&ip.to_string(), 9120, TAIL_PROBE_TIMEOUT))
            }
            _ => None,
        };
        let mut st = lock(&self.state);
        let s = st.entry(host.to_string()).or_default();
        s.lan_ok = Some(ok);
        s.checked = Some(Instant::now());
        if let Some(t) = tail {
            s.tail_ok = Some(t);
        }
    }

    /// The log line for a use that got no answer at home: every way there is to this console from
    /// this device, what each said, and which one is used now. Addresses only, no names or keys.
    fn home_failed_line(
        &self,
        host: &str,
        what: &str,
        backend: Backend,
        ip: Option<Ipv4Addr>,
        d: Decision,
    ) -> String {
        let home = match lock(&self.state).get(host).and_then(|s| s.lan_ok) {
            Some(true) => "answers again",
            Some(false) => "does not answer",
            None => "not checked",
        };
        let tailnet = match (ip, backend) {
            (None, _) => "this device knows no Tailscale address for this PS5 (put it on \
                          Tailscale at home, or add it from Find on Tailscale)"
                .to_string(),
            (Some(ip), Backend::None) => {
                format!("this PS5 is on Tailscale ({ip}) but this device is not signed in")
            }
            (Some(ip), b) => {
                let online = match self.online(b, host, ip) {
                    Some(true) => "online",
                    Some(false) => "not online",
                    None => "online state unknown",
                };
                format!("{ip} through {} is {online}", b.as_str())
            }
        };
        let now = match d {
            Decision::Lan => "still the home address",
            Decision::Builtin(_) => "Tailscale (this app's own)",
            Decision::System(_) => "Tailscale (the Tailscale app)",
        };
        format!(
            "route: {host}: {what} got no answer at home; home {home}; Tailscale: {tailnet}; using {now}"
        )
    }

    /// Is the console online on the tailnet, as far as this device can tell?
    fn online(&self, backend: Backend, host: &str, ip: Ipv4Addr) -> Option<bool> {
        match backend {
            Backend::Builtin => {
                let node = self.node()?;
                Some(
                    node.status()
                        .peers
                        .iter()
                        // Online too: the console's node runs in its helper, so a console whose
                        // helper is down (but still home, Remote Play answering) is not taken for
                        // away.
                        .any(|p| p.ip == Some(ip) && p.online),
                )
            }
            Backend::System => {
                let probed = lock(&self.state).get(host).and_then(|s| s.tail_ok);
                let listed = sys::status().and_then(|st| {
                    st.peers
                        .iter()
                        .find(|p| p.ipv4 == Some(ip))
                        .map(|p| p.online)
                });
                listed.or(probed)
            }
            Backend::None => None,
        }
    }

    fn inputs(&self, backend: Backend, host: &str) -> Inputs {
        let ip = self.known_ip(host);
        let forced = self.forced(host);
        let mut lan_ok = lock(&self.state).get(host).and_then(|s| s.lan_ok);
        if lan_ok.is_none() && ip.is_some() && backend != Backend::None {
            // Never probed (the prober runs every few seconds): once, here.
            let ok = self.lan_answers(host);
            let mut st = lock(&self.state);
            let s = st.entry(host.to_string()).or_default();
            s.lan_ok = Some(ok);
            s.checked = Some(Instant::now());
            lan_ok = Some(ok);
        }
        let away = lan_ok == Some(false) || forced;
        Inputs {
            lan_ok,
            forced,
            tailnet_ip: ip,
            // Only asked when it matters: a home console never touches the peer list.
            online: match (away, ip) {
                (true, Some(ip)) => self.online(backend, host, ip),
                _ => None,
            },
        }
    }

    /// Where `host` goes now (the USB adapter, `usbnet_engine.rs`, is asked only when this is
    /// the LAN).
    pub(crate) fn decision(&self, host: &str) -> Decision {
        let backend = self.backend();
        if backend == Backend::None {
            return Decision::Lan;
        }
        decide(backend, self.inputs(backend, host))
    }

    /// `GET /api/tailnet/route?addr=`: the decision for `host` and everything it rests on.
    pub fn explain(&self, host: &str) -> Value {
        let host = ps5upload_core::events::console_host(host);
        let backend = self.backend();
        let i = self.inputs(backend, &host);
        let d = if backend == Backend::None {
            Decision::Lan
        } else {
            decide(backend, i)
        };
        let (via, ms) = via_json(&ps5upload_core::route::via(&host));
        let st = lock(&self.state);
        let s = st.get(&host);
        let now_ms = crate::now_ms();
        let switched = s.map(|s| s.switched_ms).unwrap_or(0);
        json!({
            "host": host,
            "decision": match d { Decision::Lan => "lan", Decision::Builtin(_) => "builtin", Decision::System(_) => "system" },
            "via": via,
            "latency_ms": ms,
            "backend": backend.as_str(),
            "home": {
                "answers": i.lan_ok,
                "age_ms": s.and_then(|s| s.checked).map(|t| t.elapsed().as_millis() as u64),
            },
            "tailnet_ip": i.tailnet_ip.map(|ip| ip.to_string()),
            "tailnet_online": i.online,
            "testing": i.forced,
            "last_switch_ms": switched,
            "last_switch_ago_ms": if switched > 0 { now_ms.saturating_sub(switched) } else { 0 },
            "ports": ROUTED.iter().map(|(p, u)| json!({ "port": p, "udp": u })).collect::<Vec<_>>(),
        })
    }

    pub fn status_json(&self) -> Value {
        let s = lock(&self.settings).clone();
        let node = self.node();
        let st = node.as_ref().map(|n| n.status());
        let known = lock(&self.known).clone();
        let consoles: Vec<Value> = known
            .iter()
            .map(|k| {
                let (via, ms) = via_json(&ps5upload_core::route::via(&k.host));
                json!({ "host": k.host, "ip": k.ip.to_string(), "name": k.name, "via": via, "latency_ms": ms, "tested_at": k.tested_at })
            })
            .collect();
        let peers: Vec<Value> = st
            .as_ref()
            .map(|st| {
                st.peers
                    .iter()
                    .map(|p| {
                        json!({
                            "name": p.name,
                            "ip": p.ip.map(|i| i.to_string()).unwrap_or_default(),
                            "online": p.online,
                            "path": match p.path { tn::PathKind::Direct => "direct", tn::PathKind::Relayed => "relayed", tn::PathKind::Idle => "idle" },
                            "direct": p.direct.clone().unwrap_or_default(),
                            "derp_region": p.derp_region,
                            "latency_ms": p.latency_ms.unwrap_or(-1.0),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let system = sys::detect();
        let name = st.as_ref().map(|s| s.name.clone()).unwrap_or_default();
        let asked = Self::effective_hostname(&s);
        json!({
            "ok": true,
            "enabled": s.enabled,
            "control_url": if s.control_url.is_empty() { DEFAULT_CONTROL_URL.to_string() } else { s.control_url.clone() },
            "hostname": s.hostname,
            // The name asked for when none is set: this device's own name + "-ps5u".
            "default_hostname": sys::default_device_name(),
            // Control made the name unique ("-1"): the name it gave, else empty.
            "renamed_to": if name.is_empty() { None } else { sys::renamed_by_control(&asked, &name) },
            // Signed in once and kept (off is then a pause), as against never signed in.
            "signed_in": self.dir.as_ref().is_some_and(|d| d.join("tailnet-state.json").exists()),
            "state": st.as_ref().map(|s| s.state.clone()).unwrap_or_else(|| "off".into()),
            "login_url": st.as_ref().map(|s| s.login_url.clone()).unwrap_or_default(),
            "ip": st.as_ref().and_then(|s| s.ip).map(|i| i.to_string()).unwrap_or_default(),
            "name": name,
            "home_derp": st.as_ref().map(|s| s.home_derp).unwrap_or(0),
            "derp_connected": st.as_ref().is_some_and(|s| s.derp_connected),
            "home_latency_ms": st.as_ref().and_then(|s| s.home_latency_ms).unwrap_or(-1.0),
            "key_expiry": st.as_ref().map(|s| s.key_expiry).unwrap_or(0),
            // The port friends' PS5s reach this engine on over the node (its HTTP port), 0 when
            // it serves none (off, or the guest listener could not be bound).
            "guest_port": if node.is_some() { lock(&self.serving).map_or(0, |g| g.tailnet_port) } else { 0 },
            "error": lock(&self.last_error).clone(),
            "warning": lock(&self.last_warning).clone(),
            "peers": peers,
            "consoles": consoles,
            // How this device reaches the tailnet: "builtin", "system" or "none".
            "backend": self.backend().as_str(),
            // The system's Tailscale app on this device.
            "system": {
                "detected": system.detected,
                "ip": system.ipv4.map(|i| i.to_string()).unwrap_or_default(),
                "iface": system.iface,
                "choice": s.system_choice,
            },
        })
    }
}

/// ("lan" | "direct" | "relayed" | "system", latency ms or -1)
pub fn via_json(v: &Via) -> (&'static str, f64) {
    match v {
        Via::Lan => ("lan", -1.0),
        Via::TailnetDirect { latency_ms } => ("direct", latency_ms.unwrap_or(-1.0)),
        Via::TailnetRelayed => ("relayed", -1.0),
        Via::System => ("system", -1.0),
    }
}

impl Router for TailnetEngine {
    fn dial(&self, host: &str, port: u16, udp: bool) -> Option<SocketAddr> {
        if !ROUTED.contains(&(port, udp)) {
            return None;
        }
        let ip = match self.decision(host) {
            // At home: the console's USB adapter for the helper's AVA1 port while this computer
            // reaches it (usbnet_engine.rs), else its own address.
            Decision::Lan => return crate::usbnet_engine::dial(host, port, udp),
            Decision::System(ip) => return Some(SocketAddr::from((ip, port))),
            Decision::Builtin(ip) => ip,
        };
        let node = self.node()?;
        let cached = lock(&self.state)
            .get(host)
            .and_then(|s| s.maps.get(&(port, udp)).copied());
        let local = match cached {
            Some(p) => p,
            None => {
                let proto = if udp { tn::Proto::Udp } else { tn::Proto::Tcp };
                let p = match node.map(proto, ip, port, 0) {
                    Ok(p) => p,
                    Err(e) => {
                        // The caller then dials the console's home address, which cannot answer
                        // away from home: said (at most once per HOME_FAIL_LOG_EVERY per
                        // console), so the log shows why.
                        let due = {
                            let mut st = lock(&self.state);
                            let s = st.entry(host.to_string()).or_default();
                            let due = s
                                .map_fail_logged
                                .is_none_or(|t| t.elapsed() >= HOME_FAIL_LOG_EVERY);
                            if due {
                                s.map_fail_logged = Some(Instant::now());
                            }
                            due
                        };
                        if due {
                            crate::log_at!(
                                Warn,
                                "tailnet",
                                "tailnet: {host}:{port}{} could not be mapped through this app's \
                                 own Tailscale ({e}): dialling the home address instead",
                                if udp { "/udp" } else { "" }
                            );
                        }
                        return None;
                    }
                };
                lock(&self.state)
                    .entry(host.to_string())
                    .or_default()
                    .maps
                    .insert((port, udp), p);
                // Once per port and console: Info, so a report shows the way connections take.
                crate::log_at!(
                    Info,
                    "tailnet",
                    "tailnet: {host}:{port}{} goes through this app's own Tailscale: 127.0.0.1:{p} -> {ip}",
                    if udp { "/udp" } else { "" }
                );
                p
            }
        };
        Some(SocketAddr::from(([127, 0, 0, 1], local)))
    }

    fn home_failed(&self, host: &str, what: &str) -> bool {
        self.recheck_after_home_failed(host, what)
    }

    fn dialed(&self, host: &str, _port: u16, to: SocketAddr, ok: bool) {
        // Only the USB adapter's address counts; a tailnet path is the prober's to judge.
        crate::usbnet_engine::table().dialed(host, to, ok, Instant::now());
    }

    fn usb(&self, host: &str) -> Option<ps5upload_core::route::UsbLink> {
        crate::usbnet_engine::table().usb(host)
    }

    fn usb_why_not(&self, host: &str) -> Option<String> {
        crate::usbnet_engine::adapter_now(host).err()
    }

    /// The USB adapter is the home network too: `Lan` (`connect_path` and the jobs' `link` say
    /// which link).
    fn via(&self, host: &str) -> Via {
        let host = ps5upload_core::events::console_host(host);
        match self.decision(&host) {
            Decision::Lan => Via::Lan,
            Decision::System(_) => Via::System,
            Decision::Builtin(ip) => {
                let Some(node) = self.node() else {
                    return Via::Lan;
                };
                match node.status().peers.into_iter().find(|p| p.ip == Some(ip)) {
                    Some(p) if p.path == tn::PathKind::Direct => Via::TailnetDirect {
                        latency_ms: p.latency_ms,
                    },
                    _ => Via::TailnetRelayed,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn engine_in(dir: &std::path::Path) -> TailnetEngine {
        let e = TailnetEngine::new(Some(dir.to_path_buf()));
        lock(&e.known).clear();
        e
    }

    fn tmp(tag: &str) -> PathBuf {
        let d = crate::test_tmp::temp_path(format!("tn-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::create_dir_all(&d);
        d
    }

    #[test]
    fn the_node_serves_the_http_port_to_the_guest_listener_with_the_proxy_line() {
        let rules = serve_rules(Some(GuestPort {
            tailnet_port: 19113,
            local_port: 53001,
        }));
        assert_eq!(
            rules,
            vec![tn::Serve {
                proto: tn::Proto::Tcp,
                port: 19113,
                local_port: 53001,
                proxy_v1: true,
            }]
        );
        // No guest listener: nothing served (a client, as before).
        assert!(serve_rules(None).is_empty());
    }

    #[tokio::test]
    async fn engine_start_hands_the_node_the_guest_listener_and_the_bound_port() {
        // What lib.rs run() does: the guest listener, then the engine's own HTTP port (a fallback
        // port included: the one bound, not the one asked for) as the tailnet port.
        let guest = crate::tailnet_guest::boot(19114).await.unwrap();
        let want = GuestPort {
            tailnet_port: 19114,
            local_port: guest.local_port,
        };
        assert_eq!(guest_port(), Some(want));
        assert_eq!(serve_rules(guest_port())[0].local_port, guest.local_port);
        assert!(serve_rules(guest_port())[0].proxy_v1);
        // An unbound guest listener or an unknown HTTP port: nothing served.
        set_guest_port(19114, None);
        assert_eq!(guest_port(), None);
        set_guest_port(0, Some(guest.local_port));
        assert_eq!(guest_port(), None);
    }

    /// A stop waits for the last borrower to let the node go, so it has left before the next
    /// one starts.
    #[test]
    fn a_stopped_node_is_gone_before_the_call_returns() {
        struct Flag(Arc<std::sync::atomic::AtomicBool>);
        impl Drop for Flag {
            fn drop(&mut self) {
                self.0.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        let gone = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let node = Arc::new(Flag(gone.clone()));
        let borrowed = node.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            drop(borrowed);
        });
        assert!(drop_when_last(node, Duration::from_secs(5)));
        assert!(gone.load(std::sync::atomic::Ordering::SeqCst));
        t.join().unwrap();
        // Held past the wait: not dropped here, and not left forever either.
        let gone = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let node = Arc::new(Flag(gone.clone()));
        let held = node.clone();
        assert!(!drop_when_last(node, Duration::from_millis(30)));
        assert!(!gone.load(std::sync::atomic::Ordering::SeqCst));
        drop(held);
        assert!(gone.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn rename_while_off_keeps_it_off_and_saves_the_name() {
        let tmp = tmp("rename");
        let e = engine_in(&tmp);
        let st = e
            .op("rename", "", "  Living room laptop  ", "", "")
            .unwrap();
        assert_eq!(st["hostname"], "Living room laptop");
        assert_eq!(st["enabled"], false);
        assert_eq!(st["signed_in"], false);
        // Kept for the next start.
        assert_eq!(
            engine_in(&tmp).settings.lock().unwrap().hostname,
            "Living room laptop"
        );
        assert!(e.op("rename", "", "   ", "", "").is_err());
        // The route has done these by the time it asks for the status (#768: "Try Tailscale
        // now" answered `unknown op "test_path"`).
        assert!(e.op("test_path", "", "", "", "").is_ok());
        assert!(e.op("remember", "", "", "", "").is_ok());
        assert!(e.op("rename", "", &"x".repeat(64), "", "").is_err());
        // A sign-in kept on disk reads as signed in (off is then a pause).
        std::fs::write(tmp.join("tailnet-state.json"), "{}").unwrap();
        assert_eq!(e.status_json()["signed_in"], true);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn pause_round_trip_survives_a_restart() {
        let tmp = tmp("pause");
        let e = engine_in(&tmp);
        // A sign-in on disk and enabled: a pause keeps the sign-in, and enabled=false is saved.
        std::fs::write(tmp.join("tailnet-state.json"), "{}").unwrap();
        lock(&e.settings).enabled = true;
        let st = e.op("disable", "", "", "", "").unwrap();
        assert_eq!(st["enabled"], false);
        assert_eq!(st["signed_in"], true);
        let again = engine_in(&tmp);
        assert!(!lock(&again.settings).enabled, "a restart stays paused");
        assert_eq!(again.status_json()["signed_in"], true);
        // Sign out forgets it.
        let st = again.op("logout", "", "", "", "").unwrap();
        assert_eq!(st["signed_in"], false);
        // Renew needs the node running.
        assert!(again.op("renew", "", "", "", "").is_err());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn system_choice_is_kept() {
        let tmp = tmp("choice");
        let e = engine_in(&tmp);
        assert!(e.op("system_choice", "", "", "", "maybe").is_err());
        let st = e.op("system_choice", "", "", "", "system").unwrap();
        assert_eq!(st["system"]["choice"], "system");
        assert_eq!(lock(&engine_in(&tmp).settings).system_choice, "system");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    const IP: Ipv4Addr = Ipv4Addr::new(100, 64, 0, 9);

    /// #1055: a failed try away from home left "not online", and "Try Tailscale now" at home then
    /// stayed on the home network.
    #[test]
    fn trying_tailscale_now_forgets_an_earlier_refusal() {
        let tmp = tmp("trynow");
        let mut e = engine_in(&tmp);
        e.connects = tailnet_silent_too;
        *lock(&e.fake_backend) = Some(Backend::System);
        e.remember("192.0.2.7", IP, "den-ps5u");
        {
            let mut st = lock(&e.state);
            let s = st.entry("192.0.2.7".into()).or_default();
            s.lan_ok = Some(true);
            s.tail_ok = Some(false);
        }
        e.test_path("192.0.2.7", 60).unwrap();
        assert_eq!(e.decision("192.0.2.7"), Decision::System(IP));
        e.test_path("192.0.2.7", 0).unwrap();
        assert_eq!(e.decision("192.0.2.7"), Decision::Lan);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    fn at(lan: Option<bool>, ip: Option<Ipv4Addr>, online: Option<bool>) -> Inputs {
        Inputs {
            lan_ok: lan,
            forced: false,
            tailnet_ip: ip,
            online,
        }
    }

    /// The probes of the #1055 tests: home (192.0.2.x) never answers, the tailnet address
    /// (100.64.x) does, and every probe is counted.
    static PROBES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    fn away_from_home(host: &str, _port: u16, _wait: Duration) -> bool {
        PROBES.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        host.starts_with("100.64.")
    }
    fn tailnet_silent_too(_host: &str, _port: u16, _wait: Duration) -> bool {
        false
    }

    /// #1055: the phone left the home Wi-Fi. The last home probe (seconds old) still said
    /// "answers", so every use went to the home address and failed, and nothing looked again
    /// before the next probe. Now a use that gets no answer at home makes the router look again
    /// at once, and the console's tailnet address is used from then on, for every routed port.
    #[test]
    fn a_use_with_no_answer_at_home_looks_again_and_goes_through_tailscale() {
        let tmp = tmp("homefail");
        let mut e = engine_in(&tmp);
        e.connects = away_from_home;
        *lock(&e.fake_backend) = Some(Backend::System);
        e.remember("192.0.2.7", IP, "den-ps5u");
        {
            let mut st = lock(&e.state);
            let s = st.entry("192.0.2.7".into()).or_default();
            s.lan_ok = Some(true);
            s.checked = Instant::now().checked_sub(Duration::from_secs(10));
        }
        // Before: the stale answer sends it home.
        assert_eq!(e.decision("192.0.2.7"), Decision::Lan);
        assert_eq!(Router::dial(&e, "192.0.2.7", 9302, true), None);
        // Discovery got no answer at home.
        assert!(Router::home_failed(&e, "192.0.2.7", "discovery"));
        assert_eq!(e.decision("192.0.2.7"), Decision::System(IP));
        for &(port, udp) in ROUTED {
            assert_eq!(
                Router::dial(&e, "192.0.2.7", port, udp),
                Some(SocketAddr::from((IP, port))),
                "{port}/{}",
                if udp { "udp" } else { "tcp" }
            );
        }
        // Pairing's search (UDP 9295) goes too: it never did.
        assert!(ROUTED.contains(&(9295, true)));
        // A second failure moments later does not probe again.
        let before = PROBES.load(std::sync::atomic::Ordering::SeqCst);
        assert!(Router::home_failed(&e, "192.0.2.7", "helper"));
        assert_eq!(PROBES.load(std::sync::atomic::Ordering::SeqCst), before);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// #1055: the switch to Tailscale is told to the connections (`route::changed`), so the AVA1
    /// pool drops its "does not answer" from the home attempts instead of repeating it in 0 ms.
    #[test]
    fn a_switch_to_tailscale_and_back_is_told_once_each() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static TOLD: AtomicUsize = AtomicUsize::new(0);
        ps5upload_core::route::on_change(|h| {
            if h == "192.0.2.17" {
                TOLD.fetch_add(1, Ordering::SeqCst);
            }
        });
        let tmp = tmp("told");
        let mut e = engine_in(&tmp);
        e.connects = away_from_home;
        *lock(&e.fake_backend) = Some(Backend::System);
        e.remember("192.0.2.17", IP, "den-ps5u");
        {
            let mut st = lock(&e.state);
            let s = st.entry("192.0.2.17".into()).or_default();
            s.lan_ok = Some(true);
            s.checked = Instant::now().checked_sub(Duration::from_secs(10));
        }
        e.note_path("192.0.2.17");
        assert_eq!(
            TOLD.load(Ordering::SeqCst),
            0,
            "home at first: nothing changed"
        );
        assert!(Router::home_failed(&e, "192.0.2.17", "helper"));
        assert_eq!(TOLD.load(Ordering::SeqCst), 1);
        // The same way again: nothing to tell.
        e.note_path("192.0.2.17");
        assert_eq!(TOLD.load(Ordering::SeqCst), 1);
        // Home answers again.
        lock(&e.state).get_mut("192.0.2.17").unwrap().lan_ok = Some(true);
        e.note_path("192.0.2.17");
        assert_eq!(TOLD.load(Ordering::SeqCst), 2);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn a_use_with_no_answer_at_home_stays_home_when_there_is_no_other_way() {
        let tmp = tmp("homefail-none");
        let mut e = engine_in(&tmp);
        e.connects = tailnet_silent_too;
        // No tailnet address known for it (the #1055 check showed nothing about Tailscale).
        *lock(&e.fake_backend) = Some(Backend::System);
        assert!(!Router::home_failed(&e, "192.0.2.8", "discovery"));
        assert_eq!(e.decision("192.0.2.8"), Decision::Lan);
        // Known, but its tailnet address does not answer either: home, not a dead tailnet path.
        e.remember("192.0.2.8", IP, "");
        assert!(!Router::home_failed(&e, "192.0.2.8", "discovery"));
        assert_eq!(e.decision("192.0.2.8"), Decision::Lan);
        // Known, but this device is not on Tailscale.
        *lock(&e.fake_backend) = Some(Backend::None);
        assert!(!Router::home_failed(&e, "192.0.2.8", "discovery"));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn the_line_for_a_use_with_no_answer_at_home_names_every_way() {
        let tmp = tmp("homefail-line");
        let mut e = engine_in(&tmp);
        e.connects = tailnet_silent_too;
        let l = e.home_failed_line(
            "192.0.2.9",
            "discovery",
            Backend::Builtin,
            None,
            Decision::Lan,
        );
        assert!(l.contains("192.0.2.9") && l.contains("discovery"), "{l}");
        assert!(l.contains("knows no Tailscale address"), "{l}");
        assert!(l.contains("still the home address"), "{l}");
        let l = e.home_failed_line(
            "192.0.2.9",
            "pairing",
            Backend::None,
            Some(IP),
            Decision::Lan,
        );
        assert!(
            l.contains("100.64.0.9") && l.contains("not signed in"),
            "{l}"
        );
        let l = e.home_failed_line(
            "192.0.2.9",
            "helper",
            Backend::System,
            Some(IP),
            Decision::System(IP),
        );
        assert!(
            l.contains("through system") && l.contains("Tailscale (the Tailscale app)"),
            "{l}"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn home_first_always() {
        for b in [Backend::Builtin, Backend::System, Backend::None] {
            // Home answers: never the tailnet, whatever else is true.
            assert_eq!(
                decide(b, at(Some(true), Some(IP), Some(true))),
                Decision::Lan
            );
            // Not probed yet: home.
            assert_eq!(decide(b, at(None, Some(IP), Some(true))), Decision::Lan);
            // Away but no tailnet address known: home (nothing else to try).
            assert_eq!(decide(b, at(Some(false), None, Some(true))), Decision::Lan);
        }
    }

    #[test]
    fn away_goes_through_the_tailnet_this_device_has() {
        assert_eq!(
            decide(Backend::Builtin, at(Some(false), Some(IP), Some(true))),
            Decision::Builtin(IP)
        );
        // The built-in node needs the console online in its netmap.
        assert_eq!(
            decide(Backend::Builtin, at(Some(false), Some(IP), Some(false))),
            Decision::Lan
        );
        assert_eq!(
            decide(Backend::Builtin, at(Some(false), Some(IP), None)),
            Decision::Lan
        );
        // The system app: used unless something says the console is offline.
        assert_eq!(
            decide(Backend::System, at(Some(false), Some(IP), None)),
            Decision::System(IP)
        );
        assert_eq!(
            decide(Backend::System, at(Some(false), Some(IP), Some(false))),
            Decision::Lan
        );
        assert_eq!(
            decide(Backend::None, at(Some(false), Some(IP), Some(true))),
            Decision::Lan
        );
    }

    #[test]
    fn test_it_now_goes_through_the_tailnet_from_home() {
        let i = Inputs {
            lan_ok: Some(true),
            forced: true,
            tailnet_ip: Some(IP),
            online: Some(true),
        };
        assert_eq!(decide(Backend::Builtin, i), Decision::Builtin(IP));
        assert_eq!(decide(Backend::System, i), Decision::System(IP));
        assert_eq!(decide(Backend::None, i), Decision::Lan);
    }

    #[test]
    fn test_path_needs_a_way_and_an_address() {
        let tmp = tmp("testpath");
        let e = engine_in(&tmp);
        // Ending a test always works.
        assert!(e.test_path("192.0.2.10", 0).is_ok());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn a_console_added_away_then_met_at_home_is_one_known_console() {
        let tmp = tmp("placeholder");
        let e = engine_in(&tmp);
        // Added away by its tailnet address (no home address known yet).
        e.remember("100.64.0.9", IP, "den-ps5u");
        assert_eq!(e.known_hosts_for(IP), vec!["100.64.0.9"]);
        // "Try Tailscale now" worked once.
        e.note_tested("100.64.0.9");
        let tested = lock(&e.known)[0].tested_at;
        assert!(tested > 0);
        // Reached at home: the home address takes over, the name and test result kept.
        e.remember("192.168.1.20", IP, "");
        let known = lock(&e.known).clone();
        assert_eq!(known.len(), 1, "{known:?}");
        assert_eq!(known[0].host, "192.168.1.20");
        assert_eq!(known[0].name, "den-ps5u");
        assert_eq!(known[0].tested_at, tested);
        assert_eq!(e.known_name_for(IP), "den-ps5u");
        // Kept across a restart, and in the status.
        let again = TailnetEngine::new(Some(tmp.clone()));
        assert_eq!(lock(&again.known).clone(), known);
        let st = again.status_json();
        assert_eq!(st["consoles"][0]["tested_at"], tested);
        assert_eq!(st["consoles"][0]["host"], "192.168.1.20");
        // Remembered again unchanged: still one.
        again.remember("192.168.1.20", IP, "den-ps5u");
        assert_eq!(lock(&again.known).len(), 1);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
