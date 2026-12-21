//! A test guest for Play Together (rooms and viewers), run by this engine for a local script or
//! agent: it joins a room the way a guest's page or app does, and says what it got. With it an
//! agent can host a room on one console and test joining, watching, the seat ask and a player's
//! pad alone, with no friend at another screen.
//!
//! * `POST /api/join/test-guest {link | engine + (invite | code), role?: "player" | "viewer",
//!   name?, seat_ask?, pad?: [{buttons, hold_ms}], stay_s?, read_kbps?}` starts one and answers
//!   its report (`read_kbps`: it reads the pictures no faster, a player on a slow link).
//!   `link` is the invite link as together_invite gives it: the home network's
//!   (`http://<host>:<port>/join#i=<key>`) goes straight to that engine's guest socket
//!   (`/api/join/ws`, join.rs); the internet one (`…/join/#room=…&k=…&fp=…&hub=…`) goes through
//!   this engine's own bridge (`/api/join/bridge`, join_net/bridge.rs), which joins the room on
//!   the hub and connects to the host peer to peer over WebRTC, as PS5Upload Play does. No relay.
//!   A Rooms link (`…/join/#lobby=…&hub=…&via=rooms`, what the public Rooms list and the website's
//!   Rooms page open) knocks on the room's lobby through the same bridge (v2), as a guest who
//!   found the room in the list: the host is asked (`stage` "asking" until they answer), and once
//!   let in the hello resumes the seat the knock got. A room with a password is not supported
//!   (`why` "password").
//! * `GET /api/join/test-guest?id=` its report (no `id`: every one kept);
//!   `POST /api/join/test-guest/act {id, seat_ask?, pad?, leave?, notice?, chat?, mic?,
//!   voice_frames?}` acts on a running one. Chat and voice (Play Rooms, join_comms.rs):
//!   `notice: true` accepts the responsibility notice (sends `{"notice": 1}`), `chat` is
//!   `{"quick": 1-16}` or `{"text": "…"}`, `mic` is "on" / "off" / "ptt_down" / "ptt_up", and
//!   `voice_frames: n` sends n 20 ms voice frames (a few bytes of silence-coded Opus: the engine
//!   forwards frames untouched, so this tests the path, not the sound). The report's `comms`
//!   says what came back: the room's chat and voice state, chat lines, refusals, voice bundles;
//!   `POST /api/join/test-guest/stop {id}` leaves (`{"leave": 1}`) and closes.
//!
//! The report: `stage` (connecting, bridging, asking, joined, refused, ended), `why`, `role`,
//! `player`, `path` (lan or internet, and the bridge's own words), `frames`, `keyframes`,
//! `audio_frames`, `first_frame_ms` (after joining), `fps`, `max_gap_ms` between pictures,
//! `rtt_ms` (its own pings: last, min, avg), the `seat_ask` answers, `pad_sent`, `bye`, and the
//! last `status` the host sent. Never the invite key, the token or a password.
//!
//! This computer only (as the Remote Play automation routes, `vinput_api::local_allowed`). At most
//! [`MAX_RUNNING`] at once; each leaves by itself after `stay_s` (at most [`MAX_STAY`]).

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{ConnectInfo, Query};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMsg;

/// Test guests running at once.
const MAX_RUNNING: usize = 4;
/// Finished ones kept for their report.
const MAX_KEPT: usize = 8;
const DEFAULT_STAY: Duration = Duration::from_secs(120);
const MAX_STAY: Duration = Duration::from_secs(900);
/// Connecting, and the bridge's try (its own limit is 15 s).
const CONNECT_WAIT: Duration = Duration::from_secs(10);
const BRIDGE_WAIT: Duration = Duration::from_secs(25);
/// How long a knock on a listed room waits for the host to answer the ask.
const KNOCK_WAIT: Duration = Duration::from_secs(90);
/// Its own pings, for the round trip.
const PING_EVERY: Duration = Duration::from_secs(1);
/// Seat-ask answers and other events kept.
const EVENTS_KEPT: usize = 40;
/// Pad steps in one ask, and a press's longest hold.
const MAX_PAD_STEPS: usize = 40;
const MAX_HOLD_MS: u64 = 5000;
/// A pad frame's kind (join.rs `KIND_PAD`).
const KIND_PAD: u8 = 1;
/// While a press is held, the frame goes again this often.
const PAD_REPEAT: Duration = Duration::from_millis(50);

const BUTTONS: [(&str, u32); 16] = {
    use ps5upload_core::vpad::app_button as b;
    [
        ("cross", b::CROSS),
        ("circle", b::CIRCLE),
        ("square", b::SQUARE),
        ("triangle", b::TRIANGLE),
        ("left", b::LEFT),
        ("right", b::RIGHT),
        ("up", b::UP),
        ("down", b::DOWN),
        ("l1", b::L1),
        ("r1", b::R1),
        ("l3", b::L3),
        ("r3", b::R3),
        ("options", b::OPTIONS),
        ("create", b::SHARE),
        ("touchpad", b::TOUCHPAD),
        ("ps", b::PS),
    ]
};

// ── Where to join ───────────────────────────────────────────────────────────────────────────────

/// Where the test guest goes, from the link or the parts.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Target {
    /// Straight to a host engine's guest socket.
    Lan { ws_url: String, door: Door },
    /// Through this engine's bridge, to an internet room.
    Internet {
        room: String,
        fp: String,
        hub: Option<String>,
        invite: String,
    },
    /// Through this engine's bridge, knocking on a listed room's lobby (`via`: how it was found).
    Lobby {
        lobby: String,
        hub: Option<String>,
        via: String,
    },
}

/// How the hello gets in.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Door {
    Invite(String),
    Code(String),
    /// The seat a let-in knock holds (its token).
    Resume(String),
}

/// The fields after `#` (or `?`) of a link, decoded.
fn link_fields(link: &str) -> HashMap<String, String> {
    let tail = link
        .split_once('#')
        .map(|(_, t)| t)
        .or_else(|| link.split_once('?').map(|(_, t)| t))
        .unwrap_or("");
    tail.split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (k.to_string(), percent_decode(v)))
        .collect()
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(n) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(n);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `http(s)://host:port/…` → `ws(s)://host:port/api/join/ws`.
fn guest_socket_of(origin: &str) -> Result<String, &'static str> {
    let origin = origin.trim();
    let (scheme, rest) = if let Some(r) = origin.strip_prefix("http://") {
        ("ws", r)
    } else if let Some(r) = origin.strip_prefix("https://") {
        ("wss", r)
    } else if let Some(r) = origin.strip_prefix("ws://") {
        ("ws", r)
    } else if let Some(r) = origin.strip_prefix("wss://") {
        ("wss", r)
    } else {
        return Err("bad_link");
    };
    let authority = rest.split(['/', '#', '?']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains(char::is_whitespace) {
        return Err("bad_link");
    }
    Ok(format!("{scheme}://{authority}/api/join/ws"))
}

