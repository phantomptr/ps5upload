//! Who is using a console's payload loader (port 9021), and when to leave it alone.
//!
//! The loader serves one connection at a time, and a connection that is opened and reset makes
//! its accept fail and its port close for a few seconds. While a helper is being streamed to it,
//! and for a minute after (the new helper is starting), nothing else in the engine opens a
//! connection to that port: status checks answer from what is known and say they did not look
//! (#1006: loader checks landed on the port in the middle of a helper send).
//!
//! Every connection the engine does open to the loader port is written to the log with its
//! purpose ([`note_connect`]), so a report shows what touched the loader and when.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// How long after a helper send the loader is left alone: the new helper is starting.
pub const SETTLE: Duration = Duration::from_secs(60);

#[derive(Default)]
struct State {
    /// Helper sends running now (one at a time under the engine's loader lock; a count so a
    /// second one can never clear the first one's mark).
    sending: u32,
    /// When the last send that reached the console ended, and whether the loader took it
    /// (false: it went through Payload Manager because the loader did not answer).
    reached: Option<(Instant, bool)>,
}

fn states() -> MutexGuard<'static, HashMap<String, State>> {
    static M: OnceLock<Mutex<HashMap<String, State>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// One key per console: the host without a port, lower case.
fn key(host: &str) -> String {
    crate::events::console_host(host).to_ascii_lowercase()
}

/// Why the loader of a console is being left alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Quiet {
    /// A helper is being sent right now (otherwise: one was sent less than [`SETTLE`] ago).
    pub sending: bool,
    /// What the last finished send learned about the loader: `Some(true)` it took the helper,
    /// `Some(false)` it did not answer (the helper went through Payload Manager), `None` when
    /// no send has finished lately.
    pub loader_answered: Option<bool>,
}

impl Quiet {
    /// A few plain words for a log line or an answer.
    pub fn why(&self) -> &'static str {
        if self.sending {
            "a helper is being sent"
        } else {
            "a helper was sent less than a minute ago"
        }
    }
}

/// Whether `host`'s loader must be left alone now: a helper send is running, or one reached
/// the console less than [`SETTLE`] ago. Never blocks on anything but a short table lock.
pub fn quiet(host: &str) -> Option<Quiet> {
    let map = states();
    let s = map.get(&key(host))?;
    let recent = s.reached.filter(|(at, _)| at.elapsed() < SETTLE);
    if s.sending == 0 && recent.is_none() {
        return None;
    }
    Some(Quiet {
        sending: s.sending > 0,
        loader_answered: recent.map(|(_, took)| took),
    })
}

/// Marks a helper send to one console as running until dropped. A send that reached the console
/// ([`HelperSend::reached_console`]) starts the [`SETTLE`] window when it ends; one that did
/// not (refused, never connected, a panic) leaves nothing behind.
pub struct HelperSend {
    key: String,
    reached: Option<bool>,
}

/// A helper send to `host` starts now.
pub fn begin_helper_send(host: &str) -> HelperSend {
    let key = key(host);
    states().entry(key.clone()).or_default().sending += 1;
    HelperSend { key, reached: None }
}

impl HelperSend {
    /// The console has (some of) the helper. `via_loader`: the loader took it; false when it
    /// went through Payload Manager.
    pub fn reached_console(&mut self, via_loader: bool) {
        self.reached = Some(via_loader);
    }
}

impl Drop for HelperSend {
    fn drop(&mut self) {
        let mut map = states();
        if let Some(s) = map.get_mut(&self.key) {
            s.sending = s.sending.saturating_sub(1);
            if let Some(via_loader) = self.reached {
                s.reached = Some((Instant::now(), via_loader));
            }
            if s.sending == 0 && s.reached.is_none() {
                map.remove(&self.key);
            }
        }
    }
}

/// What a check of the loader port says when it was held back: not looked at, and why. The
/// client says the same (helperSendGate.ts `LOADER_NOT_CHECKED`).
pub const NOT_CHECKED: &str = "not checked: a helper is being sent or is still starting";

/// Whether a plain connection to `host:port` must not be opened now: it is the loader port of a
/// console that is being sent a helper or was less than [`SETTLE`] ago. Every engine path that
/// connects to the loader asks this first (the port checks, the health scan, the Connection
/// check, the network scan); a held one is logged instead of made. `purpose` as for
/// [`note_connect`].
pub fn held(host: &str, port: u16, purpose: &str) -> Option<Quiet> {
    if port != crate::payload_lifecycle::PS5_LOADER_PORT && !test_loader_ports().contains(&port) {
        return None;
    }
    let q = quiet(host)?;
    crate::core_log!(
        "loader port: not connecting to {}:{port} ({purpose}): {}",
        crate::events::console_host(host),
        q.why()
    );
    Some(q)
}

/// [`held`] for a `host:port` address.
pub fn held_addr(addr: &str, purpose: &str) -> Option<Quiet> {
    let (host, port) = addr.trim().rsplit_once(':')?;
    held(host, port.parse::<u16>().ok()?, purpose)
}

/// Writes one log line for a connection the engine is about to open to a console's loader port.
/// Any other port is not logged. `purpose` is a few plain words ("send helper", "loader check").
pub fn note_connect(host: &str, port: u16, purpose: &str) {
    if port == crate::payload_lifecycle::PS5_LOADER_PORT {
        crate::core_log!(
            "loader port: connecting to {}:{port} ({purpose})",
            crate::events::console_host(host)
        );
    }
}

/// [`note_connect`] for a `host:port` address.
pub fn note_connect_addr(addr: &str, purpose: &str) {
    let port = addr
        .trim()
        .rsplit_once(':')
        .and_then(|(_, p)| p.parse::<u16>().ok());
    if let Some(port) = port {
        note_connect(addr, port, purpose);
    }
}

