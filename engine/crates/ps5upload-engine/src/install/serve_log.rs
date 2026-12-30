//! What the PS5 asked the stream server for lately, and the PS5 going quiet in the middle of a
//! stream install (#1060).
//!
//! A 41.6 GiB stream install stopped at 60% with "The PS5 hasn't asked for data": the console
//! simply stopped asking. The log had a serve-rate line every 15 s while ranges came in and
//! nothing once they stopped, so it could not tell a console that stopped by itself (its own
//! screen: out of space, paused, an error) from one whose last range never finished (a read
//! error on this computer, a connection cut mid-body) or one refused by this server.
//!
//! Each session keeps its last [`KEEP`] range responses here (when asked, the bytes, how many
//! went out and how each ended) with counts of the ones cut short. When a running install has
//! moved nothing for [`DELIVERY_QUIET_MS`], the install log gets one line with all of it. Nothing
//! here stops or changes an install: it is for the log only.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Range responses kept per session.
pub const KEEP: usize = 12;
/// Sessions kept at most; the one touched longest ago goes first.
const MAX_SESSIONS: usize = 32;
/// A read error on this computer is written to the log at most this often per session (the PS5
/// asks again at once, and a failing disk would fill the log).
pub const READ_ERROR_LOG_EVERY: Duration = Duration::from_secs(30);
/// A wait for the PS5 to take a chunk this long or longer is counted as a pause (#1098: the
/// reporter's PS5 paused ~5.1 s at a time while it prepared, over and over).
pub const PAUSE: Duration = Duration::from_secs(1);

/// How a session's bytes went out since its first request (#1098): what the PS5 read, how long
/// this computer took to read it, and how long it waited for the PS5 to take it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Pace {
    pub bytes: u64,
    pub requests: u64,
    pub read: Duration,
    pub wait: Duration,
    pub pauses: u64,
    pub longest_wait: Duration,
}

impl Pace {
    /// One chunk of `n` bytes went out: reading it took `read`, handing it to the PS5 `waited`.
    pub fn add(&mut self, n: u64, read: Duration, waited: Duration) {
        self.bytes += n;
        self.read += read;
        self.wait += waited;
        if waited >= PAUSE {
            self.pauses += 1;
        }
        self.longest_wait = self.longest_wait.max(waited);
    }
}

/// How often [`PaceWindow`] says how it went.
pub const LATELY_EVERY: Duration = Duration::from_secs(30);

/// How a session's bytes went out in the last stretch of [`LATELY_EVERY`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Lately {
    pub bytes_per_sec: u64,
    /// Reading the package on this computer took most of the time. When it did not, the PS5 was
    /// waited for, which the network and its drive can both be the reason of.
    pub reading: bool,
}

/// Turns a session's running totals into what happened lately.
#[derive(Clone, Copy, Debug, Default)]
pub struct PaceWindow {
    from: Option<(Instant, Pace)>,
}

impl PaceWindow {
    /// `Some` once a stretch is over. A stretch in which nothing went out says nothing: the PS5
    /// was preparing or had stopped, which is told elsewhere.
    pub fn observe(&mut self, now: Instant, pace: Pace) -> Option<Lately> {
        let Some((at, was)) = self.from else {
            self.from = Some((now, pace));
            return None;
        };
        let took = now.saturating_duration_since(at);
        if took < LATELY_EVERY {
            return None;
        }
        self.from = Some((now, pace));
        let bytes = pace.bytes.saturating_sub(was.bytes);
        if bytes == 0 {
            return None;
        }
        let read = pace.read.saturating_sub(was.read);
        let wait = pace.wait.saturating_sub(was.wait);
        Some(Lately {
            bytes_per_sec: (bytes as f64 / took.as_secs_f64()) as u64,
            reading: read > (read + wait).mul_f64(0.7),
        })
    }
}

/// How a range response ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Still being sent.
    InFlight,
    /// Every byte asked for went out.
    Done,
    /// The PS5 closed the connection before the last byte.
    HungUp,
    /// Reading the package on this computer failed; the response was cut short.
    ReadError(String),
    /// Answered with this status and no body (a bad range, a cancelled session).
    Refused(u16),
}