/// Reads where to go: a link, or an engine with an invite key or a code.
pub(crate) fn target_of(
    link: Option<&str>,
    engine: Option<&str>,
    invite: Option<&str>,
    code: Option<&str>,
) -> Result<Target, &'static str> {
    if let Some(link) = link.map(str::trim).filter(|l| !l.is_empty()) {
        let f = link_fields(link);
        if let Some(lobby) = f.get("lobby") {
            let ok = (16..=32).contains(&lobby.len())
                && lobby
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            if !ok {
                return Err("bad_link");
            }
            let via = match f.get("via").map(String::as_str) {
                None | Some("rooms") => "rooms",
                Some("friends") => "friends",
                Some(_) => return Err("bad_link"),
            };
            return Ok(Target::Lobby {
                lobby: lobby.clone(),
                hub: f.get("hub").cloned(),
                via: via.into(),
            });
        }
        if let (Some(room), Some(fp), Some(k)) = (f.get("room"), f.get("fp"), f.get("k")) {
            return Ok(Target::Internet {
                room: room.clone(),
                fp: fp.clone(),
                hub: f.get("hub").cloned(),
                invite: k.clone(),
            });
        }
        let door = match (f.get("i"), f.get("c").or(f.get("code"))) {
            (Some(i), _) => Door::Invite(i.clone()),
            (None, Some(c)) => Door::Code(c.clone()),
            (None, None) => return Err("bad_link"),
        };
        return Ok(Target::Lan {
            ws_url: guest_socket_of(link)?,
            door,
        });
    }
    let engine = engine
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .ok_or("no_target")?;
    let door = match (
        invite.map(str::trim).filter(|s| !s.is_empty()),
        code.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (Some(i), _) => Door::Invite(i.to_string()),
        (None, Some(c)) => Door::Code(c.to_string()),
        (None, None) => return Err("no_door"),
    };
    let origin = if engine.contains("://") {
        engine.to_string()
    } else {
        format!("http://{engine}")
    };
    Ok(Target::Lan {
        ws_url: guest_socket_of(&origin)?,
        door,
    })
}

