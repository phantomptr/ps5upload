//! Automations: work the engine does by itself at a time the person picked, with no window open.
//! "At 2:00, wake the PS5, install what waits, back up the saves, then put it to rest."
//!
//! - `GET    /api/automations` → `{automations: [{.., last, next_unix, running}]}`
//! - `POST   /api/automations` → a new one; `POST /api/automations/{id}` changes the fields given
//! - `POST   /api/automations/{id}/run` starts it now, `POST /api/automations/{id}/stop` stops it
//! - `DELETE /api/automations/{id}`
//!
//! What it never does, whatever its steps say:
//! - put a PS5 to rest while a game is open there, friends are in, or anything is still being
//!   copied or installed;
//! - carry on after a step that the ones behind it need (a PS5 that did not wake);
//! - run late by surprise: one that came due while the engine was off runs only within
//!   [`LATE_MAX`], and is recorded as missed otherwise.
//!
//! The steps are the engine's own routes, so an install here is the install the app makes.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::save_backup::Planned;
use axum::{
    extract::Path as UrlPath,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use jiff::{civil, tz::TimeZone, Timestamp};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const FILE: &str = "automations.json";
const MAX: usize = 30;
const TICK: Duration = Duration::from_secs(15);
/// How late one may still start (the engine was busy starting, the computer just woke).
const LATE_MAX: i64 = 30 * 60;
/// From rest to a helper that answers.
const WAKE_WAIT: Duration = Duration::from_secs(4 * 60);
/// The longest a queue or a backup is waited for: a night.
const WORK_WAIT: Duration = Duration::from_secs(10 * 3600);
/// How long Rest waits for something still being copied or installed.
const BUSY_WAIT: Duration = Duration::from_secs(3 * 3600);
/// Runs kept per automation.
const RUNS_KEPT: usize = 10;
/// Packages one folder step takes.
const FOLDER_MAX: usize = 200;

/// One thing it does, in the order given.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case")]
pub(crate) enum Step {
    /// Wakes the PS5 (and signs in, when Remote Play is paired) and waits for the helper.
    Wake,
    /// Installs the packages in this folder of the engine's computer that it has not yet
    /// installed there.
    InstallFolder { path: String },
    /// Runs what waits on the engine's queue for this PS5, paused items included.
    RunQueue,
    /// Backs up the saves that changed, the way Saves › Automatic backups is set up.
    BackUpSaves,
    /// Rest mode, when nothing on the PS5 stands against it.
    Rest,
}

/// When it runs, on the clock of `zone`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct When {
    /// `HH:MM`.
    pub time: String,
    /// 0 (Sunday) to 6; empty: every day.
    #[serde(default)]
    pub days: Vec<u8>,
    /// `YYYY-MM-DD`: that day only, then it switches itself off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    /// An IANA name (`America/Los_Angeles`): summer time is then right without anyone's help, and
    /// a NAS whose own clock is on UTC runs at the person's 2:00.
    pub zone: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Outcome {
    Done,
    Failed,
    Stopped,
    /// It came due while the engine was not running.
    Missed,
}

/// How one step went. `code` is for the client's words; `detail` a name, a count or a reason.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct StepResult {
    pub step: String,
    pub ok: bool,
    pub code: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Run {
    pub started_unix: i64,
    pub ended_unix: i64,
    pub outcome: Outcome,
    pub steps: Vec<StepResult>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Automation {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub console: String,
    pub when: When,
    pub steps: Vec<Step>,
    #[serde(default)]
    pub runs: Vec<Run>,
    /// Due times up to this one are dealt with (run, missed, or from before it was switched on).
    #[serde(default)]
    pub handled_unix: i64,
    /// Files an [`Step::InstallFolder`] installed: `path|size|mtime`.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub installed: BTreeSet<String>,
}

fn time_of(s: &str) -> Option<civil::Time> {
    let (h, m) = s.split_once(':')?;
    let two = |x: &str| {
        (x.len() == 2 && x.bytes().all(|b| b.is_ascii_digit()))
            .then(|| x.parse::<i8>().ok())
            .flatten()
    };
    civil::Time::new(two(h)?, two(m)?, 0, 0).ok()
}

impl When {
    fn check(&self) -> Result<(), Refused> {
        time_of(&self.time).ok_or(("time", "Enter a time like 02:00.".to_string()))?;
        TimeZone::get(&self.zone).map_err(|_| ("zone", "That time zone is not known.".into()))?;
        if self.days.iter().any(|d| *d > 6) {
            return Err(("days", "Days go from 0 (Sunday) to 6.".into()));
        }
        if let Some(d) = &self.date {
            d.parse::<civil::Date>()
                .map_err(|_| ("date", "Enter a day like 2026-12-31.".to_string()))?;
        }
        Ok(())
    }

    fn on(&self, day: civil::Date) -> bool {
        match &self.date {
            Some(d) => d.parse::<civil::Date>().is_ok_and(|d| d == day),
            None => {
                let wd = day.weekday().to_sunday_zero_offset() as u8;
                self.days.is_empty() || self.days.contains(&wd)
            }
        }
    }

    /// The due time on `day`. A time the clocks skip in spring is the moment after the gap; one
    /// that comes twice in autumn is the first of the two.
    fn at(&self, day: civil::Date, zone: &TimeZone) -> Option<i64> {
        let at = day.to_datetime(time_of(&self.time)?);
        Some(
            zone.to_ambiguous_zoned_datetime(at)
                .compatible()
                .ok()?
                .timestamp()
                .as_second(),
        )
    }

    /// The due times around `now`: the latest at or before it, and the next one after.
    fn around(&self, now: i64) -> (Option<i64>, Option<i64>) {
        let (Ok(zone), Ok(ts)) = (TimeZone::get(&self.zone), Timestamp::from_second(now)) else {
            return (None, None);
        };
        let today = zone.to_datetime(ts).date();
        if let Some(d) = &self.date {
            let at = d.parse().ok().and_then(|d| self.at(d, &zone));
            return match at {
                Some(t) if t <= now => (Some(t), None),
                other => (None, other),
            };
        }
        let day = |n: i64| {
            today
                .checked_add(jiff::Span::new().days(n))
                .ok()
                .filter(|d| self.on(*d))
                .and_then(|d| self.at(d, &zone))
        };
        let last = (0..=8).filter_map(|n| day(-n)).find(|t| *t <= now);
        let next = (0..=8).filter_map(day).find(|t| *t > now);
        (last, next)
    }
}

/// What the clock says about one automation.
#[derive(Debug, PartialEq, Eq)]
enum Due {
    No,
    Now(i64),
    /// It should have run then, and it is too late.
    Missed(i64),
}

/// What is done about it.
#[derive(Debug, PartialEq, Eq)]
enum Turn {
    No,
    Start(i64),
    /// It runs already: nothing more is owed for this time.
    Covered(i64),
    Missed(i64),
}

fn due(a: &Automation, now: i64) -> Due {
    if !a.enabled {
        return Due::No;
    }
    match a.when.around(now).0 {
        Some(t) if t > a.handled_unix => {
            if now - t <= LATE_MAX {
                Due::Now(t)
            } else {
                Due::Missed(t)
            }
        }
        _ => Due::No,
    }
}

type Refused = (&'static str, String);

/// The fields the settings send, each optional when changing one.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Input {
    name: Option<String>,
    enabled: Option<bool>,
    #[serde(alias = "addr", alias = "host")]
    console: Option<String>,
    when: Option<When>,
    steps: Option<Vec<Step>>,
    /// With `console`: the same PS5 at a new address, not another one.
    same_ps5: Option<bool>,
}

fn check_steps(steps: &[Step]) -> Result<(), Refused> {
    if steps.is_empty() {
        return Err(("steps", "Pick at least one thing to do.".into()));
    }
    if steps.len() > 12 {
        return Err(("steps", "At most 12 steps.".into()));
    }
    for s in steps {
        if let Step::InstallFolder { path } = s {
            if !Path::new(path.trim()).is_absolute() {
                return Err((
                    "folder",
                    "Pick a folder on the computer PS5Upload runs on.".into(),
                ));
            }
        }
    }
    Ok(())
}

pub(crate) struct Store {
    path: Option<PathBuf>,
    list: Mutex<Vec<Automation>>,
    /// Running now: the switch that stops it.
    running: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl Store {
    fn open(path: Option<PathBuf>) -> Self {
        let list = path
            .as_ref()
            .and_then(|p| crate::state_io::read_json("automations", p))
            .unwrap_or_default();
        Store {
            path,
            list: Mutex::new(list),
            running: Mutex::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Automation>> {
        self.list.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save(&self, list: &[Automation]) -> std::io::Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(list)?)?;
        std::fs::rename(&tmp, path)
    }

    /// Changes the list and saves it; a failed save changes nothing.
    fn edit<R>(
        &self,
        f: impl FnOnce(&mut Vec<Automation>) -> Result<R, Refused>,
    ) -> Result<R, Refused> {
        let mut list = self.lock();
        let mut next = list.clone();
        let r = f(&mut next)?;
        if next != *list {
            self.save(&next)
                .map_err(|e| ("disk", format!("Could not save it: {e}")))?;
            *list = next;
        }
        Ok(r)
    }

    /// Changes what is remembered about automation `id`. It holds while the engine runs even when it
    /// can't be saved (a full drive): forgotten, a run that is over would come due again at once.
    fn remember(&self, id: &str, f: impl FnOnce(&mut Automation)) {
        let mut list = self.lock();
        let before = list.clone();
        if let Some(a) = list.iter_mut().find(|a| a.id == id) {
            f(a);
        }
        if *list != before {
            if let Err(e) = self.save(&list) {
                crate::log_warn!("automations: what happened could not be saved: {e}");
            }
        }
    }

    fn put(&self, id: Option<&str>, inp: Input, now: i64) -> Result<Automation, Refused> {
        if let Some(w) = &inp.when {
            w.check()?;
        }
        if let Some(s) = &inp.steps {
            check_steps(s)?;
        }
        self.edit(|list| {
            let i = match id {
                Some(id) => list
                    .iter()
                    .position(|a| a.id == id)
                    .ok_or(("not_found", "That automation is gone.".to_string()))?,
                None => {
                    if list.len() >= MAX {
                        return Err(("too_many", format!("At most {MAX} are kept.")));
                    }
                    let need = |what: &'static str| (what, "Fill in every field.".to_string());
                    list.push(Automation {
                        id: uuid::Uuid::new_v4().simple().to_string(),
                        name: String::new(),
                        enabled: true,
                        console: inp.console.clone().ok_or_else(|| need("console"))?,
                        when: inp.when.clone().ok_or_else(|| need("time"))?,
                        steps: inp.steps.clone().ok_or_else(|| need("steps"))?,
                        runs: Vec::new(),
                        handled_unix: now,
                        installed: BTreeSet::new(),
                    });
                    list.len() - 1
                }
            };
            let a = &mut list[i];
            if let Some(n) = &inp.name {
                a.name = n.trim().chars().take(80).collect();
            }
            if let Some(c) = &inp.console {
                let c = ps5upload_core::events::console_host(c);
                if c != a.console && inp.same_ps5 != Some(true) {
                    // What is installed is on the PS5 it was for.
                    a.installed.clear();
                }
                a.console = c;
            }
            if a.console.is_empty() {
                return Err(("console", "Pick a PS5.".into()));
            }
            // A new time, or switched on again: what came due before now is not owed.
            let moved = inp.when.as_ref().is_some_and(|w| *w != a.when);
            let woken = inp.enabled == Some(true) && !a.enabled;
            if moved || woken {
                a.handled_unix = now;
            }
            if let Some(w) = inp.when {
                a.when = w;
            }
            if let Some(s) = inp.steps {
                a.steps = s;
            }
            if let Some(on) = inp.enabled {
                a.enabled = on;
            }
            Ok(a.clone())
        })
    }

    fn view(&self, now: i64) -> Value {
        let running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        let list: Vec<Value> = self
            .lock()
            .iter()
            .map(|a| {
                let mut v = json!(a);
                if let Some(o) = v.as_object_mut() {
                    o.remove("installed");
                    o.remove("handled_unix");
                    let next = a.enabled.then(|| a.when.around(now).1).flatten();
                    o.insert("next_unix".into(), json!(next));
                    o.insert("running".into(), json!(running.contains_key(&a.id)));
                }
                v
            })
            .collect();
        json!({ "automations": list })
    }

    /// Takes `a` to run it: None when it already runs, or another one does on the same PS5.
    fn claim(&self, a: &Automation) -> Option<Arc<AtomicBool>> {
        let list = self.lock();
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        let busy = list
            .iter()
            .any(|o| o.console == a.console && running.contains_key(&o.id));
        if busy {
            return None;
        }
        let stop = Arc::new(AtomicBool::new(false));
        running.insert(a.id.clone(), stop.clone());
        Some(stop)
    }

    fn runs_now(&self, id: &str) -> bool {
        self.running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(id)
    }

    /// What the clock asks for now. `waiting` holds the due times that found another automation
    /// busy with the same PS5: those get their turn when it ends, however late.
    fn turn(&self, a: &Automation, now: i64, waiting: &HashMap<String, i64>) -> Turn {
        match due(a, now) {
            Due::No => Turn::No,
            // Still at it when its next time comes: that is this run, not another, nor a miss.
            Due::Now(t) | Due::Missed(t) if self.runs_now(&a.id) => Turn::Covered(t),
            Due::Now(t) => Turn::Start(t),
            Due::Missed(t) if waiting.get(&a.id) == Some(&t) => Turn::Start(t),
            Due::Missed(t) => Turn::Missed(t),
        }
    }

    /// A run ended.
    fn record(&self, id: &str, run: Run, installed: BTreeSet<String>) {
        self.running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        self.note(id, run, installed);
    }

    /// Puts `run` in the list of what happened.
    fn note(&self, id: &str, run: Run, installed: BTreeSet<String>) {
        self.remember(id, |a| {
            a.installed.extend(installed);
            a.runs.insert(0, run);
            a.runs.truncate(RUNS_KEPT);
        });
    }

    /// A clock that was ahead for a while (another system on the same computer) marked a time to come
    /// as dealt with, and the run at that time was then skipped. Nothing after `now` is.
    fn clock_set_back(&self, id: &str, now: i64) {
        self.remember(id, |a| a.handled_unix = a.handled_unix.min(now));
    }

    /// Marks the due time `t` dealt with; a one-day automation is over.
    fn handled(&self, id: &str, t: i64) {
        self.remember(id, |a| {
            a.handled_unix = a.handled_unix.max(t);
            if a.when.date.is_some() {
                a.enabled = false;
            }
        });
    }
}

// ---- doing the steps ----

/// One item of the engine's queue.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Row {
    id: String,
    status: String,
    label: String,
    error: String,
    code: String,
    /// With `destructive_guard`: what the install would replace.
    replaces: String,
    /// The package on this computer, for an install of one.
    file: String,
}

impl Row {
    fn going(&self) -> bool {
        matches!(self.status.as_str(), "queued" | "running")
    }

    /// Trying again tomorrow would end the same way: the game is there already, and putting it
    /// on again could take something away. For the person to do by hand. Not when the PS5 could only
    /// not say whether the game is there: it may tomorrow.
    fn needs_a_person(&self) -> bool {
        self.code == "destructive_guard" && self.replaces != "unknown"
    }
}

/// [`World::in_use`], and `busy` while an item of the engine's queue still waits or runs there:
/// between two items nothing runs on the PS5 for a moment, and rest mode then stopped the rest.
fn why_awake(w: &dyn World, console: &str) -> Result<Option<(&'static str, String)>, String> {
    if let Some(why) = w.in_use(console)? {
        return Ok(Some(why));
    }
    let more = w.queue(console)?.iter().any(Row::going);
    Ok(more.then(|| ("busy", String::new())))
}

/// What the steps need of the world, so their order and their rules can be tested without a PS5.
trait World {
    fn awake(&self, console: &str) -> bool;
    fn wake(&self, console: &str) -> Result<(), String>;
    /// Why the PS5 must not go to rest now: a code, and a name to say with it.
    fn in_use(&self, console: &str) -> Result<Option<(&'static str, String)>, String>;
    fn rest(&self, console: &str) -> Result<(), String>;
    fn packages(&self, folder: &str) -> Result<Vec<(PathBuf, String)>, String>;
    /// Puts an install of `file` on the engine's queue: the item's id.
    fn queue_install(&self, console: &str, file: &Path) -> Result<String, String>;
    fn resume_queue(&self, console: &str) -> Result<(), String>;
    fn queue(&self, console: &str) -> Result<Vec<Row>, String>;
    fn back_up(&self, console: &str) -> Planned;
    fn sleep(&self, d: Duration);
    fn now(&self) -> Instant;
}

struct Job<'a> {
    w: &'a dyn World,
    console: &'a str,
    stop: &'a AtomicBool,
    /// What [`Automation::installed`] holds, and what this run adds.
    seen: BTreeSet<String>,
    added: BTreeSet<String>,
}

/// `Ok` or `Err`, each a code and a detail.
type Said = Result<(&'static str, String), (&'static str, String)>;

impl Job<'_> {
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// Looks every few seconds until `f` has an answer, the time is up, or someone stops it.
    fn until<T>(
        &self,
        limit: Duration,
        every: Duration,
        mut f: impl FnMut() -> Result<Option<T>, String>,
    ) -> Result<T, (&'static str, String)> {
        let start = self.w.now();
        let mut trouble = 0u32;
        loop {
            if self.stopped() {
                return Err(("stopped", String::new()));
            }
            match f() {
                Ok(Some(v)) => return Ok(v),
                Ok(None) => trouble = 0,
                // One read that failed is a busy moment; five minutes of them are not.
                Err(e) => {
                    trouble += 1;
                    if every * trouble > Duration::from_secs(300) {
                        return Err(("lost", e));
                    }
                }
            }
            if self.w.now().duration_since(start) >= limit {
                return Err(("too_long", String::new()));
            }
            self.w.sleep(every);
        }
    }

    fn step(&mut self, s: &Step) -> Said {
        match s {
            Step::Wake => {
                if self.w.awake(self.console) {
                    return Ok(("awake_already", String::new()));
                }
                self.w.wake(self.console).map_err(|e| ("no_wake", e))?;
                self.until(WAKE_WAIT, Duration::from_secs(5), || {
                    Ok(self.w.awake(self.console).then_some(()))
                })
                .map_err(|(c, d)| (if c == "too_long" { "no_wake" } else { c }, d))?;
                Ok(("awake", String::new()))
            }
            Step::InstallFolder { path } => {
                let files: Vec<_> = self
                    .w
                    .packages(path)
                    .map_err(|e| ("folder", e))?
                    .into_iter()
                    .filter(|(_, key)| !self.seen.contains(key))
                    .collect();
                if files.is_empty() {
                    return Ok(("nothing_new", String::new()));
                }
                let mut ids = HashMap::new();
                let mut refused = None;
                // What a run that ended early left on the queue is still to be installed: it is
                // followed now, not put there a second time.
                let waiting: HashMap<String, String> = self
                    .w
                    .queue(self.console)
                    .map_err(|e| ("lost", e))?
                    .into_iter()
                    .filter(|r| r.going() && !r.file.is_empty())
                    .map(|r| (r.file, r.id))
                    .collect();
                for (file, key) in files {
                    if let Some(id) = waiting.get(&*file.to_string_lossy()) {
                        ids.insert(id.clone(), key);
                        continue;
                    }
                    match self.w.queue_install(self.console, &file) {
                        Ok(id) => {
                            ids.insert(id, key);
                        }
                        Err(e) => {
                            refused = Some(e);
                            break;
                        }
                    }
                }
                let ends = self.follow(|id| ids.contains_key(id));
                // Stopped, or lost on the way: what is installed by now is remembered all the
                // same, or the next run would install it again.
                let known = match &ends {
                    Ok(rows) => rows.clone(),
                    Err(_) => self.w.queue(self.console).unwrap_or_default(),
                };
                for row in &known {
                    if row.status == "done" || row.needs_a_person() {
                        if let Some(key) = ids.get(&row.id) {
                            self.added.insert(key.clone());
                        }
                    }
                }
                let ends = ends?;
                match refused {
                    Some(e) => Err(("install", e)),
                    None => say_ends(&ends),
                }
            }
            Step::RunQueue => {
                let before = self.w.queue(self.console).map_err(|e| ("lost", e))?;
                let mine: BTreeSet<String> = before
                    .into_iter()
                    .filter(|r| r.going() || r.status == "paused")
                    .map(|r| r.id)
                    .collect();
                if mine.is_empty() {
                    return Ok(("nothing_waiting", String::new()));
                }
                self.w.resume_queue(self.console).map_err(|e| ("lost", e))?;
                say_ends(&self.follow(|id| mine.contains(id))?)
            }
            Step::BackUpSaves => {
                // Something still being installed is waited for, as Rest does: a backup that
                // looked at nothing is never called done.
                let end = self.until(BUSY_WAIT, Duration::from_secs(30), || {
                    Ok(match self.w.back_up(self.console) {
                        Planned::Later => None,
                        Planned::Done(n) => Some(Ok(n)),
                        Planned::Failed(why) => Some(Err(why)),
                    })
                })?;
                end.map(|n| ("backed_up", n.to_string()))
                    .map_err(|why| ("backup", why))
            }
            Step::Rest => {
                // Nothing left to rest: it went by itself.
                if !self.w.awake(self.console) {
                    return Ok(("resting_already", String::new()));
                }
                // Asked, and if it can't be told, left awake: never a guess.
                // Work that ends by itself is waited for: a PS5 still installing at night would
                // otherwise stay on until morning.
                let use_ = self.until(BUSY_WAIT, Duration::from_secs(30), || {
                    Ok(match why_awake(self.w, self.console) {
                        Err(e) => Some(Some(("left_awake", e))),
                        Ok(Some(("busy", _))) => None,
                        other => Some(other.unwrap_or_default()),
                    })
                });
                match use_ {
                    Ok(None) => {}
                    Ok(Some(left)) => return Ok(left),
                    Err(("too_long", _)) => return Ok(("busy", String::new())),
                    Err(e) => return Err(e),
                }
                self.w.rest(self.console).map_err(|e| ("no_rest", e))?;
                Ok(("resting", String::new()))
            }
        }
    }

    /// Waits until none of the items `mine` picks is waiting or running, and returns their ends.
    fn follow(&self, mine: impl Fn(&str) -> bool) -> Result<Vec<Row>, (&'static str, String)> {
        self.until(WORK_WAIT, Duration::from_secs(5), || {
            let all: Vec<_> = self
                .w
                .queue(self.console)?
                .into_iter()
                .filter(|r| mine(&r.id))
                .collect();
            Ok((!all.iter().any(Row::going)).then_some(all))
        })
    }
}

/// How a set of queue items ended: a count, or the first that failed.
fn say_ends(ends: &[Row]) -> Said {
    let done = ends.iter().filter(|e| e.status == "done").count();
    match ends.iter().find(|e| e.status != "done") {
        None => Ok(("installed", done.to_string())),
        Some(bad) => Err((
            "some_failed",
            format!("{done}/{}: {}: {}", ends.len(), bad.label, bad.error)
                .trim_end_matches(": ")
                .to_string(),
        )),
    }
}

fn step_name(s: &Step) -> &'static str {
    match s {
        Step::Wake => "wake",
        Step::InstallFolder { .. } => "install_folder",
        Step::RunQueue => "run_queue",
        Step::BackUpSaves => "back_up_saves",
        Step::Rest => "rest",
    }
}

/// Runs the steps in order. One that fails is noted and the rest still run, except after a PS5
/// that did not wake, or once someone stopped it: rest mode at the end of a night matters more
/// when an install failed, not less.
fn run_steps(job: &mut Job, steps: &[Step]) -> (Outcome, Vec<StepResult>) {
    let mut out = Vec::new();
    let mut outcome = Outcome::Done;
    for s in steps {
        let r = if job.stopped() {
            Err(("stopped", String::new()))
        } else {
            job.step(s)
        };
        let (ok, (code, detail)) = match r {
            Ok(v) => (true, v),
            Err(v) => (false, v),
        };
        out.push(StepResult {
            step: step_name(s).into(),
            ok,
            code: code.into(),
            detail,
        });
        if ok {
            continue;
        }
        if code == "stopped" {
            return (Outcome::Stopped, out);
        }
        outcome = Outcome::Failed;
        if *s == Step::Wake {
            break;
        }
    }
    (outcome, out)
}

// ---- the real world ----

struct Live;

/// Wakes `console` and signs its user in, for whoever asks outside an automation.
pub(crate) fn wake_now(console: &str) -> Result<(), String> {
    Live.wake(console)
}

/// Puts `console` in rest mode, unless it is in use: the rule every automation follows.
pub(crate) fn rest_now(console: &str) -> Result<(), String> {
    match why_awake(&Live, console)? {
        Some((why, what)) => Err(format!("left on, it is in use ({why} {what})")),
        None => Live.rest(console),
    }
}

fn v_str(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or_default().to_string()
}

impl World for Live {
    fn awake(&self, console: &str) -> bool {
        crate::save_backup::get(&format!(
            "/api/ps5/status?addr={}",
            crate::save_backup::enc(console)
        ))
        .is_ok()
            // Its helper answers for a while after it was sent to rest.
            && !crate::falls_asleep::resting(console)
    }

    fn wake(&self, console: &str) -> Result<(), String> {
        // Signed in, the PS5 stays on; a plain wake goes back to rest after a few minutes.
        let r = crate::save_backup::post("/api/ps5/power/wake-login", json!({ "host": console }));
        r.map(drop)
    }

    fn in_use(&self, console: &str) -> Result<Option<(&'static str, String)>, String> {
        let friends = crate::join::friends_playing(console);
        if let Some(f) = friends.first() {
            return Ok(Some(("friends_playing", f.clone())));
        }
        let list =
            ps5upload_core::process_mgr::process_list(console).map_err(|e| format!("{e:#}"))?;
        // An open game counts when it is paused too: rest mode keeps it, but whoever plays on the
        // TV right now would see the picture go.
        if let Some(p) = list.processes.iter().find(|p| p.kind == "app") {
            return Ok(Some(("game_open", p.title_id.clone())));
        }
        if crate::save_backup::console_busy(console) {
            return Ok(Some(("busy", String::new())));
        }
        Ok(None)
    }

    fn rest(&self, console: &str) -> Result<(), String> {
        crate::save_backup::post(
            "/api/ps5/power/control",
            json!({ "addr": console, "action": "standby" }),
        )
        .map(drop)
    }

    fn packages(&self, folder: &str) -> Result<Vec<(PathBuf, String)>, String> {
        packages_in(Path::new(folder.trim()))
    }

    fn queue_install(&self, console: &str, file: &Path) -> Result<String, String> {
        let r = crate::save_backup::post(
            "/api/queue",
            json!({
                "console": console,
                "kind": "install",
                "label": file.file_name().map(|n| n.to_string_lossy().into_owned()),
                "request": { "source": { "host_file": file.to_string_lossy() } },
            }),
        )?;
        Ok(v_str(&r, "id"))
    }

    fn resume_queue(&self, console: &str) -> Result<(), String> {
        for row in self.queue(console)? {
            if row.status == "paused" {
                crate::save_backup::post(&format!("/api/queue/{}/resume", row.id), json!({}))?;
            }
        }
        Ok(())
    }

    fn queue(&self, console: &str) -> Result<Vec<Row>, String> {
        let v = crate::save_backup::get(&format!(
            "/api/queue?console={}",
            crate::save_backup::enc(console)
        ))?;
        Ok(v["items"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|i| Row {
                id: v_str(i, "id"),
                status: v_str(i, "status"),
                label: v_str(i, "label"),
                error: v_str(i, "error"),
                code: v_str(i, "code"),
                replaces: v_str(i, "replaces"),
                file: v_str(&i["request"]["source"], "host_file"),
            })
            .collect())
    }

    fn back_up(&self, console: &str) -> Planned {
        crate::save_backup::run_planned(&ps5upload_core::events::console_host(console))
    }

    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }

    fn now(&self) -> Instant {
        Instant::now()
    }
}

