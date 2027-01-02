//! Optional Aria2 JSON-RPC 2.0 receiver that feeds pushed download links directly into
//! [`crate::archive_links::ArchiveLinks`].
//!
//! Off by default: enabled either via the engine's `POST /api/aria2-rpc` management route (stored
//! in `<data dir>/aria2-rpc.json`) or when `PS5UPLOAD_ARIA2_PORT` is set to a non-zero port
//! (typically `6800`). Binds loopback (`127.0.0.1`) only so browser "Push to Aria2" buttons on
//! this machine can send multi-part archive links (along with custom headers such as `User-Agent`,
//! `Referer`, `Cookie`, and `out` filenames) directly into PS5Upload's archive-links pipeline.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{
    rejection::WebSocketUpgradeRejection, Message, WebSocket, WebSocketUpgrade,
};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, options};
use axum::{Json, Router};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::archive_links::{AddBody, ArchiveLinks, LinkInput};
use crate::remote::store::{load_or_create_key, open_sealed, replace_private, seal};

const FILE: &str = "aria2-rpc.json";
const DEFAULT_PORT: u16 = 6800;
const DEFAULT_BATCH_MS: u64 = 2000;
const MAX_TRACKED_GIDS: usize = 200;

/// Configuration for the optional Aria2 JSON-RPC listener.
#[derive(Clone, Debug)]
pub struct Aria2Config {
    pub enabled: bool,
    pub port: u16,
    /// Optional RPC secret token (`token:<secret>`). When `None`, any (or no) token is accepted.
    pub secret: Option<String>,
    /// Target PS5 console address/name; `None` lets `archive_links` use the configured default.
    pub console: Option<String>,
    /// Whether submitted lists unpack and install automatically (default `true`).
    pub install: bool,
    /// Optional target console drive mount point (e.g. `/mnt/ext1`).
    pub drive: Option<String>,
    /// Optional local host folder where pushed files are downloaded; `None` uses the engine default.
    pub download_dir: Option<String>,
    /// Delete downloaded local files after all packages in a pushed list install cleanly.
    pub cleanup_after_install: bool,
    /// Debounce window used to group rapid `aria2.addUri` pushes into one archive list.
    pub batch_ms: u64,
}

impl Default for Aria2Config {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            secret: None,
            console: None,
            install: true,
            drive: None,
            download_dir: None,
            cleanup_after_install: false,
            batch_ms: DEFAULT_BATCH_MS,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct StoredConfig {
    version: u32,
    enabled: bool,
    port: u16,
    #[serde(default)]
    sealed_secret: Option<String>,
    #[serde(default)]
    console: Option<String>,
    #[serde(default = "default_true")]
    install: bool,
    #[serde(default)]
    drive: Option<String>,
    #[serde(default)]
    download_dir: Option<String>,
    #[serde(default)]
    cleanup_after_install: bool,
    #[serde(default = "default_batch_ms")]
    batch_ms: u64,
}

fn default_true() -> bool {
    true
}

fn default_batch_ms() -> u64 {
    DEFAULT_BATCH_MS
}

#[derive(Clone, Debug)]
struct PendingItem {
    gid: String,
    url: String,
    filename: Option<String>,
    dir: Option<String>,
    headers: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct TrackedItem {
    pub gid: String,
    pub filename: String,
    pub list_id: Option<String>,
    pub error: Option<String>,
}

struct Runtime {
    cfg: Aria2Config,
    running: bool,
    last_error: Option<String>,
    stop_tx: Option<tokio::sync::watch::Sender<bool>>,
    pending: Vec<PendingItem>,
    tracked: Vec<TrackedItem>,
    flush_gen: u64,
}

struct Inner {
    links: ArchiveLinks,
    path: Option<PathBuf>,
    key: Option<[u8; 32]>,
    fallback_console: Option<String>,
    rt: Mutex<Runtime>,
    /// Serialises start/stop/rebind transitions.
    lifecycle: tokio::sync::Mutex<()>,
}

/// Manages the optional Aria2 JSON-RPC listener, its persisted config, and its live toggle API.
#[derive(Clone)]
pub struct Aria2Manager(Arc<Inner>);

/// Public status view returned by `GET /api/aria2-rpc` and `POST /api/aria2-rpc`.
#[derive(Debug, Serialize)]
pub struct Aria2StatusView {
    pub enabled: bool,
    pub running: bool,
    pub port: u16,
    pub rpc_url: String,
    pub has_secret: bool,
    pub console: Option<String>,
    pub install: bool,
    pub drive: Option<String>,
    pub download_dir: Option<String>,
    pub default_download_dir: String,
    pub cleanup_after_install: bool,
    pub batch_ms: u64,
    pub last_error: Option<String>,
    pub items: Vec<TrackedItem>,
}

/// Body accepted by `POST /api/aria2-rpc` to update settings and start/stop/rebind live.
#[derive(Debug, Default, Deserialize)]
pub struct Aria2UpdateBody {
    /// Turn the Aria2 JSON-RPC listener on or off.
    #[serde(default)]
    pub enabled: Option<bool>,
    /// TCP port on `127.0.0.1` (`1024..=65535`).
    #[serde(default)]
    pub port: Option<u16>,
    /// Set a new RPC secret token (`token:<secret>`). Empty string is ignored unless `clear_secret`
    /// is true.
    #[serde(default)]
    pub secret: Option<String>,
    /// Clear the configured RPC secret token.
    #[serde(default)]
    pub clear_secret: bool,
    /// Target console address/name; empty string resets to the engine's default console.
    #[serde(default)]
    pub console: Option<String>,
    /// Unpack and install pushed archives automatically.
    #[serde(default)]
    pub install: Option<bool>,
    /// Optional console drive mount point (e.g. `/mnt/ext1`); empty string resets to internal.
    #[serde(default)]
    pub drive: Option<String>,
    /// Optional local download folder override; empty string resets to the engine default.
    #[serde(default)]
    pub download_dir: Option<String>,
    /// Delete local downloaded files automatically once all packages in a pushed list install cleanly.
    #[serde(default)]
    pub cleanup_after_install: Option<bool>,
    /// Debounce window (50..=30000 ms) to group multi-part pushes into one list.
    #[serde(default)]
    pub batch_ms: Option<u64>,
}

impl Aria2Manager {
    pub fn from_env(links: ArchiveLinks, fallback_console: Option<String>) -> Self {
        let path = ps5upload_core::state_dir::state_dir().map(|d| d.join(FILE));
        Self::new(links, path, fallback_console, true)
    }

