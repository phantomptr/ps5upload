//! Rooms performance harness (13.0.8: viewers, cover art, the new list filters). The hub runs as
//! its own release process (so its CPU time and resident memory are its own) with 500 room cards
//! from 500 host sockets, and this test drives it over real sockets:
//!
//! 1. Saturation, one endpoint at a time: `PERF_CONNS` kept-alive connections as fast as the hub
//!    answers, for `PERF_SAT_SECS` each: `GET /rooms` with a realistic query mix and with an
//!    adversarial one (every query a new cache key), `GET /rooms/status` (16 ids) and
//!    `GET /rooms/art` (64 ids). Gives the ceiling, and CPU seconds per 1,000 requests (the hub
//!    runs one thread, so this maps straight to a share of one vCPU).
//! 2. A fixed-rate mix for `PERF_MIX_SECS`: lists, status and art lookups at the rates below, and
//!    every host updating its card (viewers in and out) at the hub's own per-host limit. Gives
//!    p50/p99 latency per class, CPU, peak resident memory and bytes per response.
//!
//! Throughout, the list cache's size (`hub_rooms_list_cache_entries`) is sampled; it must stay
//! within `list_cache_entries` (512) whatever the queries.
//!
//! Per-client throttles stay as they are: every request carries its own client address
//! (`x-forwarded-for` from a trusted proxy, as behind the real proxy), drawn from a pool large
//! enough that no client goes past its bucket. Any 429 is counted and fails the run.
//!
//! ```text
//! cargo test -p ps5upload-hub --release --test perf -- --ignored --nocapture
//! ```
//!
//! `PERF_ONLY=list,adv,full,status,art,mix` runs only those parts (for a profiler: the hub's pid
//! is printed first). `PERF_HUB_BIN` runs another hub binary (a before/after comparison with the same harness);
//! `PERF_LIST_RPS`, `PERF_STATUS_RPS`, `PERF_ART_RPS`, `PERF_UPDATE_SECS` change the mix.

use std::collections::HashSet;
use std::io::{BufRead, BufReader};
use std::net::SocketAddr;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use ps5upload_hub::hub::room_for_secret;
use ps5upload_hub::rooms::{art_id, solve_pow};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

const ROOMS: u32 = 500;
const GAMES: u32 = 80;
const REGIONS: [&str; 12] = [
    "na-west",
    "na-east",
    "central-am",
    "south-am",
    "eu-west",
    "eu-east",
    "middle-east",
    "africa",
    "asia-south",
    "asia-east",
    "asia-se",
    "oceania",
];
const LANGS: [&str; 8] = ["en", "de", "ja", "pt-BR", "es", "fr", "ko", "zh-CN"];
/// Viewers' address blocks and their countries (the geo table written for the hub).
const VIEWER_BLOCKS: [(u8, &str); 8] = [
    (20, "US"),
    (21, "DE"),
    (22, "JP"),
    (23, "BR"),
    (24, "IN"),
    (25, "AU"),
    (26, "PL"),
    (27, "--"),
];

fn env_num(k: &str, d: u64) -> u64 {
    std::env::var(k)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(d)
}

/// How many client addresses the requests come from (`PERF_POOL`). The default, 4 million, is
/// many robots (the hub's per-client table fills to `max_tracked_ips`); a few tens of thousands
/// is a busy day of people.
fn pool_size() -> u64 {
    env_num("PERF_POOL", 1 << 22).max(1)
}

/// A small fast generator (no dependency; the mix only has to be varied, not secure).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, pct: u64) -> bool {
        self.below(100) < pct
    }
}

// ── The hub process ─────────────────────────────────────────────────────────────────────────────

struct HubProc {
    child: Option<Child>,
    addr: SocketAddr,
    dir: Option<std::path::PathBuf>,
    probe: Probe,
}

/// Where the hub's CPU time and memory are read: its process, or the cgroup of a container it runs
/// in (`PERF_DOCKER`).
#[derive(Clone)]
enum Probe {
    Pid(u32),
    Docker(String),
}

impl std::fmt::Display for Probe {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Probe::Pid(p) => write!(f, "{p}"),
            Probe::Docker(c) => write!(f, "container {c}"),
        }
    }
}

impl Drop for HubProc {
    fn drop(&mut self) {
        if let Some(c) = &mut self.child {
            let _ = c.kill();
            let _ = c.wait();
        }
        if let Some(d) = &self.dir {
            let _ = std::fs::remove_dir_all(d);
        }
    }
}

