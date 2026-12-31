//! Play Rooms (13.0.0; design: ps5upload-docs `2026-11-28-play-rooms-design.md`): today's Play
//! Together party for one console simply **is** "your room". This module holds the room's types,
//! rules and stores; join.rs (`Party`) owns the room's life and calls in here.
//!
//! * **Settings** ([`RoomCfg`], one set for every console like the rest of Play Together's): name,
//!   visibility (Private / Friends / Public), approvals, chat and voice modes (handed to
//!   join_comms.rs), viewers (how many may watch, 0-4; saved as `watchers`, the key 13.0 engines
//!   wrote), language, region, Nearby, what the preview shows. Saved as the optional `room` object of `play_together.json`, only the fields
//!   that differ from the defaults, read field by field (a 12.6 engine skips the key).
//! * **Secrets** ([`Secrets`], `play_room_secret.json`, mode 0600, never in a bug report): the
//!   password's hash, the lobby secret (the hub room for knocks) and the room key (P-256, sealed
//!   knocks: room_seal.rs). **Blocks** "on this computer" in `play_together_blocked.json` (0600):
//!   SHA-256 of the device tag, the name at the time, when; at most [`MAX_BLOCKS`].
//! * **Who may ask** ([`gate`]): the table of design 3.2 as one function, with the refusal words
//!   ([`Refusal`]) every surface shows the same way.
//! * **Wrong passwords** ([`PwTries`]): 5 per address/cid per 10 min then `locked_out` for 10 min;
//!   20 per room in 10 min pauses password knocks and tells the host.
//! * **Protocol and capabilities** ([`PROTO`], [`CAPS`]): in the hello, the card, the preview and
//!   the room push; peers two versions back are taken, features degrade by capability.
//! * **Chat and voice** live in join_comms.rs; the room keeps their modes with its settings and
//!   hands them over (`join_comms::set_modes`).

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::room_seal::{self, PwHash, RoomKey};

/// The rooms protocol (design 10.5): 1 = 12.6 Play Together (implicit, no `proto` field), 2 = 13.0
/// rooms. Each later protocol-changing release bumps it.
pub(crate) const PROTO: u32 = 2;
/// Peers this many versions back are still taken.
pub(crate) const PROTO_WINDOW: u32 = 2;
/// What this engine's rooms can do, in the hello answer, the card, the preview and the room push.
/// A feature is used only when both sides list it. `chat`/`voice`/`ready` are added by the modules
/// that serve them.
pub(crate) const CAPS: &[&str] = &[
    "rooms",
    "knock",
    "sealed",
    "preview",
    "seat_move",
    "watch",
    "hevc",
    "track",
    "ps5app",
    "names",
    "chat",
    "voice",
    "ready",
    "group",
    // 13.0.8: this engine admits viewers (`"role": "viewer"` in the hello or the knock). "watch"
    // above was listed by 13.0 engines that admitted none, so it promises nothing: a client
    // offers "Watch" only to a room that lists "viewers".
    "viewers",
];

/// The capabilities this engine says it has.
pub(crate) fn caps() -> Vec<String> {
    CAPS.iter().map(|s| s.to_string()).collect()
}

/// A peer that says protocol `p` (None: a 12.6 page or app, protocol 1) may play here.
pub(crate) fn proto_ok(p: Option<u32>) -> bool {
    proto_ok_at(p, PROTO)
}

/// [`proto_ok`] for an engine at protocol `current`.
pub(crate) fn proto_ok_at(p: Option<u32>, current: u32) -> bool {
    p.unwrap_or(1).saturating_add(PROTO_WINDOW) >= current
}

/// Most people in a room, the host included (the PS5 takes four controllers).
pub(crate) const SIZE_MAX: u8 = 4;
/// Wrong passwords per address/cid before it waits [`PW_LOCKOUT`].
pub(crate) const PW_TRIES: usize = 5;
pub(crate) const PW_WINDOW: Duration = Duration::from_secs(10 * 60);
pub(crate) const PW_LOCKOUT: Duration = Duration::from_secs(10 * 60);
/// Wrong passwords in one room within [`PW_WINDOW`] that pause password knocks for
/// [`PW_LOCKOUT`] (the host is told: "Many wrong passwords. Change it?").
pub(crate) const PW_ROOM_TRIES: usize = 20;
/// Blocks kept "on this computer".
pub(crate) const MAX_BLOCKS: usize = 256;
/// Viewers (people who watch and hear, with no player's seat) at most.
pub(crate) const VIEWERS_MAX: u8 = 16;
/// …and how many a room takes unless the host says otherwise.
pub(crate) const VIEWERS_DEFAULT: u8 = 2;
/// The 21 app languages a room may name.
pub(crate) const LANGS: [&str; 21] = [
    "ar", "bn", "de", "en", "es", "fa", "fr", "hi", "hu", "id", "it", "ja", "ko", "pl", "pt-BR",
    "ru", "th", "tr", "vi", "zh-CN", "zh-TW",
];
/// The coarse regions (design 3.1), as the hub spells them (ps5upload-hub PROTOCOL.md, Rooms).
pub(crate) const REGIONS: [&str; 12] = [
    "na-west",
    "na-east",
    "central-am",
    "south-am",
    "eu-west",
    "eu-east",
    "middle-east",
    "africa",
    "asia-south",
    "asia-east",
    "asia-se",
    "oceania",
];

// ── Settings ────────────────────────────────────────────────────────────────────────────────────

/// Who can see the room (asking paths are separate and never widened silently).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Visibility {
    /// Invite links, the room's code, Play again. In the list only as a locked summary.
    /// `"friends"` (13.0 to 13.1.9: a third visibility, now merged into this one) is read as
    /// Private, from saved settings and older apps alike.
    #[default]
    #[serde(alias = "friends")]
    Private,
    /// As Private, plus a card in Rooms (and people on the same network may ask).
    Public,
}

impl Visibility {
    pub(crate) fn word(self) -> &'static str {
        match self {
            Visibility::Private => "private",
            Visibility::Public => "public",
        }
    }
}

/// Room chat and voice modes are chat and voice's own (join_chat.rs, join_comms.rs): the room
/// keeps the host's choice with its settings and hands it to them (`join_comms::set_modes`).
pub(crate) use crate::join_chat::ChatMode;
pub(crate) use crate::join_comms::VoiceMode;

/// Who gets in without the host answering. The host always decides otherwise ("Ask me").
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Approval {
    /// People you've played with get in without asking. On (scenario audit). Only a friend pass
    /// the engine verified counts (join.rs `Entry::Again`), and only for a room already open.
    #[serde(default = "yes")]
    pub friends: bool,
    /// The password lets people in without asking (only with a password).
    #[serde(default)]
    pub password: bool,
    /// PS5s of this household (consoles this computer knows) get in without asking. Off.
    #[serde(default)]
    pub household: bool,
}

impl Default for Approval {
    fn default() -> Self {
        Approval {
            friends: true,
            password: false,
            household: false,
        }
    }
}

/// What the preview (Details before joining) shows: each line has a switch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PreviewShows {
    #[serde(default = "yes")]
    pub names: bool,
    #[serde(default = "yes")]
    pub pings: bool,
    #[serde(default = "yes")]
    pub stream: bool,
    #[serde(default = "yes")]
    pub time: bool,
    /// "Let people check their connection before asking": a real ping for public strangers over
    /// the internet (off: they see an estimate; friends and the home network always measure).
    #[serde(default)]
    pub check: bool,
}

impl Default for PreviewShows {
    fn default() -> Self {
        PreviewShows {
            names: true,
            pings: true,
            stream: true,
            time: true,
            check: false,
        }
    }
}

fn yes() -> bool {
    true
}

/// The room's settings (saved; no secrets: the password is in [`Secrets`]).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RoomCfg {
    /// None: "<host>'s room" (made from the host's name when shown).
    #[serde(default)]
    pub name: Option<String>,
    /// The host's own name in rooms ("Your name"), as guests and the card show it. None: the
    /// owner's name when the computer's name has one ("Sam's MacBook" is Sam), else this
    /// install's friendly name ([`host_player`]); never a raw machine name.
    #[serde(default)]
    pub player: Option<String>,
    #[serde(default)]
    pub visibility: Visibility,
    #[serde(default)]
    pub approval: Approval,
    /// None: by visibility (Public: quick; else on).
    #[serde(default)]
    pub chat: Option<ChatMode>,
    /// None: by visibility (Public: push-to-talk; else open mic allowed).
    #[serde(default)]
    pub voice: Option<VoiceMode>,
    /// None: by visibility (Public: on).
    #[serde(default)]
    pub start_muted: Option<bool>,
    /// Viewers at most (0-[`VIEWERS_MAX`]; 0: nobody may watch). Kept under the key 13.0 engines
    /// wrote (`watchers`, 0-2 then, and nothing admitted them), so an older saved file reads as
    /// it is and an older engine reading a newer one falls back to its default for 3 or 4.
    #[serde(default = "two", rename = "watchers")]
    pub viewers: u8,
    /// One of [`LANGS`]; None: any.
    #[serde(default)]
    pub lang: Option<String>,
    /// One of [`REGIONS`], "hidden", or None (from the time zone; only sent for Friends/Public).
    #[serde(default)]
    pub region: Option<String>,
    /// Show on this network (Nearby asks).
    #[serde(default = "yes")]
    pub nearby: bool,
    #[serde(default)]
    pub preview: PreviewShows,
    /// Show the game's cover, blurred, on the card in the Rooms list (room_art.rs).
    #[serde(default = "yes")]
    pub cover_art: bool,
    /// The first time Public was confirmed (design 5.1): the UI asks only once.
    #[serde(default)]
    pub public_ok: bool,
}

fn two() -> u8 {
    VIEWERS_DEFAULT
}

impl Default for RoomCfg {
    fn default() -> Self {
        RoomCfg {
            name: None,
            player: None,
            visibility: Visibility::Private,
            approval: Approval::default(),
            chat: None,
            voice: None,
            start_muted: None,
            viewers: VIEWERS_DEFAULT,
            lang: None,
            region: None,
            nearby: true,
            preview: PreviewShows::default(),
            cover_art: true,
            public_ok: false,
        }
    }
}

impl RoomCfg {
    pub(crate) fn chat(&self) -> ChatMode {
        self.chat.unwrap_or(match self.visibility {
            Visibility::Public => ChatMode::Quick,
            _ => ChatMode::On,
        })
    }

    pub(crate) fn voice(&self) -> VoiceMode {
        self.voice.unwrap_or(match self.visibility {
            Visibility::Public => VoiceMode::Ptt,
            _ => VoiceMode::Open,
        })
    }

    pub(crate) fn start_muted(&self) -> bool {
        self.start_muted
            .unwrap_or(self.visibility == Visibility::Public)
    }

    /// The room's name as shown: the saved one, else "<host>'s room".
    pub(crate) fn name_for(&self, host: &str) -> String {
        match &self.name {
            Some(n) => n.clone(),
            None => default_name(host),
        }
    }

    /// The `room` object to keep in `play_together.json`: only what differs from the defaults
    /// (None: nothing to keep).
    pub(crate) fn stored(&self) -> Option<Value> {
        let d = Value::Object(Default::default());
        let mine = serde_json::to_value(self).ok()?;
        let def = serde_json::to_value(RoomCfg::default()).ok()?;
        let (Value::Object(m), Value::Object(dm)) = (mine, def) else {
            return None;
        };
        let out: serde_json::Map<String, Value> = m
            .into_iter()
            .filter(|(k, v)| dm.get(k) != Some(v))
            .collect();
        (out != *d.as_object()?).then_some(Value::Object(out))
    }