    pub(crate) fn new(
        links: ArchiveLinks,
        path: Option<PathBuf>,
        fallback_console: Option<String>,
        read_env: bool,
    ) -> Self {
        let key = path.as_ref().and_then(|p| {
            load_or_create_key(&p.with_file_name("connections.key"))
                .map_err(|e| crate::log_warn!("aria2-rpc: secret will not persist: {e}"))
                .ok()
        });
        let mut cfg = path
            .as_ref()
            .and_then(|p| crate::state_io::read_json::<StoredConfig>("aria2-rpc", p))
            .map(|stored| {
                let secret = stored
                    .sealed_secret
                    .as_deref()
                    .and_then(|s| open_sealed(key.as_ref()?, s))
                    .and_then(|b| String::from_utf8(b).ok())
                    .filter(|s| !s.is_empty());
                Aria2Config {
                    enabled: stored.enabled,
                    port: if stored.port >= 1024 {
                        stored.port
                    } else {
                        DEFAULT_PORT
                    },
                    secret,
                    console: stored.console.filter(|s| !s.trim().is_empty()),
                    install: stored.install,
                    drive: stored.drive.filter(|s| !s.trim().is_empty()),
                    download_dir: stored.download_dir.filter(|s| !s.trim().is_empty()),
                    cleanup_after_install: stored.cleanup_after_install,
                    batch_ms: stored.batch_ms.clamp(50, 30_000),
                }
            })
            .unwrap_or_default();

        if read_env {
            if let Some(port) = std::env::var("PS5UPLOAD_ARIA2_PORT")
                .ok()
                .and_then(|v| v.trim().parse::<u16>().ok())
                .filter(|&p| p > 0)
            {
                cfg.enabled = true;
                cfg.port = port;
            }
            if let Some(secret) = std::env::var("PS5UPLOAD_ARIA2_SECRET")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
            {
                cfg.secret = Some(secret);
            }
            if let Some(console) = std::env::var("PS5UPLOAD_ARIA2_CONSOLE")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
            {
                cfg.console = Some(console);
            }
            if let Ok(raw) = std::env::var("PS5UPLOAD_ARIA2_INSTALL") {
                cfg.install = !matches!(
                    raw.trim().to_ascii_lowercase().as_str(),
                    "0" | "false" | "no"
                );
            }
            if let Some(drive) = std::env::var("PS5UPLOAD_ARIA2_DRIVE")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
            {
                cfg.drive = Some(drive);
            }
            if let Some(dir) = std::env::var("PS5UPLOAD_ARIA2_DOWNLOAD_DIR")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
            {
                cfg.download_dir = Some(dir);
            }
            if let Ok(raw) = std::env::var("PS5UPLOAD_ARIA2_CLEANUP") {
                cfg.cleanup_after_install = matches!(
                    raw.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes"
                );
            }
            if let Some(ms) = std::env::var("PS5UPLOAD_ARIA2_BATCH_MS")
                .ok()
                .and_then(|v| v.trim().parse::<u64>().ok())
            {
                cfg.batch_ms = ms.clamp(50, 30_000);
            }
        }

        Self(Arc::new(Inner {
            links,
            path,
            key,
            fallback_console,
            rt: Mutex::new(Runtime {
                cfg,
                running: false,
                last_error: None,
                stop_tx: None,
                pending: Vec::new(),
                tracked: Vec::new(),
                flush_gen: 0,
            }),
            lifecycle: tokio::sync::Mutex::new(()),
        }))
    }

    /// Starts the listener if currently enabled, and stops it cleanly when `shutdown` fires.
    pub fn start_with_shutdown(&self, mut shutdown: tokio::sync::watch::Receiver<bool>) {
        let mgr = self.clone();
        tokio::spawn(async move {
            mgr.reconcile_listener().await;
            let _ = shutdown.wait_for(|stopped| *stopped).await;
            mgr.stop_listener().await;
        });
    }

