//! A USB Ethernet adapter on the PS5, EXPERIMENTAL (`ps5upload_core::usbnet`, the helper's
//! `usbnet` method; the routing is `usbnet_engine.rs`).
//!
//! * `GET  /api/ps5/usbnet?addr=` -> the helper's adapter: `{ok, experimental, enabled, state,
//!   error, adapter:{usb_id, chip, max_mbps}|null, link_mbps, ip, mask, gateway, source, static_ip,
//!   port, minion, rx_bytes, tx_bytes, rx_frames, tx_frames, errors, link_changes, uptime_s,
//!   restarts, large_packets, large_active, mtu, large_error, rx_too_large, rx_csum_chip,
//!   rx_csum_soft, seen:["vvvv:pppp"]}` plus the engine's own view, `route:{reachable, preferred,
//!   checked_ms_ago}`: `reachable` is this computer's last TCP probe of `ip:port` (it answered),
//!   `preferred` whether transfers to this console go through the adapter now, `checked_ms_ago`
//!   how old that probe is (null before the first). `state` is `off` (the setting), `none` (no
//!   supported adapter plugged in), `paused` (rest mode), `starting`, `no_link`, `no_address`,
//!   `ready` (it serves at `ip`), `failed` or `unsupported`; `source` is `dhcp`, `link-local`,
//!   `static` or empty. `seen` lists the console's other USB devices (vendor:product), so an
//!   adapter this feature does not know can be named in a report. Large packets (experimental,
//!   off unless turned on): `large_packets` is the setting, `large_active` whether the running
//!   adapter uses them, `mtu` its MTU (1500, or 9000 with them; 0 while it does not run),
//!   `large_error` why they are not in use although asked for (the adapter then runs as without
//!   them); `rx_too_large` counts received frames dropped for being larger than the MTU allows,
//!   `rx_csum_chip` frames whose checksum the adapter's chip had checked, `rx_csum_soft` frames
//!   verified in software. `perf` (null before one, #986) is where the adapter's last busy
//!   stretch spent its time: `secs`, `ago_s`, `rx_mb_s` in and `fwd_mb_s` on to the helper; the
//!   receive thread's shares `rx_lwip_pct`, `rx_usb_pct`, `rx_poll_pct`, `rx_nap_pct`, with
//!   `naps_s` and `nap_us`; USB transfers `xfers_s`, `xfer_kib`, `frames_per_xfer`,
//!   `ring_empty_s` (every receive transfer back, none waiting), `batch_max`; sends
//!   `tx_wait_pct`, `tx_xfers_s`; the forward's `fwd_read_pct` (waiting for data),
//!   `fwd_write_pct` (writing to the helper) and `fwd_read_kib`; the receive ring `rx_depth`,
//!   `ring_avg`, `drops_s`; and the receive set-up (#986, fourth round) `rx_kib`, `rx_mode` (0
//!   classic, 1 pipelined), `rx_core` / `lw_core` (+1; 0 unknown), `lw_wait_pct` (the lwIP
//!   thread waiting for USB), `q_avg`, `q_max`, `starved_s` (no free receive buffer), `frame_avg`,
//!   `chained_pct`, `lanes` (AVA1 connections carrying data), `mtu` and `small_frames` (1: the PC
//!   sends small frames over a large-packet lane). Receive tuning (experimental, #986): `tuning`
//!   `{mtu16k, classic, rx_kib}` is the setting; `rx_mode` (`pipelined`, `classic`, or empty while
//!   it does not run), `rx_kib`, `rx_buffers`, `big_buffers`, `rx_whole`, `rx_chained` are the
//!   running adapter's, and `rx_why` / `mtu_why` say why a size asked for is not in use.
//!   `last_run` (null when not known) is what the adapter's chip counted in its last run that has
//!   ended: `{rx, missed}`, received packets and those it had no room for. From the adapter's own
//!   log on the console, read once a minute at most and not while a job runs there.
//! * `POST /api/ps5/usbnet` `{addr, op, ip?, mask?, gateway?}`: `op` is `status`, `enable`,
//!   `disable` (the setting, kept on the console), `address` (`ip` a static IPv4 address with
//!   optional `mask` and `gateway`; `ip` "" goes back to DHCP), `large_on` / `large_off`
//!   (large packets, kept on the console; the adapter stops and starts again, so a transfer
//!   through it is cut and goes on over the console's own network), or a receive tuning op:
//!   `mtu_16k` / `mtu_9000` (large packets at 16K on the RTL8157 and RTL8159), `rx_classic` /
//!   `rx_pipelined` (the receive path as up to 13.0.19, or the new default), `rx_kib_0` /
//!   `rx_kib_48` / `rx_kib_64` / `rx_kib_96` / `rx_kib_128` (the receive transfer size; 0
//!   automatic: 128 KiB on the RTL8157/8159, 48 the old size), `rx_deep` / `rx_normal`
//!   ("Maximum speed": more receive buffers, 16 transfers waiting),
//!   each kept on the console and starting the adapter again. Answers the same as the GET.
//!   Needs an explicit `addr`.
//!
//! The console's built-in network is never touched. Errors are `{error, reason}`; `unsupported`
//! (501) when the helper is older than the feature.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::usbnet as un;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{console_addr_or_default, required_console_addr, AppState};

