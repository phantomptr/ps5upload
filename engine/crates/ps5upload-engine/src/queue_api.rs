//! The engine's own queue: `GET/POST /api/queue`, `POST /api/queue/{id}/pause|resume|remove|move`.
//!
//! One line per console, kept in `<data dir>/engine-queue.json`, shared by every client of this
//! engine. An item is one call of an existing route (`/api/transfer/*`, `/api/link/download`,
//! `/api/pkg/install`, and Convert's `/api/exfat/build`, `/api/fpkg/build`, `/api/folder/build`, so
//! a chain of convert-then-send runs unattended) followed through `/api/jobs/{id}`, so there is no second way to move bytes.
//! `/api/pkg/install-parts` (a package in parts on the console) answers only when the PS5 is done
//! with it: its answer is the item's end.
//!
//! Rules a client can rely on:
//! - In order, one at a time per console; different consoles run side by side.
//! - An item that was running when the engine stopped comes back `interrupted`, never restarted:
//!   `resume` is the only way it runs again. Items that were waiting carry on.
//! - A failed item is not retried on its own. Its failure may have come after the bytes landed
//!   (an install refusal), and running it again by itself is how a queue re-uploads a game.
//! - The queue waits while anything else uses the console (a job another client started, an
//!   install, a client's [`hold`](hold_handler)) and while the console's helper does not answer,
//!   so a console that is off holds the line instead of failing every item in it. Nothing here
//!   sends the helper or wakes a console.
//! - A link's token and an archive's password stay in memory: they are not written to disk or
//!   shown. An item that needs one after a restart comes back `interrupted`.
//!
//! A console whose address changed: `POST /api/queue/moved` takes its waiting items along, once the
//! engine has seen by the console's key that it is the same one.
//!
//! A client running its own queue (the app) takes a hold with `POST /api/queue/hold` while it works
//! on a console. The hold is refused while a queue item runs there, and the queue starts nothing
//! there while it lasts, so the two take turns.

use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{ConnectInfo, Path, Query, State},
    http::{header, Method, Request, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    time::{Duration, Instant},
};
use tower::ServiceExt;

use crate::event_bus::bus;
use crate::pkg_install::PkgInstallStateHandle;

const FILE: &str = "engine-queue.json";
/// Waiting items one console may have.
const MAX_WAITING: usize = 1000;
/// Finished items kept per console; the oldest go first.
const MAX_FINISHED: usize = 200;
/// An item's request, as sent. The whole file is written on each change, so a list of 100k files
/// belongs in a direct `/api/transfer/file-list` call.
const MAX_REQUEST_BYTES: usize = 1024 * 1024;
const MAX_LABEL_CHARS: usize = 200;
const MAX_TAG_CHARS: usize = 100;
const MAX_HOLDER_CHARS: usize = 100;
const DEFAULT_HOLD_S: u64 = 30;
const MAX_HOLD_S: u64 = 300;
const MAX_REPLY_BYTES: usize = 4 * 1024 * 1024;
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a console at a new address has to prove itself.
const MOVE_PROOF_WAIT: Duration = Duration::from_secs(12);

/// What an item does: one route of the API.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum ItemKind {
    #[serde(rename = "upload_file")]
    UploadFile,
    #[serde(rename = "upload_dir")]
    UploadDir,
    #[serde(rename = "upload_zip")]
    UploadZip,
    #[serde(rename = "upload_7z")]
    Upload7z,
    #[serde(rename = "upload_rar")]
    UploadRar,
    /// A tar (plain or compressed) or a lone `.zst`.
    #[serde(rename = "upload_tar")]
    UploadTar,
    #[serde(rename = "upload_file_list")]
    UploadFileList,
    #[serde(rename = "link_download")]
    LinkDownload,
    #[serde(rename = "download")]
    Download,
    #[serde(rename = "install")]
    Install,
    /// A package in parts on the console, by its first part.
    #[serde(rename = "install_parts")]
    InstallParts,
    #[serde(rename = "image_build")]
    ImageBuild,
    #[serde(rename = "package_build")]
    PackageBuild,
    #[serde(rename = "folder_build")]
    FolderBuild,
}

/// The kinds, by the names a client uses.
const KIND_NAMES: &str = "upload_file, upload_dir, upload_zip, upload_7z, upload_rar, \
                          upload_tar, upload_file_list, link_download, download, install, \
                          install_parts, image_build, package_build, folder_build";

impl ItemKind {
    fn parse(name: &str) -> Option<Self> {
        serde_json::from_value(json!(name)).ok()
    }

