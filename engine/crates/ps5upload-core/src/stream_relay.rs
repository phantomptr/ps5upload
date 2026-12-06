//! Stream & Install through the console's USB Ethernet adapter (#986, EXPERIMENTAL): the
//! engine's side of the helper's relay. `payload/include/stream_relay.h` is the contract; this
//! file must match its frames.
//!
//! The PS5's installer can only reach this computer over the console's own port, so for a Stream
//! & Install the helper serves the package to it on 127.0.0.1 and fetches what it reads from this
//! engine over "lanes": TCP connections this engine dials to [`LANE_PORT`] on the adapter's
//! address. Each lane starts with a hello carrying the relay's token; then the helper asks for
//! chunks ([`parse_request`]) and the engine answers each ([`response_header`] + the bytes).
//!
//! The relay is driven through the `usbnet` method (206) with ops `relay_start`,
//! `relay_status` and `relay_stop`. A helper from before the relay answers `bad_op`: every call
//! here then says `Ok(None)` and the install goes as before.

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};

use crate::console_files::is_unsupported;
use crate::mgmt::{self, m};

/// The lane port on the adapter's address (`SRELAY_LANE_PORT`).
pub const LANE_PORT: u16 = 9186;
/// Every lane frame header is this long.
pub const HDR: usize = 32;
pub const TOKEN_BYTES: usize = 16;
/// A chunk the helper asks for is at most this long (`SRELAY_CHUNK`).
pub const CHUNK: u32 = 1024 * 1024;
/// The installer refuses a link of 128 bytes or more (`deliver::INSTALL_URL_LIMIT`).
pub const URL_LIMIT: usize = 127;

/// What the relay does while no lane is up.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Policy {
    /// Fetch what the installer waits for over the console's own network until a lane is back.
    #[default]
    Fallback,
    /// Wait for this engine to dial a lane again.
    Lane,
}

impl Policy {
    pub fn as_str(self) -> &'static str {
        match self {
            Policy::Fallback => "fallback",
            Policy::Lane => "lane",
        }
    }
}

/// `relay_start`'s arguments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StartReq {
    pub size: u64,
    /// The file name the installer is given (the name the engine's own link ends in).
    pub name: String,
    /// The engine's own link for the package, over the console's network: the fallback, and the
    /// base for any other file beside it (a `.crc`).
    pub fallback: String,
    pub policy: Policy,
    pub cache_mb: Option<u32>,
    pub readahead: Option<u32>,
    /// Range-ahead (#986): the helper asks the lanes for every chunk of an installer request as
    /// soon as it arrives. `None`: the helper's default (on); `Some(false)` keeps the read-ahead
    /// before it. A helper before it ignores the field.
    pub range_ahead: Option<bool>,
}

impl StartReq {
    pub fn body(&self) -> Value {
        let mut b = json!({
            "op": "relay_start",
            "size": self.size,
            "name": self.name,
            "fallback": self.fallback,
            "policy": self.policy.as_str(),
        });
        if let Some(c) = self.cache_mb {
            b["cache_mb"] = json!(c);
        }
        if let Some(r) = self.readahead {
            b["readahead"] = json!(r);
        }
        if let Some(on) = self.range_ahead {
            b["range_ahead"] = json!(on);
        }
        b
    }
}

/// A relay the helper started.
#[derive(Clone, PartialEq, Eq)]
pub struct Started {
    pub id: String,
    pub token: [u8; TOKEN_BYTES],
    /// The loopback link for the installer.
    pub url: String,
    pub lane_port: u16,
    pub cache_mb: u32,
    pub readahead: u32,
    /// The helper asks for an installer request's whole range at once (false from a helper before it).
    pub range_ahead: bool,
}

impl std::fmt::Debug for Started {
    // The token is a credential for the lane: never in a log line.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Started")
            .field("id", &self.id)
            .field("url", &self.url)
            .field("lane_port", &self.lane_port)
            .field("cache_mb", &self.cache_mb)
            .field("readahead", &self.readahead)
            .field("range_ahead", &self.range_ahead)
            .finish()
    }
}

