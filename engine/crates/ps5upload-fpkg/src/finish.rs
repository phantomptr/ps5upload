//! The last step of a build: giving a finished file its name.
//!
//! On Windows a virus scanner or the search indexer opens a file the moment it is closed, and
//! for as long as it holds it a rename fails with a sharing violation or "access is denied". A
//! build that ran for hours must not end on that, so the rename is tried again for a few
//! seconds. Elsewhere a rename never fails this way and there is one attempt.

use std::io;
use std::path::Path;
use std::time::Duration;

/// How many times a rename is tried again, the wait doubling from 100 ms up to 2 s: about
/// ten seconds in all.
const RETRIES: u32 = 8;

/// Whether `e` is what Windows says while another program briefly holds the file:
/// `ERROR_ACCESS_DENIED` (5), `ERROR_SHARING_VIOLATION` (32), `ERROR_LOCK_VIOLATION` (33).
pub fn held_by_another_program(e: &io::Error) -> bool {
    cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33))
}

/// Runs `op`, again while it fails the way [`held_by_another_program`] names.
pub fn retry_held<T>(op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    retry_while(
        RETRIES,
        Duration::from_millis(100),
        held_by_another_program,
        op,
    )
}

fn retry_while<T>(
    retries: u32,
    first_wait: Duration,
    again: impl Fn(&io::Error) -> bool,
    mut op: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    let mut wait = first_wait;
    let mut left = retries;
    loop {
        match op() {
            Err(e) if left > 0 && again(&e) => {
                left -= 1;
                std::thread::sleep(wait);
                wait = (wait * 2).min(Duration::from_secs(2));
            }
            r => return r,
        }
    }
}

/// `std::fs::rename`, tried again while another program briefly holds the file.
pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    retry_held(|| std::fs::rename(from, to))
}

fn kept() -> &'static std::sync::Mutex<Vec<std::path::PathBuf>> {
    static KEPT: std::sync::Mutex<Vec<std::path::PathBuf>> = std::sync::Mutex::new(Vec::new());
    &KEPT
}

/// Whether `path` is a finished output [`kept_message`] left under its `.partial` name: a
/// sweep of build leftovers passes it by for as long as this process runs.
pub fn is_kept(path: &Path) -> bool {
    kept()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|p| p == path)
}

/// What a build says when its finished, checked output could not be given its name: the
/// output is kept under its `.partial` name, since writing it again may take hours.
pub fn kept_message(partial: &Path, target: &Path, e: &dyn std::fmt::Display) -> String {
    {
        let mut kept = kept().lock().unwrap_or_else(|e| e.into_inner());
        if !kept.iter().any(|p| p == partial) {
            kept.push(partial.to_path_buf());
        }
    }
    format!(
        "{} is finished and checked but could not be given its name ({e}). It is kept as {}: \
         rename it by hand before building again",
        target.display(),
        partial.display()
    )
}

/// Whether the engine runs in its Docker image (`PS5UPLOAD_DOCKER=1`).
fn in_docker() -> bool {
    std::env::var("PS5UPLOAD_DOCKER").is_ok_and(|v| !v.is_empty() && v != "0")
}

/// What a build says when it can't make its output `path` (or the folder for it): the exact
/// path, and, for a read-only drive or a folder the engine may not write, what to change. Any
/// other failure keeps its own text after the path.
pub fn write_error(path: &Path, e: &io::Error) -> String {
    write_error_in(path, e, in_docker())
}

