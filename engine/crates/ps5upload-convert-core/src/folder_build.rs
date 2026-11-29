//! A game folder from a game image or a debug-key package (#469): the reverse of Convert's
//! image and package builds.
//!
//! The rules the image builds follow hold here too. Every path is checked before a byte is
//! written; the folder is written as `<name>.partial/` and only renamed to its name once it
//! reads back; and the read-back compares hashes (SHA-256), not only names and sizes: of every
//! file on request (full), of a seeded sample otherwise (`ps5upload_fpkg::sample`). The sample
//! is re-read from a freshly opened source, so a reader that returned the wrong bytes the first
//! time is not trusted to return the same wrong bytes again.
//!
//! A `.partial` folder carries [`MARKER`] while it is written, which is how the output folder's
//! leftover sweep tells our unfinished folders from a user's own `something.partial`.

use crate::image_build::VerifyFailure;
use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, OnceLock};

use ps5upload_fpkg::sample::{self, VerifyMode, VerifySummary};
use ps5upload_fpkg::source::SourceTree;
use sha2::{Digest, Sha256};

/// How much of a file is read from the source per call while writing and verifying.
pub const CHUNK: u64 = 8 << 20;

/// Room a folder build keeps beyond the files themselves (directory entries, the marker).
pub const SPARE: u64 = 64 << 20;

/// The file inside a `<name>.partial/` folder that says this engine is writing it.
pub const MARKER: &str = ".ps5upload-partial";

/// The unfinished folder a build of `target` writes into.
pub fn partial_of(target: &Path) -> PathBuf {
    PathBuf::from(format!("{}.partial", target.display()))
}

/// The first of `stem`, `stem (2)`, `stem (3)`, … that `taken` says is free: how a build asked
/// to keep both (Convert's "Save each next to its source") names its output when the name is
/// already used, instead of refusing. `None` when every try up to `(999)` is taken.
pub fn keep_both_stem(stem: &str, taken: impl Fn(&str) -> bool) -> Option<String> {
    if !taken(stem) {
        return Some(stem.to_string());
    }
    (2..=999)
        .map(|n| format!("{stem} ({n})"))
        .find(|candidate| !taken(candidate))
}

/// True when `path` or its `.partial` (an unfinished build's) exists: the name is in use.
pub fn name_in_use(path: &Path) -> bool {
    path.exists() || partial_of(path).exists()
}

/// True when `dir` is an unfinished folder build of ours (it holds [`MARKER`]).
pub fn is_our_partial_dir(dir: &Path) -> bool {
    dir.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().ends_with(".partial"))
        && dir.join(MARKER).is_file()
}

/// The refusal a folder of `total` bytes deserves with `free` bytes left in `out`, or `None`.
pub fn shortfall(free: u64, total: u64, out: &Path) -> Option<String> {
    let needed = total.saturating_add(SPARE);
    (free < needed).then(|| {
        format!(
            "only {:.1} GiB free in {}, and this needs about {:.1} GiB",
            free as f64 / (1u64 << 30) as f64,
            out.display(),
            needed as f64 / (1u64 << 30) as f64,
        )
    })
}

/// What a finished folder build reports.
#[derive(Debug)]
pub struct FolderBuilt {
    pub files: u64,
    pub bytes: u64,
    pub detail: String,
}

/// Why one name cannot be a file or folder name on `windows` (or on a Unix system), or `None`.
fn bad_component(name: &str, windows: bool) -> Option<&'static str> {
    if name.is_empty() {
        return Some("has an empty name in its path");
    }
    if name == "." || name == ".." {
        return Some("points outside its folder");
    }
    if name.contains('\0') {
        return Some("has a NUL character in its name");
    }
    if name.len() > 255 {
        return Some("has a name longer than 255 bytes");
    }
    if windows {
        if name
            .chars()
            .any(|c| (c as u32) < 0x20 || "<>:\"\\|?*".contains(c))
        {
            return Some("has a character Windows does not allow in a name (<>:\"\\|?* or a control character)");
        }
        if name.ends_with('.') || name.ends_with(' ') {
            return Some("ends with a dot or space, which Windows drops");
        }
        let base = name
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end()
            .to_ascii_uppercase();
        let reserved = matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || ((base.starts_with("COM") || base.starts_with("LPT"))
                && base.len() == 4
                && base.as_bytes()[3].is_ascii_digit()
                && base.as_bytes()[3] != b'0');
        if reserved {
            return Some("has a name Windows reserves for a device (CON, NUL, COM1, …)");
        }
    }
    None
}

/// Why `path` (relative, `/`-separated) cannot be written under a folder, or `None`.
pub fn path_problem(path: &str, windows: bool) -> Option<&'static str> {
    if path.starts_with('/') || path.starts_with('\\') {
        return Some("is an absolute path");
    }
    if windows && path.as_bytes().get(1) == Some(&b':') {
        return Some("is an absolute path");
    }
    path.split('/').find_map(|c| bad_component(c, windows))
}

/// Why a folder name a caller gave cannot be used, or `None`.
pub fn name_problem(name: &str) -> Option<&'static str> {
    if name.contains('/') || name.contains('\\') {
        return Some("has a path separator in it");
    }
    if name.ends_with(".partial") {
        return Some("ends with .partial, which marks an unfinished folder");
    }
    bad_component(name, cfg!(windows))
}

/// Every path checked before anything is written: each must be a name this OS can hold, no
/// file may also be a folder, and on a case-insensitive drive (`fold_case`) no two may differ
/// only by case. The error names the file.
fn check_paths(tree: &dyn SourceTree, fold_case: bool) -> Result<(), String> {
    check_paths_for(tree, fold_case, cfg!(windows))
}

/// [`check_paths`] for a drive that holds Windows names only when `windows` (a share).
fn check_paths_for(tree: &dyn SourceTree, fold_case: bool, windows: bool) -> Result<(), String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut dirs: HashSet<String> = HashSet::new();
    let key = |p: &str| {
        if fold_case {
            p.to_lowercase()
        } else {
            p.to_string()
        }
    };
    let mut all: Vec<(&str, bool)> = tree
        .files()
        .iter()
        .map(|f| (f.path.as_str(), true))
        .collect();
    all.extend(
        tree.empty_dirs()
            .iter()
            .map(|d| (d.trim_end_matches('/'), false)),
    );
    for (path, _) in &all {
        if let Some(why) = path_problem(path, windows) {
            return Err(format!("{path} {why}; nothing was written"));
        }
        if path.split('/').next() == Some(MARKER) {
            return Err(format!(
                "{path} has the name this app uses to mark an unfinished folder; nothing was written"
            ));
        }
    }
    for (path, is_file) in &all {
        let mut at = String::new();
        for c in path.split('/').take(path.split('/').count() - 1) {
            if !at.is_empty() {
                at.push('/');
            }
            at.push_str(c);
            dirs.insert(key(&at));
        }
        if !is_file {
            dirs.insert(key(path));
        }
    }
    for (path, is_file) in &all {
        if !is_file {
            continue;
        }
        let k = key(path);
        if dirs.contains(&k) {
            return Err(format!(
                "{path} is both a file and a folder in the source; nothing was written"
            ));
        }
        if !seen.insert(k) {
            return Err(format!(
                "{path} appears twice{}; nothing was written",
                if fold_case {
                    " (names that differ only by case are one name on this drive)"
                } else {
                    ""
                }
            ));
        }
    }
    Ok(())
}

/// The file names on the drive under `dir` ignore case: `MARKER` (just written there) can be
/// opened by its upper-case name.
fn drive_folds_case(dir: &Path) -> bool {
    dir.join(MARKER.to_ascii_uppercase()).exists()
}

/// Copies `path` out of `tree` into `dest`, `CHUNK` bytes at a time.
fn copy_file(
    tree: &mut dyn SourceTree,
    path: &str,
    size: u64,
    dest: &Path,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64),
) -> Result<(), String> {
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .map_err(|e| format!("{path}: {e}"))?;
    // On the PS5 the bytes are made durable as they go (`safe_write::Bounded`).
    #[cfg(target_env = "ps5")]
    let mut out = crate::safe_write::Bounded::new(file);
    #[cfg(not(target_env = "ps5"))]
    let mut out = file;
    let mut at = 0u64;
    while at < size {
        if ps5upload_fpkg::workshop::checkpoint(cancel) {
            return Err("cancelled".into());
        }
        let want = CHUNK.min(size - at) as usize;
        let bytes = tree
            .read_range(path, at, want)
            .map_err(|e| format!("{path}: {e}"))?;
        if bytes.is_empty() {
            return Err(format!("{path}: the source ended at byte {at} of {size}"));
        }
        let bytes = &bytes[..bytes.len().min(want)];
        out.write_all(bytes).map_err(|e| format!("{path}: {e}"))?;
        at += bytes.len() as u64;
        progress(bytes.len() as u64);
    }
    out.flush().map_err(|e| format!("{path}: {e}"))?;
    #[cfg(target_env = "ps5")]
    out.finish().map_err(|e| format!("{path}: {e}"))?;
    #[cfg(not(target_env = "ps5"))]
    settle_file(&mut out, size).map_err(|e| format!("{path}: {e}"))?;
    Ok(())
}

/// Files this size and up are made durable when they are closed.
#[cfg(not(target_env = "ps5"))]
const SYNC_FROM: u64 = 1 << 20;

