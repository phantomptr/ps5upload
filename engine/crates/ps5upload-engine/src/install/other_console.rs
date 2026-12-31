//! Install on one PS5 a package that lies on another (#1439).
//!
//! The PS5 that installs fetches the package from this engine's pkg-host as in any stream
//! install; the engine reads what it asks for from the other PS5, through its helper (`fs.read`
//! over AVA1). Nothing is copied to either PS5 or to this computer first, and the package is only
//! ever read. A package in parts is served as the one package its parts make.
//!
//! The installer asks for many small ranges, and one `fs.read` answers at most 256 KiB, so a range
//! is served from a window: [`WINDOW`] bytes read as several calls at once and kept in memory, the
//! next windows read ahead while the console reads on in order. At most [`PARALLEL`] calls are in
//! flight, which leaves the rest of the helper's slots to whatever else that PS5 is doing.
//!
//! Two things a file on this computer never does:
//! - **The PS5 with the package goes away** (rest mode, switched off, its network). A read then
//!   waits for it, up to [`Limits::away`], and the job says so. After that the job fails with why.
//! - **The file changes while it is read.** Every window is followed by a look at the file's size
//!   and time; a window read from a file that is not the one the install began with is thrown away
//!   and nothing is served from then on: a package of two halves must never be installed.

use std::collections::VecDeque;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use ps5upload_core::fs_ops;

use super::status::FailReason;
use super::NotWhole;
use crate::pkg_install::{OpenedRemote, RemotePkg, RemotePkgReader};

/// What is read and kept at once.
const WINDOW: u64 = 8 * 1024 * 1024;
/// One read call (the helper answers it in pieces of its own).
const CHUNK: u64 = 1024 * 1024;
/// Read calls in flight on the PS5 with the package, for all of an install's ranges together.
const PARALLEL: usize = 4;
/// Windows read ahead of a console that reads on in order.
const READ_AHEAD: u64 = 2;
/// Windows kept: those ahead, the one being served, and a few for a second place in the package
/// the installer reads from in turn.
const KEPT: usize = READ_AHEAD as usize + 4;
/// How often a wait looks whether it was stopped.
const STOP_POLL: Duration = Duration::from_millis(100);
/// Shorter than this, a PS5 that did not answer is a hiccup of the connection, not worth a word.
const AWAY_WORTH_SAYING: Duration = Duration::from_secs(3);

/// How long a read goes on trying.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Limits {
    /// While the PS5 with the package does not answer.
    pub away: Duration,
    /// While it answers with an error.
    pub refused: Duration,
    /// Between two tries.
    pub pause: Duration,
}

impl Limits {
    /// For an install that runs. Five minutes is what a console that stopped asking is given too
    /// (`DELIVERY_STALL_MS`).
    const INSTALLING: Limits = Limits {
        away: Duration::from_secs(5 * 60),
        refused: Duration::from_secs(10),
        pause: Duration::from_secs(2),
    };
    /// Before anything is sent to the console that installs: nothing is lost by saying it soon.
    const OPENING: Limits = Limits {
        away: Duration::from_secs(8),
        refused: Duration::from_secs(1),
        pause: Duration::from_secs(1),
    };
}

/// Why a call to the PS5 with the package came to nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Fault {
    /// It did not answer, or its helper isn't running, or it isn't paired.
    Away(String),
    /// It answered: there is no such file.
    Missing,
    /// It answered with another error.
    Refused(String),
}

fn fault_of(e: anyhow::Error) -> Fault {
    let text = format!("{e:#}");
    if fs_ops::is_not_found(&text) {
        return Fault::Missing;
    }
    match e.downcast_ref::<ps5upload_core::mgmt::MgmtError>() {
        Some(m) if m.status != 0 => Fault::Refused(text),
        _ => Fault::Away(text),
    }
}

