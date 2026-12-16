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
//!
//! The start line also says which console user the pairing belongs to (#1009): the helper tags each
//! user's account id ([`account_tag`]) and the pairing's account is tagged the same way, so a
//! report shows whether the stream was paired as the user in front, another user, or one no longer
//! on the PS5, still with no account id in it.
//!
//! The page is told two things, from the account of the user in front compared with the account
//! the stream was paired as (neither is logged): whether that user was in front when the stream
//! started ([`same_at_start`], so Play can warn before someone picks it on the couch), and, when
//! the PS5 ended the stream as taken over, whether the stream's own user is in front now
//! ([`end_verdict`]).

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

/// One reading: what the log follows, and the account of the user in front when the helper names
/// it (only to compare with the stream's; never logged).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snap {
    pub users: Users,
    pub front_account: Option<String>,
    /// Each console user with an account id, by its tag ([`account_tag`]): None from a helper
    /// that does not tag them (or a console where no user has an account id).
    pub tagged: Option<Vec<(i64, String)>>,
    /// The console users with no PlayStation account (local users, [`local_users_of`]): None from
    /// a helper that does not list the registry's users.
    pub local: Option<Vec<i64>>,
}

impl Snap {
    pub fn from_readiness(r: &ps5upload_core::remoteplay::RemotePlayReadiness) -> Self {
        Snap {
            users: Users::from_readiness(r),
            front_account: front_account(r),
            tagged: tagged_users(r),
            local: local_users_of(r),
        }
    }
}

/// The users with no PlayStation account in the registry: every row of theirs says no account
/// id, no "np" account type and no online id. Slot 1 alone never counts (the offline sign-in
/// writes onto slot 1 whatever slot the user is in), so a user seen only there is not taken
/// for local. Play Together seats a player in one of these with no picker (join_quickplay.rs).
fn local_users_of(r: &ps5upload_core::remoteplay::RemotePlayReadiness) -> Option<Vec<i64>> {
    let slots = r.slots.as_ref()?;
    let mut out: Vec<i64> = Vec::new();
    for s in slots.iter().filter(|s| s.uid > 0 && s.slot != 1) {
        let rows = slots.iter().filter(|o| o.uid == s.uid);
        let mut none = true;
        for o in rows {
            if o.acct != 0 || o.np != 0 || o.oid != 0 || o.ah.is_some() {
                none = false;
            }
        }
        if none && !out.contains(&s.uid) {
            out.push(s.uid);
        }
    }
    Some(out)
}

/// The helper's tag of an account id (remoteplay.c rp_account_tag): FNV-1a (32-bit) over its 8
/// bytes, 8 lower-case hex digits. None for an id that is not 8 bytes of base64, or all zero.
pub fn account_tag(account_b64: &str) -> Option<String> {
    use base64::Engine as _;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(account_b64.trim())
        .ok()?;
    if raw.len() != 8 || raw.iter().all(|b| *b == 0) {
        return None;
    }
    let mut h: u32 = 2_166_136_261;
    for b in raw {
        h ^= u32::from(b);
        h = h.wrapping_mul(16_777_619);
    }
    Some(format!("{h:08x}"))
}

fn tagged_users(r: &ps5upload_core::remoteplay::RemotePlayReadiness) -> Option<Vec<(i64, String)>> {
    let list: Vec<(i64, String)> = r
        .slots
        .as_ref()?
        .iter()
        .filter_map(|s| {
            let tag = s.ah.as_deref()?.trim().to_ascii_lowercase();
            (s.uid > 0 && !tag.is_empty()).then_some((s.uid, tag))
        })
        .collect();
    (!list.is_empty()).then_some(list)
}

/// The pairing's user when it is not signed in on the PS5 (#1254): the pairing is one user's, only
/// one user is signed in, and it is someone else, in front. The PS5 then streams the user who is
/// signed in, not the one picked under Play as. None when any of it is not known.
pub fn paired_user_signed_out(account: Option<&str>, snap: Option<&Snap>) -> Option<i64> {
    let tag = account_tag(account?)?;
    let snap = snap?;
    let owners: Vec<i64> = snap
        .tagged
        .as_ref()?
        .iter()
        .filter(|(_, t)| *t == tag)
        .map(|(u, _)| *u)
        .collect();
    let [owner] = owners.as_slice() else {
        return None;
    };
    let front = snap.users.foreground.filter(|u| *u > 0)?;
    (snap.users.signed_in == Some(1) && front != *owner).then_some(*owner)
}

