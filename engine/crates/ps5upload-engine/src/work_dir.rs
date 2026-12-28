//! Workshop's work folder: a build writes and verifies there, then only the finished result
//! goes to the output folder (a rename on the same drive, a checked copy on another).
//!
//! Each output folder gets `<work>/ps5upload-work/<hash>/`, so a stopped build finds its
//! `.partial` again. A result whose move failed stays there with a note of the request that
//! made it; the same request again only moves it.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub(crate) const SUBDIR: &str = "ps5upload-work";

/// Stage id reported while the result is copied to the output folder.
pub(crate) const MOVE_STAGE: &str = "move";

const CHUNK: usize = 8 << 20;

/// Empty per-output folders older than this are swept.
const EMPTY_AGE: std::time::Duration = std::time::Duration::from_secs(60 * 60);

/// A finished build whose move failed is kept this long for a run to finish the move, as long
/// as a stopped image build's partial is kept to go on from.
const KEPT_AGE: std::time::Duration = ps5upload_convert_core::image_build::RESUME_KEPT;

const NOTE_SUFFIX: &str = ".ps5upload-request";

/// The requested work folder, or `None` when blank. Must be a local path.
pub(crate) fn resolve(requested: Option<&str>) -> Result<Option<PathBuf>, String> {
    let Some(raw) = requested.map(str::trim).filter(|r| !r.is_empty()) else {
        return Ok(None);
    };
    if raw.contains("://") {
        return Err(format!(
            "the work folder must be a folder on this computer, not {raw}"
        ));
    }
    Ok(Some(crate::fpkg_api::resolve_engine_path(raw)))
}

/// The folder a build into `out_dir` works in. Keyed by path components, so `/out` and `/out/`
/// share one (and case on Windows).
pub(crate) fn job_dir(work: &Path, out_dir: &Path) -> PathBuf {
    let key = out_dir.components().collect::<PathBuf>();
    let mut key = key.to_string_lossy().into_owned();
    if cfg!(windows) {
        key = key.to_lowercase();
    }
    let h = blake3::hash(key.as_bytes()).to_hex();
    work.join(SUBDIR).join(&h[..16])
}

/// Where a build works, and whether its result must be copied to reach the output folder.
#[derive(Debug, Clone)]
pub(crate) struct Place {
    pub dir: PathBuf,
    pub moves: bool,
}

/// `None` when the work folder is the output folder itself: there is nothing to move then.
/// Refused when the build would be written inside `source`, a game folder the build reads.
pub(crate) fn prepare(
    work: &Path,
    out_dir: &Path,
    source: Option<&Path>,
) -> Result<Option<Place>, String> {
    std::fs::create_dir_all(out_dir).map_err(|e| format!("{}: {e}", out_dir.display()))?;
    if same_folder(work, out_dir) {
        return Ok(None);
    }
    if let Some(src) = source.and_then(|s| std::fs::canonicalize(s).ok()) {
        if src.is_dir() && canonical_or_self(work).starts_with(&src) {
            return Err(format!(
                "the work folder {} is inside the game folder {}: pick another work folder",
                work.display(),
                src.display()
            ));
        }
    }
    let dir = job_dir(work, out_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("the work folder {}: {e}", dir.display()))?;
    let moves = !rename_works(&dir, out_dir);
    Ok(Some(Place { dir, moves }))
}

fn same_folder(a: &Path, b: &Path) -> bool {
    matches!(
        (std::fs::canonicalize(a), std::fs::canonicalize(b)),
        (Ok(a), Ok(b)) if a == b
    )
}

/// `p` canonicalized, or as given when it doesn't exist yet: its nearest existing ancestor
/// canonicalized, with the rest joined back on.
fn canonical_or_self(p: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut at = p;
    loop {
        if let Ok(c) = std::fs::canonicalize(at) {
            return rest.iter().rev().fold(c, |acc: PathBuf, n| acc.join(n));
        }
        match (at.parent(), at.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                at = parent;
            }
            _ => return p.to_path_buf(),
        }
    }
}

/// Probes with a real rename: two Docker bind mounts of one disk share a device number but
/// refuse renames between them. If no probe can be made, assume yes; `place` falls back anyway.
fn rename_works(from: &Path, to: &Path) -> bool {
    let name = format!(".ps5upload-probe-{}", uuid::Uuid::new_v4());
    let (a, b) = (from.join(&name), to.join(&name));
    if std::fs::write(&a, b"").is_err() {
        return true;
    }
    match std::fs::rename(&a, &b) {
        Ok(()) => {
            let _ = std::fs::remove_file(&b);
            true
        }
        Err(e) => {
            let _ = std::fs::remove_file(&a);
            !crosses_devices(&e)
        }
    }
}

/// [`prepare`] for a request; `None` without a work folder.
pub(crate) fn prepare_for(
    requested: Option<&str>,
    out_dir: &Path,
    source: Option<&Path>,
) -> Result<Option<Place>, String> {
    match resolve(requested)? {
        Some(work) => prepare(&work, out_dir, source),
        None => Ok(None),
    }
}

