//! Whether a console can be used at all, decided before a job starts.
//!
//! AVA1 is the only transport. A console that has no AVA1 listener (nothing sent, or an older
//! helper that only speaks the retired protocol) and a console that has not accepted this app yet
//! are both failures the person can act on, so they carry stable tokens the client keys on:
//! `helper_not_ava1` (send the helper again) and `not_paired` (open the pairing dialog).
//! There is no fallback to another protocol.

use std::time::Duration;

use crate::gen;
use ava1::Ava1Error;

use crate::pool::{pool, Pool};
use crate::upload::{terminal_connection_reason, UploadFailure};

pub use ps5upload_core::ddp::Power;
use ps5upload_core::ddp::{CODE_AWAKE, CODE_POWER_LOSS_SCREEN, CODE_STANDBY};
pub use ps5upload_core::mgmt::{
    AVA1_UNREACHABLE, CONSOLE_NOT_ANSWERING_MESSAGE, CONSOLE_REST_MODE, CONSOLE_REST_MODE_MESSAGE,
    HELPER_NOT_AVA1, HELPER_NOT_AVA1_MESSAGE, HELPER_TOO_OLD_MESSAGE, NOT_PAIRED,
    NOT_PAIRED_MESSAGE,
};

/// How long one session attempt may take (nominal constant: an unreachable console must not
/// stall a job start for longer than this).
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// The same through Tailscale: a first contact over a relay takes the tunnel's own handshake,
/// then TCP, then AVA1's, each a round trip through the relay (#1055: 3 s cut such a session
/// off on a phone on mobile data, every time; then 10 s cut off as many as finished, in 7 to
/// 8.5 s). The AVA1 handshake's own limit there.
const TAILNET_PROBE_TIMEOUT: Duration = crate::pool::TAILNET_HANDSHAKE;

/// How long a session attempt to `console` may take: longer while the router sends it through
/// Tailscale.
fn probe_timeout(console: &str) -> Duration {
    let host = ps5upload_core::events::console_host(console);
    if ps5upload_core::route::via(&host).is_tailnet() {
        TAILNET_PROBE_TIMEOUT
    } else {
        PROBE_TIMEOUT
    }
}

/// The two actionable failures as a job failure (reason token plus message).
pub fn helper_not_ava1() -> UploadFailure {
    UploadFailure {
        reason: HELPER_NOT_AVA1.into(),
        detail: HELPER_NOT_AVA1_MESSAGE.into(),
    }
}

/// Nothing listens on the helper's port, and the console's payload loader (port 9021) does:
/// the app can send the helper right away.
pub const HELPER_DOWN_LOADER_UP_MESSAGE: &str = "The PS5 helper is not running, but the \
    console's payload loader is (port 9021), so the app can send it. Press Send helper on the \
    Connection screen, or load ps5upload.elf with your payload loader.";
/// Nothing listens on the helper's port or on the loader's: the console has no jailbreak
/// loader up, which the helper cannot be sent without.
pub const HELPER_DOWN_LOADER_DOWN_MESSAGE: &str = "Nothing on the PS5 answers: neither the \
    ps5upload helper nor a payload loader on port 9021. Run your jailbreak's loader first \
    (etaHEN, elfldr or the loader you use), then send the helper: Send helper in the app, or \
    load ps5upload.elf yourself.";
/// The helper's port is closed and a helper is being sent, or was less than a minute ago: the
/// loader is not asked meanwhile (a second connection in the middle of a send, #1006).
pub const HELPER_STARTING_MESSAGE: &str = "The ps5upload helper is being sent to this PS5 or \
    is still starting, so it does not answer yet. The payload loader (port 9021) was not checked \
    meanwhile. Give it a minute; if it still does not answer, send the helper again.";
/// The helper's port is closed and the console's loader came up moments ago: the console may still
/// be loading its own boot list, so the loader is not asked (#1265).
pub const CONSOLE_STARTING_MESSAGE: &str = "This PS5 started moments ago and may still be \
    loading the payloads it starts at boot, so its payload loader (port 9021) is left alone for a \
    couple of minutes. If the ps5upload helper is in that list it comes up on its own; if not, \
    press Send helper or let the app send it.";
/// The console answered discovery the way one did on its "The PS5 was not turned off properly"
/// screen after a power cut (#1386): it is on, and nothing runs until someone continues there.
pub const POWER_LOSS_SCREEN_MESSAGE: &str = "The PS5 is on, but it seems to wait on its \"The PS5 \
    was not turned off properly\" screen. Press the PS button on the controller and continue \
    there, then run the jailbreak again.";
/// What a failed status check found out about the console's payload loader, for the client: told
/// from the failure's own message (`detail`, without the reason token), so nothing is probed for it.
/// `up`: it takes a helper now. `down`: nothing does. `helper_starting`: a helper was sent moments
/// ago, `console_starting`: the console started moments ago; the loader is left alone in both.
/// `power_loss_screen`: the console waits for someone ([`POWER_LOSS_SCREEN_MESSAGE`]).
/// `None`: the check says nothing about it (asleep, silent, a helper that answered).
pub fn loader_word(detail: &str) -> Option<&'static str> {
    match detail {
        HELPER_DOWN_LOADER_UP_MESSAGE => Some("up"),
        HELPER_DOWN_LOADER_DOWN_MESSAGE => Some("down"),
        HELPER_STARTING_MESSAGE => Some("helper_starting"),
        CONSOLE_STARTING_MESSAGE => Some("console_starting"),
        POWER_LOSS_SCREEN_MESSAGE => Some("power_loss_screen"),
        _ => None,
    }
}

