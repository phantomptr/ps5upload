//! "Play from another device" (13.1.35, `crate::join::self_play`): the host plays their own PS5
//! from another device of theirs (a car's browser, a laptop away from home), as themselves:
//! Player 1, the Remote Play session's own controller, with no room, no invite and no ask.
//!
//! **The code.** The host's app shows a short address (`<page base>me`) and a code of 10
//! characters (Crockford base32, 50 bits, shown `XXXXX-XXXXX`), good for 10 minutes and once.
//! The engine keeps a sealed blob on the hub under a lookup id made from the code's first 3
//! characters only ([`lookup_id`]): the room on the hub to join, this engine's certificate
//! fingerprint, a one-time key and the host's name, sealed with AES-256-GCM under a key made from
//! the whole code with PBKDF2-SHA256 ([`KDF_ITERS`] rounds) ([`seal`]). The page asks the hub for
//! the blobs under the lookup id, opens the one its code opens, joins the room, checks the
//! engine's certificate against the blob (so the hub can't stand in between) and says the
//! one-time key in its hello. The hub never has the code, and what it keeps can neither let
//! anyone in nor be forged.
//!
//! **Remembered devices.** Once in, the page may ask to be remembered (`{"self_remember":
//! {"secret","name"}}`): it keeps a random secret, and the engine keeps only its SHA-256 with a
//! name and when it was last used (`play_self.json`). Next time the page joins the engine's own
//! lasting room on the hub (its id made from a secret kept here: the same id every run) and
//! proves the secret with an HMAC bound to the certificate it sees ([`proof`]); the engine
//! answers with its own proof, so neither side can be stood in for.
//!
//! **What the role is.** Only a valid code or a remembered device's proof makes it
//! ([`seat`]). The device is seated as "Play as me"'s owner (`Meta::owner`): its input goes to the
//! stream's own controller merged with the host's (never a helper pad or "Who's using this
//! controller?"), it is let go on a drop and after [`super::vpad::NEUTRAL_AFTER`] of silence,
//! it comes back within [`super::RESUME_WINDOW`] with its token, and its end, drop or crash never
//! stops the host's session, a room, another guest, the engine or the helper. With no Play Room
//! open the engine holds a private one for it (`Party::private`): never listed, no invite, no
//! room settings, gone when the device is.

#[path = "join_self_start.rs"]
pub(crate) mod start;

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Query};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use hmac::{KeyInit, Mac};
use sha2::{Digest, Sha256};

use super::{
    apply, bad, guard, host_key, say, session_of, settings, spawn_watch, with_parties, with_party,
    Admit, GuestSocket, Meta, Party, WATCH_EVERY,
};

/// The code's characters (Crockford base32: no I, L, O, U).
pub(crate) const CODE_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Characters in a code: 50 bits.
pub(crate) const CODE_LEN: usize = 10;
/// Characters of the code that make its lookup id (15 bits: all the hub can learn of it).
const LOOKUP_CHARS: usize = 3;
/// PBKDF2-SHA256 rounds for the blob's key (the page does the same with WebCrypto).
pub(crate) const KDF_ITERS: u32 = 300_000;
/// The sealed text's size, always (the hub sees one size).
pub(crate) const PLAIN_LEN: usize = 320;
/// How long a code works.
pub(crate) const CODE_TTL: Duration = Duration::from_secs(10 * 60);
/// Remembered devices at most (the oldest used goes first).
const DEVICES_MAX: usize = 16;
/// Wrong codes or proofs from one address before it waits.
const WRONG_MAX: usize = 5;
const WRONG_WINDOW: Duration = Duration::from_secs(10 * 60);
const DOMAIN: &str = "ps5upload-self-code/1:";
const DEV_DOMAIN: &str = "ps5upload-self-dev/1:";
const FILE: &str = "play_self.json";

fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

fn unb64(s: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s)
        .ok()
}

fn b64url_ok(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// A new random code (None: no randomness).
pub(crate) fn new_code() -> Option<String> {
    let mut b = [0u8; CODE_LEN];
    getrandom::fill(&mut b).ok()?;
    Some(
        b.iter()
            .map(|x| CODE_ALPHABET[(x & 31) as usize] as char)
            .collect(),
    )
}

/// A typed code in its one form (upper case; spaces, dashes, dots and underscores dropped; `O`
/// read as `0`, `I` and `L` as `1`), or None when it is not one.
#[cfg(test)]
pub(crate) fn normalize(typed: &str) -> Option<String> {
    let mut out = String::with_capacity(CODE_LEN);
    for c in typed.chars() {
        let c = match c.to_ascii_uppercase() {
            ' ' | '-' | '_' | '.' | '\t' => continue,
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        };
        if !c.is_ascii() || !CODE_ALPHABET.contains(&(c as u8)) {
            return None;
        }
        out.push(c);
    }
    (out.len() == CODE_LEN).then_some(out)
}

/// The code as it is shown: `XXXXX-XXXXX`.
pub(crate) fn display(code: &str) -> String {
    let (a, b) = code.split_at(code.len().min(CODE_LEN / 2));
    format!("{a}-{b}")
}

/// The lookup id the hub keeps the blob under: from the code's first [`LOOKUP_CHARS`] only.
pub(crate) fn lookup_id(code: &str) -> String {
    let head: String = code.chars().take(LOOKUP_CHARS).collect();
    let h = Sha256::new()
        .chain_update(DOMAIN.as_bytes())
        .chain_update(b"lookup:")
        .chain_update(head.as_bytes())
        .finalize();
    let mut s = b64(&h);
    s.truncate(16);
    s
}

fn blob_key(code: &str, lid: &str, iters: u32) -> [u8; 32] {
    let mut out = [0u8; 32];
    let salt = format!("{DOMAIN}{lid}");
    pbkdf2::pbkdf2::<hmac::Hmac<Sha256>>(code.as_bytes(), salt.as_bytes(), iters, &mut out)
        .expect("HMAC takes any key length");
    out
}

/// The blob for `code`: `plain` (JSON) padded with spaces to [`PLAIN_LEN`], sealed under the
/// code's key with `nonce`, the lookup id as associated data. None: `plain` is too long.
pub(crate) fn seal(code: &str, plain: &str, nonce: [u8; 12], iters: u32) -> Option<String> {
    use aes_gcm::aead::{Aead, Payload};
    if plain.len() > PLAIN_LEN {
        return None;
    }
    let lid = lookup_id(code);
    let key = blob_key(code, &lid, iters);
    let mut text = plain.as_bytes().to_vec();
    text.resize(PLAIN_LEN, b' ');
    let aad = format!("{DOMAIN}{lid}");
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(&key).ok()?;
    let sealed = cipher
        .encrypt(
            &aes_gcm::Nonce::from(nonce),
            Payload {
                msg: &text,
                aad: aad.as_bytes(),
            },
        )
        .ok()?;
    let mut out = nonce.to_vec();
    out.extend_from_slice(&sealed);
    Some(b64(&out))
}

/// What a blob holds, opened with `code` (None: not this code's).
#[cfg(test)]
pub(crate) fn open(code: &str, blob: &str, iters: u32) -> Option<serde_json::Value> {
    use aes_gcm::aead::{Aead, Payload};
    let bytes = unb64(blob)?;
    if bytes.len() < 12 + 16 {
        return None;
    }
    let (nonce, sealed) = bytes.split_at(12);
    let lid = lookup_id(code);
    let key = blob_key(code, &lid, iters);
    let aad = format!("{DOMAIN}{lid}");
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(&key).ok()?;
    let nonce: [u8; 12] = nonce.try_into().ok()?;
    let text = cipher
        .decrypt(
            &aes_gcm::Nonce::from(nonce),
            Payload {
                msg: sealed,
                aad: aad.as_bytes(),
            },
        )
        .ok()?;
    serde_json::from_slice(String::from_utf8(text).ok()?.trim_end().as_bytes()).ok()
}

/// A remembered device's key: the SHA-256 of its secret (all the engine keeps of it).
pub(crate) fn device_key(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}

/// A proof bound to the certificate `fp` (`role` "device": the page's, "host": the engine's).
pub(crate) fn proof(key: &[u8; 32], role: &str, fp: &str) -> String {
    let mut mac = <hmac::Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("any key length");
    mac.update(format!("{DEV_DOMAIN}{role}:{fp}").as_bytes());
    b64(&mac.finalize().into_bytes())
}

// ── State ────────────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
struct Stored {
    /// The lasting room's secret on the hub (its id is made from it).
    #[serde(default)]
    secret: String,
    #[serde(default)]
    devices: Vec<Device>,
    /// The host's devices may not start Play (the card's switch; on unless turned off).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    no_start: bool,
    /// The picture for other devices: height and frame rate (None: the last one used here).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    picture: Option<(u32, u32)>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct Device {
    pub id: String,
    pub name: String,
    /// base64url SHA-256 of the device's secret ([`device_key`]).
    key: String,
    pub console: String,
    pub added: u64,
    pub last_used: u64,
}

struct Code {
    code: String,
    otk: String,
    console: String,
    made: Instant,
    /// The device that came with it, by a word of that device's own (empty: an older page, which
    /// says none). Until it is seated the code is kept for that device only: a start that failed
    /// may be tried again with it, by nobody else.
    claim: Option<String>,
}

impl Code {
    fn live(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.made) < CODE_TTL
    }
}

