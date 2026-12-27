// Portions ported from playactor, Copyright (c) Daniel Leong, under the ISC license
// (LICENSES/playactor-ISC.txt); the rest of this file is part of ps5upload (GPL-3.0).
//! Remote Play registration — how a console hands us a wake credential.
//!
//! Ported from the ISC-licensed code named in the header; the algorithm and
//! key tables here come from that implementation.
//!
//! Registration is the only way to obtain the `user-credential` that a DDP
//! WAKEUP needs (see [`crate::ddp`]). It needs two things: the console's
//! PSN account id, and an 8-digit PIN. Every other client makes a person
//! fetch both by hand — a browser sign-in for the account id, and the
//! console's Settings → System → Remote Play → Link Device screen for the
//! PIN. We run code on the console, so [`crate::remoteplay`] reads the
//! account id out of the registry and asks Sony's own API for a PIN, and
//! neither ever reaches the user.
//!
//! The exchange is one HTTP POST on TCP 9295 whose body is
//! 480 bytes of padding followed by an AES-128-CFB encrypted record. The
//! console derives the decryption key from the PIN and from two offsets it
//! reads out of that padding, so the padding is part of the protocol
//! rather than filler. The reply is encrypted the same way and carries the
//! regist key.

use std::io::Write;
use std::net::{Shutdown, TcpStream, ToSocketAddrs, UdpSocket};
use std::time::Duration;

use aes::cipher::KeyIvInit;
use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use crate::rp_regist_keys::{PS5_AERO_KEY, PS5_INIT_KEY};

type Aes128CfbEnc = cfb_mode::Encryptor<aes::Aes128>;
type Aes128CfbDec = cfb_mode::Decryptor<aes::Aes128>;

/// Registration listens here — not on the discovery port.
pub const REGIST_PORT: u16 = 9295;
/// The most of the console's registration reply that is read: a short HTTP answer.
const REGIST_REPLY_MAX: u64 = 1024 * 1024;

/// The PS5 registration path. PS4 uses `/sie/ps4/...` or, before system
/// software 8.0, `/sce/rp/regist`; we only ever talk to a PS5.
const REGIST_PATH: &str = "/sie/ps5/rp/sess/rgst";

/// Remote Play protocol version for PS5. Sent as an `RP-Version` header;
/// a mismatch is rejected with reason `80108b11`.
const RP_VERSION: &str = "1.0";

/// Identifies us as the Windows Remote Play client. The console checks it.
const CLIENT_TYPE: &str = "dabfa2ec873de5839bee8d3f4c0239c4282c07c25c6077a2931afcf0adc0d34f";

/// HMAC key the IV is derived with, PS5 flavour.
const HMAC_KEY_PS5: [u8; 16] = [
    0x46, 0x46, 0x87, 0xb3, 0x49, 0xca, 0x8c, 0xe8, 0x59, 0xc5, 0x27, 0x0f, 0x5d, 0x7a, 0x69, 0xd6,
];

const NONCE_LEN: usize = 16;
const PADDING_BYTES: usize = 480;

/// Everything the console tells us when registration succeeds.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Registration {
    /// Hex, as sent. [`credential_from_regist_key`] turns it into the
    /// number a WAKEUP carries.
    pub regist_key: String,
    /// Streaming session key. We do not stream, but it is stored so a
    /// future session feature does not need to re-pair.
    pub rp_key: String,
    pub mac: String,
    pub nickname: String,
}

/// The `user-credential` a WAKEUP carries, derived from a regist key.
///
/// The conversion is genuinely strange, and both reference implementations
/// do exactly this: read the hex into bytes, read *those bytes* as ASCII,
/// then parse that text as a hexadecimal number.
/// NUL-pad a key the console reported as bare text out to the 16-byte form.
///
/// `PS5-RegistKey` arrives as the ASCII characters only (e.g. 16 hex chars for
/// 8 bytes), but a session key is always 16 bytes; `rp_session` truncates at
/// the first NUL when it needs the text back. Anything already 32 chars (or
/// longer, or not hex) is returned unchanged so this can never corrupt a value
/// that was already in the right shape.
fn pad_session_key_hex(hex: &str) -> String {
    const WANT: usize = 32; // 16 bytes
    let t = hex.trim();
    if t.len() >= WANT || t.is_empty() || !t.chars().all(|c| c.is_ascii_hexdigit()) {
        return t.to_string();
    }
    let mut out = String::with_capacity(WANT);
    out.push_str(t);
    while out.len() < WANT {
        out.push('0');
    }
    out
}

pub fn credential_from_regist_key(regist_key_hex: &str) -> Result<u64> {
    let bytes = parse_hex(regist_key_hex)
        // Never the key itself in the message: errors reach logs and bug reports.
        .ok_or_else(|| anyhow!("regist key is not hex ({} chars)", regist_key_hex.len()))?;
    // The console pads the field with NULs; the meaningful part is the
    // text before the first one.
    let end = bytes.iter().position(|b| *b == 0).unwrap_or(bytes.len());
    let text = std::str::from_utf8(&bytes[..end])
        .with_context(|| "regist key bytes are not text".to_string())?
        .trim();
    if text.is_empty() {
        bail!("regist key decoded to an empty string");
    }
    u64::from_str_radix(text, 16).context("regist key is not a hex number")
}

fn parse_hex(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    // Hex digits only, before slicing in twos: a non-ASCII character put a slice inside it,
    // which panicked (`u8::from_str_radix` also takes a leading `+`).
    if !s.len().is_multiple_of(2) || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

/// The AES key for this exchange, mixed from a fixed table and the PIN.
///
/// `init_key_off` is not ours to choose: the console reads it back out of
/// the padding we send, so both sides land on the same key only if the
/// padding is transmitted unchanged.
pub fn generate_seed(pin: u32, init_key_off: usize) -> [u8; 16] {
    let mut seed = [0u8; 16];
    for (i, out) in seed.iter_mut().enumerate() {
        *out = PS5_INIT_KEY[(i * 0x20 + init_key_off) % PS5_INIT_KEY.len()];
    }
    // The PIN only ever touches the last four bytes.
    seed[0xc] ^= ((pin >> 0x18) & 0xFF) as u8;
    seed[0xd] ^= ((pin >> 0x10) & 0xFF) as u8;
    seed[0xe] ^= ((pin >> 0x08) & 0xFF) as u8;
    seed[0xf] ^= (pin & 0xFF) as u8;
    seed
}

/// Obfuscate the nonce so it can travel inside the padding.
///
/// The console runs the inverse to recover the nonce, which is how it can
/// derive the same IV without us ever sending it in the clear.
fn generate_aeropause(nonce: &[u8; NONCE_LEN], padding: &[u8]) -> [u8; NONCE_LEN] {
    let aero_key_off = (padding[0] >> 3) as usize;
    // -0x2d as a byte. PS4 uses 0x29 here.
    let wurzelbert: u8 = 0xd3;

    let mut aeropause = [0u8; NONCE_LEN];
    for (i, out) in aeropause.iter_mut().enumerate() {
        let k = PS5_AERO_KEY[i * 0x20 + aero_key_off];
        *out = (nonce[i] ^ k)
            .wrapping_add(wurzelbert)
            .wrapping_add(i as u8);
    }
    aeropause
}

/// IV for the record cipher: HMAC-SHA256 over the nonce and a counter,
/// truncated to the block size. Registration always uses counter 0.
pub fn generate_iv(nonce: &[u8; NONCE_LEN], counter: u64) -> [u8; 16] {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(&HMAC_KEY_PS5)
        .expect("HMAC accepts any key length");
    mac.update(nonce);
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let mut iv = [0u8; 16];
    iv.copy_from_slice(&digest[..16]);
    iv
}

/// The 480-byte preface, with the nonce woven into it.
///
/// Filled with `'A'`: the two offsets the console reads (`padding[0]` and
/// `padding[0x18D]`) then have known values, and neither is overwritten by
/// the two aeropause halves that land at 0xc7 and 0x191.
fn build_preface(nonce: &[u8; NONCE_LEN]) -> ([u8; PADDING_BYTES], usize) {
    let mut padding = [b'A'; PADDING_BYTES];
    let init_key_off = (padding[0x18D] & 0x1F) as usize;

    let aeropause = generate_aeropause(nonce, &padding);
    // Deliberately swapped: the second half goes first. The console
    // reassembles them in this order.
    padding[0xc7..0xc7 + 8].copy_from_slice(&aeropause[8..16]);
    padding[0x191..0x191 + 8].copy_from_slice(&aeropause[0..8]);

    (padding, init_key_off)
}

/// A built request, with the key material the reply must be read back with.
pub struct RegistRequest {
    pub body: Vec<u8>,
    /// Kept because the console encrypts its reply with the same pair.
    pub seed: [u8; 16],
    pub iv: [u8; 16],
}

/// Build the request body for a PIN and account id.
///
/// Split out from the network so it can be tested against the reference
/// implementation's vectors.
pub fn build_request_body(
    account_id_b64: &str,
    pin: u32,
    nonce: &[u8; NONCE_LEN],
) -> RegistRequest {
    let (padding, init_key_off) = build_preface(nonce);
    let seed = generate_seed(pin, init_key_off);
    let iv = generate_iv(nonce, 0);

    let record = format!("Client-Type: {CLIENT_TYPE}\r\nNp-AccountId: {account_id_b64}\r\n");
    let mut encrypted = record.into_bytes();
    Aes128CfbEnc::new(&seed.into(), &iv.into()).encrypt(&mut encrypted);

    let mut body = Vec::with_capacity(PADDING_BYTES + encrypted.len());
    body.extend_from_slice(&padding);
    body.extend_from_slice(&encrypted);
    RegistRequest { body, seed, iv }
}

/// Remote Play on the PS5 did not take the pairing at all: no answer to the search, or the
/// pairing port refused the connection (#642). Nearly always Remote Play is off, or the console
/// has no pairing window open: its own Link Device screen opens one, and only while it shows its
/// PIN (a PIN from another tool, such as LinkDEV, opens nothing here).
#[derive(Debug)]
pub struct NotAnswering {
    /// What the network said, kept for the log and bug reports.
    pub detail: String,
}

impl std::fmt::Display for NotAnswering {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Remote Play on the PS5 is not answering pairing ({}). The PS5 must be awake, with \
             Remote Play on: Settings › System › Remote Play › Enable Remote Play",
            self.detail
        )
    }
}

