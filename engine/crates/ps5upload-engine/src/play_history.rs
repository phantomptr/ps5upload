//! How long each game was played, over time. A PS5 keeps one running total per game, which cannot
//! say what was played in a year. This keeps the totals by day whenever they are read (Activity &
//! Logs › Stats, the games screen, a save backup), so "this year" is the total now less the total
//! when the year began.
//!
//! Kept per PS5 (its own id, not its address) in `play-history.json` of the state folder: a day's
//! last reading for [`DAILY`] days, then the last of each month. A reading that changes nothing is
//! not kept: the one before it says the same.
//!
//! `play_totals` keeps each game's whole play time beside this, through a reinstall and with what
//! the user set. The days here stay as the PS5 said them, so a total set by hand is never counted
//! as play of this year.
//!
//! `play_sessions` keeps the PS5's own log of finished sessions, read with the same reading. It
//! reaches back to before this app first read a total, and says who played. A year is counted
//! from one of the two, never from both added ([`which`]).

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

use crate::play_sessions::{self, Played};
use crate::play_totals::{self, Kept};
use crate::save_backup as local;

/// Days (since 1970, UTC) kept one by one before only the last of a month is.
const DAILY: u32 = 40;
const FILE: &str = "play-history.json";
pub(crate) const DAY_SECS: i64 = 86_400;

pub(crate) type Totals = BTreeMap<String, u64>;

/// One PS5's readings by day.
pub(crate) type Days = BTreeMap<u32, Totals>;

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

/// Over both files: the days and the whole play times.
pub(crate) static FILE_LOCK: Mutex<()> = Mutex::new(());

/// The caller holds [`FILE_LOCK`]. The days as they were before, and as they are now.
fn record_in(path: &Path, console: &str, day: u32, totals: Totals) -> (Days, Days) {
    let mut all: History = local::load_from(path);
    let days = all.consoles.entry(console.to_string()).or_default();
    let before = days.clone();
    let changed = add(days, day, totals);
    let out = days.clone();
    if changed {
        if let Err(e) = local::save_to(path, &all) {
            crate::log_warn!("play time: today's could not be kept: {e}");
        }
    }
    (before, out)
}

/// The PS5 answered with the totals it keeps itself.
pub(crate) fn own_totals(r: &ActivityDbQueryResponse) -> bool {
    r.source == "app_db" && r.error.as_deref().unwrap_or("").is_empty()
}

