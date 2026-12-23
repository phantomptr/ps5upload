//! What the owner's homepage (phantomptr.com) asks the hub for: how many public rooms are open
//! (`GET /now`), and the arcade's best scores (`/arcade`).
//!
//! A score is a game, a number and the index of a name from a fixed list the page has, so nothing
//! a visitor typed is ever kept or shown, and nothing about the visitor is. Scores live in memory:
//! the site's daily job saves the best of them, and a restart starts from none.
//!
//! Abuse: only the homepage's origin may play. A game starts with a ticket, good once; a score has
//! to come with it and be one that can be reached in the time since. That stops a made-up number,
//! not a determined cheat, which is all a list of ghost names needs. Starts are limited per client
//! (an address, see `limits.rs`); the tables are in memory, bounded and never logged.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{ConnectInfo, State as AxState};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use crate::config::HOME_ORIGIN;
use crate::limits::{IpKey, RateTable};
use crate::Shared;

/// A game: its name, the most (or, for `lower`, the range) a score can be, and the least time a
/// point takes.
struct Game {
    name: &'static str,
    min: u32,
    max: u32,
    /// Fewer is better (moves).
    lower: bool,
    per_point: Duration,
}

const GAMES: [Game; 3] = [
    // The fastest block needs about 0.65 s to be over the last one.
    Game {
        name: "stack",
        min: 1,
        max: 2_000,
        lower: false,
        per_point: Duration::from_millis(500),
    },
    // Two points a tower at the most, and the fastest tower takes about 0.9 s.
    Game {
        name: "flight",
        min: 1,
        max: 3_000,
        lower: false,
        per_point: Duration::from_millis(350),
    },
    // Eight pairs take eight moves at the least, of two cards each.
    Game {
        name: "memory",
        min: 8,
        max: 200,
        lower: true,
        per_point: Duration::from_millis(400),
    },
];

/// Names the page can make (24 first words, 24 second).
pub const NAMES: u16 = 576;
/// Scores kept and shown for each game.
const KEEP: usize = 10;
/// The largest body taken.
pub const MAX_BODY: usize = 256;
/// Starts one client gets a minute.
pub const STARTS_PER_MINUTE: u32 = 20;
const MINUTE: Duration = Duration::from_secs(60);
/// A ticket is good this long.
const TICKET_TTL: Duration = Duration::from_secs(2 * 3600);
const MAX_TICKETS: usize = 20_000;
const MAX_TRACKED: usize = 50_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Score {
    n: u32,
    who: u16,
}

struct Inner {
    tickets: HashMap<u128, (usize, Instant)>,
    boards: [Vec<Score>; GAMES.len()],
    rate: RateTable,
    swept: Instant,
}

pub struct Arcade {
    inner: Mutex<Inner>,
    starts: AtomicU64,
    scores: AtomicU64,
    refused: AtomicU64,
}

impl Default for Arcade {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner {
                tickets: HashMap::new(),
                boards: std::array::from_fn(|_| Vec::new()),
                rate: RateTable::new(MAX_TRACKED),
                swept: Instant::now(),
            }),
            starts: AtomicU64::new(0),
            scores: AtomicU64::new(0),
            refused: AtomicU64::new(0),
        }
    }
}

impl Arcade {
    fn start(&self, game: usize, key: IpKey, ticket: u128, now: Instant) -> bool {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if now.duration_since(g.swept) >= MINUTE {
            g.rate.sweep(now, MINUTE);
            g.tickets
                .retain(|_, (_, at)| now.duration_since(*at) < TICKET_TTL);
            g.swept = now;
        }
        if g.tickets.len() >= MAX_TICKETS || !g.rate.hit(key, now, MINUTE, STARTS_PER_MINUTE) {
            return false;
        }
        g.tickets.insert(ticket, (game, now));
        true
    }

