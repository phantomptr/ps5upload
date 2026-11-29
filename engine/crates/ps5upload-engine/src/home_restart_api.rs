//! Restart the PS5's home screen (13.0.7): `POST /api/ps5/home/restart` `{addr}`.
//!
//! For a home screen that is frozen or drawn wrong while the helper still answers. The helper
//! asks the home screen to quit, ends it only when it is still the same process about 1.5 s
//! later, and the system starts it again (`payload/src/home_restart.c`,
//! `ps5upload_core::home_restart`). A running game may be interrupted. Not yet checked on every
//! PS5 system version. The call takes up to about 15 s.
//!
//! * 200 `{ok, outcome, old_pid, forced, kill_sent, gone_after_ms, new_pid, new_after_ms}`:
//!   `outcome` is `quit` (it quit when asked), `forced` (it had to be ended), `still_there` (it
//!   is still running) or `unknown` (it could not be checked, so it was not ended). `new_pid` is
//!   the home screen seen afterwards, 0 when none appeared within 8 s.
//! * 400 no `addr`: the request must name its console, never the default one.
//! * 409 `{error, reason, wait_s?, matches?}`: refused, nothing was done. `reason` is
//!   `restart_too_soon` (wait `wait_s` seconds; 30 s between two), `restart_running`,
//!   `install_running` (this engine or the console page installs a package), `launch_running`
//!   (a game is being started, added or removed), `console_busy`, `shell_call_running`,
//!   `home_screen_not_found`, `home_screen_ambiguous` (`matches` processes carry the name), or
//!   `home_screen_changed`. While friends play through Play Together: 409 `friends_playing`
//!   unless confirmed (together_guard.rs).
//! * 501 `reason: "unsupported"`: the helper on the PS5 is older than this; send the helper again.
//! * 502 `reason`: `process_table_unreadable`, `signal_failed` (`errno`), or the console could
//!   not be asked.

use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::home_restart::{self as hr, HomeRestartError};
use serde::Deserialize;
use serde_json::json;

use crate::together_guard;

#[derive(Deserialize)]
pub(crate) struct HomeRestartReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Go ahead even though friends are playing through Play Together (together_guard.rs).
    #[serde(default, deserialize_with = "together_guard::de_confirm")]
    confirm_friends: bool,
}

/// What the person is told when the helper is older than this feature.
pub(crate) const UNSUPPORTED_MESSAGE: &str =
    "The helper on the PS5 is an older version that cannot restart the home screen. Send the helper again, then try once more.";

fn status_for(reason: &str) -> StatusCode {
    match reason {
        "restart_too_soon"
        | "restart_running"
        | "install_running"
        | "launch_running"
        | "console_busy"
        | "shell_call_running"
        | "home_screen_not_found"
        | "home_screen_ambiguous"
        | "home_screen_changed" => StatusCode::CONFLICT,
        "unsupported" => StatusCode::NOT_IMPLEMENTED,
        _ => StatusCode::BAD_GATEWAY,
    }
}

fn error_response(e: HomeRestartError) -> Response {
    match e {
        HomeRestartError::Unsupported => (
            StatusCode::NOT_IMPLEMENTED,
            Json(json!({ "error": UNSUPPORTED_MESSAGE, "reason": "unsupported" })),
        )
            .into_response(),
        HomeRestartError::Refused(r) => {
            let mut body = json!({
                "error": format!("{}: the PS5 helper did not restart the home screen", r.reason),
                "reason": r.reason,
            });
            if r.wait_s > 0 {
                body["wait_s"] = r.wait_s.into();
            }
            if r.matches > 0 {
                body["matches"] = r.matches.into();
            }
            if r.errno != 0 {
                body["errno"] = r.errno.into();
            }
            (status_for(&r.reason), Json(body)).into_response()
        }
        HomeRestartError::Failed(e) => {
            let reason = ps5upload_core::mgmt::error_token(&e).unwrap_or_else(|| "failed".into());
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("{e:#}"), "reason": reason })),
            )
                .into_response()
        }
    }
}

