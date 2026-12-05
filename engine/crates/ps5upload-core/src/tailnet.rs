//! "Put this PS5 on Tailscale": the helper's tailnet node (`payload/src/tailnet_node.c`,
//! management method 198 `tailnet`; the C core is `tailnet/` in the repo root).
//!
//! The console then serves exactly TCP 9295 + 9120 and UDP 9295 + 9296 + 9302 to the user's tailnet
//! (an allow-list in the core AND the tailnet's own ACL), plus the TCP ports the user turns on
//! with `ports` (off by default: a list, or every TCP port; the same gate). Every call answers `Ok(None)` when
//! the helper predates this feature (`ERR_UNKNOWN_METHOD`); a refusal is an `Err` whose cause
//! carries the helper's `{"ok":false,"err":..}`.

use std::net::{Ipv4Addr, SocketAddr, ToSocketAddrs};

use anyhow::{bail, Result};
use serde_json::{json, Map, Value};

use crate::console_files::is_unsupported;
use crate::mgmt::{self, m};

/// Tailscale's own control server, used when the user did not pick another one (Headscale).
pub const DEFAULT_CONTROL_URL: &str = "https://controlplane.tailscale.com";

/// What the app asks of the console's node.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Op {
    #[default]
    Status,
    /// Join (or stay joined). Empty fields keep what the console has saved.
    Enable {
        control_url: String,
        hostname: String,
        authkey: String,
    },
    /// Leave the tailnet, keep the keys (turning it back on needs no new sign-in).
    Disable,
    /// Leave and forget the keys: the next enable signs in again.
    Logout,
    /// The device name, any time (applied now while on; the address stays).
    Rename { hostname: String },
    /// Renew the sign-in keeping the node (its address and name): a login URL follows.
    Renew,
    /// Which tailnet devices may reach the PS5: `mode` "all" or "listed" (empty keeps it), and
    /// the list as "100.a.b.c,100.d.e.f".
    Allow { mode: String, list: String },
    /// Add one device (its tailnet IPv4) to the list.
    AllowAdd { ip: String },
    /// Stop showing a device the list turned away (`blocked_recent`), until the helper restarts.
    BlockedIgnore { ip: String },
    /// The addresses of the DERP relays the console's map names only by host name (it has no
    /// DNS), as "host=a.b.c.d,…": the whole list. Sent by the engine, never by the user.
    DerpAddrs { list: String },
    /// "Also reach these ports on the PS5 over Tailscale": TCP ports and ranges as
    /// "2121,8084,2122-2130" (empty: none), every TCP port, and the FTP passive helper for 2121.
    /// `None` keeps what the console has saved.
    Ports {
        list: Option<String>,
        all: Option<bool>,
        ftp: Option<bool>,
    },
    /// "Extra public address" (#1055): UDP addresses on a server the user controls, each forwarded
    /// by them to the console's tailnet UDP port, as "a.b.c.d:port,…" (empty: none). The console
    /// announces them as more direct-path candidates. The whole list each time.
    Endpoints { list: String },
}

/// The helper's own console-only ports: never forwarded over Tailscale (`tailnet_node.c`
/// EXTRA_RESERVED). A range around one is fine (that port is skipped); naming one alone is refused.
pub const EXTRA_RESERVED: [u16; 7] = [9181, 9182, 9183, 9184, 9185, 9186, 9187];
/// At most this many entries in the list (the core's TN_EXTRA_RANGES_MAX) ...
pub const EXTRA_ENTRIES_MAX: usize = 32;
/// ... naming at most this many ports in all; more is what "All TCP ports" is for.
pub const EXTRA_PORTS_MAX: u32 = 1024;

