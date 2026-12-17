//! The `/api/prowlarr/*` routes. Every handler answers JSON; errors are `{ok: false, error,
//! reason}` with a status the app can act on (400 for what the user can fix in the form, 502
//! for Prowlarr not answering, 409 for a grab Prowlarr's download client refused).

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use super::client::{self, Client, Release, SearchQuery};
use super::watch::RunError;
use super::{Patch, ProwlarrState, UpdateError};

pub(crate) fn router(state: ProwlarrState) -> Router {
    Router::new()
        .route(
            "/api/prowlarr/settings",
            get(get_settings).put(put_settings),
        )
        .route("/api/prowlarr/test", post(post_test))
        .route("/api/prowlarr/search", get(get_search))
        .route("/api/prowlarr/grab", post(post_grab))
        .route("/api/prowlarr/imports", get(get_imports))
        .route("/api/prowlarr/imports/scan", post(post_scan))
        .route("/api/prowlarr/imports/{id}/run", post(post_run))
        .route("/api/prowlarr/imports/{id}/remove", post(post_remove))
        .route("/api/prowlarr/cleanup", post(post_cleanup))
        .with_state(state)
}

fn error(status: StatusCode, reason: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({ "ok": false, "error": message.into(), "reason": reason })),
    )
        .into_response()
}

/// A Prowlarr call that did not work, as an answer the app can show.
fn upstream_error(e: client::ApiError) -> Response {
    let (status, reason) = match e.status {
        None => (StatusCode::BAD_GATEWAY, "prowlarr_unreachable"),
        Some(401 | 403) => (StatusCode::BAD_GATEWAY, "prowlarr_auth"),
        Some(404) => (StatusCode::NOT_FOUND, "prowlarr_not_found"),
        Some(409) => (StatusCode::CONFLICT, "prowlarr_conflict"),
        Some(_) => (StatusCode::BAD_GATEWAY, "prowlarr_error"),
    };
    let message = match e.status {
        Some(401 | 403) => format!("Prowlarr refused the API key: {}", e.message),
        _ => e.message,
    };
    (
        status,
        Json(json!({
            "ok": false,
            "error": message,
            "reason": reason,
            "upstream_status": e.status,
        })),
    )
        .into_response()
}

/// `GET /api/prowlarr/settings` — `{settings, status}`: the URL, whether an API key is saved
/// (`has_api_key`, never the key), watch folder, console and upload choices, and whether the
/// watcher is running.
async fn get_settings(State(state): State<ProwlarrState>) -> Response {
    Json(state.view()).into_response()
}

/// `PUT /api/prowlarr/settings` — change any of the settings (`url`, `api_key`, `watch_folder`,
/// `auto_install`, `default_console`, `non_pkg_action`, `upload_dest`, `min_seeders`,
/// `delete_after_install`, `delete_extracted_after_install`); `api_key: ""` removes the saved
/// key. Answers the new `{settings, status}`.
async fn put_settings(State(state): State<ProwlarrState>, Json(patch): Json<Patch>) -> Response {
    match state.update(patch) {
        Ok(view) => Json(view).into_response(),
        Err(UpdateError::Invalid(message)) => {
            error(StatusCode::BAD_REQUEST, "bad_request", message)
        }
        Err(UpdateError::Unsaveable(message)) => {
            error(StatusCode::SERVICE_UNAVAILABLE, "not_saved", message)
        }
    }
}

#[derive(Debug, Default, Deserialize)]
struct TestBody {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    api_key: Option<String>,
}

