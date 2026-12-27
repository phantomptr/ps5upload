//! Downloads that broke off and can go on: which job id, and so which journal and which staged
//! bytes, belongs to "this file of this console into this folder".
//!
//! Every download has an id of its own, so a second try of the same download used to start from the
//! beginning, and what the first had received was deleted. A download asked for by a person is
//! written down here when it starts and crossed out when it ends well, is cancelled or fails for a
//! reason a second try can't fix. What stays is a download whose connection was lost, or whose
//! engine was stopped in the middle: the same request then takes its id again, and the receiver goes
//! on from the journal (it starts over by itself when the source changed, and hashes again what it
//! holds, SPEC.md §13.4).
//!
//! Nothing stays for good: [`sweep`] deletes the received bytes of an entry nobody came back to.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::pool::{LiveJob, Pool};

/// How long a broken-off download waits for its next try.
pub(crate) const KEEP_S: u64 = 7 * 24 * 3600;
const FILE: &str = "kept-downloads.json";

/// What makes two requests the same download.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Key {
    pub console: String,
    pub src: String,
    pub single: bool,
    pub unsafe_read: bool,
    /// Where it lands, the last name included.
    pub target: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    #[serde(flatten)]
    key: Key,
    job: String,
    at: u64,
}

/// One writer at a time; the file is small and read again each time.
static LOCK: Mutex<()> = Mutex::new(());

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// A list that can't be read is an empty one: the download then starts from the beginning.
fn read(dir: &Path) -> Vec<Entry> {
    std::fs::read(dir.join(FILE))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn write(dir: &Path, list: &[Entry]) {
    let tmp = dir.join(format!("{FILE}.tmp"));
    let done = serde_json::to_vec(list)
        .map_err(std::io::Error::other)
        .and_then(|b| std::fs::write(&tmp, b))
        .and_then(|()| std::fs::rename(&tmp, dir.join(FILE)));
    if let Err(e) = done {
        ps5upload_core::clog!(Warn, "transfer", "kept downloads: not written down: {e}");
    }
}

fn id_of(hex: &str) -> Option<[u8; 16]> {
    ava1::hex::decode(hex)?.try_into().ok()
}

/// The id this download runs under: the one it had when it broke off, else `new`. Written down
/// until [`forget`]. It counts as running from here on, so an id is never given out twice.
///
/// Another download into the same place would write over what a broken-off one staged there, and
/// that one could then go on with bytes that aren't its own: it is given up (`clean`) first.
pub(crate) fn begin<'a>(
    pool: &'a Pool,
    key: &Key,
    new: [u8; 16],
    clean: impl Fn(&Path, &Key),
) -> ([u8; 16], LiveJob<'a>) {
    let dir = pool.ava_dir();
    if dir.as_os_str().is_empty() {
        return (new, pool.live_job(&new)); // an unavailable pool has no directory
    }
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let jobs = dir.join("jobs");
    let mut list = read(dir);
    let mut again = None;
    list.retain(|e| {
        if e.key.target != key.target {
            return true;
        }
        let Some(id) = id_of(&e.job) else {
            return false;
        };
        if pool.is_live(&id) {
            return true;
        }
        let journal = ava1::journal::job_dir(&jobs, &id);
        if e.key == *key && journal.is_dir() {
            again = Some(id);
        } else {
            clean(&journal, &e.key);
        }
        false
    });
    let id = again.unwrap_or(new);
    list.push(Entry {
        key: key.clone(),
        job: ava1::hex::encode(&id),
        at: now(),
    });
    write(dir, &list);
    (id, pool.live_job(&id))
}

/// This download is over, or its received bytes are gone: the next one starts anew.
pub(crate) fn forget(pool: &Pool, id: &[u8; 16]) {
    let dir = pool.ava_dir();
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = read(dir);
    let (before, job) = (list.len(), ava1::hex::encode(id));
    list.retain(|e| e.job != job);
    if list.len() != before {
        write(dir, &list);
    }
}

/// Deletes what broken-off downloads received and nobody came back for within [`KEEP_S`]
/// (`clean` gets the job's journal directory and the download). Returns how many went.
pub(crate) fn sweep(pool: &Pool, now_unix: u64, clean: impl Fn(&Path, &Key)) -> usize {
    let dir = pool.ava_dir();
    if dir.as_os_str().is_empty() {
        return 0;
    }
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (old, kept): (Vec<_>, Vec<_>) = read(dir).into_iter().partition(|e| {
        now_unix.saturating_sub(e.at) > KEEP_S && !id_of(&e.job).is_some_and(|id| pool.is_live(&id))
    });
    if old.is_empty() {
        return 0;
    }
    for e in &old {
        if let Some(id) = id_of(&e.job) {
            clean(&ava1::journal::job_dir(&dir.join("jobs"), &id), &e.key);
        }
    }
    write(dir, &kept);
    old.len()
}