/// [`job_dir`] for a request, without creating anything.
pub(crate) fn job_dir_for(requested: Option<&str>, out_dir: &Path) -> Option<PathBuf> {
    resolve(requested)
        .ok()
        .flatten()
        .map(|work| job_dir(&work, out_dir))
}

/// Whether "keep both" must skip `name`: used in the output folder or in the work folder.
pub(crate) fn name_taken(out_dir: &Path, job: Option<&Path>, name: &str) -> bool {
    crate::folder_build::name_in_use(&out_dir.join(name))
        || job.is_some_and(|j| crate::folder_build::name_in_use(&j.join(name)))
}

/// Clears the way at `built` for this request: another request's build there, or one an earlier
/// run left without a note, is removed. This request's own is left for [`find_same`]. The
/// caller holds the claim on `built`'s `.partial`, so no running build or move is touched.
pub(crate) fn clear_other(built: &Path, fingerprint: &str) -> Result<(), String> {
    if built.symlink_metadata().is_err() {
        return Ok(());
    }
    match read_note(built) {
        Some(n) if n.fingerprint == fingerprint => Ok(()),
        Some(_) => discard(built, "an earlier build of it with other settings"),
        None => discard(built, "an earlier run's build without a note"),
    }
}

/// Removes a finished build from the work folder, with its note. `why` goes to the log.
pub(crate) fn discard(built: &Path, why: &str) -> Result<(), String> {
    match remove_path(built) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "an earlier build in the work folder could not be removed: {}: {e}",
                built.display()
            ))
        }
    }
    let _ = std::fs::remove_file(note_of(built));
    crate::engine_log::record(
        "info",
        format!("work folder: removed {} ({why})", built.display()),
    );
    Ok(())
}

/// Fields that don't change what a build makes, and so don't make it another request: where it
/// goes and what happens to the source afterwards. How hard it is checked does count: a build
/// kept from a sampled check is never moved for a request that asked to read every byte.
const NOT_THE_RESULT: [&str; 7] = [
    "output_dir",
    "work_dir",
    "keep_both",
    "delete_source",
    "archive_password",
    "origin",
    "resume_only",
];

/// Hash of a build request, minus fields that don't change the result. With `origin` (the
/// server archive a run copied here, or the archive it unpacked), that stands for `source`: the
/// copy's path is new every run. With a work folder, the size and time of a source (and update)
/// on this computer count too, as an image build's checkpoint counts its files' sizes: a game
/// changed at the same path is built anew, not its earlier build moved.
#[cfg(test)]
pub(crate) fn fingerprint<T: serde::Serialize>(req: &T) -> String {
    fingerprint_of(serde_json::to_value(req).unwrap_or_default())
}

/// [`fingerprint`] on a blocking thread: a game folder's files are looked at.
pub(crate) async fn fingerprint_off_thread<T: serde::Serialize>(req: &T) -> String {
    let v = serde_json::to_value(req).unwrap_or_default();
    tokio::task::spawn_blocking(move || fingerprint_of(v))
        .await
        .unwrap_or_default()
}

fn fingerprint_of(mut v: serde_json::Value) -> String {
    if let Some(o) = v.as_object_mut() {
        let origin = o
            .get("origin")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(origin) = origin {
            o.insert("source".into(), serde_json::Value::String(origin));
        }
        let working = o
            .get("work_dir")
            .and_then(|v| v.as_str())
            .is_some_and(|w| !w.trim().is_empty());
        for k in ["source", "update"].into_iter().filter(|_| working) {
            let Some(path) = o.get(k).and_then(|v| v.as_str()).map(str::to_string) else {
                continue;
            };
            // A file on a server counts by the size and time the server gives, so an archive
            // replaced at the same address is built anew; a server that can't be asked now
            // leaves the address alone to name it, as before.
            if let Some(stamp) = stamp_of(&path).or_else(|| server_stamp(&path)) {
                o.insert(format!("{k}_stamp"), serde_json::Value::String(stamp));
            }
        }
        // A kept build is the engine's that made it: a fixed builder makes a new one.
        o.insert(
            "engine_version".into(),
            serde_json::Value::String(env!("CARGO_PKG_VERSION").into()),
        );
        for k in NOT_THE_RESULT {
            o.remove(k);
        }
    }
    blake3::hash(v.to_string().as_bytes()).to_hex().to_string()
}

/// Bytes, files and latest change of a path on this computer; `None` for a server's or a
/// console's, or one that can't be read.
fn stamp_of(path: &str) -> Option<String> {
    fn walk(p: &Path, s: &mut (u64, u64, u128)) -> std::io::Result<()> {
        let meta = p.symlink_metadata()?;
        let at = meta.modified()?.duration_since(std::time::UNIX_EPOCH);
        s.2 = s.2.max(at.map_or(0, |d| d.as_nanos()));
        if meta.is_dir() {
            for e in std::fs::read_dir(p)? {
                walk(&e?.path(), s)?;
            }
        } else {
            s.0 = s.0.saturating_add(meta.len());
            s.1 += 1;
        }
        Ok(())
    }
    if path.contains("://") {
        return None;
    }
    let mut s = (0, 0, 0);
    walk(&crate::fpkg_api::resolve_engine_path(path), &mut s).ok()?;
    Some(format!("{}:{}:{}", s.0, s.1, s.2))
}

