//! App lifecycle (suspend / resume / kill / list) + rich toast.
//!
//! Talks to the payload's APP_LIFECYCLE and TOAST_SEND frames. Both
//! are non-destructive RPCs — the kill path is the closest to
//! destructive (terminates a running app) but doesn't affect system
//! state beyond that.

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};

use crate::mgmt::{self, m};

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppAction {
    Suspend,
    Resume,
    Kill,
    /// Enumerate currently-running apps. `app_id` is ignored.
    List,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunningApp {
    pub app_id: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppLifecycleAck {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub app_id: Option<u32>,
    /// Sony API return code (0 = success).
    #[serde(default)]
    pub code: Option<i32>,
    /// Error string when `ok=false`.
    #[serde(default)]
    pub err: Option<String>,
    /// Populated only for `action="list"`.
    #[serde(default)]
    pub apps: Vec<RunningApp>,
}

pub fn app_lifecycle(addr: &str, action: AppAction, app_id: u32) -> Result<AppLifecycleAck> {
    let body = serde_json::json!({
        "action": match action {
            AppAction::Suspend => "suspend",
            AppAction::Resume => "resume",
            AppAction::Kill => "kill",
            AppAction::List => "list",
        },
        "app_id": app_id,
    });
    let body = serde_json::to_vec(&body)?;
    // A refused action is `{"ok":false,"action":..,"code":..}`; over AVA1 it travels as the error's cause
    // and `call_legacy_body` returns it, so the Sony return code below still reaches the user.
    let resp = mgmt::call_legacy_body(addr, m::APP_LIFECYCLE, "APP_LIFECYCLE", &body)?;
    let parsed: AppLifecycleAck = serde_json::from_slice(&resp)?;
    if !parsed.ok {
        // Include the Sony return code. Without it every failure reads
        // "payload returned ok=false", which is untraceable — the code is the
        // only thing that says WHY the console refused (title not running,
        // wrong app id, API unavailable on this firmware).
        match (parsed.err.as_deref(), parsed.code) {
            (Some(e), Some(code)) => bail!("APP_LIFECYCLE failed: {e} (code {code:#010x})"),
            (Some(e), None) => bail!("APP_LIFECYCLE failed: {e}"),
            (None, Some(code)) => {
                bail!("APP_LIFECYCLE failed: console returned {code:#010x}")
            }
            (None, None) => bail!("APP_LIFECYCLE failed: payload returned ok=false"),
        }
    }
    Ok(parsed)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToastRequest {
    /// Title line of the toast (bold, top of bubble).
    pub title: String,
    /// Optional body line below the title.
    #[serde(default)]
    pub subtitle: String,
    /// Optional URL or local-resource path for the icon. Sony's
    /// notification daemon falls back to a default icon when absent
    /// or unreachable.
    #[serde(default)]
    pub icon: String,
    /// Optional deep-link URL the user taps to act on the toast
    /// (e.g. `pssettings://`). Empty = no action button.
    #[serde(default)]
    pub action_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToastSendAck {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub code: Option<i32>,
    #[serde(default)]
    pub err: Option<String>,
}

/// Push a styled toast to the PS5. Builds a minimal Sony notification
/// JSON template and forwards it through the payload. Best-effort —
/// Sony's daemon silently drops malformed templates, so the success
/// signal is "no error code" rather than "user actually saw it."
pub fn toast_send(addr: &str, req: &ToastRequest) -> Result<ToastSendAck> {
    /* The helper shows "summary" and, under it, "messageBody" as a plain notice (runtime.c
     * handle_toast_send). Helpers before 13.1.26 handed this to the console's notification
     * service as it is, which takes another shape and silently showed nothing (#1187). */
    let body = serde_json::json!({
        "messageType": 0,
        "summary": req.title,
        "messageBody": req.subtitle,
        "imageUri": req.icon,
        "actionUrl": req.action_url,
        "useIconImageUri": !req.icon.is_empty(),
    });
    let body = serde_json::to_vec(&body)?;
    // toast.send: over 4 KiB the payload answers ERR_PROTOCOL "body_too_large" (a refusal, an error here);
    // `{"ok":false,"code":N}` (daemon offline) comes back as the body, as the handler built it.
    let resp = mgmt::call_keep(addr, m::TOAST_SEND, "TOAST_SEND", &body)?;
    let parsed: ToastSendAck = serde_json::from_slice(&resp)?;
    if !parsed.ok {
        bail!(
            "TOAST_SEND failed: {}",
            parsed.err.as_deref().unwrap_or("payload returned ok=false")
        );
    }
    Ok(parsed)
}

/// What a console link opens (the helper's `app.link`, payload/src/launch_link.c).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkTarget {
    /// The game itself (`psgm:play`): only as a notice's button; a game is started by `app_launch`.
    Play,
    /// The game's Game Hub page (`psgamehub:main`).
    Hub,
}

impl LinkTarget {
    fn as_str(self) -> &'static str {
        match self {
            LinkTarget::Play => "play",
            LinkTarget::Hub => "hub",
        }
    }
}

/// A title id the helper's links take: four capital letters and five digits.
pub fn link_title_id_ok(t: &str) -> bool {
    let b = t.as_bytes();
    b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit)
}

/// Why a link call failed, in words the app shows.
fn link_error(v: &serde_json::Value) -> anyhow::Error {
    let err = v.get("err").and_then(|e| e.as_str()).unwrap_or("");
    match err {
        "unavailable" => anyhow::anyhow!("This PS5's firmware cannot open console links"),
        "refused" => anyhow::anyhow!(
            "The PS5 refused to open it (code {:#010x})",
            v.get("code").and_then(|c| c.as_i64()).unwrap_or(0) as u32
        ),
        "" => anyhow::anyhow!("The helper did not open it"),
        e => anyhow::anyhow!("The helper did not open it: {e}"),
    }
}

/// Opens `title_id`'s Game Hub on the console's screen. `Ok(false)` when the helper is too old to
/// know console links.
pub fn app_open_hub(addr: &str, title_id: &str) -> Result<bool> {
    anyhow::ensure!(link_title_id_ok(title_id), "Not a title id: {title_id}");
    let body = serde_json::json!({ "title_id": title_id, "target": LinkTarget::Hub.as_str() });
    let resp = match mgmt::call(addr, m::APP_LINK, &serde_json::to_vec(&body)?) {
        Err(e) if crate::console_files::is_unsupported(&e) => return Ok(false),
        r => r?,
    };
    let v: serde_json::Value = serde_json::from_slice(&resp)?;
    if v.get("ok").and_then(|o| o.as_bool()) != Some(true) {
        return Err(link_error(&v));
    }
    Ok(true)
}

/// A notice on the console's screen whose `button` opens `target` for `title_id` (the helper shows
/// it plain when the console refuses the button). `Ok(Some(true))` shown with its button,
/// `Ok(Some(false))` shown plain, `Ok(None)` the helper is too old to know console links.
pub fn app_link_notice(
    addr: &str,
    title_id: &str,
    target: LinkTarget,
    notice: &str,
    button: Option<&str>,
) -> Result<Option<bool>> {
    anyhow::ensure!(link_title_id_ok(title_id), "Not a title id: {title_id}");
    let mut body = serde_json::json!({
        "title_id": title_id,
        "target": target.as_str(),
        "notice": notice,
    });
    if let Some(b) = button {
        body["button"] = b.into();
    }
    let resp = match mgmt::call(addr, m::APP_LINK, &serde_json::to_vec(&body)?) {
        Err(e) if crate::console_files::is_unsupported(&e) => return Ok(None),
        r => r?,
    };
    let v: serde_json::Value = serde_json::from_slice(&resp)?;
    if v.get("ok").and_then(|o| o.as_bool()) != Some(true) {
        return Err(link_error(&v));
    }
    Ok(Some(
        v.get("button").and_then(|b| b.as_bool()) == Some(true),
    ))
}

#[cfg(test)]
mod link_tests {
    use super::*;
    use crate::console_files::ERR_UNKNOWN_METHOD;
    use crate::mgmt::{Method, MgmtError, MgmtTransport};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    struct Fake {
        reply: fn() -> std::result::Result<Vec<u8>, u16>,
        seen: Mutex<Vec<(u16, String)>>,
    }

    impl MgmtTransport for Fake {
        fn call(
            &self,
            _addr: &str,
            method: Method,
            label: &str,
            body: &[u8],
            _timeout: Duration,
        ) -> Result<Option<Vec<u8>>> {
            self.seen
                .lock()
                .unwrap()
                .push((method.id, String::from_utf8_lossy(body).into_owned()));
            match (self.reply)() {
                Ok(b) => Ok(Some(b)),
                Err(status) => Err(MgmtError {
                    label: label.to_string(),
                    status,
                    cause: "unknown_method".into(),
                }
                .into()),
            }
        }
    }

    fn fake(reply: fn() -> std::result::Result<Vec<u8>, u16>) -> Arc<Fake> {
        Arc::new(Fake {
            reply,
            seen: Mutex::new(Vec::new()),
        })
    }

    #[test]
    fn title_ids_are_checked_before_anything_is_sent() {
        assert!(link_title_id_ok("PPSA01234"));
        assert!(link_title_id_ok("CUSA00900"));
        for bad in [
            "ppsa01234",
            "PPSA0123",
            "PPSA012345",
            "PPSA0123&",
            "",
            "../PPSA0",
        ] {
            assert!(!link_title_id_ok(bad), "{bad}");
        }
        let f = fake(|| Ok(br#"{"ok":true,"code":0}"#.to_vec()));
        let _g = mgmt::scoped_transport(f.clone());
        assert!(app_open_hub("h", "PPSA0123&x").is_err());
        assert!(f.seen.lock().unwrap().is_empty());
    }

    #[test]
    fn open_hub_sends_the_hub_target_and_reads_the_answer() {
        let f = fake(|| Ok(br#"{"ok":true,"code":0}"#.to_vec()));
        let _g = mgmt::scoped_transport(f.clone());
        assert!(app_open_hub("h", "PPSA01234").unwrap());
        assert_eq!(
            f.seen.lock().unwrap()[0],
            (216, r#"{"target":"hub","title_id":"PPSA01234"}"#.into())
        );
        drop(_g);
        let _g =
            mgmt::scoped_transport(fake(|| Ok(br#"{"ok":false,"err":"unavailable"}"#.to_vec())));
        let e = app_open_hub("h", "PPSA01234").unwrap_err().to_string();
        assert!(e.contains("firmware"), "{e}");
        drop(_g);
        let _g = mgmt::scoped_transport(fake(|| {
            Ok(br#"{"ok":false,"err":"refused","code":-2136997887}"#.to_vec())
        }));
        let e = app_open_hub("h", "PPSA01234").unwrap_err().to_string();
        assert!(e.contains("0x80a00001"), "{e}");
        drop(_g);
        // An older helper: not an error, just "cannot".
        let _g = mgmt::scoped_transport(fake(|| Err(ERR_UNKNOWN_METHOD)));
        assert!(!app_open_hub("h", "PPSA01234").unwrap());
    }

    #[test]
    fn a_notice_carries_its_button_and_says_whether_it_showed() {
        let f = fake(|| Ok(br#"{"ok":true,"button":true}"#.to_vec()));
        let _g = mgmt::scoped_transport(f.clone());
        let shown = app_link_notice(
            "h",
            "PPSA01234",
            LinkTarget::Play,
            "Installed",
            Some("Open"),
        )
        .unwrap();
        assert_eq!(shown, Some(true));
        let sent: serde_json::Value = serde_json::from_str(&f.seen.lock().unwrap()[0].1).unwrap();
        assert_eq!(sent["target"], "play");
        assert_eq!(sent["notice"], "Installed");
        assert_eq!(sent["button"], "Open");
        drop(_g);
        let _g = mgmt::scoped_transport(fake(|| Ok(br#"{"ok":true,"button":false}"#.to_vec())));
        assert_eq!(
            app_link_notice("h", "PPSA01234", LinkTarget::Hub, "Installed", None).unwrap(),
            Some(false)
        );
        drop(_g);
        let _g = mgmt::scoped_transport(fake(|| Err(ERR_UNKNOWN_METHOD)));
        assert_eq!(
            app_link_notice(
                "h",
                "PPSA01234",
                LinkTarget::Play,
                "Installed",
                Some("Open")
            )
            .unwrap(),
            None
        );
    }
}