    fn route(self) -> &'static str {
        match self {
            ItemKind::UploadFile => "/api/transfer/file",
            ItemKind::UploadDir => "/api/transfer/dir",
            ItemKind::UploadZip => "/api/transfer/zip",
            ItemKind::Upload7z => "/api/transfer/7z",
            ItemKind::UploadRar => "/api/transfer/rar",
            ItemKind::UploadTar => "/api/transfer/tar",
            ItemKind::UploadFileList => "/api/transfer/file-list",
            ItemKind::LinkDownload => "/api/link/download",
            ItemKind::Download => "/api/transfer/download",
            ItemKind::Install => "/api/pkg/install",
            ItemKind::InstallParts => "/api/pkg/install-parts",
            ItemKind::ImageBuild => "/api/exfat/build",
            ItemKind::PackageBuild => "/api/fpkg/build",
            ItemKind::FolderBuild => "/api/folder/build",
        }
    }

    /// The route's own name for the console.
    fn console_field(self) -> &'static str {
        match self {
            ItemKind::Install => "ps5_addr",
            _ => "addr",
        }
    }

    /// The PS5 installs: once it has begun, only the PS5 stops it.
    fn installs(self) -> bool {
        matches!(self, ItemKind::Install | ItemKind::InstallParts)
    }

    /// The route takes a `tx_id`, so a stopped run picks up where it was.
    fn resumes(self) -> bool {
        !matches!(
            self,
            ItemKind::Install
                | ItemKind::InstallParts
                | ItemKind::Download
                | ItemKind::ImageBuild
                | ItemKind::PackageBuild
                | ItemKind::FolderBuild
        )
    }

    /// The route's own request type reads it. A mistake is refused when the item is added, not
    /// hours later when its turn comes.
    fn check(self, body: &Value) -> Result<(), String> {
        fn reads<T: serde::de::DeserializeOwned>(body: &Value) -> Result<(), String> {
            serde_json::from_value::<T>(body.clone())
                .map(drop)
                .map_err(|e| e.to_string())
        }
        match self {
            ItemKind::UploadFile => reads::<crate::TransferFileReq>(body),
            ItemKind::UploadDir => reads::<crate::TransferDirReq>(body),
            ItemKind::UploadZip => reads::<crate::TransferZipReq>(body),
            ItemKind::Upload7z => reads::<crate::Transfer7zReq>(body),
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            ItemKind::UploadRar => reads::<crate::TransferRarReq>(body),
            #[cfg(any(target_os = "android", target_os = "ios"))]
            ItemKind::UploadRar => Err("rar archives need the desktop app's engine".to_string()),
            ItemKind::UploadTar => reads::<crate::TransferTarReq>(body),
            ItemKind::UploadFileList => reads::<crate::TransferFileListReq>(body),
            ItemKind::LinkDownload => reads::<crate::LinkDownloadReq>(body),
            ItemKind::Download => reads::<crate::TransferDownloadReq>(body),
            ItemKind::Install => reads::<crate::install::InstallRequest>(body),
            ItemKind::InstallParts => reads::<crate::InstallPartsReq>(body),
            ItemKind::ImageBuild => reads::<crate::fpkg_api::ExfatBuildReq>(body),
            ItemKind::PackageBuild => reads::<crate::fpkg_api::BuildReq>(body),
            ItemKind::FolderBuild => reads::<crate::fpkg_api::FolderBuildReq>(body),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    /// Waits for its turn.
    Queued,
    /// Its route has been called, or is being called.
    Running,
    /// Skipped until resumed. It keeps its place.
    Paused,
    Done,
    Failed,
    /// Someone stopped its job or install directly, whatever words its error used: `code` is
    /// then `cancelled`. Not a failure: it never holds the items after a `stop_on_failure` item.
    Cancelled,
    /// Was running when the engine stopped, or its job can no longer be found.
    Interrupted,
}

impl Status {
    fn waiting(self) -> bool {
        matches!(self, Status::Queued | Status::Paused)
    }

    fn finished(self) -> bool {
        !self.waiting() && self != Status::Running
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Intent {
    /// Stop the running job and keep the item, paused.
    Pause,
    /// Stop the running job and drop the item.
    Remove,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Item {
    id: String,
    /// The console's host, lower case: what groups the line.
    console: String,
    kind: ItemKind,
    label: String,
    /// The name its adder gave it to find it again by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tag: Option<String>,
    status: Status,
    /// The route's body, without any secret.
    request: Value,
    #[serde(default)]
    stop_on_failure: bool,
    added_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    finished_at_ms: Option<u64>,
    /// The job (`/api/jobs/{id}`) or install of the current or last run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    job_id: Option<String>,
    /// Runs started, this one included.
    #[serde(default)]
    runs: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// Why it ended as it did, for a client to word: the job's or install's own reason (such as
    /// `stream_unreachable`), `cancelled`, `job_lost`, or `held_after_failure` on an item paused
    /// because an earlier `stop_on_failure` item failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    /// With code `destructive_guard`: what the install would replace, "game", "update" or "unknown".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replaces: Option<String>,
    /// How an install ended: installed, may_not_launch, unverified. Of a package in parts:
    /// installed, or delivered (the PS5 has all of an update or add-on, which can't be confirmed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    verdict: Option<String>,
    /// What the install says about its end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hint: Option<String>,
    /// The latest figures of the job, from `/api/jobs/{id}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    progress: Option<Value>,
    /// The request had a secret, which [`Self::secrets`] holds until the engine stops.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    secret_in_memory: bool,
    #[serde(skip)]
    secrets: Secrets,
    #[serde(skip)]
    intent: Option<Intent>,
}

#[derive(Clone, Debug, Default)]
struct Secrets {
    password: Option<String>,
    /// An image or folder build's `.rar` password.
    archive_password: Option<String>,
    url: Option<String>,
}

impl Secrets {
    fn is_empty(&self) -> bool {
        self.password.is_none() && self.archive_password.is_none() && self.url.is_none()
    }
}

/// The fields of a request that hold a password: an upload's `password`, a build's
/// `archive_password` (a `.rar` read in place).
const PASSWORD_FIELDS: [&str; 2] = ["password", "archive_password"];

impl Secrets {
    fn password_mut(&mut self, field: &str) -> &mut Option<String> {
        match field {
            "archive_password" => &mut self.archive_password,
            _ => &mut self.password,
        }
    }

    fn password_of(&self, field: &str) -> Option<&String> {
        match field {
            "archive_password" => self.archive_password.as_ref(),
            _ => self.password.as_ref(),
        }
    }
}

/// `https://user:pw@host/a.pkg?token=x#f` without what can carry a secret, and whether it had any.
fn url_without_secret(url: &str) -> (String, bool) {
    let end = url.find(['?', '#']).unwrap_or(url.len());
    let (mut plain, mut had) = (url[..end].to_string(), end < url.len());
    if let Some(scheme_end) = plain.find("://") {
        let host_at = scheme_end + 3;
        let authority_end = plain[host_at..]
            .find('/')
            .map_or(plain.len(), |i| host_at + i);
        if let Some(at) = plain[host_at..authority_end].rfind('@') {
            plain.replace_range(host_at..=host_at + at, "");
            had = true;
        }
    }
    if had {
        plain.push_str("?...");
    }
    (plain, had)
}

/// The link's place in a request, by kind.
fn url_slot(kind: ItemKind, body: &mut Value) -> Option<&mut Value> {
    match kind {
        ItemKind::LinkDownload => body.get_mut("url"),
        ItemKind::Install => body.get_mut("source")?.get_mut("url"),
        _ => None,
    }
}

/// Takes out of a request what must not reach the disk or another client.
fn take_secrets(kind: ItemKind, body: &mut Value) -> Secrets {
    let mut secrets = Secrets::default();
    if let Some(slot) = url_slot(kind, body) {
        if let Some(url) = slot.as_str().map(str::to_string) {
            let (plain, had) = url_without_secret(&url);
            if had {
                *slot = json!(plain);
                secrets.url = Some(url);
            }
        }
    }
    if let Some(map) = body.as_object_mut() {
        for field in PASSWORD_FIELDS {
            match map.remove(field) {
                Some(Value::String(password)) => *secrets.password_mut(field) = Some(password),
                Some(Value::Null) | None => {}
                // Not a password the route could read: the route's own check refuses it.
                Some(other) => {
                    map.insert(field.to_string(), other);
                }
            }
        }
    }
    secrets
}

/// The request as its route takes it.
fn with_secrets(item: &Item) -> Value {
    let mut body = item.request.clone();
    if let Some(url) = &item.secrets.url {
        if let Some(slot) = url_slot(item.kind, &mut body) {
            *slot = json!(url);
        }
    }
    if let Some(map) = body.as_object_mut() {
        for field in PASSWORD_FIELDS {
            if let Some(password) = item.secrets.password_of(field) {
                map.insert(field.to_string(), json!(password));
            }
        }
    }
    body
}

/// Every `ps5://<from>/…` of a request (a game on the console that a conversion reads) names the
/// console at its new address.
fn renamed_sources(v: &mut Value, from: &str, addr: &str) {
    match v {
        Value::String(s) => {
            let Some(rest) = s.strip_prefix("ps5://") else {
                return;
            };
            let Some((host, path)) = rest.split_once('/') else {
                return;
            };
            if crate::install::console_id(host).eq_ignore_ascii_case(from) {
                let to = crate::install::console_id(addr);
                *s = format!("ps5://{to}/{path}");
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|v| renamed_sources(v, from, addr)),
        Value::Object(o) => o.values_mut().for_each(|v| renamed_sources(v, from, addr)),
        _ => {}
    }
}

/// An install whose package lies on the console `from` (`source.other_console`) reads it at its
/// new address, whichever console installs it.
fn read_from_moved(request: &mut Value, from: &str, addr: &str) {
    if let Some(console) = request.pointer_mut("/source/other_console/console") {
        let there = console
            .as_str()
            .is_some_and(|c| crate::install::console_id(c).eq_ignore_ascii_case(from));
        if there {
            *console = json!(crate::install::console_id(addr));
        }
    }
}

/// A name for an item that was not given one: the last part of where it goes or comes from.
fn default_label(kind: ItemKind, body: &Value) -> String {
    let field = |name: &str| body.get(name).and_then(Value::as_str);
    let whole = match kind {
        ItemKind::Install => {
            let source = body.get("source").and_then(Value::as_object);
            source.and_then(|source| {
                source.values().find_map(|value| {
                    value
                        .as_str()
                        .or_else(|| value.get("path").and_then(Value::as_str))
                })
            })
        }
        ItemKind::InstallParts => field("path"),
        ItemKind::UploadFile => field("src"),
        ItemKind::UploadDir => field("src_dir"),
        ItemKind::UploadZip => field("zip_path"),
        ItemKind::Upload7z | ItemKind::UploadRar | ItemKind::UploadTar => field("archive_path"),
        ItemKind::UploadFileList => field("dest_root"),
        ItemKind::LinkDownload => field("url"),
        ItemKind::Download => field("src_path"),
        ItemKind::ImageBuild | ItemKind::PackageBuild | ItemKind::FolderBuild => field("source"),
    }
    .unwrap_or("");
    let plain = whole.strip_suffix("?...").unwrap_or(whole);
    plain
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_string()
}

/// Why a console's next item has not started.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum WaitingFor {
    /// A client holds the console.
    Hold,
    /// A job, install or console operation this engine did not start from the queue.
    OtherWork,
    /// A task running on the console itself (Minion's copies, a PC's on a share).
    ConsoleTask,
    /// Another surface installs on the console (Minion, another app or engine): the install
    /// slot's lease (payload/include/leases.h). Only an install item waits on it.
    Install,
    /// The console's helper does not answer.
    Console,
    /// A short pause between items.
    Settle,
}

/// What `GET /api/ps5/console-tasks` answers holds a task still running.
fn tasks_say_running(answer: &Value) -> bool {
    answer
        .get("tasks")
        .and_then(Value::as_array)
        .is_some_and(|tasks| tasks.iter().any(|t| t["state"] == "running"))
}

#[derive(Default)]
struct Book {
    items: Vec<Item>,
    /// console → holder → when the hold lapses.
    holds: HashMap<String, HashMap<String, Instant>>,
    waiting_for: HashMap<String, WaitingFor>,
    /// Consoles with a driver task.
    drivers: HashSet<String>,
    /// When a console's last item ended.
    last_ended: HashMap<String, Instant>,
    /// Numbers the saves, so an older one never lands after a newer one.
    generation: u64,
}

impl Book {
    fn find(&self, id: &str) -> Option<usize> {
        self.items.iter().position(|item| item.id == id)
    }

    fn running_on(&self, console: &str) -> Option<&Item> {
        self.items
            .iter()
            .find(|item| item.console == console && item.status == Status::Running)
    }

    fn next_on(&self, console: &str) -> Option<&Item> {
        self.items
            .iter()
            .find(|item| item.console == console && item.status == Status::Queued)
    }

    fn holders(&mut self, console: &str) -> Vec<String> {
        let now = Instant::now();
        let Some(holds) = self.holds.get_mut(console) else {
            return Vec::new();
        };
        holds.retain(|_, until| *until > now);
        let mut holders: Vec<String> = holds.keys().cloned().collect();
        if holders.is_empty() {
            self.holds.remove(console);
        }
        holders.sort();
        holders
    }

    fn position(&self, item: &Item) -> Option<usize> {
        item.status.waiting().then(|| {
            self.items
                .iter()
                .take_while(|other| other.id != item.id)
                .filter(|other| other.console == item.console && other.status.waiting())
                .count()
        })
    }

    fn view(&self, item: &Item) -> Value {
        let mut view = json!(item);
        if let Some(position) = self.position(item) {
            view["position"] = json!(position);
        }
        view
    }

    /// `item` moves to `position` among the waiting items of its console.
    fn place(&mut self, at: usize, position: usize) {
        let item = self.items.remove(at);
        let mut seen = 0;
        let mut to = None;
        for (index, other) in self.items.iter().enumerate() {
            if other.console == item.console && other.status.waiting() {
                if seen == position {
                    to = Some(index);
                    break;
                }
                seen += 1;
            }
        }
        match to {
            Some(index) => self.items.insert(index, item),
            None => {
                // Behind the last waiting item of the console: the list's end is after it.
                self.items.push(item);
            }
        }
    }

    /// Items after a failed `stop_on_failure` item wait for someone to look.
    fn hold_later_items(&mut self, at: usize) {
        let console = self.items[at].console.clone();
        let id = self.items[at].id.clone();
        for item in self.items.iter_mut().skip(at + 1) {
            if item.console == console && item.status == Status::Queued {
                item.status = Status::Paused;
                item.code = Some("held_after_failure".to_string());
                item.error = Some(format!("Held because {id} did not finish."));
            }
        }
    }

    /// What waits, or can be resumed, on `from` goes to `to` (its address `addr`): their ids, and
    /// the packages on this computer whose old install sessions name the old address. A running
    /// item stays, and so does one that is done.
    fn follow(&mut self, from: &str, to: &str, addr: &str) -> (Vec<String>, Vec<PathBuf>) {
        // Held as they would be if it failed: at the new address nothing would hold them.
        let running = self.items.iter().position(|item| {
            item.console == from && item.status == Status::Running && item.stop_on_failure
        });
        if let Some(at) = running {
            self.hold_later_items(at);
        }
        let (mut moved, mut packages) = (Vec::new(), Vec::new());
        for item in &mut self.items {
            if !matches!(item.status, Status::Running | Status::Done) {
                read_from_moved(&mut item.request, from, addr);
            }
            if item.console != from || matches!(item.status, Status::Running | Status::Done) {
                continue;
            }
            if let Some((_, package)) = install_package_of(item) {
                packages.push(package);
            }
            item.console = to.to_string();
            renamed_sources(&mut item.request, from, addr);
            if let Some(map) = item.request.as_object_mut() {
                map.insert(item.kind.console_field().to_string(), json!(addr));
            }
            moved.push(item.id.clone());
        }
        (moved, packages)
    }

    /// The oldest finished items of a console go past the limit.
    fn prune(&mut self, console: &str) {
        let finished = self
            .items
            .iter()
            .filter(|item| item.console == console && item.status.finished())
            .count();
        let mut over = finished.saturating_sub(MAX_FINISHED);
        self.items.retain(|item| {
            if over > 0 && item.console == console && item.status.finished() {
                over -= 1;
                return false;
            }
            true
        });
    }

    fn console_view(&mut self, console: &str) -> Value {
        let holders = self.holders(console);
        let running = self.running_on(console).map(|item| item.id.clone());
        let waiting = self
            .items
            .iter()
            .filter(|item| item.console == console && item.status == Status::Queued)
            .count();
        let waiting_for = self.waiting_for.get(console).copied();
        let state = if running.is_some() {
            "running"
        } else if waiting == 0 {
            "idle"
        } else {
            "waiting"
        };
        json!({
            "console": console,
            "state": state,
            "running_item": running,
            "queued": waiting,
            "waiting_for": if state == "waiting" { waiting_for } else { None },
            "holders": holders,
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Stored {
    version: u32,
    items: Vec<Value>,
}

/// How long the queue waits between looks and between items.
#[derive(Clone, Copy)]
pub(crate) struct Timing {
    pub tick: Duration,
    /// Longer than the app's look for a turn (`client/src/api/engineQueue.ts`), so a client waiting
    /// for the console gets in between two items.
    pub settle: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            tick: Duration::from_secs(1),
            settle: Duration::from_secs(3),
        }
    }
}

/// Whether a console's helper answers.
type Probe = Arc<dyn Fn(String) -> BoxFuture<'static, bool> + Send + Sync>;

async fn helper_answers(addr: String) -> bool {
    // The same path the items will take: home first, Tailscale when the console is away there
    // (`ps5upload_core::route`). The bare home address read an away console as gone for good.
    let target = ps5upload_core::route::dial_str(&ps5upload_ava1::pool::ava1_addr(&addr), 9120);
    matches!(
        tokio::time::timeout(PROBE_TIMEOUT, tokio::net::TcpStream::connect(target)).await,
        Ok(Ok(_))
    )
}

/// Whether the console answering at the second address is the one this engine met at the first:
/// proved by the key pinned for it, whatever the caller says.
type SameConsole =
    Arc<dyn Fn(String, String) -> BoxFuture<'static, ps5upload_ava1::ConsoleMatch> + Send + Sync>;

async fn proved_by_key(from: String, to: String) -> ps5upload_ava1::ConsoleMatch {
    tokio::time::timeout(
        MOVE_PROOF_WAIT,
        ps5upload_ava1::pool().same_console(&from, &to),
    )
    .await
    .unwrap_or(ps5upload_ava1::ConsoleMatch::Unknown)
}

struct Inner {
    path: Option<PathBuf>,
    book: Mutex<Book>,
    /// The engine's API: what items call.
    api: OnceLock<Router>,
    installs: OnceLock<PkgInstallStateHandle>,
    /// The link lists, which put their unpacks and installs on this queue.
    links: OnceLock<crate::archive_links::ArchiveLinks>,
    probe: Probe,
    same_console: SameConsole,
    timing: Timing,
    written: Mutex<u64>,
}

/// The queue. Cheap to clone.
#[derive(Clone)]
pub struct QueueState(Arc<Inner>);

/// The queue, for what the queue itself keeps alive.
pub(crate) struct WeakQueue(std::sync::Weak<Inner>);

impl WeakQueue {
    pub(crate) fn upgrade(&self) -> Option<QueueState> {
        self.0.upgrade().map(QueueState)
    }
}

fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    let mut file = std::fs::File::create(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, path)
}

fn read_stored(path: &std::path::Path) -> Vec<Item> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(e) => {
            // Set aside too: the next change writes this file, with only the new items in it.
            let aside = path.with_extension("json.unreadable");
            let kept = std::fs::rename(path, &aside).is_ok();
            crate::log_warn!(
                "queue: cannot read {}: {e}{}",
                path.display(),
                if kept { "; moved aside" } else { "" }
            );
            return Vec::new();
        }
    };
    let Ok(stored) = serde_json::from_slice::<Stored>(&bytes) else {
        // Kept for a person to look at; the queue must still start.
        let aside = path.with_extension("json.corrupt");
        crate::log_warn!(
            "queue: {} is not readable, moved to {}",
            path.display(),
            aside.display()
        );
        let _ = std::fs::rename(path, aside);
        return Vec::new();
    };
    stored
        .items
        .into_iter()
        .filter_map(|value| match serde_json::from_value::<Item>(value) {
            Ok(item) => Some(item),
            Err(e) => {
                // From a newer engine, say.
                crate::log_warn!("queue: dropped an item this engine cannot read: {e}");
                None
            }
        })
        .collect()
}

/// What a restart means for what was on the list. True when anything changed.
fn after_restart(book: &mut Book) -> bool {
    let mut changed = false;
    for at in 0..book.items.len() {
        let was = book.items[at].status;
        let item = &mut book.items[at];
        if was == Status::Running {
            item.status = Status::Interrupted;
            item.code = Some("interrupted".to_string());
            item.error = Some(if item.kind.installs() {
                "The engine stopped during this install, and the console may have gone on with \
                 it. Check the console first: resume runs the install again."
                    .to_string()
            } else {
                "The engine stopped during this item. Resume runs it again.".to_string()
            });
            item.finished_at_ms = Some(crate::now_ms());
            changed = true;
        } else if was.waiting() && item.secret_in_memory {
            item.status = Status::Interrupted;
            item.code = Some("secret_not_kept".to_string());
            item.error = Some(
                "The engine stopped, and this item's password or link token is not kept on disk. \
                 Add it again."
                    .to_string(),
            );
            item.finished_at_ms = Some(crate::now_ms());
            changed = true;
        }
        if was == Status::Running && book.items[at].stop_on_failure {
            book.hold_later_items(at);
        }
    }
    changed
}

impl QueueState {
    fn build(
        path: Option<PathBuf>,
        probe: Probe,
        same_console: SameConsole,
        timing: Timing,
    ) -> Self {
        let mut book = Book::default();
        if let Some(path) = &path {
            book.items = read_stored(path);
        }
        let changed = after_restart(&mut book);
        let queue = Self(Arc::new(Inner {
            path,
            book: Mutex::new(book),
            api: OnceLock::new(),
            installs: OnceLock::new(),
            links: OnceLock::new(),
            probe,
            same_console,
            timing,
            written: Mutex::new(0),
        }));
        if changed {
            queue.save_now();
        }
        queue
    }

    /// The queue of the running engine: its file under the data folder.
    pub fn from_env() -> Self {
        // A test must never read or write the user's queue: tests name their own file.
        let path = if cfg!(test) {
            None
        } else {
            ps5upload_core::state_dir::state_dir().map(|dir| dir.join(FILE))
        };
        let probe: Probe = Arc::new(|addr| Box::pin(helper_answers(addr)));
        let same_console: SameConsole = Arc::new(|from, to| Box::pin(proved_by_key(from, to)));
        Self::build(path, probe, same_console, Timing::default())
    }

    #[cfg(test)]
    pub(crate) fn for_test(
        path: Option<PathBuf>,
        answers: Arc<std::sync::atomic::AtomicBool>,
        timing: Timing,
    ) -> Self {
        let probe: Probe = Arc::new(move |_| {
            let answers = answers.clone();
            Box::pin(async move { answers.load(std::sync::atomic::Ordering::SeqCst) })
        });
        // In the tests a console keeps its address up to the last number; `.3` is another one, and
        // nobody answers at `.4`.
        let same_console: SameConsole = Arc::new(|_, to| {
            Box::pin(async move {
                match to.split(':').next().and_then(|h| h.rsplit('.').next()) {
                    Some("3") => ps5upload_ava1::ConsoleMatch::Different,
                    Some("4") => ps5upload_ava1::ConsoleMatch::Unknown,
                    _ => ps5upload_ava1::ConsoleMatch::Same,
                }
            })
        });
        Self::build(path, probe, same_console, timing)
    }

    /// Items go through this router instead of the engine's own.
    #[cfg(test)]
    pub(crate) fn use_api(&self, api: Router) {
        let _ = self.0.api.set(api);
    }

    /// The link lists that work through this queue.
    pub(crate) fn set_links(&self, links: crate::archive_links::ArchiveLinks) {
        let _ = self.0.links.set(links);
    }

    pub(crate) fn tick(&self) -> Duration {
        self.0.timing.tick
    }

    /// The item that was added with this `tag`, whatever became of it.
    pub(crate) fn tagged(&self, tag: &str) -> Option<String> {
        let book = self.book();
        let found = book.items.iter().find(|i| i.tag.as_deref() == Some(tag));
        found.map(|item| item.id.clone())
    }

    /// Takes an item that has not started (it waits, or is paused) off the queue, for its owner
    /// as the engine starts: before [`Self::attach`], so that it cannot start meanwhile. False
    /// when it is not there or has run.
    pub(crate) fn drop_unstarted(&self, id: &str) -> bool {
        {
            let mut book = self.book();
            let waits = |at: &usize| book.items[*at].status.waiting();
            let Some(at) = book.find(id).filter(waits) else {
                return false;
            };
            book.items.remove(at);
        }
        self.save_now();
        true
    }

    /// Whether the console's helper answers and it is not on its way into rest mode.
    pub(crate) async fn console_answers(&self, addr: &str) -> bool {
        if !(self.0.probe)(addr.to_string()).await {
            return false;
        }
        let host = addr.to_string();
        !tokio::task::spawn_blocking(move || crate::falls_asleep::resting(&host))
            .await
            .unwrap_or(false)
    }

    /// The consoles an install of this queue runs on or is going to: one that runs, or that waits
    /// for its turn in a line someone works on. Not a paused, failed or stopped one. A list of
    /// download links puts its packages on the queue one by one, so it counts as a whole.
    /// `answering`: without the lines that wait for a console that does not answer.
    pub(crate) fn installs_ahead(&self, answering: bool) -> Vec<String> {
        let links = self.0.links.get().map(|links| links.installing_on());
        let book = self.book();
        let ahead = |item: &&Item| {
            item.kind.installs()
                && match item.status {
                    Status::Running => true,
                    Status::Queued => {
                        let waits_for = book.waiting_for.get(&item.console);
                        book.drivers.contains(&item.console)
                            && !(answering && waits_for == Some(&WaitingFor::Console))
                    }
                    _ => false,
                }
        };
        let items = book.items.iter().filter(ahead);
        let queued = items.map(|item| item.console.clone());
        queued.chain(links.into_iter().flatten()).collect()
    }

    pub(crate) fn downgrade(&self) -> WeakQueue {
        WeakQueue(Arc::downgrade(&self.0))
    }

    /// Whether anything on the queue waits, runs or is paused, for any console.
    fn unfinished(&self) -> bool {
        self.0.links.get().is_some_and(|links| links.active())
            || self.book().items.iter().any(|i| !i.status.finished())
    }

    /// The packages on the console at `addr` that an install item still has to read: its
    /// `source.console_path` (the first part, for a package in parts), while the item waits
    /// (queued or paused) or runs. So are those an install on another console reads from this one
    /// (`source.other_console`). Console clean-up leaves them alone: nothing on the console
    /// knows this queue.
    pub(crate) fn console_packages_wanted(&self, addr: &str) -> Vec<String> {
        let console = crate::helper_stop::console_key(addr);
        self.book()
            .items
            .iter()
            .filter(|item| item.kind.installs() && !item.status.finished())
            .filter_map(|item| {
                let here = |addr: &str| crate::helper_stop::console_key(addr) == console;
                let source = item.request.get("source");
                if let Some(other) = source.and_then(|s| s.get("other_console")) {
                    let there = other.get("console")?.as_str().is_some_and(here);
                    return other.get("path")?.as_str().filter(|_| there);
                }
                if !here(&item.console) {
                    return None;
                }
                match item.kind {
                    ItemKind::InstallParts => item.request.get("path")?.as_str(),
                    _ => source?.get("console_path")?.as_str(),
                }
            })
            .map(str::to_string)
            .chain(
                self.0
                    .links
                    .get()
                    .into_iter()
                    .flat_map(|links| links.wanted_on_console(&console)),
            )
            .collect()
    }

    /// Whether an item that waits or runs still has to read one of `files` (or something in one
    /// that is a folder), on this computer or on a saved server. Downloads read the console.
    pub(crate) fn wants_source(&self, files: &[String]) -> bool {
        fn sources<'a>(v: &'a Value, named: bool, out: &mut Vec<&'a str>) {
            const NAMES: &[&str] = &[
                "src",
                "src_dir",
                "zip_path",
                "archive_path",
                "source",
                "host_file",
                "path",
                "split_root",
                "files",
            ];
            match v {
                Value::String(s) if named && !s.is_empty() => out.push(s),
                Value::Array(a) => a.iter().for_each(|v| sources(v, named, out)),
                Value::Object(o) => o
                    .iter()
                    // A package on another PS5: its path is not one here.
                    .filter(|(k, _)| k.as_str() != "other_console")
                    .for_each(|(k, v)| sources(v, NAMES.contains(&k.as_str()), out)),
                _ => {}
            }
        }
        let requests: Vec<Value> = self
            .book()
            .items
            .iter()
            .filter(|i| !i.status.finished())
            .filter(|i| !matches!(i.kind, ItemKind::Download | ItemKind::LinkDownload))
            .map(|i| i.request.clone())
            .collect();
        let downloaded = self.0.links.get().map(|links| links.wanted_files());
        if downloaded.into_iter().flatten().any(|path| {
            files
                .iter()
                .any(|f| crate::image_edit_in_place::touches(&path, f))
        }) {
            return true;
        }
        requests.iter().any(|r| {
            let mut found = Vec::new();
            sources(r, false, &mut found);
            // An install names a server file by its connection and its path there.
            let server = r.get("source").and_then(|s| s.get("remote")).and_then(|r| {
                let id = r.get("connection")?.as_str()?;
                let path = r.get("path")?.as_str()?;
                Some(format!("remote://{id}/{}", path.trim_start_matches('/')))
            });
            found.into_iter().chain(server.as_deref()).any(|s| {
                files
                    .iter()
                    .any(|f| crate::image_edit_in_place::touches(s, f))
            })
        })
    }

    /// Gives the queue the engine's API and starts what was waiting.
    pub(crate) fn attach(&self, api: Router, installs: PkgInstallStateHandle) {
        let _ = self.0.api.set(api);
        installs.payload_waits.follow_queue(self.clone());
        let _ = self.0.installs.set(installs);
        if tokio::runtime::Handle::try_current().is_ok() {
            let consoles: HashSet<String> = self
                .book()
                .items
                .iter()
                .filter(|item| item.status == Status::Queued)
                .map(|item| item.console.clone())
                .collect();
            for console in consoles {
                self.kick(&console);
            }
        }
    }

    fn book(&self) -> MutexGuard<'_, Book> {
        self.0.book.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn snapshot(&self) -> Option<(u64, Vec<u8>)> {
        self.0.path.as_ref()?;
        let mut book = self.book();
        book.generation += 1;
        let items = book.items.iter().map(|item| json!(item)).collect();
        let bytes = serde_json::to_vec_pretty(&Stored { version: 1, items }).ok()?;
        Some((book.generation, bytes))
    }

    fn write_snapshot(inner: &Inner, generation: u64, bytes: &[u8]) {
        let Some(path) = &inner.path else { return };
        let mut written = inner.written.lock().unwrap_or_else(|e| e.into_inner());
        if *written >= generation {
            return;
        }
        match write_atomic(path, bytes) {
            Ok(()) => *written = generation,
            Err(e) => crate::log_warn!(
                "queue: {}",
                crate::state_io::describe("cannot save the queue", path, &e)
            ),
        }
    }

    fn save_now(&self) {
        if let Some((generation, bytes)) = self.snapshot() {
            Self::write_snapshot(&self.0, generation, &bytes);
        }
    }

    async fn save(&self) {
        let Some((generation, bytes)) = self.snapshot() else {
            return;
        };
        let inner = self.0.clone();
        let _ = tokio::task::spawn_blocking(move || {
            Self::write_snapshot(&inner, generation, &bytes);
        })
        .await;
    }

    /// Tells `/api/events`.
    fn announce(&self, action: &'static str, id: &str) {
        let body = {
            let book = self.book();
            let Some(at) = book.find(id) else { return };
            json!({ "action": action, "item": book.view(&book.items[at]) })
        };
        bus().publish_json("queue", &body);
    }

    fn set_waiting_for(&self, console: &str, why: Option<WaitingFor>) {
        let changed = {
            let mut book = self.book();
            let old = match why {
                Some(why) => book.waiting_for.insert(console.to_string(), why),
                None => book.waiting_for.remove(console),
            };
            (old != why).then(|| book.console_view(console))
        };
        if let Some(view) = changed {
            bus().publish_json("queue", &json!({ "action": "console", "console": view }));
        }
    }

    /// Makes sure a console's line is being worked on.
    fn kick(&self, console: &str) {
        if !self.book().drivers.insert(console.to_string()) {
            return;
        }
        let queue = self.clone();
        let console = console.to_string();
        tokio::spawn(async move {
            let mut ending = DriverEnd {
                queue: queue.clone(),
                console: console.clone(),
                finished: false,
            };
            queue.drive(&console).await;
            ending.finished = true;
        });
    }

    async fn drive(&self, console: &str) {
        loop {
            match self.next_step(console).await {
                Step::Stop => return,
                Step::Wait(why) => {
                    self.set_waiting_for(console, why);
                    tokio::time::sleep(self.0.timing.tick).await;
                }
                Step::Run(id) => {
                    self.set_waiting_for(console, None);
                    self.announce("started", &id);
                    self.save().await;
                    self.run_item(&id).await;
                }
            }
        }
    }

    /// Asked only as an item is about to start, and while one waits. A helper too old to say, or
    /// that doesn't answer this, stops nothing: the probe above is what says it is there.
    async fn a_task_runs_on(&self, console: &str) -> bool {
        let path = format!(
            "/api/ps5/console-tasks?addr={}",
            crate::mcp::encode_component(console)
        );
        let (status, answer) = self.call(Method::GET, &path, None).await;
        status.is_success() && tasks_say_running(&answer)
    }

    fn console_is_in_use(&self, console: &str) -> bool {
        crate::helper_stop::holds_queue(console)
            // A restore's automatic finish runs without the install slot; the install would be
            // refused as busy meanwhile.
            || crate::title_restore_api::console_busy(console)
            || self
                .0
                .installs
                .get()
                .is_some_and(|installs| installs.jobs.active_for(console))
    }

    async fn next_step(&self, console: &str) -> Step {
        let head = {
            let mut book = self.book();
            let Some(head) = book.next_on(console).map(|item| item.id.clone()) else {
                // Under the lock: an item added from now on starts a new driver.
                book.drivers.remove(console);
                book.waiting_for.remove(console);
                return Step::Stop;
            };
            if !book.holders(console).is_empty() {
                return Step::Wait(Some(WaitingFor::Hold));
            }
            let settled = book
                .last_ended
                .get(console)
                .is_none_or(|ended| ended.elapsed() >= self.0.timing.settle);
            if !settled {
                return Step::Wait(Some(WaitingFor::Settle));
            }
            head
        };
        if self.console_is_in_use(console) {
            return Step::Wait(Some(WaitingFor::OtherWork));
        }
        if !(self.0.probe)(console.to_string()).await {
            return Step::Wait(Some(WaitingFor::Console));
        }
        let host = console.to_string();
        if tokio::task::spawn_blocking(move || crate::falls_asleep::resting(&host))
            .await
            .unwrap_or(false)
        {
            return Step::Wait(Some(WaitingFor::Console));
        }
        if self.a_task_runs_on(console).await {
            return Step::Wait(Some(WaitingFor::ConsoleTask));
        }
        let head_installs = {
            let book = self.book();
            book.find(&head)
                .is_some_and(|at| book.items[at].kind.installs())
        };
        if head_installs {
            let c = console.to_string();
            let held =
                tokio::task::spawn_blocking(move || crate::console_sync_api::install_holder(&c))
                    .await
                    .ok()
                    .flatten();
            if held.is_some() {
                return Step::Wait(Some(WaitingFor::Install));
            }
        }
        let mut book = self.book();
        // The probe took a moment: the line or the holds may have changed.
        if book.next_on(console).map(|item| item.id.as_str()) != Some(head.as_str())
            || !book.holders(console).is_empty()
        {
            return Step::Wait(None);
        }
        let Some(at) = book.find(&head) else {
            return Step::Wait(None);
        };
        let item = &mut book.items[at];
        item.status = Status::Running;
        item.started_at_ms = Some(crate::now_ms());
        item.finished_at_ms = None;
        item.job_id = None;
        item.error = None;
        item.code = None;
        item.replaces = None;
        item.verdict = None;
        item.hint = None;
        item.progress = None;
        item.runs += 1;
        Step::Run(head)
    }

    pub(crate) async fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> (StatusCode, Value) {
        let Some(api) = self.0.api.get() else {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "the engine's API is not ready" }),
            );
        };
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, "127.0.0.1");
        let request_body = match body {
            Some(json) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(json.to_string())
            }
            None => Body::empty(),
        };
        let Ok(mut request) = builder.body(request_body) else {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "the request could not be made" }),
            );
        };
        // As a caller on this computer, which a route that asks is told.
        let peer = SocketAddr::from(([127, 0, 0, 1], 0));
        request.extensions_mut().insert(ConnectInfo(peer));
        let response = api
            .clone()
            .oneshot(request)
            .await
            .unwrap_or_else(|never| match never {});
        let status = response.status();
        let bytes = to_bytes(response.into_body(), MAX_REPLY_BYTES)
            .await
            .unwrap_or_default();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// Ends an item and says so. An item someone asked to remove goes away instead.
    async fn finish(&self, id: &str, end: End) {
        let (removed, console) = {
            let mut book = self.book();
            let Some(at) = book.find(id) else { return };
            let intent = book.items[at].intent.take();
            let console = book.items[at].console.clone();
            book.last_ended.insert(console.clone(), Instant::now());
            let stopped = end.status == Status::Cancelled;
            // However the run ended: the client was told it is going, and a run that got to its end
            // before the cancel reached it, or a route that refused, changes nothing about that.
            let removed = intent == Some(Intent::Remove);
            if removed {
                let view = book.view(&book.items[at]);
                book.items.remove(at);
                bus().publish_json("queue", &json!({ "action": "removed", "item": view }));
            } else {
                let item = &mut book.items[at];
                item.status = if stopped && intent == Some(Intent::Pause) {
                    Status::Paused
                } else {
                    end.status
                };
                item.finished_at_ms = Some(crate::now_ms());
                item.error = end.error;
                item.code = end.code;
                item.replaces = end.replaces;
                item.verdict = end.verdict;
                item.hint = end.hint;
                let holds = item.stop_on_failure
                    && matches!(item.status, Status::Failed | Status::Interrupted);
                if holds {
                    book.hold_later_items(at);
                }
            }
            book.prune(&console);
            (removed, console)
        };
        if !removed {
            self.announce("ended", id);
        }
        crate::log_info!("queue: {console} item {id} ended (removed: {removed})");
        self.save().await;
    }

    async fn run_item(&self, id: &str) {
        let start = {
            let book = self.book();
            book.find(id).map(|at| {
                let item = &book.items[at];
                (item.kind, with_secrets(item))
            })
        };
        let Some((kind, body)) = start else { return };
        let (status, reply) = self.call(Method::POST, kind.route(), Some(&body)).await;
        if install_slot_taken(kind, status, &reply) {
            // Another install took the console first: back in line, ahead of the rest.
            {
                let mut book = self.book();
                if let Some(at) = book.find(id) {
                    let item = &mut book.items[at];
                    item.status = Status::Queued;
                    item.started_at_ms = None;
                    item.runs = item.runs.saturating_sub(1);
                    let console = item.console.clone();
                    book.last_ended.insert(console, Instant::now());
                }
            }
            self.announce("requeued", id);
            self.save().await;
            return;
        }
        if kind == ItemKind::InstallParts {
            // The route answers when the PS5 is done with the package: its answer is the end.
            self.finish(id, parts_end(status, &reply)).await;
            return;
        }
        if !status.is_success() {
            self.finish(id, End::refused(status, &reply)).await;
            return;
        }
        let field = if kind == ItemKind::Install {
            "job"
        } else {
            "job_id"
        };
        let Some(job) = reply.get(field).and_then(Value::as_str).map(str::to_string) else {
            let end = End::failed(
                format!(
                    "{} answered without saying which job it started.",
                    kind.route()
                ),
                "no_job_id".to_string(),
            );
            self.finish(id, end).await;
            return;
        };
        {
            let mut book = self.book();
            if let Some(at) = book.find(id) {
                book.items[at].job_id = Some(job.clone());
            }
        }
        self.announce("job_started", id);
        self.save().await;
        let end = self.follow(id, kind, &job).await;
        self.finish(id, end).await;
    }

    /// Follows the job to its end.
    async fn follow(&self, id: &str, kind: ItemKind, job: &str) -> End {
        let path = format!("/api/jobs/{job}");
        let mut stop_sent = false;
        loop {
            let wants_stop = {
                let book = self.book();
                book.find(id)
                    .is_some_and(|at| book.items[at].intent.is_some())
            };
            if wants_stop && !stop_sent {
                let cancel = format!("/api/jobs/{job}/cancel");
                self.call(Method::POST, &cancel, None).await;
                stop_sent = true;
            }
            let (status, state) = self.call(Method::GET, &path, None).await;
            if !status.is_success() {
                return End {
                    status: Status::Interrupted,
                    error: Some(format!("Job {job} can no longer be found.")),
                    code: Some("job_lost".to_string()),
                    replaces: None,
                    verdict: None,
                    hint: None,
                };
            }
            let end = if kind == ItemKind::Install {
                install_end(&state)
            } else {
                job_end(&state)
            };
            // The last figures too: a job can end between two looks.
            self.note_progress(id, kind, &state);
            if let Some(end) = end {
                return end;
            }
            tokio::time::sleep(self.0.timing.tick).await;
        }
    }

    fn note_progress(&self, id: &str, kind: ItemKind, state: &Value) {
        let names: &[&str] = if kind == ItemKind::Install {
            &["phase", "metrics"]
        } else {
            &[
                "bytes_sent",
                "total_bytes",
                "resumed_bytes",
                "files_sent",
                "files_count",
                "phase",
                "stage",
            ]
        };
        let mut progress = serde_json::Map::new();
        for name in names {
            if let Some(value) = state.get(*name) {
                progress.insert((*name).to_string(), value.clone());
            }
        }
        let mut book = self.book();
        if let Some(at) = book.find(id) {
            book.items[at].progress = Some(Value::Object(progress));
        }
    }
}

