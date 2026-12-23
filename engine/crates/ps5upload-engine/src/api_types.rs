//! Typed API bodies: the routes that answer a struct from here instead of a `json!` literal, and
//! the one error shape with a stable `code`.
//!
//! Each type derives `ts_rs::TS` in the tests only, and `ts_tests` below writes them all to
//! `client/src/api/generated/engine.ts`, which the client imports instead of a hand-written copy.
//! The same test fails when that file is out of date: run `make api-types` (see API-TYPES.md for
//! how to move a route over).
//!
//! The answers stay what they were: `serde_json` (without `preserve_order`, as here) writes a
//! `json!` object's keys in name order, so the fields below are declared in name order too, and
//! each route has a test that its body is byte for byte the `json!` it replaced.

use serde::Serialize;

use crate::https_serve::HttpsInfo;

// ── GET /api/version ────────────────────────────────────────────────────────────────────────────

/// `GET /api/version`: the engine's version and what it can do.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct EngineVersion {
    pub caps: EngineCaps,
    /// `PS5_ADDR`, when the operator set one: the web UI lists it for a first browser, so the
    /// console the setup named is not typed in again.
    pub default_console: Option<String>,
    /// The web UI over HTTPS (https_serve.rs): its port and the certificate's SHA-256, for the
    /// "Open the secure version" link and Settings. `null` when it is off.
    pub https: Option<HttpsInfo>,
    /// It runs in a container (Docker), so it does not see this computer's files: the desktop app
    /// does not take such an engine on its own port for its own.
    pub in_container: bool,
    pub version: String,
}

/// Capability flags the UI feature-detects.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct EngineCaps {
    /// `POST /api/payload/send` takes `console_path`, a payload stored on the PS5 (#900); the
    /// playlists offer "Add from the PS5…" only then.
    pub payload_console_path: bool,
    /// Desktop only (UnRAR is a helper program, which neither phone app has): the client hides
    /// the .rar option when this is false.
    pub rar: bool,
}

impl EngineVersion {
    /// This engine's answer.
    pub(crate) fn current() -> Self {
        Self {
            caps: EngineCaps {
                payload_console_path: true,
                rar: cfg!(not(any(target_os = "android", target_os = "ios"))),
            },
            default_console: std::env::var("PS5_ADDR")
                .ok()
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty()),
            https: crate::https_serve::info().cloned(),
            in_container: crate::pkg_install::in_container(),
            version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }
}

// ── GET /api/engine/update ──────────────────────────────────────────────────────────────────────

/// `GET /api/engine/update`: whether a newer release is out (engine_update.rs).
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct EngineUpdateCheck {
    pub available: bool,
    pub current: String,
    /// The engine runs in a container: the page shows the `docker compose pull` way to update.
    pub docker: bool,
    /// Why the release list could not be read. Only then; `latest` and `notes` are absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub error: Option<String>,
    /// Who plays through Play Together now: updating ends their game. Read fresh on each call.
    pub friends_playing: Vec<FriendsPlaying>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub latest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub notes: Option<String>,
}

/// One console with friends playing on it.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct FriendsPlaying {
    pub console: String,
    pub friends: Vec<String>,
}

// ── GET / DELETE /api/cache/artwork ─────────────────────────────────────────────────────────────

/// `GET /api/cache/artwork`: what the artwork cache holds on disk.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct ArtworkCacheStats {
    pub bytes: u64,
    pub files: u64,
}

/// `DELETE /api/cache/artwork`: what clearing it freed.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct ArtworkCacheCleared {
    pub freed_bytes: u64,
    /// Always `true`.
    pub ok: bool,
}

// ── Errors ──────────────────────────────────────────────────────────────────────────────────────

// ── GET /api/join/hub-status ────────────────────────────────────────────────────────────────────

/// `GET /api/join/hub-status`: whether the rooms server (the hub in Settings › Play Together)
/// answers and takes this engine (hub_status.rs).
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct HubStatus {
    /// Whose side an `unreachable` is on, when the engine could tell.
    pub cause: Option<HubCause>,
    /// When this was learnt (Unix ms).
    pub checked_at: u64,
    /// A few plain characters for a bug report: `update_app`, `http 503`, the connect error.
    pub detail: Option<String>,
    /// The round trip of the probe's last ask (only when `online` and probed).
    pub ms: Option<u32>,
    pub state: HubState,
    /// The hub's address (`wss://…/ws`).
    pub url: String,
    /// Learnt by the probe, or by a live connection to the hub (an invite, the Rooms list).
    pub via: HubVia,
}

