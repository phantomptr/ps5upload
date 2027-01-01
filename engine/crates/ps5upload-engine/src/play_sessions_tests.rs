use super::*;

/// 2026-01-01 and 2027-01-01, 00:00 UTC.
const Y26: i64 = 1_767_225_600;
const Y27: i64 = 1_798_761_600;
/// 2026-12-30 12:00 UTC: "now" in these tests.
const AT: i64 = Y26 + 363 * DAY_SECS + 12 * 3600;
const H: u64 = 3600;
/// Two users of the PS5, as its log writes them.
const ONE: &str = "268435457";
const TWO: &str = "268435458";
const U1: u32 = 268_435_457;
const U2: u32 = 268_435_458;

/// A moment of 2026: its day (0: 1 January; 253: 11 September) and hour.
fn on(day: i64, hour: i64) -> i64 {
    Y26 + day * DAY_SECS + hour * 3600
}

/// A moment as the log writes it: `2026-09-11 18:22:05.000`.
fn text(secs: i64) -> String {
    let s = local::stamp(secs as u64 * 1000);
    format!(
        "{} {}:{}:{}.000",
        &s[..10],
        &s[11..13],
        &s[13..15],
        &s[15..17]
    )
}

/// A session's id as the log writes it: its start, in microseconds since year 1.
fn tick(start: i64) -> String {
    ((i128::from(start) + YEAR_ONE) * 1_000_000).to_string()
}

/// A row of the helper's answer: a session of `title` that ended at `end` after `secs` in front.
fn row(title: &str, end: i64, secs: i64, users: &[&str]) -> PlaySession {
    PlaySession {
        title_id: title.to_string(),
        created_date: text(end),
        app_session_id: tick(end - secs),
        fg_seconds: secs,
        users: users.iter().map(|u| u.to_string()).collect(),
    }
}

fn session(title: &str, end: i64, secs: u64, users: &[u32]) -> Session {
    Session {
        id: tick(end - secs as i64),
        title: title.to_string(),
        end,
        secs,
        users: users.to_vec(),
    }
}

fn console(sessions: Vec<Session>, runs: &[(i64, i64)]) -> Console {
    Console {
        sessions,
        runs: runs.to_vec(),
        ..Console::default()
    }
}

fn t(l: &[(&str, u64)]) -> Totals {
    l.iter().map(|(k, v)| (k.to_string(), *v)).collect()
}

/// A PS5's log for these tests, oldest row first (row 1). It answers the helper's questions the
/// way payload/src/activity.c does: newest first, a page of `page` rows at most, `next` the last
/// row looked at, `more` while rows wait below it.
struct Log {
    rows: Vec<PlaySession>,
    page: usize,
    asked: Vec<String>,
}

impl Log {
    fn new(rows: Vec<PlaySession>, page: usize) -> Self {
        Self {
            rows,
            page,
            asked: Vec::new(),
        }
    }

    fn answer(&mut self, question: &str) -> Result<ActivityDbQueryResponse, String> {
        self.asked.push(question.to_string());
        let mut parts = question
            .strip_prefix("play_sessions")
            .ok_or("unknown query")?
            .split(':')
            .skip(1);
        let before: usize = parts.next().map_or(0, |b| b.parse().unwrap());
        let limit: usize = parts.next().map_or(self.page, |l| l.parse().unwrap());
        let top = if before == 0 {
            self.rows.len()
        } else {
            before - 1
        };
        let lowest = top.saturating_sub(limit.min(self.page));
        let sessions: Vec<&PlaySession> = self.rows[lowest..top].iter().rev().collect();
        Ok(serde_json::from_value(json!({
            "sessions": sessions,
            "next": if top > lowest { lowest + 1 } else { before },
            "more": lowest > 0,
            "not_games": 0,
            "unreadable": 0,
            "has_date": true,
            "user_columns": 4,
            "source": "sl2_log",
        }))
        .unwrap())
    }

    /// One reading of it by an engine that keeps `c`.
    fn read(&mut self, c: &Console, at: i64) -> Asked {
        let known = c.sessions.iter().map(Session::key).collect();
        ask(&known, at, &mut |q| self.answer(q))
    }

    /// The same, taken in.
    fn read_into(&mut self, c: &mut Console, at: i64) -> (Reading, Merged) {
        let Asked::Read(r) = self.read(c, at) else {
            panic!("the log was not read");
        };
        let merged = merge(c, &r, at);
        (r, merged)
    }
}

/// Ten sessions of two games, one every ten days from 11 September on, each an hour.
fn ten() -> Vec<PlaySession> {
    (0..10)
        .map(|i| {
            let title = if i % 2 == 0 { "PPSA00001" } else { "PPSA00002" };
            row(title, on(253 + i * 10, 18), 3600, &[ONE, "-1", "-1", "-1"])
        })
        .collect()
}

