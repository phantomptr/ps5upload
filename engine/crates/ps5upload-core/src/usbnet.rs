//! A USB Ethernet adapter on the PS5 (EXPERIMENTAL): the helper drives a Realtek 2.5G/5G/10G
//! adapter with its own driver and TCP stack, and serves the helper's AVA1 port (9120) and
//! Minion (9180) on the adapter's own address, each connection joined to 127.0.0.1 on the
//! console. The console's built-in network is not touched. Management method 206 `usbnet`
//! (`payload/include/usbnet.h` has the contract); the engine's routing is
//! `ps5upload-engine/src/usbnet_engine.rs`.
//!
//! Every call answers `Ok(None)` when the helper predates this feature (`ERR_UNKNOWN_METHOD`);
//! a refusal is an `Err` whose cause carries the helper's `{"ok":false,"err":..}`.

use std::net::Ipv4Addr;

use anyhow::{bail, Result};
use serde_json::{json, Value};

use crate::console_files::is_unsupported;
use crate::mgmt::{self, m};

/// What the app asks of the console's adapter.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Op {
    #[default]
    Status,
    /// The setting, kept on the console.
    Enable,
    Disable,
    /// A static address (`ip` "" goes back to DHCP; then `mask` and `gateway` are not sent).
    Address {
        ip: String,
        mask: String,
        gateway: String,
    },
    /// Large packets (experimental, off unless turned on), kept on the console: a 9000-byte MTU
    /// and the chip's receive checksums. The helper starts the adapter again for it.
    Large(bool),
    /// Receive tuning (experimental, #986), kept on the console: one of [`TUNE_OPS`] (16K packets
    /// or 9000, the receive path as before or pipelined, the receive transfer size). The helper
    /// starts the adapter again for it.
    Tune(&'static str),
}

/// The receive tuning ops the helper takes (`payload/include/usbnet.h`), each the whole request.
/// `rx_kib_0` is automatic (128 KiB on the RTL8157/8159 since 13.0.22), `rx_kib_48` the old size
/// chosen by hand; `rx_deep` / `rx_normal` is "Maximum speed" (more receive buffers, #986).
pub const TUNE_OPS: [&str; 11] = [
    "mtu_16k",
    "mtu_9000",
    "rx_classic",
    "rx_pipelined",
    "rx_kib_0",
    "rx_kib_48",
    "rx_kib_64",
    "rx_kib_96",
    "rx_kib_128",
    "rx_deep",
    "rx_normal",
];

/// A dotted IPv4 address the helper takes: four plain numbers, no leading zeros, no spaces
/// (`usbnet_ipv4_ok` in the helper).
pub fn ipv4_ok(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    parts.len() == 4
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.len() <= 3
                && p.bytes().all(|b| b.is_ascii_digit())
                && (p.len() == 1 || !p.starts_with('0'))
                && p.parse::<u16>().is_ok_and(|n| n <= 255)
        })
}

impl Op {
    /// `op` with its fields as the route takes them. `mask` and `gateway` are optional with a
    /// static `ip` (the helper keeps its defaults), but must be addresses when given.
    pub fn parse(op: &str, ip: &str, mask: &str, gateway: &str) -> Result<Op> {
        Ok(match op {
            "" | "status" => Op::Status,
            "enable" => Op::Enable,
            "disable" => Op::Disable,
            "large_on" => Op::Large(true),
            "large_off" => Op::Large(false),
            "address" => {
                let (ip, mask, gateway) = (ip.trim(), mask.trim(), gateway.trim());
                if !ip.is_empty() {
                    if !ipv4_ok(ip) {
                        bail!("ip must be an IPv4 address like 192.168.1.50 (or empty for DHCP)");
                    }
                    for (name, v) in [("mask", mask), ("gateway", gateway)] {
                        if !v.is_empty() && !ipv4_ok(v) {
                            bail!("{name} must be an IPv4 address");
                        }
                    }
                }
                Op::Address {
                    ip: ip.to_string(),
                    mask: mask.to_string(),
                    gateway: gateway.to_string(),
                }
            }
            other => match TUNE_OPS.iter().find(|o| **o == other) {
                Some(o) => Op::Tune(o),
                None => bail!("unknown op {other:?}"),
            },
        })
    }

