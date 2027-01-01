//! Engine-side .pkg install plumbing.
//!
//! Three responsibilities:
//!   1. Parse a `.pkg` file (single or split-part set) and surface
//!      metadata for the UI — `parse_handler`.
//!   2. Host the `.pkg` bytes over HTTP with Range support so Sony's
//!      BGFT service on the PS5 can pull them — `serve_handler`.
//!   3. Drive the install: tell the payload to call BGFT, poll status,
//!      surface progress + final outcome — `install_start_handler` /
//!      `install_status_handler` / `install_cancel_handler`.
//!
//! Sessions are keyed by a random UUID v4 in the URL path so anyone
//! else on the LAN can't enumerate or hijack a different user's PKG.
//! Standard LAN-trust model for local PS5-side HTTP fetches.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path as AxumPath, Query, State},
    http::{header, HeaderMap, Method, Response, StatusCode},
    routing::{delete, get, post},
    Json, Router,
};
use ps5upload_core::pkg_install::PkgInstallStatus;
use ps5upload_pkg::{
    extract_from_ffpkg, inspect_ffpkg, metadata_from_reader, package_fingerprint_from_reader,
    parse_pkg, parse_split_pkg, PkgMetadata, SplitPkgMetadata,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// One in-flight install. The session lives from `install/start` until
/// the user dismisses the result or cancels. The HTTP-host listener
/// uses `parts` to satisfy Range requests.
/// A package being proxied from an HTTP(S) origin for an install-from-a-link
/// session (see `remote_pkg`).
///
#[derive(Debug)]
pub enum RemotePkg {
    /// An HTTP(S) link, fetched over many connections.
    Http(Arc<crate::remote_pkg::RemoteSource>),
    /// A file on a saved server (SMB, FTP, FTPS or SFTP), read in positioned pieces.
    Remote(crate::remote::range::RemoteRangeSource),
    /// A package already on the console, read back through the helper and
    /// served to the console from this engine: the second try when the
    /// console refuses its own copy (`STAGED_ROUTE_REFUSALS`). That refusal
    /// was once put down to the host; on FW 13.60 it was the installer
    /// daemon's own call (fixed in daemon 1.3.9). On every platform.
    Console(ConsoleFile),
    /// A package stored in an archive on this computer, read where it lies there.
    InArchive(crate::archive_slices::Slices),
    /// A package on another PS5 than the one that installs it (#1439).
    OtherConsole(Arc<crate::install::other_console::ConsolePkg>),
    /// Another source read with a new name over it (Name on the PS5 for a package on a saved
    /// server, #1170): the file there is not changed.
    Renamed {
        inner: Arc<RemotePkg>,
        patches: Vec<ps5upload_fpkg::pkg_name::Patch>,
    },
}

impl RemotePkg {
    pub fn read_range(&self, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
        match self {
            RemotePkg::Http(r) => r.read_range(start, end),
            RemotePkg::Remote(r) => r.read_range(start, end),
            RemotePkg::Console(c) => c.read_range(start, end),
            RemotePkg::InArchive(s) => s.read_range(start, end),
            RemotePkg::OtherConsole(c) => c.read_range(start, end),
            RemotePkg::Renamed { inner, patches } => {
                let mut bytes = inner.read_range(start, end)?;
                ps5upload_fpkg::pkg_name::overlay(&mut bytes, start, patches);
                Ok(bytes)
            }
        }
    }

    /// [`Self::read_range`] for a caller that reads one range after another (a response body, a
    /// megabyte at a time): a package that lies in an archive keeps the volume it read last open
    /// in `open`, as a package on this computer keeps its part file
    /// ([`read_split_range_keeping`]). Every other source has no file here to keep.
    pub fn read_range_keeping(
        &self,
        start: u64,
        end: u64,
        open: &mut Option<(usize, std::fs::File)>,
    ) -> std::io::Result<Vec<u8>> {
        match self {
            RemotePkg::InArchive(s) => s.read_range_keeping(start, end, open),
            RemotePkg::Renamed { inner, patches } => {
                let mut bytes = inner.read_range_keeping(start, end, open)?;
                ps5upload_fpkg::pkg_name::overlay(&mut bytes, start, patches);
                Ok(bytes)
            }
            _ => self.read_range(start, end),
        }
    }

    /// `inner` (`size` bytes), served with `name` in it. Blocking: it reads the package's
    /// container twice, to plan the change and to check it. With it, its fingerprint: the new name
    /// is in the part of the package that is sampled, so the original's would never match the copy
    /// the console installs, and the install would look unfinished (#1170).
    pub fn renamed(
        inner: Arc<RemotePkg>,
        size: u64,
        name: &str,
        all_languages: bool,
    ) -> Result<(RemotePkg, String), String> {
        let open = || {
            Ok(ps5upload_fpkg::PkgFile::from_reader(
                Box::new(RemotePkgReader {
                    inner: Arc::clone(&inner),
                    size,
                    pos: 0,
                }),
                size,
            ))
        };
        let plan = ps5upload_fpkg::pkg_name::plan_reader(&open, name, all_languages)
            .map_err(|e| e.to_string())?;
        let pkg = RemotePkg::Renamed {
            inner,
            patches: plan.patches,
        };
        let fingerprint = pkg.fingerprint(size);
        Ok((pkg, fingerprint))
    }

    /// The sampled identity of these `size` bytes as they are served; "" when they can't be read.
    fn fingerprint(&self, size: u64) -> String {
        package_fingerprint_from_reader(size, |off, len| {
            if len == 0 {
                return Some(Vec::new());
            }
            self.read_range(off, off + len - 1).ok()
        })
        .unwrap_or_default()
    }

    /// A file on a saved server.
    fn on_server(&self) -> bool {
        match self {
            RemotePkg::Remote(_) => true,
            RemotePkg::Renamed { inner, .. } => inner.on_server(),
            _ => false,
        }
    }

    /// The install was stopped: give up what is being fetched from a link, or waited for on
    /// another PS5. Without this the body in flight and the windows read ahead went on fetching
    /// after the stop, for as long as the host kept answering 429/503 (each has its own clone of
    /// the source).
    pub fn stop(&self) {
        match self {
            RemotePkg::Http(r) => r.stop(),
            RemotePkg::OtherConsole(c) => c.stop(),
            _ => {}
        }
    }

    /// The file behind a link changed under this install. Only a link can do that.
    pub fn origin_changed(&self) -> bool {
        matches!(self, RemotePkg::Http(r) if r.origin_changed())
    }

    /// Why the link stopped giving the file, when it did without changing (see
    /// [`crate::remote_pkg::RemoteSource::link_trouble`]).
    pub fn link_trouble(&self) -> Option<crate::remote_pkg::LinkTrouble> {
        match self {
            RemotePkg::Http(r) => r.link_trouble(),
            _ => None,
        }
    }

    /// Fetch ahead of the console. Only the sources with windows need it (a
    /// link, another PS5): their cache is what lets them run ahead of the
    /// console. An SMB read on a LAN share answers well inside the console's
    /// own pacing.
    pub fn prefetch_after(this: &Arc<Self>, offset: u64) {
        match &**this {
            RemotePkg::Http(r) => crate::remote_pkg::RemoteSource::prefetch_after(r, offset),
            RemotePkg::OtherConsole(c) => {
                crate::install::other_console::ConsolePkg::prefetch_after(c, offset)
            }
            _ => {}
        }
    }
}

/// A [`RemotePkg`] as a seekable reader, for the package code.
pub(crate) struct RemotePkgReader {
    inner: Arc<RemotePkg>,
    size: u64,
    pos: u64,
}

impl RemotePkgReader {
    pub(crate) fn new(inner: Arc<RemotePkg>, size: u64) -> Self {
        Self {
            inner,
            size,
            pos: 0,
        }
    }
}

impl std::io::Read for RemotePkgReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = (buf.len() as u64).min(self.size.saturating_sub(self.pos));
        if n == 0 {
            return Ok(0);
        }
        let got = self.inner.read_range(self.pos, self.pos + n - 1)?;
        let n = got.len().min(buf.len());
        buf[..n].copy_from_slice(&got[..n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl std::io::Seek for RemotePkgReader {
    fn seek(&mut self, to: std::io::SeekFrom) -> std::io::Result<u64> {
        let at = match to {
            std::io::SeekFrom::Start(n) => Some(n),
            std::io::SeekFrom::End(d) => self.size.checked_add_signed(d),
            std::io::SeekFrom::Current(d) => self.pos.checked_add_signed(d),
        };
        self.pos = at.ok_or(std::io::ErrorKind::InvalidInput)?;
        Ok(self.pos)
    }
}

/// A file on the console, read through the helper's FS_READ (at most
/// `FS_READ_MAX_BYTES`, 2 MiB, per call).
#[derive(Debug)]
pub struct ConsoleFile {
    pub mgmt: String,
    pub path: String,
    pub size: u64,
}

impl ConsoleFile {
    const CHUNK: u64 = 2 * 1024 * 1024;

    pub fn read_range(&self, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
        if end < start || end >= self.size {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("range {start}..={end} outside a {}-byte file", self.size),
            ));
        }
        let want = usize::try_from(end - start + 1).map_err(|_| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "range too large")
        })?;
        let mut out = Vec::with_capacity(want);
        let mut at = start;
        while at <= end {
            let len = (end - at + 1).min(Self::CHUNK);
            let chunk =
                ps5upload_core::fs_ops::fs_read(&self.mgmt, &self.path, at, len).map_err(|e| {
                    std::io::Error::other(format!("read {} on the console: {e:#}", self.path))
                })?;
            if chunk.is_empty() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    format!("{} ended at {at}", self.path),
                ));
            }
            at += chunk.len() as u64;
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }
}

/// `ps5://<host>/<absolute console path>` → (host, path).
pub(crate) fn console_path_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("ps5://")?;
    let (host, path) = rest.split_once('/')?;
    (!host.is_empty() && !path.is_empty()).then(|| (host.to_string(), format!("/{path}")))
}

/// How often the pkg-host serve-rate line may be emitted, in seconds.
const SERVE_RATE_LOG_SECS: u64 = 15;

#[derive(Debug, Clone)]
pub struct InstallSession {
    pub id: String,
    pub parts: Vec<PathBuf>,
    pub part_sizes: Vec<u64>,
    pub total_size: u64,
    pub content_id: String,
    pub title: String,
    pub package_type: String,
    /// Sampled BLAKE3 identity of the exact source artifact. Unlike ContentID
    /// and APP_VER this distinguishes same-version alternatives (backport vs.
    /// optional fix) and lets status verify the package that actually landed.
    pub package_fingerprint: String,
    /// PS5 mgmt-port address for status polling.
    pub ps5_mgmt_addr: String,
    /// BGFT task_id assigned by the payload after install/start.
    pub task_id: Option<i32>,
    /// Latest BGFT err_code surfaced to the client.
    pub err_code: u32,
    /// Latest detail string from payload / engine.
    pub detail: String,
    /// Whether the user has requested cancel (host-side; we stop
    /// serving HTTP when this is set).
    pub cancelled: bool,
    pub created_at_unix: u64,
    /// PS5-side absolute path of the Tier-1 staging file. Set on
    /// install_start by clients older than serve-only sessions; the
    /// status handler best-effort fs_delete's it when the install
    /// terminates (phase = Done | Error). Then `take()`'s the field
    /// to None to prevent double-delete on subsequent polls.
    pub staging_path: Option<String>,
    /// Cached terminal status. Once an install reaches Done/Error the
    /// payload may reap the BGFT task_id, so re-polling it would 502 and
    /// flip a finished install to a spurious error on the client's next
    /// poll. We snapshot the terminal status here and replay it for any
    /// later poll instead of hitting the (now-gone) task.
    pub terminal_status: Option<PkgInstallStatus>,
    /// Resolved launchability once verification concludes: `Some(true)` =
    /// the title_id appeared in app.db (definitively launchable),
    /// `Some(false)` = it never appeared within the verification window,
    /// `None` = verification wasn't applicable (sqlite unavailable on this
    /// FW, or no real title_id) — the legacy optimistic behavior. Cached
    /// alongside `terminal_status` so replayed polls stay consistent.
    pub launchable: Option<bool>,
    /// True for a Stream/serve-only session: the engine only hosts the pkg
    /// over HTTP and the DPI daemon performs the install, so this session
    /// legitimately never gets a BGFT task_id.
    pub serve_only: bool,
    /// Max bytes the install has consumed so far (monotonic) — `max(free-space
    /// drop, title-dir size)`. Drives the live progress % and the stall clock.
    pub progress_consumed_bytes: u64,
    /// Unix time `progress_consumed_bytes` last increased. Resets the stall
    /// clock on every observed bit of progress, so a slow-but-advancing install
    /// never trips the adaptive stall deadline. `None` until the first poll.
    pub last_progress_unix: Option<u64>,
    /// Cached "the install stalled (no disk progress)" verdict, so replayed
    /// terminal polls keep reporting the stall (and the UI keeps the pkg).
    pub stalled: bool,
    /// Sony accepted a synthetic-DONE install, but neither registration nor
    /// byte-settle proved completion. Terminal for UI purposes, but never
    /// eligible for staging deletion or a green "installed" result.
    pub accepted_unverified: bool,
    /// Number of pkg-host responses served for this session. Stream-install
    /// diagnostics use zero to distinguish a Sony HTTP/proxy preflight reject
    /// from a failure after package transfer began.
    pub requests_served: u64,
    /// Unix time the last `pkg-host serve rate` line was emitted. The rate
    /// log is paced by TIME, not by a request count: a link install using
    /// 32 MiB windows serves only ~100 requests for a whole 3 GiB, so the
    /// previous "every 512 requests" trigger never fired once on exactly the
    /// slow installs it existed to explain.
    pub last_rate_log_unix: u64,
    /// Where a read from the package's link (Install from a link, streamed through this engine)
    /// failed: its server stopped answering or refused that part. The PS5 only sees a response
    /// cut short and stops with its own code, so the install's hint says this instead (#1154).
    pub source_failed_at: Option<u64>,
    /// Total response-body bytes served across Range requests. This may exceed
    /// package size when Sony retries a range; it is diagnostic, not progress.
    pub bytes_served: u64,
    /// Highest byte the console has fetched, as a monotonic `end + 1` over
    /// every Range response. `bytes_served` is a raw sum and is NOT a progress
    /// ratio — Sony re-fetches ranges, and a measured 1.35 GB package pulled
    /// 1.53 GB, i.e. the raw sum passes 100% well before the transfer ends.
    pub transfer_bytes: u64,
    /// Which granules of the package the console has received. `transfer_bytes`
    /// is its derived `bytes()`; see `TransferCoverage` for why neither a raw
    /// sum nor a furthest-offset can stand in for it.
    pub transfer: TransferCoverage,
    /// Unix time of the last sign of life for this session — a pkg-host range
    /// served, or a status poll. Session expiry is measured from THIS, not from
    /// creation: a 200-300 GB install on a modest link runs for many hours, and
    /// ageing it out by creation time reaped the session while the console was
    /// still fetching. The console's next range then got `404 no such install
    /// session`, which is what users saw as the transfer "losing connection".
    pub last_activity_unix: u64,
    /// Set for an install-from-a-link session: the package lives on an HTTP
    /// origin and `parts` is empty, so range reads are proxied through this
    /// instead of the local filesystem. `None` for every local/staged install.
    pub remote: Option<Arc<RemotePkg>>,
    /// Hosted for a console that fetches the package itself ("Copy install link"), not for an
    /// install this engine runs. Listed and stopped through `/api/pkg/links`.
    pub shared_link: bool,
    /// A shared link any device on the network may fetch, not only `ps5_mgmt_addr` (a remote
    /// installer on another console). The random session id in the URL is what guards it.
    pub shared_any: bool,
}

#[derive(Default)]
pub struct PkgInstallState {
    /// Active install sessions keyed by UUIDv4. Every route that
    /// touches this map locks via `.lock().unwrap_or_else(|e|
    /// e.into_inner())` rather than a bare `.unwrap()`: a panic in
    /// any handler that holds this lock would otherwise poison the
    /// mutex and wedge every subsequent install request for the
    /// engine's lifetime. The `into_inner()` recovery is safe here
    /// because the map's invariant is per-entry self-contained — a
    /// partially-mutated session row is no worse than a stale row,
    /// and the next status poll / GC pass cleans it up.
    pub sessions: Mutex<HashMap<String, InstallSession>>,
    /// When the sessions were last saved because bytes went out (see `note_bytes_sent`).
    pub sessions_saved_unix: std::sync::atomic::AtomicU64,
    /// Unified-install (spec 2) job store: one install per console, statuses
    /// polled via `/api/pkg/install/status`.
    pub jobs: crate::install::JobStore,
    /// Install calls a job stopped waiting for while the console's daemon was still in them
    /// (see `install::reach`): the console's next install waits for them to end.
    pub abandoned: crate::install::reach::AbandonedCalls,
    /// Each session's last range responses and how they ended (#1060), for the install log.
    pub serve_log: crate::install::serve_log::ServeLogs,
    /// Payloads that wait for a console's installs (payload_wait.rs).
    pub payload_waits: crate::payload_wait::PayloadWaits,
}

pub type PkgInstallStateHandle = Arc<PkgInstallState>;

impl PkgInstallState {
    /// The state a starting engine opens with: any install sessions the previous engine
    /// process was serving, so a restart mid-install keeps answering the console.
    pub fn restored() -> Self {
        let sessions = persist::load();
        if !sessions.is_empty() {
            crate::log_at!(
                Info,
                "install",
                "pkg-host: resumed {} install session(s) from before the engine restarted",
                sessions.len()
            );
        }
        Self {
            sessions: Mutex::new(sessions),
            sessions_saved_unix: std::sync::atomic::AtomicU64::new(0),
            jobs: crate::install::JobStore::new(),
            abandoned: Default::default(),
            serve_log: Default::default(),
            payload_waits: Default::default(),
        }
    }
}

/// Install sessions that outlive the engine process.
///
/// The console fetches a package from a URL naming its session, for hours on a large title, and
/// retries a range a few times before failing the install (`0x80b22404`). An engine that
/// restarts meanwhile (an app update, a crash, `tauri dev` rebuilding the desktop app) used to
/// come back with an empty session map and answer 404, killing a 119 GB install at 13%. Each
/// session serving local files is therefore written to disk, and a starting engine takes back
/// those whose files are still exactly as they were. Link sessions are not kept: they hold a
/// live connection to their origin.
mod persist {
    use super::*;

    #[derive(Serialize, Deserialize)]
    struct Saved {
        id: String,
        parts: Vec<PathBuf>,
        part_sizes: Vec<u64>,
        /// Each part's modified time when saved (empty: saved by an older version). A part
        /// replaced by another file of the same size must not be served under the old session.
        #[serde(default)]
        part_mtimes: Vec<u64>,
        total_size: u64,
        content_id: String,
        title: String,
        package_type: String,
        package_fingerprint: String,
        ps5_mgmt_addr: String,
        serve_only: bool,
        staging_path: Option<String>,
        created_at_unix: u64,
        last_activity_unix: u64,
        #[serde(default)]
        shared_link: bool,
    }

    /// `PS5UPLOAD_STATE_DIR`, else `~/.ps5upload/state`. Tests use only an explicit directory.
    fn path() -> Option<PathBuf> {
        let dir = match std::env::var("PS5UPLOAD_STATE_DIR") {
            Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
            _ if cfg!(test) => return None,
            _ => {
                // The engine's data folder (PS5UPLOAD_DATA_DIR, else ~/.ps5upload; #379).
                ps5upload_core::state_dir::state_dir()?.join("state")
            }
        };
        std::fs::create_dir_all(&dir).ok()?;
        Some(dir.join("pkg-host-sessions.json"))
    }

    /// Write every session still serving local files. Best effort: a failure only loses the
    /// ability to resume after a restart.
    pub(super) fn save(sessions: &HashMap<String, InstallSession>) {
        if let Some(path) = path() {
            save_to(&path, sessions);
        }
    }

    pub(super) fn save_to(path: &std::path::Path, sessions: &HashMap<String, InstallSession>) {
        let saved: Vec<Saved> = sessions
            .values()
            .filter(|s| {
                // A shared link does not outlive the engine: nothing stays published after the
                // app quits.
                !s.shared_link
                    && s.remote.is_none()
                    && !s.parts.is_empty()
                    && !s.cancelled
                    && s.terminal_status.is_none()
            })
            .map(|s| Saved {
                id: s.id.clone(),
                parts: s.parts.clone(),
                part_sizes: s.part_sizes.clone(),
                part_mtimes: first_mtimes(&s.id, &s.parts),
                total_size: s.total_size,
                content_id: s.content_id.clone(),
                title: s.title.clone(),
                package_type: s.package_type.clone(),
                package_fingerprint: s.package_fingerprint.clone(),
                ps5_mgmt_addr: s.ps5_mgmt_addr.clone(),
                serve_only: s.serve_only,
                staging_path: s.staging_path.clone(),
                created_at_unix: s.created_at_unix,
                last_activity_unix: s.last_activity_unix,
                shared_link: s.shared_link,
            })
            .collect();
        let Ok(json) = serde_json::to_vec(&saved) else {
            return;
        };
        let tmp = path.with_extension("json.tmp");
        if let Err(e) = std::fs::write(&tmp, json).and_then(|()| std::fs::rename(&tmp, path)) {
            crate::log_at!(
                Warn,
                "install",
                "pkg-host: could not save install sessions: {e}"
            );
        }
    }

    /// The saved sessions still worth serving: not past the session age limit, every part
    /// still present at its recorded size.
    /// Each part's modified time as it was when this session was FIRST saved (kept for the
    /// engine's life): read again at every save, a part replaced meanwhile would simply record
    /// its new time and pass the check it is there for.
    fn first_mtimes(id: &str, parts: &[PathBuf]) -> Vec<u64> {
        static FIRST: Mutex<Option<HashMap<String, Vec<u64>>>> = Mutex::new(None);
        let mut g = FIRST.lock().unwrap_or_else(|e| e.into_inner());
        let m = g.get_or_insert_with(HashMap::new);
        if m.len() > 4096 {
            m.clear();
        }
        match m.get(id) {
            Some(t) if t.len() == parts.len() => t.clone(),
            _ => {
                let t: Vec<u64> = parts.iter().map(|p| mtime_unix(p)).collect();
                m.insert(id.to_string(), t.clone());
                t
            }
        }
    }

    /// A file's modified time in seconds (0: unknown, which is never held against it).
    fn mtime_unix(p: &std::path::Path) -> u64 {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_secs())
    }

    pub(super) fn load() -> HashMap<String, InstallSession> {
        path().map(|p| load_from(&p)).unwrap_or_default()
    }

    pub(super) fn load_from(path: &std::path::Path) -> HashMap<String, InstallSession> {
        let Ok(bytes) = std::fs::read(path) else {
            return HashMap::new();
        };
        let saved: Vec<Saved> = serde_json::from_slice(&bytes).unwrap_or_default();
        let now = now_unix();
        let max_age = pkg_session_max_age_sec();
        saved
            .into_iter()
            .filter(|s| now.saturating_sub(s.last_activity_unix) < max_age)
            .filter(|s| {
                s.parts.len() == s.part_sizes.len()
                    && s.parts.iter().zip(&s.part_sizes).all(|(p, &size)| {
                        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() == size)
                    })
                    && (s.part_mtimes.len() != s.parts.len()
                        || s.parts
                            .iter()
                            .zip(&s.part_mtimes)
                            .all(|(p, &t)| t == 0 || mtime_unix(p) == t))
            })
            .map(|s| {
                let session = InstallSession {
                    id: s.id.clone(),
                    parts: s.parts,
                    part_sizes: s.part_sizes,
                    total_size: s.total_size,
                    content_id: s.content_id,
                    title: s.title,
                    package_type: s.package_type,
                    package_fingerprint: s.package_fingerprint,
                    ps5_mgmt_addr: s.ps5_mgmt_addr,
                    task_id: None,
                    err_code: 0,
                    detail: String::new(),
                    cancelled: false,
                    created_at_unix: s.created_at_unix,
                    // As saved: a restored session is not a console pulling it right now, so it
                    // must not hold a retry back as a rival.
                    last_activity_unix: s.last_activity_unix,
                    staging_path: s.staging_path,
                    terminal_status: None,
                    launchable: None,
                    serve_only: s.serve_only,
                    progress_consumed_bytes: 0,
                    last_progress_unix: None,
                    stalled: false,
                    accepted_unverified: false,
                    requests_served: 0,
                    last_rate_log_unix: 0,
                    bytes_served: 0,
                    source_failed_at: None,
                    transfer_bytes: 0,
                    transfer: TransferCoverage::new(s.total_size),
                    remote: None,
                    shared_link: s.shared_link,
                    shared_any: false,
                };
                (s.id, session)
            })
            .collect()
    }
}

/// Where uploaded packages land before a stream install serves them. Beside the
/// engine's other scratch state; each upload gets a UUID subdir so concurrent
/// uploads and the same filename don't collide.
fn pkg_upload_dir() -> std::path::PathBuf {
    crate::remote::store::staging_root().join("ps5upload-pkg-upload")
}

/// Where an older version staged uploads, swept like the rest so nothing stays behind in it.
fn legacy_pkg_upload_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("ps5upload-pkg-upload")
}

/// Browser uploads are temporary engine-side staging, not a package library.
/// A normal client deletes them after Stream/fallback completes; this sweep
/// catches browser crashes and engine restarts without racing any realistic
/// active upload or install.
const PKG_UPLOAD_STALE_AGE: std::time::Duration = std::time::Duration::from_secs(7 * 24 * 60 * 60);

fn cleanup_stale_pkg_uploads() {
    cleanup_stale_uploads_in(&pkg_upload_dir());
    cleanup_stale_uploads_in(&legacy_pkg_upload_dir());
}

fn cleanup_stale_uploads_in(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= PKG_UPLOAD_STALE_AGE);
        if stale {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Sweeps staged browser uploads when the engine starts and every hour after: an upload that was
/// the last one for a while must not leave its copy for as long as the engine runs. Install
/// sessions no console reads from any more are pruned every ten minutes (`gc_old_sessions`).
pub(crate) fn spawn_stale_upload_sweep(state: PkgInstallStateHandle) {
    tokio::spawn(async move {
        let mut tick = 0u64;
        loop {
            let state = state.clone();
            let uploads_too = tick.is_multiple_of(6);
            tick = tick.wrapping_add(1);
            let _ = tokio::task::spawn_blocking(move || {
                if uploads_too {
                    cleanup_stale_pkg_uploads();
                }
                let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
                if gc_old_sessions(&mut sessions, now_unix(), pkg_session_max_age_sec()) > 0 {
                    persist::save(&sessions);
                }
            })
            .await;
            tokio::time::sleep(std::time::Duration::from_secs(10 * 60)).await;
        }
    });
}

fn pkg_upload_path(id: &str) -> Option<std::path::PathBuf> {
    Uuid::parse_str(id)
        .ok()
        .map(|id| pkg_upload_dir().join(id.to_string()))
}

/// Basename only, with traversal and separators stripped — the client controls
/// this string, and it becomes a path segment. Also gone: what makes a name something else on
/// Windows. `C:x.pkg` joined to the upload's folder is a path on drive C, `x.pkg:s` a stream of
/// `x.pkg`, and `* ? " < > |` are not name characters there; a device name (`CON.pkg`) gets a
/// `_` in front.
fn sanitize_pkg_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let cleaned: String = base
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']);
    if trimmed.is_empty() {
        "package.pkg".to_string()
    } else if ps5upload_core::transfer::host_unsafe_component(trimmed).is_some() {
        format!("_{trimmed}")
    } else {
        trimmed.to_string()
    }
}

fn is_install_package_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".pkg") || lower.ends_with(".fpkg")
}

/// POST /api/pkg/upload — receive a .pkg from the browser and stage it on the
/// engine's own filesystem, returning the path.
///
/// This is the one piece the self-hosted web UI / Docker engine was missing for
/// stream install. The desktop client hands `install/start` a path to a file on
/// the same machine as the engine; a browser has no such path. It uploads the
/// bytes here, gets back an engine-side path, and drives the identical
/// serve_only + DPI flow the desktop uses — no console-side staging.
///
/// Streamed to disk field-by-field, never buffered whole: packages run to tens
/// of gigabytes.
/// Removes a directory (or a single file) when dropped, unless it has been taken (set to `None`).
struct RemoveOnDrop(Option<PathBuf>);

fn remove_dir_or_file(path: &std::path::Path) {
    if std::fs::remove_dir_all(path).is_err() {
        let _ = std::fs::remove_file(path);
    }
}

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            // Tens of GB on a slow disk: not on an async worker, which serves every console.
            match tokio::runtime::Handle::try_current() {
                Ok(rt) => {
                    rt.spawn_blocking(move || remove_dir_or_file(&dir));
                }
                Err(_) => remove_dir_or_file(&dir),
            }
        }
    }
}

async fn pkg_upload_handler(headers: HeaderMap, form: axum::extract::Multipart) -> Response<Body> {
    stage_browser_upload(headers, form, true, FileUploadQuery::default()).await
}

/// Where in a staged upload a file goes: how a browser sends a whole folder, one file per
/// request, with each file's place in the folder kept (#730).
#[derive(Debug, Default, Deserialize)]
struct FileUploadQuery {
    /// Add this file to an earlier upload (its `upload_id`) instead of starting a new one.
    #[serde(default)]
    upload_id: Option<String>,
    /// The file's path inside the folder being sent, with `/` between names
    /// (`Game/sce_sys/param.json`). The answer's `root` is then the folder's own path.
    #[serde(default)]
    relpath: Option<String>,
    /// Bytes of everything the browser is about to send, on its first file: refused at once when
    /// that does not fit, not after hours of copying (#1423).
    #[serde(default)]
    total_bytes: Option<u64>,
}

async fn file_upload_handler(
    Query(q): Query<FileUploadQuery>,
    headers: HeaderMap,
    form: axum::extract::Multipart,
) -> Response<Body> {
    stage_browser_upload(headers, form, false, q).await
}

/// A path inside an upload, from the browser's `relpath`: its names in order, each one safe to
/// be a path segment. `None` for one that climbs out (`..`) or names nothing.
fn sanitize_relpath(rel: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    for seg in rel.split(['/', '\\']) {
        if seg.is_empty() || seg == "." {
            continue;
        }
        let cleaned: String = seg.chars().filter(|c| !c.is_control()).collect();
        // `..`, a name of only dots or a Windows drive (`C:`) would not stay inside the upload.
        if cleaned.is_empty() || cleaned.chars().all(|c| c == '.') || cleaned.contains(':') {
            return None;
        }
        out.push(cleaned);
    }
    (!out.is_empty()).then_some(out)
}

fn bad_upload(msg: &str) -> Response<Body> {
    json_response(StatusCode::BAD_REQUEST, serde_json::json!({ "error": msg }))
}

/// Removes what a failed upload left: its whole directory when this request started it, only
/// the file when it was added to an earlier upload (the browser removes that one as a whole).
async fn scrub_upload(path: &std::path::Path, whole_dir: bool) {
    if whole_dir {
        let _ = tokio::fs::remove_dir_all(path).await;
    } else {
        let _ = tokio::fs::remove_file(path).await;
    }
}

async fn stage_browser_upload(
    headers: HeaderMap,
    mut form: axum::extract::Multipart,
    packages_only: bool,
    q: FileUploadQuery,
) -> Response<Body> {
    use tokio::io::AsyncWriteExt;

    let rel = match q
        .relpath
        .as_deref()
        .map(str::trim)
        .filter(|r| !r.is_empty())
    {
        Some(r) => match sanitize_relpath(r) {
            Some(segs) => Some(segs),
            None => return bad_upload("invalid relpath"),
        },
        None => None,
    };
    // Removes week-old uploads, tens of GB each on a slow disk: not on an async worker.
    tokio::task::spawn_blocking(cleanup_stale_pkg_uploads);
    let (id, dir, fresh) = match q.upload_id.as_deref().filter(|s| !s.is_empty()) {
        Some(existing) => {
            let Some(dir) = pkg_upload_path(existing) else {
                return bad_upload("invalid upload id");
            };
            if !tokio::fs::metadata(&dir).await.is_ok_and(|m| m.is_dir()) {
                return json_response(
                    StatusCode::NOT_FOUND,
                    serde_json::json!({ "error": "no such upload" }),
                );
            }
            (existing.to_string(), dir, false)
        }
        None => {
            let id = Uuid::new_v4();
            (id.to_string(), pkg_upload_dir().join(id.to_string()), true)
        }
    };
    if let Err(e) = tokio::fs::create_dir_all(&dir).await {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            serde_json::json!({ "error": format!("could not create upload dir: {e}") }),
        );
    }
    // The size is known before the first byte: say so now rather than half-way through. The
    // multipart wrapping makes this a little more than the file, which is no harm.
    let announced = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    if let Some(want) = announced.max(q.total_bytes) {
        let room = dir.clone();
        let free = tokio::task::spawn_blocking(move || ps5upload_fpkg::build::free_bytes(&room))
            .await
            .ok()
            .flatten();
        if let Some(refusal) = free.and_then(|f| crate::remote::fetch::no_room(f, want)) {
            if fresh {
                let _ = tokio::fs::remove_dir_all(&dir).await;
            }
            return refusal;
        }
    }
    // A browser that goes away mid-upload drops this handler at an await, past every cleanup
    // below: the partial package (tens of GB) would sit in the temp dir for a week. An upload
    // that is added to keeps its directory; only its half-written file goes (below).
    let mut partial = RemoveOnDrop(fresh.then(|| dir.clone()));

    loop {
        let field = match form.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => {
                if fresh {
                    let _ = tokio::fs::remove_dir_all(&dir).await;
                }
                return json_response(
                    StatusCode::BAD_REQUEST,
                    serde_json::json!({ "error": format!("malformed upload: {e}") }),
                );
            }
        };
        let filename = sanitize_pkg_filename(field.file_name().unwrap_or("package.pkg"));
        // The parser validates CNT/FIH magic; the suffix is only a picker hint.
        if packages_only && !is_install_package_filename(&filename) {
            continue;
        }
        // A folder's file goes to its place in the folder; any other keeps the part's name.
        let (dest, filename, root) = match &rel {
            Some(segs) => {
                let dest = segs.iter().fold(dir.clone(), |p, seg| p.join(seg));
                let name = segs.last().cloned().unwrap_or(filename);
                (dest, name, Some(dir.join(&segs[0])))
            }
            None => (dir.join(&filename), filename, None),
        };
        // What a failure removes: the whole upload when this request started it, else the file.
        let scrub = if fresh { dir.clone() } else { dest.clone() };
        if !fresh {
            partial.0 = Some(dest.clone());
        }
        if let Some(parent) = dest.parent() {
            if let Err(e) = tokio::fs::create_dir_all(parent).await {
                scrub_upload(&scrub, fresh).await;
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({ "error": format!("could not create {}: {e}", parent.display()) }),
                );
            }
        }
        let mut file = match tokio::fs::File::create(&dest).await {
            Ok(f) => f,
            Err(e) => {
                scrub_upload(&scrub, fresh).await;
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({ "error": format!("could not open {}: {e}", dest.display()) }),
                );
            }
        };
        let mut field = field;
        let mut written: u64 = 0;
        loop {
            match field.chunk().await {
                Ok(Some(bytes)) => {
                    if let Err(e) = file.write_all(&bytes).await {
                        drop(file);
                        scrub_upload(&scrub, fresh).await;
                        return json_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            serde_json::json!({ "error": format!("write failed: {e}") }),
                        );
                    }
                    written += bytes.len() as u64;
                }
                Ok(None) => break,
                Err(e) => {
                    drop(file);
                    scrub_upload(&scrub, fresh).await;
                    return json_response(
                        StatusCode::BAD_REQUEST,
                        serde_json::json!({ "error": format!("upload stream error: {e}") }),
                    );
                }
            }
        }
        if let Err(e) = file.flush().await {
            drop(file);
            scrub_upload(&scrub, fresh).await;
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                serde_json::json!({ "error": format!("flush failed: {e}") }),
            );
        }
        partial.0 = None;
        let mut reply = serde_json::json!({
            "upload_id": id,
            "path": dest.to_string_lossy(),
            "size": written,
            "filename": filename,
        });
        if let Some(root) = root {
            reply["root"] = serde_json::json!(root.to_string_lossy());
        }
        return json_response(StatusCode::OK, reply);
    }

    // No .pkg field arrived — clean up the empty dir (when this request made it).
    if fresh {
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
    json_response(
        StatusCode::BAD_REQUEST,
        serde_json::json!({ "error": if packages_only { "no .pkg or .fpkg file in the upload" } else { "no file in the upload" } }),
    )
}

#[derive(Debug, Serialize)]
struct PkgUploadDeleteResponse {
    upload_id: String,
    removed: bool,
}