enum Step {
    Stop,
    Wait(Option<WaitingFor>),
    Run(String),
}

/// A driver that does not reach its end (a panic, the runtime shutting down) gives its console up
/// and leaves its running item with nobody following it: that item is interrupted, as after a
/// crash. One that ended normally gave the console up in [`QueueState::next_step`], and a new driver
/// may already own it.
struct DriverEnd {
    queue: QueueState,
    console: String,
    finished: bool,
}

impl Drop for DriverEnd {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let mut orphaned = None;
        {
            let mut book = self.queue.book();
            book.drivers.remove(&self.console);
            let found = book
                .items
                .iter()
                .position(|item| item.console == self.console && item.status == Status::Running);
            if let Some(at) = found {
                let item = &mut book.items[at];
                item.status = Status::Interrupted;
                item.code = Some("interrupted".to_string());
                item.error = Some("The queue stopped following this item.".to_string());
                item.finished_at_ms = Some(crate::now_ms());
                item.intent = None;
                orphaned = Some(item.id.clone());
            }
        }
        if let Some(id) = orphaned {
            self.queue.announce("ended", &id);
            self.queue.save_now();
        }
    }
}

/// How a run ended.
struct End {
    status: Status,
    error: Option<String>,
    code: Option<String>,
    replaces: Option<String>,
    verdict: Option<String>,
    hint: Option<String>,
}

