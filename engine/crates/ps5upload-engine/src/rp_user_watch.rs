//! Who is signed in on the PS5 while a Remote Play session runs (#1041), for the log only.
//!
//! The PS5 ends a Remote Play session when its user is taken by a controller at the console,
//! and a report has to show whether that happened: which user was in front when the stream
//! started, every change while it ran (a user signing in, the one in front switching), and who
//! was in front when it ended. The helper's read-only Remote Play readiness answers that.
//!
//! One line at the start, one per change (checked every [`EVERY`]), one at the end. Only the
//! console's local user numbers and counts: never a name or an account id. The pairing the
//! stream used is named by a short fingerprint of its key (the same pairing reads the same in
//! every report), never by the key.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use sha2::{Digest, Sha256};

/// How often the helper is asked while a session runs.
pub const EVERY: Duration = Duration::from_secs(10);

/// What the log compares: the user in front (-1 none, None unreadable) and how many are signed in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Users {
    pub foreground: Option<i64>,
    pub signed_in: Option<i32>,
}

impl Users {
    pub fn from_readiness(r: &ps5upload_core::remoteplay::RemotePlayReadiness) -> Self {
        let fg_read = r.fg_rc.is_none_or(|rc| rc == 0);
        Users {
            foreground: fg_read.then_some(r.foreground_uid),
            signed_in: r.login_count.filter(|n| *n >= 0),
        }
    }
}

fn uid(u: Option<i64>) -> String {
    match u {
        None => "unreadable".into(),
        Some(v) if v <= 0 => "nobody".into(),
        Some(v) => format!("0x{:08x}", v as u32),
    }
}

fn count(n: Option<i32>) -> String {
    n.map_or("?".into(), |n| n.to_string())
}

/// The words for one snapshot: `in front 0x10000001, 2 signed in`.
pub fn describe(u: Users) -> String {
    format!(
        "in front {}, {} signed in",
        uid(u.foreground),
        count(u.signed_in)
    )
}

/// The line for a change during the stream, or None when nothing the log follows changed.
pub fn change_line(before: Users, now: Users) -> Option<String> {
    if before == now {
        return None;
    }
    let mut parts = Vec::new();
    if before.foreground != now.foreground {
        parts.push(format!(
            "user in front {} -> {}",
            uid(before.foreground),
            uid(now.foreground)
        ));
    }
    if before.signed_in != now.signed_in {
        let what = match (before.signed_in, now.signed_in) {
            (Some(a), Some(b)) if b > a => "a user signed in",
            (Some(a), Some(b)) if b < a => "a user signed out",
            _ => "signed-in users",
        };
        parts.push(format!(
            "{what} ({} -> {})",
            count(before.signed_in),
            count(now.signed_in)
        ));
    }
    Some(parts.join("; "))
}

/// A short, stable name for a pairing: 8 hex digits of its key's SHA-256.
pub fn pairing_tag(regist_key: &[u8]) -> String {
    let d = Sha256::digest(regist_key);
    d[..4].iter().map(|b| format!("{b:02x}")).collect()
}

fn running() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static M: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    M.get_or_init(Mutex::default)
}

fn read(host: &str) -> Option<Users> {
    ps5upload_core::remoteplay::remoteplay_readiness(host)
        .ok()
        .map(|r| Users::from_readiness(&r))
}

/// A session for `host` starts with the pairing `regist_key`: logs who is in front, then every
/// change until [`end`]. Off the caller's thread; a helper that does not answer only costs lines.
pub fn begin(host: &str, regist_key: &[u8]) {
    let stop = Arc::new(AtomicBool::new(false));
    if let Ok(mut m) = running().lock() {
        if let Some(old) = m.insert(host.to_string(), stop.clone()) {
            old.store(true, Ordering::Relaxed);
        }
    }
    let host = host.to_string();
    let tag = pairing_tag(regist_key);
    let _ = std::thread::Builder::new()
        .name("rp-user-watch".into())
        .spawn(move || {
            let mut last = read(&host);
            crate::log_at!(
                Info,
                "rp",
                "rp_stream: {host}: PS5 users at start (pairing {tag}): {}",
                last.map_or("the helper did not say".into(), describe)
            );
            loop {
                // Short steps, so the end is logged soon after the session ends.
                for _ in 0..(EVERY.as_millis() / 250) {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                let now = read(&host);
                if stop.load(Ordering::Relaxed) {
                    crate::log_at!(
                        Info,
                        "rp",
                        "rp_stream: {host}: PS5 users at the end: {}",
                        now.map_or("the helper did not say".into(), describe)
                    );
                    return;
                }
                if let (Some(b), Some(n)) = (last, now) {
                    if let Some(line) = change_line(b, n) {
                        crate::log_at!(
                            Info,
                            "rp",
                            "rp_stream: {host}: PS5 users changed during the stream: {line}"
                        );
                    }
                }
                if now.is_some() {
                    last = now;
                }
            }
        });
}

/// The session for `host` ended: its watcher logs who is in front now and stops.
pub fn end(host: &str) {
    if let Ok(mut m) = running().lock() {
        if let Some(s) = m.remove(host) {
            s.store(true, Ordering::Relaxed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(fg: i64, n: i32) -> Users {
        Users {
            foreground: Some(fg),
            signed_in: Some(n),
        }
    }

    #[test]
    fn a_second_user_signing_in_and_taking_the_front_is_one_line() {
        assert_eq!(change_line(u(0x1000_0002, 1), u(0x1000_0002, 1)), None);
        assert_eq!(
            change_line(u(0x1000_0002, 1), u(0x1000_0001, 2)).unwrap(),
            "user in front 0x10000002 -> 0x10000001; a user signed in (1 -> 2)"
        );
        assert_eq!(
            change_line(u(0x1000_0001, 2), u(0x1000_0001, 1)).unwrap(),
            "a user signed out (2 -> 1)"
        );
    }

    #[test]
    fn a_snapshot_names_no_one() {
        assert_eq!(
            describe(u(0x1000_0001, 2)),
            "in front 0x10000001, 2 signed in"
        );
        assert_eq!(describe(u(-1, 0)), "in front nobody, 0 signed in");
        assert_eq!(
            describe(Users {
                foreground: None,
                signed_in: None
            }),
            "in front unreadable, ? signed in"
        );
    }

    #[test]
    fn the_readiness_answer_maps_to_the_snapshot() {
        let r: ps5upload_core::remoteplay::RemotePlayReadiness = serde_json::from_value(
            serde_json::json!({"foreground_uid": 0x1000_0003, "login_count": 2, "fg_rc": 0}),
        )
        .unwrap();
        assert_eq!(Users::from_readiness(&r), u(0x1000_0003, 2));
        let r: ps5upload_core::remoteplay::RemotePlayReadiness = serde_json::from_value(
            serde_json::json!({"foreground_uid": 7, "fg_rc": 0x8096_0002u32, "login_count": -1}),
        )
        .unwrap();
        assert_eq!(
            Users::from_readiness(&r),
            Users {
                foreground: None,
                signed_in: None
            }
        );
    }

    #[test]
    fn a_pairing_is_named_by_a_short_stable_fingerprint() {
        let a = pairing_tag(&[1, 2, 3, 4]);
        assert_eq!(a.len(), 8);
        assert_eq!(a, pairing_tag(&[1, 2, 3, 4]));
        assert_ne!(a, pairing_tag(&[1, 2, 3, 5]));
    }
}
