//! Short-lived evidence of a PS5 login challenge, scoped to a known local
//! pairing. An already signed-in user may not be challenged, so absence is
//! unknown. No registry reads, passcodes, pairing keys or disk writes here.

use base64::Engine as _;
use ps5upload_core::profile::{parse_account_hex, ProfileInfo};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_AGE: Duration = Duration::from_secs(300);
const LIMIT: usize = 32;
static RECENT: Mutex<Challenges> = Mutex::new(Challenges(Vec::new()));

#[derive(Default)]
struct Challenges(Vec<(String, u64, Instant)>);

impl Challenges {
    fn record(&mut self, host: &str, account: &str, now: Instant) {
        let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(account.trim()) else {
            return;
        };
        let Ok(bytes) = <[u8; 8]>::try_from(raw) else {
            return;
        };
        let id = u64::from_le_bytes(bytes);
        let host = crate::vinput_api::host_key(host);
        if id == 0 || host.is_empty() {
            return;
        }
        self.0.retain(|(h, a, t)| {
            now.saturating_duration_since(*t) < MAX_AGE && (*h != host || *a != id)
        });
        if self.0.len() == LIMIT {
            self.0.remove(0);
        }
        self.0.push((host, id, now));
    }

    fn annotate(&mut self, host: &str, info: &mut ProfileInfo, now: Instant) {
        let host = crate::vinput_api::host_key(host);
        self.0
            .retain(|(_, _, t)| now.saturating_duration_since(*t) < MAX_AGE);
        for (_, id, _) in self.0.iter().filter(|(h, _, _)| *h == host) {
            let mut matches = info
                .slots
                .iter_mut()
                .filter(|s| parse_account_hex(&s.id) == Some(*id));
            if let Some(slot) = matches.next() {
                if matches.next().is_none() && slot.has_login_passcode.is_none() {
                    slot.has_login_passcode = Some(true);
                }
            }
        }
    }
}

/// Only locally known pairings can supply an account. Never infer it from
/// the name on the page, the foreground user or a caller-supplied account.
pub(crate) fn observed(host: &str, account: Option<&str>) {
    if let Some(account) = account {
        if let Ok(mut recent) = RECENT.lock() {
            recent.record(host, account, Instant::now());
        }
    }
}

pub(crate) fn annotate(host: &str, info: &mut ProfileInfo) {
    if let Ok(mut recent) = RECENT.lock() {
        recent.annotate(host, info, Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn profiles(ids: &[&str]) -> ProfileInfo {
        let slots: Vec<_> = ids
            .iter()
            .enumerate()
            .map(|(i, id)| json!({"slot": i + 1, "name": "Same name", "id": id}))
            .collect();
        serde_json::from_value(json!({"ok": true, "slots": slots})).unwrap()
    }

    #[test]
    fn only_a_recent_challenge_for_the_same_console_and_account_counts() {
        let now = Instant::now();
        let mut seen = Challenges::default();
        seen.record("console", "AQIDBAUGBwg=", now);
        for (host, elapsed, expected) in [
            ("console:9120", Duration::ZERO, Some(true)),
            ("other", Duration::ZERO, None),
            ("console", MAX_AGE, None),
        ] {
            let mut info = profiles(&["0x0807060504030201", "0x0102030405060708"]);
            seen.annotate(host, &mut info, now + elapsed);
            assert_eq!(info.slots[0].has_login_passcode, expected);
            assert_eq!(info.slots[1].has_login_passcode, None);
            let doc = serde_json::to_value(&info).unwrap();
            assert!(doc["slots"][1].get("has_login_passcode").is_none());
            assert!(!doc.to_string().contains("AQIDBAUGBwg="));
        }
    }

    #[test]
    fn no_guess_for_bad_ids_duplicate_slots_or_an_explicit_setting() {
        let now = Instant::now();
        let mut seen = Challenges::default();
        for id in ["", "garbage", "AQI=", "AAAAAAAAAAA=", "AQIDBAUGBwg="] {
            seen.record("console", id, now);
        }
        let mut info = profiles(&["0x0", "bad!", "0x0807060504030201", "0x0807060504030201"]);
        seen.annotate("console", &mut info, now);
        assert!(info.slots.iter().all(|s| s.has_login_passcode.is_none()));
        info.slots.pop();
        info.slots[2].has_login_passcode = Some(false);
        seen.annotate("console", &mut info, now);
        assert_eq!(info.slots[2].has_login_passcode, Some(false));
    }
}