#[derive(Clone, Debug)]
struct Entry {
    seq: u64,
    at: Instant,
    ended: Option<Instant>,
    start: u64,
    end: u64,
    sent: u64,
    outcome: Outcome,
}

#[derive(Debug)]
struct SessionLog {
    recent: VecDeque<Entry>,
    next_seq: u64,
    in_flight: u32,
    requests: u64,
    hung_up: u64,
    read_errors: u64,
    refused: u64,
    read_error_logged: Option<Instant>,
    touched: Instant,
    /// When the first range of the session was asked for.
    first_at: Option<Instant>,
    pace: Pace,
}

impl SessionLog {
    fn new(now: Instant) -> Self {
        SessionLog {
            recent: VecDeque::with_capacity(KEEP),
            next_seq: 0,
            in_flight: 0,
            requests: 0,
            hung_up: 0,
            read_errors: 0,
            refused: 0,
            read_error_logged: None,
            touched: now,
            first_at: None,
            pace: Pace::default(),
        }
    }

    fn push(&mut self, e: Entry) {
        if self.recent.len() == KEEP {
            self.recent.pop_front();
        }
        self.recent.push_back(e);
    }
}

/// Every session's recent range responses.
#[derive(Default)]
pub struct ServeLogs {
    inner: Mutex<HashMap<String, SessionLog>>,
}