fn write_error_in(path: &Path, e: &io::Error, docker: bool) -> String {
    // EROFS is 30 on Linux and macOS alike.
    let read_only = e.kind() == io::ErrorKind::ReadOnlyFilesystem
        || (cfg!(unix) && e.raw_os_error() == Some(30));
    let denied = e.kind() == io::ErrorKind::PermissionDenied;
    if !read_only && !denied {
        return format!("{}: {e}", path.display());
    }
    let why = if read_only {
        "that folder is on a read-only drive or mount"
    } else {
        "the engine is not allowed to write there"
    };
    let fix = match (read_only, docker) {
        (true, true) => {
            "The folder is mounted into the container read-only (`:ro`, or Access Mode \
             \"Read Only\" on Unraid): mount it read-write, or choose an Output folder under \
             /data (not next to the source)"
        }
        (true, false) => {
            "Choose another Output folder (not next to the source), or make that drive writable"
        }
        (false, true) => {
            "Choose an Output folder under /data (not next to the source), or let the \
             container's user write that folder (FAQ: \"Docker or a NAS says Permission \
             denied\")"
        }
        (false, false) => {
            "Choose another Output folder (not next to the source), or give your user write \
             access to that folder"
        }
    };
    format!("Cannot write {}: {why}. {fix}. ({e})", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rename_that_fails_while_the_file_is_held_is_tried_again() {
        let mut calls = 0;
        let r = retry_while(
            5,
            Duration::ZERO,
            |e| e.kind() == io::ErrorKind::PermissionDenied,
            || {
                calls += 1;
                if calls < 3 {
                    Err(io::Error::from(io::ErrorKind::PermissionDenied))
                } else {
                    Ok(calls)
                }
            },
        );
        assert_eq!(r.unwrap(), 3);
    }

    #[test]
    fn another_error_is_not_tried_again_and_the_tries_are_bounded() {
        let mut calls = 0;
        let r: io::Result<()> = retry_while(
            5,
            Duration::ZERO,
            |e| e.kind() == io::ErrorKind::PermissionDenied,
            || {
                calls += 1;
                Err(io::Error::from(io::ErrorKind::NotFound))
            },
        );
        assert!(r.is_err());
        assert_eq!(calls, 1);

        let mut calls = 0;
        let r: io::Result<()> = retry_while(
            5,
            Duration::ZERO,
            |_| true,
            || {
                calls += 1;
                Err(io::Error::from(io::ErrorKind::PermissionDenied))
            },
        );
        assert!(r.is_err());
        assert_eq!(calls, 6);
    }

    #[test]
    fn a_kept_output_is_remembered() {
        let partial = Path::new("/nowhere/kept-test.exfat.partial");
        assert!(!is_kept(partial));
        let msg = kept_message(partial, Path::new("/nowhere/kept-test.exfat"), &"denied");
        assert!(msg.contains("kept-test.exfat.partial"), "{msg}");
        assert!(is_kept(partial));
    }

    /// A build into a read-only mount said only "Read-only file system (os error 30)"; it names
    /// the path and what to change, in Docker in Docker's words.
    #[test]
    fn a_read_only_output_names_the_path_and_the_fix() {
        let path = Path::new("/pkgs/Game/UP0000-PPSA01234_00-X.pkg.partial");
        let ro = io::Error::from(io::ErrorKind::ReadOnlyFilesystem);
        let docker = write_error_in(path, &ro, true);
        assert!(
            docker.starts_with("Cannot write /pkgs/Game/UP0000"),
            "{docker}"
        );
        assert!(docker.contains("read-only"), "{docker}");
        assert!(docker.contains("mount it read-write"), "{docker}");
        assert!(docker.contains("/data"), "{docker}");
        let here = write_error_in(path, &ro, false);
        assert!(here.contains("Choose another Output folder"), "{here}");
        assert!(!here.contains("container"), "{here}");
        #[cfg(unix)]
        {
            let raw = write_error_in(path, &io::Error::from_raw_os_error(30), true);
            assert!(raw.contains("mount it read-write"), "{raw}");
        }
        let denied = write_error_in(
            path,
            &io::Error::from(io::ErrorKind::PermissionDenied),
            true,
        );
        assert!(denied.contains("not allowed to write"), "{denied}");
        assert!(denied.contains("Permission denied"), "{denied}");
        // Anything else: its own text, after the path.
        let full = write_error_in(path, &io::Error::other("disk full"), true);
        assert_eq!(full, format!("{}: disk full", path.display()));
    }

    /// A real folder the engine can't write: the build's own message names it.
    #[cfg(unix)]
    #[test]
    fn a_folder_without_write_access_is_named() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("fpkg-write-error-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let target = dir.join("out");
        let r = std::fs::create_dir_all(&target);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        // Root writes anyway: nothing to see then.
        if let Err(e) = r {
            let msg = write_error_in(&target, &e, false);
            assert!(msg.contains(&target.display().to_string()), "{msg}");
            assert!(msg.contains("not allowed to write"), "{msg}");
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn off_windows_nothing_counts_as_held() {
        assert!(!held_by_another_program(&io::Error::from_raw_os_error(5)));
    }
}
