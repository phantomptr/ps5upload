//! Restart the PS5's home screen (13.0.7).
//!
//! For a home screen that is frozen or drawn wrong while the helper still answers. The helper's
//! `home.restart` (`payload/src/home_restart.c`) asks the home screen's process to quit, ends it
//! only when it is still the very same process a moment later, and the system starts it again.
//! The engine only forwards the call and reads the answer; every safety rule is the helper's.
//!
//! The answer's keys are the ones `home_restart_json` / `home_restart_refusal_json` write. A
//! reply that does not carry them is an error here, never a silent default: a wrong key would
//! otherwise read as "nothing happened" (the payload and the engine agree on keys by hand).
//!
//! Not yet run on a console.

use std::time::Duration;

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::mgmt::{self, m, MgmtError};

/// The helper waits up to 3 s for its own Sony calls to end, then the sequence takes up to
/// about 12 s (1.5 s for the process to quit, 2 s after it is ended, 8 s watching for the new
/// one). The call is never sent twice (`home.restart` is not a read).
pub const CALL_TIMEOUT: Duration = Duration::from_secs(45);

/// What the home screen's process did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// It quit when asked.
    Quit,
    /// It did not quit in time, was still the same process, and was ended.
    Forced,
    /// It is still running (ending it was sent or refused: `kill_sent`).
    StillThere,
    /// Whether it was still the same process could not be read, so it was not ended.
    Unknown,
}

/// The helper's answer to a restart that sent a signal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HomeRestart {
    pub ok: bool,
    pub outcome: Outcome,
    /// The pid of the home screen that was asked to quit.
    pub old_pid: i32,
    /// `outcome` is [`Outcome::Forced`].
    pub forced: bool,
    /// The second signal was sent.
    pub kill_sent: bool,
    /// From the request to quit until the process was gone (when it went).
    pub gone_after_ms: u32,
    /// The home screen seen afterwards; 0 when none appeared while the helper watched.
    pub new_pid: i32,
    /// From the old one leaving until the new one was seen.
    pub new_after_ms: u32,
}

/// A restart the helper refused: nothing was signalled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    /// The helper's token: `restart_running`, `restart_too_soon`, `install_running`,
    /// `launch_running`, `console_busy`, `shell_call_running`, `home_screen_not_found`,
    /// `home_screen_ambiguous`, `home_screen_changed`, `process_table_unreadable`,
    /// `signal_failed`.
    pub reason: String,
    /// `restart_too_soon`: seconds until the next one is allowed.
    pub wait_s: u32,
    /// `home_screen_ambiguous`: how many processes carry the name.
    pub matches: u32,
    /// `signal_failed`: the system's error number.
    pub errno: i32,
}

#[derive(Debug)]
pub enum HomeRestartError {
    /// The helper is older than this feature.
    Unsupported,
    Refused(Refusal),
    /// The console could not be asked, or its answer could not be read.
    Failed(anyhow::Error),
}