/// A written file, before it counts as written: one of [`SYNC_FROM`] bytes or more is synced,
/// and a sync that fails fails the build. `File::flush` does nothing, the read-back that
/// follows is answered from memory, and a write the system only reports late (a full or
/// failing drive, a share that went away) was then never seen: the folder was reported done
/// with files that were not all on the drive. Smaller files are left to the system: a game
/// can hold a hundred thousand of them, a sync of each costs milliseconds on a hard disk, and
/// nearly all of a game's bytes are in its large files.
#[cfg(not(target_env = "ps5"))]
fn settle_file(out: &mut dyn crate::safe_write::Durable, size: u64) -> std::io::Result<()> {
    if size < SYNC_FROM {
        return Ok(());
    }
    crate::safe_write::sync(out)
}

/// The most files of a written folder read back at once. A few readers keep a fast drive busy
/// without a hard disk seeking between many files; the hashing of one file is one thread's
/// work whatever this says.
pub const WRITTEN_READERS: usize = 4;

/// What a read-back holds against the source: files on this computer (where the file of a
/// listed path is), or a tree.
enum Back<'a> {
    Files(&'a (dyn Fn(&str) -> PathBuf + Sync)),
    Tree(&'a mut dyn SourceTree),
}

/// Why a read-back did not pass.
#[derive(Debug)]
enum Stopped {
    Cancelled,
    /// A side could not be read: the reader's own words.
    Read(String),
    /// This piece (its number in the list) hashes differently on the two sides.
    Differs(usize),
}

impl Stopped {
    /// The failure, typed: a side that could not be read is a check that could not be made
    /// (it says nothing against what was written), a piece that differs is a mismatch.
    fn failure(self, differs: impl FnOnce(usize) -> String) -> VerifyFailure {
        match self {
            Self::Cancelled => VerifyFailure::Cancelled,
            Self::Read(why) => VerifyFailure::Unchecked(why),
            Self::Differs(k) => VerifyFailure::Mismatch(differs(k)),
        }
    }

    /// The failure's text; `differs` words a piece that does not match.
    fn text(self, differs: impl FnOnce(usize) -> String) -> String {
        match self {
            Self::Cancelled => "cancelled".into(),
            Self::Read(why) => why,
            Self::Differs(k) => differs(k),
        }
    }
}

/// One side's SHA-256 of a piece, or why it could not be read.
type Hashed = Result<[u8; 32], String>;

/// One read of a tree on its way to the thread that hashes it.
enum Part {
    Bytes(Vec<u8>),
    /// The piece was read to its end.
    End,
    /// The piece could not be read.
    Failed(String),
    /// The piece was given up (cancelled, or an earlier piece already failed).
    Dropped,
}

/// The two sides of a read-back (0: the source, 1: what was written), read at the same time.
struct Compare<'a> {
    /// (index in `listed`, offset, length), in the order both sides read them.
    pieces: &'a [(usize, u64, u64)],
    listed: &'a [(String, u64)],
    cancel: &'a AtomicBool,
    /// No piece after this one is worth reading: this one failed or differs. The answer is
    /// always the first bad piece of the list, so the pieces before it are still read.
    limit: AtomicUsize,
    cancelled: AtomicBool,
    /// Each side's SHA-256 of each piece, or why it could not be read.
    hashes: [Vec<OnceLock<Hashed>>; 2],
}

impl Compare<'_> {
    /// Whether piece `k` still has to be read.
    fn wanted(&self, k: usize) -> bool {
        k <= self.limit.load(Ordering::Relaxed) && !self.cancelled.load(Ordering::Relaxed)
    }

    /// The check before every read of piece `k`: waits while the job is paused, and says
    /// whether to go on.
    fn go_on(&self, k: usize) -> bool {
        if ps5upload_fpkg::workshop::checkpoint(self.cancel) {
            self.cancelled.store(true, Ordering::Relaxed);
            return false;
        }
        self.wanted(k)
    }

    /// Records one side's result for piece `k`; a bad piece stops the reading after it.
    fn set(&self, side: usize, k: usize, hash: Hashed) {
        let mine = self.hashes[side][k].get_or_init(|| hash);
        let other = self.hashes[1 - side][k].get();
        if mine.is_err() || other.is_some_and(|o| o != mine) {
            self.limit.fetch_min(k, Ordering::Relaxed);
        }
    }

    /// Reads every piece out of `tree`, in order, handing the bytes to [`Self::hash_parts`].
    fn read_tree(&self, tree: &mut dyn SourceTree, out: mpsc::SyncSender<(usize, Part)>) {
        for (k, &(i, offset, len)) in self.pieces.iter().enumerate() {
            if !self.wanted(k) {
                break;
            }
            let path = &self.listed[i].0;
            let mut at = 0u64;
            let end = loop {
                if at >= len {
                    break Part::End;
                }
                if !self.go_on(k) {
                    break Part::Dropped;
                }
                let want = CHUNK.min(len - at) as usize;
                match tree.read_range(path, offset + at, want) {
                    Err(e) => break Part::Failed(format!("{path}: {e}")),
                    Ok(bytes) if bytes.is_empty() => {
                        break Part::Failed(format!(
                            "{path}: the source ended at byte {}",
                            offset + at
                        ))
                    }
                    Ok(mut bytes) => {
                        bytes.truncate(want);
                        at += bytes.len() as u64;
                        if out.send((k, Part::Bytes(bytes))).is_err() {
                            return;
                        }
                    }
                }
            };
            if matches!(end, Part::Failed(_)) {
                self.limit.fetch_min(k, Ordering::Relaxed);
            }
            if out.send((k, end)).is_err() {
                return;
            }
        }
    }

    /// Hashes what [`Self::read_tree`] read, so a tree is decoded and hashed at the same time.
    /// `read` is told each chunk's size once it is hashed.
    fn hash_parts(
        &self,
        side: usize,
        parts: mpsc::Receiver<(usize, Part)>,
        read: mpsc::Sender<u64>,
    ) {
        let mut h = Sha256::new();
        for (k, part) in parts {
            match part {
                Part::Bytes(bytes) => {
                    h.update(&bytes);
                    let _ = read.send(bytes.len() as u64);
                }
                Part::End => self.set(side, k, Ok(h.finalize_reset().into())),
                Part::Failed(why) => {
                    h = Sha256::new();
                    self.set(side, k, Err(why));
                }
                Part::Dropped => h = Sha256::new(),
            }
        }
    }

    /// Starts the two threads of a tree's side: [`Self::read_tree`] and [`Self::hash_parts`].
    fn spawn_tree<'scope>(
        &'scope self,
        scope: &'scope std::thread::Scope<'scope, '_>,
        lane: ps5upload_fpkg::workshop::Lane,
        side: usize,
        tree: &'scope mut dyn SourceTree,
        read: mpsc::Sender<u64>,
    ) {
        // One chunk waiting, one being read and one being hashed: three at most.
        let (parts_in, parts) = mpsc::sync_channel(1);
        scope.spawn(move || {
            lane.enter();
            self.read_tree(tree, parts_in);
        });
        scope.spawn(move || {
            lane.enter();
            self.hash_parts(side, parts, read);
        });
    }

    /// One reader of the written files: takes the next piece nobody has, until none is left.
    fn read_files(
        &self,
        side: usize,
        file_of: &(dyn Fn(&str) -> PathBuf + Sync),
        next: &AtomicUsize,
        read: mpsc::Sender<u64>,
    ) {
        let mut buf = Vec::new();
        loop {
            let k = next.fetch_add(1, Ordering::Relaxed);
            let Some(&(i, offset, len)) = self.pieces.get(k) else {
                break;
            };
            if !self.wanted(k) {
                break;
            }
            let file = file_of(&self.listed[i].0);
            if let Some(hash) = self.hash_file(k, &file, offset, len, &mut buf, &read) {
                self.set(side, k, hash);
            }
        }
    }

    /// SHA-256 of `len` bytes at `offset` of a written file, or `None` when piece `k` was given
    /// up on the way. `read` is told each chunk's size.
    fn hash_file(
        &self,
        k: usize,
        file: &Path,
        offset: u64,
        len: u64,
        buf: &mut Vec<u8>,
        read: &mpsc::Sender<u64>,
    ) -> Option<Hashed> {
        let mut f = match std::fs::File::open(file) {
            Ok(f) => f,
            Err(e) => return Some(Err(format!("{}: {e}", file.display()))),
        };
        if let Err(e) = f.seek(SeekFrom::Start(offset)) {
            return Some(Err(e.to_string()));
        }
        let mut h = Sha256::new();
        buf.resize(CHUNK.min(len.max(1)) as usize, 0);
        let mut left = len;
        while left > 0 {
            if !self.go_on(k) {
                return None;
            }
            let n = buf.len().min(left as usize);
            if let Err(e) = f.read_exact(&mut buf[..n]) {
                return Some(Err(format!("{}: {e}", file.display())));
            }
            h.update(&buf[..n]);
            left -= n as u64;
            let _ = read.send(n as u64);
        }
        Some(Ok(h.finalize().into()))
    }

    /// What the two sides add up to: the first piece of the list that failed or differs, the
    /// source's failure before the written side's, as reading them one after the other found.
    fn outcome(&self) -> Result<(), Stopped> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(Stopped::Cancelled);
        }
        for k in 0..self.pieces.len() {
            match (self.hashes[0][k].get(), self.hashes[1][k].get()) {
                (Some(Err(why)), _) | (Some(Ok(_)), Some(Err(why))) => {
                    return Err(Stopped::Read(why.clone()))
                }
                (Some(Ok(a)), Some(Ok(b))) if a == b => {}
                (Some(Ok(_)), Some(Ok(_))) => return Err(Stopped::Differs(k)),
                // Never a pass: a piece nobody hashed is a piece nobody checked.
                (None, _) | (_, None) => {
                    return Err(Stopped::Read(format!(
                        "{} was not read back",
                        self.listed[self.pieces[k].0].0
                    )))
                }
            }
        }
        Ok(())
    }
}

