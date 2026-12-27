//! The whole play time of each game (#1381). A PS5 forgets a game's play time when the game is
//! removed, counts from nothing when it is back, and lets nobody write that number. So this app
//! keeps the difference: what a game shows is the PS5's number plus `extra`, the hours the PS5
//! forgot, or whatever makes it the total the user set. Nothing on the PS5 is changed.
//!
//! Kept per PS5 (its own id) in `play-totals.json` of the state folder, beside `play_history`'s
//! days. Those thin out to one a month, so what was carried over is stored here and never worked
//! out of them again; they only say where a game stood when it is first seen here.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::activity::ActivityDbQueryResponse;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::play_history::{self, Days, DAY_SECS, FILE_LOCK};
use crate::save_backup as local;

const FILE: &str = "play-totals.json";
const HOUR: i64 = 3600;
/// The most a total can be set to.
const MAX_SECS: u64 = 100_000 * HOUR as u64;
/// A reading this much older than the last one is that: a slow answer. Older still, and it is the
/// computer's clock that was set back.
const LATE: i64 = 600;
/// How far play since a reset may be ahead of the time that passed.
const RESET_SLACK: i64 = HOUR;
/// The session log goes back a few weeks. For a shorter time it says what can have been played.
const LOG_COVERS: i64 = 14 * DAY_SECS;
/// The same for a total that grew: the PS5 may add a long session only when it ends.
const SESSION_SLACK: i64 = 24 * HOUR;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Kept {
    /// The PS5's number when it was last read.
    last: u64,
    /// When that was (unix seconds).
    at: i64,
    /// What is shown on top of the PS5's number; below zero when the user set less.
    #[serde(default)]
    extra: i64,
    /// The user set the total.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    chosen: bool,
    /// The game's name, for while it is not installed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

type Titles = BTreeMap<String, Kept>;

#[derive(Default, Serialize, Deserialize)]
struct Totals {
    #[serde(default)]
    consoles: BTreeMap<String, Titles>,
}

fn signed(secs: u64) -> i64 {
    i64::try_from(secs).unwrap_or(i64::MAX)
}

impl Kept {
    pub(crate) fn total(&self) -> u64 {
        u64::try_from(signed(self.last).saturating_add(self.extra)).unwrap_or(0)
    }

    /// Takes in the PS5's number as read at `at`. The total grows by what was played since the last
    /// reading: the difference, or all of `now` when it is less than before (the PS5 forgot the game
    /// and began again). Never by more than the time that passed: then it is not play, but a part
    /// that went missing or came back (a user of the PS5 removed, say), and the total stays.
    ///
    /// `sure`: this is the PS5's own number. Without it, less than before may only be what is left
    /// in the session log of a removed game, so that waits for a reading that says.
    ///
    /// `log`: what the session log has of the game, when it can be read. A game that began again has
    /// been played for no longer than that; with more, the number is what is left of the old one (a
    /// user of the PS5 was removed), and none of it is new.
    ///
    /// Answers whether the hours from before were carried over.
    fn read(&mut self, now: u64, at: i64, sure: bool, log: Option<u64>) -> bool {
        let less = now < self.last;
        // Two answers of one second can come in either order too.
        if (1..=LATE).contains(&(self.at - at)) || (less && (!sure || at == self.at)) {
            return false;
        }
        let left_over = less
            && at - self.at < LOG_COVERS
            && log.is_some_and(|l| signed(now) > signed(l).saturating_add(RESET_SLACK));
        let again = less && !left_over;
        let (played, slack) = if now >= self.last {
            (signed(now - self.last), SESSION_SLACK)
        } else {
            (signed(now), RESET_SLACK)
        };
        // Nothing can be said of the time that passed once the clock was set back.
        let too_much = at >= self.at && played > (at - self.at).saturating_add(slack);
        let played = if too_much || left_over { 0 } else { played };
        let total = signed(self.last)
            .saturating_add(self.extra)
            .saturating_add(played);
        self.extra = total.saturating_sub(signed(now));
        self.last = now;
        self.at = at;
        again
    }

    /// Makes the total `secs`, or what the PS5 says (`now`) when None. New play adds to it.
    fn set(&mut self, secs: Option<u64>, now: u64, at: i64) {
        self.last = now;
        self.at = at;
        self.extra = secs.map_or(0, |s| signed(s) - signed(now));
        self.chosen = true;
    }
}

/// Where a game stood in the days kept before its first reading here: the most that was ever read,
/// so a reinstall between the two still counts, and once.
fn from_days(days: &Days, title: &str) -> Option<Kept> {
    let (day, last) = days
        .iter()
        .filter_map(|(day, t)| Some((*day, *t.get(title)?)))
        .max_by_key(|(day, secs)| (*secs, *day))?;
    Some(Kept {
        last,
        at: i64::from(day) * DAY_SECS,
        ..Kept::default()
    })
}

fn count(kept: &mut Titles, days: &Days, read: &ActivityDbQueryResponse, at: i64) {
    if !play_history::own_totals(read) {
        return;
    }
    // An empty log says nothing: it could not be read, or was cleared.
    let has_log = read.rows.iter().any(|r| {
        r.log_seconds.is_some_and(|s| s > 0)
            || (r.from_log == Some(true) && r.total_seconds.is_some_and(|s| s > 0))
    });
    for row in &read.rows {
        let Some(now) = row.total_seconds.and_then(|s| u64::try_from(s).ok()) else {
            continue;
        };
        // The log's sum is no total, and a game without a number has none to compare.
        if now == 0 || row.from_log == Some(true) {
            continue;
        }
        let k = kept.entry(row.title_id.clone()).or_insert_with(|| {
            from_days(days, &row.title_id).unwrap_or(Kept {
                last: now,
                at,
                ..Kept::default()
            })
        });
        let was = k.last;
        let log = row.log_seconds.filter(|_| has_log);
        let log = log.map(|s| u64::try_from(s).unwrap_or(0));
        if k.read(now, at, row.from_log == Some(false), log) {
            crate::log_info!(
                "play time: {} went from {was} s to {now} s on the PS5; kept {} s in all",
                row.title_id,
                k.total()
            );
        }
        let name = row.name.as_deref().map(str::trim).filter(|n| !n.is_empty());
        if name.is_some() {
            k.name = name.map(str::to_string);
        }
    }
}

/// None when there is a file and it cannot be read just now: writing over it would lose it.
fn load(path: &Path) -> Option<Totals> {
    match std::fs::read(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            crate::log_warn!("play time: {} could not be read: {e}", path.display());
            None
        }
        _ => Some(local::load_from(path)),
    }
}

