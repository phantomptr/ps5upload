//! Turning a failed write under the engine's state folder (`/data` in the Docker images) into a
//! message a person can act on. A bare `Permission denied (os error 13)` gave a Synology user no
//! way to know which folder, which user, or what to change (#361).

use std::io;
use std::path::Path;

/// `(uid, gid)` of this process, where the OS tells us (Linux `/proc`); `None` elsewhere.
pub(crate) fn process_ids() -> Option<(u32, u32)> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let field = |name: &str| -> Option<u32> {
        status
            .lines()
            .find_map(|l| l.strip_prefix(name))?
            .split_whitespace()
            .next()?
            .parse()
            .ok()
    };
    Some((field("Uid:")?, field("Gid:")?))
}

/// `(uid, gid)` that own `path`, or its nearest existing parent.
#[cfg(unix)]
fn owner_of(path: &Path) -> Option<(u32, u32)> {
    use std::os::unix::fs::MetadataExt;
    path.ancestors()
        .find_map(|p| std::fs::metadata(p).ok())
        .map(|m| (m.uid(), m.gid()))
}

#[cfg(not(unix))]
fn owner_of(_path: &Path) -> Option<(u32, u32)> {
    None
}

/// The JSON state file at `path`; None when there is none yet, or when it can't be read. In that
/// second case it is moved aside (`<name>.bad-<time>`) first: the caller starts empty, and its next
/// save would otherwise write over what may be the only copy.
pub(crate) fn read_json<T: serde::de::DeserializeOwned>(what: &str, path: &Path) -> Option<T> {
    let why = match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(v) => return Some(v),
            Err(e) => format!("is damaged: {e}"),
        },
        Err(e) if e.kind() == io::ErrorKind::NotFound => return None,
        Err(e) => format!("is unreadable: {e}"),
    };
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".bad-{}", crate::now_ms()));
    let aside = path.with_file_name(name);
    let kept = match std::fs::rename(path, &aside) {
        Ok(()) => format!("kept as {}", aside.display()),
        Err(e) => format!("it could not be set aside: {e}"),
    };
    crate::log_warn!("{what}: {} {why}; {kept}", path.display());
    None
}

/// [`describe`] as an `io::Error` of the same kind, for functions that return `io::Result`.
pub fn io_error(what: &str, path: &Path, err: io::Error) -> io::Error {
    io::Error::new(err.kind(), describe(what, path, &err))
}

/// The message for `err` hit while writing `path`. Anything but a permission or read-only-folder
/// failure keeps its own text, with the path added.
pub fn describe(what: &str, path: &Path, err: &io::Error) -> String {
    let denied = err.kind() == io::ErrorKind::PermissionDenied || err.raw_os_error() == Some(30); // EROFS
    if !denied {
        return format!("{what}: {} ({err})", path.display());
    }
    let dir = path.display();
    let me = process_ids();
    let owner = owner_of(path);
    let who = match me {
        Some((u, g)) => format!("the engine runs as UID:GID {u}:{g}"),
        None => "the engine's user cannot write there".to_string(),
    };
    let theirs = match owner {
        Some((u, g)) => format!(" but that folder is owned by {u}:{g}"),
        None => String::new(),
    };
    let fix = match me {
        Some((u, g)) => format!(
            "run `chown -R {u}:{g}` on the host folder mounted at /data, or set the container's \
             `user:` to the folder's owner (see engine/README.md, \"Synology and other NAS boxes\")"
        ),
        None => "give the engine's user write access to the folder, or point \
                 PS5UPLOAD_DATA_DIR at one it can write"
            .to_string(),
    };
    format!("{what}: cannot write {dir}: {who}{theirs}. To fix: {fix}. ({err})")
}

/// One command, run on the server, that gives a folder of the container to the engine's user. It
/// works for a named volume, which has no folder of its own to `chown`, and for a mounted one.
fn docker_command(dir: &Path, exists: bool, user: (u32, u32)) -> String {
    // In single quotes for the shell it is pasted into; a quote in the name closes them for itself.
    let quoted = format!("'{}'", dir.display().to_string().replace('\'', "'\\''"));
    let (u, g) = user;
    let run = "docker run --rm --user 0 --volumes-from ps5upload alpine";
    if exists {
        return format!("{run} chown -R {u}:{g} {quoted}");
    }
    // A folder the engine could not even make: it is made and handed over, and nothing above it
    // changes hands (the folder it would be in can be a whole share).
    format!("{run} sh -c 'mkdir -p \"$1\" && chown {u}:{g} \"$1\"' sh {quoted}")
}