    /// The saved `room` object, each field on its own (one that doesn't parse keeps its default).
    pub(crate) fn from_stored(v: Option<&Value>) -> RoomCfg {
        let mut c = RoomCfg::default();
        let Some(Value::Object(o)) = v else {
            return c;
        };
        fn f<T: serde::de::DeserializeOwned>(
            o: &serde_json::Map<String, Value>,
            k: &str,
        ) -> Option<T> {
            serde_json::from_value(o.get(k)?.clone()).ok()
        }
        if let Some(n) = f::<String>(o, "name").and_then(|n| room_name(&n).ok()) {
            c.name = Some(n);
        }
        c.player = f::<String>(o, "player").and_then(|n| player_name(&n).ok());
        if let Some(v) = f(o, "visibility") {
            c.visibility = v;
        }
        if let Some(v) = f(o, "approval") {
            c.approval = v;
        }
        c.chat = f(o, "chat");
        c.voice = f(o, "voice");
        c.start_muted = f(o, "start_muted");
        if let Some(w) = f::<u8>(o, "watchers").filter(|w| *w <= VIEWERS_MAX) {
            c.viewers = w;
        }
        c.lang = f::<String>(o, "lang").filter(|l| LANGS.contains(&l.as_str()));
        c.region = f::<String>(o, "region").filter(|r| region_ok(r));
        if let Some(v) = f(o, "nearby") {
            c.nearby = v;
        }
        if let Some(v) = f(o, "preview") {
            c.preview = v;
        }
        if let Some(v) = f(o, "cover_art") {
            c.cover_art = v;
        }
        if let Some(v) = f(o, "public_ok") {
            c.public_ok = v;
        }
        c
    }
}

pub(crate) fn region_ok(r: &str) -> bool {
    r == "hidden" || REGIONS.contains(&r)
}

/// "<host>'s room", cut to 32 characters.
pub(crate) fn default_name(host: &str) -> String {
    let host = crate::join_names::effective(host.trim());
    let head: String = host.chars().take(24).collect();
    format!("{}'s room", head.trim_end())
}

/// The host's own name as typed ("Your name"): 1–24 characters, the hub's name rules.
pub(crate) fn player_name(raw: &str) -> Result<String, ps5upload_hub::names::NameError> {
    ps5upload_hub::names::clean_name(raw, 1, crate::join_names::NAME_MAX, &[])
}

/// The host's name in rooms: the one they typed; else the owner's name when the computer's name
/// has one ("Sam's MacBook Pro" → "Sam"); else this install's friendly name (two words, the same
/// every time: made from `seed`, which the install keeps). A machine name ("DESKTOP-4F2A1C",
/// "localhost", "Android device", "Docker") is never shown as a person's.
pub(crate) fn host_player(cfg: &RoomCfg, device: &str, seed: &str) -> String {
    cfg.player
        .clone()
        .or_else(|| owner_of(device))
        .unwrap_or_else(|| friendly_name(seed))
}

/// The host's name for this engine's rooms now ([`host_player`] with the computer's name and
/// this install's seed). The views ask every second: the computer's name (a file read, and on
/// macOS a program run) is looked up only when the host typed no name, and then once a minute.
pub(crate) fn host_player_now(cfg: &RoomCfg) -> String {
    if let Some(p) = &cfg.player {
        return p.clone();
    }
    static DEVICE: Mutex<Option<(Instant, String)>> = Mutex::new(None);
    const FOR: Duration = Duration::from_secs(60);
    let now = Instant::now();
    let mut g = DEVICE.lock().unwrap_or_else(|e| e.into_inner());
    let device = match g.as_ref() {
        Some((at, d)) if now.saturating_duration_since(*at) < FOR => d.clone(),
        _ => {
            let d = crate::mesh_api::device_name();
            *g = Some((now, d.clone()));
            d
        }
    };
    drop(g);
    host_player(cfg, &device, &name_seed())
}

/// What this install's friendly name is made from: its room secret (kept in the data folder, so
/// the name stays the same across restarts and updates).
fn name_seed() -> String {
    with_secrets(|s| s.lobby_secret.clone()).unwrap_or_default()
}

/// "Sam" from "Sam's MacBook Pro" / "Sam’s iPhone": the owner in a device name that says one.
/// None for anything else (a model, a host name, a name with digits or no letters).
fn owner_of(device: &str) -> Option<String> {
    let d = device.trim();
    let at = d.find("'s ").or_else(|| d.find("’s "))?;
    let who = d[..at].trim();
    let n = who.chars().count();
    if !(2..=20).contains(&n)
        || !who.chars().any(char::is_alphabetic)
        || who
            .chars()
            .any(|c| c.is_ascii_digit() || c == '-' || c == '_' || c == '.')
    {
        return None;
    }
    player_name(who).ok()
}

const NAME_FIRST: [&str; 32] = [
    "Sunny", "Brave", "Calm", "Clever", "Cosy", "Eager", "Gentle", "Happy", "Jolly", "Kind",
    "Lively", "Lucky", "Merry", "Mighty", "Nimble", "Plucky", "Proud", "Quick", "Quiet", "Swift",
    "Witty", "Bright", "Bold", "Cheery", "Daring", "Fuzzy", "Golden", "Humble", "Keen", "Mellow",
    "Noble", "Snowy",
];
const NAME_SECOND: [&str; 32] = [
    "Otter", "Panda", "Fox", "Koala", "Falcon", "Dolphin", "Badger", "Heron", "Lynx", "Robin",
    "Tiger", "Whale", "Wombat", "Owl", "Puffin", "Raven", "Seal", "Sparrow", "Turtle", "Walrus",
    "Yak", "Zebra", "Bison", "Crane", "Gecko", "Hare", "Ibis", "Lemur", "Moose", "Newt", "Penguin",
    "Quokka",
];

/// A friendly two-word name from `seed` ("Sunny Otter"): the same seed, the same name.
pub(crate) fn friendly_name(seed: &str) -> String {
    use sha2::{Digest, Sha256};
    let h = Sha256::digest(format!("ps5upload room name v1:{seed}").as_bytes());
    format!(
        "{} {}",
        NAME_FIRST[usize::from(h[0]) % NAME_FIRST.len()],
        NAME_SECOND[usize::from(h[1]) % NAME_SECOND.len()]
    )
}

/// A room name the host typed, cleaned (3–32 characters, the hub's own name rules).
pub(crate) fn room_name(raw: &str) -> Result<String, ps5upload_hub::names::NameError> {
    ps5upload_hub::names::clean_name(raw, 3, 32, &[])
}

/// A guest's name as the room keeps it: printable, 1–24 characters, the same rules as room names.
/// A longer one is cut to its first 24 characters and then held to the same rules (a long name
/// once skipped them all: its first 24 characters reached the host's prompt and the console's
/// notice as typed). A name that breaks the rules is dropped (never refused: the host's app shows
/// "Friend" for an empty one).
pub(crate) fn guest_name(raw: &str) -> String {
    use ps5upload_hub::names::{clean_name, NameError};
    let max = crate::join_names::NAME_MAX;
    let raw: String = raw.chars().filter(|c| !c.is_control()).take(64).collect();
    if raw.trim().is_empty() {
        return String::new();
    }
    match clean_name(&raw, 1, max, &[]) {
        Ok(n) => n,
        Err(NameError::Length) => {
            // Hidden marks do not count toward the 24, so they cannot push the rest out of it.
            let cut: String = raw
                .trim()
                .chars()
                .filter(|c| !crate::join_chat::invisible(*c))
                .take(max)
                .collect();
            clean_name(&cut, 1, max, &[]).unwrap_or_default()
        }
        // Rude words, links and codes: not a name in this room.
        Err(_) => String::new(),
    }
}

// ── Secrets and blocks ──────────────────────────────────────────────────────────────────────────

const SECRET_FILE: &str = "play_room_secret.json";
const BLOCKED_FILE: &str = "play_together_blocked.json";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct SecretFile {
    #[serde(default, flatten, skip_serializing_if = "Option::is_none")]
    pw: Option<PwHash>,
    #[serde(default)]
    lobby_secret: String,
    #[serde(default)]
    room_key_p256: String,
}

/// The room's secrets (one set for this engine).
pub(crate) struct Secrets {
    path: Option<PathBuf>,
    pw: Option<PwHash>,
    /// The hub lobby room's secret (its id is made from it).
    pub lobby_secret: String,
    pub key: RoomKey,
}

pub(crate) fn write_private(path: &std::path::Path, body: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    {
        use std::io::Write;
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&tmp)?;
        f.write_all(body)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}

impl Secrets {
    fn load(path: Option<PathBuf>) -> Option<Secrets> {
        let file: SecretFile = path
            .as_ref()
            .and_then(|p| crate::state_io::read_json("room password and keys", p))
            .unwrap_or_default();
        let key = RoomKey::from_b64(&file.room_key_p256).or_else(RoomKey::generate)?;
        let lobby_secret = if file.lobby_secret.len() == 43 {
            file.lobby_secret
        } else {
            crate::join_net::random_b64(32)?
        };
        let s = Secrets {
            path,
            pw: file.pw,
            lobby_secret,
            key,
        };
        s.save();
        Some(s)
    }

    fn save(&self) {
        let Some(p) = &self.path else {
            return;
        };
        let body = SecretFile {
            pw: self.pw.clone(),
            lobby_secret: self.lobby_secret.clone(),
            room_key_p256: self.key.to_b64(),
        };
        if let Ok(b) = serde_json::to_vec_pretty(&body) {
            if let Err(e) = write_private(p, &b) {
                crate::log_at!(
                    Warn,
                    "together",
                    "room: the room's secrets were not saved: {e}"
                );
            }
        }
    }

    pub(crate) fn has_password(&self) -> bool {
        self.pw.is_some()
    }

    /// The lobby room's id on the hub (made from its secret).
    pub(crate) fn lobby_id(&self) -> String {
        ps5upload_hub::hub::room_for_secret(&self.lobby_secret)
    }
}

static SECRETS: Mutex<Option<Secrets>> = Mutex::new(None);

pub(crate) fn data_path(name: &str) -> Option<PathBuf> {
    if cfg!(test) {
        return None; // never the user's own data folder
    }
    ps5upload_core::state_dir::state_dir().map(|d| d.join(name))
}

/// The room's secrets, made on first use.
pub(crate) fn with_secrets<R>(f: impl FnOnce(&mut Secrets) -> R) -> Option<R> {
    let mut g = SECRETS.lock().unwrap_or_else(|e| e.into_inner());
    if g.is_none() {
        *g = Secrets::load(data_path(SECRET_FILE));
    }
    g.as_mut().map(f)
}

/// Sets (Some) or removes (None or "") the room password.
pub(crate) fn set_password(pw: Option<&str>) -> Result<(), room_seal::PwErr> {
    let h = match pw.filter(|p| !p.is_empty()) {
        Some(p) => Some(room_seal::hash_password(p)?),
        None => None,
    };
    with_secrets(|s| {
        s.pw = h;
        s.save();
    });
    PW_TRIES_ALL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    Ok(())
}

pub(crate) fn has_password() -> bool {
    with_secrets(|s| s.has_password()).unwrap_or(false)
}