/// `helper_not_ava1` with the message that fits what was found: see the constants above.
fn helper_not_ava1_because(detail: &'static str) -> UploadFailure {
    UploadFailure {
        reason: HELPER_NOT_AVA1.into(),
        detail: detail.into(),
    }
}

/// What is known of the loader on a console whose helper port is closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoaderSeen {
    Up,
    Down,
    /// Not asked: a helper is being sent or was a moment ago.
    NotProbed,
    /// Not asked: the loader came up moments ago and the console may still be loading its own
    /// boot list (#1265).
    Booting,
}

/// [`loader_listening`], unless a helper is being sent to the console or was less than a minute
/// ago (`ps5upload_core::loader_gate`): then the loader is left alone. `console` is the name the
/// caller used and `addr` where its sessions go; a send is recorded under either.
fn loader_seen(console: &str, addr: &str, loader_port: u16) -> LoaderSeen {
    use ps5upload_core::loader_gate::{note_probe, quiet};
    if let Some(q) = quiet(console).or_else(|| quiet(addr)) {
        return if q.booting {
            LoaderSeen::Booting
        } else {
            LoaderSeen::NotProbed
        };
    }
    let up = loader_listening(addr, loader_port);
    // #1265: under both names, so either one's next check knows the console is starting.
    let host = crate::pool::host_of(addr);
    note_probe(&host, loader_port, up);
    note_probe(console, loader_port, up);
    if !up {
        return LoaderSeen::Down;
    }
    // #1265: this very check may have seen the loader come up; the answer says "starting",
    // not "press Send helper", from the same moment.
    if quiet(console)
        .or_else(|| quiet(addr))
        .is_some_and(|q| q.booting)
    {
        return LoaderSeen::Booting;
    }
    LoaderSeen::Up
}

/// Whether a payload loader answers on the console's port 9021 (one connect, a second at
/// most): tells "no helper, send it" from "no jailbreak loader up at all" (#447).
fn loader_listening(addr: &str, loader_port: u16) -> bool {
    // `host_of` keeps an IPv6 literal whole (`rsplit_once(':')` cut `[fe80::1]` to `[fe80:`).
    let host = crate::pool::host_of(addr);
    let target = ps5upload_core::payload_lifecycle::join_host_port(&host, loader_port);
    let Ok(mut it) = std::net::ToSocketAddrs::to_socket_addrs(target.as_str()) else {
        return false;
    };
    ps5upload_core::loader_gate::note_connect(
        &host,
        loader_port,
        "is a loader up? (the helper's port is closed)",
    );
    // Closed with a reset, never a plain close: a loader takes EOF on a connection as "run what
    // you read", and a listener that runs what it reads would run nothing at all, or crash on it.
    it.any(|a| {
        std::net::TcpStream::connect_timeout(&a, Duration::from_secs(1))
            .map(|s| ps5upload_core::payload_lifecycle::abort_with_rst(&s))
            .is_ok()
    })
}

pub fn not_paired() -> UploadFailure {
    UploadFailure {
        reason: NOT_PAIRED.into(),
        detail: NOT_PAIRED_MESSAGE.into(),
    }
}

/// A helper answered the handshake but this app cannot use what it said: another app version's
/// helper speaking another way, a reply that does not decode, a refusal of another kind. It is
/// running: nothing replaces it unasked (12.6.15).
pub const HELPER_ALIVE_UNREADABLE: &str = "helper_alive_unreadable";
/// The text that goes with [`HELPER_ALIVE_UNREADABLE`].
pub const HELPER_ALIVE_UNREADABLE_MESSAGE: &str = "A ps5upload helper is running on the PS5 but \
    this app cannot read its answers (most often another version of the app sent it). It is left \
    running. Update the apps you use with this PS5 to the same version, or press Send helper to \
    replace it with this app's.";
/// A helper answered with a newer protocol than this app speaks: a newer app sent it.
pub const HELPER_TOO_NEW: &str = "helper_too_new";
/// The text that goes with [`HELPER_TOO_NEW`].
pub const HELPER_TOO_NEW_MESSAGE: &str = "A newer ps5upload helper is running on the PS5 (a newer \
    version of the app sent it). Update this app to use it; sending this app's helper would replace \
    it with an older one for every device.";

/// Whether a failed handshake still got an answer from a helper (so one is running there): the
/// reasons [`classify`] gives for that.
pub fn helper_answered(reason: &str) -> bool {
    matches!(
        reason,
        HELPER_ALIVE_UNREADABLE | HELPER_TOO_NEW | NOT_PAIRED | "ava1_wrong_console"
    )
}