impl std::error::Error for NotAnswering {}

/// The same for a PIN typed from the PS5, where there are two things to check.
fn pin_not_answering(detail: &str) -> anyhow::Error {
    anyhow!(
        "Remote Play on the PS5 is not answering pairing ({detail}). Check two things. Remote \
         Play is on: Settings › System › Remote Play › Enable Remote Play. And the PIN comes from \
         the PS5's own Settings › System › Remote Play › Link Device screen, left open while you \
         pair: a PIN from another tool, such as LinkDEV, does not work"
    )
}

/// Announce ourselves on 9295 before registering.
///
/// Not optional: without it the console rejects the registration. It is a
/// bare `SRC3` datagram answered with `RES3`. A failure to bind 9295
/// locally is tolerated — some hosts will not allow it, and the console
/// still answers a request from an ephemeral port.
///
/// Home first. When home does not answer, the router looks again (#1055) and a console it now
/// sends through Tailscale is searched for there (UDP 9295 is on the helper's tailnet allow-list
/// since #1055; an older helper drops it, and the error says to send the helper again).
fn regist_search(host: &str, timeout: Duration) -> Result<()> {
    let bare = crate::events::console_host(host);
    let bare = bare.as_str();
    let routed = crate::route::dial(bare, REGIST_PORT, true);
    let addr = match routed {
        Some(a) => a,
        None => resolve(host, REGIST_PORT)?,
    };
    // Through Tailscale the search and its answer cross a relay that can take over a second each
    // way (#1055): it waits longer there.
    let away_wait = timeout.max(SEARCH_WAIT_TAILNET);
    let first_wait = if routed.is_some() { away_wait } else { timeout };
    match search_at(addr, first_wait, routed.is_some()) {
        Err(home) if routed.is_none() && home.downcast_ref::<NotAnswering>().is_some() => {
            let Some(away) = crate::route::home_failed(bare, "pairing")
                .then(|| crate::route::dial(bare, REGIST_PORT, true))
                .flatten()
            else {
                return Err(home);
            };
            crate::clog!(
                Info,
                "pairing",
                "rp_regist: {bare}: no answer at home; searching through Tailscale ({away})"
            );
            search_at(away, away_wait, true)
        }
        r => r,
    }
}

/// Where pairing's TCP request goes: the console, or the router's way to it when away.
fn regist_addr(host: &str) -> Result<std::net::SocketAddr> {
    let bare = crate::events::console_host(host);
    let bare = bare.as_str();
    match crate::route::dial(bare, REGIST_PORT, false) {
        Some(a) => Ok(a),
        None => resolve(host, REGIST_PORT),
    }
}

/// A receive that ran out of time. Rust gives a socket read timeout as `WouldBlock` on Unix
/// ("Resource temporarily unavailable", os error 11 on Linux and Android, 35 on macOS and iOS)
/// and `TimedOut` on Windows: both mean only that nothing came back in time.
pub(crate) fn is_read_timeout(e: &std::io::Error) -> bool {
    crate::net::is_read_timeout(e)
}

/// What a search that got nothing back says: a plain "no answer within" instead of the raw
/// EAGAIN text, and through Tailscale, the helper that may be too old to pass it.
fn search_silence(
    addr: std::net::SocketAddr,
    timeout: Duration,
    tailnet: bool,
    e: &std::io::Error,
) -> String {
    let what = if is_read_timeout(e) {
        format!(
            "no answer to the search on {addr} within {} s",
            timeout.as_secs().max(1)
        )
    } else {
        format!("no answer to the search on {addr}: {e}")
    };
    if tailnet {
        format!(
            "{what}, through Tailscale. An older PS5 helper does not pass pairing over \
             Tailscale: send the helper again after updating, or pair once on the home network"
        )
    } else {
        what
    }
}

/// How long a search through Tailscale waits for the console at least.
const SEARCH_WAIT_TAILNET: Duration = Duration::from_secs(10);
/// A search with no answer yet is sent again this often.
const SEARCH_RESEND_EVERY: Duration = Duration::from_secs(1);

/// One search at `addr`; `tailnet` when the router sent it there.
fn search_at(addr: std::net::SocketAddr, timeout: Duration, tailnet: bool) -> Result<()> {
    let socket = UdpSocket::bind(("0.0.0.0", REGIST_PORT))
        .or_else(|_| UdpSocket::bind("0.0.0.0:0"))
        .map_err(|e| anyhow!("binding a socket for the registration search: {e}"))?;
    // A console answers every SRC3; the first RES3 is the answer. Asked again every second, so
    // one datagram lost on a relay does not end the search (#1055).
    let deadline = std::time::Instant::now() + timeout;
    let mut buf = [0u8; 1024];
    let n = loop {
        socket
            .send_to(b"SRC3", addr)
            .map_err(|e| anyhow!("sending SRC3 to {addr}: {e}"))?;
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        socket.set_read_timeout(Some(
            left.min(SEARCH_RESEND_EVERY).max(Duration::from_millis(1)),
        ))?;
        match socket.recv_from(&mut buf) {
            Ok((n, _)) => break n,
            Err(e) if is_read_timeout(&e) && std::time::Instant::now() < deadline => continue,
            Err(e) => {
                return Err(NotAnswering {
                    detail: search_silence(addr, timeout, tailnet, &e),
                }
                .into())
            }
        }
    };
    if !buf[..n].starts_with(b"RES3") {
        bail!(
            "unexpected answer to the registration search: {:?}",
            String::from_utf8_lossy(&buf[..n.min(32)])
        );
    }
    Ok(())
}

