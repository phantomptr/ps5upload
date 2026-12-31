//! `GET /api/ps5/title-records`: what the PS5's databases record of a game that would not be
//! removed (#1368), for a bug report. Reads only.

use std::collections::HashMap;
use std::sync::Mutex;

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::console_snapshot::host_key;

/// An uninstall that did not remove the game.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FailedUninstall {
    pub title_id: String,
    /// What the PS5's own uninstall answered (`0x80B21B02`); null when it was not reached.
    pub sony_rc: Option<String>,
    /// `refused`, `still_present`, `unverified`, or the error it ended with.
    pub outcome: String,
    pub at_ms: u64,
}

/// The last one of each PS5, by its address without a port. Kept while the engine runs.
static FAILED: Mutex<Option<HashMap<String, FailedUninstall>>> = Mutex::new(None);

/// How an uninstall ended: a failure is kept, a success of the same game takes it away.
pub(crate) fn note(addr: &str, title_id: &str, failed: Option<(Option<u32>, String)>) {
    let mut g = FAILED.lock().unwrap_or_else(|e| e.into_inner());
    let map = g.get_or_insert_with(HashMap::new);
    let key = host_key(addr);
    match failed {
        Some((rc, outcome)) => {
            let at_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_millis() as u64);
            map.insert(
                key,
                FailedUninstall {
                    title_id: title_id.to_string(),
                    sony_rc: rc
                        .or_else(|| refused_code(&outcome))
                        .map(|rc| format!("0x{rc:08X}")),
                    outcome: outcome.chars().take(200).collect(),
                    at_ms,
                },
            );
        }
        None => {
            if map.get(&key).is_some_and(|f| f.title_id == title_id) {
                map.remove(&key);
            }
        }
    }
}

fn last(addr: &str) -> Option<FailedUninstall> {
    let g = FAILED.lock().unwrap_or_else(|e| e.into_inner());
    g.as_ref()?.get(&host_key(addr)).cloned()
}

#[derive(Deserialize)]
pub struct TitleRecordsQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Left out: the game whose uninstall failed last on this PS5.
    title_id: Option<String>,
}

#[derive(Serialize)]
pub struct TitleRecordsReply {
    title_id: Option<String>,
    last_uninstall: Option<FailedUninstall>,
    /// False: `why` says what there is no answer for (`no_title`, `helper_old`, or the error).
    available: bool,
    why: Option<String>,
    /// One entry a database (`app.db`, `appinfo.db`): its `tables` that have the title or a row
    /// without a title ID, or its `error`.
    records: Vec<serde_json::Value>,
    truncated: bool,
}

/// GET /api/ps5/title-records: the records the PS5's databases have of a title, and those that
/// name no title, with ids and states only. An older helper or a PS5 that does not answer is
/// `available: false`, not an error.
pub async fn title_records(
    State(state): State<crate::AppState>,
    Query(q): Query<TitleRecordsQuery>,
) -> Response {
    let addr = crate::console_addr_or_default(q.addr, &state.default_ps5_addr);
    let last_uninstall = last(&addr);
    let title_id = q
        .title_id
        .map(|t| t.trim().to_ascii_uppercase())
        .filter(|t| !t.is_empty())
        .or_else(|| last_uninstall.as_ref().map(|f| f.title_id.clone()));
    let mut reply = TitleRecordsReply {
        title_id: title_id.clone(),
        last_uninstall,
        available: false,
        why: Some("no_title".into()),
        records: Vec::new(),
        truncated: false,
    };
    if let Some(t) = title_id {
        if !crate::looks_like_title_id(&t) {
            return crate::json_err(StatusCode::BAD_REQUEST, "not a title ID").into_response();
        }
        let read = tokio::task::spawn_blocking(move || {
            ps5upload_core::diagnostics::title_records(&addr, &t)
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
        match read {
            Ok(Some(r)) => {
                reply.available = true;
                reply.why = None;
                reply.records = r.records;
                reply.truncated = r.truncated;
            }
            Ok(None) => reply.why = Some("helper_old".into()),
            Err(e) => reply.why = Some(format!("{e:#}")),
        }
    }
    Json(reply).into_response()
}

/// Sony's code out of the helper's refusal: a plain refusal comes as an error, with the code only in
/// its words (`uninstall_refused:0x80B21B02`).
fn refused_code(outcome: &str) -> Option<u32> {
    let (_, rest) = outcome.split_once("uninstall_refused:0x")?;
    let end = rest
        .find(|c: char| !c.is_ascii_hexdigit())
        .unwrap_or(rest.len());
    u32::from_str_radix(&rest[..end], 16).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_uninstall_is_kept_until_the_same_game_is_gone() {
        let host = "192.0.2.68:9120";
        let refused = || Some((Some(0x80B2_1B02), "refused".to_string()));
        note(host, "PPSA99078", refused());
        let f = last("192.0.2.68").unwrap();
        assert_eq!(f.title_id, "PPSA99078");
        assert_eq!(f.sony_rc.as_deref(), Some("0x80B21B02"));
        note(host, "PPSA00001", None);
        assert!(last(host).is_some());
        assert!(last("192.0.2.69").is_none());
        note(host, "PPSA99078", None);
        assert!(last(host).is_none());
    }

    #[test]
    fn the_code_of_a_refusal_is_read_from_its_words() {
        for (said, code) in [
            ("uninstall_refused:0x80B21B02", Some(0x80B2_1B02)),
            (
                "helper said uninstall_refused:0x80b21b02 (title)",
                Some(0x80B2_1B02),
            ),
            ("uninstall_refused:0x", None),
            ("uninstall_refused:0x123456789", None),
            ("the PS5 did not answer", None),
        ] {
            assert_eq!(refused_code(said), code, "{said}");
        }
    }
}
