//! Lists of download links the engine works through by itself (#1432, #1429):
//! `GET/POST /api/archive-links`, `POST /api/archive-links/{id}/cancel|retry|password|remove`.
//!
//! A list holds links to the parts of an archive, to archives and to packages. Each link is
//! downloaded to this computer, one at a time; then each archive's packages are unpacked to the
//! console and installed, and loose packages are installed from here. The page only shows it.
//!
//! What a client can rely on:
//! - The list is kept in `<data dir>/archive-links.json`: a reload, a closed browser and an engine
//!   restart lose nothing. A download goes on from its `.partial`, an unpack from what arrived.
//! - Downloads need no console. What needs one waits until its helper answers; it never fails for
//!   that. The unpacks and installs are items of the console's queue ([`crate::queue_api`]), so they
//!   take turns with everything else there.
//! - An install that ran when the engine stopped is not started a second time: `retry` does that.
//!   An item the engine had put on the queue just before it stopped is found there again.
//! - A game is installed before its updates and add-ons, also when they are in another archive of
//!   the list: an archive that has an update waits for the one that has, or may have, its game.
//! - A package in parts (`Game_0.pkg`, `Game_1.pkg`, …; `Game.pkg`, `Game.pkg.0`, …;
//!   `Game.pkg.001`, `Game.pkg.002`, …) is installed as the one package it is.
//! - Downloaded files are never deleted. What an unfinished download left (`<file>.partial`) is
//!   kept for a retry and goes with its list. The unpacked copy on the console goes only once
//!   every package of its archive is installed.
//! - Links carry tokens. They and the archive password are sealed on disk with the key of the saved
//!   servers, and no answer, log line or error has them.
//! - Every step of a list is one line of the engine's log, in the `install` category, as
//!   `links[<the list's id, shortened>]: …`: a download's start and end (its host, never the link),
//!   what an archive holds and why it is or is not installed from where it lies, the unpack, each
//!   package's end, a wait for the console, a cancel, a retry, what a restart found. The last of
//!   them are kept with the list for a bug report ([`diag_summary`]).

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard, OnceLock,
    },
    time::Duration,
};

use crate::mcp::encode_component;
use crate::queue_api::{fail, named_console, no_console, QueueState};
use crate::remote::store::{load_or_create_key, open_sealed, replace_private, seal};

const FILE: &str = "archive-links.json";
const MAX_LINKS: usize = 200;
/// Lists kept per console once nothing works on them.
const MAX_ENDED: usize = 20;
/// A download that fails is tried this often: a server's hiccup, or a network that is not up yet
/// when a NAS starts. Each try goes on from what arrived.
const TRIES: u32 = 3;
/// Looks between two tries (30 seconds).
const RETRY_TICKS: u32 = 30;
/// How often an unpack that lost its job is picked up again.
const RESUMES: u32 = 5;
/// An install from the archive that the PS5 never fetched, because it can't reach this computer.
const NOT_REACHED: &str = "not_reached";
/// The console's own package library: internal storage, which its installer reads in place.
const LIBRARY: &str = "/user/data/ps5upload/pkg_library";
/// The package library of another drive, below its mount point.
const LIBRARY_ON_A_DRIVE: &str = "/ps5upload/pkg_library";
/// The steps of a list that are kept for a bug report: the last ones.
const STEPS_KEPT: usize = 40;
/// The longest line a step is written as.
const STEP_CHARS: usize = 300;
/// Default number of archive links downloaded concurrently in production.
const DEFAULT_DOWNLOAD_CONCURRENCY: usize = 3;
/// Upper bound for `PS5UPLOAD_ARCHIVE_LINK_CONCURRENCY`.
const MAX_DOWNLOAD_CONCURRENCY: usize = 8;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    #[default]
    Waiting,
    Running,
    /// A RAR wants a password, or another one.
    NeedsPassword,
    Done,
    /// A package only: the PS5 took it, and whether it installed could not be seen.
    Unverified,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Link {
    id: String,
    /// The link, sealed. Never shown.
    sealed: Option<String>,
    #[serde(skip)]
    url: Option<String>,
    /// Optional local filename override (e.g. from Aria2 `out`).
    #[serde(default)]
    filename: Option<String>,
    /// Optional per-link host directory override (e.g. from Aria2 `dir`); overrides the list default.
    #[serde(default)]
    download_dir: Option<String>,
    /// Custom HTTP headers (JSON object), sealed on disk. Never shown.
    #[serde(default)]
    sealed_headers: Option<String>,
    #[serde(skip)]
    headers: std::collections::BTreeMap<String, String>,
    status: Status,
    /// The file on this computer, known once the download started.
    path: Option<String>,
    #[serde(default)]
    written: u64,
    #[serde(default)]
    total: u64,
    error: Option<String>,
    /// Someone stopped it while it ran. Kept, so that a restart does not start it again.
    #[serde(default)]
    cancel: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Package {
    /// Its path in the archive, or on this computer when it came as a link of its own.
    entry: String,
    #[serde(default)]
    size: u64,
    status: Status,
    /// The install, in the console's queue.
    queue_item: Option<String>,
    #[serde(default)]
    title_id: String,
    /// 0 a game, 1 an update, 2 an add-on.
    #[serde(default)]
    tier: u8,
    #[serde(default)]
    app_ver: String,
    message: Option<String>,
    /// It could not be read where it was unpacked to.
    #[serde(default)]
    unreadable: bool,
    /// The other files of the package this is the first part of (`Game_1.pkg`, …, `Game_sc.pkg`):
    /// they go in with it.
    #[serde(default)]
    parts: Vec<String>,
    /// The name its item on the console's queue is added with, written down before that.
    #[serde(default)]
    ticket: Option<String>,
    /// Refused once because its game was not there, and put back for a second try.
    #[serde(default)]
    again: bool,
}

/// One archive (all its parts), or the packages that came as links of their own.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Unit {
    id: String,
    /// The archive's first part; `None` for loose packages.
    archive: Option<String>,
    status: Status,
    /// `unpack`, `check` or `install`.
    #[serde(default)]
    stage: String,
    /// The console folder it is unpacked to.
    dest: Option<String>,
    tx_id: Option<String>,
    /// The unpack, in the console's queue.
    queue_item: Option<String>,
    #[serde(default)]
    unpacked: bool,
    /// Every package is stored in the archive as it is: they are installed from there.
    #[serde(default)]
    in_place: bool,
    /// Installing from the archive was tried, or can't be: unpack it.
    #[serde(default)]
    unpack_first: bool,
    /// The packages were looked at: their order is the one to install in.
    #[serde(default)]
    checked: bool,
    packages: Vec<Package>,
    #[serde(default)]
    done_bytes: u64,
    #[serde(default)]
    total_bytes: u64,
    error: Option<String>,
    code: Option<String>,
    /// Someone stopped it while it ran. Kept, so that a restart does not go on with it.
    #[serde(default)]
    cancel: bool,
    /// As [`Package::ticket`], for the unpack.
    #[serde(default)]
    ticket: Option<String>,
    /// One of its packages was put back for want of its game: it runs after the list's others.
    #[serde(default)]
    later: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct List {
    id: String,
    /// The console's key ([`named_console`]) and its address.
    console: String,
    addr: String,
    added_at_ms: u64,
    /// Unpack and install as well; otherwise the files are only downloaded.
    install: bool,
    #[serde(default)]
    insecure_tls: bool,
    #[serde(default)]
    sealed_password: Option<String>,
    #[serde(skip)]
    password: Option<String>,
    /// The drive of the console that archives are unpacked to; `None` is internal storage.
    #[serde(default)]
    drive: Option<String>,
    /// Optional host directory where this list's links are downloaded; `None` uses the engine default.
    #[serde(default)]
    download_dir: Option<String>,
    /// When true and `install` succeeds cleanly for the whole list, remove the downloaded local files.
    #[serde(default)]
    cleanup_after_install: bool,
    links: Vec<Link>,
    units: Vec<Unit>,
    /// The downloads were sorted into units.
    #[serde(default)]
    planned: bool,
    /// Nothing is started any more until a retry.
    #[serde(default)]
    stopped: bool,
    /// What the list as a whole failed with.
    code: Option<String>,
    /// Its last steps, as they were written to the log: when, and what. Not kept over a restart
    /// (the log file has them).
    #[serde(skip)]
    steps: std::collections::VecDeque<(u64, String)>,
}

/// `text` as one line of at most [`STEP_CHARS`] characters.
fn one_line(text: &str) -> String {
    let flat: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    match flat.char_indices().nth(STEP_CHARS) {
        Some((at, _)) => format!("{}…", &flat[..at]),
        None => flat,
    }
}

/// One step of a list: a line of the engine's log (`install`, as the installs themselves write)
/// and, with its time, one of the list's last steps. Only what the caller passes is written: a
/// link or a password is never passed.
fn step(list: &mut List, warn: bool, text: &str) {
    let text = one_line(text);
    let tag: String = list.id.chars().take(8).collect();
    if warn {
        crate::log_at!(Warn, "install", "links[{tag}]: {text}");
    } else {
        crate::log_at!(Info, "install", "links[{tag}]: {text}");
    }
    list.steps.push_back((crate::now_ms(), text));
    while list.steps.len() > STEPS_KEPT {
        list.steps.pop_front();
    }
}

impl List {
    fn link(&mut self, id: &str) -> Option<&mut Link> {
        self.links.iter_mut().find(|l| l.id == id)
    }

    fn unit(&mut self, id: &str) -> Option<&mut Unit> {
        self.units.iter_mut().find(|u| u.id == id)
    }

    fn next(&mut self) -> Next {
        if self.stopped {
            return Next::End;
        }
        let waiting_links: Vec<String> = self
            .links
            .iter()
            .filter(|l| l.status == Status::Waiting)
            .map(|l| l.id.clone())
            .collect();
        if !waiting_links.is_empty() {
            return Next::Links(waiting_links);
        }
        // An archive with a part missing is not half unpacked: someone retries the part, or
        // cancels it.
        let failed = self.links.iter().any(|l| l.status == Status::Failed);
        if failed || !self.links.iter().any(|l| l.status == Status::Done) || !self.install {
            return Next::End;
        }
        if !self.planned {
            return Next::Plan;
        }
        let waiting = || self.units.iter().filter(|u| u.status == Status::Waiting);
        if let Some(u) = waiting().find(|u| !self.waits(u)) {
            return Next::Unit(u.id.clone());
        }
        // Each of the rest waits for another one. When one of those is with a person (a
        // password), they wait on. Otherwise they wait in a ring: the first goes on, and what a
        // console refuses for want of its game is tried once more at the end.
        if self.units.iter().any(|u| u.status == Status::NeedsPassword) {
            return Next::End;
        }
        waiting()
            .min_by_key(|u| u.later)
            .map_or(Next::End, |u| Next::Unit(u.id.clone()))
    }

    /// The other archives that still have something to do, or wait for a person.
    fn others(&self, id: &str) -> impl Iterator<Item = &Unit> + '_ {
        let id = id.to_string();
        self.units.iter().filter(move |v| {
            let open = matches!(
                v.status,
                Status::Waiting | Status::Running | Status::NeedsPassword
            );
            v.id != id && open
        })
    }

    /// Whether an archive has to let another go first: one that has the game an update or add-on
    /// of this one is for, or whose packages are not read yet and may have it. One that was put
    /// back for want of a game lets every other go first.
    fn waits(&self, u: &Unit) -> bool {
        if u.later {
            return self.others(&u.id).next().is_some();
        }
        if !u.checked {
            return false;
        }
        let own = |title: &str| {
            u.packages
                .iter()
                .any(|b| b.tier == 0 && b.title_id == title)
        };
        let wanted: Vec<&str> = u
            .packages
            .iter()
            .filter(|p| p.status == Status::Waiting && p.tier > 0 && !p.title_id.is_empty())
            .map(|p| p.title_id.as_str())
            .filter(|title| !own(title))
            .collect();
        let has_it = |b: &Package| {
            let to_come = matches!(b.status, Status::Waiting | Status::Running);
            b.tier == 0 && to_come && wanted.contains(&b.title_id.as_str())
        };
        !wanted.is_empty()
            && self
                .others(&u.id)
                .any(|v| !v.checked || v.packages.iter().any(has_it))
    }

    /// Sorts what was downloaded into archives and loose packages. Again after a retried link:
    /// what is there stays.
    fn plan(&mut self) {
        self.planned = true;
        let done: Vec<String> = self
            .links
            .iter()
            .filter(|l| l.status == Status::Done)
            .filter_map(|l| l.path.clone())
            .collect();
        let mut loose: Vec<Package> = Vec::new();
        for path in done {
            // A later part of a package went in with its first part: it is known by that one.
            let is_it = |p: &Package| p.entry == path || p.parts.contains(&path);
            let known = self
                .units
                .iter()
                .any(|u| u.archive.as_deref() == Some(&path) || u.packages.iter().any(is_it))
                || loose.iter().any(|p| p.entry == path);
            if known {
                continue;
            }
            let lower = path.to_ascii_lowercase();
            if lower.ends_with(".pkg") || lower.ends_with(".fpkg") {
                loose.push(Package {
                    entry: path,
                    ..Package::default()
                });
            } else if is_first_volume(&path) {
                self.units.push(Unit {
                    id: new_id(),
                    dest: Some(format!("{LIBRARY}/{}", folder_name(&path))),
                    archive: Some(path),
                    ..Unit::default()
                });
            }
        }
        if !loose.is_empty() {
            self.units.push(Unit {
                id: new_id(),
                packages: loose,
                ..Unit::default()
            });
        }
        self.code = self.units.is_empty().then(|| "no_first_part".to_string());
    }

    /// Whether a driver still has something to do here. One that waits for another list's download
    /// to end does not notice a cancel before that.
    fn busy(&self, driven: bool) -> bool {
        driven
            && !(self.stopped
                && self.links.iter().all(|l| l.status != Status::Running)
                && self.units.iter().all(|u| u.status != Status::Running))
    }

    fn state(&self, active: bool, waits: bool) -> &'static str {
        let statuses = || {
            let links = self.links.iter().map(|l| l.status);
            links.chain(self.units.iter().map(|u| u.status))
        };
        let any = |s| statuses().any(|x| x == s);
        if active {
            return if waits { "waiting_console" } else { "running" };
        }
        if any(Status::NeedsPassword) && !self.stopped {
            "needs_password"
        } else if any(Status::Failed) || self.code.is_some() {
            "failed"
        // One archive stopped by itself (in the list, or its item taken off the queue) is no "done"
        // either: its packages were not installed.
        } else if self.stopped || any(Status::Cancelled) || !any(Status::Done) {
            "cancelled"
        } else {
            "done"
        }
    }

    fn view(&self, active: bool, waits: bool) -> Value {
        let links: Vec<Value> = self
            .links
            .iter()
            .map(|l| {
                json!({
                    "id": l.id,
                    "name": l.path.as_deref().map(leaf).or(l.filename.as_deref()),
                    "path": l.path,
                    "status": l.status, "written": l.written, "total": l.total, "error": l.error,
                })
            })
            .collect();
        let units: Vec<Value> = self
            .units
            .iter()
            .map(|u| {
                let packages: Vec<Value> = u
                    .packages
                    .iter()
                    .map(|p| {
                        json!({ "name": leaf(&p.entry), "status": p.status, "message": p.message })
                    })
                    .collect();
                json!({
                    "id": u.id, "name": u.archive.as_deref().map(leaf), "status": u.status,
                    "stage": u.stage, "dest": u.dest, "done_bytes": u.done_bytes,
                    "total_bytes": u.total_bytes, "packages": packages, "error": u.error,
                    "code": u.code,
                })
            })
            .collect();
        let first = self
            .links
            .iter()
            .filter(|l| l.status == Status::Done)
            .filter_map(|l| l.path.as_deref())
            .find(|p| is_first_volume(p));
        json!({
            "id": self.id, "console": self.console, "added_at_ms": self.added_at_ms,
            "install": self.install, "state": self.state(active, waits), "active": active,
            "code": self.code, "links": links, "units": units, "first_archive": first,
        })
    }
}