/// DELETE /api/pkg/upload/:id — discard browser-side temporary staging.
/// The UUID-only lookup makes it impossible for this endpoint to remove an
/// arbitrary host path even if a caller supplies separators or `..`.
async fn pkg_upload_delete_handler(AxumPath(id): AxumPath<String>) -> Response<Body> {
    let Some(path) = pkg_upload_path(&id) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            serde_json::json!({ "error": "invalid upload id" }),
        );
    };
    let removed = match tokio::fs::remove_dir_all(&path).await {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                serde_json::json!({ "error": format!("could not remove upload: {e}") }),
            )
        }
    };
    json_response(
        StatusCode::OK,
        serde_json::json!(PkgUploadDeleteResponse {
            upload_id: id,
            removed,
        }),
    )
}

fn json_response(code: StatusCode, body: serde_json::Value) -> Response<Body> {
    Response::builder()
        .status(code)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// Release a serve-only pkg-host session its install no longer needs: mark it
/// cancelled, so the duplicate-session guard lets the same package install
/// again and the session is not persisted across a restart. Only call once the
/// console has finished pulling (or stalled) — a cancelled session answers 410,
/// which makes PlayGo discard a partial download. Returns whether it existed.
pub(crate) fn release_serve_session(
    sessions: &Mutex<HashMap<String, InstallSession>>,
    sid: &str,
) -> bool {
    let mut map = sessions.lock().unwrap_or_else(|e| e.into_inner());
    let found = mark_released(&mut map, sid);
    // Persist now. Sessions used to be written only when a NEW one was
    // created, so a released session stayed "live" on disk and came back on
    // the next engine restart — blocking a re-install of that package.
    if found {
        persist::save(&map);
    }
    found
}

/// Pure half of `release_serve_session`: mark the session cancelled.
fn mark_released(map: &mut HashMap<String, InstallSession>, sid: &str) -> bool {
    match map.get_mut(sid) {
        Some(s) => {
            s.cancelled = true;
            // A released session answers every fetch with 410, so nothing reads the origin
            // again: drop it now, or its window cache, SMB handle and FTP sessions would
            // stay open until the 2 h idle prune. And stop a link's fetching: the windows read
            // ahead and a body still streaming hold their own clones of the source, and went
            // on downloading (retrying a 429/503 host for hours) after a Stop during the
            // handover or a refusal. Every release is an end: a refusal, a Stop, or 60 s with
            // nothing asked.
            if let Some(remote) = s.remote.take() {
                remote.stop();
            }
            true
        }
        None => false,
    }
}

/// `POST /api/pkg/payload-restore` — (re)send the bundled MAIN ps5upload
/// payload to the console's loader (:9021). The desktop app does this itself
/// (it holds the ELF and can open the socket); the self-hosted web UI cannot,
/// so it asks the engine — which is what `ensurePayloadCurrent` /
/// `restoreMainPayload` call in the browser build to redeploy a stale or dead
/// helper. Install-time restore is handled inside the unified install state
/// machine; this route is for the general payload-freshness path only.
///
/// Never an HTTP error on a failed send: the browser caller runs it
/// best-effort and a failed restore is information to log, not a reason to
/// surface a red error over whatever prompted the refresh.
#[derive(serde::Deserialize)]
struct PayloadRestoreRequest {
    #[serde(alias = "console", alias = "addr", alias = "host")]
    ps5_addr: String,
    /// Replace the helper even though friends are playing through Play Together
    /// (together_guard.rs).
    #[serde(default, deserialize_with = "crate::together_guard::de_confirm")]
    confirm_friends: bool,
    /// The helper gate's options (mode, force, replace, app_version): see helper_send.
    #[serde(flatten)]
    opts: crate::helper_send::SendOpts,
}

/// A refusal of the helper gate, as this route answers everything: 200 with `ok: false`, the
/// refusal's text as `error`, and its code as `refused` (with `forceable`, `retry_after_ms`).
fn restore_refused(r: &crate::helper_send::Refusal) -> serde_json::Value {
    let mut v = r.fields();
    v["error"] = r.message.clone().into();
    v["bytes"] = 0.into();
    v
}

/// Send the helper this engine carries to the console's loader.
///
/// A failed or refused send is 200 with `ok: false`. The one HTTP error besides a bad request:
/// with friends playing through Play Together (the helper runs their controllers), 409
/// `friends_playing` unless confirmed (together_guard.rs).
async fn payload_restore_handler(
    State(state): State<PkgInstallStateHandle>,
    headers: axum::http::HeaderMap,
    axum::extract::Query(confirm): axum::extract::Query<crate::together_guard::ConfirmQuery>,
    Json(req): Json<PayloadRestoreRequest>,
) -> Response<Body> {
    let ps5_ip = strip_host_port(req.ps5_addr.trim()).trim().to_string();
    if ps5_ip.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            serde_json::json!({"ok": false, "error": "ps5_addr is required"}),
        );
    }
    if let Some(r) = crate::together_guard::check(
        Some(&ps5_ip),
        &headers,
        req.confirm_friends || confirm.yes(),
    ) {
        return r;
    }
    let opts = req.opts;
    // The gate every helper send goes through (helper_send): no send into an install or over a
    // running job, the cooldown and the unattended limits, a refused :9021 tried again for a few
    // seconds, and Payload Manager when the loader does not answer at all.
    let res = tokio::task::spawn_blocking(move || {
        crate::helper_send::send_bundled_helper(&state, &ps5_ip, &opts).map(|s| s.bytes)
    })
    .await;
    match res {
        Ok(Ok(bytes)) => {
            crate::log_at!(Info, "install", "payload-restore: sent {bytes} bytes");
            json_response(
                StatusCode::OK,
                serde_json::json!({"ok": true, "bytes": bytes}),
            )
        }
        Ok(Err(crate::helper_send::GateError::Refused(r))) => {
            crate::log_at!(Info, "install", "payload-restore: refused: {}", r.code);
            json_response(StatusCode::OK, restore_refused(&r))
        }
        Ok(Err(crate::helper_send::GateError::Failed(e))) => {
            crate::log_at!(Warn, "install", "payload-restore: {e}");
            json_response(
                StatusCode::OK,
                serde_json::json!({"ok": false, "bytes": 0, "error": e}),
            )
        }
        Err(e) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            serde_json::json!({"ok": false, "error": format!("payload-restore task failed: {e}")}),
        ),
    }
}

/// The bytes `payload-restore` sends: the helper image from `load`, passed through
/// `stamp` (in production `ava1_api::stamped_helper`, like the desktop app's sends) so
/// the console trusts this engine's AVA1 identity without pairing (SPEC.md §5.1).
#[cfg(test)]
fn payload_restore_bytes(
    load: impl FnOnce() -> Result<std::borrow::Cow<'static, [u8]>, String>,
    stamp: impl FnOnce(&[u8]) -> Vec<u8>,
) -> Result<Vec<u8>, String> {
    let image = load()?;
    Ok(stamp(&image))
}

#[cfg(test)]
pub fn router(state: PkgInstallStateHandle) -> Router {
    api_router(state.clone()).merge(host_router(state))
}

/// Browser APIs follow the configured URL prefix; console download URLs do not.
pub fn api_router(state: PkgInstallStateHandle) -> Router {
    Router::new()
        // Packages routinely exceed the app-wide 64 MiB JSON/form limit.
        // Multipart is consumed incrementally above, so disabling buffering's
        // size guard for this one route does not put the package in RAM.
        .route(
            "/api/pkg/upload",
            post(pkg_upload_handler).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/pkg/upload/{id}", delete(pkg_upload_delete_handler))
        .route(
            "/api/files/upload",
            post(file_upload_handler).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/files/upload/{id}", delete(pkg_upload_delete_handler))
        .route("/api/pkg/parse-split", post(parse_split_handler))
        // The name a fake package gives its game, read and changed in the package (#937).
        .route(
            "/api/pkg/name",
            get(crate::pkg_name_api::get_handler).post(crate::pkg_name_api::set_handler),
        )
        // Read-only UFS2 image inspector for .ffpkg / .ufs files.
        // Lets the renderer surface "what's in this image?" before
        // a multi-GB upload. See ps5upload_pkg::ufs2 for the parser.
        .route("/api/ffpkg/inspect", post(inspect_handler))
        // Extract a file or subtree from a local .ffpkg to a local
        // dir. Useful for grabbing a single asset without uploading
        // the whole image to the PS5 first.
        .route("/api/ffpkg/extract", post(extract_handler))
        .route("/api/pkg/remote/probe", post(remote_probe_handler))
        .route("/api/pkg/console-probe", post(console_probe_handler))
        // Unified install (spec 2): one endpoint owns resolve → deliver →
        // install (through the :9115 daemon) → verify → record. Replaces the
        // old install/start + dpi-* surface. Status is per-job; history is a
        // per-console log.
        .route("/api/pkg/install", post(crate::install::install_handler))
        .route(
            "/api/pkg/install/status",
            get(crate::install::install_status_handler),
        )
        .route(
            "/api/pkg/install/history",
            get(crate::install::install_history_handler),
        )
        .route(
            "/api/pkg/install/stop",
            post(crate::install::install_stop_handler),
        )
        .route("/api/pkg/install/sessions", get(install_sessions_handler))
        // Restore to home screen (#961): the package already on the console installed again.
        .route(
            "/api/ps5/app/restore",
            post(crate::title_restore_api::start_handler),
        )
        .route(
            "/api/ps5/app/restore/check",
            get(crate::title_restore_api::check_handler),
        )
        .route(
            "/api/ps5/app/restore/candidates",
            get(crate::title_restore_api::candidates_handler),
        )
        .route(
            "/api/ps5/app/restore/status",
            get(crate::title_restore_api::status_handler),
        )
        .route(
            "/api/ps5/app/restore/finish",
            post(crate::title_restore_api::finish_handler),
        )
        // "Something wrong?" on the game page: why a game does not show or start, read-only.
        .route(
            "/api/ps5/app/doctor",
            get(crate::game_doctor::doctor_handler),
        )
        .route(
            "/api/pkg/links",
            get(links_list_handler).post(link_create_handler),
        )
        .route("/api/pkg/links/stop", post(link_stop_handler))
        .route("/api/pkg/links/open", post(link_open_handler))
        // Windows: fixes for "the console cannot reach this computer" (F2.1). Neither is silent:
        // one only opens Settings, the other refuses a request the UI has not confirmed.
        .route("/api/host-net/open-settings", post(host_net_open_settings))
        .route(
            "/api/host-net/allow-firewall",
            post(host_net_allow_firewall),
        )
        .route("/api/pkg/installed", get(installed_pkg_inventory_handler))
        // "Do you already have this?" answered by the same artifact matching the
        // install tracker uses, so the UI and the completion check can't
        // disagree. Read-only; safe to poll from the package list.
        .route("/api/pkg/install/preflight", get(install_preflight_handler))
        // Read-only: asks the console to connect here and starts nothing.
        .route("/api/pkg/install/reach", get(install_reach_handler))
        .route("/api/pkg/payload-restore", post(payload_restore_handler))
        // File system → Load payload: a .elf/.bin already on the console, to its loader.
        .route(
            "/api/ps5/payload/load-console",
            post(crate::console_payload::load_handler),
        )
        .with_state(state)
}

pub fn host_router(state: PkgInstallStateHandle) -> Router {
    Router::new()
        // The session UUID is the lookup key. We allow ANY {filename} so the
        // URL can carry the pkg's canonical `<ContentID>.pkg` name that
        // Sony's installer cross-checks against the pkg header. Without
        // this Sony rejects with 0x80B21106 on user-renamed pkgs (file
        // header says "FOO" but URL ends in "bar.pkg" — installer treats
        // them as inconsistent). A name ending in `.crc` is the console
        // asking for the package's PlayGo CRC table (#319); see serve_handler.
        .route("/pkg-host/{session}/{filename}", get(serve_handler))
        // Short alias for a link too long for the PS5's installer; answers
        // with a redirect to the real link. Under /pkg-host/ because that is
        // the one prefix the console is allowed to reach. See
        // `shorten_for_installer`.
        .route("/pkg-host/link/{file}", get(link_redirect_handler))
        .route(
            "/pkg-host/icon/{file}",
            get(crate::install::card::icon_handler),
        )
        .with_state(state)
}

// ─── /api/pkg/links ──────────────────────────────────────────────────
//
// "Copy install link": one package hosted for a console that fetches it itself (a remote
// installer, or a console without the helper loaded). It is the same pkg-host session a Stream
// install serves from, with nothing sent to the console. It ends when stopped, or after
// `pkg_session_max_age_sec` with no request, like every session.

#[derive(Debug, Deserialize)]
pub struct LinkCreateRequest {
    /// The console the link is for: picks the address of this computer it can reach.
    #[serde(alias = "console", alias = "addr", alias = "host")]
    pub ps5_addr: String,
    pub path: String,
}

#[derive(Debug, Serialize)]
pub struct SharedLink {
    pub id: String,
    pub url: String,
    pub title: String,
    pub content_id: String,
    pub total_size: u64,
    pub requests_served: u64,
    pub transfer_bytes: u64,
    pub created_at_unix: u64,
    pub last_activity_unix: u64,
    /// Any device on the network may fetch it, not only the console it was made for.
    pub any_device: bool,
}

/// The link the console fetches, shortened when it is too long for its installer. Looks the
/// console's name up when it was added by name, which can take seconds: never called with the
/// sessions lock held.
fn link_url(ps5_mgmt_addr: &str, id: &str, content_id: &str) -> Option<String> {
    let url = pkg_host_url_for(ps5_mgmt_addr, id, content_id).ok()?;
    match shorten_for_installer(ps5_mgmt_addr, &url) {
        Ok(Some(short)) => Some(short),
        Ok(None) => Some(url),
        Err(_) => None,
    }
}

/// A link as it is read out of its session under the sessions lock: everything but the URL,
/// which [`LinkDraft::finish`] works out once the lock is released.
struct LinkDraft {
    link: SharedLink,
    ps5_mgmt_addr: String,
}

impl LinkDraft {
    fn finish(mut self) -> Option<SharedLink> {
        self.link.url = link_url(&self.ps5_mgmt_addr, &self.link.id, &self.link.content_id)?;
        Some(self.link)
    }
}

/// [`LinkDraft::finish`] for each draft, off the async workers (a name lookup blocks).
async fn finish_links(drafts: Vec<LinkDraft>) -> Vec<SharedLink> {
    tokio::task::spawn_blocking(move || {
        drafts
            .into_iter()
            .filter_map(LinkDraft::finish)
            .collect::<Vec<_>>()
    })
    .await
    .unwrap_or_default()
}

fn link_draft(s: &InstallSession) -> LinkDraft {
    LinkDraft {
        ps5_mgmt_addr: s.ps5_mgmt_addr.clone(),
        link: shared_link_without_url(s),
    }
}

fn shared_link_without_url(s: &InstallSession) -> SharedLink {
    SharedLink {
        id: s.id.clone(),
        url: String::new(),
        title: s.title.clone(),
        content_id: s.content_id.clone(),
        total_size: s.total_size,
        requests_served: s.requests_served,
        transfer_bytes: s.transfer_bytes,
        created_at_unix: s.created_at_unix,
        last_activity_unix: s.last_activity_unix,
        any_device: s.shared_any,
    }
}

async fn link_create_handler(
    State(state): State<PkgInstallStateHandle>,
    Json(req): Json<LinkCreateRequest>,
) -> Response<Body> {
    // One at a time, from looking for an existing link to marking a new one as a link. Two clicks
    // raced past the look, and the second start then met the first's new session and was refused
    // as "an install of this exact package is already running", for a link nobody installs yet.
    static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _turn = ONE_AT_A_TIME.lock().await;
    // An existing link for the same file is handed back, not doubled.
    let same = {
        let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions
            .values()
            .find(|s| {
                s.shared_link
                    && !s.cancelled
                    && s.ps5_mgmt_addr == normalize_mgmt_addr(&req.ps5_addr)
                    && s.parts
                        .first()
                        .is_some_and(|p| p == std::path::Path::new(&req.path))
            })
            .map(link_draft)
    };
    if let Some(link) = finish_links(same.into_iter().collect()).await.pop() {
        return json_ok(&link);
    }
    let mut start: InstallStartRequest = match serde_json::from_value(serde_json::json!({
        "ps5_addr": req.ps5_addr,
        "path": req.path,
        "serve_only": true,
    })) {
        Ok(s) => s,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, &e.to_string()),
    };
    start.link_only = true;
    let resp = install_start_handler(State(state.clone()), Json(start)).await;
    if !resp.status().is_success() {
        return resp;
    }
    let body = match axum::body::to_bytes(resp.into_body(), 1 << 20).await {
        Ok(b) => b,
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let started: InstallStartResponse = match serde_json::from_slice(&body) {
        Ok(s) => s,
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let draft = {
        let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = sessions.get_mut(&started.session_id) else {
            return json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "the link's session is gone",
            );
        };
        s.shared_link = true;
        let draft = link_draft(s);
        persist::save(&sessions);
        draft
    };
    match finish_links(vec![draft]).await.pop() {
        Some(link) => json_ok(&link),
        None => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not build a link the console can reach",
        ),
    }
}

async fn links_list_handler(State(state): State<PkgInstallStateHandle>) -> Response<Body> {
    let drafts: Vec<LinkDraft> = {
        let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions
            .values()
            .filter(|s| s.shared_link && !s.cancelled)
            .map(link_draft)
            .collect()
    };
    let mut links = finish_links(drafts).await;
    links.sort_by_key(|l| std::cmp::Reverse(l.created_at_unix));
    json_ok(&links)
}

#[derive(Debug, Deserialize)]
pub struct LinkOpenRequest {
    pub id: String,
    /// True: any device on the network may fetch it. False: only the console it was made for.
    pub any: bool,
}

/// POST /api/pkg/links/open: who may fetch a shared link.
async fn link_open_handler(
    State(state): State<PkgInstallStateHandle>,
    Json(req): Json<LinkOpenRequest>,
) -> Response<Body> {
    let draft = {
        let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        match sessions.get_mut(&req.id) {
            Some(s) if s.shared_link && !s.cancelled => {
                s.shared_any = req.any;
                link_draft(s)
            }
            _ => return json_err(StatusCode::NOT_FOUND, &format!("no link {}", req.id)),
        }
    };
    match finish_links(vec![draft]).await.pop() {
        Some(link) => json_ok(&link),
        None => json_err(StatusCode::INTERNAL_SERVER_ERROR, "the link is gone"),
    }
}

#[derive(Debug, Deserialize)]
pub struct LinkStopRequest {
    pub id: String,
}

async fn link_stop_handler(
    State(state): State<PkgInstallStateHandle>,
    Json(req): Json<LinkStopRequest>,
) -> Response<Body> {
    let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    if stop_link(&mut sessions, &req.id) {
        persist::save(&sessions);
        json_ok(&serde_json::json!({ "ok": true }))
    } else {
        json_err(StatusCode::NOT_FOUND, &format!("no link {}", req.id))
    }
}

/// Stops the shared link `id` (and only a link: an install's session is not stopped this way).
/// Released as any session is, so a link to a package on a saved server lets go of its SMB
/// handle, FTP sessions and window cache now and not at the next install's prune.
fn stop_link(map: &mut HashMap<String, InstallSession>, id: &str) -> bool {
    map.get(id).is_some_and(|s| s.shared_link) && mark_released(map, id)
}

// ─── /api/pkg/installed ──────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct InstalledPkgArtifact {
    /// "base" | "patch" | "dlc".
    pub kind: String,
    pub path: String,
    pub size: u64,
    /// Same bounded sampled-BLAKE3 identity emitted by the local parser.
    pub fingerprint: String,
    /// Best-effort header ContentID. Useful for legacy staged rows whose
    /// fingerprint was not cached.
    pub content_id: String,
    /// Best-effort PARAM title from the same header read (an add-on's own name, such as
    /// "Season Pass"); empty when the header could not be read.
    pub title: String,
}

#[derive(Debug, Serialize)]
pub struct InstalledPkgInventory {
    pub title_id: String,
    pub artifacts: Vec<InstalledPkgArtifact>,
}

#[derive(Debug, Deserialize)]
struct InstalledPkgQuery {
    #[serde(alias = "console", alias = "host")]
    addr: String,
    title_id: String,
}

fn valid_title_id(title_id: &str) -> bool {
    let b = title_id.as_bytes();
    b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit)
}

pub(crate) fn installed_storage_roots(addr: &str) -> Vec<String> {
    let mut roots = vec![String::new()];
    if let Ok(vols) = ps5upload_core::volumes::list_volumes(addr) {
        roots.extend(
            vols.volumes
                .into_iter()
                .filter(|v| v.path.starts_with("/mnt/ext"))
                .map(|v| v.path),
        );
    }
    roots
}

fn artifact_for_file(addr: &str, kind: &str, path: String, size: u64) -> InstalledPkgArtifact {
    let fingerprint = package_fingerprint_from_reader(size, |off, len| {
        ps5upload_core::fs_ops::fs_read(addr, &path, off, len).ok()
    })
    .unwrap_or_default();
    let (content_id, title) = metadata_from_reader(|off, len| {
        ps5upload_core::fs_ops::fs_read(addr, &path, off, len).ok()
    })
    .map(|m| (m.content_id, m.title))
    .unwrap_or_default();
    InstalledPkgArtifact {
        kind: kind.to_string(),
        path,
        size,
        fingerprint,
        content_id,
        title,
    }
}

fn named_pkg_in_dir(
    addr: &str,
    kind: &str,
    dir: &str,
    filename: &str,
) -> Option<InstalledPkgArtifact> {
    let listing = ps5upload_core::fs_ops::list_dir(
        addr,
        dir,
        ps5upload_core::fs_ops::ListDirOptions::default(),
    )
    .ok()?;
    let entry = listing
        .entries
        .into_iter()
        .find(|e| e.kind == "file" && e.name == filename && e.size > 0)?;
    Some(artifact_for_file(
        addr,
        kind,
        format!("{dir}/{filename}"),
        entry.size,
    ))
}

fn collect_dlc_pkgs(addr: &str, dir: &str, depth: u8, out: &mut Vec<InstalledPkgArtifact>) {
    // Add-on layouts differ between PS4 BC and PS5-native packages. Walk a
    // small bounded tree below /user/addcont/<title_id>; never escape it and
    // cap the result so malformed directory graphs cannot grow work forever.
    if depth > 4 || out.len() >= 256 {
        return;
    }
    let Ok(listing) = ps5upload_core::fs_ops::list_dir(
        addr,
        dir,
        ps5upload_core::fs_ops::ListDirOptions::default(),
    ) else {
        return;
    };
    for entry in listing.entries {
        if out.len() >= 256 {
            break;
        }
        let path = format!("{dir}/{}", entry.name);
        if entry.kind == "file"
            && entry.size > 0
            && entry.name.to_ascii_lowercase().ends_with(".pkg")
        {
            out.push(artifact_for_file(addr, "dlc", path, entry.size));
        } else if entry.kind == "dir" && entry.name != "." && entry.name != ".." {
            collect_dlc_pkgs(addr, &path, depth + 1, out);
        }
    }
}

/// Whether `title_id` has installed content (`<root>/user/app/<id>/app.pkg` on internal
/// storage or an extended drive), as opposed to only a home-screen tile. A tile can exist with
/// nothing behind it: `/user/appmeta/<id>` written and `/user/app/<id>` never created is what
/// an install that "succeeded" without copying anything leaves.
pub(crate) fn base_content_present(addr: &str, title_id: &str) -> bool {
    installed_pkg_inventory(addr, title_id)
        .artifacts
        .iter()
        .any(|a| a.kind == "base")
}

