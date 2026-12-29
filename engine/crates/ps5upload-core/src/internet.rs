//! Sites on the internet that gave no answer are left alone for a while.
//!
//! An engine without internet (a container kept off it on purpose, a router that is down) waited
//! out a name lookup or a connection for every game name, cover, cheat list and release it was
//! asked for: about 5 s each. A browser opens about six connections to a server without HTTP/2,
//! so a page asking for a few dozen of them had none left for anything else (#1406).
//!
//! So the first request that gets no answer pauses its host: until the pause ends, asking for
//! that host fails at once. Then one request tries again while the others still fail at once; no
//! answer again makes the pause longer, up to [`PAUSES`]'s last, and any answer ends it, an error
//! page included: only silence is the internet's fault. [`ask_again`] ends every pause now, for
//! someone who presses a button.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The first pause, the second, and every one after that.
const PAUSES: [Duration; 3] = [
    Duration::from_secs(60),
    Duration::from_secs(2 * 60),
    Duration::from_secs(5 * 60),
];

/// How long the one request that tries again has the host to itself: longer than any caller's
/// own limit (20 s, the cheat lists).
const TRYING: Duration = Duration::from_secs(25);

/// A host that gave no answer, just now or in the pause that still runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoAnswer {
    pub host: String,
    /// When it is worth asking again.
    pub wait: Duration,
    /// What the request that got no answer failed with.
    pub why: String,
}

impl NoAnswer {
    /// `wait` in whole seconds, never 0.
    pub fn wait_secs(&self) -> u64 {
        self.wait.as_millis().div_ceil(1000).max(1) as u64
    }
}

impl fmt::Display for NoAnswer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} could not be reached, trying again in {} s ({})",
            self.host,
            self.wait_secs(),
            self.why
        )
    }
}

impl std::error::Error for NoAnswer {}

struct Pause {
    /// Pauses so far without an answer in between.
    count: usize,
    until: Instant,
    why: String,
}

#[derive(Default)]
struct Hosts(HashMap<String, Pause>);

impl Hosts {
    /// Leave to ask `host`: the pauses it had when asked, or the one that still runs.
    fn ask(&mut self, host: &str, now: Instant) -> Result<usize, NoAnswer> {
        let Some(p) = self.0.get_mut(host) else {
            return Ok(0);
        };
        if now < p.until {
            return Err(NoAnswer {
                host: host.to_string(),
                wait: p.until - now,
                why: p.why.clone(),
            });
        }
        // This one tries; whoever asks meanwhile is still told no.
        p.until = now + TRYING;
        Ok(p.count)
    }

    fn unanswered(&mut self, host: &str, asked_at: usize, why: &str, now: Instant) -> Duration {
        let p = self.0.entry(host.to_string()).or_insert_with(|| Pause {
            count: 0,
            until: now,
            why: String::new(),
        });
        // Several requests that were on their way together are one failure, not several.
        if p.count == asked_at {
            p.count += 1;
            p.until = now + PAUSES[(p.count - 1).min(PAUSES.len() - 1)];
            p.why = why.to_string();
        }
        p.until.saturating_duration_since(now)
    }
}

/// Which sites are being left alone. One list for the whole program ([`sites`]), so that what one
/// page, screen or device found out spares all the others.
#[derive(Default)]
pub struct Sites(Mutex<Hosts>);

/// The program's list.
pub fn sites() -> &'static Sites {
    static SITES: OnceLock<Sites> = OnceLock::new();
    SITES.get_or_init(Default::default)
}

/// Leave to ask a host once. Say how it went with [`Ask::answered`] or [`Ask::unanswered`].
pub struct Ask<'a> {
    sites: &'a Sites,
    host: String,
    pauses: usize,
}

impl Ask<'_> {
    /// The host answered, whatever it said.
    pub fn answered(self) {
        self.sites.hosts().0.remove(&self.host);
    }

    /// No answer at all: no name, no connection, nothing in time.
    pub fn unanswered(self, why: impl fmt::Display) -> NoAnswer {
        let why = why.to_string();
        let mut hosts = self.sites.hosts();
        let wait = hosts.unanswered(&self.host, self.pauses, &why, Instant::now());
        NoAnswer {
            host: self.host,
            wait,
            why,
        }
    }
}

impl Sites {
    fn hosts(&self) -> std::sync::MutexGuard<'_, Hosts> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// May `host` (with its port, when that is not the usual one) be asked now?
    pub fn ask(&self, host: &str) -> Result<Ask<'_>, NoAnswer> {
        let pauses = self.hosts().ask(host, Instant::now())?;
        Ok(Ask {
            sites: self,
            host: host.to_string(),
            pauses,
        })
    }

    /// Someone asked for it themselves: every host may be asked again now.
    pub fn ask_again(&self) {
        let now = Instant::now();
        for p in self.hosts().0.values_mut() {
            p.until = now;
        }
    }

    /// `send` the request for `url`, unless its host is being left alone.
    pub fn call<T>(
        &self,
        url: &str,
        send: impl FnOnce() -> Result<T, ureq::Error>,
    ) -> Result<T, CallError> {
        let ask = self.ask(&host_of(url)).map_err(CallError::NoAnswer)?;
        match send() {
            Ok(v) => {
                ask.answered();
                Ok(v)
            }
            Err(e) if got_no_answer(&e) => Err(CallError::NoAnswer(ask.unanswered(e))),
            Err(e) => {
                ask.answered();
                Err(CallError::Other(e))
            }
        }
    }
}