/// Size and time of a file on a saved server, when the server answers. Runs on a blocking
/// thread of the engine's runtime.
fn server_stamp(path: &str) -> Option<String> {
    use ps5upload_core::source_fs::SourceFs;
    if !path.starts_with("remote://") {
        return None;
    }
    let handle = tokio::runtime::Handle::try_current().ok()?;
    // On a thread of its own: this may be called where blocking on the runtime is not allowed.
    std::thread::scope(|t| {
        t.spawn(|| {
            let (fs, at) = handle
                .block_on(crate::remote::source_fs::RemoteSourceFs::for_path(path))
                .ok()?;
            let meta = fs.metadata(&at).ok()?;
            let time = fs.mtime(&at).unwrap_or(0);
            Some(format!("server:{}:{time}", meta.len))
        })
        .join()
        .ok()
        .flatten()
    })
}

/// What a build's note records: the request that made it, and the package's content id.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Note {
    pub fingerprint: String,
    pub content_id: Option<String>,
}

/// Records which request made `built`; written before the move so a failed one is found again.
pub(crate) fn note_request(built: &Path, fingerprint: &str, content_id: Option<&str>) {
    let note = note_of(built);
    let text = match content_id.map(str::trim).filter(|c| !c.is_empty()) {
        Some(id) => format!("{fingerprint}\n{id}\n"),
        None => format!("{fingerprint}\n"),
    };
    if let Err(e) = std::fs::write(&note, text) {
        crate::engine_log::record("warn", format!("work folder: {}: {e}", note.display()));
    }
}

fn read_note(built: &Path) -> Option<Note> {
    let text = std::fs::read_to_string(note_of(built)).ok()?;
    let mut lines = text.lines().map(str::trim);
    let fingerprint = lines.next().filter(|l| !l.is_empty())?.to_string();
    let content_id = lines.next().filter(|l| !l.is_empty()).map(str::to_string);
    Some(Note {
        fingerprint,
        content_id,
    })
}

/// The build this request made in `dir` whose move failed, whatever it is named ("keep both"
/// may name this run's build otherwise), with its note.
pub(crate) fn find_same(dir: &Path, fingerprint: &str) -> Option<(PathBuf, Note)> {
    std::fs::read_dir(dir).ok()?.flatten().find_map(|e| {
        let name = e.file_name();
        let built = name
            .to_str()?
            .strip_prefix('.')?
            .strip_suffix(NOTE_SUFFIX)
            .filter(|n| !n.is_empty())?
            .to_string();
        let built = dir.join(built);
        built.symlink_metadata().ok()?;
        let note = read_note(&built).filter(|n| n.fingerprint == fingerprint)?;
        Some((built, note))
    })
}

fn note_of(built: &Path) -> PathBuf {
    let name = built.file_name().unwrap_or_default().to_string_lossy();
    built.with_file_name(format!(".{name}{NOTE_SUFFIX}"))
}

/// Sweeps leftovers of killed builds as in an output folder, finished builds no run came back
/// for in [`KEPT_AGE`], notes whose build is gone, and per-output folders empty for an hour.
/// Claimed (running) builds are never touched.
pub(crate) fn sweep(work: &Path) {
    let root = work.join(SUBDIR);
    crate::remote::fetch::sweep_copies_in_output(&root);
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if entry.file_name().to_string_lossy().starts_with('.') || !path.is_dir() {
            continue;
        }
        crate::fpkg_api::sweep_output_leftovers(&path);
        sweep_kept(&path, KEPT_AGE);
        sweep_notes(&path);
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > EMPTY_AGE);
        if old {
            let _ = std::fs::remove_dir(&path); // Fails unless empty.
        }
    }
}

/// Finished builds in a per-output folder (a move that failed and was never run again, or one
/// a crash left without a note) older than `age`, from their note or else their own time.
/// Everything else a build keeps there is dot-named or unfinished, and is the output sweep's.
fn sweep_kept(dir: &Path, age: std::time::Duration) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().to_ascii_lowercase();
        if name.starts_with('.') || UNFINISHED.iter().any(|s| name.ends_with(s)) {
            continue;
        }
        let built = e.path();
        let partial = ps5upload_convert_core::folder_build::partial_of(&built);
        let busy = ps5upload_convert_core::writing::active_partials()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&partial);
        if busy || ps5upload_convert_core::writing::claimed_elsewhere(&partial) {
            continue;
        }
        let stamp = std::fs::metadata(note_of(&built))
            .or_else(|_| built.symlink_metadata())
            .and_then(|m| m.modified());
        if stamp
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|a| a > age)
        {
            let _ = discard(&built, "no run came back to move it");
        }
    }
}

/// What builds write before they are finished: theirs to sweep, not [`sweep_kept`]'s.
const UNFINISHED: [&str; 3] = [".partial", ".partial.resume", ".lz4spool"];