#[derive(Clone)]
struct Active {
    console: String,
    gid: u64,
    device: Option<String>,
    name: String,
    since: Instant,
    /// In by a code and not remembered yet: may ask once.
    may_remember: bool,
}

/// A session one of the host's devices started (join_self_start.rs).
#[derive(Clone)]
struct Started {
    console: String,
    session: u64,
    device: String,
    at: u64,
    /// Since when no device is on it (its end is near).
    alone: Option<Instant>,
}

/// A device let in whose console is being woken or whose stream is starting.
#[derive(Clone)]
struct Waiter {
    id: u64,
    console: String,
    device: String,
    stage: &'static str,
}

#[derive(Default)]
struct St {
    stored: Option<Stored>,
    code: Option<Code>,
    room: Option<crate::join_net::hub::Room>,
    active: Option<Active>,
    /// Bumped by End and Forget: a device still waiting for the host's stream is let go.
    gen: u64,
    wrong: HashMap<IpAddr, VecDeque<Instant>>,
    /// The session a device started and nobody took over, the last start (for the host's
    /// notification), who waits now, and the starts lately.
    started: Option<Started>,
    last_started: Option<Started>,
    waiters: Vec<Waiter>,
    next_waiter: u64,
    starts: VecDeque<Instant>,
}

static ST: Mutex<Option<St>> = Mutex::new(None);

fn with_st<R>(f: impl FnOnce(&mut St) -> R) -> R {
    let mut g = ST.lock().unwrap_or_else(|e| e.into_inner());
    let st = g.get_or_insert_with(St::default);
    if st.stored.is_none() {
        st.stored = Some(load());
    }
    f(st)
}

fn path() -> Option<std::path::PathBuf> {
    if cfg!(test) {
        return None;
    }
    ps5upload_core::state_dir::state_dir().map(|d| d.join(FILE))
}

fn load() -> Stored {
    let mut s: Stored = path()
        .and_then(|p| crate::state_io::read_json("play from another device", &p))
        .unwrap_or_default();
    if s.secret.len() != 43 || !b64url_ok(&s.secret) {
        s.secret = crate::join_net::random_b64(32).unwrap_or_default();
        save(&s);
    }
    s.devices
        .retain(|d| d.key.len() == 43 && b64url_ok(&d.key) && !d.id.is_empty());
    s
}

fn save(s: &Stored) {
    let Some(p) = path() else { return };
    let Ok(bytes) = serde_json::to_vec_pretty(s) else {
        return;
    };
    let tmp = p.with_extension("json.tmp");
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let ok = o
        .open(&tmp)
        .and_then(|mut f| std::io::Write::write_all(&mut f, &bytes))
        .and_then(|_| std::fs::rename(&tmp, &p));
    if let Err(e) = ok {
        crate::log_at!(Warn, "together", "self-play: could not keep {FILE}: {e}");
    }
}

/// Test hook: forget everything (devices, code, the active device).
#[cfg(test)]
pub(crate) fn test_reset() {
    *ST.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// Tests: the lasting room on the hub is started only when this says so (the Playwright
/// fixture's engine, which has a hub); other tests have none.
#[cfg(test)]
pub(crate) static TEST_ROOM: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Tests: the live code's one-time key (what the page reads from the blob).
#[cfg(test)]
pub(crate) fn test_otk() -> Option<String> {
    with_st(|st| st.code.as_ref().map(|c| c.otk.clone()))
}

/// Tests: the code made `ago` earlier than it was.
#[cfg(test)]
pub(crate) fn test_age_code(ago: Duration) {
    with_st(|st| {
        if let Some(c) = st.code.as_mut() {
            c.made = c.made.checked_sub(ago).unwrap_or(c.made);
        }
    });
}

/// Tests: Play a device started has no device on it now.
#[cfg(test)]
pub(crate) fn test_ending() -> bool {
    with_st(|st| st.started.as_ref().is_some_and(|s| s.alone.is_some()))
}

/// Tests: no starts counted.
#[cfg(test)]
pub(crate) fn test_clear_starts() {
    with_st(|st| st.starts.clear());
}

/// Tests: no wrong tries remembered.
#[cfg(test)]
pub(crate) fn test_clear_wrong() {
    with_st(|st| st.wrong.clear());
}

/// Tests: the lasting room's id (what a remembered device keeps).
#[cfg(test)]
pub(crate) fn test_room_id() -> Option<String> {
    with_st(|st| room_id(st))
}

/// The room on the hub is wanted: internet invites on, and a live code, a remembered device or
/// a device in.
fn wanted() -> bool {
    let now = Instant::now();
    settings().internet_invites
        && with_st(|st| {
            st.code.as_ref().is_some_and(|c| c.live(now))
                || st.active.is_some()
                || st.stored.as_ref().is_some_and(|s| !s.devices.is_empty())
        })
}

/// Why codes can't be used now, if they can't.
fn why_not(st: &St) -> Option<&'static str> {
    let s = settings();
    if !s.internet_invites {
        return Some("internet_off");
    }
    if !crate::join_net::hub_url_ok(&s.hub_url) || crate::join_net::fingerprint().is_none() {
        return Some("no_hub");
    }
    if crate::join_net::rtc::no_network() {
        return Some("offline");
    }
    // No room yet (or one that closed by itself when nothing needed it): the next code starts
    // one, so nothing stands in its way.
    let room = st.room.as_ref().filter(|r| !r.ended())?;
    match room.scode_state() {
        (Some(false), _) => Some("hub_old"),
        _ if room.offline() => Some("offline"),
        (_, Some(false)) => Some("hub_refused"),
        _ => None,
    }
}