/// Compares `pieces` of the files in `listed` between `source` and `back`, by SHA-256. The two
/// sides are read at the same time (#991: one after the other, a read-back took several times
/// as long as the write before it): the source front to back on one thread and hashed on
/// another, written files by up to [`WRITTEN_READERS`] readers, a written tree like the
/// source. A few chunks of [`CHUNK`] are held at once, whatever the files' sizes.
///
/// `progress(done, total)` moves as the bytes are hashed, each side half of its bytes (the
/// piece is read twice), so a large file moves the bar while it is read rather than only when
/// it ends (#669); it never goes back, and reaches `total` only when everything matched.
fn compare(
    pieces: &[(usize, u64, u64)],
    listed: &[(String, u64)],
    total: u64,
    source: &mut dyn SourceTree,
    back: Back<'_>,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<(), Stopped> {
    let slots = || pieces.iter().map(|_| OnceLock::new()).collect::<Vec<_>>();
    let c = Compare {
        pieces,
        listed,
        cancel,
        limit: AtomicUsize::new(usize::MAX),
        cancelled: AtomicBool::new(false),
        hashes: [slots(), slots()],
    };
    let c = &c;
    let lane = ps5upload_fpkg::workshop::Lane::current();
    let next = AtomicUsize::new(0);
    let next = &next;
    progress(0, total);
    std::thread::scope(|scope| {
        let (read, reads) = mpsc::channel::<u64>();
        c.spawn_tree(scope, lane, 0, source, read.clone());
        match back {
            Back::Tree(tree) => c.spawn_tree(scope, lane, 1, tree, read.clone()),
            Back::Files(file_of) => {
                let readers = WRITTEN_READERS
                    .min(ps5upload_fpkg::workshop::workshop_threads())
                    .min(pieces.len())
                    .max(1);
                for _ in 0..readers {
                    let read = read.clone();
                    scope.spawn(move || {
                        lane.enter();
                        c.read_files(1, file_of, next, read);
                    });
                }
            }
        }
        // The readers hold the other ends: this ends when the last of them has.
        drop(read);
        let mut both = 0u64;
        for n in reads {
            both += n;
            progress((both / 2).min(total), total);
        }
    });
    c.outcome()?;
    progress(total, total);
    Ok(())
}

/// Reads the written folder back: every file at its size and every empty folder present, then
/// the SHA-256 of what `mode` samples, the source side read through `fresh` (a newly opened
/// source).
fn verify(
    written: &Path,
    listed: &[(String, u64)],
    empty_dirs: &[String],
    fresh: &mut dyn SourceTree,
    mode: VerifyMode,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<VerifySummary, String> {
    for (path, size) in listed {
        let got = std::fs::metadata(written.join(path))
            .map_err(|e| format!("{path} did not read back: {e}"))?
            .len();
        if got != *size {
            return Err(format!(
                "{path} is {got} bytes in the folder and {size} in the source"
            ));
        }
    }
    for d in empty_dirs {
        let d = d.trim_matches('/');
        if !written.join(d).is_dir() {
            return Err(format!("the empty folder {d} is missing"));
        }
    }
    let summary = sample::summary(listed, mode);
    let mut pieces: Vec<(usize, u64, u64)> = match mode {
        VerifyMode::Full => listed
            .iter()
            .enumerate()
            .filter(|(_, f)| f.1 > 0)
            .map(|(i, f)| (i, 0, f.1))
            .collect(),
        VerifyMode::Fast { seed, seam } => sample::plan(listed, seed, seam)
            .into_iter()
            .map(|s| {
                let (at, len) = s.range(listed[s.file_idx].1);
                (s.file_idx, at, len)
            })
            .collect(),
    };
    // In the source's own order (`listed` is it), front to back in each file: an archive read
    // in place then decodes once, not once per file read out of its order.
    pieces.sort_unstable_by_key(|&(i, at, _)| (i, at));
    compare(
        &pieces,
        listed,
        summary.checked_bytes,
        fresh,
        Back::Files(&|path| written.join(path)),
        cancel,
        progress,
    )
    .map_err(|stopped| {
        stopped.text(|k| {
            let (i, at, len) = pieces[k];
            let range = if len != listed[i].1 {
                format!(" (bytes {at}..{})", at + len)
            } else {
                String::new()
            };
            format!(
                "{} differs between the folder and the source{range}",
                listed[i].0
            )
        })
    })?;
    Ok(summary)
}

/// Writes `tree` as the folder `target`: checked, written into `<target>.partial/`, read back
/// against a source `reopen` opens afresh, then renamed. `stage(id, done, total)` reports
/// `write` and `verify`. The caller has claimed the `.partial` (`fpkg_api::Writing`); on any
/// failure it is removed here.
pub fn build(
    tree: &mut dyn SourceTree,
    reopen: &dyn Fn() -> Result<Box<dyn SourceTree>, String>,
    target: &Path,
    mode: VerifyMode,
    cancel: &AtomicBool,
    stage: &mut dyn FnMut(&str, u64, u64),
) -> Result<FolderBuilt, String> {
    build_to(tree, reopen, &FolderOut::Local(target), mode, cancel, stage)
}

/// [`build`], to a folder on this computer or on a saved server.
pub fn build_to(
    tree: &mut dyn SourceTree,
    reopen: &dyn Fn() -> Result<Box<dyn SourceTree>, String>,
    out: &FolderOut,
    mode: VerifyMode,
    cancel: &AtomicBool,
    stage: &mut dyn FnMut(&str, u64, u64),
) -> Result<FolderBuilt, String> {
    // A libSceAmpr game gets a fresh ampr_emu.index, as an image and a package do (#449): a stale
    // one crashes the game. The read-back makes the same index from the source opened again.
    let mtime = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    // A PS4 game's folder needs the param.json ShadowMount+ reads, as its image does. The
    // read-back adds the same file to the source opened again.
    let mut ps4 =
        ps5upload_fpkg::ps4_param::Ps4Params::wrap(&mut *tree).map_err(|e| e.to_string())?;
    let tree: &mut dyn SourceTree = match ps4.as_mut() {
        Some(p) => p,
        None => tree,
    };
    if let Some(mut indexed) = crate::image_build::AmprIndexed::wrap_at(&mut *tree, mtime)? {
        return build_tree(&mut indexed, reopen, Some(mtime), out, mode, cancel, stage);
    }
    build_tree(tree, reopen, None, out, mode, cancel, stage)
}

#[allow(clippy::too_many_arguments)]
fn build_tree(
    tree: &mut dyn SourceTree,
    reopen: &dyn Fn() -> Result<Box<dyn SourceTree>, String>,
    index_mtime: Option<i64>,
    out: &FolderOut,
    mode: VerifyMode,
    cancel: &AtomicBool,
    stage: &mut dyn FnMut(&str, u64, u64),
) -> Result<FolderBuilt, String> {
    write_checked_to(
        tree,
        out,
        cancel,
        stage,
        &mut |written, listed, empty_dirs, stage| {
            let mut fresh = reopen()?;
            let mut ps4 = ps5upload_fpkg::ps4_param::Ps4Params::wrap(&mut *fresh)
                .map_err(|e| e.to_string())?;
            let plain: &mut dyn SourceTree = match ps4.as_mut() {
                Some(p) => p,
                None => &mut *fresh,
            };
            let mut indexed = match index_mtime {
                Some(m) => crate::image_build::AmprIndexed::wrap_at(&mut *plain, m)?,
                None => None,
            };
            let source: &mut dyn SourceTree = match indexed.as_mut() {
                Some(i) => i,
                None => plain,
            };
            match written {
                Written::Dir(partial) => {
                    let summary = verify(
                        partial,
                        listed,
                        empty_dirs,
                        source,
                        mode,
                        cancel,
                        &mut |d, t| stage("verify", d, t),
                    )?;
                    Ok(describe(&summary))
                }
                Written::Tree(mut got) => {
                    same_empty_dirs(&*got, empty_dirs)?;
                    verify_trees(&mut *got, source, mode, cancel, &mut |d, t| {
                        stage("verify", d, t)
                    })
                }
            }
        },
    )
}

/// The empty folders read back are the ones written.
fn same_empty_dirs(got: &dyn SourceTree, want: &[String]) -> Result<(), String> {
    let norm = |v: &[String]| {
        let mut v: Vec<String> = v.iter().map(|d| d.trim_matches('/').to_string()).collect();
        v.sort();
        v
    };
    let (got, want) = (norm(got.empty_dirs()), norm(want));
    match want.iter().find(|d| got.binary_search(d).is_err()) {
        Some(d) => Err(format!("the empty folder {d} is missing")),
        None => Ok(()),
    }
}

/// How a read-back went, for the job's detail.
fn describe(summary: &VerifySummary) -> String {
    match summary.mode {
        VerifyMode::Full => "SHA-256 checked in full".to_string(),
        VerifyMode::Fast { .. } => summary.describe(),
    }
}

/// The folder a build wrote, as its check gets it: the `.partial` folder on this computer, or
/// the folder on a server read back as a tree.
pub enum Written<'a> {
    Dir(&'a Path),
    Tree(Box<dyn SourceTree>),
}

/// The read-back of a folder [`write_checked_to`] wrote: given the folder written, the files
/// written (path, size), the empty folders and the stage reporter, the check's description or
/// why it failed.
pub type Check<'a> = dyn FnMut(
        Written<'_>,
        &[(String, u64)],
        &[String],
        &mut dyn FnMut(&str, u64, u64),
    ) -> Result<String, String>
    + 'a;

