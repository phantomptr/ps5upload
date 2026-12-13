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

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use hmac::{KeyInit, Mac};
use sha2::{Digest, Sha256};

use super::{
    apply, bad, closed, guard, host_key, say, session_of, settings, spawn_watch, with_parties,
    with_party, Admit, GuestSocket, Meta, Party, WATCH_EVERY,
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

#[derive(Default)]
struct St {
    stored: Option<Stored>,
    code: Option<Code>,
    room: Option<crate::join_net::hub::Room>,
    active: Option<Active>,
    /// Bumped by End and Forget: a device still waiting for the host's stream is let go.
    gen: u64,
    wrong: HashMap<IpAddr, VecDeque<Instant>>,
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
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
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

fn view() -> serde_json::Value {
    let now = Instant::now();
    tick(now);
    let base = crate::join_net::page_base(&settings().page_base)
        .unwrap_or_else(|| "https://ps5upload.phantomptr.com/".into());
    let page_url = format!("{base}me/");
    let page = format!(
        "{}me",
        base.split_once("://").map_or(base.as_str(), |(_, r)| r)
    );
    with_st(|st| {
        let why = why_not(st);
        let code = st.code.as_ref().filter(|c| c.live(now)).map(|c| {
            serde_json::json!({
                "code": c.code,
                "display": display(&c.code),
                "expires_in_s": CODE_TTL.saturating_sub(now.saturating_duration_since(c.made)).as_secs(),
                "console": c.console,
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
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        serde_json::json!({
            "page": page,
            "page_url": page_url,
            "ready": why.is_none(),
            "why": why,
            "code": code,
            "active": active,
            "devices": devices,
            "host": host_name(),
        })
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
/// (`devices`: `{id, name, added_unix, last_used_unix, console}`) and the host's name.
pub async fn get_view(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    Json(view()).into_response()
}

/// `POST /api/join/self/code {addr}`: a new code for `addr` (the old one stops working), good
/// for 10 minutes and once. Answers the view; 409 `internet_off` (Settings › Play Together ›
/// Invites work is Home network only) or `no_hub` (no usable hub or certificate), 500
/// `no_random`.
pub async fn make_code(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<AddrBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    match new_code_for(&b.addr) {
        Ok(()) => Json(view()).into_response(),
        Err(e @ ("internet_off" | "no_hub")) => bad(StatusCode::CONFLICT, e),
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
    let code = new_code().ok_or("no_random")?;
    let otk = crate::join_net::random_b64(16).ok_or("no_random")?;
    with_st(|st| {
        ensure_room(st);
        let c = Code {
            code,
            otk,
            console: addr.to_string(),
            made: Instant::now(),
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
    Json(view()).into_response()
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
        let_go(&a);
    }
}

/// Lets the device `a` go from its room ("ended"): only it.
fn let_go(a: &Active) {
    let now = Instant::now();
    let fx = with_party(&host_key(&a.console), |p| p.leave(a.gid, "ended", now));
    if let Some(fx) = fx {
        apply(&a.console, fx);
    }
    crate::log_at!(
        Info,
        "together",
        "self-play: the host let their other device go on {}",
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
    Json(view()).into_response()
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
        let_go(&a);
    }
    found
}

// ── The device ───────────────────────────────────────────────────────────────────────────────

/// How a device asks (the hello's `self`).
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Ask {
    /// The one-time key from a blob opened with a code.
    Code(String),
    /// A remembered device: its id and its proof for this engine's certificate.
    Device(String, String),
}

pub(crate) fn parse_ask(v: &serde_json::Value) -> Option<Ask> {
    let s = |k: &str| {
        v.get(k)
            .and_then(|x| x.as_str())
            .filter(|x| !x.is_empty() && x.len() <= 64 && b64url_ok(x))
            .map(str::to_string)
    };
    if let Some(k) = s("k") {
        return Some(Ask::Code(k));
    }
    Some(Ask::Device(s("d")?, s("p")?))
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
            Ask::Code(k) => {
                let ok = st
                    .code
                    .as_ref()
                    .is_some_and(|c| c.live(now) && crate::pad_link::same_key(&c.otk, k));
                if !ok {
                    wrong(st, ip, now);
                    return Err(serde_json::json!({"stage": "refused", "why": "code"}));
                }
                // Once: the code is gone from here and from the hub.
                let c = st.code.take().expect("checked");
                if let Some(r) = &st.room {
                    r.set_scode(None);
                }
                Ok(Checked {
                    console: c.console,
                    device: None,
                    key: None,
                    gen: st.gen,
                })
            }
            Ask::Device(id, p) => {
                let fp = crate::join_net::fingerprint().unwrap_or_default();
                let gen = st.gen;
                let s = st.stored.as_mut().expect("loaded");
                let found = s.devices.iter_mut().find(|d| &d.id == id).and_then(|d| {
                    let key: [u8; 32] = unb64(&d.key)?.try_into().ok()?;
                    crate::pad_link::same_key(&proof(&key, "device", &fp), p).then_some((d, key))
                });
                let Some((d, key)) = found else {
                    wrong(st, ip, now);
                    return Err(serde_json::json!({"stage": "refused", "why": "device"}));
                };
                d.last_used = unix_now();
                let console = d.console.clone();
                let id = d.id.clone();
                save(s);
                Ok(Checked {
                    console,
                    device: Some(id),
                    key: Some(key),
                    gen,
                })
            }
        }
    })
}

/// A device's hello with `self`: checked ([`check`]), told who it reached, then seated as the
/// host's own device once the host's stream runs (it waits for it, told `{"stage": "waiting",
/// "why": "host_stopped", "owner": true}`; nothing is started for it). None: the socket closed.
pub(crate) async fn seat<S: GuestSocket>(
    socket: &mut S,
    ip: IpAddr,
    ask: &serde_json::Value,
    name: &str,
    meta: Meta,
) -> Option<Admit> {
    let now = Instant::now();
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
    let fp = crate::join_net::fingerprint().unwrap_or_default();
    let host = host_name();
    let hello = serde_json::json!({"self": {
        "host": host,
        "room": with_st(|st| room_id(st)),
        "hub": hub_host(),
        "device": c.device,
        "proof": c.key.map(|k| proof(&k, "host", &fp)),
    }});
    if socket.send(say(hello)).await.is_err() {
        return None;
    }
    // The host's stream must run: wait for it (told once), as long as nothing ends this.
    let mut told = false;
    loop {
        if with_st(|st| st.gen) != c.gen {
            return Some(Admit::Refused("ended"));
        }
        if session_of(&c.console).is_some() {
            break;
        }
        // A remembered device is the host's, not one console's: it plays what they play now
        // (their other PS5, or the same one at a new address).
        if let Some(id) = &c.device {
            if let Some(h) = crate::rp_stream_api::live_host().filter(|h| session_of(h).is_some()) {
                with_st(|st| {
                    if let Some(s) = st.stored.as_mut() {
                        if let Some(d) = s.devices.iter_mut().find(|d| &d.id == id) {
                            d.console = h.clone();
                        }
                        save(s);
                    }
                });
                c.console = h;
                break;
            }
        }
        if !told {
            told = true;
            let w = serde_json::json!({
                "stage": "waiting", "why": "host_stopped", "owner": true, "host": host,
            });
            if socket.send(say(w)).await.is_err() {
                return None;
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(WATCH_EVERY) => {}
            _ = closed(socket) => return None,
        }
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
        let_go(&o);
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
    let console = with_st(|st| {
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
        Some(console)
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
    Some(serde_json::json!({"self_remembered": {"device": id}}))
}