impl End {
    fn with_status(status: Status) -> Self {
        End {
            status,
            error: None,
            code: None,
            replaces: None,
            verdict: None,
            hint: None,
        }
    }

    fn failed(error: String, code: String) -> Self {
        End {
            error: Some(error),
            code: Some(code),
            ..End::with_status(Status::Failed)
        }
    }

    /// The route refused to start.
    fn refused(status: StatusCode, reply: &Value) -> Self {
        let error = reply
            .get("error")
            .and_then(Value::as_str)
            .map_or_else(|| format!("the route answered {status}"), str::to_string);
        let code = reply
            .get("code")
            .or_else(|| reply.get("reason"))
            .and_then(Value::as_str)
            .map_or_else(
                || crate::api_errors::code_for_status(status),
                str::to_string,
            );
        End::failed(error, code)
    }
}

/// The console was busy with another install when this one was to start, so nothing was begun:
/// the install route's `busy`, and for a package in parts the helper's own words.
fn install_slot_taken(kind: ItemKind, status: StatusCode, reply: &Value) -> bool {
    let error = reply.get("error").and_then(Value::as_str).unwrap_or("");
    match kind {
        ItemKind::Install => status == StatusCode::CONFLICT && error == "busy",
        ItemKind::InstallParts => {
            let busy = ["pkg_install_busy", "pkg_install_daemon_busy"];
            !status.is_success() && busy.iter().any(|word| error.contains(word))
        }
        _ => false,
    }
}

