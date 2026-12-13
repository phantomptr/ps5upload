//! "Play from another device" codes (13.1.35, PROTOCOL.md "Self-play codes"): a host engine
//! shows its owner a short code (10 characters) and keeps a sealed blob here under a lookup id
//! made from the code's first 3 characters only. The page on the owner's other device asks for
//! the blobs under that id (`GET /self/find?l=`) and opens the right one with a key it derives
//! from the whole code (PBKDF2, 300,000 rounds). The hub never sees the code, cannot tell which
//! code a blob is for beyond those 3 characters, and cannot open or forge a blob: what lets a
//! device in is checked by the engine, over a connection whose certificate the blob carries.
//!
//! Kept in memory only, at most one blob per room and [`PER_LOOKUP`] per lookup id, each for at
//! most [`TTL`]; every lookup (found or not) takes a token from the asker's, its IPv6 /48's and
//! the whole hub's buckets. Nothing here is logged or counted by value.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::limits::IpKey;
use crate::throttle::{Bucket, Rule};

/// A lookup id: 16 base64url characters (12 bytes of a SHA-256).
pub const LOOKUP_LEN: usize = 16;
/// A sealed blob: base64url of 348 bytes (nonce 12, sealed 320-byte text, tag 16).
pub const BLOB_LEN: usize = 464;
/// How long a blob is kept at most (the code's own life).
pub const TTL: Duration = Duration::from_secs(10 * 60);
/// Rooms one lookup id may hold at once (3 characters: 32,768 ids).
pub const PER_LOOKUP: usize = 4;
/// Lookups per client (an IPv4 address or IPv6 /64).
pub const PER_CLIENT: Rule = Rule::per_min(6.0, 3.0);
/// Lookups per IPv6 /48.
pub const PER_SITE: Rule = Rule::per_min(20.0, 10.0);
/// Lookups on the whole hub.
pub const PER_HUB: Rule = Rule::per_min(240.0, 120.0);
/// Clients and sites tracked at most (full buckets are dropped first).
const TRACKED_MAX: usize = 50_000;

