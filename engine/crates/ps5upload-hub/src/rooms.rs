//! Play Rooms on the hub: room cards, the public list, the friends lookup, relayed previews and
//! knocks (design: play-rooms section 9; wire contract: `PROTOCOL.md`, "Rooms").
//!
//! Everything is in memory and bounded. A card lives on its host engine's lobby socket and dies
//! with it; the list is fetched on demand, cached per query shape and paged by bytes; previews
//! reach a host at most once per room per `preview_ttl`; knocks are counted, never read (the
//! password inside is sealed to the host engine's key: opaque bytes, size-capped). No response
//! ever holds an address, and no log line holds anything a client sent.
//!
//! Protection is layered cheapest first: blocklist and per-client token buckets
//! (`throttle.rs`, sized for people) before parsing, parsing before the one-hash proof of work,
//! the cache before any scan; under global load the hub goes into cut-back mode on its own; the
//! kill switches and the blocklist change at run time without a redeploy.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{ConnectInfo, Path, RawQuery, State as AxState};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use serde_json::value::RawValue;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::config::{Cidr, RoomsConfig};
use crate::geo::{country_region, est_ms, refine, Geo, Region};
use crate::hub::{client_ip, is_b64url, random_b64, Out, State, GID_LEN, ROOM_LEN};
use crate::limits::IpKey;
use crate::names::clean_name;
use crate::throttle::{Bucket, Class, Throttle, Verdict};
use crate::{Field, Shared};

/// What a lobby host is told the hub can do (`hosted.caps`).
pub const HUB_CAPS: [&str; 7] = ["ads", "cid", "knock", "preview", "status", "sum", "v16"];

/// What the proof of work hashes before the nonce and the answer.
const POW_DOMAIN: &[u8] = b"ps5upload-hub ad\0";
/// What the per-room client id hashes before the room.
const CID_DOMAIN: &[u8] = b"ps5upload-hub cid\0";
/// Bytes a response costs on the wire beyond its body (headers, TLS, TCP): an estimate used for
/// the traffic budget.
const HTTP_OVERHEAD: u64 = 160;
const WS_OVERHEAD: u64 = 30;
/// The 21 app languages a card may name.
const LANGS: [&str; 21] = [
    "ar", "bn", "de", "en", "es", "fa", "fr", "hi", "hu", "id", "it", "ja", "ko", "pl", "pt-BR",
    "ru", "th", "tr", "vi", "zh-CN", "zh-TW",
];

// ── Counters ────────────────────────────────────────────────────────────────────────────────────

/// Counters by a fixed set of names (labels are fixed strings: nothing a client sent).
pub struct Counters<const N: usize> {
    names: [&'static str; N],
    vals: [AtomicU64; N],
}

impl<const N: usize> Counters<N> {
    const fn new(names: [&'static str; N]) -> Self {
        Self {
            names,
            vals: [const { AtomicU64::new(0) }; N],
        }
    }

    pub fn add(&self, name: &'static str, n: u64) {
        match self.names.iter().position(|x| *x == name) {
            Some(i) => self.vals[i].fetch_add(n, Ordering::Relaxed),
            None => {
                debug_assert!(false, "unknown counter {name}");
                0
            }
        };
    }

    pub fn inc(&self, name: &'static str) {
        self.add(name, 1);
    }

    pub fn get(&self, name: &str) -> u64 {
        self.names
            .iter()
            .position(|x| *x == name)
            .map(|i| self.vals[i].load(Ordering::Relaxed))
            .unwrap_or(0)
    }

    pub fn total(&self) -> u64 {
        self.vals.iter().map(|v| v.load(Ordering::Relaxed)).sum()
    }

    fn render(&self, s: &mut String, metric: &str, label: &str, help: &str) {
        use std::fmt::Write as _;
        let _ = writeln!(s, "# HELP {metric} {help}\n# TYPE {metric} counter");
        for (i, n) in self.names.iter().enumerate() {
            let _ = writeln!(
                s,
                "{metric}{{{label}=\"{n}\"}} {}",
                self.vals[i].load(Ordering::Relaxed)
            );
        }
    }
}

/// Rooms counters (`/metrics`, next to the hub's own).
pub struct RoomMetrics {
    pub ads: Counters<3>,
    pub ads_removed: Counters<7>,
    pub ads_refused: Counters<11>,
    pub list: Counters<6>,
    pub status: Counters<5>,
    pub art: Counters<5>,
    /// `/rooms/find` (13.1.10): found, missed, limited (too many misses), and the gate's words.
    pub find: Counters<6>,
    /// `/consoles/find` (13.1.13): found, missed, limited (too many misses, shared with
    /// `/rooms/find`), and the gate's words.
    pub consoles_find: Counters<5>,
    /// `/self/find` (13.1.35): found (any blob), missed, limited, and the gate's words.
    pub self_find: Counters<5>,
    /// `scode` (13.1.35): a code set or cleared, refused.
    pub self_codes: Counters<2>,
    pub previews: Counters<9>,
    pub knocks: Counters<7>,
    pub out_bytes: Counters<10>,
    pub throttled: Counters<6>,
    /// Test hook: a resident size to use instead of the real one (0: the real one).
    mem_override: AtomicU64,
}

impl Default for RoomMetrics {
    fn default() -> Self {
        Self {
            ads: Counters::new(["created", "updated", "renewed"]),
            ads_removed: Counters::new([
                "unad", "closed", "expired", "stale", "off", "blocked", "old",
            ]),
            ads_refused: Counters::new([
                "name", "game", "limit", "busy", "pow", "off", "blocked", "bad", "old", "rate",
                "no_lobby",
            ]),
            // `update`: an old app that does not name itself, answered with the update card
            // (`update_answer`).
            list: Counters::new(["hit", "miss", "limited", "off", "blocked", "update"]),
            status: Counters::new(["ok", "limited", "off", "blocked", "update"]),
            art: Counters::new(["ok", "limited", "off", "blocked", "update"]),
            find: Counters::new(["found", "missed", "limited", "off", "blocked", "update"]),
            consoles_find: Counters::new(["found", "missed", "limited", "blocked", "update"]),
            self_find: Counters::new(["found", "missed", "limited", "blocked", "update"]),
            self_codes: Counters::new(["set", "refused"]),
            previews: Counters::new([
                "relayed", "answered", "cached", "timeout", "off", "limited", "none", "refused",
                "update",
            ]),
            knocks: Counters::new([
                "forwarded",
                "pending",
                "client",
                "ip",
                "not_approved",
                "off",
                "bad",
            ]),
            out_bytes: Counters::new([
                "list", "status", "preview", "ws", "admin", "refused", "art", "find", "console",
                "self",
            ]),
            throttled: Counters::new(["list", "status", "preview", "knock", "connect", "socket"]),
            mem_override: AtomicU64::new(0),
        }
    }
}

impl RoomMetrics {
    /// Counts `body` bytes of `class` going out, plus the wire overhead of one message.
    pub fn out(&self, class: &'static str, body: usize) {
        let over = if class == "ws" {
            WS_OVERHEAD
        } else {
            HTTP_OVERHEAD
        };
        self.out_bytes.add(class, body as u64 + over);
    }

    /// Tests: pretend the process holds `bytes` (0: measure it).
    pub fn set_resident_for_test(&self, bytes: u64) {
        self.mem_override.store(bytes, Ordering::Relaxed);
    }

    fn resident(&self) -> Option<u64> {
        match self.mem_override.load(Ordering::Relaxed) {
            0 => resident_bytes(),
            n => Some(n),
        }
    }
}

/// The process's resident memory (Linux; elsewhere unknown, so no memory-based cut-back).
pub fn resident_bytes() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let s = std::fs::read_to_string("/proc/self/statm").ok()?;
        let pages: u64 = s.split_whitespace().nth(1)?.parse().ok()?;
        Some(pages * 4096)
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

// ── Control: kill switches and the blocklist ────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CutbackMode {
    Auto,
    On,
    Off,
}

/// Control lines as read (env, file or admin): every field optional, lists added together.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ControlInput {
    pub rooms: Option<bool>,
    pub preview: Option<bool>,
    pub knocks: Option<bool>,
    pub min_proto: Option<u32>,
    pub latest_proto: Option<u32>,
    pub app_latest: Option<String>,
    pub cutback: Option<CutbackMode>,
    pub client_gate: Option<crate::client::Gate>,
    /// `Some(None)`: `min_engine off` (any version).
    pub min_engine: Option<Option<crate::client::Version>>,
    pub min_play: Option<Option<crate::client::Version>>,
    pub tell_old: Option<bool>,
    pub tags: Vec<String>,
    pub ips: Vec<Cidr>,
    pub words: Vec<String>,
}

/// Parses control lines (`key value`, separated by new lines or `;`, `#` comments):
/// `rooms on|off`, `preview on|off`, `knocks on|off`, `min_proto N`, `latest_proto N`,
/// `app_latest 13.0.0`, `cutback auto|on|off`, `client_gate off|report|enforce`,
/// `min_engine 13.0.17|off`, `min_play 1.2.0|off`, `tell_old on|off`, `tag 4F2A`, `ip 203.0.113.0/24`, `word xyz`.
/// Returns the input and how many lines were not understood (never their text).
pub fn parse_control(text: &str) -> (ControlInput, usize) {
    let mut c = ControlInput::default();
    let mut bad = 0;
    let flag = |v: &str| match v {
        "on" => Some(true),
        "off" => Some(false),
        _ => None,
    };
    for line in text.split(['\n', ';']) {
        let line = line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let (k, v) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
        let v = v.trim();
        let ok = match k.to_ascii_lowercase().as_str() {
            "rooms" => flag(v).map(|f| c.rooms = Some(f)).is_some(),
            "preview" => flag(v).map(|f| c.preview = Some(f)).is_some(),
            "knocks" => flag(v).map(|f| c.knocks = Some(f)).is_some(),
            "min_proto" => v.parse().map(|n| c.min_proto = Some(n)).is_ok(),
            "latest_proto" => v.parse().map(|n| c.latest_proto = Some(n)).is_ok(),
            "app_latest" => {
                let ok = valid_ver(v);
                if ok {
                    c.app_latest = Some(v.to_string());
                }
                ok
            }
            "cutback" => {
                let m = match v {
                    "auto" => Some(CutbackMode::Auto),
                    "on" => Some(CutbackMode::On),
                    "off" => Some(CutbackMode::Off),
                    _ => None,
                };
                m.map(|m| c.cutback = Some(m)).is_some()
            }
            "tell_old" => flag(v).map(|f| c.tell_old = Some(f)).is_some(),
            "client_gate" => crate::client::Gate::parse(v)
                .map(|g| c.client_gate = Some(g))
                .is_some(),
            "min_engine" | "min_play" => {
                let ver = match v {
                    "off" => Some(None),
                    _ => crate::client::Version::parse(v).map(Some),
                };
                let slot = if k.eq_ignore_ascii_case("min_engine") {
                    &mut c.min_engine
                } else {
                    &mut c.min_play
                };
                ver.map(|x| *slot = Some(x)).is_some()
            }
            "tag" => {
                let ok = v.len() == 4 && v.bytes().all(|b| b.is_ascii_hexdigit());
                if ok {
                    c.tags.push(v.to_ascii_uppercase());
                }
                ok
            }
            "ip" => v.parse::<Cidr>().map(|x| c.ips.push(x)).is_ok(),
            "word" => {
                let ok = !v.is_empty() && v.chars().count() <= 32;
                if ok {
                    c.words.push(v.to_lowercase());
                }
                ok
            }
            _ => false,
        };
        if !ok {
            bad += 1;
        }
    }
    (c, bad)
}

/// The switches in force: the config, then `HUB_BLOCKLIST`, then the run-time overlay.
#[derive(Clone, Debug)]
pub struct Control {
    pub rooms: bool,
    pub preview: bool,
    pub knocks: bool,
    pub min_proto: u32,
    pub latest_proto: u32,
    pub app_latest: Option<String>,
    pub cutback: CutbackMode,
    /// The client gate (`client.rs`).
    pub client: crate::client::Policy,
    pub tags: HashSet<String>,
    pub ips: Vec<Cidr>,
    pub words: Vec<String>,
}

impl Control {
    pub fn merge(cfg: &RoomsConfig, base: &ControlInput, over: Option<&ControlInput>) -> Control {
        let mut c = Control {
            rooms: cfg.enabled,
            preview: cfg.previews,
            knocks: cfg.knocks,
            min_proto: cfg.min_proto,
            latest_proto: cfg.latest_proto,
            app_latest: cfg.app_latest.clone(),
            cutback: CutbackMode::Auto,
            client: crate::client::Policy {
                gate: cfg.client_gate,
                min_engine: cfg.client_min_engine,
                min_play: cfg.client_min_play,
                tell_old: cfg.client_tell_old,
            },
            tags: HashSet::new(),
            ips: Vec::new(),
            words: Vec::new(),
        };
        for i in std::iter::once(base).chain(over) {
            if let Some(v) = i.rooms {
                c.rooms = v;
            }
            if let Some(v) = i.preview {
                c.preview = v;
            }
            if let Some(v) = i.knocks {
                c.knocks = v;
            }
            if let Some(v) = i.min_proto {
                c.min_proto = v;
            }
            if let Some(v) = i.latest_proto {
                c.latest_proto = v;
            }
            if let Some(v) = &i.app_latest {
                c.app_latest = Some(v.clone());
            }
            if let Some(v) = i.cutback {
                c.cutback = v;
            }
            if let Some(v) = i.client_gate {
                c.client.gate = v;
            }
            if let Some(v) = i.min_engine {
                c.client.min_engine = v;
            }
            if let Some(v) = i.min_play {
                c.client.min_play = v;
            }
            if let Some(v) = i.tell_old {
                c.client.tell_old = v;
            }
            c.tags.extend(i.tags.iter().cloned());
            c.ips.extend(i.ips.iter().copied());
            c.words.extend(i.words.iter().cloned());
        }
        c.latest_proto = c.latest_proto.max(c.min_proto);
        c
    }

    pub fn ip_blocked(&self, key: IpKey) -> bool {
        if self.ips.is_empty() {
            return false;
        }
        let addr = key_addr(key);
        self.ips.iter().any(|c| c.contains(addr))
    }
}

/// The address an [`IpKey`] stands for (an IPv6 /64 as its first address).
fn key_addr(key: IpKey) -> IpAddr {
    match key {
        IpKey::V4(v) => IpAddr::V4(v.into()),
        IpKey::V6Prefix(p) => IpAddr::V6((u128::from(p) << 64).into()),
    }
}

// ── Cards ───────────────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RegionPref {
    /// The host hid it.
    Hidden,
    /// From the connection's country, refined by the engine's own (time-zone) region if given.
    Auto(Option<Region>),
}

/// A checked card: only these fields ever reach the list.
#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    pub listed: bool,
    pub locked: bool,
    pub name: String,
    pub host: String,
    pub tag: String,
    pub game: Option<(String, String)>,
    pub proto: u32,
    pub ver: String,
    pub caps: Vec<String>,
    pub slots: (u8, u8),
    /// Viewers `(in, max)`: people who watch without a player's place. `(0, 0)`: the room takes
    /// none, which is also what a card without the field says (an engine before 13.0.8).
    pub viewers: (u8, u8),
    pub pw: bool,
    pub lang: Option<&'static str>,
    region: RegionPref,
    pub pk: Option<String>,
    /// The game's cover as a blur code (opaque here), with the short id the list carries.
    pub art: Option<Art>,
    /// How reachable the host's network is, as its own engine's connection check found it: `o`
    /// (a port is open), `m` (hole punching works with most guests) or `s` (strict). None: not
    /// said (an engine before 13.0.8, or one that has not checked yet).
    pub net: Option<&'static str>,
    /// Whether this room also shows in the list as a locked summary (13.0.19, `sum`).
    pub sum: Summary,
    /// How long the room has been open, as its host said (`up_s`), at the moment the card came.
    pub up_s: Option<u32>,
    /// The fingerprint of the room's invite code (`ck`, 13.1.10): [`CK_LEN`] base64url
    /// characters, never the code. `/rooms/find` answers this card for it, whatever its
    /// visibility. None: not said, or not a fingerprint (dropped, never a reason to refuse).
    pub ck: Option<String>,
    /// The stream's codec (`codec`, 13.1.11): "h264" or "hevc". An app that shows H.264 only
    /// (PS5Upload Play on a PS4) marks the other rooms. None: not said (an older engine, or no
    /// stream yet); anything else is dropped, never a reason to refuse.
    pub codec: Option<&'static str>,
}

/// The stream codecs a card may say ([`Card::codec`]).
pub const CODECS: [&str; 2] = ["h264", "hevc"];

/// A card's `codec`: one of [`CODECS`], else none.
pub fn valid_codec(s: &str) -> Option<&'static str> {
    CODECS.iter().find(|c| **c == s).copied()
}

/// The length of a room code's fingerprint (`ck`): base64url of 16 bytes, no padding.
pub const CK_LEN: usize = 22;
/// What a room code's fingerprint hashes before the code.
pub const CK_DOMAIN: &str = "ps5upload-room-code/1:";

/// A card's `ck`: exactly [`CK_LEN`] base64url characters, else none.
pub fn valid_ck(s: &str) -> bool {
    is_b64url(s, CK_LEN)
}

/// The fingerprint of a room code, as host engines put it on their card and guests' apps ask
/// `/rooms/find` with it: base64url(SHA-256(`CK_DOMAIN` + the code upper case)[..16]). The hub
/// itself never computes one (it never sees a code); engines and tests do.
pub fn code_key(code: &str) -> String {
    let mut h = Sha256::new();
    h.update(CK_DOMAIN.as_bytes());
    h.update(code.to_ascii_uppercase().as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&h.finalize()[..16])
}