/// How the install of a package in parts ended, from what its route answered. A refusal's `code`
/// is the helper's own word for it (`pkg_part_missing`, `pkg_install_already_installed`, ...).
fn parts_end(status: StatusCode, reply: &Value) -> End {
    let field = |name: &str| reply.get(name).and_then(Value::as_str);
    if status.is_success() {
        return End {
            verdict: Some(field("verdict").unwrap_or("delivered").to_string()),
            ..End::with_status(Status::Done)
        };
    }
    let error = field("error").unwrap_or("");
    if error == "cancelled" {
        return End {
            code: Some("cancelled".to_string()),
            ..End::with_status(Status::Cancelled)
        };
    }
    let mut end = End::refused(status, reply);
    // `payload rejected PKG_INSTALL(<first part>): <cause>`.
    let said = error.split_once("): ").map_or(error, |(_, cause)| cause);
    let word = said
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'))
        .next()
        .unwrap_or("");
    if word.starts_with("pkg_") {
        end.code = Some(word.to_string());
    }
    end
}

/// A transfer job's end, from its snapshot. `None` while it runs.
fn job_end(state: &Value) -> Option<End> {
    let field = |name: &str| state.get(name).and_then(Value::as_str);
    match field("status")? {
        "done" => Some(End::with_status(Status::Done)),
        "failed" => {
            let error = field("error").unwrap_or("the job failed");
            // Stopped, not failed: the job's typed reason says so, however its error is worded
            // ("cancelled; nothing was written", "uploading x: transfer_cancelled"). Read from the
            // error alone, those were failures: a paused item was held as failed, and a run set
            // to stop on a failure stopped.
            if crate::is_cancelled_end(field("error_reason"), field("error")) {
                return Some(End {
                    code: Some("cancelled".to_string()),
                    ..End::with_status(Status::Cancelled)
                });
            }
            Some(End::failed(
                field("error_detail").unwrap_or(error).to_string(),
                field("error_reason").unwrap_or("job_failed").to_string(),
            ))
        }
        _ => None,
    }
}

/// An install's end, from its status. `None` while it runs.
fn install_end(state: &Value) -> Option<End> {
    let field = |name: &str| state.get(name).and_then(Value::as_str);
    let hint = field("hint").map(str::to_string);
    let verdict = field("verdict").map(str::to_string);
    // An update that did not apply ends in phase `done` with verdict `failed`: it failed.
    let phase = match field("phase")? {
        "done" if verdict.as_deref() == Some("failed") => "failed",
        phase => phase,
    };
    match phase {
        "done" => Some(End {
            verdict,
            hint,
            ..End::with_status(Status::Done)
        }),
        "failed" => {
            let reason = field("reason").unwrap_or("install_failed");
            if reason == "cancelled" {
                return Some(End {
                    code: Some("cancelled".to_string()),
                    hint,
                    ..End::with_status(Status::Cancelled)
                });
            }
            Some(End {
                error: Some(
                    hint.clone()
                        .unwrap_or_else(|| "the install failed".to_string()),
                ),
                code: Some(reason.to_string()),
                replaces: field("replaces").map(str::to_string),
                verdict,
                hint,
                ..End::with_status(Status::Failed)
            })
        }
        _ => None,
    }
}

// ─── Routes ──────────────────────────────────────────────────────────────────

pub(crate) fn fail(status: StatusCode, code: &str, error: impl Into<String>) -> Response {
    (status, Json(json!({ "error": error.into(), "code": code }))).into_response()
}

fn no_such_item(id: &str) -> Response {
    fail(
        StatusCode::NOT_FOUND,
        "not_found",
        format!("no queue item {id}"),
    )
}

/// The console's address and the key its line goes by.
pub(crate) fn named_console(console: Option<String>) -> Option<(String, String)> {
    let addr = crate::required_console_addr(console)?;
    let key = crate::install::console_id(&addr).to_ascii_lowercase();
    (!key.is_empty()).then_some((addr, key))
}

pub(crate) fn no_console() -> Response {
    fail(
        StatusCode::BAD_REQUEST,
        "missing_console",
        "console is required: say which console this acts on",
    )
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default, alias = "addr", alias = "host")]
    console: Option<String>,
}

/// GET /api/queue?console= — one console's line, or every console's. Answers `{items, consoles}`:
/// each item is `{id, console, kind, label, tag?, status, request, stop_on_failure, added_at_ms,
/// started_at_ms?, finished_at_ms?, job_id?, runs, error?, code?, verdict?, hint?, progress?,
/// position?}`, `status` one of `queued`, `running`, `paused`, `done`, `failed`, `cancelled`
/// (stopped, not failed: `code` `cancelled`) or `interrupted`; `position` is a waiting item's
/// place in its console's line.
async fn list_handler(State(queue): State<QueueState>, Query(q): Query<ListQuery>) -> Response {
    let wanted = q
        .console
        .filter(|c| !c.trim().is_empty())
        .map(|c| named_console(Some(c)));
    let wanted = match wanted {
        Some(None) => return no_console(),
        Some(Some((_, key))) => Some(key),
        None => None,
    };
    let mut book = queue.book();
    let mut consoles: Vec<String> = book.items.iter().map(|i| i.console.clone()).collect();
    consoles.extend(book.holds.keys().cloned());
    consoles.sort();
    consoles.dedup();
    if let Some(key) = &wanted {
        consoles.retain(|console| console == key);
        if consoles.is_empty() {
            consoles.push(key.clone());
        }
    }
    let items: Vec<Value> = book
        .items
        .iter()
        .filter(|item| wanted.as_ref().is_none_or(|key| &item.console == key))
        .map(|item| book.view(item))
        .collect();
    let consoles: Vec<Value> = consoles.iter().map(|c| book.console_view(c)).collect();
    Json(json!({ "items": items, "consoles": consoles })).into_response()
}

#[derive(Deserialize)]
struct AddBody {
    #[serde(default, alias = "addr", alias = "host")]
    console: Option<String>,
    kind: String,
    /// The body of the kind's route. Its console is this item's.
    #[serde(default)]
    request: Value,
    #[serde(default)]
    label: Option<String>,
    /// A name of the adder's own, kept with the item and given back with it: at most 100
    /// characters. For an adder that has to find its item again when it could not write the
    /// item's id down (it was stopped in between).
    #[serde(default)]
    tag: Option<String>,
    /// Among the console's waiting items, from 0. Left out, the end of the line.
    #[serde(default)]
    position: Option<usize>,
    /// If this item fails, the ones after it are paused for someone to look at.
    #[serde(default)]
    stop_on_failure: bool,
}