/// "2121, 8084 744,2122-2130" -> "2121,8084,744,2122-2130" (repeats dropped), or why not.
pub fn normalize_ports(list: &str) -> Result<String> {
    let mut out: Vec<(u16, u16)> = Vec::new();
    let mut total = 0u32;
    for item in list
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
    {
        let parse = |s: &str| -> Option<u16> {
            if s.is_empty() || s.len() > 5 || !s.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            s.parse::<u16>().ok().filter(|p| *p > 0)
        };
        let (lo, hi) = match item.split_once('-') {
            Some((a, b)) => (parse(a), parse(b)),
            None => (parse(item), parse(item)),
        };
        let (Some(lo), Some(hi)) = (lo, hi) else {
            bail!("{item:?} is not a port (1-65535) or a range like 2122-2130");
        };
        if hi < lo {
            bail!("{item:?}: the range must go from low to high");
        }
        if lo == hi && EXTRA_RESERVED.contains(&lo) {
            bail!("port {lo} is one of PS5Upload's own console-only ports and is never shared");
        }
        if out.contains(&(lo, hi)) {
            continue;
        }
        total += u32::from(hi - lo) + 1;
        if out.len() >= EXTRA_ENTRIES_MAX || total > EXTRA_PORTS_MAX {
            bail!(
                "too many ports: at most {EXTRA_ENTRIES_MAX} entries and {EXTRA_PORTS_MAX} ports; \
                 use \"All TCP ports\" instead"
            );
        }
        out.push((lo, hi));
    }
    Ok(out
        .iter()
        .map(|(lo, hi)| {
            if lo == hi {
                lo.to_string()
            } else {
                format!("{lo}-{hi}")
            }
        })
        .collect::<Vec<_>>()
        .join(","))
}

/// At most this many extra public addresses (the core's TN_EXTRA_EPS_MAX).
pub const EXTRA_ENDPOINTS_MAX: usize = 4;

/// An address no peer on the internet can reach, so never an extra public address: "this
/// network", private ranges, the shared CGNAT and Tailscale range, loopback, link-local, and
/// multicast and up (the core's `ep_not_public`).
fn endpoint_not_public(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 0
        || ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || a >= 224
        || (a == 100 && (b & 0xc0) == 64)
}

/// "203.0.113.5:40000, 198.51.100.7:1" -> "203.0.113.5:40000,198.51.100.7:1" (repeats dropped),
/// or why not. IPv4 literals with a port only: the console has no DNS to look a name up, and its
/// tailnet socket is IPv4. The helper checks the same again.
pub fn normalize_endpoints(list: &str) -> Result<String> {
    let mut out: Vec<std::net::SocketAddrV4> = Vec::new();
    for item in list
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
    {
        if item.starts_with('[') || item.matches(':').count() > 1 {
            bail!("{item:?}: IPv6 addresses are not supported; use the server's IPv4 address");
        }
        let Ok(sa) = item.parse::<std::net::SocketAddrV4>() else {
            bail!("{item:?} is not an address like 203.0.113.5:40000 (an IPv4 address and a UDP port; names are not looked up)");
        };
        if sa.port() == 0 {
            bail!("{item:?}: the port must be 1-65535");
        }
        if endpoint_not_public(*sa.ip()) {
            bail!("{item:?} is not a public internet address");
        }
        if out.contains(&sa) {
            continue;
        }
        if out.len() >= EXTRA_ENDPOINTS_MAX {
            bail!("at most {EXTRA_ENDPOINTS_MAX} extra public addresses");
        }
        out.push(sa);
    }
    Ok(out
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(","))
}

/// The fields of an op request beyond its name.
#[derive(Clone, Debug, Default)]
pub struct OpFields<'a> {
    pub control_url: &'a str,
    pub hostname: &'a str,
    pub authkey: &'a str,
    pub allow_mode: &'a str,
    pub allow: &'a str,
    pub ip: &'a str,
    /// `ports`: the list (None keeps it), every TCP port, the FTP helper.
    pub extra_ports: Option<&'a str>,
    pub all_ports: Option<bool>,
    pub ftp_pasv: Option<bool>,
    /// `endpoints`: the extra public addresses (required for that op; "" clears them).
    pub extra_endpoints: Option<&'a str>,
}

impl Op {
    pub fn parse(op: &str, control_url: &str, hostname: &str, authkey: &str) -> Result<Op> {
        Self::parse_fields(
            op,
            &OpFields {
                control_url,
                hostname,
                authkey,
                ..Default::default()
            },
        )
    }