/// A device tag's stored form: SHA-256 hex of the tag source.
pub(crate) fn tag_hash(device: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(device.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// A guest device's id from the hello (`device`: 16 random bytes, base64url; 8–64 characters of
/// base64url taken): its 4-character tag shown to people ("Sam · 4F2A") and its hash for blocks.
pub(crate) fn device_tag(device: Option<&str>) -> Option<(String, String)> {
    let d = device?.trim();
    if !(8..=64).contains(&d.len())
        || !d
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let h = tag_hash(d);
    Some((h[..4].to_ascii_uppercase(), h))
}

/// Somebody blocked from the room (by the host's Remove … "Don't let them back in this room"), or
/// on this computer ("Block on this computer").
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Block {
    /// SHA-256 of their device id (None: their app sent none).
    #[serde(default)]
    pub tag_sha256: Option<String>,
    /// The 4 characters people saw.
    #[serde(default)]
    pub tag: Option<String>,
    /// Their address key (this run only; never saved, never shown).
    #[serde(skip)]
    pub addr: Option<IpAddr>,
    /// Their hub client id in the lobby room (this run only).
    #[serde(skip)]
    pub cid: Option<String>,
    pub name: String,
    pub at_unix: u64,
    /// Kept on this computer (file), not only for the room's life.
    #[serde(default)]
    pub always: bool,
}

impl Block {
    pub(crate) fn matches(&self, who: &Who) -> bool {
        (self.tag_sha256.is_some() && self.tag_sha256 == who.tag_sha256)
            || (self.addr.is_some()
                && who.addr.map(crate::join::limit_key) == self.addr.map(crate::join::limit_key))
            || (self.cid.is_some() && self.cid == who.cid)
    }

    pub(crate) fn json(&self) -> Value {
        json!({"name": self.name, "tag": self.tag, "at_unix": self.at_unix, "always": self.always})
    }
}

/// Who is asking, as blocks and limits see them (never shown).
#[derive(Clone, Debug, Default)]
pub(crate) struct Who {
    pub tag_sha256: Option<String>,
    pub addr: Option<IpAddr>,
    pub cid: Option<String>,
}

impl Who {
    /// The key wrong passwords count under: the hub cid, else the address key.
    fn limit_key(&self) -> String {
        match (&self.cid, self.addr) {
            (Some(c), _) => format!("cid:{c}"),
            (None, Some(a)) => format!("ip:{}", crate::join::limit_key(a)),
            (None, None) => "none".into(),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct BlockedFile {
    blocked: Vec<Block>,
}

static BLOCKED: Mutex<Option<Vec<Block>>> = Mutex::new(None);

fn with_blocked<R>(f: impl FnOnce(&mut Vec<Block>) -> R) -> R {
    let mut g = BLOCKED.lock().unwrap_or_else(|e| e.into_inner());
    let v = g.get_or_insert_with(|| {
        data_path(BLOCKED_FILE)
            .and_then(|p| crate::state_io::read_json::<BlockedFile>("blocked players", &p))
            .map(|f| f.blocked)
            .unwrap_or_default()
    });
    f(v)
}

fn save_blocked(v: &[Block]) {
    if let Some(p) = data_path(BLOCKED_FILE) {
        let body = serde_json::to_vec_pretty(&BlockedFile {
            blocked: v.to_vec(),
        })
        .unwrap_or_default();
        if let Err(e) = write_private(&p, &body) {
            crate::log_at!(
                Warn,
                "together",
                "room: the blocked list was not saved: {e}"
            );
        }
    }
}

/// Blocks on this computer (a device tag is needed: an address changes).
pub(crate) fn block_always(b: Block) {
    if b.tag_sha256.is_none() {
        return;
    }
    with_blocked(|v| {
        v.retain(|x| x.tag_sha256 != b.tag_sha256);
        v.push(Block { always: true, ..b });
        while v.len() > MAX_BLOCKS {
            v.remove(0);
        }
        save_blocked(v);
    });
}

/// Unblocks a tag (the 4 characters or the full hash) on this computer: true when one went.
pub(crate) fn unblock_always(tag: &str) -> bool {
    with_blocked(|v| {
        let n = v.len();
        v.retain(|b| !tag_is(b, tag));
        let gone = v.len() != n;
        if gone {
            save_blocked(v);
        }
        gone
    })
}

pub(crate) fn tag_is(b: &Block, tag: &str) -> bool {
    b.tag
        .as_deref()
        .is_some_and(|t| t.eq_ignore_ascii_case(tag))
        || b.tag_sha256.as_deref() == Some(tag)
}

pub(crate) fn blocked_always(who: &Who) -> bool {
    who.tag_sha256.is_some() && with_blocked(|v| v.iter().any(|b| b.matches(who)))
}

pub(crate) fn blocked_always_list() -> Vec<Block> {
    with_blocked(|v| v.clone())
}

/// The room's blocks and this computer's as one list: somebody blocked on this computer is in both,
/// and is shown once, as the one that stays.
pub(crate) fn blocks_shown(room: &[Block], always: &[Block]) -> Vec<Block> {
    room.iter()
        .filter(|b| b.tag_sha256.is_none() || always.iter().all(|a| a.tag_sha256 != b.tag_sha256))
        .chain(always)
        .cloned()
        .collect()
}

#[cfg(test)]
pub(crate) fn test_clear_blocks() {
    *BLOCKED.lock().unwrap_or_else(|e| e.into_inner()) = Some(Vec::new());
}

// ── Wrong passwords ─────────────────────────────────────────────────────────────────────────────

/// Wrong passwords: per address/cid and per room.
#[derive(Debug, Default)]
pub(crate) struct PwTries {
    by: HashMap<String, (VecDeque<Instant>, Option<Instant>)>,
    room: VecDeque<Instant>,
    paused_until: Option<Instant>,
    /// Keys with a check running: one at a time each, so parallel guesses can't all pass the
    /// lockout before the first wrong one is counted.
    checking: std::collections::HashSet<String>,
    /// The host has been told about many wrong passwords (cleared by a new password).
    pub warned: bool,
    /// Wrong room codes in this room (13.1.10), the last [`PW_WINDOW`].
    codes: VecDeque<Instant>,
    /// [`CODE_ROOM_WRONG`] of them came: the host is asked "Change it?" (cleared by a New link
    /// or a new password). The code never changes by itself: people it was shared with keep it.
    pub code_warned: bool,
}

/// Wrong room codes in a room within [`PW_WINDOW`] before the host is told.
pub(crate) const CODE_ROOM_WRONG: usize = 20;

/// The result of a password check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PwCheck {
    /// No password needed (none set, or an invite).
    NotNeeded,
    Ok,
    /// None given while one is needed.
    Missing,
    /// Wrong; tries left before the wait.
    Wrong(usize),
    /// Too many wrong; seconds to wait.
    LockedOut(u64),
}

static PW_TRIES_ALL: Mutex<Option<PwTries>> = Mutex::new(None);
/// Signalled when a password check ends (the next one for that guesser may start).
static PW_CHECKED: std::sync::Condvar = std::sync::Condvar::new();
/// How long a knock waits for its guesser's turn at most.
const PW_TURN_WAIT: Duration = Duration::from_secs(5);

fn prune(q: &mut VecDeque<Instant>, now: Instant) {
    while q
        .front()
        .is_some_and(|t| now.saturating_duration_since(*t) >= PW_WINDOW)
    {
        q.pop_front();
    }
}

impl PwTries {
    fn wait(&mut self, key: &str, now: Instant) -> Option<u64> {
        if let Some(t) = self.paused_until.filter(|t| *t > now) {
            return Some(t.duration_since(now).as_secs().max(1));
        }
        let (_, until) = self.by.get(key)?;
        until
            .filter(|t| *t > now)
            .map(|t| t.duration_since(now).as_secs().max(1))
    }

    /// A wrong room code: counted toward `key`'s lockout and the room's code warning, never
    /// toward the room's password pause.
    fn wrong_code(&mut self, key: &str, now: Instant) -> PwCheck {
        prune(&mut self.codes, now);
        self.codes.push_back(now);
        if self.codes.len() >= CODE_ROOM_WRONG {
            self.codes.clear();
            self.code_warned = true;
        }
        self.wrong_by(key, now, false)
    }

    fn wrong(&mut self, key: &str, now: Instant) -> PwCheck {
        self.wrong_by(key, now, true)
    }

    fn wrong_by(&mut self, key: &str, now: Instant, room: bool) -> PwCheck {
        if self.by.len() > 4096 {
            self.by.retain(|_, (q, until)| {
                prune(q, now);
                !q.is_empty() || until.is_some_and(|t| t > now)
            });
        }
        let (q, until) = self.by.entry(key.to_string()).or_default();
        prune(q, now);
        q.push_back(now);
        if room {
            prune(&mut self.room, now);
            self.room.push_back(now);
            if self.room.len() >= PW_ROOM_TRIES {
                self.paused_until = Some(now + PW_LOCKOUT);
                self.room.clear();
                self.warned = true;
            }
        }
        if q.len() >= PW_TRIES {
            q.clear();
            *until = Some(now + PW_LOCKOUT);
            return PwCheck::LockedOut(PW_LOCKOUT.as_secs());
        }
        PwCheck::Wrong(PW_TRIES - q.len())
    }
}

/// Checks a knock's password: `given` (None: none sent) for `who`, when the room has one and the
/// way in needs it.
pub(crate) fn check_password(
    needed: bool,
    given: Option<&str>,
    who: &Who,
    now: Instant,
) -> PwCheck {
    if !needed || !has_password() {
        return PwCheck::NotNeeded;
    }
    let key = who.limit_key();
    let mut g = PW_TRIES_ALL.lock().unwrap_or_else(|e| e.into_inner());
    let Some(pw) = given.filter(|p| !p.is_empty()) else {
        let t = g.get_or_insert_with(PwTries::default);
        return match t.wait(&key, now) {
            Some(s) => PwCheck::LockedOut(s),
            None => PwCheck::Missing,
        };
    };
    // One check at a time per guesser: the next waits its turn (a household knocking together
    // from one address all get in), and sees the lockout if the one before it was the last
    // wrong guess allowed.
    let now_waited = Instant::now();
    loop {
        let t = g.get_or_insert_with(PwTries::default);
        if let Some(s) = t.wait(&key, now) {
            return PwCheck::LockedOut(s);
        }
        if t.checking.insert(key.clone()) {
            break;
        }
        // Never for ever: a check takes well under a second, so a turn that hasn't come in
        // PW_TURN_WAIT is answered "try again in a moment" and no thread stays parked.
        if now_waited.elapsed() >= PW_TURN_WAIT {
            return PwCheck::LockedOut(1);
        }
        g = PW_CHECKED
            .wait_timeout(g, PW_TURN_WAIT)
            .unwrap_or_else(|e| e.into_inner())
            .0;
    }
    // Off the locks: PBKDF2 takes a while, and the room's secrets are read with the parties
    // locked (every view says whether a password is set), so the hash is checked on a copy.
    drop(g);
    // The turn is given back whatever happens below (a panic too), or everyone behind this
    // guesser would wait for a turn that never ends.
    struct Turn<'a>(&'a str);
    impl Drop for Turn<'_> {
        fn drop(&mut self) {
            if let Some(t) = PW_TRIES_ALL
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_mut()
            {
                t.checking.remove(self.0);
            }
            PW_CHECKED.notify_all();
        }
    }
    let turn = Turn(&key);
    let hash = with_secrets(|s| s.pw.clone()).flatten();
    let ok = hash.is_some_and(|h| room_seal::password_ok(&h, pw));
    drop(turn);
    let mut g = PW_TRIES_ALL.lock().unwrap_or_else(|e| e.into_inner());
    let t = g.get_or_insert_with(PwTries::default);
    if ok {
        PwCheck::Ok
    } else {
        t.wrong(&key, now)
    }
}

/// Checks the room code a knock came with (13.1.10: a room found on the hub by its code) against
/// the room's `current` invite code: upper case, only [`crate::join::CODE_ALPHABET`], compared
/// in constant time. Wrong ones count toward `who`'s lockout with wrong passwords (the same
/// tries and wait), not toward the room's ("many wrong passwords": the host's password is not
/// what was guessed). Answers `Ok`, `Wrong(tries left)` or `LockedOut(seconds)`.
pub(crate) fn check_code(given: &str, current: Option<&str>, who: &Who, now: Instant) -> PwCheck {
    let key = who.limit_key();
    let mut g = PW_TRIES_ALL.lock().unwrap_or_else(|e| e.into_inner());
    let t = g.get_or_insert_with(PwTries::default);
    if let Some(s) = t.wait(&key, now) {
        return PwCheck::LockedOut(s);
    }
    let code = crate::join::normalize_code(given);
    let shaped = code.len() == crate::join::CODE_LEN
        && code
            .bytes()
            .all(|b| crate::join::CODE_ALPHABET.contains(&b));
    if shaped && current.is_some_and(|c| crate::pad_link::same_key(c, &code)) {
        return PwCheck::Ok;
    }
    t.wrong_code(&key, now)
}

/// Many wrong room codes lately (the host is asked "Many wrong codes. Change it?", a New link).
pub(crate) fn many_wrong_codes() -> bool {
    PW_TRIES_ALL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|t| t.code_warned)
}

/// The room's code changed (New link): the warning about wrong codes is over.
pub(crate) fn clear_code_warning() {
    if let Some(t) = PW_TRIES_ALL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_mut()
    {
        t.code_warned = false;
        t.codes.clear();
    }
}

/// Many wrong passwords lately (the host is asked "Change it?").
pub(crate) fn many_wrong_passwords() -> bool {
    PW_TRIES_ALL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|t| t.warned)
}

// ── Who may ask ─────────────────────────────────────────────────────────────────────────────────