/// Writes `tree` as a folder: its paths checked, written into `<target>.partial/` on this
/// computer (or, elsewhere, as its [`RemoteFolder`] writes it), `check`ed there,
/// then renamed. `stage` reports `write` (and whatever `check` reports). The caller has claimed
/// the `.partial`; on any failure it is removed here.
pub fn write_checked_to(
    tree: &mut dyn SourceTree,
    out: &FolderOut,
    cancel: &AtomicBool,
    stage: &mut dyn FnMut(&str, u64, u64),
    check: &mut Check,
) -> Result<FolderBuilt, String> {
    match out {
        FolderOut::Local(target) => write_checked_here(tree, target, cancel, stage, check),
        FolderOut::Server(to) => to.write_folder(tree, cancel, stage, check),
    }
}

/// Where a folder build writes.
pub enum FolderOut<'a> {
    /// A folder on this computer, written as `<target>.partial/` and renamed.
    Local(&'a Path),
    /// A folder somewhere else: the engine's saved servers (`server_out`).
    Server(&'a dyn RemoteFolder),
}

/// A folder written somewhere other than this computer's own drives. The engine implements it
/// for a folder on a saved server; this crate has no network.
pub trait RemoteFolder {
    /// Writes `tree` there as [`write_checked_to`] says, `check`ing it before it gets its name.
    fn write_folder(
        &self,
        tree: &mut dyn SourceTree,
        cancel: &AtomicBool,
        stage: &mut dyn FnMut(&str, u64, u64),
        check: &mut Check,
    ) -> Result<FolderBuilt, String>;
    /// Where it goes, for logs.
    fn describe(&self) -> String;
}

impl FolderOut<'_> {
    /// For logs.
    pub fn describe(&self) -> String {
        match self {
            Self::Local(p) => p.display().to_string(),
            Self::Server(to) => to.describe(),
        }
    }
}

/// [`check_paths_for`] for the server folder builds.
pub fn check_server_paths(tree: &dyn SourceTree, windows: bool) -> Result<(), String> {
    // A share folds case; other servers may: two names one case apart are refused everywhere.
    check_paths_for(tree, true, windows)
}

fn write_checked_here(
    tree: &mut dyn SourceTree,
    target: &Path,
    cancel: &AtomicBool,
    stage: &mut dyn FnMut(&str, u64, u64),
    check: &mut Check,
) -> Result<FolderBuilt, String> {
    if tree.files().is_empty() {
        return Err(format!("{} has no files in it", tree.describe()));
    }
    if target.exists() {
        return Err(format!("{} already exists", target.display()));
    }
    // Checked before the partial folder exists; the case check needs the drive, below.
    check_paths(tree, false)?;
    let partial = partial_of(target);
    // A folder there that no build of ours left is someone's: refused, never written into.
    if let Some(why) = crate::writing::partial_in_the_way(&partial) {
        return Err(why);
    }
    // Not `create_dir_all`: a folder here now is another build's, never written into.
    std::fs::create_dir(&partial).map_err(|e| format!("{}: {e}", partial.display()))?;
    // Set when the checked folder could not be given its name: it is then left where it is.
    let mut kept = false;
    let result = (|| -> Result<FolderBuilt, String> {
        std::fs::write(partial.join(MARKER), b"").map_err(|e| e.to_string())?;
        if drive_folds_case(&partial) {
            check_paths(tree, true)?;
        }
        let listed: Vec<(String, u64)> = tree
            .files()
            .iter()
            .map(|f| (f.path.clone(), f.size))
            .collect();
        let empty_dirs: Vec<String> = tree.empty_dirs().to_vec();
        let total: u64 = listed.iter().map(|f| f.1).sum();

        let mut written = 0u64;
        stage("write", 0, total);
        for d in &empty_dirs {
            std::fs::create_dir_all(partial.join(d.trim_matches('/')))
                .map_err(|e| format!("{d}: {e}"))?;
        }
        for (path, size) in &listed {
            let dest = partial.join(path);
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{path}: {e}"))?;
            }
            copy_file(tree, path, *size, &dest, cancel, &mut |n| {
                written += n;
                stage("write", written, total);
            })?;
        }
        if ps5upload_fpkg::workshop::checkpoint(cancel) {
            return Err("cancelled".into());
        }

        // The read-back opens the source again: an archive's decoder (a `.7z`'s dictionary) and
        // the files it kept go first, so only one is ever held.
        tree.release();
        let checked = check(Written::Dir(&partial), &listed, &empty_dirs, stage)?;
        name_folder(&partial, target, &mut kept)?;
        Ok(FolderBuilt {
            files: listed.len() as u64,
            bytes: total,
            detail: format!(
                "{} files, {} empty folders, {total} bytes, {checked}",
                listed.len(),
                empty_dirs.len(),
            ),
        })
    })();
    if kept {
        return result;
    }
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&partial);
    }
    match result {
        Err(_) if cancel.load(Ordering::Relaxed) => Err("cancelled".into()),
        r => r,
    }
}

/// Gives a written and checked `.partial` folder its name, then takes [`MARKER`] out of it.
/// The marker stays until the folder has its name: a crash before that leaves a `.partial` the
/// sweep knows as ours (an unmarked one it never removes). A finished folder never keeps it: if
/// it can't be removed, the folder goes back to its `.partial` name (which the caller removes)
/// and this fails. A rename that fails sets `kept`: the checked folder stays at its `.partial`
/// name for the user to rename, since writing it again may take hours.
fn name_folder(partial: &Path, target: &Path, kept: &mut bool) -> Result<(), String> {
    if target.exists() {
        return Err(format!(
            "{} appeared while it was written",
            target.display()
        ));
    }
    crate::safe_write::name_finished(partial, target, kept)?;
    if let Err(e) = std::fs::remove_file(target.join(MARKER)) {
        let back = crate::safe_write::rename_new(target, partial);
        return Err(format!(
            "{}: the build's marker could not be removed ({e}){}",
            target.display(),
            match back {
                Ok(()) => String::new(),
                Err(b) => format!(", nor the folder renamed back ({b})"),
            }
        ));
    }
    crate::safe_write::sync_dir(target);
    Ok(())
}