    pub fn mutates(&self) -> bool {
        !matches!(self, Op::Status)
    }
}

/// The request body the helper reads.
pub fn request_body(op: &Op) -> Value {
    match op {
        Op::Status => json!({ "op": "status" }),
        Op::Enable => json!({ "op": "enable" }),
        Op::Disable => json!({ "op": "disable" }),
        Op::Large(on) => json!({ "op": if *on { "large_on" } else { "large_off" } }),
        Op::Tune(op) => json!({ "op": op }),
        Op::Address { ip, .. } if ip.is_empty() => json!({ "op": "address", "ip": "" }),
        Op::Address { ip, mask, gateway } => {
            let mut b = json!({ "op": "address", "ip": ip });
            if !mask.is_empty() {
                b["mask"] = json!(mask);
            }
            if !gateway.is_empty() {
                b["gateway"] = json!(gateway);
            }
            b
        }
    }
}

/// One call to the console's adapter. `Ok(None)`: the helper is older than this feature.
pub fn console(addr: &str, op: &Op) -> Result<Option<Value>> {
    let body = serde_json::to_vec(&request_body(op))?;
    match mgmt::call(addr, m::USBNET, &body) {
        Ok(b) => Ok(Some(serde_json::from_slice(&b)?)),
        Err(e) if is_unsupported(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The adapter while it serves: where this computer may reach the helper's AVA1 port on it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Brief {
    pub ip: Ipv4Addr,
    pub port: u16,
    /// The link's speed (Mb/s; 0 when the helper did not say).
    pub mbps: u32,
    /// "RTL8156B", "RTL8157", "RTL8159", or "" when not said.
    pub chip: String,
}

/// What a status said about the adapter.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Seen {
    /// Nothing: a helper from before this feature (no `usbnet` key).
    Absent,
    /// The helper knows the feature, and no adapter serves now.
    NotServing,
    Serving(Brief),
}

fn brief_fields(v: &Value, mbps_key: &str, chip: Option<&str>) -> Option<Brief> {
    let ip: Ipv4Addr = v.get("ip")?.as_str()?.parse().ok()?;
    if ip.is_unspecified() || ip.is_loopback() {
        return None;
    }
    let port = v
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p != 0)
        .unwrap_or(9120);
    Some(Brief {
        ip,
        port,
        mbps: v
            .get(mbps_key)
            .and_then(Value::as_u64)
            .map_or(0, |n| n.min(u32::MAX as u64) as u32),
        chip: chip
            .or_else(|| v.get("chip").and_then(Value::as_str))
            .unwrap_or("")
            .to_string(),
    })
}

/// node.status's `usbnet`: `{"ip","port","mbps","chip"}` while the adapter serves, `null`
/// otherwise, absent from an older helper.
pub fn from_node_status(status: &Value) -> Seen {
    match status.get("usbnet") {
        None => Seen::Absent,
        Some(Value::Null) => Seen::NotServing,
        Some(v) => brief_fields(v, "mbps", None).map_or(Seen::NotServing, Seen::Serving),
    }
}

/// The method's own answer (`state` "ready" with an address is serving).
pub fn from_status(status: &Value) -> Seen {
    if status.get("state").and_then(Value::as_str) != Some("ready") {
        return Seen::NotServing;
    }
    let chip = status
        .get("adapter")
        .and_then(|a| a.get("chip"))
        .and_then(Value::as_str);
    brief_fields(status, "link_mbps", chip).map_or(Seen::NotServing, Seen::Serving)
}

/// How the adapter's packets are set up and counted (large packets, experimental), as the
/// helper last said: what a bug report needs to tell the two modes apart.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Packets {
    /// The adapter's MTU (1500, or 9000 with large packets; 0 while it does not run).
    pub mtu: u64,
    /// The setting (`None`: node.status's brief does not carry it).
    pub wanted: Option<bool>,
    /// Large packets are in use.
    pub active: bool,
    /// Why they are not in use although asked for ("" otherwise).
    pub error: String,
    /// Received frames dropped as too large, frames whose checksum the chip had checked, and
    /// frames verified in software (`None`: the brief does not carry them).
    pub counts: Option<[u64; 3]>,
    /// Where the adapter's last busy stretch spent its time, in the daemon's own figures
    /// (`payload/usbnet/perf.h`: shares of the receive thread and the forward, USB transfers):
    /// its numeric members only. `None` before a busy stretch, and from an older helper (#986).
    pub perf: Option<Value>,
    /// The receive path (#986): the tuning setting and what the running adapter has (its mode,
    /// transfer size, buffers, large-frame pool, and why something asked for is not in use).
    /// `None` from a helper older than receive tuning.
    pub receive: Option<Value>,
}