#[test]
fn a_date_is_read_in_the_forms_a_log_may_write_it() {
    // 2026-09-11 18:22:05 UTC.
    let when = on(253, 18) + 22 * 60 + 5;
    assert_eq!(when, 1_789_150_925);
    for form in [
        "2026-09-11 18:22:05.123",
        "2026-09-11 18:22:05",
        "2026-09-11T18:22:05Z",
        "2026-09-11T18:22:05.123456Z",
        "2026/09/11 18:22:05",
        "2026-09-12T03:22:05+09:00",
        "2026-09-11T10:22:05-0800",
        "2026-09-11 18:22:05 +00",
        "  2026-09-11 18:22:05  ",
        // A number: seconds, milliseconds, microseconds, and the PS5's own microseconds since year 1.
        "1789150925",
        "1789150925123",
        "1789150925123456",
        "63924747725123456",
        "1789150925.5",
        "1789150925123.25",
    ] {
        assert_eq!(date_secs(form), Some(when), "{form}");
    }
    assert_eq!(date_secs("2026-09-11 18:22"), Some(when - 5));
    assert_eq!(date_secs("2026-09-11"), Some(on(253, 0)));
    assert_eq!(date_secs("2024-02-29"), Some(1_709_164_800));
    // The days are where they are said to be.
    assert_eq!(days_from_civil(1970, 1, 1), 0);
    assert_eq!(days_from_civil(2026, 1, 1) * DAY_SECS, Y26);
    assert_eq!(days_from_civil(2027, 1, 1) * DAY_SECS, Y27);
    assert_eq!(day(when), "2026-09-11");
}

#[test]
fn what_is_no_date_is_not_made_one() {
    for form in [
        "",
        "yesterday",
        "2026-13-01",
        "2026-02-29",
        "2026-09-31",
        "2026-09-11 24:00:00",
        "2026-09-11 18:61:00",
        "2026-09-11 18:22:05 PM",
        "2026-09-11 18:22:05.",
        "2026-09-11 18:22:05+25:00",
        "2026-09-11x",
        "11/09/2026",
        "11.09.2026 18:22",
        "2026-9-11",
        // Numbers that are no moment a PS5 has seen: a date written without dashes, a year.
        "20260911",
        "2026",
        "0",
        // A day counted from somewhere else (a Julian day), and what only looks like a number.
        "2461295.26534",
        "1789150925.",
        ".5",
        "1789150925.5.1",
        "17891e5",
        "99999999999999999999999999999999999999999",
        "2026-09-11 18:22:05.123 and a great deal more than a date",
    ] {
        assert_eq!(date_secs(form), None, "{form}");
    }
}

#[test]
fn a_user_is_a_number_and_nobody_is_nobody() {
    assert_eq!(user_of(ONE), Some(U1));
    assert_eq!(user_of("0x10000001"), Some(U1));
    assert_eq!(user_of(" 268435458 "), Some(U2));
    for nobody in [
        "-1",
        "0",
        "4294967295",
        "0xFFFFFFFF",
        "",
        "abc",
        "1.5",
        "99999999999",
    ] {
        assert_eq!(user_of(nobody), None, "{nobody}");
    }
}

#[test]
fn a_row_becomes_a_session_or_is_left_out() {
    let end = on(253, 18);
    let good = row("PPSA00001", end, 3600, &[TWO, "-1", ONE, ONE]);
    assert_eq!(
        row_of(&good, AT),
        Row::Session(Session {
            id: tick(end - 3600),
            title: "PPSA00001".to_string(),
            end,
            secs: 3600,
            users: vec![U1, U2],
        })
    );
    let with = |change: &dyn Fn(&mut PlaySession)| {
        let mut r = good.clone();
        change(&mut r);
        row_of(&r, AT)
    };
    // The system's own apps and what is no title id are no games.
    assert_eq!(with(&|r| r.title_id = "NPXS40028".into()), Row::NoGame);
    assert_eq!(with(&|r| r.title_id = "nptitle01".into()), Row::NoGame);
    assert_eq!(with(&|r| r.title_id = String::new()), Row::NoGame);
    // Without a day the id says when it began, and the seconds when it ended at the earliest.
    assert_eq!(with(&|r| r.created_date = String::new()), row_of(&good, AT));
    assert_eq!(with(&|r| r.created_date = "soon".into()), row_of(&good, AT));
    // Neither: no day, and none is made up.
    let neither = |r: &mut PlaySession| {
        r.created_date = String::new();
        r.app_session_id = "17".into();
    };
    assert_eq!(with(&neither), Row::Undated);
    // A day no PS5 can have logged: before there was one, or after now.
    assert_eq!(
        with(&|r| r.created_date = "2019-12-31 23:59:59".into()),
        Row::Undated
    );
    assert_eq!(
        with(&|r| r.created_date = text(AT + 3 * DAY_SECS)),
        Row::Undated
    );
    // A clock that runs half an hour ahead is still a clock.
    assert!(matches!(
        with(&|r| r.created_date = text(AT + 1800)),
        Row::Session(_)
    ));
    // Seconds that cannot be real count as none, and an id that is no number is no id.
    for secs in [-5, 400 * 86_400] {
        let Row::Session(s) = with(&|r| r.fg_seconds = secs) else {
            panic!("left out");
        };
        assert_eq!(s.secs, 0);
    }
    let Row::Session(s) = with(&|r| r.app_session_id = "abc".into()) else {
        panic!("left out");
    };
    assert_eq!(s.id, "");
}

