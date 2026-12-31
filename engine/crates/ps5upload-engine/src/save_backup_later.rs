//! The saves a person asked to back up while their game was running, kept until the game is closed
//! (#1448): "Back up now" on a save whose game runs, answered with "When the game is closed", and
//! the running games' saves a "Back up now" of the network share left out. Looked at every minute;
//! each is then backed up as if asked for again. The list is in the engine's state folder, so a
//! restart in between loses none of them.
//!
//! The automatic backups need none of this: they leave a running game's save for a later round
//! themselves, and the share's "After a game is closed" sees the close.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::save_backup::{self as local, now_ms, WhileRunning};
use crate::save_backup_server as server;

const FILE: &str = "save-backup-after-close.json";
/// No more than this are kept.
const MOST: usize = 512;
/// A backup that fails this often, half an hour apart, is given up (a PS5 that went away does not
/// count: it is waited for).
const TRIES: u32 = 5;

/// One save waiting for its game to be closed.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Waiting {
    pub host: String,
    pub title_id: String,
    pub user_id: u32,
    /// The titles that write it: the game, or an emulator's.
    pub apps: Vec<String>,
    /// The changed saves of the title, for every user, to the network share.
    pub share: bool,
    pub tries: u32,
    pub tried_ms: u64,
}

impl Waiting {
    fn same(&self, o: &Waiting) -> bool {
        (&self.host, &self.title_id, self.user_id, self.share)
            == (&o.host, &o.title_id, o.user_id, o.share)
    }
}

/// How a try at a waiting backup ended.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Ended {
    Done,
    /// The game runs again, or another backup does.
    Wait,
    Failed(String),
}

/// The list, and where it is kept.
struct List {
    path: Option<PathBuf>,
    all: Vec<Waiting>,
}

impl List {
    fn open(path: Option<PathBuf>) -> List {
        let all = path
            .as_deref()
            .map(local::load_from::<Vec<Waiting>>)
            .unwrap_or_default();
        List { path, all }
    }

    fn keep(&self) -> Result<(), String> {
        match &self.path {
            Some(p) => local::save_to(p, &self.all).map_err(|e| e.to_string()),
            None => Ok(()),
        }
    }

    /// Adds `w`; one that is on the list already is there once, with its tries counted anew.
    fn add(&mut self, w: Waiting) -> Result<(), String> {
        let before = self.all.clone();
        self.all.retain(|x| !x.same(&w));
        if self.all.len() >= MOST {
            self.all = before;
            return Err("too many backups wait for their game to be closed".into());
        }
        self.all.push(w);
        self.keep().inspect_err(|_| self.all = before)
    }

    fn remove(&mut self, gone: impl Fn(&Waiting) -> bool) {
        let n = self.all.len();
        self.all.retain(|x| !gone(x));
        if self.all.len() != n {
            self.keep_or_say();
        }
    }

    fn keep_or_say(&self) {
        if let Err(e) = self.keep() {
            crate::log_warn!("save backup after a game is closed: the list was not kept: {e}");
        }
    }

    /// Notes how the try at `w` ended; the reason when it is given up.
    fn ended(&mut self, w: &Waiting, end: Ended, now: u64) -> Option<String> {
        match end {
            Ended::Wait => return None,
            Ended::Done => self.remove(|x| x.same(w)),
            Ended::Failed(why) => {
                let x = self.all.iter_mut().find(|x| x.same(w))?;
                x.tried_ms = now;
                x.tries += u32::from(!crate::save_backup_pass::console_gone(&why));
                if x.tries >= TRIES {
                    self.remove(|x| x.same(w));
                    return Some(why);
                }
                self.keep_or_say();
            }
        }
        None
    }
}

fn list() -> MutexGuard<'static, List> {
    static L: OnceLock<Mutex<List>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(List::open(local::state_file(FILE))))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// Backs `w` up once its game is closed.
pub(crate) fn add(w: Waiting) -> Result<(), String> {
    crate::log_info!(
        "save backup: {} on {} waits until the game is closed",
        w.title_id,
        w.host
    );
    list().add(w)
}

/// This save was backed up with its game closed: nothing of it waits any more.
pub(crate) fn done(host: &str, title_id: &str, user_id: u32) {
    let w = Waiting {
        host: host.into(),
        title_id: title_id.to_ascii_uppercase(),
        user_id,
        ..Waiting::default()
    };
    list().remove(|x| x.same(&w));
}

/// The app forgot these consoles.
pub(crate) fn forget(hosts: &[String]) {
    if !hosts.is_empty() {
        list().remove(|x| hosts.iter().any(|h| h.trim() == x.host));
    }
}

/// The single saves that wait, for Save Data: `[{addr, title_id, user_id}]`.
pub(crate) fn view() -> Vec<Value> {
    list()
        .all
        .iter()
        .filter(|w| !w.share)
        .map(|w| json!({ "addr": w.host, "title_id": w.title_id, "user_id": w.user_id }))
        .collect()
}