fn sweep_notes(dir: &Path) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name();
        let built = name
            .to_str()
            .and_then(|n| n.strip_prefix('.'))
            .and_then(|n| n.strip_suffix(NOTE_SUFFIX))
            .filter(|n| !n.is_empty());
        if built.is_some_and(|b| dir.join(b).symlink_metadata().is_err()) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

pub(crate) fn sweep_for(place: Option<&Place>) {
    if let Some(work) = place.and_then(|p| p.dir.parent()).and_then(Path::parent) {
        sweep(work);
    }
}

/// Moves the verified `built` to `target`, never replacing anything: a rename, or across
/// drives a copy to `<target>.partial` that is checked (read back with `full_check`, else by
/// size) and then named. On failure the copy is removed and `built` kept for the same request
/// to move later, unless the failure is that `target` is taken: then `built` is removed too.
pub(crate) fn place(
    built: &Path,
    target: &Path,
    full_check: bool,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<(), String> {
    place_with(built, target, full_check, false, cancel, progress)
}

fn place_with(
    built: &Path,
    target: &Path,
    full_check: bool,
    force_copy: bool,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<(), String> {
    // The name is taken in the output folder: this build can't go there, so it goes, as a build
    // without a work folder is removed when its name is taken while it runs.
    let taken = || {
        let gone = match discard(built, "its name is taken in the output folder") {
            Ok(()) => "was removed from the work folder".to_string(),
            Err(e) => format!("could not be removed from the work folder ({e})"),
        };
        format!(
            "{} already exists, so this build was not moved there and {gone}",
            target.display()
        )
    };
    // Anything else: kept, and the same build run again only moves it.
    let kept = |why: String| {
        format!(
            "{why}. The finished, checked build stays in the work folder: convert the same game \
             again with the same settings to finish the move"
        )
    };
    if target.symlink_metadata().is_ok() {
        return Err(taken());
    }
    let out_dir = match target.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    if !force_copy {
        match ps5upload_convert_core::safe_write::rename_new(built, target) {
            Ok(()) => {
                ps5upload_convert_core::safe_write::sync_dir(out_dir);
                let _ = std::fs::remove_file(note_of(built));
                return Ok(());
            }
            Err(e) if crosses_devices(&e) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(taken()),
            Err(e) => return Err(kept(format!("{}: {e}", target.display()))),
        }
    }

    // Claimed so a sweep leaves the copy alone.
    let partial = ps5upload_convert_core::folder_build::partial_of(target);
    let Some(claim) = crate::fpkg_api::Writing::claim(partial.clone()) else {
        return Err(kept(format!(
            "{} is being written by another build",
            partial.display()
        )));
    };
    if partial.symlink_metadata().is_ok() {
        // The claim clears our own leftovers, so this one is someone else's.
        return Err(kept(format!("{} already exists", partial.display())));
    }
    let (total, _) = measure(built).map_err(|e| kept(format!("{}: {e}", built.display())))?;
    let is_dir = built.is_dir();
    let named = copy_checked(built, &partial, total, full_check, cancel, progress)
        .map_err(Naming::Failed)
        .and_then(|()| {
            name_copy(&partial, target, is_dir)?;
            if is_dir {
                // Only once named: a read-only folder would keep its marker from being removed.
                if let Ok(meta) = std::fs::metadata(built) {
                    let _ = std::fs::set_permissions(target, meta.permissions());
                }
            }
            Ok(())
        });
    if let Err(e) = named {
        let left = match remove_path(&partial) {
            Err(r) if r.kind() != std::io::ErrorKind::NotFound => format!(
                ". Its unfinished copy at {} could not be removed yet ({r}); the next build into \
                 this output folder removes it",
                partial.display()
            ),
            _ => String::new(),
        };
        drop(claim);
        return Err(match e {
            Naming::Taken => format!("{}{left}", taken()),
            Naming::Failed(_) if cancel.load(Ordering::Relaxed) => {
                kept(format!("the move to the output folder was cancelled{left}"))
            }
            Naming::Failed(e) => kept(format!("the move to the output folder failed: {e}{left}")),
        });
    }
    drop(claim);
    ps5upload_convert_core::safe_write::sync_dir(out_dir);
    if let Err(e) = remove_path(built) {
        crate::engine_log::record(
            "warn",
            format!("work folder: {} could not be removed: {e}", built.display()),
        );
    }
    let _ = std::fs::remove_file(note_of(built));
    Ok(())
}

/// Why the copy to the output folder didn't get its name.
enum Naming {
    /// Something else took the name meanwhile.
    Taken,
    Failed(String),
}

/// Names the checked copy `partial` as `target`, never replacing anything. Not
/// `safe_write::name_finished` or `folder_build::name_folder`: theirs is a build's last step and
/// says its output is kept under the `.partial` name, but this copy is removed on failure (the
/// build itself is kept in the work folder). A named folder whose marker can't be taken out is
/// removed again, or put back under its `.partial` name for the output folder's sweep: it is
/// this copy, just renamed there.
fn name_copy(partial: &Path, target: &Path, is_dir: bool) -> Result<(), Naming> {
    let name = target.file_name().unwrap_or_default().to_string_lossy();
    if let Err(e) = ps5upload_convert_core::safe_write::rename_new(partial, target) {
        return Err(if e.kind() == std::io::ErrorKind::AlreadyExists {
            Naming::Taken
        } else {
            Naming::Failed(format!(
                "the checked copy could not be renamed to {name} ({e})"
            ))
        });
    }
    if is_dir {
        let marker = target.join(ps5upload_convert_core::folder_build::MARKER);
        if let Err(e) = std::fs::remove_file(&marker) {
            let undone = remove_path(target)
                .or_else(|_| ps5upload_convert_core::safe_write::rename_new(target, partial));
            return Err(Naming::Failed(match undone {
                Ok(()) => format!(
                    "the checked copy was named {name}, but its marker file could not be \
                     removed ({e}), so it was taken away again"
                ),
                Err(r) => format!(
                    "the checked copy was named {name}, but its marker file could not be \
                     removed ({e}), nor the copy taken away again ({r}): delete {} yourself",
                    target.display()
                ),
            }));
        }
        ps5upload_convert_core::safe_write::sync_dir(target);
    }
    Ok(())
}

/// EXDEV on Unix, ERROR_NOT_SAME_DEVICE on Windows.
fn crosses_devices(e: &std::io::Error) -> bool {
    match e.raw_os_error() {
        Some(18) => cfg!(unix),
        Some(17) => cfg!(windows),
        _ => false,
    }
}

/// Removes a file or folder; read-only folders inside are made writable first if needed.
fn remove_path(p: &Path) -> std::io::Result<()> {
    if !p.symlink_metadata()?.is_dir() {
        return std::fs::remove_file(p);
    }
    std::fs::remove_dir_all(p).or_else(|e| {
        if e.kind() != std::io::ErrorKind::PermissionDenied {
            return Err(e);
        }
        make_folders_writable(p);
        std::fs::remove_dir_all(p)
    })
}

fn make_folders_writable(dir: &Path) {
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return;
    };
    if !meta.is_dir() {
        return;
    }
    let mut perms = meta.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        perms.set_mode(perms.mode() | 0o700);
    }
    #[cfg(not(unix))]
    #[allow(clippy::permissions_set_readonly_false)]
    perms.set_readonly(false);
    let _ = std::fs::set_permissions(dir, perms);
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        make_folders_writable(&e.path());
    }
}