/// The files of the PS5 with the package. Blocking.
pub(crate) trait SourceFiles: Send + Sync {
    /// A file's size and time.
    fn stat(&self, path: &str) -> Result<(u64, u64), Fault>;
    /// At most `len` bytes; fewer when the file ends, none past its end.
    fn read(&self, path: &str, offset: u64, len: u64) -> Result<Vec<u8>, Fault>;
    /// The files (no folders) in `dir`, with their sizes.
    fn list(&self, dir: &str) -> Result<Vec<(String, u64)>, Fault>;
}

/// [`SourceFiles`] of a real PS5, through its helper.
struct HelperFiles {
    addr: String,
}

/// A PS5 that is there answers a read of a megabyte well inside this. Not the default (30 s): a
/// PS5 that went to rest in the middle of a read would be noticed only that late.
const READ_TIMEOUT: Duration = Duration::from_secs(20);
const STAT_TIMEOUT: Duration = Duration::from_secs(10);

impl SourceFiles for HelperFiles {
    fn stat(&self, path: &str) -> Result<(u64, u64), Fault> {
        let st = fs_ops::fs_stat_with_timeout(&self.addr, path, STAT_TIMEOUT).map_err(fault_of)?;
        if st.kind == "dir" {
            return Err(Fault::Refused(format!("{path} is a folder")));
        }
        Ok((st.size, st.mtime))
    }

    fn read(&self, path: &str, offset: u64, len: u64) -> Result<Vec<u8>, Fault> {
        fs_ops::fs_read_with_timeout(&self.addr, path, offset, len, Some(READ_TIMEOUT), false)
            .map_err(fault_of)
    }

    fn list(&self, dir: &str) -> Result<Vec<(String, u64)>, Fault> {
        const PAGE: u64 = 256;
        let mut out = Vec::new();
        let mut offset = 0;
        loop {
            let ask = fs_ops::ListDirOptions {
                offset,
                limit: PAGE,
            };
            let page = fs_ops::list_dir(&self.addr, dir, ask).map_err(fault_of)?;
            let got = page.entries.len() as u64;
            offset += got;
            out.extend(
                page.entries
                    .into_iter()
                    .filter(|e| e.kind != "dir")
                    .map(|e| (e.name, e.size)),
            );
            if got == 0 || (!page.truncated && got < PAGE) {
                return Ok(out);
            }
        }
    }
}

/// One file of the package, as it was when the install began.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Part {
    path: String,
    size: u64,
    /// 0 when the PS5 gives none: then only the size tells.
    mtime: u64,
}

/// Why the package can't be read any more.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Trouble {
    /// The PS5 it is on did not answer for [`Limits::away`].
    Away,
    /// Its file is another one now.
    Changed,
    /// Its file is not there any more.
    Gone,
    /// That PS5 answers, and does not give the file.
    Refused(String),
}

impl Trouble {
    pub(crate) fn reason(&self) -> FailReason {
        match self {
            Trouble::Away => FailReason::SourceConsoleAway,
            Trouble::Changed => FailReason::SourceConsoleChanged,
            Trouble::Gone | Trouble::Refused(_) => FailReason::SourceGone,
        }
    }

    pub(crate) fn hint(&self) -> String {
        match self {
            Trouble::Away => {
                "the PS5 with the package stopped answering and did not come back, \
                so the install could not go on; it may be off or in rest mode. The package was kept"
                    .into()
            }
            Trouble::Changed => "the package on the other PS5 changed during the install, so what \
                this PS5 has so far can't be finished with it; start the install again"
                .into(),
            Trouble::Gone => "the package is not on the other PS5 any more, or its drive was \
                taken away"
                .into(),
            Trouble::Refused(why) => format!("the other PS5 doesn't give the package: {why}"),
        }
    }
}

#[derive(Default)]
struct State {
    /// When reads began to fail; `None` while they work.
    down_since: Option<Instant>,
    /// It was unreachable at some point since then: what fails right after (a drive not mounted
    /// yet) is part of its coming back.
    was_away: bool,
    trouble: Option<Trouble>,
    /// When a read last gave up: the next one asks again only a little later.
    gave_up: Option<Instant>,
}