enum Next {
    Links(Vec<String>),
    Plan,
    Unit(String),
    End,
}

/// A try of a download that failed: what is said of it (never the link), whether trying again
/// can help, and the status the engine's download answered with, when it was an answer.
struct NotFetched {
    said: String,
    again: bool,
    answered: Option<StatusCode>,
}

/// Why an archive or its packages went no further.
enum Halt {
    Cancelled,
    Password(String),
    Failed(&'static str, String),
    /// Another archive of the list goes first: this one waits for its turn again.
    Later,
}

fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn leaf(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// What kind of archive a file is, by its name: for a step and for a bug report.
fn kind_of(archive: &str) -> &'static str {
    let lower = archive.to_ascii_lowercase();
    if lower.ends_with(".zip") {
        "zip"
    } else if lower.ends_with(".7z") {
        "7z"
    } else {
        "rar"
    }
}

/// A file an unpack can start from: a ZIP, a 7z, and the first (or only) part of a RAR.
fn is_first_volume(path: &str) -> bool {
    let name = leaf(path).to_ascii_lowercase();
    let Some(stem) = name.strip_suffix(".rar") else {
        return name.ends_with(".zip") || name.ends_with(".7z");
    };
    let part = stem.rsplit_once(".part").and_then(|(_, n)| {
        (!n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())).then(|| n.trim_start_matches('0'))
    });
    part.is_none_or(|n| n == "1")
}

/// The console folder of an archive: a name the card's search for leftovers knows
/// (`rar_…`, client/src/state/rarPackages.ts), with an ending of its own so no other run's files
/// are ever in it.
fn folder_name(archive: &str) -> String {
    let name = leaf(archive);
    let (stem, kind) = name.rsplit_once('.').unwrap_or((name, "rar"));
    let stem = match stem.to_ascii_lowercase().rfind(".part") {
        Some(at) if kind.eq_ignore_ascii_case("rar") => stem.get(..at).unwrap_or(stem),
        _ => stem,
    };
    let clean: String = stem
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    let kind = kind.to_ascii_lowercase();
    format!("{kind}_{}_{}", clean.trim_matches('_'), &new_id()[..8])
}

