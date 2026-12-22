//! How long each game was played, over time. A PS5 keeps one running total per game and a session
//! log of a few weeks, so nothing on it can say what was played in a year. This keeps the totals
//! by day whenever they are read (Activity & Logs › Stats, the games screen, a save backup), so
//! "this year" is the total now less the total when the year began.
//!
//! Kept per PS5 (its own id, not its address) in `play-history.json` of the state folder: a day's
//! last reading for [`DAILY`] days, then the last of each month. A reading that changes nothing is
//! not kept: the one before it says the same.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::activity::ActivityDbQueryResponse;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::save_backup as local;

/// Days (since 1970, UTC) kept one by one before only the last of a month is.
const DAILY: u32 = 40;
const FILE: &str = "play-history.json";
const DAY_SECS: i64 = 86_400;

type Totals = BTreeMap<String, u64>;

/// One PS5's readings by day.
type Days = BTreeMap<u32, Totals>;

#[derive(Default, Serialize, Deserialize)]
struct History {
    #[serde(default)]
    consoles: BTreeMap<String, Days>,
}

/// `2026-12` of a day.
fn month(day: u32) -> String {
    local::stamp(u64::from(day) * DAY_SECS as u64 * 1000)[..7].to_string()
}

/// Puts a day's totals in; false when there was nothing new to keep.
fn add(days: &mut Days, day: u32, totals: Totals) -> bool {
    if totals.is_empty() || days.range(..=day).next_back().map(|(_, t)| t) == Some(&totals) {
        return false;
    }
    days.insert(day, totals);
    // Older than the daily ones: the last of each month, and the very first there is.
    let first = days.keys().next().copied();
    let old: Vec<u32> = days
        .keys()
        .copied()
        .filter(|d| d + DAILY < day && Some(*d) != first)
        .collect();
    for d in old {
        let next = days.range(d + 1..).next().map(|(n, _)| *n);
        if next.is_some_and(|n| month(n) == month(d)) {
            days.remove(&d);
        }
    }
    true
}

/// What was played from the start of `from` (a day) until `now`.
#[derive(Debug, PartialEq, Serialize)]
struct Since {
    /// The day counted from: `from`, or the first reading when that was later.
    day: u32,
    /// Everything since `from` is in it.
    whole: bool,
    secs: Totals,
}

fn since(days: &Days, now: &Totals, from: u32) -> Option<Since> {
    let before = days.range(..from).next_back();
    let whole = before.is_some();
    let (day, base) = before.or_else(|| days.iter().next())?;
    let secs = now
        .iter()
        .filter_map(|(title, total)| {
            let was = base.get(title).copied().unwrap_or(0);
            // Less than before: the PS5 was reset, or the game's record was, and began again.
            let played = if *total >= was { total - was } else { *total };
            (played > 0).then(|| (title.clone(), played))
        })
        .collect();
    Some(Since {
        day: if whole { from } else { *day },
        whole,
        secs,
    })
}

static FILE_LOCK: Mutex<()> = Mutex::new(());

fn record_in(path: &Path, console: &str, day: u32, totals: Totals) -> Days {
    let _one = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut all: History = local::load_from(path);
    let days = all.consoles.entry(console.to_string()).or_default();
    let changed = add(days, day, totals);
    let out = days.clone();
    if changed {
        if let Err(e) = local::save_to(path, &all) {
            crate::log_warn!("play time: today's could not be kept: {e}");
        }
    }
    out
}

/// The totals the console itself keeps. The session log's stand in for them on a console without,
/// and reach back a few weeks only: kept as totals they would fall as the log is trimmed.
fn totals_of(r: &ActivityDbQueryResponse) -> Totals {
    if r.source != "app_db" {
        return Totals::new();
    }
    r.rows
        .iter()
        .filter_map(|r| {
            let secs = u64::try_from(r.total_seconds?).ok().filter(|s| *s > 0)?;
            Some((r.title_id.clone(), secs))
        })
        .collect()
}

