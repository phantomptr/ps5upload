//! PS5Upload Play's Host with no helper on the PS5 (#1168): the engine starts the helper itself,
//! once, through the same gate as every other helper send (helper_send.rs), then hosting goes on.
//!
//! Sending a helper while one runs has powered consoles off, so this sends only when the console
//! itself proved there is none, the way the status check says it ([`seen_of`]): the helper's port
//! refused the connection outright **and** the payload loader took one (the engine's
//! `HELPER_DOWN_LOADER_UP` verdict), or the helper's port and the loader's both refused it but
//! Payload Manager answers on :8084 (the send's own fallback when the loader does not answer, the
//! way the Connection screen's Send helper and `POST /api/pkg/payload-restore` reach it). Anything
//! else (an answer of any kind, a slow or silent
//! console, rest mode, a helper just sent and still starting, a pairing question, no status at
//! all) leaves hosting exactly as it was before this existed: no send.
//!
//! The send itself is an unattended one (`mode: "auto"`), so the gate's strict rules all hold: one
//! send per console at a time (the loader lock), none within the cooldown of the last one, never
//! into an install or over this engine's running jobs, never over a helper that answers the status
//! call right before it, the hourly limit and the stop after restarts, the silence watch, the
//! console's identity, and the helper must be this engine's own version. One try per Host press:
//! a refusal or a failure ends the start with a plain error, nothing is tried again.

use std::time::{Duration, Instant};

use serde_json::Value;

use crate::helper_send::{GateError, SendOpts};

/// How long the new helper is waited for once it was sent: the loader unpacks it, it arms its
/// listeners and the kernel patches (the desktop app waits as long, NEW_HELPER_WAIT_MS).
const READY_WAIT: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 120 });
/// Between two looks at the new helper.
const READY_POLL: Duration = Duration::from_millis(if cfg!(test) { 50 } else { 2000 });

/// What the console said about its helper.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Seen {
    /// It answered the status call.
    Up,
    /// Nothing on the helper's port (the connection refused) and the loader took a connection.
    DownLoaderUp,
    /// Nothing on the helper's port nor on the loader's, but Payload Manager answers (:8084).
    DownPmUp,
    /// Nothing on the helper's port nor on the loader's, nor Payload Manager.
    DownLoaderDown,
    /// Anything else: slow, silent, asleep, starting, wants pairing, answered oddly, not asked.
    Unknown,
}

/// What a Host press does about the helper.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Plan {
    /// Host as before (the helper is up, or it is not known to be absent).
    AsBefore,
    /// Start the helper first.
    Send,
    /// Say so and start nothing (the app's error code).
    Fail(&'static str),
}

/// The status call's result read the way the gate's own callers read it.
pub(crate) fn seen_of(r: &Result<Value, anyhow::Error>) -> Seen {
    use ps5upload_ava1::console::{
        HELPER_DOWN_LOADER_DOWN_MESSAGE, HELPER_DOWN_LOADER_UP_MESSAGE, HELPER_NOT_AVA1,
        POWER_LOSS_SCREEN_MESSAGE,
    };
    let e = match r {
        Ok(_) => return Seen::Up,
        Err(e) => e,
    };
    let Some(m) = e.downcast_ref::<ps5upload_core::mgmt::MgmtError>() else {
        return Seen::Unknown;
    };
    if m.status != 0 {
        return Seen::Unknown;
    }
    let Some(detail) = m
        .cause
        .strip_prefix(HELPER_NOT_AVA1)
        .and_then(|rest| rest.strip_prefix(": "))
    else {
        return Seen::Unknown;
    };
    if detail == HELPER_DOWN_LOADER_UP_MESSAGE {
        Seen::DownLoaderUp
    } else if detail == HELPER_DOWN_LOADER_DOWN_MESSAGE || detail == POWER_LOSS_SCREEN_MESSAGE {
        Seen::DownLoaderDown
    } else {
        Seen::Unknown
    }
}