/// The status's receive tuning, by name: the setting's three choices, the adapter's mode and
/// sizes, and the helper's own fixed reasons. Nothing else of the status reaches a report.
fn receive_fields(status: &Value) -> Option<Value> {
    let t = status.get("tuning")?.as_object()?;
    let b = |k: &str| t.get(k).and_then(Value::as_bool).unwrap_or(false);
    let n = |k: &str| status.get(k).and_then(Value::as_u64).unwrap_or(0);
    let text = |k: &str| {
        status
            .get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(120)
            .collect::<String>()
    };
    Some(json!({
        "tuning": {
            "mtu16k": b("mtu16k"),
            "classic": b("classic"),
            "rx_kib": t.get("rx_kib").and_then(Value::as_u64).unwrap_or(0),
            "deep": b("deep"),
        },
        "rx_deep": status.get("rx_deep").and_then(Value::as_bool).unwrap_or(false),
        "rx_depth": n("rx_depth"),
        "rx_mode": text("rx_mode"),
        "rx_kib": n("rx_kib"),
        "rx_buffers": n("rx_buffers"),
        "big_buffers": n("big_buffers"),
        "rx_whole": n("rx_whole"),
        "rx_chained": n("rx_chained"),
        "rx_why": text("rx_why"),
        "mtu_why": text("mtu_why"),
    }))
}

/// Whether the adapter's last busy stretch says the PC sent small frames on a large-packet lane
/// (`perf.small_frames`, #986): its Jumbo Packet setting is likely off.
pub fn small_frames(p: &Packets) -> bool {
    p.perf
        .as_ref()
        .and_then(|v| v.get("small_frames"))
        .and_then(Value::as_u64)
        == Some(1)
}