/// `POST /api/prowlarr/test` — ask Prowlarr for its version, indexers and download clients
/// (with unsaved `url`/`api_key` from the form when sent); answers `{ok, app_name, version,
/// indexers, download_clients, warnings}`. Each download client carries its category, so the
/// app can say which folder to watch; warnings name what would keep a grab from landing there.
async fn post_test(State(state): State<ProwlarrState>, body: Option<Json<TestBody>>) -> Response {
    let body = body.map(|Json(body)| body).unwrap_or_default();
    let (url, key) = match state.connection(body.url.as_deref(), body.api_key.as_deref()) {
        Ok(connection) => connection,
        Err(message) => return error(StatusCode::BAD_REQUEST, "prowlarr_not_configured", message),
    };
    let result = tokio::task::spawn_blocking(move || {
        let client = Client::new(&url, &key);
        client::probe(&client)
    })
    .await;
    match result {
        Ok(Ok(view)) => Json(view).into_response(),
        Ok(Err(e)) => upstream_error(e),
        Err(e) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("the Prowlarr check did not finish: {e}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct SearchParams {
    #[serde(default)]
    query: String,
    #[serde(default)]
    categories: Option<String>,
    #[serde(default)]
    indexers: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    offset: Option<usize>,
}

/// Comma-separated ids (`12,13`); empty means none.
fn parse_ids(raw: Option<&str>) -> Result<Vec<i64>, String> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for part in raw.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let id = part
            .parse::<i64>()
            .map_err(|_| format!("not a number: {part}"))?;
        if id < 0 {
            return Err(format!("not a valid id: {id}"));
        }
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

/// `GET /api/prowlarr/search?query=&categories=&indexers=&limit=&offset=` — search every
/// Prowlarr indexer. `categories` and `indexers` are comma-separated ids; `limit` is 1–300
/// (default 100). Releases are normalized (no proxy links with the API key), those under the
/// `min_seeders` setting are left out, and the rest are sorted by seeders, then newest first;
/// `offset` and `limit` page through that order. Answers `{releases, total}`.
async fn get_search(
    State(state): State<ProwlarrState>,
    Query(params): Query<SearchParams>,
) -> Response {
    let query = params.query.trim().to_string();
    if query.is_empty() {
        return error(StatusCode::BAD_REQUEST, "bad_request", "query is required");
    }
    let categories = match parse_ids(params.categories.as_deref()) {
        Ok(ids) => ids,
        Err(message) => {
            return error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                format!("categories: {message}"),
            )
        }
    };
    let indexers = match parse_ids(params.indexers.as_deref()) {
        Ok(ids) => ids,
        Err(message) => {
            return error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                format!("indexers: {message}"),
            )
        }
    };
    let (url, key) = match state.connection(None, None) {
        Ok(connection) => connection,
        Err(message) => return error(StatusCode::BAD_REQUEST, "prowlarr_not_configured", message),
    };
    let min_seeders = state.lock().settings.min_seeders;
    let limit = params.limit.unwrap_or(100).clamp(1, 300);
    let offset = params.offset.unwrap_or(0);

    let result = tokio::task::spawn_blocking(move || -> Result<Value, client::ApiError> {
        let client = Client::new(&url, &key);
        // Prowlarr's own limit/offset paging is best-effort across indexers; the engine sorts
        // and pages the whole answer itself, so it is asked for the full list.
        let raw = client.search(&SearchQuery {
            query,
            categories,
            indexers,
            limit: 0,
            offset: 0,
        })?;
        let mut releases: Vec<Release> = raw.iter().filter_map(client::normalize_release).collect();
        if min_seeders > 0 {
            let min = i64::from(min_seeders);
            releases.retain(|release| release.seeders.unwrap_or(0) >= min);
        }
        releases.sort_by(|a, b| {
            let sa = a.seeders.unwrap_or(-1);
            let sb = b.seeders.unwrap_or(-1);
            sb.cmp(&sa)
                .then_with(|| b.publish_date.cmp(&a.publish_date))
                .then_with(|| a.title.cmp(&b.title))
        });
        let total = releases.len();
        let page: Vec<Release> = releases.into_iter().skip(offset).take(limit).collect();
        Ok(json!({ "releases": page, "total": total }))
    })
    .await;
    match result {
        Ok(Ok(view)) => Json(view).into_response(),
        Ok(Err(e)) => upstream_error(e),
        Err(e) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("the search did not finish: {e}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct GrabBody {
    indexer_id: i64,
    #[serde(default)]
    guid: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    indexer: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    protocol: String,
}

/// `POST /api/prowlarr/grab` `{indexer_id, guid, title?}` — grab a release from the search
/// results: Prowlarr sends it to its download client, which saves it into its category's
/// folder, which the watcher then picks up. Prowlarr keeps a release only 30 minutes after a
/// search (`404`): with `title` the engine searches once more and tries the grab again.
async fn post_grab(State(state): State<ProwlarrState>, Json(body): Json<GrabBody>) -> Response {
    let guid = body.guid.trim().to_string();
    if body.indexer_id <= 0 || guid.is_empty() {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "indexer_id and guid are required",
        );
    }
    let (url, key) = match state.connection(None, None) {
        Ok(connection) => connection,
        Err(message) => return error(StatusCode::BAD_REQUEST, "prowlarr_not_configured", message),
    };
    let title = body.title.trim().to_string();
    let title_opt = (!title.is_empty()).then(|| title.clone());
    let indexer_id = body.indexer_id;
    let guid_for_task = guid.clone();
    let result = tokio::task::spawn_blocking(move || {
        let client = Client::new(&url, &key);
        client.grab(indexer_id, &guid_for_task, title_opt.as_deref())
    })
    .await;
    match result {
        Ok(Ok(())) => {
            crate::log_info!(
                "prowlarr: grabbed \"{}\" (indexer {indexer_id})",
                if title.is_empty() { &guid } else { &title }
            );
            state.record_grab(&title, &body.indexer, body.size, &body.protocol, &guid);
            Json(json!({ "ok": true })).into_response()
        }
        Ok(Err(e)) => upstream_error(e),
        Err(e) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("the grab did not finish: {e}"),
        ),
    }
}