/// The totals the console itself keeps. The session log's stand in for them on a console without,
/// and reach back a few weeks only: kept as totals they would fall as the log is trimmed.
fn totals_of(r: &ActivityDbQueryResponse) -> Totals {
    if !own_totals(r) {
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

/// What is kept of a PS5, with the reading just taken in it.
pub(crate) struct Noted {
    /// The PS5's own id.
    pub console: String,
    pub days: Days,
    /// The whole play time per title; None when its file could not be read.
    pub kept: Option<BTreeMap<String, Kept>>,
    /// The PS5's own sessions as they are kept; None when there are none.
    pub sessions: Option<play_sessions::Console>,
    /// When the reading was taken (unix seconds).
    pub at: i64,
}

/// Reads the play time of `host` and keeps it, and the PS5's own sessions with it. No total is
/// kept of an answer that is not the PS5's own totals (it failed, or only its session log could be
/// read). None when the PS5 did not say which one it is. Blocking.
pub(crate) fn read(host: &str) -> anyhow::Result<(ActivityDbQueryResponse, Option<Noted>)> {
    // Before asking: two reads at once may be answered in the other order.
    let at = (local::now_ms() / 1000) as i64;
    let read = ps5upload_core::activity::activity_db_query(host, "play_time")?;
    let noted = note(host, &read, at);
    Ok((read, noted))
}

fn note(host: &str, read: &ActivityDbQueryResponse, at: i64) -> Option<Noted> {
    let (days_file, totals_file) = (local::state_file(FILE)?, play_totals::file()?);
    let console = local::console_identity_last(host)?;
    // The PS5 is asked for its sessions before the files below are locked.
    let sessions = play_sessions::note(host, &console, read, at);
    let _one = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let day = (at / DAY_SECS) as u32;
    let (before, days) = record_in(&days_file, &console, day, totals_of(read));
    let kept = play_totals::record_in(&totals_file, &console, &before, read, at);
    Some(Noted {
        console,
        days,
        kept,
        sessions,
        at,
    })
}

/// What says how much was played in a time.
#[derive(Debug, PartialEq)]
enum By {
    /// The PS5's own sessions.
    Sessions(Played),
    /// The totals this app kept by day.
    Days(Since),
}

/// Which of the two counts a time that begins on the day `from`: the one that leaves less of it
/// unknown. The daily totals begin the day this app first read them; the sessions begin where the
/// PS5's log does, which is earlier on most consoles, and only they say who played. Where both
/// know as much, the sessions do, for that. The two are never added: they count the same play.
fn which(days: Option<Since>, sessions: Option<Played>, from: u32) -> Option<By> {
    match (days, sessions) {
        (Some(d), Some(s)) => {
            // Of the day they were first read on, the totals know only what came after that
            // reading: they are sure from the day after.
            let sure = i64::from(d.day) + i64::from(!d.whole);
            let unknown = (sure - i64::from(from)).max(0) * DAY_SECS;
            Some(if s.unknown <= unknown {
                By::Sessions(s)
            } else {
                By::Days(d)
            })
        }
        (None, Some(s)) => Some(By::Sessions(s)),
        (Some(d), None) => Some(By::Days(d)),
        (None, None) => None,
    }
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
    /// The same start as a moment where the asker is (unix seconds): the year's first second in
    /// their time zone. `from` names a day (its UTC start), which is all the daily totals know; the
    /// PS5's sessions know the moment each ended and are counted from this one. Left out: `from`.
    #[serde(default)]
    pub from_local: Option<i64>,
    /// The same for the end. Left out: `to`.
    #[serde(default)]
    pub to_local: Option<i64>,
    /// Also list the sessions counted, one by one (`sessions`).
    #[serde(default)]
    pub sessions: bool,
}

/// The totals as they stood when the day `to` began: the last reading before it.
fn at_end(days: &Days, to: u32) -> Option<Totals> {
    days.range(..to).next_back().map(|(_, t)| t.clone())
}

/// The answer of `GET /api/play-history`: every game's play time as `read` has it, and what was
/// played in the time `q` asks about by what is `noted`. Of a PS5 nothing is noted of (it does not
/// say which one it is), `unkept` is what its log has now, read at `now`.
fn answer(
    read: &ActivityDbQueryResponse,
    noted: Option<&Noted>,
    unkept: Option<&play_sessions::Console>,
    q: &HistoryQuery,
    now: i64,
) -> Json<serde_json::Value> {
    let (from, to) = (q.from, q.to);
    let day = |s: i64| (s.max(0) / DAY_SECS) as u32;
    let since = from.and_then(|f| {
        let days = &noted?.days;
        let end = match to {
            Some(to) => at_end(days, day(to))?,
            None => own_totals(read).then(|| totals_of(read))?,
        };
        since(days, &end, day(f))
    });
    let at = noted.map_or(now, |n| n.at);
    let kept_sessions = noted.and_then(|n| n.sessions.as_ref()).or(unkept);
    // The sessions know moments: the year as it begins and ends where the asker is.
    let (from_at, to_at) = (q.from_local.or(from), q.to_local.or(to));
    let played = from
        .and(from_at)
        .and_then(|f| play_sessions::played(kept_sessions?, f.max(0), to_at, at));
    let by = which(since, played, from.map_or(0, day));
    let (sessions, days) = match &by {
        Some(By::Sessions(s)) => (Some(s), None),
        Some(By::Days(d)) => (None, Some(d)),
        None => (None, None),
    };
    let since_secs = sessions.map(|s| &s.secs).or(days.map(|d| &d.secs));
    let kept = noted.and_then(|n| n.kept.as_ref());
    let mut titles: Vec<_> = play_totals::titles(read, kept)
        .into_iter()
        .map(|t| {
            json!({
                "since_secs": since_secs.map(|s| s.get(&t.title_id).copied().unwrap_or(0)),
                "title_id": t.title_id,
                "name": t.name,
                "secs": t.secs,
                "total_secs": t.total_secs,
                "chosen": t.chosen,
            })
        })
        .collect();
    // A game the sessions name that the PS5 no longer lists, by the name it last had.
    if let (Some(s), Some(names)) = (sessions, kept_sessions) {
        let listed: std::collections::BTreeSet<String> = titles
            .iter()
            .filter_map(|t| Some(t["title_id"].as_str()?.to_string()))
            .collect();
        for (title, secs) in s.secs.iter().filter(|(t, _)| !listed.contains(*t)) {
            titles.push(json!({
                "since_secs": secs,
                "title_id": title,
                "name": names.name(title),
                "secs": 0,
                "total_secs": 0,
                "chosen": false,
            }));
        }
    }
    let users: Vec<_> = sessions
        .iter()
        .flat_map(|s| &s.users)
        .map(|(id, secs)| json!({ "id": id, "secs": secs }))
        .collect();
    let mut out = json!({
        "titles": titles,
        "kept": kept.is_some() && own_totals(read),
        "since": sessions.map(|s| s.since).or(days.map(|d| i64::from(d.day) * DAY_SECS)),
        "whole": sessions.map(|s| s.whole).or(days.map(|d| d.whole)),
        "gaps": sessions.map(|s| s.gaps),
        "by": sessions.map(|_| "sessions").or(days.map(|_| "days")),
        "users": users,
    });
    if let (true, Some(s), Some(c)) = (q.sessions, sessions, kept_sessions) {
        out["sessions"] = json!(c.listed(s.since, to_at));
    }
    Json(out)
}

/// The games played most in the time an answer is about, the most first.
fn most_played(answer: &serde_json::Value) -> Vec<String> {
    let mut of: Vec<(u64, &str)> = (answer["titles"].as_array().into_iter().flatten())
        .filter_map(|t| Some((t["since_secs"].as_u64()?, t["title_id"].as_str()?)))
        .filter(|(secs, _)| *secs >= 60)
        .collect();
    of.sort_by(|a, b| b.cmp(a));
    of.into_iter().map(|(_, id)| id.to_string()).collect()
}

/// `GET /api/play-history?addr=&from=&to=` — the play time of every game on that PS5: all of it, and
/// what was played since `from` as far as it is known. Reads the PS5, and keeps what it says.
/// `secs` is what the PS5 says now. `total_secs` is what the app shows: with the hours from before
/// the game was installed again, or as `POST /api/play-history/total` set it (`chosen`). `kept`
/// says those are known, and so can be set, for this PS5.
///
/// `since_secs` counts from `since` (unix seconds) and comes from one of two sources, `by` says
/// which: `sessions`, the PS5's own log of finished sessions (kept by this app after the PS5 drops
/// them), or `days`, the totals this app noted from day to day. The one that knows more of the
/// time asked about is used, never both. `whole`: all of that time is in it. With `sessions`,
/// `since` is the moment they begin, `gaps` says that sessions after it may be missing (the PS5's
/// log had dropped some before they were read), and `users` lists the PS5's users the sessions
/// name, each with its own seconds per game (`secs`, by title id); a session two played counts
/// for both. A session counts for the time it ended in, between `from_local` and `to_local`.
/// `sessions=true` also lists them: `{title_id, end, secs, users, start?}` each, the oldest first, `end` in
/// unix seconds and `secs` the time in front.
/// Nothing is kept of a PS5 that does not say which one it is (Remote Play off): for it a time is
/// counted from the sessions its log has at that moment.
pub async fn get_history(Query(q): Query<HistoryQuery>) -> Response {
    let host = q.addr.trim().to_string();
    if host.is_empty() {
        return local::json_error(StatusCode::BAD_REQUEST, "which PS5? (addr)");
    }
    let r = tokio::task::spawn_blocking(move || {
        let (read, noted) = read(&host).map_err(|e| format!("{e:#}"))?;
        if let Some(e) = read.error.as_deref().filter(|e| !e.is_empty()) {
            return Err(e.to_string());
        }
        let now = (local::now_ms() / 1000) as i64;
        // Nothing is kept of a PS5 that does not say which one it is. Its log as it is now still
        // says what was played in a year: read whole, for this answer only.
        let unkept = (noted.is_none() && q.from.is_some())
            .then(|| play_sessions::read_now(&host, now))
            .flatten();
        let out = answer(&read, noted.as_ref(), unkept.as_ref(), &q, now);
        // Somebody looks at a year: the pictures of a few of its games are kept for later.
        if q.from.is_some() {
            crate::play_art::keep_ahead(&host, most_played(&out));
        }
        Ok::<_, String>(out)
    })
    .await;
    match r {
        Ok(Ok(v)) => v.into_response(),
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

    fn days_know(day: u32, whole: bool) -> Since {
        Since {
            day,
            whole,
            secs: t(&[("A", 100)]),
        }
    }

    /// Sessions that leave so many days of the time asked about unknown.
    fn sessions_know(unknown_days: i64) -> Played {
        Played {
            since: 0,
            whole: unknown_days == 0,
            gaps: false,
            unknown: unknown_days * DAY_SECS,
            secs: t(&[("A", 7)]),
            users: Vec::new(),
        }
    }

    #[test]
    fn the_source_that_knows_more_of_a_time_counts_it() {
        // The year before the new year.
        let from = NEW_YEAR - 365;
        let by = |d: Option<Since>, s: Option<Played>| which(d, s, from);
        // The totals were first read 20 days before its end, the PS5's log reaches back 100 days.
        assert!(matches!(
            by(
                Some(days_know(NEW_YEAR - 20, false)),
                Some(sessions_know(265))
            ),
            Some(By::Sessions(_))
        ));
        // The other way round: the log kept a week, the totals were read for months.
        assert!(matches!(
            by(
                Some(days_know(NEW_YEAR - 200, false)),
                Some(sessions_know(358))
            ),
            Some(By::Days(_))
        ));
        // Both know all of the year: the sessions, which say who played. A day unknown: the totals.
        assert!(matches!(
            by(Some(days_know(from, true)), Some(sessions_know(0))),
            Some(By::Sessions(_))
        ));
        assert!(matches!(
            by(Some(days_know(from, true)), Some(sessions_know(1))),
            Some(By::Days(_))
        ));
        // Of the day they were first read on, the totals know nothing for sure: with sessions
        // that begin that day, the sessions.
        assert!(matches!(
            by(Some(days_know(from + 9, false)), Some(sessions_know(10))),
            Some(By::Sessions(_))
        ));
        assert!(matches!(
            by(Some(days_know(from + 9, false)), Some(sessions_know(11))),
            Some(By::Days(_))
        ));
        // One of them alone, and neither.
        assert!(matches!(
            by(Some(days_know(from + 1, false)), None),
            Some(By::Days(_))
        ));
        assert!(matches!(
            by(None, Some(sessions_know(300))),
            Some(By::Sessions(_))
        ));
        assert_eq!(by(None, None), None);
    }

    /// 2026-01-01 00:00 UTC, and 2026-12-30 12:00: "now" below.
    const Y26: i64 = (NEW_YEAR as i64 - 365) * DAY_SECS;
    const NOW: i64 = (NEW_YEAR as i64 - 2) * DAY_SECS + 12 * 3600;
    /// 2026-09-11 18:00.
    const SEPT: i64 = Y26 + 253 * DAY_SECS + 18 * 3600;
    const H: u64 = 3600;

    /// A PS5 that says 100 h of one game and 10 h of another, first read 20 days before the new
    /// year (at 90 h and 10 h). Its log, where `sessions`, has 30 h of the first game since 11
    /// September, by two users, and 5 h of a game the PS5 no longer lists.
    fn ps5(sessions: bool) -> (ActivityDbQueryResponse, Noted) {
        let read = serde_json::from_value(json!({
            "rows": [
                {"title_id": "PPSA00001", "name": "One", "total_seconds": 100 * H},
                {"title_id": "PPSA00002", "name": "Two", "total_seconds": 10 * H},
            ],
            "source": "app_db",
        }))
        .unwrap();
        let mut days = Days::new();
        add(
            &mut days,
            NEW_YEAR - 20,
            t(&[("PPSA00001", 90 * H), ("PPSA00002", 10 * H)]),
        );
        let kept = json!({
            "sessions": [
                {"id": "1", "title": "PPSA00001", "end": SEPT, "secs": 20 * H, "users": [11]},
                {"id": "2", "title": "PPSA00003", "end": SEPT + 100, "secs": 5 * H, "users": [22]},
                {"id": "3", "title": "PPSA00001", "end": NOW - 60, "secs": 10 * H, "users": [11, 22]},
            ],
            "runs": [[SEPT, NOW]],
            "names": {"PPSA00003": "Three"},
        });
        let noted = Noted {
            console: "X".to_string(),
            days,
            kept: None,
            sessions: sessions.then(|| serde_json::from_value(kept).unwrap()),
            at: NOW,
        };
        (read, noted)
    }

    /// A question about the time from `from` until `to`, by an asker in UTC.
    fn asks(from: Option<i64>, to: Option<i64>) -> HistoryQuery {
        HistoryQuery {
            addr: "ps5".to_string(),
            from,
            to,
            from_local: None,
            to_local: None,
            sessions: false,
        }
    }

    #[test]
    fn a_year_is_counted_from_the_sessions_where_they_know_more_and_never_from_both() {
        let (read, noted) = ps5(true);
        let Json(v) = answer(&read, Some(&noted), None, &asks(Some(Y26), None), NOW + 5);
        assert_eq!(v["by"], "sessions");
        assert_eq!(v["since"], SEPT);
        assert_eq!((&v["whole"], &v["gaps"]), (&json!(false), &json!(false)));
        // 30 h by the sessions; the daily totals say 10 h of the same play. Not 40.
        assert_eq!(
            v["titles"],
            json!([
                {"title_id": "PPSA00001", "name": "One", "secs": 100 * H, "total_secs": 100 * H,
                 "chosen": false, "since_secs": 30 * H},
                {"title_id": "PPSA00002", "name": "Two", "secs": 10 * H, "total_secs": 10 * H,
                 "chosen": false, "since_secs": 0},
                // Gone from the PS5: by the name it last had there.
                {"title_id": "PPSA00003", "name": "Three", "secs": 0, "total_secs": 0,
                 "chosen": false, "since_secs": 5 * H},
            ])
        );
        // Who played: a session two played counts for both.
        assert_eq!(
            v["users"],
            json!([
                {"id": 11, "secs": {"PPSA00001": 30 * H}},
                {"id": 22, "secs": {"PPSA00001": 10 * H, "PPSA00003": 5 * H}},
            ])
        );

        // A year the sessions say nothing of is not theirs: before they begin.
        let before = asks(Some(Y26 - 365 * DAY_SECS), Some(Y26));
        let Json(v) = answer(&read, Some(&noted), None, &before, NOW);
        assert_eq!((&v["by"], &v["since"]), (&json!(null), &json!(null)));
        // All time asks about no year.
        let Json(v) = answer(&read, Some(&noted), None, &asks(None, None), NOW);
        assert_eq!(
            (&v["by"], &v["since"], &v["users"]),
            (&json!(null), &json!(null), &json!([]))
        );
        assert_eq!(v["titles"].as_array().unwrap().len(), 2);
        assert_eq!(v["titles"][0]["since_secs"], json!(null));
    }

    #[test]
    fn a_session_counts_for_the_year_it_ended_in_where_the_asker_is() {
        // The last evening of 2026 in California is the first hours of 2027 by UTC. A session that
        // ended then is 2026's there, and 2027's for somebody in London.
        let new_year = i64::from(NEW_YEAR) * DAY_SECS;
        let later = new_year + 10 * DAY_SECS;
        let (read, mut noted) = ps5(false);
        noted.at = later;
        noted.sessions = Some(
            serde_json::from_value(json!({
                "sessions": [
                    {"id": "1", "title": "PPSA00001", "end": new_year + 3 * 3600, "secs": 2 * H},
                ],
                "runs": [[Y26 - DAY_SECS, later]],
            }))
            .unwrap(),
        );
        let secs = |q: &HistoryQuery| {
            let Json(v) = answer(&read, Some(&noted), None, q, later);
            assert_eq!(v["by"], "sessions");
            (v["titles"][0]["since_secs"].clone(), v["since"].clone())
        };
        let west = 8 * 3600;
        let mut y26 = asks(Some(Y26), Some(new_year));
        let mut y27 = asks(Some(new_year), None);
        assert_eq!(secs(&y26).0, 0, "by UTC it ended in 2027");
        assert_eq!(secs(&y27).0, 2 * H);
        (y26.from_local, y26.to_local) = (Some(Y26 + west), Some(new_year + west));
        y27.from_local = Some(new_year + west);
        assert_eq!(secs(&y26), (json!(2 * H), json!(Y26 + west)));
        assert_eq!(secs(&y27).0, 0);
        // A moment alone, with no day beside it, asks about no time.
        let mut all = asks(None, None);
        all.from_local = Some(Y26);
        let Json(v) = answer(&read, Some(&noted), None, &all, later);
        assert_eq!(v["by"], json!(null));
    }

    #[test]
    fn the_sessions_are_listed_only_when_asked_for() {
        let (read, noted) = ps5(true);
        let mut q = asks(Some(Y26), None);
        let Json(v) = answer(&read, Some(&noted), None, &q, NOW + 5);
        assert_eq!(v.get("sessions"), None);
        q.sessions = true;
        let Json(v) = answer(&read, Some(&noted), None, &q, NOW + 5);
        let listed = v["sessions"].as_array().unwrap();
        // They add up to what the games are said to have been played.
        let sum = |of: &serde_json::Value, key: &str| -> u64 {
            let of = of.as_array().unwrap().iter();
            of.map(|t| t[key].as_u64().unwrap()).sum()
        };
        assert!(!listed.is_empty());
        assert_eq!(sum(&v["sessions"], "secs"), sum(&v["titles"], "since_secs"));
        assert!(listed
            .iter()
            .all(|s| s["title_id"].is_string() && s["users"].is_array()));
        assert!(listed
            .windows(2)
            .all(|w| w[0]["end"].as_i64() <= w[1]["end"].as_i64()));
        assert_eq!(most_played(&v)[0], "PPSA00001");
    }

    #[test]
    fn without_sessions_a_year_is_what_it_was() {
        // An older helper, or a log with nothing in it: the daily totals, as before.
        let (read, noted) = ps5(false);
        let Json(v) = answer(&read, Some(&noted), None, &asks(Some(Y26), None), NOW);
        assert_eq!(v["by"], "days");
        assert_eq!(v["since"], i64::from(NEW_YEAR - 20) * DAY_SECS);
        assert_eq!(
            (&v["whole"], &v["gaps"], &v["users"]),
            (&json!(false), &json!(null), &json!([]))
        );
        assert_eq!(v["titles"][0]["since_secs"], 10 * H);
        assert_eq!(v["titles"][1]["since_secs"], 0);
        assert_eq!(v["titles"].as_array().unwrap().len(), 2);

        // The totals were read long before the PS5's log begins: they know more of the year.
        let (read, mut noted) = ps5(true);
        add(&mut noted.days, NEW_YEAR - 330, t(&[("PPSA00001", 20 * H)]));
        let Json(v) = answer(&read, Some(&noted), None, &asks(Some(Y26), None), NOW);
        assert_eq!(v["by"], "days");
        assert_eq!(v["titles"][0]["since_secs"], 80 * H);
        assert_eq!(
            v["titles"].as_array().unwrap().len(),
            2,
            "no game of the sessions is added"
        );
        assert_eq!(v["users"], json!([]));

        // A PS5 that does not say which one it is: nothing is kept of it, as before.
        let Json(v) = answer(&read, None, None, &asks(Some(Y26), None), NOW);
        assert_eq!(
            (&v["by"], &v["since"], &v["whole"]),
            (&json!(null), &json!(null), &json!(null))
        );
        assert_eq!(v["titles"][0]["since_secs"], json!(null));
        // What its log has now still counts the year, for this answer.
        let (_, with) = ps5(true);
        let Json(v) = answer(
            &read,
            None,
            with.sessions.as_ref(),
            &asks(Some(Y26), None),
            NOW,
        );
        assert_eq!((&v["by"], &v["since"]), (&json!("sessions"), &json!(SEPT)));
        assert_eq!(v["titles"][0]["since_secs"], 30 * H);
        assert_eq!(v["kept"], false);
    }

    #[test]
    fn two_ps5s_are_kept_apart_and_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("ps5up-played-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join(FILE);
        record_in(&f, "one", 5, t(&[("A", 1)]));
        record_in(&f, "two", 5, t(&[("A", 9)]));
        let (before, one) = record_in(&f, "one", 6, t(&[("A", 2)]));
        assert_eq!((before.len(), one.len()), (1, 2));
        assert_eq!(
            record_in(&f, "two", 6, Totals::new()).1,
            Days::from([(5, t(&[("A", 9)]))])
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