/// Only the time of a reading moved, and not by much: not worth writing the file for. An older time
/// allows more play since, never less.
fn worth_saving(was: &Titles, now: &Titles) -> bool {
    was.len() != now.len()
        || now.iter().any(|(title, k)| {
            was.get(title).is_none_or(|w| {
                (w.at - k.at).abs() >= HOUR
                    || Kept {
                        at: k.at,
                        ..w.clone()
                    } != *k
            })
        })
}

pub(crate) fn file() -> Option<PathBuf> {
    local::state_file(FILE)
}

/// Counts a reading in, and answers every title kept of that PS5. `days` are the ones from before
/// this reading. The caller holds [`FILE_LOCK`].
pub(crate) fn record_in(
    path: &Path,
    console: &str,
    days: &Days,
    read: &ActivityDbQueryResponse,
    at: i64,
) -> Option<Titles> {
    let mut all = load(path)?;
    let kept = all.consoles.entry(console.to_string()).or_default();
    let was = kept.clone();
    count(kept, days, read, at);
    let out = kept.clone();
    if worth_saving(&was, &out) {
        if let Err(e) = local::save_to(path, &all) {
            crate::log_warn!("play time: the totals could not be kept: {e}");
        }
    }
    Some(out)
}

/// One game's play time as it is shown.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Title {
    pub title_id: String,
    pub name: Option<String>,
    /// What the PS5 says now; 0 for a game it no longer lists.
    pub secs: u64,
    pub total_secs: u64,
    /// The user set the total.
    pub chosen: bool,
}