/// `text` without the link or what it is made of: an HTTP library's error can quote it, or the
/// address a redirect led to.
fn scrub(text: &str, url: &str) -> String {
    let mut out = text.replace(url, "the link");
    if let Some((_, query)) = url.split_once('?') {
        if query.len() > 3 {
            out = out.replace(query, "…");
        }
    }
    out.split(' ')
        .map(|word| match word.find("://") {
            Some(at) => {
                let host = word[at + 3..].split(['/', '?']).next().unwrap_or("");
                let host = host.rsplit('@').next().unwrap_or("");
                host.trim_matches(['"', '\'', '(', ')', ':']).to_string()
            }
            None => word.to_string(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn error_of(reply: &Value, status: StatusCode) -> String {
    reply["error"]
        .as_str()
        .map_or_else(|| format!("the engine answered {status}"), str::to_string)
}

/// A RAR's password problem, from the words of an error or an unpack's reason.
fn password_code(text: &str) -> Option<String> {
    ["rar_password_required", "rar_password_wrong"]
        .into_iter()
        .find(|code| text.contains(code))
        .map(str::to_string)
}

#[derive(Default)]
struct Book {
    lists: Vec<List>,
    /// Lists with a driver.
    drivers: HashSet<String>,
    /// Lists whose driver waits for the console.
    waits: HashSet<String>,
}

impl Book {
    fn list(&mut self, id: &str) -> Option<&mut List> {
        self.lists.iter_mut().find(|l| l.id == id)
    }

    fn view(&self, list: &List) -> Value {
        list.view(
            list.busy(self.drivers.contains(&list.id)),
            self.waits.contains(&list.id),
        )
    }
}

struct Inner {
    path: Option<PathBuf>,
    key: Option<[u8; 32]>,
    book: Mutex<Book>,
    queue: QueueState,
    /// Concurrent download slots across lists.
    download: tokio::sync::Semaphore,
    concurrency: usize,
    saving: Mutex<()>,
    /// The engine's downloads, which know when a file is being written.
    downloads: OnceLock<crate::remote_download::DownloadStateHandle>,
    /// The archive passwords a person saved: tried before one is asked for.
    passwords: OnceLock<crate::archive_passwords::Saved>,
}

/// The lists. Cheap to clone.
#[derive(Clone)]
pub struct ArchiveLinks(Arc<Inner>);

#[derive(Serialize, Deserialize)]
struct Stored {
    version: u32,
    lists: Vec<List>,
}

impl ArchiveLinks {
    /// `path`: where the lists are kept; `None` keeps them in memory only.
    pub(crate) fn new(path: Option<PathBuf>, queue: QueueState) -> Self {
        Self::with_concurrency(path, queue, 1)
    }

    pub(crate) fn with_concurrency(
        path: Option<PathBuf>,
        queue: QueueState,
        concurrency: usize,
    ) -> Self {
        let concurrency = concurrency.clamp(1, MAX_DOWNLOAD_CONCURRENCY);
        let key = path.as_ref().and_then(|p| {
            load_or_create_key(&p.with_file_name("connections.key"))
                .map_err(|e| crate::log_warn!("archive links: not kept over a restart: {e}"))
                .ok()
        });
        let mut lists = path
            .as_ref()
            .and_then(|p| crate::state_io::read_json::<Stored>("archive links", p))
            .map(|s| s.lists)
            .unwrap_or_default();
        let open = |sealed: &Option<String>| {
            let bytes = open_sealed(key.as_ref()?, sealed.as_ref()?)?;
            String::from_utf8(bytes).ok()
        };
        for list in &mut lists {
            list.password = open(&list.sealed_password);
            // What ran goes on, unless someone had stopped it: that stays stopped.
            let stopped = |cancel: &mut bool| match std::mem::take(cancel) {
                true => Status::Cancelled,
                false => Status::Waiting,
            };
            // What the restart found running, and what it took off the console's queue.
            let (mut go_on, mut stay_stopped, mut taken_off, mut lost) = (0, 0, 0, 0);
            for link in &mut list.links {
                link.url = open(&link.sealed);
                link.headers = open(&link.sealed_headers)
                    .and_then(|raw| serde_json::from_str(&raw).ok())
                    .unwrap_or_default();
                if link.url.is_none() && link.status != Status::Done {
                    lost += 1;
                }
                if link.status == Status::Running {
                    link.status = stopped(&mut link.cancel);
                    match link.status {
                        Status::Cancelled => stay_stopped += 1,
                        _ => go_on += 1,
                    }
                }
            }
            for unit in &mut list.units {
                if unit.status != Status::Running {
                    continue;
                }
                unit.status = stopped(&mut unit.cancel);
                if unit.status != Status::Cancelled {
                    go_on += 1;
                    continue;
                }
                stay_stopped += 1;
                // The engine stopped before the items of the cancelled archive that had not
                // started were taken off the console's queue: they go now, before anything runs.
                // One that had started is the PS5's to end. An item is known by its id, or by
                // its ticket when the engine stopped before the id was written down.
                let dropped = |item: &Option<String>, ticket: &Option<String>| {
                    let by_ticket = || ticket.as_ref().and_then(|t| queue.tagged(t));
                    let item = item.clone().or_else(by_ticket);
                    item.is_some_and(|item| queue.drop_unstarted(&item))
                };
                if dropped(&unit.queue_item, &unit.ticket) {
                    (unit.queue_item, unit.ticket) = (None, None);
                    taken_off += 1;
                }
                for p in &mut unit.packages {
                    if dropped(&p.queue_item, &p.ticket) {
                        (p.status, p.queue_item, p.ticket) = (Status::Cancelled, None, None);
                        taken_off += 1;
                    }
                }
            }
            let has_work = |s: Status| matches!(s, Status::Waiting | Status::NeedsPassword);
            let waiting = list.links.iter().filter(|l| has_work(l.status)).count()
                + list.units.iter().filter(|u| has_work(u.status)).count();
            if waiting > 0 || stay_stopped > 0 {
                let text = format!(
                    "after a restart: {go_on} that ran go on, {stay_stopped} that someone stopped stay stopped, {taken_off} waiting item(s) of those taken off the PS5's queue; {waiting} link(s) and archive(s) have work left; {lost} link(s) were not kept and have to be added again"
                );
                step(list, lost > 0, &text);
            }
        }
        Self(Arc::new(Inner {
            path,
            key,
            book: Mutex::new(Book {
                lists,
                ..Book::default()
            }),
            queue,
            download: tokio::sync::Semaphore::new(concurrency),
            concurrency,
            saving: Mutex::new(()),
            downloads: OnceLock::new(),
            passwords: OnceLock::new(),
        }))
    }

    /// The saved archive passwords: tried for a RAR of a list before its password is asked for.
    pub(crate) fn set_passwords(&self, passwords: crate::archive_passwords::Saved) {
        let _ = self.0.passwords.set(passwords);
    }

    /// Saves a password typed for the archives of list `id` that ask for one, when a person
    /// asked for that: checked against those archives first.
    async fn remember(&self, id: &str, password: &str) {
        let Some(saved) = self.0.passwords.get().cloned() else {
            return;
        };
        let asking = |u: &Unit| (u.status == Status::NeedsPassword).then(|| u.archive.clone());
        let archives: Vec<String> = self
            .book()
            .list(id)
            .map(|l| l.units.iter().filter_map(asking).flatten().collect())
            .unwrap_or_default();
        let password = password.to_string();
        let done = tokio::task::spawn_blocking(move || saved.remember(&password, &archives));
        match done.await {
            Ok(Ok((_, true))) => self.note(id, false, "the password given is saved"),
            Ok(Ok((_, false))) => {}
            // Never why in the password's own words: only that it was not.
            Ok(Err(_)) | Err(_) => self.note(id, false, "the password given was not saved"),
        }
    }

    /// Writes one [`step`] of list `id`. Not while the lists are held.
    fn note(&self, id: &str, warn: bool, text: &str) {
        if let Some(list) = self.book().list(id) {
            step(list, warn, text);
        }
    }

    /// The engine's downloads: asked before an unfinished file is removed.
    pub(crate) fn set_downloads(&self, downloads: crate::remote_download::DownloadStateHandle) {
        let _ = self.0.downloads.set(downloads);
    }

    /// The lists of the running engine.
    pub fn from_env(queue: QueueState) -> Self {
        // A test must never read or write the user's lists: tests name their own file.
        if cfg!(test) {
            return Self::new(None, queue);
        }
        let path = ps5upload_core::state_dir::state_dir().map(|dir| dir.join(FILE));
        let concurrency = std::env::var("PS5UPLOAD_ARCHIVE_LINK_CONCURRENCY")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(DEFAULT_DOWNLOAD_CONCURRENCY);
        Self::with_concurrency(path, queue, concurrency)
    }

    /// Goes on with every list that has something left to do.
    pub(crate) fn start(&self) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let ids: Vec<String> = self.book().lists.iter().map(|l| l.id.clone()).collect();
        for id in ids {
            self.kick(&id);
        }
    }

    fn book(&self) -> MutexGuard<'_, Book> {
        self.0.book.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether a list is being worked on.
    pub(crate) fn active(&self) -> bool {
        let book = self.book();
        book.lists
            .iter()
            .any(|l| l.busy(book.drivers.contains(&l.id)))
    }

    /// The consoles a list unpacks to and installs on now, also in the moments between two of its
    /// packages. Not while it still downloads: that can take hours and touches no console.
    pub(crate) fn installing_on(&self) -> Vec<String> {
        let book = self.book();
        let going = book.lists.iter().filter(|l| {
            let loading = |k: &Link| matches!(k.status, Status::Waiting | Status::Running);
            l.install && !l.links.iter().any(loading) && l.busy(book.drivers.contains(&l.id))
        });
        going.map(|l| l.console.clone()).collect()
    }

    /// The downloaded files a list still needs.
    pub(crate) fn wanted_files(&self) -> Vec<String> {
        let book = self.book();
        let unfinished = book.lists.iter().filter(|l| {
            let state = l.state(book.drivers.contains(&l.id), false);
            l.install && !matches!(state, "done" | "cancelled")
        });
        unfinished
            .flat_map(|l| l.links.iter().filter_map(|k| k.path.clone()))
            .collect()
    }

    /// The unpacked packages on the console at `console` that a list still has to install.
    pub(crate) fn wanted_on_console(&self, console: &str) -> Vec<String> {
        let book = self.book();
        let mut out = Vec::new();
        for list in &book.lists {
            if crate::helper_stop::console_key(&list.console) != console {
                continue;
            }
            for unit in &list.units {
                if matches!(unit.status, Status::Done | Status::Cancelled) {
                    continue;
                }
                let Some(dest) = &unit.dest else { continue };
                out.push(dest.clone());
                let files = unit
                    .packages
                    .iter()
                    .flat_map(|p| [&p.entry].into_iter().chain(&p.parts));
                out.extend(files.map(|file| format!("{dest}/{file}")));
            }
        }
        out
    }

    /// The console at `from` answers at `to` now (proved by the queue's `moved` route).
    pub(crate) async fn follow_console(&self, from: &str, to: &str, addr: &str) {
        for list in &mut self.book().lists {
            if list.console == from {
                list.console = to.to_string();
                list.addr = addr.to_string();
            }
        }
        self.save().await;
    }

    async fn save(&self) {
        let links = self.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let inner = &links.0;
            let Some(path) = &inner.path else { return };
            // Taken before the lists are read: the last save has the newest state.
            let _one = inner.saving.lock().unwrap_or_else(|e| e.into_inner());
            let stored = Stored {
                version: 1,
                lists: links.book().lists.clone(),
            };
            let written = serde_json::to_vec_pretty(&stored)
                .map_err(anyhow::Error::from)
                .and_then(|bytes| replace_private(path, &bytes));
            if let Err(e) = written {
                crate::log_warn!("archive links: {e}");
            }
        })
        .await;
    }

    /// What the unfinished downloads of `gone` (lists that are forgotten) left on this computer
    /// goes with them: nothing would go on from it. A file that a list still here waits for stays,
    /// and so does one that is being written. Finished files are never touched.
    async fn forget_unfinished(&self, gone: &[List]) {
        let unfinished = |l: &List| -> Vec<String> {
            let open = l.links.iter().filter(|k| k.status != Status::Done);
            open.filter_map(|k| k.path.clone()).collect()
        };
        let kept: HashSet<String> = self.book().lists.iter().flat_map(unfinished).collect();
        let mut files: Vec<String> = gone.iter().flat_map(unfinished).collect();
        files.retain(|f| !kept.contains(f));
        if files.is_empty() {
            return;
        }
        let downloads = self.0.downloads.get().cloned().unwrap_or_default();
        let _ = tokio::task::spawn_blocking(move || {
            for file in files {
                crate::remote_download::forget_partial(&downloads, std::path::Path::new(&file));
            }
        })
        .await;
    }

    fn seal(&self, plain: &str) -> Option<String> {
        seal(self.0.key.as_ref()?, plain.as_bytes()).ok()
    }

    fn kick(&self, id: &str) {
        {
            let mut book = self.book();
            let more = book
                .list(id)
                .is_some_and(|l| !matches!(l.next(), Next::End));
            if !more || !book.drivers.insert(id.to_string()) {
                return;
            }
        }
        let driver = Driver {
            links: self.clone(),
            id: id.to_string(),
            finished: AtomicBool::new(false),
        };
        tokio::spawn(async move { driver.drive().await });
    }
}

/// Works through one list. One that does not reach its end (a panic) gives the list up when it is
/// dropped; one that did gave it up in [`Self::drive`], and a new driver may own the list by now.
struct Driver {
    links: ArchiveLinks,
    id: String,
    finished: AtomicBool,
}

impl Drop for Driver {
    fn drop(&mut self) {
        if self.finished.load(Ordering::Relaxed) {
            return;
        }
        let mut book = self.links.book();
        book.drivers.remove(&self.id);
        book.waits.remove(&self.id);
    }
}

impl Driver {
    async fn drive(&self) {
        loop {
            let next = {
                let mut book = self.links.book();
                let next = book.list(&self.id).map_or(Next::End, List::next);
                if matches!(next, Next::End) {
                    // Under the lock: a retry from now on starts a new driver.
                    book.drivers.remove(&self.id);
                    book.waits.remove(&self.id);
                    self.finished.store(true, Ordering::Relaxed);
                }
                next
            };
            match next {
                Next::End => break,
                Next::Links(mut ids) => {
                    if self.links.0.concurrency <= 1 {
                        ids.truncate(1);
                        self.download(&ids[0]).await;
                    } else {
                        let futs = ids.iter().map(|id| self.download(id));
                        futures_util::future::join_all(futs).await;
                    }
                }
                Next::Plan => {
                    let sorted = self.with_list(|l| {
                        let before = l.units.len();
                        l.plan();
                        let new = &l.units[before.min(l.units.len())..];
                        let archives = new.iter().filter(|u| u.archive.is_some()).count();
                        let loose: usize = new
                            .iter()
                            .filter(|u| u.archive.is_none())
                            .map(|u| u.packages.len())
                            .sum();
                        let files = l.links.iter().filter(|k| k.status == Status::Done).count();
                        (archives, loose, files, l.code.clone())
                    });
                    match sorted {
                        Some((_, _, files, Some(code))) => {
                            let text = format!(
                                "{files} downloaded file(s) sorted: nothing to unpack or install ({code})"
                            );
                            self.warn(&text);
                        }
                        Some((archives, loose, files, None)) => self.note(&format!(
                            "{files} downloaded file(s) sorted: {archives} new archive(s), {loose} new package(s) of their own"
                        )),
                        None => {}
                    }
                }
                Next::Unit(unit) => self.run_unit(&unit).await,
            }
            self.links.save().await;
        }
        // Why it stops here: done, or what it waits for (a person, a retry).
        let state = self.with_list(|l| l.state(false, false));
        if let Some(state) = state {
            self.note(&format!("nothing more to do by itself: {state}"));
            if state == "done" {
                self.cleanup_downloaded_files().await;
            }
        }
        self.links.save().await;
    }

    /// Removes downloaded local files for this list when `cleanup_after_install` was requested and
    /// every download & install finished cleanly, skipping any file another unfinished list needs.
    async fn cleanup_downloaded_files(&self) {
        let files: Vec<String> = {
            let book = self.links.book();
            let Some(list) = book.lists.iter().find(|l| l.id == self.id) else {
                return;
            };
            if !list.cleanup_after_install
                || !list.install
                || list.state(false, false) != "done"
            {
                return;
            }
            let still_needed: HashSet<String> = book
                .lists
                .iter()
                .filter(|other| {
                    other.id != self.id
                        && other.install
                        && !matches!(
                            other.state(book.drivers.contains(&other.id), false),
                            "done" | "cancelled"
                        )
                })
                .flat_map(|other| other.links.iter().filter_map(|k| k.path.clone()))
                .collect();
            let mut seen = HashSet::new();
            list.links
                .iter()
                .filter(|k| k.status == Status::Done)
                .filter_map(|k| k.path.clone())
                .filter(|p| !still_needed.contains(p) && seen.insert(p.clone()))
                .collect()
        };
        if files.is_empty() {
            return;
        }
        let removed = tokio::task::spawn_blocking(move || {
            let mut count = 0usize;
            for file in files {
                match std::fs::remove_file(&file) {
                    Ok(()) => count += 1,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => crate::log_warn!("archive links: could not remove {file}: {e}"),
                }
            }
            count
        })
        .await
        .unwrap_or(0);
        if removed > 0 {
            self.note(&format!(
                "cleaned up {removed} downloaded local file(s) after install"
            ));
        }
    }

    /// One step of this list, for the log and for a bug report ([`step`]).
    fn note(&self, text: &str) {
        self.links.note(&self.id, false, text);
    }

    /// A step that went wrong.
    fn warn(&self, text: &str) {
        self.links.note(&self.id, true, text);
    }

    /// What an archive, or the packages that came as links of their own, are called in a step:
    /// by its place in the list and its kind, not by its file's name (a step names packages, as
    /// the install log does, and nothing else).
    fn label(&self, unit: &str) -> String {
        let place = self.with_list(|l| {
            let at = l.units.iter().position(|u| u.id == unit)?;
            Some((at + 1, l.units[at].archive.as_deref().map(kind_of)))
        });
        match place.flatten() {
            Some((at, Some(kind))) => format!("archive {at} ({kind})"),
            _ => "the packages that came as links".to_string(),
        }
    }

    fn with_list<T>(&self, f: impl FnOnce(&mut List) -> T) -> Option<T> {
        self.links.book().list(&self.id).map(f)
    }

    fn with_unit<T>(&self, unit: &str, f: impl FnOnce(&mut Unit) -> T) -> Option<T> {
        self.with_list(|l| l.unit(unit).map(f)).flatten()
    }

    fn with_link<T>(&self, link: &str, f: impl FnOnce(&mut Link) -> T) -> Option<T> {
        self.with_list(|l| l.link(link).map(f)).flatten()
    }

    fn tick(&self) -> Duration {
        self.links.0.queue.tick()
    }

    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        self.links.0.queue.call(method, path, body.as_ref()).await
    }

    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.call(Method::POST, path, Some(body)).await
    }

    // ── Downloads ────────────────────────────────────────────────────────────

    async fn download(&self, link: &str) {
        let Ok(_turn) = self.links.0.download.acquire().await else {
            return;
        };
        let which = self.which(link);
        let mut error = String::new();
        for attempt in 0..TRIES {
            if attempt > 0 {
                for _ in 0..RETRY_TICKS {
                    if self.link_cancelled(link) {
                        break;
                    }
                    tokio::time::sleep(self.tick()).await;
                }
            }
            if self.link_cancelled(link) {
                self.note(&format!("{which}: stopped before it started"));
                self.end_link(link, Status::Cancelled, None);
                return;
            }
            let ended = self.try_download(link, &which, attempt + 1).await;
            let (written, total) = self
                .with_link(link, |l| (l.written, l.total))
                .unwrap_or_default();
            match ended {
                Ok(status) => {
                    let how = match status {
                        Status::Done => "done",
                        _ => "stopped, what arrived is kept",
                    };
                    self.note(&format!("{which}: {how}: {written} of {total} bytes"));
                    return self.end_link(link, status, None);
                }
                Err(NotFetched {
                    said,
                    again,
                    answered,
                }) => {
                    let more = again && attempt + 1 < TRIES;
                    let next = if more { "tried again" } else { "given up" };
                    let status =
                        answered.map_or_else(String::new, |s| format!(" (HTTP {})", s.as_u16()));
                    self.warn(&format!(
                        "{which}: failed at {written} of {total} bytes, {next}{status}: {said}"
                    ));
                    error = said;
                    if !again {
                        break;
                    }
                }
            }
        }
        self.end_link(link, Status::Failed, Some(error));
    }

    /// A link by its place in the list, for a step: never by its address.
    fn which(&self, link: &str) -> String {
        let place = self.with_list(|l| {
            let at = l
                .links
                .iter()
                .position(|k| k.id == link)
                .map_or(0, |i| i + 1);
            (at, l.links.len())
        });
        let (at, count) = place.unwrap_or_default();
        format!("download {at} of {count}")
    }

    /// Cancelled, or no longer waiting for this download at all.
    fn link_cancelled(&self, link: &str) -> bool {
        self.with_link(link, |l| {
            l.cancel || !matches!(l.status, Status::Waiting | Status::Running)
        })
        .unwrap_or(true)
    }

    fn end_link(&self, link: &str, status: Status, error: Option<String>) {
        self.with_link(link, |l| {
            l.status = status;
            l.error = error;
            l.cancel = false;
        });
    }

    /// One try. `Err`: what went wrong, and whether trying again can help.
    async fn try_download(
        &self,
        link: &str,
        which: &str,
        attempt: u32,
    ) -> Result<Status, NotFetched> {
        let (insecure, list_download_dir) = self
            .with_list(|l| (l.insecure_tls, l.download_dir.clone()))
            .unwrap_or((false, None));
        let link_data = self.with_link(link, |l| {
            l.status = Status::Running;
            (
                l.url.clone(),
                l.filename.clone(),
                l.download_dir.clone(),
                l.headers.clone(),
            )
        });
        let Some((Some(url), filename, link_download_dir, headers)) = link_data else {
            return Err(NotFetched {
                said: "The link was not kept over a restart. Add it again.".to_string(),
                again: false,
                answered: None,
            });
        };
        let download_dir = link_download_dir
            .filter(|d| !d.trim().is_empty())
            .or(list_download_dir);
        // The host and nothing else of the link.
        let host = crate::remote_pkg::log_host(&url);
        self.note(&format!(
            "{which}: starts from {host} (try {attempt} of {TRIES})"
        ));
        let mut start = json!({ "url": url, "insecure_tls": insecure, "keep_name": true });
        if let Some(dir) = download_dir.filter(|d| !d.trim().is_empty()) {
            start["dest_dir"] = json!(dir);
        }
        if let Some(name) = filename.filter(|n| !n.trim().is_empty()) {
            start["filename"] = json!(name);
        }
        if !headers.is_empty() {
            start["headers"] = json!(headers);
        }
        let id = loop {
            let begun = self.post("/api/pkg/remote/download/start", start.clone());
            let (status, reply) = begun.await;
            let named = reply["download_id"].as_str().map(str::to_string);
            match named {
                Some(id) if status.is_success() => break id,
                // Someone else is writing this file: another list, the app's own download, or
                // this link's cancelled try on its way out. That download is theirs. It is waited
                // for and never followed as this link's own, which would stop it with the link.
                Some(theirs) if status == StatusCode::CONFLICT => {
                    self.note(&format!(
                        "{which}: another download is writing its file: waits for that one"
                    ));
                    if !self.wait_out(link, &theirs).await {
                        return Ok(Status::Cancelled);
                    }
                }
                _ => {
                    // A file of that name but another size, or no room: the same again next time.
                    let again = !matches!(
                        status,
                        StatusCode::CONFLICT | StatusCode::INSUFFICIENT_STORAGE
                    );
                    return Err(NotFetched {
                        said: scrub(&error_of(&reply, status), &url),
                        again,
                        answered: Some(status),
                    });
                }
            }
        };
        let look = format!(
            "/api/pkg/remote/download/status?id={}",
            encode_component(&id)
        );
        let mut cancel_sent = false;
        let mut saved = false;
        loop {
            let (status, now) = self.call(Method::GET, &look, None).await;
            if !status.is_success() {
                return Err(NotFetched {
                    said: scrub(&error_of(&now, status), &url),
                    again: true,
                    answered: Some(status),
                });
            }
            let cancel = self.with_link(link, |l| {
                l.path = now["path"].as_str().map(str::to_string);
                l.written = now["written"].as_u64().unwrap_or(0);
                l.total = now["total"].as_u64().unwrap_or(0);
                l.cancel
            });
            if !std::mem::replace(&mut saved, true) {
                self.links.save().await;
            }
            if now["done"] == true {
                return Ok(Status::Done);
            }
            if let Some(e) = now["error"].as_str() {
                return Err(NotFetched {
                    said: scrub(e, &url),
                    again: true,
                    answered: None,
                });
            }
            if now["cancelled"] == true {
                return Ok(Status::Cancelled);
            }
            if cancel.unwrap_or(true) && !std::mem::replace(&mut cancel_sent, true) {
                // What arrived stays, as `<file>.partial`: a retry goes on from it.
                let stop = json!({ "id": id, "keep_partial": true });
                self.post("/api/pkg/remote/download/cancel", stop).await;
            }
            tokio::time::sleep(self.tick()).await;
        }
    }

    /// Waits until `theirs`, someone else's download of this link's file, has ended, and shows
    /// how far it is meanwhile. Not where it is: only a download of this link's own puts the
    /// file's place on the link, and with it what the list may clear away later
    /// ([`ArchiveLinks::forget_unfinished`]). False when the link was stopped first.
    async fn wait_out(&self, link: &str, theirs: &str) -> bool {
        let look = format!(
            "/api/pkg/remote/download/status?id={}",
            encode_component(theirs)
        );
        loop {
            if self.link_cancelled(link) {
                return false;
            }
            tokio::time::sleep(self.tick()).await;
            let (status, now) = self.call(Method::GET, &look, None).await;
            let over = now["done"] == true || now["cancelled"] == true || now["error"].is_string();
            if !status.is_success() || over {
                return true;
            }
            self.with_link(link, |l| {
                l.written = now["written"].as_u64().unwrap_or(0);
                l.total = now["total"].as_u64().unwrap_or(0);
            });
        }
    }

    // ── Archives and packages ────────────────────────────────────────────────

    async fn run_unit(&self, unit: &str) {
        self.with_unit(unit, |u| {
            u.status = Status::Running;
            u.error = None;
            u.code = None;
        });
        let label = self.label(unit);
        let ended = self.unit_steps(unit).await;
        self.links.book().waits.remove(&self.id);
        let end = self.with_unit(unit, |u| {
            let stopped = std::mem::take(&mut u.cancel);
            (u.status, u.code, u.error) = match ended {
                Ok(()) => (Status::Done, None, None),
                Err(Halt::Cancelled) => (Status::Cancelled, None, None),
                Err(Halt::Password(code)) => (Status::NeedsPassword, Some(code), None),
                Err(Halt::Failed(code, e)) => (Status::Failed, Some(code.to_string()), Some(e)),
                // Stopped by someone just as it stepped back: it does not come back.
                Err(Halt::Later) if stopped => (Status::Cancelled, None, None),
                Err(Halt::Later) => (Status::Waiting, None, None),
            };
            if u.status != Status::Waiting {
                u.later = false;
            }
            (u.status, u.code.clone(), u.error.clone(), u.stage.clone())
        });
        let Some((status, code, error, stage)) = end else {
            return;
        };
        let code = code.unwrap_or_default();
        match status {
            Status::Done => self.note(&format!("{label}: done")),
            Status::Cancelled => self.note(&format!("{label}: stopped at \"{stage}\"")),
            Status::NeedsPassword => {
                self.note(&format!("{label}: asks for a password ({code})"));
            }
            Status::Failed => {
                let error = error.unwrap_or_default();
                self.warn(&format!(
                    "{label}: failed at \"{stage}\" ({code}): {error}"
                ));
            }
            _ => self.note(&format!(
                "{label}: steps back: another archive has, or may have, the game of one of its packages"
            )),
        }
    }

    async fn unit_steps(&self, unit: &str) -> Result<(), Halt> {
        let u = self.snapshot(unit)?;
        let label = self.label(unit);
        let mut password = None;
        if let (Some(archive), false) = (&u.archive, u.unpacked || u.in_place) {
            password = self.password_of(unit, archive).await;
            self.list_packages(unit, archive, &password).await?;
            // Why it has to be unpacked, or nothing: it is installed from where it lies.
            let why = match u.unpack_first {
                true => Some("the PS5 could not fetch it from the archive before".to_string()),
                false => self.all_in_place(unit, archive).await?,
            };
            self.with_unit(unit, |u| u.in_place = why.is_none());
            match &why {
                None => self.note(&format!(
                    "{label}: installs from the archive: every package is only stored there and is as its checksum says"
                )),
                Some(why) => self.note(&format!("{label}: unpacks first: {why}")),
            }
            if why.is_some() {
                self.unpack(unit, archive, &password).await?;
            }
        }
        if !self.snapshot(unit)?.checked {
            self.check_packages(unit).await?;
            // An update or add-on whose game another archive has, or may have: that one first.
            let waits = self.with_list(|l| {
                let this = l.units.iter().find(|u| u.id == unit);
                this.is_some_and(|u| l.waits(u))
            });
            if waits.unwrap_or(false) {
                return Err(Halt::Later);
            }
        }
        match self.install_all(unit).await {
            // The PS5 could not reach this computer, so it fetched nothing: unpacked to its own
            // drive the package needs no way back. Any other end stays as it is: an install that
            // was interrupted or stalled may still be the PS5's, and is never started twice here.
            Err(Halt::Failed(NOT_REACHED, why)) if self.snapshot(unit)?.in_place => {
                self.note(&format!(
                    "{label}: the PS5 could not fetch a package from the archive ({why}): unpacks it instead"
                ));
                // Only the package the PS5 did not fetch was put back, and those that had not had
                // their turn go on. One that failed any other way may be the PS5's: it stays.
                self.with_unit(unit, |u| {
                    u.in_place = false;
                    u.unpack_first = true;
                    u.checked = false;
                    // "Not readable" was said of the archive. A retry reads the unpacked copy.
                    for p in &mut u.packages {
                        p.unreadable = false;
                    }
                });
                self.links.save().await;
                let archive = u.archive.clone().unwrap_or_default();
                self.unpack(unit, &archive, &password).await?;
                self.check_packages(unit).await?;
                self.install_all(unit).await
            }
            end => end,
        }
    }

    /// Whether every package of the archive can be installed from where it lies: each is only
    /// stored, is a package of its own (no part of a set), and is as the archive's checksum says.
    /// `None` when they can; otherwise why the archive is unpacked, for the log: the first
    /// package that can't, and what is in its way.
    async fn all_in_place(&self, unit: &str, archive: &str) -> Result<Option<String>, Halt> {
        let u = self.snapshot(unit)?;
        let mut all = Vec::new();
        for p in &u.packages {
            if p.status != Status::Waiting {
                continue;
            }
            let name = leaf(&p.entry).to_string();
            if crate::install::part_of_a_set(&name) {
                return Ok(Some(format!("{name} is a part of a package in parts")));
            }
            let (a, e) = (PathBuf::from(archive), p.entry.clone());
            let found = tokio::task::spawn_blocking(move || crate::archive_slices::locate(&a, &e));
            match found.await {
                Ok(Ok(s)) => all.push((name, s)),
                Ok(Err(why)) => return Ok(Some(format!("{name}: {why}"))),
                Err(_) => return Ok(Some(format!("{name}: could not be looked at"))),
            }
        }
        self.with_unit(unit, |u| {
            u.stage = "check".to_string();
            u.done_bytes = 0;
            u.total_bytes = all.iter().map(|(_, s)| s.size()).sum();
        });
        let mut before = 0;
        for (name, s) in all {
            let size = s.size();
            let seen = Arc::new(std::sync::atomic::AtomicU64::new(0));
            let stop = Arc::new(AtomicBool::new(false));
            let (tell, halt) = (Arc::clone(&seen), Arc::clone(&stop));
            let mut whole = tokio::task::spawn_blocking(move || {
                s.is_whole(&mut |n| {
                    tell.store(n, Ordering::Relaxed);
                    !halt.load(Ordering::Relaxed)
                })
            });
            let whole = loop {
                tokio::select! {
                    end = &mut whole => break end.ok().and_then(Result::ok),
                    () = tokio::time::sleep(self.tick()) => {
                        let done = before + seen.load(Ordering::Relaxed);
                        self.with_unit(unit, |u| u.done_bytes = done);
                        if let Err(halted) = self.snapshot(unit) {
                            stop.store(true, Ordering::Relaxed);
                            return Err(halted);
                        }
                    }
                }
            };
            // The unpacker looks at it again, and says what is wrong with it.
            match whole {
                Some(true) => {}
                Some(false) => {
                    return Ok(Some(format!(
                        "{name}: its checksum differs from the archive's"
                    )))
                }
                None => return Ok(Some(format!("{name}: could not be read through"))),
            }
            before += size;
        }
        Ok(None)
    }

    /// The unit as it is now, unless someone stopped it.
    fn snapshot(&self, unit: &str) -> Result<Unit, Halt> {
        self.with_unit(unit, |u| u.clone())
            .filter(|u| !u.cancel)
            .ok_or(Halt::Cancelled)
    }

    fn addr(&self) -> String {
        self.with_list(|l| l.addr.clone()).unwrap_or_default()
    }

    /// Returns once the console's helper answers. A console that is off is waited for.
    async fn console_there(&self, unit: &str) -> Result<(), Halt> {
        loop {
            self.snapshot(unit)?;
            let there = self.links.0.queue.console_answers(&self.addr()).await;
            self.waits(!there);
            if there {
                return Ok(());
            }
            tokio::time::sleep(self.tick()).await;
        }
    }

    /// Notes that the list waits for the console, or no longer does: once when that changes, not
    /// with every look at it.
    fn waits(&self, waiting: bool) {
        let changed = {
            let mut book = self.links.book();
            match waiting {
                true => book.waits.insert(self.id.clone()),
                false => book.waits.remove(&self.id),
            }
        };
        if changed && waiting {
            self.note("waits for the PS5: its helper does not answer");
        } else if changed {
            self.note("the PS5 answers again: goes on");
        }
    }

    /// The password an archive is opened with: the list's own, or a saved one that opens it
    /// (#1436). The saved ones are tried only for a RAR and only while some are saved; one that
    /// opens the archive stays with a list that had none, for its other archives and over a
    /// restart. When none opens it, the list's own goes on as before, and the archive asks.
    async fn password_of(&self, unit: &str, archive: &str) -> Option<String> {
        use crate::archive_passwords::Found;
        let own = self.with_list(|l| l.password.clone()).flatten();
        let Some(saved) = self.links.0.passwords.get().cloned() else {
            return own;
        };
        if saved.count() == 0 {
            return own;
        }
        let (path, first) = (
            archive.to_string(),
            own.clone().into_iter().collect::<Vec<_>>(),
        );
        let found = tokio::task::spawn_blocking(move || saved.find(&path, &first)).await;
        let name = self.label(unit);
        match found {
            Ok(Found::Opens(password)) => {
                if own.as_deref() != Some(password.as_str()) {
                    self.note(&format!("{name}: a saved password opens it"));
                }
                if own.is_none() {
                    let sealed = self.links.seal(&password);
                    self.with_list(|l| {
                        l.sealed_password = sealed;
                        l.password = Some(password.clone());
                    });
                    self.links.save().await;
                }
                Some(password)
            }
            Ok(Found::NoneOpens(n)) => {
                self.note(&format!(
                    "{name}: none of the {n} password(s) to try opens it"
                ));
                own
            }
            Ok(Found::CannotTell) => {
                self.note(&format!(
                    "{name}: cannot tell a wrong password before it is unpacked: the saved ones are not tried"
                ));
                own
            }
            Ok(Found::NotAsked) | Err(_) => own,
        }
    }

    /// What packages the archive has, once.
    async fn list_packages(
        &self,
        unit: &str,
        archive: &str,
        password: &Option<String>,
    ) -> Result<(), Halt> {
        self.with_unit(unit, |u| u.stage = "check".to_string());
        if self.snapshot(unit)?.packages.is_empty() {
            let body = json!({ "archive_path": archive, "password": password });
            let (status, reply) = self.post("/api/rar/packages", body).await;
            if !status.is_success() {
                let e = error_of(&reply, status);
                return Err(match password_code(&e) {
                    Some(code) => Halt::Password(code),
                    None => Halt::Failed("not_readable", e),
                });
            }
            let packages: Vec<Package> = reply["packages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| {
                    Some(Package {
                        entry: p["path"].as_str()?.to_string(),
                        size: p["size"].as_u64().unwrap_or(0),
                        ..Package::default()
                    })
                })
                .collect();
            if packages.is_empty() {
                let e = "That archive has no .pkg files in it.".to_string();
                return Err(Halt::Failed("no_packages", e));
            }
            let bytes: u64 = packages.iter().map(|p| p.size).sum();
            self.note(&format!(
                "{}: lists {} package file(s), {bytes} bytes",
                self.label(unit),
                packages.len()
            ));
            self.with_unit(unit, |u| u.packages = packages);
        }
        Ok(())
    }

    async fn unpack(
        &self,
        unit: &str,
        archive: &str,
        password: &Option<String>,
    ) -> Result<(), Halt> {
        self.with_unit(unit, |u| u.stage = "unpack".to_string());
        for _ in 0..=RESUMES {
            let queued = self.snapshot(unit)?.queue_item;
            let item = match queued {
                Some(item) => item,
                None => {
                    self.console_there(unit).await?;
                    self.queue_unpack(unit, archive, password).await?
                }
            };
            let state = self.follow(unit, &item).await?;
            let name = self.label(unit);
            match state["status"].as_str().unwrap_or("") {
                "done" => {
                    let bytes = self.with_unit(unit, |u| {
                        u.unpacked = true;
                        (u.queue_item, u.ticket) = (None, None);
                        u.done_bytes
                    });
                    self.note(&format!(
                        "{name}: unpacked to the PS5, {} bytes",
                        bytes.unwrap_or(0)
                    ));
                    self.links.save().await;
                    return Ok(());
                }
                // The engine stopped, or lost the job: what arrived stays, and the same item goes
                // on. One whose password was not kept is added again.
                "interrupted" => {
                    let go_on = format!("/api/queue/{item}/resume");
                    let same = self.post(&go_on, json!({})).await.0.is_success();
                    if !same {
                        self.drop_item(&item).await;
                        self.with_unit(unit, |u| (u.queue_item, u.ticket) = (None, None));
                    }
                    let how = if same { "the same item" } else { "a new item" };
                    self.note(&format!(
                        "{name}: the unpack was interrupted ({}): goes on from what arrived, as {how}",
                        state["code"].as_str().unwrap_or("no code")
                    ));
                }
                _ => {
                    let code = state["code"].as_str().unwrap_or("");
                    let e = state["error"].as_str().unwrap_or("The unpack failed.");
                    return Err(match password_code(code).or_else(|| password_code(e)) {
                        Some(code) => {
                            self.drop_item(&item).await;
                            self.with_unit(unit, |u| (u.queue_item, u.ticket) = (None, None));
                            Halt::Password(code)
                        }
                        None => Halt::Failed("unpack_failed", e.to_string()),
                    });
                }
            }
        }
        let e = "The unpack stopped again and again.".to_string();
        Err(Halt::Failed("unpack_failed", e))
    }

    /// Makes the folder on the console and puts the unpack on its queue.
    async fn queue_unpack(
        &self,
        unit: &str,
        archive: &str,
        password: &Option<String>,
    ) -> Result<String, Halt> {
        let addr = self.addr();
        let u = self.snapshot(unit)?;
        let mut dest = u.dest.clone().unwrap_or_default();
        // Only before the first byte: later, what is there already counts as used, and where
        // it is stays where it is.
        if u.tx_id.is_none() {
            let volumes = self.volumes(&addr).await;
            // On the drive chosen for packages while it is there and can be written, else on
            // internal storage: as the app's own archive card does.
            let chosen = self.with_list(|l| l.drive.clone()).flatten();
            let drive = chosen.filter(|d| volumes.as_deref().is_some_and(|v| takes_packages(v, d)));
            let library = match &drive {
                Some(drive) => format!("{drive}{LIBRARY_ON_A_DRIVE}"),
                None => LIBRARY.to_string(),
            };
            dest = format!("{library}/{}", leaf(&dest));
            self.with_unit(unit, |u| u.dest = Some(dest.clone()));
            let need: u64 = u.packages.iter().map(|p| p.size).sum();
            let room = volumes.and_then(|v| room_on(&v, drive.as_deref()));
            if let Some(room) = room.filter(|room| *room < need) {
                let on = drive.map_or_else(String::new, |d| format!(" on {d}"));
                return Err(Halt::Failed(
                    "no_space",
                    format!(
                        "Not enough space on the PS5{on}: needs {}, {} free.",
                        ps5upload_core::units::iec_bytes(need),
                        ps5upload_core::units::iec_bytes(room)
                    ),
                ));
            }
        }
        // The library's two folders, then the archive's own.
        let library = dest.rsplit_once('/').map_or("", |(library, _)| library);
        let above = library.rsplit_once('/').map_or("", |(above, _)| above);
        for dir in [above, library, dest.as_str()] {
            let body = json!({ "addr": addr, "path": dir });
            self.post("/api/ps5/fs/mkdir", body).await;
        }
        // Written down before the item is added: an engine that stops in between finds the item
        // by its ticket, and goes on with the same transfer.
        let named = self.with_unit(unit, |u| {
            let ticket = u.ticket.get_or_insert_with(new_id).clone();
            (ticket, u.tx_id.get_or_insert_with(new_id).clone())
        });
        let (ticket, tx_id) = named.ok_or(Halt::Cancelled)?;
        self.links.save().await;
        let lower = archive.to_ascii_lowercase();
        let (kind, field) = if lower.ends_with(".zip") {
            ("upload_zip", "zip_path")
        } else if lower.ends_with(".7z") {
            ("upload_7z", "archive_path")
        } else {
            ("upload_rar", "archive_path")
        };
        let mut request = json!({
            "dest_root": dest, "tx_id": tx_id,
            "excludes": [crate::RAR_PKG_ALLOW, crate::RAR_FPKG_ALLOW, crate::RAR_PART_ALLOW],
        });
        request[field] = json!(archive);
        if let (Some(password), "upload_rar") = (password, kind) {
            request["password"] = json!(password);
        }
        let item = self.enqueue(kind, request, leaf(archive), &ticket).await?;
        self.with_unit(unit, |u| u.queue_item = Some(item.clone()));
        let need: u64 = u.packages.iter().map(|p| p.size).sum();
        let again = if u.tx_id.is_some() {
            ", going on from what arrived"
        } else {
            ""
        };
        // The drive, not the folder: that is named after the archive.
        let onto = match dest.split_once(LIBRARY_ON_A_DRIVE) {
            Some((drive, _)) if !dest.starts_with(LIBRARY) => drive,
            _ => "internal storage",
        };
        self.note(&format!(
            "{}: unpack to {onto} is on the PS5's queue ({kind}, {need} bytes{again})",
            self.label(unit)
        ));
        self.links.save().await;
        Ok(item)
    }

    /// The name a package's item on the console's queue is added with. It is made and written
    /// down first, so an engine that stops before it has the item's id finds the item again.
    async fn ticket(&self, unit: &str, at: usize) -> Result<String, Halt> {
        let named = self.with_unit(unit, |u| {
            let p = u.packages.get_mut(at)?;
            Some(p.ticket.get_or_insert_with(new_id).clone())
        });
        let ticket = named.flatten().ok_or(Halt::Cancelled)?;
        self.links.save().await;
        Ok(ticket)
    }

    /// Puts an item on the console's queue under `ticket`, unless the item is there already: an
    /// engine that was stopped after adding it, and before the list knew, added it.
    async fn enqueue(
        &self,
        kind: &str,
        request: Value,
        label: &str,
        ticket: &str,
    ) -> Result<String, Halt> {
        if let Some(item) = self.links.0.queue.tagged(ticket) {
            return Ok(item);
        }
        let body = json!({
            "console": self.addr(), "kind": kind, "label": label, "request": request,
            "tag": ticket,
        });
        let (status, reply) = self.post("/api/queue", body).await;
        reply["id"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| Halt::Failed("not_queued", error_of(&reply, status)))
    }

    async fn drop_item(&self, item: &str) -> bool {
        let path = format!("/api/queue/{item}/remove");
        let (status, _) = self.post(&path, json!({ "cancel": true })).await;
        status.is_success()
    }

    /// The console's drives; `None` when they can't be read (then nothing is refused, and
    /// nothing goes to a drive that was not seen).
    async fn volumes(&self, addr: &str) -> Option<Vec<Value>> {
        let path = format!("/api/ps5/volumes?addr={}", encode_component(addr));
        let (_, reply) = self.call(Method::GET, &path, None).await;
        reply["volumes"].as_array().cloned()
    }

    /// Follows a queue item to its end: its last state, unless it was cancelled or taken off the
    /// queue. A cancel of the unit takes it off; a running install goes on, as the PS5 does.
    async fn follow(&self, unit: &str, item: &str) -> Result<Value, Halt> {
        let path = format!("/api/queue/{item}");
        let mut asked = false;
        loop {
            let (status, state) = self.call(Method::GET, &path, None).await;
            if status == StatusCode::NOT_FOUND || state["status"] == "cancelled" {
                return Err(Halt::Cancelled);
            }
            if matches!(
                state["status"].as_str(),
                Some("done" | "failed" | "interrupted")
            ) {
                return Ok(state);
            }
            let waits = self.waits_for_console(&state).await;
            self.waits(waits);
            let cancel = {
                let mut book = self.links.book();
                book.list(&self.id)
                    .and_then(|l| l.unit(unit))
                    .is_none_or(|u| {
                        u.done_bytes = state["progress"]["bytes_sent"].as_u64().unwrap_or(0);
                        u.total_bytes = state["progress"]["total_bytes"].as_u64().unwrap_or(0);
                        u.cancel
                    })
            };
            if cancel && !std::mem::replace(&mut asked, true) {
                self.drop_item(item).await;
            }
            tokio::time::sleep(self.tick()).await;
        }
    }

    /// The queue holds the item because the console does not answer.
    async fn waits_for_console(&self, state: &Value) -> bool {
        if state["status"] != "queued" {
            return false;
        }
        let path = format!("/api/queue?console={}", encode_component(&self.addr()));
        let (_, line) = self.call(Method::GET, &path, None).await;
        line["consoles"][0]["waiting_for"] == "console"
    }

    /// Reads what each package is, for the order: the game, then its update, then add-ons. The
    /// later files of a package in parts are no packages: they go in with its first part.
    async fn check_packages(&self, unit: &str) -> Result<(), Halt> {
        self.with_unit(unit, |u| u.stage = "check".to_string());
        let u = self.snapshot(unit)?;
        let mut packages = u.packages.clone();
        // What was read of each; `None` for one that is not looked at again.
        let mut read: Vec<Option<Result<Value, String>>> = Vec::new();
        for p in &packages {
            // Installed before a retry: its file is not needed any more.
            if p.status != Status::Waiting {
                read.push(None);
                continue;
            }
            let found = match (&u.dest, &u.archive) {
                (_, Some(archive)) if u.in_place => {
                    let at = crate::archive_slices::remote_path(archive, &p.entry);
                    let at = format!("remote://{}/{at}", crate::archive_slices::CONNECTION);
                    crate::pkg_install::open_remote_package(&at)
                        .await
                        .map(|(_, _, m, _, _)| {
                            json!({
                                "title_id": m.title_id, "app_ver": m.app_ver, "category": m.category,
                                "content_id": m.content_id,
                            })
                        })
                }
                (Some(dest), _) => self.probe(unit, &format!("{dest}/{}", p.entry)).await?,
                (None, _) => probe_here(p.entry.clone()).await,
            };
            read.push(Some(found));
        }
        let seen: Vec<Seen> = packages
            .iter()
            .zip(&read)
            .map(|(p, read)| {
                let what = read.as_ref().and_then(|r| r.as_ref().ok());
                Seen {
                    entry: &p.entry,
                    looked_at: read.is_some(),
                    package: what.is_some_and(|w| w["package"] != false),
                    content_id: what.and_then(|w| w["content_id"].as_str()).unwrap_or(""),
                }
            })
            .collect();
        let firsts = first_parts(&seen);
        for (at, first) in firsts.iter().enumerate() {
            if let Some(first) = *first {
                let part = packages[at].entry.clone();
                if !packages[first].parts.contains(&part) {
                    packages[first].parts.push(part);
                }
            }
        }
        for (p, read) in packages.iter_mut().zip(read) {
            let what = match read {
                None => continue,
                Some(Ok(what)) => what,
                // The first part of a package whose header is in a later one: the PS5 reads
                // them as one, and says then what is wrong with it.
                Some(Err(_)) if !p.parts.is_empty() => Value::Null,
                Some(Err(e)) => {
                    p.status = Status::Failed;
                    p.unreadable = true;
                    p.message = Some(format!("Not a readable package ({e})."));
                    Value::Null
                }
            };
            let text = |name: &str| what[name].as_str().unwrap_or("").to_string();
            p.title_id = text("title_id");
            p.app_ver = text("app_ver");
            p.tier = match what["category"].as_str() {
                Some("gp") => 1,
                Some("ac") => 2,
                _ => 0,
            };
        }
        let mut is_part = firsts.iter().map(Option::is_some);
        packages.retain(|_| !is_part.next().unwrap_or(false));
        packages.sort_by(|a, b| {
            (a.tier, &a.title_id, version(&a.app_ver), &a.entry).cmp(&(
                b.tier,
                &b.title_id,
                version(&b.app_ver),
                &b.entry,
            ))
        });
        let found: Vec<String> = packages.iter().map(found_as).collect();
        let whence = match (u.in_place, &u.dest) {
            (true, _) => "in the archive",
            (false, Some(_)) => "on the PS5",
            (false, None) => "on this computer",
        };
        self.note(&format!(
            "{}: {} package(s) read {whence}: {}",
            self.label(unit),
            packages.len(),
            found.join("; ")
        ));
        self.with_unit(unit, |u| {
            u.packages = packages;
            u.checked = true;
        });
        self.links.save().await;
        Ok(())
    }

    /// What a package on the console is. It going away meanwhile is waited out.
    async fn probe(&self, unit: &str, path: &str) -> Result<Result<Value, String>, Halt> {
        loop {
            self.console_there(unit).await?;
            let addr = self.addr();
            let body = json!({ "host": addr, "path": path });
            let (status, reply) = self.post("/api/pkg/console-probe", body).await;
            if status.is_success() {
                return Ok(Ok(reply));
            }
            if self.links.0.queue.console_answers(&addr).await {
                return Ok(Err(error_of(&reply, status)));
            }
        }
    }

    async fn install_all(&self, unit: &str) -> Result<(), Halt> {
        self.with_unit(unit, |u| u.stage = "install".to_string());
        let count = self.snapshot(unit)?.packages.len();
        let mut put_back = false;
        for at in 0..count {
            let u = self.snapshot(unit)?;
            let p = &u.packages[at];
            if !matches!(p.status, Status::Waiting | Status::Running) {
                continue;
            }
            let base_failed = p.tier > 0
                && !p.title_id.is_empty()
                && self
                    .with_list(|l| {
                        l.units.iter().flat_map(|u| &u.packages).any(|b| {
                            b.tier == 0 && b.title_id == p.title_id && b.status == Status::Failed
                        })
                    })
                    .unwrap_or(false);
            let name = leaf(&p.entry);
            if base_failed {
                let why = format!(
                    "Skipped: the game {} did not install, and an update or DLC cannot go on \
                     without it.",
                    p.title_id
                );
                self.warn(&format!(
                    "{name}: not installed: its game {} did not install",
                    p.title_id
                ));
                self.set_package(unit, at, Status::Failed, Some(why));
                continue;
            }
            let (kind, request) = install_item(&u, p);
            let item = match &p.queue_item {
                Some(item) => item.clone(),
                None => {
                    let ticket = self.ticket(unit, at).await?;
                    let item = self.enqueue(kind, request, name, &ticket).await?;
                    self.with_unit(unit, |u| {
                        u.packages[at].queue_item = Some(item.clone());
                        u.packages[at].status = Status::Running;
                    });
                    self.note(&format!(
                        "{name}: install is on the PS5's queue ({})",
                        install_way(&u, p)
                    ));
                    self.links.save().await;
                    item
                }
            };
            let end = match self.follow(unit, &item).await {
                Ok(end) => end,
                Err(halt) => {
                    self.note(&format!("{name}: its install was taken off the queue"));
                    self.set_package(unit, at, Status::Cancelled, None);
                    return Err(halt);
                }
            };
            let installed = matches!(
                end["verdict"].as_str(),
                Some("installed" | "may_not_launch")
            );
            let said = |name: &str| end[name].as_str().map(str::to_string);
            let (status, message) = match end["status"].as_str() {
                Some("done") if installed => (Status::Done, None),
                Some("done") => (Status::Unverified, said("hint")),
                // Of a package in parts: what the helper said is wrong with it.
                _ if kind == "install_parts" => {
                    let said = said("error").map(|e| helper_cause(&e).to_string());
                    (Status::Failed, said)
                }
                _ => (Status::Failed, said("error")),
            };
            // Two refusals come before anything was sent to the PS5, and can pass. It could not
            // fetch the package from the archive: unpacked, it needs no way back to this
            // computer. Or the game of an update is not there yet: another archive of the list
            // may bring it, so the update gets one more try after those.
            let code = end["code"].as_str().unwrap_or("");
            let not_reached = u.in_place && matches!(code, "stream_unreachable" | "stream_proxy");
            let others = || self.with_list(|l| l.others(unit).next().is_some());
            let no_game = code == "base_missing" && !p.again && others().unwrap_or(false);
            if status == Status::Failed && (not_reached || no_game) {
                let next = match not_reached {
                    true => "the PS5 fetched nothing: put back, to be unpacked",
                    false => {
                        "its game is not installed yet: put back once, for after the other archives"
                    }
                };
                self.note(&format!("{name}: refused ({code}): {next}"));
                // The refused try leaves the console's queue: the next one takes its place.
                self.drop_item(&item).await;
                self.with_unit(unit, |u| {
                    u.later |= no_game;
                    let p = &mut u.packages[at];
                    (p.status, p.queue_item, p.ticket) = (Status::Waiting, None, None);
                    p.message = None;
                    p.again |= no_game;
                });
                self.links.save().await;
                if not_reached {
                    return Err(Halt::Failed(NOT_REACHED, message.unwrap_or_default()));
                }
                put_back = true;
                continue;
            }
            let verdict = end["verdict"].as_str().unwrap_or("no verdict");
            let said = message.as_deref().unwrap_or("");
            match status {
                Status::Done => self.note(&format!("{name}: installed ({verdict})")),
                Status::Unverified => self.note(&format!(
                    "{name}: handed to the PS5, not confirmed ({verdict}): {said}"
                )),
                _ => {
                    let state = end["status"].as_str().unwrap_or("?");
                    self.warn(&format!(
                        "{name}: not installed ({state}, {}): {said}",
                        if code.is_empty() { "no code" } else { code }
                    ));
                }
            }
            self.set_package(unit, at, status, message);
            self.links.save().await;
        }
        if put_back {
            return Err(Halt::Later);
        }
        let u = self.snapshot(unit)?;
        if let Some(bad) = u.packages.iter().find(|p| p.status == Status::Failed) {
            let why = bad.message.clone().unwrap_or_default();
            return Err(Halt::Failed("not_installed", why));
        }
        // An unconfirmed install may still read its file: the folder stays, for the card to offer.
        if !u.in_place && u.packages.iter().all(|p| p.status == Status::Done) {
            self.remove_unpacked(&u).await;
        }
        Ok(())
    }

    fn set_package(&self, unit: &str, at: usize, status: Status, message: Option<String>) {
        self.with_unit(unit, |u| {
            if let Some(p) = u.packages.get_mut(at) {
                p.status = status;
                p.message = message;
            }
        });
    }

    async fn remove_unpacked(&self, u: &Unit) {
        let drive = self.with_list(|l| l.drive.clone()).flatten();
        let own = |dest: &&str| own_folder(dest, drive.as_deref());
        let Some(dest) = u.dest.as_deref().filter(own) else {
            return;
        };
        // Right after an install the PS5 can hold a file for a moment.
        for _ in 0..3 {
            let body = json!({ "addr": self.addr(), "path": dest });
            if self.post("/api/ps5/fs/delete", body).await.0.is_success() {
                self.note("every package installed: the unpacked copy was deleted from the PS5");
                return;
            }
            tokio::time::sleep(self.tick()).await;
        }
        self.warn(
            "every package installed, but the unpacked copy could not be deleted from the PS5",
        );
    }
}