/// Two pages as the helper writes them for the log of its own self-test
/// (payload/tests/activity_json_selftest.c, `play_sessions:0:4` and `play_sessions:20:3`), word for
/// word but for the second one's `more`, which ends the reading here: what one side writes, the
/// other reads.
#[test]
fn pages_as_the_helper_writes_them_are_read() {
    let pages = [
        r#"{"sessions":[{"title_id":"PPSA09999","created_date":"2026-12-30 08:01:12.004","app_session_id":"63902592072000000","fg_seconds":5400,"users":["268435458","-1","-1","-1"]},{"title_id":"PPSA01234","created_date":"2026-09-30 10:00:00.000","app_session_id":"","fg_seconds":7,"users":["268435457","-1","-1","-1"]},{"title_id":"PPSA01234","created_date":"","app_session_id":"","fg_seconds":33,"users":[]}],"next":20,"more":true,"not_games":0,"unreadable":1,"has_date":true,"user_columns":4,"source":"sl2_log"}"#,
        r#"{"sessions":[{"title_id":"PPSA01234","created_date":"2026\"09\\27","app_session_id":"","fg_seconds":32,"users":["268435457","-1","-1","-1"]}],"next":17,"more":false,"not_games":0,"unreadable":2,"has_date":true,"user_columns":4,"source":"sl2_log"}"#,
    ];
    let mut asked = Vec::new();
    let read = ask(&BTreeSet::new(), AT, &mut |q| {
        asked.push(q.to_string());
        serde_json::from_str(pages[asked.len() - 1]).map_err(|e| e.to_string())
    });
    assert_eq!(asked, ["play_sessions:0:64", "play_sessions:20"]);
    let Asked::Read(r) = read else {
        panic!("not read: {read:?}");
    };
    assert_eq!(
        r.rows,
        [
            Session {
                id: "63902592072000000".to_string(),
                title: "PPSA09999".to_string(),
                end: on(363, 8) + 72,
                secs: 5400,
                users: vec![U2],
            },
            Session {
                id: String::new(),
                title: "PPSA01234".to_string(),
                end: on(272, 10),
                secs: 7,
                users: vec![U1],
            },
        ]
    );
    // Two rows have no day that can be read: one has none, one has a day that is no date.
    assert_eq!((r.received, r.undated, r.unreadable, r.pages), (4, 2, 3, 2));
    assert_eq!(
        (r.whole, r.has_date, r.user_columns),
        (true, Some(true), Some(4))
    );
}

#[test]
fn a_first_reading_goes_down_to_the_oldest_row_and_a_later_one_stops_at_what_is_kept() {
    let mut log = Log::new(ten(), 3);
    let mut c = Console::default();
    let (r, m) = log.read_into(&mut c, AT);
    assert_eq!(
        log.asked,
        [
            "play_sessions:0:64",
            "play_sessions:8",
            "play_sessions:5",
            "play_sessions:2"
        ]
    );
    assert_eq!((r.pages, r.received, r.whole), (4, 10, true));
    assert_eq!((r.has_date, r.user_columns), (Some(true), Some(4)));
    assert_eq!((m.new, m.began), (10, true));
    assert_eq!(c.sessions.len(), 10);
    assert!(c.sessions.windows(2).all(|w| w[0].end < w[1].end));
    assert_eq!(c.runs, [(on(253, 18), AT)]);

    // Two more sessions since: the newest rows are all that is asked for.
    log.asked.clear();
    log.rows.push(row("PPSA00003", AT + 1000, 600, &[TWO]));
    log.rows
        .push(row("PPSA00001", AT + 5000, 1200, &[ONE, TWO]));
    let (r, m) = log.read_into(&mut c, AT + 6000);
    assert_eq!(log.asked, ["play_sessions:0:64"]);
    assert_eq!((r.pages, r.whole), (1, false));
    assert_eq!((m.new, m.began), (2, false));
    assert_eq!(c.sessions.len(), 12);
    assert_eq!(c.runs, [(on(253, 18), AT + 6000)]);

    // Nothing new: nothing changes but the time it is known until.
    let (_, m) = log.read_into(&mut c, AT + 9000);
    assert_eq!((m.new, c.sessions.len()), (0, 12));
    assert_eq!(c.runs, [(on(253, 18), AT + 9000)]);
}