    fn effective_console(&self, cfg: &Aria2Config) -> Option<String> {
        cfg.console
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.0.fallback_console.clone())
    }

    pub fn status(&self) -> Aria2StatusView {
        let rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
        Aria2StatusView {
            enabled: rt.cfg.enabled,
            running: rt.running,
            port: rt.cfg.port,
            rpc_url: format!("http://127.0.0.1:{}/jsonrpc", rt.cfg.port),
            has_secret: rt.cfg.secret.as_ref().is_some_and(|s| !s.is_empty()),
            console: self.effective_console(&rt.cfg),
            install: rt.cfg.install,
            drive: rt.cfg.drive.clone(),
            download_dir: rt.cfg.download_dir.clone(),
            default_download_dir: crate::remote_download::default_download_dir()
                .to_string_lossy()
                .into_owned(),
            cleanup_after_install: rt.cfg.cleanup_after_install,
            batch_ms: rt.cfg.batch_ms,
            last_error: rt.last_error.clone(),
            items: rt.tracked.clone(),
        }
    }

    async fn save(&self) {
        let Some(path) = self.0.path.clone() else {
            return;
        };
        let stored = {
            let rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
            let sealed_secret = rt
                .cfg
                .secret
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|s| seal(self.0.key.as_ref()?, s.as_bytes()).ok());
            StoredConfig {
                version: 1,
                enabled: rt.cfg.enabled,
                port: rt.cfg.port,
                sealed_secret,
                console: rt.cfg.console.clone(),
                install: rt.cfg.install,
                drive: rt.cfg.drive.clone(),
                download_dir: rt.cfg.download_dir.clone(),
                cleanup_after_install: rt.cfg.cleanup_after_install,
                batch_ms: rt.cfg.batch_ms,
            }
        };
        let bytes = match serde_json::to_vec_pretty(&stored) {
            Ok(b) => b,
            Err(_) => return,
        };
        let _ = tokio::task::spawn_blocking(move || {
            if let Err(e) = replace_private(&path, &bytes) {
                crate::log_warn!("aria2-rpc: could not save settings: {e}");
            }
        })
        .await;
    }