fn installed_pkg_inventory(addr: &str, title_id: &str) -> InstalledPkgInventory {
    let mut artifacts = Vec::new();
    for root in installed_storage_roots(addr) {
        if let Some(a) = named_pkg_in_dir(
            addr,
            "base",
            &format!("{root}/user/app/{title_id}"),
            "app.pkg",
        ) {
            artifacts.push(a);
        }
        if let Some(a) = named_pkg_in_dir(
            addr,
            "patch",
            &format!("{root}/user/patch/{title_id}"),
            "patch.pkg",
        ) {
            artifacts.push(a);
        }
        collect_dlc_pkgs(
            addr,
            &format!("{root}/user/addcont/{title_id}"),
            0,
            &mut artifacts,
        );
    }
    artifacts.sort_by(|a, b| a.path.cmp(&b.path));
    artifacts.dedup_by(|a, b| a.path == b.path);
    InstalledPkgInventory {
        title_id: title_id.to_string(),
        artifacts,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InstalledArtifactCheck {
    Match,
    Absent,
    Different,
    Unsupported,
}

fn package_kind_for_type(package_type: &str) -> &'static str {
    if package_type.ends_with("DP") {
        "patch"
    } else if package_type.ends_with("AC") {
        "dlc"
    } else {
        "base"
    }
}

/// Whether an on-console artifact is the package we just installed.
///
/// PS4 packages land as the same bytes we served, so a sampled fingerprint
/// (or exact size) is authoritative. A PS5 debug FPKG is a FIH container:
/// Sony writes the *inner* image as `app.pkg`, whose size and fingerprint
/// differ from the file we hosted. Hardware-observed on Minecraft
/// (outer 1_345_936_761 / fp f9545e9c… vs inner 1_333_460_992 / fp c08d913d…).
/// For those, matching ContentID on the category-specific artifact is the
/// proof the title landed.
fn artifact_identity_matches(
    artifact: &InstalledPkgArtifact,
    wanted_kind: &str,
    content_id: &str,
    expected_size: u64,
    expected_fingerprint: &str,
    package_type: &str,
) -> bool {
    if !expected_fingerprint.is_empty() && artifact.fingerprint == expected_fingerprint {
        return true;
    }
    if package_type.starts_with("PS5") {
        return !content_id.is_empty() && artifact.content_id == content_id && artifact.size > 0;
    }
    if expected_size > 0 && artifact.size != expected_size {
        return false;
    }
    // DLC ContentIDs are per-add-on and therefore useful even for legacy
    // rows. Base/update ContentIDs are shared, so size is their fallback.
    if wanted_kind == "dlc" && !content_id.is_empty() && !artifact.content_id.is_empty() {
        return artifact.content_id == content_id;
    }
    expected_fingerprint.is_empty()
}

/// Whether any installed artifact has exactly `fingerprint` (the package's sampled identity).
fn exact_bytes_installed(artifacts: &[InstalledPkgArtifact], fingerprint: &str) -> bool {
    !fingerprint.is_empty() && artifacts.iter().any(|a| a.fingerprint == fingerprint)
}

/// Verify the exact install target, not merely the shared base title.
///
/// A patch install used to call `verify_launchable(content_id)`, which sees the
/// already-installed base `app.pkg` and immediately returns success before
/// Sony has written `patch.pkg`. DLC had the same problem. We instead inspect
/// the category-specific artifact and compare the sampled package identity (or
/// size/content id for legacy callers).
fn verify_installed_artifact(
    addr: &str,
    content_id: &str,
    package_type: &str,
    expected_size: u64,
    expected_fingerprint: &str,
) -> InstalledArtifactCheck {
    verify_installed_artifact_seen(
        addr,
        content_id,
        package_type,
        expected_size,
        expected_fingerprint,
    )
    .0
}

/// [`verify_installed_artifact`], and the inventory it read from the console to decide (none
/// when it never asked): a caller that also wants the title's bytes does not read it again.
fn verify_installed_artifact_seen(
    addr: &str,
    content_id: &str,
    package_type: &str,
    expected_size: u64,
    expected_fingerprint: &str,
) -> (InstalledArtifactCheck, Option<InstalledPkgInventory>) {
    let mut seen = None;
    let check = (|| {
        // Sony's in-flight placeholder title id means the install never got
        // rewritten with the real one. That is a BROKEN install, not an
        // unverifiable one: the tile exists but launches Sony's CloudClientApp
        // instead of the user's eboot. It must map to Different (a real failure)
        // and not Unsupported, which the poll treats as "can't tell, assume fine"
        // and would hand the user a broken tile with a green tick.
        if ps5upload_core::pkg_install::is_placeholder_content_id(content_id) {
            return InstalledArtifactCheck::Different;
        }
        let Some(title_id) = ps5upload_core::pkg_install::title_id_from_content_id(content_id)
        else {
            return InstalledArtifactCheck::Unsupported;
        };
        let wanted_kind = package_kind_for_type(package_type);
        let inventory = &*seen.insert(installed_pkg_inventory(addr, &title_id));
        // These exact bytes anywhere for the title are this package, whatever its category says:
        // a PS5 update that carries the whole app lands as the app (`/user/app/<id>/app.pkg`).
        // Measured with a YouTube update package (PS5DP) on 13.60.
        if exact_bytes_installed(&inventory.artifacts, expected_fingerprint) {
            return InstalledArtifactCheck::Match;
        }
        let candidates: Vec<_> = inventory
            .artifacts
            .iter()
            .filter(|a| a.kind == wanted_kind)
            .collect();
        if candidates.is_empty() {
            return InstalledArtifactCheck::Absent;
        }
        let matched = candidates.iter().any(|a| {
            artifact_identity_matches(
                a,
                wanted_kind,
                content_id,
                expected_size,
                expected_fingerprint,
                package_type,
            )
        });
        if matched {
            InstalledArtifactCheck::Match
        } else {
            InstalledArtifactCheck::Different
        }
    })();
    (check, seen)
}

fn remote_pkg_size(addr: &str, path: &str) -> Option<u64> {
    // Stat, not a listing: a listing holds the first 256 entries of the folder.
    ps5upload_core::fs_ops::fs_stat(addr, path)
        .ok()
        .filter(|s| s.kind == "file")
        .map(|s| s.size)
}

pub(crate) fn remote_pkg_identity(addr: &str, path: &str) -> (u64, String) {
    let size = remote_pkg_size(addr, path).unwrap_or(0);
    let fingerprint = package_fingerprint_from_reader(size, |off, len| {
        ps5upload_core::fs_ops::fs_read(addr, path, off, len).ok()
    })
    .unwrap_or_default();
    (size, fingerprint)
}

/// `GET /api/pkg/installed?addr=&title_id=`: the package files one title has on the console now
/// (`/api/ps5/apps/installed` lists the titles; `/api/games/installed` what saved consoles last had).
async fn installed_pkg_inventory_handler(Query(q): Query<InstalledPkgQuery>) -> Response<Body> {
    if !valid_title_id(&q.title_id) {
        return json_err(StatusCode::BAD_REQUEST, "invalid title_id");
    }
    // Normalize the port like every other entry point: the address is reduced
    // to the bare host, so an address carrying a port doesn't fail — it
    // reports an empty console.
    let addr = normalize_mgmt_addr(&q.addr);
    let title_id = q.title_id;
    match tokio::task::spawn_blocking(move || {
        // Reachability, checked separately. An unreadable console and a
        // console with nothing installed both produce an empty artifact list,
        // and callers render the second as "not installed" — a wrong verdict
        // about a title that is sitting right there. Say which one it is.
        let reachable = ps5upload_core::volumes::list_volumes(&addr).is_ok();
        (reachable, installed_pkg_inventory(&addr, &title_id))
    })
    .await
    {
        Ok((false, _)) => json_err(
            StatusCode::BAD_GATEWAY,
            "the console didn't answer, so its installed packages couldn't be read",
        ),
        Ok((true, inventory)) => json_ok(&inventory),
        Err(e) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("installed pkg inventory task failed: {e}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
pub struct PreflightQuery {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub content_id: String,
    #[serde(default)]
    pub package_type: String,
    #[serde(default)]
    pub expected_size: u64,
    #[serde(default)]
    pub package_fingerprint: String,
}

/// What the console already has, for the package the user is about to install.
///
/// The engine's own artifact matching is the answer to "is this installed?"
/// deliberately lives HERE rather than in the client: the client used to compare
/// fingerprints itself and disagreed with the engine, so a PS5 FPKG could be
/// reported as not-installed in the UI while the engine's own completion check
/// considered it installed (Sony writes a debug package's *inner* image as
/// `app.pkg`, so its size and hash can never equal the outer container's).
#[derive(Debug, Serialize)]
pub struct InstallPreflightResponse {
    /// `installed`                 — these exact bytes are already on the console
    /// `different_version_installed` — the title has this kind of artifact, but not this build
    /// `base_missing`              — an update with no base game to apply to (add-ons are not checked)
    /// `not_installed`             — nothing for this title in this category
    /// `unknown`                   — the console couldn't be read; never act on this
    pub state: &'static str,
    pub title_id: String,
    /// Human-readable one-liner for the UI; empty when nothing needs saying.
    pub detail: String,
    /// The console's artifacts for this title, so the UI can show what IS there.
    pub installed_artifacts: Vec<InstalledPkgArtifact>,
    /// The version currently installed, when the console reports one.
    pub installed_version: Option<String>,
    /// `category` from the package being asked about (`gd`, `gp`, `ac`).
    pub category: String,
}

fn install_preflight(
    addr: &str,
    content_id: &str,
    package_type: &str,
    expected_size: u64,
    expected_fingerprint: &str,
) -> InstallPreflightResponse {
    let title_id =
        ps5upload_core::pkg_install::title_id_from_content_id(content_id).unwrap_or_default();
    let category = if package_type.ends_with("DP") {
        "gp"
    } else if package_type.ends_with("AC") {
        "ac"
    } else {
        "gd"
    };
    let mut resp = InstallPreflightResponse {
        state: "unknown",
        title_id: title_id.clone(),
        detail: String::new(),
        installed_artifacts: Vec::new(),
        installed_version: None,
        category: category.to_string(),
    };
    if title_id.is_empty() {
        resp.state = "unknown";
        resp.detail = "the package's content id has no title id to look up".into();
        return resp;
    }
    // Reachability, checked BEFORE the inventory is trusted. The inventory
    // swallows every read error into an empty artifact list, so an unreachable
    // console is indistinguishable from a console with nothing installed — and
    // `not_installed` is the one answer that must never be wrong here, because a
    // caller reads it as "there is nothing to replace". A volume list is the
    // cheapest frame that answers "is this console there at all".
    if ps5upload_core::volumes::list_volumes(addr).is_err() {
        resp.state = "unknown";
        resp.detail =
            "the console didn't answer, so its installed packages couldn't be read".into();
        return resp;
    }
    let inventory = installed_pkg_inventory(addr, &title_id);
    resp.installed_artifacts = inventory.artifacts.clone();
    resp.installed_version = read_installed_app_ver(&normalize_mgmt_addr(addr), &title_id)
        .filter(|v| !v.trim().is_empty());

    // A patch applies to a base that must already be there. Sony accepts the
    // request without one and then writes nothing, which used to surface as a
    // 10-minute stall — the answer is knowable now, so say it now. An add-on is
    // not checked: its title id need not be the game's (#924), and it installs
    // into its own folder either way.
    if category == "gp" {
        let base_present = inventory.artifacts.iter().any(|a| a.kind == "base");
        if !base_present {
            resp.state = "base_missing";
            resp.detail = if package_type.starts_with("PS5") {
                // Not refused (see the install handler): some PS5 updates carry the whole app.
                "the base game isn't installed; the PS5 may still accept this if it carries the whole app".into()
            } else {
                "the base game isn't installed, so this can't be applied (Sony accepts the request and then writes nothing)".into()
            };
            return resp;
        }
    }

    resp.state = match verify_installed_artifact(
        addr,
        content_id,
        package_type,
        expected_size,
        expected_fingerprint,
    ) {
        InstalledArtifactCheck::Match => "installed",
        InstalledArtifactCheck::Different => "different_version_installed",
        InstalledArtifactCheck::Absent => "not_installed",
        InstalledArtifactCheck::Unsupported => "unknown",
    };
    resp.detail = match resp.state {
        "installed" => "this exact package is already installed".into(),
        "different_version_installed" => match resp.installed_version.as_deref() {
            Some(v) => format!("a different version is installed (version {v} on the console)"),
            None => "a different version of this content is installed".into(),
        },
        "unknown" => "the console's installed packages couldn't be read".into(),
        _ => String::new(),
    };
    resp
}

#[derive(Debug, Deserialize)]
pub struct ReachQuery {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
}

/// Whether the console can fetch a package from this computer, which is what Stream & install
/// needs. The same check an install makes before it hands a package over, so the app can pick the
/// way that works before anything is queued.
#[derive(Debug, Default, Serialize)]
pub struct InstallReachResponse {
    /// `true` only when the console definitely cannot. `false` when it can, and also when it could
    /// not be asked (an older helper, a console that is off): nothing is known then.
    pub blocked: bool,
    /// Why, when `blocked`.
    pub reach: Option<crate::install::reach::ReachFail>,
    /// Windows' own account of the network, when it has one.
    pub net_diag: Option<crate::win_net::NetDiag>,
}

async fn install_reach_handler(Query(q): Query<ReachQuery>) -> Response<Body> {
    json_ok(&crate::install::reach_now(&q.addr).await)
}

async fn install_preflight_handler(Query(q): Query<PreflightQuery>) -> Response<Body> {
    let addr = q.addr;
    let content_id = q.content_id;
    let package_type = q.package_type;
    let res = tokio::task::spawn_blocking(move || {
        // Two blocking FS probes plus an app.db read: keep them off the reactor,
        // this endpoint is polled from the UI.
        install_preflight(
            &addr,
            &content_id,
            &package_type,
            q.expected_size,
            &q.package_fingerprint,
        )
    })
    .await;
    match res {
        Ok(resp) => json_ok(&resp),
        Err(e) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("preflight task failed: {e}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
pub struct ExtractRequest {
    /// Local path to the `.ffpkg` image.
    pub ffpkg_path: String,
    /// Slash-separated path inside the image. Empty string = whole
    /// image (the root directory).
    #[serde(default)]
    pub inner_path: String,
    /// Local directory to write into. Created if missing.
    pub dest_dir: String,
}

async fn extract_handler(Json(req): Json<ExtractRequest>) -> Response<Body> {
    let ffpkg = req.ffpkg_path.clone();
    let inner = req.inner_path.clone();
    let dest = req.dest_dir.clone();
    let res = tokio::task::spawn_blocking(move || {
        extract_from_ffpkg(
            std::path::Path::new(&ffpkg),
            &inner,
            std::path::Path::new(&dest),
        )
    })
    .await;
    match res {
        Ok(Ok(meta)) => json_ok(&meta),
        Ok(Err(e)) => json_err(StatusCode::BAD_REQUEST, &format!("extract: {e}")),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("task: {e}")),
    }
}

async fn inspect_handler(Json(req): Json<ParseRequest>) -> Response<Body> {
    // spawn_blocking because the parser is sync I/O on a potentially
    // multi-GB image. With ~10 root entries (one inode read each) the
    // call typically finishes in a few hundred ms; without spawn_blocking
    // a slow disk could stall the axum reactor.
    let path = req.path.clone();
    let res = tokio::task::spawn_blocking(move || inspect_ffpkg(std::path::Path::new(&path))).await;
    match res {
        Ok(Ok(meta)) => json_ok(&meta),
        Ok(Err(e)) => json_err(StatusCode::BAD_REQUEST, &format!("inspect: {e}")),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("task: {e}")),
    }
}

// ─── /api/pkg/parse-split ────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ParseRequest {
    pub path: String,
}

async fn parse_split_handler(Json(req): Json<ParseRequest>) -> Response<Body> {
    if crate::remote::path::is_remote(&req.path) {
        return parse_remote_handler(&req.path).await;
    }
    let res = tokio::task::spawn_blocking(move || {
        let path = std::path::Path::new(&req.path);
        let mut meta = parse_split_pkg(path)?;
        meta.head
            .warnings
            .extend(crate::inspect::ps4_launch_risk(path));
        Ok::<_, ps5upload_pkg::PkgError>(meta)
    })
    .await;
    match res {
        Ok(Ok(meta)) => json_ok(&meta),
        Ok(Err(e)) => json_err(StatusCode::BAD_REQUEST, &format!("split parse failed: {e}")),
        Err(e) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("split parse task panicked: {e}"),
        ),
    }
}

/// A package on a saved server, described the way a local one is (a single part).
async fn parse_remote_handler(remote_path: &str) -> Response<Body> {
    match open_remote_package(remote_path).await {
        Ok((_remote, total_size, head, fingerprint, name)) => {
            let head = stream_metadata(head, fingerprint, total_size, &name, None);
            json_ok(&SplitPkgMetadata {
                parts: vec![PathBuf::from(remote_path)],
                part_sizes: vec![total_size],
                total_size,
                head,
            })
        }
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

// ─── /api/pkg/install/start ──────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct InstallStartRequest {
    /// PS5 address, e.g. "192.168.1.42" (a `:port` suffix is dropped).
    #[serde(alias = "console", alias = "addr", alias = "host")]
    pub ps5_addr: String,
    /// Skip TLS certificate verification when THIS COMPUTER downloads the
    /// package from `remote_url`. Per install, never global, default off.
    ///
    /// Has no effect on a direct install, where the console performs its own
    /// handshake and we have no say in what it accepts — the client disables
    /// the option in that mode rather than letting it silently do nothing.
    #[serde(default)]
    pub insecure_tls: bool,
    /// Either `path` (single .pkg) or `split_root` (lead `.pkg` of a
    /// split set) must be set. `split_root` triggers split-pkg
    /// detection — we look for `<root>.0`, `<root>.1`, ... siblings.
    pub path: Option<String>,
    pub split_root: Option<String>,
    /// Install straight from an HTTP(S) link: the engine fetches the package
    /// from this URL over many connections at once and re-serves it to the
    /// console from the pkg-host, so nothing is staged on PC disk or on the
    /// console. Mutually exclusive with `path` / `split_root` /
    /// `local_ps5_path`. The origin must honour byte ranges.
    #[serde(default)]
    pub remote_url: Option<String>,
    /// Optional override for the package_type passed to BGFT. When
    /// unset we use whatever `derive_package_type(category)` returns
    /// or fall back to "PS4GD". Useful for unknown-magic PKGs where
    /// the user picks the type manually in the UI.
    pub package_type_override: Option<String>,
    /// Expected exact source size and sampled identity. Current clients pass
    /// these from the local parser; older clients may omit them, in which case
    /// a staged PS5 path is sampled here before installation.
    #[serde(default)]
    pub expected_size: Option<u64>,
    #[serde(default)]
    pub package_fingerprint: Option<String>,
    /// Serve-only mode for the streaming-install (Stream beta) path.
    ///
    /// When true, create + register the /pkg-host/ serving session and
    /// return its `session_id`, but DO NOT run the in-process
    /// `sceAppInstUtilInstallByPackage` frame. The caller then hands the
    /// session to `/api/pkg/dpi-direct-install`, which installs via the
    /// DPI daemon (a separate loader process) pulling bytes over HTTP.
    ///
    /// The standalone DPI process owns Sony's HTTP installer state for Stream
    /// installs. Keeping the main payload out of that call prevents a blocked
    /// proxy/pre-flight request from tying up its RPC thread and lets the DPI
    /// daemon return the real Sony error. Defaults false so the staged/normal
    /// install path is completely unchanged.
    #[serde(default)]
    pub serve_only: bool,
    /// Hosting for "Copy install link" only: this engine installs nothing, and the console
    /// that fetches the link may not be `ps5_addr`, so the console-side preflight is skipped.
    /// Set by `link_create_handler`, never by a request body.
    #[serde(skip)]
    pub link_only: bool,
    /// A package on a saved server or another PS5 the install job has opened already, with the
    /// `remote://` or `ps5://` path it was opened from: served from as it is. Never from a
    /// request body.
    #[serde(skip)]
    pub opened_remote: Option<(String, OpenedRemote)>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct InstallStartResponse {
    pub session_id: String,
    pub url: String,
    pub task_id: i32,
    pub err_code: u32,
    pub err_message: Option<String>,
    pub detail: String,
    /// 2.2.52 diagnostics — surfaced to the UI's "Advanced details"
    /// expander for failed installs. Empty / false on older payloads.
    /// `register_path` reports which BGFT Register variant ran
    /// ("intdebug" / "regular" / "none"); `intdebug_avail` is whether
    /// the IntDebug symbol resolved at all (false = fakepkg installs
    /// effectively unsupported on this firmware regardless of cred);
    /// `kernel_rw` mirrors the payload's process-wide cred-elevation
    /// state.
    pub register_path: String,
    pub intdebug_avail: bool,
    pub kernel_rw: bool,
    /// Legacy per-tier err codes from the retired in-process cascade. The
    /// serve-only start never sets them; kept for response-shape stability.
    pub shellui_err: Option<u32>,
    pub appinst_err: Option<u32>,
    /// Always "serve-only": the unified orchestrator hands the session URL
    /// to the installer daemon.
    pub via: String,
    /// Always false for a serve-only start; the launch caution now comes
    /// from the unified install status's `may_not_launch` verdict.
    pub may_not_launch: bool,
    /// The package_type the install actually ran with, AFTER the engine's
    /// staged-pkg category parse (so a "…DP" here means "this was treated as a
    /// patch"). Lets the client recognise guarded patch/DLC hand-offs even on
    /// USB/queue/File-System paths where it sent no type, then select the safe
    /// category-aware DPI fallback.
    #[serde(default)]
    pub package_type: String,
}

pub(crate) async fn install_start_handler(
    State(state): State<PkgInstallStateHandle>,
    Json(req): Json<InstallStartRequest>,
) -> Response<Body> {
    // Only the unified install orchestrator calls this, always serve-only.
    // Refuse anything else BEFORE a session is registered so nothing leaks.
    if !req.serve_only {
        return json_err(
            StatusCode::BAD_REQUEST,
            "the in-process install path was removed; use POST /api/pkg/install",
        );
    }
    let (parts, part_sizes, total_size, head_meta, remote) =
        match resolve_parts_and_meta(&req).await {
            Ok(t) => t,
            Err(e) => return json_err(StatusCode::BAD_REQUEST, &e),
        };

    let package_type = req
        .package_type_override
        .clone()
        .or_else(|| head_meta.package_type.clone())
        .unwrap_or_else(|| "PS4GD".to_string());

    // The source's identity, for the installer's cross-check and the coverage total. Caller-provided
    // values win.
    let expected_size = req.expected_size.unwrap_or(total_size);
    let package_fingerprint = req
        .package_fingerprint
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| head_meta.fingerprint.clone());
    // The installer cross-checks the URL's file name against the package header, so
    // `pkg_host_url_for` builds it the same way for every route.
    let session_id = Uuid::new_v4().to_string();
    let url = match pkg_host_url_for(&req.ps5_addr, &session_id, &head_meta.content_id) {
        Ok(u) => u,
        Err(e) => {
            let ps5_host_only = strip_host_port(&req.ps5_addr);
            return json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("could not determine local LAN IP for PS5 {ps5_host_only}: {e}"),
            );
        }
    };

    let session = InstallSession {
        id: session_id.clone(),
        parts,
        part_sizes,
        total_size: expected_size,
        content_id: head_meta.content_id.clone(),
        title: if head_meta.title.is_empty() {
            head_meta
                .path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("(unknown)")
                .to_string()
        } else {
            head_meta.title.clone()
        },
        package_type: package_type.clone(),
        package_fingerprint,
        // Normalize to the bare host, always. Every observation this
        // session makes — the on-disk artifact check, the free-space and
        // title-dir signals that decide `installed_bytes`, the Sony-log
        // verdict — goes to the console's one AVA1 port. A caller that sends a bare IP (a script,
        // the web UI, a future client) used to get a session whose every
        // filesystem frame failed instantly: 0 ms status polls, `Absent`
        // forever, `installed_bytes: 0`, and a phase stuck on `install` until
        // the 600 s startup-stall deadline fired. Measured 2026-09-14 with a
        // portless addr while the exact package was already installed on the
        // console — the tracker could not see it. `req.ps5_addr` may also
        // arrive on a retired port suffix, which `console_addr` drops.
        ps5_mgmt_addr: normalize_mgmt_addr(&req.ps5_addr),
        task_id: None,
        err_code: 0,
        detail: String::new(),
        cancelled: false,
        created_at_unix: now_unix(),
        last_activity_unix: now_unix(),
        // Only a session from before serve-only sessions had one; nothing sets it now.
        staging_path: None,
        terminal_status: None,
        launchable: None,
        serve_only: req.serve_only,
        progress_consumed_bytes: 0,
        last_progress_unix: None,
        stalled: false,
        accepted_unverified: false,
        requests_served: 0,
        last_rate_log_unix: 0,
        bytes_served: 0,
        source_failed_at: None,
        transfer_bytes: 0,
        transfer: TransferCoverage::new(expected_size),
        remote,
        shared_link: false,
        shared_any: false,
    };
    // The install writes the title's folder (#974).
    let tid = ps5upload_pkg::kind::title_id_of_content_id(&session.content_id);
    if crate::looks_like_title_id(&tid) {
        crate::folder_sizes::changed(&session.ps5_mgmt_addr, &[format!("/user/app/{tid}")]);
    }

    // Insert *before* sending the install frame so the HTTP listener
    // is ready to serve when BGFT starts pulling immediately on its end.
    //
    // 2.2.55: opportunistic GC pass under the same lock to bound the
    // sessions map across a long-running engine.
    //
    // The same prune the periodic sweep runs (`gc_old_sessions`): here too, so a run of
    // installs refused at once (no poll, no serving) cannot grow the map between sweeps.
    let rival = {
        let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        gc_old_sessions(&mut sessions, now_unix(), pkg_session_max_age_sec());
        // ── Rival-session guard ──────────────────────────────────────────
        //
        // Sony keys an install by content_id, and a base, its patch and its
        // DLC all SHARE one content_id. Before this guard, starting a second
        // install for the same package left the first session in the table
        // alongside it, still holding the URL the console was actively
        // fetching. Observed live on FW 5.10: three concurrent sessions for
        // one content_id (one cancelled with 60 GiB already served), the
        // console pulling a stale one, the pkg-host answering `410 Gone`, and
        // PlayGo responding to that by DELETING the 64.8 GiB it had
        // downloaded — `[PlayGoCore][Uninstall] begin`.
        //
        // Identity here is deliberately NOT content_id. `package_fingerprint`
        // is per-PACKAGE, so a base and its patch are distinct even though
        // Sony cannot tell them apart, and a genuine retry of the SAME package
        // is recognised as the rival it is.
        let rival_info = sessions
            .values()
            .find(|s| s.id != session_id && is_rival(s, &session, now_unix()))
            .map(|r| {
                (
                    r.id.clone(),
                    r.bytes_served,
                    r.total_size,
                    r.requests_served,
                )
            });
        // Insert ONLY when no rival exists. Nothing has been registered with
        // Sony yet — that happens further down — so refusing here costs
        // nothing and leaves the running install completely untouched.
        if rival_info.is_none() {
            sessions.insert(session_id.clone(), session.clone());
        }
        persist::save(&sessions);
        rival_info
    };
    if let Some((rid, served, total, reqs)) = rival {
        crate::log_at!(
            Warn,
            "install",
            "install start refused: a live session for this exact package is \
             already serving (session={} served={}/{} bytes over {} requests). \
             A second session leaves the console able to fetch a URL we may \
             later invalidate, and a pkg-host 410 makes PlayGo discard the \
             whole partial download.",
            rid,
            served,
            total,
            reqs,
        );
        return json_err(
            StatusCode::CONFLICT,
            &format!(
                "an install of this exact package is already running (session \
                 {rid}, {served} of {total} bytes transferred). Wait for it, or \
                 cancel it first."
            ),
        );
    }

    // A package being renamed in place (`pkg_name_api`) is never served half written: the
    // rename claims the file before it looks for sessions (`serving`), and this looks for the
    // claim once the session is in the table, so one of the two always sees the other.
    {
        let parts = session.parts.clone();
        let renamed = tokio::task::spawn_blocking(move || {
            parts
                .iter()
                .find_map(|p| crate::image_edit_in_place::busy(p))
        })
        .await
        .unwrap_or(None);
        if let Some(why) = renamed {
            let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
            sessions.remove(&session_id);
            persist::save(&sessions);
            return json_err(StatusCode::CONFLICT, &why);
        }
    }

    // Serve-only (Stream beta): the session + its /pkg-host/ listener are now
    // live, so the DPI daemon can pull bytes. Return WITHOUT running the
    // in-process InstallByPackage — on FW < 11 that call against an http:// URL
    // hangs the payload until the watchdog kills the helper. The client's next
    // step (`/api/pkg/dpi-direct-install`) performs the real install.
    // Serve-only by construction: the session + its /pkg-host/ listener are
    // now live and the unified install state machine hands the URL to the
    // installer daemon. The in-process InstallByPackage cascade that used to
    // follow here is gone (on FW < 11 it hung the payload on an http:// URL).
    crate::log_at!(Info, "install", 
        "pkg_install serve-only: addr={} session={} url={} content_id={} title={:?} — skipping in-process install; DPI daemon will pull",
        req.ps5_addr,
        session_id,
        url,
        session.content_id,
        session.title,
    );
    json_ok(&InstallStartResponse {
        session_id,
        url,
        task_id: 0,
        err_code: 0,
        err_message: None,
        detail: String::new(),
        may_not_launch: false,
        register_path: "serve-only".to_string(),
        intdebug_avail: false,
        kernel_rw: false,
        shellui_err: None,
        appinst_err: None,
        via: "serve-only".to_string(),
        package_type,
    })
}

// ─── /api/pkg/install/status ─────────────────────────────────────────

/// How recently a session must have served the console to count as a rival
/// that blocks a new install of the same package.
///
/// Sized well above the gap between BGFT's range requests (sub-second at LAN
/// speed, and it retries for minutes before giving up) and well below the
/// session GC age, so a genuinely active transfer is always protected while a
/// finished-but-unpolled one never blocks its own retry.
const RIVAL_ACTIVE_WINDOW_SEC: u64 = 90;
/// How often a session's last activity is written out while it serves.
const SESSION_SAVE_EVERY_SECS: u64 = 60;

/// Default maximum age (seconds) of an install session before the
/// engine GCs it. 2 hours covers the practical worst case: a large
/// game (~50 GB) over weak WiFi (~10 Mbps sustained) takes ~70 min;
/// add Sony's BGFT install phase (decrypt + write, ~5-15 min for a
/// 50 GB title) and the upper bound is ~90 min real-world. The 2h
/// ceiling adds buffer without growing the sessions map unbounded.
///
/// Pre-2.2.32 was 30 min — too aggressive. A user with a slow PS5
/// network would see the session GC'd while polling was still active,
/// surfacing a 404 in the UI even though BGFT was still running on
/// the PS5. The new default avoids that bite.
///
/// Override at runtime via `PS5UPLOAD_PKG_SESSION_MAX_AGE_SEC` env
/// var — power users with extreme installs (huge games + cellular
/// hotspot) can extend further; sandboxed test environments can
/// shrink to seconds.
const PKG_SESSION_MAX_AGE_SEC_DEFAULT: u64 = 2 * 60 * 60;

fn pkg_session_max_age_sec() -> u64 {
    std::env::var("PS5UPLOAD_PKG_SESSION_MAX_AGE_SEC")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&n| n >= 60) // sanity floor: <1min would race normal polling
        .unwrap_or(PKG_SESSION_MAX_AGE_SEC_DEFAULT)
}

// ─── progress-driven install tracker ──────────────────────────────────
//
// The fixed `pkg_verify_window_sec` window is *size-blind*: it gives up
// after ~90s and (historically) let the staging cleanup delete the uploaded
// pkg — fatal for a large title, because Sony's installer reads the pkg from
// that staged file for the *entire* install (a 25 GB game takes minutes, a
// 200 GB game far longer). Deleting it mid-install kills the install and
// leaves no game and no pkg (the reported Bloodborne data-loss).
//
// Instead of *assuming* completion after a timer, we *observe* it. Two
// physical signals the console already reports (no new payload frames):
//   • DONE  — `/user/app/<title_id>/app.pkg` appears (LaunchCheck::Registered).
//             Sony renames it into place at completion, so this is authoritative.
//   • ALIVE — bytes are landing: free space on the data volume drops
//             (FS_LIST_VOLUMES) and/or the title dir grows (FS_LIST_DIR sizes).
// We know the *expected* size up front (the pkg we just uploaded), so every
// decision is evidence-based against the real target instead of a guess.
//
// The stall deadline is *adaptive* and resets on any progress, so a slow but
// advancing install never false-fails; only a genuine flatline trips it, and
// only when both signals are flat (we track `max(free-drop, dir-size)`).

/// How much of a package the console has actually received.
///
/// Neither obvious metric works, and both were measured on hardware:
///
///   * **The sum of response bodies** overshoots, because Sony re-fetches
///     ranges. A 1.35 GB package served 1.53 GB, so the sum passes 100% while
///     the transfer is still going.
///   * **The furthest byte asked for** jumps to the *end of the file* on the
///     first requests: a debug FPKG is a container with a trailing index, so
///     Sony reads the tail (and the header) before the bulk. That made progress
///     read 100% at 7% transferred, which is how this was caught.
///
/// Exact received byte ranges answer the question that is actually being
/// asked — "how much of this file has arrived" — and are immune to both
/// out-of-order ranges and duplicate fetches. They must be exact, not a
/// granule bitmap: completion releases the session, and a lossy bitmap counted
/// a partly fetched granule as whole, hiding a gap the console still needed.
/// Sony fetches mostly contiguously, so the span list stays a handful long.
#[derive(Debug, Clone)]
pub struct TransferCoverage {
    /// Sorted, disjoint, non-adjacent half-open `[start, end)` byte spans.
    spans: Vec<(u64, u64)>,
    covered: u64,
    total: u64,
}

impl TransferCoverage {
    pub fn new(total: u64) -> Self {
        Self {
            spans: Vec::new(),
            covered: 0,
            total,
        }
    }

    /// Record that `[start, end]` (inclusive) has been received. Re-marking
    /// already-covered bytes is free, which is what makes a re-fetch harmless.
    pub fn mark(&mut self, start: u64, end: u64) {
        if self.total == 0 || start >= self.total {
            return;
        }
        let (mut lo, mut hi) = (start, end.min(self.total - 1) + 1);
        if lo >= hi {
            return;
        }
        // Spans that overlap or touch [lo, hi) are absorbed into it.
        let first = self.spans.partition_point(|&(_, e)| e < lo);
        let mut last = first;
        while last < self.spans.len() && self.spans[last].0 <= hi {
            let (s, e) = self.spans[last];
            lo = lo.min(s);
            hi = hi.max(e);
            self.covered -= e - s;
            last += 1;
        }
        self.spans.splice(first..last, [(lo, hi)]);
        self.covered += hi - lo;
    }

    /// Bytes covered, never more than the package size.
    pub fn bytes(&self) -> u64 {
        self.covered.min(self.total)
    }
}

/// Observe how many bytes the install has consumed so far, from the two
/// physical signals. Returns the larger of (free-space drop on the data
/// volume since the baseline) and (sum of the title dir's file sizes). Both
/// are best-effort: an unreadable signal contributes 0, not an error — the
/// tracker degrades to whichever signal is available.

// ─── /api/host-net/* (Windows network fixes) ─────────────────────────

#[derive(Debug, Deserialize)]
pub struct OpenSettingsRequest {
    #[serde(default)]
    pub adapter: String,
}

#[derive(Debug, Deserialize)]
pub struct AllowFirewallRequest {
    pub profile: String,
    /// The person said yes in the UI. Without it the engine does nothing.
    #[serde(default)]
    pub confirm: bool,
}

/// The profile to add a rule for, or why the request is refused. Pure, so the "never silently"
/// rule is a tested fact rather than a comment.
fn allow_firewall_decision(req: &AllowFirewallRequest) -> Result<&'static str, &'static str> {
    if !req.confirm {
        return Err("the request was not confirmed by the person");
    }
    crate::win_net::allowed_profile(&req.profile).ok_or("unknown network profile")
}

/// POST /api/host-net/open-settings — opens Windows Settings at the network page (the person
/// changes the category themselves).
async fn host_net_open_settings(Json(req): Json<OpenSettingsRequest>) -> Response<Body> {
    let r =
        tokio::task::spawn_blocking(move || crate::win_net::open_network_settings(&req.adapter))
            .await
            .unwrap_or_else(|e| Err(e.to_string()));
    match r {
        Ok(()) => json_ok(&serde_json::json!({ "ok": true })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

/// POST /api/host-net/allow-firewall — adds an inbound rule for this engine on one network
/// profile through an elevated `netsh` (Windows asks for consent). Refused without `confirm`.
async fn host_net_allow_firewall(Json(req): Json<AllowFirewallRequest>) -> Response<Body> {
    let profile = match allow_firewall_decision(&req) {
        Ok(p) => p,
        Err(why) => return json_err(StatusCode::FORBIDDEN, why),
    };
    let r = tokio::task::spawn_blocking(move || crate::win_net::allow_on_profile(profile))
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
    match r {
        Ok(()) => json_ok(&serde_json::json!({ "ok": true, "profile": profile })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

/// GET /api/pkg/install/sessions — summarise every live install session.
///
/// Read-only diagnostics. `install/status` needs a session id, so a bug
/// report could never show what the console said about an install that the
/// user had already navigated away from — the exact gap that made an
/// "install reported success but the game is broken" report unanswerable.
///
/// Deliberately omits `parts` (host-side absolute paths, which carry the
/// user's account name) and reports only the file names. Everything else here
/// is console-side state the bundle already exposes elsewhere.
async fn install_sessions_handler(State(state): State<PkgInstallStateHandle>) -> Response<Body> {
    let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let summary: Vec<serde_json::Value> = sessions
        .values()
        .map(|s| {
            serde_json::json!({
                "id": s.id,
                "content_id": s.content_id,
                "title": s.title,
                "package_type": s.package_type,
                "total_size": s.total_size,
                "part_names": s
                    .parts
                    .iter()
                    .map(|p| {
                        p.file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default()
                    })
                    .collect::<Vec<_>>(),
                "task_id": s.task_id,
                "err_code": s.err_code,
                "detail": s.detail,
                "cancelled": s.cancelled,
                "created_at_unix": s.created_at_unix,
                "staging_path": s.staging_path,
                "launchable": s.launchable,
                "serve_only": s.serve_only,
                "stalled": s.stalled,
                "accepted_unverified": s.accepted_unverified,
                "requests_served": s.requests_served,
                "bytes_served": s.bytes_served,
                "progress_consumed_bytes": s.progress_consumed_bytes,
                "last_progress_unix": s.last_progress_unix,
            })
        })
        .collect();
    json_ok(&summary)
}

/// Normalize whatever address the caller gave into the console's address as the engine uses
/// it: the host only (`console_addr`), whatever port it arrived on. A session's address is
/// used for every observation it makes (artifact check, free-space, title-dir, Sony log), so it
/// is normalized once, at creation, rather than by each caller.
pub(crate) fn normalize_mgmt_addr(addr: &str) -> String {
    let host = strip_host_port(addr);
    if host.is_empty() {
        return addr.to_string();
    }
    // The console's AVA1 port is the pool's concern; the engine names the host only. A bare
    // IPv6 literal goes back in brackets.
    crate::console_addr(&if host.contains(':') {
        format!("[{host}]")
    } else {
        host
    })
}

/// What a console says about a title. `Unknown` is an unanswered question (console busy, payload
/// too old): never read as "not installed", which is what lets the last resort run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum InstalledState {
    Installed(String),
    Absent,
    Unknown,
}

/// The version is the PS4 form (`01.32`, [`read_installed_app_ver`]).
pub(crate) fn read_installed_state(mgmt_addr: &str, title_id: &str) -> InstalledState {
    use ps5upload_core::diagnostics::{appinfo_query, APPINFO_VERSION_KEYS};
    match appinfo_query(mgmt_addr, title_id, Some(APPINFO_VERSION_KEYS)) {
        Err(_) => InstalledState::Unknown,
        // The helper answers "appinfo.db unreadable" as a reply with `ok: false` and no rows.
        Ok(rows) if !rows.ok || rows.error.is_some() => InstalledState::Unknown,
        // A PS5 title may say only CONTENT_VERSION: installed, with no PS4-form version.
        Ok(rows) if rows.installed_version().is_some() => {
            InstalledState::Installed(rows.app_version().unwrap_or_default())
        }
        Ok(_) => InstalledState::Absent,
    }
}

/// Whether the title's base package (`<root>/user/app/<id>/app.pkg`) is on the internal drive or
/// a connected extended one. `None` when that could not be read, which is never "no".
pub(crate) fn base_package_on_disk(addr: &str, title_id: &str) -> Option<bool> {
    let volumes = ps5upload_core::volumes::list_volumes(addr).ok()?.volumes;
    let roots = std::iter::once(String::new()).chain(
        volumes
            .into_iter()
            .map(|v| v.path)
            .filter(|p| p.starts_with("/mnt/ext")),
    );
    for root in roots {
        let path = format!("{root}/user/app/{title_id}/app.pkg");
        if ps5upload_core::fs_ops::fs_exists(addr, &path).ok()? {
            return Some(true);
        }
    }
    Some(false)
}

/// For a title whose console record could not be read: whether an install may erase an installed
/// copy. No only when its drives were read and have no package of it.
pub(crate) fn may_be_installed(mgmt_addr: &str, title_id: &str) -> bool {
    base_package_on_disk(mgmt_addr, title_id) != Some(false)
}

/// What the wait for an installed base game or add-on found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ArtifactWait {
    /// This package's file is on a drive.
    Landed,
    /// The wait ran out with no sign of it.
    NotSeen,
    /// Nothing to check it against (no title id in the content id).
    CannotTell,
}

/// Wait for a base game's or add-on's package file to appear after the console has all of it.
/// `idle` restarts whenever the title's files grow, or while the console does not answer: both say
/// nothing against the install. Sony preallocates a large file, so this usually ends at once. A
/// ceiling keeps a console that never answers from holding the job for good.
pub(crate) fn wait_for_installed_artifact(
    addr: &str,
    content_id: &str,
    package_type: &str,
    expected_size: u64,
    expected_fingerprint: &str,
    idle: std::time::Duration,
    stop: &dyn Fn() -> bool,
) -> ArtifactWaitReport {
    const CEILING: std::time::Duration = std::time::Duration::from_secs(4 * 60 * 60);
    let title = ps5upload_core::pkg_install::title_id_from_content_id(content_id);
    artifact_wait_loop(
        &mut || {
            observe_artifact(
                addr,
                content_id,
                package_type,
                expected_size,
                expected_fingerprint,
                title.as_deref(),
            )
        },
        idle,
        CEILING,
        ARTIFACT_POLL,
        stop,
    )
}

const ARTIFACT_POLL: std::time::Duration = std::time::Duration::from_secs(5);

/// How long an add-on gets to show up once the console has all of it, while nothing about it
/// grows. An add-on that only unlocks content (#776: 1.2 MB each) leaves no `ac.pkg` under
/// `/user/addcont` at all, so the base game's 4-minute wait at 99% was all it ever got, and then a
/// warning. One with data still restarts the window each time its files grow.
pub(crate) const ADDON_VERIFY_IDLE: std::time::Duration = std::time::Duration::from_secs(60);
/// The longest an add-on's check runs, growing or not.
pub(crate) const ADDON_VERIFY_CEILING: std::time::Duration =
    std::time::Duration::from_secs(20 * 60);

/// The add-on's label: the content id's last part (`EP3969-PPSA11386_00-007FLCOSTUME0001` →
/// `007FLCOSTUME0001`). Sony names the add-on's folders after it.
pub(crate) fn addon_label(content_id: &str) -> Option<String> {
    let label = content_id.trim().splitn(3, '-').nth(2)?;
    (!label.is_empty() && label.chars().all(|c| c.is_ascii_alphanumeric()))
        .then(|| label.to_string())
}

/// Where Sony keeps an installed add-on's metadata, whether or not it carries data:
/// `/user/appmeta/addcont/<title>/<label>` (the folder the dumper copies an add-on's sce_sys
/// from). Not yet measured for an add-on that only unlocks content.
pub(crate) fn addon_appmeta_path(title_id: &str, label: &str) -> String {
    format!("/user/appmeta/addcont/{title_id}/{label}")
}

/// Whether the console holds the add-on's metadata folder.
fn addon_registered(addr: &str, title_id: &str, label: &str) -> bool {
    ps5upload_core::fs_ops::fs_stat(addr, &addon_appmeta_path(title_id, label))
        .is_ok_and(|s| s.kind == "dir")
}

/// Wait for an add-on after the console has all of it: its `ac.pkg` under `/user/addcont`, or its
/// metadata folder under `/user/appmeta/addcont`. Shorter than a game's wait (see
/// [`ADDON_VERIFY_IDLE`]), so an add-on with nothing on a drive ends in a clear message instead of
/// minutes at 99%.
pub(crate) fn wait_for_installed_addon(
    addr: &str,
    content_id: &str,
    package_type: &str,
    expected_size: u64,
    expected_fingerprint: &str,
    stop: &dyn Fn() -> bool,
) -> ArtifactWaitReport {
    let title = ps5upload_core::pkg_install::title_id_from_content_id(content_id);
    let label = addon_label(content_id);
    artifact_wait_loop(
        &mut || {
            let mut o = observe_artifact(
                addr,
                content_id,
                package_type,
                expected_size,
                expected_fingerprint,
                title.as_deref(),
            );
            if !o.matched {
                if let (Some(t), Some(l)) = (title.as_deref(), label.as_deref()) {
                    if addon_registered(addr, t, l) {
                        o.matched = true;
                        o.check = "registered";
                    }
                }
            }
            o
        },
        ADDON_VERIFY_IDLE,
        ADDON_VERIFY_CEILING,
        ARTIFACT_POLL,
        stop,
    )
}

/// One look at the console for an installed package.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ArtifactObservation {
    /// This package is installed.
    pub matched: bool,
    /// Nothing to check it against.
    pub unsupported: bool,
    /// The console answered at all (a silent console says nothing against the install).
    pub answered: bool,
    /// The title's package files, in bytes, all kinds together.
    pub seen_bytes: u64,
    /// What the check found, for the log: `match`, `same_size`, `registered`, `absent`, `different`,
    /// `unsupported`.
    pub check: &'static str,
}

/// A base game's file of exactly this content id and size. Pure.
fn same_game_file(
    artifacts: &[InstalledPkgArtifact],
    content_id: &str,
    package_type: &str,
    size: u64,
) -> bool {
    size > 0
        && !content_id.is_empty()
        && package_kind_for_type(package_type) == "base"
        && artifacts
            .iter()
            .any(|a| a.kind == "base" && a.content_id == content_id && a.size == size)
}

fn observe_artifact(
    addr: &str,
    content_id: &str,
    package_type: &str,
    expected_size: u64,
    expected_fingerprint: &str,
    title: Option<&str>,
) -> ArtifactObservation {
    let (c, seen) = verify_installed_artifact_seen(
        addr,
        content_id,
        package_type,
        expected_size,
        expected_fingerprint,
    );
    // The console has taken all of it by now: the game's own file, of this package's id and size,
    // is it, even where the sampled bytes are not what was served.
    if c == InstalledArtifactCheck::Different
        && seen
            .as_ref()
            .is_some_and(|i| same_game_file(&i.artifacts, content_id, package_type, expected_size))
    {
        return ArtifactObservation {
            matched: true,
            unsupported: false,
            answered: true,
            seen_bytes: 0,
            check: "same_size",
        };
    }
    let check = match c {
        InstalledArtifactCheck::Match => "match",
        InstalledArtifactCheck::Absent => "absent",
        InstalledArtifactCheck::Different => "different",
        InstalledArtifactCheck::Unsupported => "unsupported",
    };
    if matches!(
        c,
        InstalledArtifactCheck::Match | InstalledArtifactCheck::Unsupported
    ) {
        return ArtifactObservation {
            matched: c == InstalledArtifactCheck::Match,
            unsupported: c == InstalledArtifactCheck::Unsupported,
            answered: true,
            seen_bytes: 0,
            check,
        };
    }
    ArtifactObservation {
        matched: false,
        unsupported: false,
        answered: ps5upload_core::volumes::list_volumes(addr).is_ok(),
        // The check above read this title's packages a moment ago: twice per poll doubled
        // the console round trips of a wait that can last an hour.
        seen_bytes: title.map_or(0, |t| {
            seen.filter(|i| i.title_id == t)
                .unwrap_or_else(|| installed_pkg_inventory(addr, t))
                .artifacts
                .iter()
                .map(|a| a.size)
                .sum()
        }),
        check,
    }
}

/// What a wait for an installed package found, and enough about how it went to settle a report
/// from the log alone (#776 had nothing that said what the 99% was waiting for).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ArtifactWaitReport {
    pub outcome: ArtifactWait,
    pub waited_ms: u64,
    pub checks: u32,
    /// The last check's finding (see [`ArtifactObservation::check`]).
    pub last_check: &'static str,
    /// The most bytes of the title's package files seen.
    pub most_seen: u64,
    /// The ceiling ended it, not the idle window.
    pub hit_ceiling: bool,
}

/// The waiting rules, apart from the console so they are tested without one. `idle` restarts
/// whenever the title's files grow, or while the console does not answer; `ceiling` ends it
/// regardless, so a console that never answers cannot hold the job for good.
pub(crate) fn artifact_wait_loop(
    observe: &mut dyn FnMut() -> ArtifactObservation,
    idle: std::time::Duration,
    ceiling: std::time::Duration,
    poll: std::time::Duration,
    stop: &dyn Fn() -> bool,
) -> ArtifactWaitReport {
    let started = std::time::Instant::now();
    let mut idle_from = started;
    let mut most_seen = 0u64;
    let mut checks = 0u32;
    let report = |outcome, checks, last_check, most_seen, hit_ceiling| ArtifactWaitReport {
        outcome,
        waited_ms: started.elapsed().as_millis() as u64,
        checks,
        last_check,
        most_seen,
        hit_ceiling,
    };
    loop {
        let o = observe();
        checks += 1;
        if o.matched {
            return report(ArtifactWait::Landed, checks, o.check, most_seen, false);
        }
        if o.unsupported {
            return report(ArtifactWait::CannotTell, checks, o.check, most_seen, false);
        }
        if !o.answered || o.seen_bytes > most_seen {
            most_seen = most_seen.max(o.seen_bytes);
            idle_from = std::time::Instant::now();
        }
        let hit_ceiling = started.elapsed() >= ceiling;
        if stop() || idle_from.elapsed() >= idle || hit_ceiling {
            return report(
                ArtifactWait::NotSeen,
                checks,
                o.check,
                most_seen,
                hit_ceiling,
            );
        }
        std::thread::sleep(poll);
    }
}

/// Read a title's installed app version (`01.32`): the higher of appinfo.db's `VERSION` and
/// `APP_VER`, since an installed PS4 update raises `VERSION` and leaves `APP_VER` at the base
/// game's (#934). `None` when it cannot be read (title absent, payload too old, console busy).
/// `None` deliberately means "unknown" and never "failed" — see patch_verify, which stays
/// inconclusive on it.
pub(crate) fn read_installed_app_ver(mgmt_addr: &str, title_id: &str) -> Option<String> {
    use ps5upload_core::diagnostics::{appinfo_query, APPINFO_APP_VERSION_KEYS};
    appinfo_query(mgmt_addr, title_id, Some(APPINFO_APP_VERSION_KEYS))
        .ok()?
        .app_version()
}

/// What the wait for a patch to take effect found.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PatchCheck {
    pub verdict: ps5upload_core::patch_verify::PatchVerdict,
    /// The last version read.
    pub after: Option<String>,
    /// The budget ran out with the version still short of the package's. That alone proves
    /// nothing: the console may still be writing it.
    pub timed_out: bool,
}

/// How long a patch gets to show up after the console has it. A patch landed 150 s after the
/// call on hardware, and a multi-GB one is decrypted and written for longer than a small one, so
/// the wait grows with the package (about 50 MiB/s, past a floor that covers the measured case).
pub(crate) fn patch_verify_budget(package_bytes: u64) -> std::time::Duration {
    const FLOOR_SECS: u64 = 240;
    const CEILING_SECS: u64 = 60 * 60;
    let secs = FLOOR_SECS.saturating_add(package_bytes / (50 * 1024 * 1024));
    std::time::Duration::from_secs(secs.min(CEILING_SECS))
}

/// Wait for a patch to take effect, then say whether it did.
///
/// A PS5 install is asynchronous: on hardware the same patch landed 150 s
/// after the call returned. Polling too early is exactly how this bug was
/// twice mis-diagnosed, so this waits, and returns the moment the version
/// moves rather than burning the whole budget on a success.
///
/// `stop` ends the wait early (the user stopped the install).
pub(crate) fn verify_patch_after_install(
    mgmt_addr: &str,
    title_id: &str,
    before: Option<&str>,
    package_app_ver: &str,
    budget: std::time::Duration,
    stop: &dyn Fn() -> bool,
) -> PatchCheck {
    wait_for_patch(
        &|| read_installed_app_ver(mgmt_addr, title_id),
        before,
        package_app_ver,
        budget,
        std::time::Duration::from_secs(10),
        stop,
    )
}

/// [`verify_patch_after_install`] with the read and the step passed in, so the waiting rules are
/// tested without a console.
fn wait_for_patch(
    read: &dyn Fn() -> Option<String>,
    before: Option<&str>,
    package_app_ver: &str,
    budget: std::time::Duration,
    step: std::time::Duration,
    stop: &dyn Fn() -> bool,
) -> PatchCheck {
    use ps5upload_core::patch_verify::{parse_app_ver, verify_patch_applied, PatchVerdict};
    let deadline = std::time::Instant::now() + budget;
    let mut latest: Option<String> = before.map(|s| s.to_string());

    // When the package does not claim a newer version there is no change to
    // wait for. Poll once and report — this also stops an ordinary
    // same-version re-install from sitting here for minutes.
    let expecting_rise = match (
        before.and_then(parse_app_ver),
        parse_app_ver(package_app_ver),
    ) {
        (Some(b), Some(p)) => p > b,
        _ => false,
    };
    if !expecting_rise {
        let after = read().or(latest.clone());
        let verdict = verify_patch_applied(before, after.as_deref(), Some(package_app_ver));
        // A single sample is enough ONLY when it is not claiming a loss.
        // Sony's overwrite removes the old update before writing the new one,
        // so mid-flight the title legitimately reads lower than it started —
        // returning `Regressed` from one poll turns that transient into a
        // reported failure. Observed exactly that way on hardware. Anything
        // that looks like a loss falls through to the wait loop, which only
        // concludes at its deadline.
        if verdict != PatchVerdict::Regressed {
            return PatchCheck {
                verdict,
                after,
                timed_out: false,
            };
        }
        latest = after;
    }

    loop {
        let after = read();
        if after.is_some() {
            latest = after.clone();
        }
        // `Applied` is the ONLY early exit. A reading below where we started
        // is not evidence of loss: Sony's overwrite removes the old update
        // before installing the new one, so a re-apply legitimately reports
        // the base version for a while — observed on hardware as 01.00 with
        // /user/patch/<TID> absent for over a minute, then back to 01.09.
        // Concluding "regressed" from that sample would fail a perfectly good
        // install, which is worse than the silent no-op this exists to catch.
        // Only the deadline decides a failure.
        let verdict = verify_patch_applied(before, latest.as_deref(), Some(package_app_ver));
        // A re-install that claims no rise is over once the title is back where it started.
        if verdict == PatchVerdict::Applied
            || (!expecting_rise && verdict != PatchVerdict::Regressed)
        {
            return PatchCheck {
                verdict,
                after: latest,
                timed_out: false,
            };
        }
        if stop() {
            return PatchCheck {
                verdict: PatchVerdict::Inconclusive,
                after: latest,
                timed_out: false,
            };
        }
        if std::time::Instant::now() >= deadline {
            // A version that has not moved when the wait ends is not a verdict of "did not
            // apply": a large patch may still be writing. A loss is still only ever concluded
            // here, at the end.
            return PatchCheck {
                verdict: match verdict {
                    PatchVerdict::Regressed => PatchVerdict::Regressed,
                    _ => PatchVerdict::Inconclusive,
                },
                after: latest,
                timed_out: true,
            };
        }
        // In slices, so a stop is seen within a moment.
        let wake = std::time::Instant::now() + step;
        while std::time::Instant::now() < wake && !stop() {
            std::thread::sleep(step.min(std::time::Duration::from_millis(250)));
        }
    }
}

/// The DPI wire protocol is one newline-terminated URI in a 4096-byte buffer.
/// Keep URL validation here rather than trusting the UI (the engine is also an
/// HTTP API), and leave room for the newline and terminating NUL.
fn valid_dpi_install_source(source: &str) -> bool {
    if source.is_empty() || source.len() > 4093 || source.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    if source.starts_with('/') {
        return true;
    }
    if source.contains('#') {
        return false;
    }
    match source.parse::<axum::http::Uri>() {
        Ok(uri) => {
            matches!(uri.scheme_str(), Some("http" | "https"))
                && uri.host().is_some_and(|host| !host.is_empty())
        }
        Err(_) => false,
    }
}

// ─── /api/pkg/dpi-direct-install (streaming install beta, #81) ───────

async fn serve_handler(
    State(state): State<PkgInstallStateHandle>,
    // Two path params for the `{session}/{filename}` pattern. The
    // `filename` never participates in authentication (session UUID is the
    // only auth signal). A name ending in `.crc` selects the package's
    // PlayGo CRC table; any other name serves the package itself, keeping
    // the content_id-canonical name Sony's installer cross-checks. It MUST
    // be extracted, or axum returns 500 ErrorMissingPathParams on every
    // fetch and BGFT sees 0x80B22404 PlayGo HTTP 404 (Round-1 v2.16.1 audit).
    AxumPath((session, filename)): AxumPath<(String, String)>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    method: Method,
    headers: HeaderMap,
) -> Response<Body> {
    // axum routes HEAD to the GET handler and strips the body afterwards. A HEAD
    // must not count as delivery: a bare one spans the whole file, and marking
    // that as served would report the install complete and release the session
    // before the console fetched a byte (its real GETs would then get 410).
    let is_head = method == Method::HEAD;
    // Log every PS5-side fetch attempt. Critical for diagnosing the
    // SCE_PLAYGO_ERROR_CORE_HTTP_STATUS_CODE_404_NOT_FOUND (0x80B22404)
    // class of failures: Sony's PlayGo HTTP client got a 404 from us
    // and we need to see exactly what URL/method/range it asked for
    // to figure out why. Captures the Range header and the User-Agent
    // (to identify which Sony component is making the request).
    let range = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("(none)");
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("(none)");
    // 2.2.55: single lock acquisition (was two — one for `contains_key`
    // logging, one for the actual `.get`). Cuts mutex pressure under
    // BGFT's parallel range fetches and removes the small TOCTOU window
    // where the session could be cancelled between the two acquisitions.
    let session_lookup = {
        let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.get(&session).cloned()
    };
    let session_known = session_lookup.is_some();
    // One line per range request (hundreds per install): debug, so it never pushes the
    // warnings out of the log tail.
    crate::log_debug!(
        "pkg-host fetch: session={} name={} known={} peer={} range={:?} user-agent={:?}",
        session,
        filename,
        session_known,
        peer.ip(),
        range,
        ua,
    );
    let session = match session_lookup {
        Some(s) if !s.cancelled => s,
        Some(_) => {
            state
                .serve_log
                .refused(&session, 410, None, std::time::Instant::now());
            return plain_response(StatusCode::GONE, "install session was cancelled");
        }
        None => {
            // A session this server answered before and no longer has (#1060): the PS5 asking
            // for it again is worth a line, at its first refusal and every 50th after.
            if !is_head && state.serve_log.knows(&session) {
                let n = state
                    .serve_log
                    .refused(&session, 404, None, std::time::Instant::now());
                if n == 1 || n % 50 == 0 {
                    crate::log_at!(
                        Warn,
                        "install",
                        "pkg-host: the PS5 asked for session={session} range={range:?}, which this engine no longer serves (404, {n} so far)"
                    );
                }
            }
            return plain_response(StatusCode::NOT_FOUND, "no such install session");
        }
    };

    // Source-address gate (2.9.0). The session UUID is high-entropy and
    // gated everywhere else, but the URL the engine emits to the PS5
    // (`http://{lan-ip}:{port}/pkg-host/{uuid}/file.pkg`) flows over
    // plaintext HTTP. Any host on the LAN that can passively observe
    // the PS5↔engine TCP stream (promiscuous WiFi, ARP-spoof, SOHO
    // router admin) recovers the UUID from the first GET and can then
    // hammer the URL with Range requests and read the whole package.
    //
    // Defense: refuse any source IP that isn't the PS5 the session
    // belongs to. The session records `ps5_mgmt_addr` as `ip:port` at
    // install_start time; we compare the bare IP. Loopback callers are
    // allowed because dev workflows (curl against localhost, MITM
    // proxies running on the same box) need to work for debugging.
    // Strip the port + IPv6 brackets so the bare-IP compare against
    // `peer.ip().to_string()` works for both IPv4 and IPv6. See
    // strip_host_port for details — extracted so the URL-builder above
    // and this gate stay in sync (Round 1 fixed only this site; Round 2
    // caught the URL-builder mirror bug at the same site of truth).
    let console_host = strip_host_port(&session.ps5_mgmt_addr);
    // A peer the operator already declared trusted via PS5UPLOAD_ALLOW_IP is
    // exempt from the source gate. This is what makes a NAT'd deployment work:
    // behind Docker port-mapping (Docker Desktop macOS/Windows) the console's
    // fetch arrives from the gateway address, not its own IP, so the bare-IP
    // compare below would reject every range request. The operator opens the
    // control API to that same gateway with PS5UPLOAD_ALLOW_IP; honouring it
    // here too keeps the two consistent. On a Linux `--network host` box the
    // real console IP is visible and no allowlist entry is needed.
    let peer_trusted =
        peer.ip().is_loopback() || crate::allow_rules_contain(parse_allow_ips_env(), peer.ip());
    if !peer_trusted
        && !session.shared_any
        && !console_host.is_empty()
        && !peer_is_console(&console_host, peer.ip()).await
    {
        crate::log_at!(
            Warn,
            "install",
            "pkg-host fetch REJECTED: peer={} expected={} (is {:?}) session={} \
             (set PS5UPLOAD_ALLOW_IP to this peer if the console is behind NAT)",
            peer.ip(),
            console_host,
            console_addresses_known(&console_host),
            session.id,
        );
        state
            .serve_log
            .refused(&session.id, 403, None, std::time::Instant::now());
        return plain_response(
            StatusCode::FORBIDDEN,
            "pkg-host URL is bound to the PS5 it was issued for",
        );
    }

    // A debug FPKG makes the console ask for `<content-id>.crc` beside the
    // package. Answering that with package bytes failed every such install
    // with 0x80b211cd (#319); serve the real CRC table or a 404 instead.
    //
    // A `.crc` fetch is a different file whose offsets mean nothing against the
    // package, so it must not be counted as transfer progress.
    //
    // The console's USB relay (install::relay) fetches ahead of what the PS5's installer reads, over
    // this link when the adapter's lanes are down: its fetches are a sign of life, never progress.
    // What the installer itself read comes from the relay's own report.
    let counts_as_progress = !crate::pkg_sidecar::is_crc_request(&filename)
        && !headers.contains_key(crate::install::relay::RELAY_HEADER);
    let source = if crate::pkg_sidecar::is_crc_request(&filename) {
        let lookup_session = session.clone();
        let lookup_name = filename.clone();
        match tokio::task::spawn_blocking(move || resolve_crc(&lookup_session, &lookup_name)).await
        {
            Ok(Ok(Some(src))) => src,
            Ok(Ok(None)) => {
                crate::log_at!(Info, "install", 
                    "pkg-host crc: no playgo-chunk.crc in the package or beside it: session={} name={}",
                    session.id,
                    filename,
                );
                return plain_response(
                    StatusCode::NOT_FOUND,
                    "no playgo-chunk.crc for this package",
                );
            }
            Ok(Err(e)) => {
                return plain_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("crc lookup failed: {e}"),
                )
            }
            Err(e) => {
                return plain_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("crc lookup task panicked/cancelled: {e}"),
                )
            }
        }
    } else {
        ServeSource::Package
    };

    let total = source.len(session.total_size);
    let served_session_id = session.id.clone();
    let (start, end) = match parse_range_header(&headers, total) {
        Ok(r) => r,
        // RFC 9110 §15.5.17 requires `Content-Range: bytes */<total>` on a 416
        // so the client can re-derive the real size and retry; a bare 416 just
        // dead-ends Sony's fetch loop.
        Err(_) => {
            if !is_head {
                state
                    .serve_log
                    .refused(&served_session_id, 416, None, std::time::Instant::now());
            }
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, "0")
                .body(Body::empty())
                .unwrap_or_else(builder_failed_response);
        }
    };

    // The body is produced in bounded chunks on a blocking thread, never
    // materialised whole. Sony asks for the trailing metadata of a large
    // package in a single quarter-gigabyte range, so buffering the response
    // would mean allocating that per request (and, across concurrently
    // installing consoles, several times over). Reads stay off the async
    // reactor for the same reason as before: they are synchronous disk (or
    // proxied network) I/O and would otherwise park reactor workers.
    let len = end - start + 1;
    if !is_head {
        let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(active) = sessions.get_mut(&served_session_id) {
            // Every served range is a sign of life; without this the session
            // would age out from under a long transfer.
            active.last_activity_unix = now_unix();
            active.requests_served = active.requests_served.saturating_add(1);
            // Periodic serve-rate line, so the CONSOLE leg is measurable the
            // same way the origin leg is. A "my install is slow" report needs
            // both numbers: a slow origin and a slow console link look
            // identical from the outside and want opposite fixes.
            //
            // Paced by TIME, not by a request count. The previous trigger
            // fired every 512 ranges, but a link install uses 32 MiB windows
            // and serves only ~100 requests for a whole 3 GiB — so on a real
            // 30-minute 1.9 MB/s report it never emitted a single line, which
            // is exactly the case it existed to explain.
            let now_s = now_unix();
            if now_s.saturating_sub(active.last_rate_log_unix) >= SERVE_RATE_LOG_SECS {
                active.last_rate_log_unix = now_s;
                let secs = now_s.saturating_sub(active.created_at_unix).max(1);
                crate::log_at!(Info, "install", 
                    "pkg-host serve rate: session={} served={} of {} bytes over {} requests in {}s = {:.1} MB/s average",
                    active.id,
                    active.bytes_served,
                    active.total_size,
                    active.requests_served,
                    secs,
                    (active.bytes_served as f64) / (secs as f64) / 1_000_000.0,
                );
            }
        }
    }
    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, len.to_string())
        // Validator. ShellCore's downloader only advances to the next chunk
        // against a *cacheable* response: hyper already supplies `Date`, but
        // without `Last-Modified` the fetch loop can stall mid-package (the
        // "install fails halfway" class). The value is deliberately a fixed
        // constant rather than the pkg's mtime so it stays stable across
        // requests, engine restarts and split-part layouts — a validator that
        // changes between two range fetches of the same install looks to the
        // client like the file was replaced underneath it.
        .header(header::LAST_MODIFIED, PKG_HOST_LAST_MODIFIED);

    // Respond 206 + Content-Range whenever the body is a *subset* of the
    // file: there was a Range header, or the body stops short of `total`
    // (`end + 1 < total`). Only a body that covers the whole file gets a bare
    // `200 OK`; a shorter one without Content-Range would make a non-Range
    // consumer treat a truncated package as complete.
    let has_range = headers.contains_key(header::RANGE);
    let is_partial = serve_is_partial(has_range, end, total);
    if is_partial {
        builder = builder.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}"),
        );
    } else {
        builder = builder.status(StatusCode::OK);
    }

    let body = if is_head {
        Body::empty()
    } else {
        let sent = counts_as_progress;
        let seq = state
            .serve_log
            .begin(&served_session_id, start, end, std::time::Instant::now());
        range_body(
            session,
            source,
            start,
            end,
            format!("session={served_session_id} seq={seq} peer={peer}"),
            {
                let state = state.clone();
                let sid = served_session_id.clone();
                move |from, to, read, waited| {
                    note_bytes_sent(&state, &sid, from, to, sent);
                    state.serve_log.chunk(
                        &sid,
                        to - from + 1,
                        read,
                        waited,
                        std::time::Instant::now(),
                    );
                }
            },
            {
                let state = state.clone();
                let sid = served_session_id.clone();
                move |bytes, outcome| note_range_end(&state, &sid, seq, start, end, bytes, outcome)
            },
        )
    };
    builder.body(body).unwrap_or_else(builder_failed_response)
}