#[test]
fn an_older_helper_and_a_broken_reading_keep_nothing() {
    let none = BTreeSet::new();
    let older = |text: &str| -> ActivityDbQueryResponse { serde_json::from_str(text).unwrap() };
    // An older helper, in its own words.
    let unknown = r#"{"rows":[],"source":"none","error":"unknown query"}"#;
    assert_eq!(
        ask(&none, AT, &mut |_| Ok(older(unknown))),
        Asked::Older("unknown query".to_string())
    );
    // A helper that answers something else.
    assert!(matches!(
        ask(&none, AT, &mut |_| Ok(older(
            r#"{"rows":[],"source":"scan"}"#
        ))),
        Asked::Older(_)
    ));
    // The log could not be read, or the PS5 did not answer.
    let cannot = r#"{"rows":[],"source":"none","error":"cannot read the system logger database"}"#;
    assert_eq!(
        ask(&none, AT, &mut |_| Ok(older(cannot))),
        Asked::Failed("cannot read the system logger database".to_string())
    );
    assert_eq!(
        ask(&none, AT, &mut |_| Err("no answer".to_string())),
        Asked::Failed("no answer".to_string())
    );

    // A reading that breaks off on the way is no reading: its first pages are not kept as if
    // they were the whole log.
    let mut log = Log::new(ten(), 3);
    let mut pages = 0;
    let broke = ask(&none, AT, &mut |q| {
        pages += 1;
        if pages == 3 {
            return Err("the connection dropped".to_string());
        }
        log.answer(q)
    });
    assert_eq!(broke, Asked::Failed("the connection dropped".to_string()));

    // Pages that do not go on, and a log without an end.
    let mut log = Log::new(ten(), 3);
    let stuck = ask(&none, AT, &mut |_| log.answer("play_sessions:0:3"));
    assert_eq!(
        stuck,
        Asked::Failed("the helper's pages do not go on".to_string())
    );
    let long: Vec<PlaySession> = (0..60)
        .map(|i| row("PPSA00001", on(200 + i, 12), 60, &[ONE]))
        .collect();
    assert!(matches!(
        Log::new(long, 1).read(&Console::default(), AT),
        Asked::Failed(e) if e.contains("40 pages")
    ));
}

#[test]
fn sessions_are_kept_once_and_stay_after_the_ps5_drops_them() {
    let mut log = Log::new(ten(), 64);
    let mut c = Console::default();
    log.read_into(&mut c, AT);
    // The PS5 drops its six oldest rows; a new session comes.
    log.rows.drain(..6);
    log.rows.push(row("PPSA00002", AT + 3600, 1800, &[ONE]));
    let (_, m) = log.read_into(&mut c, AT + 7200);
    assert_eq!((m.new, m.began), (1, false));
    assert_eq!(c.sessions.len(), 11, "what the PS5 dropped stays");
    assert_eq!(c.runs, [(on(253, 18), AT + 7200)]);
    // Read again and again: never one twice.
    for i in 0..3 {
        log.read_into(&mut c, AT + 7300 + i);
    }
    let mut keys: Vec<Key> = c.sessions.iter().map(Session::key).collect();
    keys.dedup();
    assert_eq!((c.sessions.len(), keys.len()), (11, 11));

    // The same session with its users, where they were not known before: they are filled in, and
    // it stays one session.
    let mut c = console(
        vec![session("PPSA00001", on(253, 18), 3600, &[])],
        &[(on(253, 18), AT)],
    );
    let mut log = Log::new(vec![row("PPSA00001", on(253, 18), 3600, &[ONE, TWO])], 64);
    let (_, m) = log.read_into(&mut c, AT);
    assert_eq!((m.new, c.sessions.len()), (0, 1));
    assert_eq!(c.sessions[0].users, [U1, U2]);

    // Without an id, the game, the end and the seconds tell sessions apart.
    let no_id = |end: i64| {
        let mut r = row("PPSA00001", end, 3600, &[ONE]);
        r.app_session_id = String::new();
        r
    };
    let mut c = Console::default();
    let mut log = Log::new(vec![no_id(on(253, 18)), no_id(on(254, 18))], 64);
    log.read_into(&mut c, AT);
    log.read_into(&mut c, AT + 60);
    assert_eq!(c.sessions.len(), 2);

    // A session without seconds is nothing to count: not kept, but the log began there.
    let mut c = Console::default();
    let mut log = Log::new(
        vec![
            row("PPSA00001", on(250, 12), 0, &[ONE]),
            row("PPSA00001", on(253, 18), 3600, &[ONE]),
        ],
        64,
    );
    log.read_into(&mut c, AT);
    assert_eq!(c.sessions.len(), 1);
    assert_eq!(c.runs, [(on(250, 12), AT)]);
}