/// What a package was found to be, for a step: its name, what kind it is, whose and which
/// version, and how many more files it goes in with.
fn found_as(p: &Package) -> String {
    let name = leaf(&p.entry);
    if p.status == Status::Failed {
        return format!("{name}: no readable package");
    }
    let kind = match p.tier {
        1 => "update",
        2 => "add-on",
        _ => "game",
    };
    let of = match (p.title_id.as_str(), p.app_ver.as_str()) {
        ("", _) => " (not read: the PS5 reads it with its parts)".to_string(),
        (title, "") => format!(" {title}"),
        (title, version) => format!(" {title} {version}"),
    };
    let parts = match p.parts.len() {
        0 => String::new(),
        n => format!(", in parts with {n} more file(s)"),
    };
    format!("{name}: {kind}{of}{parts}")
}

/// Where an install takes a package from, for a step.
fn install_way(u: &Unit, p: &Package) -> &'static str {
    match (&u.dest, &u.archive) {
        (_, Some(_)) if u.in_place => "from the archive on this computer",
        (Some(_), _) if !p.parts.is_empty() => "all its parts, from the PS5",
        (Some(_), _) => "from the PS5",
        (None, _) => "from this computer",
    }
}

/// What a package on this computer is, in the words of the console's probe. `package`: it starts
/// as a package does (a file that does not is still answered for, as before).
async fn probe_here(path: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        ps5upload_pkg::parse_pkg(std::path::Path::new(&path))
            .map(|m| {
                let package = !matches!(m.kind, ps5upload_pkg::PkgKind::Unknown { .. });
                json!({
                    "title_id": m.title_id, "app_ver": m.app_ver, "category": m.category,
                    "content_id": m.content_id, "package": package,
                })
            })
            .map_err(|e| e.to_string())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()))
}