    async fn stop_listener(&self) {
        let _guard = self.0.lifecycle.lock().await;
        let tx = {
            let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
            rt.running = false;
            rt.stop_tx.take()
        };
        if let Some(tx) = tx {
            let _ = tx.send(true);
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    async fn reconcile_listener(&self) {
        let _guard = self.0.lifecycle.lock().await;
        let (want_enabled, port, old_tx) = {
            let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
            rt.running = false;
            rt.last_error = None;
            (rt.cfg.enabled, rt.cfg.port, rt.stop_tx.take())
        };
        if let Some(tx) = old_tx {
            let _ = tx.send(true);
            // Give the previous listener a brief moment to release the socket before rebinding.
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        if !want_enabled {
            crate::log_info!("aria2-rpc: stopped");
            return;
        }
        let bind = format!("127.0.0.1:{port}");
        match tokio::net::TcpListener::bind(&bind).await {
            Ok(listener) => {
                let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
                // Best-effort IPv6 loopback listener so `localhost:<port>` also works on Windows.
                let v6_listener = tokio::net::TcpListener::bind(format!("[::1]:{port}"))
                    .await
                    .ok();
                {
                    let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
                    rt.running = true;
                    rt.last_error = None;
                    rt.stop_tx = Some(stop_tx);
                }
                crate::log_info!(
                    "aria2-rpc: listening on http://{bind}/jsonrpc (HTTP + WebSocket)"
                );
                if let Some(l6) = v6_listener {
                    let mgr6 = self.clone();
                    let mut stop_rx6 = stop_rx.clone();
                    tokio::spawn(async move {
                        let _ = axum::serve(l6, rpc_router(mgr6))
                            .with_graceful_shutdown(async move {
                                let _ = stop_rx6.wait_for(|stopped| *stopped).await;
                            })
                            .await;
                    });
                }
                let mgr = self.clone();
                tokio::spawn(async move {
                    let app = rpc_router(mgr.clone());
                    let _ = axum::serve(listener, app)
                        .with_graceful_shutdown(async move {
                            let _ = stop_rx.wait_for(|stopped| *stopped).await;
                        })
                        .await;
                    let mut rt = mgr.0.rt.lock().unwrap_or_else(|e| e.into_inner());
                    if rt.stop_tx.is_none() {
                        rt.running = false;
                    }
                });
            }
            Err(e) => {
                let msg = format!("could not bind {bind}: {e}");
                crate::log_warn!("aria2-rpc: {msg}");
                let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
                rt.running = false;
                rt.last_error = Some(msg);
            }
        }
    }

    async fn update(&self, body: Aria2UpdateBody) -> Result<Aria2StatusView, String> {
        if let Some(port) = body.port {
            if port < 1024 {
                return Err("port must be between 1024 and 65535".to_string());
            }
        }
        let need_rebind = {
            let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
            let prev_enabled = rt.cfg.enabled;
            let prev_port = rt.cfg.port;
            if let Some(enabled) = body.enabled {
                rt.cfg.enabled = enabled;
            }
            if let Some(port) = body.port {
                rt.cfg.port = port;
            }
            if body.clear_secret {
                rt.cfg.secret = None;
            } else if let Some(secret) = body.secret {
                let s = secret.trim().to_string();
                if !s.is_empty() {
                    rt.cfg.secret = Some(s);
                }
            }
            if let Some(console) = body.console {
                let c = console.trim().to_string();
                rt.cfg.console = if c.is_empty() { None } else { Some(c) };
            }
            if let Some(install) = body.install {
                rt.cfg.install = install;
            }
            if let Some(drive) = body.drive {
                let d = drive.trim().to_string();
                rt.cfg.drive = if d.is_empty() { None } else { Some(d) };
            }
            if let Some(dir) = body.download_dir {
                let d = dir.trim().to_string();
                rt.cfg.download_dir = if d.is_empty() { None } else { Some(d) };
            }
            if let Some(cleanup) = body.cleanup_after_install {
                rt.cfg.cleanup_after_install = cleanup;
            }
            if let Some(ms) = body.batch_ms {
                rt.cfg.batch_ms = ms.clamp(50, 30_000);
            }
            prev_enabled != rt.cfg.enabled
                || prev_port != rt.cfg.port
                || (rt.cfg.enabled && !rt.running)
        };
        if need_rebind {
            self.reconcile_listener().await;
        }
        self.save().await;
        Ok(self.status())
    }

    fn verify_secret(&self, params: &[Value]) -> Result<usize, &'static str> {
        let secret = self
            .0
            .rt
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cfg
            .secret
            .clone();
        let first_token = params
            .first()
            .and_then(Value::as_str)
            .and_then(|s| s.strip_prefix("token:"));
        match (secret.as_deref(), first_token) {
            (Some(want), Some(got)) if got == want => Ok(1),
            (Some(_), _) => Err("Unauthorized"),
            (None, Some(_)) => Ok(1),
            (None, None) => Ok(0),
        }
    }

    fn enqueue_uri(&self, params: &[Value]) -> Result<String, String> {
        let offset = self.verify_secret(params).map_err(str::to_string)?;
        let uris = params
            .get(offset)
            .and_then(Value::as_array)
            .ok_or_else(|| "aria2.addUri requires a URI array".to_string())?;
        let url = uris
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .find(|u| !u.is_empty())
            .ok_or_else(|| "aria2.addUri requires at least one non-empty URI".to_string())?
            .to_string();
        if !crate::valid_link_url(&url) {
            return Err("URI must be an http(s) link".to_string());
        }
        let options = params.get(offset + 1).and_then(Value::as_object);
        let filename = options
            .and_then(|o| o.get("out"))
            .and_then(Value::as_str)
            .map(basename_of)
            .filter(|s| !s.is_empty());
        let raw_dir = options
            .and_then(|o| o.get("dir"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let headers = parse_aria2_headers(options);
        let clean: BTreeMap<String, String> = crate::remote_pkg::sanitize_custom_headers(&headers)?
            .into_iter()
            .collect();

        let gid = uuid::Uuid::new_v4().simple().to_string()[..16].to_string();
        let display_name = filename
            .clone()
            .unwrap_or_else(|| basename_of(url.split(['?', '#']).next().unwrap_or("")));
        let (gen, delay) = {
            let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
            let allowed_root = rt
                .cfg
                .download_dir
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(crate::remote_download::default_download_dir);
            let has_secret = rt.cfg.secret.as_ref().is_some_and(|s| !s.is_empty());
            let dir = raw_dir.and_then(|d| {
                let checked = sanitize_aria2_dir(d, &allowed_root, has_secret);
                if checked.is_none() {
                    crate::log_warn!(
                        "aria2-rpc: ignoring disallowed dir outside download root (set an RPC secret to allow custom roots)"
                    );
                }
                checked
            });
            rt.pending.push(PendingItem {
                gid: gid.clone(),
                url,
                filename,
                dir,
                headers: clean,
            });
            rt.tracked.push(TrackedItem {
                gid: gid.clone(),
                filename: display_name,
                list_id: None,
                error: None,
            });
            if rt.tracked.len() > MAX_TRACKED_GIDS {
                let drop_n = rt.tracked.len() - MAX_TRACKED_GIDS;
                rt.tracked.drain(..drop_n);
            }
            rt.flush_gen = rt.flush_gen.wrapping_add(1);
            (rt.flush_gen, Duration::from_millis(rt.cfg.batch_ms))
        };

        let mgr = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let current = mgr.0.rt.lock().unwrap_or_else(|e| e.into_inner()).flush_gen;
            if current != gen {
                return;
            }
            mgr.flush_pending().await;
        });
        Ok(gid)
    }

    async fn flush_pending(&self) {
        let (mut batch, console, install, drive, cfg_dir, cleanup_after_install) = {
            let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
            if rt.pending.is_empty() {
                return;
            }
            let batch = std::mem::take(&mut rt.pending);
            let console = self.effective_console(&rt.cfg);
            (
                batch,
                console,
                rt.cfg.install,
                rt.cfg.drive.clone(),
                rt.cfg.download_dir.clone(),
                rt.cfg.cleanup_after_install,
            )
        };
        // Sort by filename so multi-part volumes (`part1.rar`, `part2.rar`, ...) land in order.
        batch.sort_by(|a, b| {
            let fa = a.filename.as_deref().unwrap_or("").to_ascii_lowercase();
            let fb = b.filename.as_deref().unwrap_or("").to_ascii_lowercase();
            fa.cmp(&fb)
        });
        // Keep each item's own Aria2 `dir` (so multi-folder batches such as `Game/` and `Game/DLC/`
        // preserve their subfolders), while falling back to the receiver's configured download folder.
        let gids: Vec<String> = batch.iter().map(|i| i.gid.clone()).collect();
        let count = batch.len();
        let links: Vec<LinkInput> = batch
            .into_iter()
            .map(|item| LinkInput::Detailed {
                url: item.url,
                filename: item.filename,
                download_dir: item.dir,
                headers: item.headers,
            })
            .collect();
        let body = AddBody {
            console,
            links,
            install,
            insecure_tls: false,
            password: None,
            drive,
            download_dir: cfg_dir,
            cleanup_after_install,
        };
        match self.0.links.submit_list(body).await {
            Ok(list_id) => {
                crate::log_info!(
                    "aria2-rpc: submitted {count} pushed link(s) to archive-links list {list_id}"
                );
                let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
                for item in rt.tracked.iter_mut() {
                    if gids.contains(&item.gid) {
                        item.list_id = Some(list_id.clone());
                    }
                }
            }
            Err((_, code, msg)) => {
                crate::log_warn!("aria2-rpc: could not submit {count} link(s) ({code}): {msg}");
                let mut rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
                for item in rt.tracked.iter_mut() {
                    if gids.contains(&item.gid) {
                        item.error = Some(msg.clone());
                    }
                }
            }
        }
    }

    fn dispatch(&self, req: &Value) -> Value {
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let params: Vec<Value> = match req.get("params") {
            Some(Value::Array(a)) => a.clone(),
            Some(v) => vec![v.clone()],
            None => Vec::new(),
        };

        let result: Result<Value, String> = match method {
            "aria2.getVersion" => self
                .verify_secret(&params)
                .map_err(str::to_string)
                .map(|_| {
                    json!({
                        "version": "1.37.0",
                        "enabledFeatures": ["Async DNS", "GZip", "HTTPS", "Message Digest"]
                    })
                }),
            "aria2.addUri" => self.enqueue_uri(&params).map(Value::String),
            "system.multicall" => {
                let calls = params
                    .first()
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut out = Vec::with_capacity(calls.len());
                for call in calls {
                    let sub_method = call.get("methodName").and_then(Value::as_str).unwrap_or("");
                    let sub_params = call.get("params").cloned().unwrap_or_else(|| json!([]));
                    let sub = self.dispatch(&json!({
                        "id": id,
                        "method": sub_method,
                        "params": sub_params,
                    }));
                    if let Some(err) = sub.get("error") {
                        out.push(err.clone());
                    } else {
                        out.push(json!([sub.get("result").cloned().unwrap_or(Value::Null)]));
                    }
                }
                Ok(Value::Array(out))
            }
            "aria2.getGlobalStat" => {
                self.verify_secret(&params)
                    .map_err(str::to_string)
                    .map(|_| {
                        let rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
                        json!({
                            "downloadSpeed": "0",
                            "uploadSpeed": "0",
                            "numActive": rt.tracked.len().to_string(),
                            "numWaiting": rt.pending.len().to_string(),
                            "numStopped": "0",
                            "numStoppedTotal": "0",
                        })
                    })
            }
            "aria2.tellActive" => self
                .verify_secret(&params)
                .map_err(str::to_string)
                .map(|_| {
                    let rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
                    let items: Vec<Value> = rt
                        .tracked
                        .iter()
                        .map(|it| {
                            json!({
                                "gid": it.gid,
                                "status": if it.error.is_some() { "error" } else { "active" },
                                "totalLength": "0",
                                "completedLength": "0",
                                "downloadSpeed": "0",
                                "files": [{ "path": it.filename }],
                            })
                        })
                        .collect();
                    Value::Array(items)
                }),
            "aria2.tellWaiting" | "aria2.tellStopped" => self
                .verify_secret(&params)
                .map_err(str::to_string)
                .map(|_| json!([])),
            "aria2.getGlobalOption" => {
                self.verify_secret(&params)
                    .map_err(str::to_string)
                    .map(|_| {
                        let dir = self
                            .0
                            .rt
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .cfg
                            .download_dir
                            .clone()
                            .unwrap_or_else(|| {
                                crate::remote_download::default_download_dir()
                                    .to_string_lossy()
                                    .into_owned()
                            });
                        json!({ "dir": dir, "max-connection-per-server": "8", "split": "8" })
                    })
            }
            "aria2.changeGlobalOption" => self
                .verify_secret(&params)
                .map_err(str::to_string)
                .map(|_| json!("OK")),
            "aria2.getSessionInfo" => self
                .verify_secret(&params)
                .map_err(str::to_string)
                .map(|_| json!({ "sessionId": "ps5upload-aria2" })),
            "aria2.tellStatus" => self
                .verify_secret(&params)
                .map_err(str::to_string)
                .map(|off| {
                    let gid = params
                        .get(off)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let rt = self.0.rt.lock().unwrap_or_else(|e| e.into_inner());
                    let found = rt.tracked.iter().find(|it| it.gid == gid);
                    json!({
                        "gid": gid,
                        "status": match found {
                            Some(f) if f.error.is_some() => "error",
                            Some(_) => "active",
                            None => "complete",
                        },
                        "totalLength": "0",
                        "completedLength": "0",
                    })
                }),
            _ => Err(format!("unsupported method: {method}")),
        };

        match result {
            Ok(res) => json!({ "jsonrpc": "2.0", "id": id, "result": res }),
            Err(msg) => {
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": msg } })
            }
        }
    }
}

fn basename_of(raw: &str) -> String {
    raw.trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

/// Validates an Aria2 `dir` option from a pushed `aria2.addUri` call.
///
/// Always rejects NUL bytes and `..` traversal components. Because the loopback Aria2 listener
/// enables CORS (`Access-Control-Allow-Private-Network: true`) so browser download pages can push
/// links to it, an unauthenticated listener (no RPC secret configured) only honors `dir` paths
/// that stay inside `allowed_root`; once an RPC secret is set, any clean non-traversal path is
/// accepted.
fn sanitize_aria2_dir(
    raw: &str,
    allowed_root: &std::path::Path,
    has_secret: bool,
) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let candidate = std::path::Path::new(trimmed);
    if candidate
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    if has_secret {
        return Some(trimmed.to_string());
    }
    let norm = |p: &std::path::Path| -> Vec<String> {
        p.components()
            .filter_map(|c| match c {
                std::path::Component::CurDir => None,
                other => {
                    let s = other.as_os_str().to_string_lossy().to_string();
                    if cfg!(windows) {
                        Some(s.to_ascii_lowercase())
                    } else {
                        Some(s)
                    }
                }
            })
            .collect()
    };
    let root_parts = norm(allowed_root);
    let cand_parts = norm(candidate);
    if !root_parts.is_empty()
        && cand_parts.len() >= root_parts.len()
        && cand_parts[..root_parts.len()] == root_parts[..]
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn parse_aria2_headers(
    options: Option<&serde_json::Map<String, Value>>,
) -> BTreeMap<String, String> {
    let mut headers = BTreeMap::new();
    let Some(opts) = options else {
        return headers;
    };
    let mut raw_entries: Vec<&str> = Vec::new();
    match opts.get("header") {
        Some(Value::String(s)) => raw_entries.push(s.as_str()),
        Some(Value::Array(arr)) => {
            for item in arr {
                if let Some(s) = item.as_str() {
                    raw_entries.push(s);
                }
            }
        }
        _ => {}
    }
    for entry in raw_entries {
        if let Some((k, v)) = entry.split_once(':') {
            let k = k.trim();
            let v = v.trim();
            if !k.is_empty() {
                headers.insert(k.to_string(), v.to_string());
            }
        }
    }
    if let Some(ua) = opts
        .get("user-agent")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !headers.keys().any(|k| k.eq_ignore_ascii_case("user-agent")) {
            headers.insert("User-Agent".to_string(), ua.to_string());
        }
    }
    if let Some(referer) = opts
        .get("referer")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !headers.keys().any(|k| k.eq_ignore_ascii_case("referer")) {
            headers.insert("Referer".to_string(), referer.to_string());
        }
    }
    headers
}

fn cors_headers(req_headers: &HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::new();
    let origin = req_headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| HeaderValue::from_str(s).ok())
        .unwrap_or_else(|| HeaderValue::from_static("*"));
    out.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    out.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    let req_hdrs = req_headers
        .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| HeaderValue::from_str(s).ok())
        .unwrap_or_else(|| {
            HeaderValue::from_static("Content-Type, Authorization, X-Requested-With")
        });
    out.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, req_hdrs);
    out.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
    out.insert(
        HeaderName::from_static("access-control-allow-private-network"),
        HeaderValue::from_static("true"),
    );
    out
}

