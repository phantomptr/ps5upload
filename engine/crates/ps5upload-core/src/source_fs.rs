//! Where an upload reads its source from. Local disk by default; the engine plugs in a saved
//! server (SMB, FTP, SFTP) so a folder on a NAS uploads to the console without a local copy.
//!
//! Only the plain file and folder uploads read through this. Archive uploads (zip, rar, 7z) read
//! their archive from local disk.

use std::io::{Read, Seek};
use std::path::{Path, PathBuf};

pub trait ReadSeek: Read + Seek + Send {}
impl<T: Read + Seek + Send> ReadSeek for T {}

pub struct SourceMeta {
    pub len: u64,
    pub is_dir: bool,
    pub is_file: bool,
}

/// Which version of a file this is: a write to it changes the stamp.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stamp {
    pub len: u64,
    /// Last write, seconds since the Unix epoch, by the same clock as [`SourceFs::mtime`].
    pub secs: u64,
    pub nanos: u32,
}

/// Asks an open file for its [`Stamp`]; `None` when it cannot be told just now.
pub type StampFn = Box<dyn FnMut() -> Option<Stamp> + Send>;

/// The stamp of an open file on this computer, for [`SourceFs::open_stamped`].
pub fn file_stamp(f: &std::fs::File) -> Option<Stamp> {
    let m = f.metadata().ok()?;
    let t = m
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    Some(Stamp {
        len: m.len(),
        secs: t.as_secs(),
        nanos: t.subsec_nanos(),
    })
}

pub trait SourceFs: Send + Sync + std::fmt::Debug {
    fn open(&self, p: &Path) -> std::io::Result<Box<dyn ReadSeek>>;
    /// [`open`](Self::open), with a way to ask the open file whether it was written to since, so
    /// an upload can say that a file changed while it was sent. `None`: this backend cannot say
    /// (a saved server would need a question over the network for every file).
    fn open_stamped(&self, p: &Path) -> std::io::Result<(Box<dyn ReadSeek>, Option<StampFn>)> {
        Ok((self.open(p)?, None))
    }
    fn metadata(&self, p: &Path) -> std::io::Result<SourceMeta>;
    /// Direct children of `p` as (full path, is_dir).
    fn read_dir(&self, p: &Path) -> std::io::Result<Vec<(PathBuf, bool)>>;
    /// Modification time of `p` in seconds since the Unix epoch, when the backend can say.
    /// `None` means unknown; callers must not guess (AVA1 falls back to a content check).
    fn mtime(&self, _p: &Path) -> Option<u64> {
        None
    }
    /// The bytes that have come in from a server so far, counted while a read is still under way.
    /// `None`: a local disk, which has no such wait.
    fn arrived(&self) -> Option<std::sync::Arc<std::sync::atomic::AtomicU64>> {
        None
    }
}

/// This computer's disk.
#[derive(Debug, Default)]
pub struct LocalFs;

impl SourceFs for LocalFs {
    fn open(&self, p: &Path) -> std::io::Result<Box<dyn ReadSeek>> {
        Ok(Box::new(std::fs::File::open(p)?))
    }
    fn open_stamped(&self, p: &Path) -> std::io::Result<(Box<dyn ReadSeek>, Option<StampFn>)> {
        let f = std::fs::File::open(p)?;
        // The open file, not the path: a file put in its place does not change what is read.
        let stamp = f
            .try_clone()
            .ok()
            .map(|same| Box::new(move || file_stamp(&same)) as StampFn);
        Ok((Box::new(f), stamp))
    }
    fn metadata(&self, p: &Path) -> std::io::Result<SourceMeta> {
        let m = std::fs::metadata(p)?;
        Ok(SourceMeta {
            len: m.len(),
            is_dir: m.is_dir(),
            is_file: m.is_file(),
        })
    }
    fn mtime(&self, p: &Path) -> Option<u64> {
        let t = std::fs::metadata(p).ok()?.modified().ok()?;
        t.duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|d| d.as_secs())
    }
    fn read_dir(&self, p: &Path) -> std::io::Result<Vec<(PathBuf, bool)>> {
        std::fs::read_dir(p)?
            .map(|e| {
                let e = e?;
                let path = e.path();
                let is_dir = path.is_dir();
                Ok((path, is_dir))
            })
            .collect()
    }
}