pub(crate) fn resolve(host: &str, port: u16) -> Result<std::net::SocketAddr> {
    let bare = crate::events::console_host(host);
    let bare = bare.as_str();
    let found = (bare, port)
        .to_socket_addrs()
        .map_err(|e| anyhow!("resolving {bare}: {e}"))?;
    crate::net::ipv4_first(found).ok_or_else(|| anyhow!("{bare} resolved to nothing"))
}

/// A raw HTTP reply, taken apart.
pub(crate) struct HttpReply {
    pub(crate) code: u16,
    /// Header names lower-cased, so lookups do not have to guess the case
    /// the console used.
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Vec<u8>,
}

/// Headers whose values a log line may show; any other header is named only (RP-Nonce and the
/// like are key material).
const LOGGABLE_HEADERS: &[&str] = &[
    "rp-application-reason",
    "rp-version",
    "server",
    "content-length",
    "connection",
    "content-type",
];

/// A console reply for a detailed-logs line: the status, the reason, the header names, and the
/// values of [`LOGGABLE_HEADERS`] only.
pub(crate) fn reply_for_log(reply: &HttpReply) -> String {
    let headers: Vec<String> = reply
        .headers
        .iter()
        .map(|(k, v)| {
            if LOGGABLE_HEADERS.contains(&k.as_str()) {
                format!("{k}={v}")
            } else {
                k.clone()
            }
        })
        .collect();
    format!(
        "HTTP {} [{}] body {} bytes",
        reply.code,
        headers.join(", "),
        reply.body.len()
    )
}

/// What to say when the console's answer isn't an HTTP reply. Only its size: the rest is not ours
/// to put in a log.
fn unreadable_reply(len: usize) -> String {
    let what = if len == 0 {
        "The PS5 closed the connection without answering".to_string()
    } else {
        format!("The PS5 sent a reply the app can't read ({len} bytes)")
    };
    format!(
        "{what}, before saying anything about the PIN. Close Remote Play on any other device and \
         try again"
    )
}

/// Split a raw HTTP response into its status code, headers and body.
pub(crate) fn split_http(raw: &[u8]) -> Result<HttpReply> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| anyhow!("{}", unreadable_reply(raw.len())))?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let body = raw[split + 4..].to_vec();

    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or_default();
    let code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .ok_or_else(|| anyhow!("not an HTTP reply: {status_line:?}"))?;

    let headers = lines
        .filter_map(|l| {
            l.split_once(':')
                .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        })
        .collect();
    Ok(HttpReply {
        code,
        headers,
        body,
    })
}

/// Turn the console's refusal code into something a person can act on.
fn reason_text(code: &str) -> &'static str {
    match code.to_ascii_lowercase().as_str() {
        "80108b09" => "the PIN was wrong or has expired",
        // Hit when a pending registration was already finalised on the console
        // (polling Remote Play status probes sceRemoteplayConfirmDeviceRegist,
        // which does exactly that): the engine tries again by itself. Reported
        // from the field too with Enable Remote Play off on the console's own
        // screen, where trying and unpairing change nothing: the step that is
        // left is on the console.
        "80108b03" => {
            "Remote Play isn't ready on the PS5. On the console, the user you play as must show as \
             signed in (Settings › Users and Accounts) and Enable Remote Play must be on \
             (Settings › System › Remote Play). If either is off or greyed out, run the offline \
             sign-in in Play › Set up, restart the PS5 and press Pair again. If the user is gone \
             from the PS5 since its account ID was set (known on consoles whose system language \
             was changed, such as Japan models), switch the PS5 back to its original language \
             and set the ID again. Still refused? Pair \
             with the PIN the PS5 shows in Settings › System › Remote Play › Link Device \
             (Play › Set up › Pair with the PIN shown on the PS5)"
        }
        "80108b02" => "the console rejected the PSN account",
        "80108b10" => "Remote Play is already in use",
        "80108b15" => "Remote Play crashed on the console",
        "80108b11" => "the console wants a different Remote Play version",
        _ => "the console refused the registration",
    }
}

/// Sends the request on a new connection and reads what comes back until the console hangs up (a
/// reply followed by a console that doesn't hang up is still a reply). `half_close`: end our
/// sending side once it's sent.
fn exchange(
    addr: std::net::SocketAddr,
    req: &[u8],
    half_close: bool,
    wait: Duration,
) -> Result<Vec<u8>> {
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(10)).map_err(|e| {
        // Refused: nothing takes pairings on 9295 now, and trying again will not change
        // that. Anything else (a timeout, a reset) may pass on the next try.
        if e.kind() == std::io::ErrorKind::ConnectionRefused {
            anyhow::Error::new(NotAnswering {
                detail: format!("{addr} refused the connection: {e}"),
            })
        } else {
            anyhow!("connecting to {addr}: {e}")
        }
    })?;
    stream.set_read_timeout(Some(wait))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    stream
        .write_all(req)
        .map_err(|e| anyhow!("sending the registration request: {e}"))?;
    stream.flush().ok();
    if half_close {
        let _ = stream.shutdown(Shutdown::Write);
    }
    let mut raw = Vec::new();
    // The answer is a short HTTP reply; one past the cap is refused, never taken cut short.
    if let Err(e) = crate::net::read_to_end_capped_into(&mut stream, REGIST_REPLY_MAX, &mut raw) {
        if raw.is_empty() && is_read_timeout(&e) {
            // Not "os error 11": nothing came back in time.
            return Err(anyhow!(
                "reading the console's reply: no answer from {addr} within {} s",
                wait.as_secs().max(1)
            ));
        }
        if raw.is_empty() || e.kind() == std::io::ErrorKind::InvalidData {
            return Err(anyhow!("reading the console's reply: {e}"));
        }
    }
    Ok(raw)
}

/// Register with a console and come back with its regist key.
///
/// `account_id_b64` and `pin` both come from the payload — see
/// [`crate::remoteplay`]. The console must be awake with the PIN still
/// live; PINs expire, so this is not something to retry much later.
pub fn register(host: &str, account_id_b64: &str, pin: u32) -> Result<Registration> {
    if account_id_b64.trim().is_empty() {
        bail!("an account id is required to register");
    }
    // Fail here rather than let the console reject an 8-byte field that is
    // the wrong size, which it reports only as a generic refusal.
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(account_id_b64.trim())
        .map_err(|e| anyhow!("account id is not base64: {e}"))?;
    if decoded.len() != 8 {
        bail!("account id should decode to 8 bytes, got {}", decoded.len());
    }

    crate::clog!(
        Debug,
        "pairing",
        "rp_regist: {host}: searching for the console (SRC3)"
    );
    regist_search(host, Duration::from_secs(5))?;
    crate::clog!(
        Debug,
        "pairing",
        "rp_regist: {host}: it answered; sending the registration"
    );

    let mut nonce = [0u8; NONCE_LEN];
    getrandom_bytes(&mut nonce)?;
    let req_built = build_request_body(account_id_b64.trim(), pin, &nonce);

    let addr = regist_addr(host)?;
    let mut req = format!(
        "POST {REGIST_PATH} HTTP/1.1\r\n\
         HOST: 10.0.2.15\r\n\
         User-Agent: remoteplay Windows\r\n\
         Connection: close\r\n\
         Content-Length: {}\r\n\
         RP-Version: {RP_VERSION}\r\n\r\n",
        req_built.body.len()
    )
    .into_bytes();
    req.extend_from_slice(&req_built.body);

    // Keeping our side open until the console answers, as real clients do. Consoles have paired
    // for years with us hanging up our sending side right after the request, though, so one that
    // gives nothing back this way gets that too, on a new connection with the same PIN (#704).
    let raw = match exchange(addr, &req, false, Duration::from_secs(10)) {
        Ok(raw) if !raw.is_empty() => raw,
        Err(e) if e.downcast_ref::<NotAnswering>().is_some() => return Err(e),
        _ => exchange(addr, &req, true, Duration::from_secs(30))?,
    };

    let reply = split_http(&raw)?;
    crate::clog!(
        Debug,
        "pairing",
        "rp_regist: {host}: the console answered HTTP {} ({} bytes)",
        reply.code,
        reply.body.len()
    );
    if reply.code >= 300 {
        // Sony's reason code says what actually went wrong; without it the
        // status alone is nearly useless for diagnosis, so fall back to
        // echoing the headers rather than inventing a cause.
        let reason = match reply
            .headers
            .iter()
            .find(|(k, _)| k == "rp-application-reason")
        {
            Some((_, v)) => format!("{} (reason {v})", reason_text(v)),
            None => format!(
                "the console refused the registration and gave no reason. It answered with: {}",
                reply
                    .headers
                    .iter()
                    .map(|(k, v)| format!("{k}: {v}"))
                    .collect::<Vec<_>>()
                    .join("; ")
            ),
        };
        crate::clog!(
            Info,
            "pairing",
            "rp_regist: {host}: registration refused (HTTP {}): {reason}",
            reply.code
        );
        bail!("registration failed (HTTP {}): {reason}", reply.code);
    }
    if reply.body.is_empty() {
        bail!("the console accepted the request but sent nothing back");
    }

    let mut plain = reply.body;
    Aes128CfbDec::new(&req_built.seed.into(), &req_built.iv.into()).decrypt(&mut plain);
    parse_registration(&plain)
}

