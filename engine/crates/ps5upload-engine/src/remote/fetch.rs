//! Copy a file or folder from a saved server to this computer, as a job with progress and
//! Cancel — for the jobs that need the bytes locally (Convert, small inputs like payloads and
//! save zips). And a cheap look at a remote game folder: copy only its metadata files.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::broadcast;
use uuid::Uuid;

use super::pool::Remote;
use super::{Entry, RemoteError, RemoteFs};
use crate::JobState;

/// Chunk size for each server read while copying.
const CHUNK: u64 = 8 * 1024 * 1024;
/// Most files one fetch copies.
const MAX_FILES: usize = 200_000;
/// Space left free after a copy, so it never fills the disk to the last byte.
const HEADROOM: u64 = 1024 * 1024 * 1024;

pub type Jobs = Arc<Mutex<HashMap<Uuid, JobState>>>;

/// What a fetch needs from the engine; tests pass their own.
pub struct FetchDeps {
    pub jobs: Jobs,
    pub events_tx: broadcast::Sender<String>,
    pub free_bytes: fn(&Path) -> Option<u64>,
    pub backoff: super::pool::Backoff,
}

#[derive(Deserialize)]
pub struct FetchBody {
    pub path: String,
    #[serde(default)]
    pub dest_dir: Option<String>,
}

/// Copies this engine made, and what to delete to remove each: the copy itself (plus the
/// other volumes of a RAR set copied beside it), or the temp folder the engine created for it.
/// Only these can be removed through `cleanup`.
fn fetched() -> &'static Mutex<HashMap<PathBuf, Vec<PathBuf>>> {
    static F: OnceLock<Mutex<HashMap<PathBuf, Vec<PathBuf>>>> = OnceLock::new();
    F.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The other volumes of the RAR set `name` starts, among `names` (the same folder), in volume
/// order: `game.part1.rar` → `game.part2.rar`, …; `game.rar` → `game.r00` … `game.r99`, then
/// `game.s00` … `game.s99`, `game.t00` … (WinRAR's old naming continues with the next letter
/// past `.r99`). Empty when `name` is not a set's first volume. UnRAR finds the rest of a set
/// beside the first volume, so a copy of the first alone cannot be extracted.
pub(crate) fn rar_set_siblings(name: &str, names: &[String]) -> Vec<String> {
    let lower = name.to_ascii_lowercase();
    let Some(base) = lower.strip_suffix(".rar") else {
        return Vec::new();
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let mut out: Vec<(u32, String)> = if let Some(at) = base.rfind(".part") {
        let num = &base[at + 5..];
        if !digits(num) || num.parse::<u32>().ok() != Some(1) {
            return Vec::new();
        }
        let prefix = format!("{}.part", &base[..at]);
        names
            .iter()
            .filter_map(|n| {
                let l = n.to_ascii_lowercase();
                if l == lower {
                    return None;
                }
                let num = l.strip_prefix(&prefix)?.strip_suffix(".rar")?;
                if !digits(num) {
                    return None;
                }
                Some((num.parse::<u32>().ok()?, n.clone()))
            })
            .collect()
    } else {
        names
            .iter()
            .filter_map(|n| {
                let (stem, index) = ps5upload_core::archive_extract::rar_old_volume_index(n)?;
                stem.eq_ignore_ascii_case(base).then(|| (index, n.clone()))
            })
            .collect()
    };
    out.sort();
    out.into_iter().map(|(_, n)| n).collect()
}

fn err(code: StatusCode, msg: impl Into<String>) -> Response {
    (code, Json(json!({ "error": msg.into() }))).into_response()
}

fn running(started_at_ms: u64, bytes_sent: u64, total_bytes: u64) -> JobState {
    JobState::Running {
        stage: None,
        started_at_ms,
        bytes_sent,
        total_bytes,
        files: Default::default(),
        skipped_files: 0,
        skipped_bytes: 0,
        files_processing: 0,
        files_finalized: 0,
        files_finalizing_total: 0,
        bytes_finalized: 0,
    }
}

/// The job while it is still finding out what to copy.
fn listing(started_at_ms: u64) -> JobState {
    let mut state = running(started_at_ms, 0, 0);
    if let JobState::Running { stage, .. } = &mut state {
        *stage = Some(crate::JobStage {
            id: "listing".to_string(),
            index: 0,
            count: 2,
            done: 0,
            total: 0,
        });
    }
    state
}

fn failed(started_at_ms: u64, error: String) -> JobState {
    let completed_at_ms = crate::now_ms();
    JobState::Failed {
        started_at_ms,
        completed_at_ms,
        elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
        error,
        error_reason: None,
        error_detail: None,
        error_console: None,
        error_space: None,
    }
}

/// `POST /api/remote/fetch` — copy `path` into `dest_dir` (a new temp folder by default) as a job.
///
/// A folder gets its job id at once and is walked inside the job: one listing per folder, up to
/// [`MAX_FILES`] files, used to hold the request open with nothing to poll or cancel. So what a
/// walk can only tell afterwards (too many files, too big for the disk) ends the job with that
/// error. A single file is looked at first and is refused with a status.
pub(crate) async fn start_fetch(r: Arc<Remote>, deps: FetchDeps, body: FetchBody) -> Response {
    let p = match super::path::parse(&body.path) {
        Ok(p) => p,
        Err(e) => return super::api::remote_err(&e),
    };
    // Held until the copy ends: what it reads can't be deleted from the Collection meanwhile.
    let reading = match crate::image_edit_in_place::Reading::take(Path::new(&body.path)) {
        Ok(reading) => reading,
        Err(why) => return err(StatusCode::CONFLICT, why),
    };
    let looked = r
        .pool
        .with_fs(&r.store, &p.connection_id, |fs| {
            let path = p.path.clone();
            async move {
                let top = fs.stat(&path).await?;
                let siblings = if top.is_dir {
                    Vec::new()
                } else {
                    rar_siblings_of(fs.as_ref(), &path).await?
                };
                Ok((fs, top, siblings))
            }
        })
        .await;
    let (fs, top, siblings) = match looked {
        Ok(v) => v,
        Err(e) => return super::api::remote_err(&e),
    };

    if !top.is_dir {
        let files = vec![(String::new(), top)];
        let plan = match plan_copy(&deps, &body, &p.path, &files, &siblings) {
            Ok(plan) => plan,
            Err((code, msg)) => return err(code, msg),
        };
        let job_id = Uuid::new_v4();
        let cancel = crate::register_transfer_cancel(job_id);
        let started_at_ms = crate::now_ms();
        crate::set_job(
            &deps.jobs,
            &deps.events_tx,
            job_id,
            running(started_at_ms, 0, plan.total),
        );
        tokio::spawn(async move {
            let _reading = reading;
            run_copy(RunCopy {
                r,
                deps,
                job_id,
                started_at_ms,
                cancel,
                fs,
                connection_id: p.connection_id,
                base: p.path,
                is_dir: false,
                files,
                siblings,
                plan,
            })
            .await;
        });
        return accepted(job_id);
    }

    let job_id = Uuid::new_v4();
    let cancel = crate::register_transfer_cancel(job_id);
    let started_at_ms = crate::now_ms();
    crate::set_job(&deps.jobs, &deps.events_tx, job_id, listing(started_at_ms));
    tokio::spawn(async move {
        let _reading = reading;
        let walked = {
            let stop = Arc::clone(&cancel);
            r.pool
                .with_fs(&r.store, &p.connection_id, |fs| {
                    let (path, stop) = (p.path.clone(), Arc::clone(&stop));
                    async move { fs.walk_until(&path, MAX_FILES, &stop).await }
                })
                .await
        };
        let files = match walked {
            Ok(files) => files,
            Err(e) => {
                let state = failed(started_at_ms, super::api::error_with_hint(&e));
                crate::set_job(&deps.jobs, &deps.events_tx, job_id, state);
                return;
            }
        };
        let plan = match plan_copy(&deps, &body, &p.path, &files, &[]) {
            Ok(plan) => plan,
            Err((_, msg)) => {
                let state = failed(started_at_ms, msg);
                crate::set_job(&deps.jobs, &deps.events_tx, job_id, state);
                return;
            }
        };
        crate::set_job(
            &deps.jobs,
            &deps.events_tx,
            job_id,
            running(started_at_ms, 0, plan.total),
        );
        run_copy(RunCopy {
            r,
            deps,
            job_id,
            started_at_ms,
            cancel,
            fs,
            connection_id: p.connection_id,
            base: p.path,
            is_dir: true,
            files,
            siblings: Vec::new(),
            plan,
        })
        .await;
    });
    accepted(job_id)
}

fn accepted(job_id: Uuid) -> Response {
    (
        StatusCode::ACCEPTED,
        Json(json!({ "job_id": job_id.to_string() })),
    )
        .into_response()
}

/// A RAR set's first volume brings the rest of the set with it: (server path, entry) of each.
async fn rar_siblings_of(
    fs: &dyn RemoteFs,
    path: &str,
) -> Result<Vec<(String, Entry)>, RemoteError> {
    let name = path.rsplit('/').next().unwrap_or("").to_string();
    let mut siblings = Vec::new();
    if !name.to_ascii_lowercase().ends_with(".rar") {
        return Ok(siblings);
    }
    let dir = match path.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) => path[..i].to_string(),
    };
    let mut entries = Vec::new();
    let mut cursor = None;
    loop {
        let page = fs.list(&dir, cursor).await?;
        entries.extend(page.entries);
        match page.next_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    let names: Vec<String> = entries
        .iter()
        .filter(|e| !e.is_dir)
        .map(|e| e.name.clone())
        .collect();
    for sib in rar_set_siblings(&name, &names) {
        if let Some(e) = entries.iter().find(|e| e.name == sib) {
            siblings.push((super::path::join(&dir, &sib)?, e.clone()));
        }
    }
    Ok(siblings)
}

