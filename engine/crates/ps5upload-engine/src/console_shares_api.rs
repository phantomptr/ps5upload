//! The console's saved network shares (#498): what the console page (PS5Upload Minion) browses in
//! Files and scans for its game Library. They live on the console (`payload/src/smb_shares.c`);
//! these routes forward the PC's add / edit / remove to the helper.
//!
//! * `GET  /api/ps5/console-shares?addr=`   -> `{ok, shares[], max, protocols?}` (no `protocols`:
//!   a helper that keeps SMB shares only)
//! * `POST /api/ps5/console-shares/save`    `{addr, id?, name, proto?, server, port?, share, user,
//!   password?, domain, start_path, base?, from_root?, host_key?, user_agent?}` -> `{ok, share, dialect}`: the
//!   console signs in to the server first
//! * `POST /api/ps5/console-shares/remove`  `{addr, id}` -> `{ok}`
//!
//! Save and remove need an explicit `addr`. Errors are `{error, reason}`: `reason` is the helper's
//! token (`smb_auth`, `smb_unreachable`, `smb_no_share`, `not_found`, `shares_full`, `bad_*`,
//! `unknown_share`, `busy`, `smb_daemon_unavailable`, `smb_loader_unavailable`, `tls_failed`
//! (502)), or `unsupported` (501) for a helper older than this feature. A TLS server whose
//! certificate is not the trusted one answers 409 `host_key_unknown` / `host_key_changed` with
//! `fingerprint`, `subject`, `issuer`, `not_after` (and `detail`): saving again with that
//! `host_key` trusts it. The password is never logged.

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::console_shares as cs;
use serde::Deserialize;

use crate::console_cleanup_api::reason_of;
use crate::{console_addr_or_default, required_console_addr, AppState};

#[derive(Deserialize)]
pub(crate) struct AddrQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct RemoveBody {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    id: String,
}

/// HTTP status for a helper refusal token.
fn status_for(reason: &str) -> StatusCode {
    match reason {
        "smb_auth" | "access_denied" => StatusCode::FORBIDDEN,
        "unknown_share" | "smb_no_share" | "not_found" | "not_dir" => StatusCode::NOT_FOUND,
        "shares_full" => StatusCode::INSUFFICIENT_STORAGE,
        "busy" | "host_key_unknown" | "host_key_changed" | "smb_not_supported" => {
            StatusCode::CONFLICT
        }
        "unsupported" => StatusCode::NOT_IMPLEMENTED,
        "tls_failed" => StatusCode::BAD_GATEWAY,
        r if r.starts_with("bad_") => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    }
}

/// The certificate fields of a helper refusal (`host_key_unknown` / `host_key_changed`): the
/// helper's `{"ok":false,"err",..,"fingerprint","subject","issuer","not_after","detail"}` body
/// travels whole as the mgmt error's cause, and the app needs them to ask the user.
fn refusal_fields(e: &anyhow::Error) -> serde_json::Map<String, serde_json::Value> {
    let mut out = serde_json::Map::new();
    let Some(m) = e.downcast_ref::<ps5upload_core::mgmt::MgmtError>() else {
        return out;
    };
    let Ok(serde_json::Value::Object(body)) =
        serde_json::from_str::<serde_json::Value>(m.cause.trim())
    else {
        return out;
    };
    for key in ["fingerprint", "subject", "issuer", "detail"] {
        if let Some(v) = body.get(key).filter(|v| v.is_string()) {
            out.insert(key.to_string(), v.clone());
        }
    }
    if let Some(v) = body.get("not_after").filter(|v| v.is_number()) {
        out.insert("not_after".to_string(), v.clone());
    }
    out
}

/// The `{error, reason}` answer with a certificate refusal's fields added.
fn add_refusal_fields(e: &anyhow::Error, body: &mut serde_json::Value) {
    if let Some(out) = body.as_object_mut() {
        out.extend(refusal_fields(e));
    }
}

async fn run<F>(f: F) -> Response
where
    F: FnOnce() -> anyhow::Result<serde_json::Value> + Send + 'static,
{
    match tokio::task::spawn_blocking(f).await {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => {
            let reason = reason_of(&e);
            let mut body = serde_json::json!({ "error": format!("{e:#}"), "reason": reason });
            add_refusal_fields(&e, &mut body);
            (status_for(&reason), Json(body)).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("console shares task failed: {e}"), "reason": "failed" })),
        )
            .into_response(),
    }
}

pub(crate) async fn list(State(state): State<AppState>, Query(q): Query<AddrQuery>) -> Response {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    run(move || cs::list(&addr)).await
}