/// Every game with play time: the PS5's own list, then the kept ones it left out.
pub(crate) fn titles(read: &ActivityDbQueryResponse, kept: Option<&Titles>) -> Vec<Title> {
    let mut listed = BTreeSet::new();
    let mut out = Vec::new();
    for r in &read.rows {
        let secs = r.total_seconds.map_or(0, |s| u64::try_from(s).unwrap_or(0));
        let k = kept.and_then(|k| k.get(&r.title_id));
        if (secs == 0 && k.is_none()) || !listed.insert(r.title_id.as_str()) {
            continue;
        }
        out.push(Title {
            title_id: r.title_id.clone(),
            name: r.name.clone().or_else(|| k?.name.clone()),
            secs,
            total_secs: k.map_or(secs, Kept::total),
            chosen: k.is_some_and(|k| k.chosen),
        });
    }
    for (title, k) in kept.into_iter().flatten() {
        if !listed.contains(title.as_str()) {
            out.push(Title {
                title_id: title.clone(),
                name: k.name.clone(),
                secs: 0,
                total_secs: k.total(),
                chosen: k.chosen,
            });
        }
    }
    out
}

fn set_in(
    path: &Path,
    console: &str,
    read: &ActivityDbQueryResponse,
    title: &str,
    secs: Option<u64>,
    at: i64,
) -> Result<Title, String> {
    let _one = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load(path).ok_or("the kept play times could not be read")?;
    let kept = all.consoles.entry(console.to_string()).or_default();
    let row = read.rows.iter().find(|r| r.title_id == title);
    let said = row
        .and_then(|r| u64::try_from(r.total_seconds?).ok())
        .unwrap_or(0);
    // Of a removed game only the log's sum is left. That is no number to count on from: the game
    // begins at nothing when it is back.
    let (secs, now) = if row.is_some_and(|r| r.from_log == Some(true)) {
        (secs.or(Some(said)), 0)
    } else {
        (secs, said)
    };
    kept.entry(title.to_string())
        .or_default()
        .set(secs, now, at);
    let out = titles(read, Some(kept))
        .into_iter()
        .find(|t| t.title_id == title)
        .ok_or("the play time could not be kept")?;
    local::save_to(path, &all).map_err(|e| e.to_string())?;
    Ok(out)
}

#[derive(Deserialize)]
pub struct PlayTotalReq {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
    /// The play time to show from now on, in seconds, up to 100,000 hours. Left out or null: what
    /// the PS5 says.
    #[serde(default)]
    pub secs: Option<u64>,
}

/// `POST /api/play-history/total` — sets the play time this app shows for a game on that PS5, or
/// puts it back to what the PS5 says. New play adds to it. Only this app's number changes: the PS5
/// keeps its own.
pub async fn post_total(Json(req): Json<PlayTotalReq>) -> Response {
    let host = req.addr.trim().to_string();
    if host.is_empty() {
        return local::json_error(StatusCode::BAD_REQUEST, "which PS5? (addr)");
    }
    let title = req.title_id.trim().to_ascii_uppercase();
    if !crate::looks_like_title_id(&title) {
        return local::json_error(StatusCode::BAD_REQUEST, "title_id must look like PPSA01234");
    }
    if req.secs.is_some_and(|s| s > MAX_SECS) {
        return local::json_error(StatusCode::BAD_REQUEST, "secs: at most 100000 hours");
    }
    let r = tokio::task::spawn_blocking(move || {
        let at = (local::now_ms() / 1000) as i64;
        // Counted on from the PS5's number of this moment.
        let (read, noted) =
            play_history::read(&host).map_err(|e| (StatusCode::BAD_GATEWAY, format!("{e:#}")))?;
        let noted = noted.filter(|_| play_history::own_totals(&read)).ok_or((
            StatusCode::BAD_GATEWAY,
            "this PS5's play time can't be read right now".to_string(),
        ))?;
        let set = file()
            .ok_or_else(|| "there is no folder to keep it in".to_string())
            .and_then(|f| set_in(&f, &noted.console, &read, &title, req.secs, at));
        set.map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
    })
    .await;
    match r {
        Ok(Ok(t)) => Json(json!({
            "title_id": t.title_id,
            "name": t.name,
            "secs": t.secs,
            "total_secs": t.total_secs,
            "chosen": t.chosen,
        }))
        .into_response(),
        Ok(Err((status, e))) => local::json_error(status, e),
        Err(e) => local::json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[cfg(test)]
#[path = "play_totals_tests.rs"]
mod tests;