impl ServeLogs {
    fn with<R>(
        &self,
        sid: &str,
        now: Instant,
        create: bool,
        f: impl FnOnce(&mut SessionLog) -> R,
    ) -> Option<R> {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !map.contains_key(sid) {
            if !create {
                return None;
            }
            if map.len() >= MAX_SESSIONS {
                if let Some(oldest) = map
                    .iter()
                    .min_by_key(|(_, l)| l.touched)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest);
                }
            }
            map.insert(sid.to_string(), SessionLog::new(now));
        }
        let log = map.get_mut(sid)?;
        log.touched = now;
        Some(f(log))
    }

    /// A range response for `start..=end` starts: its number, for [`ServeLogs::finish`].
    pub fn begin(&self, sid: &str, start: u64, end: u64, now: Instant) -> u64 {
        self.with(sid, now, true, |l| {
            let seq = l.next_seq;
            l.next_seq += 1;
            l.requests += 1;
            l.in_flight += 1;
            l.first_at.get_or_insert(now);
            l.pace.requests += 1;
            l.push(Entry {
                seq,
                at: now,
                ended: None,
                start,
                end,
                sent: 0,
                outcome: Outcome::InFlight,
            });
            seq
        })
        .unwrap_or(0)
    }

    /// Response `seq` ended with `sent` bytes out. For a read error, true when it is the one to
    /// write to the log (at most one per [`READ_ERROR_LOG_EVERY`]).
    pub fn finish(&self, sid: &str, seq: u64, sent: u64, outcome: Outcome, now: Instant) -> bool {
        self.with(sid, now, false, |l| {
            l.in_flight = l.in_flight.saturating_sub(1);
            let mut log_it = false;
            match &outcome {
                Outcome::HungUp => l.hung_up += 1,
                Outcome::ReadError(_) => {
                    l.read_errors += 1;
                    log_it = l
                        .read_error_logged
                        .is_none_or(|t| now.saturating_duration_since(t) >= READ_ERROR_LOG_EVERY);
                    if log_it {
                        l.read_error_logged = Some(now);
                    }
                }
                _ => {}
            }
            if let Some(e) = l.recent.iter_mut().find(|e| e.seq == seq) {
                e.sent = sent;
                e.ended = Some(now);
                e.outcome = outcome;
            }
            log_it
        })
        .unwrap_or(false)
    }

    /// A chunk of `n` bytes of a response for `sid` went out (see [`Pace::add`]).
    pub fn chunk(&self, sid: &str, n: u64, read: Duration, waited: Duration, now: Instant) {
        self.with(sid, now, false, |l| l.pace.add(n, read, waited));
    }

    /// When the session's first range was asked for, and how its bytes went out since.
    pub fn pace(&self, sid: &str) -> Option<(Instant, Pace)> {
        let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let l = map.get(sid)?;
        Some((l.first_at?, l.pace))
    }

    /// A request for a known session answered `status` without a body: how many the session has
    /// had refused so far.
    pub fn refused(&self, sid: &str, status: u16, range: Option<(u64, u64)>, now: Instant) -> u64 {
        self.with(sid, now, true, |l| {
            let seq = l.next_seq;
            l.next_seq += 1;
            l.requests += 1;
            l.refused += 1;
            let (start, end) = range.unwrap_or((0, 0));
            l.push(Entry {
                seq,
                at: now,
                ended: Some(now),
                start,
                end,
                sent: 0,
                outcome: Outcome::Refused(status),
            });
            l.refused
        })
        .unwrap_or(0)
    }

    /// Whether this server has seen requests for `sid` (a session it served and no longer has
    /// answers 404 then, and that is worth saying).
    pub fn knows(&self, sid: &str) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(sid)
    }

    /// Responses still being sent for `sid`.
    #[cfg(test)]
    pub fn in_flight(&self, sid: &str) -> u32 {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(sid)
            .map_or(0, |l| l.in_flight)
    }

    /// The log's words for `sid`: counts, then the last responses, oldest first, each as
    /// `bytes=A-B sent=N <how it ended> (asked T s ago, took D ms)`.
    pub fn summary(&self, sid: &str, now: Instant) -> String {
        let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(l) = map.get(sid) else {
            return "no requests seen".into();
        };
        let ranges = l
            .recent
            .iter()
            .map(|e| {
                let how = match &e.outcome {
                    Outcome::InFlight => "in flight".to_string(),
                    Outcome::Done => "done".to_string(),
                    Outcome::HungUp => "PS5 hung up".to_string(),
                    Outcome::ReadError(m) => format!("read error: {m}"),
                    Outcome::Refused(s) => format!("answered {s}"),
                };
                let took = e
                    .ended
                    .map(|t| {
                        format!(
                            ", took {} ms",
                            t.saturating_duration_since(e.at).as_millis()
                        )
                    })
                    .unwrap_or_default();
                format!(
                    "bytes={}-{} sent={} {how} (asked {} s ago{took})",
                    e.start,
                    e.end,
                    e.sent,
                    now.saturating_duration_since(e.at).as_secs()
                )
            })
            .collect::<Vec<_>>()
            .join("; ");
        format!(
            "{} requests, {} in flight, {} cut off by the PS5, {} read errors here, {} refused; last {}: {}",
            l.requests,
            l.in_flight,
            l.hung_up,
            l.read_errors,
            l.refused,
            l.recent.len(),
            ranges
        )
    }
}

/// The prepare-phase line (#1098): from handing the URL to the PS5 to its installer accepting
/// the package. `handed_over` is when the install was asked for, `answered` when the PS5 said
/// yes, `first` when it asked for its first byte (`None`: it read nothing). Tells a PS5 that
/// takes its bytes slowly (waiting for the console) from this computer reading them slowly.
pub fn prepare_line(
    handed_over: Instant,
    answered: Instant,
    first: Option<(Instant, Pace)>,
) -> String {
    let ms = |d: Duration| d.as_millis();
    let total = answered.saturating_duration_since(handed_over);
    let Some((first_at, p)) = first else {
        return format!(
            "prepare: the PS5 accepted the package {} ms after it was handed over, without reading any of it from this computer",
            ms(total)
        );
    };
    let preparing = answered.saturating_duration_since(first_at);
    let secs = preparing.as_secs_f64().max(0.001);
    format!(
        "prepare: the PS5 asked for its first byte {} ms after the hand-over and accepted the package {} ms after that ({} ms in all); it read {} bytes in {} requests meanwhile ({:.1} MB/s): reading them here took {} ms, waiting for the PS5 to take them {} ms ({} pauses of {} s or more, longest {} ms)",
        ms(first_at.saturating_duration_since(handed_over)),
        ms(preparing),
        ms(total),
        p.bytes,
        p.requests,
        p.bytes as f64 / secs / 1_000_000.0,
        ms(p.read),
        ms(p.wait),
        p.pauses,
        PAUSE.as_secs(),
        ms(p.longest_wait),
    )
}