/// POST /api/queue — adds an item. 201 with the item.
async fn add_handler(State(queue): State<QueueState>, Json(body): Json<AddBody>) -> Response {
    let Some((addr, console)) = named_console(body.console) else {
        return no_console();
    };
    let Some(kind) = ItemKind::parse(&body.kind) else {
        return fail(
            StatusCode::BAD_REQUEST,
            "unknown_kind",
            format!("kind cannot be {}: use one of {KIND_NAMES}", body.kind),
        );
    };
    let Value::Object(mut fields) = body.request else {
        return fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!(
                "request must be an object: the body of {} without the console",
                kind.route()
            ),
        );
    };
    // The item's console is the only one: an alias left in would make the field a duplicate.
    for alias in ["addr", "console", "host", "ps5_addr"] {
        fields.remove(alias);
    }
    fields.insert(kind.console_field().to_string(), json!(addr));
    if kind.resumes() && fields.get("tx_id").is_none_or(Value::is_null) {
        // Its own id from the start, so a pause or a retry picks up what already landed.
        fields.insert(
            "tx_id".to_string(),
            json!(uuid::Uuid::new_v4().simple().to_string()),
        );
    }
    let mut request = Value::Object(fields);
    if let Err(problem) = kind.check(&request) {
        return fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("request does not fit {}: {problem}", kind.route()),
        );
    }
    if let Some(tx_id) = request.get("tx_id").and_then(Value::as_str) {
        if let Err(problem) = crate::parse_or_random_tx_id(Some(tx_id)) {
            return fail(StatusCode::BAD_REQUEST, "bad_request", problem.to_string());
        }
    }
    if request.to_string().len() > MAX_REQUEST_BYTES {
        return fail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request_too_large",
            format!(
                "this request is over {} MiB, too large to keep in the queue: call {} directly",
                MAX_REQUEST_BYTES / (1024 * 1024),
                kind.route()
            ),
        );
    }
    let secrets = take_secrets(kind, &mut request);
    let label = body
        .label
        .map(|label| {
            label
                .trim()
                .chars()
                .take(MAX_LABEL_CHARS)
                .collect::<String>()
        })
        .filter(|label| !label.is_empty())
        .unwrap_or_else(|| default_label(kind, &request));
    let tag = body.tag.filter(|tag| !tag.is_empty());
    if tag
        .as_ref()
        .is_some_and(|t| t.chars().count() > MAX_TAG_CHARS)
    {
        return fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("tag must be at most {MAX_TAG_CHARS} characters"),
        );
    }
    let id = format!("q-{}", uuid::Uuid::new_v4().simple());
    let item = Item {
        id: id.clone(),
        console: console.clone(),
        kind,
        label,
        tag,
        status: Status::Queued,
        request,
        stop_on_failure: body.stop_on_failure,
        added_at_ms: crate::now_ms(),
        started_at_ms: None,
        finished_at_ms: None,
        job_id: None,
        runs: 0,
        error: None,
        code: None,
        replaces: None,
        verdict: None,
        hint: None,
        progress: None,
        secret_in_memory: !secrets.is_empty(),
        secrets,
        intent: None,
    };
    let view = {
        let mut book = queue.book();
        let waiting = book
            .items
            .iter()
            .filter(|other| other.console == console && other.status.waiting())
            .count();
        if waiting >= MAX_WAITING {
            return fail(
                StatusCode::CONFLICT,
                "queue_full",
                format!("{console} already has {MAX_WAITING} items waiting"),
            );
        }
        book.items.push(item);
        if let Some(position) = body.position {
            let at = book.items.len() - 1;
            book.place(at, position);
        }
        let at = book.find(&id).unwrap_or(0);
        book.view(&book.items[at])
    };
    queue.announce("added", &id);
    queue.save().await;
    queue.kick(&console);
    (StatusCode::CREATED, Json(view)).into_response()
}

/// GET /api/queue/{id}
async fn get_handler(State(queue): State<QueueState>, Path(id): Path<String>) -> Response {
    let book = queue.book();
    match book.find(&id) {
        Some(at) => Json(book.view(&book.items[at])).into_response(),
        None => no_such_item(&id),
    }
}

/// POST /api/queue/{id}/pause — a waiting item is skipped until resumed. A running upload stops
/// the way a cancel does, what landed stays, and `resume` picks up from it. An install or a
/// download cannot pause once running.
async fn pause_handler(State(queue): State<QueueState>, Path(id): Path<String>) -> Response {
    let view = {
        let mut book = queue.book();
        let Some(at) = book.find(&id) else {
            return no_such_item(&id);
        };
        let item = &mut book.items[at];
        match item.status {
            Status::Queued => {
                item.status = Status::Paused;
            }
            Status::Paused => {}
            Status::Running if item.kind.installs() => {
                return fail(
                    StatusCode::CONFLICT,
                    "install_cannot_pause",
                    "a running install cannot pause: the console goes on with it",
                );
            }
            Status::Running if !item.kind.resumes() => {
                return fail(
                    StatusCode::CONFLICT,
                    "cannot_pause",
                    "a running download cannot pause: remove it with cancel to stop it",
                );
            }
            Status::Running => {
                if item.intent == Some(Intent::Remove) {
                    return fail(
                        StatusCode::CONFLICT,
                        "item_stopping",
                        "this item is already being removed",
                    );
                }
                // It says `paused` once its job has stopped.
                item.intent = Some(Intent::Pause);
            }
            _ => {
                return fail(
                    StatusCode::CONFLICT,
                    "item_finished",
                    "this item has finished: there is nothing to pause",
                );
            }
        }
        book.view(&book.items[at])
    };
    queue.announce("paused", &id);
    queue.save().await;
    Json(view).into_response()
}

/// POST /api/queue/{id}/resume — a paused item waits for its turn again. So does a failed,
/// cancelled or interrupted one: this is the only way an item runs a second time.
async fn resume_handler(State(queue): State<QueueState>, Path(id): Path<String>) -> Response {
    let (view, console) = {
        let mut book = queue.book();
        let Some(at) = book.find(&id) else {
            return no_such_item(&id);
        };
        let item = &mut book.items[at];
        match item.status {
            Status::Paused | Status::Failed | Status::Cancelled | Status::Interrupted => {
                if item.secret_in_memory && item.secrets.is_empty() {
                    return fail(
                        StatusCode::CONFLICT,
                        "secret_not_kept",
                        "this item's password or link token was not kept over a restart: add it \
                         again",
                    );
                }
                item.status = Status::Queued;
                item.error = None;
                item.code = None;
                item.finished_at_ms = None;
            }
            Status::Queued => {}
            Status::Running => {
                if item.intent.is_some() {
                    return fail(
                        StatusCode::CONFLICT,
                        "item_stopping",
                        "this item is stopping: resume it once it says paused",
                    );
                }
            }
            Status::Done => {
                return fail(
                    StatusCode::CONFLICT,
                    "item_finished",
                    "this item has finished: add it again to run it again",
                );
            }
        }
        let console = item.console.clone();
        (book.view(&book.items[at]), console)
    };
    queue.announce("resumed", &id);
    queue.save().await;
    queue.kick(&console);
    Json(view).into_response()
}

#[derive(Default, Deserialize)]
struct RemoveBody {
    /// Also stop the item's running upload or download.
    #[serde(default)]
    cancel: bool,
}

/// POST /api/queue/{id}/remove — drops an item that is not running. A running upload or download
/// needs `cancel: true`: it stops and goes (202). A running install is never removed: the console
/// goes on with it whatever the queue says (one of a package in parts until the PS5 is done). An
/// install from a package on this computer that has ended without its session (one the PS5 may
/// resume) gives that session up as it goes: the package is free to rename, and the PS5, should
/// it come back for it, is told it is over.
async fn remove_handler(
    State(queue): State<QueueState>,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Response {
    // The body may be left out.
    let body = if bytes.iter().all(u8::is_ascii_whitespace) {
        RemoveBody::default()
    } else {
        match serde_json::from_slice(&bytes) {
            Ok(body) => body,
            Err(e) => {
                return fail(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    format!("bad body: {e}"),
                )
            }
        }
    };
    let view = {
        let mut book = queue.book();
        let Some(at) = book.find(&id) else {
            return no_such_item(&id);
        };
        if book.items[at].status == Status::Running {
            if book.items[at].kind == ItemKind::InstallParts {
                return fail(
                    StatusCode::CONFLICT,
                    "install_running",
                    "a running install cannot be removed: the item can go once the PS5 is done \
                     with the package",
                );
            }
            if book.items[at].kind == ItemKind::Install {
                return fail(
                    StatusCode::CONFLICT,
                    "install_running",
                    "a running install cannot be removed: POST /api/pkg/install/stop stops \
                     following it, then the item can go",
                );
            }
            if !body.cancel {
                return fail(
                    StatusCode::CONFLICT,
                    "item_running",
                    "this item is running: send {\"cancel\": true} to stop it and remove it",
                );
            }
            book.items[at].intent = Some(Intent::Remove);
            let view = book.view(&book.items[at]);
            drop(book);
            return (
                StatusCode::ACCEPTED,
                Json(json!({ "removing": true, "item": view })),
            )
                .into_response();
        }
        let view = book.view(&book.items[at]);
        let gone = book.items.remove(at);
        drop(book);
        // An install that ended without its session (a stall the console may resume) holds its
        // package against a rename (`pkg_install::serving`): removing it is the way to free it.
        if let (Some((console, path)), Some(installs)) =
            (install_package_of(&gone), queue.0.installs.get())
        {
            crate::pkg_install::release_sessions_of(installs, &console, &path);
        }
        view
    };
    bus().publish_json("queue", &json!({ "action": "removed", "item": view }));
    queue.save().await;
    Json(json!({ "removed": true, "id": id })).into_response()
}

/// The console and the package on this computer of an install item, whose install sessions go
/// when it is removed; `None` for any other item, or an install from anywhere else.
fn install_package_of(item: &Item) -> Option<(String, PathBuf)> {
    if item.kind != ItemKind::Install {
        return None;
    }
    let path = item.request.get("source")?.get("host_file")?.as_str()?;
    Some((item.console.clone(), PathBuf::from(path)))
}

#[derive(Deserialize)]
struct MoveBody {
    /// Among the console's waiting items, from 0. Past the end means the end.
    position: usize,
}

/// POST /api/queue/{id}/move {position} — a new place among the waiting items.
async fn move_handler(
    State(queue): State<QueueState>,
    Path(id): Path<String>,
    Json(body): Json<MoveBody>,
) -> Response {
    let view = {
        let mut book = queue.book();
        let Some(at) = book.find(&id) else {
            return no_such_item(&id);
        };
        if !book.items[at].status.waiting() {
            return fail(
                StatusCode::CONFLICT,
                "not_waiting",
                "only an item that is waiting can move",
            );
        }
        book.place(at, body.position);
        let at = book.find(&id).unwrap_or(0);
        book.view(&book.items[at])
    };
    queue.announce("moved", &id);
    queue.save().await;
    Json(view).into_response()
}

#[derive(Deserialize)]
struct MovedBody {
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
}

/// POST /api/queue/moved {from, to} — the console at `from` now answers at `to` (a new address from
/// the router): its items that wait, are paused or can be resumed go to the new address, each with
/// its request. A running item stays where it is. The engine checks that it is the same console by
/// its key and changes nothing otherwise: 409 `not_same_console`, or `not_proved` when nothing
/// answered there or this engine never met the console at `from`. Answers `{moved: [ids], console}`.
async fn moved_handler(State(queue): State<QueueState>, Json(body): Json<MovedBody>) -> Response {
    let (Some((old, from)), Some((addr, to))) = (named_console(body.from), named_console(body.to))
    else {
        return fail(
            StatusCode::BAD_REQUEST,
            "missing_console",
            "from and to are required: the console's old address and its new one",
        );
    };
    if from == to {
        return Json(json!({ "moved": [], "console": to })).into_response();
    }
    match (queue.0.same_console)(old, addr.clone()).await {
        ps5upload_ava1::ConsoleMatch::Same => {}
        ps5upload_ava1::ConsoleMatch::Different => {
            return fail(
                StatusCode::CONFLICT,
                "not_same_console",
                format!("another console answers at {to}: nothing was changed"),
            );
        }
        ps5upload_ava1::ConsoleMatch::Unknown => {
            return fail(
                StatusCode::CONFLICT,
                "not_proved",
                format!("{to} could not be shown to be the console at {from}: nothing was changed"),
            );
        }
    }
    if let Some(links) = queue.0.links.get() {
        links.follow_console(&from, &to, &addr).await;
    }
    let (moved, packages) = queue.book().follow(&from, &to, &addr);
    // An ended install's session names the old address, where nobody asks for it any more; kept, it
    // would only hold its package against a rename.
    if let Some(installs) = queue.0.installs.get() {
        for package in &packages {
            crate::pkg_install::release_sessions_of(installs, &from, package);
        }
    }
    if !moved.is_empty() {
        crate::log_info!("queue: {} item(s) follow {from} to {to}", moved.len());
        for id in &moved {
            queue.announce("moved", id);
        }
        queue.save().await;
        queue.kick(&to);
    }
    Json(json!({ "moved": moved, "console": to })).into_response()
}

#[derive(Deserialize)]
struct HoldBody {
    #[serde(default, alias = "addr", alias = "host")]
    console: Option<String>,
    holder: String,
    #[serde(default)]
    ttl_s: Option<u64>,
}

/// POST /api/queue/hold {console, holder, ttl_s?} — a client runs work of its own on this console:
/// the queue starts nothing there until the hold lapses or is released. Refused with 409
/// `queue_running` while a queue item runs there; the client waits and asks again. Asking again
/// also keeps a hold going.
async fn hold_handler(State(queue): State<QueueState>, Json(body): Json<HoldBody>) -> Response {
    let Some((_, console)) = named_console(body.console) else {
        return no_console();
    };
    let holder = body.holder.trim();
    if holder.is_empty() || holder.chars().count() > MAX_HOLDER_CHARS {
        return fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("holder must be 1 to {MAX_HOLDER_CHARS} characters"),
        );
    }
    let ttl = body.ttl_s.unwrap_or(DEFAULT_HOLD_S).clamp(1, MAX_HOLD_S);
    let held = {
        let mut book = queue.book();
        // A holder keeping its hold going while an item runs: only possible if its hold lapsed.
        if let Some(item) = book.running_on(&console) {
            let view = book.view(item);
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "error": "the engine's queue is running an item on this console",
                    "code": "queue_running",
                    "item": view,
                })),
            )
                .into_response();
        }
        book.holds.entry(console.clone()).or_default().insert(
            holder.to_string(),
            Instant::now() + Duration::from_secs(ttl),
        );
        book.holders(&console)
    };
    Json(json!({ "held": true, "console": console, "ttl_s": ttl, "holders": held })).into_response()
}