/// Total bytes and file count of a file or folder.
pub(crate) fn measure(p: &Path) -> std::io::Result<(u64, u64)> {
    let meta = p.symlink_metadata()?;
    if !meta.is_dir() {
        return Ok((meta.len(), 1));
    }
    let (mut bytes, mut files) = (0u64, 0u64);
    for entry in std::fs::read_dir(p)? {
        let (b, f) = measure(&entry?.path())?;
        bytes = bytes.saturating_add(b);
        files += f;
    }
    Ok((bytes, files))
}

fn copy_checked(
    from: &Path,
    to: &Path,
    total: u64,
    full_check: bool,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<(), String> {
    let mut done = 0u64;
    progress(0, total);
    if from.is_dir() {
        std::fs::create_dir(to).map_err(|e| format!("{}: {e}", to.display()))?;
        // The marker lets the sweep remove the copy if the engine dies mid-copy.
        std::fs::write(to.join(ps5upload_convert_core::folder_build::MARKER), b"")
            .map_err(|e| format!("{}: {e}", to.display()))?;
        copy_dir(from, to, total, full_check, cancel, &mut done, progress)?;
    } else {
        copy_file(from, to, total, full_check, cancel, &mut done, progress)?;
    }
    progress(total, total);
    Ok(())
}

fn copy_dir(
    from: &Path,
    to: &Path,
    total: u64,
    full_check: bool,
    cancel: &AtomicBool,
    done: &mut u64,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<(), String> {
    let io = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    for entry in std::fs::read_dir(from).map_err(|e| io(from, e))? {
        let entry = entry.map_err(|e| io(from, e))?;
        let src = entry.path();
        let dst = to.join(entry.file_name());
        let kind = entry.file_type().map_err(|e| io(&src, e))?;
        if kind.is_dir() {
            std::fs::create_dir(&dst).map_err(|e| io(&dst, e))?;
            copy_dir(&src, &dst, total, full_check, cancel, done, progress)?;
            // After its contents: it may be read-only.
            if let Ok(meta) = std::fs::metadata(&src) {
                let _ = std::fs::set_permissions(&dst, meta.permissions());
            }
        } else if kind.is_symlink() {
            #[cfg(unix)]
            {
                let link = std::fs::read_link(&src).map_err(|e| io(&src, e))?;
                std::os::unix::fs::symlink(link, &dst).map_err(|e| io(&dst, e))?;
            }
            #[cfg(not(unix))]
            return Err(format!("{}: a link can't be copied here", src.display()));
        } else {
            copy_file(&src, &dst, total, full_check, cancel, done, progress)?;
        }
    }
    ps5upload_convert_core::safe_write::sync_dir(to);
    Ok(())
}

fn copy_file(
    from: &Path,
    to: &Path,
    total: u64,
    full_check: bool,
    cancel: &AtomicBool,
    done: &mut u64,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<(), String> {
    let io = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    let mut src = std::fs::File::open(from).map_err(|e| io(from, e))?;
    let src_meta = src.metadata().map_err(|e| io(from, e))?;
    let mut dst = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(to)
        .map_err(|e| io(to, e))?;
    let mut hasher = full_check.then(blake3::Hasher::new);
    let mut buf = vec![0u8; CHUNK];
    let mut written = 0u64;
    loop {
        if ps5upload_fpkg::workshop::checkpoint(cancel) {
            return Err("cancelled".into());
        }
        let n = src.read(&mut buf).map_err(|e| io(from, e))?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).map_err(|e| io(to, e))?;
        if let Some(h) = hasher.as_mut() {
            h.update(&buf[..n]);
        }
        written += n as u64;
        *done += n as u64;
        progress(*done, total);
    }
    ps5upload_pkg::durable::sync_all(&dst).map_err(|e| io(to, e))?;
    drop(dst);
    let _ = std::fs::set_permissions(to, src_meta.permissions());
    let on_disk = std::fs::metadata(to).map_err(|e| io(to, e))?.len();
    if written != src_meta.len() || on_disk != written {
        return Err(format!(
            "{}: {on_disk} bytes were written of {}",
            to.display(),
            src_meta.len()
        ));
    }
    if let Some(h) = hasher {
        let want = h.finalize();
        let got = hash_file(to, cancel).map_err(|e| io(to, e))?;
        if got != want {
            return Err(format!(
                "{}: the copy reads back different from the build",
                to.display()
            ));
        }
    }
    Ok(())
}

fn hash_file(p: &Path, cancel: &AtomicBool) -> std::io::Result<blake3::Hash> {
    let mut f = std::fs::File::open(p)?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; CHUNK];
    loop {
        if ps5upload_fpkg::workshop::checkpoint(cancel) {
            return Err(std::io::Error::other("cancelled"));
        }
        let n = f.read(&mut buf)?;
        if n == 0 {
            return Ok(h.finalize());
        }
        h.update(&buf[..n]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let d = crate::test_tmp::temp_path(format!("work-dir-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn another_drive_is_a_checked_copy_then_the_work_copy_goes() {
        for full in [false, true] {
            let base = temp("copy");
            let built = base.join("G.exfat");
            let data: Vec<u8> = (0..(CHUNK + 4096)).map(|i| (i % 251) as u8).collect();
            std::fs::write(&built, &data).unwrap();
            let target = base.join("out").join("G.exfat");
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            let mut last = (0, 0);
            place_with(
                &built,
                &target,
                full,
                true,
                &AtomicBool::new(false),
                &mut |d, t| last = (d, t),
            )
            .unwrap();
            assert_eq!(std::fs::read(&target).unwrap(), data);
            assert!(!built.exists());
            assert!(!ps5upload_convert_core::folder_build::partial_of(&target).exists());
            assert_eq!(last, (data.len() as u64, data.len() as u64));
            let _ = std::fs::remove_dir_all(&base);
        }
    }
    #[test]
    fn a_failed_or_stopped_move_keeps_the_build_and_leaves_nothing_in_the_output() {
        let base = temp("fail");
        let built = base.join("G.exfat");
        let data: Vec<u8> = (0..(CHUNK + 10)).map(|i| (i % 7) as u8).collect();
        std::fs::write(&built, &data).unwrap();
        note_request(&built, "fp", None);
        let out = base.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let target = out.join("G.exfat");
        let partial = ps5upload_convert_core::folder_build::partial_of(&target);

        // Stopped: the copy goes, the build and its note stay for the same build run again,
        // and nothing is left for the user to do by hand.
        let why = place_with(
            &built,
            &target,
            true,
            true,
            &AtomicBool::new(true),
            &mut |_, _| {},
        )
        .unwrap_err();
        assert!(why.contains("cancelled"), "{why}");
        assert!(why.contains("with the same settings"), "{why}");
        assert!(!why.contains("yourself"), "{why}");
        assert_eq!(std::fs::read(&built).unwrap(), data);
        assert!(!partial.exists() && !target.exists());
        assert!(find_same(&base, "fp").is_some());

        // Something took the name meanwhile: nothing replaced, by rename or by copy, and the
        // build that can't go there is removed with its note.
        std::fs::write(&target, b"theirs").unwrap();
        for force_copy in [false, true] {
            std::fs::write(&built, &data).unwrap();
            note_request(&built, "fp", None);
            let why = place_with(
                &built,
                &target,
                false,
                force_copy,
                &AtomicBool::new(false),
                &mut |_, _| {},
            )
            .unwrap_err();
            assert!(
                why.contains("already exists") && why.contains("removed"),
                "{why}"
            );
            assert_eq!(std::fs::read(&target).unwrap(), b"theirs");
            assert!(!built.exists() && !note_of(&built).exists());
            assert!(!partial.exists());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_copy_that_cant_be_named_is_not_said_to_be_kept_under_its_partial_name() {
        let failed = |r: Result<(), Naming>| match r {
            Err(Naming::Failed(why)) => why,
            Err(Naming::Taken) => panic!("not taken"),
            Ok(()) => panic!("named"),
        };
        let base = temp("name");
        let target = base.join("G.exfat");
        let partial = ps5upload_convert_core::folder_build::partial_of(&target);

        // The rename fails: no "kept as .partial", and it isn't held back from sweeps.
        let why = failed(name_copy(&partial, &target, false));
        assert!(why.contains("could not be renamed to G.exfat"), "{why}");
        assert!(!why.contains("kept as"), "{why}");
        assert!(!ps5upload_fpkg::finish::is_kept(&partial));

        // A folder named, but its marker won't go: taken away again, not left in the output.
        let target = base.join("Game");
        let partial = ps5upload_convert_core::folder_build::partial_of(&target);
        std::fs::create_dir(&partial).unwrap();
        std::fs::write(partial.join("eboot.bin"), b"x").unwrap();
        let why = failed(name_copy(&partial, &target, true));
        assert!(
            why.contains("marker file") && why.contains("taken away"),
            "{why}"
        );
        assert!(!target.exists() && !partial.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_folder_is_copied_whole_read_only_folders_included() {
        let base = temp("folder");
        let built = base.join("Game");
        std::fs::create_dir_all(built.join("sce_sys/sub")).unwrap();
        std::fs::write(built.join("eboot.bin"), b"eboot").unwrap();
        std::fs::write(built.join("sce_sys/sub/a.bin"), vec![3u8; CHUNK + 1]).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let ro = std::fs::Permissions::from_mode(0o555);
            std::fs::set_permissions(built.join("sce_sys/sub"), ro).unwrap();
        }
        let target = base.join("out").join("Game");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        place_with(
            &built,
            &target,
            true,
            true,
            &AtomicBool::new(false),
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(std::fs::read(target.join("eboot.bin")).unwrap(), b"eboot");
        assert_eq!(
            std::fs::read(target.join("sce_sys/sub/a.bin")).unwrap(),
            vec![3u8; CHUNK + 1]
        );
        assert!(
            !target
                .join(ps5upload_convert_core::folder_build::MARKER)
                .exists(),
            "named: the marker is gone"
        );
        assert!(
            !built.exists(),
            "the work copy went, read-only folder and all"
        );
        make_folders_writable(&base);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[derive(serde::Serialize)]
    struct Req {
        source: String,
        origin: Option<String>,
        name: Option<String>,
        full_verify: bool,
        verify_chunk_kib: Option<u32>,
        resume_only: bool,
    }

    fn req(source: &str, origin: Option<&str>) -> Req {
        Req {
            source: source.into(),
            origin: origin.map(Into::into),
            name: None,
            full_verify: false,
            verify_chunk_kib: None,
            resume_only: false,
        }
    }

    #[test]
    fn the_fingerprint_names_what_is_made_and_how_it_was_checked_not_how_it_is_copied() {
        let plain = fingerprint(&req("/games/G.zip", None));
        // The asking is not another request.
        let mut r = req("/games/G.zip", None);
        r.resume_only = true;
        assert_eq!(fingerprint(&r), plain);
        // How hard it is checked is: a sampled build is never moved for a full-check request.
        r.full_verify = true;
        assert_ne!(fingerprint(&r), plain);
        let mut r = req("/games/G.zip", None);
        r.verify_chunk_kib = Some(4096);
        assert_ne!(fingerprint(&r), plain);
        // A copy made for this run stands for where it came from, whatever this run named it.
        assert_eq!(
            fingerprint(&req(
                "/work/.ps5upload-source/abc/G.zip",
                Some("/games/G.zip")
            )),
            plain
        );
        assert_eq!(
            fingerprint(&req("/work/.ps5upload-extract-1/G", Some("/games/G.zip"))),
            fingerprint(&req("/work/.ps5upload-extract-2/G", Some("/games/G.zip")))
        );
        assert_eq!(fingerprint(&req("/games/G.zip", Some(" "))), plain);
        // Another source, or another name, is another build.
        assert_ne!(fingerprint(&req("/games/H.zip", None)), plain);
        let mut named = req("/games/G.zip", None);
        named.name = Some("Other".into());
        assert_ne!(fingerprint(&named), plain);
    }

    #[test]
    fn with_a_work_folder_a_source_changed_at_the_same_path_is_another_request() {
        #[derive(serde::Serialize)]
        struct Work<'a> {
            source: &'a Path,
            origin: Option<&'a Path>,
            work_dir: &'a str,
        }
        let dir = temp("stamp");
        let game = dir.join("PPSA01234-app");
        std::fs::create_dir_all(game.join("sce_sys")).unwrap();
        std::fs::write(game.join("eboot.bin"), b"v1.00").unwrap();
        let archive = dir.join("G.zip");
        std::fs::write(&archive, b"zip v1").unwrap();
        let of = |source: &Path, origin: Option<&Path>| {
            fingerprint(&Work {
                source,
                origin,
                work_dir: "/work",
            })
        };
        let (folder, unpacked) = (of(&game, None), of(&dir.join("x1/G"), Some(&archive)));
        assert_eq!(of(&game, None), folder, "nothing changed");
        assert_eq!(of(&dir.join("x2/G"), Some(&archive)), unpacked);

        // Another dump at the same path, or a new archive of the same name.
        std::fs::write(game.join("eboot.bin"), b"v1.05!").unwrap();
        std::fs::write(&archive, b"zip v1.05").unwrap();
        assert_ne!(of(&game, None), folder);
        assert_ne!(of(&dir.join("x1/G"), Some(&archive)), unpacked);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_kept_build_is_found_by_its_request_whatever_its_name() {
        let dir = temp("find");
        let built = dir.join("Game (2).exfat");
        std::fs::write(&built, b"x").unwrap();
        note_request(&built, "fp1", Some("UP0000-PPSA01234_00-TEST000000000000"));
        let (found, note) = find_same(&dir, "fp1").unwrap();
        assert_eq!(found, built);
        assert_eq!(
            note.content_id.as_deref(),
            Some("UP0000-PPSA01234_00-TEST000000000000")
        );
        assert!(find_same(&dir, "fp2").is_none());

        // Clearing the way for "fp1": its own build stays, another request's goes.
        clear_other(&built, "fp1").unwrap();
        assert!(built.exists());
        let other = dir.join("Other.exfat");
        std::fs::write(&other, b"x").unwrap();
        note_request(&other, "fp2", None);
        clear_other(&other, "fp1").unwrap();
        assert!(!other.exists() && !note_of(&other).exists());
        clear_other(&dir.join("none"), "fp1").unwrap();

        // Unnoted: never found, and cleared too.
        let bare = dir.join("Bare.exfat");
        std::fs::write(&bare, b"x").unwrap();
        assert!(find_same(&dir, "fp1").is_some_and(|(b, _)| b == built));
        clear_other(&bare, "fp1").unwrap();
        assert!(!bare.exists());
        // A note whose build is gone finds nothing, and the sweep takes it.
        std::fs::remove_file(&built).unwrap();
        assert!(find_same(&dir, "fp1").is_none());
        sweep_notes(&dir);
        assert!(!note_of(&built).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finished_builds_no_run_came_back_for_are_swept_and_nothing_unfinished_or_running() {
        let dir = temp("kept-age");
        let noted = dir.join("G.exfat");
        let bare = dir.join("Game");
        std::fs::write(&noted, b"x").unwrap();
        note_request(&noted, "fp", None);
        std::fs::create_dir(&bare).unwrap();
        // What the output sweep owns, and what is dot-named, is not this sweep's.
        let unfinished = [
            dir.join("H.exfat.partial"),
            dir.join("H.exfat.partial.resume"),
        ];
        for p in &unfinished {
            std::fs::write(p, b"x").unwrap();
        }
        std::fs::create_dir(dir.join("H.exfat.lz4spool")).unwrap();
        std::fs::create_dir(dir.join(".ps5upload-extract-1")).unwrap();
        // A build running into this name holds its partial: left alone.
        let running = dir.join("R.pkg");
        std::fs::write(&running, b"x").unwrap();
        let claim = crate::fpkg_api::Writing::claim(
            ps5upload_convert_core::folder_build::partial_of(&running),
        )
        .unwrap();

        // Young: kept.
        sweep_kept(&dir, std::time::Duration::from_secs(3600));
        assert!(noted.exists() && bare.exists());

        // Old: the finished ones go, with the note.
        sweep_kept(&dir, std::time::Duration::ZERO);
        assert!(!noted.exists() && !note_of(&noted).exists() && !bare.exists());
        assert!(unfinished.iter().all(|p| p.exists()));
        assert!(dir.join("H.exfat.lz4spool").exists());
        assert!(dir.join(".ps5upload-extract-1").exists());
        assert!(running.exists());
        drop(claim);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_output_folder_as_work_folder_is_no_work_folder_and_one_in_the_game_is_refused() {
        let base = temp("prepare");
        let out = base.join("out");
        std::fs::create_dir_all(&out).unwrap();
        assert!(prepare(&out, &out, None).unwrap().is_none());
        assert!(prepare(&base.join("out/."), &base.join("out/"), None)
            .unwrap()
            .is_none());
        assert!(
            !out.join(SUBDIR).exists(),
            "nothing made in the output folder"
        );

        let game = base.join("PPSA01234");
        std::fs::create_dir_all(&game).unwrap();
        for work in [game.clone(), game.join("work"), game.join("not/yet/made")] {
            let why = prepare(&work, &out, Some(&game)).unwrap_err();
            assert!(why.contains("inside the game folder"), "{why}");
        }
        assert!(!game.join("work").exists() && !game.join("not").exists());
        // Beside the game, or a game that is a file: fine.
        let place = prepare(&base.join("work"), &out, Some(&game))
            .unwrap()
            .unwrap();
        assert!(place.dir.starts_with(base.join("work").join(SUBDIR)));
        assert!(!place.moves, "one drive: a rename");
        assert!(prepare(&base.join("work"), &out, Some(&base.join("G.zip"))).is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }
}