    pub fn parse_fields(op: &str, f: &OpFields) -> Result<Op> {
        let (control_url, hostname, authkey) = (f.control_url, f.hostname, f.authkey);
        Ok(match op {
            "" | "status" => Op::Status,
            "enable" => Op::Enable {
                control_url: control_url.trim().to_string(),
                hostname: hostname.trim().to_string(),
                authkey: authkey.trim().to_string(),
            },
            "disable" => Op::Disable,
            "logout" => Op::Logout,
            "rename" => {
                let h = hostname.trim();
                if h.is_empty() || h.len() > 63 {
                    bail!("a device name is 1 to 63 characters");
                }
                Op::Rename {
                    hostname: h.to_string(),
                }
            }
            "renew" => Op::Renew,
            "allow" => {
                let mode = f.allow_mode.trim();
                if !mode.is_empty() && mode != "all" && mode != "listed" {
                    bail!("allow_mode must be \"all\" or \"listed\"");
                }
                for ip in f.allow.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if tailnet_ip(&json!({ "ip": ip })).is_none() {
                        bail!("{ip:?} is not a Tailscale address (100.64.0.0/10)");
                    }
                }
                Op::Allow {
                    mode: mode.to_string(),
                    list: f.allow.trim().to_string(),
                }
            }
            "allow_add" | "blocked_ignore" => {
                if tailnet_ip(&json!({ "ip": f.ip.trim() })).is_none() {
                    bail!("ip must be a Tailscale address (100.64.0.0/10)");
                }
                let ip = f.ip.trim().to_string();
                if op == "allow_add" {
                    Op::AllowAdd { ip }
                } else {
                    Op::BlockedIgnore { ip }
                }
            }
            "ports" => {
                let list = f.extra_ports.map(normalize_ports).transpose()?;
                if list.is_none() && f.all_ports.is_none() && f.ftp_pasv.is_none() {
                    bail!("ports needs extra_ports, all_ports or ftp_pasv");
                }
                Op::Ports {
                    list,
                    all: f.all_ports,
                    ftp: f.ftp_pasv,
                }
            }
            "endpoints" => {
                let Some(list) = f.extra_endpoints else {
                    bail!("endpoints needs extra_endpoints (\"\" for none)");
                };
                Op::Endpoints {
                    list: normalize_endpoints(list)?,
                }
            }
            other => bail!("unknown op {other:?}"),
        })
    }

    pub fn mutates(&self) -> bool {
        !matches!(self, Op::Status)
    }
}

/// The host part of an http(s) URL, or None.
fn url_host(url: &str) -> Option<(String, u16)> {
    let (rest, port) = match url.strip_prefix("https://") {
        Some(r) => (r, 443),
        None => (url.strip_prefix("http://")?, 80),
    };
    let hostport = rest.split(['/', '?', '#']).next().unwrap_or("");
    if hostport.is_empty() || hostport.starts_with('[') {
        return None;
    }
    match hostport.rsplit_once(':') {
        Some((h, p)) => Some((h.to_string(), p.parse().ok()?)),
        None => Some((hostport.to_string(), port)),
    }
}

/// The console has no DNS resolver of its own: the engine resolves the control host and hands
/// the console an IPv4 address to dial when its own lookup fails (TLS still checks the name).
pub fn resolve_control_v4(url: &str) -> Option<String> {
    let (host, port) = url_host(url)?;
    if host.parse::<std::net::Ipv4Addr>().is_ok() {
        return Some(host);
    }
    let addrs = (host.as_str(), port).to_socket_addrs().ok()?;
    addrs.into_iter().find_map(|a| match a {
        SocketAddr::V4(v4) => Some(v4.ip().to_string()),
        SocketAddr::V6(_) => None,
    })
}

/// The most relay names the helper takes (`TN_DERP_ADDRS_MAX` in the tailnet core).
pub const DERP_ADDRS_MAX: usize = 16;

/// A DNS name the helper accepts in `derp_addrs`: letters, digits, '-', '_', '.', 1 to 63 bytes.
fn derp_host_ok(h: &str) -> bool {
    !h.is_empty()
        && h.len() < 64
        && h.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// The relay names the console asks the app to resolve (`derp_resolve` in its status): the DERP
/// map's relays with a HostName but no IPv4. Empty for a helper older than this.
pub fn derp_resolve_hosts(status: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for h in status
        .get("derp_resolve")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if derp_host_ok(h) && !out.iter().any(|o| o.eq_ignore_ascii_case(h)) {
            out.push(h.to_string());
        }
        if out.len() == DERP_ADDRS_MAX {
            break;
        }
    }
    out
}

