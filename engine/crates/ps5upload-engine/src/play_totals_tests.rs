use super::*;

const T0: i64 = 1_800_000_000;
const DAY: i64 = DAY_SECS;
const H: u64 = 3600;

/// `(title, seconds, from_log)` as a helper answers them.
fn read(rows: &[(&str, u64, Option<bool>)]) -> ActivityDbQueryResponse {
    let rows: Vec<_> = rows
        .iter()
        .map(|(t, s, log)| {
            let mut r = json!({"title_id": t, "total_seconds": s});
            if let Some(log) = log {
                r["from_log"] = json!(log);
            }
            r
        })
        .collect();
    serde_json::from_value(json!({"rows": rows, "source": "app_db"})).unwrap()
}

/// The PS5's own number for one game.
fn own(secs: u64) -> ActivityDbQueryResponse {
    read(&[("PPSA00001", secs, Some(false))])
}

/// Readings of PPSA00001 `(when, what was read)`, and the total each left.
fn totals(days: &Days, reads: &[(i64, ActivityDbQueryResponse)]) -> Vec<u64> {
    let mut kept = Titles::new();
    reads
        .iter()
        .map(|(at, r)| {
            count(&mut kept, days, r, *at);
            kept.get("PPSA00001").map_or(0, Kept::total)
        })
        .collect()
}

#[test]
fn a_reinstalled_game_keeps_the_hours_from_before_once() {
    let got = totals(
        &Days::new(),
        &[
            (T0, own(100 * H)),
            (T0 + 60, own(100 * H)),
            (T0 + DAY, own(H)),
            (T0 + DAY + 60, own(H)),
            (T0 + 2 * DAY, own(5 * H)),
            // And again.
            (T0 + 4 * DAY, own(2 * H)),
            (T0 + 5 * DAY, own(3 * H)),
        ],
    );
    assert_eq!(got, [100, 100, 101, 101, 105, 107, 108].map(|h| h * H));
}

#[test]
fn a_game_that_is_away_keeps_its_hours_until_it_is_back() {
    let failed: ActivityDbQueryResponse =
        serde_json::from_value(json!({"rows": [], "source": "none", "error": "no"})).unwrap();
    let mut log_only = own(7);
    log_only.source = "sl2_log".to_string();
    let got = totals(
        &Days::new(),
        &[
            (T0, own(100 * H)),
            (T0 + 60, read(&[])),
            (T0 + 90, failed),
            (T0 + 120, log_only),
            (T0 + 150, own(0)),
            // Removed: only the log's few weeks are left of it, and those shrink.
            (T0 + DAY, read(&[("PPSA00001", 20 * H, Some(true))])),
            (T0 + 9 * DAY, read(&[("PPSA00001", 4 * H, Some(true))])),
            (T0 + 10 * DAY, own(2 * H)),
        ],
    );
    assert_eq!(got[..7], [100 * H; 7]);
    assert_eq!(got[7], 102 * H);
}

#[test]
fn a_helper_that_does_not_say_where_a_number_is_from_never_starts_a_reset() {
    let old = |s| read(&[("PPSA00001", s, None)]);
    let got = totals(
        &Days::new(),
        &[
            (T0, old(100 * H)),
            (T0 + DAY, old(101 * H)),
            (T0 + 2 * DAY, old(20 * H)),
            (T0 + 9 * DAY, old(4 * H)),
            // The updated helper says it is the PS5's own.
            (T0 + 10 * DAY, own(5 * H)),
        ],
    );
    assert_eq!(got, [100, 101, 101, 101, 106].map(|h| h * H));
}

#[test]
fn an_answer_that_comes_late_changes_nothing() {
    let got = totals(
        &Days::new(),
        &[
            (T0, own(3 * H)),
            (T0 + 30, own(3 * H + 20)),
            (T0 + 10, own(3 * H)),
            (T0 + 40, own(3 * H + 20)),
        ],
    );
    assert_eq!(got, [3 * H, 3 * H + 20, 3 * H + 20, 3 * H + 20]);
    // The clock of this computer set back by a year is not a late answer: counting goes on.
    let got = totals(
        &Days::new(),
        &[
            (T0, own(3 * H)),
            (T0 - 365 * DAY, own(4 * H)),
            (T0 - 364 * DAY, own(H)),
        ],
    );
    assert_eq!(got, [3, 4, 5].map(|h| h * H));
}

#[test]
fn no_more_is_counted_than_can_have_been_played() {
    // A part of the total goes and comes back within minutes (one user's, on a PS5 with two).
    let got = totals(
        &Days::new(),
        &[
            (T0, own(100 * H)),
            (T0 + 60, own(60 * H)),
            (T0 + 120, own(100 * H)),
            (T0 + DAY, own(101 * H)),
        ],
    );
    assert_eq!(got, [100, 100, 100, 101].map(|h| h * H));
    // A long session the PS5 adds only when it ends does count.
    let got = totals(&Days::new(), &[(T0, own(100 * H)), (T0 + 60, own(112 * H))]);
    assert_eq!(got[1], 112 * H);
}