    /// The place on the board a score took (1 is the best), `Some(None)` for a fair score that is
    /// not on it, `None` for one that is refused. The ticket is spent either way.
    fn score(&self, ticket: u128, n: u32, who: u16, now: Instant) -> Option<Option<usize>> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let (game, at) = g.tickets.remove(&ticket)?;
        let rules = &GAMES[game];
        let took = now.duration_since(at);
        if who >= NAMES
            || !(rules.min..=rules.max).contains(&n)
            || took >= TICKET_TTL
            || took < rules.per_point * n
        {
            return None;
        }
        let better = |a: u32, b: u32| if rules.lower { a < b } else { a > b };
        let board = &mut g.boards[game];
        // A name is on a board once, with its best.
        if let Some(i) = board.iter().position(|s| s.who == who) {
            if !better(n, board[i].n) {
                return Some(None);
            }
            board.remove(i);
        }
        // Behind the ones that had the same score first.
        let place = board
            .iter()
            .position(|s| better(n, s.n))
            .unwrap_or(board.len());
        if place >= KEEP {
            return Some(None);
        }
        board.insert(place, Score { n, who });
        board.truncate(KEEP);
        Some(Some(place + 1))
    }

    fn boards(&self) -> serde_json::Value {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        GAMES
            .iter()
            .zip(&g.boards)
            .map(|(game, board)| {
                let rows: Vec<_> = board.iter().map(|s| json!([s.n, s.who])).collect();
                (game.name.to_string(), json!(rows))
            })
            .collect::<serde_json::Map<_, _>>()
            .into()
    }

    pub fn render(&self, out: &mut String) {
        out.push_str("# HELP hub_arcade_total The homepage's games, by what happened.\n");
        out.push_str("# TYPE hub_arcade_total counter\n");
        for (what, n) in [
            ("start", &self.starts),
            ("score", &self.scores),
            ("refused", &self.refused),
        ] {
            let _ = writeln!(
                out,
                "hub_arcade_total{{what=\"{what}\"}} {}",
                n.load(Ordering::Relaxed)
            );
        }
    }
}

fn is_home(headers: &HeaderMap) -> bool {
    headers
        .get(header::ORIGIN)
        .is_some_and(|o| o.as_bytes() == HOME_ORIGIN.as_bytes())
}

/// JSON the homepage may read. The answers are the same for everybody, so nothing varies.
fn answer(status: StatusCode, body: String, cache: &'static str) -> Response {
    (
        status,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static(cache)),
            (
                header::ACCESS_CONTROL_ALLOW_ORIGIN,
                HeaderValue::from_static(HOME_ORIGIN),
            ),
        ],
        body,
    )
        .into_response()
}

fn refuse(sh: &Shared, status: StatusCode) -> Response {
    sh.arcade.refused.fetch_add(1, Ordering::Relaxed);
    answer(status, "{\"ok\":false}".into(), "no-store")
}

/// `GET /now`: `{"rooms": n}`, the rooms anybody can see in the public list. A room that is not
/// listed is not counted, so the number says nothing the list does not.
pub(crate) async fn now_handler(AxState(sh): AxState<Arc<Shared>>) -> Response {
    let rooms = crate::rooms::open_to_all(&sh);
    answer(
        StatusCode::OK,
        json!({ "rooms": rooms }).to_string(),
        "public, max-age=30",
    )
}

/// `GET /arcade`: `{"stack": [[score, name], ...], ...}`, the best first.
pub(crate) async fn boards_handler(AxState(sh): AxState<Arc<Shared>>) -> Response {
    answer(
        StatusCode::OK,
        sh.arcade.boards().to_string(),
        "public, max-age=10",
    )
}

#[derive(serde::Deserialize)]
struct Start<'a> {
    #[serde(borrow)]
    game: std::borrow::Cow<'a, str>,
}

/// `POST /arcade/start` `{"game": name}`: a ticket, `{"ticket": hex}`.
pub(crate) async fn start_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_home(&headers) {
        return refuse(&sh, StatusCode::FORBIDDEN);
    }
    let game = serde_json::from_slice::<Start>(&body)
        .ok()
        .and_then(|s| GAMES.iter().position(|g| g.name == s.game));
    let mut raw = [0u8; 16];
    let (Some(game), Ok(())) = (game, getrandom::fill(&mut raw)) else {
        return refuse(&sh, StatusCode::BAD_REQUEST);
    };
    let ticket = u128::from_be_bytes(raw);
    let key = IpKey::of(crate::hub::client_ip(&sh.config, peer.ip(), &headers));
    if !sh.arcade.start(game, key, ticket, Instant::now()) {
        return refuse(&sh, StatusCode::TOO_MANY_REQUESTS);
    }
    sh.arcade.starts.fetch_add(1, Ordering::Relaxed);
    answer(
        StatusCode::OK,
        json!({ "ticket": format!("{ticket:032x}") }).to_string(),
        "no-store",
    )
}

