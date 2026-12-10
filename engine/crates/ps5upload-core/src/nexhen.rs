//! Living beside nexHEN, a homebrew enabler some consoles run.
//!
//! What it does that matters to us (read from its v1.00 source):
//! - Loading it replaces the console's payload loader on :9021 with its own, then sends its
//!   daemon through that loader. For a few seconds :9021 is closed or belongs to a loader that is
//!   about to be replaced, so a payload sent then can be refused or lost.
//! - Its daemon serves a package installer over HTTP on :9090 (`GET /state` answers a JSON that
//!   starts with `"deleteAfter"`, which is how we tell it from anything else on that port), and
//!   a kernel log server on :3232 (the one process that may hold `/dev/klog`).
//!
//! Nothing here sends anything to nexHEN's control port, and nothing needs it to run.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use crate::payload_lifecycle::{join_host_port, probe_port};

/// nexHEN's package installer (HTTP).
pub const INSTALLER_PORT: u16 = 9090;
/// The kernel log server nexHEN starts before its daemon.
pub const KLOG_PORT: u16 = 3232;
/// The longest a loader send waits for nexHEN to finish starting.
pub const SETTLE_MAX: Duration = Duration::from_secs(15);
/// How long a refused :9021 is retried while nexHEN may be starting (instead of the usual 8 s).
pub const PATIENT_REFUSED_RETRY: Duration = Duration::from_secs(15);
const SETTLE_POLL: Duration = Duration::from_millis(500);
/// After its installer answers, the daemon has just started: its loader has been in place for
/// a while by then, but give the bootstrapper a moment to exit.
const SETTLE_GRACE: Duration = Duration::from_secs(1);
const PROBE_CONNECT: Duration = Duration::from_millis(700);
const PROBE_IO: Duration = Duration::from_secs(2);

/// Consoles nexHEN's installer has answered on in this engine run.
fn seen_map() -> MutexGuard<'static, HashMap<String, Instant>> {
    static SEEN: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    SEEN.get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn key(host: &str) -> String {
    host.trim().to_ascii_lowercase()
}

/// Remember that nexHEN runs (or ran) on `host`.
pub fn note_seen(host: &str) {
    seen_map().insert(key(host), Instant::now());
}

/// Whether nexHEN was seen on `host` (since this engine started, or from a saved record the
/// caller passed to [`note_seen`]).
pub fn seen(host: &str) -> bool {
    seen_map().contains_key(&key(host))
}

/// Whether a `GET /state` body is nexHEN's installer: it starts its JSON with `"deleteAfter"`.
pub fn is_installer_state(body: &[u8]) -> bool {
    let head = &body[..body.len().min(64)];
    head.windows(b"\"deleteAfter\"".len())
        .any(|w| w == b"\"deleteAfter\"")
}

/// `GET http://host:9090/state` when it is nexHEN's installer; `None` otherwise. Marks the
/// console as running nexHEN when it answers.
pub fn installer_state(host: &str) -> Option<Vec<u8>> {
    installer_state_on(host, INSTALLER_PORT)
}

/// [`installer_state`] on another port (tests).
pub fn installer_state_on(host: &str, port: u16) -> Option<Vec<u8>> {
    let addr = join_host_port(host, port);
    let (status, body) =
        crate::payload_manager::http_request(&addr, "GET", "/state", PROBE_CONNECT, PROBE_IO)
            .ok()?;
    if status == 200 && is_installer_state(&body) {
        note_seen(host);
        Some(body)
    } else {
        None
    }
}

/// What to do before sending to the loader.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettleStep {
    /// Send now.
    Go,
    /// Send now, but keep retrying a refused loader for [`PATIENT_REFUSED_RETRY`]: a kernel log
    /// server answers and nexHEN's installer does not, which is what a console looks like while
    /// nexHEN starts, and also what one with only a log server looks like. So no wait up front.
    Patient,
    /// nexHEN ran here and its installer does not answer: it is (re)starting. Wait for it.
    Wait,
}

