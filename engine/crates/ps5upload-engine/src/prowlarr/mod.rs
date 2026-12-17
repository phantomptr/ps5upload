//! Prowlarr: search every indexer from Prowlarr, grab a release into the download client
//! Prowlarr is set up with, and bring what lands in the watch folder to the PS5.
//!
//! * `GET  /api/prowlarr/settings` — `{settings, status}` (never the API key itself).
//! * `PUT  /api/prowlarr/settings` — change any of the settings; `api_key` is sealed on disk
//!   with a per-install key (`prowlarr.key`), as saved servers are (`remote/store.rs`).
//! * `POST /api/prowlarr/test` — Prowlarr's version, indexers and download clients (with the
//!   category each one saves into, so the watch folder can be set to that category's folder).
//! * `GET  /api/prowlarr/search` — Prowlarr's search, normalized and sorted; never hands out
//!   Prowlarr's proxy links, which carry the API key.
//! * `POST /api/prowlarr/grab` — Prowlarr's own grab (`POST /api/v1/search`): Prowlarr sends
//!   the release to its download client; the engine never talks to the torrent client itself.
//! * `GET  /api/prowlarr/imports` — what appeared in the watch folder and where it is on its way
//!   to the PS5; `POST /api/prowlarr/imports/scan` scans now; `POST /api/prowlarr/imports/{id}/run`
//!   installs (or uploads) one now.
//!
//! The watcher (`watch.rs`) runs every [`TICK`] while the engine runs: a download counts as
//! finished when nothing in it is `.!qB` (qBittorrent's incomplete suffix) and its size and
//! newest modification have not changed for [`STABLE_MS`]. A `.pkg` is installed through the
//! engine queue (`/api/queue`), so it waits its turn with every other install and upload; other
//! content is uploaded to the console only when the settings say so.

pub(crate) mod api;
pub(crate) mod client;
#[cfg(test)]
mod tests;
pub(crate) mod watch;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::queue_api::QueueState;
use crate::remote::store;

/// The settings and the import ledger, under the engine's state folder.
pub(crate) const FILE: &str = "prowlarr.json";
/// The per-install key the API key is sealed with.
pub(crate) const KEY_FILE: &str = "prowlarr.key";
/// How often the watch folder is looked at.
pub(crate) const TICK: Duration = Duration::from_secs(5);
/// A finished download's size and newest modification must stay the same this long.
pub(crate) const STABLE_MS: u64 = 10_000;

/// What to do with finished downloads that are not a `.pkg`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum NonPkgAction {
    /// Leave it in the folder; it still shows in the imports list.
    #[default]
    Ignore,
    /// Upload it to the console (`upload_dest`) through the engine queue.
    Send,
}

/// The Prowlarr settings. Kept in `prowlarr.json`; the API key is sealed separately (see
/// [`Stored`]) and only ever reported as `has_api_key`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Settings {
    /// Prowlarr's address, e.g. `http://127.0.0.1:9696`.
    pub(crate) url: String,
    /// The folders on this computer (or its network shares) the download clients save grabs
    /// into, one per line. Prowlarr decides the client and its category; the connection test
    /// shows which one.
    pub(crate) watch_folder: String,
    /// Install a finished `.pkg` on `default_console` by itself. Off: it waits as `ready` in the
    /// imports list until someone runs it.
    pub(crate) auto_install: bool,
    /// The console installs and uploads go to unless `run` names another.
    pub(crate) default_console: String,
    /// What a finished download that is not a `.pkg` does.
    pub(crate) non_pkg_action: NonPkgAction,
    /// On the console: where `non_pkg_action: send` uploads files to.
    pub(crate) upload_dest: String,
    /// Search results with fewer seeders are left out; 0 keeps all.
    pub(crate) min_seeders: u32,
    /// Delete a `.pkg` from the watch folder once its install finished. Off: it stays, for
    /// seeding or keeping.
    pub(crate) delete_after_install: bool,
    /// Delete an archive's unpacked copy under `.extracted` when all its packages are installed.
    pub(crate) delete_extracted_after_install: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            url: String::new(),
            watch_folder: String::new(),
            auto_install: false,
            default_console: String::new(),
            non_pkg_action: NonPkgAction::Ignore,
            upload_dest: "/data/ps5upload".to_string(),
            min_seeders: 0,
            delete_after_install: false,
            delete_extracted_after_install: false,
        }
    }
}