#[test]
fn a_reading_that_knows_none_of_the_log_begins_again_and_says_so() {
    let mut log = Log::new(ten(), 64);
    let mut c = Console::default();
    log.read_into(&mut c, on(300, 0));
    assert_eq!(c.sessions.len(), 5, "the five that had ended by then");
    assert_eq!(c.runs, [(on(253, 18), on(300, 0))]);
    // By the next reading the PS5 kept only its two newest sessions: what was between is gone.
    log.rows.drain(..8);
    let (_, m) = log.read_into(&mut c, AT);
    assert_eq!((m.new, m.began), (2, true));
    assert_eq!(c.sessions.len(), 7, "what was kept before stays");
    assert_eq!(c.runs, [(on(253, 18), on(300, 0)), (on(333, 18), AT)]);
    let p = played(&c, Y26, None, AT).unwrap();
    assert!(p.gaps && !p.whole);
    assert_eq!(p.since, on(253, 18));
    assert_eq!(p.secs, t(&[("PPSA00001", 4 * H), ("PPSA00002", 3 * H)]));

    // A log that is empty now says nothing: no run begins, and none goes on.
    log.rows.clear();
    let (r, m) = log.read_into(&mut c, AT + 500);
    assert_eq!((r.received, r.whole, m.new, m.began), (0, true, 0, false));
    assert_eq!(c.runs.len(), 2);
    assert_eq!(c.runs[1], (on(333, 18), AT));

    // A reading that stopped at a session which is no longer kept is not taken in: it is neither
    // all of the log nor known to go on from what is kept.
    let mut other = Console::default();
    let half = Reading {
        rows: vec![session("PPSA00001", on(360, 1), 60, &[U1])],
        whole: false,
        ..Reading::default()
    };
    assert_eq!(merge(&mut other, &half, AT), Merged::default());
    assert_eq!(other, Console::default());
}

#[test]
fn a_log_that_reaches_back_before_the_last_reading_goes_on() {
    // Kept until day 300; the last session before that reading ended on day 290.
    let mut c = console(
        vec![session("PPSA00001", on(290, 18), 3600, &[U1])],
        &[(on(253, 18), on(300, 0))],
    );
    // Now the log begins on day 295 with a game that was only opened (no seconds, so it was never
    // kept), and has one session since. It reaches back to before the last reading: nothing
    // after that reading can have been dropped unread.
    let mut log = Log::new(
        vec![
            row("PPSA00002", on(295, 12), 0, &[ONE]),
            row("PPSA00002", on(320, 12), 1800, &[ONE]),
        ],
        64,
    );
    let (_, m) = log.read_into(&mut c, AT);
    assert_eq!((m.new, m.began), (1, false));
    assert_eq!(c.runs, [(on(253, 18), AT)]);
    assert!(!played(&c, Y26, None, AT).unwrap().gaps);

    // A log that begins on the day of the last reading may have dropped rows the same day: with a
    // clock that is not this computer's, that is not known. A new run.
    let mut c = console(
        vec![session("PPSA00001", on(290, 18), 3600, &[U1])],
        &[(on(253, 18), on(300, 0))],
    );
    let mut log = Log::new(vec![row("PPSA00002", on(299, 20), 1800, &[ONE])], 64);
    let (_, m) = log.read_into(&mut c, AT);
    assert!(m.began);
    assert_eq!(c.runs.len(), 2);
    assert!(played(&c, Y26, None, AT).unwrap().gaps);
}

#[test]
fn what_is_too_old_or_too_much_goes_and_the_rest_stays_true() {
    // Sessions of four years ago and of this year, complete since then.
    let old = AT - 4 * 366 * DAY_SECS;
    let mut c = console(
        vec![
            session("PPSA00001", old, 3600, &[U1]),
            session("PPSA00002", on(253, 18), 3600, &[U1]),
        ],
        &[(old, AT - 60)],
    );
    c.names.insert("PPSA00001".into(), "Long ago".into());
    c.names.insert("PPSA00002".into(), "This year".into());
    prune(&mut c, AT);
    assert_eq!(c.sessions.len(), 1);
    assert_eq!(
        c.runs,
        [(AT - KEEP, AT - 60)],
        "complete only for what is kept"
    );
    assert_eq!(c.names.len(), 1, "a name without a session goes with it");
    // A run that ended before what is kept is gone.
    let mut c = console(vec![], &[(old, old + 60), (on(1, 0), AT)]);
    prune(&mut c, AT);
    assert_eq!(c.runs, [(on(1, 0), AT)]);

    // More than a PS5's worth: the oldest go, and with them anything that ended when they did.
    let many: Vec<Session> = (0..MAX_KEPT as i64 + 3)
        .map(|i| Session {
            id: i.to_string(),
            title: "PPSA00001".to_string(),
            end: on(1, 0) + (i / 2) * 60,
            secs: 60,
            users: vec![],
        })
        .collect();
    let mut c = console(many, &[(on(1, 0), AT)]);
    prune(&mut c, AT);
    assert_eq!(c.sessions.len(), MAX_KEPT - 1);
    assert_eq!(c.sessions[0].end, on(1, 0) + 2 * 60);
    assert_eq!(
        c.runs,
        [(on(1, 0) + 61, AT)],
        "complete from right after the newest one dropped"
    );
}

