//! The PS5's own log of finished game sessions (#1433). `play_history` keeps one total per game
//! and day, which says what was played in a year only from the day this app first read it. The
//! PS5's system log holds every finished session one by one, for as long as it keeps them: which
//! game, when it ended, how long it was in front, and which of the PS5's users were in it. So a
//! year can be counted from before this app was there, and for one user.
//!
//! Read with every reading of the play time (the helper's `play_sessions`, newest first, until
//! one that is already kept), and kept per PS5 (its own id) in `play-sessions.json` of the state
//! folder, so sessions stay after the PS5 has dropped them: those of the last three years, 20,000
//! of a PS5 at most.
//!
//! How far back a PS5's log reaches is not known: one console had every session since it was set
//! up, another only weeks. So beside the sessions the file keeps the times they are complete for
//! (`runs`): from the oldest row the log had when it was read, until the last reading that found a
//! session it already knew. A reading that knows none of the log's rows starts a new run: what was
//! played between the two may be missing, and an answer says so (`gaps`). Nothing is guessed.
//!
//! Who played what and when stays in that file. A log line and the bug report's summary hold
//! counts and days, never a game, a user or a list.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use ps5upload_core::activity::{ActivityDbQueryResponse, PlaySession};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::play_history::{Totals, DAY_SECS};
use crate::save_backup as local;

const FILE: &str = "play-sessions.json";
/// Sessions that ended longer ago are dropped.
const KEEP: i64 = 3 * 366 * DAY_SECS;
/// The most kept of one PS5, some 3 MiB of the file; the oldest go first.
const MAX_KEPT: usize = 20_000;
const MAX_RUNS: usize = 64;
/// The rows of the log looked at first. Where one of them is already kept, that is the reading.
const FIRST_ROWS: u32 = 64;
/// One console's log was reported to hold 3,500 such rows, four pages. Never more than this.
const MAX_PAGES: u32 = 40;
/// No PS5 logged a session before 2020, ...
const EARLIEST: i64 = 1_577_836_800;
/// ... or after 2100 (a number that is no date at all).
const LATEST: i64 = 4_102_444_800;
/// A console's clock may run ahead of this computer's, but not by days.
const AHEAD: i64 = 2 * DAY_SECS;
/// No session was in front for longer.
const LONGEST: u64 = 366 * 86_400;
/// From year 1 to 1970, in seconds: the PS5's own clock counts microseconds from year 1.
const YEAR_ONE: i128 = 62_135_596_800;
/// The users of one PS5 an answer lists at most (a PS5 has 16).
const MAX_USERS: usize = 16;

/// One finished session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Session {
    /// Its id in the PS5's log (digits); empty when the log gave none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    id: String,
    title: String,
    /// When it ended (unix seconds), by the PS5's clock.
    end: i64,
    /// Seconds in the foreground.
    secs: u64,
    /// The PS5's users in it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    users: Vec<u32>,
}

/// What tells two sessions apart: the id with the game and the seconds, so an id that turned out
/// not to be one of a kind still cannot join two sessions; without an id, when it ended.
type Key = (String, String, u64, i64);

impl Session {
    /// When it began, as far as its id says (microseconds on the PS5's own clock): only a moment
    /// that fits its end and its seconds.
    fn start(&self) -> Option<i64> {
        let start = i64::try_from(self.id.parse::<i128>().ok()? / 1_000_000 - YEAR_ONE).ok()?;
        (start >= EARLIEST && start + self.secs as i64 <= self.end + 60).then_some(start)
    }

    fn key(&self) -> Key {
        let end = if self.id.is_empty() { self.end } else { 0 };
        (self.id.clone(), self.title.clone(), self.secs, end)
    }
}

/// What is kept of one PS5.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Console {
    /// Oldest first.
    #[serde(default)]
    sessions: Vec<Session>,
    /// The times the sessions are complete for, oldest first: from the end of the oldest session
    /// the PS5's log had (its clock), until the last reading that went on from it (this
    /// computer's clock).
    #[serde(default)]
    runs: Vec<(i64, i64)>,
    /// The games' names as the PS5 last gave them, for when a game is gone from it.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    names: BTreeMap<String, String>,
    /// The PS5's firmware, when it was known at a reading (for the bug report's summary).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    firmware: Option<String>,
    /// Sessions of the last reading whose day could not be read: they are not kept.
    #[serde(default, skip_serializing_if = "is_zero")]
    undated: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