/// Read the decrypted reply.
pub fn parse_registration(plain: &[u8]) -> Result<Registration> {
    let text = String::from_utf8_lossy(plain);
    let mut out = Registration::default();
    for line in text.split("\r\n") {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim().to_string();
        match key.trim() {
            "PS5-RegistKey" => out.regist_key = value,
            "RP-Key" => out.rp_key = value,
            "PS5-Mac" => out.mac = value,
            "PS5-Nickname" => out.nickname = value,
            _ => {}
        }
    }
    if out.regist_key.is_empty() {
        // Decryption produces plausible-looking garbage when the PIN is
        // wrong, so say that rather than "missing field".
        bail!(
            "no regist key in the console's reply — usually a wrong or expired PIN \
             (the reply did not decrypt to anything readable)"
        );
    }
    Ok(out)
}

/// Fill `buf` with randomness from the operating system.
///
/// This used to open `/dev/urandom`, which simply does not exist on Windows: every Wake &
/// sign in there failed with "opening /dev/urandom: os error 3" before a single packet was
/// sent. The OS call underneath (`BCryptGenRandom`, `getrandom(2)`, `getentropy`) is the
/// right source on each platform and cannot be defeated by a sandbox with no `/dev`.
fn getrandom_bytes(buf: &mut [u8]) -> Result<()> {
    getrandom::fill(buf).map_err(|e| anyhow!("reading OS randomness: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An IPv6 console address (a Tailscale fd7a:… one) was cut at its first colon and pairing
    /// said "resolving fd7a: No such host is known". The whole literal is the host now.
    #[test]
    fn an_ipv6_address_is_resolved_whole() {
        let v6: std::net::SocketAddr = "[fd7a:115c:a1e0::2]:9295".parse().unwrap();
        assert_eq!(resolve("fd7a:115c:a1e0::2", 9295).unwrap(), v6);
        assert_eq!(resolve("[fd7a:115c:a1e0::2]:9120", 9295).unwrap(), v6);
        assert_eq!(
            resolve("192.0.2.7:9120", 9295).unwrap(),
            "192.0.2.7:9295".parse().unwrap()
        );
    }

    /// #1055: pairing over Tailscale failed with "Resource temporarily unavailable (os error
    /// 11)": the search's receive ran out of time (Rust gives a read timeout as WouldBlock, which
    /// is EAGAIN, 11 on Linux and Android). That is silence, and it is said as silence.
    #[test]
    fn a_search_nobody_answers_says_no_answer_not_os_error_11() {
        let quiet = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = quiet.local_addr().unwrap();
        let e = search_at(addr, Duration::from_millis(300), false).unwrap_err();
        let m = format!("{e:#}");
        assert!(e.downcast_ref::<NotAnswering>().is_some(), "{m}");
        assert!(m.contains("no answer to the search"), "{m}");
        assert!(!m.contains("os error"), "{m}");
        // Through Tailscale it also names the likely cause: a helper too old to pass it.
        let m = format!(
            "{:#}",
            search_at(addr, Duration::from_millis(300), true).unwrap_err()
        );
        assert!(
            m.contains("through Tailscale") && m.contains("send the helper again"),
            "{m}"
        );
        assert!(!m.contains("os error"), "{m}");
        drop(quiet);
        // The raw errno is a read timeout on every platform.
        assert!(is_read_timeout(&std::io::Error::from(
            std::io::ErrorKind::WouldBlock
        )));
        assert!(is_read_timeout(&std::io::Error::from(
            std::io::ErrorKind::TimedOut
        )));
        #[cfg(unix)]
        assert!(is_read_timeout(&std::io::Error::from_raw_os_error(
            libc::EAGAIN
        )));
        assert!(!is_read_timeout(&std::io::Error::from(
            std::io::ErrorKind::ConnectionRefused
        )));
    }

    /// #1055: one SRC3 (or its answer) lost on a relay ended the search with "os error 11". The
    /// search is sent again every second within its wait, so the next one is answered.
    #[test]
    fn a_lost_search_is_sent_again_within_the_wait() {
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = console.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut b = [0u8; 64];
            // The first one is "lost": never answered.
            let (n, _) = console.recv_from(&mut b).unwrap();
            assert_eq!(&b[..n], b"SRC3");
            let (n, from) = console.recv_from(&mut b).unwrap();
            assert_eq!(&b[..n], b"SRC3");
            console.send_to(b"RES3", from).unwrap();
        });
        let t0 = std::time::Instant::now();
        search_at(addr, Duration::from_secs(5), true).expect("the second search is answered");
        assert!(t0.elapsed() < Duration::from_secs(3), "{:?}", t0.elapsed());
        t.join().unwrap();
    }

    /// #1055: pairing never asked the router, so a console away on Tailscale was only ever
    /// searched for at its home address. Now no answer at home asks the router again, and the
    /// search goes the way it finds.
    #[test]
    fn a_search_with_no_answer_at_home_goes_the_way_the_router_finds() {
        let console = UdpSocket::bind("127.0.0.1:0").unwrap();
        let away = console.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut b = [0u8; 64];
            let (n, from) = console.recv_from(&mut b).unwrap();
            assert_eq!(&b[..n], b"SRC3");
            console.send_to(b"RES3", from).unwrap();
        });
        crate::route::tests::away_after_home_fails("192.0.2.246", away);
        regist_search("192.0.2.246", Duration::from_millis(600)).expect("found away");
        t.join().unwrap();
        // And the TCP request follows the same way.
        assert_eq!(regist_addr("192.0.2.246").unwrap(), away);
    }

    /// The nonce source has to work on every platform we ship. It used to read
    /// `/dev/urandom`, so on Windows Wake & sign in failed with "os error 3" before sending
    /// anything — a platform-specific path in a cross-platform code path, which no test on a
    /// Unix CI runner would ever have caught.
    #[test]
    fn os_randomness_fills_the_buffer_on_this_platform() {
        let mut a = [0u8; 16];
        let mut b = [0u8; 16];
        getrandom_bytes(&mut a).expect("OS randomness must be available");
        getrandom_bytes(&mut b).expect("OS randomness must be available");
        assert_ne!(a, [0u8; 16], "a zero nonce means nothing was written");
        assert_ne!(a, b, "two nonces must differ");

        // A zero-length request is legal and must not error.
        getrandom_bytes(&mut []).expect("an empty fill is not a failure");

        // Every length the callers use, filled completely.
        for n in [1usize, 8, 16, 32, 64] {
            let mut buf = vec![0u8; n];
            getrandom_bytes(&mut buf).expect("fill");
            assert_eq!(buf.len(), n);
        }
    }

    #[test]
    fn session_keys_are_padded_to_sixteen_bytes() {
        // Hardware (Pro FW 9.60): a real PS5 reports PS5-RegistKey as the
        // ASCII text alone (16 hex chars). The client requires exactly 32 and
        // drops anything else, so an unpadded value silently disabled
        // wake-into-user while appearing to pair successfully.
        assert_eq!(
            pad_session_key_hex("6131623263336434"),
            "61316232633364340000000000000000"
        );
        // An RP-Key is already 16 bytes and must pass through untouched.
        let rp = "00112233445566778899aabbccddeeff";
        assert_eq!(pad_session_key_hex(rp), rp);
        // Never mangle something that is not a plain hex key.
        assert_eq!(pad_session_key_hex(""), "");
        assert_eq!(pad_session_key_hex("not hex"), "not hex");
        // The padded output is exactly what the session parser accepts.
        assert!(crate::rp_session::SessionCreds::from_hex(
            &pad_session_key_hex("6131623263336434"),
            rp
        )
        .is_ok());
    }

    /// Vector from the ported code's own test suite. If this drifts, the port of
    /// the key table or the PIN mixing is wrong.
    #[test]
    fn seed_matches_the_reference_implementation() {
        let seed = generate_seed(78703893, 0x1e);
        assert_eq!(
            seed,
            [
                0xe2, 0x9d, 0x64, 0x4c, 0x14, 0x1b, 0x9d, 0x61, 0x74, 0x31, 0xa5, 0x6d, 0x34, 0xcf,
                0xc1, 0x7f,
            ]
        );
    }

    /// Also from that suite, and the reason the HMAC key is pinned.
    #[test]
    fn iv_matches_the_reference_implementation() {
        let nonce = [
            0x3e, 0x7e, 0x7a, 0x82, 0x59, 0x73, 0xad, 0xab, 0x2f, 0x69, 0x43, 0x46, 0xbd, 0x44,
            0xda, 0xb5,
        ];
        assert_eq!(
            generate_iv(&nonce, 0),
            [
                0x90, 0x44, 0x40, 0x82, 0x73, 0xf8, 0x04, 0x4d, 0xca, 0x76, 0x7b, 0x5a, 0x16, 0x39,
                0x4d, 0x64,
            ]
        );
    }

    #[test]
    fn the_pin_only_perturbs_the_last_four_bytes() {
        let a = generate_seed(0, 1);
        let b = generate_seed(12345678, 1);
        assert_eq!(a[..0xc], b[..0xc]);
        assert_ne!(a[0xc..], b[0xc..]);
    }

    #[test]
    fn credential_derivation_survives_the_round_trip() {
        // "1a2b3c4d" as ASCII, hex-encoded, is what the console sends.
        let hex: String = "1a2b3c4d".bytes().map(|b| format!("{b:02x}")).collect();
        assert_eq!(credential_from_regist_key(&hex).unwrap(), 0x1a2b3c4d);
    }

    #[test]
    fn credential_derivation_ignores_the_nul_padding() {
        let mut bytes: Vec<u8> = "0badf00d".bytes().collect();
        bytes.resize(16, 0); // the field is NUL-padded on the wire
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(credential_from_regist_key(&hex).unwrap(), 0x0badf00d);
    }

    #[test]
    fn credential_derivation_refuses_rubbish_rather_than_guessing() {
        assert!(credential_from_regist_key("").is_err());
        assert!(credential_from_regist_key("zz").is_err());
        // Valid hex, but the bytes are not hex *text*.
        assert!(credential_from_regist_key("ffffffff").is_err());
        // An even number of bytes that are not all hex digits: refused, never a panic.
        assert!(credential_from_regist_key("a€bc").is_err());
        assert!(credential_from_regist_key("+31+32").is_err());
    }

    #[test]
    fn the_preface_carries_the_nonce_without_disturbing_the_offsets() {
        let nonce = [7u8; NONCE_LEN];
        let (padding, init_key_off) = build_preface(&nonce);
        // Both offsets are read from bytes the aeropause must not touch.
        assert_eq!(padding[0], b'A');
        assert_eq!(padding[0x18D], b'A');
        assert_eq!(init_key_off, (b'A' & 0x1F) as usize);
        // And the aeropause really did land in the two windows.
        assert_ne!(&padding[0xc7..0xc7 + 8], b"AAAAAAAA");
        assert_ne!(&padding[0x191..0x191 + 8], b"AAAAAAAA");
    }

    /// Random bytes, made without a fixed starting value (CodeQL takes any array literal that
    /// reaches the nonce for a hard-coded one).
    fn fresh_nonce() -> [u8; NONCE_LEN] {
        let a = getrandom::u64().unwrap().to_le_bytes();
        let b = getrandom::u64().unwrap().to_le_bytes();
        std::array::from_fn(|i| if i < 8 { a[i % 8] } else { b[i % 8] })
    }

    #[test]
    fn the_body_is_padding_then_ciphertext() {
        // A fresh nonce, as a real request has (nothing here depends on its value).
        let nonce = fresh_nonce();
        let body = build_request_body("iHdmVUQzIhE=", 12345678, &nonce).body;
        assert!(body.len() > PADDING_BYTES);
        assert_eq!(&body[..8], b"AAAAAAAA");
        // The record must not be recognisable in the clear.
        let tail = String::from_utf8_lossy(&body[PADDING_BYTES..]).to_string();
        assert!(!tail.contains("Np-AccountId"));
    }

    #[test]
    fn a_record_decrypts_back_to_itself() {
        // The console uses the same key and IV in both directions, so a
        // round trip here is the same operation the reply goes through.
        // A fresh nonce, as a real request has (nothing here depends on its value).
        let nonce = fresh_nonce();
        let built = build_request_body("iHdmVUQzIhE=", 99887766, &nonce);
        let mut plain = built.body[PADDING_BYTES..].to_vec();
        Aes128CfbDec::new(&built.seed.into(), &built.iv.into()).decrypt(&mut plain);
        let text = String::from_utf8_lossy(&plain);
        assert!(text.contains("Np-AccountId: iHdmVUQzIhE="));
        assert!(text.contains(CLIENT_TYPE));
    }

    #[test]
    fn reads_a_registration_reply() {
        let reply = "PS5-RegistKey: 3161326233633464\r\nRP-Key: 0011223344556677\r\n\
                     PS5-Mac: F5E4D3C2B1A0\r\nPS5-Nickname: Living Room PS5\r\n";
        let r = parse_registration(reply.as_bytes()).unwrap();
        assert_eq!(r.regist_key, "3161326233633464");
        assert_eq!(r.mac, "F5E4D3C2B1A0");
        assert_eq!(r.nickname, "Living Room PS5");
        assert_eq!(
            credential_from_regist_key(&r.regist_key).unwrap(),
            0x1a2b3c4d
        );
    }

    #[test]
    fn a_reply_without_a_key_is_an_error_not_an_empty_registration() {
        assert!(parse_registration(b"PS5-Nickname: PS5\r\n").is_err());
        assert!(parse_registration(&[0xff; 64]).is_err());
    }

    #[test]
    fn http_splitting_finds_the_status_and_body() {
        let raw = b"HTTP/1.1 200 OK\r\nRP-Version: 1.0\r\nContent-Length: 3\r\n\r\nabc";
        let r = split_http(raw).unwrap();
        assert_eq!(r.code, 200);
        assert_eq!(r.body, b"abc");
        assert!(r
            .headers
            .iter()
            .any(|(k, v)| k == "rp-version" && v == "1.0"));
    }

    #[test]
    fn a_reply_that_is_not_http_gets_a_plain_error_with_only_its_size() {
        let none = split_http(b"").err().unwrap().to_string();
        assert!(none.contains("without answering"), "{none}");
        let junk = split_http(b"secret-looking bytes")
            .err()
            .unwrap()
            .to_string();
        assert!(junk.contains("20 bytes"), "{junk}");
        assert!(!junk.contains("secret"), "{junk}");
    }

    #[test]
    fn a_bad_regist_key_is_not_quoted_in_its_error() {
        // Decodes to text that isn't hex.
        let hex: String = "SECRETZZ".bytes().map(|b| format!("{b:02x}")).collect();
        let e = format!("{:#}", credential_from_regist_key(&hex).unwrap_err());
        assert!(!e.contains("SECRETZZ"), "{e}");
    }

    #[test]
    fn the_pending_registration_refusal_is_named() {
        // 80108b03 used to fall through to the generic "the console refused",
        // and then to "try again", which changes nothing when the console's own
        // switch is what's missing. The next step, named.
        let t = reason_text("80108b03");
        assert!(t.contains("Enable Remote Play"), "{t}");
        assert!(t.contains("Pair again"), "{t}");
        assert!(t.contains("Users and Accounts"), "{t}");
        assert!(t.contains("Pair with the PIN shown on the PS5"), "{t}");
        // A user the console removed after an account ID change ends here too (#971).
        assert!(t.contains("original language"), "{t}");
        assert_eq!(reason_text("80108B03"), reason_text("80108b03"));
    }

    #[test]
    fn a_pending_registration_is_tried_again_with_a_fresh_start_and_others_are_not() {
        use std::cell::Cell;
        let quick = Duration::ZERO;
        // Clears by itself.
        let n = Cell::new(0);
        let r = with_pending_retries(3, quick, || {
            n.set(n.get() + 1);
            if n.get() < 3 {
                bail!("registration failed (HTTP 403): x (reason 80108B03)")
            }
            Ok(7)
        });
        assert_eq!((r.unwrap(), n.get()), (7, 3));
        // Doesn't: the last answer stands, with the next step in it.
        let n = Cell::new(0);
        let r: Result<()> = with_pending_retries(3, quick, || {
            n.set(n.get() + 1);
            bail!("registration failed (HTTP 403): x (reason 80108b03)")
        });
        assert_eq!(n.get(), 3);
        assert!(r.unwrap_err().to_string().contains("80108b03"));
        // Any other refusal: at once.
        let n = Cell::new(0);
        let r: Result<()> = with_pending_retries(3, quick, || {
            n.set(n.get() + 1);
            bail!("registration failed (HTTP 403): the PIN is wrong (reason 80108b09)")
        });
        assert_eq!(n.get(), 1);
        assert!(r.is_err());
    }

    #[test]
    fn refusal_codes_become_something_actionable() {
        assert!(reason_text("80108b09").contains("PIN"));
        assert!(reason_text("80108B09").contains("PIN"));
        assert!(reason_text("deadbeef").contains("refused"));
    }
}