/// The length of a console code's fingerprint (`cc`, 13.1.13): base64url of 16 bytes.
pub const CC_LEN: usize = 22;
/// What a console code's fingerprint hashes before the code.
pub const CC_DOMAIN: &str = "ps5upload-console-code/1:";
/// The length of a console's key (`pk` of `ccode`): base64url of a 65-byte P-256 point.
pub const CONSOLE_PK_LEN: usize = 87;

/// A `ccode`'s `cc`: exactly [`CC_LEN`] base64url characters.
pub fn valid_cc(s: &str) -> bool {
    is_b64url(s, CC_LEN)
}

/// A `ccode`'s `pk`: exactly [`CONSOLE_PK_LEN`] base64url characters.
pub fn valid_console_pk(s: &str) -> bool {
    is_b64url(s, CONSOLE_PK_LEN)
}

/// The fingerprint of a console code (PS5Upload Play's home screen, `XXX-XXX`), as Play sends it
/// in `ccode` and phones ask `/consoles/find` with it:
/// base64url(SHA-256(`CC_DOMAIN` + the 6 characters upper case)[..16]). Dashes and spaces are
/// left out. The hub itself never computes one (it never sees a code); apps and tests do.
pub fn console_code_key(code: &str) -> String {
    let code: String = code
        .chars()
        .filter(|c| !matches!(c, '-' | ' '))
        .map(|c| c.to_ascii_uppercase())
        .collect();
    let mut h = Sha256::new();
    h.update(CC_DOMAIN.as_bytes());
    h.update(code.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&h.finalize()[..16])
}

/// A card's locked summary (`sum`, 13.0.19): a Private or Friends room that shows in the list as
/// a locked card (a lock, its game, its player count and how long it has been open) under an
/// opaque listing id of the hub's own, never its room id, host or anything to knock with.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Summary {
    /// No summary (every card before 13.0.19, and Public rooms, which show in full).
    #[default]
    No,
    /// `"sum": true` on a Friends card: the card as before (status lookups for friends) and a
    /// locked summary in the list for everyone else.
    Also,
    /// `"sum": "only"`: a Private room's summary and nothing else. The hub keeps only its game,
    /// player count, protocol, version and time open; it answers no status lookup or preview.
    Only,
}

/// The length of a locked summary's listing id (12 random bytes): never a room id's length, so
/// it can't be joined, knocked on, looked up or previewed.
pub const LID_LEN: usize = 16;
/// The longest time open a card may say (`up_s`): a week.
pub const UP_MAX_S: u64 = 7 * 86_400;

/// The host network words a card may carry ([`Card::net`]).
pub const NETS: [&str; 3] = ["o", "m", "s"];

/// A card's or a list query's `net`: one of [`NETS`], else none.
pub fn valid_net(s: &str) -> Option<&'static str> {
    NETS.iter().find(|n| **n == s).copied()
}

/// A cover blur code as its host sent it, and its id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Art {
    pub code: String,
    pub id: String,
}

/// The most viewers a card may say a room takes (engines allow 16 from 13.1.12; `v16` in
/// [`HUB_CAPS`] tells them this hub takes it).
pub const VIEWERS_MAX: u8 = 16;

/// The longest blur code a card may carry (base64url characters).
pub const ART_MAX_LEN: usize = 48;
/// The length of an art id.
pub const ART_ID_LEN: usize = 10;
/// The most ids one `/rooms/art` request is answered for.
pub const ART_MAX_IDS: usize = 64;
/// How long a complete `/rooms/art` answer may be kept by whoever asked (a code never changes
/// for its id), and one with an id missing (its room may have just closed).
const ART_MAX_AGE: u64 = 86_400;
const ART_PARTIAL_MAX_AGE: u64 = 60;

/// A blur code as the hub takes it: 1 to [`ART_MAX_LEN`] base64url characters. What is inside is
/// the viewers' decoder's business; the hub only stores and returns these characters.
pub fn valid_art(code: &str) -> bool {
    (1..=ART_MAX_LEN).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The id of a blur code: the first [`ART_ID_LEN`] characters of base64url(SHA-256(code)), so
/// rooms showing the same game share one.
pub fn art_id(code: &str) -> String {
    let h = Sha256::digest(code.as_bytes());
    let mut id = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(h);
    id.truncate(ART_ID_LEN);
    id
}

pub(crate) struct Ad {
    conn: u64,
    owner: IpKey,
    pub card: Card,
    /// Shown region, worked out at create (the address is not kept for it).
    region: Option<Region>,
    from_country: Option<Region>,
    created: Instant,
    created_unix: u64,
    renewed: Instant,
    updates: Bucket,
    /// The locked summary's listing id ([`LID_LEN`] random characters, the hub's own: unrelated
    /// to the room id), while the card asks for one and is not Public. A new one whenever that
    /// changes, so a room that turns Public and back is not followed by it.
    lid: Option<String>,
    /// When the room opened, as its host said (`up_s`), else the card's create.
    started: Instant,
}

impl Ad {
    /// The card shows in the list as a locked summary (Private or Friends, with `sum`).
    fn shows_locked(&self) -> bool {
        self.card.sum != Summary::No && !self.card.listed && self.lid.is_some()
    }
}

/// The listing id a card should have now: kept while it still shows a summary, a new one when it
/// starts to, none when it stops.
fn next_lid(old: Option<&String>, old_card: Option<&Card>, card: &Card) -> Option<String> {
    let wants = card.sum != Summary::No && !card.listed;
    let same = old_card.is_some_and(|o| o.sum == card.sum && o.listed == card.listed);
    match (wants, old) {
        (false, _) => None,
        (true, Some(l)) if same => Some(l.clone()),
        (true, _) => Some(random_b64(LID_LEN * 3 / 4)),
    }
}

/// When the room opened: `up_s` before now (at most the card's own life when it says none).
fn started_at(card: &Card, now: Instant, fallback: Instant) -> Instant {
    match card.up_s {
        Some(s) => now
            .checked_sub(std::time::Duration::from_secs(u64::from(s)))
            .unwrap_or(fallback),
        None => fallback,
    }
}

fn valid_ver(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    v.len() <= 16
        && parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 4 && p.bytes().all(|b| b.is_ascii_digit()))
}

fn valid_title_id(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit)
}

/// A game title from the console: printable, at most 64 characters, no links or markup.
fn clean_title(t: &str) -> Option<String> {
    let t = t.trim();
    let n = t.chars().count();
    if n == 0 || n > 64 {
        return None;
    }
    if t.chars().any(|c| {
        c.is_control() || matches!(c, '<' | '>' | '@' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
    }) {
        return None;
    }
    let l = t.to_lowercase();
    if l.contains("://") || l.contains("www.") {
        return None;
    }
    Some(t.to_string())
}

/// Checks an engine's card; the error is the `ad_refused` reason.
pub fn parse_card(v: &Value, words: &[String]) -> Result<Card, &'static str> {
    let o = v.as_object().ok_or("bad")?;
    let boolean = |k: &str, d: bool| -> Result<bool, &'static str> {
        match o.get(k) {
            None => Ok(d),
            Some(Value::Bool(b)) => Ok(*b),
            _ => Err("bad"),
        }
    };
    let text = |k: &str| o.get(k).and_then(Value::as_str);
    let sum = match o.get("sum") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => Summary::No,
        Some(Value::Bool(true)) => Summary::Also,
        Some(Value::String(s)) if s == "only" => Summary::Only,
        _ => return Err("bad"),
    };
    let up_s = match o.get("up_s") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_u64().filter(|s| *s <= UP_MAX_S).ok_or("bad")? as u32),
    };
    if sum == Summary::Only {
        return parse_summary(o, up_s);
    }
    let listed = boolean("listed", true)?;
    let locked = boolean("locked", false)?;
    let pw = boolean("pw", false)?;
    let name = clean_name(text("name").ok_or("name")?, 3, 32, words).map_err(|_| "name")?;
    let host = clean_name(text("host").ok_or("name")?, 1, 24, words).map_err(|_| "name")?;
    let tag = text("tag").ok_or("bad")?;
    if tag.len() != 4 || !tag.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("bad");
    }
    let game = parse_game(o)?;
    let proto = o
        .get("proto")
        .and_then(Value::as_u64)
        .filter(|p| (1..=999).contains(p))
        .ok_or("bad")? as u32;
    let ver = text("ver")
        .filter(|v| valid_ver(v))
        .ok_or("bad")?
        .to_string();
    let caps = match o.get("caps") {
        None => Vec::new(),
        Some(Value::Array(a)) if a.len() <= 16 => a
            .iter()
            .map(|c| {
                c.as_str()
                    .filter(|s| {
                        !s.is_empty()
                            && s.len() <= 16
                            && s.bytes()
                                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                    })
                    .map(str::to_string)
                    .ok_or("bad")
            })
            .collect::<Result<_, _>>()?,
        _ => return Err("bad"),
    };
    let slots = parse_slots(o)?;
    // Viewers `[in, max]` (13.0.8): none sent is no viewers; one sent must be two whole numbers,
    // max at most [`VIEWERS_MAX`], in no more than max. Anything else refuses the card, as a
    // wrong `slots` does (a count that is shown must be one the hub checked).
    let viewers = match o.get("viewers") {
        None | Some(Value::Null) => (0, 0),
        Some(Value::Array(v)) => match v.as_slice() {
            [a, b] => {
                let (a, b) = (a.as_u64().ok_or("bad")?, b.as_u64().ok_or("bad")?);
                if b > u64::from(VIEWERS_MAX) || a > b {
                    return Err("bad");
                }
                (a as u8, b as u8)
            }
            _ => return Err("bad"),
        },
        _ => return Err("bad"),
    };
    let lang = match o.get("lang") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(*LANGS.iter().find(|l| **l == s).ok_or("bad")?),
        _ => return Err("bad"),
    };
    let region = match o.get("region") {
        None | Some(Value::Null) => RegionPref::Auto(None),
        Some(Value::String(s)) if s == "hidden" => RegionPref::Hidden,
        Some(Value::String(s)) if s == "auto" => RegionPref::Auto(None),
        Some(Value::String(s)) => RegionPref::Auto(Some(Region::parse(s).ok_or("bad")?)),
        _ => return Err("bad"),
    };
    let pk = match o.get("pk") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if valid_pk(s) => Some(s.clone()),
        _ => return Err("bad"),
    };
    // The cover's blur code is an extra: one that is not a short base64url string (or comes
    // without a game) is dropped, never a reason to refuse the card.
    let art = match (&game, text("art")) {
        (Some(_), Some(code)) if valid_art(code) => Some(Art {
            code: code.to_string(),
            id: art_id(code),
        }),
        _ => None,
    };
    // The host's network word is an extra too: anything but one of the three letters is dropped.
    let net = text("net").and_then(valid_net);
    // The code's fingerprint as well: anything but one is dropped.
    let ck = text("ck").filter(|c| valid_ck(c)).map(str::to_string);
    // The stream's codec too: anything but "h264" or "hevc" is dropped.
    let codec = text("codec").and_then(valid_codec);
    Ok(Card {
        listed,
        locked,
        name,
        host,
        tag: tag.to_ascii_uppercase(),
        game,
        proto,
        ver,
        caps,
        slots,
        viewers,
        pw,
        lang,
        region,
        pk,
        art,
        net,
        sum,
        up_s,
        ck,
        codec,
    })
}

/// A room key as a card carries it: 40 to 100 base64url characters.
fn valid_pk(s: &str) -> bool {
    (40..=100).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The game of a card (`game`, optional).
fn parse_game(o: &Map<String, Value>) -> Result<Option<(String, String)>, &'static str> {
    match o.get("game") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(g)) => {
            let id = g.get("id").and_then(Value::as_str).ok_or("game")?;
            let title = g.get("title").and_then(Value::as_str).ok_or("game")?;
            if !valid_title_id(id) {
                return Err("game");
            }
            Ok(Some((clean_title(title).ok_or("game")?, id.to_string())))
        }
        _ => Err("game"),
    }
}

/// `slots`: `[in, max]`, max 1-8, in no more than max.
fn parse_slots(o: &Map<String, Value>) -> Result<(u8, u8), &'static str> {
    match o.get("slots").and_then(Value::as_array).map(Vec::as_slice) {
        Some([a, b]) => {
            let (a, b) = (a.as_u64().ok_or("bad")?, b.as_u64().ok_or("bad")?);
            if !(1..=8).contains(&b) || a > b {
                return Err("bad");
            }
            Ok((a as u8, b as u8))
        }
        _ => Err("bad"),
    }
}

/// A Private room's summary (`"sum": "only"`): its game, players, protocol, version and time
/// open, and nothing else, whatever else it carries (a name, a host, a key: dropped unread).
///
/// With a code's fingerprint (`ck`, 13.1.10) it also keeps what a knock needs (`pk`, `pw`,
/// `viewers`), for `/rooms/find` only: the list, `/rooms/status` and previews never show them.
/// Each is dropped when it is not what a full card takes (never a reason to refuse).
fn parse_summary(o: &Map<String, Value>, up_s: Option<u32>) -> Result<Card, &'static str> {
    let game = parse_game(o)?;
    let slots = parse_slots(o)?;
    let proto = o
        .get("proto")
        .and_then(Value::as_u64)
        .filter(|p| (1..=999).contains(p))
        .ok_or("bad")? as u32;
    let ver = o
        .get("ver")
        .and_then(Value::as_str)
        .filter(|v| valid_ver(v))
        .ok_or("bad")?
        .to_string();
    let ck = o
        .get("ck")
        .and_then(Value::as_str)
        .filter(|c| valid_ck(c))
        .map(str::to_string);
    let found = ck.is_some();
    let pk = o
        .get("pk")
        .and_then(Value::as_str)
        .filter(|s| found && valid_pk(s))
        .map(str::to_string);
    let pw = found && matches!(o.get("pw"), Some(Value::Bool(true)));
    let viewers = match o
        .get("viewers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
    {
        Some([a, b]) if found => match (a.as_u64(), b.as_u64()) {
            (Some(a), Some(b)) if b <= u64::from(VIEWERS_MAX) && a <= b => (a as u8, b as u8),
            _ => (0, 0),
        },
        _ => (0, 0),
    };
    Ok(Card {
        listed: false,
        locked: matches!(o.get("locked"), Some(Value::Bool(true))),
        name: String::new(),
        host: String::new(),
        tag: String::new(),
        game,
        proto,
        ver,
        caps: Vec::new(),
        slots,
        viewers,
        pw,
        lang: None,
        region: RegionPref::Hidden,
        pk,
        art: None,
        net: None,
        sum: Summary::Only,
        up_s,
        ck,
        // For `/rooms/find` only, as the rest of what a knock needs.
        codec: o
            .get("codec")
            .and_then(Value::as_str)
            .filter(|_| found)
            .and_then(valid_codec),
    })
}

// ── Proof of work and client ids ────────────────────────────────────────────────────────────────

fn leading_zero_bits(h: &[u8]) -> u32 {
    let mut n = 0;
    for b in h {
        if *b == 0 {
            n += 8;
            continue;
        }
        n += b.leading_zeros();
        break;
    }
    n
}

/// True when SHA-256(domain ‖ nonce ‖ answer) starts with `bits` zero bits.
pub fn pow_ok(nonce: &str, answer: &str, bits: u32) -> bool {
    let h = Sha256::new()
        .chain_update(POW_DOMAIN)
        .chain_update(nonce.as_bytes())
        .chain_update(answer.as_bytes())
        .finalize();
    leading_zero_bits(&h) >= bits
}

/// An answer for [`pow_ok`] (what an engine does; decimal counters).
pub fn solve_pow(nonce: &str, bits: u32) -> String {
    (0u64..)
        .map(|i| i.to_string())
        .find(|a| pow_ok(nonce, a, bits))
        .expect("an answer exists")
}

fn hmac(key: &[u8; 32], parts: &[&[u8]]) -> [u8; 32] {
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for (i, k) in key.iter().enumerate() {
        ipad[i] ^= k;
        opad[i] ^= k;
    }
    let mut inner = Sha256::new().chain_update(ipad);
    for p in parts {
        inner.update(p);
    }
    Sha256::new()
        .chain_update(opad)
        .chain_update(inner.finalize())
        .finalize()
        .into()
}

/// A client's id in one room: 8 base64url characters of a keyed hash of the room and the client
/// key (IPv4 or IPv6 /64). Rooms see different ids for one client; nobody can get the address
/// back, and the key is new on every start.
pub(crate) fn cid(key: &[u8; 32], room: &str, ip: IpKey) -> String {
    let ipb: Vec<u8> = match ip {
        IpKey::V4(v) => [&[4u8][..], &v.to_be_bytes()].concat(),
        IpKey::V6Prefix(p) => [&[6u8][..], &p.to_be_bytes()].concat(),
    };
    let h = hmac(key, &[CID_DOMAIN, room.as_bytes(), &[0], &ipb]);
    let mut s = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&h[..6]);
    s.truncate(8);
    s
}

// ── Knocks ──────────────────────────────────────────────────────────────────────────────────────

/// A lobby guest's knock state.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Knock {
    pending: bool,
    approved: bool,
    sealed: u8,
}

/// What to do with a lobby guest's signal.
pub(crate) enum KnockVerdict {
    Forward,
    /// Not forwarded; this (non-fatal) answer goes back to the guest.
    Reply(String),
}

enum KnockKind {
    New,
    Sealed,
    Other,
    None,
}

fn knock_kind(data: &str) -> KnockKind {
    let Ok(m) = serde_json::from_str::<HashMap<String, &RawValue>>(data) else {
        return KnockKind::Other;
    };
    let Some(k) = m.get("knock") else {
        return KnockKind::None;
    };
    let t = k.get();
    if t.starts_with('{') {
        KnockKind::New
    } else if t == "\"sealed\"" {
        KnockKind::Sealed
    } else {
        KnockKind::Other
    }
}