/// Starts (or keeps) the lasting room on the hub when it is wanted. In a Tokio runtime only.
fn ensure_room(st: &mut St) {
    #[cfg(test)]
    if !TEST_ROOM.load(std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    let s = settings();
    if tokio::runtime::Handle::try_current().is_err()
        || !s.internet_invites
        || !crate::join_net::hub_url_ok(&s.hub_url)
    {
        return;
    }
    let ok = st
        .room
        .as_ref()
        .is_some_and(|r| !r.ended() && r.url() == s.hub_url);
    if ok {
        return;
    }
    let secret = st
        .stored
        .as_ref()
        .map(|s| s.secret.clone())
        .unwrap_or_default();
    if secret.is_empty() {
        return;
    }
    st.room = crate::join_net::hub::Room::start_with_secret(
        crate::join_net::Kind::Join,
        Box::new(wanted),
        s.hub_url.clone(),
        &secret,
    );
    // A code made before (the room came back after a hub change) goes up again.
    if let (Some(r), Some(c)) = (&st.room, &st.code) {
        if let Some(v) = blob_for(c, r) {
            r.set_scode(Some(v));
        }
    }
}

/// This engine's lasting room on the hub (the one remembered devices join).
fn room_id(st: &St) -> Option<String> {
    st.stored
        .as_ref()
        .filter(|s| !s.secret.is_empty())
        .map(|s| ps5upload_hub::hub::room_for_secret(&s.secret))
}

/// `room` is this engine's lasting room: a guest from it may only come this way.
pub(crate) fn is_self_room(room: &str) -> bool {
    with_st(|st| room_id(st).is_some_and(|r| r == room))
}

/// The host's name as the device sees it.
fn host_name() -> String {
    crate::join_room::host_player_now(&settings().room)
}

fn hub_host() -> String {
    crate::join_net::hub_host(&settings().hub_url).unwrap_or_default()
}

/// The lookup id and blob for `c` on room `r` (None: no certificate, or too long a name).
fn blob_for(c: &Code, r: &crate::join_net::hub::Room) -> Option<(String, String)> {
    let fp = crate::join_net::fingerprint()?;
    let name: String = host_name().chars().take(32).collect();
    let plain = serde_json::json!({
        "v": 1, "r": r.id(), "f": fp, "k": c.otk, "n": name, "h": hub_host(),
    })
    .to_string();
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).ok()?;
    Some((lookup_id(&c.code), seal(&c.code, &plain, nonce, KDF_ITERS)?))
}

/// Keeps things tidy every few seconds: an expired code leaves the hub; the room comes up when
/// a remembered device may knock.
pub(crate) fn spawn_keeper() {
    let Ok(h) = tokio::runtime::Handle::try_current() else {
        return;
    };
    h.spawn(async {
        let mut t = tokio::time::interval(Duration::from_secs(5));
        loop {
            t.tick().await;
            tick(Instant::now());
        }
    });
}

fn tick(now: Instant) {
    with_st(|st| {
        if st.code.as_ref().is_some_and(|c| !c.live(now)) {
            st.code = None;
            if let Some(r) = &st.room {
                r.set_scode(None);
            }
        }
        // The device let go (dropped past its window, the room closed): it is not playing now.
        if let Some(a) = st.active.clone() {
            let still = with_party(&host_key(&a.console), |p| {
                p.guests.iter().any(|g| g.id == a.gid && g.active())
            })
            .unwrap_or(false);
            if !still {
                st.active = None;
            }
        }
        if st.stored.as_ref().is_some_and(|s| !s.devices.is_empty()) {
            ensure_room(st);
        }
    });
}

// ── The host's API ───────────────────────────────────────────────────────────────────────────