/// Whether packages can be unpacked to the drive at `path`: it is there, can be written, and is
/// no image this app mounted. The app's own rule (client/src/lib/pkgStorage.ts).
fn takes_packages(volumes: &[Value], path: &str) -> bool {
    let fits = |v: &Value| {
        let image = v["source_image"].as_str().is_some_and(|i| !i.is_empty());
        v["path"] == path && v["writable"] == true && v["is_placeholder"] != true && !image
    };
    !path.starts_with("/mnt/ps5upload/") && volumes.iter().any(fits)
}

/// Bytes a drive takes, internal storage for `None`; `None` when it can't be told.
fn room_on(volumes: &[Value], drive: Option<&str>) -> Option<u64> {
    let real = |want: &str| {
        let is_it = |v: &&Value| v["path"] == want && v["is_placeholder"] != true;
        volumes.iter().find(is_it)
    };
    let volume = match drive {
        Some(drive) => real(drive)?,
        None => ["/user", "/data"].into_iter().find_map(real)?,
    };
    volume["allocatable_bytes"]
        .as_u64()
        .or_else(|| volume["free_bytes"].as_u64())
}

/// Whether `dest` is a folder a list unpacks to: one name deep in the package library of
/// internal storage or of the list's drive. Nothing else is ever deleted from the console.
fn own_folder(dest: &str, drive: Option<&str>) -> bool {
    let Some((root, name)) = dest.rsplit_once(&format!("{LIBRARY_ON_A_DRIVE}/")) else {
        return false;
    };
    let named = !name.is_empty() && !name.contains(['/', '\\']) && name != "..";
    let internal = LIBRARY.strip_suffix(LIBRARY_ON_A_DRIVE);
    named && (Some(root) == internal || Some(root) == drive)
}

