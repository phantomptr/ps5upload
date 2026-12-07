//! Remove one installed add-on through Sony (`ps5upload_core::addon_uninstall`), as Settings >
//! Storage deletes it. The package it came from is not touched, so the add-on installs again from
//! it. Tested on a PS5 Slim, firmware 12.60.
//!
//! * `GET  /api/ps5/addon/uninstall?addr=` -> `{available}`: whether that console's helper can (a
//!   lookup only, nothing of Sony's runs). `available:false, why:"unsupported"` for a helper older
//!   than this feature.
//! * `POST /api/ps5/addon/uninstall` `{addr, title_id, label}` (`label`: the add-on's folder under
//!   `/user/addcont/<title_id>`, the end of its content id) -> `{ok:true, path}` once the folder is
//!   gone; refused with `{error, reason, rc}`: 400 `bad_request`, 404 `not_installed`, 501
//!   `unsupported`, 504 `timeout` (Sony did not answer in 20 s), 409 `refused` (Sony's `rc`) or
//!   `still_there`. Destructive: `addr` is required.

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::addon_uninstall as au;
use serde::Deserialize;

use crate::console_cleanup_api::reason_of;
use crate::{console_addr_or_default, missing_console_addr, required_console_addr, AppState};

#[derive(Deserialize)]
pub(crate) struct ProbeQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct UninstallBody {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    label: String,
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
    match tokio::task::spawn_blocking(move || au::probe(&addr)).await {
        Ok(Ok(Some(p))) => Json(serde_json::json!({"available": p.available})).into_response(),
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

pub(crate) async fn uninstall(
    State(_state): State<AppState>,
    Json(req): Json<UninstallBody>,
) -> Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let title_id = req.title_id.trim().to_ascii_uppercase();
    let label = req.label.trim().to_ascii_uppercase();
    if !au::title_id_ok(&title_id) || !au::label_ok(&label) {
        return err(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "",
            "title_id is a title id (PPSA01234) and label the 16 letters and digits at the end of the add-on's content id".into(),
        );
    }
    crate::log_at!(
        Info,
        "install",
        "add-on uninstall: addr={addr} title_id={title_id} label={label}"
    );
    match tokio::task::spawn_blocking(move || au::uninstall(&addr, &title_id, &label)).await {
        Ok(Ok(Some(o))) if o.ok => {
            Json(serde_json::json!({"ok": true, "path": o.path})).into_response()
        }
        Ok(Ok(Some(o))) => {
            let status = match o.error.as_str() {
                "bad_request" => StatusCode::BAD_REQUEST,
                "not_installed" => StatusCode::NOT_FOUND,
                "unsupported" => StatusCode::NOT_IMPLEMENTED,
                "timeout" => StatusCode::GATEWAY_TIMEOUT,
                _ => StatusCode::CONFLICT,
            };
            let msg = format!("the console did not remove the add-on: {}", o.error);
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