/// Maps a failed session attempt to the reason the person can act on. Nothing listening is
/// `helper_not_ava1`; an unpaired console (or one whose pairing window is closed) is
/// `not_paired`; a helper that answered in a way this app cannot use is `helper_too_new`,
/// `helper_not_ava1` with the too-old message, or `helper_alive_unreadable`; anything else keeps
/// the adapters' own reasons (`ava1_wrong_console`, and `ava1_unreachable` for a timeout or other
/// network failure).
pub fn classify(e: &Ava1Error) -> UploadFailure {
    match e {
        // No protocol version in common: the helper answered with its range.
        Ava1Error::Version { min, ours, .. } if min > ours => UploadFailure {
            reason: HELPER_TOO_NEW.into(),
            detail: HELPER_TOO_NEW_MESSAGE.into(),
        },
        Ava1Error::Version { .. } => helper_not_ava1_because(HELPER_TOO_OLD_MESSAGE),
        // It answered, and what it said does not read or was refused for another reason.
        Ava1Error::Header(_)
        | Ava1Error::Decode(_)
        | Ava1Error::Noise(_)
        | Ava1Error::BadTag
        | Ava1Error::Unexpected(_)
        | Ava1Error::WeakKey
        | Ava1Error::PairingCommitMismatch => UploadFailure {
            reason: HELPER_ALIVE_UNREADABLE.into(),
            detail: format!("{HELPER_ALIVE_UNREADABLE_MESSAGE} ({e})"),
        },
        Ava1Error::Refused { code, .. }
            if *code != gen::ERR_NOT_PAIRED && *code != gen::ERR_PAIRING_CLOSED =>
        {
            UploadFailure {
                reason: HELPER_ALIVE_UNREADABLE.into(),
                detail: format!("{HELPER_ALIVE_UNREADABLE_MESSAGE} ({e})"),
            }
        }
        Ava1Error::Io(io) if io.kind() == std::io::ErrorKind::ConnectionRefused => {
            helper_not_ava1()
        }
        Ava1Error::NotPaired => not_paired(),
        Ava1Error::Refused { code, .. }
            if *code == gen::ERR_NOT_PAIRED || *code == gen::ERR_PAIRING_CLOSED =>
        {
            not_paired()
        }
        other => UploadFailure {
            reason: terminal_connection_reason(other)
                .unwrap_or("ava1_unreachable")
                .into(),
            detail: format!("could not open an AVA1 session with the console: {other}"),
        },
    }
}

/// How long the quick connect behind a remembered failure may take (see [`require_in_traced`]).
/// A console in rest mode refuses at once; one that is off or away says nothing.
pub const RECHECK_TIMEOUT: Duration = Duration::from_millis(300);

/// What one [`require_in_traced`] call did, for the connect timings
/// (`GET /api/ps5/connect-timings`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionTrace {
    /// A live session was already pooled (no handshake). `None`: not asked (a remembered
    /// failure answered).
    pub reused: Option<bool>,
    /// A new session's opening: the TCP connect, the AVA1 handshake and the pairing check.
    pub handshake_ms: Option<u64>,
    /// A remembered failure answered, with nothing sent to the console.
    pub cached_verdict: bool,
    /// The quick connect that looked past a remembered failure: whether the port took it, and
    /// how long it took.
    pub recheck: Option<(bool, u64)>,
}

/// Whether `addr` (`host:port`) takes a TCP connection within `within`. Blocking.
fn port_answers(addr: &str, within: Duration) -> bool {
    let Ok(mut it) = std::net::ToSocketAddrs::to_socket_addrs(addr) else {
        return false;
    };
    it.any(|a| std::net::TcpStream::connect_timeout(&a, within).is_ok())
}

/// Ok when a paired AVA1 session to `console` exists (or opens now) and its node advertises
/// every bit of `cap`; the session is kept by the pool and reused by the job that follows.
/// Blocking: call from a blocking thread.
pub fn require_in(pool: &Pool, console: &str, cap: u64) -> Result<(), UploadFailure> {
    require_in_traced(pool, console, cap, &mut SessionTrace::default())
}

/// [`require_in`], saying in `trace` what it did.
pub fn require_in_traced(
    pool: &Pool,
    console: &str,
    cap: u64,
    trace: &mut SessionTrace,
) -> Result<(), UploadFailure> {
    require_with(pool, console, cap, trace, true)
}