/// Where a copy goes, once it is known that it can.
struct CopyPlan {
    total: u64,
    dest_dir: PathBuf,
    dest: PathBuf,
    made_dir: bool,
    /// The names this copy writes, held as its own until the job ends.
    targets: Targets,
}

/// The refusals: too many files, sizes that do not add up, no room, a name already taken.
fn plan_copy(
    deps: &FetchDeps,
    body: &FetchBody,
    server_path: &str,
    files: &[(String, Entry)],
    siblings: &[(String, Entry)],
) -> Result<CopyPlan, (StatusCode, String)> {
    if files.len() >= MAX_FILES {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("That folder has more than {MAX_FILES} files."),
        ));
    }
    // The sizes come from the server: a sum that overflows is refused, not wrapped.
    let Some(total) = total_size(files.iter().chain(siblings.iter()).map(|(_, e)| e.size)) else {
        return Err((
            StatusCode::BAD_REQUEST,
            "The server reports sizes too large to add up.".to_string(),
        ));
    };

    let (dest_dir, made_dir) = match body.dest_dir.as_deref().filter(|d| !d.trim().is_empty()) {
        Some(d) => (crate::fpkg_api::resolve_engine_path(d), false),
        None => (default_copy_root().join(Uuid::new_v4().to_string()), true),
    };
    if let Err(e) = std::fs::create_dir_all(&dest_dir) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("{}: {e}", dest_dir.display()),
        ));
    }
    if let Some(refusal) = (deps.free_bytes)(&dest_dir)
        .and_then(|free| no_room_message(free, total.saturating_add(HEADROOM)))
    {
        if made_dir {
            let _ = std::fs::remove_dir_all(&dest_dir);
        }
        return Err((StatusCode::INSUFFICIENT_STORAGE, refusal));
    }
    let name = server_path
        .rsplit('/')
        .find(|s| !s.is_empty())
        .unwrap_or("server")
        .to_string();
    // What the server calls it lands as one file here, whatever this computer is: `CON`, `a:b`
    // or `x.` is a device, a stream or another name on Windows, and `\x` joined to a folder
    // there is a path from the drive's root (a listed folder's own files get the same rule from
    // `safe_join`). A RAR set's other volumes are named by the server's listing: the same rule.
    if let Some((bad, why)) = std::iter::once(name.as_str())
        .chain(siblings.iter().map(|(_, e)| e.name.as_str()))
        .find_map(|n| unsafe_leaf(n).map(|why| (n, why)))
    {
        if made_dir {
            let _ = std::fs::remove_dir_all(&dest_dir);
        }
        return Err((
            StatusCode::BAD_REQUEST,
            format!("{bad:?} cannot be saved on this computer: {why}."),
        ));
    }
    let dest = dest_dir.join(&name);
    // The copy and a RAR set's other volumes alike: never write over (and later delete) a file
    // that was already there.
    if let Some(taken) = std::iter::once(dest.clone())
        .chain(siblings.iter().map(|(_, e)| dest_dir.join(&e.name)))
        .find(|p| p.exists())
    {
        return Err((
            StatusCode::CONFLICT,
            format!("{} already exists", taken.display()),
        ));
    }
    // A name is free only if no copy running now is on its way to it: its file is not there
    // until the copy ends. Two copies of one file into one folder both passed the look above,
    // wrote the same `.partial`, and the one that lost deleted the finished file of the other.
    let wanted = std::iter::once(dest.clone())
        .chain(siblings.iter().map(|(_, e)| dest_dir.join(&e.name)))
        .collect();
    let targets = Targets::claim(wanted).map_err(|taken| {
        (
            StatusCode::CONFLICT,
            format!("{} is already being copied", taken.display()),
        )
    })?;
    Ok(CopyPlan {
        total,
        dest_dir,
        dest,
        made_dir,
        targets,
    })
}

struct RunCopy {
    r: Arc<Remote>,
    deps: FetchDeps,
    job_id: Uuid,
    started_at_ms: u64,
    cancel: Arc<std::sync::atomic::AtomicBool>,
    fs: Arc<dyn RemoteFs>,
    connection_id: String,
    base: String,
    is_dir: bool,
    files: Vec<(String, Entry)>,
    siblings: Vec<(String, Entry)>,
    plan: CopyPlan,
}

/// The copy, to the job's end.
async fn run_copy(run: RunCopy) {
    let RunCopy {
        r,
        deps,
        job_id,
        started_at_ms,
        cancel,
        fs,
        connection_id,
        base,
        is_dir,
        files,
        siblings,
        plan,
    } = run;
    let CopyPlan {
        total,
        dest_dir,
        dest,
        made_dir,
        targets: _targets,
    } = plan;
    // A RAR set's other volumes land beside the first.
    let sibling_copies: Vec<(String, Entry, PathBuf)> = siblings
        .into_iter()
        .map(|(remote, e)| {
            let local = dest_dir.join(&e.name);
            (remote, e, local)
        })
        .collect();
    let remove_roots: Vec<PathBuf> = if made_dir {
        vec![dest_dir.clone()]
    } else {
        std::iter::once(dest.clone())
            .chain(sibling_copies.iter().map(|(_, _, l)| l.clone()))
            .collect()
    };
    let _being_copied = Copying::new(dest_dir.clone());
    let result = copy_all(CopyJob {
        _fs: fs,
        pool: Arc::clone(&r.pool),
        store: Arc::clone(&r.store),
        id: connection_id,
        base,
        is_dir,
        files,
        siblings: sibling_copies,
        dest: dest.clone(),
        cancel,
        backoff: deps.backoff.clone(),
        report: &|done| {
            crate::set_job(
                &deps.jobs,
                &deps.events_tx,
                job_id,
                running(started_at_ms, done, total),
            )
        },
    })
    .await;
    let completed_at_ms = crate::now_ms();
    match result {
        Ok((file_count, copied)) => {
            fetched()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(dest.clone(), remove_roots);
            crate::set_job(
                &deps.jobs,
                &deps.events_tx,
                job_id,
                JobState::Done {
                    started_at_ms,
                    completed_at_ms,
                    elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
                    tx_id_hex: String::new(),
                    bytes_sent: copied,
                    dest: dest.display().to_string(),
                    files_sent: file_count,
                    skipped_files: 0,
                    skipped_bytes: 0,
                    commit_ack: None,
                },
            );
        }
        Err(e) => {
            // A single file's temporary copy is gone already (`Partial`); a folder takes its
            // own with it. Every handle `copy_all` opened is closed by now; the removal still
            // retries, since Windows can keep a just-closed file locked for a moment.
            let roots = remove_roots.clone();
            let _ = tokio::task::spawn_blocking(move || remove_copies(&roots)).await;
            crate::set_job(
                &deps.jobs,
                &deps.events_tx,
                job_id,
                failed(started_at_ms, e),
            );
        }
    }
}