/// The drive of the console a list unpacks to, as a client names it: a mount point such as
/// `/mnt/ext1`. `Ok(None)` for internal storage, named or not.
fn drive_of(asked: Option<String>) -> Result<Option<String>, String> {
    let Some(asked) = asked else { return Ok(None) };
    let drive = asked.trim().trim_end_matches('/');
    if matches!(drive, "" | "/data" | "/user" | "/user/data") {
        return Ok(None);
    }
    let plain = drive.starts_with('/')
        && drive.len() <= 255
        && !drive.split('/').any(|part| part == "..")
        && !drive.contains(|c: char| c.is_control() || c == '\\');
    match plain {
        true => Ok(Some(drive.to_string())),
        false => Err("drive must be the path of a drive on the console, like /mnt/ext1".into()),
    }
}

/// What the console's queue is asked to do for a package: the kind of item, and its request.
fn install_item(u: &Unit, p: &Package) -> (&'static str, Value) {
    match (&u.dest, &u.archive) {
        (_, Some(archive)) if u.in_place => {
            let remote = json!({
                "connection": crate::archive_slices::CONNECTION,
                "path": crate::archive_slices::remote_path(archive, &p.entry),
            });
            ("install", json!({ "source": { "remote": remote } }))
        }
        // In parts where it was unpacked to: the PS5 reads them as the one package they are.
        (Some(dest), _) if !p.parts.is_empty() => {
            let first = format!("{dest}/{}", p.entry);
            ("install_parts", json!({ "path": first }))
        }
        (Some(dest), _) => {
            let source = json!({ "console_path": format!("{dest}/{}", p.entry) });
            ("install", json!({ "source": source }))
        }
        // On this computer, which serves a package in parts as one.
        (None, _) => ("install", json!({ "source": { "host_file": p.entry } })),
    }
}

/// What the helper said, without the call it said it about: of `payload rejected
/// PKG_INSTALL(/a/G_0.pkg): pkg_part_missing: G_1.pkg`, `pkg_part_missing: G_1.pkg`.
fn helper_cause(error: &str) -> &str {
    error.split_once("): ").map_or(error, |(_, cause)| cause)
}

/// What was read of a listed file, for [`first_parts`].
struct Seen<'a> {
    /// Its path, as the archive or the download folder has it.
    entry: &'a str,
    /// It was read this time (one that was installed before is not).
    looked_at: bool,
    /// It starts as a package does.
    package: bool,
    content_id: &'a str,
}

/// For each file, the place of the first part it goes in with: `Game_1.pkg`, `Game_2.pkg`… that
/// are no packages themselves, beside a `Game_0.pkg`; a `Game_sc.pkg` (the end of some sets,
/// a container with a header of its own) beside a `Game_0.pkg` of its content ID, or one whose
/// own header could not be read without it; and the files named after their first, `Game.pkg.0`,
/// `Game.pkg.1`… beside `Game.pkg`, or `Game.pkg.002`… beside `Game.pkg.001` (or `.000`).
/// `None` for a file that stands for itself. Only names and headers are looked at: the PS5 has
/// the last word on what a set is, when it installs it.
fn first_parts(files: &[Seen]) -> Vec<Option<usize>> {
    use crate::collection::split::{container_stem, named_part, suffix_part};
    let place = |entry: &str| {
        let name = leaf(entry);
        let folder = entry[..entry.len() - name.len()].to_ascii_lowercase();
        (folder, name.to_string())
    };
    // (folder, stem) of each first part.
    let firsts: Vec<Option<(String, String)>> = files
        .iter()
        .map(|f| {
            let (folder, name) = place(f.entry);
            match named_part(&name) {
                Some((stem, 0)) if f.looked_at => Some((folder, stem.to_ascii_lowercase())),
                _ => None,
            }
        })
        .collect();
    let first_of = |folder: &str, stem: &str| {
        let wanted = (folder.to_string(), stem.to_ascii_lowercase());
        firsts.iter().position(|f| f.as_ref() == Some(&wanted))
    };
    files
        .iter()
        .map(|f| {
            if !f.looked_at {
                return None;
            }
            let (folder, name) = place(f.entry);
            if let Some(stem) = container_stem(&name) {
                let at = first_of(&folder, stem)?;
                let first = &files[at];
                let same = !first.content_id.is_empty() && first.content_id == f.content_id;
                return (!first.package || same).then_some(at);
            }
            if let Some((stem, n)) = named_part(&name) {
                return (n > 0 && !f.package)
                    .then(|| first_of(&folder, stem))
                    .flatten();
            }
            let (lead, n) = suffix_part(&name).filter(|_| !f.package)?;
            let beside = |wanted: &dyn Fn(&str) -> bool| {
                files.iter().position(|g| {
                    let (other, its_name) = place(g.entry);
                    g.looked_at && other == folder && wanted(&its_name)
                })
            };
            // `Game.pkg.0` goes with `Game.pkg`; a counted `Game.pkg.002` with the lowest of
            // `Game.pkg.000` and `Game.pkg.001` that is there.
            beside(&|other| other.eq_ignore_ascii_case(lead)).or_else(|| {
                // Two digits or more: `Game.pkg.002`, not `Game.pkg.2`.
                let counted = name.len() - lead.len() > 2;
                let first = |k: u32| {
                    beside(&|other| {
                        suffix_part(other).is_some_and(|(l, m)| {
                            l.eq_ignore_ascii_case(lead) && m == k && other.len() == name.len()
                        })
                    })
                };
                (0..n.min(2)).find_map(first).filter(|_| counted)
            })
        })
        .collect()
}

fn version(text: &str) -> Vec<u32> {
    text.split('.').map(|n| n.parse().unwrap_or(0)).collect()
}

// ─── Routes ──────────────────────────────────────────────────────────────────

/// With a code of its own: `not_found` is what an engine from before these routes answers them
/// with, and a client has to tell the two apart.
fn no_such_list() -> Response {
    fail(
        StatusCode::NOT_FOUND,
        "no_such_list",
        "no such list or entry",
    )
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default, alias = "addr", alias = "host")]
    console: Option<String>,
}

/// GET /api/archive-links?console= — the lists of one console, or of all: `{lists}`, each `{id,
/// console, added_at_ms, install, state, active, code?, first_archive?, links, units}`. `state` is
/// `running`, `waiting_console`, `needs_password`, `failed`, `cancelled` or `done`. A link is `{id,
/// name?, path?, status, written, total, error?}`: the address itself is never given out. A unit is
/// an archive (or the packages that came as links of their own, without a name): `{id, name?, status,
/// stage, dest?, done_bytes, total_bytes, packages: [{name, status, message?}], error?, code?}`.
async fn list_handler(
    State(links): State<ArchiveLinks>,
    Query(q): Query<ListQuery>,
) -> Json<Value> {
    let wanted = q
        .console
        .filter(|c| !c.trim().is_empty())
        .and_then(|c| named_console(Some(c)))
        .map(|(_, key)| key);
    let book = links.book();
    let lists: Vec<Value> = book
        .lists
        .iter()
        .filter(|l| wanted.as_ref().is_none_or(|key| l.console == *key))
        .map(|l| book.view(l))
        .collect();
    Json(json!({ "lists": lists }))
}

/// One entry in `POST /api/archive-links`'s `links` array: either a plain URL string, or an
/// object carrying a URL with optional custom HTTP headers and/or filename override.
#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub(crate) enum LinkInput {
    /// A plain `http://` or `https://` download link.
    Url(String),
    /// A download link with optional custom HTTP headers and/or filename override.
    Detailed {
        url: String,
        /// Optional local filename override (e.g. from an Aria2 `out` option).
        #[serde(default)]
        filename: Option<String>,
        /// Optional per-link host directory override (e.g. from an Aria2 `dir` option).
        #[serde(default)]
        download_dir: Option<String>,
        /// Optional HTTP headers (such as `User-Agent`, `Referer`, `Cookie`) sent when fetching
        /// this link. Sealed on disk and never returned in responses or logs.
        #[serde(default)]
        headers: std::collections::BTreeMap<String, String>,
    },
}