#[derive(Default, Deserialize)]
struct GetRpcQuery {
    #[serde(default)]
    method: String,
    #[serde(default)]
    params: String,
    #[serde(default)]
    id: Option<String>,
}

async fn options_handler(headers: HeaderMap) -> Response {
    (StatusCode::NO_CONTENT, cors_headers(&headers)).into_response()
}

async fn handle_ws_rpc(mut socket: WebSocket, mgr: Aria2Manager) {
    while let Some(Ok(msg)) = socket.recv().await {
        let text = match msg {
            Message::Text(t) => t.to_string(),
            Message::Binary(b) => match String::from_utf8(b.to_vec()) {
                Ok(s) => s,
                Err(_) => continue,
            },
            Message::Ping(p) => {
                let _ = socket.send(Message::Pong(p)).await;
                continue;
            }
            Message::Close(_) => break,
            Message::Pong(_) => continue,
        };
        let reply = match serde_json::from_str::<Value>(&text) {
            Ok(Value::Array(items)) => {
                Value::Array(items.iter().map(|i| mgr.dispatch(i)).collect())
            }
            Ok(obj @ Value::Object(_)) => mgr.dispatch(&obj),
            Ok(_) => json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32600, "message": "invalid JSON-RPC request" }
            }),
            Err(e) => json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32700, "message": format!("invalid JSON: {e}") }
            }),
        };
        if let Ok(out) = serde_json::to_string(&reply) {
            if socket.send(Message::Text(out.into())).await.is_err() {
                break;
            }
        }
    }
}