/// The packages right in `folder`, by name, each with the key it is remembered by. One changed in
/// the last minute may still be arriving: it waits for the next run.
fn packages_in(folder: &Path) -> Result<Vec<(PathBuf, String)>, String> {
    let rd = std::fs::read_dir(folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    let mut out = Vec::new();
    for e in rd.flatten() {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        let is_pkg = path
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("pkg"));
        if !is_pkg || name.starts_with('.') {
            continue;
        }
        let Ok(m) = std::fs::metadata(&path) else {
            continue;
        };
        let modified = m.modified().ok();
        let fresh = modified
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|d| d < Duration::from_secs(60));
        if !m.is_file() || fresh {
            continue;
        }
        let secs = modified
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_secs());
        out.push((path, format!("{name}|{}|{secs}", m.len())));
    }
    out.sort();
    out.truncate(FOLDER_MAX);
    Ok(out)
}

fn store() -> &'static Store {
    static S: OnceLock<Store> = OnceLock::new();
    S.get_or_init(|| {
        let path = if cfg!(test) {
            None
        } else {
            ps5upload_core::state_dir::state_dir().map(|d| d.join(FILE))
        };
        Store::open(path)
    })
}

fn now_unix() -> i64 {
    (crate::now_ms() / 1000) as i64
}