#[derive(Default, Serialize, Deserialize)]
struct Kept {
    #[serde(default)]
    consoles: BTreeMap<String, Console>,
}

// ── what the log says, read ─────────────────────────────────────────────

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let (era, yoe) = (y.div_euclid(400), y.rem_euclid(400));
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

fn days_in(y: i64, m: i64) -> i64 {
    match m {
        2 if y % 4 == 0 && (y % 100 != 0 || y % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

fn digits(s: &[u8]) -> Option<i64> {
    (!s.is_empty() && s.len() <= 9 && s.iter().all(u8::is_ascii_digit))
        .then(|| s.iter().fold(0, |n, b| n * 10 + i64::from(b - b'0')))
}

/// A number that is a moment: seconds, milliseconds or microseconds since 1970, or the PS5's own
/// microseconds since year 1. They are far enough apart to tell by size.
fn number_secs(text: &str) -> Option<i64> {
    let n: i128 = text.parse().ok()?;
    [n, n / 1000, n / 1_000_000, n / 1_000_000 - YEAR_ONE]
        .into_iter()
        .find(|s| (i128::from(EARLIEST)..i128::from(LATEST)).contains(s))
        .map(|s| s as i64)
}

/// The moment a log's date names (unix seconds), in the forms a log may write one: a number (see
/// [`number_secs`], also with a fraction), or `2026-09-11 18:22:05.123` with `T` or a blank before
/// the time, slashes in the day, the time and its parts left out from the end, and `Z` or an
/// offset after it. Without an offset it is taken as UTC. None for anything else: a day is never
/// guessed.
fn date_secs(text: &str) -> Option<i64> {
    let t = text.trim().as_bytes();
    if t.is_empty() || t.len() > 40 {
        return None;
    }
    if t.iter().all(u8::is_ascii_digit) {
        return number_secs(text.trim());
    }
    // A number with a fraction: its whole part.
    if let Some((whole, part)) = text.trim().split_once('.') {
        if !part.is_empty()
            && [whole, part]
                .iter()
                .all(|n| n.bytes().all(|b| b.is_ascii_digit()))
        {
            return (!whole.is_empty()).then(|| number_secs(whole)).flatten();
        }
    }
    if t.len() < 10 || !matches!(t[4], b'-' | b'/') || t[7] != t[4] {
        return None;
    }
    let (y, m, d) = (digits(&t[..4])?, digits(&t[5..7])?, digits(&t[8..10])?);
    if !(1..=12).contains(&m) || !(1..=days_in(y, m)).contains(&d) {
        return None;
    }
    let mut secs = days_from_civil(y, m, d) * DAY_SECS;
    let mut rest = &t[10..];
    if let [b'T' | b't' | b' ' | b'_', time @ ..] = rest {
        if time.len() < 5 || time[2] != b':' {
            return None;
        }
        let (h, min) = (digits(&time[..2])?, digits(&time[3..5])?);
        let (mut s, mut used) = (0, 5);
        if time.get(5) == Some(&b':') {
            s = digits(time.get(6..8)?)?;
            used = 8;
            if matches!(time.get(8), Some(b'.' | b',')) {
                let parts = time[9..].iter().take_while(|b| b.is_ascii_digit()).count();
                if parts == 0 {
                    return None;
                }
                used = 9 + parts;
            }
        }
        if h > 23 || min > 59 || s > 60 {
            return None;
        }
        secs += h * 3600 + min * 60 + s.min(59);
        rest = &time[used..];
    }
    while let [b' ', more @ ..] = rest {
        rest = more;
    }
    match rest {
        [] | [b'Z' | b'z'] => {}
        [sign @ (b'+' | b'-'), off @ ..] => {
            let (h, min) = match off.len() {
                2 => (digits(off)?, 0),
                4 => (digits(&off[..2])?, digits(&off[2..])?),
                5 if off[2] == b':' => (digits(&off[..2])?, digits(&off[3..])?),
                _ => return None,
            };
            if h > 14 || min > 59 {
                return None;
            }
            let east = h * 3600 + min * 60;
            secs -= if *sign == b'+' { east } else { -east };
        }
        _ => return None,
    }
    Some(secs)
}

/// One of the PS5's users from the log's text: a number, or `0x…`. 0 and -1 (also as 4294967295)
/// stand for nobody.
fn user_of(raw: &str) -> Option<u32> {
    let raw = raw.trim();
    let n = match raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
        Some(hex) => i64::from_str_radix(hex, 16).ok()?,
        None => raw.parse::<i64>().ok()?,
    };
    u32::try_from(n).ok().filter(|u| *u != 0 && *u != u32::MAX)
}

/// A row of the helper's answer, read.
#[derive(Debug, PartialEq)]
enum Row {
    Session(Session),
    /// A game's session whose day cannot be read.
    Undated,
    /// Not a game's: the helper leaves those out itself, an older or other one may not.
    NoGame,
}

/// `at`: now, by this computer's clock (a session cannot have ended much later).
fn row_of(row: &PlaySession, at: i64) -> Row {
    let title = row.title_id.trim();
    if !crate::looks_like_title_id(title) || title.starts_with("NPXS") {
        return Row::NoGame;
    }
    let id = row.app_session_id.trim();
    let id = if !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit()) {
        id
    } else {
        ""
    };
    let secs = u64::try_from(row.fg_seconds)
        .ok()
        .filter(|s| *s <= LONGEST)
        .unwrap_or(0);
    // The row's own day; without one the id, which looks like the session's start on the PS5's
    // own clock: only a moment a PS5 can have logged is taken from it.
    let end = date_secs(&row.created_date).or_else(|| {
        let start = id.parse::<i128>().ok()? / 1_000_000 - YEAR_ONE;
        Some(i64::try_from(start).ok()? + secs as i64)
    });
    let Some(end) = end.filter(|e| (EARLIEST..=at + AHEAD).contains(e)) else {
        return Row::Undated;
    };
    let mut users: Vec<u32> = row.users.iter().filter_map(|u| user_of(u)).collect();
    users.sort_unstable();
    users.dedup();
    users.truncate(4);
    Row::Session(Session {
        id: id.to_string(),
        title: title.to_string(),
        end,
        secs,
        users,
    })
}

// ── reading the PS5's log ───────────────────────────────────────────────

/// One reading: the log's rows from the newest down, as far as it had to go.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Reading {
    /// Newest first, sessions without seconds among them.
    rows: Vec<Session>,
    undated: u32,
    /// Sessions the helper listed.
    received: u32,
    pages: u32,
    not_games: u32,
    unreadable: u32,
    /// Read down to the oldest row the PS5 has (false: stopped at a session already kept).
    whole: bool,
    /// The log has a day for each session, and so many of its user columns; None: not said.
    has_date: Option<bool>,
    user_columns: Option<u32>,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Asked {
    Read(Reading),
    /// The helper does not know the question: an older one. Its own words.
    Older(String),
    Failed(String),
}

/// Reads the PS5's log through `query` (the helper's answer to a `play_sessions…` question): the
/// newest rows first, then page by page down, until a session in `known` or the log's end. A
/// reading that broke off on the way is no reading: half of one, kept, would look like all of it
/// the next time.
fn ask(
    known: &BTreeSet<Key>,
    at: i64,
    query: &mut dyn FnMut(&str) -> Result<ActivityDbQueryResponse, String>,
) -> Asked {
    let mut r = Reading::default();
    let mut before: Option<i64> = None;
    while r.pages < MAX_PAGES {
        let question = match before {
            None => format!("play_sessions:0:{FIRST_ROWS}"),
            Some(row) => format!("play_sessions:{row}"),
        };
        let page = match query(&question) {
            Ok(page) => page,
            Err(e) => return Asked::Failed(e),
        };
        if let Some(e) = page.error.filter(|e| !e.trim().is_empty()) {
            return match (r.pages, e.contains("unknown query")) {
                (0, true) => Asked::Older(e),
                _ => Asked::Failed(e),
            };
        }
        let Some(sessions) = page.sessions else {
            return Asked::Older("no sessions in the answer".to_string());
        };
        r.pages += 1;
        r.received += sessions.len() as u32;
        r.not_games += page.not_games.unwrap_or(0);
        r.unreadable += page.unreadable.unwrap_or(0);
        r.has_date = page.has_date.or(r.has_date);
        r.user_columns = page.user_columns.or(r.user_columns);
        let mut joined = false;
        for row in &sessions {
            match row_of(row, at) {
                Row::Session(s) => {
                    joined |= known.contains(&s.key());
                    r.rows.push(s);
                }
                Row::Undated => r.undated += 1,
                Row::NoGame => r.not_games += 1,
            }
        }
        if joined {
            return Asked::Read(r);
        }
        if page.more != Some(true) {
            r.whole = true;
            return Asked::Read(r);
        }
        match page.next {
            Some(next) if next > 0 && before.is_none_or(|b| next < b) => before = Some(next),
            _ => return Asked::Failed("the helper's pages do not go on".to_string()),
        }
    }
    Asked::Failed(format!("more than {MAX_PAGES} pages of sessions"))
}

// ── keeping ─────────────────────────────────────────────────────────────

/// Drops what is too old or too much, and keeps `runs` true to what is left.
fn prune(c: &mut Console, at: i64) {
    c.sessions
        .sort_by(|a, b| (a.end, &a.title, &a.id).cmp(&(b.end, &b.title, &b.id)));
    let mut floor = at - KEEP;
    if c.sessions.len() > MAX_KEPT {
        // Nothing that ended when the newest dropped one did, or before, is kept.
        floor = floor.max(c.sessions[c.sessions.len() - MAX_KEPT - 1].end + 1);
    }
    c.sessions.retain(|s| s.end >= floor);
    c.runs.retain(|(_, to)| *to >= floor);
    for run in &mut c.runs {
        run.0 = run.0.max(floor);
    }
    if c.runs.len() > MAX_RUNS {
        c.runs.drain(..c.runs.len() - MAX_RUNS);
    }
    let titles: BTreeSet<&str> = c.sessions.iter().map(|s| s.title.as_str()).collect();
    c.names.retain(|title, _| titles.contains(title.as_str()));
}

/// A log whose oldest session ended at `oldest` goes on from a run read until `read`: it reaches
/// back to before that reading. By more than a day, so neither a clock that is off nor a day read
/// in another time zone makes two runs one.
fn goes_on(oldest: i64, read: i64) -> bool {
    oldest.saturating_add(DAY_SECS) <= read
}

/// What a reading added.
#[derive(Debug, Default, PartialEq)]
struct Merged {
    new: usize,
    /// A new run began: none of the log's sessions was kept already.
    began: bool,
}

/// Takes a reading in: its sessions that are not kept yet (never one twice), and what it says of
/// the time they are complete for.
fn merge(c: &mut Console, r: &Reading, at: i64) -> Merged {
    let mut have: HashMap<Key, usize> = c
        .sessions
        .iter()
        .enumerate()
        .map(|(i, s)| (s.key(), i))
        .collect();
    let joined = r.rows.iter().any(|s| have.contains_key(&s.key()));
    // It stopped at a session that is no longer kept (another reading pruned in between): the next
    // one starts over.
    if !joined && !r.whole {
        return Merged::default();
    }
    let floor = at - KEEP;
    let mut out = Merged::default();
    for s in r.rows.iter().rev() {
        match have.get(&s.key()) {
            Some(&i) => {
                // The same session read again: its day as it is read now, and who played when
                // that was not known.
                let kept = &mut c.sessions[i];
                kept.end = s.end;
                if kept.users.is_empty() {
                    kept.users.clone_from(&s.users);
                }
            }
            None if s.secs > 0 && s.end >= floor => {
                have.insert(s.key(), c.sessions.len());
                c.sessions.push(s.clone());
                out.new += 1;
            }
            None => {}
        }
    }
    // The oldest session the log has now.
    let oldest = r.rows.iter().map(|s| s.end).min();
    match c.runs.last_mut() {
        // It goes on from what is kept: one of the log's sessions is, or the log reaches back to
        // before the last reading (by more than a day, as the PS5's clock is not this
        // computer's), so nothing after that reading can have been dropped unread.
        Some(run) if joined || oldest.is_some_and(|o| goes_on(o, run.1)) => run.1 = run.1.max(at),
        _ => {
            // With a session already kept and no run to go on from (a file from elsewhere): from
            // the oldest kept.
            let kept = c.sessions.iter().map(|s| s.end).min();
            let from = if joined {
                oldest.min(kept).or(kept)
            } else {
                oldest
            };
            if let Some(from) = from {
                c.runs.push((from.min(at), at));
                out.began = !joined;
            }
        }
    }
    c.undated = r.undated;
    prune(c, at);
    out
}

// ── what a time was played ──────────────────────────────────────────────

/// What the kept sessions say of a time.
#[derive(Debug, PartialEq)]
pub(crate) struct Played {
    /// Counted from here (unix seconds): the start asked for, or where the sessions begin.
    pub since: i64,
    /// Every session of the time asked about is in it.
    pub whole: bool,
    /// After `since` there are times the PS5's log was not read for: sessions may be missing.
    pub gaps: bool,
    /// How much of the time asked about the sessions are not known to be complete for, in seconds.
    pub unknown: i64,
    /// Seconds per game.
    pub secs: Totals,
    /// The same for each of the PS5's users a session names, the one who played most first. A
    /// session two played counts for both.
    pub users: Vec<(u32, Totals)>,
}

/// What was played from `from` until `to` (now when None), as far as the sessions say. `at`: now.
/// None when they say nothing of that time.
pub(crate) fn played(c: &Console, from: i64, to: Option<i64>, at: i64) -> Option<Played> {
    let end = to.map_or(at, |t| t.min(at));
    // The runs, as one where one goes on into the next, and what of each lies in that time.
    let mut runs = c.runs.clone();
    runs.sort_unstable();
    let mut known: Vec<(i64, i64)> = Vec::new();
    for (f, t) in runs {
        match known.last_mut() {
            Some(last) if goes_on(f, last.1) => last.1 = last.1.max(t),
            _ => known.push((f, t)),
        }
    }
    let known: Vec<(i64, i64)> = known
        .into_iter()
        .filter_map(|(f, t)| {
            let (a, b) = (f.max(from), t.min(end));
            (a < b).then_some((a, b))
        })
        .collect();
    let (since, last) = (known.first()?.0, known.last()?.1);
    let until = to.unwrap_or(i64::MAX);
    let mut secs = Totals::new();
    let mut users: BTreeMap<u32, Totals> = BTreeMap::new();
    for s in c
        .sessions
        .iter()
        .filter(|s| (since..until).contains(&s.end))
    {
        *secs.entry(s.title.clone()).or_default() += s.secs;
        for user in &s.users {
            *users
                .entry(*user)
                .or_default()
                .entry(s.title.clone())
                .or_default() += s.secs;
        }
    }
    let mut users: Vec<(u32, Totals)> = users.into_iter().collect();
    users.sort_by_key(|(id, t)| (std::cmp::Reverse(t.values().sum::<u64>()), *id));
    users.truncate(MAX_USERS);
    Some(Played {
        since,
        whole: known.len() == 1 && since == from && last >= end,
        gaps: known.len() > 1 || last < end,
        // Two runs less than a day apart may lie over each other: no moment is counted twice.
        unknown: (end - from)
            - known
                .iter()
                .scan(i64::MIN, |reach, &(a, b)| {
                    let part = (b - a.max(*reach)).max(0);
                    *reach = (*reach).max(b);
                    Some(part)
                })
                .sum::<i64>(),
        secs,
        users,
    })
}

impl Console {
    /// The name the PS5 last gave a game that has sessions here.
    pub(crate) fn name(&self, title: &str) -> Option<&str> {
        self.names.get(title).map(String::as_str)
    }

    /// The sessions [`played`] counts for a time, oldest first: those that ended from `since` and
    /// before `to`.
    pub(crate) fn listed(&self, since: i64, to: Option<i64>) -> Vec<Value> {
        let until = to.unwrap_or(i64::MAX);
        let mut of: Vec<&Session> = (self.sessions.iter())
            .filter(|s| (since..until).contains(&s.end))
            .collect();
        of.sort_by_key(|s| s.end);
        of.into_iter()
            .map(|s| {
                let mut v =
                    json!({"title_id": s.title, "end": s.end, "secs": s.secs, "users": s.users});
                if let Some(start) = s.start() {
                    v["start"] = json!(start);
                }
                v
            })
            .collect()
    }
}

// ── the file, the log and the bug report ────────────────────────────────

static FILE_LOCK: Mutex<()> = Mutex::new(());

/// `2026-09-11` of a moment (UTC).
fn day(secs: i64) -> String {
    local::stamp(u64::try_from(secs).unwrap_or(0) * 1000)[..10].to_string()
}

/// What a bug report says of one PS5's sessions: how many, of how many games and users, the first
/// and the last day, and how the readings went. Counts and two days: never a game, a user, an id
/// or a session.
fn summary(c: &Console) -> Value {
    let titles: BTreeSet<&str> = c.sessions.iter().map(|s| s.title.as_str()).collect();
    let users: BTreeSet<u32> = c
        .sessions
        .iter()
        .flat_map(|s| s.users.iter().copied())
        .collect();
    let mut v = json!({
        "sessions": c.sessions.len(),
        "titles": titles.len(),
        "users": users.len(),
        "first_day": c.sessions.first().map(|s| day(s.end)),
        "last_day": c.sessions.last().map(|s| day(s.end)),
        // Sessions of the last reading whose day could not be read (the form is not known here),
        // and readings that knew none of the log's sessions (the log had dropped the ones before).
        "undated": c.undated,
        "breaks": c.runs.len().saturating_sub(1),
    });
    if let Some(firmware) = &c.firmware {
        v["firmware"] = json!(firmware);
    }
    v
}

fn summary_of(path: &Path) -> Value {
    let _one = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let all: Kept = local::load_from(path);
    Value::Array(all.consoles.values().map(summary).collect())
}

/// For the bug report (`/api/diag/features`): one [`summary`] per PS5 with sessions kept, in no
/// order that names one.
pub(crate) fn diag_summary() -> Value {
    local::state_file(FILE).map_or_else(|| json!([]), |path| summary_of(&path))
}

/// The line of the engine's log for a reading: counts and days. `kept`: they go into the file
/// (false for a PS5 that does not say which one it is, of which nothing can be kept).
fn reading_line(host: &str, r: &Reading, m: &Merged, c: &Console, kept: bool) -> String {
    let days = match (c.sessions.first(), c.sessions.last()) {
        (Some(a), Some(b)) => format!("{} to {}", day(a.end), day(b.end)),
        _ => "none".to_string(),
    };
    let said = |v: Option<String>| v.unwrap_or_else(|| "not said".to_string());
    let dropped = if m.began && c.runs.len() > 1 {
        ", none of them known: the log had dropped what was before"
    } else {
        ""
    };
    format!(
        "play sessions: the PS5 at {host}: {} received in {} page(s) ({} without a day that can be read, {} no games, {} unreadable), {} new, {} {}, {days}{dropped}; its log: day column {}, user columns {}",
        r.received,
        r.pages,
        r.undated,
        r.not_games,
        r.unreadable,
        m.new,
        c.sessions.len(),
        if kept { "kept" } else { "read and not kept (the PS5 does not say which one it is)" },
        said(r.has_date.map(|d| if d { "yes" } else { "no" }.to_string())),
        said(r.user_columns.map(|n| n.to_string())),
    )
}

/// The lines for a reading that brought nothing.
fn older_line(host: &str, e: &str) -> String {
    format!("play sessions: the PS5 at {host} does not answer the question (\"{e}\"): an older helper, so nothing new is read from its log")
}

fn failed_line(host: &str, e: &str) -> String {
    format!("play sessions: the PS5 at {host}: its sessions could not be read: {e}")
}

/// True when `line` is what was last written for that PS5, less than an hour ago; it is noted as
/// written otherwise. Every reading of the play time comes through here, and most find nothing new.
fn said_already(host: &str, line: &str) -> bool {
    static SAID: Mutex<BTreeMap<String, (String, Instant)>> = Mutex::new(BTreeMap::new());
    let mut said = SAID.lock().unwrap_or_else(|e| e.into_inner());
    let again = said
        .get(host)
        .is_some_and(|(was, at)| was == line && at.elapsed() < Duration::from_secs(3600));
    if !again {
        said.insert(host.to_string(), (line.to_string(), Instant::now()));
    }
    again
}

fn say(host: &str, line: String) {
    if !said_already(host, &line) {
        crate::log_info!("{line}");
    }
}

/// Whether the file is to be written for what a reading changed. Not when only the time of the
/// last reading moved, by less than an hour: most readings find nothing new, and the file would be
/// written out whole for each of them. An older time there claims less, never more.
fn worth_saving(was: &Console, now: &Console) -> bool {
    let (Some(before), Some(after)) = (was.runs.last(), now.runs.last()) else {
        return was != now;
    };
    let mut same = now.clone();
    if let Some(run) = same.runs.last_mut() {
        run.1 = before.1;
    }
    same != *was || after.1 - before.1 >= 3600
}

/// What is kept of `console` in `path`, with a reading of `ask`ed sessions taken in. `names`: the
/// games' names the PS5 gave with its play time.
fn keep_in(
    path: &Path,
    console: &str,
    host: &str,
    names: &ActivityDbQueryResponse,
    at: i64,
    query: &mut dyn FnMut(&str) -> Result<ActivityDbQueryResponse, String>,
) -> Option<Console> {
    let load = || -> Kept {
        let _one = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        local::load_from(path)
    };
    // The log is read without the lock held: it is the PS5 that answers.
    let known: BTreeSet<Key> = load()
        .consoles
        .get(console)
        .map(|c| c.sessions.iter().map(Session::key).collect())
        .unwrap_or_default();
    let asked = ask(&known, at, query);

    let _one = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut all: Kept = local::load_from(path);
    let was = all.consoles.get(console).cloned().unwrap_or_default();
    let mut c = was.clone();
    match asked {
        Asked::Read(r) => {
            let merged = merge(&mut c, &r, at);
            for row in &names.rows {
                let name = row.name.as_deref().map(str::trim).filter(|n| !n.is_empty());
                if let Some(name) =
                    name.filter(|_| c.sessions.iter().any(|s| s.title == row.title_id))
                {
                    c.names.insert(row.title_id.clone(), name.to_string());
                }
            }
            if let Some(firmware) = crate::helper_silence::known_firmware(host) {
                c.firmware = Some(firmware);
            }
            say(host, reading_line(host, &r, &merged, &c, true));
        }
        Asked::Older(e) => say(host, older_line(host, &e)),
        Asked::Failed(e) => say(host, failed_line(host, &e)),
    }
    if worth_saving(&was, &c) {
        all.consoles.insert(console.to_string(), c.clone());
        if let Err(e) = local::save_to(path, &all) {
            crate::log_warn!("play sessions: they could not be kept: {e}");
        }
    }
    (!c.runs.is_empty()).then_some(c)
}

/// The sessions a PS5's log has now, kept nowhere: all of the log is read, down to its oldest row.
/// None when it has none with a day.
fn unkept(
    host: &str,
    at: i64,
    query: &mut dyn FnMut(&str) -> Result<ActivityDbQueryResponse, String>,
) -> Option<Console> {
    let mut c = Console::default();
    match ask(&BTreeSet::new(), at, query) {
        Asked::Read(r) => {
            let merged = merge(&mut c, &r, at);
            say(host, reading_line(host, &r, &merged, &c, false));
        }
        Asked::Older(e) => say(host, older_line(host, &e)),
        Asked::Failed(e) => say(host, failed_line(host, &e)),
    }
    (!c.runs.is_empty()).then_some(c)
}

/// The sessions the PS5 at `host` has in its log now, for a PS5 that does not say which one it is:
/// nothing is kept of such a PS5 (two of them could not be told apart), but what its log holds
/// today still says what was played. Blocking.
pub(crate) fn read_now(host: &str, at: i64) -> Option<Console> {
    unkept(host, at, &mut |question| {
        ps5upload_core::activity::activity_db_query(host, question).map_err(|e| format!("{e:#}"))
    })
}

/// Reads the sessions of the PS5 at `host` (its own id: `console`) and keeps them. What is kept of
/// it afterwards; None when that is nothing. Blocking.
pub(crate) fn note(
    host: &str,
    console: &str,
    names: &ActivityDbQueryResponse,
    at: i64,
) -> Option<Console> {
    let path = local::state_file(FILE)?;
    keep_in(&path, console, host, names, at, &mut |question| {
        ps5upload_core::activity::activity_db_query(host, question).map_err(|e| format!("{e:#}"))
    })
}

#[cfg(test)]
#[path = "play_sessions_tests.rs"]
mod tests;