impl LinkInput {
    fn into_parts(
        self,
    ) -> (
        String,
        Option<String>,
        Option<String>,
        std::collections::BTreeMap<String, String>,
    ) {
        match self {
            Self::Url(u) => (
                u.trim().to_string(),
                None,
                None,
                std::collections::BTreeMap::new(),
            ),
            Self::Detailed {
                url,
                filename,
                download_dir,
                headers,
            } => (
                url.trim().to_string(),
                filename
                    .map(|f| f.trim().to_string())
                    .filter(|f| !f.is_empty()),
                download_dir
                    .map(|d| d.trim().to_string())
                    .filter(|d| !d.is_empty()),
                headers,
            ),
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct AddBody {
    #[serde(default, alias = "addr", alias = "host")]
    pub(crate) console: Option<String>,
    pub(crate) links: Vec<LinkInput>,
    /// Unpack and install as well.
    #[serde(default)]
    pub(crate) install: bool,
    #[serde(default)]
    pub(crate) insecure_tls: bool,
    /// A RAR's password.
    #[serde(default)]
    pub(crate) password: Option<String>,
    /// The drive of the console that archives are unpacked to, by its mount point (`/mnt/ext1`):
    /// the one a person uses for packages. Left out: internal storage.
    #[serde(default)]
    pub(crate) drive: Option<String>,
    /// Optional host directory to download this list's files into; omitted uses the engine default.
    #[serde(default)]
    pub(crate) download_dir: Option<String>,
    /// When true and `install` finishes cleanly for every package, delete the local downloaded files.
    #[serde(default)]
    pub(crate) cleanup_after_install: bool,
}

impl ArchiveLinks {
    /// Validates and enqueues a new archive-links list. Used by `POST /api/archive-links` and the
    /// optional Aria2 JSON-RPC listener ([`crate::aria2_rpc`]).
    pub(crate) async fn submit_list(
        &self,
        body: AddBody,
    ) -> Result<String, (StatusCode, &'static str, String)> {
        let Some((addr, console)) = named_console(body.console) else {
            return Err((
                StatusCode::BAD_REQUEST,
                "no_console",
                "no console is named and none is configured".to_string(),
            ));
        };
        if body.links.is_empty() || body.links.len() > MAX_LINKS {
            return Err((
                StatusCode::BAD_REQUEST,
                "bad_request",
                format!("links must hold 1 to {MAX_LINKS} links"),
            ));
        }
        let mut parsed = Vec::with_capacity(body.links.len());
        for (idx, item) in body.links.into_iter().enumerate() {
            let (url, filename, link_dir, headers) = item.into_parts();
            // Named by its place: the link itself may carry a token.
            if !crate::valid_link_url(&url) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "bad_link",
                    format!("link {} is not an http(s) link", idx + 1),
                ));
            }
            let sanitized = crate::remote_pkg::sanitize_custom_headers(&headers).map_err(|e| {
                (
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    format!("link {}: {e}", idx + 1),
                )
            })?;
            let clean_headers: std::collections::BTreeMap<String, String> =
                sanitized.into_iter().collect();
            parsed.push((url, filename, link_dir, clean_headers));
        }
        let drive =
            drive_of(body.drive).map_err(|e| (StatusCode::BAD_REQUEST, "bad_request", e))?;
        let download_dir = body
            .download_dir
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty());
        let password = body.password.filter(|p| !p.is_empty());
        let list = List {
            id: new_id(),
            console: console.clone(),
            addr,
            added_at_ms: crate::now_ms(),
            install: body.install,
            insecure_tls: body.insecure_tls,
            sealed_password: password.as_deref().and_then(|p| self.seal(p)),
            password,
            drive,
            download_dir,
            cleanup_after_install: body.cleanup_after_install,
            links: parsed
                .into_iter()
                .map(|(url, filename, link_dir, headers)| {
                    let sealed_headers = (!headers.is_empty())
                        .then(|| serde_json::to_string(&headers).ok())
                        .flatten()
                        .and_then(|s| self.seal(&s));
                    Link {
                        id: new_id(),
                        sealed: self.seal(&url),
                        url: Some(url),
                        filename,
                        download_dir: link_dir,
                        sealed_headers,
                        headers,
                        ..Link::default()
                    }
                })
                .collect(),
            ..List::default()
        };
        let id = list.id.clone();
        let added = format!(
            "added for {console}: {} link(s), install={}, unpacks to {}{}",
            list.links.len(),
            list.install,
            list.drive.as_deref().unwrap_or("internal storage"),
            if list.password.is_some() {
                ", with a password"
            } else {
                ""
            }
        );
        let gone = {
            let mut book = self.book();
            let ended: Vec<String> = book
                .lists
                .iter()
                .filter(|l| l.console == console && !book.drivers.contains(&l.id))
                .map(|l| l.id.clone())
                .collect();
            let over = ended.len().saturating_sub(MAX_ENDED);
            let all = std::mem::take(&mut book.lists);
            let (gone, kept): (Vec<List>, Vec<List>) =
                all.into_iter().partition(|l| ended[..over].contains(&l.id));
            book.lists = kept;
            book.lists.push(list);
            gone
        };
        self.note(&id, false, &added);
        self.forget_unfinished(&gone).await;
        self.kick(&id);
        self.save().await;
        Ok(id)
    }
}

/// POST /api/archive-links {console, links, install?, insecure_tls?, password?, drive?} — a new
/// list. 201 with it. The engine downloads the links one after another and, with `install`,
/// unpacks and installs what they hold, waiting for the console when it is off. Archives are
/// unpacked to `drive` (its package library, `<drive>/ps5upload/pkg_library`) while that drive is
/// there and can be written, else to internal storage; packages that are only stored in a ZIP or
/// RAR are installed from the archive and need neither. Each entry in `links` is either a URL
/// string or `{url, filename?, headers?}`.
async fn add_handler(State(links): State<ArchiveLinks>, Json(body): Json<AddBody>) -> Response {
    match links.submit_list(body).await {
        Ok(id) => answer(&links, &id, StatusCode::CREATED),
        Err((_, "no_console", _)) => no_console(),
        Err((status, code, msg)) => fail(status, code, msg),
    }
}

fn answer(links: &ArchiveLinks, id: &str, status: StatusCode) -> Response {
    let book = links.book();
    let view = book.lists.iter().find(|l| l.id == id).map(|l| book.view(l));
    match view {
        Some(view) => (status, Json(view)).into_response(),
        None => no_such_list(),
    }
}

#[derive(Default, Deserialize)]
struct ItemBody {
    /// A link or a unit; left out, the whole list.
    #[serde(default)]
    item: Option<String>,
}

/// The body may be left out.
fn item_of(bytes: &Bytes) -> Result<Option<String>, Box<Response>> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(None);
    }
    serde_json::from_slice::<ItemBody>(bytes)
        .map(|b| b.item)
        .map_err(|e| {
            let e = format!("bad body: {e}");
            Box::new(fail(StatusCode::BAD_REQUEST, "bad_request", e))
        })
}

/// Runs `on_link` and `on_unit` for the named item, or for all. False when there is none.
fn each(
    links: &ArchiveLinks,
    id: &str,
    item: Option<&str>,
    whole: impl FnOnce(&mut List),
    mut on_link: impl FnMut(&mut Link),
    mut on_unit: impl FnMut(&mut Unit),
) -> bool {
    let mut book = links.book();
    let Some(list) = book.list(id) else {
        return false;
    };
    let is = |id: &str| item.is_none_or(|want| want == id);
    let mut hit = item.is_none();
    for link in list.links.iter_mut().filter(|l| is(&l.id)) {
        hit = true;
        on_link(link);
    }
    for unit in list.units.iter_mut().filter(|u| is(&u.id)) {
        hit = true;
        on_unit(unit);
    }
    if hit {
        whole(list);
    }
    hit
}

