//! Remove one installed add-on through Sony: `addon.uninstall` (`payload/src/register.c`
//! `uninstall_addcont`, MGMT_METHODS.md). The helper calls `sceAppInstUtilAppUnInstallAddcont`,
//! as Settings > Storage deletes an add-on, then waits for its folder to go.
//! Tested on a PS5 Slim, firmware 12.60.
//!
//! * `probe`: whether this console's helper can (a lookup only: nothing of Sony's runs).
//! * `uninstall`: the removal of the add-on `label` (its folder under `/user/addcont/<title_id>`,
//!   the end of its content id) of `title_id`. Refused, with nothing changed, when the helper
//!   cannot (`unsupported`), the add-on is not there (`not_installed`) or Sony refused (`refused`,
//!   with its `rc`); `timeout` when Sony did not answer within 20 s (the call goes on, on the
//!   console); `still_there` when Sony took it but the folder had not gone 15 s later.
//!
//! `Ok(None)`: the helper is older than this method.

use std::time::Duration;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::console_files::is_unsupported;
use crate::mgmt::{self, m};

/// `addon.uninstall {op: probe}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Probe {
    #[serde(default)]
    pub available: bool,
}

/// `addon.uninstall {op: uninstall}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Outcome {
    #[serde(default)]
    pub ok: bool,
    /// The folder that went (`/user/addcont/PPSA16833/LEGOBATMANCP0003`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    /// Why not: `bad_request`, `not_installed`, `unsupported`, `refused`, `timeout`, `still_there`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
    /// Sony's return code ("0x80990015").
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub rc: String,
}

fn call(addr: &str, body: &Value, timeout: Duration) -> Result<Option<Value>> {
    answer(mgmt::call_with(
        addr,
        m::ADDON_UNINSTALL,
        m::ADDON_UNINSTALL.label,
        &serde_json::to_vec(body)?,
        Some(timeout),
    ))
}

/// The helper's answer. It answers a refusal as `{"ok":false,"error":<cause>}`, which callers read
/// as data (`not_installed` is a 404, not a failed call): keep_body gives that body back.
fn answer(r: Result<Vec<u8>>) -> Result<Option<Value>> {
    match mgmt::keep_body(r) {
        Ok(b) => Ok(Some(serde_json::from_slice(&b)?)),
        Err(e) if is_unsupported(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// A title id (`PPSA16833`, `CUSA00900`).
pub fn title_id_ok(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit)
}

/// An add-on label: the 16 letters and digits at the end of its content id.
pub fn label_ok(label: &str) -> bool {
    label.len() == 16 && label.bytes().all(|c| c.is_ascii_alphanumeric())
}

/// Whether the console's helper can remove an add-on.
pub fn probe(addr: &str) -> Result<Option<Probe>> {
    Ok(
        match call(addr, &json!({"op":"probe"}), Duration::from_secs(10))? {
            Some(v) => Some(serde_json::from_value(v)?),
            None => None,
        },
    )
}

/// Remove the add-on `label` of `title_id`. The helper waits up to 15 s for the folder to go, so
/// the timeout is longer.
pub fn uninstall(addr: &str, title_id: &str, label: &str) -> Result<Option<Outcome>> {
    Ok(
        match call(
            addr,
            &json!({"op":"uninstall","title_id":title_id,"label":label}),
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
    fn method_and_names() {
        assert_eq!(m::ADDON_UNINSTALL.id, 214);
        assert!(title_id_ok("PPSA16833") && title_id_ok("CUSA00900"));
        assert!(!title_id_ok("ppsa16833") && !title_id_ok("PPSA1683") && !title_id_ok("../x"));
        assert!(label_ok("LEGOBATMANCP0003"));
        assert!(!label_ok("LEGOBATMANCP000") && !label_ok("LEGO/BATMAN/CP03") && !label_ok(""));
    }

    #[test]
    fn a_refusal_is_the_helpers_answer_not_a_failed_call() {
        let refused: Result<Vec<u8>> = Err(mgmt::MgmtError {
            label: "ADDON_UNINSTALL".into(),
            status: 1,
            cause: r#"{"ok":false,"error":"not_installed"}"#.into(),
        }
        .into());
        let o: Outcome = serde_json::from_value(answer(refused).unwrap().unwrap()).unwrap();
        assert!(!o.ok && o.error == "not_installed");
        let broken: Result<Vec<u8>> = Err(anyhow::anyhow!("connection reset"));
        assert!(answer(broken).is_err());
    }

    #[test]
    fn answers_parse() {
        let o: Outcome = serde_json::from_str(
            r#"{"ok":true,"path":"/user/addcont/PPSA16833/LEGOBATMANCP0003"}"#,
        )
        .unwrap();
        assert!(o.ok && o.path.ends_with("LEGOBATMANCP0003"));
        let o: Outcome =
            serde_json::from_str(r#"{"ok":false,"error":"refused","rc":"0x80990015"}"#).unwrap();
        assert!(!o.ok && o.error == "refused" && o.rc == "0x80990015");
        let p: Probe = serde_json::from_str(r#"{"ok":true,"available":true}"#).unwrap();
        assert!(p.available);
    }
}