impl std::fmt::Display for HomeRestartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unsupported => write!(
                f,
                "home_restart_unsupported: the PS5 helper is an older version; send the helper again"
            ),
            Self::Refused(r) => write!(f, "{}: the PS5 helper refused to restart the home screen", r.reason),
            Self::Failed(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for HomeRestartError {}

#[derive(Deserialize)]
struct RefusalBody {
    ok: bool,
    err: String,
    #[serde(default)]
    wait_s: u32,
    #[serde(default)]
    matches: u32,
    #[serde(default)]
    errno: i32,
}

/// The refusal a kept failure body (`{"ok":false,"err":"<token>",...}`) names.
fn refusal_of(cause: &str) -> Option<Refusal> {
    let b: RefusalBody = serde_json::from_str(cause.trim()).ok()?;
    let token_ok = !b.err.is_empty()
        && b.err
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_');
    (!b.ok && token_ok).then_some(Refusal {
        reason: b.err,
        wait_s: b.wait_s,
        matches: b.matches,
        errno: b.errno,
    })
}

fn classify(e: anyhow::Error) -> HomeRestartError {
    if crate::console_files::is_unsupported(&e) {
        return HomeRestartError::Unsupported;
    }
    if let Some(r) = e
        .downcast_ref::<MgmtError>()
        .and_then(|m| refusal_of(&m.cause))
    {
        return HomeRestartError::Refused(r);
    }
    HomeRestartError::Failed(e)
}

/// Reads the helper's answer. A body that says `ok:false` is a refusal even when it arrives as an
/// answer; one without the keys of a run is an error.
fn parse(body: &[u8]) -> Result<HomeRestart, HomeRestartError> {
    let text = String::from_utf8_lossy(body);
    if let Some(r) = refusal_of(&text) {
        return Err(HomeRestartError::Refused(r));
    }
    let r: HomeRestart = serde_json::from_slice(body).map_err(|e| {
        HomeRestartError::Failed(anyhow::anyhow!(
            "home_restart_bad_reply: the PS5 helper's answer could not be read ({e})"
        ))
    })?;
    if !r.ok {
        return Err(HomeRestartError::Failed(anyhow::anyhow!(
            "home_restart_bad_reply: the PS5 helper's answer says neither what happened nor why not"
        )));
    }
    Ok(r)
}

/// Restarts the home screen of the console at `addr`. Blocks for up to [`CALL_TIMEOUT`].
pub fn restart(addr: &str) -> Result<HomeRestart, HomeRestartError> {
    let r = mgmt::call_with(
        addr,
        m::HOME_RESTART,
        m::HOME_RESTART.label,
        b"{}",
        Some(CALL_TIMEOUT),
    );
    match &r {
        Ok(b) => crate::clog!(
            Info,
            "helper",
            "home.restart {addr}: {}",
            String::from_utf8_lossy(b)
        ),
        Err(e) => crate::clog!(Info, "helper", "home.restart {addr}: failed: {e:#}"),
    }
    parse(&r.map_err(classify)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_method_number_is_the_schema_one() {
        assert_eq!(m::HOME_RESTART.id, 207);
        assert_eq!(m::HOME_RESTART.label, "HOME_RESTART");
    }

    /// The exact bytes `payload/tests/home_restart_selftest.c` pins for the helper's replies:
    /// the two sides agree on keys only through these strings.
    #[test]
    fn the_helpers_own_replies_parse() {
        let forced = br#"{"ok":true,"outcome":"forced","old_pid":77,"forced":true,"kill_sent":true,"gone_after_ms":1600,"new_pid":300,"new_after_ms":1000}"#;
        let r = parse(forced).unwrap();
        assert_eq!(r.outcome, Outcome::Forced);
        assert_eq!((r.old_pid, r.new_pid), (77, 300));
        assert!(r.forced && r.kill_sent);
        assert_eq!((r.gone_after_ms, r.new_after_ms), (1600, 1000));

        let ambiguous = r#"{"ok":false,"err":"home_screen_ambiguous","matches":2,"errno":0}"#;
        let soon = r#"{"ok":false,"err":"restart_too_soon","wait_s":13}"#;
        assert_eq!(
            refusal_of(ambiguous),
            Some(Refusal {
                reason: "home_screen_ambiguous".into(),
                wait_s: 0,
                matches: 2,
                errno: 0
            })
        );
        assert_eq!(refusal_of(soon).unwrap().wait_s, 13);
        // A refusal that arrives as an answer is still a refusal.
        assert!(matches!(
            parse(soon.as_bytes()),
            Err(HomeRestartError::Refused(r)) if r.reason == "restart_too_soon"
        ));
    }

    #[test]
    fn every_outcome_the_helper_writes_is_known() {
        for (word, want) in [
            ("quit", Outcome::Quit),
            ("forced", Outcome::Forced),
            ("still_there", Outcome::StillThere),
            ("unknown", Outcome::Unknown),
        ] {
            let body = format!(
                r#"{{"ok":true,"outcome":"{word}","old_pid":5,"forced":false,"kill_sent":false,"gone_after_ms":0,"new_pid":0,"new_after_ms":0}}"#
            );
            assert_eq!(parse(body.as_bytes()).unwrap().outcome, want);
        }
    }

    /// A reply with other keys is an error, not a restart that "did nothing".
    #[test]
    fn a_reply_with_other_keys_is_refused_not_defaulted() {
        for body in [
            r#"{"ok":true}"#,
            r#"{"ok":true,"result":"quit","pid":77}"#,
            r#"{"ok":true,"outcome":"restarted","old_pid":5,"forced":false,"kill_sent":false,"gone_after_ms":0,"new_pid":0,"new_after_ms":0}"#,
            r#"{"ok":false}"#,
            "",
            "not json",
        ] {
            assert!(
                matches!(parse(body.as_bytes()), Err(HomeRestartError::Failed(_))),
                "{body}"
            );
        }
    }

    #[test]
    fn errors_are_told_apart() {
        let old: anyhow::Error = MgmtError {
            label: "HOME_RESTART".into(),
            status: crate::console_files::ERR_UNKNOWN_METHOD,
            cause: "unknown method".into(),
        }
        .into();
        assert!(matches!(classify(old), HomeRestartError::Unsupported));

        let refused: anyhow::Error = MgmtError {
            label: "HOME_RESTART".into(),
            status: 9,
            cause: r#"{"ok":false,"err":"install_running","wait_s":0}"#.into(),
        }
        .into();
        assert!(matches!(
            classify(refused),
            HomeRestartError::Refused(r) if r.reason == "install_running"
        ));

        let gone = anyhow::anyhow!("connection reset");
        assert!(matches!(classify(gone), HomeRestartError::Failed(_)));
        // A cause that only looks like JSON is not a refusal.
        let odd: anyhow::Error = MgmtError {
            label: "HOME_RESTART".into(),
            status: 1,
            cause: r#"{"ok":false,"err":"Not A Token"}"#.into(),
        }
        .into();
        assert!(matches!(classify(odd), HomeRestartError::Failed(_)));
    }
}