fn b64url(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A lookup id as the protocol has it.
pub fn valid_lookup(s: &str) -> bool {
    s.len() == LOOKUP_LEN && b64url(s)
}

/// A blob as the protocol has it.
pub fn valid_blob(s: &str) -> bool {
    s.len() == BLOB_LEN && b64url(s)
}

/// The `l=` of a `/self/find` query, when it is a lookup id.
pub fn parse_query(q: &str) -> Option<&str> {
    if q.len() > 128 {
        return None;
    }
    q.split('&')
        .find_map(|kv| kv.strip_prefix("l="))
        .filter(|l| valid_lookup(l))
}

#[derive(Clone, Debug)]
struct Entry {
    lookup: String,
    blob: String,
    at: Instant,
}

/// The codes the hub holds and the lookup buckets.
#[derive(Default)]
pub struct SelfCodes {
    /// By room id: its one entry.
    by_room: HashMap<String, Entry>,
    /// By lookup id: the rooms holding one (newest last).
    by_lookup: HashMap<String, Vec<String>>,
    clients: HashMap<IpKey, Bucket>,
    sites: HashMap<u64, Bucket>,
    hub: Option<Bucket>,
}

/// What a lookup found.
#[derive(Debug, PartialEq, Eq)]
pub enum Found {
    /// The blobs under the id (none: a miss), and the asker's lookups left now.
    Blobs(Vec<String>, u32),
    /// Over a limit: wait this long.
    Wait(Duration),
}

impl SelfCodes {
    /// Sets `room`'s blob (a new code replaces its old one), or with None clears it. False: not
    /// taken (the id holds [`PER_LOOKUP`] other rooms' blobs already, or a bad field).
    pub fn set(&mut self, room: &str, new: Option<(&str, &str)>, now: Instant) -> bool {
        if let Some((l, b)) = new {
            if !valid_lookup(l) || !valid_blob(b) {
                return false;
            }
            self.sweep(now);
            let others = self
                .by_lookup
                .get(l)
                .map_or(0, |v| v.iter().filter(|r| *r != room).count());
            if others >= PER_LOOKUP {
                return false;
            }
        }
        self.clear(room);
        if let Some((l, b)) = new {
            self.by_room.insert(
                room.to_string(),
                Entry {
                    lookup: l.to_string(),
                    blob: b.to_string(),
                    at: now,
                },
            );
            self.by_lookup
                .entry(l.to_string())
                .or_default()
                .push(room.to_string());
        }
        true
    }

    /// Drops `room`'s blob (its host left, was replaced, or the room went).
    pub fn clear(&mut self, room: &str) {
        if let Some(e) = self.by_room.remove(room) {
            if let Some(v) = self.by_lookup.get_mut(&e.lookup) {
                v.retain(|r| r != room);
                if v.is_empty() {
                    self.by_lookup.remove(&e.lookup);
                }
            }
        }
    }

    /// Blobs past [`TTL`] go.
    fn sweep(&mut self, now: Instant) {
        let old: Vec<String> = self
            .by_room
            .iter()
            .filter(|(_, e)| now.saturating_duration_since(e.at) >= TTL)
            .map(|(r, _)| r.clone())
            .collect();
        for r in old {
            self.clear(&r);
        }
    }

    /// How many blobs the hub holds (tests, the gauge).
    pub fn len(&self) -> usize {
        self.by_room.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_room.is_empty()
    }

    /// A lookup of `lookup` (None: not a valid id, a miss all the same) from `ip` in `site`:
    /// every lookup takes a token, found or not, before anything is looked at.
    pub fn find(
        &mut self,
        lookup: Option<&str>,
        ip: IpKey,
        site: Option<u64>,
        now: Instant,
    ) -> Found {
        if self.clients.len() >= TRACKED_MAX {
            self.clients
                .retain(|_, b| b.wait(PER_CLIENT, now).is_some());
        }
        if self.sites.len() >= TRACKED_MAX {
            self.sites.retain(|_, b| b.wait(PER_SITE, now).is_some());
        }
        let hub = self.hub.get_or_insert_with(|| Bucket::full(PER_HUB, now));
        let client = self
            .clients
            .entry(ip)
            .or_insert_with(|| Bucket::full(PER_CLIENT, now));
        let waits = [
            client.wait(PER_CLIENT, now),
            site.and_then(|s| self.sites.get(&s).and_then(|b| b.wait(PER_SITE, now))),
            hub.wait(PER_HUB, now),
        ];
        if let Some(w) = waits.into_iter().flatten().max() {
            return Found::Wait(w);
        }
        let _ = client.take(PER_CLIENT, now);
        let left = client.tokens(PER_CLIENT, now).floor().max(0.0) as u32;
        let _ = hub.take(PER_HUB, now);
        if let Some(s) = site {
            let _ = self
                .sites
                .entry(s)
                .or_insert_with(|| Bucket::full(PER_SITE, now))
                .take(PER_SITE, now);
        }
        self.sweep(now);
        let blobs = lookup
            .and_then(|l| self.by_lookup.get(l))
            .map(|rooms| {
                rooms
                    .iter()
                    .filter_map(|r| self.by_room.get(r).map(|e| e.blob.clone()))
                    .collect()
            })
            .unwrap_or_default();
        Found::Blobs(blobs, left)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(n: u8) -> IpKey {
        IpKey::of(std::net::IpAddr::from([10, 0, 0, n]))
    }
    fn blob(c: char) -> String {
        std::iter::repeat_n(c, BLOB_LEN).collect()
    }
    const L: &str = "AAAAAAAAAAAAAAAA";

    #[test]
    fn a_blob_is_found_by_its_lookup_id_and_goes_with_its_room() {
        let mut s = SelfCodes::default();
        let now = Instant::now();
        assert!(s.set("room1", Some((L, &blob('a'))), now));
        assert_eq!(
            s.find(Some(L), ip(1), None, now),
            Found::Blobs(vec![blob('a')], 5)
        );
        // A new code replaces the old one.
        assert!(s.set("room1", Some(("BBBBBBBBBBBBBBBB", &blob('b'))), now));
        assert_eq!(s.len(), 1);
        assert_eq!(s.find(Some(L), ip(1), None, now), Found::Blobs(vec![], 4));
        s.clear("room1");
        assert!(s.is_empty());
        assert_eq!(
            s.find(Some("BBBBBBBBBBBBBBBB"), ip(1), None, now),
            Found::Blobs(vec![], 3)
        );
    }

    #[test]
    fn a_blob_lasts_ten_minutes_at_most() {
        let mut s = SelfCodes::default();
        let now = Instant::now();
        s.set("r", Some((L, &blob('a'))), now);
        let later = now + TTL;
        assert_eq!(s.find(Some(L), ip(1), None, later), Found::Blobs(vec![], 5));
        assert!(s.is_empty());
    }

    #[test]
    fn bad_fields_and_a_full_lookup_id_are_refused() {
        let mut s = SelfCodes::default();
        let now = Instant::now();
        assert!(!s.set("r", Some(("short", &blob('a'))), now));
        assert!(!s.set("r", Some((L, "short")), now));
        assert!(!s.set("r", Some((L, &"!".repeat(BLOB_LEN))), now));
        for n in 0..PER_LOOKUP {
            assert!(s.set(&format!("r{n}"), Some((L, &blob('a'))), now));
        }
        assert!(!s.set("r9", Some((L, &blob('b'))), now));
        // A room already there may replace its own.
        assert!(s.set("r0", Some((L, &blob('c'))), now));
    }

    #[test]
    fn every_lookup_counts_and_the_asker_waits_past_a_few() {
        let mut s = SelfCodes::default();
        let now = Instant::now();
        s.set("r", Some((L, &blob('a'))), now);
        for left in (0..6).rev() {
            match s.find(Some(L), ip(2), None, now) {
                Found::Blobs(b, l) => {
                    assert_eq!(b.len(), 1, "a hit costs a try too");
                    assert_eq!(l, left);
                }
                Found::Wait(_) => panic!("limited too soon"),
            }
        }
        assert!(matches!(s.find(Some(L), ip(2), None, now), Found::Wait(_)));
        assert!(matches!(s.find(None, ip(2), None, now), Found::Wait(_)));
        // Another client is not held back by it.
        assert!(matches!(
            s.find(Some(L), ip(3), None, now),
            Found::Blobs(..)
        ));
        // One more try comes back in 20 s.
        assert!(matches!(
            s.find(Some(L), ip(2), None, now + Duration::from_secs(21)),
            Found::Blobs(_, 0)
        ));
    }

    #[test]
    fn an_ipv6_site_shares_a_bucket() {
        let mut s = SelfCodes::default();
        let now = Instant::now();
        let mut n = 0u8;
        let mut limited = false;
        for _ in 0..10 {
            for _ in 0..3 {
                n += 1;
                if matches!(s.find(None, ip(n), Some(7), now), Found::Wait(_)) {
                    limited = true;
                }
            }
        }
        assert!(limited, "a /48 asks 20 times at most at once");
    }

    #[test]
    fn the_query_takes_a_lookup_id_only() {
        assert_eq!(parse_query(&format!("l={L}")), Some(L));
        assert_eq!(parse_query("x=1&l=AAAAAAAAAAAAAAAA"), Some(L));
        assert_eq!(parse_query("l=AAAA"), None);
        assert_eq!(parse_query("l=AAAAAAAAAAAAAAA!"), None);
        assert_eq!(parse_query(&"l=".repeat(100)), None);
    }
}