/// How long a stream install may move nothing, after the PS5 has read more than the package's
/// header, before the log says it went quiet: the minute after which the queue says "The PS5
/// hasn't asked for data".
pub const DELIVERY_QUIET_MS: u64 = 60_000;

/// What changed in [`DeliveryQuiet::observe`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuietChange {
    /// Nothing has moved for `idle_ms`.
    Quiet { idle_ms: u64 },
    /// It moves again, after `idle_ms` of nothing.
    Moving { idle_ms: u64 },
}

/// Follows one stream session for a PS5 that stopped asking in the middle of a package (past
/// [`super::space::HEADER_READ_MAX`], which `HeaderQuiet` covers, and short of the end).
pub struct DeliveryQuiet {
    quiet: bool,
    last_served: u64,
    last_covered: u64,
    last_move: Instant,
}

impl DeliveryQuiet {
    pub fn new(now: Instant) -> Self {
        DeliveryQuiet {
            quiet: false,
            last_served: 0,
            last_covered: 0,
            last_move: now,
        }
    }

    /// One look at the session's counters at `now`: `served` (every byte sent, re-reads too),
    /// `covered` (distinct bytes), `total`. `Some` when it went quiet or moves again. Either
    /// counter growing is movement: through the USB relay (`install::relay`) the installer reads
    /// what the relay fetched ahead, so its reads grow `covered` while `served` stands still.
    pub fn observe(
        &mut self,
        served: u64,
        covered: u64,
        total: u64,
        now: Instant,
    ) -> Option<QuietChange> {
        let idle_ms = now.saturating_duration_since(self.last_move).as_millis() as u64;
        let covered_grew = covered > self.last_covered;
        self.last_covered = covered;
        if served > self.last_served || covered_grew {
            self.last_served = self.last_served.max(served);
            self.last_move = now;
            if self.quiet {
                self.quiet = false;
                return Some(QuietChange::Moving { idle_ms });
            }
            return None;
        }
        let mid = covered > super::space::HEADER_READ_MAX && covered < total;
        if !self.quiet && mid && idle_ms >= DELIVERY_QUIET_MS {
            self.quiet = true;
            return Some(QuietChange::Quiet { idle_ms });
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1 << 30;

    #[test]
    fn quiet_is_said_once_in_the_middle_and_again_when_it_moves() {
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let total = 41 * GIB;
        let mut q = DeliveryQuiet::new(t0);
        assert_eq!(q.observe(25 * GIB, 25 * GIB, total, at(1)), None);
        assert_eq!(q.observe(25 * GIB, 25 * GIB, total, at(60)), None);
        assert_eq!(
            q.observe(25 * GIB, 25 * GIB, total, at(61)),
            Some(QuietChange::Quiet { idle_ms: 60_000 })
        );
        // Once while it lasts.
        assert_eq!(q.observe(25 * GIB, 25 * GIB, total, at(300)), None);
        assert_eq!(
            q.observe(25 * GIB + 1, 25 * GIB + 1, total, at(301)),
            Some(QuietChange::Moving { idle_ms: 300_000 })
        );
        assert_eq!(q.observe(25 * GIB + 1, 25 * GIB + 1, total, at(302)), None);
    }

    #[test]
    fn relay_reads_from_its_cache_are_movement_while_nothing_is_fetched() {
        // Through the USB relay the last part of a package is fetched ahead into the helper's
        // cache: the installer then reads it (covered grows) with no fetch (served stands still).
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let total = 41 * GIB;
        let mut q = DeliveryQuiet::new(t0);
        assert_eq!(q.observe(total, 40 * GIB, total, at(1)), None);
        for s in 2..=300 {
            let covered = 40 * GIB + s * (GIB / 400);
            assert_eq!(q.observe(total, covered, total, at(s)), None, "at {s} s");
        }
        // The installer itself stops reading: said, as on the engine's own link.
        let stuck = 40 * GIB + 300 * (GIB / 400);
        assert_eq!(
            q.observe(total, stuck, total, at(361)),
            Some(QuietChange::Quiet { idle_ms: 61_000 })
        );
        assert_eq!(
            q.observe(total, stuck + 1, total, at(362)),
            Some(QuietChange::Moving { idle_ms: 62_000 })
        );
    }

    #[test]
    fn header_reads_and_a_finished_package_are_not_this_quiet() {
        let t0 = Instant::now();
        let later = t0 + Duration::from_secs(600);
        // Only the header read: HeaderQuiet's case.
        let mut q = DeliveryQuiet::new(t0);
        q.observe(1 << 20, 1 << 20, 41 * GIB, t0);
        assert_eq!(q.observe(1 << 20, 1 << 20, 41 * GIB, later), None);
        // Everything read: the console installs from what it has.
        let mut q = DeliveryQuiet::new(t0);
        q.observe(41 * GIB, 41 * GIB, 41 * GIB, t0);
        assert_eq!(q.observe(41 * GIB, 41 * GIB, 41 * GIB, later), None);
    }

    #[test]
    fn the_summary_names_each_range_and_how_it_ended() {
        let logs = ServeLogs::default();
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let a = logs.begin("s", 0, 99, at(0));
        let b = logs.begin("s", 100, 199, at(10));
        let c = logs.begin("s", 200, 299, at(20));
        let _d = logs.begin("s", 300, 399, at(30));
        assert_eq!(logs.in_flight("s"), 4);
        assert!(!logs.finish("s", a, 100, Outcome::Done, at(50)));
        assert!(!logs.finish("s", b, 40, Outcome::HungUp, at(60)));
        // The first read error is for the log; the next within the window is only counted.
        assert!(logs.finish("s", c, 0, Outcome::ReadError("disk gone".into()), at(70)));
        let e = logs.begin("s", 200, 299, at(80));
        assert!(!logs.finish("s", e, 0, Outcome::ReadError("disk gone".into()), at(90)));
        assert_eq!(logs.refused("s", 416, None, at(95)), 1);
        assert_eq!(logs.in_flight("s"), 1);
        let s = logs.summary("s", at(2_000));
        assert!(
            s.starts_with(
                "6 requests, 1 in flight, 1 cut off by the PS5, 2 read errors here, 1 refused; last 6:"
            ),
            "{s}"
        );
        assert!(
            s.contains("bytes=0-99 sent=100 done (asked 2 s ago, took 50 ms)"),
            "{s}"
        );
        assert!(s.contains("bytes=100-199 sent=40 PS5 hung up"), "{s}");
        assert!(
            s.contains("bytes=200-299 sent=0 read error: disk gone"),
            "{s}"
        );
        assert!(
            s.contains("bytes=300-399 sent=0 in flight (asked 1 s ago)"),
            "{s}"
        );
        assert!(s.contains("answered 416"), "{s}");
        assert_eq!(logs.summary("other", at(0)), "no requests seen");
        // A read error after the window is written again.
        let f = logs.begin("s", 200, 299, at(31_000));
        assert!(logs.finish("s", f, 0, Outcome::ReadError("x".into()), at(31_000)));
    }

    #[test]
    fn the_pace_counts_bytes_reading_waiting_and_pauses_from_the_first_request() {
        let logs = ServeLogs::default();
        let t0 = Instant::now();
        let ms = Duration::from_millis;
        assert_eq!(logs.pace("s"), None);
        // A chunk for a session never asked for is not kept.
        logs.chunk("s", 9, ms(1), ms(1), t0);
        assert_eq!(logs.pace("s"), None);
        let a = logs.begin("s", 0, 99, t0 + ms(500));
        logs.chunk("s", 60, ms(2), ms(10), t0 + ms(510));
        logs.chunk("s", 40, ms(1), ms(5_120), t0 + ms(5_700));
        logs.finish("s", a, 100, Outcome::Done, t0 + ms(5_700));
        logs.begin("s", 100, 199, t0 + ms(6_000));
        logs.chunk("s", 100, ms(3), PAUSE, t0 + ms(7_000));
        let (first, p) = logs.pace("s").unwrap();
        assert_eq!(first, t0 + ms(500));
        assert_eq!(
            p,
            Pace {
                bytes: 200,
                requests: 2,
                read: ms(6),
                wait: ms(6_130),
                pauses: 2,
                longest_wait: ms(5_120),
            }
        );
    }

    #[test]
    fn the_prepare_line_says_when_the_ps5_started_and_where_the_time_went() {
        let t0 = Instant::now();
        let ms = Duration::from_millis;
        let mut p = Pace {
            requests: 13,
            ..Pace::default()
        };
        p.add(88_000_000, ms(24), ms(682_000));
        let line = prepare_line(t0, t0 + ms(742_500), Some((t0 + ms(500), p)));
        assert!(
            line.starts_with("prepare: the PS5 asked for its first byte 500 ms after the hand-over and accepted the package 742000 ms after that (742500 ms in all); it read 88000000 bytes in 13 requests"),
            "{line}"
        );
        assert!(
            line.ends_with("reading them here took 24 ms, waiting for the PS5 to take them 682000 ms (1 pauses of 1 s or more, longest 682000 ms)"),
            "{line}"
        );
        let none = prepare_line(t0, t0 + ms(30), None);
        assert!(
            none.contains("accepted the package 30 ms after it was handed over, without reading"),
            "{none}"
        );
    }

    #[test]
    fn only_the_last_responses_and_sessions_are_kept() {
        let logs = ServeLogs::default();
        let t0 = Instant::now();
        for i in 0..(KEEP as u64 + 5) {
            let n = logs.begin("s", i, i, t0);
            logs.finish("s", n, 1, Outcome::Done, t0);
        }
        let s = logs.summary("s", t0);
        assert!(s.starts_with(&format!("{} requests", KEEP + 5)), "{s}");
        assert!(!s.contains("bytes=4-4 "), "{s}");
        assert!(
            s.contains(&format!("bytes={}-{} ", KEEP + 4, KEEP + 4)),
            "{s}"
        );
        for i in 0..MAX_SESSIONS + 3 {
            logs.begin(
                &format!("x{i}"),
                0,
                0,
                t0 + Duration::from_millis(i as u64 + 1),
            );
        }
        assert!(logs.inner.lock().unwrap().len() <= MAX_SESSIONS);
        // The newest stay.
        assert!(logs.knows(&format!("x{}", MAX_SESSIONS + 2)));
        // A response that finishes for a session no longer kept changes nothing.
        assert!(!logs.finish("gone", 0, 1, Outcome::ReadError("x".into()), t0));
        assert!(!logs.knows("gone"));
    }

    #[test]
    fn a_stretch_says_how_fast_it_went_and_who_was_waited_for() {
        let t0 = Instant::now();
        let s = Duration::from_secs;
        let mut w = PaceWindow::default();
        let mut p = Pace::default();
        assert_eq!(w.observe(t0, p), None);
        p.add(300_000_000, s(2), s(20));
        assert_eq!(w.observe(t0 + s(10), p), None, "not yet over");
        let l = w.observe(t0 + s(30), p).unwrap();
        assert_eq!((l.bytes_per_sec, l.reading), (10_000_000, false));
        // The next stretch counts only what came since: now the drive here is the slow part.
        p.add(600_000_000, s(27), s(1));
        let l = w.observe(t0 + s(60), p).unwrap();
        assert_eq!((l.bytes_per_sec, l.reading), (20_000_000, true));
        // Nothing went out: nothing to say.
        assert_eq!(w.observe(t0 + s(90), p), None);
    }
}