/// How someone came to the room.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Via {
    /// The host's invite link, QR or short code: a personal invitation (never a password).
    Invite,
    /// Play again (a friend pass).
    Again,
    /// The same network (no code), "Show on this network" on.
    Nearby,
    /// Rooms › Friends ("Alex's room is open").
    Friends,
    /// The public Rooms list.
    Rooms,
    /// Another controller of a player already in (many controllers on one PS5).
    Group,
}

impl Via {
    pub(crate) fn word(self) -> &'static str {
        match self {
            Via::Invite => "invite",
            Via::Again => "again",
            Via::Nearby => "nearby",
            Via::Friends => "friends",
            Via::Rooms => "rooms",
            Via::Group => "group",
        }
    }

    pub(crate) fn from_word(w: &str) -> Option<Via> {
        Some(match w {
            "invite" => Via::Invite,
            "again" => Via::Again,
            "nearby" => Via::Nearby,
            "friends" => Via::Friends,
            "rooms" => Via::Rooms,
            "group" => Via::Group,
            _ => return None,
        })
    }

    /// A stranger: came from the public list (never Player 1, never the host's profile, PS &
    /// Create always blocked).
    pub(crate) fn stranger(self) -> bool {
        self == Via::Rooms
    }

    /// This way in needs the room password when one is set. Not an invite (a personal
    /// invitation), and not Play again: its friend pass is the proof (the host let them in before),
    /// and a sealed knock carries one secret.
    pub(crate) fn needs_password(self) -> bool {
        matches!(self, Via::Nearby | Via::Friends | Via::Rooms)
    }
}

/// Why someone can't ask (the same words on every surface; design 3.2, 8).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// The host said no — also what a blocked person hears.
    No,
    Full {
        allowed: u8,
        in_: u8,
    },
    Locked,
    /// Wrong or missing password; tries left before the wait (None: none sent yet).
    Password(Option<usize>),
    LockedOut(u64),
    HostAway,
    NotListed,
    Old,
    /// Someone asked to watch a room that takes no viewers (the host set 0).
    NoViewers,
}

impl Refusal {
    /// The `why` word (old pages know `denied` and `full`; the rest are new).
    pub(crate) fn word(self) -> &'static str {
        match self {
            Refusal::No => "denied",
            Refusal::Full { .. } => "full",
            Refusal::Locked => "locked",
            Refusal::Password(_) => "password",
            Refusal::LockedOut(_) => "locked_out",
            Refusal::HostAway => "host_away",
            Refusal::NotListed => "not_listed",
            Refusal::Old => "old",
            Refusal::NoViewers => "no_viewers",
        }
    }

    /// The refusal as the guest gets it (`{"stage": "refused", "why", …}`).
    pub(crate) fn json(self) -> Value {
        let mut v = json!({"stage": "refused", "why": self.word()});
        match self {
            Refusal::Full { allowed, in_ } => {
                v["allowed"] = allowed.into();
                v["in"] = in_.into();
            }
            Refusal::Password(left) => v["tries_left"] = left.into(),
            Refusal::LockedOut(s) => v["wait_s"] = s.into(),
            Refusal::Old => {
                v["needs"] = json!({"proto": PROTO - PROTO_WINDOW, "version": "13.0.0"})
            }
            _ => {}
        }
        v
    }
}

/// The room as the gate sees it now.
#[derive(Clone, Copy, Debug)]
pub(crate) struct RoomNow {
    pub visibility: Visibility,
    pub nearby: bool,
    pub locked: bool,
    pub approval: Approval,
    pub password_set: bool,
    /// Guests allowed (room size − 1). For someone who asks to watch ([`Asker::viewer`]): the
    /// viewers allowed, and `guests_in` the viewers in. The two never count against each other,
    /// so a room full of players still takes viewers.
    pub allowed: u8,
    pub guests_in: u8,
    pub pending: usize,
    /// The host's device is away (no host page): nobody can answer an ask.
    pub host_away: bool,
}

/// The one asking, as the gate sees them.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Asker {
    pub via: Via,
    pub blocked: bool,
    pub password: PwCheck,
    /// Holds a friend pass of this computer.
    pub friend: bool,
    /// A PS5 this computer knows (its roster).
    pub household: bool,
    pub proto: Option<u32>,
    /// Asks to watch, not to play. The same door (lock, block, visibility, password, the host's
    /// answer), counted against the viewers' places.
    pub viewer: bool,
    /// Came with the room's current code (13.1.10: found on the hub by it, the code checked by
    /// [`check_code`]): the way in is open whatever the room's visibility. The password and the
    /// host's answer still apply as for the way it says (`via`).
    pub code: bool,
}

/// What happens to an ask.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Gate {
    /// The host decides.
    Ask,
    /// In without asking (an approval the host turned on).
    LetIn,
    Refuse(Refusal),
}

/// Asks waiting at once at most (pending asks don't count against the room size).
pub(crate) const MAX_PENDING: usize = 4;

/// Design 3.2 as one function.
pub(crate) fn gate(r: &RoomNow, a: &Asker) -> Gate {
    if !proto_ok(a.proto) {
        return Gate::Refuse(Refusal::Old);
    }
    // Blocked: told the same words as a plain no.
    if a.blocked {
        return Gate::Refuse(Refusal::No);
    }
    if r.locked {
        return Gate::Refuse(Refusal::Locked);
    }
    let path_open = a.code
        || match a.via {
            Via::Invite | Via::Again | Via::Group => true,
            // "Show on this network" is for Public rooms only (owner, 13.1.10): a Private room
            // takes nobody who only says they are near, whatever the setting.
            Via::Nearby => r.nearby && r.visibility == Visibility::Public,
            // "Friends" (Rooms › Friends) said by anyone proves nothing; friends come with
            // their pass (Play again) or the code.
            Via::Friends | Via::Rooms => r.visibility == Visibility::Public,
        };
    if !path_open {
        return Gate::Refuse(Refusal::NotListed);
    }
    if a.viewer && r.allowed == 0 {
        return Gate::Refuse(Refusal::NoViewers);
    }
    if r.guests_in >= r.allowed {
        return Gate::Refuse(Refusal::Full {
            allowed: r.allowed,
            in_: r.guests_in,
        });
    }
    let pw_ok = match a.password {
        PwCheck::NotNeeded => None,
        PwCheck::Ok => Some(true),
        PwCheck::Missing => return Gate::Refuse(Refusal::Password(None)),
        PwCheck::Wrong(left) => return Gate::Refuse(Refusal::Password(Some(left))),
        PwCheck::LockedOut(s) => return Gate::Refuse(Refusal::LockedOut(s)),
    };
    // A valid friend pass lets its holder in without asking on every way in (link, code, list,
    // Play again) when the host keeps "People you've played with get in without asking" on.
    let auto = (a.friend && r.approval.friends && a.via != Via::Group)
        || (matches!(a.via, Via::Again | Via::Nearby | Via::Friends)
            && a.household
            && r.approval.household)
        || (pw_ok == Some(true) && r.password_set && r.approval.password && a.via != Via::Invite);
    if auto {
        return Gate::LetIn;
    }
    if r.host_away {
        return Gate::Refuse(Refusal::HostAway);
    }
    if r.pending >= MAX_PENDING {
        return Gate::Refuse(Refusal::Full {
            allowed: r.allowed,
            in_: r.guests_in,
        });
    }
    Gate::Ask
}

// ── Per room, while open ────────────────────────────────────────────────────────────────────────

/// A game the room is about (auto from the console, or picked before the room was made).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Game {
    pub title: String,
    pub id: String,
    /// The host picked it ("Playing something else?"); else it follows the console.
    #[serde(default)]
    pub picked: bool,
}

/// The room's listing on the hub (Friends/Public), as the host's panel shows it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) enum Listed {
    /// Private: no card.
    #[default]
    Off,
    Listing,
    /// Known to the hub until (unix seconds).
    Until(u64),
    /// Not listed, and why (`internet_off`, `hub`, `name`, `busy`, `limit`, `old_hub`, `locked`,
    /// `host_away`, …).
    Not(String),
}

impl Listed {
    pub(crate) fn json(&self) -> Value {
        match self {
            Listed::Off => json!({"state": "off", "why": null}),
            Listed::Listing => json!({"state": "listing", "why": null}),
            Listed::Until(u) => json!({"state": "listed", "until_unix": u, "why": null}),
            Listed::Not(w) => json!({"state": "not_listed", "why": w}),
        }
    }
}

/// The room's run-time state (not saved).
#[derive(Debug)]
pub(crate) struct RoomRun {
    pub locked: bool,
    pub opened_at: Instant,
    pub game: Option<Game>,
    pub blocked: Vec<Block>,
    pub listed: Listed,
    /// Past invites (key, code) and when they stopped, so a lapsed link hears `expired` (a wrong
    /// one `key`, a wrong code `code`). The last few only.
    pub old_invites: VecDeque<(String, String, Instant)>,
    /// The ready check running (or just ended), and when the last one started.
    pub ready: Option<ReadyCheck>,
    pub ready_last: Option<Instant>,
}

/// The room's ready check (design 7.5): everyone in gets "Ready?" for [`READY_FOR`]; each answer
/// shows as ✓ by their seat; it ends early once everyone is ready ("Everyone's ready", shown for
/// [`READY_SHOWN`]). One at a time, at most one a [`READY_GAP`].
#[derive(Clone, Debug)]
pub(crate) struct ReadyCheck {
    pub until: Instant,
    /// The players asked (guest ids), and those who said ready.
    pub asked: Vec<u64>,
    pub ready: Vec<u64>,
    /// When the last one asked said ready.
    pub all_at: Option<Instant>,
}

pub(crate) const READY_FOR: Duration = Duration::from_secs(30);
pub(crate) const READY_GAP: Duration = Duration::from_secs(60);
pub(crate) const READY_SHOWN: Duration = Duration::from_secs(5);

impl ReadyCheck {
    /// Still shown: running, or everyone ready a moment ago.
    pub(crate) fn live(&self, now: Instant) -> bool {
        match self.all_at {
            Some(t) => now.saturating_duration_since(t) < READY_SHOWN,
            None => now < self.until,
        }
    }
}

/// Past invites remembered at most, and for how long.
pub(crate) const OLD_INVITES: usize = 8;
pub(crate) const OLD_INVITE_FOR: Duration = Duration::from_secs(24 * 3600);

impl RoomRun {
    pub(crate) fn new(now: Instant) -> RoomRun {
        RoomRun {
            locked: false,
            opened_at: now,
            game: None,
            blocked: Vec::new(),
            listed: Listed::Off,
            old_invites: VecDeque::new(),
            ready: None,
            ready_last: None,
        }
    }

    /// The host starts a ready check for `players` (guest ids in now). Err: `nobody` (no one to
    /// ask), `running` (one is on), `slow_down` (the last one began under a minute ago).
    pub(crate) fn ready_start(
        &mut self,
        players: Vec<u64>,
        now: Instant,
    ) -> Result<(), &'static str> {
        if players.is_empty() {
            return Err("nobody");
        }
        if self.ready.as_ref().is_some_and(|r| r.live(now)) {
            return Err("running");
        }
        if self
            .ready_last
            .is_some_and(|t| now.saturating_duration_since(t) < READY_GAP)
        {
            return Err("slow_down");
        }
        self.ready = Some(ReadyCheck {
            until: now + READY_FOR,
            asked: players,
            ready: Vec::new(),
            all_at: None,
        });
        self.ready_last = Some(now);
        Ok(())
    }

    /// Player `id` said ready (ignored outside a check, or from someone it didn't ask).
    pub(crate) fn ready_answer(&mut self, id: u64, now: Instant) {
        let Some(r) = self
            .ready
            .as_mut()
            .filter(|r| r.live(now) && r.all_at.is_none())
        else {
            return;
        };
        if r.asked.contains(&id) && !r.ready.contains(&id) {
            r.ready.push(id);
        }
        if r.asked.iter().all(|a| r.ready.contains(a)) {
            r.all_at = Some(now);
        }
    }

    /// Someone asked is no longer in (left, removed): not waited for.
    pub(crate) fn ready_gone(&mut self, id: u64, now: Instant) {
        if let Some(r) = self.ready.as_mut().filter(|r| r.all_at.is_none()) {
            r.asked.retain(|a| *a != id);
            if !r.asked.is_empty() && r.asked.iter().all(|a| r.ready.contains(a)) {
                r.all_at = Some(now);
            }
        }
    }

    /// The check as every view shows it: `{left_s, asked: [ids], ready: [ids], all}`, or null.
    pub(crate) fn ready_json(&self, now: Instant) -> Value {
        let Some(r) = self.ready.as_ref().filter(|r| r.live(now)) else {
            return Value::Null;
        };
        json!({
            "left_s": r.until.saturating_duration_since(now).as_secs(),
            "asked": r.asked,
            "ready": r.ready,
            "all": r.all_at.is_some(),
        })
    }

    /// Guest `id` said ready in the check shown now.
    pub(crate) fn is_ready(&self, id: u64, now: Instant) -> bool {
        self.ready
            .as_ref()
            .is_some_and(|r| r.live(now) && r.ready.contains(&id))
    }

    /// Blocked from this room, or on this computer.
    pub(crate) fn blocked(&self, who: &Who) -> bool {
        self.blocked.iter().any(|b| b.matches(who)) || blocked_always(who)
    }

    pub(crate) fn remember_invite(&mut self, key: &str, code: &str, now: Instant) {
        self.old_invites
            .push_back((key.to_string(), code.to_string(), now));
        while self.old_invites.len() > OLD_INVITES {
            self.old_invites.pop_front();
        }
    }

    /// `key` (or a typed `code`) was one of this room's invites, now lapsed or replaced.
    pub(crate) fn was_invite(&self, key: Option<&str>, code: Option<&str>, now: Instant) -> bool {
        self.old_invites.iter().any(|(k, c, at)| {
            now.saturating_duration_since(*at) < OLD_INVITE_FOR
                && (key.is_some_and(|x| crate::pad_link::same_key(k, x))
                    || code.is_some_and(|x| crate::pad_link::same_key(c, x)))
        })
    }
}