/// [`require_in_traced`]; without `ask_loader`, a closed helper port is never followed by a
/// connection to the loader's port (the answer then is "starting", and nothing is remembered).
fn require_with(
    pool: &Pool,
    console: &str,
    cap: u64,
    trace: &mut SessionTrace,
    ask_loader: bool,
) -> Result<(), UploadFailure> {
    // A failed attempt is repeated for a few seconds without dialling again: the client polls
    // many endpoints, and each fresh handshake with an unpaired console can show a pairing code
    // and count against the console's connection cap, while an unreachable one blocks for the
    // whole probe. A pairing or any successful session clears it (`Pool::clear_refusal`).
    //
    // But a console that wakes (or whose helper was just sent) must not wait out the whole
    // memory, up to 12 s on top of the client's own poll: every couple of seconds one quick
    // connect asks whether its port answers again. A resting console refuses it at once.
    if let Some((reason, detail)) = pool.recent_refusal(console) {
        let cached = UploadFailure { reason, detail };
        if !pool.recheck_due(console) {
            trace.cached_verdict = true;
            return Err(cached);
        }
        let t = std::time::Instant::now();
        let answers = port_answers(&pool.dial_addr(console), RECHECK_TIMEOUT);
        trace.recheck = Some((answers, t.elapsed().as_millis() as u64));
        if !answers {
            trace.cached_verdict = true;
            return Err(cached);
        }
        pool.clear_refusal(console);
    }
    let t = std::time::Instant::now();
    let reused = crate::block_on(pool.has_session(console));
    trace.reused = Some(reused);
    let budget = probe_timeout(&pool.addr_for(console));
    let session =
        crate::block_on(async { tokio::time::timeout(budget, pool.session(console)).await });
    if !reused {
        trace.handshake_ms = Some(t.elapsed().as_millis() as u64);
    }
    let (failure, power) = match session {
        // Nothing answered in time: rest mode with DDP up, or off / another network.
        Err(_) => silent(
            pool,
            console,
            "the console did not answer on the AVA1 port in time",
        ),
        Ok(Err(e)) if no_tcp_answer(&e) => {
            silent(pool, console, &format!("could not reach the console: {e}"))
        }
        // Nothing on the helper's port: say whether the loader is up, which decides what the
        // person does next (#447: "not running or an old version" sent people in circles).
        Ok(Err(Ava1Error::Io(io)))
            if io.kind() == std::io::ErrorKind::ConnectionRefused && !ask_loader =>
        {
            return Err(helper_not_ava1_because(HELPER_STARTING_MESSAGE));
        }
        Ok(Err(Ava1Error::Io(io))) if io.kind() == std::io::ErrorKind::ConnectionRefused => {
            let seen = loader_seen(
                console,
                &pool.addr_for(console),
                ps5upload_core::payload_lifecycle::PS5_LOADER_PORT,
            );
            if seen == LoaderSeen::NotProbed {
                // Power not claimed: nothing was asked.
                (helper_not_ava1_because(HELPER_STARTING_MESSAGE), None)
            } else if seen == LoaderSeen::Booting {
                // Its loader answered moments ago: awake.
                (
                    helper_not_ava1_because(CONSOLE_STARTING_MESSAGE),
                    Some(Power::Awake),
                )
            } else if seen == LoaderSeen::Up {
                (
                    helper_not_ava1_because(HELPER_DOWN_LOADER_UP_MESSAGE),
                    Some(Power::Awake),
                )
            } else {
                // Both refused: a console in rest mode refuses every port. DDP tells it from
                // an awake console with no loader up.
                match pool.ddp_code(console) {
                    Some(CODE_STANDBY) => (console_rest_mode(), Some(Power::Rest)),
                    Some(CODE_POWER_LOSS_SCREEN) => power_loss_screen(),
                    Some(CODE_AWAKE) => {
                        // #1265: awake, but no loader yet: it may be starting, and the check
                        // that would see its loader come up could land on its boot list. Left
                        // alone for a while without that check (once).
                        let host = crate::pool::host_of(&pool.addr_for(console));
                        ps5upload_core::loader_gate::note_loader_not_up_yet(&host);
                        ps5upload_core::loader_gate::note_loader_not_up_yet(console);
                        (
                            helper_not_ava1_because(HELPER_DOWN_LOADER_DOWN_MESSAGE),
                            Some(Power::Awake),
                        )
                    }
                    _ => (
                        helper_not_ava1_because(HELPER_DOWN_LOADER_DOWN_MESSAGE),
                        None,
                    ),
                }
            }
        }
        Ok(Err(e)) => (classify(&e), None),
        Ok(Ok(s)) if s.peer_caps() & cap == cap => {
            pool.note_ready(console);
            return Ok(());
        }
        // It answered but does not serve what this app needs: an older helper. Not cached:
        // the session is live and asking again costs nothing.
        Ok(Ok(_)) => return Err(helper_not_ava1_because(HELPER_TOO_OLD_MESSAGE)),
    };
    pool.note_verdict(console, &failure.reason, &failure.detail, power);
    Err(failure)
}

/// A session attempt that got no TCP answer at all (as opposed to a refusal): a timeout, or
/// no route to the host. The console is off, elsewhere, or asleep.
fn no_tcp_answer(e: &Ava1Error) -> bool {
    use std::io::ErrorKind::{HostUnreachable, NetworkDown, NetworkUnreachable, TimedOut};
    match e {
        Ava1Error::Timeout => true,
        Ava1Error::Io(io) => {
            matches!(
                io.kind(),
                TimedOut | HostUnreachable | NetworkUnreachable | NetworkDown
            ) || ps5upload_core::ddp::host_is_down(io)
        }
        _ => false,
    }
}

/// The failure for a console that gave no TCP answer, explained by DDP: rest mode on 620,
/// "not answering" on silence, and the plain `ava1_unreachable` (with `detail`) when DDP says
/// it is awake (something else is wrong on the way).
fn silent(pool: &Pool, console: &str, detail: &str) -> (UploadFailure, Option<Power>) {
    let power = pool.ddp_code(console);
    // #1265: a console that stops answering and comes back is starting; its loader's first
    // minutes are left to its own boot list. Not one that says it is awake: a busy helper or a
    // moment of bad Wi-Fi is no start, and the wait it caused refused helper sends for minutes.
    if power != Some(CODE_AWAKE) {
        ps5upload_core::loader_gate::note_console_gone(console);
        ps5upload_core::loader_gate::note_console_gone(&crate::pool::host_of(
            &pool.addr_for(console),
        ));
    }
    match power {
        Some(CODE_STANDBY) => (console_rest_mode(), Some(Power::Rest)),
        Some(CODE_POWER_LOSS_SCREEN) => power_loss_screen(),
        Some(CODE_AWAKE) => (
            UploadFailure {
                reason: AVA1_UNREACHABLE.into(),
                detail: detail.into(),
            },
            Some(Power::Awake),
        ),
        Some(_) => (
            UploadFailure {
                reason: AVA1_UNREACHABLE.into(),
                detail: detail.into(),
            },
            None,
        ),
        None => (
            UploadFailure {
                reason: AVA1_UNREACHABLE.into(),
                detail: CONSOLE_NOT_ANSWERING_MESSAGE.into(),
            },
            Some(Power::Unreachable),
        ),
    }
}

