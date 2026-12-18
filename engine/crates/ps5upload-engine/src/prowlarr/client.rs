//! The Prowlarr API, as much of it as the integration uses: `/api/v1/system/status`,
//! `/api/v1/indexer`, `/api/v1/downloadclient`, `/api/v1/search` (GET to search, POST to grab).
//!
//! Every call carries the API key in `X-Api-Key`, never in a URL the engine logs. Prowlarr's
//! search answer has proxy `downloadUrl`/`magnetUrl` links with the key in them; those are
//! dropped when a release is normalized and never reach the app.

use std::io::Read;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const GLOBAL_TIMEOUT: Duration = Duration::from_secs(60);
/// The largest answer read: a broad search across many indexers is a few MB at most.
const MAX_BODY: u64 = 16 * 1024 * 1024;

/// A Prowlarr call that did not work. `status` is Prowlarr's HTTP status when it answered.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ApiError {
    pub(crate) status: Option<u16>,
    pub(crate) message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl ApiError {
    fn unreachable(e: impl std::fmt::Display) -> Self {
        Self {
            status: None,
            message: format!("Prowlarr did not answer: {e}"),
        }
    }
}

/// A small blocking client: one Prowlarr server and its API key.
pub(crate) struct Client {
    agent: ureq::Agent,
    base: String,
    key: String,
}

impl Client {
    pub(crate) fn new(base: &str, key: &str) -> Self {
        let agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_global(Some(GLOBAL_TIMEOUT))
            .user_agent("ps5upload")
            .build()
            .into();
        Self {
            agent,
            base: base.trim().trim_end_matches('/').to_string(),
            key: key.trim().to_string(),
        }
    }

    fn get(&self, path: &str) -> Result<Value, ApiError> {
        let url = format!("{}{path}", self.base);
        let response = self
            .agent
            .get(&url)
            .header("X-Api-Key", &self.key)
            .header("accept", "application/json")
            .call()
            .map_err(ApiError::unreachable)?;
        read_response(response)
    }

    fn post(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        let url = format!("{}{path}", self.base);
        let bytes = serde_json::to_vec(body).map_err(|e| ApiError {
            status: None,
            message: format!("could not encode the request: {e}"),
        })?;
        let response = self
            .agent
            .post(&url)
            .header("X-Api-Key", &self.key)
            .header("accept", "application/json")
            .header("content-type", "application/json")
            .send(&bytes)
            .map_err(ApiError::unreachable)?;
        read_response(response)
    }

    /// `/api/v1/system/status`: the version and the application's name.
    pub(crate) fn status(&self) -> Result<SystemStatus, ApiError> {
        let value = self.get("/api/v1/system/status")?;
        Ok(SystemStatus {
            version: string_at(&value, "version"),
            app_name: string_at(&value, "appName"),
        })
    }

    /// `/api/v1/indexer`: every indexer, enabled or not.
    pub(crate) fn indexers(&self) -> Result<Vec<Indexer>, ApiError> {
        let value = self.get("/api/v1/indexer")?;
        let Value::Array(items) = value else {
            return Err(ApiError {
                status: None,
                message: "Prowlarr's indexer list was not a list".to_string(),
            });
        };
        Ok(items
            .iter()
            .filter_map(|item| {
                let id = item.get("id")?.as_i64()?;
                Some(Indexer {
                    id,
                    name: string_at(item, "name"),
                    enable: item.get("enable").and_then(Value::as_bool).unwrap_or(false),
                    protocol: string_at(item, "protocol"),
                    download_client_id: item
                        .get("downloadClientId")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                })
            })
            .collect())
    }