fn soft_error(why: &str) -> String {
    json!({"t": "error", "why": why}).to_string()
}

fn slow_down(retry: u64) -> String {
    json!({"t": "error", "why": "rate_limited", "retry_s": retry}).to_string()
}

/// A lobby guest's signal: only knocks until its host lets it in (sends `{"knock":"ok"}` or any
/// signal that is not a knock answer). One pending knock per guest; knocks per client per room
/// and per client in all on gentle buckets. Too-large data before approval is a protocol error.
#[allow(clippy::too_many_arguments)]
pub(crate) fn guest_signal(
    sh: &Shared,
    st: &mut RoomsState,
    knock: &mut Knock,
    client_buckets: &mut HashMap<IpKey, Bucket>,
    bucket_cap: usize,
    ip: IpKey,
    data: &str,
    now: Instant,
) -> Result<KnockVerdict, crate::metrics::ErrorKind> {
    let cfg = &sh.config.rooms;
    let m = &sh.rooms;
    if knock.approved {
        return Ok(KnockVerdict::Forward);
    }
    if data.len() > cfg.knock_max_bytes {
        return Err(crate::metrics::ErrorKind::BadData);
    }
    match knock_kind(data) {
        KnockKind::None => {
            m.knocks.inc("not_approved");
            st.throttle.strike(ip, now);
            Ok(KnockVerdict::Reply(soft_error("not_approved")))
        }
        KnockKind::Other => {
            m.knocks.inc("bad");
            st.throttle.strike(ip, now);
            Ok(KnockVerdict::Reply(soft_error("bad_knock")))
        }
        KnockKind::Sealed => {
            if !knock.pending || knock.sealed >= 2 {
                m.knocks.inc("bad");
                return Ok(KnockVerdict::Reply(soft_error("bad_knock")));
            }
            knock.sealed += 1;
            Ok(KnockVerdict::Forward)
        }
        KnockKind::New => {
            if !st.control.knocks {
                m.knocks.inc("off");
                return Ok(KnockVerdict::Reply(soft_error("knocks_off")));
            }
            if knock.pending {
                m.knocks.inc("pending");
                return Ok(KnockVerdict::Reply(soft_error("knock_pending")));
            }
            if !client_buckets.contains_key(&ip) && client_buckets.len() >= bucket_cap {
                client_buckets.retain(|_, b| !b.is_full(cfg.knock_client, now));
            }
            let b = client_buckets
                .entry(ip)
                .or_insert_with(|| Bucket::full(cfg.knock_client, now));
            if let Err(wait) = b.take(cfg.knock_client, now) {
                m.knocks.inc("client");
                st.throttle.strike(ip, now);
                return Ok(KnockVerdict::Reply(slow_down(
                    Verdict::Wait(wait).retry_secs(),
                )));
            }
            let v = st.throttle.check(ip, Class::Knock, now);
            if !v.is_ok() {
                m.knocks.inc("ip");
                m.throttled.inc("knock");
                return Ok(KnockVerdict::Reply(slow_down(v.retry_secs())));
            }
            knock.pending = true;
            knock.sealed = 0;
            m.knocks.inc("forwarded");
            Ok(KnockVerdict::Forward)
        }
    }
}

/// The host answered a lobby guest: `{"knock":"ok"}` (or any non-knock signal, such as an offer)
/// lets it in; `{"knock":"no"}` ends its knock; `wait`/`challenge` keep it pending.
pub(crate) fn host_signal(knock: &mut Knock, data: &str) {
    let Ok(m) = serde_json::from_str::<HashMap<String, &RawValue>>(data) else {
        return;
    };
    match m.get("knock").map(|k| k.get()) {
        None | Some("\"ok\"") => {
            knock.approved = true;
            knock.pending = false;
        }
        Some("\"no\"") => knock.pending = false,
        _ => {}
    }
}

// ── State ───────────────────────────────────────────────────────────────────────────────────────

struct Cached {
    at: Instant,
    body: Arc<str>,
}

enum PreviewSlot {
    Pending {
        pid: String,
        since: Instant,
        tx: watch::Sender<Option<Arc<str>>>,
    },
    /// An answer (or none: the host did not answer in time), shared until `at + preview_ttl`.
    Done { at: Instant, body: Option<Arc<str>> },
}

/// Outbound bytes over time, for the monthly projection.
struct Traffic {
    start: Instant,
    minutes: [u64; 60],
    minute: u64,
    last_total: u64,
}

impl Traffic {
    fn new(now: Instant) -> Self {
        Self {
            start: now,
            minutes: [0; 60],
            minute: 0,
            last_total: 0,
        }
    }

    fn add(&mut self, now: Instant, total: u64) {
        let m = now.duration_since(self.start).as_secs() / 60;
        while self.minute < m {
            self.minute += 1;
            self.minutes[(self.minute % 60) as usize] = 0;
        }
        let d = total.saturating_sub(self.last_total);
        self.last_total = total;
        self.minutes[(self.minute % 60) as usize] += d;
    }

    /// Bytes a month at the rate of the last hour (at least one minute observed: a burst at start
    /// does not count as a whole month's worth).
    fn projected(&self, now: Instant) -> u64 {
        let window = now
            .duration_since(self.start)
            .as_secs_f64()
            .clamp(60.0, 3600.0);
        let bytes: u64 = self.minutes.iter().sum();
        (bytes as f64 / window * 30.0 * 86_400.0) as u64
    }
}

/// Why cut-back mode is on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cutback {
    Memory,
    Traffic,
    Manual,
}

impl Cutback {
    fn as_str(self) -> &'static str {
        match self {
            Cutback::Memory => "memory",
            Cutback::Traffic => "traffic",
            Cutback::Manual => "manual",
        }
    }
}

/// The rooms part of the hub's state (inside its one mutex).
pub(crate) struct RoomsState {
    pub(crate) ads: HashMap<String, Ad>,
    /// The rooms whose card carries each art id (`/rooms/art` looks ids up here instead of going
    /// through every card). Kept in step with `ads` by [`RoomsState::link_art`].
    art_rooms: HashMap<String, Vec<String>>,
    /// The room whose card carries each code fingerprint (`ck`), for `/rooms/find`. Kept in step
    /// with `ads` by [`RoomsState::link_ck`]. Two cards with one `ck` (two codes whose
    /// fingerprints collide: about one chance in 2^128): the newest claim wins, and the other
    /// takes the entry back when that one goes.
    ck_rooms: HashMap<String, String>,
    /// Misses on `/rooms/find` per client (`find_misses`), per IPv6 /48 (`find_misses_v6_site`:
    /// a /48 holds 65,536 of the /64s counted as clients) and on the whole hub
    /// (`find_misses_all`); hits take nothing. At most `max_tracked` clients and sites, full
    /// buckets forgotten.
    find_misses: HashMap<IpKey, Bucket>,
    find_misses_site: HashMap<u64, Bucket>,
    find_misses_all: Option<Bucket>,
    ads_per_ip: HashMap<IpKey, usize>,
    creates: HashMap<IpKey, Bucket>,
    pub(crate) throttle: Throttle,
    /// Messages per WebSocket (by connection number), dropped when the connection ends.
    conn_rate: HashMap<u64, Bucket>,
    cache: HashMap<String, Cached>,
    previews: HashMap<String, PreviewSlot>,
    pub(crate) control: Control,
    base: ControlInput,
    overlay: Option<ControlInput>,
    file_seen: Option<(SystemTime, u64)>,
    pub(crate) cutback: Option<Cutback>,
    /// New sockets are refused (memory past `mem_refuse_bytes`).
    pub(crate) refuse_sockets: bool,
    traffic: Traffic,
    projected: u64,
    resident: Option<u64>,
    geo: Arc<Geo>,
    geo_failed: bool,
    key: [u8; 32],
    max_tracked: usize,
}

impl RoomsState {
    pub(crate) fn new(cfg: &RoomsConfig, max_tracked: usize) -> Self {
        let (base, _) = parse_control(&cfg.blocklist);
        let (geo, geo_failed) = match &cfg.geo_file {
            Some(p) => match Geo::load(p) {
                Ok((g, _)) => (g, false),
                Err(_) => (Geo::default(), true),
            },
            None => (Geo::default(), false),
        };
        let mut key = [0u8; 32];
        getrandom::fill(&mut key).expect("OS randomness");
        Self {
            ads: HashMap::new(),
            art_rooms: HashMap::new(),
            ck_rooms: HashMap::new(),
            find_misses: HashMap::new(),
            find_misses_site: HashMap::new(),
            find_misses_all: None,
            ads_per_ip: HashMap::new(),
            creates: HashMap::new(),
            throttle: Throttle::new(cfg.throttle, cfg.escalation, max_tracked),
            conn_rate: HashMap::new(),
            cache: HashMap::new(),
            previews: HashMap::new(),
            control: Control::merge(cfg, &base, None),
            base,
            overlay: None,
            file_seen: None,
            cutback: None,
            refuse_sockets: false,
            traffic: Traffic::new(Instant::now()),
            projected: 0,
            resident: None,
            geo: Arc::new(geo),
            geo_failed,
            key,
            max_tracked,
        }
    }

    /// Tests and tools: a geo table in place of `HUB_GEO_FILE`.
    pub(crate) fn set_geo(&mut self, g: Geo) {
        self.geo = Arc::new(g);
    }

    pub(crate) fn cid(&self, room: &str, ip: IpKey) -> String {
        cid(&self.key, room, ip)
    }

    fn region_of(&self, ip: IpKey) -> Option<Region> {
        self.geo.country(ip).and_then(country_region)
    }

    /// One message on connection `conn`: false past its bucket (a flood, never an app).
    pub(crate) fn conn_message(&mut self, cfg: &RoomsConfig, conn: u64, now: Instant) -> bool {
        self.conn_rate
            .entry(conn)
            .or_insert_with(|| Bucket::full(cfg.conn_messages, now))
            .take(cfg.conn_messages, now)
            .is_ok()
    }

    pub(crate) fn conn_closed(&mut self, conn: u64) {
        self.conn_rate.remove(&conn);
    }

    /// How long a lookup by code (`/rooms/find`, `/consoles/find`: one set of buckets) from `ip`
    /// (in IPv6 /48 `site`) must wait for a miss: the longest of its client's, its site's and
    /// the hub's (None: it may look).
    fn miss_wait(
        &mut self,
        cfg: &RoomsConfig,
        ip: IpKey,
        site: Option<u64>,
        now: Instant,
    ) -> Option<std::time::Duration> {
        let cap = self.max_tracked;
        let all = cfg.find_misses_all;
        [
            bucket_wait(&mut self.find_misses, ip, cfg.find_misses, cap, now),
            site.and_then(|s| {
                bucket_wait(
                    &mut self.find_misses_site,
                    s,
                    cfg.find_misses_v6_site,
                    cap,
                    now,
                )
            }),
            self.find_misses_all
                .get_or_insert_with(|| Bucket::full(all, now))
                .wait(all, now),
        ]
        .into_iter()
        .flatten()
        .max()
    }

    /// One miss of a lookup by code: a token from the client's, its site's and the hub's bucket.
    fn take_miss(&mut self, cfg: &RoomsConfig, ip: IpKey, site: Option<u64>, now: Instant) {
        let rule = cfg.find_misses;
        let _ = self
            .find_misses
            .entry(ip)
            .or_insert_with(|| Bucket::full(rule, now))
            .take(rule, now);
        if let Some(s) = site {
            let rule = cfg.find_misses_v6_site;
            let _ = self
                .find_misses_site
                .entry(s)
                .or_insert_with(|| Bucket::full(rule, now))
                .take(rule, now);
        }
        let all = cfg.find_misses_all;
        let _ = self
            .find_misses_all
            .get_or_insert_with(|| Bucket::full(all, now))
            .take(all, now);
    }

    /// Moves `room` from the art index entry of `old` to that of `new` (either may be none).
    fn link_art(&mut self, room: &str, old: Option<&Art>, new: Option<&Art>) {
        if old.map(|a| &a.id) == new.map(|a| &a.id) {
            return;
        }
        if let Some(a) = old {
            if let Some(v) = self.art_rooms.get_mut(&a.id) {
                v.retain(|r| r != room);
                if v.is_empty() {
                    self.art_rooms.remove(&a.id);
                }
            }
        }
        if let Some(a) = new {
            self.art_rooms
                .entry(a.id.clone())
                .or_default()
                .push(room.to_string());
        }
    }

    /// Moves `room` from the fingerprint `old` to `new` (either may be none). Call it after
    /// `ads` holds the room's new card (or no longer holds the room).
    fn link_ck(&mut self, room: &str, old: Option<&str>, new: Option<&str>) {
        if old == new {
            return;
        }
        if let Some(o) = old {
            if self.ck_rooms.get(o).is_some_and(|r| r == room) {
                self.ck_rooms.remove(o);
                // Another card with the same fingerprint (newest first) takes it back.
                let other = self
                    .ads
                    .iter()
                    .filter(|(r, a)| r.as_str() != room && a.card.ck.as_deref() == Some(o))
                    .max_by_key(|(_, a)| a.created)
                    .map(|(r, _)| r.clone());
                if let Some(r) = other {
                    self.ck_rooms.insert(o.to_string(), r);
                }
            }
        }
        if let Some(n) = new {
            self.ck_rooms.insert(n.to_string(), room.to_string());
        }
    }

    fn remove_ad(&mut self, room: &str, why: &'static str, m: &RoomMetrics) -> Option<Ad> {
        let ad = self.ads.remove(room)?;
        self.link_art(room, ad.card.art.as_ref(), None);
        self.link_ck(room, ad.card.ck.as_deref(), None);
        if let Some(n) = self.ads_per_ip.get_mut(&ad.owner) {
            *n -= 1;
            if *n == 0 {
                self.ads_per_ip.remove(&ad.owner);
            }
        }
        self.previews.remove(room);
        m.ads_removed.inc(why);
        Some(ad)
    }

    fn effective_control(&mut self, cfg: &RoomsConfig) {
        self.control = Control::merge(cfg, &self.base, self.overlay.as_ref());
    }
}

/// The host socket `conn` of `room` is gone (closed, replaced or the room removed): its card
/// goes with it.
pub(crate) fn drop_conn(st: &mut State, sh: &Shared, room: &str, conn: Option<u64>) {
    let mine = st
        .lobby
        .ads
        .get(room)
        .is_some_and(|a| conn.is_none_or(|c| a.conn == c));
    if mine {
        st.lobby.remove_ad(room, "closed", &sh.rooms);
    }
}