/// The first IPv4 (A record) a relay name resolves to here, or None.
pub fn resolve_v4(host: &str) -> Option<Ipv4Addr> {
    (host, 443).to_socket_addrs().ok()?.find_map(|a| match a {
        SocketAddr::V4(v4) => Some(*v4.ip()),
        SocketAddr::V6(_) => None,
    })
}

/// What to send the console for its relay names (see [`derp_addrs_update`]).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct DerpUpdate {
    /// `Some` when the console's list differs from what the names resolve to now.
    pub op: Option<Op>,
    /// The names that did not resolve (a kept older address still goes in `op`).
    pub unresolved: Vec<String>,
}

/// The console's relay names (`derp_resolve`) resolved with `resolve`, against the list it has
/// (`derp_addrs`). A name that does not resolve now keeps the address the console already has,
/// if any (a passing DNS failure must not take a working relay away). Names the map no longer
/// asks for are dropped when it asks for others. Nothing to send when the list is the same, or
/// when the console asks for nothing: while its node is off it has no map, and the list it keeps
/// is what lets the relay work after a restart with the app away.
pub fn derp_addrs_update(status: &Value, resolve: impl Fn(&str) -> Option<Ipv4Addr>) -> DerpUpdate {
    let hosts = derp_resolve_hosts(status);
    if hosts.is_empty() {
        return DerpUpdate::default();
    }
    let current: Vec<(String, String)> = status
        .get("derp_addrs")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split(',')
        .filter_map(|e| e.trim().split_once('='))
        .map(|(h, ip)| (h.to_string(), ip.to_string()))
        .collect();
    let mut update = DerpUpdate::default();
    let mut list = Vec::new();
    for h in &hosts {
        let ip = match resolve(h) {
            Some(ip) => Some(ip.to_string()),
            None => {
                update.unresolved.push(h.clone());
                current
                    .iter()
                    .find(|(c, _)| c.eq_ignore_ascii_case(h))
                    .map(|(_, ip)| ip.clone())
            }
        };
        if let Some(ip) = ip {
            list.push(format!("{h}={ip}"));
        }
    }
    let list = list.join(",");
    let have = status
        .get("derp_addrs")
        .and_then(Value::as_str)
        .unwrap_or("");
    // An older helper has no `derp_addrs`: never send it an op it does not know.
    if status.get("derp_addrs").is_some() && list != have {
        update.op = Some(Op::DerpAddrs { list });
    }
    update
}

/// The request body the helper reads.
pub fn request_body(op: &Op) -> Value {
    match op {
        Op::Status => json!({ "op": "status" }),
        Op::Disable => json!({ "op": "disable" }),
        Op::Logout => json!({ "op": "logout" }),
        Op::Rename { hostname } => json!({ "op": "rename", "hostname": hostname }),
        Op::Renew => json!({ "op": "renew" }),
        Op::Allow { mode, list } => {
            let mut b = Map::new();
            b.insert("op".into(), json!("allow"));
            if !mode.is_empty() {
                b.insert("allow_mode".into(), json!(mode));
            }
            b.insert("allow".into(), json!(list));
            Value::Object(b)
        }
        Op::AllowAdd { ip } => json!({ "op": "allow_add", "ip": ip }),
        Op::BlockedIgnore { ip } => json!({ "op": "blocked_ignore", "ip": ip }),
        Op::DerpAddrs { list } => json!({ "op": "derp_addrs", "derp_addrs": list }),
        Op::Endpoints { list } => json!({ "op": "endpoints", "extra_endpoints": list }),
        Op::Ports { list, all, ftp } => {
            let mut b = Map::new();
            b.insert("op".into(), json!("ports"));
            if let Some(list) = list {
                b.insert("extra_ports".into(), json!(list));
            }
            if let Some(all) = all {
                b.insert("all_ports".into(), json!(all));
            }
            if let Some(ftp) = ftp {
                b.insert("ftp_pasv".into(), json!(ftp));
            }
            Value::Object(b)
        }
        Op::Enable {
            control_url,
            hostname,
            authkey,
        } => {
            let mut b = Map::new();
            b.insert("op".into(), json!("enable"));
            if !control_url.is_empty() {
                b.insert("control_url".into(), json!(control_url));
            }
            if !hostname.is_empty() {
                b.insert("hostname".into(), json!(hostname));
            }
            if !authkey.is_empty() {
                b.insert("authkey".into(), json!(authkey));
            }
            let url = if control_url.is_empty() {
                DEFAULT_CONTROL_URL
            } else {
                control_url.as_str()
            };
            if let Some(ip) = resolve_control_v4(url) {
                b.insert("control_addr".into(), json!(ip));
            }
            Value::Object(b)
        }
    }
}

