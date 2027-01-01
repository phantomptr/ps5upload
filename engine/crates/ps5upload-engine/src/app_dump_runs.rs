//! The dumps this engine runs, and how the last ones ended (#1456).
//!
//! `POST /api/ps5/dump` answers when the dump is over, hours later. The page that asked may be
//! gone by then: a closed browser, a phone that went to sleep. The dump goes on without it, so
//! what runs and how it ended is kept here, and `GET /api/ps5/dumps` tells any page.
//!
//! In memory only: a dump doesn't outlive the engine, and the helper's journal in the dump's
//! folder is what a new one goes on from (payload/include/app_dump.h, "Going on").

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard};

use axum::Json;
use ps5upload_core::fs_ops::AppDumpResult;
use serde::Serialize;

use crate::app_dump_api::DumpReq;
use crate::folder_sizes::now_ms;

/// Finished dumps kept, oldest out first. A running one always stays.
const KEEP_FINISHED: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DumpState {
    Running,
    Done,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Serialize)]
pub struct DumpRun {
    /// The request's own id: progress and Stop go by it (`op-status`, `op-cancel`).
    pub op_id: u64,
    pub addr: String,
    pub title_id: String,
    /// The game's name as the page that started it knew it; empty when it did not say.
    pub name: String,
    pub dest: String,
    pub decrypt: bool,
    pub fself: bool,
    pub dlc: bool,
    pub to_computer: Option<String>,
    pub state: DumpState,
    /// Unix milliseconds, by this engine's clock.
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub result: Option<AppDumpResult>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DumpRuns {
    /// This engine's clock, Unix milliseconds.
    pub now: u64,
    /// Oldest first.
    pub dumps: Vec<DumpRun>,
}

static RUNS: Mutex<VecDeque<DumpRun>> = Mutex::new(VecDeque::new());

fn runs() -> MutexGuard<'static, VecDeque<DumpRun>> {
    RUNS.lock().unwrap_or_else(|e| e.into_inner())
}

/// One dump while it runs. Moves into the work itself, never into the request's handler: that is
/// dropped when the page goes away. Dropped without [`Recorder::end`] (a panic), it failed.
pub(crate) struct Recorder {
    op_id: u64,
    ended: bool,
}

pub(crate) fn begin(addr: &str, req: &DumpReq) -> Recorder {
    let mut all = runs();
    // The same id again is the same dump asked for again.
    all.retain(|r| r.op_id != req.op_id || r.state == DumpState::Running);
    all.push_back(DumpRun {
        op_id: req.op_id,
        addr: addr.to_string(),
        title_id: req.title_id.clone(),
        name: req.name.clone(),
        dest: req.dest.clone(),
        decrypt: req.decrypt,
        fself: req.fself,
        dlc: req.dlc,
        to_computer: req.to_computer.clone().filter(|l| !l.trim().is_empty()),
        state: DumpState::Running,
        started_at: now_ms(),
        ended_at: None,
        result: None,
        error: None,
    });
    Recorder {
        op_id: req.op_id,
        ended: false,
    }
}

impl Recorder {
    /// Keeps how it ended, and hands the outcome on.
    pub(crate) fn end(
        mut self,
        outcome: anyhow::Result<AppDumpResult>,
    ) -> anyhow::Result<AppDumpResult> {
        self.close(match &outcome {
            Ok(done) => Ok(done.clone()),
            Err(e) => Err(format!("{e:#}")),
        });
        outcome
    }

    fn close(&mut self, outcome: Result<AppDumpResult, String>) {
        self.ended = true;
        let mut all = runs();
        // The newest running one: two callers may have used the same id (0, when none was given).
        if let Some(r) = all
            .iter_mut()
            .rev()
            .find(|r| r.op_id == self.op_id && r.state == DumpState::Running)
        {
            r.ended_at = Some(now_ms());
            match outcome {
                Ok(done) => {
                    r.state = DumpState::Done;
                    r.result = Some(done);
                }
                Err(e) if e == "cancelled" => r.state = DumpState::Cancelled,
                Err(e) => {
                    r.state = DumpState::Failed;
                    r.error = Some(e);
                }
            }
        }
        let mut over = all
            .iter()
            .filter(|r| r.state != DumpState::Running)
            .count()
            .saturating_sub(KEEP_FINISHED);
        all.retain(|r| {
            let drop_it = over > 0 && r.state != DumpState::Running;
            over -= usize::from(drop_it);
            !drop_it
        });
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        if !self.ended {
            self.close(Err("the dump ended without a result".into()));
        }
    }
}

/// GET /api/ps5/dumps: the running dumps and the last finished ones. Asks no console.
pub async fn list() -> Json<DumpRuns> {
    Json(DumpRuns {
        now: now_ms(),
        dumps: runs().iter().cloned().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(op_id: u64) -> DumpReq {
        serde_json::from_value(serde_json::json!({
            "title_id": "PPSA01234", "dest": "/mnt/usb0/d", "name": "Game", "op_id": op_id,
        }))
        .unwrap()
    }
    fn one(op_id: u64) -> DumpRun {
        let all = runs();
        all.iter()
            .rev()
            .find(|r| r.op_id == op_id)
            .cloned()
            .unwrap()
    }

    // One test: the list is the process's.
    #[test]
    fn a_dump_is_kept_with_how_it_ended() {
        const ID: u64 = 0x1456_0000;
        let kept = begin("10.0.0.2:9120", &req(ID));
        assert_eq!(one(ID).state, DumpState::Running);
        assert_eq!(one(ID).name, "Game");
        let done = AppDumpResult {
            files: 3,
            ..Default::default()
        };
        assert_eq!(kept.end(Ok(done)).unwrap().files, 3);
        assert_eq!(one(ID).state, DumpState::Done);
        assert_eq!(one(ID).result.unwrap().files, 3);
        assert!(one(ID).ended_at.is_some());

        let _ = begin("a", &req(ID + 1)).end(Err(anyhow::anyhow!("cancelled")));
        assert_eq!(one(ID + 1).state, DumpState::Cancelled);
        let _ = begin("a", &req(ID + 2)).end(Err(anyhow::anyhow!("dump_no_space")));
        assert_eq!(one(ID + 2).error.as_deref(), Some("dump_no_space"));
        // A panic in the work.
        drop(begin("a", &req(ID + 3)));
        assert_eq!(one(ID + 3).state, DumpState::Failed);

        // Finished ones make room; one that runs stays, however old.
        let long = begin("a", &req(ID + 4));
        for i in 0..KEEP_FINISHED as u64 + 5 {
            let _ = begin("a", &req(ID + 100 + i)).end(Ok(AppDumpResult::default()));
        }
        assert_eq!(one(ID + 4).state, DumpState::Running);
        assert!(!runs().iter().any(|r| r.op_id == ID));
        assert!(runs().len() <= KEEP_FINISHED + 1);
        drop(long);
    }
}