#[derive(serde::Deserialize)]
struct Finish<'a> {
    #[serde(borrow)]
    ticket: std::borrow::Cow<'a, str>,
    score: u32,
    who: u16,
}

/// `POST /arcade/score` `{"ticket", "score", "who"}`: `{"place": 1..10 or null, "boards": ...}`.
pub(crate) async fn score_handler(
    AxState(sh): AxState<Arc<Shared>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !is_home(&headers) {
        return refuse(&sh, StatusCode::FORBIDDEN);
    }
    let Ok(f) = serde_json::from_slice::<Finish>(&body) else {
        return refuse(&sh, StatusCode::BAD_REQUEST);
    };
    let place = u128::from_str_radix(&f.ticket, 16)
        .ok()
        .and_then(|t| sh.arcade.score(t, f.score, f.who, Instant::now()));
    let Some(place) = place else {
        return refuse(&sh, StatusCode::BAD_REQUEST);
    };
    sh.arcade.scores.fetch_add(1, Ordering::Relaxed);
    answer(
        StatusCode::OK,
        json!({ "place": place, "boards": sh.arcade.boards() }).to_string(),
        "no-store",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const K: IpKey = IpKey::V4(1);
    const S: fn(u64) -> Duration = Duration::from_secs;

    fn played(a: &Arcade, game: usize, n: u32, who: u16, secs: u64) -> Option<Option<usize>> {
        let t0 = Instant::now();
        // Another client each time: this is not about the limit.
        let t = u128::from(who) << 64 | u128::from(n) << 8 | game as u128;
        assert!(a.start(game, IpKey::V4(u32::from(who) + 100), t, t0));
        a.score(t, n, who, t0 + S(secs))
    }

    #[test]
    fn a_board_is_sorted_short_and_has_a_name_once() {
        let a = Arcade::default();
        assert_eq!(played(&a, 0, 10, 1, 60), Some(Some(1)));
        assert_eq!(played(&a, 0, 20, 2, 60), Some(Some(1)));
        assert_eq!(played(&a, 0, 10, 3, 60), Some(Some(3)), "behind its equal");
        assert_eq!(played(&a, 0, 5, 2, 60), Some(None), "not its best");
        assert_eq!(played(&a, 0, 30, 1, 60), Some(Some(1)), "moves up");
        assert_eq!(a.boards()["stack"], json!([[30, 1], [20, 2], [10, 3]]));
        for who in 10..30 {
            played(&a, 0, 40, who, 60);
        }
        assert_eq!(a.boards()["stack"].as_array().unwrap().len(), KEEP);
        assert_eq!(played(&a, 0, 12, 50, 60), Some(None), "not good enough");
    }

    #[test]
    fn fewer_moves_are_better() {
        let a = Arcade::default();
        played(&a, 2, 20, 1, 60);
        assert_eq!(played(&a, 2, 12, 2, 60), Some(Some(1)));
        assert_eq!(a.boards()["memory"], json!([[12, 2], [20, 1]]));
        assert_eq!(played(&a, 2, 7, 3, 60), None, "eight pairs, seven moves");
    }

    #[test]
    fn a_score_needs_its_ticket_and_its_time() {
        let a = Arcade::default();
        let t0 = Instant::now();
        assert_eq!(a.score(9, 5, 1, t0), None, "no ticket");
        assert!(a.start(0, K, 7, t0));
        assert_eq!(a.score(7, 100, 1, t0 + S(5)), None, "100 in 5 s");
        assert_eq!(a.score(7, 3, 1, t0 + S(60)), None, "a ticket is good once");
        assert_eq!(played(&a, 0, 0, 1, 60), None);
        assert_eq!(played(&a, 0, 2_001, 1, 7_000), None);
        assert_eq!(played(&a, 0, 5, NAMES, 60), None, "a name not on the list");
        assert_eq!(played(&a, 0, 5, 1, 7_201), None, "too old");
        assert_eq!(a.boards()["stack"], json!([]));
    }

    #[test]
    fn starts_are_limited_per_client() {
        let a = Arcade::default();
        let t0 = Instant::now();
        for i in 0..STARTS_PER_MINUTE {
            assert!(a.start(0, K, u128::from(i), t0));
        }
        assert!(!a.start(0, K, 999, t0));
        assert!(a.start(0, IpKey::V4(2), 1_000, t0));
        assert!(a.start(0, K, 1_001, t0 + MINUTE));
    }
}