/// Which console user a pairing made for `account` (base64) belongs to, for the start line: its
/// user number, or that no user on the PS5 has that account any more. None when either is not
/// known (a pairing from before accounts were kept, or a helper that does not tag users).
pub fn pairing_owner(account: Option<&str>, snap: Option<&Snap>) -> Option<String> {
    let tag = account_tag(account?)?;
    let tagged = snap?.tagged.as_ref()?;
    let users: Vec<i64> = tagged
        .iter()
        .filter(|(_, t)| *t == tag)
        .map(|(u, _)| *u)
        .collect();
    Some(match users.as_slice() {
        [] => "its user is not on this PS5".to_string(),
        [one] => format!("for user 0x{:08x}", *one as u32),
        many => format!(
            "for users {} (one account id on several users)",
            many.iter()
                .map(|u| format!("0x{:08x}", *u as u32))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    })
}

/// The account (base64) of the user in front, only when the helper read it for that very user:
/// it names the account of `account_uid`, which falls back to another signed-in user when nobody
/// is in front (`account_via` then says so).
fn front_account(r: &ps5upload_core::remoteplay::RemotePlayReadiness) -> Option<String> {
    let fg_read = r.fg_rc.is_none_or(|rc| rc == 0);
    let id = r.account_id_b64.trim();
    (fg_read
        && r.foreground_uid > 0
        && r.account_via == "foreground"
        && r.account_uid == r.foreground_uid
        && r.account_id_raw != 0
        && !id.is_empty())
    .then(|| id.to_string())
}

/// Why the PS5 likely ended a stream it called taken over, from the stream's own user.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SameUser {
    /// The stream's user came to the front in the last moments of the stream: someone picked it
    /// at the console.
    Picked,
    /// The stream's user is in front, and already was at the last reading (nothing the watch saw
    /// changed): picking it at the console is the likely cause, not a certain one.
    InFront,
}

impl SameUser {
    /// The word the page reads (`same_user` in the end).
    pub fn word(self) -> &'static str {
        match self {
            SameUser::Picked => "picked",
            SameUser::InFront => "in_front",
        }
    }
}

/// The stream paired as `account` was ended as taken over. `last_poll`: the last reading during the
/// stream (not the one at the start, which comes before Remote Play signs its user in); `end`: the
/// reading right after. Only a reading that names the stream's own account in front says anything.
pub fn verdict(account: &str, last_poll: Option<&Snap>, end: Option<&Snap>) -> Option<SameUser> {
    let end = end?;
    if account.is_empty() || end.front_account.as_deref() != Some(account) {
        return None;
    }
    match last_poll {
        Some(l) if l.users.foreground.is_some() && l.users.foreground != end.users.foreground => {
            Some(SameUser::Picked)
        }
        _ => Some(SameUser::InFront),
    }
}

/// Whether the user in front at the start is the one the stream plays as: None when either is not
/// known.
pub fn same_front(account: Option<&str>, start: Option<&Snap>) -> Option<bool> {
    let account = account.filter(|a| !a.is_empty())?;
    let start = start?;
    match start.users.foreground {
        Some(fg) if fg > 0 => Some(start.front_account.as_deref() == Some(account)),
        Some(_) => Some(false),
        None => None,
    }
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

/// What one session's watch has seen, for the page.
#[derive(Default)]
struct Seen {
    /// The account the stream was paired as (base64), when known.
    account: Option<String>,
    start: Option<Snap>,
    last_poll: Option<Snap>,
}

struct Watch {
    stop: AtomicBool,
    seen: Mutex<Seen>,
}

fn running() -> &'static Mutex<HashMap<String, Arc<Watch>>> {
    static M: OnceLock<Mutex<HashMap<String, Arc<Watch>>>> = OnceLock::new();
    M.get_or_init(Mutex::default)
}

