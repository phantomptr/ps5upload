//! Who is using a console's payload loader (port 9021), and when to leave it alone.
//!
//! The loader serves one connection at a time, and a connection that is opened and reset makes
//! its accept fail and its port close for a few seconds. While a helper is being streamed to it,
//! and for a minute after (the new helper is starting), nothing else in the engine opens a
//! connection to that port: status checks answer from what is known and say they did not look
//! (#1006: loader checks landed on the port in the middle of a helper send).
//!
//! The same holds for the first minutes after a console's loader comes up (#1265): a console
//! that jailbreaks itself at boot feeds its own list of payloads to the loader one at a time, and
//! a check that lands between two of them (the loader is busy with it, or its port closes for a
//! moment after the reset) made the rest of the list never load. Once the loader is seen to come
//! up after being closed, it is left alone for [`BOOT_QUIET`]: the one check that saw it come up
//! is the last until then. Sends are not held: a helper send waits on its own (the app's settle
//! before an unattended send), and one someone asks for goes when asked.
//!
//! Every connection the engine does open to the loader port is written to the log with its
//! purpose ([`note_connect`]), so a report shows what touched the loader and when.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// How long after a helper send the loader is left alone: the new helper is starting.
pub const SETTLE: Duration = Duration::from_secs(60);

/// How long after a console's loader came up (it was closed before) the loader is left alone:
/// the console may still be loading its own boot list (#1265: about 90 s for seven payloads with
/// their pauses; a Payload Manager list of eleven took longer).
pub const BOOT_QUIET: Duration = Duration::from_secs(150);

/// What the engine has seen of one console's loader port, for [`BOOT_QUIET`].
#[derive(Default)]
struct Boot {
    /// The port was seen closed (or the console gone) since the engine started: a later open is
    /// a console starting, not one that was up all along.
    saw_closed: bool,
    /// When it was seen open again after that.
    opened_at: Option<Instant>,
    /// The console went away (off, rest, another network) and no start has been seen since:
    /// the helper's first answer after that opens the window too (#1265: a boot in which no
    /// check happened to find the loader open never opened it).
    gone: bool,
    /// A window was already opened for a loader that was not up yet on a console that answers
    /// ([`note_loader_not_up_yet`]); not again until the loader or the helper is seen.
    blind_used: bool,
}

/// Whether a window opened at `at` is still running.
fn running(at: Option<Instant>) -> bool {
    at.is_some_and(|at| at.elapsed() < BOOT_QUIET)
}

fn boots() -> MutexGuard<'static, HashMap<String, Boot>> {
    static M: OnceLock<Mutex<HashMap<String, Boot>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// What a check of `host`'s loader port found: open or not (closed, refused, no answer). The
/// first open after a closed one starts [`BOOT_QUIET`].
pub fn note_loader(host: &str, open: bool) {
    let mut map = boots();
    let b = map.entry(key(host)).or_default();
    if !open {
        b.saw_closed = true;
        b.opened_at = None;
    } else if b.saw_closed && b.opened_at.is_none() {
        b.blind_used = false;
        b.opened_at = Some(Instant::now());
        b.gone = false;
        crate::core_log!(
            "loader port: {} came up; left alone for {} s while the console may still load its own payloads",
            crate::events::console_host(host),
            BOOT_QUIET.as_secs()
        );
    }
}

/// The console stopped answering at all (off, rest mode, another network), or its helper's port
/// gave no answer: when it answers again it may be starting ([`helper_back`]).
///
/// Nothing else changes (#1265, 13.1.43): this used to also count as a closed loader, so on a
/// console whose helper had not come up yet every failed status check wiped the running window
/// and the next check re-opened it; the window never ended and the helper was never sent. A
/// loader that really went away is seen closed by the next loader check.
pub fn note_console_gone(host: &str) {
    boots().entry(key(host)).or_default().gone = true;
}

/// A loader check found nothing on the loader port of a console that does answer (its helper's
/// port refused): it may be starting and about to load its own boot list, and the check that
/// would see the loader come up is itself a connection that can land on the list's next
/// payload (#1265: the helper's turn came seconds after the loader). The loader is left alone
/// for [`BOOT_QUIET`] from now, without that connection; once, until the loader or the helper
/// is seen. A console with no loader at all only waits this once.
pub fn note_loader_not_up_yet(host: &str) {
    let mut map = boots();
    let b = map.entry(key(host)).or_default();
    if b.blind_used || running(b.opened_at) {
        return;
    }
    b.blind_used = true;
    b.opened_at = Some(Instant::now());
    crate::core_log!(
        "loader port: {} answers but its loader is not up yet; left alone for {} s in case the console is starting its own payloads",
        crate::events::console_host(host),
        BOOT_QUIET.as_secs()
    );
}