    /// `/api/v1/downloadclient`: the download clients and the category each one uses.
    pub(crate) fn download_clients(&self) -> Result<Vec<DownloadClient>, ApiError> {
        let value = self.get("/api/v1/downloadclient")?;
        let Value::Array(items) = value else {
            return Err(ApiError {
                status: None,
                message: "Prowlarr's download client list was not a list".to_string(),
            });
        };
        Ok(items
            .iter()
            .filter_map(|item| {
                let id = item.get("id")?.as_i64()?;
                let category = item
                    .get("fields")
                    .and_then(Value::as_array)
                    .and_then(|fields| {
                        fields.iter().find_map(|field| {
                            (field.get("name").and_then(Value::as_str) == Some("category"))
                                .then(|| field.get("value").and_then(Value::as_str).unwrap_or(""))
                                .map(str::to_string)
                        })
                    })
                    .filter(|c| !c.is_empty());
                Some(DownloadClient {
                    id,
                    name: string_at(item, "name"),
                    enable: item.get("enable").and_then(Value::as_bool).unwrap_or(false),
                    implementation: string_at(item, "implementation"),
                    protocol: string_at(item, "protocol"),
                    priority: item.get("priority").and_then(Value::as_i64).unwrap_or(1) as i32,
                    category,
                })
            })
            .collect())
    }

    /// `/api/v1/health`: what Prowlarr itself says is wrong (an indexer failing, a download
    /// client it cannot reach). Best effort: an older Prowlarr without the route answers 404 and
    /// the connection test just has no health lines.
    pub(crate) fn health(&self) -> Result<Vec<Value>, ApiError> {
        let value = self.get("/api/v1/health")?;
        Ok(match value {
            Value::Array(items) => items,
            _ => Vec::new(),
        })
    }

    /// `/api/v1/search?type=search`: Prowlarr's search, raw release objects.
    pub(crate) fn search(&self, query: &SearchQuery) -> Result<Vec<Value>, ApiError> {
        let mut path = format!(
            "/api/v1/search?type=search&query={}",
            percent_encode(&query.query)
        );
        for category in &query.categories {
            path.push_str(&format!("&categories={category}"));
        }
        for indexer in &query.indexers {
            path.push_str(&format!("&indexerIds={indexer}"));
        }
        if query.limit > 0 {
            path.push_str(&format!("&limit={}", query.limit));
        }
        if query.offset > 0 {
            path.push_str(&format!("&offset={}", query.offset));
        }
        let value = self.get(&path)?;
        match value {
            Value::Array(items) => Ok(items),
            other => Err(ApiError {
                status: None,
                message: format!(
                    "Prowlarr's search answer was not a list ({})",
                    match &other {
                        Value::Null => "empty".to_string(),
                        Value::Object(_) => "an object".to_string(),
                        _ => "unexpected".to_string(),
                    }
                ),
            }),
        }
    }

    /// Grabs a release by asking Prowlarr to send it to its download client (`POST
    /// /api/v1/search` with the release's `indexerId` and `guid`). Prowlarr picks the client and
    /// its category. Prowlarr remembers a search's releases for 30 minutes; when that has run
    /// out (404) and a title is known, the search is made once more and the grab tried again.
    pub(crate) fn grab(
        &self,
        indexer_id: i64,
        guid: &str,
        title: Option<&str>,
    ) -> Result<(), ApiError> {
        let body = json!({ "indexerId": indexer_id, "guid": guid });
        match self.post("/api/v1/search", &body) {
            Ok(_) => Ok(()),
            Err(error) if error.status == Some(404) => {
                let Some(title) = title.map(str::trim).filter(|t| !t.is_empty()) else {
                    return Err(error);
                };
                let hits = self.search(&SearchQuery {
                    query: title.to_string(),
                    ..SearchQuery::default()
                })?;
                let still_there = hits.iter().any(|hit| {
                    hit.get("guid").and_then(Value::as_str) == Some(guid)
                        && hit.get("indexerId").and_then(Value::as_i64) == Some(indexer_id)
                });
                if !still_there {
                    return Err(ApiError {
                        status: Some(404),
                        message: "Prowlarr no longer has that release: search again and grab it \
                                  from the fresh results"
                            .to_string(),
                    });
                }
                self.post("/api/v1/search", &body).map(|_| ())
            }
            Err(error) => Err(error),
        }
    }
}

fn read_response(response: ureq::http::Response<ureq::Body>) -> Result<Value, ApiError> {
    let status = response.status().as_u16();
    let mut text = String::new();
    response
        .into_body()
        .into_reader()
        .take(MAX_BODY)
        .read_to_string(&mut text)
        .map_err(|e| ApiError {
            status: Some(status),
            message: format!("could not read Prowlarr's answer: {e}"),
        })?;
    if status >= 400 {
        let message =
            error_message(&text).unwrap_or_else(|| format!("Prowlarr answered HTTP {status}"));
        return Err(ApiError {
            status: Some(status),
            message,
        });
    }
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text).map_err(|e| ApiError {
        status: Some(status),
        message: format!("Prowlarr's answer was not JSON: {e}"),
    })
}