#[derive(Deserialize)]
struct ReleaseBody {
    #[serde(default, alias = "addr", alias = "host")]
    console: Option<String>,
    holder: String,
}

/// POST /api/queue/release {console, holder} — the hold ends now.
async fn release_handler(
    State(queue): State<QueueState>,
    Json(body): Json<ReleaseBody>,
) -> Response {
    let Some((_, console)) = named_console(body.console) else {
        return no_console();
    };
    let released = {
        let mut book = queue.book();
        let released = book
            .holds
            .get_mut(&console)
            .is_some_and(|holds| holds.remove(body.holder.trim()).is_some());
        book.holders(&console);
        released
    };
    Json(json!({ "released": released, "console": console })).into_response()
}

/// GET /api/at-work → `{busy, why}`: whether this engine is doing anything someone waits for, whoever
/// started it: `work` (a transfer, conversion or install), `queue` (items that wait, run or are
/// paused), `payload` (one that is being sent, or that waits while
/// the console installs and for five minutes after), `backup` (saves being backed
/// up), `stream` (Remote Play, Go live) or `room`. The desktop app asks before it shuts the computer
/// down (#1368).
async fn at_work(State(queue): State<QueueState>) -> Json<serde_json::Value> {
    // Off the async workers: the record's lock is held while a pass writes its file.
    let backup = tokio::task::spawn_blocking(crate::save_backup_run::any_running)
        .await
        .unwrap_or(true);
    let payload = queue
        .0
        .installs
        .get()
        .is_some_and(|installs| !installs.payload_waits.activity().is_empty());
    let why: Vec<&str> = [
        ("work", crate::helper_mirror::engine_busy()),
        ("queue", queue.unfinished()),
        ("payload", payload),
        ("backup", backup),
        ("stream", crate::rp_stream_api::live_host().is_some()),
        ("room", crate::join::together_open()),
    ]
    .into_iter()
    .filter_map(|(what, is)| is.then_some(what))
    .collect();
    Json(serde_json::json!({ "busy": !why.is_empty(), "why": why }))
}