/// The helper on `host` answered after the console was gone: it is starting (the helper is in
/// its boot list, or was just sent), so its loader is left alone for [`BOOT_QUIET`] from now,
/// even when no check saw the loader come up. Once per absence.
fn helper_back(host: &str) {
    let mut map = boots();
    let Some(b) = map.get_mut(&key(host)) else {
        return;
    };
    if !b.gone {
        return;
    }
    b.gone = false;
    b.blind_used = false;
    if !running(b.opened_at) {
        b.opened_at = Some(Instant::now());
        crate::core_log!(
            "loader port: {} is back (its helper answered); left alone for {} s while the console may still load its own payloads",
            crate::events::console_host(host),
            BOOT_QUIET.as_secs()
        );
    }
}

/// Whether `host`'s loader came up less than [`BOOT_QUIET`] ago.
fn booting(host: &str) -> bool {
    running(boots().get(&key(host)).and_then(|b| b.opened_at))
}

/// Test seam: forgets what was seen of `host`'s loader.
#[doc(hidden)]
pub fn tests_forget_boot(host: &str) {
    boots().remove(&key(host));
}

/// Test seam: makes `host`'s loader look as if it came up `by` earlier.
#[doc(hidden)]
pub fn tests_age_boot(host: &str, by: Duration) {
    if let Some(b) = boots().get_mut(&key(host)) {
        b.opened_at = b.opened_at.and_then(|at| at.checked_sub(by));
    }
}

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
    /// No send is involved: the loader came up less than [`BOOT_QUIET`] ago (#1265).
    pub booting: bool,
}

impl Quiet {
    /// A few plain words for a log line or an answer.
    pub fn why(&self) -> &'static str {
        if self.sending {
            "a helper is being sent"
        } else if self.booting {
            "the console started moments ago and may still be loading its own payloads"
        } else {
            "a helper was sent less than a minute ago"
        }
    }
}