/// The most useful words in an error body: Prowlarr's own `message`, else `error`, else the
/// body shortened (never the API key: it is not in an error body, and the URL is not included).
fn error_message(body: &str) -> Option<String> {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        for key in ["message", "errorMessage", "error"] {
            if let Some(text) = value.get(key).and_then(Value::as_str) {
                let text = text.trim();
                if !text.is_empty() {
                    return Some(text.chars().take(300).collect());
                }
            }
        }
        if let Some(errors) = value.get("errors").and_then(Value::as_object) {
            let parts: Vec<String> = errors
                .values()
                .flat_map(|v| v.as_array().into_iter().flatten())
                .filter_map(Value::as_str)
                .map(str::to_string)
                .take(3)
                .collect();
            if !parts.is_empty() {
                return Some(parts.join("; ").chars().take(300).collect());
            }
        }
    }
    let trimmed = body.trim();
    (!trimmed.is_empty()).then(|| trimmed.chars().take(300).collect())
}

fn string_at(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// Percent-encodes a query value: everything but `A-Z a-z 0-9 - . _ ~`.
pub(crate) fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct SystemStatus {
    pub(crate) version: String,
    pub(crate) app_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct Indexer {
    pub(crate) id: i64,
    pub(crate) name: String,
    pub(crate) enable: bool,
    pub(crate) protocol: String,
    /// The download client this indexer is pinned to in Prowlarr (0 = Prowlarr's default).
    pub(crate) download_client_id: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct DownloadClient {
    pub(crate) id: i64,
    pub(crate) name: String,
    pub(crate) enable: bool,
    pub(crate) implementation: String,
    pub(crate) protocol: String,
    /// Prowlarr's priority: lower numbers are tried first for indexers with no pinned client.
    pub(crate) priority: i32,
    pub(crate) category: Option<String>,
}

/// One indexer category, flattened from Prowlarr's nested `categories` list. Prowlarr sends
/// some with only an id (site categories): `name` is then empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Category {
    pub(crate) id: i64,
    #[serde(default)]
    pub(crate) name: String,
}

/// A search result, normalized: no proxy links (they carry the API key), only what the app
/// shows and what a grab needs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Release {
    pub(crate) guid: String,
    pub(crate) title: String,
    pub(crate) indexer_id: i64,
    pub(crate) indexer: String,
    pub(crate) size: u64,
    #[serde(default)]
    pub(crate) seeders: Option<i64>,
    #[serde(default)]
    pub(crate) leechers: Option<i64>,
    #[serde(default)]
    pub(crate) publish_date: Option<String>,
    #[serde(default)]
    pub(crate) protocol: String,
    #[serde(default)]
    pub(crate) categories: Vec<Category>,
    #[serde(default)]
    pub(crate) info_url: Option<String>,
}

/// What a search asks Prowlarr.
#[derive(Debug, Clone, Default)]
pub(crate) struct SearchQuery {
    pub(crate) query: String,
    pub(crate) categories: Vec<i64>,
    pub(crate) indexers: Vec<i64>,
    pub(crate) limit: usize,
    pub(crate) offset: usize,
}

/// Turns one Prowlarr release object into a [`Release`]. `None` when it has no title or guid
/// (nothing could be shown or grabbed).
pub(crate) fn normalize_release(value: &Value) -> Option<Release> {
    let guid = value.get("guid")?.as_str()?.trim().to_string();
    if guid.is_empty() {
        return None;
    }
    let title = value.get("title")?.as_str()?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let indexer_id = value.get("indexerId")?.as_i64()?;
    let mut categories = Vec::new();
    collect_categories(value.get("categories"), &mut categories);
    Some(Release {
        guid,
        title,
        indexer_id,
        indexer: string_at(value, "indexer"),
        size: value.get("size").and_then(Value::as_u64).unwrap_or(0),
        seeders: value.get("seeders").and_then(Value::as_i64),
        leechers: value.get("leechers").and_then(Value::as_i64),
        publish_date: value
            .get("publishDate")
            .and_then(Value::as_str)
            .map(str::to_string),
        protocol: string_at(value, "protocol"),
        categories,
        info_url: value
            .get("infoUrl")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    })
}

fn collect_categories(value: Option<&Value>, out: &mut Vec<Category>) {
    let Some(Value::Array(items)) = value else {
        return;
    };
    for item in items {
        let Some(id) = item.get("id").and_then(Value::as_i64) else {
            continue;
        };
        let name = string_at(item, "name");
        if !out.iter().any(|c| c.id == id && c.name == name) {
            out.push(Category { id, name });
        }
        collect_categories(item.get("subCategories"), out);
    }
}

/// What `/api/prowlarr/test` answers: the live Prowlarr, its indexers and download clients
/// (each with the category it saves into, so the app can say which folder to watch).
pub(crate) fn probe(client: &Client) -> Result<Value, ApiError> {
    let status = client.status()?;
    let indexers = client.indexers()?;
    let download_clients = client.download_clients()?;
    let mut warnings = Vec::new();
    // What Prowlarr itself reports as wrong (its own health checks: a broken indexer or
    // download client). Missing on an older Prowlarr: no lines then.
    if let Ok(items) = client.health() {
        for item in items.iter().take(5) {
            let level = item.get("type").and_then(Value::as_str).unwrap_or("");
            let message = item
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if !message.is_empty() && matches!(level, "warning" | "error") {
                warnings.push(format!("Prowlarr reports: {message}"));
            }
        }
    }
    let enabled_indexers = indexers.iter().filter(|i| i.enable).count();
    if enabled_indexers == 0 {
        warnings.push("Prowlarr has no enabled indexers.".to_string());
    }
    let enabled_clients: Vec<&DownloadClient> =
        download_clients.iter().filter(|c| c.enable).collect();
    if enabled_clients.is_empty() {
        warnings.push(
            "Prowlarr has no enabled download client: a grab has nowhere to send the release."
                .to_string(),
        );
    }
    // Prowlarr sends a grab to the download client set on that indexer in Prowlarr, or to its
    // default (priority) client when the indexer has none. Only the clients grabs can actually
    // land in decide which categories the watch folders need.
    let mut used_categories: Vec<String> = Vec::new();
    let mut used_clients: Vec<String> = Vec::new();
    for indexer in indexers.iter().filter(|i| i.enable) {
        let mut picked: Vec<&DownloadClient> = Vec::new();
        if indexer.download_client_id > 0 {
            match enabled_clients
                .iter()
                .find(|c| c.id == indexer.download_client_id)
            {
                Some(client) => picked.push(client),
                None => warnings.push(format!(
                    "Indexer {} uses a download client that is disabled or missing in Prowlarr.",
                    indexer.name
                )),
            }
        } else {
            // Prowlarr's default only considers the enabled clients with the lowest priority.
            let best = enabled_clients.iter().map(|c| c.priority).min();
            picked.extend(
                enabled_clients
                    .iter()
                    .copied()
                    .filter(|c| Some(c.priority) == best),
            );
        }
        for client in picked {
            let category = client.category.as_deref().unwrap_or("").trim().to_string();
            if !used_categories.contains(&category) {
                used_categories.push(category);
            }
            let named = format!(
                "{} ({})",
                client.name,
                client.category.as_deref().unwrap_or("no category")
            );
            if !used_clients.contains(&named) {
                used_clients.push(named);
            }
        }
    }
    if used_categories.len() > 1 {
        warnings.push(format!(
            "Prowlarr grabs can land in different download clients/categories: {}. Prowlarr \
             sends each grab to the Download Client set on its indexer (or its default when an \
             indexer has none), so add the save folder of every category used here to Watch \
             folders.",
            used_clients.join(", ")
        ));
    }
    Ok(json!({
        "ok": true,
        "app_name": status.app_name,
        "version": status.version,
        "indexers": indexers,
        "download_clients": download_clients,
        "warnings": warnings,
    }))
}