/// How much one read of a range response asks for. A package on a saved server is read
/// [`crate::remote::range::READ_AT_ONCE`] at a time: its source splits that into positioned
/// reads that run together, where a megabyte at a time was one read, waited for, then the next,
/// each a round trip to the server. Everything else reads [`PKG_HOST_STREAM_CHUNK`].
fn read_chunk_for(session: &InstallSession, source: &ServeSource) -> u64 {
    match (source, session.remote.as_deref()) {
        (ServeSource::Package, Some(r)) if r.on_server() => crate::remote::range::READ_AT_ONCE,
        _ => PKG_HOST_STREAM_CHUNK,
    }
}

/// Bytes read per chunk while streaming a range response. Small enough that a
/// quarter-gigabyte range costs kilobytes of buffer, large enough that the
/// per-chunk overhead stays negligible against disk and LAN throughput.
const PKG_HOST_STREAM_CHUNK: u64 = 1024 * 1024;

/// Stream `[start, end]` of `source` as a response body.
///
/// The producer runs on a blocking thread and hands chunks to the reactor
/// through a short channel, so a slow console applies backpressure instead of
/// letting the engine read ahead without bound. A read error ends the body
/// early: the headers are already sent by then, so the client sees a truncated
/// response and retries, which is the only signalling HTTP allows at that
/// point.
/// A chunk of a response went out: the only moment it counts. Marking a range when it was asked
/// for called a package complete under a body still in flight, and a 250 MiB footer range on a
/// slow link looked idle for minutes. A long install's session is also saved from here, or its
/// saved last activity stays at its creation and a restart past the idle window drops it.
fn note_bytes_sent(
    state: &PkgInstallStateHandle,
    sid: &str,
    from: u64,
    to: u64,
    counts_as_progress: bool,
) {
    let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_unix();
    if let Some(active) = sessions.get_mut(sid) {
        active.last_activity_unix = now;
        active.bytes_served = active.bytes_served.saturating_add(to - from + 1);
        if counts_as_progress {
            active.transfer.mark(from, to);
            active.transfer_bytes = active.transfer.bytes();
        }
    }
    use std::sync::atomic::Ordering;
    let last = state.sessions_saved_unix.load(Ordering::Relaxed);
    if now.saturating_sub(last) >= SESSION_SAVE_EVERY_SECS {
        state.sessions_saved_unix.store(now, Ordering::Relaxed);
        persist::save(&sessions);
    }
}

/// A range response ended (#1060): kept in the session's serve log, and a read error on this
/// computer written to the install log (at most every `READ_ERROR_LOG_EVERY` per session), since
/// the PS5 only sees a response cut short.
fn note_range_end(
    state: &PkgInstallStateHandle,
    sid: &str,
    seq: u64,
    start: u64,
    end: u64,
    sent: u64,
    outcome: crate::install::serve_log::Outcome,
) {
    let message = match &outcome {
        crate::install::serve_log::Outcome::ReadError(m) => Some(m.clone()),
        _ => None,
    };
    if message
        .as_deref()
        .is_some_and(|m| m.contains("remote fetch failed"))
    {
        let mut ss = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sess) = ss.get_mut(sid) {
            sess.source_failed_at.get_or_insert(start);
        }
    }
    let log_it = state
        .serve_log
        .finish(sid, seq, sent, outcome, std::time::Instant::now());
    if let (true, Some(m)) = (log_it, message) {
        crate::log_at!(
            Warn,
            "install",
            "pkg-host: reading the package failed: session={sid} bytes={start}-{end} after {sent} bytes sent: {m}"
        );
    }
}

/// Calls the range's end callback once, however the producer leaves (a panic reads as the PS5
/// having hung up: the response was cut short either way).
struct RangeEnd<F: FnOnce(u64, crate::install::serve_log::Outcome)> {
    on_end: Option<F>,
    sent: u64,
    outcome: crate::install::serve_log::Outcome,
}

impl<F: FnOnce(u64, crate::install::serve_log::Outcome)> Drop for RangeEnd<F> {
    fn drop(&mut self) {
        if let Some(f) = self.on_end.take() {
            f(
                self.sent,
                std::mem::replace(
                    &mut self.outcome,
                    crate::install::serve_log::Outcome::HungUp,
                ),
            );
        }
    }
}

/// A copy of session `sid` for reading its package outside the lock (the relay's lanes): its files,
/// sizes and link source do not change for the session's life.
pub(crate) fn session_for_reading(
    state: &PkgInstallStateHandle,
    sid: &str,
) -> Option<InstallSession> {
    let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    sessions.get(sid).filter(|s| !s.cancelled).cloned()
}

/// Whether session `sid` is still served (not released, not cancelled).
pub(crate) fn session_live(state: &PkgInstallStateHandle, sid: &str) -> bool {
    let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    sessions.get(sid).is_some_and(|s| !s.cancelled)
}

/// `[start, end]` (inclusive) of a session's package, keeping the last part file open in `open`.
pub(crate) fn read_session_range(
    s: &InstallSession,
    start: u64,
    end: u64,
    open: &mut Option<(usize, std::fs::File)>,
) -> std::io::Result<Vec<u8>> {
    read_split_range_keeping(s, start, end, open)
}

/// The relay fetched `bytes` of session `sid` through a lane: a sign of life and movement (the
/// stall clock), not progress, which is the installer's own reads ([`note_relay_reads`]).
pub(crate) fn note_relay_fetch(state: &PkgInstallStateHandle, sid: &str, bytes: u64) {
    let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = sessions.get_mut(sid) {
        active.last_activity_unix = now_unix();
        active.requests_served = active.requests_served.saturating_add(1);
        active.bytes_served = active.bytes_served.saturating_add(bytes);
    }
}

/// The ranges the PS5's installer has read from the relay (exact, inclusive), as it reported them:
/// the session's delivery coverage. Marking a range twice changes nothing.
pub(crate) fn note_relay_reads(state: &PkgInstallStateHandle, sid: &str, ranges: &[(u64, u64)]) {
    let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = sessions.get_mut(sid) {
        let before = active.transfer.bytes();
        for &(a, b) in ranges {
            if a <= b && b < active.total_size {
                active.transfer.mark(a, b);
            }
        }
        active.transfer_bytes = active.transfer.bytes();
        if active.transfer_bytes != before {
            active.last_activity_unix = now_unix();
        }
    }
}

/// Forget what session `sid` has delivered: the PS5 refused the link it was fetched through (the
/// USB relay's), and the same session is handed to it again by its own link, which must start as a
/// fresh one does (nothing asked for, nothing covered).
pub(crate) fn reset_delivery_counters(state: &PkgInstallStateHandle, sid: &str) {
    let mut sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = sessions.get_mut(sid) {
        active.requests_served = 0;
        active.bytes_served = 0;
        active.transfer = TransferCoverage::new(active.total_size);
        active.transfer_bytes = 0;
    }
}

fn range_body(
    session: InstallSession,
    source: ServeSource,
    start: u64,
    end: u64,
    label: String,
    // (from, to, time reading it here, time waiting for the console to take it)
    on_sent: impl Fn(u64, u64, std::time::Duration, std::time::Duration) + Send + 'static,
    on_end: impl FnOnce(u64, crate::install::serve_log::Outcome) + Send + 'static,
) -> Body {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<axum::body::Bytes, std::io::Error>>(4);
    tokio::task::spawn_blocking(move || {
        use crate::install::serve_log::Outcome;
        // Where this response's time went (#1098), written at debug level when it ends.
        let mut timing = TimingLine {
            label,
            start,
            end,
            t: RangeTiming::new(std::time::Instant::now()),
        };
        let mut done = RangeEnd {
            on_end: Some(on_end),
            sent: 0,
            outcome: Outcome::HungUp,
        };
        let mut cursor = start;
        // The part file being read, kept open from one chunk to the next.
        let mut open = None;
        let chunk = read_chunk_for(&session, &source);
        while cursor <= end {
            let stop = end.min(cursor + chunk - 1);
            let read_at = std::time::Instant::now();
            let read = match &source {
                ServeSource::Package => read_split_range_keeping(&session, cursor, stop, &mut open),
                ServeSource::EmbeddedCrc { offset, .. } => {
                    read_split_range_keeping(&session, offset + cursor, offset + stop, &mut open)
                }
                // A range past the file (an empty one has no byte 0) is an error for this
                // response, not a panic of the task that fills it.
                ServeSource::SiblingCrc(bytes) => bytes
                    .get(cursor as usize..=stop as usize)
                    .map(<[u8]>::to_vec)
                    .ok_or_else(|| {
                        std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "range past the end of the .crc file",
                        )
                    }),
            };
            let read_took = read_at.elapsed();
            timing.t.read(read_took);
            match read {
                Ok(b) => {
                    // Sent a megabyte at a time whatever was read at once, so what is counted
                    // as served stays what the console has been handed.
                    let b = axum::body::Bytes::from(b);
                    let mut at = 0usize;
                    // The read is counted with the first megabyte handed on.
                    let mut read_part = read_took;
                    while at < b.len() {
                        let n = (b.len() - at).min(PKG_HOST_STREAM_CHUNK as usize);
                        // A send error means the console hung up; stop reading. The wait here is
                        // the console not taking what was sent (the channel and the socket full).
                        let send_at = std::time::Instant::now();
                        if tx.blocking_send(Ok(b.slice(at..at + n))).is_err() {
                            return;
                        }
                        let sent_at = std::time::Instant::now();
                        timing.t.handed(n as u64, send_at, sent_at);
                        let from = cursor + at as u64;
                        on_sent(
                            from,
                            from + n as u64 - 1,
                            std::mem::take(&mut read_part),
                            sent_at.saturating_duration_since(send_at),
                        );
                        done.sent += n as u64;
                        at += n;
                    }
                }
                Err(e) => {
                    done.outcome = Outcome::ReadError(e.to_string());
                    let _ = tx.blocking_send(Err(e));
                    return;
                }
            }
            cursor = stop + 1;
        }
        done.outcome = Outcome::Done;
    });
    Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx))
}

/// Where one range response's time went (#1098): reading the package here, waiting for the
/// console to take what was sent (the body channel full means the socket is full: the console is
/// not reading), and the longest single wait. Tells "the PS5 reads slowly" from "we send slowly".
#[derive(Debug, Clone)]
pub(crate) struct RangeTiming {
    begun: std::time::Instant,
    first: Option<std::time::Instant>,
    last: Option<std::time::Instant>,
    bytes: u64,
    chunks: u64,
    read: std::time::Duration,
    wait: std::time::Duration,
    longest_wait: std::time::Duration,
    /// Waits of [`crate::install::serve_log::PAUSE`] or longer.
    pauses: u64,
}

impl RangeTiming {
    pub(crate) fn new(begun: std::time::Instant) -> Self {
        Self {
            begun,
            first: None,
            last: None,
            bytes: 0,
            chunks: 0,
            read: std::time::Duration::ZERO,
            wait: std::time::Duration::ZERO,
            longest_wait: std::time::Duration::ZERO,
            pauses: 0,
        }
    }

    pub(crate) fn read(&mut self, took: std::time::Duration) {
        self.read += took;
    }

    /// `n` bytes handed to the response, the hand-over waited from `asked` to `done`.
    pub(crate) fn handed(&mut self, n: u64, asked: std::time::Instant, done: std::time::Instant) {
        let waited = done.saturating_duration_since(asked);
        self.wait += waited;
        self.longest_wait = self.longest_wait.max(waited);
        if waited >= crate::install::serve_log::PAUSE {
            self.pauses += 1;
        }
        self.first.get_or_insert(done);
        self.last = Some(done);
        self.bytes += n;
        self.chunks += 1;
    }

    /// One log line's worth, measured to `now`.
    pub(crate) fn summary(&self, now: std::time::Instant) -> String {
        let ms = |d: std::time::Duration| d.as_millis();
        let total = now.saturating_duration_since(self.begun);
        let first = self.first.map_or("-".to_string(), |f| {
            ms(f.saturating_duration_since(self.begun)).to_string()
        });
        let secs = total.as_secs_f64().max(0.001);
        format!(
            "{} bytes in {} chunks, {} ms (first chunk at {first} ms), {:.1} MB/s; reading {} ms, waiting for the console {} ms (longest {} ms, {} pauses of 1 s or more)",
            self.bytes,
            self.chunks,
            ms(total),
            self.bytes as f64 / secs / 1_000_000.0,
            ms(self.read),
            ms(self.wait),
            ms(self.longest_wait),
            self.pauses,
        )
    }
}

/// Writes a range response's timing at debug level when the response ends, however it ends.
struct TimingLine {
    label: String,
    start: u64,
    end: u64,
    t: RangeTiming,
}

impl Drop for TimingLine {
    fn drop(&mut self) {
        if self.label.is_empty() {
            return;
        }
        crate::log_debug!(
            "pkg-host range: {} bytes={}-{} ({} asked): {}",
            self.label,
            self.start,
            self.end,
            self.end - self.start + 1,
            self.t.summary(std::time::Instant::now())
        );
    }
}

// ─── helpers ─────────────────────────────────────────────────────────

/// Probe an install-from-a-link URL and read its metadata over byte ranges.
///
/// The package is never downloaded to parse it: `metadata_from_reader` needs
/// only a few ranged reads (envelope, entry table, PARAM.SFO/param.json), all
/// of which the proxy satisfies from its first window. So a 100 GB link is
/// identified in about as long as one HTTP round trip.
async fn resolve_remote_source(
    url: &str,
    req: &InstallStartRequest,
) -> Result<ResolvedSource, String> {
    if req.path.is_some() || req.split_root.is_some() {
        return Err("remote_url cannot be combined with path or split_root".into());
    }
    let owned = url.to_string();
    let insecure_tls = req.insecure_tls;
    // Probe and header-parse are blocking HTTP; keep them off the reactor so
    // concurrent installs for other consoles keep being served.
    let (remote, meta) = tokio::task::spawn_blocking(move || {
        let probe = crate::remote_pkg::RemoteSource::probe_with_options(&owned, insecure_tls)?;
        let remote = Arc::new(
            crate::remote_pkg::RemoteSource::new_with_options(
                owned,
                probe.total_size,
                insecure_tls,
            )
            .with_validators(probe.validators()),
        );
        let read_at = |offset: u64, len: u64| -> Option<Vec<u8>> {
            if len == 0 {
                return Some(Vec::new());
            }
            remote.read_range(offset, offset + len - 1).ok()
        };
        let head = ps5upload_pkg::metadata_from_reader(read_at).ok_or_else(|| {
            "the link does not look like a PS4/PS5 package (no readable PKG header)".to_string()
        })?;
        let fingerprint =
            ps5upload_pkg::package_fingerprint_from_reader(probe.total_size, &read_at)
                .unwrap_or_default();
        Ok::<_, String>((remote, (head, fingerprint, probe)))
    })
    .await
    .map_err(|e| format!("remote package probe task panicked/cancelled: {e}"))??;

    let (head, fingerprint, probe) = meta;
    let total_size = probe.total_size;
    let display_name = if probe.filename.is_empty() {
        head.content_id.clone()
    } else {
        probe.filename.clone()
    };
    let metadata = streamed_metadata(req, head, fingerprint, total_size, &display_name);
    // `parts` stays empty: every range read is proxied, never read off disk.
    Ok((
        vec![],
        vec![],
        total_size,
        metadata,
        Some(Arc::new(RemotePkg::Http(remote))),
    ))
}

/// Metadata for a package that is streamed rather than read off local disk —
/// a link or an SMB file. One copy, because it carries the patch data-loss
/// guard below and two copies would drift. Not Android-gated: the console
/// source (ps5://) serves on every platform.
fn streamed_metadata(
    req: &InstallStartRequest,
    head: ps5upload_pkg::ReaderMetadata,
    fingerprint: String,
    total_size: u64,
    display_name: &str,
) -> PkgMetadata {
    stream_metadata(
        head,
        fingerprint,
        total_size,
        display_name,
        req.package_type_override.clone(),
    )
}

/// Metadata for a package read through ranges rather than from a local file.
fn stream_metadata(
    head: ps5upload_pkg::ReaderMetadata,
    fingerprint: String,
    total_size: u64,
    display_name: &str,
    package_type_override: Option<String>,
) -> PkgMetadata {
    PkgMetadata {
        // No local file exists; the name is for display and logging only.
        path: PathBuf::from(display_name),
        size: total_size,
        kind: ps5upload_pkg::PkgKind::CntContainer,
        authenticity: head.authenticity,
        content_id: head.content_id,
        title: head.title,
        title_id: head.title_id,
        fingerprint,
        // Derive the BGFT type from the package's own category and platform,
        // exactly as the staged path does. Leaving this as the caller's
        // override alone meant a link install fell back to the "PS4GD"
        // default, so a PS5 patch pulled from a URL was typed as a PS4 full
        // game — and the payload recognises a patch only by a type ending in
        // "DP". The data-loss guard therefore never armed on the link path,
        // and a patch shares its base game's content_id: a destructive
        // fallback tier would re-register that id and WIPE the installed
        // base. That is the exact failure the guard was added for, already
        // hardware-confirmed once on the staged path.
        package_type: package_type_override.or_else(|| {
            ps5upload_pkg::package_type_for_category_and_platform(&head.category, &head.platform)
        }),
        category: head.category,
        app_ver: head.app_ver,
        platform: head.platform,
        content_type: 0,
        content_flags: 0,
        icon_png_base64: None,
        warnings: ps5upload_pkg::addon_ids::warning(&head.short_addon_ids)
            .into_iter()
            .collect(),
        short_addon_ids: head.short_addon_ids,
        declared_size: None,
        app_size_gib: head.app_size_gib,
        ac_size_gib: head.ac_size_gib,
    }
}

#[cfg(test)]
mod remote_type_tests {
    /// A link install must derive its BGFT package type from the package,
    /// not fall back to the PS4-full-game default.
    ///
    /// The payload recognises a patch only by a type ending in "DP", and a
    /// patch shares its base game's content_id — so a mistyped patch lets a
    /// destructive fallback tier re-register that id and wipe the installed
    /// base. The staged path derives the type; the link path did not, and
    /// typed every PS5 patch pulled from a URL as "PS4GD".
    #[test]
    fn category_and_platform_decide_the_type_for_every_platform() {
        for (cat, plat, want) in [
            ("gd", "ps5", "PS5GD"),
            ("gp", "ps5", "PS5DP"),
            ("ac", "ps5", "PS5AC"),
            ("gd", "ps4", "PS4GD"),
            ("gp", "ps4", "PS4DP"),
        ] {
            assert_eq!(
                ps5upload_pkg::package_type_for_category_and_platform(cat, plat).as_deref(),
                Some(want),
                "{cat}/{plat}"
            );
        }
    }
}

/// A package on a saved server, opened: the source, its size, its header, its fingerprint and
/// its file name.
pub(crate) type OpenedRemote = (
    Arc<RemotePkg>,
    u64,
    ps5upload_pkg::ReaderMetadata,
    String,
    String,
);