struct CopyJob<'a> {
    /// Held for the job's lifetime so the pooled session it was listed on stays open.
    _fs: Arc<dyn RemoteFs>,
    pool: Arc<super::pool::Pool>,
    store: Arc<super::store::Store>,
    id: String,
    base: String,
    is_dir: bool,
    files: Vec<(String, Entry)>,
    /// Extra single files copied after `files`: (server path, entry, local path).
    siblings: Vec<(String, Entry, PathBuf)>,
    dest: PathBuf,
    cancel: Arc<std::sync::atomic::AtomicBool>,
    backoff: super::pool::Backoff,
    report: &'a (dyn Fn(u64) + Send + Sync),
}

/// The refusal when `need` bytes do not fit in the `free` bytes of a folder on this computer, else
/// `None`.
pub(crate) fn no_room(free: u64, need: u64) -> Option<Response> {
    no_room_message(free, need).map(|msg| err(StatusCode::INSUFFICIENT_STORAGE, msg))
}

/// What [`no_room`] says, for a refusal that ends a job rather than a request.
fn no_room_message(free: u64, need: u64) -> Option<String> {
    (free < need).then(|| {
        format!(
            "Not enough space: needs {}, {} free.",
            ps5upload_core::units::iec_bytes(need),
            ps5upload_core::units::iec_bytes(free)
        )
    })
}

/// Why one name from a server cannot be a single file or folder name on this computer, whatever
/// this computer is: it would be more than one path component, or a path of its own. On Windows
/// `base.join("\\x")` is `\x` on the base's drive and `base.join("C:x")` leaves the base
/// altogether, so a name is checked as text, never by what this OS's `Path` makes of it.
pub(crate) fn unsafe_leaf(name: &str) -> Option<&'static str> {
    if name.is_empty() || name == "." || name == ".." {
        return Some("not a name");
    }
    if name.contains(['/', '\\']) {
        return Some("a name with a path separator");
    }
    if name.contains('\0') {
        return Some("a name with a NUL");
    }
    // `:` (a drive or a stream), device names, a trailing dot or space.
    ps5upload_core::transfer::host_unsafe_component(name)
}

/// `dest` + a relative path from a server listing, refusing anything that would land outside
/// `dest`: `..`, an absolute path, a drive prefix, or a backslash (a separator on Windows).
fn safe_join(dest: &Path, rel: &str) -> Result<PathBuf, String> {
    use std::path::Component;
    let unsafe_name =
        || format!("The server listed an unsafe name, {rel:?}; nothing was copied past it.");
    if rel.is_empty() || rel.contains('\\') || rel.contains('\0') {
        return Err(unsafe_name());
    }
    let mut out = dest.to_path_buf();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(part)
                if ps5upload_core::transfer::host_unsafe_component(&part.to_string_lossy())
                    .is_none() =>
            {
                out.push(part)
            }
            _ => return Err(unsafe_name()),
        }
    }
    Ok(out)
}

/// Gives a copied file its name. A folder is copied into a folder this job made, so a file
/// already under the name is another of the server's files: two names that differ only in upper
/// and lower case (`Readme.txt`, `README.TXT`) are one name on Windows, macOS and a phone's
/// shared storage, and the rename put the second over the first, the job ending "done" one
/// file short. Refused instead, with both still on the server.
///
/// A single file goes to a name the plan found free; a file that took the name while the copy
/// ran is not replaced either (`rename_new`).
fn name_copied(partial: &Path, local: &Path, in_new_folder: bool) -> Result<(), String> {
    if in_new_folder && local.symlink_metadata().is_ok() {
        let _ = std::fs::remove_file(partial);
        return Err(format!(
            "{}: the server folder has another file whose name differs only in upper and lower \
             case, and this drive keeps one name for both. Nothing was replaced",
            local.display()
        ));
    }
    ps5upload_convert_core::safe_write::rename_new(partial, local).map_err(|e| {
        let _ = std::fs::remove_file(partial);
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!(
                "{} appeared while it was copied, and was left as it is",
                local.display()
            )
        } else {
            format!("{}: {e}", local.display())
        }
    })
}

/// The temporary name a file is copied under, beside `local`: `<name>.<pid>-<n>-<nanos>.partial`,
/// a tag of its own for each file of each copy. A plain `<name>.partial` could be a file of the
/// user's (it was truncated by the copy, and removed when the copy failed).
fn partial_name(local: &Path) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    let mut name = local.as_os_str().to_os_string();
    name.push(format!(
        ".{}-{}-{nanos}.partial",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    PathBuf::from(name)
}

/// The temporary file of a copy that did not end well: removed when this is dropped, unless
/// the file got its name. Only ever a file this copy made (`create_new`).
struct Partial(Option<PathBuf>);

impl Drop for Partial {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = ps5upload_core::archive_extract::remove_path_retrying(&p);
        }
    }
}

/// Copy every file, each to a temporary name of its own ([`partial_name`]) then renamed. Returns the file count and the bytes
/// copied (the listing's total was an estimate).
async fn copy_all(job: CopyJob<'_>) -> Result<(u64, u64), String> {
    let mut done = 0u64;
    let mut work: Vec<(String, PathBuf, &Entry)> = Vec::new();
    for (rel, entry) in &job.files {
        let (remote, local) = if job.is_dir {
            (
                format!("{}/{rel}", job.base.trim_end_matches('/')),
                safe_join(&job.dest, rel)?,
            )
        } else {
            (job.base.clone(), job.dest.clone())
        };
        work.push((remote, local, entry));
    }
    for (remote, entry, local) in &job.siblings {
        work.push((remote.clone(), local.clone(), entry));
    }
    for (remote, local, entry) in work {
        // Checked per file too: a folder of empty files never enters the read loop below.
        if job.cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("cancelled".into());
        }
        let file = job
            .pool
            .with_fs(&job.store, &job.id, |fs| {
                let remote = remote.clone();
                async move { fs.open(&remote).await }
            })
            .await
            .map_err(|e| super::api::error_with_hint(&e))?;
        let file = super::pool::retrying(
            Arc::clone(&job.pool),
            Arc::clone(&job.store),
            job.id.clone(),
            remote.clone(),
            file,
            job.backoff.clone(),
        );
        let partial = partial_name(&local);
        // Local disk work runs on the blocking pool, never on the async workers.
        let mut out = {
            let (local, partial) = (local.clone(), partial.clone());
            blocking(move || {
                if let Some(parent) = local.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("{}: {e}", parent.display()))?;
                }
                // Never over a file that is there: the name is this copy's own.
                std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&partial)
                    .map_err(|e| format!("{}: {e}", partial.display()))
            })
            .await?
        };
        // Ours from here: gone if the copy fails or is cancelled before the file has its name.
        let mut leftover = Partial(Some(partial.clone()));
        // The opened file's own size is the one copied. The listing's is only an estimate for
        // the progress: for a link it is the link's own length (SFTP), and a copy bounded by it
        // was cut short and reported Done.
        let size = file.size();
        let mut off = 0u64;
        while off < size {
            if job.cancel.load(std::sync::atomic::Ordering::Relaxed) {
                return Err("cancelled".into());
            }
            let len = CHUNK.min(size - off);
            let bytes = file
                .read_at(off, len)
                .await
                .map_err(|e| format!("Lost the connection while copying {}: {e}", entry.name))?;
            if bytes.is_empty() {
                return Err(format!("{} ended early on the server", entry.name));
            }
            let n = bytes.len() as u64;
            out = {
                let partial = partial.clone();
                blocking(move || {
                    use std::io::Write;
                    out.write_all(&bytes)
                        .map(|()| out)
                        .map_err(|e| format!("{}: {e}", partial.display()))
                })
                .await?
            };
            off += n;
            done += n;
            (job.report)(done);
        }
        // A copy that did not reach the disk is not a copy: a failed sync fails the job.
        let in_new_folder = job.is_dir;
        blocking(move || {
            ps5upload_pkg::durable::sync_all(&out)
                .map_err(|e| format!("{}: {e}", partial.display()))?;
            drop(out);
            name_copied(&partial, &local, in_new_folder)
        })
        .await?;
        leftover.0 = None;
    }
    Ok(((job.files.len() + job.siblings.len()) as u64, done))
}

