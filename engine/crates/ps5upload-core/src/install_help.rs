//! "Install through a computer" (#1170): the engine's half of the helper's `install.help`
//! (`payload/src/install_help.c`). While it is on, an engine polls its console with the saved
//! shares it can open too; the console page may then ask it to install a package from one of them,
//! and the answer to a poll carries that request.
//!
//! An older helper answers `ERR_UNKNOWN_METHOD`, which is `None` here.

use std::time::Duration;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::mgmt::{self, m};

const TIMEOUT: Duration = Duration::from_secs(8);

/// What the engine says of the request it works on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Report {
    /// The request's id.
    pub req: u32,
    /// `taken`, `running`, `done` or `failed`.
    pub state: &'static str,
    pub percent: u8,
    /// Which of the request's packages, from 0.
    pub part: usize,
    /// How much of that package the console has read, and its size (0: not known yet).
    #[serde(skip_serializing_if = "is_zero")]
    pub bytes_done: u64,
    #[serde(skip_serializing_if = "is_zero")]
    pub bytes_total: u64,
    /// Why it failed: a token (`cancelled`, `busy`, `stream_unreachable`, ...).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
    /// `name_kept`: the new name asked for could not be given.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub note: String,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// What the console page asked this engine to install.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Request {
    pub id: u32,
    /// The console's saved share the packages are on.
    pub share: String,
    /// Paths within it, in the order to install them.
    pub paths: Vec<String>,
    #[serde(default)]
    pub title: String,
    /// The user agreed to replace the installed copy.
    #[serde(default)]
    pub replace: bool,
    /// Name on the PS5 for `paths[rename_at]`.
    #[serde(default)]
    pub rename: Option<String>,
    #[serde(default)]
    pub rename_at: usize,
    #[serde(default)]
    pub rename_all: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct Reply {
    #[serde(default)]
    pub request: Option<Request>,
    /// This request is to be stopped (or was given up on).
    #[serde(default)]
    pub cancel: Option<u32>,
}

/// One poll. `None`: a helper older than this.
pub fn poll(
    addr: &str,
    id: &str,
    name: &str,
    shares: &[String],
    report: Option<&Report>,
) -> Result<Option<Reply>> {
    let mut body = json!({ "op": "poll", "id": id, "name": name, "shares": shares });
    if let (Some(map), Some(r)) = (body.as_object_mut(), report) {
        if let serde_json::Value::Object(fields) = serde_json::to_value(r)? {
            map.extend(fields);
        }
    }
    Ok(match call(addr, &body)? {
        Some(bytes) => Some(serde_json::from_slice(&bytes).context("INSTALL_HELP reply")?),
        None => None,
    })
}

/// The offer is withdrawn at once, rather than when it runs out.
pub fn bye(addr: &str, id: &str) -> Result<()> {
    call(addr, &json!({ "op": "bye", "id": id })).map(drop)
}

fn call(addr: &str, body: &serde_json::Value) -> Result<Option<Vec<u8>>> {
    let method = m::INSTALL_HELP;
    match mgmt::call_with(
        addr,
        method,
        method.label,
        &serde_json::to_vec(body)?,
        Some(TIMEOUT),
    ) {
        Ok(b) => Ok(Some(b)),
        Err(e) if crate::console_files::is_unsupported(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mgmt::MgmtTransport;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Fake {
        seen: Mutex<Vec<serde_json::Value>>,
        reply: Option<&'static str>,
    }

    impl MgmtTransport for Fake {
        fn call(
            &self,
            _addr: &str,
            method: mgmt::Method,
            label: &str,
            body: &[u8],
            _timeout: Duration,
        ) -> Result<Option<Vec<u8>>> {
            assert_eq!(method.id, 217);
            self.seen
                .lock()
                .unwrap()
                .push(serde_json::from_slice(body).unwrap());
            match self.reply {
                Some(r) => Ok(Some(r.as_bytes().to_vec())),
                None => Err(mgmt::MgmtError {
                    label: label.into(),
                    status: crate::console_files::ERR_UNKNOWN_METHOD,
                    cause: "unknown_method".into(),
                }
                .into()),
            }
        }
    }

    #[test]
    fn a_poll_offers_reports_and_reads_the_request() {
        let f = Arc::new(Fake {
            reply: Some(
                r#"{"ok":true,"request":{"id":7,"share":"3fa2c1d0","paths":["G/a.pkg"],"title":"G","replace":true},"cancel":6}"#,
            ),
            ..Default::default()
        });
        let _g = mgmt::scoped_transport(f.clone());
        let report = Report {
            req: 6,
            state: "running",
            percent: 12,
            part: 0,
            bytes_done: 12,
            bytes_total: 100,
            reason: String::new(),
            note: String::new(),
        };
        let r = poll("h", "ab", "NAS", &["3fa2c1d0".into()], Some(&report))
            .unwrap()
            .unwrap();
        let req = r.request.unwrap();
        assert_eq!((req.id, req.replace, req.rename), (7, true, None));
        assert_eq!(req.paths, ["G/a.pkg"]);
        assert_eq!(r.cancel, Some(6));
        bye("h", "ab").unwrap();
        let seen = f.seen.lock().unwrap();
        assert_eq!(
            seen[0],
            json!({"op":"poll","id":"ab","name":"NAS","shares":["3fa2c1d0"],
                   "req":6,"state":"running","percent":12,"part":0,"bytes_done":12,"bytes_total":100})
        );
        assert_eq!(seen[1], json!({"op":"bye","id":"ab"}));
    }

    #[test]
    fn an_older_helper_is_none() {
        let _g = mgmt::scoped_transport(Arc::new(Fake::default()));
        assert!(poll("h", "ab", "NAS", &[], None).unwrap().is_none());
        assert!(bye("h", "ab").is_ok());
    }

    #[test]
    fn a_plain_answer_is_nothing_to_do() {
        let f = Arc::new(Fake {
            reply: Some(r#"{"ok":true}"#),
            ..Default::default()
        });
        let _g = mgmt::scoped_transport(f);
        assert_eq!(
            poll("h", "ab", "NAS", &[], None).unwrap(),
            Some(Reply::default())
        );
    }
}