/// Why the engine keeps nothing: its data folder does not take writes. Without it there is no
/// pairing key either, so no PS5 can be paired.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct DataFolderProblem {
    pub dir: String,
    /// `uid:gid` of the folder, or of the nearest one above it that exists.
    pub owner: Option<String>,
    /// `uid:gid` the engine runs as.
    pub user: Option<String>,
    pub error: String,
    /// In a container: the command that repairs it.
    pub command: Option<String>,
    /// The folder can be written by now, but the engine started without it and still has no key.
    pub restart: bool,
    /// It is on a filesystem mounted read-only: no change of owner helps.
    pub read_only: bool,
}

impl DataFolderProblem {
    /// `at`: what could not be written (the data folder, or the pairing key's folder or file in
    /// it); `dir`: the data folder, which the repair is for.
    fn new(
        at: &Path,
        dir: &Path,
        err: Option<&io::Error>,
        ids: Option<(u32, u32)>,
        owner: Option<(u32, u32)>,
        in_container: bool,
    ) -> Self {
        let show = |(u, g): (u32, u32)| format!("{u}:{g}");
        let denied = err.is_some_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
        DataFolderProblem {
            dir: at.display().to_string(),
            owner: owner.map(show),
            user: ids.map(show),
            error: err.map(io::Error::to_string).unwrap_or_default(),
            command: ids
                .filter(|_| in_container && denied)
                .map(|ids| docker_command(dir, dir.exists(), ids)),
            restart: err.is_none(),
            read_only: err.is_some_and(|e| e.kind() == io::ErrorKind::ReadOnlyFilesystem),
        }
    }

    /// The whole story in one line, for the log and an API caller.
    pub fn message(&self) -> String {
        if self.restart {
            return format!(
                "PS5Upload started without its data folder {}, so it has no pairing key. The \
                 folder can be written now: restart PS5Upload.",
                self.dir
            );
        }
        if self.read_only {
            return format!(
                "The data folder {} is on a filesystem that is mounted read-only, so pairing with \
                 a PS5, settings and the queue cannot be kept. To fix: mount it so it can be \
                 written (in Docker: a volume at that folder without `:ro`), then restart \
                 PS5Upload. ({})",
                self.dir, self.error
            );
        }
        let owner = self.owner.as_deref().unwrap_or("unknown");
        let user = self.user.as_deref().unwrap_or("unknown");
        // Never the advice to run as root.
        let as_owner = match self.owner.as_deref() {
            Some(o) if !o.starts_with("0:") => {
                format!(", or set `user: \"{o}\"` in the compose file")
            }
            _ => String::new(),
        };
        let fix = match &self.command {
            Some(command) => format!(
                "on the server, run `{command}` (ps5upload is the container's name){as_owner}; \
                 then restart the container"
            ),
            None => "give that user write access to the folder, then restart PS5Upload".to_string(),
        };
        format!(
            "The data folder {} cannot be written to: it is owned by {owner} and PS5Upload runs \
             as {user}. Pairing with a PS5, settings and the queue cannot be kept. To fix: {fix}. \
             ({})",
            self.dir, self.error
        )
    }
}

/// What is wrong with the data folder now, if anything. Writes a small file there to find out.
pub(crate) fn data_folder_problem() -> Option<DataFolderProblem> {
    data_folder_check(|| ps5upload_ava1::pool().has_identity())
}

fn data_folder_check(has_key: impl FnOnce() -> bool) -> Option<DataFolderProblem> {
    let dir = ps5upload_core::state_dir::state_dir()?;
    data_folder_check_in(&dir, has_key)
}

/// What keeps the engine from its pairing key although its data folder takes writes: the key's
/// own folder or file is not its to use (a folder handed over at the top only). A restart would
/// change nothing then.
fn key_trouble(dir: &Path) -> Option<(std::path::PathBuf, io::Error)> {
    let ava = dir.join("ava");
    if let Err(e) = probe_write(&ava) {
        return Some((ava, e));
    }
    let key = ava.join("identity");
    match std::fs::File::open(&key) {
        Ok(_) => None,
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => Some((key, e)),
    }
}