impl Settings {
    /// Trims what can be trimmed and expands `~`. Keeps a cleared URL or watch folder empty
    /// (turning the connection or the watcher off).
    pub(crate) fn normalized(mut self) -> Self {
        self.url = self.url.trim().trim_end_matches('/').to_string();
        self.watch_folder = self
            .watch_folder
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(expand_tilde)
            .collect::<Vec<_>>()
            .join("\n");
        self.default_console = self.default_console.trim().to_string();
        let dest = self.upload_dest.trim();
        self.upload_dest = if dest == "/" {
            "/".to_string()
        } else {
            dest.trim_end_matches('/').to_string()
        };
        self.min_seeders = self.min_seeders.min(1000);
        self
    }

    pub(crate) fn configured(&self, has_key: bool) -> bool {
        !self.url.is_empty() && has_key
    }

    pub(crate) fn watching(&self, has_key: bool) -> bool {
        self.configured(has_key) && !self.watch_folder.is_empty()
    }
}

/// A partial change to the settings: absent fields stay as they are. An `api_key` of `""`
/// removes the saved key.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct Patch {
    pub(crate) url: Option<String>,
    pub(crate) api_key: Option<String>,
    pub(crate) watch_folder: Option<String>,
    pub(crate) auto_install: Option<bool>,
    pub(crate) default_console: Option<String>,
    pub(crate) non_pkg_action: Option<NonPkgAction>,
    pub(crate) upload_dest: Option<String>,
    pub(crate) min_seeders: Option<u32>,
    pub(crate) delete_after_install: Option<bool>,
    pub(crate) delete_extracted_after_install: Option<bool>,
}

#[derive(Debug)]
pub(crate) enum UpdateError {
    /// The value is not something the engine can use (400).
    Invalid(String),
    /// The settings could not be kept on disk (503).
    Unsaveable(String),
}

/// Applies `patch` to `settings` and `api_key` after checking every value, so a refused patch
/// changes nothing.
pub(crate) fn apply_patch(
    settings: &mut Settings,
    api_key: &mut Option<String>,
    patch: Patch,
) -> Result<(), String> {
    let mut next = settings.clone();
    if let Some(url) = patch.url {
        next.url = validate_url(&url)?;
    }
    if let Some(folders) = patch.watch_folder {
        next.watch_folder = folders;
    }
    if let Some(auto_install) = patch.auto_install {
        next.auto_install = auto_install;
    }
    if let Some(console) = patch.default_console {
        next.default_console = console.trim().to_string();
    }
    if let Some(action) = patch.non_pkg_action {
        next.non_pkg_action = action;
    }
    if let Some(dest) = patch.upload_dest {
        let dest = dest.trim();
        if !dest.is_empty() && !dest.starts_with('/') {
            return Err(
                "upload destination must be an absolute path on the PS5, such as /data/ps5upload"
                    .to_string(),
            );
        }
        next.upload_dest = dest.to_string();
    }
    if let Some(min) = patch.min_seeders {
        next.min_seeders = min;
    }
    if let Some(delete) = patch.delete_after_install {
        next.delete_after_install = delete;
    }
    if let Some(delete) = patch.delete_extracted_after_install {
        next.delete_extracted_after_install = delete;
    }
    let next = next.normalized();
    for line in next.watch_folder.lines() {
        if !Path::new(line).is_absolute() {
            return Err(
                "each watch folder must be an absolute path on this computer (one per line)"
                    .to_string(),
            );
        }
    }
    *settings = next;
    if let Some(key) = patch.api_key {
        let key = key.trim();
        *api_key = if key.is_empty() {
            None
        } else {
            Some(key.to_string())
        };
    }
    Ok(())
}

/// A URL Prowlarr can be reached at: `http://` or `https://`, a host, no whitespace. Empty is
/// allowed and means "no Prowlarr".
pub(crate) fn validate_url(raw: &str) -> Result<String, String> {
    let url = raw.trim().trim_end_matches('/');
    if url.is_empty() {
        return Ok(String::new());
    }
    if url.chars().any(char::is_whitespace) {
        return Err("url must not contain spaces".to_string());
    }
    let rest = if let Some(rest) = url.strip_prefix("http://") {
        rest
    } else if let Some(rest) = url.strip_prefix("https://") {
        rest
    } else {
        return Err("url must start with http:// or https://".to_string());
    };
    if rest.is_empty() || rest.starts_with('/') {
        return Err("url needs a host, such as http://127.0.0.1:9696".to_string());
    }
    let authority = rest.split('/').next().unwrap_or(rest);
    if authority.is_empty() || authority.ends_with(':') {
        return Err("url needs a host and port, such as http://127.0.0.1:9696".to_string());
    }
    Ok(url.to_string())
}