/// The decision, from what answered: nexHEN's installer (`installer_up`), whether nexHEN was
/// seen on this console before (`seen`) and whether something listens on the kernel log port
/// (`klog_open`; only asked when the other two say nothing).
pub fn settle_step(installer_up: bool, seen: bool, klog_open: bool) -> SettleStep {
    if installer_up {
        SettleStep::Go
    } else if seen {
        SettleStep::Wait
    } else if klog_open {
        SettleStep::Patient
    } else {
        SettleStep::Go
    }
}

/// What [`settle_before_loader_send`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settled {
    /// Retry a refused loader for [`PATIENT_REFUSED_RETRY`].
    pub patient: bool,
    /// One line for the log when it waited or decided anything; `None` when nexHEN plays no part.
    pub note: Option<String>,
}

/// Before anything is sent to `host`'s loader (:9021): if nexHEN is starting there, wait up to
/// [`SETTLE_MAX`] for its installer to answer, which it does once its own loader and daemon are
/// in place. Our helper is usually not running at this point, so the console's process list and
/// files cannot be asked: only what answers on the network says anything. Never waits on a
/// console nexHEN was not seen on, and never over Tailscale (which carries neither port).
pub fn settle_before_loader_send(host: &str) -> Settled {
    settle_with(host, INSTALLER_PORT, KLOG_PORT, SETTLE_MAX)
}

/// [`settle_before_loader_send`] with its ports and limit (tests).
pub fn settle_with(host: &str, installer_port: u16, klog_port: u16, max: Duration) -> Settled {
    let none = Settled {
        patient: false,
        note: None,
    };
    if host.trim().is_empty() || crate::route::via(host).is_tailnet() {
        return none;
    }
    let installer_up = installer_state_on(host, installer_port).is_some();
    let was_seen = seen(host);
    let klog_open =
        !installer_up && !was_seen && probe_port(host, klog_port, PROBE_CONNECT).is_ok();
    match settle_step(installer_up, was_seen, klog_open) {
        SettleStep::Go => none,
        SettleStep::Patient => Settled {
            patient: true,
            note: Some(format!(
                "a kernel log server answers on {host}:{klog_port} and no package installer does: \
                 a homebrew enabler may be starting, so a refused loader is retried for {} s",
                PATIENT_REFUSED_RETRY.as_secs()
            )),
        },
        SettleStep::Wait => {
            let started = Instant::now();
            let up = loop {
                std::thread::sleep(SETTLE_POLL);
                if installer_state_on(host, installer_port).is_some() {
                    break true;
                }
                if started.elapsed() >= max {
                    break false;
                }
            };
            if up {
                std::thread::sleep(SETTLE_GRACE);
            }
            let waited = started.elapsed().as_secs_f32();
            Settled {
                patient: true,
                note: Some(if up {
                    format!("waited {waited:.1} s for nexHEN on {host} to finish starting")
                } else {
                    format!(
                        "nexHEN ran on {host} and its installer did not answer within {waited:.0} s; \
                         sending anyway"
                    )
                }),
            }
        }
    }
}

// ── Installing through nexHEN's package installer ───────────────────────────────────────────

/// One package in nexHEN's installer queue (`GET /state` → `items[]`).
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
pub struct QueueItem {
    #[serde(default)]
    pub id: i64,
    #[serde(default)]
    pub target: String,
    /// `waiting`, `uploading`, `installing`, `paused`, `done` or `error`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub pct: f64,
    #[serde(default)]
    pub msg: String,
    #[serde(default)]
    pub size: u64,
}

#[derive(serde::Deserialize)]
struct QueueState {
    #[serde(default)]
    items: Vec<QueueItem>,
}

/// The queue in a `GET /state` body; empty when it does not read.
pub fn parse_queue(body: &[u8]) -> Vec<QueueItem> {
    serde_json::from_slice::<QueueState>(body)
        .map(|s| s.items)
        .unwrap_or_default()
}