/// Runs `f` on the blocking pool; a panic there is an error, not a crash of the job's task.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("disk task failed: {e}"))?
}

/// `POST /api/remote/fetch/cleanup` — remove a copy this engine made. Nothing else.
pub(crate) async fn cleanup(dest: &str) -> Response {
    let key = PathBuf::from(dest);
    let root = fetched()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key);
    let Some(roots) = root else {
        return err(StatusCode::BAD_REQUEST, "That is not a copy this app made.");
    };
    let left = tokio::task::spawn_blocking(move || {
        let failed = remove_copies(&roots);
        // A build's copy folder goes with its last copy.
        for parent in roots.iter().filter_map(|r| r.parent()) {
            if parent.file_name().is_some_and(|n| n == OUTPUT_COPY_DIR) {
                let _ = std::fs::remove_dir(parent);
            }
        }
        // What could not be removed (a file still locked on Windows) stays this copy's, so
        // another cleanup can finish it instead of refusing it as unknown.
        if !failed.is_empty() {
            let paths = failed.iter().map(|(p, _)| p.clone()).collect();
            fetched()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key, paths);
        }
        failed
    })
    .await;
    match left {
        Ok(failed) if failed.is_empty() => Json(json!({ "ok": true })).into_response(),
        Ok(failed) => {
            let (root, e) = &failed[0];
            err(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("{}: {e}", root.display()),
            )
        }
        Err(e) => err(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("disk task failed: {e}"),
        ),
    }
}

/// Remove each copy root, retrying past a short-lived lock. Returns the roots that could not be
/// removed, with why. A file's temporary copy is removed by the copy itself ([`Partial`]); a
/// `<name>.partial` beside a root is not this app's and is never touched.
fn remove_copies(roots: &[PathBuf]) -> Vec<(PathBuf, std::io::Error)> {
    use ps5upload_core::archive_extract::remove_path_retrying;
    let mut failed = Vec::new();
    for root in roots {
        if let Err(e) = remove_path_retrying(root) {
            failed.push((root.clone(), e));
        }
    }
    failed
}

/// Folder the engine copies server files into when the caller names none.
fn default_copy_root() -> PathBuf {
    super::store::staging_root().join("ps5upload-remote")
}

/// Where an older version copied to, swept like the rest so nothing stays behind in it.
fn legacy_copy_root() -> PathBuf {
    std::env::temp_dir().join("ps5upload-remote")
}

/// The folder in an output folder that server copies for a build go in (the client names it).
const OUTPUT_COPY_DIR: &str = ".ps5upload-source";

/// Copies being written now (their folders), which no sweep may touch.
fn copying() -> &'static Mutex<std::collections::HashSet<PathBuf>> {
    static COPYING: OnceLock<Mutex<std::collections::HashSet<PathBuf>>> = OnceLock::new();
    COPYING.get_or_init(Default::default)
}

/// The names (files or folders) the copies running now will write.
fn targets() -> &'static Mutex<std::collections::HashSet<PathBuf>> {
    static TARGETS: OnceLock<Mutex<std::collections::HashSet<PathBuf>>> = OnceLock::new();
    TARGETS.get_or_init(Default::default)
}

/// The names one copy writes, its own until dropped: no other copy takes one of them.
struct Targets(Vec<PathBuf>);

impl Targets {
    /// All of `wanted`, or the first of them another running copy already has.
    fn claim(wanted: Vec<PathBuf>) -> Result<Self, PathBuf> {
        let mut held = targets().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(taken) = wanted.iter().find(|p| held.contains(*p)) {
            return Err(taken.clone());
        }
        held.extend(wanted.iter().cloned());
        Ok(Targets(wanted))
    }
}

impl Drop for Targets {
    fn drop(&mut self) {
        let mut held = targets().lock().unwrap_or_else(|e| e.into_inner());
        for p in &self.0 {
            held.remove(p);
        }
    }
}

/// Marks a folder as being copied into, for as long as it lives.
struct Copying(PathBuf);

impl Copying {
    fn new(dir: PathBuf) -> Self {
        copying()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(dir.clone());
        Copying(dir)
    }
}

impl Drop for Copying {
    fn drop(&mut self) {
        copying()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

/// What a closed app or crash left in `<out>/.ps5upload-source`: a run's folder no copy of this
/// engine is using, untouched for a while (another engine may be using a young one). The folder
/// itself goes once empty, which is also what a finished run leaves.
pub(crate) fn sweep_copies_in_output(out: &Path) {
    sweep_copies_older_than(out, STALE_COPY_AGE);
}

fn sweep_copies_older_than(out: &Path, max_age: std::time::Duration) {
    let root = out.join(OUTPUT_COPY_DIR);
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    let in_use = |dir: &Path| {
        copying()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(dir)
            || fetched()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .any(|(dest, roots)| {
                    dest.starts_with(dir) || roots.iter().any(|r| r.starts_with(dir))
                })
    };
    let now = std::time::SystemTime::now();
    for e in entries.flatten() {
        let path = e.path();
        let stale = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age >= max_age);
        if stale && e.file_type().is_ok_and(|t| t.is_dir()) && !in_use(&path) {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
    // Only when empty.
    let _ = std::fs::remove_dir(&root);
}

/// Copies older than this are left from an earlier run when the engine starts.
const STALE_COPY_AGE: std::time::Duration = std::time::Duration::from_secs(60 * 60);

/// Remove copies a previous run left in the default copy folder: an extract that failed and the
/// app closed before its copy was cleaned up, or a crash. No copy survives a restart in
/// `fetched()`, so nothing could remove them later; only folders untouched for an hour go, so
/// another engine's copy in progress is safe.
pub fn sweep_stale_copies() {
    sweep_stale_copies_in(&default_copy_root(), STALE_COPY_AGE);
    sweep_stale_copies_in(&legacy_copy_root(), STALE_COPY_AGE);
    sweep_stale_copies_in(&inspect_root(), STALE_COPY_AGE);
}

/// Where a server folder's metadata files are mirrored for a look at it. The answer points at the
/// mirror's icon, so a mirror outlives the request; it goes once it is an hour old.
fn inspect_root() -> PathBuf {
    if cfg!(test) {
        // A folder of the test process's own, removed when it exits.
        return crate::test_scratch(
            std::env::temp_dir().join(format!("ps5upload-inspect-root-{}", std::process::id())),
        );
    }
    std::env::temp_dir().join("ps5upload-inspect")
}

fn sweep_stale_copies_in(root: &Path, max_age: std::time::Duration) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age >= max_age);
        if old && e.file_type().is_ok_and(|t| t.is_dir()) {
            let _ = ps5upload_core::archive_extract::remove_path_retrying(&e.path());
        }
    }
}