/// A package on another PS5, read in ranges.
pub(crate) struct ConsolePkg {
    files: Arc<dyn SourceFiles>,
    /// The PS5 it is on, for the log.
    host: String,
    parts: Vec<Part>,
    size: u64,
    limits: Mutex<Limits>,
    windows: Mutex<VecDeque<(u64, Arc<Vec<u8>>)>>,
    /// Held for a window's reads: one window at a time, [`PARALLEL`] calls each.
    reading: Mutex<()>,
    /// Windows a console lately read, to tell reading on from jumping about.
    recent: Mutex<VecDeque<u64>>,
    /// Windows being read ahead.
    ahead: Mutex<Vec<u64>>,
    state: Mutex<State>,
    stopped: AtomicBool,
}

impl std::fmt::Debug for ConsolePkg {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConsolePkg")
            .field("host", &self.host)
            .field("size", &self.size)
            .field("parts", &self.parts.len())
            .finish_non_exhaustive()
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// What one try at a window came to.
enum Tried {
    Bytes(Vec<u8>),
    Changed,
    Failed(Fault),
}

impl ConsolePkg {
    fn new(files: Arc<dyn SourceFiles>, host: &str, parts: Vec<Part>, limits: Limits) -> Self {
        let size = parts.iter().map(|p| p.size).sum();
        Self {
            files,
            host: host.to_string(),
            parts,
            size,
            limits: Mutex::new(limits),
            windows: Mutex::default(),
            reading: Mutex::default(),
            recent: Mutex::default(),
            ahead: Mutex::default(),
            state: Mutex::default(),
            stopped: AtomicBool::new(false),
        }
    }

    pub(crate) fn total_size(&self) -> u64 {
        self.size
    }