async fn get_rpc_handler(
    State(mgr): State<Aria2Manager>,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
    Query(q): Query<GetRpcQuery>,
) -> Response {
    if let Ok(ws) = ws {
        return ws.on_upgrade(move |socket| handle_ws_rpc(socket, mgr));
    }
    let cors = cors_headers(&headers);
    let params: Value = if q.params.is_empty() {
        json!([])
    } else if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&q.params) {
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!([]))
    } else {
        serde_json::from_str(&q.params).unwrap_or_else(|_| json!([]))
    };
    let req = json!({
        "id": q.id.unwrap_or_else(|| "1".to_string()),
        "method": q.method,
        "params": params,
    });
    let resp = mgr.dispatch(&req);
    (StatusCode::OK, cors, Json(resp)).into_response()
}

async fn post_rpc_handler(
    State(mgr): State<Aria2Manager>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let cors = cors_headers(&headers);
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                cors,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("invalid JSON: {e}") }
                })),
            )
                .into_response();
        }
    };
    let reply = match parsed {
        Value::Array(items) => Value::Array(items.iter().map(|i| mgr.dispatch(i)).collect()),
        obj @ Value::Object(_) => mgr.dispatch(&obj),
        _ => json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": { "code": -32600, "message": "invalid JSON-RPC request" }
        }),
    };
    (StatusCode::OK, cors, Json(reply)).into_response()
}