/// Runs `a` on a thread of its own. False when it, or another one for that PS5, already runs.
fn start(a: Automation) -> bool {
    let Some(stop) = store().claim(&a) else {
        return false;
    };
    let id = a.id.clone();
    let spawned = std::thread::Builder::new()
        .name("automation".into())
        .spawn(move || {
            crate::log_info!("automations: {} on {} starts", a.id, a.console);
            let started_unix = now_unix();
            let mut job = Job {
                w: &Live,
                console: &a.console,
                stop: &stop,
                seen: a.installed.clone(),
                added: BTreeSet::new(),
            };
            let (outcome, steps) = run_steps(&mut job, &a.steps);
            let added = std::mem::take(&mut job.added);
            for s in &steps {
                crate::log_info!("automations: {}: {} {}", a.id, s.step, s.code);
            }
            tell(&a, outcome, &steps);
            store().record(
                &a.id,
                Run {
                    started_unix,
                    ended_unix: now_unix(),
                    outcome,
                    steps,
                },
                added,
            );
        });
    if spawned.is_err() {
        store()
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }
    spawned.is_ok()
}

fn tell(a: &Automation, outcome: Outcome, steps: &[StepResult]) {
    use crate::alerts::{tell, What};
    match outcome {
        Outcome::Done => tell(What::AutomationDone, &a.console, &a.name, ""),
        Outcome::Failed => {
            let why = steps
                .iter()
                .find(|s| !s.ok)
                // The codes whose detail is a name, a count or a reason a person can use. The
                // others' is for the log: the message says that it stopped, the app says why.
                .filter(|s| matches!(s.code.as_str(), "some_failed" | "folder" | "backup"))
                .map(|s| s.detail.clone())
                .unwrap_or_default();
            tell(What::AutomationFailed, &a.console, &a.name, &why);
        }
        Outcome::Stopped | Outcome::Missed => {}
    }
}