/// Those of `all` to back up now: their console says what runs (`running`), and none of the titles
/// that write them does; one that failed waits a while. Each console is asked once.
fn due(
    all: &[Waiting],
    now: u64,
    running: &dyn Fn(&str) -> Option<BTreeSet<String>>,
) -> Vec<Waiting> {
    let mut asked = std::collections::BTreeMap::new();
    all.iter()
        .filter(|w| server::pending_due((w.tried_ms > 0).then_some(w.tried_ms), now))
        .filter(|w| {
            asked
                .entry(w.host.clone())
                .or_insert_with(|| running(&w.host))
                .as_ref()
                .is_some_and(|r| !w.apps.iter().any(|a| r.contains(&a.to_ascii_uppercase())))
        })
        .cloned()
        .collect()
}

fn back_up(w: &Waiting) -> Ended {
    if w.share {
        return server::run_closed(&w.host, &w.title_id);
    }
    match local::back_up_now(&w.host, &w.title_id, w.user_id, WhileRunning::Ask) {
        Ok(local::Now::Made { .. }) => Ended::Done,
        Ok(local::Now::Running { .. }) => Ended::Wait,
        Err(e) => Ended::Failed(e),
    }
}

/// One look at the saves that wait.
pub(crate) fn tick() {
    let all = list().all.clone();
    if all.is_empty() {
        return;
    }
    // A console that is busy, resting or not answering is asked again at the next look: a game
    // is never taken for closed because its PS5 went quiet.
    let running = |host: &str| {
        if local::console_busy(host) || crate::falls_asleep::resting(host) {
            return None;
        }
        server::running_titles(host).ok()
    };
    for w in due(&all, now_ms(), &running) {
        let end = back_up(&w);
        if let Ended::Failed(e) = &end {
            crate::log_warn!(
                "save backup: {} on {}, its game now closed: {e}",
                w.title_id,
                w.host
            );
        }
        if let Some(why) = list().ended(&w, end, now_ms()) {
            crate::alerts::tell(
                crate::alerts::What::BackupFailed,
                &w.host,
                &w.title_id,
                &why,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn waiting(host: &str, title: &str) -> Waiting {
        Waiting {
            host: host.into(),
            title_id: title.into(),
            user_id: 1,
            apps: vec![title.into()],
            ..Waiting::default()
        }
    }

    #[test]
    fn a_save_is_due_once_its_game_is_closed_and_the_console_says_so() {
        let mut emulated = waiting("a", "0100ABCD");
        emulated.apps = vec!["PPSA00010".into(), "PPSA00011".into()];
        let all = [
            waiting("a", "PPSA00001"),
            waiting("a", "PPSA00002"),
            emulated,
            waiting("off", "PPSA00001"),
        ];
        let asked = std::cell::RefCell::new(Vec::new());
        let running = |h: &str| {
            asked.borrow_mut().push(h.to_string());
            (h == "a").then(|| BTreeSet::from(["PPSA00001".to_string(), "PPSA00011".into()]))
        };
        assert_eq!(due(&all, 1, &running), [all[1].clone()]);
        assert_eq!(*asked.borrow(), ["a", "off"], "each console once");
        // Every game closed; the console that does not answer still waits.
        let none = |h: &str| (h == "a").then(BTreeSet::new);
        assert_eq!(due(&all, 1, &none), all[..3]);
    }

    #[test]
    fn what_waits_is_kept_across_a_restart_and_is_there_once() {
        let dir = crate::test_tmp::temp_path(format!("ps5upload-later-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(FILE);
        let mut l = List::open(Some(file.clone()));
        l.add(waiting("a", "PPSA00001")).unwrap();
        l.add(waiting("a", "PPSA00001")).unwrap();
        // The same title to the share is another backup.
        l.add(Waiting {
            share: true,
            ..waiting("a", "PPSA00001")
        })
        .unwrap();
        let mut l = List::open(Some(file.clone()));
        assert_eq!(l.all.len(), 2);
        let w = waiting("a", "PPSA00001");
        assert_eq!(l.ended(&w, Ended::Wait, 5), None);
        assert_eq!(l.all.len(), 2, "the game runs again: still waiting");
        assert_eq!(l.ended(&w, Ended::Done, 5), None);
        let l = List::open(Some(file));
        assert_eq!(l.all.len(), 1);
        assert!(l.all[0].share);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_backup_that_keeps_failing_is_given_up_but_not_for_a_ps5_that_is_away() {
        let mut l = List::open(None);
        let w = waiting("a", "PPSA00001");
        l.add(w.clone()).unwrap();
        for n in 1..20 {
            let gone = Ended::Failed("connection refused".into());
            assert_eq!(l.ended(&w, gone, n), None);
        }
        let none = |_: &str| Some(BTreeSet::new());
        assert!(due(&l.all, 60_000, &none).is_empty(), "tried just now");
        assert_eq!(due(&l.all, 19 + server::RETRY_MS, &none).len(), 1);
        for n in 1..TRIES {
            assert_eq!(
                l.ended(&w, Ended::Failed("no space".into()), n.into()),
                None
            );
        }
        assert_eq!(
            l.ended(&w, Ended::Failed("no space".into()), 9),
            Some("no space".into())
        );
        assert!(l.all.is_empty());
    }
}