// ── The preview ─────────────────────────────────────────────────────────────────────────────────

/// One player as the preview shows them (never an address, a way, or a guest's tag).
#[derive(Clone, Debug)]
pub(crate) struct PreviewPlayer {
    pub name: String,
    pub seat: u8,
    /// "host", "ps5", "ps4", "web", "app", "phone".
    pub kind: &'static str,
    pub tier: Option<&'static str>,
    pub rtt_ms: Option<u32>,
}

/// What the preview is made from (join.rs fills it under the party's lock).
#[derive(Clone, Debug)]
pub(crate) struct PreviewIn {
    pub host_name: String,
    pub host_tag: String,
    pub cfg: RoomCfg,
    pub size: u8,
    pub password: bool,
    pub game: Option<Game>,
    /// `res`, `fps`, `codec`, `kbps`, `hdr` of the stream (None: no session).
    pub stream: Option<Value>,
    /// The stream's codec, "h264" or "hevc" (None: no session): said whatever the host's switches
    /// (PS5Upload Play on a PS4 shows H.264 only).
    pub codec: Option<&'static str>,
    pub host_link: Option<(u32, &'static str)>,
    pub players: Vec<PreviewPlayer>,
    pub asking: usize,
    pub open_for: Duration,
    /// Viewers in, and how many the room takes.
    pub viewers: (u8, u8),
    pub locked: bool,
}

/// The preview document (design 6.4). The host's switches decide which lines show.
pub(crate) fn preview(p: &PreviewIn) -> Value {
    let show = p.cfg.preview;
    let approval = if p.cfg.approval.password && p.password {
        "password"
    } else {
        "ask"
    };
    let players: Vec<Value> = p
        .players
        .iter()
        .map(|pl| {
            let mut v = json!({"seat": pl.seat, "kind": pl.kind});
            if show.names {
                v["name"] = pl.name.clone().into();
            }
            if show.pings {
                v["tier"] = pl.tier.into();
                v["rtt_ms"] = pl.rtt_ms.into();
            }
            v
        })
        .collect();
    let region = match p.cfg.region.as_deref() {
        Some("hidden") => None,
        r => r,
    };
    json!({
        "proto": PROTO,
        "caps": caps(),
        "host": {
            "name": p.host_name,
            "tag": p.host_tag,
            "ver": env!("CARGO_PKG_VERSION"),
            "playing_for_min": show.time.then_some(p.open_for.as_secs() / 60),
        },
        "room": {
            "name": p.cfg.name_for(&p.host_name),
            "visibility": p.cfg.visibility.word(),
            "size": p.size,
            "in": p.players.len(),
            "pw": p.password,
            "locked": p.locked,
            "approval": approval,
            "chat": p.cfg.chat(),
            "voice": p.cfg.voice(),
            "lang": p.cfg.lang,
            "region": region,
            // Viewers `[in, max]` (13.0.8; max 0: nobody may watch). `watchers` is the count 13.0
            // previews carried (always 0 then).
            "viewers": [p.viewers.0, p.viewers.1],
            "watchers": p.viewers.0,
            "check": show.check,
        },
        "game": p.game.as_ref().map(|g| json!({"id": g.id, "title": g.title})),
        "stream": if show.stream { p.stream.clone().unwrap_or(Value::Null) } else { Value::Null },
        // The stream's codec ("h264" | "hevc"; null without a session), even with the stream's
        // line hidden: an app that shows H.264 only (a PS4) can tell it can't show this room.
        "codec": p.codec,
        "host_link": p.host_link.map(|(rtt, tier)| json!({"rtt_ms": rtt, "tier": tier})),
        "players": players,
        "asking": p.asking,
    })
}

/// Previews answered per address at most once a [`PREVIEW_GAP`], and [`PREVIEW_PER_MIN`] a minute
/// in all (the same document goes to the hub's relayed preview, cached there).
pub(crate) const PREVIEW_GAP: Duration = Duration::from_secs(10);
pub(crate) const PREVIEW_PER_MIN: usize = 30;

#[derive(Default)]
pub(crate) struct PreviewLimit {
    by: HashMap<IpAddr, Instant>,
    all: VecDeque<Instant>,
}

impl PreviewLimit {
    /// Ok, or the seconds to wait (Retry-After).
    pub(crate) fn take(&mut self, ip: IpAddr, now: Instant) -> Result<(), u64> {
        let k = crate::join::limit_key(ip);
        if self.by.len() > 4096 {
            self.by
                .retain(|_, t| now.saturating_duration_since(*t) < PREVIEW_GAP);
        }
        if let Some(t) = self.by.get(&k) {
            let since = now.saturating_duration_since(*t);
            if since < PREVIEW_GAP {
                return Err((PREVIEW_GAP - since).as_secs().max(1));
            }
        }
        while self
            .all
            .front()
            .is_some_and(|t| now.saturating_duration_since(*t) >= Duration::from_secs(60))
        {
            self.all.pop_front();
        }
        if self.all.len() >= PREVIEW_PER_MIN {
            let first = *self.all.front().expect("full");
            return Err(
                (Duration::from_secs(60) - now.saturating_duration_since(first))
                    .as_secs()
                    .max(1),
            );
        }
        self.by.insert(k, now);
        self.all.push_back(now);
        Ok(())
    }
}

// ── The card on the hub ─────────────────────────────────────────────────────────────────────────

/// The ad for the hub (design 9.1): a Public room's card; None for Private (its summary is
/// [`summary_ad`]).
#[allow(clippy::too_many_arguments)]
pub(crate) fn ad(
    cfg: &RoomCfg,
    host: &str,
    tag: &str,
    game: Option<&Game>,
    guests_in: u8,
    size: u8,
    password: bool,
    locked: bool,
    pk: &str,
    viewers_in: u8,
) -> Option<Value> {
    if cfg.visibility == Visibility::Private {
        return None;
    }
    let caps = [
        "web", "ps5app", "preview", "knock", "sealed", "chat", "voice", "viewers",
    ];
    let viewers_max = cfg.viewers.min(VIEWERS_MAX);
    let host: String = crate::join_names::effective(host)
        .chars()
        .take(24)
        .collect();
    let mut ad = json!({
        "listed": cfg.visibility == Visibility::Public,
        "locked": locked,
        "name": cfg.name_for(&host),
        "host": host,
        "tag": tag,
        "game": game.map(|g| json!({"title": g.title, "id": g.id})),
        "proto": PROTO,
        "ver": env!("CARGO_PKG_VERSION"),
        "caps": caps,
        // People in (the host counts) and the room size.
        "slots": [guests_in.saturating_add(1).min(size), size],
        "pw": password,
        "lang": cfg.lang,
        "region": cfg.region.clone().unwrap_or_else(|| "auto".into()),
        "pk": pk,
    });
    // Viewers in and at most: only from a room that takes any (none sent = no viewers, as a
    // 13.0 engine's card says it).
    if viewers_max > 0 {
        ad["viewers"] = json!([viewers_in.min(viewers_max), viewers_max]);
    }
    Some(ad)
}

/// Puts the stream's codec on a room's card (`codec`, 13.1.11): "h264" or "hevc", whatever the
/// host's preview switches, so an app that shows H.264 only (PS5Upload Play on a PS4) can mark
/// rooms it can't show. Nothing without a session (the hub then lists no `codec`).
pub(crate) fn with_codec(ad: &mut Value, codec: Option<&str>) {
    if let Some(c) = codec.filter(|c| matches!(*c, "h264" | "hevc")) {
        ad["codec"] = json!(c);
    }
}

/// The longest time open a card says (the hub's limit is a week).
const UP_MAX_S: u64 = 7 * 86_400;

/// A Private room's locked summary for the hub (`"sum": "only"`, 13.0.19): it shows in Rooms as
/// a lock, the game, the players and how long it has been open. Nothing else goes: no name, host,
/// tag, key, password flag, language, region or network word, and the hub lists it under an id
/// of its own, so nobody can find, knock on or join the room from it. None for any other room.
pub(crate) fn summary_ad(
    cfg: &RoomCfg,
    game: Option<&Game>,
    guests_in: u8,
    size: u8,
) -> Option<Value> {
    if cfg.visibility != Visibility::Private {
        return None;
    }
    Some(json!({
        "sum": "only",
        "game": game.map(|g| json!({"title": g.title, "id": g.id})),
        "slots": [guests_in.saturating_add(1).min(size), size],
        "proto": PROTO,
        "ver": env!("CARGO_PKG_VERSION"),
    }))
}

/// How long the room has been open, on a card that shows as a locked summary (`sum`). Sent with
/// a create only: the hub keeps the start time through updates.
pub(crate) fn with_open_time(ad: &mut Value, open_s: u64) {
    if ad.get("sum").is_some_and(|s| !s.is_null()) {
        ad["up_s"] = json!(open_s.min(UP_MAX_S));
    }
}

/// Puts the fingerprint of the room's invite `code` on its card (`ck`, 13.1.10), so the hub's
/// `/rooms/find` answers the room to anyone who types the code (the code itself never goes). On a
/// Private room's summary also what a knock needs, which the hub keeps for that lookup only: the
/// room key, the password flag and the viewers. Nothing when there is no code (none out now).
pub(crate) fn with_code(
    ad: &mut Value,
    code: Option<&str>,
    pk: &str,
    password: bool,
    viewers: (u8, u8),
) {
    let Some(code) = code.filter(|c| !c.is_empty()) else {
        return;
    };
    let summary = ad["sum"] == "only";
    let Some(o) = ad.as_object_mut() else {
        return;
    };
    o.insert(
        "ck".into(),
        ps5upload_hub::rooms::code_key(&crate::join::normalize_code(code)).into(),
    );
    if summary {
        o.insert("pk".into(), pk.into());
        o.insert("pw".into(), password.into());
        if viewers.1 > 0 {
            o.insert(
                "viewers".into(),
                json!([viewers.0.min(viewers.1), viewers.1]),
            );
        }
    }
}

/// The most a card may be for the hub (its `ad_max_bytes`).
const AD_MAX_BYTES: usize = 1024;

/// Does this room's card carry its game's cover as a blur code? Only a Public room's (the list
/// is where it shows), with the host's setting on.
pub(crate) fn wants_art(cfg: &RoomCfg) -> bool {
    cfg.cover_art && cfg.visibility == Visibility::Public
}

/// Puts a cover's blur code on a card that names a game. Left out when it is not a code the hub
/// takes, or when the card would grow past the hub's limit with it (the card matters more).
pub(crate) fn with_art(ad: &mut Value, code: &str) {
    if !ps5upload_hub::rooms::valid_art(code) || !ad["game"].is_object() {
        return;
    }
    let Some(o) = ad.as_object_mut() else {
        return;
    };
    o.insert("art".into(), code.into());
    if ad.to_string().len() > AD_MAX_BYTES {
        if let Some(o) = ad.as_object_mut() {
            o.remove("art");
        }
    }
}

/// This engine's 4-character host tag (from its engine id).
pub(crate) fn host_tag() -> String {
    let id = crate::mesh_api::id_hex().unwrap_or_default();
    tag_hash(&id)[..4].to_ascii_uppercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_carries_a_cover_code_only_for_a_public_room_with_the_setting_on() {
        let pk = "A".repeat(44);
        let game = Game {
            title: "It Takes Two".into(),
            id: "PPSA01234".into(),
            picked: true,
        };
        let code = "AUmQpiLXZ4yXd2abdpmZKHKIiH6J6IiJ";
        let public = RoomCfg {
            visibility: Visibility::Public,
            ..RoomCfg::default()
        };
        // On by default, and only where the list shows it.
        assert!(RoomCfg::default().cover_art);
        assert!(wants_art(&public));
        assert!(!wants_art(&RoomCfg {
            cover_art: false,
            ..public.clone()
        }));
        assert!(!wants_art(&RoomCfg::default()));
        // A card never has the field by itself (an engine without a cover sends none)…
        let plain = ad(
            &public,
            "Sam",
            "4F2A",
            Some(&game),
            1,
            4,
            false,
            false,
            &pk,
            0,
        )
        .unwrap();
        assert!(plain.get("art").is_none());
        // …a code is put on a card with a game…
        let mut with = plain.clone();
        with_art(&mut with, code);
        assert_eq!(with["art"], code);
        assert!(ps5upload_hub::rooms::parse_card(&with, &[])
            .unwrap()
            .art
            .is_some());
        // …never on one without, and never something the hub would not take.
        let mut none = ad(&public, "Sam", "4F2A", None, 1, 4, false, false, &pk, 0).unwrap();
        with_art(&mut none, code);
        assert!(none.get("art").is_none());
        for bad in ["", "has space", "<b>", &"A".repeat(49)] {
            let mut c = plain.clone();
            with_art(&mut c, bad);
            assert!(c.get("art").is_none(), "{bad}");
        }
        // A card at the hub's size limit stays without it.
        let long = RoomCfg {
            name: Some("名".repeat(32)),
            ..public.clone()
        };
        let big_game = Game {
            title: "漢".repeat(64),
            id: "PPSA01234".into(),
            picked: true,
        };
        let mut big = ad(
            &long,
            &"字".repeat(24),
            "4F2A",
            Some(&big_game),
            1,
            4,
            true,
            false,
            &"A".repeat(100),
            0,
        )
        .unwrap();
        // Padded to just under the limit (unknown fields are ignored by the hub).
        let room = AD_MAX_BYTES - big.to_string().len();
        assert!(room > 20, "{room}");
        big["x"] = "y".repeat(room - 20).into();
        assert!(big.to_string().len() <= AD_MAX_BYTES);
        with_art(&mut big, code);
        assert!(big.get("art").is_none());
        assert!(big.to_string().len() <= AD_MAX_BYTES);
        // The setting is kept, each field on its own, and absent means on (a 13.0.7 file).
        let off = RoomCfg {
            cover_art: false,
            ..RoomCfg::default()
        };
        assert_eq!(off.stored(), Some(json!({"cover_art": false})));
        assert!(!RoomCfg::from_stored(off.stored().as_ref()).cover_art);
        assert!(RoomCfg::from_stored(Some(&json!({"nearby": false}))).cover_art);
        assert!(RoomCfg::from_stored(Some(&json!({"cover_art": "yes"}))).cover_art);
        let old: RoomCfg = serde_json::from_value(json!({})).unwrap();
        assert!(old.cover_art);
    }

    fn room() -> RoomNow {
        RoomNow {
            visibility: Visibility::Private,
            nearby: true,
            locked: false,
            approval: Approval::default(),
            password_set: false,
            allowed: 3,
            guests_in: 0,
            pending: 0,
            host_away: false,
        }
    }

    fn asker(via: Via) -> Asker {
        Asker {
            via,
            blocked: false,
            password: PwCheck::NotNeeded,
            friend: false,
            household: false,
            proto: Some(PROTO),
            viewer: false,
            code: false,
        }
    }

    /// Design 3.2: who can ask, by path and visibility.
    #[test]
    fn paths_by_visibility() {
        use Visibility::*;
        // Private, Public. "Show on this network" only for a Public room (13.1.10), whatever
        // the setting; "friends" said by anyone is as good as the list.
        let table = [
            (Via::Invite, [true, true]),
            (Via::Again, [true, true]),
            (Via::Nearby, [false, true]),
            (Via::Friends, [false, true]),
            (Via::Rooms, [false, true]),
            (Via::Group, [true, true]),
        ];
        for (via, want) in table {
            for (vis, ok) in [Private, Public].into_iter().zip(want) {
                let r = RoomNow {
                    visibility: vis,
                    ..room()
                };
                let g = gate(&r, &asker(via));
                if ok {
                    assert_eq!(g, Gate::Ask, "{via:?} {vis:?}");
                } else {
                    assert_eq!(g, Gate::Refuse(Refusal::NotListed), "{via:?} {vis:?}");
                }
            }
        }
        // Nearby off: no nearby asks, even in a Public room.
        let r = RoomNow {
            nearby: false,
            visibility: Public,
            ..room()
        };
        assert_eq!(
            gate(&r, &asker(Via::Nearby)),
            Gate::Refuse(Refusal::NotListed)
        );
    }

    /// "Can't people spoof their way in?": the only thing that gets someone in without the
    /// host's answer through "people you've played with" is a valid friend pass (`friend`, which
    /// join.rs sets from nothing else). Saying "friends", being on the network or coming from the
    /// list never does.
    #[test]
    fn only_a_friend_pass_gets_in_without_asking() {
        let r = RoomNow {
            visibility: Visibility::Public,
            ..room()
        };
        assert!(r.approval.friends);
        for via in [
            Via::Friends,
            Via::Nearby,
            Via::Rooms,
            Via::Invite,
            Via::Group,
        ] {
            assert_eq!(gate(&r, &asker(via)), Gate::Ask, "{via:?} without a pass");
        }
        let pass = |via| Asker {
            friend: true,
            ..asker(via)
        };
        assert_eq!(gate(&r, &pass(Via::Again)), Gate::LetIn);
        // A pass works on every way in (13.1.10): beside a link, a code, from the list; not for
        // another controller of a PS5 already in (the host decides those by the group).
        for via in [Via::Invite, Via::Rooms, Via::Friends, Via::Nearby] {
            assert_eq!(gate(&r, &pass(via)), Gate::LetIn, "{via:?}");
        }
        let code = Asker {
            code: true,
            ..pass(Via::Rooms)
        };
        assert_eq!(
            gate(&room(), &code),
            Gate::LetIn,
            "a code in a Private room"
        );
        assert_eq!(gate(&r, &pass(Via::Group)), Gate::Ask);
        // The host wants to be asked: a pass asks too.
        let ask_me = RoomNow {
            approval: Approval {
                friends: false,
                ..Approval::default()
            },
            ..r
        };
        assert_eq!(gate(&ask_me, &pass(Via::Again)), Gate::Ask);
        // Blocked, locked or full: a pass changes nothing.
        let blocked = Asker {
            blocked: true,
            ..pass(Via::Again)
        };
        assert_eq!(gate(&r, &blocked), Gate::Refuse(Refusal::No));
        let locked = RoomNow { locked: true, ..r };
        assert_eq!(
            gate(&locked, &pass(Via::Again)),
            Gate::Refuse(Refusal::Locked)
        );
    }

    /// The host's name in rooms is a person's: the one they typed, the owner in the computer's
    /// name, or this install's friendly name. Never the machine's.
    #[test]
    fn the_hosts_name_is_never_a_machine_name() {
        let typed = RoomCfg {
            player: Some("Alex".into()),
            ..RoomCfg::default()
        };
        assert_eq!(host_player(&typed, "DESKTOP-4F2A1C", "seed"), "Alex");
        let none = RoomCfg::default();
        assert_eq!(host_player(&none, "Sam's MacBook Pro", "seed"), "Sam");
        assert_eq!(host_player(&none, "Sam\u{2019}s iPhone", "seed"), "Sam");
        let nick = friendly_name("seed");
        for machine in [
            "DESKTOP-4F2A1C",
            "MacBook-Pro-3",
            "localhost",
            "Android device",
            "iPhone or iPad",
            "Docker",
            "macOS computer",
            "raspberrypi",
            "PC-7's backup disk",
            "",
        ] {
            assert_eq!(host_player(&none, machine, "seed"), nick, "{machine}");
        }
        // The same install, the same name; another install, most likely another.
        assert_eq!(friendly_name("seed"), nick);
        assert_ne!(friendly_name("seed"), friendly_name("another seed"));
        // Every friendly name passes the name rules, as a player and as "<name>'s room".
        for a in NAME_FIRST {
            for b in NAME_SECOND {
                let n = format!("{a} {b}");
                assert_eq!(player_name(&n).as_deref(), Ok(n.as_str()));
                let room = default_name(&n);
                assert_eq!(room_name(&room).as_deref(), Ok(room.as_str()));
            }
        }
        assert_eq!(none.name_for(&nick), format!("{nick}'s room"));
        // Kept with the room's settings, and a broken one is dropped.
        let s = typed.stored().unwrap();
        assert_eq!(s, json!({"player": "Alex"}));
        assert_eq!(RoomCfg::from_stored(Some(&s)), typed);
        assert_eq!(
            RoomCfg::from_stored(Some(&json!({"player": "www.example.com"}))),
            RoomCfg::default()
        );
    }

    #[test]
    fn locked_full_blocked_and_old() {
        let r = RoomNow {
            locked: true,
            ..room()
        };
        // Locked: every path, invites included.
        assert_eq!(gate(&r, &asker(Via::Invite)), Gate::Refuse(Refusal::Locked));
        let r = RoomNow {
            guests_in: 3,
            ..room()
        };
        assert_eq!(
            gate(&r, &asker(Via::Invite)),
            Gate::Refuse(Refusal::Full { allowed: 3, in_: 3 })
        );
        assert_eq!(
            Refusal::Full { allowed: 3, in_: 3 }.json(),
            json!({"stage": "refused", "why": "full", "allowed": 3, "in": 3})
        );
        // Pending asks don't count against the size, but at most MAX_PENDING wait.
        let r = RoomNow {
            guests_in: 2,
            pending: 3,
            ..room()
        };
        assert_eq!(gate(&r, &asker(Via::Invite)), Gate::Ask);
        let r = RoomNow {
            pending: MAX_PENDING,
            ..room()
        };
        assert!(matches!(
            gate(&r, &asker(Via::Invite)),
            Gate::Refuse(Refusal::Full { .. })
        ));
        // Blocked people hear a plain no.
        let b = Asker {
            blocked: true,
            ..asker(Via::Invite)
        };
        assert_eq!(gate(&room(), &b), Gate::Refuse(Refusal::No));
        assert_eq!(Refusal::No.word(), "denied");
        // Two versions back still plays; three is told to update.
        assert_eq!(
            gate(
                &room(),
                &Asker {
                    proto: None,
                    ..asker(Via::Invite)
                }
            ),
            Gate::Ask
        );
        assert!(proto_ok(Some(PROTO - PROTO_WINDOW)));
        assert!(!proto_ok_at(Some(1), 4));
        assert!(proto_ok_at(Some(2), 4));
    }

    #[test]
    fn passwords_and_approvals() {
        let r = RoomNow {
            visibility: Visibility::Public,
            password_set: true,
            ..room()
        };
        // Invites never need the password.
        assert_eq!(gate(&r, &asker(Via::Invite)), Gate::Ask);
        let with = |pw| Asker {
            password: pw,
            ..asker(Via::Rooms)
        };
        assert_eq!(
            gate(&r, &with(PwCheck::Missing)),
            Gate::Refuse(Refusal::Password(None))
        );
        assert_eq!(
            gate(&r, &with(PwCheck::Wrong(4))),
            Gate::Refuse(Refusal::Password(Some(4)))
        );
        assert_eq!(
            gate(&r, &with(PwCheck::LockedOut(600))),
            Gate::Refuse(Refusal::LockedOut(600))
        );
        assert_eq!(gate(&r, &with(PwCheck::Ok)), Gate::Ask);
        // "The password lets people in without asking".
        let auto = RoomNow {
            approval: Approval {
                password: true,
                ..Approval::default()
            },
            ..r
        };
        assert_eq!(gate(&auto, &with(PwCheck::Ok)), Gate::LetIn);
        // Friends get in without asking by default; strangers from Rooms never do by that.
        let friend = Asker {
            friend: true,
            ..asker(Via::Again)
        };
        assert_eq!(gate(&room(), &friend), Gate::LetIn);
        let off = RoomNow {
            approval: Approval {
                friends: false,
                ..Approval::default()
            },
            ..room()
        };
        assert_eq!(gate(&off, &friend), Gate::Ask);
        let stranger = Asker {
            friend: true,
            ..asker(Via::Rooms)
        };
        let public = RoomNow {
            visibility: Visibility::Public,
            ..room()
        };
        // A pass works from the list too (13.1.10: on every way in); without one, the host asks.
        assert_eq!(gate(&public, &stranger), Gate::LetIn);
        assert_eq!(gate(&public, &asker(Via::Rooms)), Gate::Ask);
        // Household PS5s only when the host opted in (nearby: a Public room's way in).
        let home = Asker {
            household: true,
            ..asker(Via::Nearby)
        };
        assert_eq!(gate(&public, &home), Gate::Ask);
        let opted = RoomNow {
            approval: Approval {
                household: true,
                ..Approval::default()
            },
            ..public
        };
        assert_eq!(gate(&opted, &home), Gate::LetIn);
        // A Private room takes no nearby ask, household or not.
        assert_eq!(
            gate(
                &RoomNow {
                    visibility: Visibility::Private,
                    ..opted
                },
                &home
            ),
            Gate::Refuse(Refusal::NotListed)
        );
    }

    #[test]
    fn host_away_refuses_asks_but_auto_still_admits() {
        let r = RoomNow {
            host_away: true,
            ..room()
        };
        assert_eq!(
            gate(&r, &asker(Via::Invite)),
            Gate::Refuse(Refusal::HostAway)
        );
        let friend = Asker {
            friend: true,
            ..asker(Via::Again)
        };
        assert_eq!(gate(&r, &friend), Gate::LetIn);
    }

    #[test]
    fn settings_keep_only_what_differs_and_read_field_by_field() {
        assert_eq!(RoomCfg::default().stored(), None);
        let c = RoomCfg {
            name: Some("Couch chaos".into()),
            visibility: Visibility::Public,
            ..RoomCfg::default()
        };
        let s = c.stored().unwrap();
        assert_eq!(s, json!({"name": "Couch chaos", "visibility": "public"}));
        assert_eq!(RoomCfg::from_stored(Some(&s)), c);
        // Friends (13.0 to 13.1.9) is Private now, saved or sent.
        let old = json!({"name": "Couch chaos", "visibility": "friends"});
        assert_eq!(
            RoomCfg::from_stored(Some(&old)).visibility,
            Visibility::Private
        );
        assert_eq!(
            serde_json::from_value::<Visibility>(json!("friends")).unwrap(),
            Visibility::Private
        );
        // A broken field keeps its default; the others load.
        let bad = json!({"name": "ab", "visibility": "secret", "watchers": 99, "lang": "xx",
                         "region": "mars", "nearby": false});
        let r = RoomCfg::from_stored(Some(&bad));
        assert_eq!(
            r,
            RoomCfg {
                nearby: false,
                ..RoomCfg::default()
            }
        );
        assert_eq!(RoomCfg::from_stored(None), RoomCfg::default());
        // Defaults by visibility.
        let p = RoomCfg {
            visibility: Visibility::Public,
            ..RoomCfg::default()
        };
        assert_eq!(
            (p.chat(), p.voice(), p.start_muted()),
            (ChatMode::Quick, VoiceMode::Ptt, true)
        );
        assert_eq!(
            (
                RoomCfg::default().chat(),
                RoomCfg::default().voice(),
                RoomCfg::default().start_muted()
            ),
            (ChatMode::On, VoiceMode::Open, false)
        );
        assert_eq!(RoomCfg::default().name_for("Sam"), "Sam's room");
        assert_eq!(RoomCfg::default().name_for(""), "Friend's room");
    }

    #[test]
    fn names_follow_the_rules() {
        assert_eq!(room_name("  Couch  chaos ").unwrap(), "Couch chaos");
        assert!(room_name("ab").is_err());
        assert!(room_name("PS5Upload night").is_err());
        assert_eq!(guest_name("Sam"), "Sam");
        assert_eq!(guest_name("  "), "");
        assert_eq!(guest_name("visit www site"), "");
        assert_eq!(guest_name(&"Sam ".repeat(10)).chars().count(), 23);
        // A long name is held to the same rules as a short one.
        let long = |head: &str| format!("{head}{}", " and some more words".repeat(2));
        assert_eq!(guest_name(&long("visit www site")), "");
        assert_eq!(guest_name(&long("see example.com")), "");
        assert_eq!(guest_name(&long("<b>Host</b>")), "");
        assert_eq!(
            guest_name(&"x".repeat(40)),
            "",
            "one letter 24 times is spam"
        );
        let hidden = guest_name("Sam\u{202e}\u{200b} the very long named friend");
        assert!(hidden.starts_with("Sam the very"), "{hidden}");
        assert!(hidden.chars().count() <= 24 && !hidden.contains('\u{202e}'));
        assert_eq!(default_name(&"N".repeat(40)).chars().count(), 31);
    }

    #[test]
    fn wrong_passwords_lock_out_after_five() {
        let mut t = PwTries::default();
        let now = Instant::now();
        for left in (1..PW_TRIES).rev() {
            assert_eq!(t.wrong("ip:a", now), PwCheck::Wrong(left));
        }
        assert_eq!(
            t.wrong("ip:a", now),
            PwCheck::LockedOut(PW_LOCKOUT.as_secs())
        );
        assert!(t.wait("ip:a", now).is_some());
        assert_eq!(t.wait("ip:b", now), None, "another address may still try");
        assert_eq!(t.wait("ip:a", now + PW_LOCKOUT), None, "the wait ends");
        // 20 wrong in a room pause password knocks for everyone.
        let mut t = PwTries::default();
        for i in 0..PW_ROOM_TRIES {
            t.wrong(&format!("ip:{i}"), now);
        }
        assert!(t.warned);
        assert!(t.wait("ip:new", now).is_some());
    }

    /// A room code (13.1.10) is checked in constant time against the current one, any case and
    /// with a dash; a wrong, old, misshapen or missing one counts toward the guesser's lockout
    /// with wrong passwords, never toward the room's ("many wrong passwords").
    #[test]
    fn room_codes_are_checked_and_wrong_ones_lock_out_with_passwords() {
        let now = Instant::now();
        let who = |c: &str| Who {
            cid: Some(format!("codetest-{c}")),
            ..Who::default()
        };
        let a = who("a");
        assert_eq!(check_code("K7M2QX", Some("K7M2QX"), &a, now), PwCheck::Ok);
        assert_eq!(check_code("k7m-2qx", Some("K7M2QX"), &a, now), PwCheck::Ok);
        assert_eq!(
            check_code(" K7M 2QX ", Some("K7M2QX"), &a, now),
            PwCheck::Ok
        );
        // Wrong, none out, not of the alphabet (O, 0, I, 1 are never in a code), too short.
        assert_eq!(
            check_code("K7M2QY", Some("K7M2QX"), &a, now),
            PwCheck::Wrong(PW_TRIES - 1)
        );
        assert_eq!(
            check_code("K7M2QX", None, &a, now),
            PwCheck::Wrong(PW_TRIES - 2)
        );
        assert_eq!(
            check_code("O0I1OO", Some("O0I1OO"), &a, now),
            PwCheck::Wrong(PW_TRIES - 3)
        );
        assert_eq!(check_code("", Some("K7M2QX"), &a, now), PwCheck::Wrong(1));
        assert_eq!(
            check_code("K7M2Q", Some("K7M2QX"), &a, now),
            PwCheck::LockedOut(PW_LOCKOUT.as_secs())
        );
        // Locked out: even the right code waits, and so does a password.
        assert!(matches!(
            check_code("K7M2QX", Some("K7M2QX"), &a, now),
            PwCheck::LockedOut(_)
        ));
        assert!(matches!(
            check_password(true, Some("x"), &a, now),
            PwCheck::LockedOut(_) | PwCheck::NotNeeded
        ));
        assert_eq!(
            check_code("K7M2QX", Some("K7M2QX"), &a, now + PW_LOCKOUT),
            PwCheck::Ok,
            "the wait ends"
        );
        // Someone else is not held up.
        assert_eq!(
            check_code("K7M2QX", Some("K7M2QX"), &who("b"), now),
            PwCheck::Ok
        );
        // Wrong passwords count toward the same lockout; wrong codes never toward the room's
        // ("many wrong passwords": the host is not asked to change it).
        let mut t = PwTries::default();
        for _ in 0..PW_TRIES - 1 {
            t.wrong("cid:x", now);
        }
        assert_eq!(
            t.wrong_code("cid:x", now),
            PwCheck::LockedOut(PW_LOCKOUT.as_secs())
        );
        assert!(!t.warned && t.room.len() == PW_TRIES - 1);
        // Many wrong codes in the room, from anyone: the host is told (not before), and nobody
        // else is held up by it.
        let mut t = PwTries::default();
        for i in 0..CODE_ROOM_WRONG - 1 {
            t.wrong_code(&format!("cid:{i}"), now);
        }
        assert!(!t.code_warned);
        t.wrong_code("cid:last", now);
        assert!(t.code_warned && !t.warned);
        assert_eq!(t.wait("cid:new", now), None);
        // Spread past the window they never add up.
        let mut t = PwTries::default();
        for i in 0..CODE_ROOM_WRONG * 2 {
            t.wrong_code(&format!("cid:{i}"), now + PW_WINDOW * (i as u32) / 10);
        }
        assert!(!t.code_warned);
    }

    /// A verified code opens the way into a room of any visibility; the password and the host's
    /// answer still apply as for the way the knock says.
    #[test]
    fn a_room_code_opens_the_way_in_and_nothing_more() {
        let private = RoomNow {
            password_set: true,
            approval: Approval {
                password: true,
                ..Approval::default()
            },
            ..room()
        };
        assert_eq!(private.visibility, Visibility::Private);
        let rooms = |code, pw| Asker {
            code,
            password: pw,
            ..asker(Via::Rooms)
        };
        assert_eq!(
            gate(&private, &rooms(false, PwCheck::Ok)),
            Gate::Refuse(Refusal::NotListed)
        );
        assert_eq!(
            gate(&private, &rooms(true, PwCheck::Missing)),
            Gate::Refuse(Refusal::Password(None))
        );
        assert_eq!(
            gate(&private, &rooms(true, PwCheck::Wrong(3))),
            Gate::Refuse(Refusal::Password(Some(3)))
        );
        // The password lets in without asking only when the host said so.
        assert_eq!(gate(&private, &rooms(true, PwCheck::Ok)), Gate::LetIn);
        let ask_me = RoomNow {
            approval: Approval::default(),
            ..private
        };
        assert_eq!(gate(&ask_me, &rooms(true, PwCheck::Ok)), Gate::Ask);
        // No password set: the host decides.
        let open = RoomNow {
            password_set: false,
            ..room()
        };
        assert_eq!(gate(&open, &rooms(true, PwCheck::NotNeeded)), Gate::Ask);
        // Locked, blocked, full and old are as before.
        let locked = RoomNow {
            locked: true,
            ..open
        };
        assert_eq!(
            gate(&locked, &rooms(true, PwCheck::NotNeeded)),
            Gate::Refuse(Refusal::Locked)
        );
        let blocked = Asker {
            blocked: true,
            ..rooms(true, PwCheck::NotNeeded)
        };
        assert_eq!(gate(&open, &blocked), Gate::Refuse(Refusal::No));
    }

    /// A card carries the fingerprint of the room's code, never the code; a Private room's
    /// summary also what a knock needs, which the hub keeps for its lookup by code only.
    #[test]
    fn a_card_carries_the_codes_fingerprint_and_never_the_code() {
        let pk = "A".repeat(87);
        let ck = ps5upload_hub::rooms::code_key("K7M2QX");
        {
            let c = RoomCfg {
                visibility: Visibility::Public,
                ..RoomCfg::default()
            };
            let mut a = ad(&c, "Sam", "4F2A", None, 1, 4, true, false, &pk, 0).unwrap();
            let before = a.clone();
            with_code(&mut a, None, &pk, true, (0, 2));
            assert_eq!(a, before, "no code out: nothing");
            with_code(&mut a, Some("k7m-2qx"), &pk, true, (0, 2));
            assert_eq!(a["ck"], ck);
            assert!(!a.to_string().contains("K7M2QX"));
            let k = ps5upload_hub::rooms::parse_card(&a, &[]).unwrap();
            assert_eq!(k.ck.as_deref(), Some(ck.as_str()));
        }
        let c = RoomCfg::default();
        let mut s = summary_ad(&c, None, 1, 4).unwrap();
        with_code(&mut s, Some("K7M2QX"), &pk, true, (1, 2));
        let mut keys: Vec<&str> = s.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["ck", "game", "pk", "proto", "pw", "slots", "sum", "ver", "viewers"]
        );
        assert!(!s.to_string().contains("K7M2QX"));
        let k = ps5upload_hub::rooms::parse_card(&s, &[]).unwrap();
        assert_eq!(k.sum, ps5upload_hub::rooms::Summary::Only);
        assert_eq!(k.ck.as_deref(), Some(ck.as_str()));
        assert_eq!(
            (k.pk.as_deref(), k.pw, k.viewers),
            (Some(pk.as_str()), true, (1, 2))
        );
        assert!(k.name.is_empty() && k.host.is_empty() && k.tag.is_empty());
        // Without a code the summary is as before.
        let mut s = summary_ad(&c, None, 1, 4).unwrap();
        with_code(&mut s, None, &pk, true, (1, 2));
        assert!(s.get("pk").is_none() && s.get("ck").is_none());
    }