/// What a successful pairing leaves us with.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct PairResult {
    /// The number a WAKEUP carries. This is the whole point.
    pub credential: String,
    /// Session credentials returned by the same registration handshake.
    /// Keeping these in the result lets the client configure Wake & sign in
    /// without asking the user to copy secrets out of another app by hand.
    ///
    /// Both are the 16-byte form as 32 hex characters — what
    /// [`crate::rp_session::SessionCreds::from_hex`] parses and what the UI
    /// stores. The console reports the regist key as the ASCII text alone
    /// (16 hex chars), so it is NUL-padded here: an unpadded value fails the
    /// client's 32-hex check and the sign-in keys are silently dropped.
    pub regist_key: String,
    pub rp_key: String,
    pub nickname: String,
    pub mac: String,
    /// Which account the console paired with, and how it was chosen —
    /// passed through from readiness so the UI can name it.
    pub account_id_b64: String,
    pub account_via: String,
    /// The paired user's name on the console, when it could be read (the helper's user list), for
    /// telling a console's paired users apart. Empty when not known.
    #[serde(default)]
    pub user_name: String,
}

/// Pairing stopped before any change because Remote Play is off on the console: the system
/// switch (`service_off`) or, on FW 10.00 and later, this user's permission (`user_off`). Turning
/// it on is a setting change, so the app asks the user and pairs again with `turn_on`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemotePlayOff {
    pub service_off: bool,
    pub user_off: bool,
}