/// `POST /api/remote/inspect-folder` — what `/api/local/inspect-folder` says, for a folder on a
/// server: only its metadata files are copied (into a local mirror), and the size and file count
/// come from the server's own listing.
pub(crate) async fn inspect_folder(r: &Remote, remote: &str) -> Response {
    let p = match super::path::parse(remote) {
        Ok(p) => p,
        Err(e) => return Json(super::api::failure_body(&e)).into_response(),
    };
    let fs = match r.pool.fs(&r.store, &p.connection_id).await {
        Ok(fs) => fs,
        Err(e) => return Json(super::api::failure_body(&e)).into_response(),
    };
    let result: Result<serde_json::Value, String> = async {
        // The folder's own name, when it can be one here (see `unsafe_leaf`): the mirror is
        // removed and made again below, and must be inside the engine's folder.
        let name = inspect_mirror_name(&p.path);
        // Every other folder looked at since the engine started stays until this runs.
        let _ =
            tokio::task::spawn_blocking(|| sweep_stale_copies_in(&inspect_root(), STALE_COPY_AGE))
                .await;
        let mirror_root =
            inspect_root().join(&blake3::hash(remote.as_bytes()).to_hex().as_str()[..16]);
        let mirror = mirror_root.join(&name);
        let _ = std::fs::remove_dir_all(&mirror);
        std::fs::create_dir_all(mirror.join("sce_sys")).map_err(|e| e.to_string())?;
        for meta in ["param.json", "param.sfo", "icon0.png"] {
            let src = format!("{}/sce_sys/{meta}", p.path.trim_end_matches('/'));
            let Ok(file) = fs.open(&src).await else {
                continue;
            };
            let bytes = file
                .read_at(0, file.size().min(16 * 1024 * 1024))
                .await
                .map_err(|e| e.to_string())?;
            std::fs::write(mirror.join("sce_sys").join(meta), bytes).map_err(|e| e.to_string())?;
        }
        let walked = fs
            .walk(&p.path, MAX_FILES)
            .await
            .map_err(|e| e.to_string())?;
        let at = mirror.clone();
        let mut inspected =
            tokio::task::spawn_blocking(move || ps5upload_core::game_meta::inspect_folder(&at))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| format!("{e:#}"))?;
        inspected.path = remote.to_string();
        // Saturating: a server reporting absurd sizes must not panic the engine.
        inspected.total_size = walked
            .iter()
            .fold(0u64, |t, (_, e)| t.saturating_add(e.size));
        inspected.file_count = walked.len() as u64;
        inspected.skipped_paths = Vec::new();
        Ok(json!({ "ok": true, "result": inspected, "wrapped_hint": null }))
    }
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        // A folder it could not read. `ok` stays for the client's shared shape.
        Err(e) => (
            axum::http::StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({
                "ok": false,
                "hint": super::hints::hint_for(&e),
                "error": e,
            })),
        )
            .into_response(),
    }
}

/// What the mirror of server folder `path` is called under its hash: the folder's name, or
/// `game` when that name is not a plain one on every computer.
fn inspect_mirror_name(path: &str) -> String {
    path.rsplit('/')
        .find(|s| !s.is_empty())
        .filter(|n| unsafe_leaf(n).is_none())
        .unwrap_or("game")
        .to_string()
}