/// [`open_remote_package`]'s answer for a file whose header can't be read.
pub(crate) const NO_PACKAGE_HEADER: &str =
    "that file does not look like a PS4/PS5 package (no readable PKG header)";

/// The file at `remote_path`, and its size: on a saved server, or in an archive on this computer.
async fn open_at(remote_path: &str) -> Result<(RemotePkg, u64), String> {
    if let Some((archive, entry)) = crate::archive_slices::parse_remote(remote_path) {
        let found =
            tokio::task::spawn_blocking(move || crate::archive_slices::find(&archive, &entry));
        let s = found
            .await
            .ok()
            .flatten()
            .ok_or("the package can't be read in its archive any more")?;
        let size = s.size();
        return Ok((RemotePkg::InArchive(s), size));
    }
    let source = open_on_server(remote_path).await?;
    let size = source.total_size();
    // Server host only; the path can name a user's folders.
    crate::log_at!(
        Info,
        "install",
        "remote install: host={} bytes={size}",
        source.host()
    );
    Ok((RemotePkg::Remote(source), size))
}

async fn open_on_server(
    remote_path: &str,
) -> Result<crate::remote::range::RemoteRangeSource, String> {
    let r = crate::remote::pool::global().map_err(|e| e.to_string())?;
    crate::remote::range::RemoteRangeSource::open(
        Arc::clone(&r.pool),
        Arc::clone(&r.store),
        remote_path,
        crate::remote::pool::Backoff::standard(),
    )
    .await
    .map_err(|e| format!("could not open the package on the server: {e}"))
}

/// Whether the file on a saved server that [`open_remote_package`] found no header in is a
/// package that is not whole yet.
pub(crate) async fn remote_unfinished(remote_path: &str) -> Option<ps5upload_pkg::Unfinished> {
    let (source, size) = open_at(remote_path).await.ok()?;
    tokio::task::spawn_blocking(move || {
        let mut f = RemotePkgReader::new(Arc::new(source), size);
        ps5upload_pkg::unfinished_from(&mut f, size, size)
    })
    .await
    .ok()
    .flatten()
}

/// Open a package on a saved server and read its header through ranges.
pub(crate) async fn open_remote_package(remote_path: &str) -> Result<OpenedRemote, String> {
    let (source, total_size) = open_at(remote_path).await?;
    let remote = Arc::new(source);
    let probe = Arc::clone(&remote);
    let (head, fingerprint) = tokio::task::spawn_blocking(move || {
        let read_at = |offset: u64, len: u64| -> Option<Vec<u8>> {
            if len == 0 {
                return Some(Vec::new());
            }
            probe.read_range(offset, offset + len - 1).ok()
        };
        let head = ps5upload_pkg::metadata_from_reader(read_at)
            .ok_or_else(|| NO_PACKAGE_HEADER.to_string())?;
        let fingerprint = ps5upload_pkg::package_fingerprint_from_reader(total_size, &read_at)
            .unwrap_or_default();
        Ok::<_, String>((head, fingerprint))
    })
    .await
    .map_err(|e| format!("remote package probe task panicked/cancelled: {e}"))??;
    let in_archive = crate::archive_slices::parse_remote(remote_path).map(|(_, entry)| entry);
    let name = in_archive.as_deref().unwrap_or(remote_path);
    let name = name.rsplit(['/', '\\']).next().unwrap_or(name).to_string();
    Ok((remote, total_size, head, fingerprint, name))
}

/// The package at `path`, when the install job has opened it already.
fn opened_at(req: &InstallStartRequest, path: &str) -> Option<OpenedRemote> {
    let (at, opened) = req.opened_remote.as_ref()?;
    (at == path).then(|| opened.clone())
}

/// Resolve an install that streams from a package on a saved server.
async fn resolve_remote_fs_source(
    remote_path: &str,
    req: &InstallStartRequest,
) -> Result<ResolvedSource, String> {
    if req.split_root.is_some() || req.remote_url.is_some() {
        return Err("a server path cannot be combined with split_root or remote_url".into());
    }
    // The install job opened it already, to read its header: the same open handle and
    // fingerprint serve the console, rather than a second sign-in, open and sampled read.
    let opened = match opened_at(req, remote_path) {
        Some(o) => o,
        None => open_remote_package(remote_path).await?,
    };
    let (remote, total_size, head, fingerprint, name) = opened;
    let metadata = streamed_metadata(req, head, fingerprint, total_size, &name);
    Ok((vec![], vec![], total_size, metadata, Some(remote)))
}

/// A package already on the console, to be served back to it from here; or one on another PS5,
/// which the install job has opened.
async fn resolve_console_source(
    url: &str,
    req: &InstallStartRequest,
) -> Result<ResolvedSource, String> {
    if let Some((remote, size, head, fingerprint, name)) = opened_at(req, url) {
        let metadata = streamed_metadata(req, head, fingerprint, size, &name);
        return Ok((vec![], vec![], size, metadata, Some(remote)));
    }
    let (host, path) = console_path_url(url)
        .ok_or_else(|| format!("{url} is not a ps5://<console>/<path> location"))?;
    let mgmt = crate::console_addr(&host);
    let (m, p) = (mgmt.clone(), path.clone());
    let size = tokio::task::spawn_blocking(move || remote_pkg_size(&m, &p))
        .await
        .map_err(|e| format!("size task failed: {e}"))?
        .ok_or_else(|| format!("{path} is not on the console"))?;
    let source = Arc::new(RemotePkg::Console(ConsoleFile {
        mgmt,
        path: path.clone(),
        size,
    }));
    let probe = Arc::clone(&source);
    let (head, fingerprint) = tokio::task::spawn_blocking(move || {
        let read_at = |offset: u64, len: u64| -> Option<Vec<u8>> {
            if len == 0 {
                return Some(Vec::new());
            }
            probe.read_range(offset, offset + len - 1).ok()
        };
        let head = ps5upload_pkg::metadata_from_reader(read_at).ok_or_else(|| {
            "that file does not look like a PS4/PS5 package (no readable PKG header)".to_string()
        })?;
        let fingerprint =
            ps5upload_pkg::package_fingerprint_from_reader(size, &read_at).unwrap_or_default();
        Ok::<_, String>((head, fingerprint))
    })
    .await
    .map_err(|e| format!("console package probe task failed: {e}"))??;
    let name = path.rsplit('/').next().unwrap_or(&path).to_string();
    let metadata = streamed_metadata(req, head, fingerprint, size, &name);
    Ok((vec![], vec![], size, metadata, Some(source)))
}

// ─── /api/pkg/remote/probe ───────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct RemoteProbeRequest {
    pub url: String,
    /// Skip the certificate check for this read, as the install it precedes will. A probe
    /// that always verified made "Skip the certificate check" useless: the link was refused
    /// here, before the install it was ticked for ever started.
    #[serde(default)]
    pub insecure_tls: bool,
}

#[derive(Debug, Serialize)]
pub struct RemoteProbeResponse {
    pub total_size: u64,
    pub filename: String,
    pub content_id: String,
    pub title: String,
    pub title_id: String,
    pub category: String,
    pub app_ver: String,
    pub platform: String,
    pub package_type: String,
    pub fingerprint: String,
    /// `param.json`'s `appSizeInGib`, when the package declares one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_size_gib: Option<u64>,
    /// `param.json`'s `acSizeInGib`, when the package declares one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ac_size_gib: Option<u64>,
}

/// Identify a package behind an HTTP(S) link without downloading it.
///
/// Lets the UI show what the link actually is — and reject a share page or a
/// non-package file — before the user commits a multi-hour install. Reads only
/// a few byte ranges (see `resolve_remote_source`).
async fn remote_probe_handler(Json(req): Json<RemoteProbeRequest>) -> Response<Body> {
    let url = req.url.trim().to_string();
    if url.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "url is required");
    }
    if !valid_dpi_install_source(&url) || url.starts_with('/') {
        return json_err(
            StatusCode::BAD_REQUEST,
            "url must be an http(s) package link with no fragment or control characters",
        );
    }
    let probe_req = InstallStartRequest {
        ps5_addr: String::new(),
        // The same certificate choice as the install this read is for.
        insecure_tls: req.insecure_tls,
        path: None,
        split_root: None,
        remote_url: Some(url.clone()),
        package_type_override: None,
        expected_size: None,
        package_fingerprint: None,
        serve_only: true,
        link_only: false,
        opened_remote: None,
    };
    match resolve_remote_source(&url, &probe_req).await {
        Ok((_, _, total_size, meta, _)) => {
            let package_type = meta
                .package_type
                .clone()
                .or_else(|| {
                    ps5upload_pkg::package_type_for_category_and_platform(
                        &meta.category,
                        &meta.platform,
                    )
                })
                .unwrap_or_default();
            json_ok(&RemoteProbeResponse {
                total_size,
                filename: meta
                    .path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_string(),
                content_id: meta.content_id,
                title: meta.title,
                title_id: meta.title_id,
                category: meta.category,
                app_ver: meta.app_ver,
                platform: meta.platform,
                package_type,
                fingerprint: meta.fingerprint,
                app_size_gib: meta.app_size_gib,
                ac_size_gib: meta.ac_size_gib,
            })
        }
        Err(e) => json_err(StatusCode::BAD_GATEWAY, &e),
    }
}

#[derive(Debug, Deserialize)]
pub struct ConsoleProbeRequest {
    /// The console, as the other install routes name it (`host` or `host:port`).
    #[serde(alias = "console", alias = "addr")]
    pub host: String,
    /// Absolute path of a package already on the console.
    pub path: String,
    /// Read the first part of a package in parts with all its parts, as an install on another
    /// PS5 does (`source.other_console` of `/api/pkg/install`): `total_size` is then all of them.
    #[serde(default)]
    pub parts: bool,
}

/// Identify a package that is already on the console (R6, #370): after a RAR's packages are
/// unpacked there, the client reads each one's category and title so a base installs before
/// its patch. Reads only the header ranges, over the helper.
async fn console_probe_handler(Json(req): Json<ConsoleProbeRequest>) -> Response<Body> {
    let host = req.host.trim().to_string();
    let path = req.path.trim().to_string();
    if host.is_empty() || host.contains('/') || !path.starts_with('/') || path.contains('\0') {
        return json_err(
            StatusCode::BAD_REQUEST,
            "host and an absolute console path are required",
        );
    }
    let url = format!("ps5://{host}{path}");
    let opened_remote = if req.parts {
        let (h, p) = (host.clone(), path.clone());
        match tokio::task::spawn_blocking(move || crate::install::other_console::open(&h, &p)).await
        {
            Ok(Ok((_, opened))) => Some((url.clone(), opened)),
            Ok(Err((_, why))) => return json_err(StatusCode::BAD_GATEWAY, &why),
            Err(_) => return json_err(StatusCode::BAD_GATEWAY, "the package was not read"),
        }
    } else {
        None
    };
    let probe_req = InstallStartRequest {
        ps5_addr: String::new(),
        insecure_tls: false,
        path: None,
        split_root: None,
        remote_url: None,
        package_type_override: None,
        expected_size: None,
        package_fingerprint: None,
        serve_only: true,
        link_only: false,
        opened_remote,
    };
    match resolve_console_source(&url, &probe_req).await {
        Ok((_, _, total_size, meta, _)) => {
            let package_type = meta
                .package_type
                .clone()
                .or_else(|| {
                    ps5upload_pkg::package_type_for_category_and_platform(
                        &meta.category,
                        &meta.platform,
                    )
                })
                .unwrap_or_default();
            json_ok(&RemoteProbeResponse {
                total_size,
                filename: path.rsplit('/').next().unwrap_or("").to_string(),
                content_id: meta.content_id,
                title: meta.title,
                title_id: meta.title_id,
                category: meta.category,
                app_ver: meta.app_ver,
                platform: meta.platform,
                package_type,
                fingerprint: meta.fingerprint,
                app_size_gib: meta.app_size_gib,
                ac_size_gib: meta.ac_size_gib,
            })
        }
        Err(e) => json_err(StatusCode::BAD_GATEWAY, &e),
    }
}

type ResolvedSource = (
    Vec<PathBuf>,
    Vec<u64>,
    u64,
    PkgMetadata,
    Option<Arc<RemotePkg>>,
);

async fn resolve_parts_and_meta(req: &InstallStartRequest) -> Result<ResolvedSource, String> {
    if let Some(url) = req.remote_url.as_deref().filter(|u| !u.is_empty()) {
        return resolve_remote_source(url, req).await;
    }
    if let Some(p) = req
        .path
        .as_deref()
        .filter(|p| crate::remote::path::is_remote(p))
    {
        return resolve_remote_fs_source(p, req).await;
    }
    if let Some(p) = req.path.as_deref().filter(|p| p.starts_with("ps5://")) {
        return resolve_console_source(p, req).await;
    }
    // The two `parse_*` calls open and read .pkg / split-part headers (and stat
    // each split part) from disk. On a cold or network-hosted pkg that's
    // blocking I/O; run it OFF the async reactor so concurrent install-starts
    // across consoles can't park reactor worker threads. (Mirrors parse_handler.)
    //
    // A package on this computer may have been renamed in place (`pkg_name_api`): a rename
    // that runs now refuses the install, and one a crash interrupted is undone before the
    // package is read, so the console is never served it half changed.
    if let Some(p) = &req.split_root {
        let p = p.clone();
        let m: SplitPkgMetadata = tokio::task::spawn_blocking(move || {
            let path = std::path::Path::new(&p);
            crate::image_edit_in_place::before_open(path)?;
            parse_split_pkg(path).map_err(|e| format!("{e}"))
        })
        .await
        .map_err(|e| format!("split pkg parse task panicked/cancelled: {e}"))??;
        Ok((m.parts, m.part_sizes, m.total_size, m.head, None))
    } else if let Some(p) = &req.path {
        let p = p.clone();
        let meta = tokio::task::spawn_blocking(move || {
            let path = std::path::Path::new(&p);
            crate::image_edit_in_place::before_open(path)?;
            parse_pkg(path).map_err(|e| format!("{e}"))
        })
        .await
        .map_err(|e| format!("pkg parse task panicked/cancelled: {e}"))??;
        let size = meta.size;
        Ok((vec![meta.path.clone()], vec![size], size, meta, None))
    } else {
        Err("either `path` or `split_root` is required".into())
    }
}

/// Fixed `Last-Modified` validator for every pkg-host response. Constant on
/// purpose: see the header comment in `serve_handler`.
const PKG_HOST_LAST_MODIFIED: &str = "Wed, 01 Jan 2025 00:00:00 GMT";

/// Decide whether a pkg-host response must be `206 Partial Content` (with a
/// `Content-Range`) rather than a bare `200 OK`. True when the client sent a
/// Range header, OR when the served body covers less than the whole file
/// (`end + 1 < total`) — the latter happens on a bare GET whose body the
/// 16 MiB cap trimmed. Without the second case a plain GET on a >16 MiB pkg
/// returned `200 OK` for a truncated body, so any non-Range consumer treated
/// an incomplete package as complete.
fn serve_is_partial(has_range: bool, end: u64, total: u64) -> bool {
    has_range || end + 1 < total
}

/// Map a Range request to (start, end) inclusive over the total size.
/// We support `bytes=N-M` and `bytes=N-` only — Sony BGFT only sends
/// those forms in practice. Out-of-bounds and inverted ranges are
/// rejected; over-large ranges are trimmed to the per-response cap so
/// a malicious large-range request can't OOM the engine.
fn parse_range_header(headers: &HeaderMap, total: u64) -> Result<(u64, u64), ()> {
    let h = match headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        Some(s) => s,
        None => {
            // No Range header — serve the whole file. The body is streamed in
            // bounded chunks, so size is not a memory concern.
            return Ok((0, total.saturating_sub(1)));
        }
    };
    let after = h.strip_prefix("bytes=").ok_or(())?;
    let (s, e) = after.split_once('-').ok_or(())?;
    // Support suffix-range `bytes=-N` (last N bytes) per RFC 9110 §14.1.2.
    // BGFT doesn't use this, but spec-compliant clients (curl) do.
    let (start, end) = if s.is_empty() {
        let suffix: u64 = e.parse().map_err(|_| ())?;
        let start = total.saturating_sub(suffix);
        (start, total.saturating_sub(1))
    } else {
        let start: u64 = s.parse().map_err(|_| ())?;
        let end: u64 = if e.is_empty() {
            total.saturating_sub(1)
        } else {
            e.parse().map_err(|_| ())?
        };
        (start, end)
    };
    if start > end || start >= total {
        return Err(());
    }
    // RFC 9110 §14.1.2: a range that starts inside the file is satisfiable even
    // when its end runs past it — clamp rather than reject. Sony's installer asks
    // for whole 64 KiB blocks, so the last block of every package whose size is
    // not a multiple of 64 KiB arrives with `end >= total`; rejecting it with a
    // 416 aborted the install (0x80b22416) on packages Sony's own installer
    // accepts.
    let end = end.min(total - 1);
    // NOTE: ranges are NEVER truncated. We used to trim anything over 16 MiB
    // and let the client ask for the rest, which is legal HTTP but broke every
    // large install: Sony reads a package's trailing metadata in ONE request
    // whose size scales with the package, and it does not re-request the tail
    // it did not get. Measured in user bug reports — a 121 GB FF16 asked for a
    // single 249.6 MiB range and was refused with 0x80b211cd right after we
    // answered with 16 MiB; another report truncated 718 requests (largest
    // 39 MiB). Small packages never hit the cap, which is exactly why installs
    // "worked with small files and failed with big ones". The body is streamed
    // now, so a large range costs bounded memory rather than its full size.
    Ok((start, end))
}

/// What a `/pkg-host/{session}/{filename}` request resolves to.
enum ServeSource {
    /// The package itself (every non-`.crc` filename, as before).
    Package,
    /// `playgo-chunk.crc` stored inside the package's trailing ZIP.
    EmbeddedCrc { offset: u64, len: u64 },
    /// A `<name>.crc` file sitting next to the package on this host.
    SiblingCrc(Arc<Vec<u8>>),
}

impl ServeSource {
    fn len(&self, package_size: u64) -> u64 {
        match self {
            ServeSource::Package => package_size,
            ServeSource::EmbeddedCrc { len, .. } => *len,
            ServeSource::SiblingCrc(bytes) => bytes.len() as u64,
        }
    }
}

/// Largest sibling `.crc` we read into memory. A 200 GB package needs 12 MiB.
const SIBLING_CRC_MAX_BYTES: u64 = 64 * 1024 * 1024;

/// Resolve a `.crc` request: the member inside the package wins (it is the one
/// the package was finalized with), then a sibling file, else `None` (404).
fn resolve_crc(session: &InstallSession, filename: &str) -> std::io::Result<Option<ServeSource>> {
    let located = crate::pkg_sidecar::locate_playgo_crc(session.total_size, |off, n| {
        // read_split_range is inclusive and cannot express an empty range.
        if n == 0 {
            return Ok(Vec::new());
        }
        read_split_range(session, off, off + n - 1)
    })?;
    if let Some((offset, len)) = located {
        return Ok(Some(ServeSource::EmbeddedCrc { offset, len }));
    }
    // `:` too: on Windows `C:x.crc` is a file on another drive and `x.crc:s` a stream.
    let plain_name = !filename.is_empty()
        && filename != ".crc"
        && !filename.contains(['/', '\\', ':', '\0'])
        && !filename.contains("..");
    if !plain_name {
        return Ok(None);
    }
    let Some(dir) = session.parts.first().and_then(|p| p.parent()) else {
        return Ok(None);
    };
    let candidate = dir.join(filename);
    match std::fs::metadata(&candidate) {
        // An empty file is no `.crc` (and has no byte range to serve): the same 404 as none.
        Ok(m) if m.is_file() && m.len() > 0 && m.len() <= SIBLING_CRC_MAX_BYTES => {
            let bytes = std::fs::read(&candidate)?;
            Ok((!bytes.is_empty()).then(|| ServeSource::SiblingCrc(Arc::new(bytes))))
        }
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Read a byte range `[start, end]` (inclusive) from the split-pkg
/// part list, crossing part boundaries as needed.
fn read_split_range(s: &InstallSession, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    read_split_range_keeping(s, start, end, &mut None)
}

/// [`read_split_range`] for a caller that reads one range after another (a response body, a
/// megabyte at a time): the part file it read last stays open in `open`. Opening the file anew
/// for every megabyte cost a 100 GB install a hundred thousand opens, each of which a virus
/// scanner on Windows looks at. The same goes for the volume of an archive a package lies in.
fn read_split_range_keeping(
    s: &InstallSession,
    start: u64,
    end: u64,
    open: &mut Option<(usize, std::fs::File)>,
) -> std::io::Result<Vec<u8>> {
    // Install-from-a-link: there is no local file, so the range is satisfied
    // from the origin (many connections at once, short in-memory window
    // cache). Everything downstream — 206/Content-Range, the transfer
    // coverage map, cancel — is identical to a local stream install.
    if let Some(remote) = &s.remote {
        let bytes = remote.read_range_keeping(start, end, open)?;
        // Overlap the NEXT window's origin fetch with serving this one. Without
        // it the proxy only ever pulls as fast as the console consumes, because
        // every window is faulted in on demand and the console blocks while it
        // is fetched. See RemoteSource::prefetch_after.
        //
        // Deliberately only here, not on the header-probe read_range above: that
        // one reads a small fixed range once to identify the package, and a
        // readahead after it would pull a whole window the install may never ask
        // for.
        RemotePkg::prefetch_after(remote, end);
        return Ok(bytes);
    }
    let want_len = usize::try_from(end - start + 1).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "range too large for usize",
        )
    })?;
    let mut out = Vec::with_capacity(want_len);
    let mut cursor = start;

    // Find the part containing `cursor` and stream until we've covered
    // the requested range. Read in capped chunks to avoid huge buffers
    // on a single call.
    let mut prefix = 0u64;
    for (i, part_size) in s.part_sizes.iter().enumerate() {
        let part_end = prefix.checked_add(*part_size).ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "part size overflow")
        })?;
        if cursor < part_end {
            let local_start = cursor - prefix;
            let want_end_global = end.min(part_end - 1);
            let local_end = want_end_global - prefix;
            let take = local_end - local_start + 1;
            let take_usize = usize::try_from(take).map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "take too large for usize")
            })?;

            let mut f = match open.take() {
                Some((part, f)) if part == i => f,
                _ => std::fs::File::open(&s.parts[i])?,
            };
            f.seek(SeekFrom::Start(local_start))?;
            // Read directly into `out`'s tail to avoid a double allocation
            // (previously allocated `chunk` + `out.extend_from_slice`, using
            // twice the chunk size per read).
            let old_len = out.len();
            out.resize(old_len + take_usize, 0);
            f.read_exact(&mut out[old_len..])?;
            *open = Some((i, f));

            cursor = want_end_global + 1;
            if cursor > end {
                break;
            }
        }
        prefix = part_end;
    }
    Ok(out)
}

/// Pick the LAN IP this host presents to the given PS5 host. Works
/// across multi-NIC machines by asking the OS what local IP it would
/// use to send a packet to the PS5 — that's the right one to give to
/// BGFT in the install URL.
/// The PS5UPLOAD_ALLOW_IP peers, parsed once. The pkg-host source gate is hit
/// by hundreds of Range requests per install, so cache rather than re-parse the
/// env on each. The value is fixed at process start (set by the container/host
/// launcher), so a OnceLock snapshot is correct.
pub(crate) fn parse_allow_ips_env() -> &'static [crate::AllowRule] {
    static ALLOW: std::sync::OnceLock<Vec<crate::AllowRule>> = std::sync::OnceLock::new();
    ALLOW.get_or_init(|| {
        crate::parse_allow_ips(&std::env::var("PS5UPLOAD_ALLOW_IP").unwrap_or_default())
    })
}

/// How long an answer about a console's name is used before it is looked up again.
const CONSOLE_NAME_TTL: std::time::Duration = std::time::Duration::from_secs(30);

type ConsoleNames = HashMap<String, (std::time::Instant, Vec<IpAddr>)>;

/// A console added by name (`ps5.local`, a DNS name): the addresses that name last resolved to.
fn console_names() -> &'static Mutex<ConsoleNames> {
    static NAMES: std::sync::OnceLock<Mutex<ConsoleNames>> = std::sync::OnceLock::new();
    NAMES.get_or_init(Mutex::default)
}

/// The address a console was given as, when it was given as one. A zone (`fe80::1%en0`) is not
/// part of the address a peer shows up with.
fn console_ip_literal(host: &str) -> Option<IpAddr> {
    host.split('%').next()?.parse().ok()
}

/// `peer` is one of `console`'s addresses. A v4 peer reaching a dual-stack socket shows up as
/// `::ffff:a.b.c.d`.
fn peer_matches(peer: IpAddr, console: &[IpAddr]) -> bool {
    let peer = peer.to_canonical();
    console.iter().any(|ip| ip.to_canonical() == peer)
}

/// What a console's name is known to resolve to right now, for the log.
fn console_addresses_known(host: &str) -> Vec<IpAddr> {
    if let Some(ip) = console_ip_literal(host) {
        return vec![ip];
    }
    console_names()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(host)
        .map(|(_, ips)| ips.clone())
        .unwrap_or_default()
}

/// Whether `peer` is the console a session was made for. A session keeps the address as the
/// client gave it, and the app accepts a name: comparing that text with the peer's IP refused
/// every fetch from a console added as `ps5.local`, which then read as "the PS5 never reached
/// this computer". A name is looked up as it is when the install URL is built, and the answer is
/// kept briefly: the console asks for hundreds of ranges per install.
async fn peer_is_console(host: &str, peer: IpAddr) -> bool {
    if let Some(ip) = console_ip_literal(host) {
        return peer_matches(peer, &[ip]);
    }
    let fresh = console_names()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(host)
        .filter(|(at, _)| at.elapsed() < CONSOLE_NAME_TTL)
        .map(|(_, ips)| peer_matches(peer, ips));
    if let Some(answer) = fresh {
        return answer;
    }
    let name = host.to_string();
    let looked_up = tokio::task::spawn_blocking(move || {
        use std::net::ToSocketAddrs;
        format!("{name}:1")
            .to_socket_addrs()
            .map(|a| a.map(|s| s.ip()).collect::<Vec<IpAddr>>())
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();
    let mut names = console_names().lock().unwrap_or_else(|e| e.into_inner());
    // A lookup that failed (a hiccup in mDNS, say) keeps what was known, so one failure does not
    // cut off an install that is running.
    let known = match names.get(host) {
        Some((_, ips)) if looked_up.is_empty() => ips.clone(),
        _ => looked_up,
    };
    let answer = peer_matches(peer, &known);
    names.insert(host.to_string(), (std::time::Instant::now(), known));
    answer
}

/// The console's address: as given, or what its name resolves to (an IPv4 address when it has
/// one, as the helper listens on IPv4).
pub(crate) fn console_ip_for(ps5_host: &str) -> std::io::Result<IpAddr> {
    use std::net::ToSocketAddrs;
    let host = ps5_host.trim_matches(|c| c == '[' || c == ']');
    if let Some(ip) = console_ip_literal(host) {
        return Ok(ip);
    }
    let found: Vec<IpAddr> = (host, 1).to_socket_addrs()?.map(|a| a.ip()).collect();
    found
        .iter()
        .find(|ip| ip.is_ipv4())
        .or(found.first())
        .copied()
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "the console's name has no address",
            )
        })
}

pub fn lan_ip_for_ps5(ps5_host: &str) -> std::io::Result<IpAddr> {
    // The console's address first, so the socket is of its family: an IPv4 socket cannot
    // "connect" to an IPv6 console, and `host:1` does not even parse for a bare IPv6 address
    // (a stream install to such a console failed with "could not determine local LAN IP").
    let target = std::net::SocketAddr::new(console_ip_for(ps5_host)?, 1);
    let any = if target.is_ipv6() {
        std::net::SocketAddr::new(IpAddr::V6(std::net::Ipv6Addr::UNSPECIFIED), 0)
    } else {
        std::net::SocketAddr::new(IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED), 0)
    };
    let sock = std::net::UdpSocket::bind(any)?;
    // UDP "connect" doesn't actually send anything — it just sets the
    // peer for routing-table lookup, so local_addr() returns the IP
    // the OS would use. Port number is arbitrary.
    sock.connect(target)?;
    Ok(sock.local_addr()?.ip())
}

/// This computer's address a console was found to reach when it could not reach the one the
/// routing table names (`install::reach`): a second adapter on the console's network. Kept for
/// the life of the engine and checked again before every stream install.
fn reachable_hosts() -> &'static Mutex<HashMap<String, IpAddr>> {
    static HOSTS: std::sync::OnceLock<Mutex<HashMap<String, IpAddr>>> = std::sync::OnceLock::new();
    HOSTS.get_or_init(Mutex::default)
}

/// Records (or, with `None`, forgets) the address `ps5_addr`'s console reaches this computer on.
pub(crate) fn set_reachable_host(ps5_addr: &str, host: Option<IpAddr>) {
    let key = strip_host_port(ps5_addr).to_ascii_lowercase();
    let mut hosts = reachable_hosts().lock().unwrap_or_else(|e| e.into_inner());
    match host {
        Some(ip) => {
            hosts.insert(key, ip);
        }
        None => {
            hosts.remove(&key);
        }
    }
}

fn reachable_host(ps5_host: &str) -> Option<IpAddr> {
    let hosts = reachable_hosts().lock().unwrap_or_else(|e| e.into_inner());
    hosts.get(&ps5_host.to_ascii_lowercase()).copied()
}

/// Whether `PS5UPLOAD_PKG_HOST_IP` pins the address consoles are given.
pub(crate) fn pkg_host_ip_pinned() -> bool {
    std::env::var("PS5UPLOAD_PKG_HOST_IP").is_ok_and(|v| !v.trim().is_empty())
}

/// True when this engine runs in a container. The one test for it: the images set
/// `PS5UPLOAD_DOCKER=1` (which is all that containerd or Kubernetes leave to go by), Docker leaves
/// `/.dockerenv`, and Podman `/run/.containerenv`.
pub(crate) fn in_container() -> bool {
    std::env::var("PS5UPLOAD_DOCKER").is_ok_and(|v| !v.is_empty() && v != "0")
        || std::path::Path::new("/.dockerenv").exists()
        || std::path::Path::new("/run/.containerenv").exists()
}

/// True in a container that will hand the PS5 an address it cannot reach: no
/// `PS5UPLOAD_PKG_HOST_IP` pin, and the routing guess lands on a container
/// bridge address (Docker's 172.16.0.0/12, Podman's 10.88.0.0/16) or Docker
/// Desktop's own virtual machine (192.168.65.0/24) rather than the host's LAN
/// IP. With `--network host` on Linux the guess is the real LAN IP and this is
/// false; Docker Desktop (Mac, Windows) runs containers in a virtual machine,
/// so even its host networking finds only the VM's address.
pub(crate) fn bridged_container_without_pkg_host_ip() -> bool {
    if !in_container() {
        return false;
    }
    if std::env::var("PS5UPLOAD_PKG_HOST_IP").is_ok_and(|v| !v.trim().is_empty()) {
        return false;
    }
    // UDP connect sends nothing; any private LAN address works as a target.
    lan_ip_for_ps5("192.168.0.1").is_ok_and(is_container_bridge_ip)
}

/// An address only the container (or Docker Desktop's virtual machine) has: Docker's bridges
/// (172.16.0.0/12), Podman's (10.88.0.0/16), Docker Desktop's VM (192.168.65.0/24). Only asked
/// inside a container.
pub(crate) fn is_container_bridge_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 10 && o[1] == 88)
                || (o[0] == 192 && o[1] == 168 && o[2] == 65)
        }
        IpAddr::V6(_) => false,
    }
}

/// Build the engine's `/pkg-host/{session}/{filename}` URL as the PS5
/// will fetch it. Picks the LAN IP this host presents to the PS5 (multi-
/// NIC safe), stamps the engine port, and canonicalises the filename
/// from the pkg's content_id so Sony's installer header cross-check
/// passes. Returns an Err with a human-readable cause when the LAN IP
/// can't be determined (e.g. PS5 host unresolvable).
///
/// Shared by the regular install-start flow (which embeds the URL in
/// the BGFT register request) and the direct/streaming install flow
/// (which hands the URL to the DPI daemon instead of a local path).
pub(crate) fn pkg_host_url_for(
    ps5_addr: &str,
    session_id: &str,
    content_id: &str,
) -> std::io::Result<String> {
    let origin = engine_origin_for_ps5(ps5_addr)?;
    let url_filename = pkg_url_filename(content_id);
    Ok(format!("{origin}/pkg-host/{session_id}/{url_filename}"))
}

/// `http://<ip>:<port>` of this engine as the PS5 reaches it. See
/// `pkg_host_url_for` for how the IP is chosen and when it must be pinned.
pub(crate) fn engine_origin_for_ps5(ps5_addr: &str) -> std::io::Result<String> {
    let ps5_host_only = strip_host_port(ps5_addr);
    // PS5UPLOAD_PKG_HOST_IP lets a deployment pin the IP the console fetches
    // from, overriding the routing-table guess. Required whenever the engine
    // can't see a console-reachable source IP for itself — most importantly a
    // container on Docker Desktop (macOS/Windows), where the daemon runs in a
    // VM and `lan_ip_for_ps5` returns the container's NAT address that the PS5
    // can't route back to. Set it to the HOST's LAN IP (the one the PS5 reaches
    // the published port on). Ignored when empty/unset.
    let local_ip = match std::env::var("PS5UPLOAD_PKG_HOST_IP") {
        Ok(v) if !v.trim().is_empty() => v.trim().parse::<IpAddr>().map_err(|e| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("PS5UPLOAD_PKG_HOST_IP='{v}' is not a valid IP: {e}"),
            )
        })?,
        // An address the console was found to reach wins over the routing table's guess.
        _ => match reachable_host(&ps5_host_only) {
            Some(ip) => ip,
            None => lan_ip_for_ps5(&ps5_host_only)?,
        },
    };
    // PS5UPLOAD_PKG_HOST_PORT is the same pin for the port: a container published on another host
    // port (`-p 8080:19113`) listens on 19113 inside, and the PS5 can only reach it on 8080.
    let host_port = match std::env::var("PS5UPLOAD_PKG_HOST_PORT") {
        Ok(v) if !v.trim().is_empty() => v.trim().parse::<u16>().map_err(|e| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("PS5UPLOAD_PKG_HOST_PORT='{v}' is not a valid port: {e}"),
            )
        })?,
        _ => std::env::var("PS5UPLOAD_ENGINE_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(19113),
    };
    // An IPv6 address needs its brackets, or the port reads as part of it.
    Ok(if local_ip.is_ipv6() {
        format!("http://[{local_ip}]:{host_port}")
    } else {
        format!("http://{local_ip}:{host_port}")
    })
}

// ─── Short aliases for over-long install links ───────────────────────

/// Longest install source the PS5's installer accepts, in bytes.
///
/// Hardware-measured on FW 5.10 by binary search: 127 accepted, 128 refused
/// with 0x80A30003 (SCE_APP_INSTALLER_ERROR_PARAM) — a 128-byte buffer. An
/// ordinary library link is longer than that (a 139-character one was
/// refused), which is why "let the PS5 download it" failed for them.
pub const MAX_INSTALL_SOURCE_LEN: usize = 127;

/// How long an alias lives after its last use. An install re-resolves the
/// alias on every range request, so an active one never expires.
const LINK_ALIAS_TTL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

struct LinkAlias {
    url: String,
    last_used: std::time::Instant,
}

fn link_aliases() -> &'static Mutex<HashMap<String, LinkAlias>> {
    static ALIASES: std::sync::OnceLock<Mutex<HashMap<String, LinkAlias>>> =
        std::sync::OnceLock::new();
    ALIASES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The alias id for `url`, reusing an existing one for the same link.
fn link_alias_id_for(url: &str) -> String {
    let mut map = link_aliases().lock().unwrap_or_else(|e| e.into_inner());
    let now = std::time::Instant::now();
    map.retain(|_, a| now.duration_since(a.last_used) < LINK_ALIAS_TTL);
    if let Some((id, a)) = map.iter_mut().find(|(_, a)| a.url == url) {
        a.last_used = now;
        return id.clone();
    }
    // 96 random bits: an alias is reachable off-loopback, so it must not be
    // guessable — though even a guessed one only redirects to a link this
    // user registered through the loopback-only API.
    let id = uuid::Uuid::new_v4().simple().to_string()[..24].to_string();
    map.insert(
        id.clone(),
        LinkAlias {
            url: url.to_string(),
            last_used: now,
        },
    );
    id
}

fn link_alias_target(id: &str) -> Option<String> {
    let mut map = link_aliases().lock().unwrap_or_else(|e| e.into_inner());
    let a = map.get_mut(id)?;
    a.last_used = std::time::Instant::now();
    Some(a.url.clone())
}