fn data_folder_check_in(dir: &Path, has_key: impl FnOnce() -> bool) -> Option<DataFolderProblem> {
    let mut at = dir.to_path_buf();
    let mut err = probe_write(dir).err();
    if err.is_none() {
        if has_key() {
            return None;
        }
        if let Some((path, e)) = key_trouble(dir) {
            (at, err) = (path, Some(e));
        }
    }
    Some(DataFolderProblem::new(
        &at,
        dir,
        err.as_ref(),
        process_ids(),
        owner_of(&at),
        crate::pkg_install::in_container(),
    ))
}

/// GET /api/data-folder — whether the engine can keep anything: `{ok, problem?}`, `problem` being
/// `{dir, owner?, user?, error, command?, restart, read_only}` (`dir` is what can't be written: the
/// data folder, or the pairing key's folder or file in it; owner and user as `uid:gid`; `command`
/// repairs it in Docker; `restart` when only a restart is missing; `read_only` when it is mounted
/// that way). The app shows it on every screen.
pub(crate) async fn data_folder_handler() -> axum::Json<serde_json::Value> {
    let problem = tokio::task::spawn_blocking(data_folder_problem)
        .await
        .ok()
        .flatten();
    axum::Json(serde_json::json!({ "ok": problem.is_none(), "problem": problem }))
}

/// What to do about a folder the engine's user cannot use. In a container that is a `chown` on the
/// host folder mounted there (the images run as 65532:65532 unless `user:` says otherwise), the
/// step a ZimaOS user had to find by hand.
pub fn folder_fix(dir: &Path, ids: Option<(u32, u32)>, in_container: bool) -> String {
    match (ids, in_container) {
        (Some((u, g)), true) => format!(
            "the container runs as user {u}:{g}{}; on the host, run `chown -R {u}:{g}` on the \
             folder mounted at {}, or set the container's `user:` to that folder's owner",
            if (u, g) == (65532, 65532) {
                " (the image's default)"
            } else {
                ""
            },
            dir.display()
        ),
        (Some((u, g)), false) => format!(
            "give the account running ps5upload (UID:GID {u}:{g}) access to {}",
            dir.display()
        ),
        (None, _) => format!(
            "give the account running ps5upload access to {}",
            dir.display()
        ),
    }
}

/// The startup line for a folder the engine needs and cannot use. `need_write`: the engine writes
/// there (its data and staging folders); otherwise it only reads (a browse root, often `:ro`).
pub fn folder_message(
    what: &str,
    dir: &Path,
    need_write: bool,
    err: &io::Error,
    ids: Option<(u32, u32)>,
    in_container: bool,
) -> String {
    let verb = if need_write { "written to" } else { "read" };
    let denied = err.kind() == io::ErrorKind::PermissionDenied || err.raw_os_error() == Some(30); // EROFS
    if !denied {
        return format!("{what} {} cannot be {verb} ({err})", dir.display());
    }
    format!(
        "{what} {} cannot be {verb}. To fix: {}. ({err})",
        dir.display(),
        folder_fix(dir, ids, in_container)
    )
}