/// The console is in rest mode (DDP answered 620): not a fault, waking it is the fix.
pub fn console_rest_mode() -> UploadFailure {
    UploadFailure {
        reason: CONSOLE_REST_MODE.into(),
        detail: CONSOLE_REST_MODE_MESSAGE.into(),
    }
}

/// The console is on and waits on its power loss screen: no helper there, and nothing to send one
/// to, whether its ports refused or stayed silent.
fn power_loss_screen() -> (UploadFailure, Option<Power>) {
    (
        helper_not_ava1_because(POWER_LOSS_SCREEN_MESSAGE),
        Some(Power::Awake),
    )
}

/// What DDP said about `console`'s power when its last session attempt on the process's pool
/// failed, while that failure is remembered (`None`: not asked, or no fresh failure).
pub fn recent_power(console: &str) -> Option<Power> {
    pool().recent_power(console)
}

/// [`require_in`] on the process's pool, for the data plane (uploads and downloads).
pub fn require_ava1(console: &str) -> Result<(), UploadFailure> {
    require_in(pool(), console, gen::CAP_DATA_PLANE)
}

/// A console that was ready this long ago is taken to be away for a moment only.
const READY_LATELY: Duration = Duration::from_secs(60);
/// How long the start of a job waits for such a console.
const COMES_BACK_WITHIN: Duration = Duration::from_secs(10);

/// [`require_ava1`] for the start of a job: a link that breaks just then is no reason to fail a
/// job that would have waited for it a second later. Only for a console that was ready a moment
/// ago; any other gets its answer at once. Blocking.
pub fn require_for_job(console: &str) -> Result<(), UploadFailure> {
    require_for_job_in(pool(), console, COMES_BACK_WITHIN, Duration::from_secs(1))
}

/// [`require_for_job`] on `pool`, waiting up to `wait` and asking every `every`.
pub fn require_for_job_in(
    pool: &Pool,
    console: &str,
    wait: Duration,
    every: Duration,
) -> Result<(), UploadFailure> {
    let mut last = match require_in(pool, console, gen::CAP_DATA_PLANE) {
        Ok(()) => return Ok(()),
        Err(f) => f,
    };
    let began = std::time::Instant::now();
    let until = began + wait;
    // One line for a wait, with how it ended: a job that started late, or failed after a wait,
    // is then explained in a bug report.
    let waited = |how: &str| {
        let ms = began.elapsed().as_millis();
        if ms >= 500 {
            ps5upload_core::core_log!(
                "job start: {} was ready a moment ago and stopped answering; waited {ms} ms: {how}",
                ps5upload_core::events::console_host(console)
            );
        }
    };
    while away_for_a_moment(pool, console, &last) && std::time::Instant::now() < until {
        std::thread::sleep(every);
        // Only the helper's own port is asked, never the loader's: a console that is starting
        // must be left alone there (#1265).
        if port_answers(&pool.dial_addr(console), RECHECK_TIMEOUT) {
            pool.clear_refusal(console);
            let mut trace = SessionTrace::default();
            match require_with(pool, console, gen::CAP_DATA_PLANE, &mut trace, false) {
                Ok(()) => {
                    waited("it answers again, the job starts");
                    return Ok(());
                }
                // Its port closed again between the two: still away, with the first answer.
                Err(f) if f.detail == HELPER_STARTING_MESSAGE => {}
                Err(f) => last = f,
            }
        }
    }
    waited(&format!("still not ready ({})", last.reason));
    Err(last)
}

