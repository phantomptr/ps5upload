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
}