/// The clock: looks at every automation a few times a minute for as long as the engine runs.
pub(crate) fn spawn() {
    let _ = std::thread::Builder::new()
        .name("automations".into())
        .spawn(|| {
            let mut waiting: HashMap<String, i64> = HashMap::new();
            loop {
                std::thread::sleep(TICK);
                let now = now_unix();
                let list = store().lock().clone();
                waiting.retain(|id, _| list.iter().any(|a| a.id == *id));
                for mut a in list {
                    if a.handled_unix > now {
                        store().clock_set_back(&a.id, now);
                        a.handled_unix = now;
                    }
                    match store().turn(&a, now, &waiting) {
                        Turn::No => {}
                        Turn::Covered(t) => store().handled(&a.id, t),
                        Turn::Start(t) => {
                            let id = a.id.clone();
                            if start(a) {
                                waiting.remove(&id);
                                store().handled(&id, t);
                            } else {
                                // Another one is busy with that PS5: this one is next.
                                waiting.insert(id, t);
                            }
                        }
                        Turn::Missed(t) => {
                            store().handled(&a.id, t);
                            store().note(
                                &a.id,
                                Run {
                                    started_unix: t,
                                    ended_unix: now,
                                    outcome: Outcome::Missed,
                                    steps: Vec::new(),
                                },
                                BTreeSet::new(),
                            );
                            crate::log_info!(
                                "automations: {} was due while the engine was off",
                                a.id
                            );
                        }
                    }
                }
            }
        });
}