/// `~/x` becomes `<home>/x`; anything else is left as it is.
pub(crate) fn expand_tilde(path: &str) -> String {
    // HOME on Unix and macOS; USERPROFILE on Windows.
    let home = || {
        std::env::var("HOME")
            .ok()
            .filter(|h| !h.trim().is_empty())
            .or_else(|| {
                std::env::var("USERPROFILE")
                    .ok()
                    .filter(|h| !h.trim().is_empty())
            })
    };
    if path == "~" {
        return home().unwrap_or_else(|| path.to_string());
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = home() {
            return Path::new(&home).join(rest).to_string_lossy().into_owned();
        }
    }
    path.to_string()
}

/// The watch folders in the settings: one per line, trimmed, `~` expanded, empties dropped.
pub(crate) fn watch_folders(settings: &Settings) -> Vec<String> {
    settings
        .watch_folder
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(expand_tilde)
        .collect()
}

/// The last check of the watch folder.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct Status {
    /// Unix ms of the last look at the watch folder.
    pub(crate) last_scan_ms: u64,
    /// Why the last look failed, if it did.
    pub(crate) last_error: Option<String>,
}

/// One release handed to Prowlarr's download client, shown under Imports while the download
/// client works on it (until an import arrives, or for a day). Not a guarantee of progress: the
/// engine never talks to the download client itself.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Grab {
    pub(crate) id: String,
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) indexer: String,
    #[serde(default)]
    pub(crate) size: u64,
    #[serde(default)]
    pub(crate) protocol: String,
    #[serde(default)]
    pub(crate) guid: String,
    /// Unix ms it was grabbed.
    pub(crate) grabbed_ms: u64,
    /// Unix ms the first import after it was recorded (it is no longer shown as waiting).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) arrived_ms: Option<u64>,
}

/// The first grab still waiting counts as arrived once a download shows up in the watch folder.
pub(crate) fn mark_grab_arrived(data: &mut Data, now_ms: u64) {
    if let Some(grab) = data
        .grabs
        .iter_mut()
        .filter(|grab| grab.arrived_ms.is_none())
        .min_by_key(|grab| grab.grabbed_ms)
    {
        grab.arrived_ms = Some(now_ms);
    }
}

/// On disk: `api_key` is the sealed key (`base64(nonce || ciphertext)`), never the key itself.
#[derive(Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    settings: Settings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    imports: Vec<watch::Item>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    grabs: Vec<Grab>,
}

/// Everything the handlers and the watcher share.
pub(crate) struct Data {
    pub(crate) settings: Settings,
    /// The API key in memory, for the requests that need it. Sealed in the file.
    pub(crate) api_key: Option<String>,
    pub(crate) status: Status,
    pub(crate) ledger: watch::Ledger,
    pub(crate) seen: watch::Seen,
    /// Recent grabs shown as waiting for their download.
    pub(crate) grabs: Vec<Grab>,
}

pub(crate) struct Inner {
    /// `prowlarr.json`, or `None` for an engine without a state folder (and tests).
    path: Option<PathBuf>,
    /// The key the API key is sealed with; `None` in memory-only instances.
    key: Option<[u8; 32]>,
    queue: QueueState,
    data: Mutex<Data>,
}

/// Cheap to clone; every clone is the same Prowlarr state.
#[derive(Clone)]
pub(crate) struct ProwlarrState(Arc<Inner>);