/// Whether `host`'s loader must be left alone now: a helper send is running, one reached the
/// console less than [`SETTLE`] ago, or the loader came up less than [`BOOT_QUIET`] ago. Never
/// blocks on anything but a short table lock.
pub fn quiet(host: &str) -> Option<Quiet> {
    let send = {
        let map = states();
        map.get(&key(host)).and_then(|s| {
            let recent = s.reached.filter(|(at, _)| at.elapsed() < SETTLE);
            (s.sending > 0 || recent.is_some()).then(|| Quiet {
                sending: s.sending > 0,
                loader_answered: recent.map(|(_, took)| took),
                booting: false,
            })
        })
    };
    send.or_else(|| {
        booting(host).then_some(Quiet {
            sending: false,
            loader_answered: None,
            booting: true,
        })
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

/// What a check of `host:port` found, when `port` is the loader's: feeds [`note_loader`]. Any
/// other port is not recorded.
pub fn note_probe(host: &str, port: u16, open: bool) {
    if port == crate::payload_lifecycle::PS5_LOADER_PORT || test_loader_ports().contains(&port) {
        note_loader(host, open);
    }
}

/// [`note_probe`] for a `host:port` address.
pub fn note_probe_addr(addr: &str, open: bool) {
    if let Some((host, port)) = addr.trim().rsplit_once(':') {
        if let Ok(port) = port.parse::<u16>() {
            note_probe(host, port, open);
        }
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
    helper_back(host);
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
    fn a_loader_that_comes_up_after_being_closed_is_left_alone_for_the_boot_window() {
        let host = "gate-boot.invalid";
        // Seen open first (the engine started with the console up): not a start.
        note_loader(host, true);
        assert_eq!(quiet(host), None);
        // Closed (restart), then open: the console is starting.
        note_loader(host, false);
        assert_eq!(quiet(host), None, "a closed loader is not held");
        note_loader(host, true);
        let q = quiet("GATE-BOOT.invalid:9021").expect("held while the console boots");
        assert!(q.booting && !q.sending);
        assert_eq!(q.loader_answered, None);
        // A later open check does not restart the window.
        tests_age_boot(host, BOOT_QUIET - Duration::from_secs(2));
        note_loader(host, true);
        assert!(quiet(host).is_some());
        tests_age_boot(host, Duration::from_secs(3));
        assert_eq!(
            quiet(host),
            None,
            "past the window the loader is asked again"
        );
        // Gone again (off, rest): its loader is seen closed, and the next open is a new start.
        note_console_gone(host);
        note_loader(host, false);
        note_loader(host, true);
        assert!(quiet(host).is_some_and(|q| q.booting));
    }

    #[test]
    fn failed_status_checks_do_not_keep_the_window_open_while_the_helper_is_missing() {
        // #1265, 13.1.43: the helper's turn in the boot list was lost, and every failed status
        // check wiped the window so the next check re-opened it: the helper was never sent.
        let host = "gate-loop.invalid";
        note_loader(host, false);
        note_loader(host, true);
        assert!(quiet(host).is_some_and(|q| q.booting));
        note_console_gone(host);
        assert!(
            quiet(host).is_some_and(|q| q.booting),
            "the window keeps running"
        );
        tests_age_boot(host, BOOT_QUIET + Duration::from_secs(1));
        assert_eq!(quiet(host), None, "and ends");
        // Still no helper: more failed checks, the loader still open. Not a new start.
        note_console_gone(host);
        note_loader(host, true);
        note_console_gone(host);
        note_loader(host, true);
        assert_eq!(quiet(host), None, "the app may send the helper now");
    }

    #[test]
    fn a_console_that_answers_without_a_loader_is_left_alone_once_without_a_connection() {
        // #1265: the check that saw the loader come up landed on the helper's turn.
        let host = "gate-blind.invalid";
        note_loader(host, false);
        note_loader_not_up_yet(host);
        let q = quiet(host).expect("held before the loader is seen");
        assert!(q.booting);
        tests_age_boot(host, BOOT_QUIET + Duration::from_secs(1));
        assert_eq!(quiet(host), None);
        // The loader came up meanwhile (the boot list ran): not a second window.
        note_loader(host, true);
        assert_eq!(quiet(host), None);

        // A console with no loader at all waits once, then is asked as before.
        let bare = "gate-bare.invalid";
        note_loader(bare, false);
        note_loader_not_up_yet(bare);
        tests_age_boot(bare, BOOT_QUIET + Duration::from_secs(1));
        note_loader(bare, false);
        note_loader_not_up_yet(bare);
        assert_eq!(quiet(bare), None, "once");
        // Someone starts its loader by hand later: that is a start, as before.
        note_loader(bare, true);
        assert!(quiet(bare).is_some_and(|q| q.booting));
    }

    #[test]
    fn a_console_that_comes_back_is_left_alone_from_its_helpers_first_answer() {
        // #1265 boot 3: no check found the loader open, so the window never opened.
        let host = "gate-back.invalid";
        note_loader(host, true);
        helper_answered(host);
        assert_eq!(quiet(host), None, "up all along: nothing to wait for");
        note_console_gone(host);
        note_loader(host, false); // checks while it boots: closed
        helper_answered(host);
        assert!(quiet(host).is_some_and(|q| q.booting), "back: held");
        // Once per absence: a later answer does not restart it.
        tests_age_boot(host, BOOT_QUIET + Duration::from_secs(1));
        helper_answered(host);
        assert_eq!(quiet(host), None);
        // A closed loader probe alone is not an absence (a console without a loader).
        note_loader(host, false);
        helper_answered(host);
        assert_eq!(quiet(host), None);
    }

    #[test]
    fn only_the_loader_port_feeds_the_boot_window() {
        let host = "gate-boot-port.invalid";
        note_probe(host, 9120, false);
        note_probe(host, 9120, true);
        assert_eq!(
            quiet(host),
            None,
            "the helper's port says nothing of the loader"
        );
        note_probe_addr(&format!("{host}:9021"), false);
        note_probe_addr(&format!("{host}:9021"), true);
        assert!(quiet(host).is_some_and(|q| q.booting));
        assert!(held(host, 9021, "test").is_some());
        assert!(held(host, 9120, "test").is_none());
    }

    #[test]
    fn a_send_is_quiet_while_it_runs_and_for_the_settle_window_after() {
        let host = "gate-a.invalid";
        assert_eq!(quiet(host), None);
        let mut s = begin_helper_send("GATE-A.invalid:9021");
        assert_eq!(
            quiet(host),
            Some(Quiet {
                sending: true,
                loader_answered: None,
                booting: false
            })
        );
        s.reached_console(true);
        drop(s);
        assert_eq!(
            quiet("gate-a.invalid:9120"),
            Some(Quiet {
                sending: false,
                loader_answered: Some(true),
                booting: false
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