    /// The install was stopped or has ended: give up every read and wait, and start no other.
    pub(crate) fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Relaxed)
    }

    /// Why the package can't be read any more; `None` while it can, and while a read still waits.
    pub(crate) fn trouble(&self) -> Option<Trouble> {
        lock(&self.state).trouble.clone()
    }

    /// The PS5 with the package doesn't answer, and a read waits for it.
    pub(crate) fn is_away(&self) -> bool {
        let s = lock(&self.state);
        s.trouble.is_none()
            && s.was_away
            && s.down_since
                .is_some_and(|t| t.elapsed() >= AWAY_WORTH_SAYING)
    }

    /// Bytes `[start, end]`, inclusive. Blocking, and for as long as [`Limits::away`] when the PS5
    /// with the package is away.
    pub(crate) fn read_range(&self, start: u64, end: u64) -> io::Result<Vec<u8>> {
        if end < start || end >= self.size {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("range {start}-{end} outside a {}-byte package", self.size),
            ));
        }
        let want = usize::try_from(end - start + 1)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "range too large"))?;
        let mut out = Vec::with_capacity(want);
        let mut at = start;
        while at <= end {
            let index = at / WINDOW;
            let window = self.window(index)?;
            let from = (at - index * WINDOW) as usize;
            let n = ((end - at + 1) as usize).min(window.len() - from);
            out.extend_from_slice(&window[from..from + n]);
            at += n as u64;
        }
        Ok(out)
    }

    /// A console was served up to `offset`: when it is reading on in order, the next windows are
    /// read while it takes what it has. A jump (the header, the table at the end) reads nothing
    /// ahead.
    pub(crate) fn prefetch_after(this: &Arc<Self>, offset: u64) {
        let here = offset / WINDOW;
        let reads_on = {
            let mut recent = lock(&this.recent);
            let on = recent.iter().any(|&w| w == here || w + 1 == here);
            recent.retain(|&w| w != here);
            recent.push_back(here);
            if recent.len() > KEPT {
                recent.pop_front();
            }
            on
        };
        if !reads_on || this.is_stopped() || lock(&this.state).down_since.is_some() {
            return;
        }
        for next in here + 1..=here + READ_AHEAD {
            if next * WINDOW >= this.size || this.kept(next).is_some() {
                continue;
            }
            {
                let mut ahead = lock(&this.ahead);
                if ahead.contains(&next) {
                    continue;
                }
                ahead.push(next);
            }
            let me = Arc::clone(this);
            std::thread::spawn(move || {
                // What fails here fails again where it is needed, and is said there.
                let _ = me.window(next);
                lock(&me.ahead).retain(|&w| w != next);
            });
        }
    }

    fn kept(&self, index: u64) -> Option<Arc<Vec<u8>>> {
        let mut windows = lock(&self.windows);
        let at = windows.iter().position(|(i, _)| *i == index)?;
        let found = windows.remove(at)?;
        let bytes = Arc::clone(&found.1);
        windows.push_back(found);
        Some(bytes)
    }

    fn window(&self, index: u64) -> io::Result<Arc<Vec<u8>>> {
        // Also with the window in memory: after a change nothing is served.
        self.still_wanted()?;
        if let Some(bytes) = self.kept(index) {
            return Ok(bytes);
        }
        let _one = lock(&self.reading);
        if let Some(bytes) = self.kept(index) {
            return Ok(bytes);
        }
        let bytes = Arc::new(self.read_window(index)?);
        let mut windows = lock(&self.windows);
        windows.push_back((index, Arc::clone(&bytes)));
        while windows.len() > KEPT {
            windows.pop_front();
        }
        Ok(bytes)
    }

    fn still_wanted(&self) -> io::Result<()> {
        if self.is_stopped() {
            return Err(io::Error::other("the install was stopped"));
        }
        if lock(&self.state).trouble == Some(Trouble::Changed) {
            return Err(io::Error::other(Trouble::Changed.hint()));
        }
        Ok(())
    }

    /// The window's bytes, waited for as [`Limits`] say.
    fn read_window(&self, index: u64) -> io::Result<Vec<u8>> {
        let start = index * WINDOW;
        let len = WINDOW.min(self.size - start);
        loop {
            self.still_wanted()?;
            let limits = *lock(&self.limits);
            let given_up = {
                let s = lock(&self.state);
                // A console that asks again and again must not have every range wait for a
                // connection that times out.
                s.trouble
                    .clone()
                    .filter(|_| s.gave_up.is_some_and(|t| t.elapsed() < limits.pause * 5))
            };
            if let Some(t) = given_up {
                return Err(io::Error::other(t.hint()));
            }
            match self.try_window(start, len) {
                Tried::Bytes(b) => {
                    self.note_back();
                    return Ok(b);
                }
                Tried::Changed => {
                    lock(&self.state).trouble = Some(Trouble::Changed);
                    lock(&self.windows).clear();
                    crate::log_at!(
                        Warn,
                        "install",
                        "the package on the PS5 at {} changed while it was being read: nothing more of it is served",
                        self.host
                    );
                    return Err(io::Error::other(Trouble::Changed.hint()));
                }
                Tried::Failed(fault) => {
                    if let Some(t) = self.note_failure(&fault, &limits) {
                        return Err(io::Error::other(t.hint()));
                    }
                }
            }
            let until = Instant::now() + limits.pause;
            while !self.is_stopped() {
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                std::thread::sleep(left.min(STOP_POLL));
            }
        }
    }

    /// A failed try: the trouble it amounts to once the wait is over, `None` to try again.
    fn note_failure(&self, fault: &Fault, limits: &Limits) -> Option<Trouble> {
        let mut s = lock(&self.state);
        let began = s.down_since.is_none();
        let since = *s.down_since.get_or_insert_with(Instant::now);
        if let Fault::Away(why) = fault {
            if !s.was_away {
                crate::log_at!(
                    Warn,
                    "install",
                    "the PS5 at {} with the package doesn't answer; waiting up to {} s for it: {why}",
                    self.host,
                    limits.away.as_secs()
                );
            }
            s.was_away = true;
        } else if began {
            crate::log_at!(
                Warn,
                "install",
                "reading the package on the PS5 at {} failed: {fault:?}",
                self.host
            );
        }
        let limit = if s.was_away {
            limits.away
        } else {
            limits.refused
        };
        if s.trouble.is_none() && since.elapsed() < limit {
            return None;
        }
        let trouble = match fault {
            Fault::Away(_) => Trouble::Away,
            Fault::Missing => Trouble::Gone,
            Fault::Refused(why) => Trouble::Refused(why.clone()),
        };
        s.gave_up = Some(Instant::now());
        s.trouble = Some(trouble.clone());
        Some(trouble)
    }

    fn note_back(&self) {
        let mut s = lock(&self.state);
        if s.trouble == Some(Trouble::Changed) {
            return;
        }
        if let Some(since) = s.down_since.filter(|_| s.was_away) {
            crate::log_at!(
                Info,
                "install",
                "the PS5 at {} with the package answers again after {} s",
                self.host,
                since.elapsed().as_secs()
            );
        }
        *s = State::default();
    }

    /// One try: the window's bytes in pieces read at once, then a look at every file they came
    /// from. The look comes last: a file that is still the same then was the same during the
    /// reads.
    fn try_window(&self, start: u64, len: u64) -> Tried {
        let mut out = vec![0u8; len as usize];
        let mut from: Vec<&Part> = Vec::new();
        let failed: Mutex<Option<Fault>> = Mutex::new(None);
        let short = AtomicBool::new(false);
        {
            // (file, offset in it, where its bytes go), last first: taken from the end.
            let mut pieces: Vec<(&str, u64, &mut [u8])> = Vec::new();
            let mut rest = out.as_mut_slice();
            let mut at = start;
            let mut part_start = 0u64;
            for part in &self.parts {
                let part_end = part_start + part.size;
                if at < part_end && !rest.is_empty() {
                    from.push(part);
                    while at < part_end && !rest.is_empty() {
                        let n = CHUNK.min(part_end - at).min(rest.len() as u64);
                        let (piece, after) = rest.split_at_mut(n as usize);
                        pieces.push((&part.path, at - part_start, piece));
                        rest = after;
                        at += n;
                    }
                }
                part_start = part_end;
            }
            pieces.reverse();
            let workers = PARALLEL.min(pieces.len());
            let pieces = Mutex::new(pieces);
            std::thread::scope(|s| {
                for _ in 0..workers {
                    s.spawn(|| loop {
                        if self.is_stopped() || lock(&failed).is_some() {
                            return;
                        }
                        let Some((path, offset, into)) = lock(&pieces).pop() else {
                            return;
                        };
                        match self.read_piece(path, offset, into) {
                            Ok(true) => {}
                            Ok(false) => short.store(true, Ordering::Relaxed),
                            Err(fault) => {
                                lock(&failed).get_or_insert(fault);
                            }
                        }
                    });
                }
            });
        }
        if self.is_stopped() {
            return Tried::Failed(Fault::Refused("the install was stopped".into()));
        }
        if let Some(fault) = failed.into_inner().unwrap_or_else(|e| e.into_inner()) {
            return Tried::Failed(fault);
        }
        for part in from {
            match self.files.stat(&part.path) {
                Ok((size, mtime)) if size == part.size && mtime == part.mtime => {}
                Ok(_) => return Tried::Changed,
                Err(fault) => return Tried::Failed(fault),
            }
        }
        if short.into_inner() {
            return Tried::Failed(Fault::Refused(
                "the file ended before its own size".to_string(),
            ));
        }
        Tried::Bytes(out)
    }

    /// Fills `into`; false when the file ended first.
    fn read_piece(&self, path: &str, offset: u64, into: &mut [u8]) -> Result<bool, Fault> {
        let mut done = 0;
        while done < into.len() {
            let left = into.len() - done;
            let got = self.files.read(path, offset + done as u64, left as u64)?;
            if got.is_empty() {
                return Ok(false);
            }
            let n = got.len().min(left);
            into[done..done + n].copy_from_slice(&got[..n]);
            done += n;
        }
        Ok(true)
    }
}