/// Compares two trees: `got` must hold exactly `want`'s files at their sizes (a file named
/// [`MARKER`] in `got` aside), and the SHA-256 of what `mode` samples (or of every byte) must
/// match. `progress(done, total)` as [`verify`] reports it. The description of the check.
pub fn verify_trees(
    got: &mut dyn SourceTree,
    want: &mut dyn SourceTree,
    mode: VerifyMode,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<String, String> {
    check_trees(got, want, mode, cancel, progress).map_err(String::from)
}

/// [`verify_trees`], saying how a check that did not pass ended: a mismatch, or a check that
/// could not be made because a side could not be read.
pub fn check_trees(
    got: &mut dyn SourceTree,
    want: &mut dyn SourceTree,
    mode: VerifyMode,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<String, VerifyFailure> {
    let mut listed: Vec<(String, u64)> = want
        .files()
        .iter()
        .map(|f| (f.path.clone(), f.size))
        .collect();
    listed.sort();
    let mut have: Vec<(String, u64)> = got
        .files()
        .iter()
        .filter(|f| f.path != MARKER)
        .map(|f| (f.path.clone(), f.size))
        .collect();
    have.sort();
    if have != listed {
        // Both sorted: a binary search each, not a scan of one list per entry of the other
        // (hundreds of thousands of files).
        let missing = listed.iter().find(|f| have.binary_search(f).is_err());
        let extra = have.iter().find(|f| listed.binary_search(f).is_err());
        return Err(VerifyFailure::Mismatch(match (missing, extra) {
            (Some((p, s)), _) => format!("{p} ({s} bytes) did not read back"),
            (None, Some((p, s))) => format!("{p} ({s} bytes) read back but is not in the source"),
            (None, None) => "the files read back differ from the source".to_string(),
        }));
    }
    let summary = sample::summary(&listed, mode);
    let pieces: Vec<(usize, u64, u64)> = match mode {
        VerifyMode::Full => listed
            .iter()
            .enumerate()
            .filter(|(_, f)| f.1 > 0)
            .map(|(i, f)| (i, 0, f.1))
            .collect(),
        VerifyMode::Fast { seed, seam } => sample::plan(&listed, seed, seam)
            .into_iter()
            .map(|s| {
                let (at, len) = s.range(listed[s.file_idx].1);
                (s.file_idx, at, len)
            })
            .collect(),
    };
    // In the source's own order, front to back in each file: an archive read in place then
    // decodes once, not once per file read out of its order.
    let mut pieces: Vec<(usize, usize, u64, u64)> = {
        let order: std::collections::HashMap<&str, usize> = (want.files().iter().enumerate())
            .map(|(n, f)| (f.path.as_str(), n))
            .collect();
        pieces
            .into_iter()
            .map(|(i, at, len)| {
                let n = order.get(listed[i].0.as_str()).copied().unwrap_or(i);
                (n, i, at, len)
            })
            .collect()
    };
    pieces.sort_unstable_by_key(|&(n, _, at, _)| (n, at));
    let pieces: Vec<(usize, u64, u64)> = (pieces.into_iter())
        .map(|(_, i, at, len)| (i, at, len))
        .collect();
    compare(
        &pieces,
        &listed,
        summary.checked_bytes,
        want,
        Back::Tree(got),
        cancel,
        progress,
    )
    .map_err(|stopped| {
        stopped.failure(|k| {
            let (i, at, len) = pieces[k];
            format!(
                "{} (bytes {at}..{}) reads back differently from the source",
                listed[i].0,
                at + len
            )
        })
    })?;
    Ok(describe(&summary))
}

/// Saves the one file `path` (`size` bytes) of `tree` as the file `target` (#479, the image
/// browser's Save): written as `<target>.partial`, its SHA-256 compared in full with the same
/// file read from a source `reopen` opens afresh, then renamed. `stage` reports `write` and
/// `verify`. The caller has claimed the `.partial`; on any failure it is removed here.
pub fn extract_file(
    tree: &mut dyn SourceTree,
    path: &str,
    size: u64,
    reopen: &dyn Fn() -> Result<Box<dyn SourceTree>, String>,
    target: &Path,
    cancel: &AtomicBool,
    stage: &mut dyn FnMut(&str, u64, u64),
) -> Result<FolderBuilt, String> {
    if target.exists() {
        return Err(format!("{} already exists", target.display()));
    }
    let partial = partial_of(target);
    // Set when the checked file could not be given its name: it is then left where it is.
    let mut kept = false;
    let result = (|| -> Result<FolderBuilt, String> {
        let mut written = 0u64;
        stage("write", 0, size);
        copy_file(tree, path, size, &partial, cancel, &mut |n| {
            written += n;
            stage("write", written, size);
        })?;
        if ps5upload_fpkg::workshop::checkpoint(cancel) {
            return Err("cancelled".into());
        }
        let got_len = std::fs::metadata(&partial)
            .map_err(|e| format!("{path} did not read back: {e}"))?
            .len();
        if got_len != size {
            return Err(format!(
                "{path} is {got_len} bytes on this computer and {size} in the image"
            ));
        }
        stage("verify", 0, size);
        tree.release();
        let mut fresh = reopen()?;
        // An empty file has nothing to hash.
        let pieces: Vec<(usize, u64, u64)> =
            (size > 0).then_some((0, 0, size)).into_iter().collect();
        compare(
            &pieces,
            &[(path.to_string(), size)],
            size,
            &mut *fresh,
            Back::Files(&|_| partial.clone()),
            cancel,
            &mut |d, t| stage("verify", d, t),
        )
        .map_err(|stopped| {
            stopped.text(|_| format!("{path} differs between the copy and the image"))
        })?;
        if target.exists() {
            return Err(format!(
                "{} appeared while it was written",
                target.display()
            ));
        }
        crate::safe_write::name_finished(&partial, target, &mut kept)?;
        Ok(FolderBuilt {
            files: 1,
            bytes: size,
            detail: format!("1 file, {size} bytes, SHA-256 checked in full"),
        })
    })();
    if kept {
        return result;
    }
    if result.is_err() {
        let _ = crate::safe_write::discard(&partial);
    }
    match result {
        Err(_) if cancel.load(Ordering::Relaxed) => Err("cancelled".into()),
        r => r,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A large file is synced before it counts as written, and a sync that fails (a write the
    /// system reports late: a full or failing drive) fails it; it used to pass unseen. A small
    /// file is left to the system.
    #[test]
    fn a_large_file_is_synced_and_a_failed_sync_fails_it() {
        struct Drive {
            syncs: u32,
            full: bool,
        }
        impl crate::safe_write::Durable for Drive {
            fn sync_data(&mut self) -> std::io::Result<()> {
                self.syncs += 1;
                if self.full {
                    return Err(std::io::Error::other("no space left on the drive (test)"));
                }
                Ok(())
            }
        }
        let mut ok = Drive {
            syncs: 0,
            full: false,
        };
        settle_file(&mut ok, SYNC_FROM - 1).unwrap();
        assert_eq!(ok.syncs, 0);
        settle_file(&mut ok, SYNC_FROM).unwrap();
        assert_eq!(ok.syncs, 1);
        let mut full = Drive {
            syncs: 0,
            full: true,
        };
        let e = settle_file(&mut full, 8 << 20).unwrap_err();
        assert!(e.to_string().contains("no space left"), "{e}");
        settle_file(&mut full, 10).unwrap();
    }
    use crate::image_build::{self, ImageFormat};
    use ps5upload_fpkg::source::{FolderSource, SourceFile};
    use std::sync::Arc;

    #[test]
    fn keep_both_numbers_a_taken_name() {
        assert_eq!(keep_both_stem("Game", |_| false).as_deref(), Some("Game"));
        let used = ["Game", "Game (2)"];
        assert_eq!(
            keep_both_stem("Game", |s| used.contains(&s)).as_deref(),
            Some("Game (3)")
        );
        assert_eq!(keep_both_stem("Game", |_| true), None);
    }

    #[test]
    fn a_partial_counts_as_in_use() {
        let dir = scratch("inuse");
        let target = dir.join("Game");
        assert!(!name_in_use(&target));
        std::fs::create_dir(partial_of(&target)).unwrap();
        assert!(name_in_use(&target));
        std::fs::write(dir.join("Other.pkg"), b"x").unwrap();
        assert!(name_in_use(&dir.join("Other.pkg")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn game(root: &Path) -> PathBuf {
        let game = root.join("PPSA99999-app");
        std::fs::create_dir_all(game.join("sce_sys")).unwrap();
        std::fs::create_dir_all(game.join("data/sub")).unwrap();
        std::fs::create_dir_all(game.join("empty/deeper")).unwrap();
        let big: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(game.join("eboot.bin"), &big).unwrap();
        std::fs::write(
            game.join("sce_sys/param.json"),
            b"{\"titleId\":\"PPSA99999\"}",
        )
        .unwrap();
        std::fs::write(game.join("data/sub/a.bin"), b"").unwrap();
        std::fs::write(game.join("data/zeros.bin"), vec![0u8; 200_000]).unwrap();
        game
    }

    fn scratch(tag: &str) -> PathBuf {
        let root =
            crate::test_tmp::temp_path(format!("ps5upload-fold-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    /// Every file and empty folder under `dir`, with contents.
    fn snapshot(dir: &Path) -> (Vec<(String, Vec<u8>)>, Vec<String>) {
        let (files, empty) = ps5upload_fpkg::source::scan_tree(dir).unwrap();
        let mut out: Vec<(String, Vec<u8>)> = files
            .iter()
            .map(|f| (f.path.clone(), std::fs::read(dir.join(&f.path)).unwrap()))
            .collect();
        out.sort();
        let mut empty: Vec<String> = empty
            .iter()
            .map(|d| d.trim_matches('/').to_string())
            .collect();
        empty.sort();
        (out, empty)
    }

    fn unpack(image: &Path, target: &Path, mode: VerifyMode) -> Result<FolderBuilt, String> {
        let mut tree = ps5upload_fpkg::source::open(image).map_err(|e| e.to_string())?;
        let path = image.to_path_buf();
        let reopen = move || ps5upload_fpkg::source::open(&path).map_err(|e| e.to_string());
        let cancel = AtomicBool::new(false);
        let mut stages: Vec<String> = Vec::new();
        let r = build(
            &mut *tree,
            &reopen,
            target,
            mode,
            &cancel,
            &mut |s, _, _| {
                if stages.last().map(String::as_str) != Some(s) {
                    stages.push(s.to_string());
                }
            },
        );
        if r.is_ok() {
            assert_eq!(stages, ["write", "verify"]);
        }
        r
    }

    /// `game` as a solid `.7z` at `path` (one LZMA2 block), inside a folder of its own name.
    fn solid_7z_of(game: &Path, path: &Path) {
        use sevenz_rust2::{ArchiveEntry, ArchiveWriter, SourceReader};
        let name = game.file_name().unwrap().to_string_lossy().into_owned();
        let (files, _) = ps5upload_fpkg::source::scan_tree(game).unwrap();
        let mut w = ArchiveWriter::create(path).unwrap();
        let entries: Vec<ArchiveEntry> = (files.iter())
            .map(|f| ArchiveEntry::new_file(&format!("{name}/{}", f.path)))
            .collect();
        let readers: Vec<SourceReader<std::io::Cursor<Vec<u8>>>> = (files.iter())
            .map(|f| {
                SourceReader::new(std::io::Cursor::new(
                    std::fs::read(game.join(&f.path)).unwrap(),
                ))
            })
            .collect();
        w.push_archive_entries(entries, readers).unwrap();
        w.finish().unwrap();
    }

    /// An archive tree whose release is seen: whether it came, and whether the archive's walk
    /// (and its decoder) was still held after it.
    struct Watched {
        inner: crate::archive_tree::ArchiveTree,
        released: Arc<AtomicBool>,
        still_reading: Arc<AtomicBool>,
    }

    impl SourceTree for Watched {
        fn files(&self) -> &[SourceFile] {
            self.inner.files()
        }
        fn read(&mut self, path: &str) -> ps5upload_fpkg::Result<Vec<u8>> {
            self.inner.read(path)
        }
        fn read_range(
            &mut self,
            path: &str,
            offset: u64,
            len: usize,
        ) -> ps5upload_fpkg::Result<Vec<u8>> {
            self.inner.read_range(path, offset, len)
        }
        fn empty_dirs(&self) -> &[String] {
            self.inner.empty_dirs()
        }
        fn describe(&self) -> String {
            self.inner.describe()
        }
        fn release(&mut self) {
            self.inner.release();
            self.released.store(true, Ordering::SeqCst);
            self.still_reading
                .store(self.inner.reading(), Ordering::SeqCst);
        }
    }

    /// A folder from a solid `.7z`: the first tree's walk and decoder are let go before the
    /// read-back opens the archive again, so one decoder is held at a time; the folder verifies.
    #[test]
    fn the_read_back_of_an_archive_holds_one_decoder() {
        let root = scratch("one-decoder");
        let game = game(&root);
        let archive = root.join("g.7z");
        solid_7z_of(&game, &archive);
        let open = |path: &Path| {
            crate::archive_tree::open(path, None, Arc::new(|| false), None)
                .map_err(|e| e.to_string())
        };
        let first = open(&archive).unwrap();
        // Opening reads the param file: a walk is held from here on.
        assert!(first.reading());
        let released = Arc::new(AtomicBool::new(false));
        let still_reading = Arc::new(AtomicBool::new(true));
        let mut tree = Watched {
            inner: first,
            released: Arc::clone(&released),
            still_reading: Arc::clone(&still_reading),
        };
        let seen = Arc::clone(&released);
        let path = archive.clone();
        let reopen = move || {
            assert!(
                seen.load(Ordering::SeqCst),
                "reopened before the first tree let go"
            );
            open(&path).map(|t| Box::new(t) as Box<dyn SourceTree>)
        };
        let cancel = AtomicBool::new(false);
        build(
            &mut tree,
            &reopen,
            &root.join("out"),
            VerifyMode::Full,
            &cancel,
            &mut |_, _, _| {},
        )
        .unwrap();
        assert!(released.load(Ordering::SeqCst));
        assert!(!still_reading.load(Ordering::SeqCst));
        assert_eq!(snapshot(&root.join("out")).0, snapshot(&game).0);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A PS4 fixture package of ps5upload-fpkg (tests/fixtures/ps4), written to `dir`.
    fn ps4_fixture(dir: &Path, name: &str) -> std::path::PathBuf {
        let gz: &[u8] = match name {
            "synthetic" => {
                include_bytes!("../../ps5upload-fpkg/tests/fixtures/ps4/synthetic.pkg.gz")
            }
            "update" => include_bytes!("../../ps5upload-fpkg/tests/fixtures/ps4/update.pkg.gz"),
            "addon" => include_bytes!("../../ps5upload-fpkg/tests/fixtures/ps4/addon.pkg.gz"),
            _ => panic!("no fixture {name}"),
        };
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(gz), &mut bytes).unwrap();
        let path = dir.join(format!("{name}.pkg"));
        std::fs::write(&path, bytes).unwrap();
        path
    }

    /// A PS4 game with its update merged in becomes one folder at the update's version, with
    /// the param.json ShadowMount+ reads, and reads back against the merge opened again; an
    /// add-on becomes a folder of its files alone.
    #[test]
    fn a_ps4_update_merges_into_its_game_folder_and_an_addon_unpacks() {
        let root = scratch("ps4merge");
        let (game, update, addon) = (
            ps4_fixture(&root, "synthetic"),
            ps4_fixture(&root, "update"),
            ps4_fixture(&root, "addon"),
        );
        let target = root.join("merged");
        let (mut tree, _, _) =
            ps5upload_fpkg::module_case::open_with_update(&game, Some(&update)).unwrap();
        let (g, u) = (game.clone(), update.clone());
        let reopen = move || {
            ps5upload_fpkg::module_case::open_with_update(&g, Some(&u))
                .map(|(t, _, _)| t)
                .map_err(|e| e.to_string())
        };
        let cancel = AtomicBool::new(false);
        build(
            &mut *tree,
            &reopen,
            &target,
            VerifyMode::Full,
            &cancel,
            &mut |_, _, _| {},
        )
        .unwrap();
        assert_eq!(
            std::fs::read(target.join("eboot.bin")).unwrap(),
            b"\x7fELF patched eboot 01.05"
        );
        assert_eq!(
            std::fs::read(target.join("data/added.bin")).unwrap(),
            b"added by the update"
        );
        assert!(
            target.join("data/empty.bin").is_file(),
            "the game's own file"
        );
        let sfo = std::fs::read(target.join("sce_sys/param.sfo")).unwrap();
        let params = ps5upload_pkg::sfo_params(&sfo).unwrap();
        let text = |k: &str| ps5upload_fpkg::ps4_pkg::sfo_text(&params, k).unwrap();
        assert_eq!(
            (text("CATEGORY"), text("APP_VER")),
            ("gd".into(), "01.05".into())
        );
        let json = std::fs::read_to_string(target.join("sce_sys/param.json")).unwrap();
        assert!(json.contains("CUSA99990"), "{json}");

        let target = root.join("addon");
        let mut tree = ps5upload_fpkg::source::open(&addon).unwrap();
        let a = addon.clone();
        let reopen = move || ps5upload_fpkg::source::open(&a).map_err(|e| e.to_string());
        build(
            &mut *tree,
            &reopen,
            &target,
            VerifyMode::Full,
            &cancel,
            &mut |_, _, _| {},
        )
        .unwrap();
        let (files, _) = snapshot(&target);
        let names: Vec<&str> = files.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(
            names,
            ["dlc/map.bin", "dlc/readme.txt"],
            "no sce_sys, no param.json"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A libSceAmpr game's stale index doesn't reach the folder, and the read-back sees the same
    /// fresh one; an LZ4-packed game's index is kept, since it also lists what is in the packs.
    #[test]
    fn a_stale_ampr_index_is_replaced_unless_the_game_is_packed() {
        let root = scratch("ampr");
        let src = root.join("PPSA77778");
        std::fs::create_dir_all(src.join("sce_sys")).unwrap();
        let mut eboot = vec![7u8; 5000];
        eboot[1000..1014].copy_from_slice(b"libSceAmpr.prx");
        std::fs::write(src.join("eboot.bin"), &eboot).unwrap();
        std::fs::write(src.join("sce_sys/param.json"), b"{}").unwrap();
        std::fs::write(src.join("ampr_emu.index"), b"stale").unwrap();
        let run = |name: &str| {
            let target = root.join(name);
            let mut tree = FolderSource::open(&src).unwrap();
            let again = src.clone();
            let reopen = move || -> Result<Box<dyn SourceTree>, String> {
                Ok(Box::new(
                    FolderSource::open(&again).map_err(|e| e.to_string())?,
                ))
            };
            build(
                &mut tree,
                &reopen,
                &target,
                VerifyMode::Full,
                &AtomicBool::new(false),
                &mut |_, _, _| {},
            )
            .unwrap();
            std::fs::read(target.join("ampr_emu.index")).unwrap()
        };
        let fresh = ps5upload_fpkg::ampr_index::parse(&run("fresh")).expect("a real index");
        assert!(fresh
            .iter()
            .any(|e| e.path == "eboot.bin" && e.size == 5000));
        std::fs::write(src.join("ampr_assets.index"), b"AMPRPAK4 and the rest").unwrap();
        assert_eq!(run("packed"), b"stale");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// An unsigned eboot in a game unpacked to a folder comes out fake-signed, and the folder
    /// verifies: the verify stage reopens the source and must see the same bytes the write did.
    #[test]
    fn an_unsigned_eboot_is_fake_signed_and_the_folder_verifies() {
        let root = scratch("unsigned");
        let src = root.join("PPSA77776");
        std::fs::create_dir_all(src.join("sce_sys")).unwrap();
        let mut elf: Vec<u8> = (0..0x3000u32).map(|i| (i * 7 + 3) as u8).collect();
        elf[..0x78].fill(0);
        elf[..8].copy_from_slice(&[0x7F, b'E', b'L', b'F', 2, 1, 1, 9]);
        elf[0x10..0x12].copy_from_slice(&0xFE10u16.to_le_bytes());
        elf[0x12..0x14].copy_from_slice(&0x3Eu16.to_le_bytes());
        elf[0x14..0x18].copy_from_slice(&1u32.to_le_bytes());
        elf[0x20..0x28].copy_from_slice(&0x40u64.to_le_bytes());
        elf[0x34..0x36].copy_from_slice(&0x40u16.to_le_bytes());
        elf[0x36..0x38].copy_from_slice(&0x38u16.to_le_bytes());
        elf[0x38..0x3A].copy_from_slice(&1u16.to_le_bytes());
        elf[0x40..0x44].copy_from_slice(&1u32.to_le_bytes());
        elf[0x48..0x50].copy_from_slice(&0x1000u64.to_le_bytes());
        elf[0x60..0x68].copy_from_slice(&0x2000u64.to_le_bytes());
        std::fs::write(src.join("eboot.bin"), &elf).unwrap();
        std::fs::write(src.join("sce_sys/param.json"), b"{}").unwrap();

        let (mut tree, _, signing) = ps5upload_fpkg::module_case::open(&src).unwrap();
        assert_eq!(signing.signed, ["eboot.bin"]);
        let path = src.clone();
        let reopen = move || {
            ps5upload_fpkg::module_case::open(&path)
                .map(|(t, _, _)| t)
                .map_err(|e| e.to_string())
        };
        let target = root.join("out");
        build(
            &mut *tree,
            &reopen,
            &target,
            VerifyMode::Full,
            &AtomicBool::new(false),
            &mut |_, _, _| {},
        )
        .unwrap();
        let out = std::fs::read(target.join("eboot.bin")).unwrap();
        assert_eq!(out[..4], [0x4F, 0x15, 0x3D, 0x1D]);
        assert!(out.windows(0x2000).any(|w| w == &elf[0x1000..0x3000]));
        assert_eq!(std::fs::read(src.join("eboot.bin")).unwrap(), elf);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// An image whose module the eboot loads in another letter case unpacks with the eboot's
    /// spelling, and verifies: the verify stage reopens the source, and must see the same names
    /// the write did (it failed with "not in this exFAT volume" when it did not).
    #[test]
    fn a_module_takes_the_eboot_spelling_and_the_folder_verifies() {
        let root = scratch("case");
        let src = root.join("PPSA77777");
        std::fs::create_dir_all(src.join("Media/Modules")).unwrap();
        std::fs::create_dir_all(src.join("sce_sys")).unwrap();
        let mut eboot = vec![7u8; 5000];
        eboot.extend_from_slice(b"\0%s/Modules/Il2CppUserAssemblies.prx\0");
        std::fs::write(src.join("eboot.bin"), &eboot).unwrap();
        std::fs::write(src.join("sce_sys/param.json"), b"{}").unwrap();
        let module: Vec<u8> = (0..70_000u32).map(|i| (i % 13) as u8).collect();
        std::fs::write(src.join("Media/Modules/Il2cppUserAssemblies.prx"), &module).unwrap();
        let image = root.join("PPSA77777.exfat");
        let mut tree = FolderSource::open(&src).unwrap();
        image_build::build(
            ImageFormat::Exfat,
            None,
            &mut tree,
            &image,
            VerifyMode::Full,
            8 << 20,
            &AtomicBool::new(false),
            &mut |_, _, _| {},
        )
        .unwrap();
        let target = root.join("out");
        let (mut tree, renamed, _) = ps5upload_fpkg::module_case::open(&image).unwrap();
        assert_eq!(renamed.len(), 1);
        let path = image.clone();
        let reopen = move || {
            ps5upload_fpkg::module_case::open(&path)
                .map(|(t, _, _)| t)
                .map_err(|e| e.to_string())
        };
        build(
            &mut *tree,
            &reopen,
            &target,
            VerifyMode::Full,
            &AtomicBool::new(false),
            &mut |_, _, _| {},
        )
        .unwrap();
        let names: Vec<String> = std::fs::read_dir(target.join("Media/Modules"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["Il2CppUserAssemblies.prx"]);
        assert_eq!(
            std::fs::read(target.join("Media/Modules/Il2CppUserAssemblies.prx")).unwrap(),
            module
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Each image Convert writes (exFAT, UFS2, PFS, and a compressed `.ffpfsc`) unpacks into a
    /// folder equal to the one it was built from, empty folders included.
    #[test]
    fn every_image_unpacks_to_the_folder_it_came_from() {
        let root = scratch("rt");
        let src = game(&root);
        let want = snapshot(&src);
        let cases = [
            (ImageFormat::Exfat, false),
            (ImageFormat::Ffpkg, false),
            (ImageFormat::Ffpfs, false),
            (ImageFormat::Exfat, true),
        ];
        for (n, (format, compress)) in cases.into_iter().enumerate() {
            let (name, inner) = image_build::output_names(&src, format, compress);
            let image = root.join(&name);
            let mut tree = FolderSource::open(&src).unwrap();
            image_build::build(
                format,
                inner.as_deref(),
                &mut tree,
                &image,
                VerifyMode::Full,
                8 << 20,
                &AtomicBool::new(false),
                &mut |_, _, _| {},
            )
            .unwrap();
            for mode in [
                VerifyMode::Full,
                VerifyMode::Fast {
                    seed: 7,
                    seam: false,
                },
            ] {
                let target = root.join(format!("out-{n}-{}", matches!(mode, VerifyMode::Full)));
                let built = unpack(&image, &target, mode).unwrap_or_else(|e| panic!("{name}: {e}"));
                assert_eq!(built.files, 4, "{name}");
                assert_eq!(snapshot(&target), want, "{name}");
                assert!(!partial_of(&target).exists());
                assert!(!target.join(MARKER).exists());
            }
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A checked folder whose rename fails (on Windows: a scanner still holds a file in it) is
    /// reported as kept, so the caller leaves hours of work where it is.
    #[test]
    fn a_checked_folder_that_cannot_be_named_is_kept() {
        let root = scratch("keptfolder");
        let partial = partial_of(&root.join("g"));
        std::fs::create_dir_all(&partial).unwrap();
        std::fs::write(partial.join(MARKER), b"").unwrap();
        std::fs::write(partial.join("a.bin"), b"a").unwrap();
        // A name in a folder that is not there: the rename fails.
        let target = root.join("gone").join("g");
        let mut kept = false;
        let err = name_folder(&partial, &target, &mut kept).unwrap_err();
        assert!(kept);
        assert!(err.contains("kept as"), "{err}");
        assert!(ps5upload_fpkg::finish::is_kept(&partial));
        assert_eq!(std::fs::read(partial.join("a.bin")).unwrap(), b"a");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The marker comes out only once the folder has its name: a name that is taken leaves the
    /// `.partial` marked (the sweep's sign it is ours), a free one leaves no marker behind.
    #[test]
    fn the_marker_stays_until_the_folder_has_its_name() {
        let root = scratch("namefolder");
        let (target, partial) = (root.join("g"), partial_of(&root.join("g")));
        std::fs::create_dir_all(&partial).unwrap();
        std::fs::write(partial.join(MARKER), b"").unwrap();
        std::fs::write(partial.join("a.bin"), b"a").unwrap();
        std::fs::create_dir(&target).unwrap();
        assert!(name_folder(&partial, &target, &mut false).is_err());
        assert!(is_our_partial_dir(&partial));
        std::fs::remove_dir(&target).unwrap();
        name_folder(&partial, &target, &mut false).unwrap();
        assert!(!partial.exists());
        assert!(!target.join(MARKER).exists());
        assert_eq!(std::fs::read(target.join("a.bin")).unwrap(), b"a");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_existing_folder_is_refused_and_left_alone() {
        let root = scratch("ex");
        let src = game(&root);
        let target = root.join("taken");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("mine.txt"), b"keep").unwrap();
        let err = unpack(&src, &target, VerifyMode::Full).unwrap_err();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(std::fs::read(target.join("mine.txt")).unwrap(), b"keep");
        assert!(!partial_of(&target).exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_cancel_leaves_no_partial_folder() {
        let root = scratch("cx");
        let src = game(&root);
        let target = root.join("out");
        let mut tree = FolderSource::open(&src).unwrap();
        let reopen = || -> Result<Box<dyn SourceTree>, String> { unreachable!() };
        let cancel = AtomicBool::new(false);
        let err = build(
            &mut tree,
            &reopen,
            &target,
            VerifyMode::Full,
            &cancel,
            &mut |_, done, _| {
                if done > 0 {
                    cancel.store(true, Ordering::Relaxed);
                }
            },
        )
        .unwrap_err();
        assert_eq!(err, "cancelled");
        assert!(!target.exists() && !partial_of(&target).exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A source tree with whatever paths a test wants, every file a few bytes long.
    /// One file of `size` bytes, each byte its offset's low bits.
    struct OneBigFile(Vec<SourceFile>, u64);

    fn big_file_bytes(size: u64) -> Vec<u8> {
        (0..size).map(|i| (i % 251) as u8).collect()
    }

    impl SourceTree for OneBigFile {
        fn files(&self) -> &[SourceFile] {
            &self.0
        }
        fn read(&mut self, _: &str) -> ps5upload_fpkg::Result<Vec<u8>> {
            Ok(big_file_bytes(self.1))
        }
        fn describe(&self) -> String {
            "one big file".into()
        }
    }

    /// #669: the read-back of a big file moves the bar as it reads, not only when the file
    /// ends, and always goes forward, up to exactly the total.
    #[test]
    fn the_read_back_moves_through_a_big_file() {
        let root = scratch("verify-moves");
        std::fs::create_dir_all(&root).unwrap();
        let size = CHUNK * 3 + 7;
        std::fs::write(root.join("big.bin"), big_file_bytes(size)).unwrap();
        let mut source = OneBigFile(
            vec![SourceFile {
                path: "big.bin".into(),
                size,
            }],
            size,
        );
        let mut seen: Vec<(u64, u64)> = Vec::new();
        verify(
            &root,
            &[("big.bin".to_string(), size)],
            &[],
            &mut source,
            VerifyMode::Full,
            &AtomicBool::new(false),
            &mut |d, t| seen.push((d, t)),
        )
        .unwrap();
        let _ = std::fs::remove_dir_all(&root);
        assert!(seen.iter().all(|&(_, t)| t == size));
        let dones: Vec<u64> = seen.iter().map(|&(d, _)| d).collect();
        assert!(dones.windows(2).all(|w| w[0] <= w[1]), "{dones:?}");
        assert_eq!(dones.first(), Some(&0));
        assert_eq!(dones.last(), Some(&size));
        // Four chunks from each side, then the final report for the piece.
        let between = dones.iter().filter(|&&d| d > 0 && d < size).count();
        assert!(between >= 6, "{dones:?}");
    }

    /// Forty files of 1000 bytes, each byte its file's number; reading one of `fails` fails,
    /// and after `cancel.1` reads the job is cancelled.
    struct Numbered {
        files: Vec<SourceFile>,
        fails: Vec<usize>,
        cancel: Option<(Arc<AtomicBool>, usize)>,
        reads: usize,
    }

    const NUMBERED: usize = 40;

    fn numbered_name(n: usize) -> String {
        format!("d/{n:03}.bin")
    }

    fn numbered(fails: &[usize]) -> Numbered {
        Numbered {
            files: (0..NUMBERED)
                .map(|n| SourceFile {
                    path: numbered_name(n),
                    size: 1000,
                })
                .collect(),
            fails: fails.to_vec(),
            cancel: None,
            reads: 0,
        }
    }

    impl SourceTree for Numbered {
        fn files(&self) -> &[SourceFile] {
            &self.files
        }
        fn read(&mut self, path: &str) -> ps5upload_fpkg::Result<Vec<u8>> {
            let n: usize = path[2..5].parse().unwrap();
            self.reads += 1;
            if let Some((cancel, after)) = &self.cancel {
                if self.reads > *after {
                    cancel.store(true, Ordering::SeqCst);
                }
            }
            if self.fails.contains(&n) {
                return Err(ps5upload_fpkg::Error::Format("unreadable".into()));
            }
            Ok(vec![n as u8; 1000])
        }
        fn describe(&self) -> String {
            "numbered".into()
        }
    }

    /// The folder [`Numbered`] is written as, the files in `damaged` with one byte changed.
    fn numbered_folder(tag: &str, damaged: &[usize]) -> (PathBuf, Vec<(String, u64)>) {
        let root = scratch(tag);
        std::fs::create_dir_all(root.join("d")).unwrap();
        for n in 0..NUMBERED {
            let mut bytes = vec![n as u8; 1000];
            if damaged.contains(&n) {
                bytes[999] ^= 1;
            }
            std::fs::write(root.join(numbered_name(n)), bytes).unwrap();
        }
        let listed = (0..NUMBERED).map(|n| (numbered_name(n), 1000)).collect();
        (root, listed)
    }

    fn verify_numbered(
        root: &Path,
        listed: &[(String, u64)],
        source: &mut Numbered,
        cancel: &AtomicBool,
    ) -> (Result<VerifySummary, String>, Vec<u64>) {
        let mut dones = Vec::new();
        let result = verify(
            root,
            listed,
            &[],
            source,
            VerifyMode::Full,
            cancel,
            &mut |d, t| {
                assert_eq!(t, NUMBERED as u64 * 1000);
                dones.push(d);
            },
        );
        (result, dones)
    }

    /// #991: both sides are read at once, by several readers, and the answer is still the one
    /// reading them in order gave: the first bad file of the list, every time, and the bar
    /// never goes back nor reaches the end of a read-back that failed.
    #[test]
    fn a_read_back_by_several_readers_names_the_first_bad_file() {
        let (root, listed) = numbered_folder("verify-first-bad", &[7, 8, 31]);
        for _ in 0..25 {
            // A file the source cannot give, after the first damaged one: not the answer.
            let (result, dones) = verify_numbered(
                &root,
                &listed,
                &mut numbered(&[20]),
                &AtomicBool::new(false),
            );
            assert_eq!(
                result.unwrap_err(),
                "d/007.bin differs between the folder and the source"
            );
            assert!(dones.windows(2).all(|w| w[0] <= w[1]), "{dones:?}");
            assert!(dones.last().is_some_and(|&d| d < NUMBERED as u64 * 1000));
            // Before it: the answer, and the source's failure before the folder's difference.
            for fails in [&[3][..], &[3, 7], &[7]] {
                let e = verify_numbered(
                    &root,
                    &listed,
                    &mut numbered(fails),
                    &AtomicBool::new(false),
                )
                .0
                .unwrap_err();
                let first = fails[0];
                assert!(
                    e.starts_with(&format!("d/{first:03}.bin: ")) && e.contains("unreadable"),
                    "{e}"
                );
            }
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Every file is hashed on both sides: a clean folder passes with the bar at its end, and
    /// one changed byte in any file fails it.
    #[test]
    fn a_read_back_by_several_readers_checks_every_file() {
        let (root, listed) = numbered_folder("verify-every", &[]);
        let (result, dones) =
            verify_numbered(&root, &listed, &mut numbered(&[]), &AtomicBool::new(false));
        assert_eq!(result.unwrap().checked_bytes, NUMBERED as u64 * 1000);
        assert_eq!(dones.first(), Some(&0));
        assert_eq!(dones.last(), Some(&(NUMBERED as u64 * 1000)));
        assert!(dones.windows(2).all(|w| w[0] <= w[1]), "{dones:?}");
        for n in 0..NUMBERED {
            let file = root.join(numbered_name(n));
            let good = std::fs::read(&file).unwrap();
            let mut bad = good.clone();
            bad[n] ^= 0x80;
            std::fs::write(&file, &bad).unwrap();
            let e = verify_numbered(&root, &listed, &mut numbered(&[]), &AtomicBool::new(false))
                .0
                .unwrap_err();
            assert_eq!(
                e,
                format!("d/{n:03}.bin differs between the folder and the source")
            );
            std::fs::write(&file, &good).unwrap();
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A cancel while both sides read ends the read-back as cancelled, never as passed.
    #[test]
    fn a_cancel_stops_a_read_back_by_several_readers() {
        let (root, listed) = numbered_folder("verify-cancel", &[]);
        for after in [0, 1, 10, NUMBERED - 2] {
            let cancel = Arc::new(AtomicBool::new(false));
            let mut source = numbered(&[]);
            source.cancel = Some((cancel.clone(), after));
            let (result, dones) = verify_numbered(&root, &listed, &mut source, &cancel);
            assert_eq!(result.unwrap_err(), "cancelled");
            assert!(dones.last().is_some_and(|&d| d < NUMBERED as u64 * 1000));
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Two trees are compared the same way: the first file that differs, in the source's order.
    #[test]
    fn trees_read_at_the_same_time_name_the_first_bad_file() {
        struct Changed(Numbered, Vec<usize>);
        impl SourceTree for Changed {
            fn files(&self) -> &[SourceFile] {
                self.0.files()
            }
            fn read(&mut self, path: &str) -> ps5upload_fpkg::Result<Vec<u8>> {
                let n: usize = path[2..5].parse().unwrap();
                let mut bytes = self.0.read(path)?;
                if self.1.contains(&n) {
                    bytes[0] ^= 1;
                }
                Ok(bytes)
            }
            fn describe(&self) -> String {
                "changed".into()
            }
        }
        for _ in 0..25 {
            let e = verify_trees(
                &mut Changed(numbered(&[]), vec![12, 5, 30]),
                &mut numbered(&[]),
                VerifyMode::Full,
                &AtomicBool::new(false),
                &mut |_, _| {},
            )
            .unwrap_err();
            assert_eq!(
                e,
                "d/005.bin (bytes 0..1000) reads back differently from the source"
            );
        }
        let mut dones = Vec::new();
        verify_trees(
            &mut numbered(&[]),
            &mut numbered(&[]),
            VerifyMode::Full,
            &AtomicBool::new(false),
            &mut |d, _| dones.push(d),
        )
        .unwrap();
        assert_eq!(dones.last(), Some(&(NUMBERED as u64 * 1000)));
        assert!(dones.windows(2).all(|w| w[0] <= w[1]), "{dones:?}");
    }

    struct Listed(Vec<SourceFile>, Vec<String>);

    impl SourceTree for Listed {
        fn files(&self) -> &[SourceFile] {
            &self.0
        }
        fn empty_dirs(&self) -> &[String] {
            &self.1
        }
        fn read(&mut self, _: &str) -> ps5upload_fpkg::Result<Vec<u8>> {
            Ok(b"abc".to_vec())
        }
        fn describe(&self) -> String {
            "listed".into()
        }
    }

    fn listed(paths: &[&str]) -> Listed {
        Listed(
            paths
                .iter()
                .map(|p| SourceFile {
                    path: p.to_string(),
                    size: 3,
                })
                .collect(),
            Vec::new(),
        )
    }

    /// A path that would land outside the folder, or a name the drive cannot hold, fails the
    /// build naming the file, before anything is written (not even the `.partial`).
    #[test]
    fn bad_names_fail_before_anything_is_written() {
        let root = scratch("bad");
        let target = root.join("out");
        let reopen = || -> Result<Box<dyn SourceTree>, String> { unreachable!() };
        let mut bad = vec![
            "ok.bin|../evil.bin",
            "ok.bin|/abs.bin",
            "ok.bin|a//b.bin",
            "a\0b",
        ];
        if cfg!(windows) {
            bad.extend(["ok.bin|CON.txt", "ok.bin|what?.bin", "ok.bin|trail."]);
        }
        for case in bad {
            let paths: Vec<&str> = case.split('|').collect();
            let mut tree = listed(&paths);
            let err = build(
                &mut tree,
                &reopen,
                &target,
                VerifyMode::Full,
                &AtomicBool::new(false),
                &mut |_, _, _| {},
            )
            .unwrap_err();
            let named = paths.last().unwrap();
            assert!(err.starts_with(named), "{case}: {err}");
            assert!(!target.exists() && !partial_of(&target).exists(), "{case}");
        }
        // A file that is also a folder, and the marker's own name.
        for paths in [&["a", "a/b"][..], &[MARKER][..]] {
            let mut tree = listed(paths);
            assert!(build(
                &mut tree,
                &reopen,
                &target,
                VerifyMode::Full,
                &AtomicBool::new(false),
                &mut |_, _, _| {},
            )
            .is_err());
            assert!(!partial_of(&target).exists());
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn windows_names_are_checked_on_every_platform() {
        assert!(path_problem("sce_sys/param.json", true).is_none());
        assert!(path_problem("a/CON", true).is_some());
        assert!(path_problem("lpt1.txt", true).is_some());
        assert!(path_problem("COM0", true).is_none());
        assert!(path_problem("CONSOLE.txt", true).is_none());
        assert!(path_problem("C:/x", true).is_some());
        assert!(path_problem("a:b", true).is_some());
        assert!(path_problem("a:b", false).is_none());
        assert!(path_problem("dir /x", true).is_some());
        assert!(path_problem("..", false).is_some());
        assert!(path_problem("a/./b", false).is_some());
        assert!(name_problem("Game").is_none());
        assert!(name_problem("a/b").is_some());
        assert!(name_problem("..").is_some());
        assert!(name_problem("x.partial").is_some());
    }
}