fn watch_of(host: &str) -> Option<Arc<Watch>> {
    running().lock().ok()?.get(host).cloned()
}

fn read(host: &str) -> Option<Snap> {
    ps5upload_core::remoteplay::remoteplay_readiness(host)
        .ok()
        .map(|r| Snap::from_readiness(&r))
}

/// How long the end of a taken-over stream waits for the helper before the page hears the end.
const END_READ_WAIT: Duration = Duration::from_millis(2500);

/// A read that gives up after `wait` (the PS5 may have been turned off: its helper then never
/// answers, and the page must not wait for it).
fn read_within(host: &str, wait: Duration) -> Option<Snap> {
    let (tx, rx) = std::sync::mpsc::channel();
    let host = host.to_string();
    std::thread::Builder::new()
        .name("rp-user-end".into())
        .spawn(move || {
            let _ = tx.send(read(&host));
        })
        .ok()?;
    rx.recv_timeout(wait).ok().flatten()
}

/// A session for `host` starts with the pairing `regist_key`, made for the PSN account `account`
/// (base64) when known: logs who is in front, then every change until [`end`]. Off the caller's
/// thread; a helper that does not answer only costs lines.
pub fn begin(host: &str, regist_key: &[u8], account: Option<String>) {
    let w = Arc::new(Watch {
        stop: AtomicBool::new(false),
        seen: Mutex::new(Seen {
            account: account
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty()),
            ..Seen::default()
        }),
    });
    if let Ok(mut m) = running().lock() {
        if let Some(old) = m.insert(host.to_string(), w.clone()) {
            old.stop.store(true, Ordering::Relaxed);
        }
    }
    let host = host.to_string();
    let tag = pairing_tag(regist_key);
    let account_for_line = w.seen.lock().ok().and_then(|s| s.account.clone());
    let _ = std::thread::Builder::new()
        .name("rp-user-watch".into())
        .spawn(move || {
            let first = read(&host);
            if let Ok(mut s) = w.seen.lock() {
                s.start = first.clone();
            }
            let owner = pairing_owner(account_for_line.as_deref(), first.as_ref())
                .map(|o| format!(", {o}"))
                .unwrap_or_default();
            if let Some(u) = paired_user_signed_out(account_for_line.as_deref(), first.as_ref()) {
                crate::rp_stream_api::note_user_not_signed_in(u);
                crate::log_at!(
                    Info,
                    "rp",
                    "rp_stream: {host}: the pairing's user 0x{:08x} is not signed in on the PS5, so it streams the user who is",
                    u as u32
                );
            }
            crate::log_at!(
                Info,
                "rp",
                "rp_stream: {host}: PS5 users at start (pairing {tag}{owner}): {}",
                first
                    .as_ref()
                    .map_or("the helper did not say".into(), |s| describe(s.users))
            );
            let mut last = first.map(|s| s.users);
            let stop = &w.stop;
            loop {
                // Short steps, so the end is logged soon after the session ends.
                for _ in 0..(EVERY.as_millis() / 250) {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                let snap = read(&host);
                let now = snap.as_ref().map(|s| s.users);
                if stop.load(Ordering::Relaxed) {
                    crate::log_at!(
                        Info,
                        "rp",
                        "rp_stream: {host}: PS5 users at the end: {}",
                        now.map_or("the helper did not say".into(), describe)
                    );
                    return;
                }
                if snap.is_some() {
                    if let Ok(mut s) = w.seen.lock() {
                        s.last_poll = snap;
                    }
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

/// Whether the user in front on the PS5 when the session for `host` started is the one it plays
/// as. None until the first reading, or when either is not known.
pub fn same_at_start(host: &str) -> Option<bool> {
    let w = watch_of(host)?;
    let s = w.seen.lock().ok()?;
    same_front(s.account.as_deref(), s.start.as_ref())
}

/// The session for `host` was ended by the PS5 as taken over: reads who is in front now (waiting
/// [`END_READ_WAIT`] at most) and says whether it is the stream's own user. Call before [`end`].
/// Nothing is read for a stream whose account is not known.
pub fn end_verdict(host: &str) -> Option<SameUser> {
    let w = watch_of(host)?;
    let (account, last_poll) = {
        let s = w.seen.lock().ok()?;
        (s.account.clone()?, s.last_poll.clone())
    };
    let now = read_within(host, END_READ_WAIT);
    let v = verdict(&account, last_poll.as_ref(), now.as_ref());
    crate::log_at!(
        Info,
        "rp",
        "rp_stream: {host}: taken over; the stream's own user in front now: {}",
        match (v, &now) {
            (Some(v), _) => v.word(),
            (None, Some(_)) => "no",
            (None, None) => "the helper did not say",
        }
    );
    v
}

/// The session for `host` ended: its watcher logs who is in front now and stops.
/// The local users (no PlayStation account) on `host`'s PS5 as the running session's watch last
/// read them, or None (no session watched, or the helper does not say).
pub fn local_users(host: &str) -> Option<Vec<u32>> {
    let w = watch_of(host)?;
    let s = w.seen.lock().ok()?;
    let snap = s.last_poll.as_ref().or(s.start.as_ref())?;
    snap.local
        .as_ref()
        .map(|v| v.iter().map(|u| *u as u32).collect())
}

pub fn end(host: &str) {
    if let Ok(mut m) = running().lock() {
        if let Some(w) = m.remove(host) {
            w.stop.store(true, Ordering::Relaxed);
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

    fn snap(fg: Option<i64>, acct: Option<&str>) -> Snap {
        Snap {
            users: Users {
                foreground: fg,
                signed_in: Some(2),
            },
            front_account: acct.map(str::to_string),
            tagged: None,
            local: None,
        }
    }

    #[test]
    fn the_account_tag_is_the_helpers() {
        // The same vectors as the payload's rp_account_tag and the client's accountTag.
        assert_eq!(account_tag("AQIDBAUGBwg=").as_deref(), Some("2804678d"));
        assert_eq!(account_tag("/+7dzLuqmYg=").as_deref(), Some("c11540b5"));
        assert_eq!(account_tag("AAAAAAAAAAA="), None);
        assert_eq!(account_tag("AQID"), None);
        assert_eq!(account_tag("not base64"), None);
    }

    #[test]
    fn the_start_line_says_whose_pairing_it_is() {
        let r: ps5upload_core::remoteplay::RemotePlayReadiness =
            serde_json::from_value(serde_json::json!({
                "foreground_uid": 0x1000_0001, "login_count": 1, "fg_rc": 0,
                "slots": [
                    {"slot": 1, "uid": 0x1000_0001, "ah": "2804678d"},
                    {"slot": 2, "uid": 0x1000_0002},
                ]
            }))
            .unwrap();
        let snap = Snap::from_readiness(&r);
        assert_eq!(
            pairing_owner(Some("AQIDBAUGBwg="), Some(&snap)).as_deref(),
            Some("for user 0x10000001")
        );
        assert_eq!(
            pairing_owner(Some("/+7dzLuqmYg="), Some(&snap)).as_deref(),
            Some("its user is not on this PS5")
        );
        // A pairing with no account kept, or nothing to compare with: nothing said.
        assert_eq!(pairing_owner(None, Some(&snap)), None);
        assert_eq!(pairing_owner(Some("AQIDBAUGBwg="), None), None);
        // An older helper sends slots without tags.
        let old: ps5upload_core::remoteplay::RemotePlayReadiness =
            serde_json::from_value(serde_json::json!({
                "foreground_uid": 7, "slots": [{"slot": 1, "uid": 7, "acct": 1}]
            }))
            .unwrap();
        assert_eq!(
            pairing_owner(Some("AQIDBAUGBwg="), Some(&Snap::from_readiness(&old))),
            None
        );
        let twice: ps5upload_core::remoteplay::RemotePlayReadiness =
            serde_json::from_value(serde_json::json!({
                "slots": [
                    {"slot": 1, "uid": 0x1000_0001, "ah": "2804678d"},
                    {"slot": 2, "uid": 0x1000_0002, "ah": "2804678D"},
                ]
            }))
            .unwrap();
        assert_eq!(
            pairing_owner(Some("AQIDBAUGBwg="), Some(&Snap::from_readiness(&twice))).as_deref(),
            Some("for users 0x10000001, 0x10000002 (one account id on several users)")
        );
    }

    /// #1254: User1's pairing while only User2 is signed in (and in front): said; both signed in,
    /// or User1 in front, or not known: not said.
    #[test]
    fn a_pairing_whose_user_is_not_signed_in_is_noticed() {
        let snap = |front: i64, n: i32| {
            Snap::from_readiness(
                &serde_json::from_value(serde_json::json!({
                    "foreground_uid": front, "login_count": n, "fg_rc": 0,
                    "slots": [
                        {"slot": 1, "uid": 0x1000_0001, "ah": "2804678d"},
                        {"slot": 2, "uid": 0x1000_0002, "ah": "c11540b5"},
                    ]
                }))
                .unwrap(),
            )
        };
        let user1 = Some("AQIDBAUGBwg=");
        assert_eq!(
            paired_user_signed_out(user1, Some(&snap(0x1000_0002, 1))),
            Some(0x1000_0001)
        );
        assert_eq!(
            paired_user_signed_out(user1, Some(&snap(0x1000_0002, 2))),
            None
        );
        assert_eq!(
            paired_user_signed_out(user1, Some(&snap(0x1000_0001, 1))),
            None
        );
        assert_eq!(paired_user_signed_out(user1, Some(&snap(-1, 0))), None);
        assert_eq!(
            paired_user_signed_out(None, Some(&snap(0x1000_0002, 1))),
            None
        );
        assert_eq!(paired_user_signed_out(user1, None), None);
    }

    const MAIN: &str = "AAAAAAAAAAE=";
    const SECOND: &str = "AAAAAAAAAAI=";

    #[test]
    fn the_stream_user_coming_to_the_front_at_the_end_was_picked() {
        // Streaming as the second user; the main user was in front, then the second user is.
        let last = snap(Some(0x1000_0001), Some(MAIN));
        let end = snap(Some(0x1000_0002), Some(SECOND));
        assert_eq!(
            verdict(SECOND, Some(&last), Some(&end)),
            Some(SameUser::Picked)
        );
        // Nobody in front before, the stream's user after: picked too.
        let nobody = snap(Some(-1), None);
        assert_eq!(
            verdict(SECOND, Some(&nobody), Some(&end)),
            Some(SameUser::Picked)
        );
    }

    #[test]
    fn the_stream_user_already_in_front_is_only_likely() {
        let s = snap(Some(0x1000_0001), Some(MAIN));
        assert_eq!(verdict(MAIN, Some(&s), Some(&s)), Some(SameUser::InFront));
        // No reading during the stream (it ended within the first poll), or an unreadable one.
        assert_eq!(verdict(MAIN, None, Some(&s)), Some(SameUser::InFront));
        let unread = snap(None, None);
        assert_eq!(
            verdict(MAIN, Some(&unread), Some(&s)),
            Some(SameUser::InFront)
        );
    }

    #[test]
    fn another_user_in_front_or_no_reading_says_nothing() {
        let main_front = snap(Some(0x1000_0001), Some(MAIN));
        // The couch picked the main user while the stream ran as the second: not this cause.
        assert_eq!(verdict(SECOND, Some(&main_front), Some(&main_front)), None);
        // The helper did not answer at the end (a PS5 turned off), or did not name the account.
        assert_eq!(verdict(MAIN, Some(&main_front), None), None);
        assert_eq!(
            verdict(
                MAIN,
                Some(&main_front),
                Some(&snap(Some(0x1000_0001), None))
            ),
            None
        );
        // A stream whose account is not known.
        assert_eq!(verdict("", Some(&main_front), Some(&main_front)), None);
        assert_eq!(SameUser::Picked.word(), "picked");
        assert_eq!(SameUser::InFront.word(), "in_front");
    }

    #[test]
    fn the_start_reading_says_whether_the_stream_user_was_in_front() {
        let main_front = snap(Some(0x1000_0001), Some(MAIN));
        assert_eq!(same_front(Some(MAIN), Some(&main_front)), Some(true));
        assert_eq!(same_front(Some(SECOND), Some(&main_front)), Some(false));
        assert_eq!(
            same_front(Some(MAIN), Some(&snap(Some(-1), None))),
            Some(false)
        );
        assert_eq!(same_front(Some(MAIN), Some(&snap(None, None))), None);
        assert_eq!(same_front(None, Some(&main_front)), None);
        assert_eq!(same_front(Some(""), Some(&main_front)), None);
        assert_eq!(same_front(Some(MAIN), None), None);
    }

    #[test]
    fn the_front_account_is_only_the_front_users() {
        let r = |v: serde_json::Value| -> ps5upload_core::remoteplay::RemotePlayReadiness {
            serde_json::from_value(v).unwrap()
        };
        let ok = r(
            serde_json::json!({"foreground_uid": 0x1000_0001, "account_uid": 0x1000_0001,
            "account_via": "foreground", "account_id_b64": MAIN, "account_id_raw": 1, "fg_rc": 0}),
        );
        assert_eq!(
            Snap::from_readiness(&ok).front_account.as_deref(),
            Some(MAIN)
        );
        // Nobody in front: the helper names another signed-in user's account.
        let fallback = r(
            serde_json::json!({"foreground_uid": -1, "account_uid": 0x1000_0001,
            "account_via": "login-list", "account_id_b64": MAIN, "account_id_raw": 1, "fg_rc": 0}),
        );
        assert_eq!(Snap::from_readiness(&fallback).front_account, None);
        // A user in front with no account id, and an older helper with no account at all.
        let none = r(
            serde_json::json!({"foreground_uid": 0x1000_0001, "account_uid": 0x1000_0001,
            "account_via": "foreground", "account_id_b64": "", "account_id_raw": 0}),
        );
        assert_eq!(Snap::from_readiness(&none).front_account, None);
        let old = r(serde_json::json!({"foreground_uid": 0x1000_0001}));
        assert_eq!(Snap::from_readiness(&old).front_account, None);
        // The front user could not be read.
        let unread = r(
            serde_json::json!({"foreground_uid": 0x1000_0001, "account_uid": 0x1000_0001,
            "account_via": "foreground", "account_id_b64": MAIN, "account_id_raw": 1, "fg_rc": 5}),
        );
        assert_eq!(Snap::from_readiness(&unread).front_account, None);
    }

    #[test]
    fn a_pairing_is_named_by_a_short_stable_fingerprint() {
        let a = pairing_tag(&[1, 2, 3, 4]);
        assert_eq!(a.len(), 8);
        assert_eq!(a, pairing_tag(&[1, 2, 3, 4]));
        assert_ne!(a, pairing_tag(&[1, 2, 3, 5]));
    }

    #[test]
    fn local_users_are_the_ones_with_no_account_anywhere() {
        let r: ps5upload_core::remoteplay::RemotePlayReadiness =
            serde_json::from_value(serde_json::json!({
                "slots": [
                    {"slot": 1, "uid": 0x10, "acct": 1, "np": 1, "oid": 1, "ah": "2804678d"},
                    {"slot": 2, "uid": 0x20, "acct": 0, "np": 0, "oid": 0},
                    {"slot": 3, "uid": 0x30, "acct": 1, "np": 1, "oid": 1, "ah": "c11540b5"},
                    {"slot": 4, "uid": 0x40, "acct": 0, "np": 0, "oid": 0},
                    // The offline sign-in's copy on slot 1 of a user with an account: not local.
                    {"slot": 1, "uid": 0x40, "acct": 1, "np": 0, "oid": 0},
                    // Only on slot 1: never taken for local.
                    {"slot": 1, "uid": 0x50, "acct": 0, "np": 0, "oid": 0}
                ]
            }))
            .unwrap();
        assert_eq!(local_users_of(&r), Some(vec![0x20]));
        let old: ps5upload_core::remoteplay::RemotePlayReadiness =
            serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(local_users_of(&old), None);
    }
}
