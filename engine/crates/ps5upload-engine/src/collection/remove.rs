//! Taking a copy away: what it is made of now, and removing exactly that, on this computer or
//! on a saved server.
//!
//! A copy is looked at twice: once for the preview the user confirms, and once right before its
//! files go ([`Stood`] says whether the second look saw what the first did). On a server the
//! files are removed one by one, over whatever it speaks, and the first that cannot be removed
//! ends it: what went and what stayed is then known file by file. No link is ever followed: one
//! a server lists as a file is removed itself, and a folder that holds a link to another folder
//! is refused.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::Arc;

use crate::remote::pool::{is_transient, Remote};
use crate::remote::{path as server_path, Entry, RemoteError, RemoteFs};

/// The most files one copy may have, and how deep its folders may go: a server that shows a
/// link to a parent folder as a plain folder would be walked for ever.
const MAX_FILES: usize = 1_000_000;
const MAX_DEPTH: usize = 64;

/// Why a copy, or the rest of one, stayed. The client words each [`Self::code`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// The folder or the server does not let its files be changed.
    ReadOnly,
    /// A job reads it, or waits to.
    InUse,
    /// It is not what the preview showed.
    Changed,
    Gone,
    /// The server stopped answering.
    Offline,
    /// A folder in it is a link to somewhere else.
    HasLinks,
    Other,
}

impl Why {
    pub fn code(self) -> &'static str {
        match self {
            Why::ReadOnly => "read_only",
            Why::InUse => "in_use",
            Why::Changed => "changed",
            Why::Gone => "gone",
            Why::Offline => "offline",
            Why::HasLinks => "has_links",
            Why::Other => "other",
        }
    }
}

/// A refusal or a failure: its reason, and the words behind it (English, for the log).
pub type Stopped = (Why, String);

/// A copy as one look saw it: its size, and a mark of every file's name, size and time.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Stood {
    pub bytes: u64,
    pub files: usize,
    pub mark: u64,
}

impl Stood {
    /// Of (name, size, time), in any order.
    pub fn of(mut files: Vec<(String, u64, i64)>) -> Self {
        files.sort();
        let mut h = DefaultHasher::new();
        files.hash(&mut h);
        Self {
            bytes: files.iter().map(|(_, size, _)| size).sum(),
            files: files.len(),
            mark: h.finish(),
        }
    }
}

/// How a removal ended.
#[derive(Debug, Default)]
pub struct Removal {
    /// The files that are gone (a folder's, by their path in it).
    pub removed: Vec<String>,
    /// The files still there, when it stopped.
    pub left: Vec<String>,
    pub stopped: Option<Stopped>,
}

// ─── This computer ─────────────────────────────────────────────────────

/// Every file below `dir` as (path in it, size, time); a link is listed, never followed. What
/// cannot be read is left out.
pub fn local_files(dir: &Path) -> Vec<(String, u64, i64)> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let Ok(t) = e.file_type() else { continue };
            if t.is_dir() {
                stack.push(e.path());
                continue;
            }
            let path = e.path();
            let rel = path.strip_prefix(dir).unwrap_or(&path);
            let meta = e.metadata().ok().filter(|_| t.is_file());
            out.push((
                rel.to_string_lossy().replace('\\', "/"),
                meta.as_ref().map_or(0, |m| m.len()),
                meta.map_or(0, |m| modified(&m)),
            ));
        }
    }
    out
}

/// A file's modification time in nanoseconds since the epoch; 0 when unknown.
pub fn modified(m: &std::fs::Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as i64)
}

/// Whether the folder `path` is in lets nobody here change it: a share or a drive mounted
/// read-only (a Docker folder with `:ro`), or no permission. Nothing is written to find out.
pub fn local_read_only(path: &Path) -> bool {
    let Some(dir) = path.parent() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::ffi::{c_char, c_int};
        use std::io::ErrorKind as K;
        use std::os::unix::ffi::OsStrExt;
        // access(2), from the C library std already links: std itself has nothing that asks
        // without writing.
        unsafe extern "C" {
            fn access(path: *const c_char, mode: c_int) -> c_int;
        }
        const WRITE_AND_ENTER: c_int = 2 | 1; // W_OK | X_OK
        let Ok(c) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: `c` is a NUL-terminated path that outlives the call.
        let denied = unsafe { access(c.as_ptr(), WRITE_AND_ENTER) } != 0;
        denied
            && matches!(
                std::io::Error::last_os_error().kind(),
                K::PermissionDenied | K::ReadOnlyFilesystem
            )
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        false
    }
}