/// The sum of `sizes`, or `None` when it overflows.
fn total_size(sizes: impl IntoIterator<Item = u64>) -> Option<u64> {
    sizes.into_iter().try_fold(0u64, u64::checked_add)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// In a folder the copy made, a second file landing on a name already there is refused,
    /// not put over the first (on a drive that folds case, `README.TXT` after `Readme.txt`).
    #[test]
    fn a_second_file_under_one_name_does_not_replace_the_first() {
        let dir = crate::test_tmp::temp_path(format!("ps5upload-twins-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let local = dir.join("Readme.txt");
        let partial = dir.join("Readme.txt.partial");
        std::fs::write(&partial, b"first").unwrap();
        name_copied(&partial, &local, true).unwrap();
        std::fs::write(&partial, b"second").unwrap();
        let err = name_copied(&partial, &local, true).unwrap_err();
        assert!(err.contains("upper and lower"), "{err}");
        assert_eq!(std::fs::read(&local).unwrap(), b"first");
        assert!(!partial.exists());
        // One file copied to a name the plan found free: placed as before.
        std::fs::write(&partial, b"third").unwrap();
        name_copied(&partial, &dir.join("other.bin"), false).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A closed app's copy goes; one being written or held for a build stays, and the folder
    /// goes once nothing is left in it.
    #[test]
    fn the_output_sweep_takes_only_what_no_build_is_using() {
        let out = crate::test_tmp::temp_path(format!("ps5upload-source-{}", Uuid::new_v4()));
        let root = out.join(OUTPUT_COPY_DIR);
        let (left, writing, held) = (root.join("left"), root.join("writing"), root.join("held"));
        for d in [&left, &writing, &held] {
            std::fs::create_dir_all(d).unwrap();
        }
        let copy = held.join("Game.rar");
        fetched()
            .lock()
            .unwrap()
            .insert(copy.clone(), vec![held.clone()]);
        let guard = Copying::new(writing.clone());
        sweep_copies_older_than(&out, std::time::Duration::ZERO);
        assert!(!left.exists());
        assert!(writing.exists() && held.exists());
        drop(guard);
        fetched().lock().unwrap().remove(&copy);
        sweep_copies_older_than(&out, std::time::Duration::ZERO);
        assert!(!root.exists());
        let _ = std::fs::remove_dir_all(&out);
    }
    use crate::remote::pool::testing::remote_with;

    /// Legal names on a NAS or the PS5, and a device, a stream or another name on Windows.
    #[test]
    fn a_listed_name_this_computer_cannot_hold_is_refused() {
        let dest = Path::new("/tmp/copy");
        for rel in ["CON", "a/aux.dat", "x.", "a/b ", "a:b"] {
            assert!(safe_join(dest, rel).is_err(), "{rel}");
        }
        assert_eq!(
            safe_join(dest, "a/ゲーム.bin").unwrap(),
            dest.join("a").join("ゲーム.bin")
        );
    }

    #[test]
    fn what_fits_exactly_fits() {
        assert!(no_room(100, 100).is_none());
        assert_eq!(
            no_room(99, 100).unwrap().status(),
            StatusCode::INSUFFICIENT_STORAGE
        );
    }

    #[test]
    fn sizes_that_overflow_are_refused_not_wrapped() {
        assert_eq!(total_size([1, 2, 3]), Some(6));
        assert_eq!(total_size([u64::MAX, 1]), None);
        assert_eq!(total_size([]), Some(0));
    }
    use crate::remote::store::{conn, Protocol, Secret};
    use crate::remote::MemFs;

    async fn json_of(resp: Response) -> (StatusCode, serde_json::Value) {
        let code = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            code,
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
        )
    }

    fn deps(free: fn(&Path) -> Option<u64>) -> (FetchDeps, Jobs) {
        let jobs: Jobs = Arc::new(Mutex::new(HashMap::new()));
        let (events_tx, _) = broadcast::channel(64);
        (
            FetchDeps {
                jobs: Arc::clone(&jobs),
                events_tx,
                free_bytes: free,
                backoff: crate::remote::pool::Backoff::instant(),
            },
            jobs,
        )
    }

    fn plenty(_: &Path) -> Option<u64> {
        Some(u64::MAX / 2)
    }
    fn tiny(_: &Path) -> Option<u64> {
        Some(1024)
    }

    async fn wait(jobs: &Jobs, id: Uuid) -> JobState {
        for _ in 0..500 {
            let st = jobs.lock().unwrap().get(&id).cloned();
            if let Some(s @ (JobState::Done { .. } | JobState::Failed { .. })) = st {
                return s;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("job never finished");
    }

    fn setup(files: &[(&str, &[u8])]) -> (Arc<Remote>, String) {
        let r = remote_with(MemFs::new(files), None);
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        (r, id)
    }

    #[tokio::test]
    async fn copies_a_folder_byte_for_byte_and_cleans_it_up() {
        let big: Vec<u8> = (0..(9 * 1024 * 1024)).map(|i| (i % 249) as u8).collect();
        let (r, id) = setup(&[("/g/eboot.bin", &big), ("/g/sce_sys/param.json", b"{}")]);
        let (d, jobs) = deps(plenty);
        let dest_dir = crate::remote::store::test_dir();
        let (code, out) = json_of(
            start_fetch(
                Arc::clone(&r),
                d,
                FetchBody {
                    path: format!("remote://{id}/g"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        assert_eq!(code, StatusCode::ACCEPTED, "{out}");
        let job: Uuid = out["job_id"].as_str().unwrap().parse().unwrap();
        let JobState::Done {
            dest, bytes_sent, ..
        } = wait(&jobs, job).await
        else {
            panic!("fetch failed")
        };
        assert_eq!(PathBuf::from(&dest), dest_dir.join("g"));
        assert_eq!(bytes_sent, big.len() as u64 + 2);
        assert!(std::fs::read(dest_dir.join("g/eboot.bin")).unwrap() == big);
        assert_eq!(
            std::fs::read(dest_dir.join("g/sce_sys/param.json")).unwrap(),
            b"{}"
        );
        assert!(!dest_dir.join("g/eboot.bin.partial").exists());

        let (code, _) = json_of(cleanup("/etc").await).await;
        assert_eq!(
            code,
            StatusCode::BAD_REQUEST,
            "only fetched copies can be removed"
        );
        let (code, _) = json_of(cleanup(&dest).await).await;
        assert_eq!(code, StatusCode::OK);
        assert!(!dest_dir.join("g").exists());
    }

    #[tokio::test]
    async fn refuses_before_copying_when_the_disk_is_too_small() {
        let (r, id) = setup(&[("/a.pkg", &[1u8; 4096])]);
        let (d, _jobs) = deps(tiny);
        let dest_dir = crate::remote::store::test_dir();
        let (code, out) = json_of(
            start_fetch(
                r,
                d,
                FetchBody {
                    path: format!("remote://{id}/a.pkg"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        assert_eq!(code, StatusCode::INSUFFICIENT_STORAGE);
        assert!(out["error"].as_str().unwrap().contains("Not enough space"));
        assert!(!dest_dir.join("a.pkg").exists());
    }

    /// A folder is listed inside its job, so what only the listing can tell ends the job.
    #[tokio::test]
    async fn a_folder_gets_its_job_at_once_and_no_room_ends_it_with_the_reason() {
        let (r, id) = setup(&[("/game/a.bin", &[1u8; 4096])]);
        let (d, jobs) = deps(tiny);
        let dest_dir = crate::remote::store::test_dir();
        let (code, out) = json_of(
            start_fetch(
                r,
                d,
                FetchBody {
                    path: format!("remote://{id}/game"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        assert_eq!(code, StatusCode::ACCEPTED);
        let job: Uuid = out["job_id"].as_str().unwrap().parse().unwrap();
        let JobState::Failed { error, .. } = wait(&jobs, job).await else {
            panic!("the job must fail");
        };
        assert!(error.contains("Not enough space"), "{error}");
        assert!(!dest_dir.join("game").exists());
    }

    /// Cancel works from the moment the job has an id, and reads as a cancel: the client compares
    /// the text.
    #[tokio::test]
    async fn a_folder_being_listed_can_be_cancelled() {
        let (r, id) = setup(&[("/game/a.bin", &[1u8; 16])]);
        let (d, jobs) = deps(plenty);
        let dest_dir = crate::remote::store::test_dir();
        let (code, out) = json_of(
            start_fetch(
                r,
                d,
                FetchBody {
                    path: format!("remote://{id}/game"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        assert_eq!(code, StatusCode::ACCEPTED);
        let job: Uuid = out["job_id"].as_str().unwrap().parse().unwrap();
        assert!(crate::signal_transfer_cancel(job));
        let JobState::Failed { error, .. } = wait(&jobs, job).await else {
            panic!("the job must end as cancelled");
        };
        assert_eq!(error, "cancelled");
        assert!(!dest_dir.join("game").exists());
    }

    #[test]
    fn a_cancelled_walk_keeps_the_text_the_client_compares() {
        let e = crate::remote::walk_cancelled();
        assert_eq!(crate::remote::api::error_with_hint(&e), "cancelled");
    }

    #[tokio::test]
    async fn a_failed_copy_leaves_nothing_behind() {
        let mem = Arc::new(MemFs::new(&[("/a.pkg", &[1u8; 100])]));
        let r = crate::remote::pool::testing::remote_with_shared(Arc::clone(&mem), None);
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        mem.fail_next_reads(100);
        let (d, jobs) = deps(plenty);
        let dest_dir = crate::remote::store::test_dir();
        let (_, out) = json_of(
            start_fetch(
                r,
                d,
                FetchBody {
                    path: format!("remote://{id}/a.pkg"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        let job: Uuid = out["job_id"].as_str().unwrap().parse().unwrap();
        assert!(matches!(wait(&jobs, job).await, JobState::Failed { .. }));
        assert_eq!(std::fs::read_dir(&dest_dir).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn inspects_a_remote_game_folder_from_its_metadata() {
        let param = br#"{"titleId":"PPSA01234","contentId":"UP0000-PPSA01234_00-GAME000000000000","localizedParameters":{"defaultLanguage":"en-US","en-US":{"titleName":"Test Game"}}}"#;
        let (r, id) = setup(&[
            ("/g/sce_sys/param.json", param),
            ("/g/eboot.bin", &[0u8; 1000]),
        ]);
        let (code, out) = json_of(inspect_folder(&r, &format!("remote://{id}/g")).await).await;
        assert_eq!(code, StatusCode::OK, "{out}");
        assert_eq!(out["ok"], true);
        assert_eq!(out["result"]["title_id"], "PPSA01234");
        assert_eq!(out["result"]["meta_source"], "param.json");
        assert_eq!(out["result"]["file_count"], 2);
        assert_eq!(out["result"]["path"], format!("remote://{id}/g"));
    }

    /// Checked as text, so the same on every OS: on Windows each of these, joined to a folder,
    /// is a path outside it.
    #[test]
    fn a_server_name_that_is_a_path_is_never_a_file_name() {
        for bad in [
            "\\Windows\\Temp\\x",
            "\\x",
            "a\\b",
            "\\\\host\\share",
            "a/b",
            "/etc",
            "C:",
            "C:x",
            "c:\\x",
            "a\0b",
            "..",
            ".",
            "",
            "..\\x",
        ] {
            assert!(unsafe_leaf(bad).is_some(), "{bad:?}");
            assert_ne!(inspect_mirror_name(&format!("/games/{bad}")), bad);
        }
        assert_eq!(inspect_mirror_name("/games/\\Windows"), "game");
        assert_eq!(inspect_mirror_name("/games/My Game/"), "My Game");
        assert_eq!(inspect_mirror_name("/"), "game");
        for ok in ["Game.pkg", "ゲーム", "a b (1).rar", "..hidden"] {
            assert!(unsafe_leaf(ok).is_none(), "{ok}");
        }
    }

    /// Two copies of one file into one folder: the second is refused while the first runs (its
    /// file is not there yet, so "already exists" could not tell). Both used to write the same
    /// partial, and the one that lost deleted the finished file of the other.
    #[tokio::test]
    async fn a_second_copy_to_a_name_still_being_copied_is_refused() {
        let dest_dir = crate::remote::store::test_dir();
        let entry = Entry {
            name: "a.pkg".into(),
            is_dir: false,
            size: 1,
            mtime: None,
        };
        let plan = |d: &FetchDeps| {
            plan_copy(
                d,
                &FetchBody {
                    path: String::new(),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
                "/dl/a.pkg",
                &[(String::new(), entry.clone())],
                &[],
            )
        };
        let (d, _jobs) = deps(plenty);
        let first = plan(&d)
            .map_err(|e| e.1)
            .expect("the first copy is planned");
        let second = plan(&d).err().expect("the second is refused");
        assert_eq!(second.0, StatusCode::CONFLICT);
        assert!(second.1.contains("already being copied"), "{}", second.1);
        // Once the first has ended the name is free again (nothing was written here).
        drop(first);
        assert!(plan(&d).is_ok());
        let _ = std::fs::remove_dir_all(&dest_dir);
    }

    /// A file or a RAR volume whose name starts with a backslash is refused before anything is
    /// made for it.
    #[tokio::test]
    async fn a_backslash_name_is_refused_as_a_copy_and_as_a_rar_volume() {
        let (r, id) = setup(&[
            ("/dl/\\evil.pkg", b"x"),
            ("/set/g.part1.rar", b"one"),
            ("/set/g.part2.rar", b"two"),
        ]);
        let dest_dir = crate::remote::store::test_dir();
        let (d, _jobs) = deps(plenty);
        let (code, out) = json_of(
            start_fetch(
                Arc::clone(&r),
                d,
                FetchBody {
                    path: format!("remote://{id}/dl/%5Cevil.pkg"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST, "{out}");
        // The listing's own name for a set's volume, as a hostile server would give it.
        let (d, _jobs) = deps(plenty);
        let entry = |name: &str| Entry {
            name: name.to_string(),
            is_dir: false,
            size: 3,
            mtime: None,
        };
        let refused = plan_copy(
            &d,
            &FetchBody {
                path: String::new(),
                dest_dir: Some(dest_dir.display().to_string()),
            },
            "/set/g.part1.rar",
            &[(String::new(), entry("g.part1.rar"))],
            &[("/set/g.part2.rar".into(), entry("\\g.part2.rar"))],
        );
        assert_eq!(refused.err().map(|e| e.0), Some(StatusCode::BAD_REQUEST));
        assert_eq!(std::fs::read_dir(&dest_dir).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&dest_dir);
    }

    /// A listing that gives a link's own length (SFTP) used to end the copy after that many
    /// bytes, as Done. The opened file's size is the one copied, whatever the listing said.
    #[tokio::test]
    async fn a_link_listed_at_a_few_bytes_copies_the_whole_file() {
        let real: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
        let (r, id) = setup(&[("/g/big.bin", &real)]);
        let dest_dir = crate::remote::store::test_dir();
        std::fs::create_dir_all(&dest_dir).unwrap();
        // 12: a link's own length. 0: no size given. 500000: a listing out of date.
        for listed in [12u64, 0, 500_000, real.len() as u64] {
            let dest = dest_dir.join(format!("listed-{listed}"));
            let fs = r.pool.fs(&r.store, &id).await.unwrap();
            let got = copy_all(CopyJob {
                _fs: fs,
                pool: Arc::clone(&r.pool),
                store: Arc::clone(&r.store),
                id: id.clone(),
                base: "/g".into(),
                is_dir: true,
                files: vec![(
                    "big.bin".into(),
                    Entry {
                        name: "big.bin".into(),
                        is_dir: false,
                        size: listed,
                        mtime: None,
                    },
                )],
                siblings: Vec::new(),
                dest: dest.clone(),
                cancel: Arc::default(),
                backoff: crate::remote::pool::Backoff::instant(),
                report: &|_| {},
            })
            .await;
            assert_eq!(got, Ok((1, real.len() as u64)), "listed {listed}");
            assert!(std::fs::read(dest.join("big.bin")).unwrap() == real);
            assert!(!dest.join("big.bin.partial").exists());
        }
        let _ = std::fs::remove_dir_all(&dest_dir);
    }

    #[test]
    fn safe_join_keeps_everything_inside() {
        let d = Path::new("/out");
        assert_eq!(safe_join(d, "a/b.bin").unwrap(), Path::new("/out/a/b.bin"));
        for bad in ["../x", "a/../../x", "/etc/x", "a\\..\\x", "", "./../x"] {
            assert!(safe_join(d, bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn a_hostile_listing_cannot_write_outside_the_destination() {
        // A server that lists "../escape" (or an absolute name) inside the folder being copied.
        let (r, id) = setup(&[("/g/ok.bin", b"fine"), ("/g/../escape", b"owned")]);
        let (d, jobs) = deps(plenty);
        let dest_dir = crate::remote::store::test_dir().join("inner");
        std::fs::create_dir_all(&dest_dir).unwrap();
        let (_, out) = json_of(
            start_fetch(
                r,
                d,
                FetchBody {
                    path: format!("remote://{id}/g"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        let job: Uuid = out["job_id"].as_str().unwrap().parse().unwrap();
        let end = wait(&jobs, job).await;
        assert!(
            matches!(end, JobState::Failed { .. }),
            "an unsafe name must fail the copy"
        );
        assert!(!dest_dir.join("escape").exists());
        assert!(
            !dest_dir.parent().unwrap().join("escape").exists(),
            "wrote outside the destination"
        );
    }

    #[test]
    fn a_first_rar_volume_names_its_set() {
        let names: Vec<String> = [
            "g.part1.rar",
            "g.part2.rar",
            "g.part10.rar",
            "g.part2.rar.txt",
            "h.part2.rar",
            "old.rar",
            "old.r00",
            "old.r01",
            "old.r0x",
            "x.zip",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(
            rar_set_siblings("g.part1.rar", &names),
            ["g.part2.rar", "g.part10.rar"]
        );
        assert_eq!(
            rar_set_siblings("G.PART01.RAR", &["G.PART02.RAR".into()]),
            ["G.PART02.RAR"]
        );
        assert_eq!(rar_set_siblings("old.rar", &names), ["old.r00", "old.r01"]);
        // Not a first volume, or not a set: nothing extra.
        assert!(rar_set_siblings("g.part2.rar", &names).is_empty());
        assert!(rar_set_siblings("x.zip", &names).is_empty());
    }

    /// The reported set: `.rar`, `.r00`…`.r99`, `.s00`…`.s99`, `.t00`…. Only the `.rNN` third
    /// used to be copied, so UnRAR stopped at the missing `.s00`.
    #[test]
    fn an_old_style_set_brings_every_letter_in_order() {
        let mut names: Vec<String> = vec!["Game.rar".into(), "Other.s00".into(), "Game.q00".into()];
        // Shuffled on purpose: the listing order must not matter.
        for i in (0..250).rev() {
            names.push(
                ps5upload_core::archive_extract::rar_old_volume_name("Game", i, false).unwrap(),
            );
        }
        let got = rar_set_siblings("Game.rar", &names);
        assert_eq!(got.len(), 250);
        assert_eq!(got[0], "Game.r00");
        assert_eq!(got[99], "Game.r99");
        assert_eq!(got[100], "Game.s00");
        assert_eq!(got[199], "Game.s99");
        assert_eq!(got[200], "Game.t00");
        assert_eq!(got[249], "Game.t49");
        // The stem matches without regard to case, as on the disks these sets come from.
        assert_eq!(
            rar_set_siblings("game.RAR", &["GAME.R00".into(), "game.S00".into()]),
            ["GAME.R00", "game.S00"]
        );
    }

    #[tokio::test]
    async fn a_multi_part_rar_arrives_with_every_volume_and_leaves_with_them() {
        let (r, id) = setup(&[
            ("/dl/g.part1.rar", b"one"),
            ("/dl/g.part2.rar", b"two"),
            ("/dl/g.part3.rar", b"three"),
            ("/dl/other.rar", b"x"),
        ]);
        let (d, jobs) = deps(plenty);
        let dest_dir = crate::remote::store::test_dir();
        let (code, out) = json_of(
            start_fetch(
                Arc::clone(&r),
                d,
                FetchBody {
                    path: format!("remote://{id}/dl/g.part1.rar"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        assert_eq!(code, StatusCode::ACCEPTED, "{out}");
        let job: Uuid = out["job_id"].as_str().unwrap().parse().unwrap();
        let JobState::Done {
            dest, bytes_sent, ..
        } = wait(&jobs, job).await
        else {
            panic!("fetch failed")
        };
        assert_eq!(PathBuf::from(&dest), dest_dir.join("g.part1.rar"));
        assert_eq!(bytes_sent, 11);
        assert_eq!(
            std::fs::read(dest_dir.join("g.part3.rar")).unwrap(),
            b"three"
        );
        assert!(!dest_dir.join("other.rar").exists());
        let (code, _) = json_of(cleanup(&dest).await).await;
        assert_eq!(code, StatusCode::OK);
        for v in ["g.part1.rar", "g.part2.rar", "g.part3.rar"] {
            assert!(!dest_dir.join(v).exists(), "{v}");
        }
    }

    /// An old-style set past `.r99` (`.s00`, `.t00` …) arrives whole, and leaves whole.
    #[tokio::test]
    async fn an_old_style_rar_set_arrives_with_its_s_and_t_volumes() {
        let (r, id) = setup(&[
            ("/dl/g.rar", b"0"),
            ("/dl/g.r00", b"1"),
            ("/dl/g.r99", b"2"),
            ("/dl/g.s00", b"3"),
            ("/dl/g.s99", b"4"),
            ("/dl/g.t00", b"5"),
        ]);
        let (d, jobs) = deps(plenty);
        let dest_dir = crate::remote::store::test_dir();
        let (code, out) = json_of(
            start_fetch(
                Arc::clone(&r),
                d,
                FetchBody {
                    path: format!("remote://{id}/dl/g.rar"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        assert_eq!(code, StatusCode::ACCEPTED, "{out}");
        let job: Uuid = out["job_id"].as_str().unwrap().parse().unwrap();
        let JobState::Done {
            dest, bytes_sent, ..
        } = wait(&jobs, job).await
        else {
            panic!("fetch failed")
        };
        assert_eq!(bytes_sent, 6);
        for v in ["g.rar", "g.r00", "g.r99", "g.s00", "g.s99", "g.t00"] {
            assert!(dest_dir.join(v).exists(), "{v} was not copied");
        }
        let (code, _) = json_of(cleanup(&dest).await).await;
        assert_eq!(code, StatusCode::OK);
        for v in ["g.rar", "g.r00", "g.r99", "g.s00", "g.s99", "g.t00"] {
            assert!(!dest_dir.join(v).exists(), "{v} was left behind");
        }
    }

    /// Copies a previous run left in the copy folder go when the engine starts; a fresh one
    /// (another engine's, still copying) stays.
    #[test]
    fn stale_copies_are_swept_and_fresh_ones_kept() {
        let root = crate::remote::store::test_dir();
        let old = root.join("old-copy");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("g.r00"), b"x").unwrap();
        sweep_stale_copies_in(&root, std::time::Duration::from_secs(3600));
        assert!(old.exists(), "a fresh copy was removed");
        sweep_stale_copies_in(&root, std::time::Duration::ZERO);
        assert!(!old.exists(), "a stale copy was left behind");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A `<name>.partial` beside a copy is not this app's (its own temporary names carry a
    /// tag): removing a copy leaves it alone.
    #[test]
    fn remove_copies_never_takes_a_file_named_like_a_partial() {
        let dir = crate::remote::store::test_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("g.rar");
        std::fs::write(&file, b"x").unwrap();
        std::fs::write(dir.join("g.s00.partial"), b"y").unwrap();
        let failed = remove_copies(&[file.clone(), dir.join("g.s00")]);
        assert!(failed.is_empty());
        assert!(!file.exists());
        assert_eq!(std::fs::read(dir.join("g.s00.partial")).unwrap(), b"y");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The folder a file is copied into already holds a file called `<name>.partial` (the
    /// user's own): a copy that works and a copy that fails both leave it as it is, the failed
    /// one leaves nothing of its own behind, and a file that takes the name while the copy
    /// runs is not replaced.
    #[tokio::test]
    async fn a_copy_never_touches_a_file_named_like_its_partial() {
        // More than one read, so a Stop lands between two.
        let real: Vec<u8> = (0..(9 * 1024 * 1024)).map(|i| (i % 241) as u8).collect();
        let size = real.len() as u64;
        let (r, id) = setup(&[("/g/a.pkg", &real)]);
        let dest_dir = crate::remote::store::test_dir();
        std::fs::create_dir_all(&dest_dir).unwrap();
        let theirs = dest_dir.join("a.pkg.partial");
        std::fs::write(&theirs, b"the user's own file").unwrap();
        let job = |dest: PathBuf, cancel: Arc<std::sync::atomic::AtomicBool>| {
            let (r, id) = (Arc::clone(&r), id.clone());
            async move {
                let fs = r.pool.fs(&r.store, &id).await.unwrap();
                copy_all(CopyJob {
                    _fs: fs,
                    pool: Arc::clone(&r.pool),
                    store: Arc::clone(&r.store),
                    id: id.clone(),
                    base: "/g/a.pkg".into(),
                    is_dir: false,
                    files: vec![(
                        "a.pkg".into(),
                        Entry {
                            name: "a.pkg".into(),
                            is_dir: false,
                            size,
                            mtime: None,
                        },
                    )],
                    siblings: Vec::new(),
                    dest,
                    cancel,
                    backoff: crate::remote::pool::Backoff::instant(),
                    report: &|_| {},
                })
                .await
            }
        };
        let names = |dir: &Path| {
            let mut v: Vec<String> = std::fs::read_dir(dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            v.sort();
            v
        };
        // A copy that fails (cancelled before its first byte).
        let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancelled = {
            let fs = r.pool.fs(&r.store, &id).await.unwrap();
            let stop = Arc::clone(&stopped);
            copy_all(CopyJob {
                _fs: fs,
                pool: Arc::clone(&r.pool),
                store: Arc::clone(&r.store),
                id: id.clone(),
                base: "/g/a.pkg".into(),
                is_dir: false,
                files: vec![(
                    "a.pkg".into(),
                    Entry {
                        name: "a.pkg".into(),
                        is_dir: false,
                        size,
                        mtime: None,
                    },
                )],
                siblings: Vec::new(),
                dest: dest_dir.join("a.pkg"),
                cancel: Arc::clone(&stopped),
                backoff: crate::remote::pool::Backoff::instant(),
                // Stopped once the temporary file is open and the first bytes are in it.
                report: &move |_| stop.store(true, std::sync::atomic::Ordering::Relaxed),
            })
            .await
        };
        assert_eq!(cancelled, Err("cancelled".to_string()));
        assert_eq!(
            names(&dest_dir),
            ["a.pkg.partial"],
            "a leftover of the copy"
        );
        assert_eq!(std::fs::read(&theirs).unwrap(), b"the user's own file");

        // A copy that works.
        let got = job(dest_dir.join("a.pkg"), Arc::default()).await;
        assert_eq!(got, Ok((1, size)));
        assert!(std::fs::read(dest_dir.join("a.pkg")).unwrap() == real);
        assert_eq!(std::fs::read(&theirs).unwrap(), b"the user's own file");
        assert_eq!(names(&dest_dir), ["a.pkg", "a.pkg.partial"]);

        // The name is taken by the time the copy ends: what took it stays.
        std::fs::write(dest_dir.join("a.pkg"), b"took the name").unwrap();
        let e = job(dest_dir.join("a.pkg"), Arc::default())
            .await
            .unwrap_err();
        assert!(e.contains("was left as it is"), "{e}");
        assert_eq!(
            std::fs::read(dest_dir.join("a.pkg")).unwrap(),
            b"took the name"
        );
        assert_eq!(names(&dest_dir), ["a.pkg", "a.pkg.partial"]);
        let _ = std::fs::remove_dir_all(&dest_dir);
    }

    #[tokio::test]
    async fn a_rar_volume_already_in_the_folder_is_never_overwritten() {
        let (r, id) = setup(&[("/dl/g.part1.rar", b"one"), ("/dl/g.part2.rar", b"two")]);
        let (d, _jobs) = deps(plenty);
        let dest_dir = crate::remote::store::test_dir();
        std::fs::create_dir_all(&dest_dir).unwrap();
        std::fs::write(dest_dir.join("g.part2.rar"), b"mine").unwrap();
        let (code, out) = json_of(
            start_fetch(
                Arc::clone(&r),
                d,
                FetchBody {
                    path: format!("remote://{id}/dl/g.part1.rar"),
                    dest_dir: Some(dest_dir.display().to_string()),
                },
            )
            .await,
        )
        .await;
        assert_eq!(code, StatusCode::CONFLICT, "{out}");
        assert_eq!(
            std::fs::read(dest_dir.join("g.part2.rar")).unwrap(),
            b"mine"
        );
        assert!(!dest_dir.join("g.part1.rar").exists());
    }
}