/// The room is being removed: its card (if any) goes too.
pub(crate) fn drop_ad_of_room(st: &mut State, room: &str, m: &RoomMetrics) {
    st.lobby.remove_ad(room, "closed", m);
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn pow_json(nonce: &str, bits: u32) -> Value {
    json!({"n": nonce, "bits": bits})
}

/// The `hosted` reply for a lobby room.
pub(crate) fn hosted_lobby(room: &str, nonce: &str, bits: u32) -> String {
    json!({"t": "hosted", "room": room, "caps": HUB_CAPS, "lobby": true,
           "ad_pow": pow_json(nonce, bits)})
    .to_string()
}

fn refused(sh: &Shared, why: &'static str) -> Vec<String> {
    sh.rooms.ads_refused.inc(why);
    vec![json!({"t": "ad_refused", "why": why}).to_string()]
}

fn gone_text(why: &str, nonce: &str, bits: u32) -> String {
    json!({"t": "ad_gone", "why": why, "ad_pow": pow_json(nonce, bits)}).to_string()
}

/// `{"t":"ad"}` on a host socket: create (with `ad` and `pow`), update (with `ad`) or renew (no
/// `ad`). Refusals are answers (`ad_refused`), never closes.
pub(crate) fn on_ad(
    sh: &Shared,
    st: &mut State,
    room_id: &str,
    conn: u64,
    ip: IpKey,
    ad: Option<&str>,
    pow: Option<&str>,
) -> Vec<String> {
    let cfg = &sh.config.rooms;
    let m = &sh.rooms;
    let now = Instant::now();
    let Some(room) = st.rooms.get(room_id) else {
        return refused(sh, "bad");
    };
    if !room.lobby {
        return refused(sh, "no_lobby");
    }
    let nonce = room.pow.clone();
    let lobby = &mut st.lobby;
    if !lobby.control.rooms {
        return refused(sh, "off");
    }
    if lobby.control.ip_blocked(ip) {
        return refused(sh, "blocked");
    }
    // Someone else's card on this room (the previous socket of a reclaimed room): gone.
    if lobby.ads.get(room_id).is_some_and(|a| a.conn != conn) {
        lobby.remove_ad(room_id, "closed", m);
    }
    let parse = |lobby: &RoomsState, text: &str| -> Result<Card, &'static str> {
        if text.len() > cfg.ad_max_bytes {
            return Err("bad");
        }
        let v: Value = serde_json::from_str(text).map_err(|_| "bad")?;
        let card = parse_card(&v, &lobby.control.words)?;
        if card.proto < lobby.control.min_proto {
            return Err("old");
        }
        if lobby.control.tags.contains(&card.tag) {
            return Err("blocked");
        }
        Ok(card)
    };
    if let Some(existing) = lobby.ads.get_mut(room_id) {
        // Alive either way: a renewal past the rate still says the host is there.
        existing.renewed = now;
        if existing.updates.take(cfg.ad_updates, now).is_err() {
            return refused(sh, "rate");
        }
        let until = existing.created_unix + cfg.ad_max_age.as_secs();
        match ad {
            None => m.ads.inc("renewed"),
            Some(text) => {
                let card = match parse(lobby, text) {
                    Ok(c) => c,
                    Err(why) => {
                        // A card that may no longer be shown goes; a bad update keeps the old.
                        if why == "blocked" || why == "old" {
                            lobby.remove_ad(room_id, why, m);
                        }
                        return refused(sh, why);
                    }
                };
                if let Some(existing) = lobby.ads.get_mut(room_id) {
                    existing.region = shown_region(existing.from_country, card.region);
                    existing.lid = next_lid(existing.lid.as_ref(), Some(&existing.card), &card);
                    if card.up_s.is_some() {
                        existing.started = started_at(&card, now, existing.started);
                    }
                    let new_art = card.art.clone();
                    let new_ck = card.ck.clone();
                    let old = std::mem::replace(&mut existing.card, card);
                    lobby.link_art(room_id, old.art.as_ref(), new_art.as_ref());
                    lobby.link_ck(room_id, old.ck.as_deref(), new_ck.as_deref());
                }
                m.ads.inc("updated");
            }
        }
        return vec![json!({"t": "ad_ok", "until": until}).to_string()];
    }
    // Create: cheapest checks first, the hash, then the parse.
    let Some(text) = ad else {
        return refused(sh, "bad");
    };
    if lobby.cutback.is_some() || lobby.ads.len() >= cfg.max_ads {
        return refused(sh, "busy");
    }
    if lobby.ads_per_ip.get(&ip).copied().unwrap_or(0) >= cfg.max_ads_per_ip {
        return refused(sh, "limit");
    }
    let creates = per_hour(cfg.creates_per_hour);
    if lobby
        .creates
        .get(&ip)
        .is_some_and(|b| !b.clone().take(creates, now).is_ok())
    {
        return refused(sh, "limit");
    }
    match pow {
        Some(p) if p.len() <= 64 && pow_ok(&nonce, p, cfg.pow_bits) => {}
        _ => return refused(sh, "pow"),
    }
    let card = match parse(lobby, text) {
        Ok(c) => c,
        Err(why) => return refused(sh, why),
    };
    // A Private room's summary never takes the last fifth of the hub's cards: those stay for
    // rooms people can join.
    if card.sum == Summary::Only && lobby.ads.len() >= cfg.max_ads - cfg.max_ads / 5 {
        return refused(sh, "busy");
    }
    if !lobby.creates.contains_key(&ip) && lobby.creates.len() >= lobby.max_tracked {
        let mt = creates;
        lobby.creates.retain(|_, b| !b.is_full(mt, now));
    }
    let _ = lobby
        .creates
        .entry(ip)
        .or_insert_with(|| Bucket::full(creates, now))
        .take(creates, now);
    let from_country = lobby.region_of(ip);
    let created_unix = now_unix();
    lobby.link_art(room_id, None, card.art.as_ref());
    let until = created_unix + cfg.ad_max_age.as_secs();
    let lid = next_lid(None, None, &card);
    let started = started_at(&card, now, now);
    let ck = card.ck.clone();
    lobby.ads.insert(
        room_id.to_string(),
        Ad {
            lid,
            started,
            conn,
            owner: ip,
            region: shown_region(from_country, card.region),
            from_country,
            card,
            created: now,
            created_unix,
            renewed: now,
            updates: Bucket::full(cfg.ad_updates, now),
        },
    );
    lobby.link_ck(room_id, None, ck.as_deref());
    *lobby.ads_per_ip.entry(ip).or_insert(0) += 1;
    m.ads.inc("created");
    // The nonce is spent: the next create (after this card ends) needs a new one, sent then.
    if let Some(r) = st.rooms.get_mut(room_id) {
        r.pow = random_b64(16);
    }
    vec![json!({"t": "ad_ok", "until": until}).to_string()]
}

/// `n` at once, refilled at `n` an hour.
fn per_hour(n: u32) -> crate::throttle::Rule {
    crate::throttle::Rule::per_min(f64::from(n), f64::from(n) / 60.0)
}

fn shown_region(from_country: Option<Region>, pref: RegionPref) -> Option<Region> {
    match pref {
        RegionPref::Hidden => None,
        RegionPref::Auto(own) => refine(from_country, own),
    }
}

/// `{"t":"unad"}`: the card goes now.
pub(crate) fn on_unad(sh: &Shared, st: &mut State, room_id: &str, conn: u64) -> Vec<String> {
    let bits = sh.config.rooms.pow_bits;
    let mine = st.lobby.ads.get(room_id).is_some_and(|a| a.conn == conn);
    if mine {
        st.lobby.remove_ad(room_id, "unad", &sh.rooms);
    }
    let nonce = st
        .rooms
        .get(room_id)
        .map(|r| r.pow.clone())
        .unwrap_or_default();
    vec![gone_text("unad", &nonce, bits)]
}

/// `{"t":"preview","pid","data"}` from a host: the answer to a relayed preview.
pub(crate) fn on_preview_answer(
    sh: &Shared,
    st: &mut State,
    room_id: &str,
    pid: &str,
    data: Option<&str>,
) -> Vec<String> {
    let cfg = &sh.config.rooms;
    let m = &sh.rooms;
    let now = Instant::now();
    let waiting = matches!(st.lobby.previews.get(room_id),
        Some(PreviewSlot::Pending { pid: want, .. }) if want == pid);
    if !waiting {
        return Vec::new();
    }
    let ok =
        data.filter(|d| d.starts_with('{') && d.len() <= cfg.preview_max_bytes && !has_address(d));
    let body: Option<Arc<str>> = ok.map(Arc::from);
    if body.is_some() {
        m.previews.inc("answered");
    } else {
        m.previews.inc("refused");
    }
    let old = st.lobby.previews.insert(
        room_id.to_string(),
        PreviewSlot::Done {
            at: now,
            body: body.clone(),
        },
    );
    if let Some(PreviewSlot::Pending { tx, .. }) = old {
        let _ = tx.send(Some(body.unwrap_or_else(|| Arc::from(""))));
    }
    Vec::new()
}

/// True when `text` holds something shaped like an IP address (a preview must never carry one;
/// the host engine leaves them out, the hub refuses it if one slips through).
pub fn has_address(text: &str) -> bool {
    let v4 = text
        .split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .any(|t| {
            t.matches('.').count() == 3 && t.trim_matches('.').parse::<std::net::Ipv4Addr>().is_ok()
        });
    if v4 {
        return true;
    }
    text.split(|c: char| !(c.is_ascii_hexdigit() || c == ':' || c == '.'))
        .filter(|t| t.matches(':').count() >= 2)
        // A real address has a digit and a few hex digits; "X :: Y" or "Fate::Extella" in a
        // title is not one (a bare "::" parses as the unspecified address).
        .filter(|t| {
            t.bytes().any(|b| b.is_ascii_digit())
                && t.bytes().filter(u8::is_ascii_hexdigit).count() >= 4
        })
        .any(|t| t.parse::<std::net::Ipv6Addr>().is_ok())
}

/// The sweeper's work for rooms, every `tick`: cards past their age or renewal, the switches and
/// the blocklist, budgets and cut-back mode, caches and buckets.
pub(crate) async fn sweeper(sh: Arc<Shared>) {
    let cfg = &sh.config.rooms;
    let mut tick = tokio::time::interval(cfg.tick);
    let mut shutdown = sh.shutdown.subscribe();
    let mut logged_geo = false;
    loop {
        tokio::select! {
            _ = tick.tick() => {}
            _ = shutdown.wait_for(|v| *v) => return,
        }
        let file = read_control_file(cfg);
        let resident = sh.rooms.resident();
        let mut st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.lobby.geo_failed && !logged_geo {
            logged_geo = true;
            sh.log("geo_file_unreadable", &[]);
        }
        if let Some((seen, text)) = file {
            if st.lobby.file_seen != Some(seen) {
                st.lobby.file_seen = Some(seen);
                let (input, bad) = parse_control(&text);
                apply_overlay(&sh, &mut st, Some(input), bad, "file");
            }
        }
        tick_rooms(&sh, &mut st, resident, Instant::now());
    }
}

fn read_control_file(cfg: &RoomsConfig) -> Option<((SystemTime, u64), String)> {
    let p = cfg.control_file.as_ref()?;
    let md = std::fs::metadata(p).ok()?;
    let seen = (md.modified().ok()?, md.len());
    if md.len() > 1 << 20 {
        return None;
    }
    Some((seen, std::fs::read_to_string(p).ok()?))
}

/// A new run-time overlay (control file or admin); applied at once.
fn apply_overlay(
    sh: &Shared,
    st: &mut State,
    input: Option<ControlInput>,
    bad: usize,
    from: &'static str,
) {
    let cfg = &sh.config.rooms;
    st.lobby.overlay = input;
    st.lobby.effective_control(cfg);
    let c = &st.lobby.control;
    sh.log(
        "control",
        &[
            ("from", Field::S(from)),
            ("rooms", Field::S(if c.rooms { "on" } else { "off" })),
            ("preview", Field::S(if c.preview { "on" } else { "off" })),
            ("knocks", Field::S(if c.knocks { "on" } else { "off" })),
            ("min_proto", Field::N(c.min_proto.into())),
            ("client_gate", Field::S(c.client.gate.as_str())),
            ("tags", Field::N(c.tags.len() as u64)),
            ("ips", Field::N(c.ips.len() as u64)),
            ("words", Field::N(c.words.len() as u64)),
            ("bad_lines", Field::N(bad as u64)),
        ],
    );
    withdraw_disallowed(sh, st);
    st.lobby.cache.clear();
}

/// Cards the switches or the blocklist no longer allow: gone, their hosts told.
fn withdraw_disallowed(sh: &Shared, st: &mut State) {
    let c = &st.lobby.control;
    let gone: Vec<(String, &'static str)> = st
        .lobby
        .ads
        .iter()
        .filter_map(|(id, a)| {
            let why = if !c.rooms {
                "off"
            } else if c.tags.contains(&a.card.tag) || c.ip_blocked(a.owner) {
                "blocked"
            } else if a.card.proto < c.min_proto {
                "old"
            } else {
                return None;
            };
            Some((id.clone(), why))
        })
        .collect();
    for (id, why) in gone {
        tell_gone(sh, st, &id, why);
    }
}

fn tell_gone(sh: &Shared, st: &mut State, id: &str, why: &'static str) {
    if st.lobby.remove_ad(id, why, &sh.rooms).is_none() {
        return;
    }
    if let Some(r) = st.rooms.get(id) {
        if let Some(h) = &r.host {
            let text = gone_text(why, &r.pow, sh.config.rooms.pow_bits);
            sh.rooms.out("ws", text.len());
            h.send(Out::Text(text), &sh.metrics);
        }
    }
}

/// One tick (also called by tests with a chosen `now`).
pub(crate) fn tick_rooms(sh: &Shared, st: &mut State, resident: Option<u64>, now: Instant) {
    let cfg = &sh.config.rooms;
    // Cards past their lifetime or their renewal.
    let old: Vec<(String, &'static str)> = st
        .lobby
        .ads
        .iter()
        .filter_map(|(id, a)| {
            if now.duration_since(a.created) >= cfg.ad_max_age {
                Some((id.clone(), "expired"))
            } else if now.duration_since(a.renewed) >= cfg.ad_renew {
                Some((id.clone(), "stale"))
            } else {
                None
            }
        })
        .collect();
    for (id, why) in old {
        tell_gone(sh, st, &id, why);
    }
    withdraw_disallowed(sh, st);
    // Budgets.
    let lobby = &mut st.lobby;
    lobby.traffic.add(now, sh.rooms.out_bytes.total());
    lobby.projected = lobby.traffic.projected(now);
    lobby.resident = resident;
    let mem = resident.unwrap_or(0);
    lobby.refuse_sockets = resident.is_some() && mem >= cfg.mem_refuse_bytes;
    let want = match lobby.control.cutback {
        CutbackMode::On => Some(Cutback::Manual),
        CutbackMode::Off => None,
        CutbackMode::Auto => {
            let mem_hi = resident.is_some() && mem >= cfg.mem_cutback_bytes;
            let traffic_hi = lobby.projected >= cfg.out_budget_month;
            // Leave only well below the line (no flapping).
            let mem_ok = mem < cfg.mem_cutback_bytes / 10 * 9;
            let traffic_ok = lobby.projected < cfg.out_budget_month / 10 * 8;
            if mem_hi {
                Some(Cutback::Memory)
            } else if traffic_hi {
                Some(Cutback::Traffic)
            } else if lobby.cutback.is_some() && !(mem_ok && traffic_ok) {
                lobby.cutback
            } else {
                None
            }
        }
    };
    if want.is_some() != lobby.cutback.is_some() {
        lobby.cache.clear();
        let why = want
            .or(lobby.cutback)
            .map(Cutback::as_str)
            .unwrap_or("none");
        sh.log(
            "cutback",
            &[
                ("on", Field::N(want.is_some().into())),
                ("why", Field::S(why)),
                ("resident_mib", Field::N(mem >> 20)),
                (
                    "projected_gb_month",
                    Field::N(lobby.projected / 1_000_000_000),
                ),
            ],
        );
    }
    lobby.cutback = want;
    // Caches and buckets.
    let ttl = if lobby.cutback.is_some() {
        cfg.list_cache_cutback
    } else {
        cfg.list_cache
    };
    lobby.cache.retain(|_, c| now.duration_since(c.at) < ttl);
    lobby.previews.retain(|_, p| match p {
        PreviewSlot::Pending { since, .. } => now.duration_since(*since) < cfg.preview_wait * 2,
        PreviewSlot::Done { at, .. } => now.duration_since(*at) < cfg.preview_ttl,
    });
    let creates = per_hour(cfg.creates_per_hour);
    lobby.creates.retain(|_, b| !b.is_full(creates, now));
    lobby
        .find_misses
        .retain(|_, b| !b.is_full(cfg.find_misses, now));
    lobby
        .find_misses_site
        .retain(|_, b| !b.is_full(cfg.find_misses_v6_site, now));
    lobby.throttle.sweep(now);
    for r in st.rooms.values_mut() {
        r.knock_clients
            .retain(|_, b| !b.is_full(cfg.knock_client, now));
    }
}

// ── HTTP ────────────────────────────────────────────────────────────────────────────────────────

fn json_response(
    status: StatusCode,
    body: String,
    origin: Option<&HeaderValue>,
    max_age: u64,
) -> Response {
    let mut r = Response::new(Body::from(body));
    *r.status_mut() = status;
    let h = r.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_str(&format!("public, max-age={max_age}")).expect("ascii"),
    );
    h.insert(header::VARY, HeaderValue::from_static("origin"));
    if let Some(o) = origin {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, o.clone());
        h.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("retry-after"),
        );
    }
    r
}

fn too_many(retry: u64, origin: Option<&HeaderValue>) -> Response {
    let mut r = json_response(
        StatusCode::TOO_MANY_REQUESTS,
        json!({"why": "slow_down", "retry_s": retry}).to_string(),
        origin,
        0,
    );
    r.headers_mut().insert(
        header::RETRY_AFTER,
        HeaderValue::from_str(&retry.to_string()).expect("digits"),
    );
    r
}

/// Which rooms endpoint asks (its throttle class, and what an old app is answered there).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ask {
    List,
    Status,
    Art,
    Preview,
    Find,
    /// `/consoles/find` (13.1.13).
    Console,
    /// `/self/find` (13.1.35).
    SelfFind,
}

impl Ask {
    fn class(self) -> Class {
        match self {
            Ask::List => Class::List,
            // The cover lookup shares the friends lookup's bucket: both are small asks by id.
            // So does the lookup by code: a small ask, made once per code typed.
            Ask::Status | Ask::Art | Ask::Find | Ask::Console | Ask::SelfFind => Class::Status,
            Ask::Preview => Class::Preview,
        }
    }
}

/// The update card's room id: 23 characters, so it is never one of the hub's rooms (22), and
/// still an id the apps take (16-32 base64url characters).
pub const UPDATE_ROOM: &str = "PS5Upload-update-needed";
/// The update card's name (the apps show 40 characters).
pub const UPDATE_NAME: &str = "Update PS5Upload to use rooms";
/// The protocol the update card says (the rooms protocol of 13.0.0 to 13.0.16) and the list's
/// minimum, one above it: an app of those versions draws the card's button as "Update to join"
/// and greys it out (rooms.ts `cardAction`: its protocol 2 is below the list's minimum). The
/// button's version comes from the card's protocol (`versionForProto`: 2 is "13.0.0 or newer"),
/// so the card's own text names the real one.
pub const UPDATE_CARD_PROTO: u32 = 2;
pub const UPDATE_LIST_MIN_PROTO: u32 = UPDATE_CARD_PROTO + 1;