/// The rooms server's state. Stable values.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum HubState {
    /// It answers and takes this engine.
    Online,
    /// No answer, or a broken one (DNS, refused, TLS, timeout, 5xx).
    Unreachable,
    /// It refuses this engine as too old or unknown: update PS5Upload.
    Update,
}

impl HubState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            HubState::Online => "online",
            HubState::Unreachable => "unreachable",
            HubState::Update => "update",
        }
    }
}

/// Whose side an `unreachable` is on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum HubCause {
    /// Our website does not answer either: this computer is offline.
    Internet,
    /// The website answers and the hub does not, or the hub answered with an error.
    Server,
}

/// Where a [`HubStatus`] was learnt.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum HubVia {
    Probe,
    Live,
}

/// What kind of failure an error body is, for a client to word without reading the text.
///
/// Stable: a value is never renamed or reused; a new kind is a new value, and a client that does
/// not know it words the `error` text as before. Sent only where a route says it sends it (so far
/// the console file routes' helper refusals, see [`payload_error`]); every other error body is
/// unchanged.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum ApiErrorCode {
    /// The PS5 helper refused the call (`payload rejected <LABEL>: <reason>`). The reason token
    /// in the text says why.
    PayloadRejected,
    /// No helper answers on the console, or one too old for this app.
    HelperNotAva1,
    /// The console has not accepted this app yet.
    NotPaired,
    /// The console is in rest mode.
    ConsoleRestMode,
    /// The console did not answer at all.
    Ava1Unreachable,
}

impl ApiErrorCode {
    /// The code for an engine error, when it has one: a [`MgmtError`] (a helper refusal, or a
    /// call refused because the console cannot be used) names its kind by the token its cause
    /// leads with. Anything else (a dropped connection, a bad request) has none yet.
    ///
    /// [`MgmtError`]: ps5upload_core::mgmt::MgmtError
    pub(crate) fn of(e: &anyhow::Error) -> Option<Self> {
        use ps5upload_core::mgmt;
        e.downcast_ref::<mgmt::MgmtError>()?;
        Some(match mgmt::error_token(e).as_deref() {
            Some(mgmt::HELPER_NOT_AVA1) => Self::HelperNotAva1,
            Some(mgmt::NOT_PAIRED) => Self::NotPaired,
            Some(mgmt::CONSOLE_REST_MODE) => Self::ConsoleRestMode,
            Some(mgmt::AVA1_UNREACHABLE) => Self::Ava1Unreachable,
            _ => Self::PayloadRejected,
        })
    }
}

/// An error body with a code: `{ error, code, detail? }`. `error` is the text the route always
/// sent (clients that do not read `code` show it as before).
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct ApiError {
    pub code: ApiErrorCode,
    /// More about it, for a log or a report. Not sent by any route yet: the desktop app's
    /// commands read a body with keys other than `error` and `code` as raw JSON, so a route
    /// that adds it must check those first.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub detail: Option<String>,
    /// The message, as the route always sent it.
    #[serde(rename = "error")]
    pub message: String,
}