/// A second game with sessions, so the log is one that can be read; `log` is what it has of the first.
fn own_with_log(secs: u64, log: u64) -> ActivityDbQueryResponse {
    let mut r = read(&[
        ("PPSA00001", secs, Some(false)),
        ("PPSA00002", 9 * H, Some(true)),
    ]);
    r.rows[0].log_seconds = Some(log as i64);
    r
}

#[test]
fn what_is_left_when_a_user_was_removed_is_not_counted_again() {
    // 60 h of one user and 40 h of another, who is removed; nobody looks for five days.
    let got = totals(
        &Days::new(),
        &[
            (T0, own_with_log(100 * H, 8 * H)),
            (T0 + 5 * DAY, own_with_log(60 * H, 6 * H)),
            (T0 + 6 * DAY, own_with_log(62 * H, 8 * H)),
        ],
    );
    assert_eq!(got, [100, 100, 102].map(|h| h * H));
    // Installed again and played for 30 h in those days: the log has them.
    let got = totals(
        &Days::new(),
        &[
            (T0, own_with_log(100 * H, 8 * H)),
            (T0 + 5 * DAY, own_with_log(30 * H, 38 * H)),
        ],
    );
    assert_eq!(got, [100, 130].map(|h| h * H));
    // A log with nothing in it says nothing, nor does one for months ago.
    let mut empty = own(4 * H);
    empty.rows[0].log_seconds = Some(0);
    let got = totals(
        &Days::new(),
        &[
            (T0, own_with_log(100 * H, 8 * H)),
            (T0 + 5 * DAY, empty),
            (T0 + 65 * DAY, own_with_log(3 * H, H)),
        ],
    );
    assert_eq!(got, [100, 104, 107].map(|h| h * H));
}

#[test]
fn two_answers_of_one_second_count_once() {
    let got = totals(
        &Days::new(),
        &[(T0, own(H)), (T0, own(H / 2)), (T0 + 9, own(H))],
    );
    assert_eq!(got, [H; 3]);
}