/// POST /api/ps5/home/restart. Body: `{ addr }`. Restarts the PS5's home screen, for one that is
/// frozen or drawn wrong while the helper still answers. New in 13.0.7 and not yet checked on
/// every PS5 system version; a running game may be interrupted. The helper asks the home screen
/// to quit, ends it only when it is still the same process about 1.5 s later, and the system
/// starts it again; the call takes up to about 15 s. 200 `{ok, outcome, old_pid, forced,
/// kill_sent, gone_after_ms, new_pid, new_after_ms}` with `outcome` `quit`, `forced`,
/// `still_there` or `unknown` (`new_pid` 0: no new home screen seen within 8 s). 409
/// `{error, reason, wait_s?, matches?}` when refused with nothing done: `restart_too_soon`
/// (30 s between two), `restart_running`, `install_running`, `launch_running`, `console_busy`,
/// `shell_call_running`, `home_screen_not_found`, `home_screen_ambiguous`,
/// `home_screen_changed`; 409 `friends_playing` while friends play through Play Together unless
/// confirmed. 501 `reason: "unsupported"`: the helper is older, send it again. 502 otherwise
/// (`process_table_unreadable`, `signal_failed`, or the console could not be asked).
pub(crate) async fn restart(
    installs: crate::pkg_install::PkgInstallStateHandle,
    headers: HeaderMap,
    confirm: together_guard::ConfirmQuery,
    req: HomeRestartReq,
) -> Response {
    // Acts only on the console the request names, never the default one.
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    // An install this engine is still preparing or sending: the helper cannot see it yet.
    if installs.jobs.active_for(&addr) {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "install_running: a package install to this PS5 is running",
                "reason": "install_running",
            })),
        )
            .into_response();
    }
    if let Some(r) =
        together_guard::check(Some(&addr), &headers, req.confirm_friends || confirm.yes())
    {
        return r;
    }
    crate::log_at!(Info, "helper", "home restart: addr={addr}");
    let asked = addr.clone();
    let r = tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        let _console = tests::scoped_console();
        hr::restart(&asked)
    })
    .await;
    match r {
        Ok(Ok(v)) => {
            crate::log_at!(
                Info,
                "helper",
                "home restart: addr={addr} outcome={:?} old_pid={} new_pid={}",
                v.outcome,
                v.old_pid,
                v.new_pid
            );
            Json(v).into_response()
        }
        Ok(Err(e)) => {
            crate::log_at!(Info, "helper", "home restart: addr={addr} not done: {e}");
            error_response(e)
        }
        Err(e) => error_response(HomeRestartError::Failed(anyhow::anyhow!(
            "home restart task failed: {e}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ps5upload_core::mgmt::{self, Method, MgmtError, MgmtTransport};
    use serde_json::Value;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /// One call the fake helper received.
    struct Asked {
        method: u16,
        addr: String,
        timeout: Duration,
    }

    /// A helper that answers `home.restart` the way the test says and records what it was asked.
    struct FakeHelper {
        seen: Mutex<Vec<Asked>>,
        answer: Box<dyn Fn() -> anyhow::Result<Option<Vec<u8>>> + Send + Sync>,
    }

    impl MgmtTransport for FakeHelper {
        fn call(
            &self,
            addr: &str,
            method: Method,
            _label: &str,
            _body: &[u8],
            timeout: Duration,
        ) -> anyhow::Result<Option<Vec<u8>>> {
            self.seen.lock().unwrap().push(Asked {
                method: method.id,
                addr: addr.to_string(),
                timeout,
            });
            (self.answer)()
        }
    }

    static HELPER: Mutex<Option<Arc<FakeHelper>>> = Mutex::new(None);
    /// One test at a time owns the fake helper.
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// Routes the blocking call's thread to the test's helper, while one is set.
    pub(super) fn scoped_console() -> Option<mgmt::ScopedTransport> {
        let h = HELPER.lock().unwrap().clone()?;
        Some(mgmt::scoped_transport(h))
    }

    fn helper(
        answer: impl Fn() -> anyhow::Result<Option<Vec<u8>>> + Send + Sync + 'static,
    ) -> Arc<FakeHelper> {
        let h = Arc::new(FakeHelper {
            seen: Mutex::new(Vec::new()),
            answer: Box::new(answer),
        });
        *HELPER.lock().unwrap() = Some(h.clone());
        h
    }

    fn refused(status: u16, cause: &str) -> anyhow::Error {
        MgmtError {
            label: "HOME_RESTART".into(),
            status,
            cause: cause.into(),
        }
        .into()
    }

    async fn ask(addr: Option<&str>) -> (StatusCode, Value) {
        let r = restart(
            crate::pkg_install::PkgInstallStateHandle::default(),
            HeaderMap::new(),
            together_guard::ConfirmQuery::default(),
            HomeRestartReq {
                addr: addr.map(str::to_string),
                confirm_friends: false,
            },
        )
        .await;
        let status = r.status();
        let b = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        (status, serde_json::from_slice(&b).unwrap_or(Value::Null))
    }

    const C: &str = "192.0.2.77";

    #[tokio::test]
    async fn a_restart_reports_what_the_helper_did() {
        let _g = SERIAL.lock().await;
        let h = helper(|| {
            Ok(Some(br#"{"ok":true,"outcome":"forced","old_pid":77,"forced":true,"kill_sent":true,"gone_after_ms":1600,"new_pid":300,"new_after_ms":1000}"#.to_vec()))
        });
        let (status, body) = ask(Some(C)).await;
        *HELPER.lock().unwrap() = None;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["outcome"], "forced");
        assert_eq!(body["old_pid"], 77);
        assert_eq!(body["new_pid"], 300);
        assert_eq!(body["forced"], true);
        assert_eq!(body["new_after_ms"], 1000);
        // One call, to the console named, of the method the schema numbers 207, with room for the
        // helper's whole sequence.
        let seen = h.seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].method, 207);
        assert!(seen[0].addr.starts_with(C), "{}", seen[0].addr);
        assert!(seen[0].timeout >= Duration::from_secs(20));
    }

    #[tokio::test]
    async fn every_outcome_comes_through_in_the_helpers_words() {
        let _g = SERIAL.lock().await;
        for word in ["quit", "still_there", "unknown"] {
            let reply = format!(
                r#"{{"ok":true,"outcome":"{word}","old_pid":5,"forced":false,"kill_sent":false,"gone_after_ms":200,"new_pid":0,"new_after_ms":0}}"#
            );
            helper(move || Ok(Some(reply.clone().into_bytes())));
            let (status, body) = ask(Some(C)).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["outcome"], word);
            assert_eq!(body["new_pid"], 0);
        }
        *HELPER.lock().unwrap() = None;
    }

    #[tokio::test]
    async fn the_console_must_be_named_and_nothing_is_sent_without_it() {
        let _g = SERIAL.lock().await;
        let h = helper(|| Ok(Some(b"{}".to_vec())));
        for addr in [None, Some(""), Some("  ")] {
            let (status, _) = ask(addr).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }
        *HELPER.lock().unwrap() = None;
        assert!(h.seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_older_helper_is_told_apart_with_words_for_the_person() {
        let _g = SERIAL.lock().await;
        helper(|| {
            Err(refused(
                ps5upload_core::console_files::ERR_UNKNOWN_METHOD,
                "unknown method",
            ))
        });
        let (status, body) = ask(Some(C)).await;
        *HELPER.lock().unwrap() = None;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
        assert_eq!(body["reason"], "unsupported");
        assert_eq!(body["error"], UNSUPPORTED_MESSAGE);
        assert!(!body["error"].as_str().unwrap().contains("payload rejected"));
    }

    #[tokio::test]
    async fn the_helpers_refusals_are_409_with_their_token_and_details() {
        let _g = SERIAL.lock().await;
        for (cause, reason, key, val) in [
            (
                r#"{"ok":false,"err":"restart_too_soon","wait_s":13}"#,
                "restart_too_soon",
                "wait_s",
                13,
            ),
            (
                r#"{"ok":false,"err":"home_screen_ambiguous","matches":2,"errno":0}"#,
                "home_screen_ambiguous",
                "matches",
                2,
            ),
            (
                r#"{"ok":false,"err":"home_screen_not_found","matches":0,"errno":0}"#,
                "home_screen_not_found",
                "",
                0,
            ),
            (
                r#"{"ok":false,"err":"install_running","wait_s":0}"#,
                "install_running",
                "",
                0,
            ),
            (
                r#"{"ok":false,"err":"launch_running","wait_s":0}"#,
                "launch_running",
                "",
                0,
            ),
            (
                r#"{"ok":false,"err":"shell_call_running","wait_s":0}"#,
                "shell_call_running",
                "",
                0,
            ),
        ] {
            helper(move || Err(refused(9, cause)));
            let (status, body) = ask(Some(C)).await;
            assert_eq!(status, StatusCode::CONFLICT, "{cause}");
            assert_eq!(body["reason"], reason);
            if !key.is_empty() {
                assert_eq!(body[key], val, "{cause}");
            }
        }
        // The system refused the signal: not the caller's to retry, 502 with the errno.
        helper(|| {
            Err(refused(
                1,
                r#"{"ok":false,"err":"signal_failed","matches":1,"errno":1}"#,
            ))
        });
        let (status, body) = ask(Some(C)).await;
        *HELPER.lock().unwrap() = None;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body["reason"], "signal_failed");
        assert_eq!(body["errno"], 1);
    }

    #[tokio::test]
    async fn a_reply_that_says_nothing_is_an_error_not_a_success() {
        let _g = SERIAL.lock().await;
        helper(|| Ok(Some(br#"{"ok":true}"#.to_vec())));
        let (status, body) = ask(Some(C)).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
        assert_eq!(body["reason"], "home_restart_bad_reply");
        // No helper at all (the transport serves no such console).
        helper(|| Ok(None));
        let (status, body) = ask(Some(C)).await;
        *HELPER.lock().unwrap() = None;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body["reason"], ps5upload_core::mgmt::HELPER_NOT_AVA1);
    }

    #[test]
    fn refusal_statuses() {
        assert_eq!(status_for("restart_too_soon"), StatusCode::CONFLICT);
        assert_eq!(status_for("home_screen_changed"), StatusCode::CONFLICT);
        assert_eq!(status_for("unsupported"), StatusCode::NOT_IMPLEMENTED);
        assert_eq!(
            status_for("process_table_unreadable"),
            StatusCode::BAD_GATEWAY
        );
        assert_eq!(status_for("signal_failed"), StatusCode::BAD_GATEWAY);
    }
}