/// POST /api/archive-links/{id}/cancel {item?} — stops one link or archive, or the whole list. What
/// a download had fetched stays for a retry, as `<file>.partial`, until the list is removed;
/// finished files stay. An archive whose missing part is cancelled goes on without it. An install
/// the PS5 is busy with is not stopped, only what comes after it, also over a restart.
async fn cancel_handler(
    State(links): State<ArchiveLinks>,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Response {
    let item = match item_of(&bytes) {
        Ok(item) => item,
        Err(answer) => return *answer,
    };
    let all = item.is_none();
    let hit = each(
        &links,
        &id,
        item.as_deref(),
        |l| l.stopped = l.stopped || all,
        |l| match l.status {
            Status::Running => l.cancel = true,
            Status::Done => {}
            _ => {
                l.status = Status::Cancelled;
                l.error = None;
            }
        },
        |u| match u.status {
            Status::Running => u.cancel = true,
            Status::Done => {}
            _ => {
                u.status = Status::Cancelled;
                u.error = None;
                u.code = None;
            }
        },
    );
    if !hit {
        return no_such_list();
    }
    let what = if all { "the whole list" } else { "one entry" };
    links.note(&id, false, &format!("cancel: {what}"));
    links.kick(&id);
    links.save().await;
    answer(&links, &id, StatusCode::OK)
}

/// POST /api/archive-links/{id}/retry {item?} — what failed or was cancelled runs again: one link or
/// archive, or all of them. Downloads go on from what arrived; installed packages stay as they are.
async fn retry_handler(
    State(links): State<ArchiveLinks>,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Response {
    let item = match item_of(&bytes) {
        Ok(item) => item,
        Err(answer) => return *answer,
    };
    let mut link_again = false;
    let mut old_items = Vec::new();
    let hit = each(
        &links,
        &id,
        item.as_deref(),
        |l| l.stopped = false,
        |l| {
            if matches!(l.status, Status::Failed | Status::Cancelled) {
                l.status = Status::Waiting;
                l.error = None;
                link_again = true;
            }
        },
        |u| {
            if !matches!(
                u.status,
                Status::Failed | Status::Cancelled | Status::NeedsPassword
            ) {
                return;
            }
            u.status = Status::Waiting;
            u.error = None;
            u.code = None;
            u.later = false;
            u.ticket = None;
            old_items.extend(u.queue_item.take());
            // The unpacked files are gone or damaged: unpacked again, as a new job.
            if u.packages.iter().any(|p| p.unreadable) {
                u.unpacked = false;
                u.tx_id = Some(new_id());
            }
            u.checked = false;
            for p in &mut u.packages {
                if !matches!(p.status, Status::Done | Status::Unverified) {
                    old_items.extend(p.queue_item.take());
                    p.ticket = None;
                    p.status = Status::Waiting;
                    p.message = None;
                    p.unreadable = false;
                    p.again = false;
                }
            }
        },
    );
    if !hit {
        return no_such_list();
    }
    if link_again {
        if let Some(list) = links.book().list(&id) {
            list.planned = false;
            list.code = None;
        }
    }
    let what = if item.is_none() {
        "the whole list"
    } else {
        "one entry"
    };
    links.note(
        &id,
        false,
        &format!(
            "retry: {what}; {} ended item(s) leave the PS5's queue{}",
            old_items.len(),
            if link_again {
                ", downloads go on from what arrived"
            } else {
                ""
            }
        ),
    );
    // The ended tries leave the console's queue: the new ones take their place there.
    for old in old_items {
        let path = format!("/api/queue/{old}/remove");
        links.0.queue.call(Method::POST, &path, None).await;
    }
    links.kick(&id);
    links.save().await;
    answer(&links, &id, StatusCode::OK)
}

#[derive(Deserialize)]
struct PasswordBody {
    password: String,
    /// Save it with the archive passwords as well (`/api/archive-passwords`).
    #[serde(default)]
    remember: bool,
}

/// POST /api/archive-links/{id}/password {password, remember?} — for the RARs of the list that ask
/// for one. With `remember` the password is also saved with the archive passwords, for the next
/// archive that needs it: unless every archive that asked says for certain that it is not its own
/// (the list then asks again, as for any wrong password). The answer does not say whether it was.
async fn password_handler(
    State(links): State<ArchiveLinks>,
    Path(id): Path<String>,
    Json(body): Json<PasswordBody>,
) -> Response {
    if body.remember {
        links.remember(&id, &body.password).await;
    }
    let sealed = links.seal(&body.password);
    let known = each(
        &links,
        &id,
        None,
        |l| {
            l.sealed_password = sealed;
            l.password = Some(body.password);
        },
        |_| {},
        |u| {
            if u.status == Status::NeedsPassword {
                u.status = Status::Waiting;
                u.code = None;
            }
        },
    );
    if !known {
        return no_such_list();
    }
    links.note(
        &id,
        false,
        "a password was given: the archives that asked go on",
    );
    links.kick(&id);
    links.save().await;
    answer(&links, &id, StatusCode::OK)
}

/// POST /api/archive-links/{id}/remove — forgets a list nothing works on. The downloaded files
/// stay; what an unfinished download of it left (`<file>.partial`) goes.
async fn remove_handler(State(links): State<ArchiveLinks>, Path(id): Path<String>) -> Response {
    let gone = {
        let mut book = links.book();
        let driven = book.drivers.contains(&id);
        let Some(at) = book.lists.iter().position(|l| l.id == id) else {
            return no_such_list();
        };
        if book.lists[at].busy(driven) {
            return fail(
                StatusCode::CONFLICT,
                "list_running",
                "this list is being worked on: cancel it first",
            );
        }
        book.lists.remove(at)
    };
    let tag: String = id.chars().take(8).collect();
    crate::log_at!(
        Info,
        "install",
        "links[{tag}]: removed from the lists (downloaded files stay)"
    );
    links.forget_unfinished(&[gone]).await;
    links.save().await;
    Json(json!({ "removed": true, "id": id })).into_response()
}

/// The lists a bug report reads ([`diag_summary`]): those of the running engine.
static REPORTED: OnceLock<ArchiveLinks> = OnceLock::new();

impl ArchiveLinks {
    /// Makes these the lists a bug report shows. The first engine of a process wins.
    pub(crate) fn report_in_diagnostics(&self) {
        let _ = REPORTED.set(self.clone());
    }

    /// What a bug report shows of the lists: states, counts, the words they failed with, and each
    /// list's last steps. No link, no password, no file name but a package's own; an archive is
    /// its kind. The words a link failed with had the link taken out when they were kept.
    pub(crate) fn summary(&self) -> Value {
        const SHOWN: usize = 20;
        let short = |text: &Option<String>| text.as_deref().map(one_line);
        let now = crate::now_ms();
        let book = self.book();
        let lists: Vec<Value> = book
            .lists
            .iter()
            .map(|l| {
                let active = l.busy(book.drivers.contains(&l.id));
                let count = |s: Status| l.links.iter().filter(|k| k.status == s).count();
                let failed: Vec<String> = l
                    .links
                    .iter()
                    .filter_map(|k| short(&k.error))
                    .take(3)
                    .collect();
                let units: Vec<Value> = l
                    .units
                    .iter()
                    .take(SHOWN)
                    .map(|u| {
                        let packages: Vec<Value> = u
                            .packages
                            .iter()
                            .take(SHOWN)
                            .map(|p| {
                                json!({
                                    "name": leaf(&p.entry), "status": p.status, "tier": p.tier,
                                    "more_files": p.parts.len(), "on_queue": p.queue_item.is_some(),
                                    "said": short(&p.message),
                                })
                            })
                            .collect();
                        json!({
                            "kind": u.archive.as_deref().map_or("packages", kind_of),
                            "status": u.status, "stage": u.stage, "in_place": u.in_place,
                            "unpack_first": u.unpack_first, "unpacked": u.unpacked,
                            "checked": u.checked, "later": u.later, "on_queue": u.queue_item.is_some(),
                            "why": u.code, "said": short(&u.error),
                            "package_count": u.packages.len(), "packages": packages,
                        })
                    })
                    .collect();
                let steps: Vec<Value> = l
                    .steps
                    .iter()
                    .map(|(at, text)| json!({ "ago_s": now.saturating_sub(*at) / 1000, "step": text }))
                    .collect();
                json!({
                    "id": l.id.chars().take(8).collect::<String>(),
                    "console": l.console,
                    "age_s": now.saturating_sub(l.added_at_ms) / 1000,
                    "install": l.install,
                    "state": l.state(active, book.waits.contains(&l.id)),
                    "active": active,
                    "ended_with": l.code,
                    "onto": l.drive.as_deref().unwrap_or("internal storage"),
                    "links": {
                        "count": l.links.len(), "done": count(Status::Done),
                        "waiting": count(Status::Waiting), "running": count(Status::Running),
                        "failed": count(Status::Failed), "cancelled": count(Status::Cancelled),
                        "bytes": l.links.iter().map(|k| k.written).sum::<u64>(),
                        "said": failed,
                    },
                    "unit_count": l.units.len(),
                    "units": units,
                    "steps": steps,
                })
            })
            .collect();
        json!({ "count": lists.len(), "lists": lists })
    }
}

/// The running engine's lists of links for a bug report (`/api/diag/features`): see
/// [`ArchiveLinks::summary`]. Empty for an engine that has none.
pub(crate) fn diag_summary() -> Value {
    match REPORTED.get() {
        Some(links) => links.summary(),
        None => json!({ "count": 0, "lists": [] }),
    }
}

pub fn router(links: ArchiveLinks) -> Router {
    Router::new()
        .route("/api/archive-links", get(list_handler).post(add_handler))
        .route("/api/archive-links/{id}/cancel", post(cancel_handler))
        .route("/api/archive-links/{id}/retry", post(retry_handler))
        .route("/api/archive-links/{id}/password", post(password_handler))
        .route("/api/archive-links/{id}/remove", post(remove_handler))
        .with_state(links)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_volumes_and_folder_names() {
        for yes in [
            "/d/a.zip",
            "b.7z",
            "c.rar",
            "c.part1.rar",
            "C.PART01.RAR",
            "x.partial.rar",
        ] {
            assert!(is_first_volume(yes), "{yes}");
        }
        for no in ["c.part2.rar", "c.part10.rar", "c.r00", "a.pkg", "a.7z.001"] {
            assert!(!is_first_volume(no), "{no}");
        }
        assert!(folder_name("/d/My Game.part01.rar").starts_with("rar_My_Game_"));
        assert!(folder_name("C:\\d\\../..zip").starts_with("zip_"));
        let han = folder_name("/d/游戏.zip");
        assert!(han.starts_with("zip_游戏_"), "{han}");
        assert_ne!(han, folder_name("/d/游戏.zip"));
    }

    fn seen<'a>(entry: &'a str, package: bool, content_id: &'a str) -> Seen<'a> {
        Seen {
            entry,
            looked_at: true,
            package,
            content_id,
        }
    }

    #[test]
    fn the_later_files_of_a_package_in_parts_go_in_with_its_first() {
        let files = [
            seen("in/Game_0.pkg", true, "ID-A"),
            seen("in/Game_1.pkg", false, ""),
            seen("in/GAME_02.PKG", false, ""),
            seen("in/Game_sc.pkg", true, "ID-A"),
            // Only named so: one with a header of its own, one with no first part beside it, one
            // in another folder.
            seen("in/Game_3.pkg", true, "ID-B"),
            seen("in/Lone_1.pkg", false, ""),
            seen("other/Game_1.pkg", false, ""),
        ];
        let first = Some(0);
        assert_eq!(
            first_parts(&files),
            [None, first, first, first, None, None, None]
        );
        // A PS5 package keeps its header in the `_sc.pkg`: its first part can't be read alone.
        let ps5 = [
            seen("G_00.pkg", false, ""),
            seen("G_01.pkg", false, ""),
            seen("G_sc.pkg", true, "ID"),
        ];
        assert_eq!(first_parts(&ps5), [None, first, first]);
        // A `_sc.pkg` of another content ID is a package of its own, and so is one beside a
        // first part that says nothing of itself.
        let mut own = [
            seen("G_0.pkg", true, "ID-A"),
            seen("G_sc.pkg", true, "ID-B"),
        ];
        assert_eq!(first_parts(&own), [None, None]);
        own[0].content_id = "";
        own[1].content_id = "";
        assert_eq!(first_parts(&own), [None, None]);
        // Named after its first file: `Game.pkg.0`… with `Game.pkg`, and a counted
        // `Game.pkg.002`… with `Game.pkg.001`. One whose first file is not there, or in another
        // folder, stands for itself.
        let after = [
            seen("in/Game.pkg", true, "ID-A"),
            seen("in/Game.pkg.0", false, ""),
            seen("in/GAME.PKG.1", false, ""),
            seen("in/Old.pkg.001", true, "ID-B"),
            seen("in/Old.pkg.002", false, ""),
            seen("in/Old.pkg.003", false, ""),
            seen("in/Lone.pkg.1", false, ""),
            seen("other/Game.pkg.2", false, ""),
            seen("in/Zero.pkg.000", true, "ID-C"),
            seen("in/Zero.pkg.001", false, ""),
        ];
        let (lead, old, zero) = (Some(0), Some(3), Some(8));
        assert_eq!(
            first_parts(&after),
            [None, lead, lead, None, old, old, None, None, None, zero]
        );
        // Installed before a retry: not looked at again, and nothing new goes in with it.
        let mut again = [seen("G_0.pkg", false, ""), seen("G_1.pkg", false, "")];
        again[0].looked_at = false;
        assert_eq!(first_parts(&again), [None, None]);
        assert_eq!(
            helper_cause("payload rejected PKG_INSTALL(/a/G_0.pkg): pkg_part_missing: G_1.pkg"),
            "pkg_part_missing: G_1.pkg"
        );
        assert_eq!(helper_cause("cancelled"), "cancelled");
    }

    /// A package of a test list: its tier, its title and how far it is.
    type Pkg = (u8, &'static str, Status);
    /// An archive of a test list: its id, its status, whether its packages are read, and those.
    type Archive = (&'static str, Status, bool, &'static [Pkg]);

    /// A list after its downloads, with these archives.
    fn list_of(units: &[Archive]) -> List {
        let units = units.iter().map(|(id, status, checked, packages)| Unit {
            id: id.to_string(),
            status: *status,
            checked: *checked,
            packages: packages
                .iter()
                .map(|(tier, title, status)| Package {
                    tier: *tier,
                    title_id: title.to_string(),
                    status: *status,
                    ..Package::default()
                })
                .collect(),
            ..Unit::default()
        });
        List {
            install: true,
            planned: true,
            links: vec![Link {
                status: Status::Done,
                ..Link::default()
            }],
            units: units.collect(),
            ..List::default()
        }
    }

    fn turn(list: &mut List) -> Option<String> {
        match list.next() {
            Next::Unit(id) => Some(id),
            _ => None,
        }
    }

    #[test]
    fn an_update_lets_the_archive_go_first_that_has_or_may_have_its_game() {
        use Status::{Done, Failed, NeedsPassword, Waiting};
        let update: &[Pkg] = &[(1, "T", Waiting)];
        let game: &[Pkg] = &[(0, "T", Waiting)];
        let next = |units: &[Archive]| turn(&mut list_of(units));
        let (u, g) = (Some("u".to_string()), Some("g".to_string()));
        // The other archive is not read yet, or is read and has the game.
        assert_eq!(
            next(&[("u", Waiting, true, update), ("g", Waiting, false, &[])]),
            g
        );
        assert_eq!(
            next(&[("u", Waiting, true, update), ("g", Waiting, true, game)]),
            g
        );
        // It waits for a password: the update waits with it, for a person.
        let asks: [Archive; 2] = [
            ("u", Waiting, true, update),
            ("g", NeedsPassword, false, &[]),
        ];
        assert_eq!(next(&asks), None);
        // The game is in, or is for another title, or its archive failed before it was read: the
        // update has nothing to wait for.
        assert_eq!(
            next(&[
                ("u", Waiting, true, update),
                ("g", Done, true, &[(0, "T", Done)])
            ]),
            u
        );
        assert_eq!(
            next(&[
                ("u", Waiting, true, update),
                ("g", Waiting, true, &[(0, "X", Waiting)])
            ]),
            u
        );
        assert_eq!(
            next(&[("u", Waiting, true, update), ("g", Failed, false, &[])]),
            u
        );
        // Its game is in its own archive: link order.
        let both: &[Pkg] = &[(0, "T", Waiting), (1, "T", Waiting)];
        assert_eq!(
            next(&[("u", Waiting, true, both), ("g", Waiting, false, &[])]),
            u
        );
        // Not read itself: it is read first, which needs no game.
        assert_eq!(
            next(&[("u", Waiting, false, update), ("g", Waiting, false, &[])]),
            u
        );
        // Each has the game of the other's update: the first goes on. One that was put back
        // for want of its game lets every other go first.
        let a: &[Pkg] = &[(0, "X", Waiting), (1, "T", Waiting)];
        let b: &[Pkg] = &[(0, "T", Waiting), (1, "X", Waiting)];
        let mut ring = list_of(&[("a", Waiting, true, a), ("b", Waiting, true, b)]);
        assert_eq!(turn(&mut ring).as_deref(), Some("a"));
        ring.units[0].later = true;
        ring.units[0].packages[0].status = Done;
        assert_eq!(turn(&mut ring).as_deref(), Some("b"));
        ring.units[1].status = Done;
        assert_eq!(turn(&mut ring).as_deref(), Some("a"));
    }

    /// A file as an engine that stopped leaves it: what ran still says so. A file from before
    /// `cancel` was kept has none, and goes on as it did.
    #[test]
    fn what_was_stopped_while_it_ran_stays_stopped_when_the_lists_are_read() {
        let id = uuid::Uuid::new_v4().simple();
        let dir = crate::test_tmp::temp_path(format!("ps5u-links-read-{id}"));
        std::fs::create_dir_all(&dir).unwrap();
        let ran = |id: &str, cancel: Option<bool>| {
            let mut entry = json!({ "id": id, "status": "running", "packages": [] });
            if let Some(cancel) = cancel {
                entry["cancel"] = json!(cancel);
            }
            entry
        };
        let list = json!({
            "id": "l", "console": "10.0.0.2", "addr": "10.0.0.2", "added_at_ms": 0, "install": true,
            "links": [ran("a", Some(true)), ran("b", None), ran("c", Some(false))],
            "units": [ran("u", Some(true)), ran("v", None)],
        });
        let stored = json!({ "version": 1, "lists": [list] });
        let path = dir.join(FILE);
        std::fs::write(&path, stored.to_string()).unwrap();
        let on = Arc::new(AtomicBool::new(true));
        let queue = QueueState::for_test(None, on, crate::queue_api::Timing::default());
        let links = ArchiveLinks::new(Some(path), queue);
        let book = links.book();
        let (stopped, on) = (Status::Cancelled, Status::Waiting);
        let of_links: Vec<Status> = book.lists[0].links.iter().map(|l| l.status).collect();
        let of_units: Vec<Status> = book.lists[0].units.iter().map(|u| u.status).collect();
        assert_eq!(of_links, [stopped, on, on]);
        assert_eq!(of_units, [stopped, on]);
        assert!(!book.lists[0].links[0].cancel && !book.lists[0].units[0].cancel);
        drop(book);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Console clean-up leaves alone what a list still installs from: every file of a package
    /// in parts, not only the first.
    #[test]
    fn every_part_of_a_package_is_wanted_on_the_console() {
        let on = Arc::new(AtomicBool::new(true));
        let queue = QueueState::for_test(None, on, crate::queue_api::Timing::default());
        let links = ArchiveLinks::new(None, queue);
        let mut list = list_of(&[("u", Status::Waiting, true, &[(0, "T", Status::Waiting)])]);
        list.console = "10.0.0.2".to_string();
        list.units[0].dest = Some("/d".to_string());
        let first = &mut list.units[0].packages[0];
        first.entry = "in/G_0.pkg".to_string();
        first.parts = vec!["in/G_1.pkg".to_string(), "in/G_sc.pkg".to_string()];
        links.book().lists.push(list);
        assert_eq!(
            links.wanted_on_console("10.0.0.2"),
            ["/d", "/d/in/G_0.pkg", "/d/in/G_1.pkg", "/d/in/G_sc.pkg"]
        );
        // Once the archive is installed, nothing of it is.
        links.book().lists[0].units[0].status = Status::Done;
        assert!(links.wanted_on_console("10.0.0.2").is_empty());
    }

    #[test]
    fn only_a_drive_that_is_there_takes_packages_and_only_a_lists_own_folder_goes() {
        let volumes = json!([
            { "path": "/user", "allocatable_bytes": 7, "writable": true },
            { "path": "/mnt/ext1", "free_bytes": 9, "writable": true },
            { "path": "/mnt/usb0", "writable": false },
            { "path": "/mnt/usb1", "writable": true, "is_placeholder": true },
            { "path": "/mnt/ps5upload/x", "writable": true, "source_image": "/data/x.exfat" },
        ]);
        let volumes = volumes.as_array().unwrap();
        let takes: Vec<&str> = [
            "/mnt/ext1",
            "/mnt/usb0",
            "/mnt/usb1",
            "/mnt/ps5upload/x",
            "/mnt/usb7",
        ]
        .into_iter()
        .filter(|d| takes_packages(volumes, d))
        .collect();
        assert_eq!(takes, ["/mnt/ext1"]);
        assert_eq!(room_on(volumes, None), Some(7));
        assert_eq!(room_on(volumes, Some("/mnt/ext1")), Some(9));
        assert_eq!(
            room_on(volumes, Some("/mnt/usb1")),
            None,
            "no drive in that slot"
        );

        let drive = |asked: &str| drive_of(Some(asked.to_string()));
        assert_eq!(drive("/mnt/ext1/"), Ok(Some("/mnt/ext1".to_string())));
        for internal in ["", " /user ", "/data/", "/user/data"] {
            assert_eq!(drive(internal), Ok(None), "{internal}");
        }
        assert_eq!(drive_of(None), Ok(None));
        for bad in ["mnt/ext1", "/mnt/../data", "/mnt/a\\b", "/mnt/a\nb"] {
            assert!(drive(bad).is_err(), "{bad}");
        }

        let on_ext = Some("/mnt/ext1");
        assert!(own_folder("/user/data/ps5upload/pkg_library/rar_G_1", None));
        assert!(own_folder(
            "/mnt/ext1/ps5upload/pkg_library/rar_G_1",
            on_ext
        ));
        assert!(own_folder(
            "/user/data/ps5upload/pkg_library/rar_G_1",
            on_ext
        ));
        for other in [
            "/mnt/ext1/ps5upload/pkg_library/rar_G_1",
            "/user/data/ps5upload/pkg_library",
            "/user/data/ps5upload/pkg_library/",
            "/user/data/ps5upload/pkg_library/..",
            "/user/data/ps5upload/pkg_library/a/b",
            "/user/data/games/rar_G_1",
        ] {
            assert!(!own_folder(other, None), "{other}");
        }
    }

    #[test]
    fn an_error_never_quotes_a_link() {
        let url = "https://u:pw@files.example/d/abc/g.rar?sig=SECRET";
        let said = scrub(
            &format!("GET {url} led to https://cdn.example/x/SECRET2?k=1: refused, sig=SECRET"),
            url,
        );
        assert!(!said.contains("SECRET") && !said.contains("pw"), "{said}");
        assert!(
            said.contains("cdn.example") && said.contains("refused"),
            "{said}"
        );
    }
}