/// The status's `perf` object, numbers only: nothing else of it reaches a bug report.
fn perf_numbers(v: Option<&Value>) -> Option<Value> {
    let o = v?.as_object()?;
    let kept: serde_json::Map<String, Value> = o
        .iter()
        .filter(|(k, v)| {
            v.is_number()
                && k.len() <= 32
                && k.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    (!kept.is_empty()).then_some(Value::Object(kept))
}

/// The `usbnet` method's answer. `None` from a helper older than large packets (no `mtu`).
pub fn packets_from_status(status: &Value) -> Option<Packets> {
    let n = |k: &str| status.get(k).and_then(Value::as_u64).unwrap_or(0);
    Some(Packets {
        mtu: status.get("mtu")?.as_u64()?,
        wanted: status.get("large_packets").and_then(Value::as_bool),
        active: status.get("large_active").and_then(Value::as_bool) == Some(true),
        error: status
            .get("large_error")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        counts: Some([n("rx_too_large"), n("rx_csum_chip"), n("rx_csum_soft")]),
        perf: perf_numbers(status.get("perf")),
        receive: receive_fields(status),
    })
}

/// node.status's brief (`mtu`, `large`), while the adapter serves. `None` otherwise, and from a
/// helper older than large packets.
pub fn packets_from_node_status(status: &Value) -> Option<Packets> {
    let b = status.get("usbnet")?;
    Some(Packets {
        mtu: b.get("mtu")?.as_u64()?,
        active: b.get("large").and_then(Value::as_bool) == Some(true),
        ..Packets::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_packets_ops_and_what_the_helper_says_of_them() {
        assert_eq!(Op::parse("large_on", "", "", "").unwrap(), Op::Large(true));
        assert_eq!(
            Op::parse("large_off", "", "", "").unwrap(),
            Op::Large(false)
        );
        assert!(Op::Large(false).mutates());
        assert_eq!(request_body(&Op::Large(true)), json!({ "op": "large_on" }));
        assert_eq!(
            request_body(&Op::Large(false)),
            json!({ "op": "large_off" })
        );
        // An older helper says nothing of packets.
        assert_eq!(
            packets_from_status(&json!({ "ok": true, "state": "ready" })),
            None
        );
        assert_eq!(
            packets_from_node_status(&json!({ "usbnet": { "ip": "10.0.0.7" } })),
            None
        );
        assert_eq!(packets_from_node_status(&json!({ "usbnet": null })), None);
        assert_eq!(
            packets_from_status(&json!({
                "mtu": 9000, "large_packets": true, "large_active": true, "large_error": "",
                "rx_too_large": 2, "rx_csum_chip": 700, "rx_csum_soft": 31,
            })),
            Some(Packets {
                mtu: 9000,
                wanted: Some(true),
                active: true,
                error: String::new(),
                counts: Some([2, 700, 31]),
                perf: None,
                receive: None,
            })
        );
        // Where the last busy stretch's time went: numbers only, whatever else the object holds.
        let p = packets_from_status(&json!({
            "mtu": 1500, "perf": { "secs": 60, "rx_mb_s": 221.5, "rx_lwip_pct": 41.0,
                "where": "/data/x", "nested": { "a": 1 }, "Odd Key": 3 },
        }))
        .unwrap();
        assert_eq!(
            p.perf,
            Some(json!({ "secs": 60, "rx_mb_s": 221.5, "rx_lwip_pct": 41.0 }))
        );
        for none in [json!(null), json!({}), json!({ "a": "text" }), json!([1])] {
            let p = packets_from_status(&json!({ "mtu": 1500, "perf": none })).unwrap();
            assert_eq!(p.perf, None);
        }
        // Asked for and not in use: the helper says why, and the MTU is the usual one.
        let fell_back = packets_from_status(&json!({
            "mtu": 1500, "large_packets": true, "large_active": false,
            "large_error": "the adapter did not take the large packet sizes",
        }))
        .unwrap();
        assert_eq!((fell_back.mtu, fell_back.active), (1500, false));
        assert_eq!(
            fell_back.error,
            "the adapter did not take the large packet sizes"
        );
        assert_eq!(
            packets_from_node_status(
                &json!({ "usbnet": { "ip": "10.0.0.7", "mtu": 9000, "large": true } })
            ),
            Some(Packets {
                mtu: 9000,
                active: true,
                ..Packets::default()
            })
        );
    }

    #[test]
    fn receive_tuning_ops_and_what_the_helper_says_of_them() {
        for op in TUNE_OPS {
            let parsed = Op::parse(op, "", "", "").unwrap();
            assert_eq!(parsed, Op::Tune(op));
            assert!(parsed.mutates());
            assert_eq!(request_body(&parsed), json!({ "op": op }));
        }
        assert!(Op::parse("rx_kib_100", "", "", "").is_err());
        assert!(Op::parse("mtu_16000", "", "", "").is_err());
        // An older helper: no receive tuning in its status.
        let old = packets_from_status(&json!({ "mtu": 9000 })).unwrap();
        assert_eq!(old.receive, None);
        assert!(!small_frames(&old));
        let p = packets_from_status(&json!({
            "mtu": 16362, "large_packets": true, "large_active": true,
            "tuning": { "mtu16k": true, "classic": false, "rx_kib": 128 },
            "rx_mode": "pipelined", "rx_kib": 48, "rx_buffers": 32, "big_buffers": 254,
            "rx_whole": 1000, "rx_chained": 3,
            "rx_why": "the console's USB layer did not take the larger receive transfers", "mtu_why": "",
            "perf": { "secs": 60, "frame_avg": 1514, "small_frames": 1, "lanes": 3 },
            "ip": "10.0.0.7",
        }))
        .unwrap();
        let r = p.receive.as_ref().unwrap();
        assert_eq!(
            r["tuning"],
            json!({ "mtu16k": true, "classic": false, "rx_kib": 128, "deep": false })
        );
        assert_eq!(
            (r["rx_deep"].as_bool(), r["rx_depth"].as_u64()),
            (Some(false), Some(0))
        );
        // "Maximum speed" (13.0.22): the setting and whether the adapter runs with it.
        let deep = packets_from_status(&json!({
            "mtu": 9000, "tuning": { "mtu16k": false, "classic": false, "rx_kib": 0, "deep": true },
            "rx_mode": "pipelined", "rx_kib": 128, "rx_buffers": 32, "rx_deep": true, "rx_depth": 16,
        }))
        .unwrap();
        let d = deep.receive.as_ref().unwrap();
        assert_eq!(d["tuning"]["deep"], true);
        assert_eq!(
            (d["rx_deep"].as_bool(), d["rx_depth"].as_u64()),
            (Some(true), Some(16))
        );
        assert!(Op::parse("rx_kib_32", "", "", "").is_err());
        assert_eq!(r["rx_mode"], "pipelined");
        assert_eq!(
            (r["rx_kib"].as_u64(), r["rx_buffers"].as_u64()),
            (Some(48), Some(32))
        );
        assert_eq!(r["big_buffers"], 254);
        assert!(r["rx_why"].as_str().unwrap().contains("did not take"));
        // Only the named fields: never the adapter's address.
        assert!(r.get("ip").is_none());
        assert!(small_frames(&p));
        assert_eq!(p.perf.as_ref().unwrap()["lanes"], 3);
    }

    #[test]
    fn ops_parse_and_bodies() {
        assert_eq!(Op::parse("", "", "", "").unwrap(), Op::Status);
        assert_eq!(Op::parse("enable", "", "", "").unwrap(), Op::Enable);
        assert!(!Op::Status.mutates());
        assert!(Op::Disable.mutates());
        assert!(Op::parse("reboot", "", "", "").is_err());
        let a = Op::parse("address", " 192.168.1.50 ", "255.255.255.0", "").unwrap();
        assert_eq!(
            request_body(&a),
            json!({ "op": "address", "ip": "192.168.1.50", "mask": "255.255.255.0" })
        );
        // Back to DHCP: the address alone, empty.
        let dhcp = Op::parse("address", "", "255.255.255.0", "x").unwrap();
        assert_eq!(request_body(&dhcp), json!({ "op": "address", "ip": "" }));
        assert!(Op::parse("address", "192.168.1.050", "", "").is_err());
        assert!(Op::parse("address", "192.168.1.5", "", "gw").is_err());
        assert!(Op::parse("address", "300.1.1.1", "", "").is_err());
    }

    #[test]
    fn ipv4_is_four_plain_numbers() {
        assert!(ipv4_ok("10.0.0.1"));
        assert!(ipv4_ok("255.255.255.0"));
        for bad in [
            "",
            "10.0.0",
            "10.0.0.1.2",
            "01.0.0.1",
            " 10.0.0.1",
            "10.0.0.256",
            "a.b.c.d",
        ] {
            assert!(!ipv4_ok(bad), "{bad:?}");
        }
    }

    #[test]
    fn the_node_status_brief_reads_three_ways() {
        assert_eq!(from_node_status(&json!({ "version": "x" })), Seen::Absent);
        assert_eq!(
            from_node_status(&json!({ "usbnet": null })),
            Seen::NotServing
        );
        assert_eq!(
            from_node_status(
                &json!({ "usbnet": { "ip": "192.168.1.60", "port": 9120, "mbps": 2500, "chip": "RTL8156B" } })
            ),
            Seen::Serving(Brief {
                ip: "192.168.1.60".parse().unwrap(),
                port: 9120,
                mbps: 2500,
                chip: "RTL8156B".into(),
            })
        );
        // A brief with no usable address is not serving.
        assert_eq!(
            from_node_status(&json!({ "usbnet": { "ip": "0.0.0.0" } })),
            Seen::NotServing
        );
    }

    #[test]
    fn the_status_answer_serves_only_when_ready() {
        let ready = json!({
            "ok": true, "state": "ready", "ip": "10.0.0.7", "port": 9120, "link_mbps": 5000,
            "adapter": { "usb_id": "0bda:8157", "chip": "RTL8157", "max_mbps": 5000 },
        });
        assert_eq!(
            from_status(&ready),
            Seen::Serving(Brief {
                ip: "10.0.0.7".parse().unwrap(),
                port: 9120,
                mbps: 5000,
                chip: "RTL8157".into(),
            })
        );
        let mut no_link = ready.clone();
        no_link["state"] = json!("no_link");
        assert_eq!(from_status(&no_link), Seen::NotServing);
        assert_eq!(
            from_status(&json!({ "ok": true, "state": "ready", "ip": "" })),
            Seen::NotServing
        );
    }
}