/// `failure` can pass by itself: the console was ready lately, it is not in rest mode, and it did
/// not answer with a no of its own (not paired, an older helper).
fn away_for_a_moment(pool: &Pool, console: &str, failure: &UploadFailure) -> bool {
    pool.ready_within(console, READY_LATELY)
        // A helper that answered said no itself (another version, another console): asking it
        // again changes nothing.
        && !helper_answered(&failure.reason)
        && failure.reason != NOT_PAIRED
        && failure.reason != "ava1_not_paired"
        && failure.detail != HELPER_TOO_OLD_MESSAGE
        && pool.recent_power(console) != Some(Power::Rest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn host_is_down_counts_as_no_tcp_answer() {
        let e = Ava1Error::Io(std::io::Error::from_raw_os_error(libc::EHOSTDOWN));
        assert!(no_tcp_answer(&e));
        let refused = Ava1Error::Io(std::io::ErrorKind::ConnectionRefused.into());
        assert!(!no_tcp_answer(&refused));
    }

    #[test]
    fn nothing_listening_is_helper_not_ava1_with_the_exact_message() {
        let _gate = alone_with_the_gate();
        let d = crate::test_tmp::temp_path(format!("p5a-console-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        // Port 1 is never a listener: the attempt is refused at once.
        let p = Pool::new(d.join("ava")).with_addr("127.0.0.1:1");
        let f = require_in(&p, "c", gen::CAP_DATA_PLANE).unwrap_err();
        assert_eq!(f.reason, "helper_not_ava1");
        // No loader listens on this machine's 9021 either (the test would otherwise say the
        // app can send the helper, which is the other true answer).
        if loader_listening("127.0.0.1:1", 9021) {
            assert_eq!(f.detail, HELPER_DOWN_LOADER_UP_MESSAGE);
        } else {
            assert_eq!(f.detail, HELPER_DOWN_LOADER_DOWN_MESSAGE);
        }
        assert!(f.detail.contains("port 9021"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_job_waits_a_moment_only_for_a_console_that_was_ready_just_now() {
        let _gate = alone_with_the_gate();
        let d = crate::test_tmp::temp_path(format!("p5a-moment-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        // Its port refuses for now, then something answers there (no helper, so still an Err).
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let p = Pool::new(d.join("ava")).with_addr(format!("127.0.0.1:{port}"));
        let (wait, every) = (Duration::from_millis(600), Duration::from_millis(50));

        // Never ready before: the answer comes at once.
        let first = require_for_job_in(&p, "c", Duration::from_secs(600), every).unwrap_err();
        assert_eq!(first.reason, "helper_not_ava1");

        // Ready a moment ago: it is waited for, and the failure is the same when it stays away.
        p.note_ready("c");
        assert!(away_for_a_moment(&p, "c", &first));
        let t = std::time::Instant::now();
        let gone = require_for_job_in(&p, "c", wait, every).unwrap_err();
        assert!(t.elapsed() >= wait);
        assert_eq!(gone.detail, first.detail);

        // Its own no is never waited out.
        let no = |reason: &str, detail: &str| UploadFailure {
            reason: reason.into(),
            detail: detail.into(),
        };
        assert!(!away_for_a_moment(&p, "c", &no(NOT_PAIRED, "")));
        assert!(!away_for_a_moment(
            &p,
            "c",
            &no("helper_not_ava1", HELPER_TOO_OLD_MESSAGE)
        ));
        // Nor the no of a helper that answered: another version, another console.
        for reason in [
            HELPER_TOO_NEW,
            HELPER_ALIVE_UNREADABLE,
            "ava1_wrong_console",
        ] {
            assert!(!away_for_a_moment(&p, "c", &no(reason, "")), "{reason}");
        }
        // Nor a console in rest mode.
        p.note_verdict("c", "x", "y", Some(Power::Rest));
        assert!(!away_for_a_moment(&p, "c", &first));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// The wait's look at a console whose helper port is closed never goes on to the loader's
    /// port, and leaves nothing behind that the next check would answer from.
    #[test]
    fn the_wait_never_asks_the_loader() {
        use ps5upload_core::loader_gate;
        let d = crate::test_tmp::temp_path(format!("p5a-wait-loader-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        // A port nothing listens on: bound, read, and closed again.
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let p = Pool::new(d.join("ava")).with_addr(format!("127.0.0.1:{port}"));
        let name = "wait-no-loader.invalid";
        loader_gate::tests_forget_boot(name);
        let mut trace = SessionTrace::default();
        let f = require_with(&p, name, gen::CAP_DATA_PLANE, &mut trace, false).unwrap_err();
        assert_eq!(f.reason, HELPER_NOT_AVA1);
        assert_eq!(f.detail, HELPER_STARTING_MESSAGE);
        assert!(p.recent_refusal(name).is_none(), "nothing is remembered");
        // A check of the loader would have noted its port under the console's name: closed, so
        // that an open one seen next starts the quiet time of a console that boots.
        loader_gate::note_loader(name, true);
        assert!(loader_gate::quiet(name).is_none(), "the loader was asked");
        loader_gate::tests_forget_boot(name);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// #1006: while a helper is being sent to the console, and for the minute after, a closed
    /// helper port is not followed by a connection to the loader.
    #[test]
    fn the_loader_is_not_asked_while_a_helper_is_sent_or_starting() {
        use ps5upload_core::loader_gate;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        std::thread::spawn(move || {
            for s in l.incoming() {
                if s.is_ok() {
                    count.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        let seen = || {
            let s = loader_seen("gate-console.invalid", "localhost:1", port);
            // The stand-in counts on its own thread.
            std::thread::sleep(Duration::from_millis(100));
            s
        };
        assert_eq!(seen(), LoaderSeen::Up);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Recorded under the address the sessions go to.
        let mut send = loader_gate::begin_helper_send("localhost");
        assert_eq!(seen(), LoaderSeen::NotProbed);
        send.reached_console(true);
        drop(send);
        assert_eq!(seen(), LoaderSeen::NotProbed);
        assert_eq!(hits.load(Ordering::SeqCst), 1, "no second connection");
        loader_gate::tests_age_last_send("localhost", loader_gate::SETTLE);
        assert_eq!(seen(), LoaderSeen::Up);
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // Or under the name the caller used for the console.
        let send = loader_gate::begin_helper_send("gate-console.invalid");
        assert_eq!(seen(), LoaderSeen::NotProbed);
        // A send that never reached the console leaves nothing behind.
        drop(send);
        assert_eq!(seen(), LoaderSeen::Up);
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    /// The whole check: a closed helper port during a send says the helper is starting, with
    /// the reason the app keys on unchanged.
    #[test]
    fn a_closed_helper_port_during_a_send_reads_as_starting() {
        let d = crate::test_tmp::temp_path(format!("p5a-console-gate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let p = Pool::new(d.join("ava")).with_addr("127.0.0.1:1");
        let send = ps5upload_core::loader_gate::begin_helper_send("gate-starting.invalid");
        let f = require_in(&p, "gate-starting.invalid", gen::CAP_DATA_PLANE).unwrap_err();
        drop(send);
        assert_eq!(f.reason, HELPER_NOT_AVA1);
        assert_eq!(f.detail, HELPER_STARTING_MESSAGE);
        assert!(f.detail.contains("was not checked"));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A handshake that got any answer names a running helper, never "down": two app versions
    /// must not take each other's helper for a dead one and replace it (12.6.15).
    #[test]
    fn a_helper_that_answered_the_handshake_is_never_down() {
        let too_new = classify(&Ava1Error::Version {
            min: 2,
            max: 3,
            ours: 1,
        });
        assert_eq!(too_new.reason, HELPER_TOO_NEW);
        let too_old = classify(&Ava1Error::Version {
            min: 0,
            max: 0,
            ours: 1,
        });
        assert_eq!(too_old.reason, HELPER_NOT_AVA1);
        assert_eq!(too_old.detail, HELPER_TOO_OLD_MESSAGE);
        for e in [
            Ava1Error::BadTag,
            Ava1Error::Unexpected(0x42),
            Ava1Error::Noise("bad".into()),
            Ava1Error::WeakKey,
            Ava1Error::Refused {
                code: gen::ERR_UNSUPPORTED_VERSION,
                message: "no protocol version in common".into(),
            },
            Ava1Error::Refused {
                code: gen::ERR_BUSY,
                message: "all lanes are open".into(),
            },
        ] {
            let f = classify(&e);
            assert_eq!(f.reason, HELPER_ALIVE_UNREADABLE, "{e}");
            assert!(helper_answered(&f.reason));
        }
        // Silence and a closed port are not answers.
        assert_eq!(classify(&Ava1Error::Timeout).reason, "ava1_unreachable");
        assert!(!helper_answered("ava1_unreachable"));
        assert!(!helper_answered(HELPER_NOT_AVA1));
        assert!(helper_answered("not_paired"));
    }

    #[test]
    fn an_unpaired_console_is_not_paired() {
        assert_eq!(classify(&Ava1Error::NotPaired).reason, "not_paired");
        for code in [gen::ERR_NOT_PAIRED, gen::ERR_PAIRING_CLOSED] {
            let e = Ava1Error::Refused {
                code,
                message: String::new(),
            };
            assert_eq!(classify(&e).reason, "not_paired");
        }
    }

    #[test]
    fn a_missing_identity_is_unreachable_not_a_pairing_prompt() {
        let f = require_in(&Pool::unavailable(), "c", gen::CAP_DATA_PLANE).unwrap_err();
        assert_eq!(f.reason, "ava1_unreachable");
    }

    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// Every test here whose console refuses is the loader gate's `127.0.0.1` (and mostly `c`),
    /// and the gate is the process's own: one at a time, each from a console it has not seen.
    fn alone_with_the_gate() -> std::sync::MutexGuard<'static, ()> {
        static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let g = ONE.lock().unwrap_or_else(|e| e.into_inner());
        for host in ["c", "127.0.0.1"] {
            ps5upload_core::loader_gate::tests_forget_boot(host);
        }
        g
    }

    /// A pool whose every console refuses at once (port 1) and whose DDP answers `code`;
    /// the counter is how many times DDP was asked.
    fn refusing(tag: &str, code: Option<u16>) -> (Pool, Arc<AtomicUsize>, std::path::PathBuf) {
        let d = crate::test_tmp::temp_path(format!("p5a-rest-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let asked = Arc::new(AtomicUsize::new(0));
        let n = asked.clone();
        let p = Pool::new(d.join("ava"))
            .with_addr("127.0.0.1:1")
            .with_power_probe(move |_| {
                n.fetch_add(1, Ordering::SeqCst);
                code
            });
        (p, asked, d)
    }

    /// A listener that never accepts: the TCP connect completes from the backlog and the
    /// handshake is never answered, so the session attempt times out (`PROBE_TIMEOUT`).
    fn silent_listener() -> (std::net::TcpListener, String) {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let a = l.local_addr().unwrap().to_string();
        (l, a)
    }

    #[test]
    fn refused_everywhere_and_ddp_620_is_rest_mode() {
        let _gate = alone_with_the_gate();
        let (p, asked, d) = refusing("620", Some(620));
        // A loader on this machine's 9021 would make it the "send the helper" answer instead.
        if loader_listening("127.0.0.1:1", 9021) {
            return;
        }
        let f = require_in(&p, "c", gen::CAP_DATA_PLANE).unwrap_err();
        assert_eq!(f.reason, "console_rest_mode");
        assert_eq!(
            f.detail,
            "The PS5 is in rest mode. Wake it, and the helper can be sent again."
        );
        assert_eq!(p.recent_power("c"), Some(Power::Rest));
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn ddp_200_or_silence_keeps_the_old_refusal() {
        let _gate = alone_with_the_gate();
        if loader_listening("127.0.0.1:1", 9021) {
            return;
        }
        for (tag, code, power) in [("200", Some(200), Some(Power::Awake)), ("none", None, None)] {
            // An awake console with no loader is then left alone for a while (#1265): each
            // case starts from a console the engine has not seen.
            ps5upload_core::loader_gate::tests_forget_boot("c");
            ps5upload_core::loader_gate::tests_forget_boot("127.0.0.1");
            let (p, _, d) = refusing(tag, code);
            let f = require_in(&p, "c", gen::CAP_DATA_PLANE).unwrap_err();
            assert_eq!(f.reason, "helper_not_ava1", "{tag}");
            assert_eq!(f.detail, HELPER_DOWN_LOADER_DOWN_MESSAGE, "{tag}");
            assert_eq!(p.recent_power("c"), power, "{tag}");
            let _ = std::fs::remove_dir_all(&d);
        }
    }

    /// #1386: the 3-byte answer names the screen, whether the ports refused or stayed silent.
    #[test]
    fn the_power_loss_screen_is_said_and_not_taken_for_a_missing_loader() {
        let _gate = alone_with_the_gate();
        let (p, _, d) = refusing("loss", Some(CODE_POWER_LOSS_SCREEN));
        let (f, power) = silent(&p, "c", "no answer in time");
        assert_eq!(f.reason, "helper_not_ava1");
        assert_eq!(f.detail, POWER_LOSS_SCREEN_MESSAGE);
        assert_eq!(loader_word(&f.detail), Some("power_loss_screen"));
        assert_eq!(power, Some(Power::Awake));
        if !loader_listening("127.0.0.1:1", 9021) {
            let f = require_in(&p, "c-loss", gen::CAP_DATA_PLANE).unwrap_err();
            assert_eq!(f.detail, POWER_LOSS_SCREEN_MESSAGE);
            // The next checks go on asking: it is over as soon as someone continues there.
            assert!(ps5upload_core::loader_gate::quiet("c-loss").is_none());
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_timeout_with_no_ddp_reply_is_unreachable_in_plain_words() {
        let (_l, addr) = silent_listener();
        let d = crate::test_tmp::temp_path(format!("p5a-rest-timeout-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let p = Pool::new(d.join("ava"))
            .with_addr(addr)
            .with_power_probe(|_| None);
        let f = require_in(&p, "c", gen::CAP_DATA_PLANE).unwrap_err();
        assert_eq!(f.reason, "ava1_unreachable");
        assert_eq!(
            f.detail,
            "The PS5 isn't answering: it's off, on another network, or in rest mode with its network features off."
        );
        assert_eq!(p.recent_power("c"), Some(Power::Unreachable));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn no_tcp_answer_is_explained_by_ddp() {
        let (p, _, d) = refusing("silent", Some(620));
        assert_eq!(
            silent(&p, "c", "x").0.reason,
            "console_rest_mode",
            "a 620 is rest mode"
        );
        let (p, _, d2) = refusing("silent200", Some(200));
        let (f, power) = silent(&p, "c", "the console did not answer in time");
        assert_eq!(f.reason, "ava1_unreachable");
        assert_eq!(f.detail, "the console did not answer in time", "old text");
        assert_eq!(power, Some(Power::Awake));
        assert!(no_tcp_answer(&Ava1Error::Timeout));
        assert!(no_tcp_answer(&Ava1Error::Io(std::io::Error::from(
            std::io::ErrorKind::TimedOut
        ))));
        assert!(!no_tcp_answer(&Ava1Error::Io(std::io::Error::from(
            std::io::ErrorKind::ConnectionRefused
        ))));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&d2);
    }

    #[test]
    fn a_rest_verdict_is_remembered_past_the_client_poll() {
        let _gate = alone_with_the_gate();
        if loader_listening("127.0.0.1:1", 9021) {
            return;
        }
        assert_eq!(crate::pool::PROBED_REFUSAL_TTL, Duration::from_secs(12));
        assert!(crate::pool::PROBED_REFUSAL_TTL > Duration::from_secs(10));
        // The plain refusal TTL is zero here: only the probed TTL can hold the answer.
        let (p, asked, d) = refusing("cache", Some(620));
        let p = p.with_refusal_ttl(Duration::ZERO);
        for _ in 0..10 {
            let f = require_in(&p, "c", gen::CAP_DATA_PLANE).unwrap_err();
            assert_eq!(f.reason, "console_rest_mode");
        }
        assert_eq!(p.attempts(), 1, "ten calls, one dial");
        assert_eq!(asked.load(Ordering::SeqCst), 1, "ten calls, one DDP probe");
        // Once the probed TTL is over, the console is asked again.
        let p = p.with_probed_refusal_ttl(Duration::ZERO);
        require_in(&p, "c", gen::CAP_DATA_PLANE).unwrap_err();
        assert_eq!(p.attempts(), 2);
        assert_eq!(asked.load(Ordering::SeqCst), 2);
        // A refusal DDP did not explain keeps the plain TTL.
        let (q, _, d2) = refusing("cache-none", None);
        let q = q.with_refusal_ttl(Duration::ZERO);
        require_in(&q, "c", gen::CAP_DATA_PLANE).unwrap_err();
        require_in(&q, "c", gen::CAP_DATA_PLANE).unwrap_err();
        assert_eq!(q.attempts(), 2, "an unexplained refusal is not held longer");
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&d2);
    }
}