#[test]
fn a_removed_game_set_by_hand_counts_from_nothing_when_it_is_back() {
    let d = dir("removed");
    let f = d.join(FILE);
    let none = Days::new();
    let gone = read(&[("PPSA00001", 20 * H, Some(true))]);
    let set = set_in(&f, "one", &gone, "PPSA00001", Some(150 * H), T0).unwrap();
    assert_eq!((set.secs, set.total_secs), (20 * H, 150 * H));
    let back = record_in(&f, "one", &none, &own(25 * H), T0 + 3 * DAY).unwrap();
    assert_eq!(back["PPSA00001"].total(), 175 * H);
    let set = set_in(&f, "one", &gone, "PPSA00001", None, T0 + 4 * DAY).unwrap();
    assert_eq!(set.total_secs, 20 * H);
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn what_was_kept_by_day_before_says_where_a_game_stood() {
    let day = (T0 / DAY) as u32;
    let t = |s: u64| BTreeMap::from([("PPSA00001".to_string(), s)]);
    // 100 h, removed (the log's rest), and back before the first reading here.
    let days = Days::from([
        (day - 20, t(90 * H)),
        (day - 9, t(100 * H)),
        (day - 5, t(20 * H)),
    ]);
    assert_eq!(
        totals(&days, &[(T0, own(2 * H)), (T0 + DAY, own(3 * H))]),
        [102 * H, 103 * H]
    );
    assert_eq!(totals(&days, &[(T0, own(103 * H))]), [103 * H]);
    // The days are asked once: thinned out or not, they never count again.
    let mut kept = Titles::new();
    count(&mut kept, &days, &own(2 * H), T0);
    count(&mut kept, &Days::new(), &own(3 * H), T0 + DAY);
    count(&mut kept, &days, &own(4 * H), T0 + 2 * DAY);
    assert_eq!(kept["PPSA00001"].total(), 104 * H);
}

#[test]
fn a_total_set_by_hand_stays_and_new_play_adds_to_it() {
    let mut k = Kept {
        last: 10 * H,
        at: T0,
        ..Kept::default()
    };
    k.set(Some(250 * H), 10 * H, T0);
    assert_eq!((k.total(), k.chosen), (250 * H, true));
    k.read(12 * H, T0 + DAY, true, None);
    assert_eq!(k.total(), 252 * H);
    k.read(H, T0 + 2 * DAY, true, None);
    assert_eq!(k.total(), 253 * H, "through a reinstall");
    // Less than the PS5 says, down to nothing.
    k.set(Some(0), H, T0 + 2 * DAY);
    assert_eq!(k.total(), 0);
    k.read(3 * H, T0 + 3 * DAY, true, None);
    assert_eq!(k.total(), 2 * H);
    k.read(H, T0 + 4 * DAY, true, None);
    assert_eq!(k.total(), 3 * H);
    // Back to the PS5's number, without the hours from before.
    k.set(None, H, T0 + 4 * DAY);
    assert_eq!(k.total(), H);
}

#[test]
fn a_game_with_no_number_can_be_set_and_its_own_number_does_not_come_on_top() {
    let mut k = Kept::default();
    k.set(Some(80 * H), 0, T0);
    // It was only missing from that answer: 300 h can't have been played since.
    let mut there = k.clone();
    there.read(300 * H, T0 + DAY, true, None);
    assert_eq!(there.total(), 80 * H);
    // Just installed again: what is played now adds up.
    k.read(2 * H, T0 + DAY, true, None);
    assert_eq!(k.total(), 82 * H);
}

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("ps5up-totals-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn the_file_keeps_each_ps5_apart_through_restarts() {
    let d = dir("file");
    let f = d.join(FILE);
    let none = Days::new();
    record_in(&f, "one", &none, &own(100 * H), T0).unwrap();
    record_in(&f, "two", &none, &own(7 * H), T0).unwrap();
    let one = record_in(&f, "one", &none, &own(H), T0 + DAY).unwrap();
    assert_eq!(one["PPSA00001"].total(), 101 * H);
    let set = set_in(&f, "two", &own(7 * H), "PPSA00001", Some(9 * H), T0 + 5).unwrap();
    assert_eq!((set.secs, set.total_secs, set.chosen), (7 * H, 9 * H, true));
    let two = record_in(&f, "two", &none, &read(&[]), T0 + DAY).unwrap();
    assert_eq!(two["PPSA00001"].total(), 9 * H);
    let one = record_in(&f, "one", &none, &own(H), T0 + DAY + 9).unwrap();
    assert_eq!(one["PPSA00001"].total(), 101 * H);

    // A reading that says the same is not worth a write; one much later is.
    let before = std::fs::read(&f).unwrap();
    record_in(&f, "one", &none, &own(H), T0 + DAY + 60).unwrap();
    assert_eq!(std::fs::read(&f).unwrap(), before);
    record_in(&f, "one", &none, &own(H), T0 + 3 * DAY).unwrap();
    assert_ne!(std::fs::read(&f).unwrap(), before);
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn a_file_that_cannot_be_read_is_not_written_over() {
    let d = dir("unread");
    // A folder in its place: there, and not readable as a file.
    let f = d.join(FILE);
    std::fs::create_dir(&f).unwrap();
    assert!(record_in(&f, "one", &Days::new(), &own(H), T0).is_none());
    assert!(set_in(&f, "one", &own(H), "PPSA00001", Some(1), T0).is_err());
    assert!(f.is_dir());
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn the_list_has_the_ps5s_number_beside_the_total_and_the_games_it_left_out() {
    let mut kept = Titles::new();
    let mut first = read(&[
        ("PPSA00001", 100 * H, Some(false)),
        ("PPSA00002", 50 * H, Some(false)),
    ]);
    first.rows[1].name = Some("Away".to_string());
    count(&mut kept, &Days::new(), &first, T0);
    let now = read(&[
        ("PPSA00001", H, Some(false)),
        ("PPSA00003", 9 * H, Some(true)),
        ("PPSA00004", 0, Some(true)),
    ]);
    count(&mut kept, &Days::new(), &now, T0 + DAY);
    let line = |t: &Title| (t.title_id.clone(), t.secs / H, t.total_secs / H);
    let got = titles(&now, Some(&kept));
    assert_eq!(
        got.iter().map(line).collect::<Vec<_>>(),
        [
            ("PPSA00001".to_string(), 1, 101),
            ("PPSA00003".to_string(), 9, 9),
            ("PPSA00002".to_string(), 0, 50),
        ]
    );
    assert_eq!(got[2].name.as_deref(), Some("Away"));
    // Not known which PS5 it is: what it says.
    assert_eq!(
        titles(&now, None)
            .iter()
            .map(line)
            .collect::<Vec<_>>()
            .len(),
        2
    );
    assert_eq!(titles(&now, None)[0].total_secs, H);
}

#[tokio::test]
async fn a_total_is_checked_before_the_ps5_is_asked() {
    let ask = |addr: &str, title: &str, secs: Option<u64>| {
        post_total(Json(PlayTotalReq {
            addr: addr.to_string(),
            title_id: title.to_string(),
            secs,
        }))
    };
    for (addr, title, secs) in [
        (" ", "PPSA00001", Some(1)),
        ("192.0.2.1", "../PPSA0001", Some(1)),
        ("192.0.2.1", "PPSA0001", None),
        ("192.0.2.1", "PPSA00001", Some(MAX_SECS + 1)),
    ] {
        let r = ask(addr, title, secs).await;
        assert_eq!(
            r.status(),
            StatusCode::BAD_REQUEST,
            "{addr} {title} {secs:?}"
        );
    }
}
