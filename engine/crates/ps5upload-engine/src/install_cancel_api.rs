//! Cancel on the console an install its installer has taken (#1017; `ps5upload_core::install_cancel`).
//! `POST /api/pkg/install/stop` ends this engine's install job, but once the console has the
//! package it goes on installing; this asks the console to cancel its own download task, as its
//! Downloads list does, and the PS5 deletes what it installed so far. Not tested on a PS5 yet.
//!
//! * `GET  /api/ps5/install/cancel?addr=` -> `{available, why}`: whether that console's helper can
//!   (a lookup only, nothing of Sony's runs). `available:false, why:"unsupported"` for a helper
//!   older than this feature.
//! * `POST /api/ps5/install/cancel` `{addr, content_id, kind}` (`kind`: game, app, patch, dlc) ->
//!   `{ok:true, task}`; refused with `{error, reason, rc}` (409; 501 `unsupported`), nothing
//!   changed, when the console cannot or refused a step (`no_task`: it has no download for that
//!   content id). Destructive: `addr` is required.

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::install_cancel as ic;
use serde::Deserialize;

use crate::console_cleanup_api::reason_of;
use crate::{console_addr_or_default, missing_console_addr, required_console_addr, AppState};

#[derive(Deserialize)]
pub(crate) struct ProbeQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct CancelBody {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    content_id: String,
    kind: String,
}

fn err(status: StatusCode, reason: &str, rc: &str, msg: String) -> Response {
    (
        status,
        Json(serde_json::json!({ "error": msg, "reason": reason, "rc": rc })),
    )
        .into_response()
}

pub(crate) async fn probe(State(state): State<AppState>, Query(q): Query<ProbeQuery>) -> Response {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    match tokio::task::spawn_blocking(move || ic::probe(&addr)).await {
        Ok(Ok(Some(p))) => {
            Json(serde_json::json!({"available": p.available, "why": p.why})).into_response()
        }
        Ok(Ok(None)) => {
            Json(serde_json::json!({"available": false, "why": "unsupported"})).into_response()
        }
        Ok(Err(e)) => {
            let reason = reason_of(&e);
            err(StatusCode::BAD_GATEWAY, &reason, "", format!("{e:#}"))
        }
        Err(e) => err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "failed",
            "",
            e.to_string(),
        ),
    }
}

pub(crate) async fn cancel(
    State(_state): State<AppState>,
    Json(req): Json<CancelBody>,
) -> Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    if !ic::kind_ok(&req.kind) {
        return err(
            StatusCode::BAD_REQUEST,
            "bad_kind",
            "",
            "kind is game, app, patch or dlc".into(),
        );
    }
    crate::log_at!(
        Info,
        "install",
        "console install cancel: addr={addr} content_id={} kind={}",
        req.content_id,
        req.kind
    );
    let (cid, kind) = (req.content_id, req.kind);
    match tokio::task::spawn_blocking(move || ic::cancel(&addr, &cid, &kind)).await {
        Ok(Ok(Some(o))) if o.ok => {
            Json(serde_json::json!({"ok": true, "task": o.task})).into_response()
        }
        Ok(Ok(Some(o))) => {
            let status = match o.error.as_str() {
                "bad_content_id" | "bad_kind" | "bad_request" => StatusCode::BAD_REQUEST,
                "unsupported" => StatusCode::NOT_IMPLEMENTED,
                _ => StatusCode::CONFLICT,
            };
            let msg = format!("the console did not cancel the install: {}", o.error);
            err(status, &o.error, &o.rc, msg)
        }
        Ok(Ok(None)) => err(
            StatusCode::NOT_IMPLEMENTED,
            "unsupported",
            "",
            "the helper on this console is older than this feature: send it again".into(),
        ),
        Ok(Err(e)) => {
            let reason = reason_of(&e);
            err(StatusCode::BAD_GATEWAY, &reason, "", format!("{e:#}"))
        }
        Err(e) => err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "failed",
            "",
            e.to_string(),
        ),
    }
}