impl RemotePlayOff {
    /// What is off, or None when the console can pair as it is.
    pub fn of(r: &crate::remoteplay::RemotePlayReadiness) -> Option<Self> {
        let off = Self {
            service_off: !r.service_on(),
            user_off: r.needs_per_user() && !r.user_on(),
        };
        (off.service_off || off.user_off).then_some(off)
    }
}

impl std::fmt::Display for RemotePlayOff {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.service_off {
            f.write_str(
                "Remote Play is off on the PS5 (Settings › System › Remote Play › Enable Remote Play)",
            )
        } else {
            f.write_str("the PS5 user is not allowed Remote Play (Settings › System › Remote Play)")
        }
    }
}

impl std::error::Error for RemotePlayOff {}

/// The name of the console user `uid`, from the helper's user list. Empty when it can't be read:
/// a name is only for showing, so its absence never fails a pairing.
fn user_name_of(mgmt_addr: &str, uid: i64) -> String {
    if uid <= 0 {
        return String::new();
    }
    crate::profile::profile_info(mgmt_addr)
        .ok()
        .and_then(|info| {
            info.users
                .into_iter()
                .find(|u| i64::from(u.uid) == uid)
                .map(|u| u.username.trim().to_string())
        })
        .unwrap_or_default()
}

/// Pair with a console end to end, with nothing asked of the user.
///
/// The console supplies both halves itself: [`crate::remoteplay`] reads the
/// PSN account id out of its registry and has Sony's own API mint a PIN, so
/// there is no browser sign-in and no trip to the Link Device screen. The
/// console must be awake with the payload running — a sleeping console
/// cannot do any of this, which is fine, because pairing happens once and
/// waking is what it buys.
///
/// `mgmt_addr` is the payload's management port; `host` is the console's
/// address, which the registration and wake traffic use on their own ports.
///
/// `turn_on`: the user agreed to switch Remote Play on. Without it, a console with Remote Play
/// off (or not allowed for the user) is not changed: the pairing stops with [`RemotePlayOff`],
/// and the app asks first, then calls again with `turn_on`.
pub fn pair_with_console(mgmt_addr: &str, host: &str, turn_on: bool) -> Result<PairResult> {
    let mut readiness = crate::remoteplay::remoteplay_readiness(mgmt_addr)
        .context("asking the console whether it can pair")?;
    crate::clog!(
        Debug,
        "pairing",
        "rp_regist: {host}: readiness: registry_err {}, symbols {}, user {}, activated {}, service on {}, per-user {} (on {})",
        readiness.registry_err,
        readiness.symbols_ok,
        readiness.account_uid > 0,
        readiness.activated(),
        readiness.service_on(),
        readiness.needs_per_user(),
        readiness.user_on()
    );

    // Check preconditions here rather than let registration fail with a
    // generic refusal — each of these has a different fix.
    if !readiness.registry_ok() {
        bail!(
            "could not read the console's settings (registry error {})",
            readiness.registry_err
        );
    }
    if readiness.symbols_ok == 0 {
        bail!("this firmware does not expose Remote Play to the payload");
    }
    if readiness.account_uid <= 0 || !readiness.activated() {
        bail!(
            "no signed-in user with an activated PSN account — sign in on the console, \
             then try again"
        );
    }
    // Remote Play has to be on before a pairing can happen. We can turn it
    // on, but it is a setting on the console: only when the user said yes
    // (the app asks, then calls again with `turn_on`). Two scopes because
    // FW 10.00 split the system-wide service from per-user permission; a
    // console can have the service on while the account in use is not
    // permitted, which pairs fine and then refuses every session.
    if let Some(off) = RemotePlayOff::of(&readiness) {
        if !turn_on {
            crate::clog!(
                Info,
                "pairing",
                "rp_regist: {host}: Remote Play is off (service {}, user {}): asking first",
                !off.service_off,
                !off.user_off
            );
            return Err(off.into());
        }
    }
    if !readiness.service_on() {
        crate::clog!(
            Debug,
            "pairing",
            "rp_regist: {host}: turning Remote Play on"
        );
        readiness = crate::remoteplay::remoteplay_enable(mgmt_addr, "service")
            .context("turning Remote Play on")?;
    }
    if readiness.needs_per_user() && !readiness.user_on() {
        crate::clog!(
            Debug,
            "pairing",
            "rp_regist: {host}: allowing this user Remote Play"
        );
        readiness = crate::remoteplay::remoteplay_enable(mgmt_addr, "user")
            .context("allowing this user to use Remote Play")?;
    }
    // `remoteplay_enable` re-reads the console rather than reporting a bare
    // ok, so this is the console's own answer, not our assumption.
    if !readiness.service_on() {
        bail!("Remote Play is off and the console would not turn it on");
    }

    let account_id = readiness.account_id_b64.clone();

    // Give up any PIN left over from an abandoned attempt before asking for
    // a new one (the request replaces a live PIN anyway; this also clears a
    // finished attempt's state). Cancel makes no Sony call that can block.
    // Done in the attempt below.

    let attempt = with_pending_retries(PENDING_TRIES, PENDING_WAIT, || {
        // A retry's old PIN goes first, as above.
        let _ = crate::remoteplay::remoteplay_cancel(mgmt_addr);
        // The PIN comes back in the ack. It must NOT be fetched by polling
        // status: that probes sceRemoteplayConfirmDeviceRegist, which finalises
        // the pending registration on the console, and the handshake below is
        // then refused (measured: HTTP 403, reason 80108b03).
        // Its error already says what failed (the payload's Sony call and code).
        let snap = crate::remoteplay::remoteplay_request(mgmt_addr, None)?;
        // Never the PIN itself: only that one came.
        crate::clog!(
            Debug,
            "pairing",
            "rp_regist: {host}: the helper made a pairing PIN ({} digits)",
            snap.pin.trim().len()
        );

        let pin = snap.pin.trim().to_string();
        if pin.is_empty() {
            bail!("the console did not return a pairing PIN");
        }
        let pin_num: u32 = pin.parse().map_err(|_| {
            anyhow!(
                "the console produced a PIN we cannot read ({} characters)",
                pin.len()
            )
        })?;

        register(host, &account_id, pin_num)
    });
    // Best effort, and whichever way it went: the PIN is used or no use, so clear the waiting
    // state. A failed try that left it behind looks like the cause of the console then saying
    // another user is using Remote Play (#704; not measured).
    let _ = crate::remoteplay::remoteplay_cancel(mgmt_addr);
    if let Err(e) = &attempt {
        crate::clog!(Info, "pairing", "rp_regist: {host}: pairing failed: {e:#}");
    }
    let reg = attempt?;
    let credential = credential_from_regist_key(&reg.regist_key)?;
    crate::clog!(
        Info,
        "pairing",
        "rp_regist: {host}: paired (via {})",
        readiness.account_via
    );

    Ok(PairResult {
        credential: credential.to_string(),
        regist_key: pad_session_key_hex(&reg.regist_key),
        rp_key: pad_session_key_hex(&reg.rp_key),
        nickname: reg.nickname,
        mac: reg.mac,
        account_id_b64: account_id,
        account_via: readiness.account_via,
        user_name: user_name_of(mgmt_addr, readiness.account_uid),
    })
}