/// The decision. `sent_ago`: since this engine last sent a helper to the console; `can_send`: the
/// engine knows its install state (always, outside tests and tools).
pub(crate) fn plan(seen: Seen, sent_ago: Option<Duration>, can_send: bool) -> Plan {
    match seen {
        Seen::Up | Seen::Unknown => Plan::AsBefore,
        Seen::DownLoaderDown => Plan::Fail("helper_no_loader"),
        Seen::DownLoaderUp | Seen::DownPmUp if !can_send => Plan::AsBefore,
        // The gate sends through the loader, and through Payload Manager when the loader does not
        // answer (payload_lifecycle::send_payload_image_with): the same rules either way.
        Seen::DownLoaderUp | Seen::DownPmUp => {
            if crate::helper_send::cooldown_refusal(sent_ago, crate::helper_send::Mode::Auto, false)
                .is_some()
            {
                Plan::Fail("helper_refused")
            } else {
                Plan::Send
            }
        }
    }
}

/// #1168: with nothing on the helper's port nor the loader's, Payload Manager can still take the
/// helper (the send falls back to it). `pm_answers` asks it (`GET /version` on :8084), only then.
pub(crate) fn with_payload_manager(seen: Seen, pm_answers: impl FnOnce() -> bool) -> Seen {
    if seen == Seen::DownLoaderDown && pm_answers() {
        Seen::DownPmUp
    } else {
        seen
    }
}

/// One status call to the console's helper, with the records a status check keeps for the gate
/// (whether a sent helper came up, or the console went silent after it). Blocking.
fn status_now(console: &str) -> Result<Value, anyhow::Error> {
    let r = ps5upload_core::mgmt::call_with(
        console,
        ps5upload_core::mgmt::m::NODE_STATUS,
        ps5upload_core::mgmt::m::NODE_STATUS.label,
        b"",
        Some(ps5upload_ava1::mgmt::STATUS_TIMEOUT),
    )
    .and_then(|b| Ok(serde_json::from_slice::<Value>(&b)?));
    match &r {
        Ok(status) => {
            crate::helper_send::after_status_ok(console, status);
            crate::helper_silence::after_status_ok(console, status);
        }
        Err(_) => {
            let power = ps5upload_ava1::console::recent_power(console);
            crate::helper_send::after_status_failed(console, power);
            crate::helper_silence::after_status_failed(console, power);
        }
    }
    r
}

/// What a Host press on `console` does about the helper: looks once. Blocking.
pub(crate) fn plan_for(console: &str) -> Plan {
    #[cfg(test)]
    if let Some(seen) = test_seam::seen(console) {
        return plan(
            seen,
            crate::helper_send::sent_ago(console),
            test_seam::can_send(),
        );
    }
    let seen = with_payload_manager(seen_of(&status_now(console)), || {
        ps5upload_core::payload_manager::version(console).is_ok()
    });
    let p = plan(
        seen,
        crate::helper_send::sent_ago(console),
        crate::helper_send::installs().is_some(),
    );
    crate::log_at!(
        Info,
        "together",
        "play app: hosting on {console}: the helper is {seen:?}: {p:?}"
    );
    p
}

/// Why a start of the helper ended without one: the app's code (`helper_refused`,
/// `helper_failed`, `helper_timeout`, `old_helper`) and, for the log, the gate's own word.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NotStarted {
    pub code: &'static str,
    pub why: String,
}

impl NotStarted {
    fn new(code: &'static str, why: impl Into<String>) -> Self {
        NotStarted {
            code,
            why: why.into(),
        }
    }
}