fn view(addr: Option<&str>) -> serde_json::Value {
    let now = Instant::now();
    tick(now);
    let paired = crate::consoles_api::rp_paired_list();
    let names: HashMap<String, String> = paired
        .iter()
        .filter(|(_, n)| !n.is_empty())
        .map(|(h, n)| (host_key(h), n.clone()))
        .collect();
    // Whether a device could start Play on this console (the engine holds its pairing). None:
    // no console was asked about.
    let can_start = addr
        .filter(|a| !a.trim().is_empty())
        .map(|a| paired.iter().any(|(h, _)| host_key(h) == host_key(a)));
    let started = |s: &Started| {
        serde_json::json!({
            "device": s.device, "console": s.console, "at_unix": s.at,
            "console_name": names.get(&host_key(&s.console)),
        })
    };
    let base = crate::join_net::page_base(&settings().page_base)
        .unwrap_or_else(|| "https://ps5upload.phantomptr.com/".into());
    let page_url = format!("{base}me/");
    let page = format!(
        "{}me",
        base.split_once("://").map_or(base.as_str(), |(_, r)| r)
    );
    with_st(|st| {
        let why = why_not(st);
        // One a device is getting in with is that device's only: nobody else could use it.
        let code = st.code.as_ref().filter(|c| c.live(now) && c.claim.is_none()).map(|c| {
            serde_json::json!({
                "code": c.code,
                "display": display(&c.code),
                "expires_in_s": CODE_TTL.saturating_sub(now.saturating_duration_since(c.made)).as_secs(),
                "console": c.console,
                "console_name": names.get(&host_key(&c.console)),
            })
        });
        let active = st.active.as_ref().map(|a| {
            let connected = with_party(&host_key(&a.console), |p| {
                p.guests.iter().any(|g| g.id == a.gid && g.conn.is_some())
            })
            .unwrap_or(false);
            serde_json::json!({
                "name": a.name,
                "device": a.device,
                "since_s": now.saturating_duration_since(a.since).as_secs(),
                "connected": connected,
                "console": a.console,
            })
        });
        // All of them, whatever console they first played: each can be forgotten from here.
        let devices: Vec<_> = st
            .stored
            .as_ref()
            .map(|s| {
                s.devices
                    .iter()
                    .map(|d| {
                        serde_json::json!({
                            "id": d.id, "name": d.name, "added_unix": d.added,
                            "last_used_unix": d.last_used, "console": d.console,
                            "console_name": names.get(&host_key(&d.console)),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        serde_json::json!({
            "page": page,
            "page_url": page_url,
            // The same for a car's screen.
            "car_page": format!("{}car", page.strip_suffix("me").unwrap_or(&page)),
            "ready": why.is_none(),
            "why": why,
            "code": code,
            "active": active,
            "devices": devices,
            "host": host_name(),
            "start": !st.stored.as_ref().is_some_and(|s| s.no_start),
            "can_start": can_start,
            "starting": st.waiters.last().map(|w| serde_json::json!({
                "device": w.device, "console": w.console, "stage": w.stage,
            })),
            "started": st.last_started.as_ref().map(started),
            // Play a device started, with no device on it now: it ends in this long.
            "ending": st.started.as_ref().and_then(|s| s.alone.map(|t| {
                let mut v = started(s);
                v["in_s"] = start::LEAVE_AFTER
                    .saturating_sub(now.saturating_duration_since(t))
                    .as_secs()
                    .into();
                v
            })),
            "picture": picture_view(st, addr),
        })
    })
}

#[derive(serde::Deserialize, Default)]
pub struct ViewQuery {
    /// The console the card is for: `can_start` is about it.
    #[serde(default, alias = "console", alias = "host")]
    pub(crate) addr: Option<String>,
}

/// The pictures a person may choose for other devices: height and frame rate.
const PICTURES: [(u32, u32); 6] = [
    (1080, 60),
    (1080, 30),
    (720, 60),
    (720, 30),
    (540, 60),
    (540, 30),
];

/// The picture other devices get: the one chosen for them, else the last one used here, else the
/// default.
fn picture_view(st: &St, addr: Option<&str>) -> serde_json::Value {
    let own = st.stored.as_ref().and_then(|s| s.picture);
    let host = addr
        .filter(|a| !a.trim().is_empty())
        .map(str::to_string)
        .or_else(|| st.code.as_ref().map(|c| c.console.clone()))
        .unwrap_or_default();
    let last = crate::rp_stream_api::last_quality(&host);
    let (h, f) = own.unwrap_or((last.1.unwrap_or(1080).min(1080), last.2.unwrap_or(60)));
    serde_json::json!({"height": h, "fps": f, "own": own.is_some()})
}

#[derive(serde::Deserialize)]
pub struct PictureBody {
    pub(crate) height: u32,
    pub(crate) fps: u32,
}

#[derive(serde::Deserialize, Default)]
pub struct SelfSettingsBody {
    /// The host's devices may start Play and wake the PS5.
    #[serde(default)]
    pub(crate) start: Option<bool>,
    /// The picture for other devices: 1080, 720 or 540 lines at 60 or 30 pictures a second.
    #[serde(default)]
    pub(crate) picture: Option<PictureBody>,
    /// The console the card is for.
    #[serde(default, alias = "console", alias = "host")]
    pub(crate) addr: Option<String>,
}

#[derive(serde::Deserialize)]
pub struct RenameBody {
    pub(crate) id: String,
    pub(crate) name: String,
}

#[derive(serde::Deserialize, Default)]
pub struct FindQuery {
    /// A code's lookup id (16 base64url characters, from its first 3 characters only).
    #[serde(default)]
    pub(crate) l: Option<String>,
}

/// The device playing now, for the app's background watcher (`GET /api/activity`): the computer
/// stays awake and, on a phone, the app keeps running while the person plays from elsewhere.
pub(crate) fn activity() -> Vec<crate::activity::Active> {
    with_st(|st| {
        st.active
            .iter()
            .map(|a| crate::activity::Active {
                id: "self-play".into(),
                kind: "play".into(),
                label: a.name.clone(),
                bytes_done: 0,
                bytes_total: 0,
                started_at_ms: unix_now().saturating_sub(a.since.elapsed().as_secs()) * 1000,
            })
            .collect()
    })
}

#[derive(serde::Deserialize)]
pub struct AddrBody {
    #[serde(alias = "console", alias = "host")]
    pub(crate) addr: String,
}

#[derive(serde::Deserialize, Default)]
pub struct EndBody {
    #[serde(default, alias = "console", alias = "host")]
    pub(crate) addr: Option<String>,
}

#[derive(serde::Deserialize)]
pub struct ForgetBody {
    pub(crate) id: String,
}

/// `GET /api/join/self`: "Play from another device" as the host's card shows it: the
/// address to open (`page`, `page_url`), whether codes work now (`ready`, `why`: `internet_off`,
/// `no_hub`, `hub_old`, `offline`, `hub_refused`), the code (`code`: `{code, display,
/// expires_in_s, console}` or null), the device playing now (`active`), the remembered devices
/// (`devices`: `{id, name, added_unix, last_used_unix, console}`) and the host's name. Also
/// whether the host's devices may start Play (`start`), whether one could on `addr`
/// (`can_start`: false, the PS5 isn't paired for Remote Play here), a device whose start is
/// under way (`starting`) and the last session one started (`started`).
pub async fn get_view(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<ViewQuery>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    Json(view(q.addr.as_deref())).into_response()
}

/// `POST /api/join/self/settings {start?, picture?: {height, fps}, addr?}`: whether the host's
/// devices may start Play and wake the PS5 (on unless turned off; off, a device let in waits for
/// the host to start Play), and the picture a session they start has (1080, 720 or 540 at 60 or
/// 30; until one is chosen, the last one used here). What is left out stays. Answers the view; 400
/// `bad` for another picture.
pub async fn set_settings(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<SelfSettingsBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let picture = b.picture.map(|p| (p.height, p.fps));
    if picture.is_some_and(|p| !PICTURES.contains(&p)) {
        return bad(StatusCode::BAD_REQUEST, "bad");
    }
    if let Some(on) = b.start {
        set_allow_start(on);
    }
    if let Some(p) = picture {
        with_st(|st| {
            if let Some(s) = st.stored.as_mut() {
                s.picture = Some(p);
                save(s);
            }
        });
    }
    Json(view(b.addr.as_deref())).into_response()
}

pub(crate) fn set_allow_start(on: bool) {
    with_st(|st| {
        if let Some(s) = st.stored.as_mut() {
            s.no_start = !on;
            save(s);
        }
    });
}

/// `POST /api/join/self/rename {id, name}`: the name a remembered device is listed under. Answers
/// the view; 404 `no_device`, 400 `bad` (no name).
pub async fn rename(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<RenameBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let name = super::clean_name(Some(&b.name));
    if name.is_empty() {
        return bad(StatusCode::BAD_REQUEST, "bad");
    }
    let found = with_st(|st| {
        if let Some(a) = st
            .active
            .as_mut()
            .filter(|a| a.device.as_deref() == Some(&b.id))
        {
            a.name = name.clone();
        }
        let Some(s) = st.stored.as_mut() else {
            return false;
        };
        let Some(d) = s.devices.iter_mut().find(|d| d.id == b.id) else {
            return false;
        };
        d.name = name.clone();
        save(s);
        true
    });
    if !found {
        return bad(StatusCode::NOT_FOUND, "no_device");
    }
    Json(view(None)).into_response()
}

/// `GET /api/join/self/find?l=<lookup id>`: the hub's `/self/find` (the sealed blobs under a
/// code's lookup id), its answers passed on as they are, for "Play from here" in an app whose page
/// the hub does not take. Only the lookup id comes here, never the code. 400 `bad` for anything
/// that is not one. Never cached.
pub async fn find(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<FindQuery>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    super::room_api::self_find(q.l.as_deref()).await
}

/// `POST /api/join/self/code {addr}`: a new code for `addr` (the old one stops working), good
/// for 10 minutes and once. Answers the view; 409 `internet_off` (Settings › Play Together ›
/// Invites work is Home network only) or `no_hub` (no usable hub or certificate), 500
/// `no_random`. 409 `not_paired` when no device could play with it: the PS5 isn't paired for Remote
/// Play here and nothing streams from it.
pub async fn make_code(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<AddrBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    // Whether this computer has a network at all is part of the answer (`why`: "offline"): the code
    // works once it has one.
    let _ = crate::join_net::rtc::net().await;
    match new_code_for(&b.addr) {
        Ok(()) => Json(view(Some(&b.addr))).into_response(),
        Err(e @ ("internet_off" | "no_hub" | "not_paired")) => bad(StatusCode::CONFLICT, e),
        Err(e) => bad(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub(crate) fn new_code_for(addr: &str) -> Result<(), &'static str> {
    let s = settings();
    if !s.internet_invites {
        return Err("internet_off");
    }
    if !crate::join_net::hub_url_ok(&s.hub_url) || crate::join_net::fingerprint().is_none() {
        return Err("no_hub");
    }
    let paired = crate::consoles_api::rp_paired_list()
        .iter()
        .any(|(h, _)| host_key(h) == host_key(addr));
    if !paired && session_of(addr).is_none() {
        return Err("not_paired");
    }
    let code = new_code().ok_or("no_random")?;
    let otk = crate::join_net::random_b64(16).ok_or("no_random")?;
    with_st(|st| {
        ensure_room(st);
        let c = Code {
            code,
            otk,
            console: addr.to_string(),
            made: Instant::now(),
            claim: None,
        };
        if let Some(r) = &st.room {
            let v = blob_for(&c, r).ok_or("no_hub")?;
            r.set_scode(Some(v));
        }
        st.code = Some(c);
        Ok::<(), &'static str>(())
    })?;
    crate::log_at!(
        Info,
        "together",
        "self-play: the host made a code for another device of theirs ({addr})"
    );
    Ok(())
}

/// `POST /api/join/self/end {addr?}`: the code stops working and the device playing now (on
/// `addr`, or any) is let go, told `{"bye": "ended"}`. Nothing else changes: the host's stream,
/// a Play Room and its guests stay. Answers the view.
pub async fn end(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<EndBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    end_for(b.addr.as_deref());
    Json(view(None)).into_response()
}

/// Ends the code and the device playing now (on `addr`, or any).
pub(crate) fn end_for(addr: Option<&str>) {
    let a = with_st(|st| {
        st.gen += 1;
        if st
            .code
            .as_ref()
            .is_some_and(|c| addr.is_none_or(|a| host_key(a) == host_key(&c.console)))
        {
            st.code = None;
            if let Some(r) = &st.room {
                r.set_scode(None);
            }
        }
        st.active
            .take_if(|a| addr.is_none_or(|x| host_key(x) == host_key(&a.console)))
    });
    if let Some(a) = a {
        let_go(&a, "ended");
    }
}

/// Lets the device `a` go from its room (`why`: "ended" by the host, "taken" by another device of
/// theirs): only it.
fn let_go(a: &Active, why: &'static str) {
    let now = Instant::now();
    let fx = with_party(&host_key(&a.console), |p| p.leave(a.gid, why, now));
    if let Some(fx) = fx {
        apply(&a.console, fx);
    }
    crate::log_at!(
        Info,
        "together",
        "self-play: the host's other device is let go on {}",
        a.console
    );
}

/// `POST /api/join/self/forget {id}`: forgets a remembered device (it needs a code again), and
/// lets it go if it plays now. Answers the view; 404 `no_device`.
pub async fn forget(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<ForgetBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    if !forget_device(&b.id) {
        return bad(StatusCode::NOT_FOUND, "no_device");
    }
    Json(view(None)).into_response()
}

pub(crate) fn forget_device(id: &str) -> bool {
    let (found, a) = with_st(|st| {
        let Some(s) = st.stored.as_mut() else {
            return (false, None);
        };
        let before = s.devices.len();
        s.devices.retain(|d| d.id != id);
        let found = s.devices.len() != before;
        if found {
            save(s);
            st.gen += 1;
        }
        let a = st
            .active
            .take_if(|a| found && a.device.as_deref() == Some(id));
        (found, a)
    });
    if let Some(a) = a {
        let_go(&a, "ended");
    }
    found
}

// ── The device ───────────────────────────────────────────────────────────────────────────────

/// How a device asks (the hello's `self`).
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Ask {
    /// The one-time key from a blob opened with a code, and a word of the device's own (`c`):
    /// the same one may come back with the key while it isn't in yet.
    Code(String, Option<String>),
    /// A remembered device: its id, its proof for this engine's certificate, and the PS5 it wants
    /// to play (`c`, one of the ids the engine gave it).
    Device(String, String, Option<String>),
}

pub(crate) fn parse_ask(v: &serde_json::Value) -> Option<Ask> {
    let s = |k: &str| {
        v.get(k)
            .and_then(|x| x.as_str())
            .filter(|x| !x.is_empty() && x.len() <= 64 && b64url_ok(x))
            .map(str::to_string)
    };
    if let Some(k) = s("k") {
        return Some(Ask::Code(k, s("c")));
    }
    Some(Ask::Device(s("d")?, s("p")?, s("c")))
}

fn wrong_wait(st: &mut St, ip: IpAddr, now: Instant) -> Option<u64> {
    let q = st.wrong.entry(super::limit_key(ip)).or_default();
    while q
        .front()
        .is_some_and(|t| now.saturating_duration_since(*t) >= WRONG_WINDOW)
    {
        q.pop_front();
    }
    (q.len() >= WRONG_MAX).then(|| {
        q.front().map_or(60, |t| {
            WRONG_WINDOW
                .saturating_sub(now.saturating_duration_since(*t))
                .as_secs()
                .max(1)
        })
    })
}

fn wrong(st: &mut St, ip: IpAddr, now: Instant) {
    let q = st.wrong.entry(super::limit_key(ip)).or_default();
    q.push_back(now);
    if st.wrong.len() > 4096 {
        st.wrong.clear();
    }
}

/// Who the device is once its ask is checked: its console, its remembered id, and whether it
/// may still ask to be remembered.
struct Checked {
    console: String,
    device: Option<String>,
    key: Option<[u8; 32]>,
    gen: u64,
    /// The code it came with: used up once the device is seated.
    otk: Option<String>,
    /// The device chose this PS5 itself.
    chosen: bool,
    /// Its page asks before it takes over from another device (the hello's `v` is 2 or more).
    asks: bool,
}

/// A PS5's id as a remembered device knows it: says nothing of its address.
fn console_id(secret: &str, host: &str) -> String {
    let mut s = b64(&Sha256::digest(
        format!("{DEV_DOMAIN}console:{secret}:{}", host_key(host)).as_bytes(),
    ));
    s.truncate(16);
    s
}

/// The PS5s paired here as a remembered device is told of them: an id, a name, and whether it is
/// the one it plays now.
fn consoles_for(secret: &str, now: &str) -> Vec<serde_json::Value> {
    crate::consoles_api::rp_paired_list()
        .iter()
        .map(|(h, n)| {
            serde_json::json!({
                "id": console_id(secret, h),
                "name": if n.is_empty() { "PS5" } else { n.as_str() },
                "now": host_key(h) == host_key(now),
            })
        })
        .collect()
}

/// A console's name in the app ("PS5" when it has none).
fn console_name(host: &str) -> String {
    crate::consoles_api::rp_paired_list()
        .into_iter()
        .find(|(h, _)| host_key(h) == host_key(host))
        .map(|(_, n)| n)
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "PS5".into())
}

/// Checks a device's ask: a live code's one-time key (used up at once), or a remembered
/// device's proof for this engine's certificate. Err: the refusal to send.
fn check(ask: &Ask, ip: IpAddr, now: Instant) -> Result<Checked, serde_json::Value> {
    with_st(|st| {
        if let Some(w) = wrong_wait(st, ip, now) {
            return Err(serde_json::json!({"stage": "refused", "why": "busy", "wait_s": w}));
        }
        if !settings().internet_invites {
            return Err(serde_json::json!({"stage": "refused", "why": "internet_off"}));
        }
        match ask {
            Ask::Code(k, word) => {
                let ok = st.code.as_ref().is_some_and(|c| {
                    c.live(now)
                        && crate::pad_link::same_key(&c.otk, k)
                        && c.claim
                            .as_ref()
                            .is_none_or(|have| !have.is_empty() && Some(have) == word.as_ref())
                });
                if !ok {
                    wrong(st, ip, now);
                    return Err(serde_json::json!({"stage": "refused", "why": "code"}));
                }
                // One device's: gone from the hub now, and from here once the device is in.
                let c = st.code.as_mut().expect("checked");
                c.claim = Some(word.clone().unwrap_or_default());
                let (console, otk) = (c.console.clone(), c.otk.clone());
                if let Some(r) = &st.room {
                    r.set_scode(None);
                }
                Ok(Checked {
                    console,
                    device: None,
                    key: None,
                    gen: st.gen,
                    otk: Some(otk),
                    chosen: true,
                    asks: false,
                })
            }
            Ask::Device(id, p, want) => {
                let fp = crate::join_net::fingerprint().unwrap_or_default();
                let gen = st.gen;
                let s = st.stored.as_mut().expect("loaded");
                let room_secret = s.secret.clone();
                let found = s.devices.iter_mut().find(|d| &d.id == id).and_then(|d| {
                    let key: [u8; 32] = unb64(&d.key)?.try_into().ok()?;
                    crate::pad_link::same_key(&proof(&key, "device", &fp), p).then_some((d, key))
                });
                let Some((d, key)) = found else {
                    wrong(st, ip, now);
                    return Err(serde_json::json!({"stage": "refused", "why": "device"}));
                };
                d.last_used = unix_now();
                let pick = want.as_ref().and_then(|w| {
                    crate::consoles_api::rp_paired_list()
                        .into_iter()
                        .map(|(h, _)| h)
                        .find(|h| console_id(&room_secret, h) == *w)
                });
                let chosen = pick.is_some();
                let console = pick.unwrap_or_else(|| d.console.clone());
                let id = d.id.clone();
                save(s);
                Ok(Checked {
                    console,
                    device: Some(id),
                    key: Some(key),
                    gen,
                    otk: None,
                    chosen,
                    asks: false,
                })
            }
        }
    })
}

/// A waiting device's place in [`St::waiters`], given back when it ends.
struct Waiting(u64);

impl Waiting {
    fn take(console: &str, device: &str) -> Waiting {
        with_st(|st| {
            st.next_waiter += 1;
            let id = st.next_waiter;
            st.waiters.push(Waiter {
                id,
                console: console.to_string(),
                device: device.to_string(),
                stage: "starting",
            });
            Waiting(id)
        })
    }

    fn stage(&self, stage: &'static str) {
        with_st(|st| {
            if let Some(w) = st.waiters.iter_mut().find(|w| w.id == self.0) {
                w.stage = stage;
            }
        });
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        with_st(|st| st.waiters.retain(|w| w.id != self.0));
    }
}

/// The device's own words while its start is under way.
#[derive(Debug, PartialEq, Eq)]
enum Word {
    Again,
    /// Play here instead of on the device that plays now.
    Take,
    /// The PS5 user's passcode (None: not now). Never logged.
    Passcode(Option<String>),
    Gone,
}

async fn word<S: GuestSocket>(socket: &mut S) -> Word {
    loop {
        let t = match socket.recv().await {
            Some(Ok(axum::extract::ws::Message::Text(t))) => t,
            Some(Ok(axum::extract::ws::Message::Close(_))) | None | Some(Err(_)) => {
                return Word::Gone
            }
            _ => continue,
        };
        if t.len() > 256 {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(t.as_str()) else {
            continue;
        };
        if v.get("self_again").is_some() {
            return Word::Again;
        }
        if v.get("self_take").is_some() {
            return Word::Take;
        }
        if v.get("leave").is_some() {
            return Word::Gone;
        }
        if let Some(p) = v.get("self_passcode") {
            return Word::Passcode(p.as_str().map(str::to_string));
        }
    }
}

/// How a device's wait for the stream ended.
enum Wait {
    /// The stream runs: seat it.
    Play,
    /// The host ended or forgot it.
    Ended,
    Gone,
}

/// Until the console's stream runs: a session that runs is joined, one for another console is
/// left alone, else the engine starts one (join_self_start.rs) unless the host turned that off,
/// and the device is told each step. Nothing here ends but by the device, the host or a picture.
async fn wait_for_play<S: GuestSocket>(
    socket: &mut S,
    c: &mut Checked,
    host: &str,
    device: &str,
) -> Wait {
    use start::Progress;
    // The session this device follows (it started it, or another of the host's devices did).
    let mut following: Option<(u64, Instant)> = None;
    let mut failed = false;
    // Whom this device was told plays now, until it takes over.
    let mut take = false;
    let mut place: Option<Waiting> = None;
    let mut said_waiting = false;
    let mut said: Option<serde_json::Value> = None;
    loop {
        if with_st(|st| st.gen) != c.gen {
            return Wait::Ended;
        }
        let mut tell: Option<serde_json::Value> = None;
        let console = c.console.clone();
        let fail = |why: &str, wait_s: Option<u64>, name: Option<String>| {
            let mut v = serde_json::json!({"stage": "failed", "why": why});
            if let Some(s) = wait_s {
                v["wait_s"] = s.into();
            }
            if let Some(n) = name {
                v["other"] = n.into();
            }
            v
        };
        let running = session_of(&console);
        let ours = with_st(|st| {
            st.started
                .as_ref()
                .filter(|s| host_key(&s.console) == host_key(&console))
                .map(|s| s.session)
        });
        // One device at a time: another one playing now is said first. (A page before 13.1.36 can't
        // ask: it takes over, as it did.)
        let busy = (c.asks && !take)
            .then(|| with_st(|st| st.active.clone()))
            .flatten()
            .filter(|a| c.device.is_none() || a.device != c.device)
            .filter(|a| {
                with_party(&host_key(&a.console), |p| {
                    p.guests.iter().any(|g| g.id == a.gid && g.conn.is_some())
                })
                .unwrap_or(false)
            });
        if let Some(a) = busy {
            tell = Some(fail("device_playing", None, Some(a.name)));
        } else if let Some(s) = running {
            // One the host started: joined as it is.
            if ours != Some(s) {
                return Wait::Play;
            }
            let since = match following {
                Some((f, t)) if f == s => t,
                _ => {
                    following = Some((s, Instant::now()));
                    Instant::now()
                }
            };
            failed = false;
            match start::progress(&console, s) {
                Progress::Playing => return Wait::Play,
                Progress::Waking => tell = Some(serde_json::json!({"stage": "waking"})),
                Progress::Starting => tell = Some(serde_json::json!({"stage": "starting"})),
                Progress::Passcode(retry) => {
                    tell = Some(serde_json::json!({"stage": "passcode", "retry": retry}))
                }
                Progress::Ended(_) => {}
            }
            if since.elapsed() > start::START_WAIT
                && !matches!(tell.as_ref().map(|t| &t["stage"]), Some(x) if x == "passcode")
            {
                start::release(&console, s);
                following = None;
                failed = true;
                tell = Some(fail("timeout", None, None));
            }
        } else if let Some((s, _)) = following.take() {
            // It ended before the picture.
            let code = match start::progress(&console, s) {
                Progress::Ended(code) => code,
                _ => "ended".into(),
            };
            crate::log_at!(
                Info,
                "together",
                "self-play: Play for a device of the host's on {console} ended before the picture ({code})"
            );
            failed = true;
            tell = Some(fail(start::why_word(&code), None, None));
        } else if let Some(other) = crate::rp_stream_api::live_host()
            .filter(|h| host_key(h) != host_key(&console) && session_of(h).is_some())
        {
            // A remembered device that didn't choose plays what the host plays now (their other
            // PS5, or the same one at a new address). One that chose is told.
            if !c.chosen {
                c.console = other;
                return Wait::Play;
            }
            if !failed {
                failed = true;
                tell = Some(fail("other_console", None, Some(console_name(&other))));
            }
        } else if !failed && with_st(|st| !st.stored.as_ref().is_some_and(|s| s.no_start)) {
            match with_st(|st| start::allow(&mut st.starts, Instant::now())) {
                Err(wait) => {
                    failed = true;
                    tell = Some(fail("slow", Some(wait), None));
                }
                Ok(()) => {
                    place.get_or_insert_with(|| Waiting::take(&console, device));
                    let picture = with_st(|st| st.stored.as_ref().and_then(|s| s.picture));
                    match start::start(&console, picture).await {
                        Ok((session, started)) => {
                            following = Some((session, Instant::now()));
                            if started {
                                note_started(&console, session, device);
                            }
                            tell = Some(serde_json::json!({"stage": "starting"}));
                        }
                        Err(code) => {
                            crate::log_at!(
                                Info,
                                "together",
                                "self-play: Play could not be started for a device of the host's on {console} ({code})"
                            );
                            failed = true;
                            tell = Some(fail(start::why_word(&code), None, None));
                        }
                    }
                }
            }
        }
        if !said_waiting {
            said_waiting = true;
            // (A page before 13.1.36 reads only this one.)
            let w = serde_json::json!({
                "stage": "waiting", "why": "host_stopped", "owner": true, "host": host,
            });
            if socket.send(say(w)).await.is_err() {
                return Wait::Gone;
            }
        }
        if let Some(mut v) = tell {
            v["console"] = console_name(&c.console).into();
            if said.as_ref() != Some(&v) {
                if let Some(p) = &place {
                    p.stage(match v["stage"].as_str() {
                        Some("waking") => "waking",
                        Some("passcode") => "passcode",
                        Some("failed") => "failed",
                        _ => "starting",
                    });
                }
                if socket
                    .send(say(serde_json::json!({ "self_start": v })))
                    .await
                    .is_err()
                {
                    return Wait::Gone;
                }
                said = Some(v);
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(WATCH_EVERY) => {}
            w = word(socket) => match w {
                Word::Gone => return Wait::Gone,
                Word::Again => {
                    if failed {
                        failed = false;
                        said = None;
                    }
                }
                Word::Take => take = true,
                Word::Passcode(d) => {
                    if let Some((s, _)) = following {
                        if start::passcode(&c.console, s, d) {
                            // Told again only when the PS5 asks again.
                            tokio::time::sleep(WATCH_EVERY).await;
                        }
                    }
                }
            }
        }
    }
}

/// The session a device started, remembered (for the host's app) and watched until it ends.
fn note_started(console: &str, session: u64, device: &str) {
    let s = Started {
        console: console.to_string(),
        session,
        device: device.to_string(),
        at: unix_now(),
        alone: None,
    };
    with_st(|st| {
        st.started = Some(s.clone());
        st.last_started = Some(s.clone());
    });
    crate::log_at!(Info, "together", "Play started from {device} on {console}");
    tokio::spawn(watch_started(s));
}

/// A session a device started: kept while the device plays (or waits for the picture), ended
/// [`start::LEAVE_AFTER`] after it left or its connection was lost (back sooner, it goes on). Once the host opens a page on it or a Play Room,
/// it is the host's like any other and nothing here ends it.
async fn watch_started(s: Started) {
    let key = host_key(&s.console);
    // (The device that started it is still waiting for the picture.)
    let mut alone = Instant::now();
    let mut said = None;
    let forget = || {
        with_st(|st| {
            st.started.take_if(|x| x.session == s.session);
        })
    };
    loop {
        tokio::time::sleep(WATCH_EVERY).await;
        if session_of(&s.console) != Some(s.session) {
            return forget();
        }
        let (device_in, room) = with_party(&key, |p| (p.self_device_connected(), !p.is_private()))
            .unwrap_or((false, false));
        if room || start::page_attached(&s.console) {
            crate::log_at!(
                Info,
                "together",
                "self-play: the host has Play on {} now: it stays when their device leaves",
                s.console
            );
            return forget();
        }
        let waiting = with_st(|st| st.waiters.iter().any(|w| host_key(&w.console) == key));
        if device_in || waiting {
            alone = Instant::now();
        }
        let since = (!device_in && !waiting).then_some(alone);
        if since != said {
            said = since;
            with_st(|st| {
                if let Some(x) = st.started.as_mut().filter(|x| x.session == s.session) {
                    x.alone = since;
                }
            });
        }
        if alone.elapsed() >= start::LEAVE_AFTER {
            crate::log_at!(
                Info,
                "together",
                "self-play: Play on {} ends: the device that started it left",
                s.console
            );
            start::release(&s.console, s.session);
            return forget();
        }
        start::keep(&s.console, s.session);
    }
}

/// A device's hello with `self`: checked ([`check`]), told who it reached, then seated as the
/// host's own device once the stream runs ([`wait_for_play`] starts it when nobody has). None:
/// the socket closed.
pub(crate) async fn seat<S: GuestSocket>(
    socket: &mut S,
    ip: IpAddr,
    ask: &serde_json::Value,
    name: &str,
    meta: Meta,
) -> Option<Admit> {
    let now = Instant::now();
    let asks = ask
        .get("v")
        .and_then(|v| v.as_u64())
        .is_some_and(|v| v >= 2);
    let Some(ask) = parse_ask(ask) else {
        return Some(Admit::Refused("code"));
    };
    let mut c = match check(&ask, ip, now) {
        Ok(c) => c,
        Err(v) => {
            crate::log_at!(
                Info,
                "together",
                "self-play: a device was refused ({})",
                v["why"].as_str().unwrap_or("?")
            );
            return Some(Admit::RefusedWith(v));
        }
    };
    c.asks = asks;
    let fp = crate::join_net::fingerprint().unwrap_or_default();
    let host = host_name();
    // The name the host gave a remembered device (they may have renamed it), else its own.
    let (secret, kept_name) = with_st(|st| {
        let s = st.stored.as_ref()?;
        let d = s
            .devices
            .iter()
            .find(|d| Some(&d.id) == c.device.as_ref())
            .map(|d| d.name.clone());
        Some((s.secret.clone(), d))
    })
    .unwrap_or_default();
    let name = kept_name
        .as_deref()
        .filter(|n| !n.is_empty())
        .unwrap_or(name);
    let hello = serde_json::json!({"self": {
        "host": host,
        "room": with_st(|st| room_id(st)),
        "hub": hub_host(),
        "device": c.device,
        "proof": c.key.map(|k| proof(&k, "host", &fp)),
        "console": console_name(&c.console),
        "consoles": c.device.as_ref().map(|_| consoles_for(&secret, &c.console)),
    }});
    if socket.send(say(hello)).await.is_err() {
        return None;
    }
    match wait_for_play(socket, &mut c, &host, name).await {
        Wait::Play => {}
        Wait::Ended => return Some(Admit::Refused("ended")),
        Wait::Gone => return None,
    }
    // A remembered device plays this one next time too.
    if let Some(id) = &c.device {
        with_st(|st| {
            if let Some(s) = st.stored.as_mut() {
                if let Some(d) = s
                    .devices
                    .iter_mut()
                    .find(|d| &d.id == id && d.console != c.console)
                {
                    d.console = c.console.clone();
                    save(s);
                }
            }
        });
    }
    let Some(session) = session_of(&c.console) else {
        return Some(Admit::Refused("host_stopped"));
    };
    let key = host_key(&c.console);
    let mut meta = meta;
    meta.via = Some(crate::join_room::Via::Invite);
    meta.group = None;
    meta.me = false;
    meta.self_play = true;
    meta.self_device = c.device.clone();
    let now = Instant::now();
    let r = with_parties(|m| {
        let created = !m.contains_key(&key);
        if created {
            m.insert(
                key.clone(),
                Party::new_private(&c.console, session, host.clone(), settings()),
            );
        }
        let p = m.get_mut(&key)?;
        let (gid, fx) = p.admit_owner(name, meta, now)?;
        Some((gid, fx, created))
    });
    let Some((gid, fx, created)) = r else {
        return Some(Admit::Refused("closed"));
    };
    if created {
        spawn_watch(key.clone());
    }
    apply(&c.console, fx);
    // In: the code is used up.
    if let Some(otk) = &c.otk {
        with_st(|st| {
            st.code.take_if(|x| &x.otk == otk);
        });
    }
    // One device at a time: one before on another console goes.
    let old = with_st(|st| {
        let old = st.active.take();
        st.active = Some(Active {
            console: c.console.clone(),
            gid,
            device: c.device.clone(),
            name: name.to_string(),
            since: now,
            may_remember: c.device.is_none(),
        });
        old
    });
    if let Some(o) = old.filter(|o| host_key(&o.console) != key) {
        let_go(&o, "taken");
    }
    crate::log_at!(
        Info,
        "together",
        "self-play: the host plays from another device of theirs ({}) on {} (guest {gid})",
        if c.device.is_some() {
            "remembered"
        } else {
            "with a code"
        },
        c.console
    );
    Some(Admit::New(c.console, gid))
}

/// `{"self_remember": {"secret", "name"}}` from guest `gid`: remembers the device that came in
/// with a code (once). The answer to send, or None (not that device, or a bad secret).
pub(crate) fn remember(gid: u64, v: &serde_json::Value) -> Option<serde_json::Value> {
    let secret = v.get("secret")?.as_str()?;
    if secret.len() != 43 || !b64url_ok(secret) {
        return None;
    }
    let name = super::clean_name(v.get("name").and_then(|n| n.as_str()));
    let name = if name.is_empty() {
        "Device".to_string()
    } else {
        name
    };
    let id = crate::join_net::random_b64(9)?;
    let (console, secret) = with_st(|st| {
        let a = st
            .active
            .as_mut()
            .filter(|a| a.gid == gid && a.may_remember)?;
        a.may_remember = false;
        a.device = Some(id.clone());
        a.name = name.clone();
        let console = a.console.clone();
        let s = st.stored.as_mut()?;
        if s.devices.len() >= DEVICES_MAX {
            if let Some(i) = s
                .devices
                .iter()
                .enumerate()
                .min_by_key(|(_, d)| d.last_used)
                .map(|(i, _)| i)
            {
                s.devices.remove(i);
            }
        }
        let now = unix_now();
        s.devices.push(Device {
            id: id.clone(),
            name: name.clone(),
            key: b64(&device_key(secret)),
            console: console.clone(),
            added: now,
            last_used: now,
        });
        save(s);
        ensure_room(st);
        let secret = st.stored.as_ref().map(|s| s.secret.clone())?;
        Some((console, secret))
    })?;
    with_party(&host_key(&console), |p| {
        if let Some(g) = p.guest_mut(gid) {
            g.meta.self_device = Some(id.clone());
        }
    });
    crate::log_at!(
        Info,
        "together",
        "self-play: the host's other device is remembered on {console}"
    );
    Some(serde_json::json!({"self_remembered": {
        "device": id, "consoles": consoles_for(&secret, &console),
    }}))
}
