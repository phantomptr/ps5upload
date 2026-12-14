//! The name a fake package gives its game, read and changed in a package file on the console
//! (#1230): the helper does it in the file there (payload/src/pkg_name.c), with an undo journal,
//! as its own page's "Name on the PS5" does. The shapes are the engine's `/api/pkg/name`'s.

use std::time::Duration;

use anyhow::Result;
use serde_json::{json, Value};

use crate::console_files::is_unsupported;
use crate::mgmt::{self, m};

/// A big package's container is read, changed and read back from a slow USB drive.
const TIMEOUT: Duration = Duration::from_secs(180);

/// Why, for people: the helper's reason when it gave one, else what its code means.
fn why(v: &Value) -> String {
    let code = v.get("err").and_then(Value::as_str).unwrap_or("internal");
    let detail = v.get("detail").and_then(Value::as_str).unwrap_or("").trim();
    match code {
        "pkg_name_busy" => {
            "the package is being installed, copied or sent right now; try again when that is done"
                .into()
        }
        "pkg_name_read_only" => "the package's drive can't be written to".into(),
        "not_found" => "the package is not there any more".into(),
        "path_not_allowed" => "PS5Upload does not change files in that folder".into(),
        _ if !detail.is_empty() => detail.into(),
        _ => format!("the PS5 helper answered {code}"),
    }
}

fn call(addr: &str, body: &Value, key: &str) -> Result<Value> {
    let bytes = serde_json::to_vec(body)?;
    let r = mgmt::call_with(addr, m::PKG_NAME, "PKG_NAME", &bytes, Some(TIMEOUT)).map_err(|e| {
        if is_unsupported(&e) {
            anyhow::anyhow!("the PS5 helper is an older version; send the helper again")
        } else {
            e
        }
    })?;
    let mut v: Value = serde_json::from_slice(&r)?;
    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        anyhow::bail!("{}", why(&v));
    }
    Ok(v.get_mut(key).map(Value::take).unwrap_or(Value::Null))
}

/// The names the package at `path` on the console holds, and whether they can be changed.
pub fn read(addr: &str, path: &str) -> Result<Value> {
    call(addr, &json!({"op": "read", "path": path}), "names")
}

/// Gives the package at `path` on the console the name `name`, in the file itself. On any failure
/// the file is as it was.
pub fn rename(addr: &str, path: &str, name: &str, all_languages: bool) -> Result<Value> {
    call(
        addr,
        &json!({"op": "rename", "path": path, "name": name, "all_languages": all_languages}),
        "renamed",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_says_why_in_words() {
        let w = |v: Value| why(&v);
        assert!(w(json!({"err": "pkg_name_read_only", "detail": ""})).contains("written"));
        assert_eq!(
            w(json!({"err": "pkg_name_refused", "detail": "the name is too long"})),
            "the name is too long"
        );
        assert!(w(json!({"err": "pkg_name_journal"})).contains("pkg_name_journal"));
    }
}