/// What an error of this computer's file system comes to.
pub fn local_stopped(e: &std::io::Error) -> Stopped {
    use std::io::ErrorKind as K;
    let why = match e.kind() {
        K::PermissionDenied | K::ReadOnlyFilesystem => Why::ReadOnly,
        K::NotFound => Why::Gone,
        K::ResourceBusy | K::ExecutableFileBusy => Why::InUse,
        _ => Why::Other,
    };
    (why, e.to_string())
}

// ─── A saved server ────────────────────────────────────────────────────

/// One saved server, used from a blocking thread inside the runtime.
pub struct Server {
    handle: tokio::runtime::Handle,
    remote: Arc<Remote>,
    id: String,
}

/// Everything in a folder on a server, by path in it. Folders come after the ones they are in.
#[derive(Debug, Default)]
pub struct Inside {
    pub files: Vec<(String, u64, i64)>,
    pub folders: Vec<String>,
}

impl Server {
    /// The server a `remote://` path is on, and the path there.
    pub fn of(path: &str) -> Result<(Self, String), String> {
        let p = server_path::parse(path).map_err(|e| e.to_string())?;
        Ok((
            Self {
                handle: tokio::runtime::Handle::try_current()
                    .map_err(|_| "no runtime to reach the server from".to_string())?,
                remote: crate::remote::pool::global().map_err(|e| e.to_string())?,
                id: p.connection_id,
            },
            p.path,
        ))
    }

    /// `f` on the session, once more on a fresh sign-in if the connection dropped.
    fn run<T, F, Fut>(&self, f: F) -> Result<T, RemoteError>
    where
        F: Fn(Arc<dyn RemoteFs>) -> Fut,
        Fut: std::future::Future<Output = Result<T, RemoteError>>,
    {
        self.handle
            .block_on(self.remote.pool.with_fs(&self.remote.store, &self.id, f))
    }

    /// The folder `dir` as the server lists it now.
    pub fn list(&self, dir: &str) -> Result<Vec<Entry>, RemoteError> {
        let mut out = Vec::new();
        let mut cursor = None;
        loop {
            let page = self.run(|fs| {
                let (dir, cursor) = (dir.to_string(), cursor.clone());
                async move { fs.list(&dir, cursor).await }
            })?;
            out.extend(page.entries);
            match page.next_cursor {
                Some(c) => cursor = Some(c),
                None => return Ok(out),
            }
        }
    }

    /// Of the folders `names` in `dir`, the ones that lead elsewhere.
    fn links(&self, dir: &str, names: &[String]) -> Result<Vec<String>, RemoteError> {
        self.run(|fs| {
            let (dir, names) = (dir.to_string(), names.to_vec());
            async move { fs.folder_links(&dir, &names).await }
        })
    }