#[test]
fn a_year_is_counted_from_where_the_sessions_begin() {
    let c = console(
        vec![
            session("PPSA00001", on(253, 18), 2 * H, &[U1]),
            session("PPSA00002", on(300, 20), H, &[U1, U2]),
            session("PPSA00001", on(362, 9), H / 2, &[U2]),
        ],
        &[(on(253, 18), AT)],
    );
    let p = played(&c, Y26, None, AT).unwrap();
    assert_eq!((p.since, p.whole, p.gaps), (on(253, 18), false, false));
    assert_eq!(p.unknown, on(253, 18) - Y26);
    assert_eq!(p.secs, t(&[("PPSA00001", 2 * H + H / 2), ("PPSA00002", H)]));
    // Who played: a session two played counts for both, the one who played most first.
    assert_eq!(
        p.users,
        [
            (U1, t(&[("PPSA00001", 2 * H), ("PPSA00002", H)])),
            (U2, t(&[("PPSA00001", H / 2), ("PPSA00002", H)])),
        ]
    );

    // Sessions that reach back to before the year say all of it.
    let whole = console(c.sessions.clone(), &[(Y26 - 40 * DAY_SECS, AT)]);
    let p = played(&whole, Y26, None, AT).unwrap();
    assert_eq!((p.since, p.whole, p.gaps), (Y26, true, false));
    assert_eq!(p.unknown, 0);

    // Nothing is known of a time before the sessions begin, or without any.
    assert_eq!(played(&c, Y26 - 365 * DAY_SECS, Some(Y26), AT), None);
    assert_eq!(played(&Console::default(), Y26, None, AT), None);
    // And a time with nothing played in it is known as that.
    let p = played(&c, on(310, 0), Some(on(320, 0)), AT).unwrap();
    assert!(p.whole && p.secs.is_empty() && p.users.is_empty());
}

#[test]
fn a_year_that_is_over_ends_where_the_next_begins() {
    let later = Y27 + 20 * DAY_SECS;
    let c = console(
        vec![
            session("PPSA00001", Y26 - 3600, H, &[U1]),
            session("PPSA00001", on(300, 20), 2 * H, &[U1]),
            session("PPSA00002", Y27 + 3600, 3 * H, &[U1]),
        ],
        &[(Y26 - 30 * DAY_SECS, later)],
    );
    let p = played(&c, Y26, Some(Y27), later).unwrap();
    assert_eq!((p.since, p.whole, p.gaps), (Y26, true, false));
    assert_eq!(p.unknown, 0);
    assert_eq!(p.secs, t(&[("PPSA00001", 2 * H)]));
    // The year still running: from its start until now.
    let p = played(&c, Y27, None, later).unwrap();
    assert_eq!(p.secs, t(&[("PPSA00002", 3 * H)]));
    assert_eq!((p.whole, p.unknown), (true, 0));
}

#[test]
fn times_the_log_was_not_read_for_are_gaps() {
    let sessions = vec![
        session("PPSA00001", on(70, 12), H, &[U1]),
        session("PPSA00001", on(260, 12), H, &[U1]),
    ];
    // Read from day 60 to day 120, then again from day 250 on: the PS5 had dropped what was
    // between.
    let c = console(
        sessions.clone(),
        &[(on(60, 0), on(120, 0)), (on(250, 0), AT)],
    );
    let p = played(&c, Y26, None, AT).unwrap();
    assert_eq!((p.since, p.whole, p.gaps), (on(60, 0), false, true));
    assert_eq!(
        p.unknown,
        (60 + 130) * DAY_SECS,
        "before day 60, and from day 120 to day 250"
    );
    assert_eq!(
        p.secs,
        t(&[("PPSA00001", 2 * H)]),
        "what is known is counted"
    );
    // Also with the year's start known: not all of it is.
    let c2 = console(sessions.clone(), &[(Y26 - 5, on(120, 0)), (on(250, 0), AT)]);
    let p = played(&c2, Y26, None, AT).unwrap();
    assert_eq!((p.since, p.whole, p.gaps), (Y26, false, true));

    // The log could not be read today (an older helper again): the time since the last reading
    // is not known.
    let c3 = console(sessions.clone(), &[(Y26 - 5, on(300, 0))]);
    let p = played(&c3, Y26, None, AT).unwrap();
    assert_eq!((p.whole, p.gaps), (false, true));
    assert_eq!(p.unknown, AT - on(300, 0));
    // A time that ended before that is whole all the same.
    let p = played(&c3, on(100, 0), Some(on(200, 0)), AT).unwrap();
    assert_eq!((p.whole, p.gaps), (true, false));

    // Two runs that lie over each other count no moment twice.
    let c4 = console(sessions, &[(on(60, 0), on(120, 0)), (on(119, 12), AT)]);
    let p = played(&c4, Y26, None, AT).unwrap();
    assert!(p.gaps);
    assert_eq!(p.unknown, 60 * DAY_SECS);
}

#[test]
fn no_more_users_than_a_ps5_has_are_listed() {
    let sessions: Vec<Session> = (0..40u32)
        .map(|i| {
            session(
                "PPSA00001",
                on(300, 0) + i64::from(i),
                60 + u64::from(i),
                &[1000 + i],
            )
        })
        .collect();
    let p = played(&console(sessions, &[(on(250, 0), AT)]), Y26, None, AT).unwrap();
    assert_eq!(p.users.len(), MAX_USERS);
    assert_eq!(p.users[0].0, 1039, "the one who played most first");
}