// ---- the API ----

fn refused((code, message): Refused) -> Response {
    let status = match code {
        "not_found" => StatusCode::NOT_FOUND,
        "busy" => StatusCode::CONFLICT,
        "disk" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_REQUEST,
    };
    (status, Json(json!({ "error": message, "code": code }))).into_response()
}

pub async fn get_list() -> Response {
    Json(store().view(now_unix())).into_response()
}

pub async fn post_add(Json(inp): Json<Input>) -> Response {
    match store().put(None, inp, now_unix()) {
        Ok(a) => Json(a).into_response(),
        Err(e) => refused(e),
    }
}

pub async fn post_change(UrlPath(id): UrlPath<String>, Json(inp): Json<Input>) -> Response {
    match store().put(Some(&id), inp, now_unix()) {
        Ok(a) => Json(a).into_response(),
        Err(e) => refused(e),
    }
}

pub async fn delete_one(UrlPath(id): UrlPath<String>) -> Response {
    let gone = store().edit(|list| {
        let n = list.len();
        list.retain(|a| a.id != id);
        if list.len() == n {
            return Err(("not_found", "That automation is gone.".into()));
        }
        Ok(())
    });
    match gone {
        Ok(()) => {
            stop(&id);
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => refused(e),
    }
}

fn stop(id: &str) -> bool {
    store()
        .running
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(id)
        .map(|s| s.store(true, Ordering::SeqCst))
        .is_some()
}

pub async fn post_run(UrlPath(id): UrlPath<String>) -> Response {
    let found = store().lock().iter().find(|a| a.id == id).cloned();
    match found {
        None => refused(("not_found", "That automation is gone.".into())),
        Some(a) => {
            if start(a) {
                return Json(json!({ "ok": true })).into_response();
            }
            refused((
                "busy",
                "An automation is already running for this PS5.".into(),
            ))
        }
    }
}

/// Stops it after what it is doing now: an install under way is finished, not cut off.
pub async fn post_stop(UrlPath(id): UrlPath<String>) -> Response {
    Json(json!({ "stopping": stop(&id) })).into_response()
}

#[cfg(test)]
#[path = "automations_tests.rs"]
mod tests;