fn hex16(s: &str) -> Option<[u8; TOKEN_BYTES]> {
    if s.len() != 2 * TOKEN_BYTES || !s.is_ascii() {
        return None;
    }
    let mut out = [0u8; TOKEN_BYTES];
    for (i, o) in out.iter_mut().enumerate() {
        *o = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(out)
}

/// The helper's answer to `relay_start`. `Ok(None)`: a helper from before the relay.
pub fn parse_started(v: &Value) -> Result<Option<Started>> {
    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        let err = v.get("error").and_then(Value::as_str).unwrap_or("?");
        if err == "bad_op" {
            return Ok(None);
        }
        bail!("the helper did not start the relay: {err}");
    }
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let n = |k: &str| v.get(k).and_then(Value::as_u64);
    let id = s("id").ok_or_else(|| anyhow!("relay answer without an id"))?;
    let token = s("token")
        .as_deref()
        .and_then(hex16)
        .ok_or_else(|| anyhow!("relay answer without a token"))?;
    let url = s("url").ok_or_else(|| anyhow!("relay answer without a link"))?;
    if !url.starts_with("http://127.0.0.1:") || url.len() > URL_LIMIT {
        bail!(
            "the relay's link is not one the installer takes ({} bytes)",
            url.len()
        );
    }
    Ok(Some(Started {
        id,
        token,
        url,
        lane_port: n("lane_port")
            .and_then(|p| u16::try_from(p).ok())
            .filter(|&p| p != 0)
            .unwrap_or(LANE_PORT),
        cache_mb: n("cache_mb").unwrap_or(0) as u32,
        readahead: n("readahead").unwrap_or(0) as u32,
        range_ahead: v
            .get("range_ahead")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }))
}

/// What the relay said of itself.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    pub active: bool,
    pub size: u64,
    /// The installer's own reads: requests, bytes sent (re-reads included) and distinct bytes.
    pub installer_requests: u64,
    pub installer_bytes: u64,
    pub installer_covered: u64,
    /// Exact merged ranges the installer has read (inclusive), one page of them.
    pub ranges: Vec<(u64, u64)>,
    /// Where the next page starts (0: none).
    pub ranges_next: u64,
    pub lanes_live: u64,
    pub lanes_ever: u64,
    pub lane_drops: u64,
    pub lane_bytes: u64,
    pub lane_mbps: f64,
    pub fallback_active: bool,
    pub fallback_starts: u64,
    pub fallback_bytes: u64,
    pub fallback_mbps: f64,
    pub cache_mb: u64,
    pub readahead: u64,
    pub depth: u64,
    pub hits: u64,
    pub misses: u64,
    pub prefetched: u64,
    pub evicted_unread: u64,
    pub retried: u64,
    pub timeouts: u64,
    pub truncated: u64,
    pub failed: u64,
    /// How the installer reads (#986; 0 from a helper before 13.0.22): requests that started where
    /// an earlier one ended or not, the most connections at once, the time it waited for chunks.
    pub installer_sequential: u64,
    pub installer_jumps: u64,
    pub installer_conns_max: u64,
    pub installer_wait_ms: u64,
    /// The time lanes waited for work, and requests sent ahead of an answer (pipelined).
    pub lane_idle_ms: u64,
    pub lane_pipelined: u64,
    /// Range-ahead (#986; off and 0 from a helper before it): on now (it turns itself off after a
    /// failed chunk or a request that timed out), chunks asked for ahead, those given back when a
    /// request ended early, and requests the installer closed while they waited.
    pub range_ahead: bool,
    pub range_asked: u64,
    pub range_given_back: u64,
    pub range_ended_early: u64,
    /// Chunks that crossed the adapter more than once (#986; 0 from a helper up to 13.1.8): how
    /// many, their bytes, and why the earlier copy left the cache (thrown away unread, or read and
    /// then wanted again).
    pub refetched: u64,
    pub refetched_bytes: u64,
    pub refetched_unread: u64,
    pub refetched_read: u64,
}