fn today() -> u32 {
    (local::now_ms() / 1000 / DAY_SECS as u64) as u32
}

/// Keeps today's play time of `host`, as just read from it. Blocking.
pub(crate) fn note(host: &str, read: &ActivityDbQueryResponse) -> Option<Days> {
    let totals = totals_of(read);
    if totals.is_empty() {
        return None;
    }
    let path = local::state_file(FILE)?;
    let console = local::console_identity(host)?;
    Some(record_in(&path, &console, today(), totals))
}

#[derive(Deserialize)]
pub struct HistoryQuery {
    pub addr: String,
    /// The start of the time asked about (unix seconds).
    #[serde(default)]
    pub from: Option<i64>,
    /// Its end, for a time that is over (last year); left out, now.
    #[serde(default)]
    pub to: Option<i64>,
}

/// The totals as they stood when the day `to` began: the last reading before it.
fn at_end(days: &Days, to: u32) -> Option<Totals> {
    days.range(..to).next_back().map(|(_, t)| t.clone())
}

/// `GET /api/play-history?addr=&from=&to=` — the play time of every game on that PS5: all of it, and
/// what was played since `from` as far as it is known. Reads the PS5, and keeps what it says.
pub async fn get_history(Query(q): Query<HistoryQuery>) -> Response {
    let host = q.addr.trim().to_string();
    if host.is_empty() {
        return local::json_error(StatusCode::BAD_REQUEST, "which PS5? (addr)");
    }
    let day = |s: i64| (s.max(0) / DAY_SECS) as u32;
    let (from, to) = (q.from.map(day), q.to.map(day));
    let r = tokio::task::spawn_blocking(move || {
        let read = ps5upload_core::activity::activity_db_query(&host, "play_time")
            .map_err(|e| format!("{e:#}"))?;
        if let Some(e) = read.error.as_deref().filter(|e| !e.is_empty()) {
            return Err(e.to_string());
        }
        let days = note(&host, &read);
        let since = from.and_then(|f| {
            let days = days.as_ref()?;
            let end = match to {
                Some(to) => at_end(days, to)?,
                None => totals_of(&read),
            };
            since(days, &end, f)
        });
        let titles: Vec<_> = read
            .rows
            .iter()
            .filter(|r| r.total_seconds.is_some_and(|s| s > 0))
            .map(|r| {
                json!({
                    "title_id": r.title_id,
                    "name": r.name,
                    "secs": r.total_seconds,
                    "since_secs": since.as_ref().map(|s| s.secs.get(&r.title_id).copied().unwrap_or(0)),
                })
            })
            .collect();
        Ok::<_, String>(json!({
            "titles": titles,
            "since": since.as_ref().map(|s| i64::from(s.day) * DAY_SECS),
            "whole": since.as_ref().map(|s| s.whole),
        }))
    })
    .await;
    match r {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => local::json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => local::json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(l: &[(&str, u64)]) -> Totals {
        l.iter().map(|(k, v)| (k.to_string(), *v)).collect()
    }
    /// 2027-01-01.
    const NEW_YEAR: u32 = 20_819;

    #[test]
    fn the_new_year_is_where_it_is_said_to_be() {
        assert_eq!(month(NEW_YEAR), "2027-01");
        assert_eq!(month(NEW_YEAR - 1), "2026-12");
    }

    #[test]
    fn a_year_is_the_total_now_less_the_total_when_it_began() {
        let mut d = Days::new();
        add(&mut d, NEW_YEAR - 10, t(&[("A", 100), ("B", 50)]));
        add(&mut d, NEW_YEAR - 2, t(&[("A", 400), ("B", 50)]));
        add(&mut d, NEW_YEAR + 3, t(&[("A", 500), ("B", 50)]));
        let now = t(&[("A", 900), ("B", 50), ("C", 70)]);
        let s = since(&d, &now, NEW_YEAR).unwrap();
        assert_eq!((s.day, s.whole), (NEW_YEAR, true));
        assert_eq!(s.secs, t(&[("A", 500), ("C", 70)]));
        // Asked about a time before the first reading: only from there on, and it says so.
        let s = since(&d, &now, NEW_YEAR - 300).unwrap();
        assert_eq!((s.day, s.whole), (NEW_YEAR - 10, false));
        assert_eq!(s.secs, t(&[("A", 800), ("C", 70)]));
        assert_eq!(since(&Days::new(), &now, NEW_YEAR), None);
    }

    #[test]
    fn a_year_that_is_over_ends_where_the_next_began() {
        let mut d = Days::new();
        add(&mut d, NEW_YEAR - 370, t(&[("A", 100)]));
        add(&mut d, NEW_YEAR - 4, t(&[("A", 700)]));
        add(&mut d, NEW_YEAR + 9, t(&[("A", 5_000)]));
        let end = at_end(&d, NEW_YEAR).unwrap();
        assert_eq!(since(&d, &end, NEW_YEAR - 365).unwrap().secs["A"], 600);
        assert_eq!(at_end(&d, NEW_YEAR - 400), None);
    }

    #[test]
    fn a_reset_ps5_counts_from_nothing_again() {
        let mut d = Days::new();
        add(&mut d, NEW_YEAR - 1, t(&[("A", 9_000)]));
        let s = since(&d, &t(&[("A", 30)]), NEW_YEAR).unwrap();
        assert_eq!(s.secs, t(&[("A", 30)]));
    }

    #[test]
    fn a_reading_that_changes_nothing_is_not_kept() {
        let mut d = Days::new();
        assert!(add(&mut d, 5, t(&[("A", 1)])));
        assert!(!add(&mut d, 6, t(&[("A", 1)])));
        assert!(!add(&mut d, 7, Totals::new()));
        assert!(add(&mut d, 7, t(&[("A", 2)])) && add(&mut d, 7, t(&[("A", 3)])));
        assert_eq!(d.keys().copied().collect::<Vec<_>>(), [5, 7]);
        assert_eq!(d[&7]["A"], 3, "a day's last reading");
    }

    #[test]
    fn old_days_thin_to_the_last_of_each_month_and_years_stay_right() {
        let mut d = Days::new();
        for i in 0..800u32 {
            add(&mut d, NEW_YEAR - 400 + i, t(&[("A", 100 + u64::from(i))]));
        }
        assert!(d.len() < 70, "{} kept", d.len());
        assert!(d.contains_key(&(NEW_YEAR - 400)), "the very first stays");
        assert!(
            d.contains_key(&(NEW_YEAR - 1)),
            "the last day of a year stays"
        );
        let now = t(&[("A", 899)]);
        assert_eq!(since(&d, &now, NEW_YEAR).unwrap().secs["A"], 400);
    }

    #[test]
    fn only_the_consoles_own_totals_are_kept() {
        let read = |source: &str| -> ActivityDbQueryResponse {
            serde_json::from_value(json!({
                "rows": [{"title_id": "PPSA1", "total_seconds": 60}, {"title_id": "PPSA2", "total_seconds": 0}],
                "source": source,
            }))
            .unwrap()
        };
        assert_eq!(totals_of(&read("app_db")), t(&[("PPSA1", 60)]));
        assert!(totals_of(&read("sl2_log")).is_empty());
    }

    #[test]
    fn two_ps5s_are_kept_apart_and_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("ps5up-played-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join(FILE);
        record_in(&f, "one", 5, t(&[("A", 1)]));
        record_in(&f, "two", 5, t(&[("A", 9)]));
        let one = record_in(&f, "one", 6, t(&[("A", 2)]));
        assert_eq!(one.len(), 2);
        assert_eq!(
            record_in(&f, "two", 6, Totals::new()),
            Days::from([(5, t(&[("A", 9)]))])
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