/// The newest queue entry for `target`.
pub fn queue_item<'a>(items: &'a [QueueItem], target: &str) -> Option<&'a QueueItem> {
    items.iter().rev().find(|i| i.target == target)
}

/// What nexHEN's installer accepts and we hand it: an absolute `.pkg` path on the console, or an
/// http(s) link. Never a file of this computer (that would need an upload through it).
pub fn install_target_ok(target: &str) -> bool {
    let t = target.trim();
    if t != target || t.is_empty() || t.contains(['\n', '\r', '"', '\\']) {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    (t.starts_with('/') && lower.ends_with(".pkg") && !t.contains("/../"))
        || lower.starts_with("http://")
        || lower.starts_with("https://")
}

/// Where an install stands, from its queue entry.
#[derive(Debug, Clone, PartialEq)]
pub enum InstallProgress {
    /// Queued, downloading or installing: percent done (0..=100).
    Running {
        pct: f64,
        paused: bool,
    },
    Done,
    Failed(String),
}

pub fn progress_of(item: &QueueItem) -> InstallProgress {
    match item.state.as_str() {
        "done" => InstallProgress::Done,
        "error" => InstallProgress::Failed(if item.msg.trim().is_empty() {
            "nexHEN's installer reported an error".to_string()
        } else {
            item.msg.trim().to_string()
        }),
        s => InstallProgress::Running {
            pct: item.pct.clamp(0.0, 100.0),
            paused: s == "paused",
        },
    }
}

/// Queue `target` on nexHEN's installer at `host:port`: `POST /api/install {"target": …}`. No
/// `Origin` header: nexHEN refuses a request whose origin is not its own page. The installer's
/// own words on success (`Queued`, `Already queued`), its error text otherwise.
pub fn submit_install_on(host: &str, port: u16, target: &str) -> Result<String, String> {
    if !install_target_ok(target) {
        return Err(format!(
            "not a package path or link nexHEN can install: {target}"
        ));
    }
    let addr = join_host_port(host, port);
    let body = serde_json::json!({ "target": target }).to_string();
    let (status, reply) = crate::payload_manager::http_request_body(
        &addr,
        "POST",
        "/api/install",
        "application/json",
        body.as_bytes(),
        PROBE_CONNECT,
        Duration::from_secs(10),
    )?;
    let text = String::from_utf8_lossy(&reply).trim().to_string();
    if status == 200 {
        let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
        Ok(v.get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("Queued")
            .to_string())
    } else {
        Err(format!("nexHEN's installer refused it ({status}): {text}"))
    }
}

/// [`submit_install_on`] at nexHEN's port.
pub fn submit_install(host: &str, target: &str) -> Result<String, String> {
    submit_install_on(host, INSTALLER_PORT, target)
}

/// The queue now, `None` when the installer does not answer as nexHEN's.
pub fn queue_on(host: &str, port: u16) -> Option<Vec<QueueItem>> {
    installer_state_on(host, port).map(|b| parse_queue(&b))
}

/// Ask nexHEN to cancel queue entry `id` (best effort, when the user stops the install here).
pub fn cancel_on(host: &str, port: u16, id: i64) {
    let addr = join_host_port(host, port);
    let _ = crate::payload_manager::http_request_body(
        &addr,
        "POST",
        &format!("/cancel?id={id}"),
        "text/plain",
        b"",
        PROBE_CONNECT,
        PROBE_IO,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn the_installer_is_told_by_its_state_reply() {
        assert!(is_installer_state(br#"{"deleteAfter":false,"items":[]}"#));
        assert!(is_installer_state(
            br#"{"deleteAfter":true,"items":[{"id":1}]}"#
        ));
        assert!(!is_installer_state(br#"{"items":[]}"#));
        assert!(!is_installer_state(b"<html>deleteAfter</html>"));
        assert!(!is_installer_state(b""));
    }

    #[test]
    fn the_send_waits_only_where_nexhen_ran_and_its_installer_is_quiet() {
        use SettleStep::*;
        // Its installer answers: nexHEN is up, nothing to wait for.
        assert_eq!(settle_step(true, true, true), Go);
        assert_eq!(settle_step(true, false, false), Go);
        // It ran here and does not answer now: it is restarting.
        assert_eq!(settle_step(false, true, false), Wait);
        // Never seen: only a log server answers, which may be a plain log payload. No wait.
        assert_eq!(settle_step(false, false, true), Patient);
        // Nothing of it at all.
        assert_eq!(settle_step(false, false, false), Go);
    }

    /// An HTTP server answering `/state` like nexHEN's, from `ready_after` on.
    fn fake_installer(ready_after: Duration) -> (u16, std::thread::JoinHandle<()>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let start = Instant::now();
        let h = std::thread::spawn(move || {
            l.set_nonblocking(false).unwrap();
            for s in l.incoming().take(200) {
                let Ok(mut s) = s else { continue };
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let body = if start.elapsed() >= ready_after {
                    r#"{"deleteAfter":false,"items":[]}"#
                } else {
                    "starting"
                };
                let status = if start.elapsed() >= ready_after {
                    200
                } else {
                    503
                };
                let _ = write!(
                    s,
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                if status == 200 {
                    return;
                }
            }
        });
        (port, h)
    }

    #[test]
    fn a_console_where_nexhen_ran_waits_until_its_installer_answers() {
        // A host name of its own, so the seen mark of other tests does not leak in.
        let host = "127.0.0.1";
        note_seen(host);
        let (port, server) = fake_installer(Duration::from_millis(1200));
        let s = settle_with(host, port, 1, Duration::from_secs(30));
        server.join().unwrap();
        assert!(s.patient);
        assert!(s.note.unwrap().contains("finish starting"));
    }

    #[test]
    fn a_wait_ends_at_its_limit_and_sends_anyway() {
        note_seen("127.0.0.1");
        // Nothing listens on this port.
        let closed = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let s = settle_with("127.0.0.1", closed, 1, Duration::from_millis(600));
        assert!(s.note.unwrap().contains("sending anyway"));
    }

    #[test]
    fn a_console_without_nexhen_is_not_delayed() {
        // "localhost" is never marked seen by these tests.
        let closed = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let t = Instant::now();
        let s = settle_with("localhost", closed, closed, SETTLE_MAX);
        assert_eq!(
            s,
            Settled {
                patient: false,
                note: None
            }
        );
        assert!(t.elapsed() < Duration::from_secs(5));
    }

    /// One whole request: the head, then as many body bytes as its Content-Length says (the
    /// client may write the two separately).
    fn read_request(s: &mut std::net::TcpStream) -> String {
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            if let Some(end) = got.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&got[..end]).to_ascii_lowercase();
                let want = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if got.len() >= end + 4 + want {
                    break;
                }
            }
            match s.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => got.extend_from_slice(&buf[..n]),
            }
        }
        String::from_utf8_lossy(&got).to_string()
    }

    /// A fake nexHEN installer: answers `/state` from `states` in turn (the last one repeats),
    /// records each request, and takes `POST /api/install`.
    fn fake_queue(states: Vec<String>) -> (u16, std::sync::Arc<Mutex<Vec<String>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            let mut n = 0usize;
            for s in l.incoming() {
                let Ok(mut s) = s else { continue };
                let req = read_request(&mut s);
                log.lock().unwrap().push(req.clone());
                let body = if req.starts_with("GET /state") {
                    let b = states[n.min(states.len() - 1)].clone();
                    n += 1;
                    b
                } else if req.starts_with("POST /api/install") {
                    r#"{"status":"success","message":"Queued","already_queued":false}"#.to_string()
                } else {
                    "{}".to_string()
                };
                let _ = write!(
                    s,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (port, seen)
    }

    fn state(items: &str) -> String {
        format!(r#"{{"deleteAfter":false,"items":[{items}]}}"#)
    }

    #[test]
    fn only_console_paths_and_links_are_handed_over() {
        assert!(install_target_ok("/data/pkg/Game.PKG"));
        assert!(install_target_ok("/mnt/usb0/a b/x.pkg"));
        assert!(install_target_ok("https://example.com/x.pkg"));
        assert!(install_target_ok("http://10.0.0.2:8000/x"));
        assert!(!install_target_ok("C:\\Games\\x.pkg"));
        assert!(!install_target_ok("relative/x.pkg"));
        assert!(!install_target_ok("/data/x.exfat"));
        assert!(!install_target_ok("/data/../x.pkg"));
        assert!(!install_target_ok(" /data/x.pkg"));
        assert!(!install_target_ok("/data/x\".pkg"));
    }

    #[test]
    fn the_queue_reads_into_progress() {
        let body = state(
            r#"{"id":1,"label":"a.pkg","target":"/data/a.pkg","state":"done","sent":0,"size":0,"pct":100.0,"msg":""},
               {"id":2,"label":"b.pkg","target":"/data/b.pkg","state":"installing","sent":0,"size":0,"pct":42.5,"msg":""},
               {"id":3,"label":"c.pkg","target":"/data/c.pkg","state":"error","sent":0,"size":0,"pct":0.0,"msg":"Install failed: 0x80990085"}"#,
        );
        let items = parse_queue(body.as_bytes());
        assert_eq!(items.len(), 3);
        assert_eq!(
            progress_of(queue_item(&items, "/data/a.pkg").unwrap()),
            InstallProgress::Done
        );
        assert_eq!(
            progress_of(queue_item(&items, "/data/b.pkg").unwrap()),
            InstallProgress::Running {
                pct: 42.5,
                paused: false
            }
        );
        assert_eq!(
            progress_of(queue_item(&items, "/data/c.pkg").unwrap()),
            InstallProgress::Failed("Install failed: 0x80990085".into())
        );
        assert!(queue_item(&items, "/data/d.pkg").is_none());
        assert!(parse_queue(b"not json").is_empty());
    }

    #[test]
    fn an_install_is_queued_without_an_origin_and_followed_to_its_end() {
        let t = "/data/pkg/game.pkg";
        let (port, log) = fake_queue(vec![
            state(r#"{"id":7,"target":"/data/pkg/game.pkg","state":"waiting","pct":0}"#),
            state(r#"{"id":7,"target":"/data/pkg/game.pkg","state":"installing","pct":55}"#),
            state(r#"{"id":7,"target":"/data/pkg/game.pkg","state":"done","pct":100}"#),
        ]);
        assert_eq!(submit_install_on("127.0.0.1", port, t).unwrap(), "Queued");
        let mut seen = Vec::new();
        loop {
            let q = queue_on("127.0.0.1", port).expect("installer answers");
            let p = progress_of(queue_item(&q, t).unwrap());
            seen.push(p.clone());
            if p == InstallProgress::Done {
                break;
            }
        }
        assert_eq!(seen.len(), 3);
        let reqs = log.lock().unwrap().clone();
        let post = reqs
            .iter()
            .find(|r| r.starts_with("POST /api/install"))
            .unwrap();
        assert!(!post.to_ascii_lowercase().contains("\norigin:"), "{post}");
        assert!(
            post.contains(r#"{"target":"/data/pkg/game.pkg"}"#),
            "{post}"
        );
        assert!(post.contains("Content-Type: application/json"));
    }

    #[test]
    fn a_refused_target_is_never_sent() {
        let e = submit_install_on("127.0.0.1", 1, "/data/x.exfat").unwrap_err();
        assert!(e.contains("not a package"));
    }
}