pub fn router<S: Clone + Send + Sync + 'static>(queue: QueueState) -> Router<S> {
    Router::new()
        .route("/api/at-work", get(at_work))
        .route("/api/queue", get(list_handler).post(add_handler))
        .route("/api/queue/hold", post(hold_handler))
        .route("/api/queue/release", post(release_handler))
        .route("/api/queue/moved", post(moved_handler))
        .route("/api/queue/{id}", get(get_handler))
        .route("/api/queue/{id}/pause", post(pause_handler))
        .route("/api/queue/{id}/resume", post(resume_handler))
        .route("/api/queue/{id}/remove", post(remove_handler))
        .route("/api/queue/{id}/move", post(move_handler))
        .with_state(queue)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_names_its_console_at_the_new_address() {
        let mut v = json!({"source": "ps5://192.168.1.5/data/homebrew/G",
            "more": ["ps5://192.168.1.50/data/x", "/data/ps5://192.168.1.5/", "ps5://192.168.1.5"]});
        renamed_sources(&mut v, "192.168.1.5", "192.168.1.77");
        assert_eq!(
            v,
            json!({"source": "ps5://192.168.1.77/data/homebrew/G",
                "more": ["ps5://192.168.1.50/data/x", "/data/ps5://192.168.1.5/", "ps5://192.168.1.5"]})
        );
    }

    #[test]
    fn what_a_link_can_hide_stays_out_of_the_kept_request() {
        let (plain, had) = url_without_secret("https://user:pw@cdn.example/a/b.pkg?token=x#f");
        assert_eq!(plain, "https://cdn.example/a/b.pkg?...");
        assert!(had);
        assert_eq!(
            url_without_secret("http://nas.local/b.pkg"),
            ("http://nas.local/b.pkg".to_string(), false)
        );
        // An @ in the path names no user.
        assert_eq!(
            url_without_secret("http://h/@me/b.pkg"),
            ("http://h/@me/b.pkg".to_string(), false)
        );
    }

    #[test]
    fn secrets_go_back_in_when_the_route_is_called() {
        let mut body = json!({
            "source": { "url": "https://h/a.pkg?sig=1" },
            "ps5_addr": "10.0.0.2",
        });
        let secrets = take_secrets(ItemKind::Install, &mut body);
        assert_eq!(body["source"]["url"], "https://h/a.pkg?...");
        assert_eq!(default_label(ItemKind::Install, &body), "a.pkg");
        let item = test_item(ItemKind::Install, body, secrets);
        assert_eq!(
            with_secrets(&item)["source"]["url"],
            "https://h/a.pkg?sig=1"
        );
        let stored = serde_json::to_string(&item).unwrap();
        assert!(!stored.contains("sig=1"), "the stored item keeps a secret");

        let mut body =
            json!({ "archive_path": "/a.rar", "dest_root": "/d", "password": "hunter2" });
        let secrets = take_secrets(ItemKind::UploadRar, &mut body);
        assert!(body.get("password").is_none());
        let item = test_item(ItemKind::UploadRar, body, secrets);
        assert_eq!(with_secrets(&item)["password"], "hunter2");
        let stored = serde_json::to_string(&item).unwrap();
        assert!(
            !stored.contains("hunter2"),
            "the stored item keeps a secret"
        );

        // An image or folder build of a `.rar` read in place: its `archive_password`.
        for kind in [ItemKind::ImageBuild, ItemKind::FolderBuild] {
            let mut body = json!({ "source": "/g/Game.rar", "archive_password": "s3cret" });
            let secrets = take_secrets(kind, &mut body);
            assert!(
                body.get("archive_password").is_none(),
                "the request body keeps the archive password"
            );
            let item = test_item(kind, body, secrets);
            assert!(item.secret_in_memory);
            let back = with_secrets(&item);
            assert_eq!(back["archive_password"], "s3cret");
            assert!(
                back.get("password").is_none(),
                "an archive build gained a password field"
            );
            let stored = serde_json::to_string(&item).unwrap();
            assert!(!stored.contains("s3cret"), "the stored item keeps a secret");
        }
    }

    #[test]
    fn a_tar_item_names_its_route_its_request_and_its_label() {
        let kind = ItemKind::parse("upload_tar").unwrap();
        assert_eq!(kind.route(), "/api/transfer/tar");
        assert!(kind.resumes());
        let body = json!({ "archive_path": "/g/Game.tar.zst", "dest_root": "/data/g" });
        kind.check(&body).unwrap();
        assert!(kind.check(&json!({ "dest_root": "/d" })).is_err());
        assert_eq!(default_label(kind, &body), "Game.tar.zst");
        assert!(KIND_NAMES.contains("upload_tar"));
    }

    fn test_item(kind: ItemKind, request: Value, secrets: Secrets) -> Item {
        Item {
            id: "q-1".into(),
            console: "10.0.0.2".into(),
            kind,
            label: String::new(),
            tag: None,
            status: Status::Queued,
            request,
            stop_on_failure: false,
            added_at_ms: 0,
            started_at_ms: None,
            finished_at_ms: None,
            job_id: None,
            runs: 0,
            error: None,
            code: None,
            replaces: None,
            verdict: None,
            hint: None,
            progress: None,
            secret_in_memory: !secrets.is_empty(),
            secrets,
            intent: None,
        }
    }

    /// Console clean-up is told the packages on a console that installs still in the queue will
    /// read: this console's, waiting or running, and only those that are on the console.
    #[test]
    fn the_packages_queued_installs_wait_for_are_named() {
        let queue = QueueState::for_test(
            None,
            Arc::new(std::sync::atomic::AtomicBool::new(true)),
            Timing::default(),
        );
        let item = |console: &str, status: Status, request: Value| {
            let mut it = test_item(ItemKind::Install, request, Secrets::default());
            it.console = console.into();
            it.status = status;
            it
        };
        let on_console = |p: &str| json!({"ps5_addr": "10.0.0.2", "source": {"console_path": p}});
        let from_other =
            |c: &str, p: &str| json!({"source": {"other_console": {"console": c, "path": p}}});
        queue.book().items = vec![
            item("10.0.0.2", Status::Queued, on_console("/data/pkg/a.pkg")),
            item("10.0.0.2", Status::Paused, on_console("/data/pkg/b.pkg")),
            item("10.0.0.2", Status::Running, on_console("/data/pkg/c.pkg")),
            item("10.0.0.2", Status::Done, on_console("/data/pkg/done.pkg")),
            item(
                "10.0.0.2",
                Status::Failed,
                on_console("/data/pkg/failed.pkg"),
            ),
            item(
                "10.0.0.3",
                Status::Queued,
                on_console("/data/pkg/other.pkg"),
            ),
            item(
                "10.0.0.2",
                Status::Queued,
                json!({"ps5_addr": "10.0.0.2", "source": {"host_file": "/Users/me/x.pkg"}}),
            ),
            // One on .3 that reads its package from .2 (#1439), and one here that reads from .3.
            item(
                "10.0.0.3",
                Status::Queued,
                from_other("10.0.0.2", "/data/o.pkg"),
            ),
            item(
                "10.0.0.2",
                Status::Queued,
                from_other("10.0.0.3", "/data/p.pkg"),
            ),
        ];
        assert_eq!(
            queue.console_packages_wanted("10.0.0.2:9120"),
            vec![
                "/data/pkg/a.pkg",
                "/data/pkg/b.pkg",
                "/data/pkg/c.pkg",
                "/data/o.pkg"
            ]
        );
        assert!(queue
            .console_packages_wanted("10.0.0.3")
            .contains(&"/data/p.pkg".to_string()));
        // It is a file of a PS5, not one of this computer's.
        assert!(!queue.wants_source(&["/data/o.pkg".to_string()]));
        // The PS5 the package is on got another address.
        queue.book().follow("10.0.0.2", "10.0.0.7", "10.0.0.7");
        let wanted = queue.console_packages_wanted("10.0.0.7");
        assert!(wanted.contains(&"/data/o.pkg".to_string()), "{wanted:?}");
        assert!(queue.console_packages_wanted("10.0.0.9").is_empty());
    }

    /// What waits or runs still needs its source: it can't be deleted from the Collection.
    #[test]
    fn a_source_is_wanted_until_its_item_ends_and_a_destination_never_is() {
        let queue = QueueState::for_test(None, Default::default(), Timing::default());
        let item = |kind: &str, status: Status, request: Value| {
            let mut it = test_item(ItemKind::parse(kind).unwrap(), request, Secrets::default());
            it.status = status;
            it
        };
        let server = json!({"source": {"remote": {"connection": "nas", "path": "/g/b 1.pkg"}}});
        queue.book().items = vec![
            item(
                "upload_dir",
                Status::Paused,
                json!({"src_dir": "remote://nas/g/Folder", "dest_root": "/lib/dest"}),
            ),
            item(
                "upload_file_list",
                Status::Queued,
                json!({"files": [{"src": "/lib/G/eboot.bin", "dest": "/data/G/eboot.bin"}]}),
            ),
            item("install", Status::Running, server),
            item(
                "install",
                Status::Done,
                json!({"source": {"host_file": "/lib/done.pkg"}}),
            ),
            item(
                "download",
                Status::Queued,
                json!({"path": "/lib/console.pkg"}),
            ),
        ];
        let wants = |p: &str| queue.wants_source(&[p.to_string()]);
        assert!(wants("remote://nas/g/Folder"));
        assert!(wants("remote://nas/g/b%201.pkg"));
        assert!(wants("/lib/G"), "a file in the folder");
        assert!(!wants("remote://nas/g/Other"));
        assert!(!wants("remote://other/g/Folder"));
        assert!(!wants("/lib/dest"));
        assert!(!wants("/lib/done.pkg"));
        assert!(!wants("/lib/console.pkg"));
    }

    /// Removing an install item frees its package for a rename (`pkg_install::serving`): it names
    /// the console and the package on this computer its sessions are released by. Only those.
    #[test]
    fn a_removed_install_names_the_package_its_sessions_are_released_by() {
        let install = test_item(
            ItemKind::Install,
            json!({ "ps5_addr": "10.0.0.2", "source": { "host_file": "/games/a.pkg" } }),
            Secrets::default(),
        );
        assert_eq!(
            install_package_of(&install),
            Some(("10.0.0.2".to_string(), PathBuf::from("/games/a.pkg")))
        );
        let on_console = test_item(
            ItemKind::Install,
            json!({ "ps5_addr": "10.0.0.2", "source": { "console_path": "/data/a.pkg" } }),
            Secrets::default(),
        );
        assert_eq!(install_package_of(&on_console), None);
        let upload = test_item(
            ItemKind::parse("upload_tar").unwrap(),
            json!({ "source": { "host_file": "/games/a.pkg" } }),
            Secrets::default(),
        );
        assert_eq!(install_package_of(&upload), None);

        // And it is what frees the package.
        let state = crate::pkg_install::PkgInstallState::default();
        let dir = crate::test_tmp::temp_path(format!("ps5u-queue-release-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pkg = dir.join("a.pkg");
        std::fs::write(&pkg, b"a").unwrap();
        let mut s = crate::pkg_install::tests::dummy_session(vec![(pkg.clone(), 1)]);
        s.ps5_mgmt_addr = "10.0.0.2:9120".into();
        state.sessions.lock().unwrap().insert("s".into(), s);
        assert!(crate::pkg_install::serving(&state, &pkg).is_some());
        let mut item = install.clone();
        item.request["source"]["host_file"] = json!(pkg.to_string_lossy());
        let (console, path) = install_package_of(&item).unwrap();
        assert_eq!(
            crate::pkg_install::release_sessions_of(&state, &console, &path),
            1
        );
        assert_eq!(crate::pkg_install::serving(&state, &pkg), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn ends_read_from_a_job_and_an_install() {
        assert!(job_end(&json!({ "status": "running" })).is_none());
        assert_eq!(
            job_end(&json!({ "status": "done" })).unwrap().status,
            Status::Done
        );
        let failed = job_end(&json!({
            "status": "failed",
            "error": "raw",
            "error_reason": "ava1_refused_7",
            "error_detail": "no room",
        }))
        .unwrap();
        assert_eq!(failed.status, Status::Failed);
        assert_eq!(failed.code.as_deref(), Some("ava1_refused_7"));
        assert_eq!(failed.error.as_deref(), Some("no room"));
        assert_eq!(
            job_end(&json!({ "status": "failed", "error": "transfer_cancelled" }))
                .unwrap()
                .status,
            Status::Cancelled
        );
        // A cancel worded otherwise, typed by its reason (as the engine sets it for a job that
        // was stopped, and for a cancel wrapped in context): cancelled, not failed.
        for job in [
            json!({ "status": "failed", "error": "cancelled; nothing was written",
                    "error_reason": "cancelled" }),
            json!({ "status": "failed", "error": "uploading x: transfer_cancelled",
                    "error_reason": "cancelled" }),
            json!({ "status": "failed", "error": "raw", "error_reason": "transfer_cancelled" }),
        ] {
            let end = job_end(&job).unwrap();
            assert_eq!(end.status, Status::Cancelled, "{job}");
            assert_eq!(end.code.as_deref(), Some("cancelled"));
        }

        assert!(install_end(&json!({ "phase": "deliver" })).is_none());
        let done = install_end(&json!({ "phase": "done", "verdict": "may_not_launch" })).unwrap();
        assert_eq!(done.status, Status::Done);
        assert_eq!(done.verdict.as_deref(), Some("may_not_launch"));
        let failed = install_end(
            &json!({ "phase": "failed", "verdict": "failed", "reason": "stalled", "hint": "h" }),
        )
        .unwrap();
        assert_eq!(failed.status, Status::Failed);
        assert_eq!(failed.code.as_deref(), Some("stalled"));
        assert_eq!(failed.error.as_deref(), Some("h"));
        assert_eq!(
            install_end(&json!({ "phase": "failed", "reason": "cancelled" }))
                .unwrap()
                .status,
            Status::Cancelled
        );
    }

    #[test]
    fn the_end_of_a_package_in_parts_is_read_from_its_routes_answer() {
        let parts = ItemKind::InstallParts;
        let refusal = |cause: &str| json!({ "error": format!("payload rejected PKG_INSTALL(/a/pkg_library/G_0.pkg): {cause}") });
        let bad = StatusCode::BAD_GATEWAY;
        for busy in [
            "pkg_install_busy",
            "pkg_install_busy_by: PC",
            "pkg_install_daemon_busy",
        ] {
            assert!(install_slot_taken(parts, bad, &refusal(busy)), "{busy}");
        }
        assert!(!install_slot_taken(
            parts,
            bad,
            &refusal("pkg_part_missing: G_1.pkg")
        ));
        assert!(!install_slot_taken(
            parts,
            StatusCode::OK,
            &json!({ "ok": true })
        ));
        // The install route's own word, and only for that route.
        let conflict = StatusCode::CONFLICT;
        assert!(install_slot_taken(
            ItemKind::Install,
            conflict,
            &json!({ "error": "busy" })
        ));
        assert!(!install_slot_taken(
            parts,
            conflict,
            &json!({ "error": "busy" })
        ));
        assert!(!install_slot_taken(
            ItemKind::UploadFile,
            conflict,
            &json!({ "error": "busy" })
        ));

        let done = parts_end(
            StatusCode::OK,
            &json!({ "ok": true, "verdict": "installed" }),
        );
        assert_eq!(
            (done.status, done.verdict.as_deref()),
            (Status::Done, Some("installed"))
        );
        // The helper's word, not a folder that happens to be named like one.
        let failed = parts_end(bad, &refusal("pkg_install_already_installed"));
        assert_eq!(failed.status, Status::Failed);
        assert_eq!(
            failed.code.as_deref(),
            Some("pkg_install_already_installed")
        );
        let failed = parts_end(bad, &refusal("pkg_part_size: G_1.pkg"));
        assert_eq!(failed.code.as_deref(), Some("pkg_part_size"));
        let old = json!({ "error": "pkg_install_parts_unsupported" });
        let failed = parts_end(StatusCode::NOT_IMPLEMENTED, &old);
        assert_eq!(
            failed.code.as_deref(),
            Some("pkg_install_parts_unsupported")
        );
        // Not the helper's: the status says what kind of failure.
        let failed = parts_end(bad, &json!({ "error": "the helper did not answer" }));
        assert_eq!(failed.code.as_deref(), Some("bad_gateway"));
        let stopped = parts_end(conflict, &json!({ "error": "cancelled" }));
        assert_eq!(stopped.status, Status::Cancelled);
    }

    #[test]
    fn a_restart_interrupts_what_ran_and_keeps_what_waited() {
        let mut running = test_item(ItemKind::UploadFile, json!({}), Secrets::default());
        running.status = Status::Running;
        running.stop_on_failure = true;
        let mut queued = test_item(ItemKind::UploadFile, json!({}), Secrets::default());
        queued.id = "q-2".into();
        let mut with_token = test_item(ItemKind::Install, json!({}), Secrets::default());
        with_token.id = "q-3".into();
        with_token.console = "10.0.0.3".into();
        with_token.secret_in_memory = true;
        let mut book = Book {
            items: vec![running, queued, with_token],
            ..Book::default()
        };
        assert!(after_restart(&mut book));
        assert_eq!(book.items[0].status, Status::Interrupted);
        // Behind a stop_on_failure item that did not finish: held, not run.
        assert_eq!(book.items[1].status, Status::Paused);
        assert_eq!(book.items[2].status, Status::Interrupted);
        assert_eq!(book.items[2].code.as_deref(), Some("secret_not_kept"));
    }

    #[test]
    fn placing_counts_only_this_consoles_waiting_items() {
        let item = |id: &str, console: &str, status: Status| {
            let mut item = test_item(ItemKind::UploadFile, json!({}), Secrets::default());
            item.id = id.into();
            item.console = console.into();
            item.status = status;
            item
        };
        let mut book = Book {
            items: vec![
                item("done", "a", Status::Done),
                item("a1", "a", Status::Queued),
                item("b1", "b", Status::Queued),
                item("a2", "a", Status::Paused),
                item("a3", "a", Status::Queued),
            ],
            ..Book::default()
        };
        let at = book.find("a3").unwrap();
        book.place(at, 0);
        let order: Vec<&str> = book.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(order, ["done", "a3", "a1", "b1", "a2"]);
        let at = book.find("a3").unwrap();
        book.place(at, 99);
        let waiting = |book: &Book| {
            book.items
                .iter()
                .filter(|i| i.console == "a" && i.status.waiting())
                .map(|i| i.id.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(waiting(&book), ["a1", "a2", "a3"]);
        let a2 = book.find("a2").unwrap();
        assert_eq!(book.position(&book.items[a2]), Some(1));
    }
}
