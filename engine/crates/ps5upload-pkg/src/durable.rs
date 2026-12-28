//! Written files flushed to the disk, also where the disk is a folder shared by another computer.

use std::fs::File;
use std::io;

/// `File::sync_all`, for a folder that may be on a network share. A Mac asks the drive itself to
/// empty its cache (`F_FULLFSYNC`), and a share answers that it can't (#1393: every save backup into
/// one failed). The bytes still go to the server then; what its own drive does is up to it. Any other
/// failure (a full disk, a share that is gone) stays one.
pub fn sync_all(file: &File) -> io::Result<()> {
    match file.sync_all() {
        Err(e) if cannot_flush(&e) => plain_sync(file),
        done => done,
    }
}

/// `File::sync_data`, the same way.
pub fn sync_data(file: &File) -> io::Result<()> {
    match file.sync_data() {
        Err(e) if cannot_flush(&e) => plain_sync(file),
        done => done,
    }
}

/// The filesystem has no such flush: nothing went wrong with the data.
pub fn cannot_flush(e: &io::Error) -> bool {
    if e.kind() == io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(unix)]
    return e.raw_os_error().is_some_and(|n| {
        [libc::ENOTSUP, libc::EOPNOTSUPP, libc::EINVAL, libc::ENOTTY].contains(&n)
    });
    #[cfg(not(unix))]
    false
}

#[cfg(unix)]
fn plain_sync(file: &File) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    // SAFETY: the descriptor is open for as long as `file` is borrowed.
    if unsafe { libc::fsync(file.as_raw_fd()) } == 0 {
        return Ok(());
    }
    let e = io::Error::last_os_error();
    if cannot_flush(&e) {
        return Ok(());
    }
    Err(e)
}

#[cfg(not(unix))]
fn plain_sync(_file: &File) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_share_without_the_flush_is_fine_and_a_real_failure_is_not() {
        let dir = std::env::temp_dir().join(format!("ps5u-durable-{}", std::process::id()));
        std::fs::write(&dir, b"x").unwrap();
        let f = std::fs::OpenOptions::new().write(true).open(&dir).unwrap();
        sync_all(&f).unwrap();
        sync_data(&f).unwrap();
        drop(f);
        std::fs::remove_file(&dir).unwrap();
        assert!(cannot_flush(&io::ErrorKind::Unsupported.into()));
        assert!(!cannot_flush(&io::Error::other("the drive is gone")));
        #[cfg(unix)]
        {
            let os = io::Error::from_raw_os_error;
            assert!(cannot_flush(&os(libc::ENOTSUP)) && cannot_flush(&os(libc::EINVAL)));
            #[cfg(target_os = "macos")]
            assert!(cannot_flush(&os(45)), "what #1393 got");
            for e in [libc::EIO, libc::ENOSPC, libc::ENOTCONN, libc::EBADF] {
                assert!(!cannot_flush(&os(e)), "{e}");
            }
        }
    }
}
