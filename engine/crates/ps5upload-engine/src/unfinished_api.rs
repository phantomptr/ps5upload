//! Unfinished uploads on a console (#1120): uploads this computer started there that stopped and
//! are no longer in its queue. The list is read from the console only when this is called; taking
//! one up again is `POST /api/transfer/dir` with `recover: true` and the upload's `tx_id`.
use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;

use crate::{json_err, missing_console_addr, required_console_addr};

#[derive(Deserialize)]
pub(crate) struct UnfinishedQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

/// GET /api/transfer/unfinished — this computer's unfinished uploads on a console, newest first.
/// `supported` is false when the console's helper is too old to list them (then `jobs` is empty).
pub(crate) async fn list_handler(Query(q): Query<UnfinishedQuery>) -> Response {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_ava1::unfinished::list(&addr)).await;
    match r {
        Ok(Ok(found)) => {
            let supported = found.is_some();
            Json(serde_json::json!({
                "supported": supported,
                "jobs": found.unwrap_or_default(),
            }))
            .into_response()
        }
        Ok(Err(e)) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
pub(crate) struct DiscardReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: String,
}

/// POST /api/transfer/unfinished/discard — deletes one unfinished upload on the console, with the
/// part of it already written there. `reason` on a refusal: `not_found` (the console no longer has
/// it for this computer), `running` (it is being sent), `unsupported` (an older helper).
pub(crate) async fn discard_handler(Json(req): Json<DiscardReq>) -> Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let job_id = match crate::parse_or_random_tx_id(Some(&req.tx_id)) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_ava1::unfinished::discard(&addr, job_id))
        .await;
    match r {
        Ok(Ok(())) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(Err(e)) => {
            use ps5upload_ava1::unfinished::DiscardError;
            let (code, reason) = match e.downcast_ref::<DiscardError>() {
                Some(DiscardError::NotFound) => (StatusCode::NOT_FOUND, "not_found"),
                Some(DiscardError::Running) => (StatusCode::CONFLICT, "running"),
                Some(DiscardError::Unsupported) => (StatusCode::NOT_IMPLEMENTED, "unsupported"),
                None => (StatusCode::BAD_GATEWAY, "console"),
            };
            (
                code,
                Json(serde_json::json!({ "error": format!("{e:#}"), "reason": reason })),
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}