/// Why a package on another PS5 can't be installed from there.
pub(crate) type Refusal = (FailReason, String);

fn refusal_of(fault: Fault) -> Refusal {
    match fault {
        Fault::Away(why) => (
            FailReason::SourceConsoleAway,
            format!("the PS5 with the package doesn't answer: {why}"),
        ),
        Fault::Missing => (Trouble::Gone.reason(), Trouble::Gone.hint()),
        Fault::Refused(why) => {
            let t = Trouble::Refused(why);
            (t.reason(), t.hint())
        }
    }
}

/// The files of the package at `path`: itself, or every part of the set it is the first of.
fn parts_of(files: &dyn SourceFiles, path: &str) -> Result<Vec<Part>, Refusal> {
    use crate::collection::split::{
        container_stem, is_ps5_container, split_sets, suffix_part, START_LEN,
    };
    let part = |path: String| {
        files
            .stat(&path)
            .map(|(size, mtime)| Part { path, size, mtime })
            .map_err(refusal_of)
    };
    let (dir, name) = path.rsplit_once('/').unwrap_or(("", path));
    let lead = part(path.to_string())?;
    let start = |n: &str| {
        files
            .read(&format!("{dir}/{n}"), 0, START_LEN as u64)
            .ok()
            .filter(|b| b.len() >= 4)
    };
    let is_package = |b: &[u8]| {
        <[u8; 4]>::try_from(b.get(..4).unwrap_or_default())
            .is_ok_and(ps5upload_pkg::is_package_magic)
    };
    let in_dir = files
        .list(if dir.is_empty() { "/" } else { dir })
        .map_err(refusal_of)?;
    if super::named_as_later_part(name) || container_stem(name).is_some() {
        let head = start(name).unwrap_or_default();
        if !is_package(&head) || (container_stem(name).is_some() && is_ps5_container(&head)) {
            return Err((FailReason::LaterPart, super::LATER_PART_HINT.to_string()));
        }
    }
    // `Game.pkg.001`: which files belong to it is not certain from here.
    if suffix_part(name).is_some() {
        return Err(NotWhole::PartsOnConsole.refusal());
    }
    let names: Vec<&str> = in_dir.iter().map(|(n, _)| n.as_str()).collect();
    let size = |n: &str| in_dir.iter().find(|(m, _)| m == n).map_or(0, |(_, s)| *s);
    let sets = split_sets(
        &names,
        &mut |n| start(n).is_some_and(|b| is_package(&b)),
        &size,
        &mut |n| start(n),
    );
    let Some(set) = sets.into_iter().find(|s| s.lead == name) else {
        return Ok(vec![lead]);
    };
    if set.has_gap() {
        return Err((
            FailReason::PartMissing,
            "A part of this package is missing or not whole on the other PS5. Put all the parts \
             in one folder there, then install the first one."
                .to_string(),
        ));
    }
    let mut parts = vec![lead];
    for later in set.later() {
        parts.push(part(format!("{dir}/{later}"))?);
    }
    Ok(parts)
}