/// One call to the console's node. `Ok(None)`: the helper is older than this feature.
pub fn console(addr: &str, op: &Op) -> Result<Option<Value>> {
    if let Op::Enable { control_url, .. } = op {
        if !control_url.is_empty() && url_host(control_url).is_none() {
            bail!("control URL must be http:// or https://");
        }
    }
    let body = serde_json::to_vec(&request_body(op))?;
    match mgmt::call(addr, m::TAILNET, &body) {
        Ok(b) => Ok(Some(serde_json::from_slice(&b)?)),
        Err(e) if is_unsupported(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The console's tailnet address when its node runs, for "use it when away" (100.64.0.0/10).
pub fn tailnet_ip(status: &Value) -> Option<String> {
    let ip = status.get("ip")?.as_str()?;
    let v4: std::net::Ipv4Addr = ip.parse().ok()?;
    let o = v4.octets();
    (o[0] == 100 && (o[1] & 0xc0) == 64).then(|| ip.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ops_parse() {
        assert_eq!(Op::parse("", "", "", "").unwrap(), Op::Status);
        assert_eq!(Op::parse("logout", "", "", "").unwrap(), Op::Logout);
        assert!(Op::parse("reboot", "", "", "").is_err());
        assert!(!Op::Status.mutates());
        assert!(Op::Disable.mutates());
        assert_eq!(
            Op::parse("rename", "", " den-ps5u ", "").unwrap(),
            Op::Rename {
                hostname: "den-ps5u".into()
            }
        );
        assert!(Op::parse("rename", "", " ", "").is_err());
        assert_eq!(Op::parse("renew", "", "", "").unwrap(), Op::Renew);
        let f = OpFields {
            allow_mode: "listed",
            allow: "100.64.0.5, 100.101.2.3",
            ..Default::default()
        };
        let op = Op::parse_fields("allow", &f).unwrap();
        assert_eq!(request_body(&op)["allow_mode"], "listed");
        let bad = OpFields {
            allow: "192.168.1.2",
            ..Default::default()
        };
        assert!(Op::parse_fields("allow", &bad).is_err());
        let mode = OpFields {
            allow_mode: "some",
            ..Default::default()
        };
        assert!(Op::parse_fields("allow", &mode).is_err());
        let add = OpFields {
            ip: "100.64.0.7",
            ..Default::default()
        };
        assert_eq!(
            request_body(&Op::parse_fields("allow_add", &add).unwrap())["ip"],
            "100.64.0.7"
        );
        assert!(Op::parse_fields("allow_add", &OpFields::default()).is_err());
        assert_eq!(
            request_body(&Op::parse_fields("blocked_ignore", &add).unwrap()),
            json!({ "op": "blocked_ignore", "ip": "100.64.0.7" })
        );
        assert!(Op::parse_fields("blocked_ignore", &OpFields::default()).is_err());
    }

    #[test]
    fn ports_op_checks_the_list_and_sends_only_what_changes() {
        assert_eq!(
            normalize_ports("2121, 8084 744,2122-2130,8084,").unwrap(),
            "2121,8084,744,2122-2130"
        );
        assert_eq!(normalize_ports("").unwrap(), "");
        assert_eq!(normalize_ports("9100-9200").unwrap(), "9100-9200"); // around 9181: fine
        for bad in [
            "0",
            "65536",
            "2130-2122",
            "21a",
            "-5",
            "5-",
            "1-2-3",
            "9181",
            "9187",
            "1-1025",
            "123456",
            "2121;2122",
            "+80",
        ] {
            assert!(normalize_ports(bad).is_err(), "{bad} should be refused");
        }
        let many = (3000..3033)
            .map(|p| p.to_string())
            .collect::<Vec<_>>()
            .join(",");
        assert!(normalize_ports(&many).is_err());
        assert!(normalize_ports(&many[..many.rfind(',').unwrap()]).is_ok()); // 32 entries
        let f = OpFields {
            extra_ports: Some("2121, 8084"),
            ftp_pasv: Some(true),
            ..Default::default()
        };
        assert_eq!(
            request_body(&Op::parse_fields("ports", &f).unwrap()),
            json!({ "op": "ports", "extra_ports": "2121,8084", "ftp_pasv": true })
        );
        let all = OpFields {
            all_ports: Some(false),
            ..Default::default()
        };
        assert_eq!(
            request_body(&Op::parse_fields("ports", &all).unwrap()),
            json!({ "op": "ports", "all_ports": false })
        );
        assert!(Op::parse_fields("ports", &OpFields::default()).is_err());
        let bad = OpFields {
            extra_ports: Some("9182"),
            ..Default::default()
        };
        assert!(Op::parse_fields("ports", &bad).is_err());
        assert!(Op::parse_fields("ports", &f).unwrap().mutates());
    }

    #[test]
    fn endpoints_op_checks_the_list() {
        assert_eq!(
            normalize_endpoints("203.0.113.5:40000, 198.51.100.7:1 203.0.113.5:40000,").unwrap(),
            "203.0.113.5:40000,198.51.100.7:1"
        );
        assert_eq!(normalize_endpoints("").unwrap(), "");
        assert_eq!(
            normalize_endpoints("172.32.0.1:1,100.128.0.1:1,223.255.255.254:65535,11.0.0.1:2")
                .unwrap(),
            "172.32.0.1:1,100.128.0.1:1,223.255.255.254:65535,11.0.0.1:2"
        );
        for bad in [
            "203.0.113.5",
            "203.0.113.5:0",
            "203.0.113.5:65536",
            "vps.example.com:40000",
            "[2001:db8::1]:40000",
            "2001:db8::1:40000",
            "192.168.1.20:41641",
            "10.0.0.1:1",
            "172.16.0.1:1",
            "100.64.0.1:1",
            "100.127.255.1:1",
            "127.0.0.1:1",
            "169.254.1.1:1",
            "0.0.0.0:1",
            "224.0.0.1:1",
            "255.255.255.255:1",
            "1.1.1.1:1,1.1.1.2:1,1.1.1.3:1,1.1.1.4:1,1.1.1.5:1",
            "203.0.113.5:40000;198.51.100.7:1",
        ] {
            assert!(normalize_endpoints(bad).is_err(), "{bad} should be refused");
        }
        let f = OpFields {
            extra_endpoints: Some(" 203.0.113.5:40000 "),
            ..Default::default()
        };
        let op = Op::parse_fields("endpoints", &f).unwrap();
        assert!(op.mutates());
        assert_eq!(
            request_body(&op),
            json!({ "op": "endpoints", "extra_endpoints": "203.0.113.5:40000" })
        );
        let clear = OpFields {
            extra_endpoints: Some(""),
            ..Default::default()
        };
        assert_eq!(
            request_body(&Op::parse_fields("endpoints", &clear).unwrap()),
            json!({ "op": "endpoints", "extra_endpoints": "" })
        );
        assert!(Op::parse_fields("endpoints", &OpFields::default()).is_err());
    }

    #[test]
    fn url_hosts() {
        assert_eq!(
            url_host("https://controlplane.tailscale.com"),
            Some(("controlplane.tailscale.com".into(), 443))
        );
        assert_eq!(
            url_host("http://hs.example:8080/x"),
            Some(("hs.example".into(), 8080))
        );
        assert_eq!(url_host("ftp://x"), None);
        assert_eq!(url_host("https://"), None);
        assert_eq!(
            resolve_control_v4("http://192.0.2.7:8080").as_deref(),
            Some("192.0.2.7")
        );
    }

    #[test]
    fn enable_body_keeps_empty_fields_out_and_never_logs_key() {
        let b = request_body(&Op::Enable {
            control_url: "http://192.0.2.7:8080".into(),
            hostname: String::new(),
            authkey: "tskey-x".into(),
        });
        assert_eq!(b["op"], "enable");
        assert_eq!(b["control_addr"], "192.0.2.7");
        assert!(b.get("hostname").is_none());
        assert_eq!(b["authkey"], "tskey-x");
    }

    #[test]
    fn derp_names_resolved_for_the_console() {
        let ip = |s: &str| s.parse::<Ipv4Addr>().ok();
        let dns = |h: &str| match h {
            "relay.example.com" => ip("192.0.2.9"),
            "relay2.example.com" => ip("192.0.2.10"),
            _ => None,
        };
        // An older helper: nothing asked, nothing sent.
        assert_eq!(
            derp_addrs_update(&json!({ "ip": "100.64.0.2" }), dns),
            DerpUpdate::default()
        );
        // Nothing to resolve and nothing kept: nothing to send.
        let none = json!({ "derp_addrs": "", "derp_resolve": [] });
        assert_eq!(derp_addrs_update(&none, dns), DerpUpdate::default());
        // Two names: both sent, in the console's order; bad and repeated names left out.
        let st = json!({
            "derp_addrs": "",
            "derp_resolve": ["relay2.example.com", "relay.example.com", "RELAY.example.com", "bad name", "x\"y"]
        });
        assert_eq!(
            derp_resolve_hosts(&st),
            vec!["relay2.example.com", "relay.example.com"]
        );
        let u = derp_addrs_update(&st, dns);
        assert!(u.unresolved.is_empty());
        let op = u.op.expect("an update");
        assert_eq!(
            request_body(&op),
            json!({ "op": "derp_addrs", "derp_addrs": "relay2.example.com=192.0.2.10,relay.example.com=192.0.2.9" })
        );
        // The console has them already: nothing to send.
        let same = json!({
            "derp_addrs": "relay2.example.com=192.0.2.10,relay.example.com=192.0.2.9",
            "derp_resolve": ["relay2.example.com", "relay.example.com"]
        });
        assert_eq!(derp_addrs_update(&same, dns).op, None);
        // A new address for one: sent again.
        let moved = json!({
            "derp_addrs": "relay2.example.com=192.0.2.10,relay.example.com=192.0.2.1",
            "derp_resolve": ["relay2.example.com", "relay.example.com"]
        });
        assert!(derp_addrs_update(&moved, dns).op.is_some());
        // A name that does not resolve: reported; the console's older address for it is kept.
        let gone = json!({
            "derp_addrs": "down.example.com=192.0.2.44",
            "derp_resolve": ["down.example.com", "never.example.com", "relay.example.com"]
        });
        let u = derp_addrs_update(&gone, dns);
        assert_eq!(u.unresolved, vec!["down.example.com", "never.example.com"]);
        assert_eq!(
            u.op,
            Some(Op::DerpAddrs {
                list: "down.example.com=192.0.2.44,relay.example.com=192.0.2.9".into()
            })
        );
        // The map names another relay now: the old one's address is dropped.
        let other = json!({
            "derp_addrs": "old.example.com=192.0.2.5",
            "derp_resolve": ["relay.example.com"]
        });
        assert_eq!(
            derp_addrs_update(&other, dns).op,
            Some(Op::DerpAddrs {
                list: "relay.example.com=192.0.2.9".into()
            })
        );
        // Nothing asked (the node is off, no map): the saved list stays.
        let off = json!({ "derp_addrs": "old.example.com=192.0.2.5", "derp_resolve": [] });
        assert_eq!(derp_addrs_update(&off, dns), DerpUpdate::default());
        // Never more than the helper takes.
        let many: Vec<String> = (0..40).map(|i| format!("r{i}.example")).collect();
        assert_eq!(
            derp_resolve_hosts(&json!({ "derp_resolve": many })).len(),
            DERP_ADDRS_MAX
        );
        // A real lookup of an IPv4 literal needs no DNS.
        assert_eq!(resolve_v4("192.0.2.7"), ip("192.0.2.7"));
        assert!(Op::DerpAddrs {
            list: String::new()
        }
        .mutates());
    }

    #[test]
    fn tailnet_ip_only_cgnat_range() {
        assert_eq!(
            tailnet_ip(&json!({"ip":"100.64.0.5"})).as_deref(),
            Some("100.64.0.5")
        );
        assert_eq!(
            tailnet_ip(&json!({"ip":"100.127.255.1"})).as_deref(),
            Some("100.127.255.1")
        );
        assert_eq!(tailnet_ip(&json!({"ip":"100.128.0.1"})), None);
        assert_eq!(tailnet_ip(&json!({"ip":"192.168.1.2"})), None);
        assert_eq!(tailnet_ip(&json!({"ip":""})), None);
    }
}