fn test_loader_ports() -> MutexGuard<'static, Vec<u16>> {
    static P: OnceLock<Mutex<Vec<u16>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// Test seam: `port` (a test's own loader stand-in, on a port only it uses) is gated like the
/// loader port, so a test can count the connections a held check would have made.
#[doc(hidden)]
pub fn tests_gate_port(port: u16) {
    test_loader_ports().push(port);
}

/// Test seam: a loader stand-in on `[::1]` (a host no other test sends to) that counts the
/// connections it is given. Its port is gated like the loader's ([`tests_gate_port`]).
#[doc(hidden)]
pub struct TestLoader {
    pub port: u16,
    accepted: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

#[doc(hidden)]
impl TestLoader {
    pub const HOST: &'static str = "::1";

    pub fn start() -> Self {
        let l = std::net::TcpListener::bind("[::1]:0").expect("IPv6 loopback");
        let port = l.local_addr().expect("local addr").port();
        let accepted = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = accepted.clone();
        std::thread::spawn(move || loop {
            // A probe resets its connection at once; accepting one already reset can fail, or
            // trip an assertion in the standard library on macOS. Every way out of accept is a
            // connection that arrived.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| l.accept()));
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        tests_gate_port(port);
        Self { port, accepted }
    }

    /// Connections taken so far, after a moment for any in flight to be accepted.
    pub fn connections(&self) -> usize {
        std::thread::sleep(Duration::from_millis(150));
        self.accepted.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// A helper send that reached the loader just ended: the quiet window is open.
    pub fn sent_helper(&self) {
        let mut s = begin_helper_send(Self::HOST);
        s.reached_console(true);
    }

    /// The quiet window is over.
    pub fn settled(&self) {
        tests_age_last_send(Self::HOST, SETTLE + Duration::from_secs(1));
    }
}

/// How long after a send ended a helper's answer is not taken for the new helper's: one asked
/// just before the old one stopped may still be on its way.
const ANSWER_FLOOR: Duration = Duration::from_secs(2);

/// The helper on `host` answered its status: the one just sent is up, so the loader is free
/// before [`SETTLE`] runs out (a port check said "a helper is being sent" for 20 s more). Nothing
/// changes while a send runs, or right after one ended.
pub fn helper_answered(host: &str) {
    let mut map = states();
    let k = key(host);
    let Some(s) = map.get_mut(&k) else {
        return;
    };
    if s.sending == 0
        && s.reached
            .is_some_and(|(at, _)| at.elapsed() >= ANSWER_FLOOR)
    {
        map.remove(&k);
    }
}

/// Test seam: makes the last send to `host` look `by` older, to step past [`SETTLE`].
#[doc(hidden)]
pub fn tests_age_last_send(host: &str, by: Duration) {
    if let Some(s) = states().get_mut(&key(host)) {
        if let Some((at, took)) = s.reached {
            s.reached = at.checked_sub(by).map(|t| (t, took));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_send_is_quiet_while_it_runs_and_for_the_settle_window_after() {
        let host = "gate-a.invalid";
        assert_eq!(quiet(host), None);
        let mut s = begin_helper_send("GATE-A.invalid:9021");
        assert_eq!(
            quiet(host),
            Some(Quiet {
                sending: true,
                loader_answered: None
            })
        );
        s.reached_console(true);
        drop(s);
        assert_eq!(
            quiet("gate-a.invalid:9120"),
            Some(Quiet {
                sending: false,
                loader_answered: Some(true)
            })
        );
        tests_age_last_send(host, SETTLE - Duration::from_secs(2));
        assert!(quiet(host).is_some());
        tests_age_last_send(host, Duration::from_secs(3));
        assert_eq!(quiet(host), None);
    }

    /// The new helper's first status answer ends the quiet time; an answer while the send runs,
    /// or in the moment after it, does not.
    #[test]
    fn the_new_helpers_answer_ends_the_quiet_time() {
        let host = "gate-answer.invalid";
        let mut s = begin_helper_send(host);
        helper_answered(host);
        assert!(quiet(host).is_some_and(|q| q.sending));
        s.reached_console(true);
        drop(s);
        helper_answered(host);
        assert!(quiet(host).is_some(), "too soon after the send");
        tests_age_last_send(host, ANSWER_FLOOR);
        helper_answered("GATE-ANSWER.invalid:9120");
        assert_eq!(quiet(host), None);
        // A console no send went to: nothing to do.
        helper_answered("gate-none.invalid");
        assert_eq!(quiet("gate-none.invalid"), None);
    }

    #[test]
    fn a_send_that_never_reached_the_console_leaves_nothing_behind() {
        let host = "gate-b.invalid";
        drop(begin_helper_send(host));
        assert_eq!(quiet(host), None);
        assert!(!states().contains_key(host));
    }

    #[test]
    fn a_send_that_panics_still_clears_its_mark() {
        let host = "gate-c.invalid";
        let r = std::thread::spawn(move || {
            let _s = begin_helper_send(host);
            panic!("the send died");
        })
        .join();
        assert!(r.is_err());
        assert_eq!(quiet(host), None);
    }

    #[test]
    fn two_sends_do_not_clear_each_other() {
        let host = "gate-d.invalid";
        let a = begin_helper_send(host);
        let b = begin_helper_send(host);
        drop(a);
        assert!(quiet(host).is_some_and(|q| q.sending));
        drop(b);
        assert_eq!(quiet(host), None);
    }

    #[test]
    fn a_send_through_payload_manager_says_the_loader_did_not_answer() {
        let host = "gate-e.invalid";
        let mut s = begin_helper_send(host);
        s.reached_console(false);
        drop(s);
        assert_eq!(quiet(host).unwrap().loader_answered, Some(false));
    }
}