/// Opens the package at `path` on the PS5 `console`, with its parts, and reads its header.
/// Blocking.
pub(crate) fn open(console: &str, path: &str) -> Result<(Arc<ConsolePkg>, OpenedRemote), Refusal> {
    #[cfg(test)]
    if let Some((host, files, limits)) = stand_in(console) {
        return open_with(files, &host, path, limits);
    }
    let files = Arc::new(HelperFiles {
        addr: crate::console_addr(console),
    });
    open_with(files, &super::console_id(console), path, Limits::INSTALLING)
}

fn open_with(
    files: Arc<dyn SourceFiles>,
    host: &str,
    path: &str,
    limits: Limits,
) -> Result<(Arc<ConsolePkg>, OpenedRemote), Refusal> {
    let parts = parts_of(files.as_ref(), path)?;
    let name = path.rsplit('/').next().unwrap_or(path).to_string();
    let in_parts = parts.len() > 1;
    let source = Arc::new(ConsolePkg::new(
        files,
        host,
        parts,
        Limits {
            away: limits.away.min(Limits::OPENING.away),
            refused: limits.refused.min(Limits::OPENING.refused),
            pause: limits.pause.min(Limits::OPENING.pause),
        },
    ));
    let size = source.total_size();
    let pkg = Arc::new(RemotePkg::OtherConsole(Arc::clone(&source)));
    let mut f = RemotePkgReader::new(Arc::clone(&pkg), size);
    // Of a package that can't be read, "not whole" would be the wrong word.
    let checked = |why: NotWhole| {
        let refusal = why.refusal();
        source.trouble().map_or(refusal, |t| (t.reason(), t.hint()))
    };
    if let Some(how) = ps5upload_pkg::unfinished_from(&mut f, size, size) {
        let missing = (!in_parts)
            .then(|| super::missing_part(&name, &[size]))
            .flatten()
            .filter(|_| matches!(how, ps5upload_pkg::Unfinished::Short { .. }));
        return Err(checked(
            missing.map_or(NotWhole::Unfinished(how), NotWhole::PartMissing),
        ));
    }
    // The numbered parts end right where the header puts the package's container, and that file
    // is not there.
    if let Some((stem, 0)) = crate::collection::split::named_part(&name) {
        if ps5upload_pkg::container_at(&mut f, size) == Some(size) {
            return Err(NotWhole::PartMissing(format!("{stem}_sc.pkg")).refusal());
        }
    }
    let read_at = |offset: u64, len: u64| {
        if len == 0 {
            return Some(Vec::new());
        }
        pkg.read_range(offset, offset + len - 1).ok()
    };
    let Some(head) = ps5upload_pkg::metadata_from_reader(read_at) else {
        return Err(checked(NotWhole::NotAPackage));
    };
    let fingerprint =
        ps5upload_pkg::package_fingerprint_from_reader(size, read_at).unwrap_or_default();
    if let Some(t) = source.trouble() {
        return Err((t.reason(), t.hint()));
    }
    *lock(&source.limits) = limits;
    crate::log_at!(
        Info,
        "install",
        "install from another PS5: host={host} bytes={size} parts={}",
        source.parts.len()
    );
    Ok((source, (pkg, size, head, fingerprint, name)))
}