async fn rpc_status_handler(State(mgr): State<Aria2Manager>, headers: HeaderMap) -> Response {
    let st = mgr.status();
    let payload = json!({
        "service": "ps5upload aria2 json-rpc receiver",
        "rpc_endpoint": st.rpc_url,
        "console": st.console,
        "install": st.install,
        "items": st.items,
    });
    (StatusCode::OK, cors_headers(&headers), Json(payload)).into_response()
}

fn rpc_router(mgr: Aria2Manager) -> Router {
    Router::new()
        .route("/", get(rpc_status_handler))
        .route(
            "/jsonrpc",
            get(get_rpc_handler)
                .post(post_rpc_handler)
                .options(options_handler),
        )
        .route(
            "/rpc",
            get(get_rpc_handler)
                .post(post_rpc_handler)
                .options(options_handler),
        )
        .route("/{*any}", options(options_handler))
        .with_state(mgr)
}

/// GET /api/aria2-rpc — current Aria2 JSON-RPC receiver status, settings, and pushed items.
async fn api_get_handler(State(mgr): State<Aria2Manager>) -> Json<Aria2StatusView> {
    Json(mgr.status())
}

/// POST /api/aria2-rpc — update Aria2 JSON-RPC settings and start, stop, or rebind live.
async fn api_post_handler(
    State(mgr): State<Aria2Manager>,
    Json(body): Json<Aria2UpdateBody>,
) -> Response {
    match mgr.update(body).await {
        Ok(view) => (StatusCode::OK, Json(view)).into_response(),
        Err(msg) => crate::queue_api::fail(StatusCode::BAD_REQUEST, "bad_request", msg),
    }
}

/// Management routes mounted on the main engine HTTP server (`/api/aria2-rpc`).
pub fn api_router(mgr: Aria2Manager) -> Router {
    Router::new()
        .route(
            "/api/aria2-rpc",
            get(api_get_handler).post(api_post_handler),
        )
        .with_state(mgr)
}

/// Global handle for the running engine's Aria2 manager.
static MANAGER: std::sync::OnceLock<Aria2Manager> = std::sync::OnceLock::new();

pub(crate) fn register(mgr: Aria2Manager) {
    let _ = MANAGER.set(mgr);
}