/// A short URL the PS5 can be given in place of `url`, or `None` when `url`
/// already fits.
///
/// The console's installer follows HTTP redirects — hardware-verified: handed
/// a 33-character URL that redirected to a 182-character one, it installed a
/// package in about 3 s. So the alias keeps "let the PS5 download it" direct:
/// the package bytes still flow from the link to the console. The cost is
/// that the console re-resolves the alias on every range request (measured:
/// one redirect per request), so this computer has to stay reachable until
/// the install finishes, answering tiny redirects.
pub(crate) fn shorten_for_installer(ps5_addr: &str, url: &str) -> std::io::Result<Option<String>> {
    if url.starts_with('/') || url.len() <= MAX_INSTALL_SOURCE_LEN {
        return Ok(None);
    }
    let origin = engine_origin_for_ps5(ps5_addr)?;
    let id = link_alias_id_for(url);
    let short = format!("{origin}/pkg-host/link/{id}.pkg");
    if short.len() > MAX_INSTALL_SOURCE_LEN {
        return Err(std::io::Error::other(format!(
            "even the shortened link is {} characters (limit {MAX_INSTALL_SOURCE_LEN})",
            short.len()
        )));
    }
    Ok(Some(short))
}

/// GET/HEAD /pkg-host/link/{id}.pkg — redirect to the link the alias stands for.
async fn link_redirect_handler(AxumPath(file): AxumPath<String>) -> Response<Body> {
    let id = file.strip_suffix(".pkg").unwrap_or(&file);
    match link_alias_target(id) {
        Some(url) => Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, url)
            .header(header::CONTENT_LENGTH, "0")
            .body(Body::empty())
            .unwrap_or_else(builder_failed_response),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::empty())
            .unwrap_or_else(builder_failed_response),
    }
}

/// Last-ditch fallback when a `Response::builder()` chain fails. The
/// builders in this file only set statically valid headers, so this is
/// unreachable in practice — but one engine process serves every
/// console, and a panic in a response builder would kill all of their
/// transfers, so fail soft with a bare 500 instead of unwrapping.
fn builder_failed_response(e: axum::http::Error) -> Response<Body> {
    let mut resp = Response::new(Body::from(format!("response build failed: {e}")));
    *resp.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
    resp
}

fn json_ok<T: Serialize>(v: &T) -> Response<Body> {
    let body = serde_json::to_vec(v).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .unwrap_or_else(builder_failed_response)
}

fn json_err(status: StatusCode, msg: &str) -> Response<Body> {
    let body = serde_json::json!({ "error": msg }).to_string();
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .unwrap_or_else(builder_failed_response)
}

fn plain_response(status: StatusCode, msg: &str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Body::from(msg.to_string()))
        .unwrap_or_else(builder_failed_response)
}

/// `ip:port` → `ip`, `[v6]:port` → bare `v6`: the form `peer.ip().to_string()` prints, which the
/// source-IP gate and the install URL builder compare against. One implementation, in core.
pub(crate) use ps5upload_core::events::console_host as strip_host_port;

/// Derive the URL filename component for a hosted pkg, preferring the
/// pkg's canonical content_id (Sony cross-checks the URL filename
/// against the pkg header on register). Falls back to "file.pkg" when
/// the header didn't carry a content_id (corrupt pkg, parse failure,
/// or a non-Sony header). Sanitises against URL-meta chars even on
/// the happy path — content_id is supposed to be `[A-Z0-9-_]+` per
/// Sony's spec, but a malformed pkg could carry slashes / spaces that
/// would re-route the request or break axum's path matcher.
fn pkg_url_filename(content_id: &str) -> String {
    let trimmed = content_id.trim();
    if trimmed.is_empty() {
        return "file.pkg".to_string();
    }
    // Keep only ASCII printable, no path/URL-meta. Anything else is
    // replaced with '_' so a hostile or corrupt pkg can't escape the
    // URL pattern. Length-cap at 64 chars (content_id spec is 36;
    // 64 is a generous safety ceiling).
    let safe: String = trimmed
        .chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.is_empty() {
        return "file.pkg".to_string();
    }
    format!("{safe}.pkg")
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod loader_route_tests {
    use ps5upload_core::payload_lifecycle::dpi_send_failure_reason;

    /// The failure the field exists for. A console whose ELF loader has
    /// stopped answering on :9021 cannot be handed the DPI daemon at all —
    /// which is a problem with the console, not with the engine build. The
    /// client picks its guidance from this code, so the classifier has to
    /// separate "couldn't connect" from every later failure.
    #[test]
    fn a_refused_loader_port_is_reported_as_loader_unreachable() {
        use ps5upload_core::payload_lifecycle::{
            DPI_REASON_LOADER_SEND_FAILED, DPI_REASON_LOADER_UNREACHABLE,
        };
        assert_eq!(
            dpi_send_failure_reason("connect 10.0.0.5:9021: Connection refused (os error 111)"),
            DPI_REASON_LOADER_UNREACHABLE
        );
        assert_eq!(
            dpi_send_failure_reason("connect 10.0.0.5:9021: Operation timed out (os error 60)"),
            DPI_REASON_LOADER_UNREACHABLE
        );
        // Everything past the connect is a different problem with different
        // advice, so it must NOT claim the loader was unreachable.
        for after_connect in [
            "write 10.0.0.5:9021: Broken pipe (os error 32)",
            "half-close 10.0.0.5:9021: Socket is not connected (os error 57)",
            "resolve ps5.local:9021: failed to lookup address information",
            "not an ELF image (first bytes [00, 00, 00, 00])",
        ] {
            assert_eq!(
                dpi_send_failure_reason(after_connect),
                DPI_REASON_LOADER_SEND_FAILED,
                "{after_connect}"
            );
        }
    }

    /// The prefix `dpi_send_failure_reason` keys off is produced by
    /// `send_elf_to_loader`, in another crate. Pin the contract here so a
    /// reworded error there fails this test instead of silently sending
    /// every user the wrong advice.
    #[test]
    fn loader_send_reports_an_unreachable_port_with_the_connect_prefix() {
        use ps5upload_core::payload_lifecycle as pl;
        // A loopback port that was just free: the connect is refused at once, so this is a
        // connect failure without waiting out a timeout or depending on the network.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let err = pl::send_elf_to_loader(
            "127.0.0.1",
            port,
            b"\x7FELF-not-a-real-image",
            pl::LoaderImage::Companion,
        )
        .expect_err("nothing is listening on the closed port");
        assert!(err.starts_with("connect "), "{err}");
        assert_eq!(
            dpi_send_failure_reason(&err),
            pl::DPI_REASON_LOADER_UNREACHABLE
        );
    }
}

/// Drops the sessions no console reads from any more. Called at each install start and by the
/// periodic sweep (`spawn_stale_upload_sweep`): a session kept after a stall, or one whose job
/// ended with no reply, used to stay (window cache, SMB handle and FTP sessions of a saved
/// server included) until the next install happened to start.
///
/// Measured from the last byte served (`last_activity_unix`), never from creation: a console
/// still pulling, however long the install runs, keeps its session. Gone after `max_age` idle;
/// one already released (`cancelled`, it answers 410 to everything) or with a terminal status
/// after half that. A shared link stays until it is stopped. Returns how many were dropped.
fn gc_old_sessions(map: &mut HashMap<String, InstallSession>, now: u64, max_age: u64) -> usize {
    let before = map.len();
    map.retain(|_, s| {
        if s.shared_link && !s.cancelled {
            return true;
        }
        let idle = now.saturating_sub(s.last_activity_unix.max(s.created_at_unix));
        if idle >= max_age {
            return false;
        }
        let ended = s.cancelled || s.terminal_status.is_some();
        !(ended && idle >= max_age / 2)
    });
    before - map.len()
}

/// Why the package at `path` (a file on this computer) can't be changed now: an install of it
/// has not finished, or it is shared as an install link. `None` when no session serves it.
///
/// Not finished means handed to a console and not yet ended, however long ago the console last
/// fetched: a PS5 holds a second install until the first ends, and a download can be paused
/// there, so a console quiet for hours can still come back for the rest. It used to be free 90
/// seconds after the last fetch, and an install that resumed then read bytes a rename had
/// changed. A session is over once it is released (the install was stopped or removed, or its
/// end is known: delivered whole, refused, never fetched) or once the idle sweep has dropped it
/// ([`gc_old_sessions`]: nothing fetched it for `PKG_SESSION_MAX_AGE_SEC`). The answer names
/// the console and how to free the package now: stop that install, or remove it from the queue
/// ([`release_sessions_of`]).
pub(crate) fn serving(state: &PkgInstallState, path: &std::path::Path) -> Option<String> {
    let real = |p: &std::path::Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let me = real(path);
    let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .values()
        .filter(|s| !s.cancelled && s.remote.is_none())
        .filter(|s| s.shared_link || s.terminal_status.is_none())
        .find(|s| s.parts.iter().any(|p| real(p) == me))
        .map(|s| {
            if s.shared_link {
                "this package is shared as an install link: stop sharing it first".to_string()
            } else {
                let console = crate::install::console_id(&s.ps5_mgmt_addr);
                format!(
                    "an install of this package on the PS5 at {console} has not finished, and \
                     the PS5 may still read from it: stop that install, or remove it from the \
                     queue, to free the package (it is also freed by itself {} hours after the \
                     PS5 last read from it)",
                    pkg_session_max_age_sec().div_ceil(3600)
                )
            }
        })
}

/// [`serving`], for deleting: whether a session still serves any of `files` (or a file in one that
/// is a folder), on this computer or on a saved server.
pub(crate) fn serving_any(state: &PkgInstallState, files: &[String]) -> bool {
    fn server_path(r: &RemotePkg) -> Option<&str> {
        match r {
            RemotePkg::Remote(r) => Some(r.path()),
            RemotePkg::Renamed { inner, .. } => server_path(inner),
            RemotePkg::Http(_)
            | RemotePkg::Console(_)
            | RemotePkg::OtherConsole(_)
            | RemotePkg::InArchive(_) => None,
        }
    }
    fn in_archive(r: &RemotePkg) -> Vec<String> {
        match r {
            RemotePkg::InArchive(s) => s
                .files()
                .map(|f| f.to_string_lossy().into_owned())
                .collect(),
            RemotePkg::Renamed { inner, .. } => in_archive(inner),
            _ => Vec::new(),
        }
    }
    let served: Vec<String> = {
        let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions
            .values()
            .filter(|s| !s.cancelled && (s.shared_link || s.terminal_status.is_none()))
            .flat_map(|s| match &s.remote {
                Some(r) => {
                    let mut files = in_archive(r);
                    files.extend(server_path(r).map(str::to_string));
                    files
                }
                None => s
                    .parts
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect::<Vec<_>>(),
            })
            .collect()
    };
    served.iter().any(|s| {
        files
            .iter()
            .any(|f| crate::image_edit_in_place::touches(s, f))
    })
}

/// Releases every install session that serves the package at `path` (a file on this computer)
/// to the console `console` (its [`crate::install::console_id`], any case); shared links are
/// stopped on their own. The way out of [`serving`] for an install that ended without its
/// session (a stall the console may resume): the user removes it from the queue, and the console,
/// should it come back, is told the install is over. Returns how many were released.
pub(crate) fn release_sessions_of(
    state: &PkgInstallState,
    console: &str,
    path: &std::path::Path,
) -> usize {
    let real = |p: &std::path::Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let me = real(path);
    let mut map = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let ids: Vec<String> = map
        .iter()
        .filter(|(_, s)| !s.cancelled && !s.shared_link && s.remote.is_none())
        .filter(|(_, s)| crate::install::console_id(&s.ps5_mgmt_addr).eq_ignore_ascii_case(console))
        .filter(|(_, s)| s.parts.iter().any(|p| real(p) == me))
        .map(|(id, _)| id.clone())
        .collect();
    for id in &ids {
        mark_released(&mut map, id);
    }
    if !ids.is_empty() {
        persist::save(&map);
    }
    ids.len()
}

/// Whether `other` is a live install of the same package to the same console as `new`.
fn is_rival(other: &InstallSession, new: &InstallSession, now: u64) -> bool {
    !other.cancelled
        && other.terminal_status.is_none()
        // Kept after its job ended (a lost reply, a stall): one no console ever asked anything of
        // is not being pulled, and one it has all of has nothing left to pull.
        && other.requests_served > 0
        && (other.total_size == 0 || other.transfer.bytes() < other.total_size)
        && !other.package_fingerprint.is_empty()
        && other.package_fingerprint == new.package_fingerprint
        // Another console installing the same package is not a rival: each pulls its own
        // URL, and refusing it made one game impossible to send to two consoles at once.
        && other.ps5_mgmt_addr == new.ps5_mgmt_addr
        // ...and the console is ACTUALLY still pulling it.
        //
        // `terminal_status` is only set by the status handler, so a session nobody polls
        // never reaches a terminal state and would block its own package forever. Hit
        // immediately when dogfooding this guard: a session that had transferred
        // 20,625,752,064 of 20,624,703,488 bytes — past 100% — still refused the next
        // install. Recent serving activity is the signal that matters; a session no console
        // has fetched from in RIVAL_ACTIVE_WINDOW_SEC is not a rival, whatever its
        // bookkeeping says.
        && now.saturating_sub(other.last_activity_unix) < RIVAL_ACTIVE_WINDOW_SEC
}

#[cfg(test)]
mod persist_tests {
    use super::*;

    fn session(id: &str, part: PathBuf, size: u64) -> InstallSession {
        let mut sessions = persist::load_from(std::path::Path::new("/nonexistent"));
        assert!(sessions.is_empty());
        let saved = serde_json::json!([{
            "id": id, "parts": [part], "part_sizes": [size], "total_size": size,
            "content_id": "UP0000-TEST00000_00-0000000000000000", "title": "t",
            "package_type": "app", "package_fingerprint": "f", "ps5_mgmt_addr": "1.2.3.4:9120",
            "serve_only": true, "staging_path": null,
            "created_at_unix": now_unix(), "last_activity_unix": now_unix()
        }]);
        let dir = crate::test_tmp::temp_path(format!("ps5u-persist-{id}"));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s.json");
        std::fs::write(&file, saved.to_string()).unwrap();
        sessions = persist::load_from(&file);
        sessions.remove(id).expect("restored")
    }