    #[test]
    fn preview_never_holds_addresses_or_tags_and_follows_the_switches() {
        let p = PreviewIn {
            host_name: "Sam".into(),
            host_tag: "4F2A".into(),
            cfg: RoomCfg::default(),
            size: 4,
            password: true,
            game: Some(Game {
                title: "ASTRO BOT".into(),
                id: "PPSA01234".into(),
                picked: false,
            }),
            stream: Some(
                json!({"res": "1080p", "fps": 60, "codec": "hevc", "kbps": 15000, "hdr": false}),
            ),
            codec: Some("hevc"),
            host_link: Some((2, "excellent")),
            players: vec![
                PreviewPlayer {
                    name: "Sam".into(),
                    seat: 1,
                    kind: "host",
                    tier: None,
                    rtt_ms: None,
                },
                PreviewPlayer {
                    name: "Mia".into(),
                    seat: 2,
                    kind: "ps5",
                    tier: Some("good"),
                    rtt_ms: Some(31),
                },
            ],
            asking: 1,
            open_for: Duration::from_secs(42 * 60 + 5),
            viewers: (1, 2),
            locked: false,
        };
        let v = preview(&p);
        assert_eq!(v["proto"], PROTO);
        assert_eq!(v["host"]["playing_for_min"], 42);
        assert_eq!(v["players"][1]["name"], "Mia");
        assert_eq!(v["players"][1]["rtt_ms"], 31);
        assert_eq!(v["room"]["name"], "Sam's room");
        assert_eq!(v["stream"]["codec"], "hevc");
        let text = v.to_string();
        for never in ["192.168", "\"lan\"", "tailscale", "internet", "tag_sha"] {
            assert!(!text.contains(never), "{never} in {text}");
        }
        // The host hides names, pings, stream and time.
        let hidden = PreviewIn {
            cfg: RoomCfg {
                preview: PreviewShows {
                    names: false,
                    pings: false,
                    stream: false,
                    time: false,
                    check: false,
                },
                ..RoomCfg::default()
            },
            ..p
        };
        let v = preview(&hidden);
        assert!(v["players"][1].get("name").is_none());
        assert!(v["players"][1].get("rtt_ms").is_none());
        assert!(v["stream"].is_null());
        assert!(v["host"]["playing_for_min"].is_null());
        // The codec stays with the stream's line hidden (a PS4 shows H.264 only).
        assert_eq!(v["codec"], "hevc");
        let none = PreviewIn {
            codec: None,
            ..hidden
        };
        assert!(preview(&none)["codec"].is_null());
    }

