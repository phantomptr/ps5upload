//! Unfinished uploads on a console (#1120): the uploads this computer started there that stopped
//! and are no longer in its queue. The helper lists them from its job folders (`job.parked`,
//! AVA1 SPEC.md §7.1.2) to the computer that opened them alone, and deletes one on request
//! (`job.discard`). Nothing here runs unless the user opens the list: a fresh upload never calls it.
//!
//! Taking one up again from another folder is [`crate::upload::upload_dir_recover_in`].

use anyhow::{anyhow, Result};
use serde::Serialize;

use crate::gen;
use crate::pool::{pool, Pool};

/// One unfinished upload as the console's helper keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Unfinished {
    /// The job id, 32 hex digits: the `tx_id` a resume sends again.
    pub tx_id: String,
    /// Where it was going on the console (the job root).
    pub dest: String,
    /// The job's flags as the console keeps them (a resume passes them again).
    #[serde(skip)]
    pub flags: u32,
    /// A single file rather than a folder.
    pub single_file: bool,
    /// Written under `<dest>.ava-part` until it finishes (a new folder).
    pub staged: bool,
    /// A transfer is sending it right now.
    pub running: bool,
    pub files_done: u32,
    pub files_total: u32,
    pub bytes_done: u64,
    pub bytes_total: u64,
    /// When the console last wrote any of it, ms since the Unix epoch.
    pub last_write_ms: u64,
    /// The files' paths and sizes, hashed (`Manifest::shape`): a folder to resume from must match.
    #[serde(skip)]
    pub shape: [u8; 32],
}

impl From<gen::ParkedJob> for Unfinished {
    fn from(p: gen::ParkedJob) -> Self {
        Self {
            tx_id: ava1::hex::encode(&p.job_id),
            dest: p.root,
            flags: p.flags,
            single_file: p.flags & gen::JF_SINGLE_FILE != 0,
            staged: p.staged & 1 != 0,
            running: p.running != 0,
            files_done: p.files_done,
            files_total: p.files_total,
            bytes_done: p.bytes_done.min(p.bytes_total),
            bytes_total: p.bytes_total,
            last_write_ms: p.mtime.saturating_mul(1000),
            shape: p.shape,
        }
    }
}

/// The console's answer: `None` when its helper is too old to list them.
pub fn list_in(pool: &Pool, console: &str) -> Result<Option<Vec<Unfinished>>> {
    crate::block_on(async {
        let s = pool.session(console).await?;
        Ok(ava1::parked::list(&s)
            .await?
            .map(|v| v.into_iter().map(Unfinished::from).collect()))
    })
}

pub fn list(console: &str) -> Result<Option<Vec<Unfinished>>> {
    list_in(pool(), console)
}

/// One of them, by its tx id; `Ok(None)` when the console does not list it for this computer.
pub fn find_in(pool: &Pool, console: &str, job_id: [u8; 16]) -> Result<Option<Unfinished>> {
    let want = ava1::hex::encode(&job_id);
    Ok(list_in(pool, console)?
        .ok_or_else(|| {
            anyhow!("the helper on this console is too old to resume unfinished uploads")
        })?
        .into_iter()
        .find(|u| u.tx_id == want))
}

/// Why a discard was refused, in words the UI maps to its own text.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DiscardError {
    #[error("not_found")]
    NotFound,
    #[error("running")]
    Running,
    #[error("unsupported")]
    Unsupported,
}

/// Deletes one unfinished upload on the console, with what it had written there.
pub fn discard_in(pool: &Pool, console: &str, job_id: [u8; 16]) -> Result<()> {
    crate::block_on(async {
        let s = pool.session(console).await?;
        if !ava1::parked::supported(&s) {
            return Err(DiscardError::Unsupported.into());
        }
        match ava1::parked::discard(&s, job_id).await {
            Ok(()) => Ok(()),
            Err(ava1::Ava1Error::Refused { code, .. }) if code == gen::ERR_UNKNOWN_JOB => {
                Err(DiscardError::NotFound.into())
            }
            Err(ava1::Ava1Error::Refused { code, .. }) if code == gen::ERR_BUSY => {
                Err(DiscardError::Running.into())
            }
            Err(e) => Err(e.into()),
        }
    })
}

pub fn discard(console: &str, job_id: [u8; 16]) -> Result<()> {
    discard_in(pool(), console, job_id)
}

/// What the folder to resume from holds, against what the unfinished upload expected, when the
/// two differ (a different folder, or files added, removed or resized). `None` when they match.
pub fn mismatch(want: &Unfinished, got: &ava1::manifest::Manifest) -> Option<String> {
    if got.shape() == want.shape {
        return None;
    }
    Some(format!(
        "this folder has {} files ({} bytes); the unfinished upload has {} files ({} bytes) with other names or sizes",
        got.files(),
        got.bytes(),
        want.files_total,
        want.bytes_total
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ava1::manifest::{Entry, Manifest};

    fn entry(path: &str, size: u64, mtime: u64) -> Entry {
        Entry {
            kind: gen::ENTRY_FILE,
            mode: 0o644,
            size,
            mtime,
            path: path.into(),
            root: None,
        }
    }

    fn parked(m: &Manifest) -> gen::ParkedJob {
        gen::ParkedJob {
            job_id: [0xab; 16],
            flags: 0,
            staged: 1,
            running: 0,
            files_done: 1,
            files_total: m.files(),
            bytes_done: 900,
            bytes_total: m.bytes(),
            mtime: 1_700_000_000,
            shape: m.shape(),
            root: "/data/homebrew/Game".into(),
        }
    }

    #[test]
    fn the_console_entry_reads_as_the_ui_needs_it() {
        let m = Manifest {
            entries: vec![entry("a.bin", 500, 1), entry("b.bin", 600, 2)],
        };
        let u = Unfinished::from(parked(&m));
        assert_eq!(u.tx_id, "abababababababababababababababab");
        assert_eq!(u.dest, "/data/homebrew/Game");
        assert!(u.staged && !u.single_file && !u.running);
        assert_eq!((u.files_total, u.bytes_total, u.bytes_done), (2, 1100, 900));
        assert_eq!(u.last_write_ms, 1_700_000_000_000);
        let v = serde_json::to_value(&u).unwrap();
        assert!(v.get("shape").is_none() && v.get("flags").is_none(), "{v}");
    }

    #[test]
    fn a_folder_matches_by_paths_and_sizes_not_by_times() {
        let m = Manifest {
            entries: vec![entry("a.bin", 500, 1), entry("b.bin", 600, 2)],
        };
        let u = Unfinished::from(parked(&m));
        let moved = Manifest {
            entries: vec![entry("a.bin", 500, 99), entry("b.bin", 600, 98)],
        };
        assert_eq!(mismatch(&u, &moved), None, "new mtimes still match");
        let resized = Manifest {
            entries: vec![entry("a.bin", 500, 1), entry("b.bin", 601, 2)],
        };
        assert!(mismatch(&u, &resized).is_some());
        let renamed = Manifest {
            entries: vec![entry("a.bin", 500, 1), entry("c.bin", 600, 2)],
        };
        assert!(mismatch(&u, &renamed).is_some());
        let more = Manifest {
            entries: vec![
                entry("a.bin", 500, 1),
                entry("b.bin", 600, 2),
                entry("c.bin", 1, 2),
            ],
        };
        let why = mismatch(&u, &more).unwrap();
        assert!(why.contains("3 files") && why.contains("2 files"), "{why}");
    }
}