/// The error answer of a route that calls the helper: `{ error }` as before, with `code` added
/// when the error has one ([`ApiErrorCode::of`]). The text is `{e:#}`, unchanged.
pub(crate) fn payload_error(
    status: axum::http::StatusCode,
    e: &anyhow::Error,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let message = format!("{e:#}");
    match ApiErrorCode::of(e) {
        Some(code) => (
            status,
            axum::Json(ApiError {
                code,
                detail: None,
                message,
            }),
        )
            .into_response(),
        None => crate::json_err(status, message).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ps5upload_core::mgmt::{self, MgmtError};

    /// The typed body, written as text, is the `json!` it replaced, byte for byte.
    fn same_bytes<T: Serialize>(typed: &T, old: serde_json::Value) {
        assert_eq!(
            serde_json::to_string(typed).unwrap(),
            serde_json::to_string(&old).unwrap()
        );
    }

    #[test]
    fn version_is_the_json_it_replaced() {
        let https = HttpsInfo {
            names: vec!["localhost".into(), "192.168.1.9".into()],
            port: 8443,
            sha256: "AB:CD".into(),
        };
        for (default_console, https) in
            [(None, None), (Some("192.168.1.5".to_string()), Some(https))]
        {
            let v = EngineVersion {
                caps: EngineCaps {
                    payload_console_path: true,
                    rar: true,
                },
                default_console: default_console.clone(),
                https: https.clone(),
                in_container: false,
                version: "13.1.1".into(),
            };
            // The handler's body before it was typed (lib.rs `engine_version`).
            same_bytes(
                &v,
                serde_json::json!({
                    "version": "13.1.1",
                    "caps": { "rar": true, "payload_console_path": true },
                    "default_console": default_console,
                    "https": https,
                    "in_container": false,
                }),
            );
        }
        let now = serde_json::to_value(EngineVersion::current()).unwrap();
        assert_eq!(now["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(now["caps"]["payload_console_path"], true);
    }

    #[test]
    fn update_check_is_the_json_it_replaced() {
        let friends = vec![FriendsPlaying {
            console: "10.0.0.2".into(),
            friends: vec!["Lee".into()],
        }];
        let ok = EngineUpdateCheck {
            available: true,
            current: "13.1.0".into(),
            docker: false,
            error: None,
            friends_playing: friends.clone(),
            latest: Some("13.1.1".into()),
            notes: Some("Fixes".into()),
        };
        // engine_update.rs before it was typed: the cached answer, then `friends_playing` added.
        let mut old = serde_json::json!({
            "current": "13.1.0",
            "latest": "13.1.1",
            "available": true,
            "notes": "Fixes",
            "docker": false,
        });
        old["friends_playing"] = serde_json::json!([{ "console": "10.0.0.2", "friends": ["Lee"] }]);
        same_bytes(&ok, old);

        let failed = EngineUpdateCheck {
            available: false,
            current: "13.1.0".into(),
            docker: true,
            error: Some("fetching the release list: offline".into()),
            friends_playing: vec![],
            latest: None,
            notes: None,
        };
        let mut old = serde_json::json!({
            "current": "13.1.0", "available": false, "docker": true,
            "error": "fetching the release list: offline",
        });
        old["friends_playing"] = serde_json::json!([]);
        same_bytes(&failed, old);
    }

    #[test]
    fn artwork_cache_bodies_are_the_json_they_replaced() {
        same_bytes(
            &ArtworkCacheStats {
                bytes: 5_000_000_000,
                files: 12,
            },
            serde_json::json!({ "files": 12u64, "bytes": 5_000_000_000u64 }),
        );
        same_bytes(
            &ArtworkCacheCleared {
                freed_bytes: 77,
                ok: true,
            },
            serde_json::json!({ "ok": true, "freed_bytes": 77u64 }),
        );
    }

    fn refusal(cause: &str) -> anyhow::Error {
        MgmtError {
            label: "FS_LIST_DIR(/data/x)".into(),
            status: 3,
            cause: cause.into(),
        }
        .into()
    }

    #[test]
    fn a_helper_refusal_names_its_kind() {
        let cases = [
            (
                refusal("fs_list_dir_opendir_errno_13"),
                ApiErrorCode::PayloadRejected,
            ),
            (refusal("kill_failed"), ApiErrorCode::PayloadRejected),
            (
                mgmt::helper_not_ava1("FS_MKDIR"),
                ApiErrorCode::HelperNotAva1,
            ),
            (
                mgmt::console_unusable("FS_MKDIR", mgmt::NOT_PAIRED, mgmt::NOT_PAIRED_MESSAGE),
                ApiErrorCode::NotPaired,
            ),
            (
                mgmt::console_unusable(
                    "FS_MKDIR",
                    mgmt::CONSOLE_REST_MODE,
                    mgmt::CONSOLE_REST_MODE_MESSAGE,
                ),
                ApiErrorCode::ConsoleRestMode,
            ),
            (
                mgmt::console_unusable(
                    "FS_MKDIR",
                    mgmt::AVA1_UNREACHABLE,
                    mgmt::CONSOLE_NOT_ANSWERING_MESSAGE,
                ),
                ApiErrorCode::Ava1Unreachable,
            ),
        ];
        for (e, code) in cases {
            assert_eq!(ApiErrorCode::of(&e), Some(code), "{e:#}");
            // Through a context layer too, as a handler's `?` may add one.
            let wrapped = e.context("listing /data/x");
            assert_eq!(ApiErrorCode::of(&wrapped), Some(code), "{wrapped:#}");
        }
        // Not a helper refusal: no code, so the body stays `{ error }`.
        assert_eq!(
            ApiErrorCode::of(&anyhow::anyhow!(
                "connect to 192.168.1.5:9120: Connection refused"
            )),
            None
        );
        assert_eq!(
            ApiErrorCode::of(&anyhow::anyhow!("not_paired: looks like a token")),
            None
        );
    }

    async fn body_of(r: axum::response::Response) -> (u16, String) {
        let status = r.status().as_u16();
        let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        (status, String::from_utf8(bytes.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn a_payload_error_keeps_its_text_and_adds_the_code() {
        use axum::http::StatusCode;
        let e = refusal("fs_list_dir_opendir_errno_13");
        let (status, body) = body_of(payload_error(StatusCode::BAD_GATEWAY, &e)).await;
        assert_eq!(status, 502);
        assert_eq!(
            body,
            r#"{"code":"payload_rejected","error":"payload rejected FS_LIST_DIR(/data/x): fs_list_dir_opendir_errno_13"}"#
        );
        // Exactly `error` and `code`: the desktop commands and the browser shim read such a body
        // as its `error` text, as they read `{ error }` before.
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 2);

        // No code: the body the route always sent.
        let plain = anyhow::anyhow!("timed out");
        let (status, body) = body_of(payload_error(StatusCode::NOT_FOUND, &plain)).await;
        assert_eq!((status, body.as_str()), (404, r#"{"error":"timed out"}"#));
    }
}

/// `client/src/api/generated/engine.ts`, from the types above. `cargo test -p ps5upload-engine
/// api_types` checks it; `make api-types` (`PS5UPLOAD_WRITE_API_TYPES=1`) writes it.
#[cfg(test)]
mod ts_tests {
    use super::*;
    use ts_rs::{Config, TS};

    /// Every exported type, in the order the file lists them. A type a listed one uses must be
    /// listed too (the file has no imports).
    fn declarations(cfg: &Config) -> Vec<String> {
        vec![
            EngineVersion::decl(cfg),
            EngineCaps::decl(cfg),
            HttpsInfo::decl(cfg),
            EngineUpdateCheck::decl(cfg),
            FriendsPlaying::decl(cfg),
            ArtworkCacheStats::decl(cfg),
            ArtworkCacheCleared::decl(cfg),
            ApiError::decl(cfg),
            ApiErrorCode::decl(cfg),
            HubStatus::decl(cfg),
            HubState::decl(cfg),
            HubCause::decl(cfg),
            HubVia::decl(cfg),
        ]
    }

    fn render() -> String {
        // Sizes and counts are plain numbers in JSON and in the app: `u64` is `number`, not
        // `bigint` (no value the API sends is past 2^53).
        let cfg = Config::new().with_large_int("number");
        let mut out = String::from(
            "// Generated from engine/crates/ps5upload-engine/src/api_types.rs by ts-rs. Do not edit:\n\
             // change the Rust type, then run `make api-types`. See engine/crates/ps5upload-engine/API-TYPES.md.\n",
        );
        for decl in declarations(&cfg) {
            out.push('\n');
            out.push_str("export ");
            out.push_str(decl.trim());
            out.push('\n');
        }
        out
    }

    fn target() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../client/src/api/generated/engine.ts")
    }

    #[test]
    fn generated_typescript_is_fresh() {
        let want = render();
        let path = target();
        if std::env::var("PS5UPLOAD_WRITE_API_TYPES").as_deref() == Ok("1") {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, &want).unwrap();
            return;
        }
        let have = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            have == want,
            "{} is out of date with api_types.rs: run `make api-types` and commit the result",
            path.display()
        );
    }
}