#[derive(Deserialize)]
pub(crate) struct UsbnetQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct UsbnetBody {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(default)]
    op: String,
    #[serde(default)]
    ip: String,
    #[serde(default)]
    mask: String,
    #[serde(default)]
    gateway: String,
}

/// The helper's answer with the engine's view added (`route`), or the error.
fn reply(addr: &str, r: anyhow::Result<Option<Value>>) -> Response {
    match r {
        Ok(Some(mut v)) => {
            crate::usbnet_engine::note_answer(addr, &v);
            if let Some(o) = v.as_object_mut() {
                o.insert("route".into(), crate::usbnet_engine::route_json(addr));
                if o.get("enabled").and_then(Value::as_bool) == Some(true) {
                    o.insert("last_run".into(), last_run(addr));
                }
            }
            Json(v).into_response()
        }
        Ok(None) => (
            StatusCode::NOT_IMPLEMENTED,
            Json(json!({
                "error": "this PS5's helper is older than USB network adapter support; send the payload again",
                "reason": "unsupported",
            })),
        )
            .into_response(),
        Err(e) => {
            let reason = crate::console_cleanup_api::reason_of(&e);
            let code = match reason.as_str() {
                "bad_request" | "unknown_op" => StatusCode::BAD_REQUEST,
                "unsupported" => StatusCode::NOT_IMPLEMENTED,
                _ => StatusCode::BAD_GATEWAY,
            };
            (code, Json(json!({ "error": format!("{e:#}"), "reason": reason }))).into_response()
        }
    }
}

/// The adapter's log on the console (`payload/include/usbnet_proto.h`): it starts a new one at 256 KiB.
const LOG: &str = "/data/ps5upload/usbnet/usbnet.log";
const LOG_TAIL: u64 = 64 * 1024;
const LAST_RUN_EVERY: Duration = Duration::from_secs(60);

/// The last `chip counters:` line of the log, written when the adapter stops
/// (`payload/usbnet/vendor_regs.c`).
fn last_run_in(log: &str) -> Option<Value> {
    let line = log
        .lines()
        .rev()
        .find_map(|l| l.split_once("chip counters: rx "))?
        .1;
    let (rx, rest) = line.split_once(" frames, ")?;
    let missed = rest.split_once(" errors, ")?.1.split_once(" missed")?.0;
    Some(json!({ "rx": rx.parse::<u64>().ok()?, "missed": missed.parse::<u64>().ok()? }))
}

fn last_run(addr: &str) -> Value {
    type Read = (Instant, Value);
    static SEEN: Mutex<BTreeMap<String, Read>> = Mutex::new(BTreeMap::new());
    let seen = || SEEN.lock().unwrap_or_else(|e| e.into_inner());
    let known = seen().get(addr).cloned();
    let fresh = known
        .as_ref()
        .is_some_and(|(at, _)| at.elapsed() < LAST_RUN_EVERY);
    if fresh || crate::helper_stop::jobs_running(addr) {
        return known.map_or(Value::Null, |(_, v)| v);
    }
    let read = || {
        let size = ps5upload_core::fs_ops::fs_stat(addr, LOG).ok()?.size;
        let from = size.saturating_sub(LOG_TAIL);
        let b = ps5upload_core::fs_ops::fs_read(addr, LOG, from, LOG_TAIL).ok()?;
        last_run_in(&String::from_utf8_lossy(&b))
    };
    let v = read().unwrap_or(Value::Null);
    seen().insert(addr.to_string(), (Instant::now(), v.clone()));
    v
}

/// One call to the helper and its answer, off the async threads (the call, and the router's
/// home check that `route` reads, may wait on the network).
async fn call(addr: String, op: un::Op) -> Response {
    tokio::task::spawn_blocking(move || reply(&addr, un::console(&addr, &op)))
        .await
        .unwrap_or_else(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": format!("usbnet task failed: {e}") })),
            )
                .into_response()
        })
}

pub(crate) async fn status(
    State(state): State<AppState>,
    Query(q): Query<UsbnetQuery>,
) -> Response {
    call(
        console_addr_or_default(q.addr, &state.default_ps5_addr),
        un::Op::Status,
    )
    .await
}

pub(crate) async fn op(Json(req): Json<UsbnetBody>) -> Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    let op = match un::Op::parse(req.op.trim(), &req.ip, &req.mask, &req.gateway) {
        Ok(op) => op,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": format!("{e:#}"), "reason": "bad_request" })),
            )
                .into_response()
        }
    };
    if op.mutates() {
        crate::log_at!(Info, "usbnet", "usbnet {addr}: {}", req.op.trim());
    }
    call(addr, op).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_run_is_the_last_counters_line_of_the_log() {
        let log = "0.000 start, 2026-12-28 10:00:00 UTC, pid 90\n\
            60.100 chip counters: rx 500 frames, 0 errors, 1 missed; tx 40 frames, 0 errors, 0 aborted, 0 underrun\n\
            0.000 start, 2026-12-28 11:00:00 UTC, pid 91\n\
            99.500 chip counters: rx 2014533 frames, 0 errors, 13146 missed; tx 9 frames, 0 errors, 0 aborted, 0 underrun\n\
            99.600 stopped\n";
        assert_eq!(
            last_run_in(log),
            Some(json!({ "rx": 2014533, "missed": 13146 }))
        );
        assert_eq!(
            last_run_in("1.0 chip counters: unreadable, errno 5\n"),
            None
        );
        assert_eq!(last_run_in(""), None);
    }
}