pub(crate) fn current() -> Option<Aria2Manager> {
    MANAGER.get().cloned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queue_api::{QueueState, Timing};
    use axum::body::{to_bytes, Body};
    use axum::http::{Method, Request};
    use tower::ServiceExt;

    fn test_mgr(secret: Option<&str>) -> Aria2Manager {
        let queue = QueueState::for_test(
            None,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Timing {
                tick: Duration::from_millis(5),
                settle: Duration::from_millis(5),
            },
        );
        let links = ArchiveLinks::new(None, queue);
        let mgr = Aria2Manager::new(links, None, Some("192.0.2.77".to_string()), false);
        {
            let mut rt = mgr.0.rt.lock().unwrap();
            rt.cfg.secret = secret.map(str::to_string);
            rt.cfg.batch_ms = 50;
        }
        mgr
    }

    #[tokio::test]
    async fn version_and_cors_private_network_preflight() {
        let mgr = test_mgr(None);
        let app = rpc_router(mgr);

        let opt = Request::builder()
            .method(Method::OPTIONS)
            .uri("/jsonrpc")
            .header("Origin", "https://udopan.example")
            .header("Access-Control-Request-Method", "POST")
            .header("Access-Control-Request-Private-Network", "true")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(opt).await.unwrap();
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            resp.headers()
                .get("access-control-allow-private-network")
                .unwrap(),
            "true"
        );

        let req = Request::builder()
            .method(Method::POST)
            .uri("/jsonrpc")
            .header("Content-Type", "application/json")
            .body(Body::from(
                r#"{"jsonrpc":"2.0","id":"1","method":"aria2.getVersion","params":[]}"#,
            ))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(body["result"]["version"], "1.37.0");
    }

    #[tokio::test]
    async fn secret_token_enforced_when_configured() {
        let mgr = test_mgr(Some("mysecret"));
        let app = rpc_router(mgr);

        let bad = Request::builder()
            .method(Method::POST)
            .uri("/jsonrpc")
            .body(Body::from(
                r#"{"jsonrpc":"2.0","id":"1","method":"aria2.getVersion","params":["token:wrong"]}"#,
            ))
            .unwrap();
        let resp = app.clone().oneshot(bad).await.unwrap();
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), 65536).await.unwrap()).unwrap();
        assert!(body.get("error").is_some());

        let good = Request::builder()
            .method(Method::POST)
            .uri("/jsonrpc")
            .body(Body::from(
                r#"{"jsonrpc":"2.0","id":"2","method":"aria2.getVersion","params":["token:mysecret"]}"#,
            ))
            .unwrap();
        let resp = app.oneshot(good).await.unwrap();
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(body["result"]["version"], "1.37.0");
    }

    #[tokio::test]
    async fn parse_aria2_headers_combines_header_ua_and_referer() {
        let opts = json!({
            "header": ["Cookie: sid=abc", "X-Custom: 1"],
            "user-agent": "CustomUA/1.0",
            "referer": "https://pan.example/share"
        });
        let map = parse_aria2_headers(opts.as_object());
        assert_eq!(map.get("Cookie").map(String::as_str), Some("sid=abc"));
        assert_eq!(map.get("X-Custom").map(String::as_str), Some("1"));
        assert_eq!(
            map.get("User-Agent").map(String::as_str),
            Some("CustomUA/1.0")
        );
        assert_eq!(
            map.get("Referer").map(String::as_str),
            Some("https://pan.example/share")
        );
    }

    #[tokio::test]
    async fn api_route_updates_settings_without_exposing_secret() {
        let mgr = test_mgr(None);
        let app = api_router(mgr.clone());
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/aria2-rpc")
            .header("Content-Type", "application/json")
            .body(Body::from(
                r#"{"enabled":false,"port":6805,"secret":"topsecret","install":false,"download_dir":"D:\\ps5upload-downloads","cleanup_after_install":true}"#,
            ))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let raw =
            String::from_utf8(to_bytes(resp.into_body(), 65536).await.unwrap().to_vec()).unwrap();
        assert!(!raw.contains("topsecret"));
        let body: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(body["port"], 6805);
        assert_eq!(body["has_secret"], true);
        assert_eq!(body["install"], false);
        assert_eq!(body["download_dir"], "D:\\ps5upload-downloads");
        assert_eq!(body["cleanup_after_install"], true);
        assert_eq!(body["running"], false);

        // Verify aria2.getGlobalOption reflects the configured download folder.
        let rpc_app = rpc_router(mgr);
        let opt_req = Request::builder()
            .method(Method::POST)
            .uri("/jsonrpc")
            .header("Content-Type", "application/json")
            .body(Body::from(
                r#"{"jsonrpc":"2.0","id":"opt","method":"aria2.getGlobalOption","params":["token:topsecret"]}"#,
            ))
            .unwrap();
        let opt_resp = rpc_app.oneshot(opt_req).await.unwrap();
        let opt_body: Value =
            serde_json::from_slice(&to_bytes(opt_resp.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(opt_body["result"]["dir"], "D:\\ps5upload-downloads");
    }

    #[test]
    fn sanitize_aria2_dir_restricts_unauthenticated_paths_to_download_root() {
        let root = std::path::Path::new("/downloads/ps5upload");
        // Subfolder under root is allowed even without a secret.
        assert_eq!(
            sanitize_aria2_dir("/downloads/ps5upload/Game/DLC", root, false).as_deref(),
            Some("/downloads/ps5upload/Game/DLC")
        );
        // Traversal is always rejected, even with a secret.
        assert_eq!(
            sanitize_aria2_dir("/downloads/ps5upload/../etc", root, true),
            None
        );
        // Arbitrary directory outside root is blocked when unauthenticated, allowed with secret.
        assert_eq!(sanitize_aria2_dir("/tmp/elsewhere", root, false), None);
        assert_eq!(
            sanitize_aria2_dir("/tmp/elsewhere", root, true).as_deref(),
            Some("/tmp/elsewhere")
        );
    }
}