    /// Whether anything is at `path` now.
    fn exists(&self, path: &str) -> Result<bool, RemoteError> {
        match self.run(|fs| {
            let path = path.to_string();
            async move { fs.stat(&path).await }
        }) {
            Ok(_) => Ok(true),
            Err(RemoteError::NotFound(_)) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// A file's first four bytes.
    pub fn head(&self, path: &str) -> Option<[u8; 4]> {
        self.run(|fs| {
            let path = path.to_string();
            async move { fs.open(&path).await?.read_at(0, 4).await }
        })
        .ok()?
        .get(..4)?
        .try_into()
        .ok()
    }

    /// A file's first [`START_LEN`](crate::collection::split::START_LEN) bytes.
    pub fn start(&self, path: &str) -> Option<Vec<u8>> {
        self.run(|fs| {
            let path = path.to_string();
            async move {
                let len = crate::collection::split::START_LEN as u64;
                fs.open(&path).await?.read_at(0, len).await
            }
        })
        .ok()
    }

    /// The entry at `path`, reached from the library folder `root` through plain folders only:
    /// each step is what the folder above it lists, and none is a link. `None`: not there.
    pub fn reach(&self, root: &str, path: &str) -> Result<Option<Entry>, Stopped> {
        let root = root.trim_end_matches('/');
        let Some(rest) = path
            .strip_prefix(root)
            .and_then(|r| r.strip_prefix('/'))
            .filter(|r| !r.is_empty())
        else {
            return Err((Why::Other, format!("{path} is not inside {root}/")));
        };
        let mut dir = if root.is_empty() {
            "/".into()
        } else {
            root.to_string()
        };
        let names: Vec<&str> = rest.split('/').collect();
        for (i, name) in names.iter().enumerate() {
            let last = i + 1 == names.len();
            let listed = match self.list(&dir) {
                Ok(v) => v,
                Err(RemoteError::NotFound(_)) => return Ok(None),
                Err(e) => return Err(stopped(&e)),
            };
            let Some(e) = listed.into_iter().find(|e| e.name == *name) else {
                return Ok(None);
            };
            let named = [name.to_string()];
            if e.is_dir
                && !self
                    .links(&dir, &named)
                    .map_err(|e| stopped(&e))?
                    .is_empty()
            {
                return Err((Why::HasLinks, format!("{name} is a link to another folder")));
            }
            if last {
                return Ok(Some(e));
            }
            if !e.is_dir {
                return Ok(None);
            }
            dir = server_path::join(&dir, name).map_err(|e| stopped(&e))?;
        }
        Ok(None)
    }

    /// Everything in the folder `dir`. Fails rather than leave anything out.
    pub fn inside(&self, dir: &str) -> Result<Inside, Stopped> {
        let mut out = Inside::default();
        let mut stack = vec![String::new()];
        while let Some(rel) = stack.pop() {
            let at = if rel.is_empty() {
                dir.to_string()
            } else {
                format!("{dir}/{rel}")
            };
            let listed = self.list(&at).map_err(|e| stopped(&e))?;
            let folders: Vec<String> = listed
                .iter()
                .filter(|e| e.is_dir)
                .map(|e| e.name.clone())
                .collect();
            if let Some(l) = self.links(&at, &folders).map_err(|e| stopped(&e))?.first() {
                return Err((
                    Why::HasLinks,
                    format!("{at}/{l} is a link to another folder"),
                ));
            }
            for e in listed {
                server_path::join(&at, &e.name).map_err(|e| (Why::Other, e.to_string()))?;
                let child = if rel.is_empty() {
                    e.name
                } else {
                    format!("{rel}/{}", e.name)
                };
                if e.is_dir {
                    if child.split('/').count() > MAX_DEPTH {
                        return Err((Why::Other, format!("{at} goes too deep")));
                    }
                    out.folders.push(child.clone());
                    stack.push(child);
                } else {
                    out.files.push((child, e.size, e.mtime.unwrap_or(0)));
                }
                if out.files.len() + out.folders.len() > MAX_FILES {
                    return Err((Why::Other, format!("{dir} holds too many files")));
                }
            }
        }
        Ok(out)
    }

    /// Removes these files, in order, and stops at the first that stays.
    pub fn remove_files(&self, files: &[String]) -> Removal {
        let mut out = Removal::default();
        for (i, f) in files.iter().enumerate() {
            if let Err(why) = self.remove_file(f) {
                out.left = files[i..].to_vec();
                out.stopped = Some(why);
                return out;
            }
            out.removed.push(f.clone());
        }
        out
    }

    /// Removes the folder `dir` and what `inside` listed of it. The files that say which game
    /// it is go last, so a folder that stops half way is still found as that game. Names in the
    /// answer are by their path in the folder.
    pub fn remove_folder(&self, dir: &str, inside: Inside) -> Removal {
        let mut names: Vec<String> = inside.files.into_iter().map(|(n, _, _)| n).collect();
        names.sort_by_key(|n| {
            let l = n.to_ascii_lowercase();
            (l.starts_with("sce_sys/param."), l.starts_with("sce_sys/"))
        });
        let paths: Vec<String> = names.iter().map(|n| format!("{dir}/{n}")).collect();
        let done = self.remove_files(&paths);
        let gone = done.removed.len();
        let mut out = Removal {
            left: names.split_off(gone),
            removed: names,
            stopped: done.stopped,
        };
        if out.stopped.is_some() {
            return out;
        }
        // Listed after the folder it is in, so from the end each folder is empty by its turn.
        let folders = inside.folders.iter().rev().map(|f| format!("{dir}/{f}"));
        for f in folders.chain(std::iter::once(dir.to_string())) {
            if let Err(why) = self.remove_emptied(&f) {
                out.left.push(f);
                out.stopped = Some(why);
                return out;
            }
        }
        out
    }

    fn remove_file(&self, path: &str) -> Result<(), Stopped> {
        let done = self.run(|fs| {
            let path = path.to_string();
            async move { fs.remove_file(&path).await }
        });
        self.settle(path, done)
    }

    fn remove_emptied(&self, path: &str) -> Result<(), Stopped> {
        let done = self.run(|fs| {
            let path = path.to_string();
            async move { fs.remove_emptied_dir(&path).await }
        });
        self.settle(path, done)
    }

    /// An answer is not trusted alone: a reply can be lost after the file went, and a server
    /// that says "not found" to a delete it does not allow still has the file.
    fn settle(&self, path: &str, done: Result<(), RemoteError>) -> Result<(), Stopped> {
        let Err(e) = done else {
            return Ok(());
        };
        match self.exists(path) {
            Ok(false) => Ok(()),
            Ok(true) if refuses_changes(&e) => Err((Why::ReadOnly, e.to_string())),
            Ok(true) => Err((Why::Other, e.to_string())),
            Err(look) if is_transient(&look) => Err((Why::Offline, e.to_string())),
            Err(_) => Err((Why::Other, e.to_string())),
        }
    }
}

/// What an error of a look at the server comes to.
fn stopped(e: &RemoteError) -> Stopped {
    let why = match e {
        RemoteError::NotFound(_) => Why::Gone,
        e if is_transient(e) => Why::Offline,
        _ => Why::Other,
    };
    (why, e.to_string())
}

/// Whether the server answered a delete with "you may not", in any protocol's words. FTP has
/// one code for "no such file" and "not allowed", so there it is any refusal of a file that is
/// still there (the caller looked).
fn refuses_changes(e: &RemoteError) -> bool {
    if matches!(
        e,
        RemoteError::Auth(_) | RemoteError::Unsupported(_) | RemoteError::NotFound(_)
    ) {
        return true;
    }
    let m = e.to_string().to_ascii_lowercase();
    [
        "permission denied",
        "access denied",
        "access_denied",
        "not permitted",
        "not allowed",
        "read-only",
        "read only",
        "write protect",
        "write_protect",
        "http 403",
        "http 405",
        "http 501",
    ]
    .iter()
    .any(|w| m.contains(w))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_is_the_same_only_with_the_same_files_sizes_and_times() {
        let f = |n: &str, s, t| (n.to_string(), s, t);
        let a = Stood::of(vec![f("a", 1, 5), f("b", 2, 5)]);
        assert_eq!(a, Stood::of(vec![f("b", 2, 5), f("a", 1, 5)]));
        assert_eq!((a.bytes, a.files), (3, 2));
        assert_ne!(a, Stood::of(vec![f("a", 2, 5), f("b", 1, 5)]));
        assert_ne!(a, Stood::of(vec![f("a", 1, 6), f("b", 2, 5)]));
        assert_ne!(a, Stood::of(vec![f("a", 1, 5), f("c", 2, 5)]));
    }

    #[test]
    fn each_protocols_refusal_reads_as_one() {
        for e in [
            RemoteError::Io("SMB permission denied: STATUS_ACCESS_DENIED".into()),
            RemoteError::Io("x.pkg: the export is read-only".into()),
            RemoteError::Io("nas: DELETE /x returned HTTP 405".into()),
            RemoteError::NotFound("550 Delete operation failed.".into()),
            RemoteError::Auth("Permission denied".into()),
        ] {
            assert!(refuses_changes(&e), "{e}");
        }
        assert!(!refuses_changes(&RemoteError::Io(
            "STATUS_SHARING_VIOLATION".into()
        )));
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_nobody_may_write_to_is_read_only() {
        use std::os::unix::fs::PermissionsExt;
        let d = crate::test_tmp::temp_path(format!("ps5u-ro-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("x.pkg"), b"x").unwrap();
        assert!(!local_read_only(&d.join("x.pkg")));
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o555)).unwrap();
        // Root may write anywhere: not read-only for it.
        let may_write = std::fs::write(d.join("y"), b"y").is_ok();
        assert_eq!(local_read_only(&d.join("x.pkg")), !may_write);
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = std::fs::remove_dir_all(&d);
    }
}