    /// The same package going to two consoles is two installs, not a retry to refuse.
    #[test]
    fn a_rival_is_the_same_package_for_the_same_console() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-rival-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pkg = dir.join("game.pkg");
        std::fs::write(&pkg, vec![7u8; 64]).unwrap();
        let mut first = session("rival-a", pkg.clone(), 64);
        let mut again = session("rival-b", pkg.clone(), 64);
        // No console has asked it for anything: a session kept after a lost reply lets a retry on.
        assert!(!is_rival(&first, &again, now_unix()));
        first.requests_served = 1;
        assert!(is_rival(&first, &again, now_unix()));
        // All of it delivered: nothing left to pull while it waits to be released.
        first.transfer.mark(0, 63);
        assert!(!is_rival(&first, &again, now_unix()));
        first.transfer = TransferCoverage::new(64);
        again.ps5_mgmt_addr = "1.2.3.5:9120".into();
        assert!(!is_rival(&first, &again, now_unix()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A restarted engine serves the sessions it was serving, and only while their files are
    /// unchanged.
    #[test]
    fn sessions_survive_a_restart_while_their_files_do() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-persist-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pkg = dir.join("game.pkg");
        std::fs::write(&pkg, vec![7u8; 4096]).unwrap();
        let file = dir.join("sessions.json");

        let s = session("a", pkg.clone(), 4096);
        let mut map = HashMap::new();
        map.insert(s.id.clone(), s);
        persist::save_to(&file, &map);
        let back = persist::load_from(&file);
        let got = back.get("a").expect("the session comes back");
        assert_eq!(got.parts, vec![pkg.clone()]);
        assert_eq!(got.total_size, 4096);
        assert!(got.serve_only);

        // A shared install link is not kept: nothing stays published after the engine quits.
        map.get_mut("a").unwrap().shared_link = true;
        persist::save_to(&file, &map);
        assert!(persist::load_from(&file).is_empty());
        map.get_mut("a").unwrap().shared_link = false;

        // A finished or cancelled session is not kept.
        map.get_mut("a").unwrap().cancelled = true;
        persist::save_to(&file, &map);
        assert!(persist::load_from(&file).is_empty());

        // A package that changed size is not served in the old one's place.
        map.get_mut("a").unwrap().cancelled = false;
        persist::save_to(&file, &map);
        std::fs::write(&pkg, vec![7u8; 100]).unwrap();
        assert!(persist::load_from(&file).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The unified orchestrator releases a stream session once the console has
    /// pulled the package. Before this, a finished session stayed "live" (and
    /// survived restarts), so re-installing the same package was refused as
    /// "already running" — measured on the Phat, 0 of 820 MB "in flight".
    #[test]
    fn a_released_session_stops_blocking_and_is_not_restored() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-release-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pkg = dir.join("game.pkg");
        std::fs::write(&pkg, vec![7u8; 4096]).unwrap();
        // Distinct id: `session()` stages under ps5u-persist-{id}, shared with
        // the other persistence test, so reusing "a" races on one file.
        let s = session("released", pkg, 4096);
        let mut map = HashMap::from([(s.id.clone(), s)]);

        // The pure half (release_serve_session adds persist::save, which would
        // write the real data dir, so the test drives save_to itself).
        assert!(super::mark_released(&mut map, "released"));
        assert!(map["released"].cancelled);
        // Releasing an unknown session is a harmless no-op.
        assert!(!super::mark_released(&mut map, "missing"));

        // Stopping a link releases it the same way; an install's session is not a link.
        let mut link = session("a-link", dir.join("game.pkg"), 4096);
        link.shared_link = true;
        let plain = session("an-install", dir.join("game.pkg"), 4096);
        let mut links = HashMap::from([(link.id.clone(), link), (plain.id.clone(), plain)]);
        assert!(super::stop_link(&mut links, "a-link"));
        assert!(links["a-link"].cancelled && links["a-link"].remote.is_none());
        assert!(!super::stop_link(&mut links, "an-install"));
        assert!(!links["an-install"].cancelled);

        // A link's session released (a Stop during the handover, a refusal): what still holds
        // its source (the windows read ahead, a body streaming) stops fetching too.
        let source = Arc::new(crate::remote_pkg::RemoteSource::new(
            "http://127.0.0.1:9/game.pkg".into(),
            4096,
        ));
        let mut from_link = session("from-link", dir.join("game.pkg"), 4096);
        from_link.remote = Some(Arc::new(RemotePkg::Http(source.clone())));
        let mut fetching = HashMap::from([(from_link.id.clone(), from_link)]);
        assert!(!source.stopped());
        assert!(super::mark_released(&mut fetching, "from-link"));
        assert!(fetching["from-link"].remote.is_none());
        assert!(source.stopped(), "a released link kept fetching");

        let file = dir.join("sessions.json");
        persist::save_to(&file, &map);
        assert!(persist::load_from(&file).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
pub(crate) mod tests {
    // ── payload-restore (web UI helper redeploy) ──

    /// The browser build's `restoreMainPayload` posts here. An empty address
    /// must be refused before anything is sent to a loader.
    #[tokio::test]
    async fn payload_restore_rejects_an_empty_address() {
        let resp = super::payload_restore_handler(
            axum::extract::State(Default::default()),
            Default::default(),
            axum::extract::Query(Default::default()),
            axum::Json(super::PayloadRestoreRequest {
                ps5_addr: "  ".into(),
                confirm_friends: false,
                opts: Default::default(),
            }),
        )
        .await;
        assert_eq!(resp.status(), axum::http::StatusCode::BAD_REQUEST);
    }

    // ── short aliases for over-long install links ──

    const LONG: &str = "http://198.51.100.199:20080/3A5CA02AFD084A3B8445AC51D3EAE212/\
Marvel's%20Spider-Man%202%20-%20PPSA03016%20-%20v1.4.3%20-%20US%20-%20BASE.pkg";

    /// The link from the field that "let the PS5 download it" could not take.
    #[test]
    fn the_reported_link_is_over_the_installer_limit() {
        assert_eq!(LONG.len(), 139);
        assert!(LONG.len() > super::MAX_INSTALL_SOURCE_LEN);
    }

    /// A link that already fits is handed over untouched: no alias, no
    /// dependency on this computer staying up.
    #[test]
    fn a_link_that_fits_is_not_shortened() {
        let short = "http://192.0.2.199:20081/UP9000-PPSA03016_00-MARVELSPIDERMAN2.pkg";
        assert_eq!(
            super::shorten_for_installer("127.0.0.1:9120", short).unwrap(),
            None
        );
        assert_eq!(
            super::shorten_for_installer("127.0.0.1:9120", "/data/pkg/a.pkg").unwrap(),
            None
        );
    }

    /// An over-long link becomes an alias the installer accepts, and the
    /// alias leads back to the exact link.
    #[test]
    fn an_over_long_link_becomes_an_alias_that_fits() {
        let short = super::shorten_for_installer("127.0.0.1:9120", LONG)
            .unwrap()
            .expect("shortened");
        assert!(
            short.len() <= super::MAX_INSTALL_SOURCE_LEN,
            "{} chars",
            short.len()
        );
        assert!(short.contains("/pkg-host/link/"), "{short}");
        let id = short
            .rsplit('/')
            .next()
            .unwrap()
            .trim_end_matches(".pkg")
            .to_string();
        assert_eq!(super::link_alias_target(&id).as_deref(), Some(LONG));
    }

    /// Installing the same link twice reuses its alias rather than growing
    /// the table without bound.
    #[test]
    fn the_same_link_reuses_its_alias() {
        let a = super::link_alias_id_for(LONG);
        let b = super::link_alias_id_for(LONG);
        assert_eq!(a, b);
        assert_ne!(a, super::link_alias_id_for(&format!("{LONG}?other=1")));
    }

    /// Through the real router: the alias answers 302 to the link, and an
    /// unknown id answers 404. This also proves the alias route does not
    /// collide with /pkg-host/{session}/{filename}.
    #[tokio::test]
    async fn the_alias_route_redirects_and_unknown_ids_404() {
        use std::io::{Read, Write};
        let id = super::link_alias_id_for(LONG);
        let app = super::router(std::sync::Arc::new(super::PkgInstallState::default()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let fetch = move |path: String| {
            std::thread::spawn(move || {
                let mut c = std::net::TcpStream::connect(addr).unwrap();
                write!(
                    c,
                    "GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"
                )
                .unwrap();
                let mut out = String::new();
                c.read_to_string(&mut out).unwrap();
                out
            })
            .join()
            .unwrap()
        };

        let hit = tokio::task::spawn_blocking(move || {
            (
                fetch(format!("/pkg-host/link/{id}.pkg")),
                fetch("/pkg-host/link/nope.pkg".into()),
            )
        })
        .await
        .unwrap();
        assert!(hit.0.starts_with("HTTP/1.1 302"), "{}", hit.0);
        assert!(
            hit.0
                .to_ascii_lowercase()
                .contains(&format!("location: {}", LONG.to_ascii_lowercase())),
            "{}",
            hit.0
        );
        assert!(hit.1.starts_with("HTTP/1.1 404"), "{}", hit.1);
    }

    #[test]
    fn dpi_install_source_accepts_http_links_but_not_other_schemes_or_lines() {
        assert!(super::valid_dpi_install_source("/user/data/game.pkg"));
        assert!(super::valid_dpi_install_source(
            "https://example.org/game.pkg?token=abc"
        ));
        assert!(super::valid_dpi_install_source(
            "http://192.168.1.10/game.pkg"
        ));
        assert!(!super::valid_dpi_install_source("file:///etc/passwd"));
        assert!(!super::valid_dpi_install_source(
            "https://example.org/a.pkg\n/evil"
        ));
        assert!(!super::valid_dpi_install_source(
            "https://example.org/a.pkg#fragment"
        ));
        assert!(!super::valid_dpi_install_source("relative.pkg"));
    }
    use super::*;

    // pkg_host_url_for reads process-global env vars (PS5UPLOAD_ENGINE_PORT,
    // PS5UPLOAD_PKG_HOST_IP). Tests that set them must not run concurrently or
    // one leaks into another; serialize them on this lock.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// A session's address is used for EVERY observation it will ever make
    /// (artifact check, free-space, title-dir, Sony log), and every one of
    /// those failures degrades quietly to "absent" rather than to an error.
    /// So a bare IP must be normalized at creation, not left to each caller:
    /// measured on 2026-09-14, a portless addr produced 0 ms status polls,
    /// `installed_bytes: 0`, an `Absent` artifact check and a phase stuck on
    /// `install` for the full 600 s stall — while the exact package was
    /// already installed on the console.
    #[test]
    fn a_session_address_is_always_normalized_to_the_bare_host() {
        assert_eq!(normalize_mgmt_addr("192.0.2.100"), "192.0.2.100");
        assert_eq!(normalize_mgmt_addr("192.0.2.100:9120"), "192.0.2.100");
        // An older client may hand us either retired port; the port is ignored.
        assert_eq!(normalize_mgmt_addr("192.0.2.100:9120"), "192.0.2.100");
        // Hostnames and IPv6 literals follow the same rule.
        assert_eq!(normalize_mgmt_addr("ps5.lan"), "ps5.lan");
        assert_eq!(normalize_mgmt_addr("[::1]"), "[::1]");
        assert_eq!(normalize_mgmt_addr("[::1]:9120"), "[::1]");
    }

    #[test]
    fn browser_upload_filename_is_a_safe_basename() {
        assert_eq!(sanitize_pkg_filename("../../Game.pkg"), "Game.pkg");
        assert_eq!(
            sanitize_pkg_filename(r"C:\\Downloads\\Game.pkg"),
            "Game.pkg"
        );
        assert_eq!(sanitize_pkg_filename("..."), "package.pkg");
        assert_eq!(sanitize_pkg_filename("bad\0name.pkg"), "badname.pkg");
        // On Windows: a path on drive C, a stream of Game.pkg, characters no name has, a device.
        assert_eq!(sanitize_pkg_filename("C:Game.pkg"), "CGame.pkg");
        assert_eq!(sanitize_pkg_filename("Game.pkg:hidden"), "Game.pkghidden");
        assert_eq!(sanitize_pkg_filename("a*b?\"c<d>e|.pkg"), "abcde.pkg");
        assert_eq!(sanitize_pkg_filename("Game.pkg. "), "Game.pkg");
        assert_eq!(sanitize_pkg_filename("CON.pkg"), "_CON.pkg");
        assert_eq!(sanitize_pkg_filename(":"), "package.pkg");
        for name in [
            "C:Game.pkg",
            "x:y:z",
            "\\\\host\\share\\a.pkg",
            "D:\\a.pkg",
            "nul",
        ] {
            let safe = sanitize_pkg_filename(name);
            assert!(
                crate::remote::fetch::unsafe_leaf(&safe).is_none(),
                "{name} -> {safe}"
            );
        }
    }

    #[test]
    fn browser_upload_accepts_pkg_and_fpkg_extensions() {
        assert!(is_install_package_filename("Game.pkg"));
        assert!(is_install_package_filename("Game.FPKG"));
        assert!(!is_install_package_filename("Game.ffpkg"));
        assert!(!is_install_package_filename("Game.ffpfs"));
    }

    #[test]
    fn browser_upload_cleanup_accepts_only_uuid_directories() {
        let id = "f983a63c-e6f7-489c-b2d7-14d994eff321";
        assert_eq!(pkg_upload_path(id), Some(pkg_upload_dir().join(id)));
        assert_eq!(pkg_upload_path("../not-an-upload"), None);
        assert_eq!(pkg_upload_path(""), None);
    }

    // ── progress-driven install tracker (the large-pkg data-loss fix) ──
    //
    // These pin the brain of the tracker — the pure `install_verdict`. The
    // failure they guard against: a 25 GB / 200 GB install reported "done"
    // after a fixed timer, deleting the staged pkg WHILE Sony was still
    // installing from it. The cure is "Complete only on observed completion".

    // ── the wait for a patch to show up ──

    #[test]
    fn the_patch_wait_grows_with_the_package_up_to_a_limit() {
        use std::time::Duration;
        assert_eq!(patch_verify_budget(0), Duration::from_secs(240));
        // 8.69 GB, the patch measured on hardware.
        let b = patch_verify_budget(8_690_000_000);
        assert!(
            b > Duration::from_secs(400) && b < Duration::from_secs(500),
            "{b:?}"
        );
        assert_eq!(patch_verify_budget(u64::MAX), Duration::from_secs(3600));
    }

    const PATCH_STEP: std::time::Duration = std::time::Duration::from_millis(5);

    #[test]
    fn a_patch_still_installing_when_the_wait_ends_is_not_a_failure() {
        use ps5upload_core::patch_verify::PatchVerdict;
        let c = wait_for_patch(
            &|| Some("01.00".into()),
            Some("01.00"),
            "01.09",
            std::time::Duration::from_millis(20),
            PATCH_STEP,
            &|| false,
        );
        assert_eq!(c.verdict, PatchVerdict::Inconclusive);
        assert!(c.timed_out);
        assert_eq!(c.after.as_deref(), Some("01.00"));
    }

    #[test]
    fn a_patch_that_lands_ends_the_wait_at_once() {
        use ps5upload_core::patch_verify::PatchVerdict;
        let reads = std::sync::atomic::AtomicU32::new(0);
        let c = wait_for_patch(
            &|| {
                let n = reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Some(if n < 2 { "01.00" } else { "01.09" }.to_string())
            },
            Some("01.00"),
            "01.09",
            std::time::Duration::from_secs(60),
            PATCH_STEP,
            &|| false,
        );
        assert_eq!(c.verdict, PatchVerdict::Applied);
        assert!(!c.timed_out);
    }

    /// Sony removes the old update first, so a lower reading is only a loss at the deadline.
    #[test]
    fn a_lower_version_is_only_a_loss_at_the_end_of_the_wait() {
        use ps5upload_core::patch_verify::PatchVerdict;
        let reads = std::sync::atomic::AtomicU32::new(0);
        let c = wait_for_patch(
            &|| {
                let n = reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Some(if n < 2 { "01.00" } else { "01.09" }.to_string())
            },
            Some("01.09"),
            "01.09",
            std::time::Duration::from_secs(60),
            PATCH_STEP,
            &|| false,
        );
        assert_eq!(
            c.verdict,
            PatchVerdict::Inconclusive,
            "back where it started"
        );
        assert!(!c.timed_out);
        assert_eq!(c.after.as_deref(), Some("01.09"));
        let c = wait_for_patch(
            &|| Some("01.00".into()),
            Some("01.09"),
            "01.09",
            std::time::Duration::from_millis(20),
            PATCH_STEP,
            &|| false,
        );
        assert_eq!(c.verdict, PatchVerdict::Regressed);
        assert!(c.timed_out);
    }

    #[test]
    fn a_stop_ends_the_patch_wait_without_a_verdict() {
        use ps5upload_core::patch_verify::PatchVerdict;
        let started = std::time::Instant::now();
        let c = wait_for_patch(
            &|| Some("01.00".into()),
            Some("01.00"),
            "01.09",
            std::time::Duration::from_secs(600),
            std::time::Duration::from_secs(600),
            &|| started.elapsed() > std::time::Duration::from_millis(30),
        );
        assert_eq!(c.verdict, PatchVerdict::Inconclusive);
        assert!(!c.timed_out);
        assert!(started.elapsed() < std::time::Duration::from_secs(30));
    }

    #[test]
    fn strip_host_port_handles_ipv4_and_ipv6() {
        // IPv4 with port — the common case.
        assert_eq!(strip_host_port("192.168.1.42:9120"), "192.168.1.42");
        // IPv6 bracketed with port — the SocketAddr-emitted form.
        assert_eq!(strip_host_port("[2001:db8::1]:9120"), "2001:db8::1");
        assert_eq!(strip_host_port("[::1]:9120"), "::1");
        // No port — should pass through unchanged.
        assert_eq!(strip_host_port("192.168.1.42"), "192.168.1.42");
        // Bare bracketless IPv6 without port — the disambiguation
        // case. Naïve rsplit_once would split "::1" into "::" / "1"
        // (wrong); the port-must-parse-as-u16 check rejects that.
        assert_eq!(strip_host_port("::1"), "::1");
        assert_eq!(strip_host_port("2001:db8::1"), "2001:db8::1");
        // Hostname with port.
        assert_eq!(strip_host_port("my-ps5.local:9120"), "my-ps5.local");
        // Empty input.
        assert_eq!(strip_host_port(""), "");
        // Edge: bracketed IPv6 with empty/invalid port — Round 4 found
        // these fell through unhandled. Should still strip the host.
        assert_eq!(strip_host_port("[::1]:"), "::1");
        assert_eq!(strip_host_port("[2001:db8::1]:foo"), "2001:db8::1");
    }

    #[test]
    fn pkg_url_filename_uses_content_id() {
        assert_eq!(
            pkg_url_filename("IV0002-NPXS39041_00-STOREUPD00000000"),
            "IV0002-NPXS39041_00-STOREUPD00000000.pkg"
        );
        assert_eq!(
            pkg_url_filename("UP9000-CUSA12345_00-GAMECONTENT12345"),
            "UP9000-CUSA12345_00-GAMECONTENT12345.pkg"
        );
    }

    #[test]
    fn pkg_host_url_for_builds_canonical_url() {
        let _g = ENV_LOCK.lock().unwrap();
        // Loopback always resolves — exercises the full URL assembly
        // (LAN IP lookup, port stamping, filename canonicalisation, path
        // pattern) that both install-start and dpi-direct-install share.
        // Pin the shape so a divergence between the two routes would
        // break Sony's installer header cross-check visibly here.
        let url = pkg_host_url_for(
            "127.0.0.1:9120",
            "abc-123",
            "UP9000-CUSA12345_00-GAMECONTENT12345",
        )
        .expect("loopback should resolve");
        assert!(
            url.starts_with("http://127.0.0.1:"),
            "URL should target loopback: {url}"
        );
        assert!(
            url.ends_with("/pkg-host/abc-123/UP9000-CUSA12345_00-GAMECONTENT12345.pkg"),
            "URL should carry session + canonical filename: {url}"
        );
    }

    #[test]
    fn pkg_host_url_for_uses_env_port_when_set() {
        let _g = ENV_LOCK.lock().unwrap();
        // The engine port is overridable via PS5UPLOAD_ENGINE_PORT; the
        // direct-install URL must honour it so the daemon fetches from
        // the same port the engine is actually listening on.
        std::env::set_var("PS5UPLOAD_ENGINE_PORT", "29113");
        let url = pkg_host_url_for("127.0.0.1:9120", "s", "IV0001-X").expect("loopback");
        std::env::remove_var("PS5UPLOAD_ENGINE_PORT");
        assert!(
            url.starts_with("http://127.0.0.1:29113/"),
            "URL should use env-overridden port: {url}"
        );
    }

    #[test]
    fn pkg_host_url_for_honours_advertised_ip_override() {
        let _g = ENV_LOCK.lock().unwrap();
        // Inside a Docker Desktop container the routing-table guess is a NAT
        // address the PS5 can't reach; PS5UPLOAD_PKG_HOST_IP pins the host's
        // LAN IP instead. It must win over lan_ip_for_ps5 regardless of the
        // ps5_addr, and an empty value must fall through to the guess.
        std::env::set_var("PS5UPLOAD_PKG_HOST_IP", "192.0.2.199");
        let url = pkg_host_url_for("192.0.2.100:9120", "s", "IV0001-X").expect("override ip");
        std::env::remove_var("PS5UPLOAD_PKG_HOST_IP");
        assert!(
            url.starts_with("http://192.0.2.199:"),
            "URL must use the advertised-IP override: {url}"
        );
        // An empty override must not be treated as a valid IP.
        std::env::set_var("PS5UPLOAD_PKG_HOST_IP", "   ");
        let url2 =
            pkg_host_url_for("127.0.0.1:9120", "s", "IV0001-X").expect("empty falls through");
        std::env::remove_var("PS5UPLOAD_PKG_HOST_IP");
        assert!(
            url2.starts_with("http://127.0.0.1:"),
            "empty override should fall back to the routing guess: {url2}"
        );
    }

    /// `-p 8080:19113`: the engine listens on 19113 inside, the PS5 can only reach 8080.
    #[test]
    fn pkg_host_url_for_honours_a_published_port() {
        let _g = ENV_LOCK.lock().unwrap();
        std::env::set_var("PS5UPLOAD_ENGINE_PORT", "19113");
        std::env::set_var("PS5UPLOAD_PKG_HOST_PORT", "8080");
        let url = pkg_host_url_for("127.0.0.1", "s", "IV0001-X");
        std::env::set_var("PS5UPLOAD_PKG_HOST_PORT", "not-a-port");
        let bad = pkg_host_url_for("127.0.0.1", "s", "IV0001-X");
        std::env::set_var("PS5UPLOAD_PKG_HOST_PORT", " ");
        let blank = pkg_host_url_for("127.0.0.1", "s", "IV0001-X");
        std::env::remove_var("PS5UPLOAD_PKG_HOST_PORT");
        std::env::remove_var("PS5UPLOAD_ENGINE_PORT");
        assert!(url.unwrap().starts_with("http://127.0.0.1:8080/"));
        assert!(bad.unwrap_err().to_string().contains("not a valid port"));
        assert!(blank.unwrap().starts_with("http://127.0.0.1:19113/"));
    }

    /// The address a console is given is the one this computer reaches it from. For a console
    /// at an IPv6 address that could not be worked out at all: the lookup socket was IPv4.
    #[test]
    fn the_address_given_to_a_console_is_of_the_consoles_own_kind() {
        assert_eq!(
            lan_ip_for_ps5("127.0.0.1").unwrap(),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );
        // No IPv6 on this machine (some CI containers): nothing to say about it.
        if std::net::UdpSocket::bind("[::1]:0").is_err() {
            return;
        }
        let v6: IpAddr = "::1".parse().unwrap();
        assert_eq!(lan_ip_for_ps5("::1").unwrap(), v6);
        assert_eq!(lan_ip_for_ps5("[::1]").unwrap(), v6);
        let _g = ENV_LOCK.lock().unwrap();
        std::env::set_var("PS5UPLOAD_ENGINE_PORT", "19113");
        let url = pkg_host_url_for("[::1]:9120", "s", "IV0001-X");
        std::env::remove_var("PS5UPLOAD_ENGINE_PORT");
        assert!(url.unwrap().starts_with("http://[::1]:19113/pkg-host/s/"));
    }

    #[test]
    fn a_console_given_by_address_needs_no_lookup_and_a_name_prefers_ipv4() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert_eq!(console_ip_for("192.168.1.25").unwrap(), ip("192.168.1.25"));
        assert_eq!(console_ip_for("[fd00::25]").unwrap(), ip("fd00::25"));
        assert_eq!(console_ip_for("fe80::1%en0").unwrap(), ip("fe80::1"));
        // "localhost" has both kinds on most machines; the helper listens on IPv4.
        assert_eq!(console_ip_for("localhost").unwrap(), ip("127.0.0.1"));
    }

    /// `install::reach` found the console reaches this computer on another of its addresses
    /// than the routing table names: that one goes into the link, until it is forgotten. A
    /// pinned address still wins.
    #[test]
    fn an_address_the_console_was_found_to_reach_goes_into_its_link() {
        let _g = ENV_LOCK.lock().unwrap();
        std::env::set_var("PS5UPLOAD_ENGINE_PORT", "19113");
        let console = "127.0.0.1:9120";
        let found: IpAddr = "192.0.2.77".parse().unwrap();
        set_reachable_host(console, Some(found));
        let with = engine_origin_for_ps5(console);
        // Another console (the same machine under its name) is not given it.
        let other = engine_origin_for_ps5("localhost:9120");
        std::env::set_var("PS5UPLOAD_PKG_HOST_IP", "192.0.2.199");
        let pinned = engine_origin_for_ps5(console);
        std::env::remove_var("PS5UPLOAD_PKG_HOST_IP");
        set_reachable_host(console, None);
        let without = engine_origin_for_ps5(console);
        std::env::remove_var("PS5UPLOAD_ENGINE_PORT");
        assert_eq!(with.unwrap(), "http://192.0.2.77:19113");
        assert_eq!(other.unwrap(), "http://127.0.0.1:19113");
        assert_eq!(pinned.unwrap(), "http://192.0.2.199:19113");
        assert_eq!(without.unwrap(), "http://127.0.0.1:19113");
    }

    #[test]
    fn a_peer_is_compared_with_the_console_as_addresses() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(peer_matches(ip("192.168.1.5"), &[ip("192.168.1.5")]));
        // A v4 peer on a dual-stack socket.
        assert!(peer_matches(ip("::ffff:192.168.1.5"), &[ip("192.168.1.5")]));
        // The text differs, the address does not.
        assert!(peer_matches(ip("2001:db8::1"), &[ip("2001:DB8:0::1")]));
        assert!(!peer_matches(ip("192.168.1.6"), &[ip("192.168.1.5")]));
        assert_eq!(console_ip_literal("fe80::1%en0"), Some(ip("fe80::1")));
        assert_eq!(console_ip_literal("ps5.local"), None);
    }

    /// A console added by name: its fetches come from the address the name resolves to. The
    /// session's text is a name, which no peer address equals.
    #[tokio::test]
    async fn a_console_added_by_name_passes_the_source_gate_and_others_do_not() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        console_names().lock().unwrap().insert(
            "ps5-gate-test.invalid".into(),
            (std::time::Instant::now(), vec![ip("192.0.2.7")]),
        );
        assert!(peer_is_console("ps5-gate-test.invalid", ip("192.0.2.7")).await);
        assert!(peer_is_console("ps5-gate-test.invalid", ip("::ffff:192.0.2.7")).await);
        assert!(!peer_is_console("ps5-gate-test.invalid", ip("192.0.2.8")).await);
        assert_eq!(
            console_addresses_known("ps5-gate-test.invalid"),
            vec![ip("192.0.2.7")]
        );
        // An address is never looked up.
        assert!(peer_is_console("192.0.2.9", ip("192.0.2.9")).await);
        assert!(!peer_is_console("192.0.2.9", ip("192.0.2.7")).await);
    }

    /// A lookup that fails keeps the last answer: one hiccup must not cut off a running install.
    #[tokio::test]
    async fn a_failed_lookup_keeps_what_was_known() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        // `.invalid` never resolves (RFC 6761), and the entry is past its TTL.
        let long_ago = std::time::Instant::now()
            .checked_sub(CONSOLE_NAME_TTL * 2)
            .expect("the machine has been up long enough");
        console_names().lock().unwrap().insert(
            "ps5-hiccup-test.invalid".into(),
            (long_ago, vec![ip("192.0.2.7")]),
        );
        assert!(peer_is_console("ps5-hiccup-test.invalid", ip("192.0.2.7")).await);
        // Never known and unresolvable: refused.
        assert!(!peer_is_console("ps5-unknown-test.invalid", ip("192.0.2.7")).await);
    }

    #[test]
    fn pkg_url_filename_fallback_when_empty() {
        assert_eq!(pkg_url_filename(""), "file.pkg");
        assert_eq!(pkg_url_filename("   "), "file.pkg");
    }

    #[test]
    fn pkg_url_filename_sanitises_meta_chars() {
        // Path-traversal / URL-escape attempts in a corrupt or hostile
        // header. Must not produce slashes, dots (other than the .pkg
        // suffix we add), or query/fragment chars.
        assert_eq!(pkg_url_filename("../etc/passwd"), "___etc_passwd.pkg");
        assert_eq!(pkg_url_filename("foo bar?baz=1"), "foo_bar_baz_1.pkg");
        assert_eq!(pkg_url_filename("a.b.c"), "a_b_c.pkg");
    }

    #[test]
    fn pkg_url_filename_caps_length() {
        // 200-char content_id (impossible per Sony spec but defensive)
        // is truncated to 64 before the .pkg suffix.
        let long = "A".repeat(200);
        let out = pkg_url_filename(&long);
        assert_eq!(out.len(), 64 + 4); // 64 chars + ".pkg"
        assert!(out.ends_with(".pkg"));
    }

    #[test]
    fn pkg_url_filename_handles_all_invalid_chars() {
        // String that sanitises to all-underscores still produces a
        // valid filename (not an empty one that would re-route the
        // request).
        let out = pkg_url_filename("...");
        assert!(out.ends_with(".pkg"));
        assert!(!out.starts_with('.'));
    }

    /// Stream & Install through the USB relay (#986): the helper's fallback fetches over the
    /// console's own network are served like any range but never count as the installer's
    /// progress (the relay reads ahead), and its lane fetches are movement only. Progress is what
    /// the relay reports the installer read; a refused relay link starts the session afresh.
    #[tokio::test]
    async fn a_relay_fetch_is_served_but_only_the_installers_reads_are_progress() {
        use std::io::{Read, Write};
        let dir = crate::test_tmp::temp_path(format!("ps5u-relay-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pkg = dir.join("p.pkg");
        std::fs::write(&pkg, (0..4096u32).map(|i| i as u8).collect::<Vec<_>>()).unwrap();
        let state = std::sync::Arc::new(super::PkgInstallState::default());
        let mut s = dummy_session(vec![(pkg.clone(), 4096)]);
        s.id = "relay-sess".into();
        state.sessions.lock().unwrap().insert(s.id.clone(), s);
        let app = super::router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let fetch = move |relay: bool| {
            std::thread::spawn(move || {
                let mut c = std::net::TcpStream::connect(addr).unwrap();
                write!(
                    c,
                    "GET /pkg-host/relay-sess/p.pkg HTTP/1.1\r\nHost: x\r\nRange: bytes=0-1023\r\n{}Connection: close\r\n\r\n",
                    if relay { "X-PS5Upload-Relay: 1\r\n" } else { "" }
                )
                .unwrap();
                let mut out = Vec::new();
                c.read_to_end(&mut out).unwrap();
                out
            })
            .join()
            .unwrap()
        };
        let covered = || {
            let s = state.sessions.lock().unwrap();
            let x = s.get("relay-sess").unwrap();
            (x.transfer.bytes(), x.bytes_served, x.requests_served)
        };
        // A piece is counted right after it was handed over: the client can have it first.
        let counted = async |want: (u64, u64, u64)| {
            for _ in 0..500 {
                if covered() == want {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            covered()
        };
        let out = tokio::task::spawn_blocking(move || fetch(true))
            .await
            .unwrap();
        assert!(out.starts_with(b"HTTP/1.1 206"));
        assert!(out.ends_with(&(0..1024u32).map(|i| i as u8).collect::<Vec<_>>()));
        let (c, served, reqs) = counted((0, 1024, 1)).await;
        assert_eq!(
            c, 0,
            "the relay's own fetch is not the installer's progress"
        );
        assert_eq!((served, reqs), (1024, 1), "it is movement all the same");
        // a plain fetch (the console itself) still counts
        tokio::task::spawn_blocking(move || fetch(false))
            .await
            .unwrap();
        assert_eq!(counted((1024, 2048, 2)).await, (1024, 2048, 2));
        // what the relay reports the installer read is the progress
        super::reset_delivery_counters(&state, "relay-sess");
        assert_eq!(covered(), (0, 0, 0), "a refused relay link starts afresh");
        super::note_relay_fetch(&state, "relay-sess", 4096);
        assert_eq!(covered(), (0, 4096, 1));
        super::note_relay_reads(&state, "relay-sess", &[(0, 99), (50, 2047), (4000, 9999)]);
        assert_eq!(
            covered().0,
            2048,
            "merged, and a range past the end is ignored"
        );
        super::note_relay_reads(&state, "relay-sess", &[(2048, 4095)]);
        assert_eq!(covered().0, 4096);
        assert!(super::session_live(&state, "relay-sess"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    pub(crate) fn dummy_session(parts: Vec<(PathBuf, u64)>) -> InstallSession {
        let total: u64 = parts.iter().map(|(_, s)| s).sum();
        InstallSession {
            id: "test".into(),
            parts: parts.iter().map(|(p, _)| p.clone()).collect(),
            part_sizes: parts.iter().map(|(_, s)| *s).collect(),
            total_size: total,
            content_id: "TEST".into(),
            title: "Test".into(),
            package_type: "PS4GD".into(),
            package_fingerprint: String::new(),
            ps5_mgmt_addr: "127.0.0.1:0".into(),
            task_id: None,
            err_code: 0,
            detail: String::new(),
            cancelled: false,
            created_at_unix: 0,
            last_activity_unix: now_unix(),
            staging_path: None,
            terminal_status: None,
            launchable: None,
            serve_only: false,
            progress_consumed_bytes: 0,
            last_progress_unix: None,
            stalled: false,
            accepted_unverified: false,
            requests_served: 0,
            last_rate_log_unix: 0,
            bytes_served: 0,
            source_failed_at: None,
            transfer_bytes: 0,
            transfer: TransferCoverage::new(total),
            remote: None,
            shared_link: false,
            shared_any: false,
        }
    }

    /// A package is "being installed from" while a session that has not ended was fetched
    /// from (or asked about) lately, and for as long as it is shared as a link: `serving`
    /// keeps a rename off it (`pkg_name_api`). Another package's session never does.
    #[test]
    fn serving_names_the_session_that_reads_a_package() {
        let dir = crate::test_tmp::temp_path(format!("ps5upload-serving-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a.pkg"), dir.join("b.pkg"));
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();
        let state = PkgInstallState::default();
        let put = |change: &dyn Fn(&mut InstallSession)| {
            let mut s = dummy_session(vec![(a.clone(), 1)]);
            change(&mut s);
            let mut sessions = state.sessions.lock().unwrap();
            sessions.clear();
            sessions.insert("s".into(), s);
        };
        assert_eq!(serving(&state, &a), None, "no session at all");
        put(&|_| {});
        assert!(serving(&state, &a).unwrap().contains("has not finished"));
        assert_eq!(serving(&state, &b), None, "another package");
        // The same file by another spelling of its path.
        assert!(serving(&state, &dir.join(".").join("a.pkg")).is_some());
        put(&|s| s.cancelled = true);
        assert_eq!(serving(&state, &a), None, "stopped");
        // Quiet for an hour, not ended: a paused or held download can still resume, so it holds.
        // (It used to be free 90 seconds after the last fetch.)
        put(&|s| {
            s.created_at_unix = now_unix() - 3600;
            s.last_activity_unix = now_unix() - 3600;
        });
        let why = serving(&state, &a).expect("an unfinished install holds the package");
        assert!(why.contains("has not finished"), "{why}");
        assert!(why.contains("remove it from the queue"), "{why}");
        // The idle sweep dropping it frees it.
        {
            let mut sessions = state.sessions.lock().unwrap();
            gc_old_sessions(
                &mut sessions,
                now_unix() + pkg_session_max_age_sec(),
                pkg_session_max_age_sec(),
            );
            assert!(sessions.is_empty());
        }
        assert_eq!(serving(&state, &a), None, "swept");
        put(&|s| {
            s.shared_link = true;
            s.last_activity_unix = 0;
        });
        assert!(serving(&state, &a)
            .unwrap()
            .contains("shared as an install link"));
        // A shared link is stopped as a link, never by removing an install.
        assert_eq!(release_sessions_of(&state, "1.2.3.4", &a), 0);
        assert!(serving(&state, &a).is_some());

        // Removing the install from the queue releases its session: free, and the console is
        // told the install is over. Another console's install of the same package is not touched.
        put(&|s| s.ps5_mgmt_addr = "10.0.0.7:9120".into());
        let other = dummy_session(vec![(a.clone(), 1)]);
        let other_console = crate::install::console_id(&other.ps5_mgmt_addr);
        assert_ne!(other_console, "10.0.0.7");
        state.sessions.lock().unwrap().insert("t".into(), other);
        assert_eq!(
            release_sessions_of(&state, "10.0.0.7", &b),
            0,
            "another package"
        );
        assert_eq!(release_sessions_of(&state, "10.0.0.7", &a), 1);
        assert!(state.sessions.lock().unwrap()["s"].cancelled);
        assert!(!state.sessions.lock().unwrap()["t"].cancelled);
        assert!(
            serving(&state, &a).is_some(),
            "the other console's install still holds it"
        );
        assert_eq!(release_sessions_of(&state, &other_console, &a), 1);
        assert_eq!(serving(&state, &a), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A long install must not be reaped while the console is still pulling.
    /// Expiry is measured from the last served range, not from creation: a
    /// 200-300 GB package on a modest link runs well past the 2 h ceiling, and
    /// ageing it out by creation time 404'd the console's next range — what
    /// users reported as the transfer losing connection.
    #[test]
    fn a_session_still_being_fetched_is_never_aged_out() {
        let max_age = pkg_session_max_age_sec();
        let now = now_unix();

        // Created 5 hours ago — far past the ceiling — but fetched a second
        // ago, i.e. an install that has been running all night and is fine.
        let mut busy = dummy_session(vec![]);
        busy.created_at_unix = now - (5 * 60 * 60);
        busy.last_activity_unix = now - 1;

        // Same age, but nothing has touched it since it was made.
        let mut abandoned = dummy_session(vec![]);
        abandoned.created_at_unix = now - (5 * 60 * 60);
        abandoned.last_activity_unix = abandoned.created_at_unix;

        let idle =
            |s: &InstallSession| now.saturating_sub(s.last_activity_unix.max(s.created_at_unix));
        assert!(
            idle(&busy) < max_age,
            "an actively fetched session must be kept"
        );
        assert!(
            idle(&abandoned) >= max_age,
            "a genuinely abandoned session must still be reaped"
        );
    }

    /// Ended and abandoned sessions are pruned by the sweep, not only by the next install start;
    /// one a console still fetches from, or a live shared link, is kept however old.
    #[test]
    fn the_sweep_drops_ended_sessions_and_keeps_live_ones() {
        let (now, max_age) = (1_000_000u64, 7200u64);
        let mut map = HashMap::new();
        let mut add = |id: &str, idle: u64, f: &dyn Fn(&mut InstallSession)| {
            let mut s = dummy_session(vec![]);
            s.id = id.into();
            s.created_at_unix = now - 5 * max_age;
            s.last_activity_unix = now - idle;
            f(&mut s);
            map.insert(id.to_string(), s);
        };
        add("busy", 1, &|_| {});
        add("stalled-recent", max_age / 4, &|_| {});
        add("stalled-old", max_age, &|_| {});
        add("released-recent", 60, &|s| s.cancelled = true);
        add("released-old", max_age / 2, &|s| s.cancelled = true);
        add("link", 10 * max_age, &|s| s.shared_link = true);
        add("stopped-link", max_age, &|s| {
            s.shared_link = true;
            s.cancelled = true;
        });
        assert_eq!(gc_old_sessions(&mut map, now, max_age), 3);
        let mut kept: Vec<_> = map.keys().cloned().collect();
        kept.sort();
        assert_eq!(kept, ["busy", "link", "released-recent", "stalled-recent"]);
    }

    /// A remote-backed session must satisfy ranges from the HTTP origin
    /// instead of the (empty) `parts` list. This is the seam between the
    /// range proxy and the pkg-host serve path: if `read_split_range` ever
    /// stopped delegating, an install-from-a-link would serve zero bytes or
    /// hit "No such file", and only a test that goes through a session catches
    /// it.
    #[test]
    fn a_remote_backed_session_serves_ranges_from_the_origin() {
        use crate::remote_pkg::origin_tests::{body, spawn_origin};

        let total = 3 * 1024 * 1024usize;
        let data = body(total);
        let origin = spawn_origin(data.clone(), 0, false);
        let remote = Arc::new(crate::remote_pkg::RemoteSource::new(
            format!("http://{}/game.pkg", origin.addr),
            total as u64,
        ));

        // A link install has no local parts at all — every byte is proxied.
        let mut session = dummy_session(vec![]);
        session.total_size = total as u64;
        session.remote = Some(std::sync::Arc::new(RemotePkg::Http(remote)));

        for (start, len) in [(0u64, 4096u64), (1_000_000, 200_000), (total as u64 - 8, 8)] {
            let end = start + len - 1;
            let got = read_split_range(&session, start, end)
                .unwrap_or_else(|e| panic!("remote session read {start}..={end} failed: {e}"));
            assert_eq!(
                got,
                &data[start as usize..=end as usize],
                "wrong bytes served for {start}..={end}"
            );
        }
    }

    fn scratch_dir(tag: &str) -> PathBuf {
        let d = crate::test_tmp::temp_path(format!("ps5upload-crc-{tag}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write_fake_fpkg(dir: &std::path::Path, crc: &[u8]) -> (PathBuf, u64) {
        use std::io::Write;
        let mut zw = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zw.start_file(
            "config/UP0000-PPSA01234_00-TESTGAME00000000/playgo-chunk.crc",
            opts,
        )
        .unwrap();
        zw.write_all(crc).unwrap();
        let mut bytes = vec![0xCD; 0x10000];
        bytes.extend_from_slice(&zw.finish().unwrap().into_inner());
        let path = dir.join("game.pkg");
        std::fs::write(&path, &bytes).unwrap();
        (path, bytes.len() as u64)
    }

    #[test]
    fn crc_request_served_from_embedded_zip() {
        let dir = scratch_dir("embedded");
        let crc: Vec<u8> = (0u8..76).collect();
        let (path, size) = write_fake_fpkg(&dir, &crc);
        let s = dummy_session(vec![(path, size)]);
        match resolve_crc(&s, "UP0000-PPSA01234_00-TESTGAME00000000.crc").unwrap() {
            Some(ServeSource::EmbeddedCrc { offset, len }) => {
                assert_eq!(len, 76);
                assert_eq!(read_split_range(&s, offset, offset + len - 1).unwrap(), crc);
            }
            _ => panic!("expected the embedded member"),
        }
    }

    #[test]
    fn crc_request_falls_back_to_sibling_file() {
        let dir = scratch_dir("sibling");
        let pkg = dir.join("game.pkg");
        std::fs::write(&pkg, vec![0u8; 0x20000]).unwrap();
        std::fs::write(
            dir.join("UP0000-PPSA01234_00-TESTGAME00000000.crc"),
            b"sidecar",
        )
        .unwrap();
        let s = dummy_session(vec![(pkg, 0x20000)]);
        match resolve_crc(&s, "UP0000-PPSA01234_00-TESTGAME00000000.crc").unwrap() {
            Some(ServeSource::SiblingCrc(bytes)) => assert_eq!(&bytes[..], b"sidecar"),
            _ => panic!("expected the sibling file"),
        }
    }

    #[test]
    fn crc_request_without_any_source_is_none() {
        let dir = scratch_dir("none");
        let pkg = dir.join("game.pkg");
        std::fs::write(&pkg, vec![0u8; 0x20000]).unwrap();
        let s = dummy_session(vec![(pkg, 0x20000)]);
        assert!(resolve_crc(&s, "UP0000-PPSA01234_00-TESTGAME00000000.crc")
            .unwrap()
            .is_none());
    }

    #[test]
    fn crc_request_never_leaves_the_package_directory() {
        let dir = scratch_dir("traversal");
        let pkg = dir.join("game.pkg");
        std::fs::write(&pkg, vec![0u8; 0x20000]).unwrap();
        std::fs::write(dir.parent().unwrap().join("evil.crc"), b"x").unwrap();
        let s = dummy_session(vec![(pkg, 0x20000)]);
        for name in ["../evil.crc", "..\\evil.crc", "sub/evil.crc", ".crc"] {
            assert!(resolve_crc(&s, name).unwrap().is_none(), "{name}");
        }
        let _ = std::fs::remove_file(dir.parent().unwrap().join("evil.crc"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A drive or a stream on Windows; refused as text, so on every OS (on the others `a:b.crc`
    /// is a plain name, and the file is there to be found).
    #[test]
    fn crc_request_with_a_colon_or_for_an_empty_file_is_none() {
        let dir = scratch_dir("colon");
        let pkg = dir.join("game.pkg");
        std::fs::write(&pkg, vec![0u8; 0x20000]).unwrap();
        let s = dummy_session(vec![(pkg, 0x20000)]);
        for name in ["C:evil.crc", "a.crc:stream", "a:b.crc"] {
            if !cfg!(windows) {
                std::fs::write(dir.join(name), b"x").unwrap();
            }
            assert!(resolve_crc(&s, name).unwrap().is_none(), "{name}");
        }
        std::fs::write(dir.join("empty.crc"), b"").unwrap();
        assert!(resolve_crc(&s, "empty.crc").unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A range's timing says where its time went (#1098): reading here, or waiting for the
    /// console to take what was sent.
    #[test]
    fn range_timing_tells_reading_from_waiting_for_the_console() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let mut t = RangeTiming::new(t0);
        assert!(t.summary(t0).contains("first chunk at - ms"));
        t.read(Duration::from_millis(3));
        t.handed(
            1 << 20,
            t0 + Duration::from_millis(5),
            t0 + Duration::from_millis(10),
        );
        t.read(Duration::from_millis(2));
        t.handed(
            1 << 20,
            t0 + Duration::from_millis(12),
            t0 + Duration::from_millis(1012),
        );
        let line = t.summary(t0 + Duration::from_millis(2000));
        assert!(
            line.starts_with("2097152 bytes in 2 chunks, 2000 ms (first chunk at 10 ms)"),
            "{line}"
        );
        assert!(
            line.contains(
                "reading 5 ms, waiting for the console 1005 ms (longest 1000 ms, 1 pauses of 1 s or more)"
            ),
            "{line}"
        );
    }

    /// #1098: a PS5 that takes a response slowly shows as time waiting for the console, and the
    /// reading here stays small, chunk by chunk, so the prepare line can tell the two apart.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_console_taking_a_range_slowly_is_counted_as_waiting_not_reading() {
        use std::time::Duration;
        use tokio_stream::StreamExt;
        let dir = scratch_dir("slowtake");
        let pkg = dir.join("game.pkg");
        let size = 8 * PKG_HOST_STREAM_CHUNK;
        std::fs::write(&pkg, vec![7u8; size as usize]).unwrap();
        let pace = Arc::new(Mutex::new(crate::install::serve_log::Pace::default()));
        let p = Arc::clone(&pace);
        let body = range_body(
            dummy_session(vec![(pkg, size)]),
            ServeSource::Package,
            0,
            size - 1,
            String::new(),
            move |a, b, read, waited| p.lock().unwrap().add(b - a + 1, read, waited),
            |_, _| {},
        );
        let mut data = body.into_data_stream();
        let mut got = 0u64;
        while let Some(chunk) = data.next().await {
            got += chunk.unwrap().len() as u64;
            // The console works on what it has before it reads on.
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        assert_eq!(got, size);
        let p = *pace.lock().unwrap();
        assert_eq!(p.bytes, size);
        assert!(p.wait >= Duration::from_millis(200), "{p:?}");
        assert!(p.read < p.wait, "{p:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The body task used to index the bytes directly: `bytes[0..=0]` of an empty file panicked.
    #[tokio::test]
    async fn an_empty_sibling_crc_ends_the_body_with_an_error_not_a_panic() {
        let dir = scratch_dir("emptybody");
        let pkg = dir.join("game.pkg");
        std::fs::write(&pkg, vec![0u8; 16]).unwrap();
        let s = dummy_session(vec![(pkg, 16)]);
        let body = range_body(
            s,
            ServeSource::SiblingCrc(Arc::new(Vec::new())),
            0,
            0,
            String::new(),
            |_, _, _, _| {},
            |_, _| {},
        );
        assert!(axum::body::to_bytes(body, 1024).await.is_err());
        let full = range_body(
            dummy_session(vec![(dir.join("game.pkg"), 16)]),
            ServeSource::SiblingCrc(Arc::new(b"sidecar".to_vec())),
            2,
            4,
            String::new(),
            |_, _, _, _| {},
            |_, _| {},
        );
        assert_eq!(&axum::body::to_bytes(full, 1024).await.unwrap()[..], b"dec");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A package on a saved server is read several pieces at once, and still handed to the
    /// console (and counted) a megabyte at a time, byte for byte.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_package_on_a_server_is_served_in_large_reads_byte_for_byte() {
        use crate::remote::store::{conn, Protocol, Secret};
        let data: Vec<u8> = (0..(21 * 1024 * 1024 + 7))
            .map(|i| (i % 251) as u8)
            .collect();
        let r = crate::remote::pool::testing::remote_with_shared(
            Arc::new(crate::remote::MemFs::new(&[("/g/a.pkg", &data)])),
            None,
        );
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        let src = crate::remote::range::RemoteRangeSource::open(
            Arc::clone(&r.pool),
            Arc::clone(&r.store),
            &format!("remote://{id}/g/a.pkg"),
            crate::remote::pool::Backoff::instant(),
        )
        .await
        .unwrap();
        let mut s = dummy_session(vec![]);
        s.remote = Some(Arc::new(RemotePkg::Remote(src)));
        assert_eq!(
            read_chunk_for(&s, &ServeSource::Package),
            crate::remote::range::READ_AT_ONCE
        );
        let sent = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&sent);
        let (start, end) = (3u64, data.len() as u64 - 2);
        let body = range_body(
            s,
            ServeSource::Package,
            start,
            end,
            String::new(),
            move |a, b, _, _| log.lock().unwrap().push((a, b)),
            |_, _| {},
        );
        let got = axum::body::to_bytes(body, usize::MAX).await.unwrap();
        assert!(got[..] == data[start as usize..=end as usize]);
        let sent = sent.lock().unwrap();
        let mut next = start;
        for &(a, b) in sent.iter() {
            assert_eq!(a, next);
            assert!(b - a < PKG_HOST_STREAM_CHUNK);
            next = b + 1;
        }
        assert_eq!(next, end + 1);
    }

    /// Name on the PS5 for a package on a saved server (#1170): read with the new bytes in it, in
    /// the same large reads, and the file on the server is as it was.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_renamed_package_on_a_server_is_read_with_its_new_bytes() {
        use crate::remote::store::{conn, Protocol, Secret};
        let data: Vec<u8> = (0..9000).map(|i| (i % 251) as u8).collect();
        let mem = Arc::new(crate::remote::MemFs::new(&[("/g/a.pkg", &data)]));
        let r = crate::remote::pool::testing::remote_with_shared(Arc::clone(&mem), None);
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        let src = crate::remote::range::RemoteRangeSource::open(
            Arc::clone(&r.pool),
            Arc::clone(&r.store),
            &format!("remote://{id}/g/a.pkg"),
            crate::remote::pool::Backoff::instant(),
        )
        .await
        .unwrap();
        let inner = Arc::new(RemotePkg::Remote(src));
        let mut s = dummy_session(vec![]);
        s.remote = Some(Arc::new(RemotePkg::Renamed {
            inner: Arc::clone(&inner),
            patches: vec![ps5upload_fpkg::pkg_name::Patch {
                offset: 4000,
                data: vec![255; 200],
            }],
        }));
        assert_eq!(
            read_chunk_for(&s, &ServeSource::Package),
            crate::remote::range::READ_AT_ONCE
        );
        let mut want = data.clone();
        want[4000..4200].fill(255);
        tokio::task::spawn_blocking(move || {
            let mut open = None;
            let got = read_session_range(&s, 4100, 5000, &mut open).unwrap();
            assert!(got[..] == want[4100..=5000]);
            let got = read_session_range(&s, 0, 8999, &mut open).unwrap();
            assert!(got == want);
            // Known by the bytes the console gets, not the ones on the server.
            let sampled = |data: Vec<u8>| {
                package_fingerprint_from_reader(9000, |o, n| {
                    Some(data[o as usize..(o + n) as usize].to_vec())
                })
                .unwrap()
            };
            let original = inner.fingerprint(9000);
            let renamed = s.remote.as_ref().unwrap().fingerprint(9000);
            assert_eq!(renamed, sampled(want));
            assert_ne!(renamed, original);
            // What can't be renamed says so, and nothing is served renamed.
            let why = RemotePkg::renamed(inner, 9000, "New", false).unwrap_err();
            assert!(why.contains("not a PS4 or PS5 package"), "{why}");
        })
        .await
        .unwrap();
        assert!(mem.bytes("/g/a.pkg").unwrap() == data);
    }

    #[test]
    fn range_header_full_when_absent() {
        let h = HeaderMap::new();
        assert_eq!(parse_range_header(&h, 100).unwrap(), (0, 99));
    }

    #[test]
    fn range_header_explicit() {
        let mut h = HeaderMap::new();
        h.insert(header::RANGE, "bytes=10-20".parse().unwrap());
        assert_eq!(parse_range_header(&h, 100).unwrap(), (10, 20));
    }

    #[test]
    fn range_header_open_end() {
        let mut h = HeaderMap::new();
        h.insert(header::RANGE, "bytes=50-".parse().unwrap());
        assert_eq!(parse_range_header(&h, 100).unwrap(), (50, 99));
    }

    #[test]
    fn range_header_invalid() {
        let mut h = HeaderMap::new();
        h.insert(header::RANGE, "bytes=200-300".parse().unwrap());
        assert!(parse_range_header(&h, 100).is_err());
    }

    #[test]
    fn a_large_range_is_served_whole_never_trimmed() {
        // Sony reads a package's trailing metadata in ONE request whose size
        // scales with the package, and does not re-request a tail it did not
        // get. We used to trim anything over 16 MiB, which is legal HTTP but
        // failed every large install: a 121 GB FF16 asked for 249.6 MiB in one
        // range and was refused with 0x80b211cd immediately after our 16 MiB
        // answer. The body is streamed, so serving it whole is bounded work.
        let mut h = HeaderMap::new();
        let total: u64 = 121 * 1024 * 1024 * 1024;
        let start_at: u64 = 120 * 1024 * 1024 * 1024;
        let want: u64 = 262 * 1024 * 1024; // ~the measured footer read
        h.insert(
            header::RANGE,
            format!("bytes={start_at}-{}", start_at + want - 1)
                .parse()
                .unwrap(),
        );
        let (start, end) = parse_range_header(&h, total).unwrap();
        assert_eq!(start, start_at);
        assert_eq!(
            end - start + 1,
            want,
            "the full requested range must be served"
        );
    }

    #[test]
    fn a_whole_file_range_is_served_whole() {
        // The extreme case: `bytes=0-{total-1}` on a 50 GB package. Streaming
        // means this no longer implies a 50 GB allocation.
        let mut h = HeaderMap::new();
        let total: u64 = 50 * 1024 * 1024 * 1024;
        h.insert(
            header::RANGE,
            format!("bytes=0-{}", total - 1).parse().unwrap(),
        );
        let (start, end) = parse_range_header(&h, total).unwrap();
        assert_eq!((start, end), (0, total - 1));
    }

    #[test]
    fn no_range_header_serves_the_whole_file() {
        // A bare GET now yields the entire package rather than a capped
        // prefix. Returning a truncated body with a 206 was how a non-Range
        // consumer could mistake an incomplete package for a complete one.
        let h = HeaderMap::new();
        let total: u64 = 50 * 1024 * 1024 * 1024;
        let (start, end) = parse_range_header(&h, total).unwrap();
        assert_eq!((start, end), (0, total - 1));
        // And with the whole file covered, it is a plain 200, not a 206.
        assert!(!serve_is_partial(false, end, total));
    }

    #[test]
    fn small_total_no_range_returns_full_file() {
        // Tiny pkg with no Range header: cap doesn't kick in, full
        // file is returned.
        let h = HeaderMap::new();
        let (start, end) = parse_range_header(&h, 100).unwrap();
        assert_eq!(start, 0);
        assert_eq!(end, 99);
    }

    #[test]
    fn serve_partial_status_matches_body_coverage() {
        let total: u64 = 50 * 1024 * 1024 * 1024;
        // A bare GET now covers the whole file, so it is a plain 200 — there is
        // no longer a truncated body that would need a 206 to be honest about.
        let (s, e) = parse_range_header(&HeaderMap::new(), total).unwrap();
        assert_eq!((s, e), (0, total - 1));
        assert!(
            !serve_is_partial(false, e, total),
            "a whole-file bare GET must be 200"
        );
        // The 206 rule still holds for any body that really is a subset.
        assert!(serve_is_partial(false, total - 2, total));
        // Bare GET on a small pkg that fits → bare 200.
        let (_s2, e2) = parse_range_header(&HeaderMap::new(), 100).unwrap();
        assert!(
            !serve_is_partial(false, e2, 100),
            "whole-file bare GET must be 200"
        );
        // Any explicit Range → 206, even if it happens to cover the file.
        assert!(serve_is_partial(true, 99, 100));
    }

    #[test]
    fn an_ordinary_small_range_passes_through_unchanged() {
        // A reasonable BGFT fetch (a few MB) is returned exactly as asked.
        let mut h = HeaderMap::new();
        h.insert(header::RANGE, "bytes=1000-2000".parse().unwrap());
        let (start, end) = parse_range_header(&h, 10_000_000).unwrap();
        assert_eq!(start, 1000);
        assert_eq!(end, 2000);
    }

    #[test]
    fn split_range_reads_within_one_part() {
        let dir = crate::test_tmp::temp_path(format!("pkg-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let p1 = dir.join("a.pkg");
        std::fs::write(&p1, b"abcdefghij").unwrap();
        let s = dummy_session(vec![(p1, 10)]);
        let chunk = read_split_range(&s, 2, 5).unwrap();
        assert_eq!(chunk, b"cdef");
    }

    #[test]
    fn split_range_crosses_parts() {
        let dir = crate::test_tmp::temp_path(format!("pkg-test2-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let p1 = dir.join("a.pkg");
        let p2 = dir.join("a.pkg.0");
        let p3 = dir.join("a.pkg.1");
        std::fs::write(&p1, b"AAAA").unwrap();
        std::fs::write(&p2, b"BBBB").unwrap();
        std::fs::write(&p3, b"CCCC").unwrap();
        let s = dummy_session(vec![(p1, 4), (p2, 4), (p3, 4)]);
        // Take the last byte of part0, all of part1, first byte of part2.
        let chunk = read_split_range(&s, 3, 8).unwrap();
        assert_eq!(chunk, b"ABBBBC");
    }

    /// A body read chunk after chunk keeps its part file open, and still reads the right
    /// bytes when a chunk crosses into the next part or the reads go backwards.
    #[test]
    fn split_range_read_chunk_by_chunk_keeps_the_part_open() {
        let dir = crate::test_tmp::temp_path(format!("pkg-test3-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let (p1, p2) = (dir.join("a.pkg"), dir.join("a.pkg.0"));
        std::fs::write(&p1, b"AAAAaa").unwrap();
        std::fs::write(&p2, b"BBBBbb").unwrap();
        let s = dummy_session(vec![(p1, 6), (p2, 6)]);
        let mut open = None;
        let mut got = Vec::new();
        for start in (0..12).step_by(4) {
            got.extend(read_split_range_keeping(&s, start, start + 3, &mut open).unwrap());
            assert!(open.is_some());
        }
        assert_eq!(got, b"AAAAaaBBBBbb");
        assert_eq!(open.as_ref().map(|o| o.0), Some(1));
        assert_eq!(
            read_split_range_keeping(&s, 1, 4, &mut open).unwrap(),
            b"AAAa"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sessions_lock_recovers_from_poison() {
        // Pin the poison-recovery contract for the sessions Mutex.
        // Every route handler now uses `.lock().unwrap_or_else(|e|
        // e.into_inner())` so a panic that propagates while the lock
        // is held doesn't permanently wedge the install API. This test
        // simulates that exact failure mode: hold the lock, panic
        // (mutex becomes poisoned), then verify a fresh `.lock()`
        // call still recovers the inner data via the recovery
        // pattern.
        let state = PkgInstallState::default();

        // Insert one session before the simulated panic so we can
        // assert the data isn't lost on recovery.
        {
            let mut sessions = state.sessions.lock().unwrap();
            sessions.insert(
                "before-panic".to_string(),
                dummy_session(vec![(PathBuf::from("/tmp/x"), 1)]),
            );
        }

        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // Hold the lock, panic — this is what poisons the mutex.
            let _guard = state.sessions.lock().unwrap();
            panic!("simulated route-handler panic");
        }));
        assert!(result.is_err(), "the panic should propagate");
        assert!(
            state.sessions.is_poisoned(),
            "mutex must be poisoned after a panic-while-holding"
        );

        // The recovery pattern used at every call site in the engine:
        let sessions = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(
            sessions.len(),
            1,
            "data inserted before the panic must still be reachable"
        );
        assert!(sessions.contains_key("before-panic"));
    }

    #[test]
    fn install_start_request_serve_only_defaults_false() {
        // A normal install request (no serve_only key) must default to a
        // real install — serve_only=false — so the staged/normal path is
        // untouched. This is the safety default: any caller that forgets the
        // field gets the install, not a silent no-op.
        let req: InstallStartRequest =
            serde_json::from_str(r#"{"ps5_addr":"1.2.3.4:9120","path":"/x.pkg"}"#).expect("parse");
        assert!(!req.serve_only);
    }

    #[test]
    fn install_start_request_serve_only_true_parses() {
        // The Stream-beta client sends serve_only=true to register the
        // pkg-host session WITHOUT the in-process InstallByPackage (which
        // hangs the FW<11 helper). Pin that the field round-trips so the
        // client↔engine contract can't silently regress to the crashing path.
        let req: InstallStartRequest = serde_json::from_str(
            r#"{"ps5_addr":"1.2.3.4:9120","path":"/x.pkg","serve_only":true}"#,
        )
        .expect("parse");
        assert!(req.serve_only);
    }

    // ── parse_range_header ─────────────────────────────────────────────
    //
    // Pin the RFC 9110 range-header parser so a regression in the suffix-
    // range support or the open-end handling is caught immediately.

    fn range_headers(spec: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            header::RANGE,
            axum::http::HeaderValue::from_str(spec).unwrap(),
        );
        h
    }

    #[test]
    fn range_no_header_returns_prefix_capped() {
        let total = 100_000_000u64;
        let (start, end) = parse_range_header(&HeaderMap::new(), total).unwrap();
        assert_eq!(start, 0);
        assert!(end < total, "end must be capped below total");
    }

    #[test]
    fn range_start_end() {
        let (start, end) = parse_range_header(&range_headers("bytes=100-199"), 1000).unwrap();
        assert_eq!(start, 100);
        assert_eq!(end, 199);
    }

    #[test]
    fn range_open_end() {
        // bytes=500- → start=500, end=total-1
        let (start, end) = parse_range_header(&range_headers("bytes=500-"), 1000).unwrap();
        assert_eq!(start, 500);
        assert_eq!(end, 999);
    }

    #[test]
    fn range_end_past_eof_is_clamped() {
        // What the console's installer sends for the final block of a package
        // that is not 64 KiB-aligned: whole blocks, so the end runs past EOF.
        let (start, end) =
            parse_range_header(&range_headers("bytes=2293760-2359295"), 2319261).unwrap();
        assert_eq!(start, 2293760);
        assert_eq!(end, 2319260);
        // A start past the end is still unsatisfiable.
        assert!(parse_range_header(&range_headers("bytes=2319261-2359295"), 2319261).is_err());
    }

    #[test]
    fn range_suffix() {
        // bytes=-200 → last 200 bytes of a 1000-byte file
        let (start, end) = parse_range_header(&range_headers("bytes=-200"), 1000).unwrap();
        assert_eq!(start, 800);
        assert_eq!(end, 999);
    }

    #[test]
    fn range_suffix_larger_than_total() {
        // bytes=-2000 on a 1000-byte file → saturating_sub gives 0
        let (start, end) = parse_range_header(&range_headers("bytes=-2000"), 1000).unwrap();
        assert_eq!(start, 0);
        assert_eq!(end, 999);
    }

    #[test]
    fn range_invalid_missing_bytes_prefix() {
        let result = parse_range_header(&range_headers("0-99"), 1000);
        assert!(result.is_err());
    }

    #[test]
    fn range_invalid_no_dash() {
        let result = parse_range_header(&range_headers("bytes=100"), 1000);
        assert!(result.is_err());
    }

    #[test]
    fn range_start_after_end_rejected() {
        let result = parse_range_header(&range_headers("bytes=200-100"), 1000);
        assert!(result.is_err());
    }

    fn sample_artifact(kind: &str, size: u64, fp: &str, cid: &str) -> InstalledPkgArtifact {
        InstalledPkgArtifact {
            kind: kind.to_string(),
            path: "/mnt/ext1/user/app/PPSA17221/app.pkg".into(),
            size,
            fingerprint: fp.into(),
            content_id: cid.into(),
            title: String::new(),
        }
    }

    #[test]
    fn ps4_artifact_matches_on_fingerprint() {
        let a = sample_artifact(
            "base",
            3827433472,
            "49983d5f",
            "UP9000-CUSA07842_00-SCUS974290000001",
        );
        assert!(artifact_identity_matches(
            &a,
            "base",
            "UP9000-CUSA07842_00-SCUS974290000001",
            3827433472,
            "49983d5f",
            "PS4GD",
        ));
        assert!(!artifact_identity_matches(
            &a,
            "base",
            "UP9000-CUSA07842_00-SCUS974290000001",
            3827433472,
            "deadbeef",
            "PS4GD",
        ));
    }

    #[test]
    fn the_games_own_file_of_the_same_size_ends_the_wait() {
        const CID: &str = "UP9000-CUSA07183_00-LOCOROCO00000002";
        let a = [sample_artifact("base", 3_940_000_000, "other", CID)];
        assert!(same_game_file(&a, CID, "PS4GD", 3_940_000_000));
        assert!(!same_game_file(&a, CID, "PS4GD", 3_940_000_001));
        assert!(!same_game_file(&a, CID, "PS4GD", 0));
        assert!(!same_game_file(
            &a,
            "UP9000-CUSA07183_00-ANOTHER000000000",
            "PS4GD",
            3_940_000_000
        ));
        // An update shares its game's content id: the game's file says nothing of it.
        assert!(!same_game_file(&a, CID, "PS4DP", 3_940_000_000));
    }

    #[test]
    fn ps5_fpkg_matches_inner_app_pkg_by_content_id() {
        // Outer FIH we streamed vs inner image Sony wrote.
        let inner = sample_artifact(
            "base",
            1_333_460_992,
            "c08d913daab17da3764b0627f70ffa72122f366f959e8e296c3d69adf07ed1cc",
            "UP4433-PPSA17221_00-MINECRAFTPS50000",
        );
        assert!(artifact_identity_matches(
            &inner,
            "base",
            "UP4433-PPSA17221_00-MINECRAFTPS50000",
            1_345_936_761,
            "f9545e9cba776ca44864243b950466e7c55017644e400e1ebfe25e2ec8b3987f",
            "PS5GD",
        ));
        assert!(!artifact_identity_matches(
            &inner,
            "base",
            "UP0000-PPSA00000_00-SOMEOTHERGAME000",
            1_345_936_761,
            "f9545e9cba776ca44864243b950466e7c55017644e400e1ebfe25e2ec8b3987f",
            "PS5GD",
        ));
    }

    #[test]
    fn a_ps5_update_that_landed_as_the_app_is_installed() {
        // YouTube's update package (PS5DP) installs on its own; Sony writes it as app.pkg.
        let fp = "8f864cc3d9350b05b0be0eecd80f6493ed4fedfa54d033630788763217f0569f";
        let app = sample_artifact(
            "base",
            101_515_264,
            fp,
            "UP4381-PPSA01650_00-YOUTUBESIEA00000",
        );
        assert!(exact_bytes_installed(std::slice::from_ref(&app), fp));
        assert!(!exact_bytes_installed(std::slice::from_ref(&app), "other"));
        // No fingerprint is no proof.
        assert!(!exact_bytes_installed(std::slice::from_ref(&app), ""));
    }

    /// Coverage is what makes the stream progress bar honest. Both of the
    /// obvious alternatives were wrong on hardware, in opposite directions.
    #[test]
    fn coverage_counts_distinct_bytes_only() {
        let total = 1_345_936_761u64; // the Minecraft pkg that exposed this
        let mut c = TransferCoverage::new(total);

        // Sony reads the container's trailing index first. A furthest-offset
        // metric read 100% here; coverage says almost nothing has arrived.
        c.mark(total - 4096, total - 1);
        assert!(c.bytes() < total / 100, "tail fetch must not read as done");

        // The bulk, in order.
        c.mark(0, 100_000_000);
        assert!(c.bytes() >= 100_000_000);
        assert!(c.bytes() < total);
    }

    #[test]
    fn coverage_ignores_a_refetch() {
        // Measured: 1.53 GB served for a 1.35 GB package, because Sony
        // re-requests ranges. A summed byte count passes 100% during the
        // transfer; coverage cannot.
        let total = 1_345_936_761u64;
        let mut c = TransferCoverage::new(total);
        c.mark(0, total - 1);
        assert_eq!(c.bytes(), total);
        c.mark(0, total - 1);
        c.mark(500, 900);
        assert_eq!(c.bytes(), total);
    }

    #[test]
    fn coverage_is_never_short_of_the_package() {
        let mut c = TransferCoverage::new(1000);
        c.mark(0, 999);
        assert_eq!(c.bytes(), 1000);
        // A request past the end (a stale Range, or the .crc sidecar's offset
        // space) must not inflate the total.
        c.mark(1000, 5000);
        assert_eq!(c.bytes(), 1000);
        // Degenerate package.
        let empty = TransferCoverage::new(0);
        assert_eq!(empty.bytes(), 0);
    }

    /// The exact request log of a 37.6 MB PS5 package (InternetBrowser-PS5,
    /// FW 13.60). Ten repeated 64 KiB header reads made the raw sum equal the
    /// package size while bytes 65536..720895 had never been asked for; the
    /// session was released, the console's request for them got 410, and the
    /// PS5 download failed after the install was reported done.
    #[test]
    fn coverage_is_short_while_a_range_is_missing_despite_refetches() {
        let total = 37_633_692u64;
        let mut c = TransferCoverage::new(total);
        let mut summed = 0u64;
        let mut serve = |c: &mut TransferCoverage, s: u64, e: u64| {
            c.mark(s, e);
            summed += e - s + 1;
        };
        for _ in 0..5 {
            serve(&mut c, 0, 65_535);
        }
        for _ in 0..7 {
            serve(&mut c, 720_896, 786_431);
        }
        serve(&mut c, 37_617_664, 37_633_691);
        serve(&mut c, 19_660_800, 33_816_575);
        serve(&mut c, 786_432, 19_660_799);
        serve(&mut c, 33_816_576, 37_617_663);
        assert_eq!(summed, total, "the raw sum reads as complete");
        assert_eq!(c.bytes(), total - 655_360);
        assert!(c.bytes() < c.total);
        c.mark(65_536, 720_895);
        assert_eq!(c.bytes(), c.total);
    }

    #[test]
    fn coverage_sees_a_small_hole_in_a_huge_package() {
        // One missing 64 KiB range in 200 GiB must still read as incomplete.
        let total = 200u64 << 30;
        let hole = 100u64 << 30;
        let mut c = TransferCoverage::new(total);
        c.mark(hole + 65_536, total - 1);
        c.mark(0, hole - 1);
        assert_eq!(c.bytes(), total - 65_536);
        assert!(c.bytes() < c.total);
        c.mark(hole, hole + 65_535);
        assert_eq!(c.bytes(), c.total);
    }

    #[test]
    fn coverage_merges_overlapping_and_adjacent_ranges() {
        let mut c = TransferCoverage::new(1000);
        c.mark(100, 199);
        c.mark(300, 399);
        c.mark(150, 349);
        c.mark(400, 499);
        assert_eq!(c.bytes(), 400);
        assert_eq!(c.spans.len(), 1);
        c.mark(0, 99);
        c.mark(500, 999);
        assert_eq!(c.bytes(), c.total);
        assert_eq!(c.spans.len(), 1);
    }
}

#[cfg(test)]
mod container_ip_tests {
    use super::is_container_bridge_ip;

    #[test]
    fn container_bridge_addresses_are_recognised_and_lan_ones_are_not() {
        // Docker Desktop's VM (192.168.65.x) is what its host networking finds on a Mac.
        for ip in [
            "172.17.0.2",
            "172.18.5.9",
            "172.31.255.1",
            "10.88.0.4",
            "192.168.65.3",
            "192.168.65.254",
        ] {
            assert!(is_container_bridge_ip(ip.parse().unwrap()), "{ip}");
        }
        // Real LAN addresses a homelab uses must not trip the warning.
        for ip in [
            "192.168.1.10",
            "192.168.64.2",
            "192.168.66.1",
            "192.168.1.199",
            "10.0.0.168",
            "172.15.0.1",
            "172.32.0.1",
            "10.1.2.3",
        ] {
            assert!(!is_container_bridge_ip(ip.parse().unwrap()), "{ip}");
        }
    }
}

#[cfg(test)]
mod payload_restore_tests {
    use std::borrow::Cow;

    /// A helper image with an empty AVA1 trust slot, as the payload build leaves it.
    fn slotted_elf() -> Vec<u8> {
        let mut elf = vec![0x11u8; 4096];
        elf[..4].copy_from_slice(b"\x7fELF");
        elf[2000..2064].fill(0);
        elf[2000..2009].copy_from_slice(ava1::trust::MAGIC);
        elf
    }

    const KEY: [u8; 32] = [0x5a; 32];

    /// Stands in for `ava1_api::stamped_helper` without touching the real data dir.
    fn stamp_test_key(elf: &[u8]) -> Vec<u8> {
        let mut bytes = elf.to_vec();
        ava1::trust::stamp_program(&mut bytes, Some(&KEY), || None).unwrap();
        bytes
    }

    #[test]
    fn the_restored_helper_is_stamped_before_it_is_sent() {
        let bytes =
            super::payload_restore_bytes(|| Ok(Cow::Owned(slotted_elf())), stamp_test_key).unwrap();
        assert_eq!(
            ava1::trust::read(&bytes),
            Some(KEY),
            "payload-restore sends the helper without passing it through the stamp"
        );
    }

    #[test]
    fn a_helper_that_cannot_be_loaded_is_not_sent() {
        let r = super::payload_restore_bytes(|| Err("no image".into()), stamp_test_key);
        assert_eq!(r.unwrap_err(), "no image");
    }
}

#[cfg(test)]
mod host_net_tests {
    use super::*;

    fn req(profile: &str, confirm: bool) -> AllowFirewallRequest {
        AllowFirewallRequest {
            profile: profile.into(),
            confirm,
        }
    }

    #[test]
    fn the_firewall_is_never_changed_without_the_persons_confirmation() {
        assert!(allow_firewall_decision(&req("Public", false)).is_err());
        assert_eq!(allow_firewall_decision(&req("Public", true)), Ok("Public"));
        assert!(allow_firewall_decision(&req("any", true)).is_err());
        let r: AllowFirewallRequest = serde_json::from_str(r#"{"profile":"Public"}"#).unwrap();
        assert!(!r.confirm, "a missing flag is a no");
        assert!(allow_firewall_decision(&r).is_err());
    }
}

#[cfg(test)]
mod browser_file_intake_tests {
    use super::*;

    /// The size is known from the first line: a package that cannot fit is refused before any of
    /// its tens of gigabytes arrive, not half-way through with a raw I/O error.
    #[tokio::test]
    async fn an_upload_that_cannot_fit_is_refused_before_its_bytes_arrive() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let state = Arc::new(PkgInstallState::restored());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server =
            tokio::spawn(async move { axum::serve(listener, router(state)).await.unwrap() });
        let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let huge = u64::MAX / 2;
        stream
            .write_all(
                format!(
                    "POST /api/pkg/upload HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\
                     Content-Type: multipart/form-data; boundary=boundary\r\n\
                     Content-Length: {huge}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut reply = Vec::new();
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            stream.read_to_end(&mut reply),
        )
        .await;
        server.abort();
        read.expect("answered with no body sent").unwrap();
        let reply = String::from_utf8_lossy(&reply);
        assert!(reply.starts_with("HTTP/1.1 507"), "{reply}");
        assert!(reply.contains("Not enough space"), "{reply}");
    }

    /// Two clicks at once: both get the one link. The second used to meet the first's new session
    /// and be refused as "an install of this exact package is already running".
    #[tokio::test]
    async fn two_copy_link_clicks_at_once_get_one_link() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-link-race-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pkg = dir.join("game.pkg");
        let mut bytes: Vec<u8> = (0..8192).map(|i| (i * 31 + 7) as u8).collect();
        bytes[..4].copy_from_slice(b"\x7FCNT");
        std::fs::write(&pkg, &bytes).unwrap();
        let state = Arc::new(PkgInstallState::restored());
        let create = || {
            let (state, path) = (state.clone(), pkg.to_string_lossy().into_owned());
            tokio::spawn(async move {
                let req = LinkCreateRequest {
                    ps5_addr: "127.0.0.1".into(),
                    path,
                };
                let resp = link_create_handler(State(state), Json(req)).await;
                let status = resp.status();
                let body = axum::body::to_bytes(resp.into_body(), 1 << 16)
                    .await
                    .unwrap();
                let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                (status, v)
            })
        };
        let (a, b) = (create(), create());
        let ((a_status, a), (b_status, b)) = (a.await.unwrap(), b.await.unwrap());
        assert_eq!(a_status, StatusCode::OK, "{a}");
        assert_eq!(b_status, StatusCode::OK, "{b}");
        assert_eq!(a["id"], b["id"], "one file, one link");
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[tokio::test]
    async fn a_browser_can_stage_a_non_package_file_and_remove_only_its_upload() {
        let state = Arc::new(PkgInstallState::restored());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server =
            tokio::spawn(async move { axum::serve(listener, router(state)).await.unwrap() });
        let result = tokio::task::spawn_blocking(move || {
            let body = "--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"../notes.txt\"\r\nContent-Type: application/octet-stream\r\n\r\nhello from browser\r\n--boundary--\r\n";
            let mut response = ureq::post(format!("http://{address}/api/files/upload"))
                .header("content-type", "multipart/form-data; boundary=boundary")
                .send(body.as_bytes()).expect("stage browser file");
            let result: serde_json::Value = serde_json::from_str(&response.body_mut().read_to_string().unwrap()).unwrap();
            assert_eq!(result["filename"], "notes.txt");
            let path = result["path"].as_str().unwrap();
            assert_eq!(std::fs::read(path).unwrap(), b"hello from browser");
            let id = result["upload_id"].as_str().unwrap();
            ureq::delete(format!("http://{address}/api/files/upload/{id}")).call().unwrap();
            assert!(!std::path::Path::new(path).exists());
        }).await;
        server.abort();
        result.unwrap();
    }

    #[test]
    fn a_folder_path_from_the_browser_stays_inside_its_upload() {
        assert_eq!(
            sanitize_relpath("Game/sce_sys/param.json"),
            Some(vec!["Game".into(), "sce_sys".into(), "param.json".into()])
        );
        assert_eq!(
            sanitize_relpath("Game\\./.hidden"),
            Some(vec!["Game".into(), ".hidden".into()])
        );
        assert_eq!(sanitize_relpath("Game/../../etc/passwd"), None);
        assert_eq!(sanitize_relpath("C:/x"), None);
        assert_eq!(sanitize_relpath("/"), None);
    }

    #[tokio::test]
    async fn a_browser_can_stage_a_folder_one_file_at_a_time() {
        let state = Arc::new(PkgInstallState::restored());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server =
            tokio::spawn(async move { axum::serve(listener, router(state)).await.unwrap() });
        let result = tokio::task::spawn_blocking(move || {
            let send = |query: &str, name: &str, data: &str| -> (u16, serde_json::Value) {
                let body = format!("--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\n{data}\r\n--b--\r\n");
                let mut response = ureq::post(format!("http://{address}/api/files/upload?{query}"))
                    .header("content-type", "multipart/form-data; boundary=b")
                    .config()
                    .http_status_as_error(false)
                    .build()
                    .send(body.as_bytes())
                    .unwrap();
                let status = response.status().as_u16();
                let v = serde_json::from_str(&response.body_mut().read_to_string().unwrap()).unwrap();
                (status, v)
            };
            let (status, first) = send("relpath=Game%2Feboot.bin", "eboot.bin", "one");
            assert_eq!(status, 200, "{first}");
            let id = first["upload_id"].as_str().unwrap().to_string();
            let root = std::path::PathBuf::from(first["root"].as_str().unwrap());
            assert_eq!(root.file_name().unwrap(), "Game");
            let (status, second) =
                send(&format!("upload_id={id}&relpath=Game%2Fsce_sys%2Fparam.json"), "param.json", "two");
            assert_eq!(status, 200, "{second}");
            assert_eq!(second["upload_id"], id.as_str());
            assert_eq!(std::fs::read(root.join("eboot.bin")).unwrap(), b"one");
            assert_eq!(std::fs::read(root.join("sce_sys").join("param.json")).unwrap(), b"two");
            let (status, _) = send(&format!("upload_id={id}&relpath=..%2Fescape"), "x", "x");
            assert_eq!(status, 400);
            let (status, _) = send(&format!("upload_id={}&relpath=a", Uuid::new_v4()), "a", "a");
            assert_eq!(status, 404);
            // The first file of a folder that can't fit as a whole: refused before it is stored.
            let (status, refused) = send(
                &format!("relpath=Huge%2Fa&total_bytes={}", u64::MAX),
                "a",
                "a",
            );
            assert_eq!(status, 507, "{refused}");
            ureq::delete(format!("http://{address}/api/files/upload/{id}")).call().unwrap();
            assert!(!root.exists());
        })
        .await;
        server.abort();
        result.unwrap();
    }
}

#[cfg(test)]
mod addon_verify_tests {
    use super::{
        addon_appmeta_path, addon_label, artifact_wait_loop, ArtifactObservation, ArtifactWait,
    };
    use std::time::Duration;

    fn obs(matched: bool, answered: bool, seen_bytes: u64) -> ArtifactObservation {
        ArtifactObservation {
            matched,
            unsupported: false,
            answered,
            seen_bytes,
            check: if matched { "match" } else { "absent" },
        }
    }

    #[test]
    fn the_label_is_the_content_ids_last_part() {
        assert_eq!(
            addon_label("EP3969-PPSA11386_00-007FLCOSTUME0001").as_deref(),
            Some("007FLCOSTUME0001")
        );
        assert_eq!(
            addon_appmeta_path("PPSA11386", "007FLCOSTUME0001"),
            "/user/appmeta/addcont/PPSA11386/007FLCOSTUME0001"
        );
        assert_eq!(addon_label("EP3969-PPSA11386_00-"), None);
        assert_eq!(addon_label("PPSA11386"), None);
        assert_eq!(addon_label("EP3969-PPSA11386_00-../../x"), None);
    }

    /// #776: an add-on with nothing on a drive ends when the idle window runs out, with how the
    /// wait went, instead of holding the job at 99%.
    #[test]
    fn nothing_found_ends_at_the_idle_window() {
        let mut n = 0;
        let r = artifact_wait_loop(
            &mut || {
                n += 1;
                obs(false, true, 0)
            },
            Duration::from_millis(30),
            Duration::from_secs(5),
            Duration::from_millis(5),
            &|| false,
        );
        assert_eq!(r.outcome, ArtifactWait::NotSeen);
        assert!(!r.hit_ceiling);
        assert!(r.checks >= 2 && r.checks as usize == n, "{r:?}");
        assert_eq!(r.last_check, "absent");
        assert!(r.waited_ms >= 30 && r.waited_ms < 5_000, "{r:?}");
    }

    #[test]
    fn found_ends_at_once() {
        let mut calls = 0;
        let r = artifact_wait_loop(
            &mut || {
                calls += 1;
                obs(calls == 3, true, 0)
            },
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_millis(1),
            &|| false,
        );
        assert_eq!(r.outcome, ArtifactWait::Landed);
        assert_eq!(r.checks, 3);
    }

    /// Growth and a silent console both restart the window; the ceiling still ends it.
    #[test]
    fn growth_or_silence_waits_but_the_ceiling_ends_it() {
        let mut seen = 0u64;
        let r = artifact_wait_loop(
            &mut || {
                seen += 1;
                obs(false, true, seen)
            },
            Duration::from_millis(20),
            Duration::from_millis(80),
            Duration::from_millis(2),
            &|| false,
        );
        assert_eq!(r.outcome, ArtifactWait::NotSeen);
        assert!(r.hit_ceiling, "{r:?}");
        assert!(r.most_seen > 1);

        let r = artifact_wait_loop(
            &mut || obs(false, false, 0),
            Duration::from_millis(20),
            Duration::from_millis(80),
            Duration::from_millis(2),
            &|| false,
        );
        assert_eq!(r.outcome, ArtifactWait::NotSeen);
        assert!(r.hit_ceiling, "{r:?}");
    }

    #[test]
    fn a_stop_ends_it() {
        let r = artifact_wait_loop(
            &mut || obs(false, false, 0),
            Duration::from_secs(60),
            Duration::from_secs(60),
            Duration::from_millis(1),
            &|| true,
        );
        assert_eq!(r.outcome, ArtifactWait::NotSeen);
        assert_eq!(r.checks, 1);
    }
}

/// #1060: a large stream install the PS5 stopped asking for at 60%. Serves a large sparse
/// package through the real router the way the console fetches one (ranges deep into the file on
/// kept-alive connections with pauses between them, several connections at once, a range cut off
/// mid-body, a session that is gone), and checks that every range still comes back whole and that
/// the serve log says how each ended.
#[cfg(test)]
mod stream_serve_tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
    use std::net::TcpStream;

    /// Sparse on the Unix file systems the tests run on; a small file elsewhere, where extending
    /// a file may write it out.
    const SIZE: u64 = if cfg!(unix) { 48 << 30 } else { 64 << 20 };
    const MARK: &[u8] = b"PS5UPLOAD-1060";

    /// One request on `c`: (status, body). Reads the whole body unless `cut_after` says to stop
    /// (and then leaves the connection to be dropped).
    fn get(
        c: &mut BufReader<TcpStream>,
        path: &str,
        range: (u64, u64),
        cut_after: Option<usize>,
    ) -> (u16, Vec<u8>) {
        write!(
            c.get_mut(),
            "GET {path} HTTP/1.1\r\nHost: x\r\nRange: bytes={}-{}\r\nUser-Agent: test\r\n\r\n",
            range.0,
            range.1
        )
        .unwrap();
        let mut line = String::new();
        c.read_line(&mut line).unwrap();
        let status: u16 = line.split_whitespace().nth(1).unwrap().parse().unwrap();
        let mut len = 0usize;
        loop {
            let mut h = String::new();
            c.read_line(&mut h).unwrap();
            if h == "\r\n" {
                break;
            }
            if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                len = v.trim().parse().unwrap();
            }
        }
        let want = cut_after.map_or(len, |n| n.min(len));
        let mut body = vec![0u8; want];
        c.read_exact(&mut body).unwrap();
        (status, body)
    }

    fn connect(addr: std::net::SocketAddr) -> BufReader<TcpStream> {
        let s = TcpStream::connect(addr).unwrap();
        s.set_read_timeout(Some(std::time::Duration::from_secs(30)))
            .unwrap();
        BufReader::new(s)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_large_package_is_served_whole_through_pauses_and_cut_connections() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-1060-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pkg = dir.join("big.pkg");
        let deep = SIZE / 5 * 3; // 60% in, where the report stopped
        {
            let mut f = std::fs::File::create(&pkg).unwrap();
            f.set_len(SIZE).unwrap();
            f.seek(SeekFrom::Start(deep)).unwrap();
            f.write_all(MARK).unwrap();
            f.seek(SeekFrom::Start(SIZE - MARK.len() as u64)).unwrap();
            f.write_all(MARK).unwrap();
        }
        let state: PkgInstallStateHandle = Arc::new(PkgInstallState::default());
        let mut s = super::tests::dummy_session(vec![(pkg.clone(), SIZE)]);
        s.id = "sess1060".into();
        state.sessions.lock().unwrap().insert(s.id.clone(), s);
        let app = host_router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let path = "/pkg-host/sess1060/EP0000-PPSA00000_00-TEST000000000000.pkg";

        tokio::task::spawn_blocking(move || {
            // One kept-alive connection, ranges deep in the package with pauses between them.
            let mut c = connect(addr);
            let (code, body) = get(&mut c, path, (deep, deep + (4 << 20) - 1), None);
            assert_eq!(code, 206);
            assert_eq!(body.len(), 4 << 20);
            assert_eq!(&body[..MARK.len()], MARK);
            std::thread::sleep(std::time::Duration::from_secs(3));
            let (code, body) = get(&mut c, path, (SIZE - (1 << 20), SIZE - 1), None);
            assert_eq!(code, 206, "the same connection after a pause");
            assert_eq!(&body[body.len() - MARK.len()..], MARK);

            // Several connections at once, as the console fetches.
            let workers: Vec<_> = (0..4u64)
                .map(|i| {
                    std::thread::spawn(move || {
                        let mut c = connect(addr);
                        for k in 0..3u64 {
                            let a = deep + (i * 3 + k) * (2 << 20);
                            let (code, body) = get(&mut c, path, (a, a + (2 << 20) - 1), None);
                            assert_eq!(code, 206);
                            assert_eq!(body.len(), 2 << 20);
                            std::thread::sleep(std::time::Duration::from_millis(300));
                        }
                    })
                })
                .collect();
            for w in workers {
                w.join().unwrap();
            }

            // A range the console gives up on after a megabyte.
            {
                let mut c = connect(addr);
                let (code, body) = get(&mut c, path, (deep, deep + (64 << 20) - 1), Some(1 << 20));
                assert_eq!(code, 206);
                assert_eq!(body.len(), 1 << 20);
            }
            // The next one is answered whole all the same.
            let (code, body) = get(&mut connect(addr), path, (deep, deep + 99), None);
            assert_eq!((code, body.len()), (206, 100));
            assert_eq!(&body[..MARK.len()], MARK);
        })
        .await
        .unwrap();

        // The cut-off range ends as the PS5 hanging up once the server notices.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let summary = loop {
            let s = state
                .serve_log
                .summary("sess1060", std::time::Instant::now());
            // Both: the last short range is counted as ended a moment after its bytes are out.
            let settled = s.contains("PS5 hung up") && s.contains(" 0 in flight");
            if settled || std::time::Instant::now() > deadline {
                break s;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        };
        assert!(
            summary.starts_with(
                "16 requests, 0 in flight, 1 cut off by the PS5, 0 read errors here, 0 refused"
            ),
            "{summary}"
        );
        assert!(
            summary.contains(&format!("bytes={deep}-{} sent=100 done", deep + 99)),
            "{summary}"
        );
        assert!(
            summary.contains(&format!("bytes={deep}-{} sent=", deep + (64 << 20) - 1)),
            "{summary}"
        );

        // The session released (stopped) under a console still asking: refused, and counted.
        release_serve_session(&state.sessions, "sess1060");
        let code =
            tokio::task::spawn_blocking(move || get(&mut connect(addr), path, (0, 9), None).0)
                .await
                .unwrap();
        assert_eq!(code, 410);
        let summary = state
            .serve_log
            .summary("sess1060", std::time::Instant::now());
        assert!(summary.contains("1 refused"), "{summary}");
        assert!(summary.contains("answered 410"), "{summary}");
        // Gone altogether (aged out): a 404 this server says it gave.
        state.sessions.lock().unwrap().remove("sess1060");
        let code =
            tokio::task::spawn_blocking(move || get(&mut connect(addr), path, (0, 9), None).0)
                .await
                .unwrap();
        assert_eq!(code, 404);
        let summary = state
            .serve_log
            .summary("sess1060", std::time::Instant::now());
        assert!(summary.contains("2 refused"), "{summary}");
        assert!(summary.contains("answered 404"), "{summary}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod installed_state_tests {
    use super::*;
    use ps5upload_core::mgmt::{m, scoped_transport, Method};
    use serde_json::{json, Value};

    type Answer = fn(Method, &Value) -> Result<Value, &'static str>;
    struct Helper(Answer);
    impl ps5upload_core::mgmt::MgmtTransport for Helper {
        fn call(
            &self,
            _addr: &str,
            method: Method,
            label: &str,
            body: &[u8],
            _t: std::time::Duration,
        ) -> anyhow::Result<Option<Vec<u8>>> {
            let v = serde_json::from_slice(body).unwrap_or_default();
            match (self.0)(method, &v) {
                Ok(v) => Ok(Some(v.to_string().into_bytes())),
                Err(cause) => Err(anyhow::Error::new(ps5upload_core::mgmt::MgmtError {
                    label: label.into(),
                    status: 1,
                    cause: cause.into(),
                })),
            }
        }
    }

    const ADDR: &str = "192.0.2.10";
    const ID: &str = "PPSA38500";

    fn state(answer: Answer) -> InstalledState {
        let _t = scoped_transport(std::sync::Arc::new(Helper(answer)));
        read_installed_state(ADDR, ID)
    }

    /// The helper reports an unreadable appinfo.db as a reply (`ok: false`, no rows). Read as "not
    /// installed", it let a base game's reinstall erase the installed copy without a question.
    #[test]
    fn an_unreadable_database_is_never_not_installed() {
        assert_eq!(
            state(|_, _| Ok(json!({"ok": false, "error": "appinfo.db unreadable"}))),
            InstalledState::Unknown
        );
        assert_eq!(state(|_, _| Err("busy")), InstalledState::Unknown);
        assert_eq!(
            state(|_, _| Ok(json!({"ok": true, "title_id": ID, "rows": []}))),
            InstalledState::Absent
        );
        assert_eq!(
            state(|_, _| Ok(json!({"ok": true, "rows": [{"key": "APP_VER", "val": "01.05"}]}))),
            InstalledState::Installed("01.05".into())
        );
        // A PS5 title with its own version key only.
        assert_eq!(
            state(|_, _| Ok(
                json!({"ok": true, "rows": [{"key": "CONTENT_VERSION", "val": "01.000.016"}]})
            )),
            InstalledState::Installed(String::new())
        );
    }

    #[test]
    fn the_drives_settle_what_the_database_could_not_say() {
        let on_disk = |answer: Answer| {
            let _t = scoped_transport(std::sync::Arc::new(Helper(answer)));
            (base_package_on_disk(ADDR, ID), may_be_installed(ADDR, ID))
        };
        fn volumes() -> Value {
            json!({"volumes": [{"path": "/mnt/ext1", "fs_type": "ufs", "mount_from": "",
                "total_bytes": 1, "free_bytes": 1, "writable": true, "is_placeholder": false}]})
        }
        assert_eq!(
            on_disk(|m, _| if m == m::FS_VOLUMES {
                Ok(volumes())
            } else {
                Err("fs_stat_failed_errno_2")
            }),
            (Some(false), false)
        );
        assert_eq!(
            on_disk(|m, b| {
                if m == m::FS_VOLUMES {
                    Ok(volumes())
                } else if b["path"] == "/mnt/ext1/user/app/PPSA38500/app.pkg" {
                    Ok(json!({"kind": "file", "size": 1, "mtime": 0, "mode": 0}))
                } else {
                    Err("fs_stat_failed_errno_2")
                }
            }),
            (Some(true), true)
        );
        assert_eq!(
            on_disk(|m, _| if m == m::FS_VOLUMES {
                Ok(volumes())
            } else {
                Err("fs_stat_failed_errno_5")
            }),
            (None, true)
        );
        assert_eq!(on_disk(|_, _| Err("busy")), (None, true));
    }
}