/// A folder for one test's file.
fn folder(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("ps5up-sessions-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The PS5's play time as it comes with a reading: the games' names.
fn names(l: &[(&str, &str)]) -> ActivityDbQueryResponse {
    let rows: Vec<_> = l
        .iter()
        .map(|(id, name)| json!({"title_id": id, "name": name, "total_seconds": 60}))
        .collect();
    serde_json::from_value(json!({"rows": rows, "source": "app_db"})).unwrap()
}

#[test]
fn two_ps5s_are_kept_apart_in_the_file_with_their_games_names() {
    let dir = folder("file");
    let path = dir.join(FILE);
    let host = "198.51.100.71";
    // The firmware is at hand when a status check has answered.
    crate::helper_silence::after_status_ok(
        host,
        &json!({ "ps5_kernel": "r229358/releases/13.60 Jul 17 2026 02:16:29" }),
    );
    let mut log = Log::new(ten(), 4);
    let known = names(&[("PPSA00001", "First game"), ("PPSA00009", "Never played")]);
    let one = keep_in(&path, "ONE", host, &known, AT, &mut |q| log.answer(q)).unwrap();
    assert_eq!(one.sessions.len(), 10);
    assert_eq!(one.name("PPSA00001"), Some("First game"));
    assert_eq!(one.name("PPSA00002"), None, "the PS5 gave it no name");
    assert_eq!(
        one.name("PPSA00009"),
        None,
        "a game without a session has no name here"
    );
    assert_eq!(one.firmware.as_deref(), Some("13.60"));

    let mut other = Log::new(vec![row("PPSA00007", on(100, 1), 60, &[TWO])], 4);
    let two = keep_in(&path, "TWO", "198.51.100.72", &names(&[]), AT, &mut |q| {
        other.answer(q)
    })
    .unwrap();
    assert_eq!((two.sessions.len(), two.firmware.as_deref()), (1, None));

    // After a restart: what was kept is read from the file, and a game that is gone from the PS5
    // keeps its name.
    let mut gone = Log::new(Vec::new(), 4);
    let again = keep_in(&path, "ONE", host, &names(&[]), AT + 60, &mut |q| {
        gone.answer(q)
    })
    .unwrap();
    assert_eq!(again.sessions, one.sessions);
    assert_eq!(again.name("PPSA00001"), Some("First game"));
    // An older helper: what is kept stays as it is, and is still answered.
    let unknown = || -> Result<ActivityDbQueryResponse, String> {
        Ok(serde_json::from_str(r#"{"rows":[],"source":"none","error":"unknown query"}"#).unwrap())
    };
    let kept = keep_in(&path, "ONE", host, &names(&[]), AT + 120, &mut |_| {
        unknown()
    })
    .unwrap();
    assert_eq!(kept, again);
    // And of a PS5 that never had sessions read, nothing is kept and no entry is made.
    assert_eq!(
        keep_in(&path, "THREE", host, &names(&[]), AT, &mut |_| unknown()),
        None
    );
    let all: Kept = local::load_from(&path);
    assert_eq!(
        all.consoles.keys().collect::<Vec<_>>(),
        ["ONE", "TWO"],
        "one entry per PS5 that has sessions"
    );

    // A reading that finds nothing new is not worth writing the file for: only its time moved.
    let until = |path: &std::path::Path| -> i64 {
        let all: Kept = local::load_from(path);
        all.consoles["TWO"].runs[0].1
    };
    let mut same = Log::new(vec![row("PPSA00007", on(100, 1), 60, &[TWO])], 4);
    let soon = keep_in(
        &path,
        "TWO",
        "198.51.100.72",
        &names(&[]),
        AT + 600,
        &mut |q| same.answer(q),
    )
    .unwrap();
    assert_eq!(
        soon.runs,
        [(on(100, 1), AT + 600)],
        "the answer knows it was just read"
    );
    assert_eq!(
        until(&path),
        AT,
        "the file keeps the older time, which claims less"
    );
    keep_in(
        &path,
        "TWO",
        "198.51.100.72",
        &names(&[]),
        AT + 7200,
        &mut |q| same.answer(q),
    );
    assert_eq!(until(&path), AT + 7200, "an hour on, it is written");

    // Sessions whose day cannot be read are not kept; how many there were is.
    let mut odd = Log::new(vec![row("PPSA00001", on(100, 1), 60, &[ONE])], 4);
    odd.rows[0].created_date = "the eleventh".into();
    odd.rows[0].app_session_id = String::new();
    assert_eq!(
        keep_in(&path, "FOUR", host, &names(&[]), AT, &mut |q| odd.answer(q)),
        None
    );
    let all: Kept = local::load_from(&path);
    assert_eq!(all.consoles["FOUR"].undated, 1);
    assert!(all.consoles["FOUR"].sessions.is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_bug_reports_summary_is_counts_and_two_days() {
    let mut c = console(
        vec![
            session("PPSA00001", on(253, 18), 2 * H, &[U1]),
            session("PPSA00002", on(300, 20), H, &[U1, U2]),
            session("PPSA00001", on(362, 9), H / 2, &[U2]),
        ],
        &[(on(253, 18), on(300, 0)), (on(301, 0), AT)],
    );
    c.names.insert("PPSA00001".into(), "A private game".into());
    c.undated = 4;
    // All of it, and nothing else: no game, no name, no user, no id, no time of day, no session.
    assert_eq!(
        summary(&c),
        json!({
            "sessions": 3,
            "titles": 2,
            "users": 2,
            "first_day": "2026-09-11",
            "last_day": "2026-12-29",
            "undated": 4,
            "breaks": 1,
        })
    );
    c.firmware = Some("13.60".into());
    let with = summary(&c);
    assert_eq!(with["firmware"], "13.60");
    assert_eq!(with.as_object().unwrap().len(), 8);
    let said = with.to_string();
    for private in ["PPSA", "private", "26843545", "63", "18:", ":00"] {
        assert!(!said.contains(private), "{private} in {said}");
    }
    // A PS5 of which only undated sessions were seen has no days.
    let none = Console {
        undated: 9,
        ..Console::default()
    };
    assert_eq!(
        summary(&none),
        json!({
            "sessions": 0, "titles": 0, "users": 0, "first_day": null, "last_day": null,
            "undated": 9, "breaks": 0,
        })
    );

    // What the report takes: one summary per PS5, without the id it is kept under.
    let dir = folder("summary");
    let path = dir.join(FILE);
    let mut all = Kept::default();
    all.consoles.insert("AABBCCDDEEFF".to_string(), c);
    all.consoles.insert("001122334455".to_string(), none);
    local::save_to(&path, &all).unwrap();
    let report = summary_of(&path);
    assert_eq!(report.as_array().unwrap().len(), 2);
    assert_eq!(report[1], with);
    let said = report.to_string();
    assert!(
        !said.contains("AABBCC") && !said.contains("001122"),
        "{said}"
    );
    assert_eq!(summary_of(&dir.join("none.json")), json!([]));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_logs_line_is_counts_and_days_and_is_not_said_twice() {
    let mut log = Log::new(ten(), 4);
    let mut c = Console::default();
    let (r, m) = log.read_into(&mut c, AT);
    let host = "198.51.100.73";
    let line = reading_line(host, &r, &m, &c, true);
    assert_eq!(
        line,
        "play sessions: the PS5 at 198.51.100.73: 10 received in 3 page(s) (0 without a day that can be read, 0 no games, 0 unreadable), 10 new, 10 kept, 2026-09-11 to 2026-12-10; its log: day column yes, user columns 4"
    );
    for private in ["PPSA", "26843545", "18:"] {
        assert!(!line.contains(private), "{private} in {line}");
    }
    // A reading that knew none of the log's sessions says so.
    log.rows.clear();
    log.rows.push(row("PPSA00001", AT + 60, 600, &[ONE]));
    log.rows.push(row("PPSA00002", AT + 7200, 600, &[ONE]));
    let (r, m) = log.read_into(&mut c, AT + 3 * DAY_SECS);
    assert!(reading_line(host, &r, &m, &c, true).contains(
        ", 2 new, 12 kept, 2026-09-11 to 2026-12-30, none of them known: the log had dropped what was before;"
    ));

    // A PS5 that does not say which one it is: all of its log is read each time, and nothing is
    // kept (the line says so).
    let mut log = Log::new(ten(), 4);
    let now = unkept(host, AT, &mut |q| log.answer(q)).unwrap();
    assert_eq!(
        (now.sessions.len(), now.runs.as_slice()),
        (10, &[(on(253, 18), AT)][..])
    );
    assert_eq!(log.asked.len(), 3, "down to the oldest row");
    let (r, m) = Log::new(ten(), 4).read_into(&mut Console::default(), AT);
    assert!(reading_line(host, &r, &m, &now, false).contains(
        ", 10 new, 10 read and not kept (the PS5 does not say which one it is), 2026-09-11"
    ));
    let unknown = r#"{"rows":[],"source":"none","error":"unknown query"}"#;
    assert_eq!(
        unkept(
            host,
            AT,
            &mut |_| Ok(serde_json::from_str(unknown).unwrap())
        ),
        None
    );
    assert_eq!(
        unkept(host, AT, &mut |_| Err("no answer".to_string())),
        None
    );

    // The same line for the same PS5 within the hour is written once.
    assert!(!said_already(host, "a line"));
    assert!(said_already(host, "a line"));
    assert!(!said_already(host, "another"));
    assert!(
        !said_already(host, "a line"),
        "what changed back is new again"
    );
    assert!(
        !said_already("198.51.100.74", "a line"),
        "each PS5 has its own"
    );
}

#[test]
fn a_start_is_only_what_fits_the_end_and_the_seconds() {
    // 2025-09-11 20:00 on the PS5's clock.
    let (id, start) = ("63893217600000000", 1_757_620_800);
    let at = |id: &str, end: i64| {
        let s = Session {
            id: id.into(),
            title: "PPSA00001".into(),
            end,
            secs: 3600,
            users: Vec::new(),
        };
        s.start()
    };
    assert_eq!(at(id, start + 3600), Some(start));
    assert_eq!(at(id, start + 90_000), Some(start));
    assert_eq!(at(id, start + 1800), None);
    assert_eq!(at("12", start), None);
    assert_eq!(at("", start), None);
}