/// The geo table the viewers' addresses are drawn against (`HUB_GEO_FILE`).
fn geo_csv() -> String {
    VIEWER_BLOCKS
        .iter()
        .filter(|(_, cc)| *cc != "--")
        .map(|(b, cc)| format!("{b}.0.0.0,{b}.255.255.255,{cc}\n"))
        .collect()
}

/// The hub to measure: this crate's binary (or `PERF_HUB_BIN`) as a child process, or, with
/// `PERF_DOCKER=<container>` and `PERF_HUB_ADDR=<addr:port>`, a hub already running in a
/// container (started with the same settings as below, `HUB_TRUSTED_PROXIES` covering the
/// address the harness reaches it from, and `HUB_GEO_FILE` holding [`geo_csv`]); its CPU time
/// and memory are then read from the container's cgroup, which is how a CPU or memory limit
/// (`docker run --cpus ... --memory ...`) is measured.
fn spawn_hub() -> HubProc {
    if let Ok(c) = std::env::var("PERF_DOCKER") {
        let addr = std::env::var("PERF_HUB_ADDR")
            .expect("PERF_HUB_ADDR with PERF_DOCKER")
            .parse()
            .expect("PERF_HUB_ADDR is addr:port");
        return HubProc {
            child: None,
            addr,
            dir: None,
            probe: Probe::Docker(c),
        };
    }
    let dir = std::env::temp_dir().join(format!("ps5upload-hub-perf-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let geo = dir.join("geo.csv");
    std::fs::write(&geo, geo_csv()).unwrap();
    let bin = std::env::var("PERF_HUB_BIN")
        .unwrap_or_else(|_| env!("CARGO_BIN_EXE_ps5upload-hub").to_string());
    let mut child = Command::new(bin)
        .env_clear()
        .env("HUB_HTTP_LISTEN", "127.0.0.1:0")
        .env("HUB_TRUSTED_PROXIES", "127.0.0.1")
        .env("HUB_AD_POW_BITS", "4")
        .env("HUB_MAX_ADS", ROOMS.to_string())
        .env("HUB_MAX_CONNECTIONS", "3000")
        .env("HUB_SUMMARY_SECS", "0")
        .env("HUB_GEO_FILE", &geo)
        // The traffic budget's projection would start cut-back mode within seconds at these
        // rates (a different code path: 30 s cache, 6 rooms a page); measured apart if wanted.
        .env("HUB_OUT_BUDGET_GB", "1000000")
        // Any `HUB_*` setting in the test's own environment goes to the hub too.
        .envs(std::env::vars().filter(|(k, _)| k.starts_with("HUB_")))
        .stderr(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .expect("hub binary runs");
    let mut lines = BufReader::new(child.stderr.take().unwrap()).lines();
    let port: u16 = loop {
        let l = lines.next().expect("a start line").unwrap();
        if let Some(p) = l.split("http_port=").nth(1) {
            break p.split_whitespace().next().unwrap().parse().unwrap();
        }
    };
    std::thread::spawn(move || for _ in lines {});
    HubProc {
        probe: Probe::Pid(child.id()),
        child: Some(child),
        addr: SocketAddr::from(([127, 0, 0, 1], port)),
        dir: Some(dir),
    }
}

fn ps(pid: u32, field: &str) -> String {
    let out = Command::new("ps")
        .args(["-o", field, "-p", &pid.to_string()])
        .output()
        .expect("ps runs");
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn docker_cat(c: &str, file: &str) -> String {
    let out = Command::new("docker")
        .args(["exec", c, "cat", &format!("/sys/fs/cgroup/{file}")])
        .output()
        .expect("docker runs");
    String::from_utf8_lossy(&out.stdout).to_string()
}

/// Resident memory (a container: its cgroup's memory in use).
fn rss_bytes(p: &Probe) -> u64 {
    match p {
        Probe::Pid(pid) => ps(*pid, "rss=").parse::<u64>().unwrap_or(0) * 1024,
        Probe::Docker(c) => docker_cat(c, "memory.current").trim().parse().unwrap_or(0),
    }
}

/// CPU time used so far, in seconds (`ps -o time`: [[h:]m]m:ss.cc; a cgroup's `usage_usec`).
fn cpu_secs(p: &Probe) -> f64 {
    match p {
        Probe::Pid(pid) => ps(*pid, "time=")
            .split(':')
            .fold(0.0, |acc, p| acc * 60.0 + p.parse::<f64>().unwrap_or(0.0)),
        Probe::Docker(c) => docker_cat(c, "cpu.stat")
            .lines()
            .find_map(|l| l.strip_prefix("usage_usec "))
            .and_then(|v| v.trim().parse::<f64>().ok())
            .map(|us| us / 1e6)
            .unwrap_or(0.0),
    }
}

// ── The cards ───────────────────────────────────────────────────────────────────────────────────

fn game(g: u32) -> (String, String) {
    (format!("Couch Game {g:02}"), format!("PPSA{:05}", 1000 + g))
}

/// A game's cover as a 24-byte blur code (32 base64url characters), as the 13.0.8 engines send.
fn art_code(g: u32) -> String {
    let bytes: Vec<u8> = (0..24u32)
        .map(|k| (g.wrapping_mul(2654435761).rotate_left(k) >> 3) as u8)
        .collect();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn secret(i: u32) -> String {
    format!("perfsecret{i:0>33}")
}

fn card(i: u32, viewers_in: u32) -> Value {
    let g = i % GAMES;
    let (title, id) = game(g);
    let mut c = json!({"listed": !i.is_multiple_of(10), "name": format!("Couch night {i}"), "host": "Player",
        "tag": format!("{:04X}", i & 0xffff), "game": {"title": title, "id": id},
        "proto": 2, "ver": "13.0.8", "caps": ["web", "ps5app", "preview", "chat", "voice"],
        "slots": [1 + i % 4, 4], "pw": i.is_multiple_of(3), "lang": LANGS[(i % 8) as usize],
        "region": REGIONS[(i % 12) as usize], "pk": "B".repeat(44), "art": art_code(g)});
    if i.is_multiple_of(2) {
        c["viewers"] = json!([viewers_in % 5, 4]);
    }
    if i % 4 != 3 {
        c["net"] = json!(["o", "m", "s"][(i % 3) as usize]);
    }
    c
}

// ── Requests ────────────────────────────────────────────────────────────────────────────────────

/// A viewer's address: 8 blocks (7 with a country), `pool` addresses in all.
fn viewer(n: u64, pool: u64) -> String {
    let n = n % pool;
    let (b, _) = VIEWER_BLOCKS[(n % 8) as usize];
    let r = n / 8;
    format!("{b}.{}.{}.{}", (r >> 16) & 255, (r >> 8) & 255, r & 255)
}

/// A list query an app sends: mostly the plain list, filters some of the time.
fn realistic_query(r: &mut Rng) -> String {
    let mut q: Vec<String> = Vec::new();
    let sort = match r.below(100) {
        0..=54 => None,
        55..=69 => Some("latency"),
        70..=79 => Some("newest"),
        80..=87 => Some("players"),
        88..=94 => Some("space"),
        _ => Some("game"),
    };
    if let Some(s) = sort {
        q.push(format!("sort={s}"));
    }
    if r.chance(80) {
        q.push("proto=2".into());
    }
    if r.chance(70) {
        q.push(format!("me={}", REGIONS[r.below(12) as usize]));
    }
    if r.chance(20) {
        q.push("free=1".into());
    }
    if r.chance(15) {
        q.push("nopw=1".into());
    }
    if r.chance(10) {
        q.push(format!("net={}", ["o", "m"][r.below(2) as usize]));
    }
    if r.chance(12) {
        q.push(format!("lang={}", LANGS[r.below(4) as usize]));
    }
    if r.chance(8) {
        q.push(format!("region={}", REGIONS[r.below(12) as usize]));
    }
    if r.chance(10) {
        q.push("near=1".into());
    }
    if r.chance(8) {
        // Searches: the 10 most played by id, or a word of a title.
        let g = r.below(10) as u32;
        if r.chance(50) {
            q.push(format!("game={}", game(g).1));
        } else {
            q.push(format!("game=couch+game+{g:02}"));
        }
    }
    if r.chance(10) {
        q.push(format!("page={}", 12 * (1 + r.below(3))));
    }
    if q.is_empty() {
        "/rooms".into()
    } else {
        format!("/rooms?{}", q.join("&"))
    }
}

/// A query made to miss the cache: random search text, page and protocol each time.
fn adversarial_query(r: &mut Rng) -> String {
    let word: String = (0..8).map(|_| (b'a' + r.below(26) as u8) as char).collect();
    format!(
        "/rooms?game={word}&page={}&proto={}&sort={}&me={}",
        r.below(1_000_000),
        r.below(1000),
        ["best", "latency", "newest", "players", "space", "game"][r.below(6) as usize],
        REGIONS[r.below(12) as usize]
    )
}

/// A query made to miss the cache that still gets a full page: real filters and sorts, a page
/// anywhere in the list. Every one is a full scan, sort and page build.
fn adversarial_full_query(r: &mut Rng) -> String {
    let mut q = format!(
        "/rooms?sort={}&me={}&page={}",
        ["best", "latency", "newest", "players", "space", "game"][r.below(6) as usize],
        REGIONS[r.below(12) as usize],
        r.below(400)
    );
    if r.chance(50) {
        q.push_str("&proto=2");
    }
    if r.chance(50) {
        q.push_str("&nopw=1");
    }
    q
}

fn status_query(r: &mut Rng) -> String {
    let ids: Vec<String> = (0..16)
        .map(|_| room_for_secret(&secret(r.below(ROOMS as u64) as u32)))
        .collect();
    format!("/rooms/status?r={}", ids.join(","))
}

/// 64 art ids, as an app asks after a list page or two: mostly games on cards, a few unknown.
fn art_query(r: &mut Rng) -> String {
    let start = r.below(GAMES as u64) as u32;
    let ids: Vec<String> = (0..64)
        .map(|k| {
            if k % 16 == 15 {
                art_id(&format!("unknown{}", r.next()))
            } else {
                art_id(&art_code((start + k) % GAMES))
            }
        })
        .collect();
    format!("/rooms/art?i={}", ids.join(","))
}

/// One request on a kept-alive connection: (status, response bytes on the wire).
async fn http_keepalive(s: &mut TcpStream, path: &str, xff: &str) -> Option<(u16, usize)> {
    let req = format!("GET {path} HTTP/1.1\r\nhost: x\r\nx-forwarded-for: {xff}\r\n\r\n");
    s.write_all(req.as_bytes()).await.ok()?;
    let mut buf = Vec::with_capacity(4096);
    let mut b = [0u8; 8192];
    let head_end = loop {
        let n = tokio::time::timeout(Duration::from_secs(10), s.read(&mut b))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&b[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_ascii_lowercase();
    let status = head.split_whitespace().nth(1)?.parse().ok()?;
    let len: usize = head
        .lines()
        .find_map(|l| l.strip_prefix("content-length:"))
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(0);
    while buf.len() < head_end + len {
        let n = s.read(&mut b).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&b[..n]);
    }
    Some((status, buf.len()))
}

async fn get_text(addr: SocketAddr, path: &str) -> String {
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(format!("GET {path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    out
}

fn metric(text: &str, line: &str) -> u64 {
    text.lines()
        .find_map(|l| l.strip_prefix(line)?.strip_prefix(' ')?.parse().ok())
        .unwrap_or(0)
}

fn pct(v: &mut [u64], p: f64) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_unstable();
    v[((v.len() as f64 - 1.0) * p) as usize] as f64 / 1000.0
}

// ── Hosts ───────────────────────────────────────────────────────────────────────────────────────

#[derive(Default)]
struct HostStats {
    created: AtomicU64,
    dropped: AtomicU64,
    updates_sent: AtomicU64,
    updates_ok: AtomicU64,
    refused: AtomicU64,
    lat_us: Mutex<Vec<u64>>,
}

/// One lobby host: its card, then (while `updating`) a card update every `every` with its
/// viewers changing, and the engine's pings.
async fn host(
    addr: SocketAddr,
    i: u32,
    every: Duration,
    st: Arc<HostStats>,
    updating: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
) {
    let mut req = format!("ws://{addr}/ws").into_client_request().unwrap();
    let xff = format!("10.{}.{}.{}", (i >> 16) & 255, (i >> 8) & 255, i & 255);
    req.headers_mut()
        .insert("x-forwarded-for", xff.parse().unwrap());
    let Ok((mut w, _)) = tokio_tungstenite::connect_async(req).await else {
        st.dropped.fetch_add(1, Ordering::Relaxed);
        return;
    };
    let s = secret(i);
    let room = room_for_secret(&s);
    let _ = w
        .send(Message::text(
            json!({"v":1,"t":"host","room":room,"secret":s,"lobby":true}).to_string(),
        ))
        .await;
    let first = every.mul_f64(f64::from(i % 100) / 100.0);
    let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + first, every);
    let mut ping = tokio::time::interval(Duration::from_secs(20));
    let mut sent_at: Option<Instant> = None;
    let mut n = 0u32;
    loop {
        tokio::select! {
            m = w.next() => {
                let Some(Ok(m)) = m else {
                    if !stop.load(Ordering::Relaxed) {
                        st.dropped.fetch_add(1, Ordering::Relaxed);
                    }
                    return;
                };
                let Message::Text(t) = m else { continue };
                let v: Value = serde_json::from_str(t.as_str()).unwrap_or(Value::Null);
                match v["t"].as_str().unwrap_or("") {
                    "hosted" => {
                        let n = v["ad_pow"]["n"].as_str().unwrap_or("");
                        let pow = solve_pow(n, 4);
                        let _ = w.send(Message::text(json!({"t":"ad","ad":card(i, 0),"pow":pow}).to_string())).await;
                    }
                    "ad_ok" => match sent_at.take() {
                        None => { st.created.fetch_add(1, Ordering::Relaxed); }
                        Some(t0) => {
                            st.updates_ok.fetch_add(1, Ordering::Relaxed);
                            st.lat_us.lock().unwrap().push(t0.elapsed().as_micros() as u64);
                        }
                    },
                    "ad_refused" | "error" => {
                        st.refused.fetch_add(1, Ordering::Relaxed);
                        sent_at = None;
                    }
                    _ => {}
                }
            }
            _ = tick.tick() => {
                if updating.load(Ordering::Relaxed) && sent_at.is_none() {
                    n += 1;
                    st.updates_sent.fetch_add(1, Ordering::Relaxed);
                    sent_at = Some(Instant::now());
                    // Every third message is a plain renewal, the rest a card with viewers moved.
                    let msg = if n.is_multiple_of(3) {
                        "{\"t\":\"ad\"}".to_string()
                    } else {
                        json!({"t":"ad","ad":card(i, n)}).to_string()
                    };
                    if w.send(Message::text(msg)).await.is_err() {
                        return;
                    }
                }
            }
            _ = ping.tick() => { let _ = w.send(Message::Ping(Default::default())).await; }
        }
        if stop.load(Ordering::Relaxed) {
            return;
        }
    }
}

// ── Phases ──────────────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    List,
    ListAdversarial,
    ListAdversarialFull,
    Status,
    Art,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::List => "list (realistic mix)",
            Kind::ListAdversarial => "list (adversarial: random search/page/proto)",
            Kind::ListAdversarialFull => "list (adversarial: full pages, random sort/viewer/page)",
            Kind::Status => "status (16 ids)",
            Kind::Art => "art (64 ids)",
        }
    }
    fn short(self) -> &'static str {
        match self {
            Kind::List => "list",
            Kind::ListAdversarial => "adv",
            Kind::ListAdversarialFull => "full",
            Kind::Status => "status",
            Kind::Art => "art",
        }
    }
    fn path(self, r: &mut Rng) -> String {
        match self {
            Kind::List => realistic_query(r),
            Kind::ListAdversarial => adversarial_query(r),
            Kind::ListAdversarialFull => adversarial_full_query(r),
            Kind::Status => status_query(r),
            Kind::Art => art_query(r),
        }
    }
}

#[derive(Default)]
struct ReqStats {
    n: AtomicU64,
    bytes: AtomicU64,
    limited: AtomicU64,
    failed: AtomicU64,
    lat_us: Mutex<Vec<u64>>,
}

impl ReqStats {
    fn record(&self, r: Option<(u16, usize)>, us: u64) {
        match r {
            Some((code, len)) => {
                self.n.fetch_add(1, Ordering::Relaxed);
                self.bytes.fetch_add(len as u64, Ordering::Relaxed);
                if code == 429 {
                    self.limited.fetch_add(1, Ordering::Relaxed);
                } else if code != 200 {
                    self.failed.fetch_add(1, Ordering::Relaxed);
                }
                self.lat_us.lock().unwrap().push(us);
            }
            None => {
                self.failed.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
    fn line(&self, name: &str, secs: f64) -> String {
        let n = self.n.load(Ordering::Relaxed).max(1);
        let mut l = self.lat_us.lock().unwrap().clone();
        format!(
            "{name}: {} req ({:.0}/s), p50 {:.2} ms, p99 {:.2} ms, max {:.2} ms, {:.0} B/resp, 429 {}, failed {}",
            self.n.load(Ordering::Relaxed),
            self.n.load(Ordering::Relaxed) as f64 / secs,
            pct(&mut l, 0.5),
            pct(&mut l, 0.99),
            pct(&mut l, 1.0),
            self.bytes.load(Ordering::Relaxed) as f64 / n as f64,
            self.limited.load(Ordering::Relaxed),
            self.failed.load(Ordering::Relaxed),
        )
    }
}

/// Samples resident memory and the list cache's size while `stop` is false.
fn sampler(
    addr: SocketAddr,
    pid: Probe,
    stop: Arc<AtomicBool>,
) -> (Arc<AtomicU64>, Arc<AtomicU64>, tokio::task::JoinHandle<()>) {
    let peak_rss = Arc::new(AtomicU64::new(0));
    let peak_cache = Arc::new(AtomicU64::new(0));
    let (pr, pc) = (peak_rss.clone(), peak_cache.clone());
    let h = tokio::spawn(async move {
        while !stop.load(Ordering::Relaxed) {
            pr.fetch_max(rss_bytes(&pid), Ordering::Relaxed);
            let m = get_text(addr, "/metrics").await;
            pc.fetch_max(
                metric(&m, "hub_rooms_list_cache_entries"),
                Ordering::Relaxed,
            );
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });
    (peak_rss, peak_cache, h)
}

struct Seen {
    peak_rss: u64,
    peak_cache: u64,
    cpu: f64,
    secs: f64,
}

/// As fast as the hub answers, `conns` connections, one kind of request.
async fn saturate(hub: &HubProc, kind: Kind, conns: u32, secs: u64, base: u64) -> (ReqStats, Seen) {
    let addr = hub.addr;
    let pid = hub.probe.clone();
    let st = Arc::new(ReqStats::default());
    let stop = Arc::new(AtomicBool::new(false));
    let (pr, pc, sh) = sampler(addr, pid.clone(), stop.clone());
    let cpu0 = cpu_secs(&pid);
    let t0 = Instant::now();
    let until = t0 + Duration::from_secs(secs);
    let counter = Arc::new(AtomicU64::new(base));
    let mut tasks = Vec::new();
    for c in 0..conns {
        let (st, counter) = (st.clone(), counter.clone());
        tasks.push(tokio::spawn(async move {
            let mut r = Rng(0x9E37_79B9_7F4A_7C15 ^ (u64::from(c) + 1).wrapping_mul(0x2545F491));
            let Ok(mut s) = TcpStream::connect(addr).await else {
                return;
            };
            while Instant::now() < until {
                let path = kind.path(&mut r);
                let xff = viewer(counter.fetch_add(1, Ordering::Relaxed), pool_size());
                let t = Instant::now();
                let res = http_keepalive(&mut s, &path, &xff).await;
                st.record(res, t.elapsed().as_micros() as u64);
                if res.is_none() {
                    match TcpStream::connect(addr).await {
                        Ok(n) => s = n,
                        Err(_) => return,
                    }
                }
            }
        }));
    }
    for t in tasks {
        let _ = t.await;
    }
    let secs = t0.elapsed().as_secs_f64();
    let cpu = cpu_secs(&pid) - cpu0;
    stop.store(true, Ordering::Relaxed);
    let _ = sh.await;
    let st = Arc::try_unwrap(st).ok().unwrap();
    (
        st,
        Seen {
            peak_rss: pr.load(Ordering::Relaxed),
            peak_cache: pc.load(Ordering::Relaxed),
            cpu,
            secs,
        },
    )
}

/// A pool of kept-alive connections for fixed-rate requests.
struct Pool {
    addr: SocketAddr,
    free: Mutex<Vec<TcpStream>>,
}

impl Pool {
    async fn get(&self) -> Option<TcpStream> {
        let s = self.free.lock().unwrap().pop();
        match s {
            Some(s) => Some(s),
            None => TcpStream::connect(self.addr).await.ok(),
        }
    }
    fn put(&self, s: TcpStream) {
        self.free.lock().unwrap().push(s);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
#[ignore = "a measurement: about 90 s; run with --release --ignored --nocapture"]
async fn rooms_1308_perf() {
    let conns = env_num("PERF_CONNS", 32) as u32;
    let sat_secs = env_num("PERF_SAT_SECS", 8);
    let mix_secs = env_num("PERF_MIX_SECS", 30);
    let list_rps = env_num("PERF_LIST_RPS", 250);
    let status_rps = env_num("PERF_STATUS_RPS", 50);
    let art_rps = env_num("PERF_ART_RPS", 50);
    let update_every = Duration::from_secs(env_num("PERF_UPDATE_SECS", 10));

    let only = std::env::var("PERF_ONLY").unwrap_or_default();
    let wanted = |k: &str| only.is_empty() || only.split(',').any(|o| o == k);
    let hub = spawn_hub();
    let addr = hub.addr;
    let pid = hub.probe.clone();
    println!("hub pid {pid}");
    let idle_rss = rss_bytes(&pid);
    let hs = Arc::new(HostStats::default());
    let updating = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let mut hosts = Vec::new();
    for i in 0..ROOMS {
        hosts.push(tokio::spawn(host(
            addr,
            i,
            update_every,
            hs.clone(),
            updating.clone(),
            stop.clone(),
        )));
        if i % 50 == 49 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    let t0 = Instant::now();
    while hs.created.load(Ordering::Relaxed) < u64::from(ROOMS) && t0.elapsed().as_secs() < 180 {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let m = get_text(addr, "/metrics").await;
    let cards = metric(&m, "hub_ads_listed") + metric(&m, "hub_ads_friends");
    let rooms_rss = rss_bytes(&pid);
    println!("\n== Rooms 13.0.8 perf ==");
    println!(
        "cards {cards} (listed {}), resident: idle {:.1} MiB, with cards {:.1} MiB",
        metric(&m, "hub_ads_listed"),
        idle_rss as f64 / 1048576.0,
        rooms_rss as f64 / 1048576.0
    );
    assert_eq!(cards, u64::from(ROOMS), "every card made");

    // 1. Saturation, one kind at a time.
    println!("-- saturation: {conns} kept-alive connections, {sat_secs} s each --");
    let mut limited = 0;
    let mut base = 0u64;
    for kind in [
        Kind::List,
        Kind::ListAdversarial,
        Kind::ListAdversarialFull,
        Kind::Status,
        Kind::Art,
    ] {
        if !wanted(kind.short()) {
            continue;
        }
        // Start from an empty cache so each kind's own entries are what is counted.
        tokio::time::sleep(Duration::from_secs(6)).await;
        let h0 = get_text(addr, "/metrics").await;
        let (st, seen) = saturate(&hub, kind, conns, sat_secs, base).await;
        let h1 = get_text(addr, "/metrics").await;
        let hm = |k: &str| {
            let l = format!("hub_rooms_list_total{{result=\"{k}\"}}");
            metric(&h1, &l) - metric(&h0, &l)
        };
        base += st.n.load(Ordering::Relaxed) + 1;
        limited += st.limited.load(Ordering::Relaxed);
        let n = st.n.load(Ordering::Relaxed).max(1) as f64;
        println!("{}", st.line(kind.name(), seen.secs));
        println!(
            "    CPU {:.0}% of a core, {:.3} CPU-s per 1000 req, peak resident {:.1} MiB, peak list cache entries {}, cache hits {} misses {}",
            seen.cpu / seen.secs * 100.0,
            seen.cpu / n * 1000.0,
            seen.peak_rss as f64 / 1048576.0,
            seen.peak_cache,
            hm("hit"),
            hm("miss")
        );
    }

    // 2. The fixed-rate mix with card updates.
    if !wanted("mix") {
        stop.store(true, Ordering::Relaxed);
        assert_eq!(limited, 0, "no client went past its bucket");
        return;
    }
    tokio::time::sleep(Duration::from_secs(6)).await;
    println!(
        "-- mix: {list_rps} lists/s, {status_rps} status/s, {art_rps} art/s, {ROOMS} hosts updating every {} s, {mix_secs} s --",
        update_every.as_secs()
    );
    let lists = Arc::new(ReqStats::default());
    let stats = Arc::new(ReqStats::default());
    let arts = Arc::new(ReqStats::default());
    let pool = Arc::new(Pool {
        addr,
        free: Mutex::new(Vec::new()),
    });
    let sstop = Arc::new(AtomicBool::new(false));
    let (pr, pc, sh) = sampler(addr, pid.clone(), sstop.clone());
    let m0 = get_text(addr, "/metrics").await;
    let cpu0 = cpu_secs(&pid);
    let upd0 = hs.updates_ok.load(Ordering::Relaxed);
    updating.store(true, Ordering::Relaxed);
    let start = Instant::now();
    let mut tick = tokio::time::interval(Duration::from_millis(10));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Burst);
    let mut r = Rng(0xDEAD_BEEF_1234_5678);
    let mut n: u64 = 0;
    let mut due = [0f64; 3];
    let mut seq = base;
    let mut keys = HashSet::new();
    while start.elapsed() < Duration::from_secs(mix_secs) {
        tick.tick().await;
        n += 1;
        for (k, (rps, kind, st)) in [
            (list_rps, Kind::List, &lists),
            (status_rps, Kind::Status, &stats),
            (art_rps, Kind::Art, &arts),
        ]
        .into_iter()
        .enumerate()
        {
            due[k] += rps as f64 / 100.0;
            while due[k] >= 1.0 {
                due[k] -= 1.0;
                let path = kind.path(&mut r);
                if kind == Kind::List {
                    keys.insert(path.clone());
                }
                seq += 1;
                let xff = viewer(seq, pool_size());
                let (st, pool) = (st.clone(), pool.clone());
                tokio::spawn(async move {
                    let t = Instant::now();
                    let Some(mut s) = pool.get().await else {
                        st.record(None, 0);
                        return;
                    };
                    let res = http_keepalive(&mut s, &path, &xff).await;
                    st.record(res, t.elapsed().as_micros() as u64);
                    if res.is_some() {
                        pool.put(s);
                    }
                });
            }
        }
    }
    let _ = n;
    // Let the last requests finish.
    tokio::time::sleep(Duration::from_millis(500)).await;
    updating.store(false, Ordering::Relaxed);
    let secs = start.elapsed().as_secs_f64();
    let cpu = cpu_secs(&pid) - cpu0;
    sstop.store(true, Ordering::Relaxed);
    let _ = sh.await;
    let m1 = get_text(addr, "/metrics").await;
    let out = |m: &str, c: &str| metric(m, &format!("hub_out_bytes_total{{class=\"{c}\"}}"));
    let d = |c: &str| out(&m1, c).saturating_sub(out(&m0, c));
    println!("{}", lists.line("list", secs));
    println!("{}", stats.line("status", secs));
    println!("{}", arts.line("art", secs));
    let mut ul = hs.lat_us.lock().unwrap().clone();
    let upd = hs.updates_ok.load(Ordering::Relaxed) - upd0;
    println!(
        "card updates and renewals: {} ok ({:.0}/s), p50 {:.2} ms, p99 {:.2} ms, refused {}, host sockets dropped {}",
        upd,
        upd as f64 / secs,
        pct(&mut ul, 0.5),
        pct(&mut ul, 0.99),
        hs.refused.load(Ordering::Relaxed),
        hs.dropped.load(Ordering::Relaxed)
    );
    println!(
        "CPU {:.0}% of a core ({:.3} CPU-s per 1000 HTTP req), peak resident {:.1} MiB, peak list cache entries {} ({} distinct list queries sent)",
        cpu / secs * 100.0,
        cpu / (lists.n.load(Ordering::Relaxed)
            + stats.n.load(Ordering::Relaxed)
            + arts.n.load(Ordering::Relaxed))
        .max(1) as f64
            * 1000.0,
        pr.load(Ordering::Relaxed) as f64 / 1048576.0,
        pc.load(Ordering::Relaxed),
        keys.len()
    );
    println!(
        "hub's own count of body+overhead bytes: list {:.0}/resp, status {:.0}/resp, art {:.0}/resp; list cache hits {} misses {}",
        d("list") as f64 / lists.n.load(Ordering::Relaxed).max(1) as f64,
        d("status") as f64 / stats.n.load(Ordering::Relaxed).max(1) as f64,
        d("art") as f64 / arts.n.load(Ordering::Relaxed).max(1) as f64,
        metric(&m1, "hub_rooms_list_total{result=\"hit\"}")
            - metric(&m0, "hub_rooms_list_total{result=\"hit\"}"),
        metric(&m1, "hub_rooms_list_total{result=\"miss\"}")
            - metric(&m0, "hub_rooms_list_total{result=\"miss\"}"),
    );
    stop.store(true, Ordering::Relaxed);
    for h in hosts {
        h.abort();
    }
    limited += lists.limited.load(Ordering::Relaxed)
        + stats.limited.load(Ordering::Relaxed)
        + arts.limited.load(Ordering::Relaxed);
    let peak_cache = pc.load(Ordering::Relaxed);
    drop(hub);
    assert_eq!(limited, 0, "no client went past its bucket");
    assert_eq!(hs.dropped.load(Ordering::Relaxed), 0, "no host dropped");
    assert!(peak_cache <= 512, "list cache bounded");
}