/// Tries at the helper's pairing when the console answers 80108b03 (a registration left pending),
/// each with a fresh PIN, and the wait between them. It clears by itself when it was a finished
/// attempt's state; a console where it doesn't has a step left on its own screen (`reason_text`).
const PENDING_TRIES: u32 = 3;
const PENDING_WAIT: Duration = Duration::from_secs(2);

fn with_pending_retries<T>(
    tries: u32,
    wait: Duration,
    mut attempt: impl FnMut() -> Result<T>,
) -> Result<T> {
    let mut n = 0;
    loop {
        n += 1;
        match attempt() {
            Err(e) if n < tries && e.to_string().to_ascii_lowercase().contains("80108b03") => {
                crate::clog!(
                    Info,
                    "pairing",
                    "rp_regist: pairing try {n}: a registration is pending; again"
                );
                std::thread::sleep(wait);
            }
            r => return r,
        }
    }
}

/// A PIN as the user typed it from the PS5's Link Device screen: eight digits, spaces and dashes
/// allowed between them.
pub fn parse_manual_pin(raw: &str) -> Result<u32> {
    let digits: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    if digits.len() != 8 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        bail!("the PIN is the 8 digits the PS5 shows under Settings › System › Remote Play › Link Device");
    }
    digits
        .parse()
        .map_err(|_| anyhow!("the PIN is not a number"))
}

/// Tries at pairing with the PS5's PIN, and the wait between them. On FW 11.60 a console reset the
/// connection on the first try and accepted the same PIN on the next (#609); the PIN stays valid
/// while the PS5 shows it, so a couple of quick tries are what a person would do anyway.
const PIN_TRIES: u32 = 3;
const PIN_RETRY_WAIT: Duration = Duration::from_secs(2);

/// The registration failed on the way, not because the console said no: worth another try. A
/// refusal (a wrong or expired PIN, "registration failed (HTTP …)") is never retried.
fn is_transport_failure(e: &anyhow::Error) -> bool {
    let m = e.to_string();
    !m.starts_with("registration failed")
        && (m.starts_with("connecting to")
            || m.starts_with("sending the registration request")
            || m.starts_with("reading the console's reply")
            // Hung up with nothing said (#704): the same dropped connection as #609's.
            || m.starts_with("The PS5 closed the connection"))
}

/// `attempt` up to `tries` times while it fails on the way, `wait` apart. The last failure is
/// said plainly: the same PIN still works, so pressing Pair again is the next step.
fn with_retries<T>(
    tries: u32,
    wait: Duration,
    mut attempt: impl FnMut() -> Result<T>,
) -> Result<T> {
    let mut n = 0;
    loop {
        n += 1;
        match attempt() {
            Ok(v) => return Ok(v),
            Err(e) if is_transport_failure(&e) && n < tries => {
                crate::clog!(
                    Info,
                    "pairing",
                    "rp_regist: pairing try {n} failed on the way ({e}); trying again"
                );
                std::thread::sleep(wait);
            }
            Err(e) if is_transport_failure(&e) => {
                bail!(
                    "the PS5 dropped the pairing connection {n} times ({e}). Press Pair again: the \
                     same PIN works while the PS5 still shows it"
                )
            }
            Err(e) => return Err(e),
        }
    }
}

/// Pair with the PIN the PS5 itself shows (Settings › System › Remote Play › Link Device), the
/// way the console's own Remote Play pairing works: no helper, so any firmware. `account_id_b64` is the PSN
/// account id of the user the console pairs (the base64 of its 8 bytes).
pub fn pair_with_pin(host: &str, account_id_b64: &str, pin: &str) -> Result<PairResult> {
    let pin = parse_manual_pin(pin)?;
    if account_id_b64.trim().is_empty() {
        bail!("pairing with the PS5's PIN needs the account ID of the user on the console");
    }
    crate::clog!(
        Debug,
        "pairing",
        "rp_regist: {host}: pairing with the PIN the PS5 shows"
    );
    let reg = with_retries(PIN_TRIES, PIN_RETRY_WAIT, || {
        register(host, account_id_b64, pin)
    })
    .inspect_err(|e| {
        crate::clog!(
            Info,
            "pairing",
            "rp_regist: {host}: pairing with a PIN failed: {e:#}"
        )
    })
    .map_err(|e| match e.downcast_ref::<NotAnswering>() {
        Some(n) => pin_not_answering(&n.detail),
        None => e,
    })?;
    let credential = credential_from_regist_key(&reg.regist_key)?;
    Ok(PairResult {
        credential: credential.to_string(),
        regist_key: pad_session_key_hex(&reg.regist_key),
        rp_key: pad_session_key_hex(&reg.rp_key),
        nickname: reg.nickname,
        mac: reg.mac,
        account_id_b64: account_id_b64.trim().to_string(),
        account_via: "manual_pin".into(),
        // The caller names the user, when it knows the name.
        user_name: String::new(),
    })
}