    #[test]
    fn the_card_says_the_streams_codec() {
        let c = RoomCfg {
            visibility: Visibility::Public,
            ..RoomCfg::default()
        };
        let pk = "P".repeat(44);
        let mut a = ad(&c, "Sam", "4F2A", None, 1, 4, false, false, &pk, 0).unwrap();
        with_codec(&mut a, None);
        assert!(a.get("codec").is_none(), "no session: nothing said");
        with_codec(&mut a, Some("av1"));
        assert!(a.get("codec").is_none(), "only h264 or hevc");
        with_codec(&mut a, Some("h264"));
        assert_eq!(a["codec"], "h264");
        let parsed = ps5upload_hub::rooms::parse_card(&a, &[]).unwrap();
        assert_eq!(parsed.codec, Some("h264"), "the hub keeps it");
        with_codec(&mut a, Some("hevc"));
        assert_eq!(a["codec"], "hevc");
    }

    #[test]
    fn preview_limits_by_address_and_in_all() {
        let mut l = PreviewLimit::default();
        let now = Instant::now();
        let a: IpAddr = "192.168.1.20".parse().unwrap();
        assert!(l.take(a, now).is_ok());
        assert!(l.take(a, now + Duration::from_secs(3)).is_err());
        assert!(l.take(a, now + PREVIEW_GAP).is_ok());
        for i in 0..PREVIEW_PER_MIN - 2 {
            let ip: IpAddr = format!("10.0.{}.1", i + 1).parse().unwrap();
            assert!(l.take(ip, now + PREVIEW_GAP).is_ok());
        }
        let late: IpAddr = "10.9.9.9".parse().unwrap();
        assert!(l.take(late, now + PREVIEW_GAP).is_err());
    }