/// [`Sites::ask_again`] on the program's list.
pub fn ask_again() {
    sites().ask_again();
}

/// [`Sites::call`] on the program's list.
pub fn call<T>(url: &str, send: impl FnOnce() -> Result<T, ureq::Error>) -> Result<T, CallError> {
    sites().call(url, send)
}

/// Why [`Sites::call`] has nothing to give.
#[derive(Debug, thiserror::Error)]
pub enum CallError {
    #[error(transparent)]
    NoAnswer(NoAnswer),
    /// The host is there; the request failed some other way.
    #[error(transparent)]
    Other(ureq::Error),
}

/// Did the request fail without anything from the host? Anything it did send, a page that says
/// 404 or a reply that makes no sense, is an answer.
fn got_no_answer(e: &ureq::Error) -> bool {
    matches!(
        e,
        ureq::Error::Io(_)
            | ureq::Error::Timeout(_)
            | ureq::Error::HostNotFound
            | ureq::Error::ConnectionFailed
            | ureq::Error::ConnectProxyFailed(_)
    )
}

/// The host of an absolute URL, with its port when it names one.
fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    authority
        .rsplit_once('@')
        .map_or(authority, |(_, h)| h)
        .to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SITE: &str = "site.example";

    fn secs(s: u64) -> Duration {
        Duration::from_secs(s)
    }

    #[test]
    fn a_host_that_gives_no_answer_is_left_alone_longer_each_time_up_to_a_limit() {
        let mut h = Hosts::default();
        let mut now = Instant::now();
        for want in [60, 120, 300, 300, 300] {
            let asked = h.ask(SITE, now).expect("its pause is over");
            assert_eq!(h.unanswered(SITE, asked, "no route", now), secs(want));
            let no = h.ask(SITE, now + secs(want - 1)).unwrap_err();
            assert_eq!((no.wait, no.why.as_str()), (secs(1), "no route"));
            // Another site is asked all the same.
            assert!(h.ask("other.example", now).is_ok());
            now += secs(want);
        }
    }

    #[test]
    fn one_request_tries_again_while_the_others_still_fail_at_once() {
        let mut h = Hosts::default();
        let now = Instant::now();
        let asked = h.ask(SITE, now).unwrap();
        h.unanswered(SITE, asked, "x", now);
        let later = now + secs(60);
        assert!(h.ask(SITE, later).is_ok());
        assert_eq!(h.ask(SITE, later).unwrap_err().wait, TRYING);
        // A try that never reported (its thread died) does not keep the host paused for good.
        assert!(h.ask(SITE, later + TRYING).is_ok());
    }

    #[test]
    fn requests_that_failed_together_count_once() {
        let mut h = Hosts::default();
        let now = Instant::now();
        let asked: Vec<usize> = (0..6).map(|_| h.ask(SITE, now).unwrap()).collect();
        for a in asked {
            assert_eq!(h.unanswered(SITE, a, "x", now), secs(60));
        }
    }

    #[test]
    fn an_answer_of_any_kind_ends_the_pause_and_silence_starts_one() {
        let sites = Sites::default();
        let url = "https://answers.example/PPSA01285";
        // A 404 is an answer.
        let r = sites.call(url, || Err::<(), _>(ureq::Error::StatusCode(404)));
        assert!(matches!(r, Err(CallError::Other(_))));
        assert!(sites.call(url, || Ok(())).is_ok());

        let r = sites.call(url, || Err::<(), _>(ureq::Error::HostNotFound));
        let Err(CallError::NoAnswer(no)) = r else {
            panic!("no name is no answer: {r:?}")
        };
        assert_eq!((no.host.as_str(), no.wait_secs()), ("answers.example", 60));
        let r = sites.call::<()>(url, || panic!("not asked while it is paused"));
        assert!(matches!(r, Err(CallError::NoAnswer(_))));

        sites.ask_again();
        assert!(sites.call(url, || Ok(())).is_ok(), "by hand: at once");
        assert!(sites.call(url, || Ok(())).is_ok(), "the answer ended it");
    }

    #[test]
    fn the_host_is_read_from_the_url() {
        assert_eq!(
            host_of("https://Api.GitHub.com/repos?x=1"),
            "api.github.com"
        );
        assert_eq!(host_of("https://u:p@nas.lan:8443/x"), "nas.lan:8443");
        assert_eq!(host_of("http://nas.lan?x"), "nas.lan");
    }
}