#[cfg(test)]
mod remote_play_off_tests {
    use super::RemotePlayOff;
    use crate::remoteplay::RemotePlayReadiness;

    fn readiness(service: u8, user: u8, per_user: u8) -> RemotePlayReadiness {
        serde_json::from_value(serde_json::json!({
            "service_enabled": service,
            "user_enabled": user,
            "has_per_user": per_user,
        }))
        .unwrap()
    }

    #[test]
    fn a_console_with_remote_play_on_pairs_as_it_is() {
        assert_eq!(RemotePlayOff::of(&readiness(1, 1, 1)), None);
        // Before FW 10.00 there is no per-user permission to check.
        assert_eq!(RemotePlayOff::of(&readiness(1, 0, 0)), None);
    }

    #[test]
    fn the_switch_or_the_users_permission_off_is_asked_about_first() {
        let off = RemotePlayOff::of(&readiness(0, 1, 1)).unwrap();
        assert!(off.service_off && !off.user_off);
        assert!(off.to_string().contains("Remote Play is off"));
        let off = RemotePlayOff::of(&readiness(1, 0, 1)).unwrap();
        assert!(!off.service_off && off.user_off);
        assert!(off.to_string().contains("not allowed"));
        let off = RemotePlayOff::of(&readiness(0, 0, 1)).unwrap();
        assert!(off.service_off && off.user_off);
    }

    #[test]
    fn the_error_can_be_told_apart_after_anyhow() {
        let e: anyhow::Error = RemotePlayOff {
            service_off: true,
            user_off: false,
        }
        .into();
        assert!(e.downcast_ref::<RemotePlayOff>().is_some());
    }
}

#[cfg(test)]
mod manual_pin_tests {
    use super::*;
    use std::io::Read;

    /// A console that waits for the sender to finish before it answers still gets an answer read,
    /// and a reply is read while our side stays open.
    #[test]
    fn a_reply_is_read_with_our_side_open_and_a_half_close_still_works() {
        use std::net::TcpListener;
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            // Answers without waiting for the end of the stream.
            let (mut s, _) = l.accept().unwrap();
            let mut b = [0u8; 16];
            let _ = s.read(&mut b).unwrap();
            s.write_all(b"HTTP/1.1 403 x\r\n\r\n").unwrap();
            drop(s);
            // Reads to the end before it answers: only a half-close lets it.
            let (mut s, _) = l.accept().unwrap();
            let mut all = Vec::new();
            s.read_to_end(&mut all).unwrap();
            s.write_all(b"HTTP/1.1 200 x\r\n\r\n").unwrap();
        });
        let quick = Duration::from_secs(5);
        let first = exchange(addr, b"hello", false, quick).unwrap();
        assert!(first.starts_with(b"HTTP/1.1 403"));
        let second = exchange(addr, b"hello", true, quick).unwrap();
        assert!(second.starts_with(b"HTTP/1.1 200"));
        t.join().unwrap();
    }

    #[test]
    fn a_dropped_connection_is_tried_again_and_a_refusal_is_not() {
        use std::cell::Cell;
        let quick = Duration::from_millis(0);
        // Reset on the first try, accepted on the next (FW 11.60, #609).
        let n = Cell::new(0);
        let r = with_retries(3, quick, || {
            n.set(n.get() + 1);
            if n.get() == 1 {
                bail!("reading the console's reply: connection reset by peer (os error 10054)")
            }
            Ok(7)
        });
        assert_eq!((r.unwrap(), n.get()), (7, 2));
        // A refusal is the console's answer: never tried again.
        let n = Cell::new(0);
        let r: Result<()> = with_retries(3, quick, || {
            n.set(n.get() + 1);
            bail!("registration failed (HTTP 403): the PIN is wrong (reason 80108b09)")
        });
        assert_eq!(n.get(), 1);
        assert!(r
            .unwrap_err()
            .to_string()
            .starts_with("registration failed"));
        // Dropped every time: three tries, then a plain next step.
        let n = Cell::new(0);
        let r: Result<()> = with_retries(3, quick, || {
            n.set(n.get() + 1);
            bail!("connecting to 192.0.2.1:9295: connection timed out")
        });
        assert_eq!(n.get(), 3);
        let m = r.unwrap_err().to_string();
        assert!(
            m.contains("3 times") && m.contains("Press Pair again"),
            "{m}"
        );
    }

    #[test]
    fn a_console_that_hangs_up_without_answering_is_tried_again() {
        let quick = Duration::from_millis(0);
        let n = std::cell::Cell::new(0);
        let r = with_retries(3, quick, || {
            n.set(n.get() + 1);
            if n.get() == 1 {
                return split_http(b"").map(|_| 0);
            }
            Ok(7)
        });
        assert_eq!((r.unwrap(), n.get()), (7, 2));
    }

    #[test]
    fn remote_play_not_answering_is_said_with_its_two_causes_and_not_retried() {
        // A refused port or an unanswered search is not a dropped connection: no retry.
        let quick = Duration::from_millis(0);
        let n = std::cell::Cell::new(0);
        let r: Result<()> = with_retries(3, quick, || {
            n.set(n.get() + 1);
            Err(NotAnswering {
                detail: "192.0.2.1:9295 refused the connection: Connection refused (os error 111)"
                    .into(),
            }
            .into())
        });
        assert_eq!(n.get(), 1);
        let e = r.unwrap_err();
        assert!(e.downcast_ref::<NotAnswering>().is_some());
        // The helper's pairing: Remote Play must be on.
        let m = e.to_string();
        assert!(
            m.contains("Enable Remote Play") && m.contains("os error 111"),
            "{m}"
        );
        // A typed PIN: also where the PIN must come from, and that other tools' do not work.
        let m = pin_not_answering("no answer to the search on 192.0.2.1:9295").to_string();
        for want in [
            "Enable Remote Play",
            "Link Device",
            "left open while you pair",
            "LinkDEV",
            "192.0.2.1:9295",
        ] {
            assert!(m.contains(want), "{want}: {m}");
        }
    }

    #[test]
    fn the_pin_is_eight_digits_as_the_ps5_shows_them() {
        assert_eq!(parse_manual_pin("12345678").unwrap(), 12345678);
        assert_eq!(parse_manual_pin(" 1234 5678 ").unwrap(), 12345678);
        assert_eq!(parse_manual_pin("0123-4567").unwrap(), 1234567);
        for bad in ["1234567", "123456789", "1234abcd", ""] {
            let e = parse_manual_pin(bad).unwrap_err().to_string();
            assert!(e.contains("Link Device"), "{bad}: {e}");
        }
    }

    #[test]
    fn a_manual_pin_needs_an_account_and_is_checked_before_any_network() {
        // Both fail before a socket opens (the host would not resolve).
        let e = pair_with_pin("no-such-host.invalid", "AAAAAAAAAAE=", "123").unwrap_err();
        assert!(e.to_string().contains("8 digits"), "{e}");
        let e = pair_with_pin("no-such-host.invalid", " ", "12345678").unwrap_err();
        assert!(e.to_string().contains("account ID"), "{e}");
        let e = pair_with_pin("no-such-host.invalid", "AAAA", "12345678").unwrap_err();
        assert!(e.to_string().contains("8 bytes"), "{e}");
    }

    #[test]
    fn a_typed_pin_builds_the_same_request_as_a_helper_pin() {
        // The registration body is the helper path's, keyed on the typed PIN (the PIN
        // seeds the AES key the request and the reply are encrypted with).
        let nonce = [4u8; NONCE_LEN];
        let typed = build_request_body(
            "AAAAAAAAAAE=",
            parse_manual_pin("0012 3456").unwrap(),
            &nonce,
        );
        let helper = build_request_body("AAAAAAAAAAE=", 123456, &nonce);
        assert_eq!(typed.body, helper.body);
        assert_eq!(typed.seed, helper.seed);
        let other = build_request_body("AAAAAAAAAAE=", 123457, &nonce);
        assert_ne!(other.seed, typed.seed);
    }
}