impl ProwlarrState {
    /// The running engine's state: `<state dir>/prowlarr.json`. A test (`cfg!(test)`) gets a
    /// memory-only instance, so no test writes to the user's settings.
    pub(crate) fn from_env(queue: QueueState) -> Self {
        if cfg!(test) {
            return Self::open(None, None, queue);
        }
        match ps5upload_core::state_dir::state_dir() {
            Some(dir) => Self::open(Some(dir.join(FILE)), Some(dir.join(KEY_FILE)), queue),
            None => {
                crate::log_warn!("prowlarr: no state folder: settings will not be kept");
                Self::open(None, None, queue)
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn for_test(dir: &Path, queue: QueueState) -> Self {
        Self::open(Some(dir.join(FILE)), Some(dir.join(KEY_FILE)), queue)
    }

    fn open(path: Option<PathBuf>, key_path: Option<PathBuf>, queue: QueueState) -> Self {
        let mut key = None;
        if let Some(key_path) = &key_path {
            if let Some(parent) = key_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match store::load_or_create_key(key_path) {
                Ok(k) => key = Some(k),
                Err(e) => crate::log_warn!("prowlarr: {e}"),
            }
        }
        let mut settings = Settings::default();
        let mut api_key = None;
        let mut items = Vec::new();
        let mut grabs = Vec::new();
        if let Some(path) = &path {
            let mut stored: Option<Stored> = None;
            if path.exists() {
                match std::fs::read(path).map_err(|e| e.to_string()) {
                    Ok(bytes) => match serde_json::from_slice::<Stored>(&bytes) {
                        Ok(s) => stored = Some(s),
                        Err(e) => {
                            let mut aside = path.as_os_str().to_owned();
                            aside.push(".bad");
                            let aside = PathBuf::from(aside);
                            let kept = std::fs::rename(path, &aside);
                            crate::log_warn!(
                                "prowlarr: {} could not be read ({e}); {}; starting from the defaults",
                                path.display(),
                                match kept {
                                    Ok(()) => format!("kept as {}", aside.display()),
                                    Err(re) => format!("it could not be kept aside ({re})"),
                                }
                            );
                        }
                    },
                    Err(e) => crate::log_warn!("prowlarr: could not read {}: {e}", path.display()),
                }
            }
            if let Some(stored) = stored {
                settings = stored.settings.normalized();
                items = stored.imports;
                grabs = stored.grabs;
                if let Some(blob) = stored.api_key {
                    match key.as_ref().and_then(|k| store::open_sealed(k, &blob)) {
                        Some(plain) => api_key = String::from_utf8(plain).ok(),
                        None => crate::log_warn!(
                            "prowlarr: the saved API key could not be read (the key file changed or is missing); type it again"
                        ),
                    }
                }
            }
        }
        let data = Data {
            settings,
            api_key,
            status: Status::default(),
            ledger: watch::Ledger::new(items),
            seen: watch::Seen::default(),
            grabs,
        };
        Self(Arc::new(Inner {
            path,
            key,
            queue,
            data: Mutex::new(data),
        }))
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, Data> {
        self.0.data.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The state only if it is free right now (extraction progress reports use this so a busy
    /// state never stalls unpacking).
    pub(crate) fn try_lock(&self) -> Option<MutexGuard<'_, Data>> {
        self.0.data.try_lock().ok()
    }

    pub(crate) fn queue(&self) -> &QueueState {
        &self.0.queue
    }

    /// Writes the settings, the sealed API key and the import ledger to `prowlarr.json` whole or
    /// not at all. A memory-only instance (tests) has nothing to write to.
    pub(crate) fn persist_locked(&self, data: &Data) -> Result<(), String> {
        let Some(path) = &self.0.path else {
            return Ok(());
        };
        let Some(key) = &self.0.key else {
            return Err("no key to seal the API key with".to_string());
        };
        let api_key = match &data.api_key {
            Some(plain) => Some(
                store::seal(key, plain.as_bytes())
                    .map_err(|e| format!("could not encrypt the API key: {e}"))?,
            ),
            None => None,
        };
        let stored = Stored {
            settings: data.settings.clone(),
            api_key,
            imports: data.ledger.items.clone(),
            grabs: data.grabs.clone(),
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| crate::state_io::describe("Prowlarr settings", parent, &e))?;
        }
        let bytes = serde_json::to_vec_pretty(&stored).map_err(|e| e.to_string())?;
        crate::settings_store::write_atomic(path, &bytes)
            .map_err(|e| crate::state_io::describe("Prowlarr settings", path, &e))
    }

    pub(crate) fn save_best_effort(&self, data: &Data) {
        if let Err(e) = self.persist_locked(data) {
            crate::log_warn!("prowlarr: {e}");
        }
    }

    /// `{settings, status}` — the settings as the app sees them: `has_api_key`, never the key.
    pub(crate) fn view(&self) -> Value {
        view_of(&self.lock())
    }

    /// Applies `patch`, persists and returns the new view. A patch that cannot be saved is
    /// rolled back, so what the app was told is what the next engine start uses too.
    pub(crate) fn update(&self, patch: Patch) -> Result<Value, UpdateError> {
        let mut data = self.lock();
        let old_settings = data.settings.clone();
        let old_key = data.api_key.clone();
        {
            // Through the guard the two fields are borrowed as a pair, so they are split here.
            let Data {
                settings, api_key, ..
            } = &mut *data;
            if let Err(msg) = apply_patch(settings, api_key, patch) {
                data.settings = old_settings;
                data.api_key = old_key;
                return Err(UpdateError::Invalid(msg));
            }
        }
        if let Err(msg) = self.persist_locked(&data) {
            data.settings = old_settings;
            data.api_key = old_key;
            return Err(UpdateError::Unsaveable(msg));
        }
        Ok(view_of(&data))
    }

    /// Remembers a grab so the Imports card can show it while the download client works on it.
    pub(crate) fn record_grab(
        &self,
        title: &str,
        indexer: &str,
        size: u64,
        protocol: &str,
        guid: &str,
    ) {
        let title = title.trim();
        if title.is_empty() {
            return;
        }
        let mut data = self.lock();
        data.grabs
            .retain(|grab| grab.arrived_ms.is_some() || grab.guid != guid);
        data.grabs.insert(
            0,
            Grab {
                id: format!("grab-{}", uuid::Uuid::new_v4().simple()),
                title: title.to_string(),
                indexer: indexer.trim().to_string(),
                size,
                protocol: protocol.trim().to_string(),
                guid: guid.trim().to_string(),
                grabbed_ms: crate::now_ms(),
                arrived_ms: None,
            },
        );
        data.grabs.truncate(50);
        self.save_best_effort(&data);
    }

    /// The Prowlarr address and API key, for making a [`client::Client`]. `url` and `key` from a
    /// test request override the saved ones (an empty `key` keeps the saved key, so the app can
    /// test a changed URL without asking for the key again).
    pub(crate) fn connection(
        &self,
        url_override: Option<&str>,
        key_override: Option<&str>,
    ) -> Result<(String, String), String> {
        let data = self.lock();
        let url = match url_override {
            Some(raw) => validate_url(raw)?,
            None => data.settings.url.clone(),
        };
        if url.is_empty() {
            return Err("Prowlarr is not set up: enter its URL and API key first".to_string());
        }
        let key = key_override
            .map(str::trim)
            .filter(|k| !k.is_empty())
            .map(str::to_string)
            .or_else(|| data.api_key.clone())
            .filter(|k| !k.trim().is_empty());
        let Some(key) = key else {
            return Err("Prowlarr is not set up: enter its URL and API key first".to_string());
        };
        Ok((url, key))
    }
}

/// The `{settings, status}` view of a locked state: `has_api_key`, never the key itself.
fn view_of(data: &Data) -> Value {
    let has_key = data
        .api_key
        .as_ref()
        .is_some_and(|key| !key.trim().is_empty());
    let s = &data.settings;
    let folders = watch_folders(s);
    let folder_exists =
        !folders.is_empty() && folders.iter().all(|folder| Path::new(folder).is_dir());
    json!({
        "settings": {
            "url": s.url,
            "has_api_key": has_key,
            "watch_folder": s.watch_folder,
            "auto_install": s.auto_install,
            "default_console": s.default_console,
            "non_pkg_action": s.non_pkg_action,
            "upload_dest": s.upload_dest,
            "min_seeders": s.min_seeders,
            "delete_after_install": s.delete_after_install,
            "delete_extracted_after_install": s.delete_extracted_after_install,
        },
        "status": {
            "configured": s.configured(has_key),
            "watching": s.watching(has_key),
            "folder_exists": folder_exists,
            "last_scan_ms": data.status.last_scan_ms,
            "last_error": data.status.last_error,
        },
    })
}

/// Starts the watch-folder loop: scans at once, then every [`TICK`]. One per engine.
pub(crate) fn spawn(state: ProwlarrState) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            state.tick().await;
        }
    });
}

/// `GET /api/prowlarr/settings` and `PUT /api/prowlarr/settings` live in `api.rs`; the type is
/// re-exported here for the route table in `lib.rs`.
pub(crate) use api::router;