/// What an old app that does not name itself (an engine from before 13.0.17: no client header)
/// is answered on `ask` under `enforce` with `tell_old` on, instead of a 403 its Rooms list shows
/// as "refused" (`client::Policy::tells_update`). Each is a valid answer for the apps' parsers at
/// 13.0.0 to 13.0.16 (client/src/lib/room/rooms.ts `readRoomList`, hubRooms.ts `readStatus`,
/// `readArt`, preview.ts `readPreview`) and none can be used to join: the list has one card,
/// [`UPDATE_ROOM`], whose name and game line say to update and where, with its button greyed;
/// its Details are the same words; the friends lookup and the cover lookup find nothing. A join
/// from such an app is a socket, which the gate refuses as before.
pub fn update_answer(ask: Ask, policy: &crate::client::Policy, app_latest: Option<&str>) -> String {
    let to = policy.update_to();
    let line = format!("Update to {to} or newer: {}", crate::client::RELEASES);
    match ask {
        Ask::List => {
            // "A newer PS5Upload is available (…)" above the list: the release the hub was told
            // is the latest, when it is at least the one the card names.
            let latest = app_latest
                .filter(|v| crate::client::Version::parse(v).is_some_and(|v| v >= to))
                .map_or_else(|| to.to_string(), str::to_string);
            json!({
                "you": {},
                "proto": {"min": UPDATE_LIST_MIN_PROTO, "latest": UPDATE_LIST_MIN_PROTO},
                "app": {"latest": latest},
                "rooms": [{
                    "room": UPDATE_ROOM,
                    "name": UPDATE_NAME,
                    "host": "PS5Upload",
                    "tag": "",
                    "game": {"title": line, "id": null},
                    "proto": UPDATE_CARD_PROTO,
                    "ver": "",
                    "caps": [],
                    "slots": [0, 1],
                    "pw": false,
                    "age_s": 0,
                }],
                "next": null,
            })
        }
        // Asked again in an hour: nothing is open for this app.
        Ask::Status => json!({"every_s": 3600, "rooms": {}}),
        Ask::Art => json!({"art": {}}),
        // No app that does not name itself asks by code (13.1.10 and newer do): found nothing.
        Ask::Find => json!({"why": "no_room"}),
        Ask::Console => json!({"why": "no_console"}),
        Ask::SelfFind => json!({"why": "no_code", "tries_left": 0}),
        // Details of the card (any id: this app only knows the card's): the same words.
        Ask::Preview => json!({
            "proto": UPDATE_CARD_PROTO,
            "caps": [],
            "host": {"name": "PS5Upload", "tag": "", "ver": ""},
            "room": {"name": UPDATE_NAME, "visibility": "public", "size": 1, "pw": false},
            "game": {"title": line, "id": null},
            "players": [],
        }),
    }
    .to_string()
}

/// How a handler counts a gate's answer: refused (403), the update card (200) or slowed (429).
fn gate_label(r: &Response) -> &'static str {
    match r.status() {
        StatusCode::FORBIDDEN => "blocked",
        StatusCode::OK => "update",
        _ => "limited",
    }
}

/// Who asks and whether they may: CORS (only our origins; no Origin = an app), the client gate
/// (an app must name itself, under `enforce`), the blocklist, then the client's bucket for
/// `class`. Nothing heavier runs before these.
fn gate(
    sh: &Shared,
    peer: SocketAddr,
    headers: &HeaderMap,
    ask: Ask,
) -> Result<(IpKey, Option<HeaderValue>), Box<Response>> {
    let class = ask.class();
    let origin = match headers.get(header::ORIGIN) {
        None => None,
        Some(o) => {
            let ok = o
                .to_str()
                .map(|o| sh.config.allowed_origins.iter().any(|a| a == o))
                .unwrap_or(false);
            if !ok {
                sh.rooms.out("refused", 20);
                return Err(Box::new(
                    (StatusCode::FORBIDDEN, "origin not allowed\n").into_response(),
                ));
            }
            Some(o.clone())
        }
    };
    let ip = IpKey::of(client_ip(&sh.config, peer.ip(), headers));
    let mut st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    // Who asks (client.rs): counted in every mode, refused under `enforce` only, after the
    // blocklist and the bucket (so a flood of refused asks still escalates to a block).
    let policy = st.lobby.control.client;
    let kind = policy.kind(crate::client::identify(headers));
    sh.clients.seen(crate::client::Via::Http, kind);
    if st.lobby.control.ip_blocked(ip) {
        sh.rooms.out("refused", 20);
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            "{\"why\":\"blocked\"}".into(),
            origin.as_ref(),
            0,
        )));
    }
    let v = st.lobby.throttle.check(ip, class, Instant::now());
    let app_latest = st.lobby.control.app_latest.clone();
    drop(st);
    match v {
        // An old app that does not name itself: refused all the same, in words it shows.
        Verdict::Ok if policy.tells_update(kind) => {
            sh.clients.update_shown();
            let body = update_answer(ask, &policy, app_latest.as_deref());
            sh.rooms.out("refused", body.len());
            let mut r = json_response(StatusCode::OK, body, origin.as_ref(), 0);
            // Never kept by a cache: the same path answers our current apps with the real list.
            r.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            Err(Box::new(r))
        }
        Verdict::Ok => match policy.refusal(kind) {
            None => Ok((ip, origin)),
            Some(why) => {
                sh.clients.refused(why);
                sh.rooms.out("refused", 30);
                Err(Box::new(json_response(
                    StatusCode::FORBIDDEN,
                    json!({"why": why.as_str()}).to_string(),
                    origin.as_ref(),
                    0,
                )))
            }
        },
        Verdict::Wait(_) => {
            sh.rooms.throttled.inc(class.as_str());
            sh.rooms.out("refused", 40);
            Err(Box::new(too_many(v.retry_secs(), origin.as_ref())))
        }
        // A client blocked for a sustained flood gets the least the hub can send: no body, and
        // the connection closed (it costs egress, so a flood should cost as little as possible).
        Verdict::Blocked(_) => {
            sh.rooms.throttled.inc(class.as_str());
            sh.rooms.out("refused", 0);
            let mut r = Response::new(Body::empty());
            *r.status_mut() = StatusCode::TOO_MANY_REQUESTS;
            let h = r.headers_mut();
            h.insert(
                header::RETRY_AFTER,
                HeaderValue::from_str(&v.retry_secs().to_string()).expect("digits"),
            );
            h.insert(header::CONNECTION, HeaderValue::from_static("close"));
            Err(Box::new(r))
        }
    }
}

/// One parsed list query, normalised (unknown keys ignored, so random parameters all hit one
/// cache entry).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ListQuery {
    pub sort: &'static str,
    pub game: Option<String>,
    pub free: bool,
    pub nopw: bool,
    pub proto: Option<u32>,
    pub lang: Option<&'static str>,
    pub region: Option<Region>,
    pub near: bool,
    pub me: Option<Region>,
    pub page: usize,
    /// Only rooms whose host said this network word (`net=o`: an open port, for a viewer behind
    /// a strict router). Rooms that said none are left out.
    pub net: Option<&'static str>,
    /// Also the locked summaries of Private and Friends rooms (`locked=1`, 13.0.19). Off by
    /// default, so an app from before them never gets a row it can't read.
    pub locked: bool,
    /// Only the locked summaries (`only=locked`, the apps' Private tab, 13.0.20): no public rows,
    /// and the answer says how many there are in all and their players (`"private"`). Implies
    /// `locked`.
    pub locked_only: bool,
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' => {
                match (
                    b.get(i + 1).copied().and_then(hex),
                    b.get(i + 2).copied().and_then(hex),
                ) {
                    (Some(h), Some(l)) => {
                        out.push(h << 4 | l);
                        i += 2;
                    }
                    _ => out.push(b'%'),
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_list_query(q: &str) -> ListQuery {
    let mut l = ListQuery {
        sort: "best",
        ..Default::default()
    };
    for kv in q.split('&').take(16) {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        // Measured as sent (percent-encoded: a 32-character search in Chinese is about 290
        // bytes); each value is cut to its own length once decoded.
        if v.len() > 400 {
            continue;
        }
        let v = pct_decode(v);
        let on = v == "1" || v == "true";
        match k {
            "sort" => {
                l.sort = ["best", "latency", "game", "players", "space", "newest"]
                    .into_iter()
                    .find(|s| *s == v)
                    .unwrap_or("best")
            }
            "game" => {
                let g: String = v.trim().chars().take(32).collect();
                if !g.is_empty() {
                    l.game = Some(if valid_title_id(&g) {
                        g
                    } else {
                        g.to_lowercase()
                    });
                }
            }
            "free" => l.free = on,
            "nopw" => l.nopw = on,
            "near" => l.near = on,
            "proto" => l.proto = v.parse().ok().filter(|p| *p <= 999),
            "lang" => l.lang = LANGS.iter().find(|x| **x == v).copied(),
            "region" => l.region = Region::parse(&v),
            "me" => l.me = Region::parse(&v),
            "page" => l.page = v.parse().unwrap_or(0),
            "net" => l.net = valid_net(&v),
            "locked" => l.locked = on,
            "only" => l.locked_only = v == "locked",
            _ => {}
        }
    }
    l
}

fn list_key(q: &ListQuery, viewer: Option<Region>) -> String {
    format!(
        "{}|{}|{}|{}|{:?}|{}|{}|{}|{}|{}|{}|{}|{}",
        q.sort,
        q.game.as_deref().unwrap_or(""),
        q.free as u8,
        q.nopw as u8,
        q.proto,
        q.lang.unwrap_or(""),
        q.region.map(Region::as_str).unwrap_or(""),
        q.near as u8,
        viewer.map(Region::as_str).unwrap_or(""),
        q.page,
        q.net.unwrap_or(""),
        q.locked as u8,
        q.locked_only as u8
    )
}

/// The cached part of a list response (everything after `"you"`).
fn build_list(
    cfg: &RoomsConfig,
    lobby: &RoomsState,
    q: &ListQuery,
    viewer: Option<Region>,
    now: Instant,
) -> String {
    let c = &lobby.control;
    let est = |a: &Ad| match (viewer, a.region) {
        (Some(v), Some(h)) => Some(est_ms(v, h)),
        _ => None,
    };
    let compatible = |a: &Ad| match q.proto {
        Some(p) => a.card.proto.abs_diff(p) <= cfg.proto_window,
        None => true,
    };
    // The rows that pass, each with what the sorts compare worked out once (an estimate or a
    // lower-case title per comparison made a list of 500 cost several times its scan).
    struct Row<'a> {
        id: &'a String,
        a: &'a Ad,
        locked: bool,
        lat: u32,
        space: u8,
        compat: bool,
        title: Option<String>,
    }
    let by_title = q.sort == "game";
    let mut rows: Vec<Row> = lobby
        .ads
        .iter()
        .filter_map(|(id, a)| {
            let k = &a.card;
            if k.locked || k.proto < c.min_proto || c.tags.contains(&k.tag) {
                return None;
            }
            // A locked summary (`locked=1`) is filtered only by what it shows (its game and
            // players) and the protocol: a filter on anything else it keeps to itself (password,
            // language, region, network) leaves it out or lets it through without looking, so the
            // answers to two queries never tell one of those apart.
            let locked = if k.listed {
                if q.locked_only {
                    return None;
                }
                false
            } else if (q.locked || q.locked_only) && a.shows_locked() {
                true
            } else {
                return None;
            };
            let id = if locked { a.lid.as_ref()? } else { id };
            let keep = (!q.free || k.slots.0 < k.slots.1)
                && (locked || !q.nopw || !k.pw)
                && (q.net.is_none() || (!locked && k.net == q.net))
                && compatible(a)
                && (q.lang.is_none() || (!locked && k.lang == q.lang))
                && (q.region.is_none() || (!locked && a.region == q.region))
                && (!q.near
                    || (!locked && matches!((viewer, a.region), (Some(v), Some(h)) if v.near(h))))
                && match &q.game {
                    None => true,
                    Some(g) => k.game.as_ref().is_some_and(|(title, id)| {
                        id == g || title.to_lowercase().contains(g.as_str())
                    }),
                };
            keep.then(|| Row {
                id,
                a,
                locked,
                // No estimate for a locked summary: it would tell its region.
                lat: if locked {
                    u32::MAX
                } else {
                    est(a).unwrap_or(u32::MAX)
                },
                space: k.slots.1.saturating_sub(k.slots.0),
                compat: compatible(a),
                title: if by_title {
                    k.game.as_ref().map(|g| g.0.to_lowercase())
                } else {
                    None
                },
            })
        })
        .collect();
    match q.sort {
        "latency" => rows.sort_by(|x, y| x.lat.cmp(&y.lat).then(y.a.created.cmp(&x.a.created))),
        "game" => rows.sort_by(|x, y| {
            match (&x.title, &y.title) {
                (Some(a), Some(b)) => a.cmp(b),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            }
            .then(x.lat.cmp(&y.lat))
        }),
        "players" => rows.sort_by(|x, y| {
            y.a.card
                .slots
                .0
                .cmp(&x.a.card.slots.0)
                .then(y.a.created.cmp(&x.a.created))
        }),
        "space" => rows.sort_by(|x, y| y.space.cmp(&x.space).then(y.a.created.cmp(&x.a.created))),
        "newest" => rows.sort_by_key(|x| std::cmp::Reverse(x.a.created)),
        // Rooms people can join first, the locked summaries after them.
        _ => rows.sort_by(|x, y| {
            x.locked
                .cmp(&y.locked)
                .then((y.space > 0).cmp(&(x.space > 0)))
                .then(x.lat.cmp(&y.lat))
                .then(y.compat.cmp(&x.compat))
                .then(y.a.created.cmp(&x.a.created))
        }),
    }
    let cut = lobby.cutback.is_some();
    let items = if cut {
        cfg.page_items_cutback
    } else {
        cfg.page_items
    };
    let start = q.page.min(rows.len()).min(cfg.max_offset);
    let mut out = Vec::new();
    let mut bytes = 0;
    let mut taken = 0;
    for Row { id, a, locked, .. } in rows.iter().skip(start) {
        if taken >= items {
            break;
        }
        let k = &a.card;
        let mut e = Map::new();
        if *locked {
            // A locked summary: the listing id, the lock, the game, the players and how long it
            // has been open (to the minute). Nothing else of the card, ever.
            e.insert("lid".into(), json!(id));
            e.insert("locked".into(), json!(true));
            if let Some((title, gid)) = &k.game {
                e.insert("game".into(), json!({"title": title, "id": gid}));
            }
            e.insert("slots".into(), json!([k.slots.0, k.slots.1]));
            let up = now.saturating_duration_since(a.started).as_secs();
            e.insert("age_s".into(), json!(up - up % 60));
            let s = Value::Object(e).to_string();
            if taken > 0 && bytes + s.len() + 1 > cfg.page_bytes {
                break;
            }
            bytes += s.len() + 1;
            out.push(s);
            taken += 1;
            continue;
        }
        e.insert("room".into(), json!(id));
        e.insert("name".into(), json!(k.name));
        e.insert("host".into(), json!(k.host));
        e.insert("tag".into(), json!(k.tag));
        if let Some((title, gid)) = &k.game {
            e.insert("game".into(), json!({"title": title, "id": gid}));
        }
        e.insert("proto".into(), json!(k.proto));
        e.insert("ver".into(), json!(k.ver));
        e.insert("caps".into(), json!(k.caps));
        e.insert("slots".into(), json!([k.slots.0, k.slots.1]));
        // Only a room that takes viewers says so (17 bytes): the rest of the list is unchanged.
        if k.viewers.1 > 0 {
            e.insert("viewers".into(), json!([k.viewers.0, k.viewers.1]));
        }
        e.insert("pw".into(), json!(k.pw));
        if let Some(l) = k.lang {
            e.insert("lang".into(), json!(l));
        }
        if let Some(r) = a.region {
            e.insert("region".into(), json!(r.as_str()));
        }
        if let Some(ms) = est(a) {
            e.insert("est_ms".into(), json!(ms));
        }
        // Only the id: the code itself is asked for once per game (`/rooms/art`).
        if let Some(art) = &k.art {
            e.insert("art".into(), json!(art.id));
        }
        // The host's network word, one letter (10 bytes with its key), when its engine said one.
        if let Some(n) = k.net {
            e.insert("net".into(), json!(n));
        }
        // The stream's codec ("h264" | "hevc"), when its engine said one.
        if let Some(c) = k.codec {
            e.insert("codec".into(), json!(c));
        }
        e.insert(
            "age_s".into(),
            json!(now.duration_since(a.created).as_secs()),
        );
        let s = Value::Object(e).to_string();
        // A page is at most `page_bytes` (one room at least).
        if taken > 0 && bytes + s.len() + 1 > cfg.page_bytes {
            break;
        }
        bytes += s.len() + 1;
        out.push(s);
        taken += 1;
    }
    // The Private tab's summary line: how many locked summaries there are in all and their
    // players, over the same rows (the same filters) as the pages. Two totals only: nothing of
    // any one room.
    let private = if q.locked_only {
        let players: u64 = rows.iter().map(|r| u64::from(r.a.card.slots.0)).sum();
        format!(
            ",\"private\":{}",
            json!({"rooms": rows.len(), "players": players})
        )
    } else {
        String::new()
    };
    let next_at = start + taken;
    let next = if next_at < rows.len() && next_at < cfg.max_offset {
        Value::from(next_at)
    } else {
        Value::Null
    };
    format!(
        "{}\"proto\":{},\"app\":{},\"rooms\":[{}],\"next\":{}{}}}",
        if cut { "\"cutback\":true," } else { "" },
        json!({"min": c.min_proto, "latest": c.latest_proto}),
        match &c.app_latest {
            Some(v) => json!({"latest": v}),
            None => json!({}),
        },
        out.join(","),
        next,
        private
    )
}

/// Removes the `n` oldest cache entries. A full cache makes room for many at once: one at a time,
/// every miss of a flood of new queries went through the whole cache twice.
fn evict_oldest(cache: &mut HashMap<String, Cached>, n: usize) {
    let mut by_age: Vec<(Instant, &String)> = cache.iter().map(|(k, c)| (c.at, k)).collect();
    let n = n.min(by_age.len());
    if n == 0 {
        return;
    }
    if n < by_age.len() {
        by_age.select_nth_unstable(n - 1);
    }
    let old: Vec<String> = by_age[..n].iter().map(|(_, k)| (*k).clone()).collect();
    for k in old {
        cache.remove(&k);
    }
}

/// How many rooms the public list shows to anybody (`GET /now`, `home.rs`): listed, not locked,
/// not blocked. The others are nobody's business, so they are not even counted.
pub(crate) fn open_to_all(sh: &Shared) -> usize {
    let st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    let (c, ads) = (&st.lobby.control, &st.lobby.ads);
    if !c.rooms {
        return 0;
    }
    ads.values()
        .filter(|a| {
            let k = &a.card;
            k.listed && !k.locked && k.proto >= c.min_proto && !c.tags.contains(&k.tag)
        })
        .count()
}