/// Sends the helper once, through the gate, and waits until it serves Play Together. Blocking.
pub(crate) fn start(console: &str) -> Result<(), NotStarted> {
    let opts = SendOpts {
        mode: Some("auto".into()),
        pressed: true,
        ..Default::default()
    };
    // Nobody can be playing through a helper that is not there, but the guard every helper send
    // keeps is kept here too.
    if !crate::together_guard::friends(Some(console)).is_empty() {
        return Err(NotStarted::new("helper_refused", "friends_playing"));
    }
    let sent = send(console, &opts);
    match sent {
        Ok(()) => {}
        Err(GateError::Refused(r)) => {
            crate::log_at!(
                Info,
                "together",
                "play app: hosting on {console}: the helper was not sent: {} ({})",
                r.code,
                r.message
            );
            return Err(NotStarted::new("helper_refused", r.code));
        }
        Err(GateError::Failed(e)) => {
            crate::log_at!(
                Warn,
                "together",
                "play app: hosting on {console}: sending the helper failed: {e}"
            );
            return Err(NotStarted::new("helper_failed", e));
        }
    }
    crate::log_at!(
        Info,
        "together",
        "play app: hosting on {console}: helper sent, waiting for it"
    );
    let until = Instant::now() + READY_WAIT;
    loop {
        std::thread::sleep(READY_POLL);
        match ready(console) {
            Some(Ok(())) => {
                crate::log_at!(
                    Info,
                    "together",
                    "play app: hosting on {console}: the helper is up"
                );
                return Ok(());
            }
            Some(Err(e)) => return Err(e),
            None if Instant::now() >= until => {
                crate::log_at!(
                    Warn,
                    "together",
                    "play app: hosting on {console}: the helper did not come up in {} s",
                    READY_WAIT.as_secs()
                );
                return Err(NotStarted::new("helper_timeout", "no answer"));
            }
            None => {}
        }
    }
}

/// The send through the gate (a stand-in in tests: nothing reaches a console there).
fn send(console: &str, opts: &SendOpts) -> Result<(), GateError> {
    #[cfg(test)]
    if let Some(r) = test_seam::send(console) {
        return r;
    }
    let Some(installs) = crate::helper_send::installs() else {
        return Err(GateError::Failed("the engine is still starting".into()));
    };
    // Through Tailscale the loader's port is not on the console's allow-list.
    if let Some(m) = crate::browser_payload::away_refusal(console) {
        return Err(GateError::Failed(m));
    }
    crate::helper_send::send_bundled_helper(&installs, console, opts).map(|_| ())
}

/// Whether the new helper serves Play Together now: Some(Ok) yes, Some(Err) it answers but cannot
/// (`old_helper`), None not yet.
fn ready(console: &str) -> Option<Result<(), NotStarted>> {
    #[cfg(not(test))]
    if status_now(console).is_err() {
        return None;
    }
    // Tests: only a stand-in helper port answers (nothing reaches a console).
    #[cfg(test)]
    if !test_seam::has_port(console) {
        return None;
    }
    match crate::join::helper_has_vpad(console) {
        Ok(true) => Some(Ok(())),
        Ok(false) => Some(Err(NotStarted::new("old_helper", "no guest controllers"))),
        Err(_) => None,
    }
}

/// Tests: what the console says and what a send does, per console.
#[cfg(test)]
pub(crate) mod test_seam {
    use super::*;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    type SendFn = Arc<dyn Fn(&str) -> Result<(), GateError> + Send + Sync>;

    #[derive(Default)]
    struct Script {
        seen: HashMap<String, Seen>,
        send: HashMap<String, SendFn>,
        sends: HashMap<String, u32>,
    }

    static S: Mutex<Option<Script>> = Mutex::new(None);

    fn with<T>(f: impl FnOnce(&mut Script) -> T) -> T {
        let mut g = S.lock().unwrap_or_else(|e| e.into_inner());
        f(g.get_or_insert_with(Script::default))
    }

    /// `console`'s helper reads as `seen`, and a send there runs `send`.
    pub(crate) fn script(
        console: &str,
        seen: Seen,
        send: impl Fn(&str) -> Result<(), GateError> + Send + Sync + 'static,
    ) {
        with(|s| {
            s.seen.insert(console.to_string(), seen);
            s.send.insert(console.to_string(), Arc::new(send));
            s.sends.remove(console);
        });
    }