/// Writes and removes a small file in `dir` (made first when missing).
pub fn probe_write(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let probe = dir.join(format!(".write-check-{}", std::process::id()));
    std::fs::write(&probe, b"ok")?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

/// The folders the engine needs that it cannot use, worded for its log: the data folder and the
/// staging folder must take writes, the browse roots must be readable. A folder that does not
/// exist is left to the code that already reports it (an unmounted browse root, for one).
pub fn startup_folder_problems() -> Vec<String> {
    let ids = process_ids();
    let in_container = crate::pkg_install::in_container();
    let mut out = Vec::new();
    // The key is not looked at yet: it is made after this, once older data has been moved over.
    if let Some(problem) = data_folder_check(|| true) {
        out.push(problem.message());
    }
    if let Some(dir) = std::env::var_os("PS5UPLOAD_STAGING_DIR").filter(|v| !v.is_empty()) {
        let dir = std::path::PathBuf::from(dir);
        if let Err(e) = probe_write(&dir) {
            let what = "The staging folder (PS5UPLOAD_STAGING_DIR)";
            out.push(folder_message(what, &dir, true, &e, ids, in_container));
        }
    }
    let roots = std::env::var("PS5UPLOAD_BROWSE_ROOTS").unwrap_or_default();
    for root in roots.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let dir = Path::new(root);
        if !dir.is_dir() {
            continue;
        }
        if let Err(e) = std::fs::read_dir(dir) {
            out.push(folder_message(
                "The browse folder (PS5UPLOAD_BROWSE_ROOTS)",
                dir,
                false,
                &e,
                ids,
                in_container,
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_state_file_that_does_not_read_is_kept_beside_itself() {
        let dir = std::env::temp_dir().join(format!("ps5upload-state-io-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("names.json");
        assert_eq!(read_json::<Vec<u8>>("test", &path), None);
        std::fs::write(&path, b"[1,2]").unwrap();
        assert_eq!(read_json::<Vec<u8>>("test", &path), Some(vec![1, 2]));
        std::fs::write(&path, b"[1,").unwrap();
        assert_eq!(read_json::<Vec<u8>>("test", &path), None);
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            left.len() == 1 && left[0].starts_with("names.json.bad-"),
            "{left:?}"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A named volume first used without `user:` belongs to 65532, and the container then runs as
    /// 1000 (or the other way round): no key, so every pairing failed without saying why.
    #[test]
    fn an_unwritable_data_folder_names_the_folder_both_users_and_the_command() {
        let e = io::Error::from(io::ErrorKind::PermissionDenied);
        let made = |dir: &Path, container| {
            DataFolderProblem::new(
                dir,
                dir,
                Some(&e),
                Some((1000, 1000)),
                Some((65532, 65532)),
                container,
            )
        };
        let existing = crate::test_tmp::temp_path(format!("ps5u-owned-{}", std::process::id()));
        std::fs::create_dir_all(&existing).unwrap();
        let p = made(&existing, true);
        let _ = std::fs::remove_dir_all(&existing);
        let command = p.command.clone().unwrap();
        assert!(
            command.contains("--volumes-from ps5upload")
                && command.contains(&format!("chown -R 1000:1000 '{}'", existing.display())),
            "{command}"
        );
        let m = p.message();
        for part in [
            "owned by 65532:65532",
            "runs as 1000:1000",
            "user: \"65532:65532\"",
            &command,
        ] {
            assert!(m.contains(part), "{part}: {m}");
        }
        // The engine could not even make it: it is made and handed over, and the folder it is in
        // (which can be a whole share) keeps its owner.
        let missing = made(Path::new("/data/it's/.ps5upload-not-there"), true);
        let command = missing.command.unwrap();
        assert!(
            command.ends_with(
                "sh -c 'mkdir -p \"$1\" && chown 1000:1000 \"$1\"' sh '/data/it'\\''s/.ps5upload-not-there'"
            ),
            "{command}"
        );
        assert!(!command.contains("chown -R") && !command.contains("'/data'"));
        let outside = made(Path::new("/srv/state"), false);
        assert!(outside.command.is_none() && !outside.message().contains("docker"));
    }

    #[test]
    fn a_folder_repaired_while_the_engine_runs_asks_for_a_restart() {
        let dir = Path::new("/data/.ps5upload");
        let p =
            DataFolderProblem::new(dir, dir, None, Some((1000, 1000)), Some((1000, 1000)), true);
        assert!(p.restart && p.command.is_none());
        assert!(p.message().contains("restart PS5Upload"));
    }

    /// Root's folder is no reason to run as root, and a read-only one no reason to change owners.
    #[test]
    fn the_advice_fits_whose_folder_it_is_and_how_it_is_mounted() {
        let dir = Path::new("/data/.ps5upload-not-there");
        let denied = io::Error::from(io::ErrorKind::PermissionDenied);
        let me = Some((1000, 1000));
        let roots = DataFolderProblem::new(dir, dir, Some(&denied), me, Some((0, 0)), true);
        assert!(roots.command.is_some());
        assert!(
            !roots.message().contains("user: \"0:0\""),
            "{}",
            roots.message()
        );
        let ro = io::Error::from(io::ErrorKind::ReadOnlyFilesystem);
        let fixed = DataFolderProblem::new(dir, dir, Some(&ro), me, Some((0, 0)), true);
        assert!(fixed.read_only && fixed.command.is_none() && !fixed.restart);
        let m = fixed.message();
        assert!(
            m.contains("read-only") && !m.contains("chown") && !m.contains("write access"),
            "{m}"
        );
    }

    /// The data folder was handed over at the top only: it takes writes, the key in it does not.
    /// Saying "restart" would go round in circles.
    #[cfg(unix)]
    #[test]
    fn a_key_that_is_not_the_engines_is_named_instead_of_a_restart() {
        use std::os::unix::fs::PermissionsExt;
        let dir = crate::test_tmp::temp_path(format!("ps5u-key-{}", std::process::id()));
        let ava = dir.join("ava");
        std::fs::create_dir_all(&ava).unwrap();
        // All fine but no key yet: a restart makes one.
        let p = data_folder_check_in(&dir, || false).unwrap();
        assert!(p.restart, "{p:?}");
        assert!(data_folder_check_in(&dir, || true).is_none());
        // Root reads and writes anything: the rest can only be seen as another user.
        if process_ids().is_some_and(|(u, _)| u != 0) {
            std::fs::write(ava.join("identity"), b"k").unwrap();
            std::fs::set_permissions(ava.join("identity"), std::fs::Permissions::from_mode(0o000))
                .unwrap();
            let p = data_folder_check_in(&dir, || false).unwrap();
            assert!(!p.restart && p.dir.ends_with("identity"), "{p:?}");
            std::fs::set_permissions(&ava, std::fs::Permissions::from_mode(0o555)).unwrap();
            let p = data_folder_check_in(&dir, || false).unwrap();
            assert!(!p.restart && p.dir.ends_with("ava"), "{p:?}");
            std::fs::set_permissions(&ava, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_denied_folder_in_a_container_names_the_user_and_the_chown() {
        let e = io::Error::from(io::ErrorKind::PermissionDenied);
        let m = folder_message(
            "The engine's data folder",
            Path::new("/data"),
            true,
            &e,
            Some((65532, 65532)),
            true,
        );
        assert!(m.contains("/data cannot be written to"), "{m}");
        assert!(m.contains("user 65532:65532"), "{m}");
        assert!(m.contains("chown -R 65532:65532"), "{m}");
        assert!(m.contains("`user:`"), "{m}");
    }

    #[test]
    fn a_denied_folder_outside_a_container_has_no_docker_advice() {
        let e = io::Error::from(io::ErrorKind::PermissionDenied);
        let m = folder_message(
            "x",
            Path::new("/media/games"),
            false,
            &e,
            Some((501, 20)),
            false,
        );
        assert!(m.contains("/media/games cannot be read"), "{m}");
        assert!(m.contains("501:20") && !m.contains("chown"), "{m}");
    }

    #[test]
    fn another_failure_keeps_its_own_text() {
        let e = io::Error::other("disk full");
        let m = folder_message("x", Path::new("/data"), true, &e, Some((1, 1)), true);
        assert!(m.contains("disk full") && !m.contains("To fix"), "{m}");
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_folder_fails_the_write_probe() {
        use std::os::unix::fs::PermissionsExt;
        if process_ids().map(|(u, _)| u) == Some(0) {
            return;
        }
        let dir = crate::test_tmp::temp_path(format!("ps5u-probe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(probe_write(&dir).is_ok());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let r = probe_write(&dir);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(r.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn a_permission_error_names_the_path_and_the_fix() {
        let e = io::Error::from(io::ErrorKind::PermissionDenied);
        let m = describe("saved connections", Path::new("/data/.ps5upload"), &e);
        assert!(m.contains("/data/.ps5upload"), "{m}");
        assert!(m.contains("To fix:"), "{m}");
        assert!(!m.starts_with("saved connections: Permission denied (os error 13)"));
    }

    #[test]
    fn other_errors_keep_their_text_and_gain_the_path() {
        let e = io::Error::from(io::ErrorKind::NotFound);
        let m = describe("x", Path::new("/a/b"), &e);
        assert!(m.contains("/a/b") && !m.contains("To fix"), "{m}");
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_dir_gives_the_descriptive_error() {
        use std::os::unix::fs::PermissionsExt;
        // root ignores mode bits, so this can only prove something as a normal user.
        if process_ids().map(|(u, _)| u) == Some(0) {
            return;
        }
        let dir = crate::test_tmp::temp_path(format!("ps5u-ro-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let err = crate::remote::store::Store::open(&dir.join("state")).err();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        let msg = format!("{:#}", err.expect("a read-only parent must fail"));
        assert!(msg.contains("cannot write"), "{msg}");
        assert!(msg.contains("ps5u-ro-"), "{msg}");
        assert!(msg.contains("To fix:"), "{msg}");
        assert!(!msg.contains("os error 13") || msg.contains("cannot write"));
    }

    #[cfg(unix)]
    #[test]
    fn a_writable_dir_opens() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-rw-{}", std::process::id()));
        let r = crate::remote::store::Store::open(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(r.is_ok());
    }
}