/// `GET /rooms`: the public list (see `PROTOCOL.md`).
pub(crate) async fn list_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawQuery(q): RawQuery,
) -> Response {
    let m = &sh.rooms;
    let (ip, origin) = match gate(&sh, peer, &headers, Ask::List) {
        Ok(x) => x,
        Err(r) => {
            m.list.inc(gate_label(&r));
            return *r;
        }
    };
    let cfg = &sh.config.rooms;
    // An overlong query is ignored whole (the plain list), not parsed.
    let raw = q.as_deref().unwrap_or("");
    let q = parse_list_query(if raw.len() > 1024 { "" } else { raw });
    let now = Instant::now();
    let mut st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    let lobby = &mut st.lobby;
    let ttl = if lobby.cutback.is_some() {
        cfg.list_cache_cutback
    } else {
        cfg.list_cache
    };
    let country = lobby.geo.country(ip);
    let viewer = refine(country.and_then(country_region), q.me);
    let mut you = Map::new();
    if let Some(c) = country {
        you.insert("country".into(), json!(String::from_utf8_lossy(&c)));
    }
    if let Some(r) = viewer {
        you.insert("region".into(), json!(r.as_str()));
    }
    let tail: Arc<str> = if !lobby.control.rooms {
        m.list.inc("off");
        Arc::from(format!(
            "\"off\":true,\"proto\":{},\"rooms\":[],\"next\":null}}",
            json!({"min": lobby.control.min_proto, "latest": lobby.control.latest_proto})
        ))
    } else {
        let key = list_key(&q, viewer);
        match lobby.cache.get(&key) {
            Some(c) if now.duration_since(c.at) < ttl => {
                m.list.inc("hit");
                c.body.clone()
            }
            _ => {
                m.list.inc("miss");
                let body: Arc<str> = Arc::from(build_list(cfg, lobby, &q, viewer, now));
                if lobby.cache.len() >= cfg.list_cache_entries {
                    lobby.cache.retain(|_, c| now.duration_since(c.at) < ttl);
                    if lobby.cache.len() >= cfg.list_cache_entries {
                        evict_oldest(&mut lobby.cache, cfg.list_cache_entries / 8 + 1);
                    }
                }
                lobby.cache.insert(
                    key,
                    Cached {
                        at: now,
                        body: body.clone(),
                    },
                );
                body
            }
        }
    };
    drop(st);
    let body = format!("{{\"you\":{},{}", Value::Object(you), tail);
    m.out("list", body.len());
    json_response(StatusCode::OK, body, origin.as_ref(), ttl.as_secs())
}

/// A card as `/rooms/status` (and `/rooms/find`) answer it: what a knock needs, never a name,
/// host, tag, language, region or address.
fn status_entry(a: &Ad) -> Map<String, Value> {
    let k = &a.card;
    let mut e = Map::new();
    // The friend who has this room's id may also hide its locked summary in the list.
    if let Some(lid) = a.lid.as_ref().filter(|_| a.shows_locked()) {
        e.insert("lid".into(), json!(lid));
    }
    e.insert("listed".into(), json!(k.listed));
    e.insert("locked".into(), json!(k.locked));
    e.insert("slots".into(), json!([k.slots.0, k.slots.1]));
    if k.viewers.1 > 0 {
        e.insert("viewers".into(), json!([k.viewers.0, k.viewers.1]));
    }
    e.insert("pw".into(), json!(k.pw));
    e.insert("proto".into(), json!(k.proto));
    if let Some((title, gid)) = &k.game {
        e.insert("game".into(), json!({"title": title, "id": gid}));
    }
    if let Some(pk) = &k.pk {
        e.insert("pk".into(), json!(pk));
    }
    if let Some(c) = k.codec {
        e.insert("codec".into(), json!(c));
    }
    e
}

/// `GET /rooms/status?r=<id>,<id>`: is each room (the ids a host gave its friends) open, and its
/// card's state. Ids without a card are left out.
pub(crate) async fn status_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawQuery(q): RawQuery,
) -> Response {
    let m = &sh.rooms;
    let (_, origin) = match gate(&sh, peer, &headers, Ask::Status) {
        Ok(x) => x,
        Err(r) => {
            m.status.inc(gate_label(&r));
            return *r;
        }
    };
    let cfg = &sh.config.rooms;
    let q = q.unwrap_or_default();
    let ids: Vec<String> = q
        .split('&')
        .filter_map(|kv| kv.strip_prefix("r="))
        .flat_map(|v| {
            pct_decode(v)
                .split(',')
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .filter(|id| is_b64url(id, ROOM_LEN))
        .take(cfg.status_max_ids)
        .collect();
    let st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    let lobby = &st.lobby;
    if !lobby.control.rooms {
        drop(st);
        m.status.inc("off");
        return json_response(
            StatusCode::OK,
            "{\"off\":true,\"rooms\":{}}".into(),
            origin.as_ref(),
            60,
        );
    }
    let every = if lobby.cutback.is_some() {
        cfg.status_every_cutback
    } else {
        cfg.status_every
    };
    let mut rooms = Map::new();
    for id in ids {
        // A Private room's summary answers nobody here: its lobby id is for Play again only.
        let Some(a) = lobby.ads.get(&id).filter(|a| a.card.sum != Summary::Only) else {
            continue;
        };
        rooms.insert(id, Value::Object(status_entry(a)));
    }
    drop(st);
    m.status.inc("ok");
    let body = json!({"every_s": every.as_secs(), "rooms": rooms}).to_string();
    m.out("status", body.len());
    json_response(StatusCode::OK, body, origin.as_ref(), 0)
}

/// The fingerprint a `/rooms/find` query asks for (`k=`), when it is one.
pub fn parse_find_query(q: &str) -> Option<&str> {
    if q.len() > 256 {
        return None;
    }
    q.split('&')
        .find_map(|kv| kv.strip_prefix("k="))
        .filter(|k| valid_ck(k))
}

/// `GET /rooms/find?k=<ck>` (13.1.10): the room whose card carries this code fingerprint, any
/// visibility, as `/rooms/status` answers it plus its id. Misses are limited per client
/// (`find_misses`); hits take nothing. The fingerprint is never logged or kept.
pub(crate) async fn find_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawQuery(q): RawQuery,
) -> Response {
    let m = &sh.rooms;
    let (ip, origin) = match gate(&sh, peer, &headers, Ask::Find) {
        Ok(x) => x,
        Err(r) => {
            m.find.inc(gate_label(&r));
            return *r;
        }
    };
    let now = Instant::now();
    let q = q.unwrap_or_default();
    let k = parse_find_query(&q);
    let site = crate::limits::v6_site(client_ip(&sh.config, peer.ip(), &headers));
    let mut st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    let lobby = &mut st.lobby;
    if !lobby.control.rooms {
        drop(st);
        m.find.inc("off");
        return json_response(StatusCode::OK, "{\"off\":true}".into(), origin.as_ref(), 60);
    }
    // Out of misses (this client's, its IPv6 /48's or the hub's): refused before looking, so a
    // guesser learns nothing more until it waits.
    if let Some(w) = lobby.miss_wait(&sh.config.rooms, ip, site, now) {
        drop(st);
        m.find.inc("limited");
        return rate_limited(w, origin.as_ref());
    }
    let found = k
        .and_then(|k| lobby.ck_rooms.get(k))
        .and_then(|r| lobby.ads.get(r).map(|a| (r, a)))
        .map(|(r, a)| {
            let mut e = status_entry(a);
            e.insert("room".into(), json!(r));
            Value::Object(e).to_string()
        });
    match found {
        Some(body) => {
            drop(st);
            m.find.inc("found");
            m.out("find", body.len());
            json_response(StatusCode::OK, body, origin.as_ref(), 0)
        }
        None => {
            lobby.take_miss(&sh.config.rooms, ip, site, now);
            drop(st);
            m.find.inc("missed");
            let body = "{\"why\":\"no_room\"}";
            m.out("find", body.len());
            json_response(StatusCode::NOT_FOUND, body.into(), origin.as_ref(), 0)
        }
    }
}

/// The fingerprint a `/consoles/find` query asks for (`k=`), when it is one.
pub fn parse_console_query(q: &str) -> Option<&str> {
    if q.len() > 256 {
        return None;
    }
    q.split('&')
        .find_map(|kv| kv.strip_prefix("k="))
        .filter(|k| valid_cc(k))
}

/// `GET /consoles/find?k=<cc>` (13.1.13): the plain room whose host said this console code
/// fingerprint (`ccode`) and that console's key, `{"room","pk"}` and nothing else. Misses are
/// limited exactly as on `/rooms/find`, in the same buckets (a miss on either counts on both);
/// hits take nothing. The fingerprint is never logged or kept.
pub(crate) async fn console_find_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawQuery(q): RawQuery,
) -> Response {
    let m = &sh.rooms;
    let (ip, origin) = match gate(&sh, peer, &headers, Ask::Console) {
        Ok(x) => x,
        Err(r) => {
            m.consoles_find.inc(gate_label(&r));
            return *r;
        }
    };
    let now = Instant::now();
    let q = q.unwrap_or_default();
    let k = parse_console_query(&q);
    let site = crate::limits::v6_site(client_ip(&sh.config, peer.ip(), &headers));
    let mut guard = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    let st = &mut *guard;
    if let Some(w) = st.lobby.miss_wait(&sh.config.rooms, ip, site, now) {
        drop(guard);
        m.consoles_find.inc("limited");
        return rate_limited(w, origin.as_ref());
    }
    let found = k
        .and_then(|k| st.find_console(k))
        .map(|(room, pk)| json!({"room": room, "pk": pk}).to_string());
    match found {
        Some(body) => {
            drop(guard);
            m.consoles_find.inc("found");
            m.out("console", body.len());
            json_response(StatusCode::OK, body, origin.as_ref(), 0)
        }
        None => {
            st.lobby.take_miss(&sh.config.rooms, ip, site, now);
            drop(guard);
            m.consoles_find.inc("missed");
            let body = "{\"why\":\"no_console\"}";
            m.out("console", body.len());
            json_response(StatusCode::NOT_FOUND, body.into(), origin.as_ref(), 0)
        }
    }
}

/// `GET /self/find?l=<lookup id>` (13.1.35): the sealed blobs under a "Play from another
/// device" code's lookup id, `{"b": [...], "tries_left": N}`, or 404 `{"why":"no_code",
/// "tries_left": N}`. Every lookup takes a try, found or not (a blob found may still not open
/// with the code typed); past the limits 429 `rate_limited`. The id is never logged or kept.
pub(crate) async fn self_find_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawQuery(q): RawQuery,
) -> Response {
    let m = &sh.rooms;
    let (ip, origin) = match gate(&sh, peer, &headers, Ask::SelfFind) {
        Ok(x) => x,
        Err(r) => {
            m.self_find.inc(gate_label(&r));
            return *r;
        }
    };
    let q = q.unwrap_or_default();
    let l = crate::self_codes::parse_query(&q);
    let site = crate::limits::v6_site(client_ip(&sh.config, peer.ip(), &headers));
    let found = sh
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .self_codes
        .find(l, ip, site, Instant::now());
    match found {
        crate::self_codes::Found::Wait(w) => {
            m.self_find.inc("limited");
            rate_limited(w, origin.as_ref())
        }
        crate::self_codes::Found::Blobs(b, left) if !b.is_empty() => {
            m.self_find.inc("found");
            let body = json!({"b": b, "tries_left": left}).to_string();
            m.out("self", body.len());
            json_response(StatusCode::OK, body, origin.as_ref(), 0)
        }
        crate::self_codes::Found::Blobs(_, left) => {
            m.self_find.inc("missed");
            let body = json!({"why": "no_code", "tries_left": left}).to_string();
            m.out("self", body.len());
            json_response(StatusCode::NOT_FOUND, body, origin.as_ref(), 0)
        }
    }
}

/// How long `key` must wait for a token of `rule` in `map` (None: it may go on). A key the map
/// has no room for (past `cap` after forgetting full buckets: a flood of new clients) waits a
/// minute, so the map never grows past `cap`.
fn bucket_wait<K: std::hash::Hash + Eq>(
    map: &mut HashMap<K, Bucket>,
    key: K,
    rule: crate::throttle::Rule,
    cap: usize,
    now: Instant,
) -> Option<std::time::Duration> {
    match map.get(&key) {
        Some(b) => b.wait(rule, now),
        None if map.len() >= cap => {
            map.retain(|_, b| !b.is_full(rule, now));
            (map.len() >= cap).then(|| std::time::Duration::from_secs(60))
        }
        None => None,
    }
}

/// `429 {"why":"rate_limited","retry_s":N}` with `Retry-After` (`wait` rounded up, at least 1 s).
fn rate_limited(wait: std::time::Duration, origin: Option<&HeaderValue>) -> Response {
    let retry = wait.as_secs_f64().ceil().max(1.0) as u64;
    let mut r = json_response(
        StatusCode::TOO_MANY_REQUESTS,
        json!({"why": "rate_limited", "retry_s": retry}).to_string(),
        origin,
        0,
    );
    r.headers_mut().insert(
        header::RETRY_AFTER,
        HeaderValue::from_str(&retry.to_string()).expect("digits"),
    );
    r
}