// ── What it saw ─────────────────────────────────────────────────────────────────────────────────

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Whether an access unit holds a keyframe (an IDR picture; for HEVC an IRAP one).
pub(crate) fn is_keyframe(au: &[u8], hevc: bool) -> bool {
    let mut i = 0;
    while i + 3 < au.len() {
        if au[i] == 0 && au[i + 1] == 0 && au[i + 2] == 1 {
            let h = au[i + 3];
            let key = if hevc {
                (16..=21).contains(&((h >> 1) & 0x3f))
            } else {
                h & 0x1f == 5
            };
            if key {
                return true;
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    false
}

/// A pad frame as the guest page writes it, with sticks at rest.
/// One voice frame up, as a speaker's page sends it (join_voice.rs): `[0x0A][seq u16 BE][level]`
/// then the Opus bytes. These are an Opus frame of silence (TOC 0xF8, a CELT 20 ms frame) with a
/// loud level, so the engine counts it as speech and forwards it; nobody plays it.
pub(crate) fn voice_frame(seq: u16) -> Vec<u8> {
    let mut f = vec![0x0A];
    f.extend_from_slice(&seq.to_be_bytes());
    f.push(200);
    f.extend_from_slice(&[0xF8, 0xFF, 0xFE]);
    f
}

pub(crate) fn pad_frame(seq: u32, buttons: u32) -> Vec<u8> {
    let mut b = vec![KIND_PAD];
    b.extend_from_slice(&seq.to_le_bytes());
    b.extend_from_slice(&buttons.to_le_bytes());
    b.extend_from_slice(&[128, 128, 128, 128, 0, 0]);
    b.push(0);
    b
}

/// One press for a player's pad.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Press {
    pub buttons: u32,
    pub hold_ms: u64,
}

pub(crate) fn presses_of(v: Option<&serde_json::Value>) -> Result<Vec<Press>, String> {
    let Some(v) = v.filter(|v| !v.is_null()) else {
        return Ok(Vec::new());
    };
    let list = v.as_array().ok_or("`pad` must be a list of presses.")?;
    if list.len() > MAX_PAD_STEPS {
        return Err(format!("`pad` takes at most {MAX_PAD_STEPS} presses."));
    }
    let mut out = Vec::new();
    for (i, p) in list.iter().enumerate() {
        let mut bits = 0;
        for name in p["buttons"].as_array().into_iter().flatten() {
            let found = name
                .as_str()
                .and_then(|n| BUTTONS.iter().find(|(b, _)| *b == n));
            match found {
                Some((_, bit)) => bits |= bit,
                None => return Err(format!("Press {}: {name} is not a button.", i + 1)),
            }
        }
        let hold_ms = p["hold_ms"].as_u64().unwrap_or(100).clamp(1, MAX_HOLD_MS);
        out.push(Press {
            buttons: bits,
            hold_ms,
        });
    }
    Ok(out)
}

/// What a test guest saw, as its report says it.
#[derive(Debug, Default)]
pub(crate) struct Seen {
    stage: String,
    why: Option<String>,
    path: serde_json::Value,
    role: Option<String>,
    player: Option<u64>,
    hevc: bool,
    joined_at: Option<Instant>,
    frames: u64,
    keyframes: u64,
    headers: u64,
    audio_frames: u64,
    video_bytes: u64,
    first_frame_ms: Option<u64>,
    first_frame_at: Option<Instant>,
    last_frame_at: Option<Instant>,
    max_gap_ms: u64,
    rtt_last: Option<f64>,
    rtt_min: Option<f64>,
    rtt_sum: f64,
    rtt_n: u64,
    seat_asks: Vec<serde_json::Value>,
    pad_sent: u64,
    bye: Option<String>,
    status: Option<serde_json::Value>,
    events: VecDeque<serde_json::Value>,
    ended_at: Option<Instant>,
    /// Play Rooms chat and voice as this guest got them (join_comms.rs).
    comms: Option<serde_json::Value>,
    chat_lines: VecDeque<serde_json::Value>,
    refusals: VecDeque<serde_json::Value>,
    voice_state: Option<serde_json::Value>,
    muted: Option<serde_json::Value>,
    voice_bundles: u64,
    voice_frames_heard: u64,
    voice_sent: u64,
    chat_sent: u64,
}

impl Seen {
    fn event(&mut self, v: serde_json::Value) {
        self.events.push_back(v);
        while self.events.len() > EVENTS_KEPT {
            self.events.pop_front();
        }
    }

    /// One text message from the host.
    pub(crate) fn text(&mut self, v: &serde_json::Value, now: Instant) {
        if let Some(stage) = v["stage"].as_str() {
            self.stage = stage.to_string();
            if let Some(why) = v["why"].as_str() {
                self.why = Some(why.to_string());
            }
            if stage == "joined" {
                self.joined_at = Some(now);
                self.role = v["role"]
                    .as_str()
                    .map(str::to_string)
                    .or(Some("player".into()));
                self.player = v["player"].as_u64();
                self.hevc = v["hevc"] == true;
            }
            self.event(serde_json::json!({"stage": stage, "why": v["why"], "role": v["role"]}));
        }
        if let Some(r) = v.get("role").filter(|r| r.is_object()) {
            self.role = r["role"].as_str().map(str::to_string);
            self.player = r["player"].as_u64();
            self.event(serde_json::json!({ "role": r }));
        }
        if let Some(a) = v.get("seat_ask") {
            self.seat_asks.push(a.clone());
            self.event(serde_json::json!({ "seat_ask": a }));
        }
        if let Some(p) = v.get("viewer").filter(|p| p.is_object()) {
            self.event(serde_json::json!({ "viewer": p }));
        }
        if let Some(b) = v["bye"].as_str() {
            self.bye = Some(b.to_string());
            self.event(serde_json::json!({ "bye": b }));
        }
        if let Some(t) = v["pong"].as_u64() {
            let rtt = now_ms().saturating_sub(t) as f64;
            self.rtt_last = Some(rtt);
            self.rtt_min = Some(self.rtt_min.map_or(rtt, |m| m.min(rtt)));
            self.rtt_sum += rtt;
            self.rtt_n += 1;
        }
        if let Some(s) = v.get("status") {
            let mut s = serde_json::json!({ "status": s, "room": v.get("room") });
            strip_secrets(&mut s);
            self.status = Some(s);
        }
        // Play Rooms chat and voice.
        if let Some(c) = v.get("comms").filter(|c| c.is_object()) {
            self.comms = Some(c.clone());
            self.event(serde_json::json!({ "comms": c }));
        }
        let line = |l: &serde_json::Value, lines: &mut VecDeque<serde_json::Value>| {
            lines.push_back(serde_json::json!({
                "from": l["from"], "player": l["player"], "host": l["host"],
                "quick": l["quick"], "text": l["text"], "x": l["x"],
            }));
            while lines.len() > EVENTS_KEPT {
                lines.pop_front();
            }
        };
        if let Some(l) = v.get("chat").filter(|l| l.is_object()) {
            line(l, &mut self.chat_lines);
        }
        if let Some(h) = v["chat_history"].as_array() {
            for l in h {
                line(l, &mut self.chat_lines);
            }
        }
        if let Some(r) = v.get("comms_refused") {
            self.refusals.push_back(r.clone());
            while self.refusals.len() > EVENTS_KEPT {
                self.refusals.pop_front();
            }
            self.event(serde_json::json!({ "comms_refused": r }));
        }
        if let Some(vs) = v.get("voice").filter(|vs| vs.is_object()) {
            if vs.get("people").is_some() || self.voice_state.is_none() {
                self.voice_state = Some(vs.clone());
            } else if let (Some(cur), Some(sp)) = (self.voice_state.as_mut(), vs.get("speaking")) {
                cur["speaking"] = sp.clone();
            }
        }
        if let Some(m) = v.get("muted").filter(|m| m.is_object()) {
            self.muted = Some(m.clone());
        }
    }

    /// One binary message from the host: the picture and sound as the watch party gets them.
    pub(crate) fn binary(&mut self, b: &[u8], now: Instant) {
        let Some((&kind, rest)) = b.split_first() else {
            return;
        };
        let au = match kind {
            0 => {
                self.headers += 1;
                return;
            }
            1 => rest,
            7 if rest.len() >= 8 => &rest[8..],
            4 => {
                self.audio_frames += 1;
                return;
            }
            // A Play Rooms voice bundle: [0x0B][n] then n frames (join_voice.rs).
            0x0B => {
                self.voice_bundles += 1;
                self.voice_frames_heard += u64::from(rest.first().copied().unwrap_or(0));
                return;
            }
            _ => return,
        };
        self.frames += 1;
        self.video_bytes += au.len() as u64;
        if is_keyframe(au, self.hevc) {
            self.keyframes += 1;
        }
        if self.first_frame_at.is_none() {
            self.first_frame_at = Some(now);
            self.first_frame_ms = self
                .joined_at
                .map(|j| now.duration_since(j).as_millis() as u64);
        }
        if let Some(last) = self.last_frame_at {
            self.max_gap_ms = self
                .max_gap_ms
                .max(now.duration_since(last).as_millis() as u64);
        }
        self.last_frame_at = Some(now);
    }

    pub(crate) fn report(&self, now: Instant) -> serde_json::Value {
        let fps = match (self.first_frame_at, self.last_frame_at) {
            (Some(a), Some(b)) if self.frames > 1 && b > a => {
                let s = b.duration_since(a).as_secs_f64();
                ((self.frames - 1) as f64 / s * 10.0).round() / 10.0
            }
            _ => 0.0,
        };
        let round = |x: f64| (x * 10.0).round() / 10.0;
        serde_json::json!({
            "stage": self.stage,
            "why": self.why,
            "path": self.path,
            "role": self.role,
            "player": self.player,
            "hevc": self.hevc,
            "frames": self.frames,
            "keyframes": self.keyframes,
            "video_headers": self.headers,
            "video_bytes": self.video_bytes,
            "audio_frames": self.audio_frames,
            "first_frame_ms": self.first_frame_ms,
            "fps": fps,
            "max_gap_ms": self.max_gap_ms,
            "last_frame_ms_ago": self.last_frame_at.map(|t| now.duration_since(t).as_millis() as u64),
            "rtt_ms": {
                "last": self.rtt_last.map(round),
                "min": self.rtt_min.map(round),
                "avg": (self.rtt_n > 0).then(|| round(self.rtt_sum / self.rtt_n as f64)),
                "count": self.rtt_n,
            },
            "seat_ask": self.seat_asks,
            "pad_sent": self.pad_sent,
            "bye": self.bye,
            "status": self.status,
            "events": self.events,
            "comms": {
                "state": self.comms,
                "chat_lines": self.chat_lines,
                "refused": self.refusals,
                "voice": self.voice_state,
                "muted": self.muted,
                "voice_bundles": self.voice_bundles,
                "voice_frames_heard": self.voice_frames_heard,
                "voice_sent": self.voice_sent,
                "chat_sent": self.chat_sent,
            },
        })
    }
}

/// Tokens and keys never leave in a report.
fn strip_secrets(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::Object(m) => {
            for k in [
                "token", "friend", "invite", "key", "pass", "password", "code",
            ] {
                m.remove(k);
            }
            for (_, x) in m.iter_mut() {
                strip_secrets(x);
            }
        }
        serde_json::Value::Array(a) => a.iter_mut().for_each(strip_secrets),
        _ => {}
    }
}

// ── Running ─────────────────────────────────────────────────────────────────────────────────────

enum Cmd {
    SeatAsk,
    Pad(Vec<Press>),
    /// A chat or voice message as a guest's page sends it (notice, chat, mic).
    Text(serde_json::Value),
    /// Voice frames to send, one every 20 ms.
    Voice(u32),
    Leave,
}

struct Running {
    id: u64,
    name: String,
    asked_role: &'static str,
    started: Instant,
    seen: Mutex<Seen>,
    cmd: mpsc::Sender<Cmd>,
}

impl Running {
    fn report(&self) -> serde_json::Value {
        let now = Instant::now();
        let seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        let mut r = seen.report(now);
        r["id"] = self.id.into();
        r["name"] = self.name.clone().into();
        r["asked_role"] = self.asked_role.into();
        r["running"] = seen.ended_at.is_none().into();
        r["elapsed_ms"] = (now.duration_since(self.started).as_millis() as u64).into();
        r
    }

    fn set(&self, f: impl FnOnce(&mut Seen)) {
        f(&mut self.seen.lock().unwrap_or_else(|e| e.into_inner()));
    }
}

static GUESTS: Mutex<Vec<Arc<Running>>> = Mutex::new(Vec::new());
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn find(id: u64) -> Option<Arc<Running>> {
    GUESTS.lock().ok()?.iter().find(|g| g.id == id).cloned()
}

fn is_running(g: &Running) -> bool {
    g.seen.lock().map(|s| s.ended_at.is_none()).unwrap_or(false)
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A random device id for the hello (16 bytes, base64url), so the host sees "Name · TAG".
fn device_id() -> String {
    use base64::Engine as _;
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

fn hello(door: &Door, name: &str, viewer: bool) -> serde_json::Value {
    let mut h = serde_json::json!({
        "name": name,
        "proto": 2,
        "device": device_id(),
        "caps": ["viewers", "ready"],
        "client": {"kind": "test", "app": "test-guest", "v": env!("CARGO_PKG_VERSION")},
    });
    match door {
        Door::Invite(k) => h["invite"] = k.clone().into(),
        Door::Code(c) => h["code"] = c.clone().into(),
        Door::Resume(t) => h["resume"] = t.clone().into(),
    }
    if viewer {
        h["role"] = "viewer".into();
    }
    serde_json::json!({ "hello": h })
}

async fn connect(url: &str) -> Result<Ws, String> {
    match tokio::time::timeout(CONNECT_WAIT, tokio_tungstenite::connect_async(url)).await {
        Ok(Ok((ws, _))) => Ok(ws),
        Ok(Err(e)) => Err(format!("connect_failed: {e}")),
        Err(_) => Err("connect_timeout".into()),
    }
}

/// Through the bridge: asks it for the room and waits for its channel to open.
async fn bridge(
    ws: &mut Ws,
    room: &str,
    fp: &str,
    hub: Option<&str>,
) -> Result<serde_json::Value, String> {
    let mut ask = serde_json::json!({"bridge": {"v": 1, "room": room, "fp": fp}});
    if let Some(h) = hub {
        ask["bridge"]["hub"] = h.into();
    }
    ws.send(WsMsg::Text(ask.to_string().into()))
        .await
        .map_err(|e| format!("bridge_send: {e}"))?;
    let deadline = tokio::time::Instant::now() + BRIDGE_WAIT;
    loop {
        let msg = tokio::time::timeout_at(deadline, ws.next())
            .await
            .map_err(|_| "bridge_timeout".to_string())?;
        let Some(Ok(WsMsg::Text(t))) = msg else {
            match msg {
                Some(Ok(_)) => continue,
                _ => return Err("bridge_closed".into()),
            }
        };
        let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap_or_default();
        match v["bridge"].as_str() {
            Some("open") => {
                return Ok(serde_json::json!({
                    "via": "bridge",
                    "path": v["path"],
                    "rtt_ms": v["rtt_ms"],
                }))
            }
            Some("failed") => {
                let why = v["why"].as_str().unwrap_or("failed");
                let reason = v["reason"]
                    .as_str()
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default();
                return Err(format!("bridge_{why}{reason}"));
            }
            _ => continue,
        }
    }
}

/// The knock a guest from the Rooms list makes (client/src/lib/room/knock.ts `knockHello`).
pub(crate) fn lobby_knock(via: &str, name: &str, viewer: bool) -> serde_json::Value {
    let mut k = serde_json::json!({
        "via": via,
        "name": name,
        "device": device_id(),
        "client": "test-guest",
        "ver": env!("CARGO_PKG_VERSION"),
        "proto": 2,
        "caps": ["viewers", "ready"],
    });
    if viewer {
        k["role"] = "viewer".into();
    }
    k
}

/// What one bridge message during a knock means for the test guest.
#[derive(Debug, PartialEq)]
pub(crate) enum KnockStep {
    /// Keep reading (with an event to keep, if any).
    Wait(Option<serde_json::Value>),
    /// Let in: the token the hello resumes with.
    Ok(String),
    /// Refused by the host or the room (the `why`).
    No(String),
    /// The bridge's channel is open (its path).
    Open(serde_json::Value),
    /// The bridge gave up.
    Failed(String),
}

/// Reads one message of the bridge while knocking.
pub(crate) fn knock_step(v: &serde_json::Value) -> KnockStep {
    match v["knock"].as_str() {
        Some("ok") => {
            return match v["token"].as_str().filter(|t| !t.is_empty()) {
                Some(t) => KnockStep::Ok(t.to_string()),
                None => KnockStep::Failed("no_token".into()),
            }
        }
        Some("no") => return KnockStep::No(v["why"].as_str().unwrap_or("no").to_string()),
        // A password: the test guest has none to seal.
        Some("challenge") => return KnockStep::No("password".into()),
        Some("wait") => return KnockStep::Wait(Some(serde_json::json!({"knock": "wait"}))),
        _ => {}
    }
    match v["bridge"].as_str() {
        Some("open") => KnockStep::Open(serde_json::json!({
            "via": "bridge",
            "lobby": true,
            "path": v["path"],
            "rtt_ms": v["rtt_ms"],
        })),
        Some("failed") => {
            let why = v["why"].as_str().unwrap_or("failed");
            let reason = v["reason"]
                .as_str()
                .map(|r| format!(" ({r})"))
                .unwrap_or_default();
            KnockStep::Failed(format!("bridge_{why}{reason}"))
        }
        _ => KnockStep::Wait(None),
    }
}

/// Through the bridge to a listed room: knocks, waits for the host, then for the channel. The
/// token of the let-in knock and the path.
async fn bridge_lobby(
    g: &Running,
    ws: &mut Ws,
    lobby: &str,
    hub: Option<&str>,
    knock: serde_json::Value,
) -> Result<(String, serde_json::Value), String> {
    let mut ask = serde_json::json!({"bridge": {"v": 2, "lobby": lobby, "knock": knock}});
    if let Some(h) = hub {
        ask["bridge"]["hub"] = h.into();
    }
    ws.send(WsMsg::Text(ask.to_string().into()))
        .await
        .map_err(|e| format!("bridge_send: {e}"))?;
    // The host may take a while to answer the ask (the bridge's own limit applies too).
    let deadline = tokio::time::Instant::now() + BRIDGE_WAIT + KNOCK_WAIT;
    let mut token: Option<String> = None;
    loop {
        let msg = tokio::time::timeout_at(deadline, ws.next())
            .await
            .map_err(|_| "bridge_timeout".to_string())?;
        let Some(Ok(WsMsg::Text(t))) = msg else {
            match msg {
                Some(Ok(_)) => continue,
                _ => return Err("bridge_closed".into()),
            }
        };
        let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap_or_default();
        match knock_step(&v) {
            KnockStep::Wait(ev) => {
                if let Some(ev) = ev {
                    g.set(|s| {
                        s.stage = "asking".into();
                        s.event(ev);
                    });
                }
            }
            KnockStep::Ok(t) => {
                g.set(|s| s.event(serde_json::json!({"knock": "ok"})));
                token = Some(t);
            }
            KnockStep::No(why) => {
                g.set(|s| {
                    s.stage = "refused".into();
                    s.why = Some(why.clone());
                });
                return Err(why);
            }
            KnockStep::Open(path) => {
                return match token {
                    Some(t) => Ok((t, path)),
                    None => Err("open_without_ok".into()),
                }
            }
            KnockStep::Failed(why) => return Err(why),
        }
    }
}

struct Plan {
    target: Target,
    name: String,
    viewer: bool,
    seat_ask: bool,
    pad: Vec<Press>,
    stay: Duration,
    bridge_url: String,
    read_kbps: Option<u32>,
}

async fn run(g: Arc<Running>, plan: Plan, mut cmds: mpsc::Receiver<Cmd>) {
    let outcome = run_inner(&g, plan, &mut cmds).await;
    g.set(|s| {
        if let Err(e) = outcome {
            if s.stage != "refused" {
                s.why = Some(e);
            }
        }
        if s.stage != "refused" {
            s.stage = "ended".into();
        }
        s.ended_at = Some(Instant::now());
    });
    crate::log_at!(Info, "join", "test guest {} ended", g.id);
}

async fn run_inner(g: &Running, plan: Plan, cmds: &mut mpsc::Receiver<Cmd>) -> Result<(), String> {
    let (mut ws, door) = match &plan.target {
        Target::Lan { ws_url, door } => {
            g.set(|s| {
                s.stage = "connecting".into();
                s.path = serde_json::json!({"via": "lan"});
            });
            (connect(ws_url).await?, door.clone())
        }
        Target::Internet {
            room,
            fp,
            hub,
            invite,
        } => {
            g.set(|s| s.stage = "bridging".into());
            let mut ws = connect(&plan.bridge_url).await?;
            let path = bridge(&mut ws, room, fp, hub.as_deref()).await?;
            g.set(|s| s.path = path);
            (ws, Door::Invite(invite.clone()))
        }
        Target::Lobby { lobby, hub, via } => {
            g.set(|s| s.stage = "bridging".into());
            let mut ws = connect(&plan.bridge_url).await?;
            let knock = lobby_knock(via, &plan.name, plan.viewer);
            let (token, path) = bridge_lobby(g, &mut ws, lobby, hub.as_deref(), knock).await?;
            g.set(|s| s.path = path);
            (ws, Door::Resume(token))
        }
    };
    ws.send(WsMsg::Text(
        hello(&door, &plan.name, plan.viewer).to_string().into(),
    ))
    .await
    .map_err(|e| format!("send: {e}"))?;
    g.set(|s| s.stage = "asking".into());

    let leave_at = tokio::time::Instant::now() + plan.stay;
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut seq: u32 = 0;
    let mut pending_seat_ask = plan.seat_ask;
    let mut voice_left: u32 = 0;
    let mut voice_seq: u16 = 0;
    // Paced from when the voice starts, never a burst of the ticks missed while idle: the
    // engine refuses a speaker past 25 frames at once (join_voice::FRAMES_BURST).
    let mut voice_tick = tokio::time::interval(Duration::from_millis(20));
    voice_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut pending_pad: VecDeque<Press> = plan.pad.into();
    // A press being held: its buttons and when it lets go.
    let mut held: Option<(u32, tokio::time::Instant)> = None;
    let mut repeat = tokio::time::interval(PAD_REPEAT);
    repeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let joined = g.seen.lock().map(|s| s.stage == "joined").unwrap_or(false);
        if joined && pending_seat_ask {
            pending_seat_ask = false;
            ws.send(WsMsg::Text(r#"{"seat_ask":true}"#.into()))
                .await
                .map_err(|e| format!("send: {e}"))?;
        }
        if joined && held.is_none() {
            if let Some(p) = pending_pad.pop_front() {
                seq = seq.wrapping_add(1);
                ws.send(WsMsg::Binary(pad_frame(seq, p.buttons).into()))
                    .await
                    .map_err(|e| format!("send: {e}"))?;
                g.set(|s| s.pad_sent += 1);
                held = Some((
                    p.buttons,
                    tokio::time::Instant::now() + Duration::from_millis(p.hold_ms),
                ));
                // The next repeat a full period from now, not a backlog of missed ones.
                repeat.reset();
            }
        }
        tokio::select! {
            msg = ws.next() => match msg {
                Some(Ok(WsMsg::Text(t))) => {
                    let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap_or_default();
                    let now = Instant::now();
                    g.set(|s| s.text(&v, now));
                    let (stage, bye) = g.seen.lock().map(|s| (s.stage.clone(), s.bye.clone())).unwrap_or_default();
                    if stage == "refused" {
                        return Ok(());
                    }
                    if bye.is_some() {
                        return Ok(());
                    }
                }
                Some(Ok(WsMsg::Binary(b))) => {
                    let now = Instant::now();
                    g.set(|s| s.binary(&b, now));
                    // A slow link: the next read waits as long as this one would take on it.
                    if let Some(k) = plan.read_kbps.filter(|&k| k > 0) {
                        let ms = (b.len() as u64 * 8).div_ceil(k as u64);
                        tokio::time::sleep(Duration::from_millis(ms.min(2000))).await;
                    }
                }
                Some(Ok(WsMsg::Close(_))) | None => return Err("closed_by_host".into()),
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(format!("socket: {e}")),
            },
            _ = ping.tick() => {
                let p = serde_json::json!({"ping": now_ms()});
                ws.send(WsMsg::Text(p.to_string().into())).await.map_err(|e| format!("send: {e}"))?;
            }
            _ = voice_tick.tick(), if voice_left > 0 => {
                voice_left -= 1;
                voice_seq = voice_seq.wrapping_add(1);
                ws.send(WsMsg::Binary(voice_frame(voice_seq).into())).await.map_err(|e| format!("send: {e}"))?;
                g.set(|s| s.voice_sent += 1);
            }
            _ = repeat.tick(), if held.is_some() => {
                let (buttons, until) = held.expect("guarded");
                seq = seq.wrapping_add(1);
                let now = tokio::time::Instant::now();
                let frame = if now >= until { held = None; pad_frame(seq, 0) } else { pad_frame(seq, buttons) };
                ws.send(WsMsg::Binary(frame.into())).await.map_err(|e| format!("send: {e}"))?;
                g.set(|s| s.pad_sent += 1);
            }
            cmd = cmds.recv() => match cmd {
                Some(Cmd::SeatAsk) => pending_seat_ask = true,
                Some(Cmd::Pad(p)) => pending_pad.extend(p),
                Some(Cmd::Text(v)) => {
                    let chat = v.get("chat").is_some();
                    ws.send(WsMsg::Text(v.to_string().into())).await.map_err(|e| format!("send: {e}"))?;
                    if chat {
                        g.set(|s| s.chat_sent += 1);
                    }
                }
                Some(Cmd::Voice(n)) => {
                    if voice_left == 0 {
                        voice_tick.reset();
                    }
                    voice_left = voice_left.saturating_add(n);
                }
                Some(Cmd::Leave) | None => {
                    let _ = ws.send(WsMsg::Text(r#"{"leave":1}"#.into())).await;
                    let _ = ws.close(None).await;
                    g.set(|s| s.why = Some("left".into()));
                    return Ok(());
                }
            },
            _ = tokio::time::sleep_until(leave_at) => {
                let _ = ws.send(WsMsg::Text(r#"{"leave":1}"#.into())).await;
                let _ = ws.close(None).await;
                g.set(|s| s.why = Some("stay_over".into()));
                return Ok(());
            }
        }
    }
}

// ── Routes ──────────────────────────────────────────────────────────────────────────────────────

fn fail(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({"error": code, "message": message})),
    )
        .into_response()
}

fn local_only(peer: &std::net::SocketAddr, headers: &HeaderMap) -> Option<Response> {
    if !crate::vinput_api::host_is_local(headers) {
        return Some(crate::vinput_api::host_not_local(headers));
    }
    (!crate::vinput_api::local_allowed(peer.ip()))
        .then(|| fail(StatusCode::FORBIDDEN, "local_only", "This computer only."))
}

/// This engine's own bridge, on the port the request came in on (loopback).
fn bridge_url(headers: &HeaderMap) -> String {
    let port = headers
        .get(axum::http::header::HOST)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.rsplit_once(':'))
        .and_then(|(_, p)| p.parse::<u16>().ok())
        .unwrap_or_else(|| {
            std::env::var("PS5UPLOAD_ENGINE_PORT")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(19113)
        });
    format!("ws://127.0.0.1:{port}/api/join/bridge")
}

#[derive(Debug, Default, serde::Deserialize)]
pub struct TestGuestStart {
    #[serde(default)]
    link: Option<String>,
    #[serde(default)]
    engine: Option<String>,
    #[serde(default)]
    invite: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    seat_ask: bool,
    #[serde(default)]
    pad: Option<serde_json::Value>,
    #[serde(default)]
    stay_s: Option<u64>,
    /// Reads the pictures no faster than this (kbit/s): a player whose link can't carry the
    /// stream, so the host's side falls behind it (13.1.52: the PS5 is asked for a lighter
    /// picture then). None: as fast as they come.
    #[serde(default)]
    read_kbps: Option<u32>,
}

/// `POST /api/join/test-guest`.
pub async fn start(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<TestGuestStart>,
) -> Response {
    if let Some(r) = local_only(&peer, &headers) {
        return r;
    }
    let target = match target_of(
        b.link.as_deref(),
        b.engine.as_deref(),
        b.invite.as_deref(),
        b.code.as_deref(),
    ) {
        Ok(t) => t,
        Err(code) => {
            let message = match code {
                "no_door" => "With `engine`, pass `invite` (the link's key) or `code`.",
                "no_target" => "Pass `link` (from together_invite) or `engine` with `invite` or `code`.",
                _ => "The link is not a Play Together invite or room: http(s)://…/join#i=…, …#room=…&k=…&fp=… or …#lobby=…&hub=….",
            };
            return fail(StatusCode::BAD_REQUEST, code, message);
        }
    };
    let viewer = match b.role.as_deref() {
        None | Some("player") => false,
        Some("viewer") => true,
        Some(_) => {
            return fail(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "`role` is player or viewer.",
            )
        }
    };
    let pad = match presses_of(b.pad.as_ref()) {
        Ok(p) => p,
        Err(m) => return fail(StatusCode::BAD_REQUEST, "bad_request", &m),
    };
    if viewer && !pad.is_empty() {
        return fail(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "A viewer has no controller: `pad` is for a player.",
        );
    }
    let name: String = b
        .name
        .as_deref()
        .unwrap_or("Test guest")
        .chars()
        .filter(|c| !c.is_control())
        .take(32)
        .collect();
    let stay = b
        .stay_s
        .map(Duration::from_secs)
        .unwrap_or(DEFAULT_STAY)
        .clamp(Duration::from_secs(5), MAX_STAY);
    let (tx, rx) = mpsc::channel(16);
    let g = Arc::new(Running {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        name: name.clone(),
        asked_role: if viewer { "viewer" } else { "player" },
        started: Instant::now(),
        seen: Mutex::new(Seen {
            stage: "connecting".into(),
            ..Seen::default()
        }),
        cmd: tx,
    });
    {
        let Ok(mut all) = GUESTS.lock() else {
            return fail(StatusCode::INTERNAL_SERVER_ERROR, "internal", "");
        };
        if all.iter().filter(|g| is_running(g)).count() >= MAX_RUNNING {
            return fail(
                StatusCode::TOO_MANY_REQUESTS,
                "busy",
                "Four test guests run already: stop one first.",
            );
        }
        // Keep the newest finished ones only.
        let mut finished = all.iter().filter(|g| !is_running(g)).count();
        all.retain(|g| {
            if finished >= MAX_KEPT && !is_running(g) {
                finished -= 1;
                false
            } else {
                true
            }
        });
        all.push(g.clone());
    }
    let plan = Plan {
        target,
        name,
        viewer,
        seat_ask: b.seat_ask,
        pad,
        stay,
        bridge_url: bridge_url(&headers),
        read_kbps: b.read_kbps,
    };
    crate::log_at!(Info, "join", "test guest {} starting", g.id);
    tokio::spawn(run(g.clone(), plan, rx));
    // A moment for the first answer, so the report already says something.
    tokio::time::sleep(Duration::from_millis(300)).await;
    Json(g.report()).into_response()
}

#[derive(Debug, Default, serde::Deserialize)]
pub struct TestGuestQuery {
    #[serde(default)]
    id: Option<u64>,
}

/// `GET /api/join/test-guest`.
pub async fn status(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<TestGuestQuery>,
) -> Response {
    if let Some(r) = local_only(&peer, &headers) {
        return r;
    }
    match q.id {
        Some(id) => match find(id) {
            Some(g) => Json(g.report()).into_response(),
            None => fail(
                StatusCode::NOT_FOUND,
                "no_guest",
                "No test guest has that id.",
            ),
        },
        None => {
            let all: Vec<serde_json::Value> = GUESTS
                .lock()
                .map(|a| a.iter().map(|g| g.report()).collect())
                .unwrap_or_default();
            Json(serde_json::json!({ "guests": all })).into_response()
        }
    }
}

#[derive(Debug, Default, serde::Deserialize)]
pub struct TestGuestAct {
    id: u64,
    #[serde(default)]
    seat_ask: bool,
    #[serde(default)]
    pad: Option<serde_json::Value>,
    #[serde(default)]
    leave: bool,
    /// Accept the responsibility notice (chat and voice need it).
    #[serde(default)]
    notice: bool,
    /// `{"quick": 1-16}` or `{"text": "…"}`.
    #[serde(default)]
    chat: Option<serde_json::Value>,
    /// "on" | "off" | "ptt_down" | "ptt_up".
    #[serde(default)]
    mic: Option<String>,
    /// Voice frames to send (20 ms each), at most 500.
    #[serde(default)]
    voice_frames: u32,
}

/// A chat line as a guest page sends it, checked: a quick message 1-16 or text up to 140 chars.
pub(crate) fn chat_msg(v: &serde_json::Value) -> Result<serde_json::Value, String> {
    if let Some(q) = v["quick"].as_u64() {
        if (1..=16).contains(&q) {
            return Ok(serde_json::json!({"chat": {"quick": q}}));
        }
        return Err("chat.quick is 1 to 16".into());
    }
    match v["text"].as_str() {
        Some(t) if !t.trim().is_empty() && t.chars().count() <= 140 => {
            Ok(serde_json::json!({"chat": {"text": t}}))
        }
        _ => Err("chat is {\"quick\": 1-16} or {\"text\": \"…\"} (up to 140 characters)".into()),
    }
}

/// `POST /api/join/test-guest/act`.
pub async fn act(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<TestGuestAct>,
) -> Response {
    if let Some(r) = local_only(&peer, &headers) {
        return r;
    }
    let Some(g) = find(b.id) else {
        return fail(
            StatusCode::NOT_FOUND,
            "no_guest",
            "No test guest has that id.",
        );
    };
    if !is_running(&g) {
        return fail(StatusCode::CONFLICT, "ended", "That test guest has ended.");
    }
    let pad = match presses_of(b.pad.as_ref()) {
        Ok(p) => p,
        Err(m) => return fail(StatusCode::BAD_REQUEST, "bad_request", &m),
    };
    let chat = match b.chat.as_ref().map(chat_msg).transpose() {
        Ok(c) => c,
        Err(m) => return fail(StatusCode::BAD_REQUEST, "bad_request", &m),
    };
    if let Some(m) = b.mic.as_deref() {
        if !matches!(m, "on" | "off" | "ptt_down" | "ptt_up") {
            return fail(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "mic is on, off, ptt_down or ptt_up",
            );
        }
    }
    if b.seat_ask {
        let _ = g.cmd.send(Cmd::SeatAsk).await;
    }
    if b.notice {
        let _ = g
            .cmd
            .send(Cmd::Text(
                serde_json::json!({ "notice": crate::join_comms::NOTICE_VERSION }),
            ))
            .await;
    }
    if let Some(m) = b.mic.as_deref() {
        let _ = g.cmd.send(Cmd::Text(serde_json::json!({ "mic": m }))).await;
    }
    if let Some(c) = chat {
        let _ = g.cmd.send(Cmd::Text(c)).await;
    }
    if b.voice_frames > 0 {
        let _ = g.cmd.send(Cmd::Voice(b.voice_frames.min(500))).await;
    }
    if !pad.is_empty() {
        let _ = g.cmd.send(Cmd::Pad(pad)).await;
    }
    if b.leave {
        let _ = g.cmd.send(Cmd::Leave).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    Json(g.report()).into_response()
}

#[derive(Debug, Default, serde::Deserialize)]
pub struct TestGuestStop {
    id: u64,
}

/// `POST /api/join/test-guest/stop`.
pub async fn stop(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<TestGuestStop>,
) -> Response {
    if let Some(r) = local_only(&peer, &headers) {
        return r;
    }
    let Some(g) = find(b.id) else {
        return fail(
            StatusCode::NOT_FOUND,
            "no_guest",
            "No test guest has that id.",
        );
    };
    let _ = g.cmd.send(Cmd::Leave).await;
    for _ in 0..30 {
        if !is_running(&g) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Json(g.report()).into_response()
}

#[cfg(test)]
mod tests {
    #[test]
    fn chat_and_voice_messages_are_the_ones_a_page_sends() {
        assert_eq!(
            chat_msg(&serde_json::json!({"quick": 3})).unwrap(),
            serde_json::json!({"chat": {"quick": 3}})
        );
        assert_eq!(
            chat_msg(&serde_json::json!({"text": "hi"})).unwrap(),
            serde_json::json!({"chat": {"text": "hi"}})
        );
        assert!(chat_msg(&serde_json::json!({"quick": 0})).is_err());
        assert!(chat_msg(&serde_json::json!({"quick": 17})).is_err());
        assert!(chat_msg(&serde_json::json!({"text": "  "})).is_err());
        assert!(chat_msg(&serde_json::json!({"text": "x".repeat(141)})).is_err());
        let f = voice_frame(0x0102);
        assert_eq!(&f[..4], &[0x0A, 0x01, 0x02, 200]);
        assert!(f.len() > 4);
    }

    #[test]
    fn a_guest_counts_chat_refusals_and_voice_it_gets() {
        let now = Instant::now();
        let mut s = Seen::default();
        s.text(&serde_json::json!({"comms": {"notice": 1, "accepted": false, "chat": "on", "voice": "open"}}), now);
        s.text(
            &serde_json::json!({"comms_refused": {"what": "chat", "why": "notice", "notice": 1}}),
            now,
        );
        s.text(&serde_json::json!({"chat": {"id": 1, "sid": 2, "from": "Ann", "host": true, "t": 1, "text": "hi"}}), now);
        s.binary(
            &[
                0x0B, 2, 1, 0, 1, 3, 0xF8, 0xFF, 0xFE, 2, 0, 1, 3, 0xF8, 0xFF, 0xFE,
            ],
            now,
        );
        let r = s.report(now);
        assert_eq!(r["comms"]["state"]["chat"], "on");
        assert_eq!(r["comms"]["refused"][0]["why"], "notice");
        assert_eq!(r["comms"]["chat_lines"][0]["text"], "hi");
        assert_eq!(r["comms"]["voice_bundles"], 1);
        assert_eq!(r["comms"]["voice_frames_heard"], 2);
    }

    use super::*;

    #[test]
    fn a_link_says_where_and_how_to_join() {
        assert_eq!(
            target_of(
                Some("http://192.168.1.5:19113/join#i=KEY123"),
                None,
                None,
                None
            ),
            Ok(Target::Lan {
                ws_url: "ws://192.168.1.5:19113/api/join/ws".into(),
                door: Door::Invite("KEY123".into())
            })
        );
        assert_eq!(
            target_of(
                Some("https://ps5upload.example/join/#room=R0&k=K1&fp=AA%3ABB&hub=hub.example"),
                None,
                None,
                None
            ),
            Ok(Target::Internet {
                room: "R0".into(),
                fp: "AA:BB".into(),
                hub: Some("hub.example".into()),
                invite: "K1".into()
            })
        );
        assert_eq!(
            target_of(None, Some("10.0.0.2:19113"), None, Some("AB-CD")),
            Ok(Target::Lan {
                ws_url: "ws://10.0.0.2:19113/api/join/ws".into(),
                door: Door::Code("AB-CD".into())
            })
        );
        assert_eq!(
            target_of(Some("ftp://x/join#i=1"), None, None, None),
            Err("bad_link")
        );
        assert_eq!(
            target_of(Some("http://x/join"), None, None, None),
            Err("bad_link")
        );
        assert_eq!(
            target_of(Some("http://u@x/join#i=1"), None, None, None),
            Err("bad_link")
        );
        // The Rooms list's link (client/src/join/roomFragment.ts).
        assert_eq!(
            target_of(
                Some("https://ps5upload.example/join/#lobby=Ab3dEf6hIj9kLm2nOp5qRs&hub=hub.example&via=rooms&n=Host&tag=40FE"),
                None,
                None,
                None
            ),
            Ok(Target::Lobby {
                lobby: "Ab3dEf6hIj9kLm2nOp5qRs".into(),
                hub: Some("hub.example".into()),
                via: "rooms".into()
            })
        );
        for bad in [
            "https://x/join/#lobby=short&hub=h",
            "https://x/join/#lobby=Ab3dEf6hIj9kLm2nOp5qRs&via=invite",
            "https://x/join/#lobby=Ab3dEf6hIj9kLm2nOp%2Fqrs",
        ] {
            assert_eq!(
                target_of(Some(bad), None, None, None),
                Err("bad_link"),
                "{bad}"
            );
        }
        assert_eq!(target_of(None, Some("x"), None, None), Err("no_door"));
        assert_eq!(target_of(None, None, Some("k"), None), Err("no_target"));
    }

    /// A knock from the Rooms list: the host's answers, then the bridge's.
    #[test]
    fn a_knock_reads_the_hosts_answers() {
        use serde_json::json;
        assert_eq!(
            knock_step(&json!({"knock": "wait"})),
            KnockStep::Wait(Some(json!({"knock": "wait"})))
        );
        assert_eq!(
            knock_step(&json!({"knock": "ok", "token": "T1", "fp": "AA"})),
            KnockStep::Ok("T1".into())
        );
        assert_eq!(
            knock_step(&json!({"knock": "ok"})),
            KnockStep::Failed("no_token".into())
        );
        assert_eq!(
            knock_step(&json!({"knock": "no", "why": "full"})),
            KnockStep::No("full".into())
        );
        assert_eq!(
            knock_step(&json!({"knock": "challenge", "c": "x", "pk": "y"})),
            KnockStep::No("password".into())
        );
        assert_eq!(
            knock_step(&json!({"bridge": "failed", "why": "refused"})),
            KnockStep::Failed("bridge_refused".into())
        );
        assert!(matches!(
            knock_step(&json!({"bridge": "open", "path": "lan"})),
            KnockStep::Open(_)
        ));
        assert_eq!(
            knock_step(&json!({"bridge": "connecting"})),
            KnockStep::Wait(None)
        );
        // What it knocks with: the Rooms way in, and a viewer says so.
        let k = lobby_knock("rooms", "Tester", true);
        assert_eq!(k["via"], "rooms");
        assert_eq!(k["name"], "Tester");
        assert_eq!(k["role"], "viewer");
        assert!(lobby_knock("rooms", "Tester", false).get("role").is_none());
        // Its hello resumes the seat and carries no invite.
        let h = hello(&Door::Resume("T1".into()), "Tester", false);
        assert_eq!(h["hello"]["resume"], "T1");
        assert!(h["hello"].get("invite").is_none());
    }

    #[test]
    fn keyframes_are_told_apart_in_both_codecs() {
        // H.264: SPS (7), PPS (8), IDR (5).
        assert!(is_keyframe(
            &[0, 0, 0, 1, 0x67, 1, 0, 0, 1, 0x68, 2, 0, 0, 1, 0x65, 3],
            false
        ));
        assert!(!is_keyframe(&[0, 0, 0, 1, 0x41, 9, 9], false));
        // HEVC: IDR_W_RADL is type 19 (0x26 >> 1); TRAIL_R is 1.
        assert!(is_keyframe(&[0, 0, 1, 0x26, 1, 7], true));
        assert!(!is_keyframe(&[0, 0, 1, 0x02, 1, 7], true));
        assert!(!is_keyframe(&[], false));
    }

    #[test]
    fn presses_take_button_names_and_bounded_holds() {
        let p = presses_of(Some(&serde_json::json!([
            {"buttons": ["cross", "up"], "hold_ms": 99_999},
            {"buttons": []},
        ])))
        .unwrap();
        use ps5upload_core::vpad::app_button as b;
        assert_eq!(
            p[0],
            Press {
                buttons: b::CROSS | b::UP,
                hold_ms: MAX_HOLD_MS
            }
        );
        assert_eq!(
            p[1],
            Press {
                buttons: 0,
                hold_ms: 100
            }
        );
        assert!(presses_of(Some(&serde_json::json!([{"buttons": ["jump"]}]))).is_err());
        assert!(presses_of(Some(&serde_json::json!("cross"))).is_err());
        assert!(presses_of(None).unwrap().is_empty());
        // The frame is the guest page's: kind, seq, buttons, sticks at rest, no touch.
        let f = pad_frame(7, b::CROSS);
        assert_eq!(f.len(), 1 + 4 + 4 + 6 + 1);
        assert_eq!(f[0], KIND_PAD);
        assert_eq!(&f[5..9], &b::CROSS.to_le_bytes());
    }

    #[test]
    fn what_it_saw_reads_back_without_secrets() {
        let t = Instant::now();
        let mut s = Seen::default();
        s.text(&serde_json::json!({"stage": "asking"}), t);
        s.text(
            &serde_json::json!({"stage": "joined", "role": "viewer", "player": 0, "token": "SECRET", "hevc": false}),
            t,
        );
        s.binary(&[0, 0, 0, 1, 0x67], t);
        s.binary(&[1, 0, 0, 0, 1, 0x65, 1], t + Duration::from_millis(40));
        s.binary(&[1, 0, 0, 0, 1, 0x41, 1], t + Duration::from_millis(80));
        s.binary(&[4, 1, 2], t);
        s.text(
            &serde_json::json!({"seat_ask": {"ok": false, "why": "full", "retry_s": 30}}),
            t,
        );
        s.text(
            &serde_json::json!({"status": {"role": "viewer", "token": "SECRET"}, "room": {"invite": {"key": "SECRET"}}}),
            t,
        );
        s.text(&serde_json::json!({"bye": "kicked"}), t);
        let r = s.report(t + Duration::from_millis(100));
        assert_eq!(r["stage"], "joined");
        assert_eq!(r["role"], "viewer");
        assert_eq!(r["player"], 0);
        assert_eq!(r["frames"], 2);
        assert_eq!(r["keyframes"], 1);
        assert_eq!(r["video_headers"], 1);
        assert_eq!(r["audio_frames"], 1);
        assert_eq!(r["max_gap_ms"], 40);
        assert_eq!(r["fps"], 25.0);
        assert_eq!(r["seat_ask"][0]["why"], "full");
        assert_eq!(r["bye"], "kicked");
        assert!(!r.to_string().contains("SECRET"), "{r}");
    }

    #[test]
    fn percent_decoding_keeps_odd_input_as_it_is() {
        assert_eq!(percent_decode("AA%3ABB"), "AA:BB");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
        assert_eq!(percent_decode("a+b"), "a+b");
    }
}