/// `relay_status` / `relay_stop`'s answer. `None`: not a status (a refusal: no such relay).
pub fn parse_status(v: &Value) -> Option<Status> {
    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let sec = |s: &str| v.get(s).cloned().unwrap_or(Value::Null);
    let n = |o: &Value, k: &str| o.get(k).and_then(Value::as_u64).unwrap_or(0);
    let f = |o: &Value, k: &str| o.get(k).and_then(Value::as_f64).unwrap_or(0.0);
    let (inst, lanes, fb, cache, err, ra) = (
        sec("installer"),
        sec("lanes"),
        sec("fallback"),
        sec("cache"),
        sec("errors"),
        sec("range_ahead"),
    );
    let ranges = inst
        .get("ranges")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|r| {
                    let p = r.as_array()?;
                    let (s, e) = (p.first()?.as_u64()?, p.get(1)?.as_u64()?);
                    (s <= e).then_some((s, e))
                })
                .collect()
        })
        .unwrap_or_default();
    Some(Status {
        active: v.get("active").and_then(Value::as_bool).unwrap_or(false),
        size: n(v, "size"),
        installer_requests: n(&inst, "requests"),
        installer_bytes: n(&inst, "bytes"),
        installer_covered: n(&inst, "covered"),
        ranges,
        ranges_next: n(&inst, "ranges_next"),
        lanes_live: n(&lanes, "live"),
        lanes_ever: n(&lanes, "ever"),
        lane_drops: n(&lanes, "drops"),
        lane_bytes: n(&lanes, "bytes"),
        lane_mbps: f(&lanes, "mbps"),
        fallback_active: fb.get("active").and_then(Value::as_bool).unwrap_or(false),
        fallback_starts: n(&fb, "starts"),
        fallback_bytes: n(&fb, "bytes"),
        fallback_mbps: f(&fb, "mbps"),
        cache_mb: n(&cache, "mb"),
        readahead: n(&cache, "readahead"),
        depth: n(&cache, "depth"),
        hits: n(&cache, "hits"),
        misses: n(&cache, "misses"),
        prefetched: n(&cache, "prefetched"),
        evicted_unread: n(&cache, "evicted_unread"),
        retried: n(&cache, "retried"),
        timeouts: n(&err, "timeouts"),
        truncated: n(&err, "truncated"),
        failed: n(&err, "failed"),
        installer_sequential: n(&inst, "sequential"),
        installer_jumps: n(&inst, "jumps"),
        installer_conns_max: n(&inst, "conns_max"),
        installer_wait_ms: n(&inst, "wait_ms"),
        lane_idle_ms: n(&lanes, "idle_ms"),
        lane_pipelined: n(&lanes, "pipelined"),
        range_ahead: ra.get("on").and_then(Value::as_bool).unwrap_or(false),
        range_asked: n(&ra, "asked"),
        range_given_back: n(&ra, "given_back"),
        range_ended_early: n(&ra, "ended_early"),
        refetched: n(&cache, "refetched"),
        refetched_bytes: n(&cache, "refetched_bytes"),
        refetched_unread: n(&cache, "refetched_unread"),
        refetched_read: n(&cache, "refetched_read"),
    })
}

