//! Cancel on the console an install its installer has taken (#1017): `install.cancel`
//! (`payload/src/install_cancel_ps5.c`, MGMT_METHODS.md). The console's download task for the
//! package is stopped and unregistered, as its Downloads list's "Cancel and delete" does, and the
//! PS5 removes what it installed so far. Not tested on a PS5 yet.
//!
//! * `probe`: whether this console's helper can (a lookup only: nothing of Sony's runs).
//! * `cancel`: the cancel itself, for a package's content id and kind (`game`, `app`, `patch`,
//!   `dlc`). Refused, with nothing changed, when the helper cannot or the console refused a step.
//!
//! `Ok(None)`: the helper is older than this method.

use std::time::Duration;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::console_files::is_unsupported;
use crate::mgmt::{self, m};

/// `install.cancel {op: probe}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Probe {
    #[serde(default)]
    pub available: bool,
    /// What is missing when it is not available.
    #[serde(default)]
    pub why: String,
}

/// `install.cancel {op: cancel}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Outcome {
    #[serde(default)]
    pub ok: bool,
    /// The console's task that was cancelled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<i64>,
    /// Why not: `bad_content_id`, `bad_kind`, `unsupported`, `init_refused`, `no_task`,
    /// `stop_refused`, `unregister_refused`, `still_there`, `bad_request`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
    /// The refusing call's return code ("0x80990015").
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub rc: String,
}

fn call(addr: &str, body: &Value, timeout: Duration) -> Result<Option<Value>> {
    match mgmt::call_with(
        addr,
        m::INSTALL_CANCEL,
        m::INSTALL_CANCEL.label,
        &serde_json::to_vec(body)?,
        Some(timeout),
    ) {
        Ok(b) => Ok(Some(serde_json::from_slice(&b)?)),
        Err(e) if is_unsupported(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Whether the console's helper can cancel a taken install.
pub fn probe(addr: &str) -> Result<Option<Probe>> {
    Ok(
        match call(addr, &json!({"op":"probe"}), Duration::from_secs(10))? {
            Some(v) => Some(serde_json::from_value(v)?),
            None => None,
        },
    )
}

/// The kinds a cancel takes (`pkg_info_kind` on the helper).
pub fn kind_ok(kind: &str) -> bool {
    matches!(kind, "game" | "app" | "patch" | "dlc")
}

/// Cancel the console's install of `content_id`. The helper's own checks wait a few seconds for
/// the task to go, so the timeout is long.
pub fn cancel(addr: &str, content_id: &str, kind: &str) -> Result<Option<Outcome>> {
    Ok(
        match call(
            addr,
            &json!({"op":"cancel","content_id":content_id,"kind":kind}),
            Duration::from_secs(45),
        )? {
            Some(v) => Some(serde_json::from_value(v)?),
            None => None,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn method_and_kinds() {
        assert_eq!(m::INSTALL_CANCEL.id, 213);
        assert!(kind_ok("game") && kind_ok("app") && kind_ok("patch") && kind_ok("dlc"));
        assert!(!kind_ok("other") && !kind_ok(""));
    }

    #[test]
    fn answers_parse() {
        let o: Outcome = serde_json::from_str(r#"{"ok":true,"task":7}"#).unwrap();
        assert!(o.ok && o.task == Some(7));
        let o: Outcome =
            serde_json::from_str(r#"{"ok":false,"error":"stop_refused","rc":"0x80990015"}"#)
                .unwrap();
        assert!(!o.ok && o.error == "stop_refused" && o.rc == "0x80990015");
        let p: Probe = serde_json::from_str(r#"{"ok":true,"available":false,"why":"x"}"#).unwrap();
        assert!(!p.available && p.why == "x");
    }
}