    #[test]
    fn ads_only_for_friends_and_public() {
        let pk = "A".repeat(87);
        assert!(ad(
            &RoomCfg::default(),
            "Sam",
            "4F2A",
            None,
            0,
            4,
            false,
            false,
            &pk,
            0
        )
        .is_none());
        let c = RoomCfg {
            visibility: Visibility::Public,
            ..RoomCfg::default()
        };
        let a = ad(&c, "Sam", "4F2A", None, 1, 4, true, false, &pk, 1).unwrap();
        assert_eq!(a["slots"], json!([2, 4]));
        assert_eq!(a["proto"], PROTO);
        assert_eq!(a["region"], "auto");
        let p = RoomCfg {
            visibility: Visibility::Public,
            ..c
        };
        let a = ad(&p, "Sam", "4F2A", None, 1, 4, true, false, &pk, 0).unwrap();
        assert_eq!(a["listed"], true);
        // A Public room shows in full: no summary, no time open.
        assert!(a.get("sum").is_none());
        let mut a = a;
        with_open_time(&mut a, 60);
        assert!(a.get("up_s").is_none());
    }

    /// The apps ask for locked summaries through the engine's proxy (`locked=1`).
    #[test]
    fn the_rooms_proxy_passes_the_locked_filter_on() {
        assert_eq!(
            crate::join::room_api::rooms_path(Some("locked=1&only=locked&free=1&evil=1"))
                .as_deref(),
            Some("/rooms?locked=1&only=locked&free=1")
        );
    }

    /// A Private room's summary carries its game, players, protocol, version and time open, and
    /// nothing a stranger could find the room or its host by.
    #[test]
    fn a_private_rooms_summary_carries_nothing_that_finds_the_room() {
        let game = Game {
            title: "Astro Bot".into(),
            id: "PPSA05678".into(),
            picked: false,
        };
        let c = RoomCfg {
            name: Some("Secret den".into()),
            lang: Some("de".into()),
            region: Some("eu-east".into()),
            ..RoomCfg::default()
        };
        assert_eq!(c.visibility, Visibility::Private);
        let mut s = summary_ad(&c, Some(&game), 1, 4).unwrap();
        with_open_time(&mut s, 3_700);
        let mut keys: Vec<&str> = s.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["game", "proto", "slots", "sum", "up_s", "ver"]);
        assert_eq!(s["sum"], "only");
        assert_eq!(s["slots"], json!([2, 4]));
        assert_eq!(s["up_s"], 3_700);
        assert_eq!(s["game"]["title"], "Astro Bot");
        let text = s.to_string();
        for bad in ["Secret den", "eu-east", "\"de\"", "pk", "host", "tag"] {
            assert!(!text.contains(bad), "{bad} in {text}");
        }
        // The hub takes it as a summary and keeps none of the rest.
        let k = ps5upload_hub::rooms::parse_card(&s, &[]).unwrap();
        assert_eq!(k.sum, ps5upload_hub::rooms::Summary::Only);
        // A week at most; none for a Friends or Public room.
        let mut s = summary_ad(&c, None, 0, 2).unwrap();
        with_open_time(&mut s, 30 * 86_400);
        assert_eq!(s["up_s"], UP_MAX_S);
        assert!(s["game"].is_null());
        let c = RoomCfg {
            visibility: Visibility::Public,
            ..RoomCfg::default()
        };
        assert!(summary_ad(&c, None, 0, 2).is_none());
    }

    #[test]
    fn device_tags_are_short_and_checked() {
        let (tag, h) = device_tag(Some("abcdefghijklmnopqrstuv")).unwrap();
        assert_eq!(tag.len(), 4);
        assert_eq!(h.len(), 64);
        assert!(device_tag(Some("short")).is_none());
        assert!(device_tag(Some("has spaces in it!!")).is_none());
        assert!(device_tag(None).is_none());
    }

    #[test]
    fn blocks_match_by_tag_address_or_cid() {
        let b = Block {
            tag_sha256: Some("h1".into()),
            tag: Some("ABCD".into()),
            addr: Some("203.0.113.5".parse().unwrap()),
            cid: Some("cid1".into()),
            name: "Lee".into(),
            at_unix: 0,
            always: false,
        };
        let w = |t: Option<&str>, a: Option<&str>, c: Option<&str>| Who {
            tag_sha256: t.map(str::to_string),
            addr: a.map(|a| a.parse().unwrap()),
            cid: c.map(str::to_string),
        };
        assert!(b.matches(&w(Some("h1"), None, None)));
        assert!(
            b.matches(&w(Some("new"), Some("203.0.113.5"), None)),
            "a reset tag"
        );
        assert!(b.matches(&w(None, None, Some("cid1"))));
        assert!(!b.matches(&w(Some("h2"), Some("203.0.113.6"), Some("cid2"))));
        assert!(tag_is(&b, "abcd"));
    }

    #[test]
    fn somebody_blocked_on_this_computer_is_shown_once() {
        let b = |h: Option<&str>, name: &str, always| Block {
            tag_sha256: h.map(str::to_string),
            tag: None,
            addr: None,
            cid: None,
            name: name.into(),
            at_unix: 0,
            always,
        };
        // A block "always" goes into both lists. Two people without a tag stay two.
        let room = [
            b(Some("h1"), "Lee", true),
            b(None, "Kim", false),
            b(None, "Ana", false),
            b(Some("h2"), "Sam", false),
        ];
        let kept = [b(Some("h1"), "Lee", true), b(Some("h3"), "Max", true)];
        let names: Vec<_> = blocks_shown(&room, &kept)
            .into_iter()
            .map(|b| b.name)
            .collect();
        assert_eq!(names, ["Kim", "Ana", "Sam", "Lee", "Max"]);
    }

    #[test]
    fn caps_say_what_the_room_can_do() {
        assert!(caps().iter().any(|c| c == "chat"));
        assert!(caps().iter().any(|c| c == "voice"));
        assert!(caps().iter().any(|c| c == "preview"));
    }
}