/// What an install holds on the PS5 it reads from: its package's files are marked as being read,
/// for that PS5's own page and the other apps. Best effort: an older helper has no such marks,
/// and without one the install still notices when a file changes.
pub(crate) fn hold_files(
    console: &str,
    source: &ConsolePkg,
    job: &str,
    label: &str,
) -> Option<ps5upload_core::leases::HeldLease> {
    use ps5upload_core::leases::{HeldLease, LeaseKey, Owner};
    let keys = source
        .parts
        .iter()
        .take(16)
        .map(|p| {
            let mut key = LeaseKey::path(&p.path, "read");
            key.file = true;
            key
        })
        .collect();
    let owner = Owner {
        surface: "engine".into(),
        client: format!("install:{job}"),
        job: job.to_string(),
    };
    match HeldLease::take(&crate::console_addr(console), keys, owner, label) {
        Ok(Ok(held)) => Some(held),
        Ok(Err(hit)) => {
            crate::log_at!(
                Info,
                "install",
                "the package on the other PS5 is in use there: {}",
                hit.message
            );
            None
        }
        Err(_) => None,
    }
}

/// The PS5s tests stand in for, by address.
#[cfg(test)]
type StandIn = (String, Arc<dyn SourceFiles>, Limits);
#[cfg(test)]
static STAND_INS: Mutex<Vec<StandIn>> = Mutex::new(Vec::new());

#[cfg(test)]
fn stand_in(console: &str) -> Option<StandIn> {
    let found = lock(&STAND_INS).iter().find(|s| s.0 == console)?.clone();
    Some(found)
}

#[cfg(test)]
#[path = "other_console_tests.rs"]
mod tests;