/// A share typed with folders after it (`Media/Games/PS5`, a pasted `\\nas\Media\Games`): the
/// first name is the share and the rest goes in front of the start folder, the rule the engine's
/// own connections follow. The helper would ask the server for a share with that whole name.
fn split_typed_share(req: &mut serde_json::Value) {
    // Only SMB has shares: an FTP or WebDAV start folder stays as typed.
    if req
        .get("proto")
        .and_then(|v| v.as_str())
        .is_some_and(|p| p != "smb")
    {
        return;
    }
    let Some(raw) = req
        .get("share")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
    else {
        return;
    };
    let start = req
        .get("start_path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let (share, start_path) = crate::remote::api::split_share(&raw, &start);
    if share.is_empty() {
        return;
    }
    req["share"] = share.into();
    req["start_path"] = start_path.trim_start_matches('/').into();
}

pub(crate) async fn save(Json(mut req): Json<serde_json::Value>) -> Response {
    let Some(addr) =
        required_console_addr(req.get("addr").and_then(|a| a.as_str()).map(str::to_string))
    else {
        return crate::missing_console_addr();
    };
    split_typed_share(&mut req);
    crate::log_info!(
        "console share save: addr={addr} id={}",
        req.get("id").and_then(|v| v.as_str()).unwrap_or("(new)")
    );
    run(move || cs::save(&addr, &req)).await
}

pub(crate) async fn remove(Json(req): Json<RemoveBody>) -> Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    crate::log_info!("console share remove: addr={addr} id={}", req.id);
    let id = req.id;
    run(move || cs::remove(&addr, &id)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refusals_map_to_http_statuses() {
        assert_eq!(status_for("smb_auth"), StatusCode::FORBIDDEN);
        assert_eq!(status_for("unknown_share"), StatusCode::NOT_FOUND);
        assert_eq!(status_for("bad_host"), StatusCode::BAD_REQUEST);
        assert_eq!(status_for("shares_full"), StatusCode::INSUFFICIENT_STORAGE);
        assert_eq!(status_for("unsupported"), StatusCode::NOT_IMPLEMENTED);
        assert_eq!(status_for("smb_unreachable"), StatusCode::BAD_GATEWAY);
        assert_eq!(status_for("host_key_unknown"), StatusCode::CONFLICT);
        assert_eq!(status_for("host_key_changed"), StatusCode::CONFLICT);
        assert_eq!(status_for("smb_not_supported"), StatusCode::CONFLICT);
        assert_eq!(status_for("tls_failed"), StatusCode::BAD_GATEWAY);
        assert_eq!(status_for("bad_proto"), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn a_certificate_refusal_carries_the_certificate_to_the_app() {
        let e: anyhow::Error = ps5upload_core::mgmt::MgmtError {
            label: "SMB_SHARES_SAVE".into(),
            status: 9,
            cause: r#"{"ok":false,"err":"host_key_unknown","detail":"first connection","fingerprint":"SHA256:q1w2","subject":"nas.local","issuer":"nas.local","not_after":1798000000,"password":"never"}"#.into(),
        }
        .into();
        let answer = |e: &anyhow::Error| {
            let reason = reason_of(e);
            let mut body = serde_json::json!({ "reason": reason });
            add_refusal_fields(e, &mut body);
            (status_for(&reason), body)
        };
        let (status, body) = answer(&e);
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["reason"], "host_key_unknown");
        assert_eq!(body["fingerprint"], "SHA256:q1w2");
        assert_eq!(body["subject"], "nas.local");
        assert_eq!(body["issuer"], "nas.local");
        assert_eq!(body["not_after"], 1798000000u64);
        assert_eq!(body["detail"], "first connection");
        // only the certificate's fields are copied out of the helper's body
        assert!(body.get("password").is_none());
        // a refusal with a bare token has none of them
        let plain: anyhow::Error = ps5upload_core::mgmt::MgmtError {
            label: "SMB_SHARES_SAVE".into(),
            status: 1,
            cause: "smb_auth".into(),
        }
        .into();
        let (status, body) = answer(&plain);
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.get("fingerprint").is_none());
    }

    #[test]
    fn an_ftp_or_webdav_folder_is_not_split_like_a_share() {
        let mut req = serde_json::json!({ "proto": "ftp", "share": "", "start_path": "a/b" });
        split_typed_share(&mut req);
        assert_eq!(req["start_path"], "a/b");
        let mut req =
            serde_json::json!({ "proto": "smb", "share": "Media/Games", "start_path": "" });
        split_typed_share(&mut req);
        assert_eq!(req["share"], "Media");
        assert_eq!(req["start_path"], "Games");
    }

    #[test]
    fn a_share_typed_with_folders_is_split_before_it_reaches_the_helper() {
        let split = |share: &str, start: &str| {
            let mut req = serde_json::json!({ "addr": "a", "share": share, "start_path": start });
            split_typed_share(&mut req);
            (
                req["share"].as_str().unwrap().to_string(),
                req["start_path"].as_str().unwrap().to_string(),
            )
        };
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(split("Media", "Games"), pair("Media", "Games"));
        assert_eq!(split("Media/Games/PS5", ""), pair("Media", "Games/PS5"));
        assert_eq!(
            split("Media/Games", "PS5/New"),
            pair("Media", "Games/PS5/New")
        );
        assert_eq!(split("\\\\nas\\Media\\Games", ""), pair("Media", "Games"));
        assert_eq!(
            split("smb://nas/Media/Games", "x"),
            pair("Media", "Games/x")
        );
        // A name in Chinese is one share, whole (#663).
        assert_eq!(split("共享/游戏", ""), pair("共享", "游戏"));
    }

    #[test]
    fn an_empty_share_stays_empty_so_the_server_text_can_supply_it() {
        let mut req = serde_json::json!({ "addr": "a", "server": "smb://nas/Media/Games" });
        split_typed_share(&mut req);
        assert!(req.get("share").is_none() && req.get("start_path").is_none());
        let mut req = serde_json::json!({ "addr": "a", "share": "  ", "start_path": "x" });
        split_typed_share(&mut req);
        assert_eq!(req["share"], "  ");
        assert_eq!(req["start_path"], "x");
    }

    #[test]
    fn a_helper_refusal_names_its_token() {
        let e: anyhow::Error = ps5upload_core::mgmt::MgmtError {
            label: "SMB_SHARES_SAVE".into(),
            status: 1,
            cause: "smb_auth".into(),
        }
        .into();
        assert_eq!(reason_of(&e), "smb_auth");
    }
}