/// The ids of a `/rooms/art` query (`i=<id>,<id>…`): each exactly an art id, no id twice, at most
/// [`ART_MAX_IDS`] (more are ignored). An overlong query gives none.
pub fn parse_art_query(q: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    // 64 ids of 10 characters and their commas are 705 characters.
    if q.len() > 1024 {
        return ids;
    }
    for id in q
        .split('&')
        .filter_map(|kv| kv.strip_prefix("i="))
        .flat_map(|v| {
            // A comma may arrive percent-encoded.
            pct_decode(v)
                .split(',')
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
    {
        if ids.len() >= ART_MAX_IDS {
            break;
        }
        if is_b64url(&id, ART_ID_LEN) && !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

/// `GET /rooms/art?i=<id>,<id>…`: the blur codes of listed rooms' covers by art id, for the ids
/// the list gave. Unknown ids are left out. Nothing is kept for this beyond the cards themselves.
pub(crate) async fn art_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    RawQuery(q): RawQuery,
) -> Response {
    let m = &sh.rooms;
    // The friends lookup's bucket: both are small lookups by id that an app makes now and then.
    let (_, origin) = match gate(&sh, peer, &headers, Ask::Art) {
        Ok(x) => x,
        Err(r) => {
            m.art.inc(gate_label(&r));
            return *r;
        }
    };
    let ids = parse_art_query(q.as_deref().unwrap_or(""));
    let st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    let lobby = &st.lobby;
    if !lobby.control.rooms {
        drop(st);
        m.art.inc("off");
        return json_response(
            StatusCode::OK,
            "{\"off\":true,\"art\":{}}".into(),
            origin.as_ref(),
            60,
        );
    }
    let mut art = Map::new();
    if !ids.is_empty() {
        let c = &lobby.control;
        // Each id through the index, answered by the first of its cards the list shows.
        for id in ids.iter() {
            let Some(rooms) = lobby.art_rooms.get(id) else {
                continue;
            };
            let shown = rooms.iter().filter_map(|r| lobby.ads.get(r)).find_map(|a| {
                let k = &a.card;
                let x = k.art.as_ref()?;
                (k.listed && !k.locked && k.proto >= c.min_proto && !c.tags.contains(&k.tag))
                    .then_some(x)
            });
            if let Some(x) = shown {
                art.insert(x.id.clone(), json!(x.code));
            }
        }
    }
    drop(st);
    m.art.inc("ok");
    let max_age = if art.len() == ids.len() {
        ART_MAX_AGE
    } else {
        ART_PARTIAL_MAX_AGE
    };
    let body = json!({"art": art}).to_string();
    m.out("art", body.len());
    json_response(StatusCode::OK, body, origin.as_ref(), max_age)
}

/// `GET /rooms/<id>/preview`: the host engine's preview of a room with a card, relayed once per
/// room per `preview_ttl` and shared.
pub(crate) async fn preview_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let m = &sh.rooms;
    let (_, origin) = match gate(&sh, peer, &headers, Ask::Preview) {
        Ok(x) => x,
        Err(r) => {
            m.previews.inc(if r.status() == StatusCode::OK {
                "update"
            } else {
                "limited"
            });
            return *r;
        }
    };
    let cfg = &sh.config.rooms;
    let answer = |status: StatusCode, body: String, max_age: u64| {
        m.out("preview", body.len());
        json_response(status, body, origin.as_ref(), max_age)
    };
    if !is_b64url(&id, ROOM_LEN) {
        m.previews.inc("none");
        return answer(StatusCode::NOT_FOUND, "{\"why\":\"no_room\"}".into(), 0);
    }
    let now = Instant::now();
    let mut rx = {
        let mut st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
        let st = &mut *st;
        if !st.lobby.control.preview || st.lobby.cutback.is_some() || !st.lobby.control.rooms {
            m.previews.inc("off");
            return answer(
                StatusCode::SERVICE_UNAVAILABLE,
                "{\"why\":\"off\"}".into(),
                0,
            );
        }
        if !st
            .lobby
            .ads
            .get(&id)
            .is_some_and(|a| a.card.sum != Summary::Only)
        {
            m.previews.inc("none");
            return answer(StatusCode::NOT_FOUND, "{\"why\":\"no_room\"}".into(), 0);
        }
        match st.lobby.previews.get(&id) {
            Some(PreviewSlot::Done { at, body }) if now.duration_since(*at) < cfg.preview_ttl => {
                m.previews.inc("cached");
                let left = (cfg.preview_ttl - now.duration_since(*at)).as_secs().max(1);
                return match body {
                    Some(b) => answer(StatusCode::OK, b.to_string(), left),
                    None => answer(
                        StatusCode::GATEWAY_TIMEOUT,
                        "{\"why\":\"no_answer\"}".into(),
                        left,
                    ),
                };
            }
            Some(PreviewSlot::Pending { tx, .. }) => {
                m.previews.inc("cached");
                tx.subscribe()
            }
            _ => {
                let Some(host) = st.rooms.get(&id).and_then(|r| r.host.clone()) else {
                    m.previews.inc("none");
                    return answer(StatusCode::NOT_FOUND, "{\"why\":\"no_room\"}".into(), 0);
                };
                let pid = random_b64(GID_LEN * 3 / 4);
                let text = json!({"t": "preview", "pid": pid}).to_string();
                m.out("ws", text.len());
                host.send(Out::Text(text), &sh.metrics);
                let (tx, rx) = watch::channel(None);
                st.lobby.previews.insert(
                    id.clone(),
                    PreviewSlot::Pending {
                        pid,
                        since: now,
                        tx,
                    },
                );
                m.previews.inc("relayed");
                rx
            }
        }
    };
    let got = tokio::time::timeout(cfg.preview_wait, rx.wait_for(|v| v.is_some()))
        .await
        .ok()
        .and_then(|r| r.ok().and_then(|v| v.clone()));
    match got {
        Some(b) if !b.is_empty() => {
            answer(StatusCode::OK, b.to_string(), cfg.preview_ttl.as_secs())
        }
        Some(_) => answer(
            StatusCode::BAD_GATEWAY,
            "{\"why\":\"bad_answer\"}".into(),
            0,
        ),
        None => {
            let mut st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(PreviewSlot::Pending { since, .. }) = st.lobby.previews.get(&id) {
                if now.duration_since(*since) < cfg.preview_wait * 2 {
                    st.lobby.previews.insert(
                        id.clone(),
                        PreviewSlot::Done {
                            at: Instant::now(),
                            body: None,
                        },
                    );
                }
            }
            drop(st);
            m.previews.inc("timeout");
            answer(
                StatusCode::GATEWAY_TIMEOUT,
                "{\"why\":\"no_answer\"}".into(),
                0,
            )
        }
    }
}

// ── Admin (private metrics listener only) ───────────────────────────────────────────────────────

fn admin_ok(sh: &Shared, headers: &HeaderMap) -> bool {
    let Some(token) = &sh.config.rooms.admin_token else {
        return false;
    };
    let Some(got) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return false;
    };
    let a = Sha256::digest(token.as_bytes());
    let b = Sha256::digest(got.as_bytes());
    a.iter()
        .zip(b.iter())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

fn control_view(st: &State) -> String {
    let c = &st.lobby.control;
    json!({
        "rooms": c.rooms, "preview": c.preview, "knocks": c.knocks,
        "min_proto": c.min_proto, "latest_proto": c.latest_proto,
        "cutback": match c.cutback { CutbackMode::Auto => "auto", CutbackMode::On => "on", CutbackMode::Off => "off" },
        "cutback_active": st.lobby.cutback.map(Cutback::as_str),
        "client_gate": c.client.gate.as_str(),
        "min_engine": c.client.min_engine.map(|v| format!("{}.{}.{}", v.0, v.1, v.2)),
        "min_play": c.client.min_play.map(|v| format!("{}.{}.{}", v.0, v.1, v.2)),
        "tell_old": c.client.tell_old,
        "blocked_tags": c.tags.len(), "blocked_ips": c.ips.len(), "words": c.words.len(),
        "overlay": st.lobby.overlay.is_some(),
    })
    .to_string()
}

/// `GET /admin/control`: the switches in force (counts only).
pub(crate) async fn admin_get(AxState(sh): AxState<Arc<Shared>>, headers: HeaderMap) -> Response {
    if !admin_ok(&sh, &headers) {
        return (StatusCode::NOT_FOUND, "not found\n").into_response();
    }
    let st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    let body = control_view(&st);
    drop(st);
    sh.rooms.out("admin", body.len());
    json_response(StatusCode::OK, body, None, 0)
}

/// `POST /admin/control` with control lines: they replace the run-time overlay (an empty body
/// clears it) and apply at once.
pub(crate) async fn admin_post(
    AxState(sh): AxState<Arc<Shared>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !admin_ok(&sh, &headers) {
        return (StatusCode::NOT_FOUND, "not found\n").into_response();
    }
    if body.len() > 1 << 20 {
        return (StatusCode::PAYLOAD_TOO_LARGE, "too large\n").into_response();
    }
    let (input, bad) = parse_control(&body);
    let mut st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
    let input = (!body.trim().is_empty()).then_some(input);
    apply_overlay(&sh, &mut st, input, bad, "admin");
    let out = control_view(&st);
    drop(st);
    json_response(StatusCode::OK, out, None, 0)
}

// ── Metrics ─────────────────────────────────────────────────────────────────────────────────────

/// The rooms part of `/metrics`.
pub(crate) fn render(sh: &Shared) -> String {
    use std::fmt::Write as _;
    let m = &sh.rooms;
    let mut s = String::new();
    let (
        listed,
        friends,
        summaries,
        lobbies,
        blocked,
        cut,
        resident,
        projected,
        cache,
        geo,
        tags,
        ips,
        blocks,
    ) = {
        let st = sh.state.lock().unwrap_or_else(|e| e.into_inner());
        let l = &st.lobby;
        (
            l.ads.values().filter(|a| a.card.listed).count(),
            l.ads
                .values()
                .filter(|a| !a.card.listed && a.card.sum != Summary::Only)
                .count(),
            l.ads.values().filter(|a| a.shows_locked()).count(),
            st.rooms.values().filter(|r| r.lobby).count(),
            l.throttle.blocked_count(Instant::now()),
            l.cutback.is_some(),
            l.resident.unwrap_or(0),
            l.projected,
            l.cache.len(),
            l.geo.len(),
            l.control.tags.len(),
            l.control.ips.len(),
            l.throttle.blocks_total,
        )
    };
    let mut gauge = |name: &str, help: &str, v: u64| {
        let _ = writeln!(s, "# HELP {name} {help}\n# TYPE {name} gauge\n{name} {v}");
    };
    gauge(
        "hub_lobby_rooms",
        "Lobby rooms (rooms that may carry a card).",
        lobbies as u64,
    );
    gauge("hub_ads_listed", "Public room cards.", listed as u64);
    gauge(
        "hub_ads_friends",
        "Friends-only room cards (status lookups only).",
        friends as u64,
    );
    gauge(
        "hub_ads_locked",
        "Private and Friends rooms shown in the list as a locked summary.",
        summaries as u64,
    );
    gauge(
        "hub_clients_blocked",
        "Clients temporarily blocked for a sustained flood.",
        blocked as u64,
    );
    gauge("hub_cutback", "1 while cut-back mode is on.", cut as u64);
    gauge(
        "hub_resident_bytes",
        "Resident memory (0: unknown on this system).",
        resident,
    );
    gauge(
        "hub_out_projected_bytes_month",
        "Outbound bytes a month at the last hour's rate.",
        projected,
    );
    gauge(
        "hub_rooms_list_cache_entries",
        "Cached list responses.",
        cache as u64,
    );
    gauge(
        "hub_geo_ranges",
        "IP ranges in the country table.",
        geo as u64,
    );
    gauge("hub_blocklist_tags", "Blocked host tags.", tags as u64);
    gauge("hub_blocklist_ips", "Blocked address blocks.", ips as u64);
    m.ads.render(
        &mut s,
        "hub_ads_total",
        "kind",
        "Room cards created, updated and renewed.",
    );
    m.ads_removed.render(
        &mut s,
        "hub_ads_removed_total",
        "why",
        "Room cards removed, by why.",
    );
    m.ads_refused.render(
        &mut s,
        "hub_ads_refused_total",
        "why",
        "Room cards refused, by why.",
    );
    m.list.render(
        &mut s,
        "hub_rooms_list_total",
        "result",
        "Room list requests.",
    );
    m.status.render(
        &mut s,
        "hub_rooms_status_total",
        "result",
        "Friends lookups.",
    );
    m.art.render(
        &mut s,
        "hub_rooms_art_total",
        "result",
        "Cover blur code lookups.",
    );
    m.find.render(
        &mut s,
        "hub_rooms_find_total",
        "result",
        "Room lookups by code fingerprint.",
    );
    m.consoles_find.render(
        &mut s,
        "hub_consoles_find_total",
        "result",
        "Console lookups by console code fingerprint.",
    );
    m.self_find.render(
        &mut s,
        "hub_self_find_total",
        "result",
        "Play from another device: lookups by a code's lookup id.",
    );
    m.self_codes.render(
        &mut s,
        "hub_self_codes_total",
        "result",
        "Play from another device: codes set or cleared by hosts, and refused.",
    );
    m.previews
        .render(&mut s, "hub_previews_total", "result", "Relayed previews.");
    m.knocks.render(
        &mut s,
        "hub_knocks_total",
        "result",
        "Knocks forwarded and held back, by why.",
    );
    m.out_bytes.render(
        &mut s,
        "hub_out_bytes_total",
        "class",
        "Outbound bytes (estimate with headers), by class.",
    );
    m.throttled.render(
        &mut s,
        "hub_throttled_total",
        "class",
        "Requests slowed down (429), by class.",
    );
    let _ = writeln!(
        s,
        "# HELP hub_temp_blocks_total Temporary blocks given.\n# TYPE hub_temp_blocks_total counter\nhub_temp_blocks_total {blocks}"
    );
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    pub(crate) fn card() -> Value {
        json!({"listed": true, "name": "Couch chaos", "host": "Sam", "tag": "4f2a",
               "game": {"title": "It Takes Two", "id": "PPSA01234"},
               "proto": 2, "ver": "13.0.0", "caps": ["web", "ps5app", "preview"],
               "slots": [1, 4], "pw": true, "lang": "en", "region": "eu-west",
               "pk": "A".repeat(44)})
    }

    #[test]
    fn a_host_network_word_is_one_letter_or_dropped_never_a_reason_to_refuse() {
        for n in NETS {
            let mut c = card();
            c["net"] = json!(n);
            assert_eq!(parse_card(&c, &[]).unwrap().net, Some(n));
        }
        // An older engine sends none.
        assert_eq!(parse_card(&card(), &[]).unwrap().net, None);
        // Anything else is dropped; the card stays.
        for bad in [
            json!(""),
            json!("O"),
            json!("open"),
            json!("x"),
            json!("o "),
            json!("<b>"),
            json!(1),
            json!(true),
            json!(null),
            json!(["o"]),
            json!({"t": "o"}),
        ] {
            let mut c = card();
            c["net"] = bad.clone();
            let k = parse_card(&c, &[]).unwrap_or_else(|e| panic!("{bad}: refused ({e})"));
            assert_eq!(k.net, None, "{bad}");
            assert_eq!(k.name, "Couch chaos");
        }
        // The list's filter takes the same three letters and nothing else.
        assert_eq!(parse_list_query("net=o").net, Some("o"));
        assert_eq!(parse_list_query("net=s&free=1").net, Some("s"));
        assert_eq!(parse_list_query("net=open").net, None);
        assert_eq!(parse_list_query("net=").net, None);
        assert_eq!(parse_list_query("free=1").net, None);
        // A filtered list is cached apart from the plain one.
        assert_ne!(
            list_key(&parse_list_query("net=o"), None),
            list_key(&parse_list_query(""), None)
        );
    }

    #[test]
    fn a_cover_blur_code_is_kept_or_dropped_never_a_reason_to_refuse() {
        let code = "AX6Af4h3d3d3d3d3d3d3d3d3d3d3d3d3";
        let mut c = card();
        c["art"] = json!(code);
        let k = parse_card(&c, &[]).unwrap();
        let art = k.art.expect("kept");
        assert_eq!(art.code, code);
        assert_eq!(art.id, art_id(code));
        assert_eq!(art.id.len(), ART_ID_LEN);
        assert!(is_b64url(&art.id, ART_ID_LEN));
        // The same code gives the same id, another code another.
        assert_eq!(art_id(code), art_id(code));
        assert_ne!(art_id(code), art_id("AX6Af4h3d3d3d3d3d3d3d3d3d3d3d3d4"));
        // An older engine sends none.
        assert_eq!(parse_card(&card(), &[]).unwrap().art, None);
        // Anything that is not 1-48 base64url characters is dropped; the card stays.
        for bad in [
            json!(""),
            json!("A".repeat(49)),
            json!("has space"),
            json!("plus+slash/"),
            json!("pad=="),
            json!("<img src=x>"),
            json!("é"),
            json!(7),
            json!(null),
            json!(["AAAA"]),
            json!({"code": "AAAA"}),
        ] {
            let mut c = card();
            c["art"] = bad.clone();
            let k = parse_card(&c, &[]).unwrap_or_else(|e| panic!("{bad}: refused ({e})"));
            assert_eq!(k.art, None, "{bad}");
            assert_eq!(k.name, "Couch chaos");
        }
        assert!(valid_art(&"A".repeat(48)));
        assert!(valid_art("a-_9"));
        // No game, no cover.
        let mut c = card();
        c["art"] = json!(code);
        c.as_object_mut().unwrap().remove("game");
        assert_eq!(parse_card(&c, &[]).unwrap().art, None);
    }

    #[test]
    fn art_queries_take_only_ids_and_only_so_many() {
        assert_eq!(
            parse_art_query("i=AAAAAAAAAA,BBBBBBBBB-"),
            ["AAAAAAAAAA", "BBBBBBBBB-"]
        );
        // Encoded commas, repeated keys and ids, other keys.
        assert_eq!(
            parse_art_query("x=1&i=AAAAAAAAAA%2CBBBBBBBBBB&i=AAAAAAAAAA,CCCCCCCCCC"),
            ["AAAAAAAAAA", "BBBBBBBBBB", "CCCCCCCCCC"]
        );
        // Wrong length or characters: left out.
        assert!(parse_art_query("i=short,AAAAAAAAAAA,AAAA%2FAAAAA,AAAA+AAAAA,,").is_empty());
        assert!(parse_art_query("").is_empty());
        assert!(parse_art_query("r=AAAAAAAAAA").is_empty());
        let many: Vec<String> = (0..200).map(|i| format!("A{i:0>9}")).collect();
        let q = format!("i={}", many[..70].join(","));
        let got = parse_art_query(&q);
        assert_eq!(got.len(), ART_MAX_IDS);
        assert_eq!(got[63], many[63]);
        // An overlong query is ignored whole.
        assert!(parse_art_query(&format!("i={}", many.join(","))).is_empty());
    }

    /// The art index follows cards in, across a change of cover and out, and keeps nothing for a
    /// cover no card shows any more.
    /// A code's fingerprint: the same on every engine and app (the vector is Python's
    /// `base64.urlsafe_b64encode(sha256(b"ps5upload-room-code/1:K7M2QX").digest()[:16])`), the
    /// code's case does not matter, and a card takes one or drops what is not one.
    /// A console code's fingerprint (13.1.13): its own domain, fixed (Python's
    /// `base64.urlsafe_b64encode(sha256(b"ps5upload-console-code/1:7KM29P").digest()[:16])`),
    /// case, dashes and spaces left out.
    #[test]
    fn a_console_code_fingerprint_is_fixed() {
        assert_eq!(console_code_key("7KM29P"), "ao25WCUFi40DNwhIhiTpDg");
        assert_eq!(console_code_key("7km-29p"), console_code_key("7KM29P"));
        assert_eq!(console_code_key(" 7KM 29P "), console_code_key("7KM29P"));
        assert_ne!(console_code_key("7KM29P"), code_key("7KM29P"));
        assert!(valid_cc(&console_code_key("7KM29P")));
        assert!(!valid_cc("7KM29P"));
        assert!(valid_console_pk(&"B".repeat(CONSOLE_PK_LEN)));
        assert!(!valid_console_pk(&"B".repeat(CONSOLE_PK_LEN - 1)));
        assert!(!valid_console_pk(&format!(
            "{}+",
            "B".repeat(CONSOLE_PK_LEN - 1)
        )));
        assert_eq!(
            parse_console_query(&format!("x=1&k={}", console_code_key("7KM29P"))),
            Some(console_code_key("7KM29P").as_str())
        );
        assert_eq!(parse_console_query("k=short"), None);
    }

    #[test]
    fn a_code_fingerprint_is_fixed_and_a_card_drops_a_bad_one() {
        assert_eq!(code_key("K7M2QX"), "MIR1CYPYcDD89kfjB2Bl9w");
        assert_eq!(code_key("k7m2qx"), code_key("K7M2QX"));
        assert_eq!(code_key("K7M2QX").len(), CK_LEN);
        assert_ne!(code_key("K7M2QY"), code_key("K7M2QX"));
        let ck = code_key("K7M2QX");
        let mut c = card();
        c["ck"] = json!(ck);
        assert_eq!(
            parse_card(&c, &[]).unwrap().ck.as_deref(),
            Some(ck.as_str())
        );
        // Anything else is dropped, never a reason to refuse (any visibility).
        for bad in [
            json!("K7M2QX"),
            json!("A".repeat(21)),
            json!("A".repeat(23)),
            json!("AAAAAAAAAAAAAAAAAAAA+/"),
            json!(1),
            json!(null),
            json!(["x"]),
        ] {
            for listed in [true, false] {
                let mut c = card();
                c["listed"] = json!(listed);
                c["ck"] = bad.clone();
                let k = parse_card(&c, &[]).unwrap();
                assert_eq!(k.ck, None, "{bad}");
            }
            let s = json!({"sum": "only", "slots": [1, 2], "proto": 2, "ver": "13.1.10",
                           "ck": bad});
            assert_eq!(parse_card(&s, &[]).unwrap().ck, None);
        }
        assert_eq!(parse_find_query(&format!("x=1&k={ck}")), Some(ck.as_str()));
        assert_eq!(parse_find_query("k=short"), None);
        assert_eq!(parse_find_query(""), None);
        assert_eq!(parse_find_query(&"k=A".repeat(100)), None);
    }

    /// A Private room's summary with a code fingerprint also keeps what a knock needs (its key,
    /// password flag and viewers), and still nothing that names the room or its host; without
    /// one it keeps none of them.
    #[test]
    fn a_private_summary_with_a_code_keeps_what_a_knock_needs() {
        let ck = code_key("ABCDEF");
        let v = json!({"sum": "only", "game": {"title": "Astro Bot", "id": "PPSA05678"},
                       "slots": [2, 4], "proto": 2, "ver": "13.1.10", "ck": ck,
                       "name": "Secret den", "host": "Riley", "tag": "C0DE",
                       "pk": "P".repeat(87), "pw": true, "lang": "de", "region": "eu-east",
                       "net": "o", "art": "A".repeat(32), "caps": ["web"], "viewers": [1, 2]});
        let k = parse_card(&v, &[]).unwrap();
        assert_eq!(k.sum, Summary::Only);
        assert_eq!(k.ck.as_deref(), Some(ck.as_str()));
        assert_eq!(k.pk, Some("P".repeat(87)));
        assert_eq!((k.pw, k.viewers), (true, (1, 2)));
        assert_eq!(
            (k.name.as_str(), k.host.as_str(), k.tag.as_str()),
            ("", "", "")
        );
        assert_eq!((k.art, k.net, k.lang, k.caps.len()), (None, None, None, 0));
        assert_eq!(k.region, RegionPref::Hidden);
        // A bad key or viewers count is dropped, the card still taken.
        let mut b = v.clone();
        b["pk"] = json!("short");
        b["viewers"] = json!([3, 2]);
        b["pw"] = json!("yes");
        let k = parse_card(&b, &[]).unwrap();
        assert_eq!((k.pk, k.viewers, k.pw), (None, (0, 0), false));
    }

    #[test]
    fn a_bucket_says_how_long_to_wait_without_taking() {
        let r = crate::throttle::Rule::per_min(2.0, 1.0);
        let t = Instant::now();
        let mut b = Bucket::full(r, t);
        assert_eq!(b.wait(r, t), None);
        assert_eq!(b.wait(r, t), None, "waiting takes nothing");
        b.take(r, t).unwrap();
        b.take(r, t).unwrap();
        let w = b.wait(r, t).unwrap();
        assert!(w.as_secs() >= 59 && w.as_secs() <= 60, "{w:?}");
        assert_eq!(b.wait(r, t + std::time::Duration::from_secs(60)), None);
    }

    #[test]
    fn the_art_index_follows_cards_and_empties() {
        let mut l = RoomsState::new(&RoomsConfig::default(), 100);
        let art = |c: &str| Art {
            code: c.into(),
            id: art_id(c),
        };
        let (a, b) = (art("AAAA"), art("BBBB"));
        l.link_art("r1", None, Some(&a));
        l.link_art("r2", None, Some(&a));
        l.link_art("r3", None, Some(&b));
        assert_eq!(l.art_rooms[&a.id], ["r1", "r2"]);
        // Same cover again: nothing moves.
        l.link_art("r1", Some(&a), Some(&a));
        assert_eq!(l.art_rooms[&a.id], ["r1", "r2"]);
        // r1 changes game, r2 drops its cover, r3 closes.
        l.link_art("r1", Some(&a), Some(&b));
        l.link_art("r2", Some(&a), None);
        l.link_art("r3", Some(&b), None);
        assert!(!l.art_rooms.contains_key(&a.id));
        assert_eq!(l.art_rooms[&b.id], ["r1"]);
        l.link_art("r1", Some(&b), None);
        assert!(l.art_rooms.is_empty());
    }

    #[test]
    fn a_full_list_cache_drops_its_oldest() {
        let t0 = Instant::now();
        let mut cache: HashMap<String, Cached> = (0..10u64)
            .map(|i| {
                (
                    format!("k{i}"),
                    Cached {
                        at: t0 + Duration::from_millis(i),
                        body: Arc::from(""),
                    },
                )
            })
            .collect();
        evict_oldest(&mut cache, 3);
        let mut left: Vec<&String> = cache.keys().collect();
        left.sort();
        assert_eq!(left, ["k3", "k4", "k5", "k6", "k7", "k8", "k9"]);
        evict_oldest(&mut cache, 100);
        assert!(cache.is_empty());
        evict_oldest(&mut cache, 1);
    }

    #[test]
    fn a_card_says_its_viewers_or_has_none() {
        // An engine before 13.0.8 sends none: no viewers.
        assert_eq!(parse_card(&card(), &[]).unwrap().viewers, (0, 0));
        for (sent, kept) in [
            (json!(null), (0, 0)),
            (json!([0, 0]), (0, 0)),
            (json!([0, 2]), (0, 2)),
            (json!([4, 4]), (4, 4)),
            (json!([3, 8]), (3, 8)),
        ] {
            let mut c = card();
            c["viewers"] = sent.clone();
            assert_eq!(parse_card(&c, &[]).unwrap().viewers, kept, "{sent}");
        }
        // The players' places are their own: a full room may still take viewers.
        let mut c = card();
        c["slots"] = json!([4, 4]);
        c["viewers"] = json!([1, 2]);
        let k = parse_card(&c, &[]).unwrap();
        assert_eq!((k.slots, k.viewers), ((4, 4), (1, 2)));
    }

    #[test]
    fn a_private_summary_keeps_only_its_game_players_and_time_open() {
        let v = json!({"sum": "only", "game": {"title": "Astro Bot", "id": "PPSA05678"},
                       "slots": [2, 4], "proto": 2, "ver": "13.0.19", "up_s": 90,
                       "name": "Secret den", "host": "Riley", "tag": "C0DE",
                       "pk": "P".repeat(44), "pw": true, "lang": "de", "region": "eu-east",
                       "net": "o", "art": "A".repeat(32), "caps": ["web"], "viewers": [1, 2]});
        let k = parse_card(&v, &[]).unwrap();
        assert_eq!(k.sum, Summary::Only);
        assert!(!k.listed);
        assert_eq!(
            (k.name.as_str(), k.host.as_str(), k.tag.as_str()),
            ("", "", "")
        );
        assert_eq!((k.pk, k.art, k.net, k.lang), (None, None, None, None));
        assert_eq!((k.pw, k.viewers, k.caps.len()), (false, (0, 0), 0));
        assert_eq!(k.region, RegionPref::Hidden);
        assert_eq!(k.game, Some(("Astro Bot".into(), "PPSA05678".into())));
        assert_eq!((k.slots, k.up_s), ((2, 4), Some(90)));
        // Without a game it is still a summary ("Private room").
        let k = parse_card(
            &json!({"sum": "only", "slots": [1, 2], "proto": 2, "ver": "13.0.19"}),
            &[],
        )
        .unwrap();
        assert_eq!((k.game, k.up_s), (None, None));
        // A Friends card asks for one with `true`; a card without `sum` is as before.
        let mut f = card();
        f["listed"] = json!(false);
        f["sum"] = json!(true);
        assert_eq!(parse_card(&f, &[]).unwrap().sum, Summary::Also);
        assert_eq!(parse_card(&card(), &[]).unwrap().sum, Summary::No);
        for bad in [json!("yes"), json!(1), json!({})] {
            let mut f = card();
            f["sum"] = bad;
            assert_eq!(parse_card(&f, &[]), Err("bad"));
        }
        let mut f = card();
        f["up_s"] = json!(UP_MAX_S + 1);
        assert_eq!(parse_card(&f, &[]), Err("bad"));
    }

    #[test]
    fn a_listing_id_is_kept_while_the_summary_is_and_never_a_room_id() {
        let mut f = parse_card(&card(), &[]).unwrap();
        f.listed = false;
        f.sum = Summary::Also;
        let lid = next_lid(None, None, &f).unwrap();
        assert_eq!(lid.len(), LID_LEN);
        assert_ne!(lid.len(), ROOM_LEN);
        let mut g = f.clone();
        g.slots = (2, 4);
        assert_eq!(next_lid(Some(&lid), Some(&f), &g), Some(lid.clone()));
        let mut p = f.clone();
        p.listed = true;
        assert_eq!(next_lid(Some(&lid), Some(&f), &p), None);
        let mut o = f.clone();
        o.sum = Summary::Only;
        assert_ne!(next_lid(Some(&lid), Some(&f), &o), Some(lid));
    }

    #[test]
    fn a_good_card_parses_and_is_normalised() {
        let c = parse_card(&card(), &[]).unwrap();
        assert_eq!(c.tag, "4F2A");
        assert_eq!(c.slots, (1, 4));
        assert_eq!(c.region, RegionPref::Auto(Some(Region::EuWest)));
        let mut v = card();
        v["region"] = json!("hidden");
        v["name"] = json!("  Couch   chaos ");
        let c = parse_card(&v, &[]).unwrap();
        assert_eq!(c.region, RegionPref::Hidden);
        assert_eq!(c.name, "Couch chaos");
    }

    #[test]
    fn every_bad_field_is_refused_with_its_reason() {
        let cases: Vec<(&str, Value, &str)> = vec![
            ("name", json!("ab"), "name"),
            ("name", json!("visit www x"), "name"),
            ("host", json!("Admin"), "name"),
            ("host", json!(""), "name"),
            ("tag", json!("XYZW"), "bad"),
            ("tag", json!("4F2"), "bad"),
            ("game", json!({"title": "x", "id": "ppsa01234"}), "game"),
            (
                "game",
                json!({"title": "<b>x</b>", "id": "PPSA01234"}),
                "game",
            ),
            (
                "game",
                json!({"title": "x".repeat(65), "id": "PPSA01234"}),
                "game",
            ),
            ("game", json!("PPSA01234"), "game"),
            ("proto", json!(0), "bad"),
            ("proto", json!("2"), "bad"),
            ("ver", json!("13.0"), "bad"),
            ("ver", json!("13.0.0-evil"), "bad"),
            ("caps", json!(["UPPER"]), "bad"),
            ("caps", json!(vec!["x"; 17]), "bad"),
            ("slots", json!([5, 4]), "bad"),
            ("slots", json!([1, 9]), "bad"),
            ("slots", json!([1]), "bad"),
            ("viewers", json!([3, 2]), "bad"),
            ("viewers", json!([0, 17]), "bad"),
            ("viewers", json!([1]), "bad"),
            ("viewers", json!([0, 2, 1]), "bad"),
            ("viewers", json!([-1, 2]), "bad"),
            ("viewers", json!([0.5, 2]), "bad"),
            ("viewers", json!(["0", "2"]), "bad"),
            ("viewers", json!(2), "bad"),
            ("viewers", json!("0/2"), "bad"),
            ("viewers", json!({"in": 0, "max": 2}), "bad"),
            ("pw", json!("yes"), "bad"),
            ("lang", json!("xx"), "bad"),
            ("region", json!("mars"), "bad"),
            ("pk", json!("short"), "bad"),
            ("listed", json!(1), "bad"),
        ];
        for (k, v, why) in cases {
            let mut c = card();
            c[k] = v.clone();
            assert_eq!(parse_card(&c, &[]).map(|_| ()), Err(why), "{k}={v}");
        }
        assert_eq!(parse_card(&json!([1]), &[]).map(|_| ()), Err("bad"));
    }

    #[test]
    fn pow_checks_bits() {
        let n = "nonce";
        let a = solve_pow(n, 12);
        assert!(pow_ok(n, &a, 12));
        // A random answer rarely has 8 zero bits.
        let mut fails = 0;
        for i in 0..50 {
            if !pow_ok(&format!("n{i}"), "0", 8) {
                fails += 1;
            }
        }
        assert!(fails > 40);
        assert_eq!(leading_zero_bits(&[0, 0, 0x0f]), 20);
    }

    #[test]
    fn cids_are_per_room_and_short() {
        let k = [7u8; 32];
        let ip = IpKey::V4(0xc000_0201);
        let a = cid(&k, "room-a", ip);
        assert_eq!(a.len(), 8);
        assert_eq!(a, cid(&k, "room-a", ip));
        assert_ne!(a, cid(&k, "room-b", ip));
        assert_ne!(a, cid(&[8u8; 32], "room-a", ip));
        assert!(!a.contains("192"));
    }

    #[test]
    fn addresses_are_found_in_text() {
        assert!(has_address(r#"{"x":"192.0.2.1"}"#));
        assert!(has_address(r#"{"x":"at 10.0.0.7:9000"}"#));
        assert!(has_address(r#"{"x":"2001:db8::1"}"#));
        assert!(has_address(r#"{"x":"fe80::1%eth0"}"#));
        assert!(!has_address(r#"{"game":"Saga :: Part Two"}"#));
        assert!(!has_address(r#"{"game":"Fate::Extella"}"#));
        assert!(!has_address(
            r#"{"ver":"13.0.0","res":"1080p","t":"12:30"}"#
        ));
        assert!(!has_address(r#"{"rtt_ms":34,"name":"Sam"}"#));
    }

    #[test]
    fn the_client_gate_parses_from_control_lines() {
        use crate::client::{Gate, Version};
        let (c, bad) =
            parse_control("client_gate enforce; min_engine 13.0.17; min_play off; client_gate x");
        assert_eq!(bad, 1, "client_gate x");
        assert_eq!(c.client_gate, Some(Gate::Enforce));
        assert_eq!(c.min_engine, Some(Some(Version(13, 0, 17))));
        assert_eq!(c.min_play, Some(None));
        let mut cfg = RoomsConfig {
            client_gate: Gate::Report,
            client_min_play: Some(Version(1, 0, 0)),
            ..RoomsConfig::default()
        };
        let base = ControlInput::default();
        let m = Control::merge(&cfg, &base, None);
        assert_eq!(m.client.gate, Gate::Report);
        assert_eq!(m.client.min_play, Some(Version(1, 0, 0)));
        let m = Control::merge(&cfg, &base, Some(&c));
        assert_eq!(m.client.gate, Gate::Enforce);
        assert_eq!(m.client.min_engine, Some(Version(13, 0, 17)));
        assert_eq!(m.client.min_play, None, "off clears the config's");
        cfg.client_gate = Gate::Off;
        assert_eq!(Control::merge(&cfg, &base, None).client.gate, Gate::Off);
        assert_eq!(parse_control("min_engine 13.0").1, 1);
        // Telling old apps to update: on from the config, off and on again by a control line.
        assert!(Control::merge(&cfg, &base, None).client.tell_old);
        let (off, bad) = parse_control("tell_old off; tell_old maybe");
        assert_eq!(bad, 1, "tell_old maybe");
        assert!(!Control::merge(&cfg, &base, Some(&off)).client.tell_old);
        cfg.client_tell_old = false;
        let (on, _) = parse_control("tell_old on");
        assert!(Control::merge(&cfg, &base, Some(&on)).client.tell_old);
    }

    #[test]
    fn control_lines_parse_and_merge() {
        let (c, bad) = parse_control(
            "# comment\nrooms off\npreview on; knocks off\nmin_proto 3\ntag 4f2a\n\
             ip 203.0.113.0/24\nword meanie\ncutback on\nnonsense\ntag XYZ\n",
        );
        assert_eq!(bad, 2);
        assert_eq!(c.rooms, Some(false));
        assert_eq!(c.knocks, Some(false));
        assert_eq!(c.tags, vec!["4F2A".to_string()]);
        let cfg = RoomsConfig::default();
        let (base, _) = parse_control("tag 1111");
        let m = Control::merge(&cfg, &base, Some(&c));
        assert!(!m.rooms && m.preview && !m.knocks);
        assert_eq!(m.min_proto, 3);
        assert_eq!(m.latest_proto, 3, "latest never below min");
        assert!(m.tags.contains("1111") && m.tags.contains("4F2A"));
        assert!(m.ip_blocked(IpKey::of("203.0.113.9".parse().unwrap())));
        assert!(!m.ip_blocked(IpKey::of("198.51.100.1".parse().unwrap())));
        assert_eq!(m.cutback, CutbackMode::On);
        let (v6, _) = parse_control("ip 2001:db8::/32");
        let m = Control::merge(&cfg, &v6, None);
        assert!(m.ip_blocked(IpKey::of("2001:db8:5:6::1".parse().unwrap())));
    }

    #[test]
    fn list_queries_normalise() {
        let q = parse_list_query("sort=latency&game=It%20Takes&free=1&nopw=true&proto=2&lang=en&near=1&me=na-west&page=12&junk=9");
        assert_eq!(q.sort, "latency");
        assert_eq!(q.game.as_deref(), Some("it takes"));
        assert!(q.free && q.nopw && q.near);
        assert_eq!(q.proto, Some(2));
        assert_eq!(q.lang, Some("en"));
        assert_eq!(q.me, Some(Region::NaWest));
        assert_eq!(q.page, 12);
        let q = parse_list_query("game=PPSA01234&sort=evil");
        assert_eq!(q.game.as_deref(), Some("PPSA01234"));
        assert_eq!(q.sort, "best");
        // Unknown keys do not change the cache key.
        assert_eq!(
            list_key(&parse_list_query("a=1"), None),
            list_key(&parse_list_query("b=2&c=3"), None)
        );
        assert_eq!(pct_decode("a%2"), "a%2");
    }

    #[test]
    fn traffic_projection_uses_the_last_hour() {
        let t0 = Instant::now();
        let mut t = Traffic::new(t0);
        t.add(t0 + Duration::from_secs(10), 1_000);
        // One minute at least: 1,000 bytes a minute.
        assert_eq!(
            t.projected(t0 + Duration::from_secs(10)),
            1_000 * 60 * 24 * 30
        );
        // Two hours on: the first minute has left the window; 1,000 more bytes over the hour.
        t.add(t0 + Duration::from_secs(7200), 2_000);
        assert_eq!(t.projected(t0 + Duration::from_secs(7200)), 720_000);
    }
}