    pub(crate) fn clear(console: &str) {
        with(|s| {
            s.seen.remove(console);
            s.send.remove(console);
            s.sends.remove(console);
        });
    }

    /// How many sends went to `console` since it was scripted.
    pub(crate) fn sends(console: &str) -> u32 {
        with(|s| s.sends.get(console).copied().unwrap_or(0))
    }

    pub(super) fn seen(console: &str) -> Option<Seen> {
        with(|s| s.seen.get(console).copied())
    }

    pub(super) fn has_port(console: &str) -> bool {
        crate::join::link::TEST_PORTS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|m| m.contains_key(&crate::vinput_api::host_key(console)))
    }

    pub(super) fn can_send() -> bool {
        true
    }

    pub(super) fn send(console: &str) -> Option<Result<(), GateError>> {
        let f = with(|s| {
            let f = s.send.get(console).cloned();
            if f.is_some() {
                *s.sends.entry(console.to_string()).or_default() += 1;
            }
            f
        })?;
        Some(f(console))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ps5upload_ava1::console::{
        HELPER_DOWN_LOADER_DOWN_MESSAGE, HELPER_DOWN_LOADER_UP_MESSAGE, HELPER_NOT_AVA1_MESSAGE,
        HELPER_STARTING_MESSAGE, HELPER_TOO_OLD_MESSAGE,
    };
    use ps5upload_core::mgmt::{console_unusable, helper_not_ava1_because};
    use serde_json::json;

    fn down(detail: &str) -> Result<Value, anyhow::Error> {
        Err(helper_not_ava1_because("NODE_STATUS", detail))
    }

    #[test]
    fn only_a_refused_helper_port_with_the_loader_up_reads_as_absent() {
        assert_eq!(seen_of(&Ok(json!({"version": "13.1.20"}))), Seen::Up);
        assert_eq!(
            seen_of(&down(HELPER_DOWN_LOADER_UP_MESSAGE)),
            Seen::DownLoaderUp
        );
        assert_eq!(
            seen_of(&down(HELPER_DOWN_LOADER_DOWN_MESSAGE)),
            Seen::DownLoaderDown
        );
        // A helper being sent or still starting (the loader was not asked), a helper too old (it
        // answered), or no transport at all: not proof of anything.
        for d in [
            HELPER_STARTING_MESSAGE,
            HELPER_TOO_OLD_MESSAGE,
            HELPER_NOT_AVA1_MESSAGE,
        ] {
            assert_eq!(seen_of(&down(d)), Seen::Unknown, "{d}");
        }
        // Slow, silent, asleep, answered in a way this app cannot use, wants pairing.
        for token in [
            ps5upload_ava1::mgmt::STATUS_SLOW,
            "ava1_unreachable",
            "console_rest_mode",
            "helper_alive_unreadable",
            "helper_too_new",
            "ava1_wrong_console",
        ] {
            let e = console_unusable("NODE_STATUS", token, HELPER_DOWN_LOADER_UP_MESSAGE);
            assert_eq!(seen_of(&Err(e)), Seen::Unknown, "{token}");
        }
        let pairing = ps5upload_core::mgmt::MgmtError {
            label: "NODE_STATUS".into(),
            status: 7,
            cause: format!("helper_not_ava1: {HELPER_DOWN_LOADER_UP_MESSAGE}"),
        };
        assert_eq!(seen_of(&Err(pairing.into())), Seen::Unknown);
        // A plain timeout, or text that only looks like the verdict.
        assert_eq!(
            seen_of(&Err(anyhow::anyhow!("NODE_STATUS timed out"))),
            Seen::Unknown
        );
        assert_eq!(
            seen_of(&Err(anyhow::anyhow!(
                "payload rejected NODE_STATUS: helper_not_ava1: {HELPER_DOWN_LOADER_UP_MESSAGE}"
            ))),
            Seen::Unknown
        );
    }

    #[test]
    fn a_helper_is_sent_only_when_proven_absent_and_not_sent_lately() {
        // Present or not known: hosting as before, nothing sent.
        assert_eq!(plan(Seen::Up, None, true), Plan::AsBefore);
        assert_eq!(plan(Seen::Unknown, None, true), Plan::AsBefore);
        // Absent, nothing sent lately: send.
        assert_eq!(plan(Seen::DownLoaderUp, None, true), Plan::Send);
        assert_eq!(
            plan(
                Seen::DownLoaderUp,
                Some(crate::helper_send::RESEND_COOLDOWN),
                true
            ),
            Plan::Send
        );
        // Absent but one was sent moments ago: the cooldown holds.
        assert_eq!(
            plan(Seen::DownLoaderUp, Some(Duration::from_secs(10)), true),
            Plan::Fail("helper_refused")
        );
        // Absent with no loader and no Payload Manager to take it: said, nothing sent.
        assert_eq!(
            plan(Seen::DownLoaderDown, None, true),
            Plan::Fail("helper_no_loader")
        );
        // #1168: absent, no loader, but Payload Manager answers: sent the same guarded way.
        assert_eq!(plan(Seen::DownPmUp, None, true), Plan::Send);
        assert_eq!(
            plan(Seen::DownPmUp, Some(Duration::from_secs(10)), true),
            Plan::Fail("helper_refused")
        );
        assert_eq!(
            plan(
                Seen::DownPmUp,
                Some(crate::helper_send::RESEND_COOLDOWN),
                true
            ),
            Plan::Send
        );
        // The engine does not know its installs: as before.
        assert_eq!(plan(Seen::DownLoaderUp, None, false), Plan::AsBefore);
        assert_eq!(plan(Seen::DownPmUp, None, false), Plan::AsBefore);
    }

    #[test]
    fn payload_manager_is_asked_only_when_neither_helper_nor_loader_answers() {
        // Neither answers: Payload Manager decides.
        assert_eq!(
            with_payload_manager(Seen::DownLoaderDown, || true),
            Seen::DownPmUp
        );
        assert_eq!(
            with_payload_manager(Seen::DownLoaderDown, || false),
            Seen::DownLoaderDown
        );
        // Anything else is kept, and Payload Manager is never asked.
        for seen in [Seen::Up, Seen::Unknown, Seen::DownLoaderUp] {
            assert_eq!(
                with_payload_manager(seen, || panic!("not asked for {seen:?}")),
                seen
            );
        }
    }

    #[test]
    fn a_refused_or_failed_send_ends_the_start_once() {
        let c = "10.9.9.1";
        test_seam::script(c, Seen::DownLoaderUp, |_| {
            Err(GateError::Refused(crate::helper_send::Refusal {
                code: "loader_busy",
                message: "busy".into(),
                retry_after_ms: None,
                forceable: false,
            }))
        });
        assert_eq!(
            start(c),
            Err(NotStarted::new("helper_refused", "loader_busy"))
        );
        assert_eq!(test_seam::sends(c), 1);
        test_seam::script(c, Seen::DownLoaderUp, |_| {
            Err(GateError::Failed("loader closed".into()))
        });
        assert_eq!(
            start(c),
            Err(NotStarted::new("helper_failed", "loader closed"))
        );
        assert_eq!(test_seam::sends(c), 1, "one try, never again");
        // Sent, but nothing ever serves Play Together: a timeout, still one send.
        test_seam::script(c, Seen::DownLoaderUp, |_| Ok(()));
        assert_eq!(start(c).unwrap_err().code, "helper_timeout");
        assert_eq!(test_seam::sends(c), 1);
        test_seam::clear(c);
    }
}