fn call(addr: &str, body: &Value) -> Result<Option<Value>> {
    let b = serde_json::to_vec(body)?;
    match mgmt::call(addr, m::USBNET, &b) {
        Ok(r) => Ok(Some(serde_json::from_slice(&r)?)),
        Err(e) if is_unsupported(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Starts a relay on the console (ending any other). `Ok(None)`: the helper has no relay.
pub fn start(addr: &str, req: &StartReq) -> Result<Option<Started>> {
    match call(addr, &req.body())? {
        None => Ok(None),
        Some(v) => parse_started(&v),
    }
}

/// One page of the relay's status, ranges from `from` on. `Ok(None)`: the relay is gone.
pub fn status(addr: &str, id: &str, from: u64) -> Result<Option<Status>> {
    let body = json!({ "op": "relay_status", "id": id, "from": from });
    Ok(call(addr, &body)?.as_ref().and_then(parse_status))
}

/// Ends the relay; its last status. `Ok(None)`: it was gone already.
pub fn stop(addr: &str, id: &str) -> Result<Option<Status>> {
    let body = json!({ "op": "relay_stop", "id": id });
    Ok(call(addr, &body)?.as_ref().and_then(parse_status))
}

/// A lane's hello.
pub fn hello(token: &[u8; TOKEN_BYTES]) -> [u8; HDR] {
    let mut h = [0u8; HDR];
    h[..4].copy_from_slice(b"SRL1");
    h[4..8].copy_from_slice(&1u32.to_le_bytes());
    h[8..8 + TOKEN_BYTES].copy_from_slice(token);
    h
}

/// The helper took the lane.
pub fn ack_ok(a: &[u8; 8]) -> bool {
    &a[..4] == b"SRLA" && a[4..8] == [0, 0, 0, 0]
}

/// One chunk the helper asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChunkReq {
    pub id: u32,
    pub offset: u64,
    pub len: u32,
}

pub fn parse_request(h: &[u8; HDR]) -> Option<ChunkReq> {
    if &h[..4] != b"SRQ1" {
        return None;
    }
    let len = u32::from_le_bytes(h[16..20].try_into().ok()?);
    if len == 0 || len > CHUNK {
        return None;
    }
    Some(ChunkReq {
        id: u32::from_le_bytes(h[4..8].try_into().ok()?),
        offset: u64::from_le_bytes(h[8..16].try_into().ok()?),
        len,
    })
}

/// The header of an answer: `len` bytes follow when `status` is 0 (and none otherwise).
pub fn response_header(r: &ChunkReq, len: u32, status: u32) -> [u8; HDR] {
    let mut h = [0u8; HDR];
    h[..4].copy_from_slice(b"SRP1");
    h[4..8].copy_from_slice(&r.id.to_le_bytes());
    h[8..16].copy_from_slice(&r.offset.to_le_bytes());
    h[16..20].copy_from_slice(&(if status == 0 { len } else { 0 }).to_le_bytes());
    h[20..24].copy_from_slice(&status.to_le_bytes());
    h
}

/// How many bytes of a request a package of `size` holds (0: none, past its end).
pub fn answer_len(r: &ChunkReq, size: u64) -> u32 {
    if r.offset >= size {
        return 0;
    }
    (size - r.offset).min(r.len as u64) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_match_the_helpers_layout() {
        let t = [7u8; TOKEN_BYTES];
        let h = hello(&t);
        assert_eq!(&h[..4], b"SRL1");
        assert_eq!(&h[4..8], &[1, 0, 0, 0]);
        assert_eq!(&h[8..24], &t);
        assert!(h[24..].iter().all(|&b| b == 0));

        let mut q = [0u8; HDR];
        q[..4].copy_from_slice(b"SRQ1");
        q[4..8].copy_from_slice(&9u32.to_le_bytes());
        q[8..16].copy_from_slice(&(5u64 << 32).to_le_bytes());
        q[16..20].copy_from_slice(&CHUNK.to_le_bytes());
        let r = parse_request(&q).unwrap();
        assert_eq!(
            r,
            ChunkReq {
                id: 9,
                offset: 5 << 32,
                len: CHUNK
            }
        );
        let p = response_header(&r, 100, 0);
        assert_eq!(&p[..4], b"SRP1");
        assert_eq!(u32::from_le_bytes(p[4..8].try_into().unwrap()), 9);
        assert_eq!(u64::from_le_bytes(p[8..16].try_into().unwrap()), 5 << 32);
        assert_eq!(u32::from_le_bytes(p[16..20].try_into().unwrap()), 100);
        let e = response_header(&r, 100, 2);
        assert_eq!(u32::from_le_bytes(e[16..20].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(e[20..24].try_into().unwrap()), 2);
        assert!(ack_ok(b"SRLA\0\0\0\0"));
        assert!(!ack_ok(b"SRLA\x01\0\0\0"));
    }

    #[test]
    fn a_request_out_of_bounds_is_refused() {
        let mut q = [0u8; HDR];
        q[..4].copy_from_slice(b"SRQ1");
        assert!(parse_request(&q).is_none(), "zero length");
        q[16..20].copy_from_slice(&(CHUNK + 1).to_le_bytes());
        assert!(parse_request(&q).is_none(), "over a chunk");
        q[..4].copy_from_slice(b"XXXX");
        q[16..20].copy_from_slice(&1u32.to_le_bytes());
        assert!(parse_request(&q).is_none(), "wrong magic");
        let r = ChunkReq {
            id: 1,
            offset: 90,
            len: 20,
        };
        assert_eq!(answer_len(&r, 100), 10);
        assert_eq!(answer_len(&r, 90), 0);
        assert_eq!(answer_len(&r, 1000), 20);
    }

    #[test]
    fn the_start_answer_is_read_and_an_old_helper_is_none() {
        let v = json!({"ok":true,"id":"0011223344556677","token":"000102030405060708090a0b0c0d0e0f",
            "url":"http://127.0.0.1:9187/r/0011223344556677/UP0000-TEST00000_00-0000000000000000.pkg",
            "lane_port":9186,"cache_mb":48,"readahead":16});
        let s = parse_started(&v).unwrap().unwrap();
        assert_eq!(s.id, "0011223344556677");
        assert!(!s.range_ahead, "a helper that does not say has none");
        let mut on = v.clone();
        on["range_ahead"] = json!(true);
        assert!(parse_started(&on).unwrap().unwrap().range_ahead);
        assert_eq!(s.token[15], 15);
        assert_eq!(s.lane_port, 9186);
        assert!(
            !format!("{s:?}").contains("0a0b0c"),
            "the token is never printed"
        );
        assert!(parse_started(&json!({"ok":false,"error":"bad_op"}))
            .unwrap()
            .is_none());
        assert!(parse_started(&json!({"ok":false,"error":"paused"})).is_err());
        let long = format!(
            "http://127.0.0.1:9187/r/0011223344556677/{}.pkg",
            "x".repeat(100)
        );
        let mut v2 = v.clone();
        v2["url"] = json!(long);
        assert!(parse_started(&v2).is_err(), "a link the installer refuses");
        let mut v3 = v;
        v3["token"] = json!("zz");
        assert!(parse_started(&v3).is_err());
    }

    #[test]
    fn the_status_is_read_section_by_section() {
        let v = json!({"ok":true,"id":"x","active":true,"size":1000,
            "installer":{"requests":3,"bytes":1200,"covered":900,"ranges_count":2,"ranges_lost":0,
                "ranges":[[0,499],[600,999],[5,1]],"ranges_next":0},
            "lanes":{"live":2,"ever":3,"drops":1,"bytes":800,"mbps":241.5,"idle_ms":40,"pipelined":7},
            "fallback":{"active":false,"starts":1,"bytes":200,"mbps":98.0},
            "cache":{"mb":48,"slots":48,"readahead":16,"depth":7,"hits":10,"misses":2,"waits":2,
                "prefetched":9,"evicted_unread":0,"retried":1,"refetched":3,"refetched_bytes":3145728,
                "refetched_unread":2,"refetched_read":1},
            "errors":{"timeouts":0,"truncated":1,"failed":0,"passthrough":0},
            "range_ahead":{"on":true,"budget":24,"depth":5,"asked":300,"given_back":16,"ended_early":1}});
        let s = parse_status(&v).unwrap();
        assert!(s.range_ahead);
        assert_eq!(
            (s.range_asked, s.range_given_back, s.range_ended_early),
            (300, 16, 1)
        );
        assert!(s.active);
        assert_eq!(
            s.ranges,
            vec![(0, 499), (600, 999)],
            "a backwards range is dropped"
        );
        assert_eq!((s.lanes_live, s.lane_drops, s.fallback_starts), (2, 1, 1));
        assert_eq!((s.lane_idle_ms, s.lane_pipelined), (40, 7));
        assert_eq!((s.depth, s.hits, s.truncated), (7, 10, 1));
        assert_eq!(
            (
                s.refetched,
                s.refetched_bytes,
                s.refetched_unread,
                s.refetched_read
            ),
            (3, 3145728, 2, 1)
        );
        assert!((s.lane_mbps - 241.5).abs() < 1e-9);
        assert!(parse_status(&json!({"ok":false,"error":"no_relay"})).is_none());
    }

    #[test]
    fn the_start_body_carries_the_policy() {
        let r = StartReq {
            size: 5,
            name: "a.pkg".into(),
            fallback: "http://10.0.0.2:4000/pkg-host/s/a.pkg".into(),
            policy: Policy::Lane,
            cache_mb: None,
            readahead: Some(8),
            range_ahead: None,
        };
        let b = r.body();
        assert_eq!(b["op"], "relay_start");
        assert_eq!(b["policy"], "lane");
        assert_eq!(b["readahead"], 8);
        assert!(b.get("cache_mb").is_none());
        assert!(
            b.get("range_ahead").is_none(),
            "the helper's default unless turned off"
        );
        let off = StartReq {
            range_ahead: Some(false),
            ..r
        };
        assert_eq!(off.body()["range_ahead"], false);
    }
}