/// `GET /api/prowlarr/imports` — `{items: [...]}`: what the watcher found in the watch folder
/// and where it is (ready, queued, done, failed, ignored), newest first.
async fn get_imports(State(state): State<ProwlarrState>) -> Response {
    Json(state.imports_view()).into_response()
}

/// `POST /api/prowlarr/imports/scan` — look at the watch folder now instead of waiting for
/// the next pass; answers the same `{items: [...]}` as `GET /api/prowlarr/imports`.
async fn post_scan(State(state): State<ProwlarrState>) -> Response {
    state.tick().await;
    Json(state.imports_view()).into_response()
}

#[derive(Debug, Default, Deserialize)]
struct RunBody {
    #[serde(default)]
    console: Option<String>,
    #[serde(default)]
    dest: Option<String>,
    /// For retrying a failed archive unpack: a RAR password.
    #[serde(default)]
    password: Option<String>,
}

/// `POST /api/prowlarr/imports/{id}/run` `{console?, dest?, password?}` — queue one import
/// now: a `.pkg` is installed on `console` (default: the default console), other content is
/// uploaded to `dest` (default: `upload_dest`). On a failed archive it unpacks it again, with
/// `password` when the RAR is encrypted. Answers `{ok: true, item}` with the item now queued
/// (or, for an archive, unpacked).
async fn post_run(
    State(state): State<ProwlarrState>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<RunBody>>,
) -> Response {
    let body = body.map(|Json(body)| body).unwrap_or_default();
    match state
        .run_import(&id, body.console, body.dest, body.password.as_deref())
        .await
    {
        Ok(item) => Json(json!({ "ok": true, "item": item })).into_response(),
        Err(RunError::NotFound(message)) => error(StatusCode::NOT_FOUND, "not_found", message),
        Err(RunError::Bad(message)) => error(StatusCode::BAD_REQUEST, "bad_request", message),
        Err(RunError::Conflict(message)) => error(StatusCode::CONFLICT, "conflict", message),
        Err(RunError::Queue(message)) => error(StatusCode::BAD_GATEWAY, "queue_error", message),
    }
}

#[derive(Debug, Default, Deserialize)]
struct RemoveBody {
    /// Delete the item's file or folder too (inside the watch folder); off: only forget it.
    #[serde(default)]
    delete_files: bool,
}

/// `POST /api/prowlarr/imports/{id}/remove` `{delete_files?}` — forget an import. With
/// `delete_files: true` its file or folder is deleted as well (only inside the watch folder),
/// and for an archive its unpacked copy under `.extracted` with the items that came from it.
/// A queued or unpacking item is refused (`409`).
async fn post_remove(
    State(state): State<ProwlarrState>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<RemoveBody>>,
) -> Response {
    let body = body.map(|Json(body)| body).unwrap_or_default();
    match state.remove_import(&id, body.delete_files).await {
        Ok(view) => Json(view).into_response(),
        Err(RunError::NotFound(message)) => error(StatusCode::NOT_FOUND, "not_found", message),
        Err(RunError::Bad(message)) => error(StatusCode::BAD_REQUEST, "bad_request", message),
        Err(RunError::Conflict(message)) => error(StatusCode::CONFLICT, "conflict", message),
        Err(RunError::Queue(message)) => error(StatusCode::BAD_GATEWAY, "queue_error", message),
    }
}

/// `POST /api/prowlarr/cleanup` — delete the unpacked `.extracted` copies of archives whose
/// packages are all finished (done, ignored or no longer listed). Archive files and downloads
/// are kept. Answers `{ok, removed}` with how many folders were deleted.
async fn post_cleanup(State(state): State<ProwlarrState>) -> Response {
    match state.cleanup_extracted().await {
        Ok(view) => Json(view).into_response(),
        Err(RunError::NotFound(message)) => error(StatusCode::NOT_FOUND, "not_found", message),
        Err(RunError::Bad(message)) => error(StatusCode::BAD_REQUEST, "bad_request", message),
        Err(RunError::Conflict(message)) => error(StatusCode::CONFLICT, "conflict", message),
        Err(RunError::Queue(message)) => error(StatusCode::BAD_GATEWAY, "queue_error", message),
    }
}
