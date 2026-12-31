//! Remote Play over a WebSocket.
//!
//! `GET /api/ps5/rp/ws` upgrades to a WebSocket that views the stream with a
//! paired console (see `ps5upload_core::rp_stream`,
//! AGPL-3.0):
//!
//! * client → engine, text JSON: first `{"host", "regist_key", "rp_key",
//!   "width"?, "height"?, "fps"?, "bitrate_kbps"?, "codec"? ("h264", "h265",
//!   or "h265_hdr": HEVC Main10 in HDR), "keep_alive_s"?,
//!   "attach_only"?, "low_latency"?, "mic"?, "dualsense"?}`, then `{"pad": {"buttons", "l2", "r2",
//!   "lx", "ly", "rx", "ry"}}` whenever the pad changes, `{"keyframe": true}`,
//!   `{"ping": t}` (answered at once with `{"pong": t, "engine_us": e}`, for the page to time
//!   the round trip and, with `e` the engine's clock when the ping came, to line its clock up
//!   with the engine's), or `{"stop": true}`. With friends playing through Play Together a stop
//!   is answered `{"stage": "confirm_friends", "friends": [names], "message"}` and nothing stops;
//!   `{"stop": true, "confirm_friends": true}` stops anyway (together_guard.rs). Friends playing
//!   also keep a session with no page attached, picture on or off, for up to 4 hours
//!   (`HOST_AWAY_MAX`) since the host's last page left.
//!   Microphone (experimental), only for a session started with `"mic": true`:
//!   `{"mic": true|false}` turns the console's mic
//!   on or off, and binary `[5][one Opus packet]` is one mic frame (48 kHz
//!   stereo, 10 ms, 40 bytes; see `rp_stream::mic`). Only the attached page's
//!   mic counts, and the mic goes off whenever the page changes.
//!   Native keyboard & mouse (vinput_api.rs): `{"kbm": {"on", "mouse", "keyboard"}}` (repeated as
//!   its heartbeat) and binary `[8][16-byte report]`, from the attached page only; answered with
//!   `{"kbm": {"on", "mouse", "keyboard", "err", "reason"}}`.
//!   The console's on-screen keyboard, only for a session started with `"keyboard": true`:
//!   `{"keyboard_text": "…"}`, `{"keyboard_accept": true}`, `{"keyboard_reject": true}`
//!   (see rp_keyboard.rs).
//!   The user's sign-in passcode, when the console asks for it before the stream starts (the
//!   page is told `{"stage": "passcode", "retry": bool, "wait_s": n}`): `{"passcode": "1234"}`
//!   (four digits) or `{"passcode_cancel": true}`. Only the attached page's answer counts; the
//!   passcode is passed to the console and never kept or logged.
//! * engine → client, binary `[u8 kind][payload]`: 0 = video codec header
//!   (Annex-B parameter sets), 1 = video access unit, 3 = audio header,
//!   4 = audio frame (Opus), 6 = DualSense haptics frame (10 ms of 3 kHz stereo s16le PCM),
//!   7 = video access unit with the time the engine had it whole: `[7][u64 BE engine µs][AU]`,
//!   sent instead of 1 only to a page that started with `"timing": true` (older pages, the
//!   watch page and rp-player never ask, and keep getting 1).
//!   Text JSON = status (`{"stage": …}`), rumble (`{"rumble": [strong, weak]}`), light bar
//!   (`{"light": [r, g, b]}`), the pad's player number when it changes (`{"pad_player": n}`,
//!   from 0) and, for a session started with `"dualsense": true`, adaptive
//!   triggers (`{"triggers": {"left": [mode, 10 bytes…], "right": […]}}`) and the console's
//!   effect strengths (`{"ds_intensity": [haptics, triggers]}`, 0 off 1 strong 2 medium 3 weak).
//!   For a session started with `"keyboard": true`, the console's keyboard
//!   (`{"keyboard": {"open": …, "text": …}}`, rp_keyboard.rs).
//!   A phone's touchpad & keyboard (pad_link.rs) reaches the page as text, for the page to merge
//!   into its own keyboard & mouse (it stays the only owner of the console's devices):
//!   `{"pad_kbm": {"id", "on", "mouse", "keyboard"}}` (the phone's heartbeat, every 500 ms while
//!   on), `{"pad_kbm": {"id", "r": "<32 hex chars: one 16-byte report>"}}`, and
//!   `{"pad_kbm": {"id", "left": true}}` when the phone leaves or loses the controller (let go
//!   of whatever it held).
//!
//! The session belongs to the engine, not to the socket. The console serves
//! one session at a time and holds its slot for 12-30 s after one ends, so a
//! page that leaves (another screen, a reload, a dropped socket) only
//! detaches: the session waits `keep_alive_s` (60 by default) for a page to
//! attach again, with the pad let go. So does a page that vanished without closing (it answers no
//! WebSocket ping, or a write to it stalls). A start for the console already
//! streaming attaches to it (headers replayed, a keyframe asked for), and the
//! page it was showing on is told `{"stage": "moved"}`. Only `stop`, the wait
//! running out, or the console ends it; the page then gets `{"stage":
//! "ended"}` and a Close frame. `GET /api/ps5/rp/session` says what is
//! running (with its `session` id). `GET /rp-player` is a test page.
//!
//! Picture on this device (#670, #649): `"picture": false` in the start message, `{"picture":
//! false}` later, or `POST /api/ps5/rp/picture` (rp_automation.rs) stop the page's picture and
//! sound and its controller, for the session (the page is told `{"picture": bool}`, on attach too
//! when it is off). Nothing else changes: watchers, players, the live feed (Go live, OBS) and
//! instant replay fan out before the page's queue, and a page left off keeps answering pings.
//! `{"picture": true}` brings it back without a restart: the headers again and a keyframe. While
//! it is off and Go live or Play Together is running, no page is needed for the session to go on
//! (`keep_alive_s` does not run out).
//!
//! Automation (rp_automation.rs, #615): a local script or agent can ask for the picture the page
//! shows (`GET /api/ps5/rp/frame`) and hold controller input as one more controller
//! (`POST /api/ps5/rp/input`), without taking the stream over. The engine decodes no video itself:
//! the attached page is sent `{"snapshot": {"id", "format", "max_width", "after_seq"?}}` and
//! answers with binary `[9][u32 BE meta length][meta JSON][image]` (see
//! `rp_automation::KIND_SNAPSHOT`). Watchers and phones are never asked.
//!
//! A session can also start with no page at all (rp_control.rs, `POST /api/ps5/rp/start`), and the
//! frame request then gets its picture from the live feed through ffmpeg.
//!
//! Latency: video goes through a queue a few frames deep (two for a page that
//! asked for `low_latency`); a page that falls behind loses frames (and the
//! picture waits for a keyframe) rather than watching a growing backlog. Audio
//! and status have their own queue, sent first.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::{Html, IntoResponse, Response};
use axum::Json;
use ps5upload_core::rp_stream::{
    run_stream, valid_passcode, Codec, ControllerState, KeyboardEvent, KeyboardInput, LiveStats,
    MicInput, Passcode, Progress, StreamConfig, StreamSink, CTRL_CLOSED_BEFORE_SESSION_ID,
    CTRL_NO_SESSION_ID, PASSCODE_CANCELLED, PASSCODE_CONSOLE_GAVE_UP, PASSCODE_TIMEOUT,
    PASSCODE_TOO_MANY, PASSCODE_WAIT,
};
use tokio::sync::mpsc;

/// Video frames queued for a page: ~170 ms at 60 fps. Only a page that is held up fills it (the
/// queue is empty while it keeps up, so it adds no delay then), and a full queue costs every
/// frame up to the next keyframe: a freeze of a second or more (seen: a Mac page held up 50-200 ms
/// about ten times an hour, 700-900 frames skipped). The page works through a short backlog
/// itself and shows the newest (remotePlayStream.ts BacklogGate), so riding out the hiccup is
/// far shorter than the skip.
const VIDEO_QUEUE: usize = 10;
/// For a page in low-latency mode: ~130 ms at 60 fps. It was 2 (33 ms): every hiccup longer than
/// that became a freeze to the next keyframe.
const VIDEO_QUEUE_LOW_LATENCY: usize = 8;
/// Audio frames (100/s), status, rumble and light bar.
const CTL_QUEUE: usize = 512;
const DEFAULT_KEEP_ALIVE: Duration = Duration::from_secs(60);
/// The longest a session is kept for friends playing through Play Together with no page of the
/// host's attached; after it the session ends as any page-less one does.
pub(crate) const HOST_AWAY_MAX: Duration = Duration::from_secs(4 * 60 * 60);
const MAX_KEEP_ALIVE: Duration = Duration::from_secs(600);
/// A start while the console's last session is finishing: asked to look again this soon.
const STOPPING_RETRY_S: u64 = 2;
/// What the PS5 says when it ends a session because the user it plays as went to another
/// controller: one at the console (#769), or a Play Together guest's pad picking that user.
const TAKEN_OVER: &str = "Server shutting down";
/// Pad states waiting for the stream thread.
const PAD_QUEUE: usize = 256;
/// Engine → page binary kind: one DualSense haptics frame (rp_stream `StreamSink::haptics`).
const KIND_HAPTICS: u8 = 6;
/// Page → engine binary kind: one microphone Opus packet.
const KIND_MIC: u8 = 5;
/// Engine → page binary kind: a video access unit after the engine's time it was whole, u64 BE
/// µs on `engine_us`'s clock (for a page that asked with `"timing": true`).
const KIND_VIDEO_TIMED: u8 = 7;
/// Mic frames waiting for the stream thread (10 ms each): a stalled thread
/// drops voice rather than playing it late.
const MIC_QUEUE: usize = 50;

#[path = "rp_automation.rs"]
pub(crate) mod automation;
#[path = "rp_control.rs"]
pub(crate) mod control;
#[path = "rp_live.rs"]
pub(crate) mod live_feed;

/// Session ids: each session the engine starts gets the next one, so a client naming an old
/// session is refused rather than steered into its replacement.
static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, serde::Deserialize)]
struct StartReq {
    #[serde(alias = "console", alias = "addr")]
    host: String,
    regist_key: String,
    rp_key: String,
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    fps: Option<u32>,
    #[serde(default)]
    bitrate_kbps: Option<u32>,
    #[serde(default)]
    codec: Option<String>,
    /// How long the session waits for a page after the last one left.
    #[serde(default)]
    keep_alive_s: Option<u64>,
    /// Join the running session only; never start one (a page reconnecting).
    #[serde(default)]
    attach_only: bool,
    /// Set the session up for the microphone (experimental). Only then are
    /// `{"mic": …}` and mic frames used; without it the session is as before.
    #[serde(default)]
    mic: bool,
    /// A DualSense is attached to the page's computer: the console is told the pad is one and
    /// sends adaptive triggers and haptics. Without it the session is as before.
    #[serde(default)]
    dualsense: bool,
    /// A shorter video queue for this page (see VIDEO_QUEUE_LOW_LATENCY).
    #[serde(default)]
    low_latency: bool,
    /// Instant replay: keep the last this-many seconds (15, 30 or 60; 0 / none = off).
    #[serde(default)]
    replay_s: Option<u64>,
    /// Video as kind 7 (each access unit with the engine's time), for the page's latency stages.
    #[serde(default)]
    timing: bool,
    /// Typing into the console's on-screen keyboard (rp_keyboard.rs). Without it the session
    /// is as before.
    #[serde(default)]
    keyboard: bool,
    /// The picture, sound and controller on this page: off for this session, or back on. Absent
    /// (a page that does not know, a reload): what the session has now.
    #[serde(default)]
    picture: Option<bool>,
    /// The PSN account id (base64) of the PS5 user this pairing is for, when the page knows it:
    /// compared with the user in front on the PS5 (rp_user_watch.rs, #1041). Absent (an older page,
    /// a restart): the engine's own list of paired users is asked.
    #[serde(default)]
    account_id: Option<String>,
}

impl StartReq {
    fn video_queue(&self) -> usize {
        if self.low_latency {
            VIDEO_QUEUE_LOW_LATENCY
        } else {
            VIDEO_QUEUE
        }
    }
}

#[derive(Debug, serde::Deserialize)]
struct ClientMsg {
    #[serde(default)]
    pad: Option<ControllerState>,
    #[serde(default)]
    stop: bool,
    /// With `stop`: stop even though friends are playing through Play Together. Without it the
    /// page is told `{"stage": "confirm_friends", "friends", "message"}` and nothing stops.
    #[serde(default, deserialize_with = "crate::together_guard::de_confirm")]
    confirm_friends: bool,
    #[serde(default)]
    keyframe: bool,
    #[serde(default)]
    mic: Option<bool>,
    /// Instant replay switched on (seconds) or off (0) during the session.
    #[serde(default)]
    replay_s: Option<u64>,
    /// The page's clock, echoed back as `{"pong": …}`.
    #[serde(default)]
    ping: Option<serde_json::Value>,
    /// Native keyboard & mouse on or off, and its heartbeat (vinput_api.rs).
    #[serde(default)]
    kbm: Option<crate::vinput_api::KbmMsg>,
    /// Typing into the console's keyboard (rp_keyboard.rs).
    #[serde(flatten)]
    keyboard: crate::rp_keyboard::PageKeyboard,
    /// The user's passcode, when the console asked for it.
    #[serde(default)]
    passcode: Option<Secret>,
    /// The user would rather not enter it: the start ends.
    #[serde(default)]
    passcode_cancel: bool,
    /// The picture on this device on or off (see the module's top).
    #[serde(default)]
    picture: Option<bool>,
    /// What the page's video or sound decoder did: the path it chose, a failure with its
    /// config. Kept with the session for a bug report (`note_decoder`).
    #[serde(default)]
    decoder: Option<serde_json::Value>,
    /// What feeds the page's controller: the controllers it reads (name, mapping, which reader)
    /// and the inputs in use, sent when it changes (rp_diag.rs `page_from`).
    #[serde(default)]
    pad_from: Option<serde_json::Value>,
}

/// A passcode as the page sent it: never printed, not even in a debug dump.
#[derive(serde::Deserialize)]
#[serde(transparent)]
struct Secret(String);

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

/// The answer to a ping: the page's own value back, untouched, and the engine's clock now.
fn pong(m: &ClientMsg) -> Option<Message> {
    m.ping
        .as_ref()
        .map(|t| text(serde_json::json!({ "pong": t, "engine_us": engine_us() })))
}

/// The engine's clock for latency stamps: µs since the first time it was read, monotonic.
pub(crate) fn engine_us() -> u64 {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_micros() as u64
}

/// `[7][t_us BE][au]`: a video access unit with the engine's time.
fn bin_timed(t_us: u64, au: &[u8]) -> Message {
    let mut v = Vec::with_capacity(9 + au.len());
    v.push(KIND_VIDEO_TIMED);
    v.extend_from_slice(&t_us.to_be_bytes());
    v.extend_from_slice(au);
    Message::Binary(Bytes::from(v))
}

/// A replay's video header, audio header and frames, ready to encode.
type ReplayParts = (Vec<u8>, Option<Vec<u8>>, Vec<crate::rp_replay::Frame>);

/// The page showing the stream: its two queues, and whether it takes timed video (kind 7).
struct Viewer {
    id: u64,
    video: mpsc::Sender<Message>,
    ctl: mpsc::Sender<Message>,
    timing: bool,
}

/// The one running session.
struct Live {
    host: String,
    /// This session's id (NEXT_SESSION), shown by `GET /api/ps5/rp/session`.
    session: u64,
    hevc: bool,
    /// HEVC Main10 in HDR (set as the session starts).
    hdr: AtomicBool,
    /// The bitrate the console was asked for (kbit/s; it cannot change mid-session): an internet
    /// guest's video track compares its bandwidth estimate with it (join_net).
    bitrate_kbps: std::sync::atomic::AtomicU32,
    keep_alive: Duration,
    /// Every pad state the page sent, in order: a quick tap is a press and a
    /// release, and keeping only the latest would lose the press.
    pad: Mutex<std::collections::VecDeque<ControllerState>>,
    /// Every controller's latest state: the page (source 0) and phones (pad_link.rs).
    sources: crate::pad_link::PadSources,
    /// The Play Together guest (their id, 0: none) who has the stream's controller: see
    /// [`guest_seat`]. Only their input lands on it, so a kicked guest's late input is dropped.
    guest_seat: AtomicU64,
    /// The guest (their id, 0: none) the host passed the stream's controller to while still
    /// watching here ([`pass_seat`], #1076). While that guest has it, the picture on here does
    /// not take it back: only the host's "Take back", a phone that plays, or a new session does.
    passed_to: AtomicU64,
    /// The host playing from another device of theirs through their private "Play as me" link
    /// (join.rs `Meta::owner`; their guest id, 0: none). Their input is one more source merged
    /// into the stream's controller beside the page's: the host's own controller here keeps
    /// working, nobody is locked out, and nothing of theirs goes near a helper pad.
    owner: AtomicU64,
    stop: AtomicBool,
    viewer: Mutex<Option<Viewer>>,
    /// Since when no page has been attached.
    alone_since: Mutex<Option<Instant>>,
    video_header: Mutex<Option<Vec<u8>>>,
    audio_header: Mutex<Option<Vec<u8>>>,
    /// The stream's last once-a-second stats (frames, loss, sound arrived), for rp_session.
    stats: Mutex<Option<serde_json::Value>>,
    playing: AtomicBool,
    /// The page cannot use a frame until the next keyframe.
    need_key: AtomicBool,
    want_key: AtomicBool,
    /// When a Play Together player's link last fell behind the stream ([`link_behind`]), and
    /// whether the console is being asked for a lighter picture for it now (for the log).
    link_behind_at: Mutex<Option<Instant>>,
    easing: AtomicBool,
    /// No picture, sound or controller for the attached page: it only keeps the session's
    /// controls (see the module's top).
    page_off: AtomicBool,
    /// When a keyframe was last asked for on behalf of a watcher or player.
    guest_key_asked: Mutex<Option<Instant>>,
    /// When a keyframe was last asked for the Play Room viewers who waited too long for one
    /// ([`VIEWER_KEY_GAP`]), and how many such asks this session made.
    viewer_key_asked: Mutex<Option<Instant>>,
    viewer_key_asks: AtomicU64,
    /// Pictures skipped because the page fell behind (`page_skips`): the one that found its
    /// queue full and each one after it until the next keyframe.
    dropped: AtomicU64,
    /// The page fell behind and its pictures are being skipped to the next keyframe (not a page
    /// that just attached and waits for its first one).
    behind: AtomicBool,
    next_viewer: AtomicU64,
    /// The session was set up for the mic; if not, the mic is ignored.
    mic_enabled: AtomicBool,
    /// The microphone: on/off and Opus frames for the stream, in order.
    mic: Mutex<std::collections::VecDeque<MicInput>>,
    mic_on: AtomicBool,
    /// Instant replay's frames, while it is on (rp_replay.rs).
    replay: Mutex<Option<crate::rp_replay::Replay>>,
    /// Watchers (pad_link.rs, watch party): each gets its own copy of the picture and sound.
    spectators: Mutex<Vec<Spectator>>,
    /// The console's on-screen keyboard (rp_keyboard.rs).
    keyboard: crate::rp_keyboard::KeyboardLink,
    /// While the console waits for the user's passcode: whether the last one was wrong.
    passcode_ask: Mutex<Option<bool>>,
    /// How the session ended, once it has: for a page that attached too late to be told.
    last_word: Mutex<Option<serde_json::Value>>,
    /// The page's answer, until the stream thread takes it.
    passcode_answer: Mutex<Option<Passcode>>,
    /// A local automation client's frame requests and held input (rp_automation.rs).
    auto: automation::AutoState,
    /// The live feed's readers (rp_live.rs, OBS).
    feed: Arc<live_feed::LiveFeed>,
    /// The regist key (hex) the session was started with: which paired PS5 user it signed in
    /// (consoles_api's `rp_users`). Never shown or logged; `user_name` names it.
    regist_hex: std::sync::OnceLock<String>,
    /// What the console sent for the controller's effects, and what of it the page never got.
    pad_fx: PadFeedback,
}

/// The controller effects the console sent this session (rumble, light bar, adaptive triggers,
/// its effect strength settings, haptics) and the ones that did not go to the page (its picture
/// off here, or its queue full), for a bug report (#1009, #1013). Beside the page's own counts it
/// says where effects stopped: the console sending none, the engine not passing them on, or the
/// console's own settings (`haptics_setting` / `triggers_setting` "off": the pad is asked to do
/// nothing with what comes).
#[derive(Default)]
struct PadFeedback {
    rumble: AtomicU64,
    light: AtomicU64,
    /// The last light-bar colour, 0xRRGGBB, with bit 24 set once one came.
    light_rgb: std::sync::atomic::AtomicU32,
    triggers: AtomicU64,
    /// Trigger effects with either trigger not free (`trigger_off`).
    triggers_engaged: AtomicU64,
    /// Pad infos with new effect strengths, and the last (haptics << 8 | triggers), bit 16 set
    /// once one came.
    intensity: AtomicU64,
    intensity_last: std::sync::atomic::AtomicU32,
    haptics: AtomicU64,
    /// Effects not sent to the page: its picture is off here, no page attached, or its queue
    /// was full.
    not_sent_picture_off: AtomicU64,
    not_sent_no_page: AtomicU64,
    not_sent_queue_full: AtomicU64,
}

/// A trigger effect mode that leaves the trigger free (0x05 off, 0x00 no effect).
fn trigger_off(mode: u8) -> bool {
    matches!(mode, 0x00 | 0x05)
}

/// The console's effect strength setting by name, as its pad info gives it.
fn effect_setting(v: u32) -> &'static str {
    match v {
        0 => "off",
        1 => "strong",
        2 => "medium",
        3 => "weak",
        _ => "unknown",
    }
}

impl PadFeedback {
    fn add(c: &AtomicU64) {
        c.fetch_add(1, Ordering::Relaxed);
    }

    /// An effect for the page, counted when it does not go: the picture is off here, no page is
    /// attached, or the page's queue was full.
    fn to_page(&self, live: &Live, m: Message) {
        if live.picture_off() {
            Self::add(&self.not_sent_picture_off);
        } else {
            match live.ctl() {
                None => Self::add(&self.not_sent_no_page),
                Some(tx) => {
                    if tx.try_send(m).is_err() {
                        Self::add(&self.not_sent_queue_full);
                    }
                }
            }
        }
    }

    fn json(&self) -> serde_json::Value {
        let get = |c: &AtomicU64| c.load(Ordering::Relaxed);
        let rgb = self.light_rgb.load(Ordering::Relaxed);
        let i = self.intensity_last.load(Ordering::Relaxed);
        let set = i & 0x1_0000 != 0;
        serde_json::json!({
            "rumble": get(&self.rumble),
            "light": get(&self.light),
            "light_last": (rgb & 0x100_0000 != 0)
                .then_some([(rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8]),
            "triggers": get(&self.triggers),
            "triggers_engaged": get(&self.triggers_engaged),
            "intensity": get(&self.intensity),
            "haptics_setting": set.then_some(effect_setting((i >> 8) & 0xff)),
            "triggers_setting": set.then_some(effect_setting(i & 0xff)),
            "haptics": get(&self.haptics),
            "not_sent_picture_off": get(&self.not_sent_picture_off),
            "not_sent_no_page": get(&self.not_sent_no_page),
            "not_sent_queue_full": get(&self.not_sent_queue_full),
        })
    }
}

/// A watcher's queue. `need_key`: it cannot use a frame until the next keyframe (it just
/// joined, or fell behind and was skipped ahead).
struct Spectator {
    id: u64,
    tx: mpsc::Sender<Message>,
    need_key: bool,
    /// A player's (join.rs, Play Together) own shallow video queue: the codec header and the
    /// pictures go there, sound and the rest on `tx`. None for a watcher (everything on `tx`).
    video: Option<mpsc::Sender<Message>>,
    /// The codec header could not be queued: it goes again ahead of the next keyframe.
    need_header: bool,
    /// Pictures skipped to the next keyframe because the queue was full (players' health).
    skipped: Option<Arc<AtomicU64>>,
    /// When a keyframe was last asked for on its behalf.
    key_asked: Option<Instant>,
    /// Skips in a row (each soon after the last), and when the last was.
    lag_skips: u32,
    last_skip: Option<Instant>,
    /// Its keyframe gap once it keeps falling behind ([`LAGGING_KEY_GAP`], an internet guest's
    /// [`INTERNET_LAGGING_KEY_GAP`]).
    lagging_gap: Duration,
    /// Takes timed video (kind 7 instead of 1): a player whose app asked for it (join.rs).
    timing: bool,
    /// A Play Room guest's role (join.rs), shared with its place in the room: while it only
    /// watches it never asks the console for a keyframe ([`Live::viewer_wait`]) and may be paused.
    watch: Option<Arc<WatchOnly>>,
    /// A viewer waits for a keyframe since then.
    wait_since: Option<Instant>,
    /// A Play Room guest's picture queue is skipped ahead at this many pictures waiting while
    /// they play, and at [`VIEWER_QUEUE`] while they only watch: the one channel holds the
    /// deeper of the two, so a move between a seat and watching changes the depth with the role.
    /// None: the channel's own size.
    depth: Option<usize>,
}

/// A Play Room guest's role as the stream needs it (join.rs flips it without a reconnect).
#[derive(Debug, Default)]
pub(crate) struct WatchOnly {
    /// A viewer: watches and hears, no seat. Never the reason for a keyframe on its own.
    pub on: AtomicBool,
    /// A viewer whose pictures and sound are held back (players come first, or the host said so).
    pub paused: AtomicBool,
}

impl WatchOnly {
    pub(crate) fn viewer(&self) -> bool {
        self.on.load(Ordering::Relaxed)
    }
    pub(crate) fn is_paused(&self) -> bool {
        self.viewer() && self.paused.load(Ordering::Relaxed)
    }
}

impl Spectator {
    fn watcher(id: u64, tx: mpsc::Sender<Message>) -> Self {
        Spectator {
            id,
            tx,
            need_key: true,
            video: None,
            need_header: false,
            skipped: None,
            key_asked: None,
            lag_skips: 0,
            last_skip: None,
            lagging_gap: LAGGING_KEY_GAP,
            timing: false,
            watch: None,
            wait_since: None,
            depth: None,
        }
    }

    /// The picture queue `q` holds as many as this guest's role lets wait.
    fn over_depth(&self, q: &mpsc::Sender<Message>) -> bool {
        self.depth.is_some_and(|d| {
            let d = if self.viewer() { VIEWER_QUEUE } else { d };
            q.max_capacity() - q.capacity() >= d
        })
    }

    fn viewer(&self) -> bool {
        self.watch.as_ref().is_some_and(|w| w.viewer())
    }

    fn paused(&self) -> bool {
        self.watch.as_ref().is_some_and(|w| w.is_paused())
    }

    /// A picture did not fit its queue.
    fn skipped_at(&mut self, now: Instant) {
        if self
            .last_skip
            .is_none_or(|t| now.saturating_duration_since(t) > LAG_FORGIVEN)
        {
            self.lag_skips = 0;
        }
        self.lag_skips = self.lag_skips.saturating_add(1);
        self.last_skip = Some(now);
    }
}

/// A player's picture and sound (join.rs): the shallow video queue, everything else.
pub(crate) struct PlayerFeed {
    pub video: mpsc::Receiver<Message>,
    pub other: mpsc::Receiver<Message>,
    pub hevc: bool,
    /// The stream's bitrate, kbit/s.
    pub kbps: u32,
}

/// Frames queued for a watcher before it is skipped to the next keyframe (about 2 s at 60 fps).
const SPECTATOR_QUEUE: usize = 120;
/// The least time between keyframes asked for on behalf of watchers and players (the console has
/// one stream: each keyframe costs everyone's picture some quality, so one guest who can't keep
/// up must not set the rate).
pub(crate) const GUEST_KEY_GAP: Duration = Duration::from_secs(2);
/// …and for one who keeps falling behind: this many skips, each within [`LAG_FORGIVEN`] of the
/// last, and it gets a keyframe this rarely.
pub(crate) const LAG_SKIPS: u32 = 3;
pub(crate) const LAGGING_KEY_GAP: Duration = Duration::from_secs(5);
/// …but an internet guest's: its link (one SCTP association, link_sim.rs) falls behind in bursts
/// after a loss, and each skip waits for a keyframe; held to one per 5 s it froze for seconds
/// (measured: 30 ms, 0.5% loss, 2.6 fps). The every-guest gap still holds.
pub(crate) const INTERNET_LAGGING_KEY_GAP: Duration = GUEST_KEY_GAP;
pub(crate) const LAG_FORGIVEN: Duration = Duration::from_secs(10);
/// Pictures queued for a Play Room viewer before it skips to the next keyframe. Deeper than a
/// player's (join.rs `PLAYER_QUEUE`, 6): a viewer's skip waits for a keyframe nobody asks for on
/// its behalf, so a short burst should fit (half a second at 60 fps); a viewer may be that far
/// behind, a player may not.
pub(crate) const VIEWER_QUEUE: usize = 30;
/// A viewer never asks the console for a keyframe (each one costs everyone's picture some
/// quality for a moment): it starts, or starts again after falling behind, at the next keyframe
/// that comes anyway (a player's or the host page's ask, instant replay's). Only when none came
/// for this long is one asked for, for every waiting viewer together. Three seconds: the asks of
/// players and the host's page are answered within a second, so one that is on its way is never
/// doubled, and a viewer looks at a waiting picture for about as long as a page takes to load.
pub(crate) const VIEWER_KEY_WAIT: Duration = Duration::from_secs(3);
/// …and all viewers together cause at most one keyframe in this long, however many wait, come,
/// go or fall behind.
pub(crate) const VIEWER_KEY_GAP: Duration = Duration::from_secs(10);

/// How often a page's or phone's socket hears a WebSocket ping. The browser answers it itself,
/// without the page's timers, which a hidden tab has hardly any of. (Tests ping faster, but not so
/// fast that a slowed machine's own pauses pass for a device that vanished: at 100 ms they did.)
pub(crate) const PEER_PING_EVERY: Duration =
    Duration::from_millis(if cfg!(test) { 400 } else { 1000 });
/// Pings in a row with nothing back at all: a device that vanished without closing (out of Wi-Fi
/// range, a laptop lid, a phone asleep). The kernel would take minutes to say so.
pub(crate) const PEER_QUIET_PINGS: u32 = 5;
/// A write this slow: nothing has drained the socket for that long, the same thing seen from the
/// other side. It would otherwise hold up everything else this socket's loop does.
const PEER_SEND_STALL: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
/// What a page may send at once: a snapshot's picture, its metadata and its kind.
const PAGE_MSG_MAX: usize = automation::MAX_SNAPSHOT_BYTES + 64 * 1024;

/// Sends `m` (on a LAN WebSocket, or an internet peer's data channel); false when the socket is
/// gone or stuck.
pub(crate) async fn send_limited<S: crate::join::GuestSocket>(socket: &mut S, m: Message) -> bool {
    matches!(
        tokio::time::timeout(PEER_SEND_STALL, crate::join::GuestSocket::send(socket, m)).await,
        Ok(Ok(()))
    )
}

/// One console however it is spelled (`10.0.0.2`, `10.0.0.2:9120`).
fn same_console(a: &str, b: &str) -> bool {
    crate::vinput_api::host_key(a) == crate::vinput_api::host_key(b)
}

/// The console serves one Remote Play session at a time; so do we.
static LIVE: Mutex<Option<Arc<Live>>> = Mutex::new(None);

/// Tests that put a session in [`LIVE`] (phones, Go live) take turns.
#[cfg(test)]
pub(crate) static LIVE_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The last sessions' starts, oldest first: what was asked, each handshake stage with its time,
/// what the page's decoder did (`decoder`: the path it chose, each failure with its config), and
/// how it ended. For a bug report (`/api/diag/features`): a refusal like 80108b26 is gone from the
/// page once it is closed, and a problem is often only clear next to the sessions before it. No
/// key, no address (the console is named by the report's own fields).
static SESSIONS: Mutex<std::collections::VecDeque<serde_json::Value>> =
    Mutex::new(std::collections::VecDeque::new());

/// How many sessions [`SESSIONS`] keeps.
const KEPT_SESSIONS: usize = 8;

/// Most handshake stages kept per session (a session has about eight).
const LAST_STAGES: usize = 16;

/// Most decoder events kept per session (a choice, a few failures, a fallback).
const DECODER_EVENTS: usize = 24;

fn note_last(f: impl FnOnce(&mut serde_json::Value)) {
    if let Ok(mut g) = SESSIONS.lock() {
        if let Some(v) = g.back_mut() {
            f(v);
        }
    }
}

/// The session's pairing is for a user who is not signed in on the PS5 (#1254): the page says so,
/// since the PS5 streams the signed-in user instead.
pub(crate) fn note_user_not_signed_in(uid: i64) {
    note_last(|v| {
        v["user_note"] = serde_json::json!({
            "kind": "not_signed_in",
            "uid": format!("0x{:08x}", uid as u32),
        })
    });
}

/// The newest session, as `last_session` has always been.
pub(super) fn last_session() -> Option<serde_json::Value> {
    SESSIONS.lock().ok().and_then(|g| g.back().cloned())
}

/// Every kept session, oldest first.
fn sessions() -> Vec<serde_json::Value> {
    SESSIONS
        .lock()
        .map(|g| g.iter().cloned().collect())
        .unwrap_or_default()
}

/// What the page said its decoder did (`{"decoder": {...}}` on the session's socket): kept with
/// the session and logged. Only plain facts are kept: names, codec strings, sizes, error text.
fn note_decoder(host: &str, page: u64, mut ev: serde_json::Value) {
    if !ev.is_object() {
        return;
    }
    ps5upload_core::secret_text::value_without_secrets(&mut ev);
    let text = ev.to_string();
    if text.len() > 2048 {
        return;
    }
    ev["unix_ms"] = unix_ms().into();
    let failed = ev
        .get("event")
        .and_then(|e| e.as_str())
        .is_some_and(|e| e.contains("error") || e.contains("fail"));
    // Logged only while the session's list has room: a page that kept sending (one failing on
    // every frame) would otherwise fill the log, and push the handshake out of the debug ring.
    let mut kept = false;
    note_last(|v| kept = keep_decoder_event(v, ev));
    if !kept {
        return;
    }
    if failed {
        crate::log_at!(Warn, "rp", "rp_stream: {host}: page {page} decoder: {text}");
    } else {
        crate::log_at!(Info, "rp", "rp_stream: {host}: page {page} decoder: {text}");
    }
}

/// Adds `ev` to a session's decoder list while it holds fewer than [`DECODER_EVENTS`]; true when added.
fn keep_decoder_event(session: &mut serde_json::Value, ev: serde_json::Value) -> bool {
    match session["decoder"].as_array_mut() {
        Some(a) if a.len() < DECODER_EVENTS => {
            a.push(ev);
            true
        }
        _ => false,
    }
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Remote Play for a bug report: the session running now (counts and switches) and the last
/// session's start and end. Never keys, the passcode, or the console's address.
pub(crate) fn diag_summary() -> serde_json::Value {
    let live = live().map(|l| {
        let spectators = l.spectators.lock().map(|g| g.len()).unwrap_or(0);
        let players = l
            .spectators
            .lock()
            .map(|g| g.iter().filter(|s| s.video.is_some()).count())
            .unwrap_or(0);
        // Play Room viewers among them (they have a player's queues), and those paused.
        let (viewers, viewers_paused) = l
            .spectators
            .lock()
            .map(|g| {
                (
                    g.iter().filter(|s| s.viewer()).count(),
                    g.iter().filter(|s| s.paused()).count(),
                )
            })
            .unwrap_or((0, 0));
        serde_json::json!({
            "session": l.session,
            "hevc": l.hevc,
            "playing": l.playing.load(Ordering::Relaxed),
            "page_attached": l.viewer.lock().map(|g| g.is_some()).unwrap_or(false),
            "picture": !l.picture_off(),
            "seat_passed": l.seat_passed(),
            "alone_s": l.alone_since.lock().ok().and_then(|g| g.map(|t| t.elapsed().as_secs())),
            "keep_alive_s": l.keep_alive.as_secs(),
            "watchers": spectators - players,
            "players": players - viewers,
            "viewers": viewers,
            "viewers_paused": viewers_paused,
            "viewer_key_asks": l.viewer_key_asks.load(Ordering::Relaxed),
            "ws_dropped": l.dropped.load(Ordering::Relaxed),
            "mic_enabled": l.mic_enabled.load(Ordering::Relaxed),
            "mic_on": l.mic_on.load(Ordering::Relaxed),
            "replay_on": l.replay.lock().map(|g| g.is_some()).unwrap_or(false),
            "live_feed_readers": l.feed.readers(),
            "passcode_waiting": l.passcode_ask.lock().map(|g| g.is_some()).unwrap_or(false),
            "pad_feedback": l.pad_fx.json(),
        })
    });
    serde_json::json!({
        "live": live,
        // What the console's controller was sent, and the last pairing tries (rp_diag.rs).
        "controller": crate::rp_diag::controller_json(self::live().map(|l| l.session), source_label),
        "pair_attempts": crate::rp_diag::pair_attempts(),
        "last_session": last_session(),
        // The last few, oldest first (the newest is `last_session`).
        "sessions": sessions(),
    })
}

/// The page's controller among the session's controllers (phones are 1 and up).
const PAGE_SOURCE: u64 = 0;

/// A controller source as `GET /api/ps5/rp/controller` names it.
fn source_label(source: u64) -> String {
    match source {
        PAGE_SOURCE => "page".to_string(),
        GUEST_SEAT_SOURCE => "guest".to_string(),
        OWNER_SOURCE => "owner".to_string(),
        automation::AUTOMATION_SOURCE => "automation".to_string(),
        n => format!("phone {n}"),
    }
}

/// `GET /api/ps5/rp/controller` — what Remote Play sends the console's controller: for the running
/// session (or the last one, `running: false`), each controller's last state (`page`: this
/// device's, which says what feeds it in `from`; `phone N`; `guest`; `automation`) with its
/// buttons by name, L2/R2 0-255 and sticks, the trigger peaks since the session started, and
/// `triggers_analog` (false: only 0 or 255 ever came). `sent` is every controller merged, as the
/// console gets it. No keys, nothing typed.
pub async fn controller() -> Json<serde_json::Value> {
    Json(crate::rp_diag::controller_json(
        live().map(|l| l.session),
        source_label,
    ))
}
/// A Play Together guest on the stream's own controller (join.rs `STREAM_SEAT`).
const GUEST_SEAT_SOURCE: u64 = u64::MAX - 1;
/// The host's own other device on their "Play as me" link (join.rs `Meta::owner`).
const OWNER_SOURCE: u64 = u64::MAX - 2;

fn live() -> Option<Arc<Live>> {
    LIVE.lock().ok().and_then(|g| g.clone())
}

/// How long the host has had no page attached to `console`'s session (a phone asleep, the desktop
/// closed). None: a page is attached, or no session runs for that console. Play Rooms answers an
/// ask with `host_away` from this.
pub(crate) fn host_away(console: &str) -> Option<Duration> {
    live()
        .filter(|l| same_console(&l.host, console) && !l.stop.load(Ordering::Relaxed))
        .and_then(|l| l.away_for())
}

/// A phone's controller changed (pad_link.rs); dropped when no session runs.
pub(crate) fn push_pad(source: u64, state: Option<ControllerState>) {
    if let Some(l) = live() {
        l.push_pad(source, state);
    }
}

/// The session on `host`, if it is the one running.
fn live_on(host: &str) -> Option<Arc<Live>> {
    live().filter(|l| l.host == host)
}

/// Nobody on the host's side uses the stream's controller: the picture is off on their device and
/// no phone is linked as a controller, and no guest has it yet.
pub(crate) fn stream_seat_free(host: &str) -> bool {
    live_on(host).is_some_and(|l| l.seat_free())
}

/// "It's me" (Play Rooms): the stream's controller is free for the host playing from another
/// device of theirs: free for a guest, or no host page attached at all (nobody drives it), with
/// no guest and no phone on it.
pub(crate) fn stream_seat_free_for_owner(host: &str) -> bool {
    live_on(host).is_some_and(|l| {
        l.seat_free()
            || (l.away_for().is_some()
                && !l.owner_in()
                && !l.seat_held()
                && l.sources.is_empty()
                && !crate::pad_link::phones_playing())
    })
}

/// "It's me" keeps the stream's controller: the host's picture is off, or no host page is attached
/// at all, and no linked phone plays.
pub(crate) fn stream_seat_kept_for_owner(host: &str) -> bool {
    live_on(host).is_some_and(|l| {
        let phones = crate::pad_link::phones_playing();
        l.seat_kept_given(phones) || (l.away_for().is_some() && !phones && !l.owner_in())
    })
}

/// The engine's round trip to the console of `host`'s running session (Takion), ms, at least 1:
/// Play Rooms' "host's PS5 link". None until measured, or with no session.
pub(crate) fn console_rtt_ms(host: &str) -> Option<u32> {
    let l = live().filter(|l| same_console(&l.host, host))?;
    let ms = l.stats.lock().ok()?.as_ref()?["console_rtt_ms"].as_f64()?;
    Some((ms.round() as u32).max(1))
}

/// The paired PS5 user `host`'s running session signed in, by name (None: no session, or a user
/// the engine has no name for).
pub(crate) fn session_user(host: &str) -> Option<String> {
    live().filter(|l| same_console(&l.host, host))?.user_name()
}

/// What the last session started on each console asked for: Play Rooms starts it again, with no
/// page attached, after a friend took the host's user ([`restart_for_friends`]). Never the keys
/// (the regist key names the paired user; the keys stay in consoles_api's store).
#[derive(Clone, Debug)]
struct LastStart {
    width: Option<u32>,
    height: Option<u32>,
    fps: Option<u32>,
    bitrate_kbps: Option<u32>,
    codec: Option<String>,
    regist_hex: String,
}

static LAST_START: Mutex<Option<std::collections::HashMap<String, LastStart>>> = Mutex::new(None);

/// The picture the person last started Remote Play with on `host` since this engine started:
/// width, height, frame rate and bitrate (None: the defaults).
#[allow(clippy::type_complexity)]
pub(crate) fn last_quality(host: &str) -> (Option<u32>, Option<u32>, Option<u32>, Option<u32>) {
    LAST_START
        .lock()
        .ok()
        .and_then(|g| {
            let l = g.as_ref()?.get(&crate::vinput_api::host_key(host))?.clone();
            Some((l.width, l.height, l.fps, l.bitrate_kbps))
        })
        .unwrap_or_default()
}

/// The consoles a restart was asked for (the tests' record: nothing is started in a test).
#[cfg(test)]
pub(crate) static TEST_RESTARTS: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Starts the host's stream on `console` again with no page attached, as the last session there
/// was (its size, rate, codec and paired user, the keys from the engine's store): a friend's pad
/// took the host's user and the PS5 ended the stream, and nobody's page started it again. The
/// session is held while friends play (`held_without_page`), and a host page that comes back
/// attaches to it. Err: `running` (a session runs), `no_start` (none started here before),
/// `no_keys` (that user's keys are gone).
pub(crate) fn restart_for_friends(console: &str) -> Result<u64, &'static str> {
    let host = crate::vinput_api::host_key(console);
    if cfg!(test) {
        #[cfg(test)]
        TEST_RESTARTS.lock().unwrap().push(host.clone());
        return Err("test");
    }
    let last = LAST_START
        .lock()
        .ok()
        .and_then(|g| g.as_ref()?.get(&host).cloned())
        .ok_or("no_start")?;
    let (r, k) =
        crate::consoles_api::rp_keys_by_regist(&host, &last.regist_hex).ok_or("no_keys")?;
    let creds =
        ps5upload_core::rp_session::SessionCreds::from_hex(&r, &k).map_err(|_| "no_keys")?;
    let req: StartReq = serde_json::from_value(serde_json::json!({
        "host": host,
        "regist_key": "",
        "rp_key": "",
        "width": last.width,
        "height": last.height,
        "fps": last.fps,
        "bitrate_kbps": last.bitrate_kbps,
        "codec": last.codec,
        // The paired user's account, for the PS5 user watch (#1041).
        "account_id": crate::consoles_api::account_by_regist(&host, &last.regist_hex),
    }))
    .map_err(|_| "bad_start")?;
    let mut g = LIVE.lock().map_err(|_| "lock")?;
    if g.is_some() {
        return Err("running");
    }
    let l = begin(&req, creds);
    if let Ok(mut a) = l.alone_since.lock() {
        *a = Some(Instant::now());
    }
    *g = Some(l.clone());
    Ok(l.session)
}

/// A guest on the stream's controller may keep it: the session runs for `host`, its picture is
/// still off here and no linked phone plays (else the host's side needs it back, #720).
pub(crate) fn stream_seat_kept(host: &str) -> bool {
    live_on(host).is_some_and(|l| l.seat_kept_given(crate::pad_link::phones_playing()))
}

/// A guest has the stream's controller, or no longer. The page stays off it meanwhile; the
/// picture back on takes it back from the guest ([`Live::set_picture`]), so two people never share
/// one player.
pub(crate) fn guest_seat(host: &str, guest: Option<u64>) {
    if let Some(l) = live_on(host) {
        l.set_guest_seat(guest);
    }
}

/// The host passes the stream's controller to guest `guest` and keeps watching (#1076): the page's
/// controller stops driving it (what it held is let go) and the picture staying on here does not
/// take it back. False with no session running for `host` or another guest on it already.
pub(crate) fn pass_seat(host: &str, guest: u64) -> bool {
    live_on(host).is_some_and(|l| l.pass_seat(guest))
}

/// The host's side may pass the stream's controller now: a session runs for `host` and no guest
/// has it.
pub(crate) fn seat_passable(host: &str) -> bool {
    live_on(host).is_some_and(|l| !l.seat_held())
}

/// Guest `guest`'s state on the stream's controller (None: let go). Dropped unless they are the
/// one who has it: a kicked guest's input still on its way never lands.
pub(crate) fn push_guest_pad(host: &str, guest: u64, state: Option<ControllerState>) {
    if let Some(l) = live_on(host) {
        l.push_guest_pad(guest, state);
    }
}

/// "Play as me": guest `guest` is the host on another device of theirs (None: nobody is). Their
/// input then lands on the stream's controller beside the page's ([`push_owner_pad`]); whoever
/// had it before has what they held let go.
pub(crate) fn owner_seat(host: &str, guest: Option<u64>) {
    if let Some(l) = live_on(host) {
        l.set_owner(guest);
    }
}

/// "Play as me": the host's own other device's state on the stream's controller (None: let go).
/// Dropped unless `guest` is the one [`owner_seat`] named: an ended link's late input never lands.
pub(crate) fn push_owner_pad(host: &str, guest: u64, state: Option<ControllerState>) {
    if let Some(l) = live_on(host) {
        l.push_owner_pad(guest, state);
    }
}

/// A clock for motion samples that come with none of their own: µs, wrapping.
pub(crate) fn motion_clock_us() -> u32 {
    static T0: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    T0.get_or_init(Instant::now).elapsed().as_micros() as u32
}

/// A phone's touchpad & keyboard input for the page (pad_link.rs): `{"pad_kbm": v}` on the
/// viewer's socket, for the page to merge into its own keyboard & mouse. Dropped when no page
/// shows the session.
pub(crate) fn push_pad_kbm(v: serde_json::Value) {
    if let Some(l) = live() {
        l.send_ctl(text(serde_json::json!({ "pad_kbm": v })));
    }
}

/// A watcher joins the session: its queue, with the codec headers already in it, and a
/// keyframe asked for. None when no session runs.
pub(crate) fn add_spectator(id: u64) -> Option<mpsc::Receiver<Message>> {
    let l = live()?;
    let (tx, rx) = mpsc::channel(SPECTATOR_QUEUE);
    l.add_spectator(Spectator::watcher(id, tx), None);
    Some(rx)
}

/// A player joins (join.rs, Play Together) the session on `host`: like a watcher, but pictures
/// go through a queue of `video_queue` frames (a watcher's holds about 2 s), so a player is
/// never far behind: a full queue skips to the next keyframe (counted in `skipped`) instead of
/// adding delay. None when no session runs for `host`. `internet`: over a WebRTC data channel
/// (keyframes come sooner after it keeps falling behind, [`INTERNET_LAGGING_KEY_GAP`]).
/// `video_queue` is a player's depth; while `watch` says viewer the same queue takes
/// [`VIEWER_QUEUE`] ([`Spectator::over_depth`]).
/// `timing`: its pictures come as kind 7 (with the engine's time), as a page that asked for it.
/// `watch`: the guest's role. A viewer (`watch.on`) goes through the very same queue, so one that
/// stalls only fills its own and is skipped ahead, but it causes no keyframe by joining or by
/// falling behind ([`VIEWER_KEY_WAIT`]) and gets nothing while paused.
pub(crate) fn add_player(
    id: u64,
    host: &str,
    video_queue: usize,
    skipped: Arc<AtomicU64>,
    internet: bool,
    timing: bool,
    watch: Arc<WatchOnly>,
) -> Option<PlayerFeed> {
    let l = live()
        .filter(|l| crate::vinput_api::host_key(&l.host) == crate::vinput_api::host_key(host))?;
    let (tx, other) = mpsc::channel(SPECTATOR_QUEUE);
    let depth = video_queue.max(2);
    let (vtx, video) = mpsc::channel(depth.max(VIEWER_QUEUE));
    let sp = Spectator {
        video: Some(vtx.clone()),
        depth: Some(depth),
        skipped: Some(skipped),
        lagging_gap: if internet {
            INTERNET_LAGGING_KEY_GAP
        } else {
            LAGGING_KEY_GAP
        },
        timing,
        watch: Some(watch),
        ..Spectator::watcher(id, tx)
    };
    l.add_spectator(sp, Some(&vtx));
    Some(PlayerFeed {
        video,
        other,
        hevc: l.hevc,
        kbps: l.bitrate_kbps.load(Ordering::Relaxed),
    })
}

/// The session running for `host`: its id (a new id is a new session), or None.
pub(crate) fn live_session(host: &str) -> Option<u64> {
    let key = crate::vinput_api::host_key(host);
    live()
        .filter(|l| crate::vinput_api::host_key(&l.host) == key && !l.stop.load(Ordering::Relaxed))
        .map(|l| l.session)
}

/// The session running for `host`: its codec ("h264", "h265" or "h265_hdr") and the bitrate it
/// was asked for (kbit/s), or None.
pub(crate) fn live_video(host: &str) -> Option<(&'static str, u32)> {
    let key = crate::vinput_api::host_key(host);
    live()
        .filter(|l| crate::vinput_api::host_key(&l.host) == key && !l.stop.load(Ordering::Relaxed))
        .map(|l| {
            let codec = match (l.hevc, l.hdr.load(Ordering::Relaxed)) {
                (true, true) => "h265_hdr",
                (true, false) => "h265",
                _ => "h264",
            };
            (codec, l.bitrate_kbps.load(Ordering::Relaxed))
        })
}

/// A Play Together player's picture is waiting for a keyframe (it skipped frames it could not
/// keep up with, or a decode failed; join.rs): ask the console for one, within the limits for
/// guests ([`GUEST_KEY_GAP`]).
pub(crate) fn request_keyframe(host: &str, spectator: u64) {
    let key = crate::vinput_api::host_key(host);
    if let Some(l) = live()
        .filter(|l| crate::vinput_api::host_key(&l.host) == key && !l.stop.load(Ordering::Relaxed))
    {
        l.guest_key_ask(spectator, Instant::now());
    }
}

/// After a player's link last fell behind, the console is asked for a lighter picture this long.
pub(crate) const LINK_EASE_FOR: Duration = Duration::from_secs(6);

/// A Play Together player's link falls behind the stream on `host` (join.rs: it skipped pictures
/// to a keyframe): the console is told of loss for [`LINK_EASE_FOR`] from now, so it lowers the
/// picture's bitrate by itself (no restart) instead of the player's picture jumping.
pub(crate) fn link_behind(host: &str) {
    let key = crate::vinput_api::host_key(host);
    if let Some(l) = live()
        .filter(|l| crate::vinput_api::host_key(&l.host) == key && !l.stop.load(Ordering::Relaxed))
    {
        if let Ok(mut g) = l.link_behind_at.lock() {
            *g = Some(Instant::now());
        }
    }
}

/// Whether the console is asked for a lighter picture at `now`, said in the log when it changes.
fn link_easing(l: &Live, now: Instant) -> bool {
    let on = l
        .link_behind_at
        .lock()
        .ok()
        .and_then(|g| *g)
        .is_some_and(|t| now.saturating_duration_since(t) < LINK_EASE_FOR);
    if l.easing.swap(on, Ordering::Relaxed) != on {
        crate::log_at!(
            Info,
            "rp",
            "rp_stream: {}: {}",
            l.host,
            if on {
                "a player's link falls behind: the PS5 is asked for a lighter picture"
            } else {
                "the players' links keep up again: the PS5 may raise the picture back"
            }
        );
    }
    on
}

/// A watcher's picture needs a keyframe.
pub(crate) fn request_spectator_keyframe(id: u64) {
    if let Some(l) = live().filter(|l| !l.stop.load(Ordering::Relaxed)) {
        l.guest_key_ask(id, Instant::now());
    }
}

/// A watcher left.
pub(crate) fn remove_spectator(id: u64) {
    if let Some(l) = live() {
        if let Ok(mut g) = l.spectators.lock() {
            g.retain(|s| s.id != id);
        }
    }
}

/// A page shows the Remote Play session of `host` (that page owns the console's keyboard and mouse
/// input, vinput_api.rs).
pub(crate) fn page_attached(host: &str) -> bool {
    let key = crate::vinput_api::host_key(host);
    live().is_some_and(|l| {
        crate::vinput_api::host_key(&l.host) == key
            && l.viewer.lock().map(|g| g.is_some()).unwrap_or(false)
    })
}

/// The console being played, if any.
pub(crate) fn live_host() -> Option<String> {
    live().map(|l| l.host.clone())
}

/// The console being played as the session was started for it, and whether that session is on
/// its way out: what a refusal says it found instead of what was asked for (join.rs `open`).
pub(crate) fn live_brief() -> Option<(String, bool)> {
    live().map(|l| (l.host.clone(), l.stop.load(Ordering::Relaxed)))
}

/// What a phone is told about the session: null when none runs.
pub(crate) fn live_state() -> serde_json::Value {
    live()
        .map(|l| l.snapshot())
        .unwrap_or(serde_json::Value::Null)
}

fn text(v: serde_json::Value) -> Message {
    Message::Text(v.to_string().into())
}

/// Whether a status message tells the page another page took the stream (`{"stage":"moved"}`).
/// Read as JSON, not by its text: the console's on-screen keyboard text goes out on the same queue
/// (`{"keyboard":{"text":..}}`), and a field reading `moved` used to end the page each time.
fn is_moved(m: &Message) -> bool {
    let Message::Text(t) = m else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(t.as_str())
        .is_ok_and(|v| v.get("stage").and_then(|s| s.as_str()) == Some("moved"))
}

/// `[kind][payload]`, the form every socket takes. One copy per frame: each sink clones the handle,
/// and the replay keeps `slice(1..)`.
fn tagged(kind: u8, payload: &[u8]) -> Bytes {
    let mut v = Vec::with_capacity(1 + payload.len());
    v.push(kind);
    v.extend_from_slice(payload);
    Bytes::from(v)
}

fn bin(kind: u8, payload: &[u8]) -> Message {
    Message::Binary(tagged(kind, payload))
}

/// True when an Annex-B access unit starts a picture a decoder can begin at.
pub(crate) fn is_keyframe(au: &[u8], hevc: bool) -> bool {
    let mut i = 0;
    while i + 3 < au.len() {
        if au[i] == 0 && au[i + 1] == 0 && au[i + 2] == 1 {
            if hevc {
                let t = (au[i + 3] >> 1) & 0x3f;
                if (16..=21).contains(&t) {
                    return true; // IRAP: BLA, IDR, CRA
                }
                if t < 16 {
                    return false;
                }
            } else {
                let t = au[i + 3] & 0x1f;
                if t == 5 {
                    return true;
                }
                if t == 1 {
                    return false;
                }
            }
        }
        i += 1;
    }
    false
}

impl Live {
    /// A watcher or player joins: the codec headers first (a player's video header on its video
    /// queue), then a keyframe is asked for.
    fn add_spectator(&self, sp: Spectator, video: Option<&mpsc::Sender<Message>>) {
        let vh = self.video_header.lock().ok().and_then(|g| g.clone());
        let ah = self.audio_header.lock().ok().and_then(|g| g.clone());
        let _ = sp
            .tx
            .try_send(text(serde_json::json!({ "watch": { "hevc": self.hevc } })));
        if let Some(h) = vh {
            let _ = video.unwrap_or(&sp.tx).try_send(bin(0, &h));
        }
        if let Some(h) = ah {
            let _ = sp.tx.try_send(bin(3, &h));
        }
        // A viewer starts at the next keyframe that comes anyway (`viewer_wait`).
        let viewer = sp.viewer();
        if let Ok(mut g) = self.spectators.lock() {
            g.push(sp);
        }
        if !viewer {
            self.want_key.store(true, Ordering::Relaxed);
        }
    }

    /// Every watcher gets `kind`'s message; a video access unit only from a keyframe on, and a
    /// watcher that fell behind skips to the next keyframe (it never slows the session).
    #[cfg(test)]
    fn to_spectators(&self, kind: u8, data: &[u8], key: bool) {
        self.to_spectators_at(kind, data, key, Instant::now());
    }

    #[cfg(test)]
    fn to_spectators_at(&self, kind: u8, data: &[u8], key: bool, now: Instant) {
        self.to_spectators_tagged_at(kind, &tagged(kind, data), key, now);
    }

    /// `to_spectators` with the frame in its `[kind][payload]` form.
    fn to_spectators_tagged(&self, kind: u8, msg: &Bytes, key: bool) {
        self.to_spectators_tagged_at(kind, msg, key, Instant::now());
    }

    fn to_spectators_tagged_at(&self, kind: u8, msg: &Bytes, key: bool, now: Instant) {
        self.to_spectators_timed_at(kind, msg, key, now, None);
    }

    /// `to_spectators_tagged` for a video access unit the engine had whole at `t_us`: a player
    /// that takes timed video gets it as kind 7 with that time.
    fn to_spectators_timed(&self, msg: &Bytes, key: bool, t_us: u64) {
        self.to_spectators_timed_at(1, msg, key, Instant::now(), Some(t_us));
    }

    fn to_spectators_timed_at(
        &self,
        kind: u8,
        msg: &Bytes,
        key: bool,
        now: Instant,
        t_us: Option<u64>,
    ) {
        let Ok(mut g) = self.spectators.lock() else {
            return;
        };
        if g.is_empty() {
            return;
        }
        // Built once, for the players that take timed video.
        let mut timed: Option<Message> = None;
        for sp in g.iter_mut() {
            if sp.paused() {
                // A paused viewer gets nothing (no picture, no sound): it starts again at a
                // keyframe once resumed, with the codec header a pause may have passed over.
                sp.need_key = true;
                sp.wait_since = None;
                if kind == 0 {
                    sp.need_header = true;
                }
                continue;
            }
            if kind > 1 {
                // Sound and the rest: a full queue just misses it.
                let _ = sp.tx.try_send(Message::Binary(msg.clone()));
                continue;
            }
            // A player has its shallow queue for the header and pictures; a watcher one for all.
            let q = sp.video.clone().unwrap_or_else(|| sp.tx.clone());
            if kind == 0 {
                // Lost, the next keyframes would decode with the previous parameter sets.
                if q.try_send(Message::Binary(msg.clone())).is_err() {
                    sp.need_header = true;
                    sp.need_key = true;
                }
                continue;
            }
            if sp.need_key && !key {
                // Waiting for a keyframe nobody else asked for.
                self.lag_ask(sp, now);
                continue;
            }
            if sp.need_header {
                let h = self.video_header.lock().ok().and_then(|g| g.clone());
                match h {
                    Some(h) if q.try_send(bin(0, &h)).is_err() => {
                        sp.skipped_at(now);
                        self.lag_ask(sp, now);
                        continue;
                    }
                    _ => sp.need_header = false,
                }
            }
            sp.need_key = false;
            sp.wait_since = None;
            let m = if kind == 1 && sp.timing {
                timed
                    .get_or_insert_with(|| {
                        bin_timed(t_us.unwrap_or_else(engine_us), msg.get(1..).unwrap_or(&[]))
                    })
                    .clone()
            } else {
                Message::Binary(msg.clone())
            };
            if sp.over_depth(&q) || matches!(q.try_send(m), Err(mpsc::error::TrySendError::Full(_)))
            {
                sp.need_key = true;
                sp.skipped_at(now);
                if let Some(c) = &sp.skipped {
                    c.fetch_add(1, Ordering::Relaxed);
                }
                self.lag_ask(sp, now);
            }
        }
    }

    /// `sp` waits for a keyframe: ask the console, unless that was done too recently. Every
    /// watcher and player together get at most one per [`GUEST_KEY_GAP`], and one who keeps
    /// falling behind only one per [`LAGGING_KEY_GAP`]; it still gets any keyframe that comes.
    fn lag_ask(&self, sp: &mut Spectator, now: Instant) {
        if sp.viewer() {
            self.viewer_wait(sp, now);
            return;
        }
        let own_gap = if sp.lag_skips >= LAG_SKIPS {
            sp.lagging_gap
        } else {
            GUEST_KEY_GAP
        };
        let ago = |t: Option<Instant>, gap: Duration| {
            t.is_none_or(|t| now.saturating_duration_since(t) >= gap)
        };
        if !ago(sp.key_asked, own_gap) {
            return;
        }
        let Ok(mut last) = self.guest_key_asked.lock() else {
            return;
        };
        if ago(*last, GUEST_KEY_GAP) {
            *last = Some(now);
            sp.key_asked = Some(now);
            self.want_key.store(true, Ordering::Relaxed);
        }
    }

    /// A viewer waits for a keyframe: nothing is asked for it. Once it has waited
    /// [`VIEWER_KEY_WAIT`] with none coming, one is asked for all waiting viewers together, at
    /// most one per [`VIEWER_KEY_GAP`] for every viewer there is, and never while one a player
    /// asked for is on its way ([`GUEST_KEY_GAP`]). The ask counts as the guests' last too, so a
    /// player's ask right after it is not doubled (the keyframe coming serves that player).
    fn viewer_wait(&self, sp: &mut Spectator, now: Instant) {
        let since = *sp.wait_since.get_or_insert(now);
        if now.saturating_duration_since(since) < VIEWER_KEY_WAIT {
            return;
        }
        let ago = |t: Option<Instant>, gap: Duration| {
            t.is_none_or(|t| now.saturating_duration_since(t) >= gap)
        };
        let Ok(mut viewers) = self.viewer_key_asked.lock() else {
            return;
        };
        if !ago(*viewers, VIEWER_KEY_GAP) {
            return;
        }
        let Ok(mut guests) = self.guest_key_asked.lock() else {
            return;
        };
        if !ago(*guests, GUEST_KEY_GAP) {
            return;
        }
        *viewers = Some(now);
        *guests = Some(now);
        self.viewer_key_asks.fetch_add(1, Ordering::Relaxed);
        self.want_key.store(true, Ordering::Relaxed);
    }

    /// The attached page asks for a keyframe. Its frames keep coming meanwhile: a page that
    /// cannot use them skips them itself, and the media player (MSE) asks only to have a
    /// keyframe to cut its buffer at, while its picture plays on. Holding frames back until the
    /// keyframe froze that picture for about a second at every cut, several times a minute
    /// (#720).
    fn page_key_ask(&self) {
        if !self.picture_off() {
            self.want_key.store(true, Ordering::Relaxed);
        }
    }

    /// Watcher or player `id` itself asks for a keyframe.
    fn guest_key_ask(&self, id: u64, now: Instant) {
        if let Ok(mut g) = self.spectators.lock() {
            // A viewer's own ask is not one: it waits as `viewer_wait` says.
            if let Some(sp) = g.iter_mut().find(|s| s.id == id && !s.viewer()) {
                self.lag_ask(sp, now);
            }
        }
    }

    /// Instant replay on (with that window) or off; a new window starts over.
    fn set_replay(&self, seconds: Option<u64>) {
        let want = crate::rp_replay::window_s(seconds);
        if let Ok(mut g) = self.replay.lock() {
            if g.as_ref().map(|r| r.window_s()) != want {
                *g = want.map(crate::rp_replay::Replay::new);
            }
        }
    }

    fn record(&self, kind: u8, t_us: u64, key: bool, data: Bytes) {
        if let Ok(mut g) = self.replay.lock() {
            if let Some(r) = g.as_mut() {
                r.push(kind, t_us, key, data);
            }
        }
    }

    /// What the replay needs to be saved: both headers and the frames (handles, so this lock, which
    /// the stream thread needs for every frame, is held only for the list). None when it is off or
    /// holds nothing yet.
    fn replay_parts(&self) -> Option<ReplayParts> {
        let vh = self.video_header.lock().ok()?.clone()?;
        let ah = self.audio_header.lock().ok().and_then(|g| g.clone());
        let g = self.replay.lock().ok()?;
        let frames: Vec<crate::rp_replay::Frame> = g.as_ref()?.frames().cloned().collect();
        (!frames.is_empty()).then_some((vh, ah, frames))
    }

    fn new(host: String, hevc: bool, keep_alive: Duration) -> Self {
        Live {
            host,
            session: NEXT_SESSION.fetch_add(1, Ordering::Relaxed),
            hevc,
            hdr: AtomicBool::new(false),
            bitrate_kbps: std::sync::atomic::AtomicU32::new(StreamConfig::default().bitrate_kbps),
            keep_alive,
            pad: Default::default(),
            sources: Default::default(),
            guest_seat: AtomicU64::new(0),
            passed_to: AtomicU64::new(0),
            owner: AtomicU64::new(0),
            stop: AtomicBool::new(false),
            viewer: Mutex::new(None),
            alone_since: Mutex::new(None),
            video_header: Mutex::new(None),
            audio_header: Mutex::new(None),
            stats: Mutex::new(None),
            playing: AtomicBool::new(false),
            need_key: AtomicBool::new(false),
            want_key: AtomicBool::new(false),
            link_behind_at: Mutex::new(None),
            easing: AtomicBool::new(false),
            page_off: AtomicBool::new(false),
            guest_key_asked: Mutex::new(None),
            viewer_key_asked: Mutex::new(None),
            viewer_key_asks: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            behind: AtomicBool::new(false),
            next_viewer: AtomicU64::new(1),
            mic_enabled: AtomicBool::new(false),
            mic: Default::default(),
            mic_on: AtomicBool::new(false),
            replay: Mutex::new(None),
            spectators: Mutex::new(Vec::new()),
            keyboard: Default::default(),
            passcode_ask: Mutex::new(None),
            last_word: Mutex::new(None),
            passcode_answer: Mutex::new(None),
            auto: Default::default(),
            feed: Arc::new(live_feed::LiveFeed::new(hevc)),
            regist_hex: std::sync::OnceLock::new(),
            pad_fx: PadFeedback::default(),
        }
    }

    /// Whether the session signs in the user these keys are (hex).
    fn same_user(&self, regist_hex: &str) -> bool {
        self.regist_hex
            .get()
            .is_some_and(|r| r.eq_ignore_ascii_case(regist_hex.trim()))
    }

    /// The paired user the session signed in, by name, when it is one of the console's.
    fn user_name(&self) -> Option<String> {
        crate::consoles_api::user_name_of(&self.host, self.regist_hex.get()?)
    }

    /// What the page is told while the console waits for the passcode.
    fn passcode_status(retry: bool) -> Message {
        text(serde_json::json!({
            "stage": "passcode",
            "retry": retry,
            "wait_s": PASSCODE_WAIT.as_secs(),
        }))
    }

    /// The console asks for the passcode: ask the page (and any page that attaches meanwhile).
    fn ask_passcode(&self, retry: bool) {
        crate::log_at!(
            Info,
            "rp",
            "rp_stream: {}: the console asks for the user's passcode (again: {retry})",
            self.host
        );
        if let Ok(mut a) = self.passcode_answer.lock() {
            *a = None;
        }
        if let Ok(mut q) = self.passcode_ask.lock() {
            *q = Some(retry);
        }
        self.send_ctl(Self::passcode_status(retry));
    }

    /// Page `id` answered. Kept only from the attached page, while a passcode is asked for,
    /// and only four digits (or a cancel).
    fn answer_passcode(&self, id: u64, answer: Passcode) -> bool {
        if !self.is_viewer(id) {
            return false;
        }
        if let Passcode::Digits(d) = &answer {
            if !valid_passcode(d) {
                return false;
            }
        }
        let Ok(q) = self.passcode_ask.lock() else {
            return false;
        };
        if q.is_none() {
            return false;
        }
        match self.passcode_answer.lock() {
            Ok(mut a) => {
                // Never the digits: only that an answer came.
                crate::log_at!(
                    Debug,
                    "rp",
                    "rp_stream: {}: page {id} answered the passcode ask ({})",
                    self.host,
                    if matches!(answer, Passcode::Cancel) {
                        "cancel"
                    } else {
                        "digits"
                    }
                );
                *a = Some(answer);
                true
            }
            Err(_) => false,
        }
    }

    /// The answer for the stream thread, once.
    fn take_passcode(&self) -> Option<Passcode> {
        let a = self.passcode_answer.lock().ok()?.take()?;
        if let Ok(mut q) = self.passcode_ask.lock() {
            *q = None;
        }
        Some(a)
    }

    fn is_viewer(&self, id: u64) -> bool {
        self.viewer
            .lock()
            .map(|g| g.as_ref().is_some_and(|v| v.id == id))
            .unwrap_or(false)
    }

    /// The page `id` turns its mic on or off. Other pages are ignored.
    fn set_mic(&self, id: u64, on: bool) {
        if !self.mic_enabled.load(Ordering::Relaxed) || !self.is_viewer(id) {
            return;
        }
        self.mic_switch(on);
    }

    fn mic_switch(&self, on: bool) {
        if self.mic_on.swap(on, Ordering::Relaxed) == on {
            return;
        }
        if let Ok(mut q) = self.mic.lock() {
            if !on {
                q.retain(|m| !matches!(m, MicInput::Frame(_)));
            }
            q.push_back(if on { MicInput::On } else { MicInput::Off });
        }
    }

    /// One Opus packet from page `id`'s mic; dropped unless that page is
    /// the one attached and its mic is on.
    fn mic_frame(&self, id: u64, opus: &[u8]) {
        if !self.mic_on.load(Ordering::Relaxed) || !self.is_viewer(id) {
            return;
        }
        if let Ok(mut q) = self.mic.lock() {
            let frames = q.iter().filter(|m| matches!(m, MicInput::Frame(_))).count();
            if frames < MIC_QUEUE {
                q.push_back(MicInput::Frame(opus.to_vec()));
            }
        }
    }

    /// The picture on this device off (or back on) for this session. Off: the page's queues get
    /// no more media, and what its controller and keyboard held is let go. Back on: the codec
    /// headers again and the next keyframe, so the picture returns without a restart. Says so to
    /// the page either way: the change may have come from the API.
    pub(crate) fn set_picture(&self, on: bool) {
        let was_on = !self.page_off.swap(!on, Ordering::Relaxed);
        if was_on != on {
            crate::log_at!(
                Info,
                "rp",
                "rp_stream: {}: the picture on this device is {}",
                self.host,
                if on { "on" } else { "off" }
            );
        }
        self.send_ctl(text(serde_json::json!({ "picture": on })));
        if on {
            if was_on {
                return;
            }
            // The host's controller plays again at once: a friend on it moves to a pad of
            // their own (join.rs), never sharing Player 1 with the host (#720).
            if self.seat_held() && !self.seat_passed() {
                self.set_guest_seat(None);
                crate::join::seat_needed(&self.host, "the picture is back on");
            }
            if let Some(h) = self.video_header.lock().ok().and_then(|g| g.clone()) {
                self.send_ctl(bin(0, &h));
            }
            if let Some(h) = self.audio_header.lock().ok().and_then(|g| g.clone()) {
                self.send_ctl(bin(3, &h));
            }
            self.need_key.store(true, Ordering::Relaxed);
            self.behind.store(false, Ordering::Relaxed);
            self.want_key.store(true, Ordering::Relaxed);
        } else if was_on {
            self.push_pad(PAGE_SOURCE, None);
            let viewer = self
                .viewer
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|v| v.id));
            if let Some(id) = viewer {
                crate::vinput_api::off(&self.host, crate::vinput_api::Owner::Page(id), "left");
            }
        }
    }

    fn picture_off(&self) -> bool {
        self.page_off.load(Ordering::Relaxed)
    }

    fn seat_free(&self) -> bool {
        self.seat_free_given(crate::pad_link::phones_playing())
    }

    /// Free for a guest: the picture off here, no guest on it, nothing held on it, and no
    /// linked phone playing (`phones_playing`: one quiet a moment still merges into it, #720).
    fn seat_free_given(&self, phones_playing: bool) -> bool {
        self.seat_kept_given(phones_playing) && !self.seat_held() && self.sources.is_empty()
    }

    /// The host plays from another device of theirs ("Play as me"): the stream's controller is
    /// theirs, never a friend's.
    fn owner_in(&self) -> bool {
        self.owner.load(Ordering::Relaxed) != 0
    }

    /// See [`owner_seat`].
    fn set_owner(&self, guest: Option<u64>) {
        let id = guest.unwrap_or(0);
        let had = self.owner.swap(id, Ordering::Relaxed);
        if had == id {
            // The tick says so every 250 ms: an ended guest's state that raced the end is let
            // go here.
            if id == 0 && self.sources.contains(OWNER_SOURCE) {
                self.push_pad(OWNER_SOURCE, None);
            }
            return;
        }
        // Whatever the one before held is let go: nothing stays pressed on the PS5.
        self.push_pad(OWNER_SOURCE, None);
        crate::log_at!(
            Info,
            "rp",
            "rp_stream: {}: the host {} from another device of theirs (Play as me)",
            self.host,
            if id != 0 { "plays" } else { "no longer plays" }
        );
    }

    /// See [`push_owner_pad`].
    fn push_owner_pad(&self, guest: u64, state: Option<ControllerState>) {
        if guest == 0 || self.owner.load(Ordering::Relaxed) != guest {
            return;
        }
        self.push_pad(OWNER_SOURCE, state);
    }

    /// The guest on the stream's controller may keep it: the picture is still off here and no
    /// linked phone plays.
    fn seat_kept_given(&self, phones_playing: bool) -> bool {
        (self.picture_off() || self.seat_passed()) && !phones_playing && !self.owner_in()
    }

    /// The guest on the stream's controller has it because the host passed it to them while
    /// watching ([`pass_seat`]).
    fn seat_passed(&self) -> bool {
        let to = self.passed_to.load(Ordering::Relaxed);
        to != 0 && self.guest_seat.load(Ordering::Relaxed) == to
    }

    /// The host passes the stream's controller to `guest` (see [`pass_seat`]). False: no guest
    /// id, or another guest has it.
    fn pass_seat(&self, guest: u64) -> bool {
        if guest == 0 {
            return false;
        }
        let had = self.guest_seat.load(Ordering::Relaxed);
        if had != 0 && had != guest {
            return false;
        }
        // Passed first: the seat is never held a moment without it (the picture is on here).
        self.passed_to.store(guest, Ordering::Relaxed);
        self.set_guest_seat(Some(guest));
        crate::log_at!(
            Info,
            "rp",
            "rp_stream: {}: the host passed the stream's controller to a guest and watches",
            self.host
        );
        true
    }

    /// A guest has the stream's controller.
    fn seat_held(&self) -> bool {
        self.guest_seat.load(Ordering::Relaxed) != 0
    }

    /// Guest `guest`'s state on the stream's controller, when they are the one who has it.
    fn push_guest_pad(&self, guest: u64, state: Option<ControllerState>) {
        if guest == 0 || self.guest_seat.load(Ordering::Relaxed) != guest {
            return;
        }
        self.push_pad(GUEST_SEAT_SOURCE, state);
    }

    /// Guest `guest` has the stream's controller (None: no guest has it).
    fn set_guest_seat(&self, guest: Option<u64>) {
        let id = guest.unwrap_or(0);
        if id == 0 {
            // Taken back (or left): a pass ends with it.
            self.passed_to.store(0, Ordering::Relaxed);
        }
        let had = self.guest_seat.swap(id, Ordering::Relaxed);
        let on = id != 0;
        if had != 0 && had != id && on {
            // Straight from one guest to another: what the one before held is let go.
            self.push_pad(GUEST_SEAT_SOURCE, None);
        }
        if (had != 0) == on {
            // Off and already off: a guest's last state pushed just after the give-back (its
            // frame raced the seat being taken back) would otherwise stay held on the host's
            // controller for good. The tick says off every 250 ms, so this clears it.
            if !on && self.sources.contains(GUEST_SEAT_SOURCE) {
                self.push_pad(GUEST_SEAT_SOURCE, None);
            }
            return;
        }
        crate::log_at!(
            Info,
            "rp",
            "rp_stream: {}: a guest {} the stream's controller",
            self.host,
            if on { "has" } else { "left" }
        );
        self.push_pad(if on { PAGE_SOURCE } else { GUEST_SEAT_SOURCE }, None);
    }

    /// The page's controller counts: its picture is on and no guest has the stream's controller.
    fn page_pad_open(&self) -> bool {
        !self.picture_off() && !self.seat_held()
    }

    /// With no page attached, the session still has a reason to run: the picture is off here on
    /// purpose, and Go live or Play Together needs the stream; or friends are playing through
    /// Play Together, picture on or off, for up to [`HOST_AWAY_MAX`] since the host's last page
    /// left (a phone asleep, the desktop closed: their game goes on).
    fn held_without_page(&self) -> bool {
        let friends_in = crate::join::needs_session(&self.host)
            && !crate::join::friends_playing(&self.host).is_empty();
        if friends_in && self.away_for().is_none_or(|d| d < HOST_AWAY_MAX) {
            return true;
        }
        // Past the cap, Play Together no longer holds it; Go live still does.
        self.picture_off()
            && (crate::rp_golive::run_needs_session()
                || (!friends_in && crate::join::needs_session(&self.host)))
    }

    /// How long no page has been attached (None: one is).
    fn away_for(&self) -> Option<Duration> {
        self.alone_since
            .lock()
            .ok()
            .and_then(|a| *a)
            .map(|t| t.elapsed())
    }

    /// `keep_alive_s` ran out with no page, and nothing holds the session.
    fn alone_too_long(&self) -> bool {
        self.wait_ran_out() && !self.held_without_page()
    }

    fn wait_ran_out(&self) -> bool {
        self.alone_since
            .lock()
            .ok()
            .and_then(|a| *a)
            .is_some_and(|t| t.elapsed() > self.keep_alive)
    }

    fn ctl(&self) -> Option<mpsc::Sender<Message>> {
        self.viewer.lock().ok()?.as_ref().map(|v| v.ctl.clone())
    }

    /// The page's video queue, and whether it takes timed video.
    fn video_tx(&self) -> Option<(mpsc::Sender<Message>, bool)> {
        self.viewer
            .lock()
            .ok()?
            .as_ref()
            .map(|v| (v.video.clone(), v.timing))
    }

    fn send_ctl(&self, m: Message) {
        if let Some(tx) = self.ctl() {
            let _ = tx.try_send(m);
        }
    }

    /// Show the stream on a new page; the page it was on is told it moved.
    fn attach(
        &self,
        video: mpsc::Sender<Message>,
        ctl: mpsc::Sender<Message>,
        timing: bool,
    ) -> u64 {
        let id = self.next_viewer.fetch_add(1, Ordering::Relaxed);
        // The new page starts from the codec headers and the next keyframe, unless the picture is
        // off here: then it is told, and the headers come when it is turned back on.
        let off = self.picture_off();
        if off {
            let _ = ctl.try_send(text(serde_json::json!({ "picture": false })));
        } else {
            if let Some(h) = self.video_header.lock().ok().and_then(|g| g.clone()) {
                let _ = ctl.try_send(bin(0, &h));
            }
            if let Some(h) = self.audio_header.lock().ok().and_then(|g| g.clone()) {
                let _ = ctl.try_send(bin(3, &h));
            }
        }
        if self.playing.load(Ordering::Relaxed) {
            let _ = ctl.try_send(text(
                serde_json::json!({"stage": "first_frame", "attached": true}),
            ));
        }
        if let Some(k) = self.keyboard.on_attach() {
            let _ = ctl.try_send(text(k));
        }
        // The console still waits for the passcode: this page is the one to ask now.
        if let Some(retry) = self.passcode_ask.lock().ok().and_then(|g| *g) {
            let _ = ctl.try_send(Self::passcode_status(retry));
        }
        if !off {
            self.need_key.store(true, Ordering::Relaxed);
            self.behind.store(false, Ordering::Relaxed);
            self.want_key.store(true, Ordering::Relaxed);
        }
        let old = self.viewer.lock().ok().and_then(|mut g| {
            g.replace(Viewer {
                id,
                video,
                ctl,
                timing,
            })
        });
        if let Some(old) = old {
            // A picture asked of the page that just lost the stream will not come.
            self.auto.viewer_gone(old.id);
            let _ = old
                .ctl
                .try_send(text(serde_json::json!({"stage": "moved"})));
        }
        if let Ok(mut a) = self.alone_since.lock() {
            *a = None;
        }
        // A new page starts with the mic off: it has not asked for it.
        self.mic_switch(false);
        id
    }

    /// The page `id` left: the session waits for another, with the pad let go.
    fn detach(&self, id: u64) {
        let Ok(mut g) = self.viewer.lock() else {
            return;
        };
        if g.as_ref().is_some_and(|v| v.id == id) {
            *g = None;
            drop(g);
            crate::log_at!(
                Debug,
                "rp",
                "rp_stream: {}: page {id} left; the session waits {} s for another",
                self.host,
                self.keep_alive.as_secs()
            );
            if let Ok(mut a) = self.alone_since.lock() {
                *a = Some(Instant::now());
            }
            self.auto.viewer_gone(id);
            self.push_pad(PAGE_SOURCE, None);
            self.mic_switch(false);
        }
    }

    /// One controller changed (None: it left): the console gets every controller merged.
    fn push_pad(&self, source: u64, state: Option<ControllerState>) {
        // A phone playing on the stream's controller while a friend holds it: the friend gives it
        // back now, not at the next look (#720). On a task: this may run under the link's lock,
        // and giving the seat back reads the linked phones.
        if state.is_some()
            && source != PAGE_SOURCE
            && source != GUEST_SEAT_SOURCE
            && self.seat_held()
        {
            self.set_guest_seat(None);
            let host = self.host.clone();
            if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn(async move { crate::join::seat_needed(&host, "a phone plays") });
            }
        }
        let merged = self.sources.set(source, state);
        crate::rp_diag::pad_seen(self.session, &self.host, source, state.as_ref(), &merged);
        if let Ok(mut g) = self.pad.lock() {
            if !self.playing.load(Ordering::Relaxed) {
                // Nothing reads these during a wake and the handshake. Replayed at the start they
                // would be stale presses; only where the pad is now counts.
                g.clear();
            } else if g.len() >= PAD_QUEUE {
                // The stream thread is held up: an old state goes, never the newest (a release
                // lost here would leave its press held).
                g.pop_front();
            }
            g.push_back(merged);
        }
    }

    fn snapshot(&self) -> serde_json::Value {
        let attached = self.viewer.lock().map(|g| g.is_some()).unwrap_or(false);
        // The console waits for the user's passcode: phones and watchers are told only that (the
        // prompt itself goes to the page that runs the session, see ask_passcode).
        let passcode = self
            .passcode_ask
            .lock()
            .map(|g| g.is_some())
            .unwrap_or(false);
        serde_json::json!({
            "host": self.host,
            "session": self.session,
            "playing": self.playing.load(Ordering::Relaxed),
            "attached": attached,
            "passcode": passcode,
            // Off: the picture, sound and controller on this device are off for this session.
            "picture": !self.picture_off(),
            // Told to stop, and finishing (a wake or handshake takes a moment to cut short).
            "stopping": self.stop.load(Ordering::Relaxed),
            // The last second's stats while streaming: frames, loss, round trip, and sound
            // (audio_frames_total; audio_other_codec, audio_header say why there is none).
            "stats": self.stats.lock().ok().and_then(|g| g.clone()),
        })
    }
}

struct Sink {
    live: Arc<Live>,
    t0: Instant,
}

impl Sink {
    /// A video frame to every sink. `key_known`: what the caller already found out about it (the
    /// scan is not free, and there is one per frame).
    fn video_known(&mut self, au: &[u8], header: bool, key_known: Option<bool>) -> bool {
        let live = &self.live;
        if header {
            // Kept for pages that attach later; sent ahead of the frames.
            if let Ok(mut h) = live.video_header.lock() {
                *h = Some(au.to_vec());
            }
            live.feed.video_header(au);
            if !live.picture_off() {
                live.send_ctl(bin(0, au));
            }
            live.to_spectators_tagged(0, &tagged(0, au), false);
            return true;
        }
        // When the engine had the frame whole, before any queue: the page's "net" stage.
        let t_us = engine_us();
        let key = key_known.unwrap_or_else(|| is_keyframe(au, live.hevc));
        let msg = tagged(1, au);
        live.record(
            crate::rp_replay::KIND_VIDEO,
            self.t0.elapsed().as_micros() as u64,
            key,
            msg.slice(1..),
        );
        live.to_spectators_timed(&msg, key, t_us);
        if live.picture_off() {
            return true; // guests and the feed have it; this page asked not to
        }
        let Some((tx, timing)) = live.video_tx() else {
            return true; // nobody watching: the session waits for a page
        };
        if live.need_key.load(Ordering::Relaxed) {
            if !key {
                live.want_key.store(true, Ordering::Relaxed);
                if live.behind.load(Ordering::Relaxed) {
                    live.dropped.fetch_add(1, Ordering::Relaxed);
                }
                return true;
            }
            live.need_key.store(false, Ordering::Relaxed);
            live.behind.store(false, Ordering::Relaxed);
        }
        let m = if timing {
            bin_timed(t_us, au)
        } else {
            Message::Binary(msg)
        };
        if let Err(mpsc::error::TrySendError::Full(_)) = tx.try_send(m) {
            // The page is behind: skip to the next keyframe rather than queue, and the PS5 is
            // asked for a lighter picture for a while (as for a Play Together player).
            live.dropped.fetch_add(1, Ordering::Relaxed);
            live.behind.store(true, Ordering::Relaxed);
            if let Ok(mut g) = live.link_behind_at.lock() {
                *g = Some(Instant::now());
            }
            live.need_key.store(true, Ordering::Relaxed);
            live.want_key.store(true, Ordering::Relaxed);
        }
        true
    }
}

impl StreamSink for Sink {
    fn progress(&mut self, p: Progress) {
        let ms = self.t0.elapsed().as_millis() as u64;
        let v = match p {
            Progress::Waking => serde_json::json!({"stage": "waking", "ms": ms}),
            Progress::Stats(s) => {
                let st = stats_for_page(&s, self.live.dropped.load(Ordering::Relaxed));
                if let Ok(mut g) = self.live.stats.lock() {
                    *g = Some(st.clone());
                }
                let mut v = serde_json::json!({"stage": "stats", "stats": st});
                // The user in front on the PS5 when the stream started is the one it plays as:
                // Play warns before that user is picked on the couch (#1041).
                if crate::rp_user_watch::same_at_start(&self.live.host) == Some(true) {
                    v["same_user_in_front"] = true.into();
                }
                v
            }
            Progress::Nonce => serde_json::json!({"stage": "nonce", "ms": ms}),
            Progress::SessionId => serde_json::json!({"stage": "session", "ms": ms}),
            Progress::TakionConnected => serde_json::json!({"stage": "takion", "ms": ms}),
            Progress::Bang => serde_json::json!({"stage": "bang", "ms": ms}),
            Progress::StreamInfo(r) => {
                serde_json::json!({"stage": "streaminfo", "ms": ms, "resolutions": r})
            }
            Progress::FirstFrame(n) => {
                self.live.playing.store(true, Ordering::Relaxed);
                serde_json::json!({"stage": "first_frame", "ms": ms, "bytes": n})
            }
        };
        if v["stage"] != "stats" {
            // Every stage at info: a session has about eight, and they are what a report needs.
            crate::log_at!(Info, "rp", "rp_stream: {}: stage {v}", self.live.host);
            let stage = v.clone();
            note_last(|l| {
                if let Some(a) = l["stages"].as_array_mut() {
                    if a.len() < LAST_STAGES {
                        a.push(stage);
                    }
                }
            });
        }
        self.live.send_ctl(text(v));
    }
    fn video(&mut self, au: &[u8], header: bool) -> bool {
        self.video_known(au, header, None)
    }
    fn video_frame(&mut self, au: &[u8], index: u16) -> bool {
        // The live feed (OBS) first: it needs the frame index, the rest of the fan-out does not.
        let key = is_keyframe(au, self.live.hevc);
        self.live.feed.video(au, index, key, Instant::now());
        self.video_known(au, false, Some(key))
    }
    fn video_lost(&mut self, _from: u16, _to: u16) {
        self.live.feed.lost();
    }
    fn audio(&mut self, frame: &[u8], header: bool) -> bool {
        if header {
            if let Ok(mut h) = self.live.audio_header.lock() {
                *h = Some(frame.to_vec());
            }
            self.live.feed.audio_header(frame);
        } else {
            self.live.feed.audio(frame, Instant::now());
        }
        let kind = if header { 3 } else { 4 };
        let msg = tagged(kind, frame);
        if !header {
            self.live.record(
                crate::rp_replay::KIND_AUDIO,
                self.t0.elapsed().as_micros() as u64,
                false,
                msg.slice(1..),
            );
        }
        if !self.live.picture_off() {
            self.live.send_ctl(Message::Binary(msg.clone()));
        }
        self.live.to_spectators_tagged(kind, &msg, false);
        true
    }
    fn rumble(&mut self, left: u8, right: u8) {
        let fx = &self.live.pad_fx;
        PadFeedback::add(&fx.rumble);
        let v = serde_json::json!({"rumble": [left, right]});
        crate::pad_link::broadcast(&v.to_string());
        crate::join::stream_rumble(&self.live.host, left, right);
        fx.to_page(&self.live, text(v));
    }
    fn light_bar(&mut self, rgb: [u8; 3]) {
        let fx = &self.live.pad_fx;
        PadFeedback::add(&fx.light);
        fx.light_rgb.store(
            0x100_0000 | u32::from_be_bytes([0, rgb[0], rgb[1], rgb[2]]),
            Ordering::Relaxed,
        );
        let v = serde_json::json!({"light": rgb});
        crate::pad_link::broadcast(&v.to_string());
        self.live.send_ctl(text(v));
    }
    fn player_index(&mut self, index: u8) {
        self.live
            .send_ctl(text(serde_json::json!({ "pad_player": index })));
    }
    fn trigger_effects(&mut self, left: (u8, [u8; 10]), right: (u8, [u8; 10])) {
        let fx = &self.live.pad_fx;
        PadFeedback::add(&fx.triggers);
        if !trigger_off(left.0) || !trigger_off(right.0) {
            PadFeedback::add(&fx.triggers_engaged);
        }
        let side = |(mode, p): (u8, [u8; 10])| {
            let mut v = vec![mode];
            v.extend_from_slice(&p);
            v
        };
        fx.to_page(
            &self.live,
            text(serde_json::json!({"triggers": {"left": side(left), "right": side(right)}})),
        );
    }
    fn dualsense_intensity(&mut self, haptics: u8, triggers: u8) {
        let fx = &self.live.pad_fx;
        PadFeedback::add(&fx.intensity);
        fx.intensity_last.store(
            0x1_0000 | (u32::from(haptics) << 8) | u32::from(triggers),
            Ordering::Relaxed,
        );
        // Rare (once a session, or when changed on the console): the console's own settings
        // decide whether the pad does anything with the effects that come.
        crate::log_at!(
            Info,
            "rp",
            "rp_stream: {}: the PS5's controller settings: vibration {}, trigger effects {}",
            self.live.host,
            effect_setting(u32::from(haptics)),
            effect_setting(u32::from(triggers))
        );
        self.live.send_ctl(text(
            serde_json::json!({"ds_intensity": [haptics, triggers]}),
        ));
    }
    fn haptics(&mut self, pcm: &[u8]) {
        let fx = &self.live.pad_fx;
        PadFeedback::add(&fx.haptics);
        fx.to_page(&self.live, bin(KIND_HAPTICS, pcm));
    }
    fn input(&mut self) -> Option<ControllerState> {
        self.live.pad.lock().ok()?.pop_front()
    }
    fn stopped(&mut self) -> bool {
        if self.live.stop.load(Ordering::Relaxed) {
            return true;
        }
        let alone = self.live.alone_too_long();
        if alone {
            crate::log_at!(
                Info,
                "rp",
                "rp_stream: {}: no page for {} s and nothing holds the session: ending it",
                self.live.host,
                self.live.keep_alive.as_secs()
            );
        }
        alone
    }
    fn wants_keyframe(&mut self) -> bool {
        let page = self.live.want_key.swap(false, Ordering::Relaxed);
        // Instant replay needs a keyframe every few seconds (a clip can only start at one).
        let now = self.t0.elapsed().as_micros() as u64;
        let replay = self
            .live
            .replay
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|r| r.wants_keyframe(now)))
            .unwrap_or(false);
        // The live feed (OBS): a reader joining, catching up or after a loss, and every 2 s.
        let feed = self.live.feed.wants_keyframe(Instant::now());
        page || replay || feed
    }
    fn link_struggles(&mut self) -> bool {
        link_easing(&self.live, Instant::now())
    }
    fn mic(&mut self) -> Option<MicInput> {
        self.live.mic.lock().ok()?.pop_front()
    }
    fn keyboard(&mut self, ev: KeyboardEvent) {
        let v = self.live.keyboard.event(ev);
        self.live.send_ctl(text(v));
    }
    fn keyboard_input(&mut self) -> Option<KeyboardInput> {
        self.live.keyboard.next()
    }
    fn passcode_needed(&mut self, retry: bool) {
        self.live.ask_passcode(retry);
    }
    fn passcode(&mut self) -> Option<Passcode> {
        self.live.take_passcode()
    }
}

/// When this engine's last session with each console ended, in Unix ms. Kept on disk
/// ([`SLOT_FILE`]): the app restarting between a stop and the next Start (#720) must not turn
/// our own session the console still holds into "another device".
static SESSION_ENDED: std::sync::LazyLock<Mutex<std::collections::HashMap<String, u64>>> =
    std::sync::LazyLock::new(|| Mutex::new(load_session_ended()));

/// In the engine's data folder: `{host: ended_unix_ms}`.
const SLOT_FILE: &str = "rp-last-session.json";

/// How long after our own session a closed start is still put down to it. A console was seen
/// holding its slot 12-30 s after a stop on FW 13.60 and for 3-10 minutes on FW 13.00 (#720).
const OURS_FOR: Duration = Duration::from_secs(20 * 60);

/// Closed starts in a row (each waited out, see `guard::closed_wait`) before the player stops
/// waiting by itself and says the PS5 has not let go: about 5 minutes of asking.
const HELD_AFTER: u32 = 5;

fn slot_file() -> Option<std::path::PathBuf> {
    ps5upload_core::state_dir::state_dir().map(|d| d.join(SLOT_FILE))
}

fn load_session_ended() -> std::collections::HashMap<String, u64> {
    // Tests never read or write the user's data folder.
    if cfg!(test) {
        return Default::default();
    }
    slot_file().map(|p| read_slot_file(&p)).unwrap_or_default()
}

fn read_slot_file(p: &std::path::Path) -> std::collections::HashMap<String, u64> {
    std::fs::read(p)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Whether a session that ended with `end` (its last word) had the console's slot, which the
/// console keeps a while after: one that ended, given the slot (`slot_taken`, not one stopped
/// during the wake), or one lost mid-stream.
/// The second's stats for the page, with `page_skips`: pictures the engine skipped (each one,
/// to the next keyframe) since the start because the page fell behind. Next to `frames` (what the PS5 sent
/// this second) and the page's own decoded count, it says where a low frame rate comes from: the
/// console sending few, or this device not keeping up with what arrived (#972).
fn stats_for_page(s: &LiveStats, page_skips: u64) -> serde_json::Value {
    let mut v = serde_json::to_value(s).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(o) = v.as_object_mut() {
        o.insert("page_skips".into(), page_skips.into());
    }
    v
}

fn ended_holding_the_slot(end: &serde_json::Value, slot_taken: bool) -> bool {
    (end["stage"] == "ended" && slot_taken) || end["code"] == "lost"
}

/// Our session with `host` ended now: remembered here and on disk.
fn note_session_ended(host: &str) {
    let Ok(mut g) = SESSION_ENDED.lock() else {
        return;
    };
    let now = unix_ms();
    g.insert(host.to_string(), now);
    // Old entries go; a handful of consoles at most.
    g.retain(|_, t| now.saturating_sub(*t) < OURS_FOR.as_millis() as u64 * 3);
    if cfg!(test) {
        return;
    }
    if let (Some(p), Ok(body)) = (slot_file(), serde_json::to_vec(&*g)) {
        let _ = std::fs::write(p, body);
    }
}

/// Session init closed with no reply. When our own session with this console ended within
/// [`OURS_FOR`], it is that session still being let go: "busy" with the wait, and the player
/// waits it out and starts again by itself, with a countdown — up to [`HELD_AFTER`] closed
/// answers in a row, then "held" (the PS5 has not let go; restart it). Otherwise "in use" by
/// another device. None for any other error.
fn slot_held_status(host: &str, e: &anyhow::Error) -> Option<serde_json::Value> {
    use ps5upload_core::rp_stream::guard::InitClosed;
    let text = format!("{e:#}");
    if !text.contains(ps5upload_core::rp_session::SESSION_INIT_CLOSED) {
        return None;
    }
    let closed = e
        .downcast_ref::<InitClosed>()
        .copied()
        .unwrap_or(InitClosed {
            in_a_row: 1,
            wait: ps5upload_core::rp_stream::guard::closed_wait(1),
        });
    let since = SESSION_ENDED
        .lock()
        .ok()
        .and_then(|g| g.get(host).copied())
        .map(|t| Duration::from_millis(unix_ms().saturating_sub(t)));
    Some(slot_held_value(since, closed, &text))
}

fn slot_held_value(
    since_ours: Option<Duration>,
    closed: ps5upload_core::rp_stream::guard::InitClosed,
    text: &str,
) -> serde_json::Value {
    let retry_s = closed.wait.as_secs().max(1);
    let (code, retry) = match since_ours {
        Some(d) if d < OURS_FOR && closed.in_a_row > HELD_AFTER => ("held", None),
        Some(d) if d < OURS_FOR => ("busy", Some(retry_s)),
        _ => ("in_use", Some(retry_s)),
    };
    serde_json::json!({
        "stage": "error",
        "code": code,
        "retry_s": retry,
        // How long since our own last session with this console ended, when there was one.
        "since_ours_s": since_ours.map(|d| d.as_secs()),
        "error": text,
    })
}

/// Session-init refusal reasons that mean the console does not recognise this app's
/// registration: 80108b26 (seen after a PS5 reset, #1009) and 80108b02 (the registered
/// account is not known to the console).
const PAIRING_UNKNOWN_REASONS: [&str; 2] = ["80108b26", "80108b02"];

/// The console refused session init because it no longer recognises the saved pairing.
fn pairing_unknown(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("session init refused") && PAIRING_UNKNOWN_REASONS.iter().any(|r| t.contains(r))
}

/// An error as the player shows it: a stable `code` to pick the plain-English
/// message from, plus the raw text for the details line.
fn error_status(e: &anyhow::Error) -> serde_json::Value {
    use ps5upload_core::rp_stream::guard::NotReady;
    let text = format!("{e:#}");
    let (code, retry_s) = match e.downcast_ref::<NotReady>() {
        Some(NotReady::Busy(d)) => ("busy", Some(d.as_secs().max(1))),
        Some(NotReady::InUse(d)) => ("in_use", Some(d.as_secs().max(1))),
        Some(NotReady::Standby) => ("asleep", None),
        Some(NotReady::Unreachable) => ("unreachable", None),
        None if text.contains("refused the control session") => ("keys", None),
        // Session init answers 80108b12 while the console's own Remote Play switch is off.
        None if text.contains("80108b12") => ("rp_off", None),
        // The console no longer knows this app's pairing: after a reset, or after its devices
        // were removed on the PS5 (#1009). The saved keys are kept; the user pairs again.
        None if pairing_unknown(&text) => ("pairing_unknown", None),
        // Any other refusal at session init: a code nobody has explained yet.
        None if text.contains("session init refused") => ("refused", None),
        None if text.contains("did not wake") => ("wake_failed", None),
        None if text.contains(PASSCODE_CANCELLED) => ("passcode_cancelled", None),
        None if text.contains(PASSCODE_TOO_MANY) => ("passcode_too_many", None),
        None if text.contains(PASSCODE_TIMEOUT) || text.contains(PASSCODE_CONSOLE_GAVE_UP) => {
            ("passcode_timeout", None)
        }
        None if text.contains("Nagare") || text.contains("AvCap") => ("video_refused", None),
        // The console took the session and then never finished starting it (#720): the app says
        // what can hold it up on the PS5's side instead of "The stream stopped".
        None if text.contains(CTRL_NO_SESSION_ID)
            || text.contains(CTRL_CLOSED_BEFORE_SESSION_ID) =>
        {
            ("no_session_id", None)
        }
        // Mid-stream: the console went quiet or closed the control connection.
        None if text.contains("console stopped sending")
            || text.contains("closed the Remote Play control connection") =>
        {
            ("lost", None)
        }
        None => ("other", None),
    };
    serde_json::json!({"stage": "error", "code": code, "retry_s": retry_s, "error": text})
}

pub async fn ws(upgrade: WebSocketUpgrade) -> Response {
    // A snapshot (rp_automation.rs) comes as one message: left at tungstenite's 16 MiB per frame,
    // a large one would end this socket, and the player's own picture with it.
    upgrade
        .max_message_size(PAGE_MSG_MAX)
        .max_frame_size(PAGE_MSG_MAX)
        .on_upgrade(session)
}

#[derive(serde::Deserialize)]
pub struct CurrentQuery {
    #[serde(default)]
    passive: Option<String>,
}

/// What is streaming now, for a page that wants to show or rejoin it.
///
/// Asking counts as use for a session started through the API (`keep_alive_s`), unless the asker
/// says `passive=1`: the app looks every few seconds whatever it is showing, and that must not keep
/// a script's forgotten session going.
pub async fn current(
    headers: axum::http::HeaderMap,
    axum::extract::Query(q): axum::extract::Query<CurrentQuery>,
) -> Json<serde_json::Value> {
    let live = LIVE.lock().ok().and_then(|g| g.clone());
    let local = crate::vinput_api::host_is_local(&headers);
    if local
        && !q
            .passive
            .as_deref()
            .is_some_and(|p| p == "1" || p == "true")
    {
        if let Some(l) = &live {
            control::touch(l);
        }
    }
    let mut v = current_for(live.as_ref().map(|l| l.snapshot()), local);
    if local {
        control::add_details(&mut v, live.as_deref());
        // How the last session started and ended (stages, frames, sound frames, loss): what an
        // agent checks after a stream it ran, without a bug report. This computer only.
        v["last_session"] = last_session().unwrap_or_default();
    }
    Json(v)
}

/// The session's state for `current`. Its id is only for a local script driving it (#615,
/// AUTOMATION.md; the app's pages read only `host`): left out for a request that does not
/// address this computer as localhost.
fn current_for(snapshot: Option<serde_json::Value>, local: bool) -> serde_json::Value {
    let mut v = snapshot.unwrap_or_else(|| serde_json::json!({"host": null, "session": null}));
    if !local {
        if let Some(o) = v.as_object_mut() {
            o.remove("session");
        }
    }
    v
}

/// `GET /api/ps5/rp/replay`: the instant replay's frames (rp_replay.rs), for the page to save as
/// a clip. 404 when no session runs, replay is off, or nothing is held yet.
pub async fn replay() -> Response {
    let snap = match live().and_then(|l| l.replay_parts()) {
        // Up to 256 MiB of copying: not on a reactor thread.
        Some((vh, ah, frames)) => tokio::task::spawn_blocking(move || {
            crate::rp_replay::encode(&vh, ah.as_deref(), &frames)
        })
        .await
        .ok(),
        None => None,
    };
    match snap {
        Some(b) => (
            [(axum::http::header::CONTENT_TYPE, "application/octet-stream")],
            Bytes::from(b),
        )
            .into_response(),
        None => (
            axum::http::StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "no replay: start one, or wait for the first keyframe"})),
        )
            .into_response(),
    }
}

async fn close(socket: &mut WebSocket, reason: &'static str) {
    send_limited(
        socket,
        Message::Close(Some(CloseFrame {
            code: 1000,
            reason: reason.into(),
        })),
    )
    .await;
}

/// The lowest and highest video bitrate a page may ask the console for, kbit/s. The console
/// gets it as the launch spec's `network.bwKbpsSent`, a plain JSON number with no documented
/// limit; its encoder then aims at it, or lower (the stream report's `target_bitrate`). Below
/// 2 Mbps a 720p picture falls apart. A PS5 Pro (13.60) took 30 and 50 Mbps; up to 100 is untried on
/// one and only ever the user's own choice (the page goes back to Auto when the PS5 does not start or
/// soon stops). A value outside is pulled in (and logged) rather than sent on.
const MIN_BITRATE_KBPS: u32 = 2_000;
const MAX_BITRATE_KBPS: u32 = 100_000;

/// Auto: what a session is asked for when the page names no bitrate.
fn auto_bitrate_kbps(height: u32) -> u32 {
    if height >= 1080 {
        15_000
    } else {
        10_000
    }
}

/// A page's bitrate, inside MIN_BITRATE_KBPS..=MAX_BITRATE_KBPS.
fn clamp_bitrate_kbps(kbps: u32) -> u32 {
    kbps.clamp(MIN_BITRATE_KBPS, MAX_BITRATE_KBPS)
}

/// Start the session `start` asks for on a new worker thread.
fn begin(start: &StartReq, creds: ps5upload_core::rp_session::SessionCreds) -> Arc<Live> {
    let mut cfg = StreamConfig::default();
    // PS5 Remote Play streams at most 1080p: asked for 2160p, the Pro (FW
    // 13.60) ends the stream with "Nagare did not init! AvCap failed to
    // initialize video: [InitResult:-6]", and no client preset goes above
    // 1080p. So anything taller is asked for as 1080p.
    if let (Some(w), Some(h)) = (start.width, start.height) {
        let (w, h) = if h > 1080 { (1920, 1080) } else { (w, h) };
        cfg.width = w;
        cfg.height = h;
        cfg.bitrate_kbps = auto_bitrate_kbps(h);
    }
    if let Some(f) = start.fps {
        cfg.fps = f;
    }
    if let Some(b) = start.bitrate_kbps {
        let kept = clamp_bitrate_kbps(b);
        if kept != b {
            crate::log_at!(
                Warn,
                "rp",
                "rp_stream: {}: bitrate {b} kbit/s asked, outside {MIN_BITRATE_KBPS}..={MAX_BITRATE_KBPS}: using {kept}",
                start.host
            );
        }
        cfg.bitrate_kbps = kept;
    }
    if let Some(c) = start.codec.as_deref().and_then(Codec::from_name) {
        cfg.codec = c;
    }
    cfg.mic = start.mic;
    cfg.dualsense = start.dualsense;
    cfg.keyboard = start.keyboard;
    let asked = serde_json::json!({
        "width": cfg.width,
        "height": cfg.height,
        "fps": cfg.fps,
        "bitrate_kbps": cfg.bitrate_kbps,
        "codec": format!("{:?}", cfg.codec),
        "mic": cfg.mic,
        "dualsense": cfg.dualsense,
        "keyboard": cfg.keyboard,
        "wake": cfg.wake,
        "keep_alive_s": start.keep_alive_s,
        "replay_s": start.replay_s,
        "low_latency": start.low_latency,
        "picture": start.picture,
    });
    crate::log_at!(
        Info,
        "rp",
        "rp_stream: {}: starting a session: {asked}",
        start.host
    );
    if let Ok(mut g) = SESSIONS.lock() {
        if g.len() >= KEPT_SESSIONS {
            g.pop_front();
        }
        g.push_back(serde_json::json!({
            "started_unix_ms": unix_ms(),
            "asked": asked,
            "stages": [],
            "decoder": [],
            "end": null,
        }));
    }
    // Who is signed in on the PS5 now and while it runs (#1041): one line at the start, one per
    // change, one at the end. After the session's record, which a user note goes into (#1254).
    crate::rp_user_watch::begin(&start.host, &creds.regist_key, start.account_id.clone());
    let live = Arc::new(Live::new(
        start.host.clone(),
        cfg.codec.is_hevc(),
        start
            .keep_alive_s
            .map(Duration::from_secs)
            .unwrap_or(DEFAULT_KEEP_ALIVE)
            .min(MAX_KEEP_ALIVE),
    ));
    live.bitrate_kbps.store(cfg.bitrate_kbps, Ordering::Relaxed);
    live.hdr.store(
        matches!(cfg.codec, ps5upload_core::rp_stream::Codec::H265Hdr),
        Ordering::Relaxed,
    );
    let regist_hex: String = creds
        .regist_key
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if let Ok(mut g) = LAST_START.lock() {
        g.get_or_insert_with(std::collections::HashMap::new).insert(
            crate::vinput_api::host_key(&start.host),
            LastStart {
                width: start.width,
                height: start.height,
                fps: start.fps,
                bitrate_kbps: start.bitrate_kbps,
                codec: start.codec.clone(),
                regist_hex: regist_hex.clone(),
            },
        );
    }
    let _ = live.regist_hex.set(regist_hex);
    live.mic_enabled.store(cfg.mic, Ordering::Relaxed);
    live.keyboard.enabled.store(cfg.keyboard, Ordering::Relaxed);
    live.set_replay(start.replay_s);
    live.feed.set_config(cfg);
    let l = live.clone();
    tokio::task::spawn_blocking(move || {
        let mut sink = Sink {
            live: l.clone(),
            t0: Instant::now(),
        };
        // A panic must still end the session: left in LIVE, it would turn every later start
        // for this console into a join of a dead stream.
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // No time limit: a console that went quiet or closed ctrl ends the stream by itself
            // (SILENCE_LIMIT), and a long session or broadcast must not be cut for its length.
            run_stream(&l.host, &creds, cfg, Duration::MAX, &mut sink)
        }))
        .unwrap_or_else(|p| {
            Err(anyhow::anyhow!(
                "the stream stopped on an internal error: {}",
                panic_text(&p)
            ))
        });
        let slot_taken = matches!(&r, Ok(rep) if rep.slot_taken);
        let end = match r {
            Ok(rep) => serde_json::json!({
                "stage": "ended",
                "frames": rep.video.frames,
                "dropped": rep.video.frames_dropped,
                "rebuilt": rep.video.frames_recovered,
                "audio_frames": rep.audio_frames,
                "audio_other_codec": rep.audio_other_codec,
                "audio_header": rep.audio_header,
                "units_seen": rep.units_seen,
                "loss_seen": rep.loss_seen,
                "loss_reported": rep.loss_reported,
                "loss_eased": rep.loss_eased,
                "video_mb": rep.video.bytes as f64 / 1e6,
                "bad_mac": rep.av_bad_mac,
                "data_resent": rep.data_resent,
                "data_given_up": rep.data_given_up,
                "io_soft_errors": rep.io_soft_errors,
                "ws_dropped": l.dropped.load(Ordering::Relaxed),
                "reason": rep.disconnect_reason,
                // Our stop: how long the console took to acknowledge our DISCONNECT (null:
                // it never did, or the stream ended another way). #720.
                "bye_acked_ms": rep.disconnect_acked_ms,
                // The controller effects the console sent, and any the page did not get.
                "pad_feedback": l.pad_fx.json(),
            }),
            Err(e) => slot_held_status(&l.host, &e).unwrap_or_else(|| error_status(&e)),
        };
        // Before the session is let go below: the guest is marked before Play Together sees the
        // host gone.
        let mut end = end;
        note_guest_pick(&l.host, &mut end);
        note_same_user(&l.host, &mut end, crate::rp_user_watch::end_verdict);
        // A session that reached the console holds its slot for a while after: remembered, so a
        // start refused meanwhile is told apart from another device's session. Only a session
        // that got as far as the console's slot: an end, or one lost mid-stream (an unreachable
        // or refused start never held it, nor did one stopped during the wake).
        if ended_holding_the_slot(&end, slot_taken) {
            note_session_ended(&l.host);
        }
        // The end and why, with the console's words for a refusal (80108b26 and the like).
        if end["stage"] == "error" {
            crate::log_at!(Warn, "rp", "rp_stream: {}: session ended: {end}", l.host);
        } else {
            crate::log_at!(Info, "rp", "rp_stream: {}: session ended: {end}", l.host);
        }
        crate::rp_user_watch::end(&l.host);
        if let Ok(mut w) = l.last_word.lock() {
            *w = Some(end.clone());
        }
        let end_note = end.clone();
        note_last(|v| {
            v["end"] = end_note;
            v["ended_unix_ms"] = unix_ms().into();
        });
        // The live feed's readers reach the end of their stream.
        l.feed.close();
        if let Ok(mut g) = LIVE.lock() {
            if g.as_ref().is_some_and(|x| Arc::ptr_eq(x, &l)) {
                *g = None;
            }
        }
        // The last word, then the page's queues close and its socket with them.
        let viewer = l.viewer.lock().ok().and_then(|mut g| g.take());
        if let Some(v) = viewer {
            let _ = v.ctl.blocking_send(text(end));
        }
        // A fan boost for this console ends with its session. Last: the undo is a call to the
        // console, and a session that ended because the console went away waited out that call
        // before its page heard the end and the next Start could begin.
        crate::fan_boost::session_ended(&l.host);
    });
    live
}

/// A session `host` ended because the user it played as went to another controller
/// ([`TAKEN_OVER`]): a Play Together guest who put the host's user on their pad ("Who's using this
/// controller?") is the likely one ([`crate::join::guest_took_host`]). The end then says which
/// player (`guest_picked`), and the page starts the stream again.
fn note_guest_pick(host: &str, end: &mut serde_json::Value) {
    if end["stage"] == "ended" && end["reason"] == TAKEN_OVER {
        if let Some(n) = crate::join::guest_took_host(host) {
            end["guest_picked"] = n.into();
        }
    }
}

/// A session `host` ended as taken over ([`TAKEN_OVER`]) with no Play Together guest to name: when
/// the PS5's user in front is the stream's own, the end says so (`same_user`: `picked` or
/// `in_front`), and the page explains that a second PS5 user is the way to play on the couch
/// (#1041). `verdict` reads the console (rp_user_watch::end_verdict); only called for that end.
fn note_same_user(
    host: &str,
    end: &mut serde_json::Value,
    verdict: impl FnOnce(&str) -> Option<crate::rp_user_watch::SameUser>,
) {
    if end["stage"] == "ended" && end["reason"] == TAKEN_OVER && end["guest_picked"].is_null() {
        if let Some(v) = verdict(host) {
            end["same_user"] = v.word().into();
        }
    }
}

/// A panic's message, when it has one.
fn panic_text(p: &Box<dyn std::any::Any + Send>) -> String {
    p.downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".into())
}

async fn session(mut socket: WebSocket) {
    // The first message says where and how.
    let mut start: StartReq = match socket.recv().await {
        Some(Ok(Message::Text(t))) => {
            match serde_json::from_str(t.as_str()) {
                Ok(s) => s,
                Err(e) => {
                    let _ = socket
                    .send(text(serde_json::json!({"stage": "error", "error": format!("bad start: {e}")})))
                    .await;
                    close(&mut socket, "bad start").await;
                    return;
                }
            }
        }
        _ => return,
    };
    // A console named with its port (`10.0.0.2:9120`, as the app's other calls take it) is the
    // console: with the port left on, the session took the console's place here and then failed
    // to resolve "10.0.0.2:9120" as a host name.
    start.host = crate::vinput_api::host_key(&start.host);
    let (video_tx, mut video_rx) = mpsc::channel::<Message>(start.video_queue());
    let (ctl_tx, mut ctl_rx) = mpsc::channel::<Message>(CTL_QUEUE);

    let running = LIVE.lock().ok().and_then(|g| g.clone());
    crate::log_detail!(
        "rp_stream: {}: a page connects (attach_only {}, a session running: {})",
        start.host,
        start.attach_only,
        running
            .as_ref()
            .map(|l| if same_console(&l.host, &start.host) {
                "this console's"
            } else {
                "another console's"
            })
            .unwrap_or("none")
    );
    // On its way out: joining it would end with it, a moment later and with no word why.
    if running
        .as_ref()
        .is_some_and(|l| same_console(&l.host, &start.host) && l.stop.load(Ordering::Relaxed))
    {
        let m = if start.attach_only {
            serde_json::json!({"stage": "ended", "reason": "no session"})
        } else {
            serde_json::json!({
                "stage": "error",
                "code": "busy",
                "retry_s": STOPPING_RETRY_S,
                "error": "the last session is still finishing",
            })
        };
        let _ = socket.send(text(m)).await;
        close(&mut socket, "stopping").await;
        return;
    }
    let live = match running {
        Some(l) if same_console(&l.host, &start.host) => l,
        Some(l) => {
            let _ = socket
                .send(text(serde_json::json!({
                    "stage": "error",
                    "code": "busy_other",
                    "host": l.host,
                    "error": format!("Remote Play is already streaming {}", l.host),
                })))
                .await;
            close(&mut socket, "busy").await;
            return;
        }
        None if start.attach_only => {
            let _ = socket
                .send(text(
                    serde_json::json!({"stage": "ended", "reason": "no session"}),
                ))
                .await;
            close(&mut socket, "no session").await;
            return;
        }
        None => {
            let creds = match ps5upload_core::rp_session::SessionCreds::from_hex(
                &start.regist_key,
                &start.rp_key,
            ) {
                Ok(c) => c,
                Err(e) => {
                    let _ = socket
                        .send(text(
                            serde_json::json!({"stage": "error", "error": format!("{e:#}")}),
                        ))
                        .await;
                    close(&mut socket, "bad keys").await;
                    return;
                }
            };
            // The account this pairing is for, from the engine's list when the page did not say
            // (#1041). Before LIVE is taken: the list has locks of its own.
            if start
                .account_id
                .as_deref()
                .is_none_or(|a| a.trim().is_empty())
            {
                start.account_id = crate::consoles_api::account_by_regist(
                    &crate::vinput_api::host_key(&start.host),
                    &start.regist_key,
                );
            }
            // Two pages starting at once: the second joins the first.
            let joined = {
                let Ok(mut g) = LIVE.lock() else {
                    return;
                };
                match g.as_ref() {
                    Some(l) if same_console(&l.host, &start.host) => Some(l.clone()),
                    Some(_) => None,
                    None => {
                        let l = begin(&start, creds);
                        *g = Some(l.clone());
                        Some(l)
                    }
                }
            };
            match joined {
                Some(l) => l,
                None => {
                    let _ = socket
                        .send(text(serde_json::json!({"stage": "error", "code": "busy_other", "error": "Remote Play is already streaming another console"})))
                        .await;
                    close(&mut socket, "busy").await;
                    return;
                }
            }
        }
    };
    // Pongs go on this page's own status queue, behind what is already there,
    // so the time measured is the time the page's messages really take.
    let pong_tx = ctl_tx.clone();
    let kbm_tx = ctl_tx.clone();
    if let Some(on) = start.picture {
        live.set_picture(on);
    }
    let id = live.attach(video_tx, ctl_tx, start.timing);
    crate::log_detail!("rp_stream: {}: page {id} shows the session", live.host);
    // The session may have ended between the look at LIVE above and the attach: its worker
    // takes LIVE away first and then says the last word to the page it finds, so a page that
    // attached after that would wait on a stream nobody ends. Looked at after the attach, a
    // session still in LIVE has not looked for its page yet.
    let still_live = LIVE
        .lock()
        .is_ok_and(|g| g.as_ref().is_some_and(|x| Arc::ptr_eq(x, &live)));
    if !still_live {
        // What the session's own page would have heard (a start that failed at once says why).
        let m = live
            .last_word
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_else(|| serde_json::json!({"stage": "ended", "reason": "no session"}));
        let _ = socket.send(text(m)).await;
        close(&mut socket, "ended").await;
        return;
    }

    let mut reason = "ended";
    let mut ping = tokio::time::interval(PEER_PING_EVERY);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Pings since the page was last heard from. Counted, not timed: a computer waking from sleep
    // has its clock moved on, not a silent page.
    let mut quiet = 0u32;
    // The host's side of Play Rooms chat and voice (join_comms.rs): this page talks and hears as
    // the host. Nothing reaches it until the host accepts the notice and a room is open.
    let mut comms = crate::join_comms::attach(
        &live.host,
        crate::join_comms::HOST_PID,
        &crate::mesh_api::device_name(),
        None,
        true,
    );
    loop {
        // Pictures waiting: room voice goes in 40 ms bundles (join_comms.rs).
        let pictures_waiting = !video_rx.is_empty();
        tokio::select! {
            // Audio and status first: a big keyframe must not hold up sound.
            biased;
            out = ctl_rx.recv() => match out {
                Some(m) => {
                    let moved = is_moved(&m);
                    if !send_limited(&mut socket, m).await {
                        reason = "gone";
                        break;
                    }
                    if moved {
                        reason = "moved";
                        break;
                    }
                }
                None => break, // the session ended
            },
            out = video_rx.recv() => match out {
                Some(m) => {
                    if !send_limited(&mut socket, m).await {
                        reason = "gone";
                        break;
                    }
                }
                None => break,
            },
            // Room voice, then chat, after the picture (join_comms.rs).
            m = comms.next(pictures_waiting) => {
                if !send_limited(&mut socket, m).await {
                    reason = "gone";
                    break;
                }
            },
            inc = socket.recv() => { quiet = 0; match inc {
                Some(Ok(Message::Text(t))) => {
                    comms.on_text(t.as_str());
                    if let Ok(m) = serde_json::from_str::<ClientMsg>(t.as_str()) {
                        if let Some(p) = pong(&m) {
                            let _ = pong_tx.try_send(p);
                        }
                        if let Some(from) = &m.pad_from {
                            crate::rp_diag::page_from(live.session, &live.host, from);
                        }
                        if let Some(p) = m
                            .pad
                            .filter(|_| live.page_pad_open())
                        {
                            live.push_pad(PAGE_SOURCE, Some(p));
                        }
                        if let Some(on) = m.picture.filter(|_| live.is_viewer(id)) {
                            live.set_picture(on);
                        }
                        if m.keyframe {
                            crate::log_detail!("rp_stream: {}: page {id} asks for a keyframe", live.host);
                            live.page_key_ask();
                        }
                        if m.stop {
                            let friends = crate::join::friends_playing(&live.host);
                            if friends.is_empty() || m.confirm_friends {
                                crate::log_at!(Info, "rp", "rp_stream: {}: page {id} stops the session", live.host);
                                live.stop.store(true, Ordering::Relaxed);
                            } else {
                                crate::log_at!(Info, "rp", "rp_stream: {}: page {id} asks to stop with {} friend(s) playing: asked to confirm", live.host, friends.len());
                                let _ = pong_tx.try_send(text(crate::together_guard::socket_ask(&friends)));
                            }
                        }
                        if let Some(on) = m.mic {
                            live.set_mic(id, on);
                        }
                        if m.replay_s.is_some() {
                            live.set_replay(m.replay_s);
                        }
                        if let Some(k) = &m.kbm {
                            if live.is_viewer(id) && !live.picture_off() {
                                let tx = kbm_tx.clone();
                                let status: crate::vinput_api::StatusFn = Arc::new(move |v| {
                                    let _ = tx.try_send(text(v));
                                });
                                crate::vinput_api::control(&live.host, crate::vinput_api::Owner::Page(id), k, status);
                            }
                        }
                        if live.is_viewer(id) {
                            live.keyboard.page_typed(&m.keyboard);
                        }
                        if let Some(Secret(p)) = m.passcode {
                            live.answer_passcode(id, Passcode::Digits(p));
                        }
                        if m.passcode_cancel {
                            live.answer_passcode(id, Passcode::Cancel);
                        }
                        if let Some(d) = m.decoder {
                            note_decoder(&live.host, id, d);
                        }
                    }
                }
                // The host's room voice (join_voice.rs).
                Some(Ok(Message::Binary(b))) if b.first() == Some(&crate::join_voice::KIND_VOICE_UP) => {
                    comms.on_binary(&b);
                }
                Some(Ok(Message::Binary(b))) if b.first() == Some(&KIND_MIC) => {
                    live.mic_frame(id, &b[1..]);
                }
                // The picture a local automation client asked for (rp_automation.rs).
                Some(Ok(Message::Binary(b))) if b.first() == Some(&automation::KIND_SNAPSHOT) => {
                    live.auto.page_answered(id, b.slice(1..));
                }
                // A native keyboard & mouse report: only from the page the session is shown on.
                Some(Ok(Message::Binary(b))) if b.first() == Some(&crate::vinput_api::KIND_KBM) => {
                    if live.is_viewer(id) && !live.picture_off() {
                        crate::vinput_api::report(&live.host, crate::vinput_api::Owner::Page(id), &b[1..]);
                    }
                }
                // The page left: the session waits for it (or another).
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                    crate::log_detail!("rp_stream: {}: page {id} left; the session waits", live.host);
                    live.detach(id);
                    crate::vinput_api::off(&live.host, crate::vinput_api::Owner::Page(id), "left");
                    return;
                }
                _ => {}
            }},
            // After the socket, so a page whose messages wait behind a busy loop is not called
            // silent.
            _ = ping.tick() => {
                quiet += 1;
                if quiet > PEER_QUIET_PINGS || !send_limited(&mut socket, Message::Ping(Bytes::new())).await {
                    reason = "gone";
                    break;
                }
            }
        }
    }
    crate::log_detail!(
        "rp_stream: {}: page {id} off the session ({reason})",
        live.host
    );
    live.detach(id);
    // Whatever ended it (stop, the session over, another page): this page's keys and buttons go.
    crate::vinput_api::off(&live.host, crate::vinput_api::Owner::Page(id), "left");
    close(&mut socket, reason).await;
}

pub async fn player() -> impl IntoResponse {
    Html(include_str!("rp_player.html"))
}

/// A recorded session played as the running one (rp_dev_replay.rs: a test engine started with
/// `PS5UPLOAD_DEV_REPLAY_HOST`, never the app): its pictures, sound and rumble go through the
/// same [`Sink`] the console's stream feeds, so Play Together guests, watchers and the page get
/// exactly what a live session gives them.
pub(crate) struct DevSession {
    sink: Sink,
}

impl DevSession {
    /// Becomes the running session for `host`, unless one runs already. `picture_off`: as a host
    /// with the picture off on their device (a guest may get the stream's controller).
    pub(crate) fn start(host: &str, hevc: bool, hdr: bool, picture_off: bool) -> Option<Self> {
        let mut g = LIVE.lock().ok()?;
        if g.as_ref().is_some_and(|l| !l.stop.load(Ordering::Relaxed)) {
            return None;
        }
        let live = Arc::new(Live::new(host.into(), hevc, DEFAULT_KEEP_ALIVE));
        live.hdr.store(hdr, Ordering::Relaxed);
        live.page_off.store(picture_off, Ordering::Relaxed);
        live.playing.store(true, Ordering::Relaxed);
        *g = Some(live.clone());
        Some(DevSession {
            sink: Sink {
                live,
                t0: Instant::now(),
            },
        })
    }

    /// This session's id.
    pub(crate) fn session(&self) -> u64 {
        self.sink.live.session
    }

    /// The codec header.
    pub(crate) fn video_header(&mut self, header: &[u8]) {
        self.sink.video(header, true);
    }

    /// An access unit, and whether the recording called it a keyframe.
    pub(crate) fn picture(&mut self, au: &[u8], key: bool) {
        self.sink.video_known(au, false, Some(key));
    }

    /// The audio header (`header`) or one frame as the session carries it (`[u16 BE index][Opus]`).
    pub(crate) fn audio(&mut self, frame: &[u8], header: bool) {
        self.sink.audio(frame, header);
    }

    /// The game's rumble on the stream's controller.
    pub(crate) fn rumble(&mut self, left: u8, right: u8) {
        self.sink.rumble(left, right);
    }

    /// Someone (a page, a watcher, a player, instant replay) waits for a keyframe.
    pub(crate) fn wants_keyframe(&mut self) -> bool {
        self.sink.wants_keyframe()
    }

    /// The next controller state for the console (the page's, phones', a guest's on the stream's
    /// controller), merged.
    pub(crate) fn input(&mut self) -> Option<ControllerState> {
        self.sink.input()
    }

    /// Stopped (`POST /api/ps5/rp/stop`), or another session took its place.
    pub(crate) fn ended(&self) -> bool {
        self.sink.live.stop.load(Ordering::Relaxed)
            || !live().is_some_and(|l| Arc::ptr_eq(&l, &self.sink.live))
    }
}

/// Ends the running session as `POST /api/ps5/rp/stop` would (tests).
#[cfg(test)]
pub(crate) fn stop_running() {
    if let Some(l) = live() {
        l.stop.store(true, Ordering::Relaxed);
    }
}

impl Drop for DevSession {
    fn drop(&mut self) {
        if let Ok(mut g) = LIVE.lock() {
            if g.as_ref().is_some_and(|l| Arc::ptr_eq(l, &self.sink.live)) {
                *g = None;
            }
        }
    }
}

/// A session in [`LIVE`] for other modules' tests (hold [`LIVE_TEST_LOCK`]).
#[cfg(test)]
pub(crate) mod test_live {
    use super::*;

    pub(crate) struct Session(Arc<Live>);

    impl Session {
        pub(crate) fn start(host: &str) -> Self {
            let live = Arc::new(Live::new(host.into(), false, DEFAULT_KEEP_ALIVE));
            *LIVE.lock().unwrap() = Some(live.clone());
            Session(live)
        }

        /// The pad the console would get now.
        pub(crate) fn merged(&self) -> ControllerState {
            self.0.sources.set(u64::MAX - 1, None)
        }

        /// The pad the console would get now, nothing let go on the way (see [`Self::merged`]).
        pub(crate) fn merged_all(&self) -> ControllerState {
            self.0.sources.set(u64::MAX - 7, None)
        }

        /// The "Play as me" guest the session knows (0: none).
        pub(crate) fn owner(&self) -> u64 {
            self.0.owner.load(Ordering::Relaxed)
        }

        /// The session was told to stop.
        pub(crate) fn stopping(&self) -> bool {
            self.0.stop.load(Ordering::Relaxed)
        }

        /// A picture (`kind` 1, an access unit) as the console's stream hands it to watchers and
        /// players.
        pub(crate) fn picture(&self, au: &[u8], key: bool) {
            self.0.to_spectators(1, au, key);
        }

        /// Any kind of the stream's messages (0: the codec header, 1: a picture).
        pub(crate) fn send(&self, kind: u8, data: &[u8], key: bool) {
            self.0.to_spectators(kind, data, key);
        }

        /// Whether a keyframe was asked of the console since the last look (and forgets it).
        pub(crate) fn took_key_ask(&self) -> bool {
            self.0.want_key.swap(false, Ordering::Relaxed)
        }

        /// The first picture came (the console streams).
        pub(crate) fn set_playing(&self) {
            self.0.playing.store(true, Ordering::Relaxed);
        }

        /// Whether its picture is off on this device.
        pub(crate) fn picture_off(&self) -> bool {
            self.0.picture_off()
        }

        /// The host's page left (no page attached since now).
        pub(crate) fn page_left(&self) {
            *self.0.alone_since.lock().unwrap() = Some(Instant::now());
        }

        /// The engine's round trip to the console, as the session's stats would say it.
        pub(crate) fn console_rtt(&self, ms: f64) {
            *self.0.stats.lock().unwrap() = Some(serde_json::json!({"console_rtt_ms": ms}));
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            *LIVE.lock().unwrap() = None;
        }
    }
}

#[cfg(test)]
mod slot_held_tests {
    use super::*;

    use ps5upload_core::rp_stream::guard::{closed_wait, InitClosed};

    fn closed(n: u32) -> InitClosed {
        InitClosed {
            in_a_row: n,
            wait: closed_wait(n),
        }
    }

    #[test]
    fn a_closed_start_after_our_session_waits_it_out() {
        let v = slot_held_value(Some(Duration::from_secs(10)), closed(1), "x");
        assert_eq!(
            (v["code"].as_str(), v["retry_s"].as_u64()),
            (Some("busy"), Some(15))
        );
        // #720: 157 s after the stop is still our session, and the waits grow.
        let v = slot_held_value(Some(Duration::from_secs(157)), closed(3), "x");
        assert_eq!(
            (v["code"].as_str(), v["retry_s"].as_u64()),
            (Some("busy"), Some(60))
        );
        assert_eq!(v["since_ours_s"], 157);
        // Waited out five times: the PS5 has not let go, and the player says so.
        let v = slot_held_value(Some(Duration::from_secs(400)), closed(HELD_AFTER + 1), "x");
        assert_eq!(v["code"], "held");
        assert!(v["retry_s"].is_null());
        // Long after ours, or never ours: another device.
        let v = slot_held_value(Some(OURS_FOR + Duration::from_secs(1)), closed(1), "x");
        assert_eq!(v["code"], "in_use");
        assert_eq!(slot_held_value(None, closed(1), "x")["code"], "in_use");
        let e = anyhow::anyhow!("{}", ps5upload_core::rp_session::SESSION_INIT_CLOSED);
        assert!(slot_held_status("10.9.9.9", &e).is_some());
        assert!(slot_held_status("10.9.9.9", &anyhow::anyhow!("other")).is_none());
    }

    /// A Start stopped while the PS5 was still waking never had its slot: another device's
    /// session found afterwards is "in use", not ours being let go.
    #[test]
    fn the_pages_stats_say_how_many_pictures_were_skipped_for_it() {
        let s = LiveStats {
            frames: 60,
            video_bytes: 1000,
            ..LiveStats::default()
        };
        let v = stats_for_page(&s, 7);
        assert_eq!(v["frames"], 60);
        assert_eq!(v["video_bytes"], 1000);
        assert_eq!(v["page_skips"], 7);
    }

    #[test]
    fn a_stop_during_the_wake_is_not_remembered_as_our_session() {
        let ended = serde_json::json!({"stage": "ended", "frames": 0});
        assert!(!ended_holding_the_slot(&ended, false));
        assert!(ended_holding_the_slot(&ended, true));
        assert!(ended_holding_the_slot(
            &serde_json::json!({"stage": "error", "code": "lost"}),
            false
        ));
        assert!(!ended_holding_the_slot(
            &serde_json::json!({"stage": "error", "code": "unreachable"}),
            false
        ));
    }

    /// #720 end to end on the engine's side: a session ends (our stop), the app restarts, Start
    /// is closed by the PS5 again and again. Each answer is "busy" with a growing wait (the
    /// player counts down and tries again by itself), never "another device", until five of
    /// them; then "held".
    #[test]
    fn stop_then_start_while_the_ps5_holds_its_slot() {
        let host = "10.250.7.20";
        note_session_ended(host);
        // The restart: what is on disk comes back (the file itself is tested below).
        let codes: Vec<(String, Option<u64>)> = (0..HELD_AFTER + 1)
            .map(|_| {
                let e = anyhow::Error::new(ps5upload_core::rp_stream::guard::closed_answer(host));
                let v = slot_held_status(host, &e).unwrap();
                (
                    v["code"].as_str().unwrap().to_string(),
                    v["retry_s"].as_u64(),
                )
            })
            .collect();
        assert_eq!(
            codes,
            vec![
                ("busy".into(), Some(15)),
                ("busy".into(), Some(30)),
                ("busy".into(), Some(60)),
                ("busy".into(), Some(90)),
                ("busy".into(), Some(120)),
                ("held".into(), None),
            ]
        );
        // Another console, never streamed from here: someone else's session.
        let other = "10.250.7.21";
        let e = anyhow::Error::new(ps5upload_core::rp_stream::guard::closed_answer(other));
        assert_eq!(slot_held_status(other, &e).unwrap()["code"], "in_use");
    }

    #[test]
    fn rp_stream_bitrate_is_auto_or_clamped() {
        assert_eq!(auto_bitrate_kbps(1080), 15_000);
        assert_eq!(auto_bitrate_kbps(720), 10_000);
        // The Settings choices pass as they are.
        for b in [
            3_000, 15_000, 20_000, 30_000, 40_000, 50_000, 75_000, 100_000,
        ] {
            assert_eq!(clamp_bitrate_kbps(b), b);
        }
        assert_eq!(clamp_bitrate_kbps(0), MIN_BITRATE_KBPS);
        assert_eq!(clamp_bitrate_kbps(500), MIN_BITRATE_KBPS);
        assert_eq!(clamp_bitrate_kbps(250_000), MAX_BITRATE_KBPS);
        assert_eq!(clamp_bitrate_kbps(u32::MAX), MAX_BITRATE_KBPS);
    }

    #[test]
    fn the_last_session_survives_a_restart_on_disk() {
        let dir = crate::test_tmp::temp_path(format!("ps5u-rp-slot-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(SLOT_FILE);
        let mut m = std::collections::HashMap::new();
        m.insert("10.0.0.2".to_string(), 1_794_098_553_137u64);
        std::fs::write(&p, serde_json::to_vec(&m).unwrap()).unwrap();
        assert_eq!(read_slot_file(&p), m);
        // Missing or broken: nothing, not an error.
        std::fs::write(&p, b"{not json").unwrap();
        assert!(read_slot_file(&p).is_empty());
        std::fs::remove_file(&p).unwrap();
        assert!(read_slot_file(&p).is_empty());
        std::fs::remove_dir(&dir).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 13.1.52: a player's link falling behind asks the console for a lighter picture for
    /// [`LINK_EASE_FOR`], then lets it raise the picture back.
    #[test]
    fn a_players_link_behind_eases_the_picture_for_a_while() {
        let l = Live::new("192.0.2.9".into(), false, DEFAULT_KEEP_ALIVE);
        let t0 = Instant::now();
        assert!(!link_easing(&l, t0));
        *l.link_behind_at.lock().unwrap() = Some(t0);
        assert!(link_easing(&l, t0 + Duration::from_secs(1)));
        assert!(link_easing(
            &l,
            t0 + LINK_EASE_FOR - Duration::from_millis(1)
        ));
        assert!(!link_easing(&l, t0 + LINK_EASE_FOR));
    }

    /// Only the "another page took the stream" message ends a page: keyboard text or a reason
    /// that reads `moved` does not.
    #[test]
    fn only_the_moved_stage_ends_a_page() {
        assert!(is_moved(&text(serde_json::json!({"stage": "moved"}))));
        assert!(!is_moved(&text(
            serde_json::json!({"keyboard": {"text": "moved"}})
        )));
        assert!(!is_moved(&text(
            serde_json::json!({"stage": "ended", "reason": "moved"})
        )));
        assert!(!is_moved(&Message::Binary(b"\"moved\"".to_vec().into())));
    }

    #[test]
    fn a_session_keeps_and_logs_only_its_first_decoder_events() {
        let mut session = serde_json::json!({"decoder": []});
        for i in 0..DECODER_EVENTS {
            assert!(keep_decoder_event(
                &mut session,
                serde_json::json!({"event": "decode_error", "n": i})
            ));
        }
        assert!(!keep_decoder_event(
            &mut session,
            serde_json::json!({"event": "decode_error"})
        ));
        assert_eq!(session["decoder"].as_array().unwrap().len(), DECODER_EVENTS);
        // A session record without the list keeps nothing.
        assert!(!keep_decoder_event(
            &mut serde_json::json!({}),
            serde_json::json!({"event": "configure"})
        ));
    }

    /// The session id (for a local script) is left out for a request not addressed to
    /// localhost; the rest, which the app reads, stays.
    #[test]
    fn the_session_id_goes_only_to_localhost() {
        let snap = || Some(serde_json::json!({"host": "10.0.0.9", "session": 3, "playing": true}));
        assert_eq!(current_for(snap(), true)["session"], 3);
        let v = current_for(snap(), false);
        assert!(v.get("session").is_none());
        assert_eq!(v["host"], "10.0.0.9");
        assert_eq!(v["playing"], true);
        assert_eq!(current_for(None, false), serde_json::json!({"host": null}));
    }

    #[test]
    fn the_console_asking_for_the_passcode_reaches_the_page_and_back() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        let (vtx, _vrx) = mpsc::channel(8);
        let (ctx, mut crx) = mpsc::channel(8);
        let id = live.attach(vtx, ctx, false);
        let next_text = |rx: &mut mpsc::Receiver<Message>| loop {
            match rx.try_recv() {
                Ok(Message::Text(t)) => {
                    break serde_json::from_str::<serde_json::Value>(t.as_str()).unwrap()
                }
                Ok(_) => continue,
                Err(e) => panic!("no status: {e}"),
            }
        };
        // Nothing is taken before the console asks.
        assert!(!live.answer_passcode(id, Passcode::Digits("1234".into())));
        // A watcher (watch party): it never gets the prompt.
        let (stx, mut srx) = mpsc::channel(8);
        live.spectators.lock().unwrap().push(Spectator {
            need_key: true,
            ..Spectator::watcher(77, stx)
        });
        let mut sink = Sink {
            live: Arc::new(live),
            t0: Instant::now(),
        };
        assert_eq!(sink.live.snapshot()["passcode"], false);
        sink.passcode_needed(false);
        // Phones and watchers see only that the console waits (pad_link sends the snapshot).
        assert_eq!(sink.live.snapshot()["passcode"], true);
        let v = next_text(&mut crx);
        assert_eq!(v["stage"], "passcode");
        assert_eq!(v["retry"], false);
        assert_eq!(v["wait_s"], PASSCODE_WAIT.as_secs());
        assert!(srx.try_recv().is_err(), "a watcher was asked");
        // Nor can it answer.
        assert!(!sink
            .live
            .answer_passcode(77, Passcode::Digits("1234".into())));
        assert!(sink.passcode().is_none());
        // Not four digits, or from another page: ignored.
        assert!(!sink.live.answer_passcode(id, Passcode::Digits("12".into())));
        assert!(!sink
            .live
            .answer_passcode(id + 1, Passcode::Digits("1234".into())));
        // A ClientMsg carries it; the answer goes to the stream thread once.
        let m: ClientMsg = serde_json::from_str(r#"{"passcode":"1234"}"#).unwrap();
        assert!(!format!("{:?}", m.passcode).contains("1234"));
        assert!(sink
            .live
            .answer_passcode(id, Passcode::Digits(m.passcode.unwrap().0)));
        assert!(matches!(sink.passcode(), Some(Passcode::Digits(d)) if d == "1234"));
        assert!(sink.passcode().is_none());
        // Wrong: asked again, and a page attaching meanwhile is asked too.
        sink.passcode_needed(true);
        assert_eq!(next_text(&mut crx)["retry"], true);
        let (vtx2, _vrx2) = mpsc::channel(8);
        let (ctx2, mut crx2) = mpsc::channel(8);
        let id2 = sink.live.attach(vtx2, ctx2, false);
        assert_eq!(next_text(&mut crx2)["stage"], "passcode");
        let m: ClientMsg = serde_json::from_str(r#"{"passcode_cancel":true}"#).unwrap();
        assert!(m.passcode_cancel);
        assert!(sink.live.answer_passcode(id2, Passcode::Cancel));
        assert!(matches!(sink.passcode(), Some(Passcode::Cancel)));
    }

    /// One page attached to a session, as the stream thread feeds it.
    fn pic_page(live: &Arc<Live>) -> (u64, mpsc::Receiver<Message>, mpsc::Receiver<Message>) {
        let (vtx, vrx) = mpsc::channel(8);
        let (ctx, crx) = mpsc::channel(64);
        (live.attach(vtx, ctx, false), vrx, crx)
    }

    fn take_all(rx: &mut mpsc::Receiver<Message>) -> Vec<Message> {
        std::iter::from_fn(|| rx.try_recv().ok()).collect()
    }

    fn bin_kinds(m: &[Message]) -> Vec<u8> {
        m.iter()
            .filter_map(|m| match m {
                Message::Binary(b) => b.first().copied(),
                _ => None,
            })
            .collect()
    }

    fn says_picture(m: &[Message], on: bool) -> bool {
        m.iter().any(|m| {
            matches!(m, Message::Text(t)
                if serde_json::from_str::<serde_json::Value>(t.as_str()).is_ok_and(|v| v["picture"] == on))
        })
    }

    // H.264: an IDR slice and a plain slice.
    const PIC_KEY: &[u8] = &[0, 0, 1, 0x65, 1];
    const PIC_DELTA: &[u8] = &[0, 0, 1, 0x41, 1];

    #[test]
    fn a_guest_on_the_stream_controller_keeps_the_page_off_it() {
        let l = Live::new("10.0.0.7".into(), false, Duration::from_secs(60));
        l.playing.store(true, Ordering::Relaxed);
        // (No phone linked: the link is engine-wide, so its tests' phones are kept out of this.)
        assert!(!l.seat_free_given(false), "the page uses it");
        assert!(l.page_pad_open());
        l.set_picture(false);
        assert!(l.seat_free_given(false), "the picture is off: it sits idle");

        l.set_guest_seat(Some(7));
        assert!(!l.seat_free(), "one guest has it");
        let cross = ControllerState {
            buttons: 1,
            ..Default::default()
        };
        l.push_guest_pad(7, Some(cross));
        assert_eq!(l.pad.lock().unwrap().back().map(|p| p.buttons), Some(1));

        assert!(!l.page_pad_open());

        // The picture back on: the host's controller plays again at once (#720), and what the
        // guest held is let go.
        l.set_picture(true);
        assert!(
            l.page_pad_open(),
            "picture back: the stream's controller is the host's"
        );
        assert!(!l.seat_held());
        assert_eq!(
            l.pad.lock().unwrap().back().map(|p| p.buttons),
            Some(0),
            "what they held is let go"
        );
    }

    #[test]
    fn a_passed_controller_keeps_the_page_off_it_with_the_picture_on() {
        let l = Live::new("10.0.0.8".into(), false, Duration::from_secs(60));
        l.playing.store(true, Ordering::Relaxed);
        let pressed = |b: u32| ControllerState {
            buttons: b,
            ..Default::default()
        };
        let last = |l: &Live| l.pad.lock().unwrap().back().map(|p| p.buttons);
        // The host plays and holds a button, then passes the controller and keeps watching.
        l.push_pad(PAGE_SOURCE, Some(pressed(2)));
        assert!(!l.pass_seat(0), "nobody to pass it to");
        assert!(l.pass_seat(7));
        assert!(l.seat_passed());
        assert_eq!(last(&l), Some(0), "what the host held is let go");
        assert!(
            !l.page_pad_open(),
            "the host's controller no longer drives it"
        );
        assert!(
            l.seat_kept_given(false),
            "the picture is on, and it stays theirs"
        );
        assert!(!l.seat_kept_given(true), "a phone playing takes it back");
        l.push_guest_pad(7, Some(pressed(1)));
        assert_eq!(last(&l), Some(1), "the friend plays");
        // The picture on again (the page asks it at any time) does not take it back.
        l.set_picture(true);
        assert!(l.seat_held() && l.seat_passed());
        assert!(!l.pass_seat(8), "one at a time");

        // Take back: the host's controller plays at once.
        l.set_guest_seat(None);
        assert!(!l.seat_passed() && !l.seat_held());
        assert!(l.page_pad_open());
        assert_eq!(last(&l), Some(0), "what the friend held is let go");
        // A plain hand-over later (picture off) is not a pass.
        l.set_picture(false);
        l.set_guest_seat(Some(9));
        assert!(!l.seat_passed());
        l.set_picture(true);
        assert!(
            !l.seat_held(),
            "the picture on takes a plain hand-over back"
        );
    }

    /// "Play as me": the host on another device of theirs and the host's own controller here both
    /// drive Player 1 (nobody is locked out); a friend never gets or keeps the seat meanwhile;
    /// the end lets go of what the owner held, and their late input never lands.
    #[test]
    fn the_owner_and_the_host_page_both_drive_player_one() {
        let l = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        l.playing.store(true, Ordering::Relaxed);
        let pressed = |b: u32| ControllerState {
            buttons: b,
            ..Default::default()
        };
        let last = |l: &Live| l.pad.lock().unwrap().back().map(|p| p.buttons);
        l.push_pad(PAGE_SOURCE, Some(pressed(1)));
        l.set_owner(Some(9));
        l.push_owner_pad(9, Some(pressed(2)));
        assert_eq!(
            last(&l),
            Some(3),
            "both the page and the owner reach the console"
        );
        assert!(l.page_pad_open(), "the host's own controller still counts");
        l.push_owner_pad(8, Some(pressed(4)));
        assert_eq!(last(&l), Some(3), "only the owner the session knows");

        // A friend never gets the stream's controller while the owner plays, picture off or not.
        l.set_picture(false);
        assert!(!l.seat_free_given(false));
        assert!(!l.seat_kept_given(false));

        // Ended (or dropped): what they held is let go at once; late input is dropped.
        l.push_pad(PAGE_SOURCE, Some(pressed(1)));
        l.set_owner(None);
        assert!(!l.sources.contains(OWNER_SOURCE));
        l.push_owner_pad(9, Some(pressed(2)));
        assert!(
            !l.sources.contains(OWNER_SOURCE),
            "an ended owner's late input never lands"
        );
        assert!(
            !l.stop.load(Ordering::Relaxed),
            "the host's session goes on"
        );

        // A friend on the stream's controller gives it back when the owner presses something.
        l.set_guest_seat(Some(7));
        l.set_owner(Some(9));
        l.push_owner_pad(9, Some(pressed(2)));
        assert!(
            !l.seat_held(),
            "the owner's input takes Player 1 back from a friend"
        );
        assert_eq!(source_label(OWNER_SOURCE), "owner");
    }

    #[test]
    fn a_kicked_guests_late_input_never_lands_on_the_stream_controller() {
        let l = Live::new("ps5-test".into(), false, Duration::from_secs(60));
        l.playing.store(true, Ordering::Relaxed);
        l.set_picture(false);
        let pressed = |b: u32| ControllerState {
            buttons: b,
            ..Default::default()
        };
        let last = |l: &Live| l.pad.lock().unwrap().back().map(|p| p.buttons);
        l.set_guest_seat(Some(7));
        l.push_guest_pad(7, Some(pressed(1)));
        assert_eq!(last(&l), Some(1), "the guest who has it plays");

        // Kicked: their seat is let go, then input already on its way arrives.
        l.set_guest_seat(None);
        assert_eq!(last(&l), Some(0));
        l.push_guest_pad(7, Some(pressed(2)));
        assert_eq!(last(&l), Some(0), "a kicked guest's late input is dropped");
        assert!(!l.sources.contains(GUEST_SEAT_SOURCE));
        assert!(
            l.seat_free_given(false),
            "nothing is held: the seat is free again"
        );

        // The next guest has it: the one before still cannot reach it.
        l.set_guest_seat(Some(8));
        l.push_guest_pad(7, Some(pressed(4)));
        assert_eq!(last(&l), Some(0), "not the one before's");
        l.push_guest_pad(8, Some(pressed(8)));
        assert_eq!(last(&l), Some(8));
        // Handed straight to another guest: what the one before held is let go.
        l.set_guest_seat(Some(9));
        assert_eq!(last(&l), Some(0));
        l.push_guest_pad(8, None);
        l.push_guest_pad(0, Some(pressed(16)));
        assert_eq!(last(&l), Some(0), "nobody has id 0");
    }

    #[test]
    fn a_linked_phone_is_someone_using_the_stream_controller() {
        let l = Live::new("10.0.0.7".into(), false, Duration::from_secs(60));
        l.set_picture(false);
        l.push_pad(1, Some(ControllerState::default()));
        assert!(!l.seat_free_given(false));
        l.push_pad(1, None);
        assert!(l.seat_free_given(false));
        // A linked phone that went quiet a moment (its pad let go) still plays on it (#720).
        assert!(!l.seat_free_given(true));
        assert!(l.seat_kept_given(false));
        assert!(
            !l.seat_kept_given(true),
            "a phone playing takes it back from a guest"
        );
        l.set_picture(true);
        assert!(!l.seat_kept_given(false), "so does the picture back on");
    }

    #[test]
    fn picture_off_stops_the_page_and_nobody_else() {
        let live = Arc::new(Live::new("10.0.0.9".into(), false, Duration::from_secs(60)));
        let (id, mut video, mut ctl) = pic_page(&live);
        // A guest (watcher), and a reader of the live feed's source: the replay window.
        let (stx, mut guest) = mpsc::channel(32);
        live.spectators
            .lock()
            .unwrap()
            .push(Spectator::watcher(1, stx));
        live.set_replay(Some(15));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        sink.video(b"hdr", true);
        sink.audio(b"ahdr", true);
        sink.video(PIC_KEY, false);
        assert_eq!(take_all(&mut video).len(), 1);
        assert_eq!(bin_kinds(&take_all(&mut ctl)), vec![0, 3]);
        take_all(&mut guest);

        // A pad held down lets go; off, the page's pad goes nowhere.
        let held = ControllerState {
            buttons: 1,
            ..Default::default()
        };
        live.playing.store(true, Ordering::Relaxed);
        live.push_pad(PAGE_SOURCE, Some(held));
        live.want_key.store(false, Ordering::Relaxed);
        live.set_picture(false);
        assert_eq!(live.sources.set(u64::MAX - 1, None).buttons, 0);
        assert!(says_picture(&take_all(&mut ctl), false));
        assert_eq!(live.snapshot()["picture"], false);
        assert!(!live.want_key.swap(false, Ordering::Relaxed));

        sink.video(b"hdr2", true);
        sink.video(PIC_KEY, false);
        sink.video(PIC_DELTA, false);
        sink.audio(b"opus", false);
        sink.haptics(b"pcm");
        sink.rumble(1, 2);
        assert!(take_all(&mut video).is_empty(), "video reached a page off");
        assert!(take_all(&mut ctl).is_empty(), "media reached a page off");
        // Everyone else got all of it.
        assert_eq!(bin_kinds(&take_all(&mut guest)), vec![0, 1, 1, 4]);
        assert!(live.replay_parts().is_some());
        // The session is still the page's: not detached, nothing asked of the console.
        assert!(live.is_viewer(id));
        assert!(!live.alone_too_long());
    }

    #[test]
    fn turning_the_picture_back_on_needs_no_restart() {
        let live = Arc::new(Live::new("10.0.0.9".into(), false, Duration::from_secs(60)));
        let (_id, mut video, mut ctl) = pic_page(&live);
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        sink.video(b"hdr", true);
        sink.audio(b"ahdr", true);
        live.set_picture(false);
        // New headers while it is off are the ones it gets.
        sink.video(b"hdr2", true);
        take_all(&mut ctl);
        take_all(&mut video);
        live.want_key.store(false, Ordering::Relaxed);

        live.set_picture(true);
        let got = take_all(&mut ctl);
        assert!(says_picture(&got, true));
        assert_eq!(bin_kinds(&got), vec![0, 3]);
        let hdr = got
            .iter()
            .find_map(|m| match m {
                Message::Binary(b) if b[0] == 0 => Some(b[1..].to_vec()),
                _ => None,
            })
            .unwrap();
        assert_eq!(hdr, b"hdr2");
        assert!(live.want_key.load(Ordering::Relaxed), "no keyframe asked");
        // Only from the next keyframe on.
        sink.video(PIC_DELTA, false);
        assert!(take_all(&mut video).is_empty());
        sink.video(PIC_KEY, false);
        sink.video(PIC_DELTA, false);
        assert_eq!(take_all(&mut video).len(), 2);
        // Asked again while on: nothing changes.
        live.want_key.store(false, Ordering::Relaxed);
        live.set_picture(true);
        assert!(!live.want_key.load(Ordering::Relaxed));
    }

    #[test]
    fn a_page_joining_a_session_with_the_picture_off_is_told_and_gets_nothing() {
        let live = Arc::new(Live::new("10.0.0.9".into(), false, Duration::from_secs(60)));
        *live.video_header.lock().unwrap() = Some(b"hdr".to_vec());
        live.playing.store(true, Ordering::Relaxed);
        live.set_picture(false);
        let (_id, _video, mut ctl) = pic_page(&live);
        let got = take_all(&mut ctl);
        assert!(says_picture(&got, false));
        assert!(bin_kinds(&got).is_empty());
        assert!(got
            .iter()
            .any(|m| matches!(m, Message::Text(t) if t.as_str().contains("first_frame"))));
        assert!(!live.want_key.load(Ordering::Relaxed));
    }

    #[test]
    fn with_no_page_the_wait_runs_out_unless_the_picture_is_off_for_a_reason() {
        // Another test's Go live run may be under way (it is process-wide), so what Go live says
        // is left out of the first part; Play Together is per console.
        let live = Arc::new(Live::new(
            "10.0.77.1".into(),
            false,
            Duration::from_millis(0),
        ));
        assert!(!live.wait_ran_out());
        *live.alone_since.lock().unwrap() = Some(Instant::now() - Duration::from_secs(5));
        assert!(live.wait_ran_out());
        // Picture on: nothing holds it, whoever needs the stream.
        assert!(!live.held_without_page());
        assert!(live.alone_too_long());
        // Off, with friends invited: it waits. On again: the window applies as ever.
        crate::join::test_open_party("10.0.77.1");
        assert!(crate::join::needs_session("10.0.77.1"));
        live.set_picture(false);
        assert!(live.held_without_page());
        assert!(!live.alone_too_long());
        live.set_picture(true);
        assert!(live.alone_too_long());
        crate::join::test_close_party("10.0.77.1");
        assert!(!crate::join::needs_session("10.0.77.1"));
    }

    /// Friends playing hold a page-less session, picture on or off, for up to HOST_AWAY_MAX since
    /// the host's last page left; then it ends as any page-less session does.
    #[test]
    fn friends_playing_hold_the_session_for_up_to_four_hours() {
        // (A Go live test's run would hold this session too.)
        let _turn = LIVE_TEST_LOCK.blocking_lock();
        let host = "10.0.77.3";
        let live = Arc::new(Live::new(host.into(), false, Duration::from_millis(0)));
        *live.alone_since.lock().unwrap() = Some(Instant::now() - Duration::from_secs(5));
        assert!(live.alone_too_long(), "nobody in: ends as ever");
        crate::join::test_party_with_guest(host, "Mia");
        assert!(crate::join::needs_session(host));
        // Picture on (the host's device was showing it), and off: held either way.
        assert!(!live.picture_off());
        assert!(live.held_without_page());
        assert!(!live.alone_too_long());
        live.set_picture(false);
        assert!(!live.alone_too_long());
        live.set_picture(true);
        // Just under the cap: still held. Past it: ends, picture on or off.
        *live.alone_since.lock().unwrap() =
            Some(Instant::now() - (HOST_AWAY_MAX - Duration::from_secs(60)));
        assert!(!live.alone_too_long());
        *live.alone_since.lock().unwrap() =
            Some(Instant::now() - (HOST_AWAY_MAX + Duration::from_secs(1)));
        assert!(live.alone_too_long());
        live.set_picture(false);
        assert!(live.alone_too_long());
        crate::join::test_close_party(host);
    }

    /// "Server shutting down" while a Play Together guest was being asked who is using their pad:
    /// the end names their player for the page. Any other end, or no guest picking, names nobody.
    #[test]
    fn a_takeover_while_a_guest_picks_names_the_guest() {
        let host = "10.0.77.9";
        let ended = |reason: &str| serde_json::json!({"stage": "ended", "reason": reason});
        let mut e = ended(TAKEN_OVER);
        note_guest_pick(host, &mut e);
        assert!(e["guest_picked"].is_null(), "no Play Together: nobody");
        crate::join::test_party_with_picking_guest(host);
        let mut other = ended("Remote Play ended");
        note_guest_pick(host, &mut other);
        assert!(other["guest_picked"].is_null(), "another reason: nobody");
        let mut e = ended(TAKEN_OVER);
        note_guest_pick(host, &mut e);
        assert_eq!(e["guest_picked"], 2);
        crate::join::test_close_party(host);
    }

    /// A takeover with no guest picking asks who is in front; any other end, or one a guest
    /// explains, does not ask at all.
    #[test]
    fn a_takeover_names_the_streams_own_user_when_it_is_in_front() {
        use crate::rp_user_watch::SameUser;
        let host = "10.0.77.10";
        let ended = |reason: &str| serde_json::json!({"stage": "ended", "reason": reason});
        let mut e = ended(TAKEN_OVER);
        note_same_user(host, &mut e, |_| Some(SameUser::Picked));
        assert_eq!(e["same_user"], "picked");
        let mut e = ended(TAKEN_OVER);
        note_same_user(host, &mut e, |_| Some(SameUser::InFront));
        assert_eq!(e["same_user"], "in_front");
        let mut e = ended(TAKEN_OVER);
        note_same_user(host, &mut e, |_| None);
        assert!(e["same_user"].is_null(), "another user in front: nothing");
        let mut other = ended("Remote Play ended");
        note_same_user(host, &mut other, |_| panic!("asked for another end"));
        assert!(other["same_user"].is_null());
        let mut guest = ended(TAKEN_OVER);
        guest["guest_picked"] = 2.into();
        note_same_user(host, &mut guest, |_| {
            panic!("asked although a guest explains it")
        });
        assert!(guest["same_user"].is_null());
        let mut err = serde_json::json!({"stage": "error", "reason": TAKEN_OVER});
        note_same_user(host, &mut err, |_| panic!("asked for an error"));
    }

    #[test]
    fn the_start_carries_the_paired_account_when_the_page_sends_it() {
        let s: StartReq = serde_json::from_str(
            r#"{"host":"h","regist_key":"","rp_key":"","account_id":"AAAAAAAAAAE="}"#,
        )
        .unwrap();
        assert_eq!(s.account_id.as_deref(), Some("AAAAAAAAAAE="));
        let s: StartReq =
            serde_json::from_str(r#"{"host":"h","regist_key":"","rp_key":""}"#).unwrap();
        assert_eq!(s.account_id, None);
    }

    #[test]
    fn the_start_and_later_messages_read_the_picture_switch() {
        let m: ClientMsg = serde_json::from_str(r#"{"picture":false}"#).unwrap();
        assert_eq!(m.picture, Some(false));
        let s: StartReq =
            serde_json::from_str(r#"{"host":"h","regist_key":"","rp_key":"","picture":false}"#)
                .unwrap();
        assert_eq!(s.picture, Some(false));
        let s: StartReq =
            serde_json::from_str(r#"{"host":"h","regist_key":"","rp_key":""}"#).unwrap();
        assert_eq!(s.picture, None);
    }

    #[test]
    fn passcode_endings_have_their_own_codes() {
        let code = |t: &str| error_status(&anyhow::anyhow!(t.to_string()))["code"].clone();
        assert_eq!(code(PASSCODE_CANCELLED), "passcode_cancelled");
        assert_eq!(code(PASSCODE_TIMEOUT), "passcode_timeout");
        assert_eq!(code(PASSCODE_CONSOLE_GAVE_UP), "passcode_timeout");
        assert_eq!(code(PASSCODE_TOO_MANY), "passcode_too_many");
    }

    /// #720: the console took the session and never sent its session id (the reporter's words,
    /// then with what it did send): its own code, not "other".
    #[test]
    fn a_console_that_never_sends_its_session_id_has_its_own_code() {
        let code = |t: &str| error_status(&anyhow::anyhow!(t.to_string()))["code"].clone();
        assert_eq!(
            code("the console never sent a session id over ctrl"),
            "no_session_id"
        );
        assert_eq!(
            code(&format!("{CTRL_NO_SESSION_ID} (heard: 0x00fe x3)")),
            "no_session_id"
        );
        assert_eq!(
            code(&format!("{CTRL_CLOSED_BEFORE_SESSION_ID} (heard: nothing)")),
            "no_session_id"
        );
    }

    #[test]
    fn watchers_start_at_a_keyframe_and_a_slow_one_skips_ahead() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        let (fast_tx, mut fast) = mpsc::channel(8);
        let (slow_tx, mut slow) = mpsc::channel(1);
        live.spectators.lock().unwrap().extend([
            Spectator::watcher(1, fast_tx),
            Spectator::watcher(2, slow_tx),
        ]);
        // A delta frame before any keyframe is useless to a new watcher: not sent.
        live.to_spectators(1, b"delta", false);
        assert!(fast.try_recv().is_err());
        // The keyframe goes to both; the slow one's queue is now full.
        live.to_spectators(1, b"key", true);
        assert!(fast.try_recv().is_ok());
        // Sound goes along; the full one just misses it.
        live.to_spectators(4, b"opus", false);
        assert!(fast.try_recv().is_ok());
        // The next frame overflows the slow one: it waits for a keyframe, one is asked for, and
        // the fast one is not held back.
        live.want_key.store(false, Ordering::Relaxed);
        let later = Instant::now() + GUEST_KEY_GAP * 2;
        live.to_spectators_at(1, b"delta2", false, later);
        assert!(fast.try_recv().is_ok());
        assert!(live.spectators.lock().unwrap()[1].need_key);
        assert!(live.want_key.load(Ordering::Relaxed));
        let _ = slow.try_recv(); // the keyframe it had
        live.to_spectators(1, b"delta3", false);
        assert!(slow.try_recv().is_err());
        live.to_spectators(1, b"key2", true);
        assert!(slow.try_recv().is_ok());
    }

    #[test]
    fn a_player_has_a_shallow_picture_queue_that_skips_to_a_keyframe() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        *live.video_header.lock().unwrap() = Some(b"hdr".to_vec());
        let (tx, mut other) = mpsc::channel(SPECTATOR_QUEUE);
        let (vtx, mut video) = mpsc::channel(2);
        let skipped = Arc::new(AtomicU64::new(0));
        live.add_spectator(
            Spectator {
                video: Some(vtx.clone()),
                skipped: Some(skipped.clone()),
                ..Spectator::watcher(7, tx)
            },
            Some(&vtx),
        );
        // the header waits on the video queue, the rest on the other
        assert_eq!(kinds(&mut video), vec!["bin0"]);
        assert!(kinds(&mut other)[0].contains("watch"));
        live.to_spectators(1, b"delta", false);
        assert!(video.try_recv().is_err(), "no picture before a keyframe");
        live.to_spectators(1, b"key", true);
        live.to_spectators(4, b"opus", false);
        live.to_spectators(1, b"d1", false);
        // full (2): the next picture is skipped, counted, and a keyframe asked for
        live.want_key.store(false, Ordering::Relaxed);
        live.to_spectators_at(1, b"d2", false, Instant::now() + GUEST_KEY_GAP * 2);
        assert_eq!(skipped.load(Ordering::Relaxed), 1);
        assert!(live.want_key.load(Ordering::Relaxed));
        assert_eq!(kinds(&mut video), vec!["bin1", "bin1"]);
        assert_eq!(
            kinds(&mut other),
            vec!["bin4"],
            "sound is not held up by pictures"
        );
        live.to_spectators(1, b"d3", false);
        assert!(video.try_recv().is_err());
        // a header that did not fit goes again ahead of the next keyframe
        let _ = vtx.try_send(Message::Binary(Bytes::from_static(b"x")));
        let _ = vtx.try_send(Message::Binary(Bytes::from_static(b"x")));
        live.to_spectators(0, b"hdr2", false);
        let _ = kinds(&mut video);
        *live.video_header.lock().unwrap() = Some(b"hdr2".to_vec());
        live.to_spectators(1, b"key2", true);
        assert_eq!(kinds(&mut video), vec!["bin0", "bin1"]);
    }

    /// A Play Room guest's feed as `add_player` makes it (a viewer when `watch.on`): its video
    /// queue of `depth`, its other queue, its skip count.
    fn room_guest(
        live: &Live,
        id: u64,
        depth: usize,
        watch: &Arc<WatchOnly>,
    ) -> (
        mpsc::Receiver<Message>,
        mpsc::Receiver<Message>,
        Arc<AtomicU64>,
    ) {
        let (tx, other) = mpsc::channel(SPECTATOR_QUEUE);
        let (vtx, video) = mpsc::channel(depth);
        let skipped = Arc::new(AtomicU64::new(0));
        live.add_spectator(
            Spectator {
                video: Some(vtx.clone()),
                skipped: Some(skipped.clone()),
                watch: Some(watch.clone()),
                ..Spectator::watcher(id, tx)
            },
            Some(&vtx),
        );
        (video, other, skipped)
    }

    fn viewer_role() -> Arc<WatchOnly> {
        let w = Arc::new(WatchOnly::default());
        w.on.store(true, Ordering::Relaxed);
        w
    }

    /// Rule 2: a viewer never causes a keyframe by joining, by asking or by falling behind. Only
    /// when none came for VIEWER_KEY_WAIT is one asked for, for all waiting viewers together,
    /// and never more than one per VIEWER_KEY_GAP for every viewer there is.
    #[test]
    fn a_viewer_waits_for_a_keyframe_and_all_viewers_share_one_rare_ask() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        *live.video_header.lock().unwrap() = Some(b"hdr".to_vec());
        let t0 = Instant::now();
        let asked = |live: &Live| live.want_key.swap(false, Ordering::Relaxed);

        // A player joining asks (as before); a viewer joining does not.
        let player_role = Arc::new(WatchOnly::default());
        let (mut pv, _po, _) = room_guest(&live, 1, 6, &player_role);
        assert!(asked(&live), "a player starts with a keyframe ask");
        let a_role = viewer_role();
        let (mut av, _ao, _) = room_guest(&live, 2, 6, &a_role);
        assert!(!asked(&live), "a viewer joining asks for nothing");
        // The keyframe the player asked for comes: the viewer starts at it too.
        live.to_spectators_at(1, b"key", true, t0);
        assert_eq!(kinds(&mut pv), vec!["bin0", "bin1"]);
        assert_eq!(kinds(&mut av), vec!["bin0", "bin1"]);

        // Two more viewers join later; pictures go on with no keyframe. Neither their joining,
        // nor their own asks, nor waiting under the bound asks the console for anything.
        let b_role = viewer_role();
        let (mut bv, _bo, _) = room_guest(&live, 3, 6, &b_role);
        let c_role = viewer_role();
        let (mut cv, _co, _) = room_guest(&live, 4, 6, &c_role);
        let t1 = t0 + Duration::from_secs(20);
        live.to_spectators_at(1, b"d", false, t1);
        live.guest_key_ask(3, t1);
        live.guest_key_ask(4, t1 + Duration::from_millis(10));
        live.to_spectators_at(
            1,
            b"d",
            false,
            t1 + VIEWER_KEY_WAIT - Duration::from_millis(1),
        );
        assert!(!asked(&live), "nothing asked while the wait runs");
        assert_eq!(live.viewer_key_asks.load(Ordering::Relaxed), 0);
        // The bound passed with no keyframe: one ask, for both of them.
        live.to_spectators_at(1, b"d", false, t1 + VIEWER_KEY_WAIT);
        assert!(asked(&live), "one shared ask after the wait");
        assert_eq!(live.viewer_key_asks.load(Ordering::Relaxed), 1);
        // It has not come yet: nothing more is asked, whoever waits and however long under the gap.
        for ms in [100u64, 1000, 5000, 9000] {
            live.to_spectators_at(
                1,
                b"d",
                false,
                t1 + VIEWER_KEY_WAIT + Duration::from_millis(ms),
            );
            live.guest_key_ask(3, t1 + VIEWER_KEY_WAIT + Duration::from_millis(ms));
            let _ = (kinds(&mut pv), kinds(&mut av)); // those two keep up
        }
        assert!(
            !asked(&live),
            "at most one per VIEWER_KEY_GAP for all viewers"
        );
        assert_eq!(live.viewer_key_asks.load(Ordering::Relaxed), 1);
        // Still none after the whole gap: one more, and only one.
        live.to_spectators_at(1, b"d", false, t1 + VIEWER_KEY_WAIT + VIEWER_KEY_GAP);
        assert!(asked(&live));
        assert_eq!(live.viewer_key_asks.load(Ordering::Relaxed), 2);
        // The keyframe: both start at it (their header first), and the wait is over.
        let t2 = t1 + VIEWER_KEY_WAIT + VIEWER_KEY_GAP + Duration::from_millis(200);
        let _ = (kinds(&mut pv), kinds(&mut av));
        live.to_spectators_at(1, b"key2", true, t2);
        assert_eq!(kinds(&mut bv), vec!["bin0", "bin1"]);
        assert_eq!(kinds(&mut cv), vec!["bin0", "bin1"]);
        live.to_spectators_at(1, b"d", false, t2 + Duration::from_secs(60));
        assert!(!asked(&live), "nobody waits: nothing is asked");

        // A viewer that falls behind is skipped ahead and waits like a new one: no ask at the
        // skip (a player's skip asks at once), then the shared ask after the bound.
        let t3 = t2 + Duration::from_secs(120);
        let _ = (
            kinds(&mut pv),
            kinds(&mut av),
            kinds(&mut bv),
            kinds(&mut cv),
        );
        for i in 0..7u64 {
            live.to_spectators_at(1, b"d", false, t3 + Duration::from_millis(i));
            let _ = (kinds(&mut pv), kinds(&mut av), kinds(&mut cv)); // b's queue is not read
        }
        assert!(live.spectators.lock().unwrap()[2].need_key, "b was skipped");
        assert!(!asked(&live), "a viewer's skip asks for nothing");
        live.to_spectators_at(
            1,
            b"d",
            false,
            t3 + VIEWER_KEY_WAIT + Duration::from_millis(10),
        );
        assert!(asked(&live));
        assert_eq!(live.viewer_key_asks.load(Ordering::Relaxed), 3);
        // A player's own ask right after is the same keyframe, not a second one…
        live.guest_key_ask(1, t3 + VIEWER_KEY_WAIT + Duration::from_millis(500));
        assert!(
            !asked(&live),
            "the keyframe on its way serves the player too"
        );
        // …and a player who needs one later is asked for as ever (viewers never hold that up).
        live.guest_key_ask(1, t3 + VIEWER_KEY_WAIT + GUEST_KEY_GAP * 2);
        assert!(asked(&live));
        // (The stalled viewer leaves and the keyframe comes: nobody waits any more.)
        live.spectators.lock().unwrap().retain(|s| s.id != 3);
        live.to_spectators_at(1, b"key3", true, t3 + Duration::from_secs(10));
        let _ = (kinds(&mut pv), kinds(&mut av), kinds(&mut cv));
        live.want_key.store(false, Ordering::Relaxed);
        // A viewer does not wait for one a player just asked for.
        let t4 = t3 + Duration::from_secs(300);
        let d_role = viewer_role();
        let (_dv, _do, _) = room_guest(&live, 5, 6, &d_role);
        live.to_spectators_at(1, b"d", false, t4);
        live.guest_key_ask(1, t4 + VIEWER_KEY_WAIT - Duration::from_millis(500));
        assert!(asked(&live), "the player's ask");
        live.to_spectators_at(1, b"d", false, t4 + VIEWER_KEY_WAIT);
        assert!(!asked(&live), "a keyframe is already on its way");
        assert_eq!(live.viewer_key_asks.load(Ordering::Relaxed), 3);
    }

    /// Rule 1: a viewer whose connection stalls fills only its own queue. Every player's picture
    /// still goes out the moment it comes, in order, and nothing is asked of the console.
    #[test]
    fn a_stalled_viewer_never_holds_up_a_player() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        *live.video_header.lock().unwrap() = Some(b"hdr".to_vec());
        let player_role = Arc::new(WatchOnly::default());
        let (mut pv, mut po, p_skipped) = room_guest(&live, 1, 6, &player_role);
        let stalled = viewer_role();
        // Never read from: a viewer on a dead link.
        let (_sv, _so, s_skipped) = room_guest(&live, 2, VIEWER_QUEUE, &stalled);
        let t0 = Instant::now();
        live.to_spectators_at(1, b"key", true, t0);
        assert_eq!(kinds(&mut pv), vec!["bin0", "bin1"]);
        live.want_key.store(false, Ordering::Relaxed);
        let started = Instant::now();
        let mut slowest = Duration::ZERO;
        // Ten seconds of a 60 fps stream, with sound; within the viewers' wait, so that not even
        // their shared ask is due.
        for i in 0..600u64 {
            let at = t0 + Duration::from_millis(i * 4);
            let one = Instant::now();
            live.to_spectators_at(1, &i.to_le_bytes(), false, at);
            live.to_spectators_at(4, b"opus", false, at);
            slowest = slowest.max(one.elapsed());
            // The player's picture and sound are there at once, this very one.
            match pv.try_recv() {
                Ok(Message::Binary(b)) => assert_eq!(&b[1..], i.to_le_bytes(), "in order"),
                other => panic!("picture {i} did not reach the player: {other:?}"),
            }
            assert!(po.try_recv().is_ok(), "sound {i} reached the player");
        }
        assert_eq!(
            p_skipped.load(Ordering::Relaxed),
            0,
            "the player skipped none"
        );
        assert!(
            s_skipped.load(Ordering::Relaxed) >= 1,
            "the stalled viewer was skipped ahead"
        );
        assert!(
            !live.want_key.load(Ordering::Relaxed),
            "nothing asked of the console for it"
        );
        // Handing a picture to everyone never waits on anyone (try_send only): 1,200 sends with a
        // full viewer queue take well under a second in all, and no single one stands out.
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        assert!(slowest < Duration::from_millis(250), "{slowest:?}");
    }

    /// Rule 3's lever: a paused viewer gets no picture and no sound; resumed, it starts at the
    /// next keyframe with the codec header again, as a new viewer would (and asks for nothing).
    #[test]
    fn a_paused_viewer_gets_nothing_and_starts_again_at_a_keyframe() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        *live.video_header.lock().unwrap() = Some(b"hdr".to_vec());
        let role = viewer_role();
        let (mut v, mut o, skipped) = room_guest(&live, 2, 6, &role);
        let t0 = Instant::now();
        live.to_spectators_at(1, b"key", true, t0);
        assert_eq!(kinds(&mut v), vec!["bin0", "bin1"]);
        let _ = kinds(&mut o);
        live.want_key.store(false, Ordering::Relaxed);
        role.paused.store(true, Ordering::Relaxed);
        for i in 0..50u64 {
            let at = t0 + Duration::from_millis(100 * i);
            live.to_spectators_at(1, b"d", false, at);
            live.to_spectators_at(1, b"key", true, at);
            live.to_spectators_at(4, b"opus", false, at);
        }
        // A new codec header passes while it is paused.
        live.to_spectators_at(0, b"hdr2", false, t0 + Duration::from_secs(6));
        *live.video_header.lock().unwrap() = Some(b"hdr2".to_vec());
        assert!(kinds(&mut v).is_empty() && kinds(&mut o).is_empty());
        assert_eq!(
            skipped.load(Ordering::Relaxed),
            0,
            "paused is not falling behind"
        );
        assert!(!live.want_key.load(Ordering::Relaxed));
        // Resumed: nothing until a keyframe, then the header and the keyframe; sound at once.
        role.paused.store(false, Ordering::Relaxed);
        let t1 = t0 + Duration::from_secs(7);
        live.to_spectators_at(1, b"d", false, t1);
        live.to_spectators_at(4, b"opus", false, t1);
        assert!(kinds(&mut v).is_empty());
        assert_eq!(kinds(&mut o), vec!["bin4"]);
        assert!(
            !live.want_key.load(Ordering::Relaxed),
            "a resume asks for nothing"
        );
        live.to_spectators_at(1, b"key", true, t1 + Duration::from_millis(500));
        assert_eq!(kinds(&mut v), vec!["bin0", "bin1"]);
        // A player's role never pauses, whatever the flag says (only a viewer can be paused).
        let p = Arc::new(WatchOnly::default());
        p.paused.store(true, Ordering::Relaxed);
        let (mut pv, _po, _) = room_guest(&live, 3, 6, &p);
        live.to_spectators_at(1, b"key", true, t1 + Duration::from_secs(1));
        assert_eq!(kinds(&mut pv), vec!["bin0", "bin1"]);
    }

    /// The host moves someone between a seat and watching without a reconnect: the same queue
    /// follows the role as it is now, in what it asks for and in how far behind it may be.
    #[test]
    fn a_role_change_takes_effect_on_the_same_feed() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        *live.video_header.lock().unwrap() = Some(b"hdr".to_vec());
        let role = Arc::new(WatchOnly::default());
        // As `add_player` makes it: a channel deep enough for a viewer, a player's depth of 2.
        let (mut v, _o, skipped) = room_guest(&live, 1, VIEWER_QUEUE, &role);
        live.spectators.lock().unwrap()[0].depth = Some(2);
        let _ = kinds(&mut v); // (the codec header it starts with)
        let t0 = Instant::now();
        live.want_key.store(false, Ordering::Relaxed);
        // A player: two pictures may wait; the third is skipped and a keyframe asked for.
        let t1 = t0 + GUEST_KEY_GAP * 3;
        live.to_spectators_at(1, b"key", true, t1);
        live.to_spectators_at(1, b"d", false, t1);
        assert_eq!(skipped.load(Ordering::Relaxed), 0);
        live.to_spectators_at(1, b"d", false, t1);
        assert_eq!(skipped.load(Ordering::Relaxed), 1);
        assert!(
            live.want_key.swap(false, Ordering::Relaxed),
            "a player's skip asks"
        );
        // Moved to watching: the same feed lets a viewer's worth wait, and asks for nothing.
        role.on.store(true, Ordering::Relaxed);
        let _ = kinds(&mut v);
        let t2 = t0 + Duration::from_secs(60);
        live.to_spectators_at(1, b"key", true, t2);
        for i in 0..(VIEWER_QUEUE as u64 - 1) {
            live.to_spectators_at(1, b"d", false, t2 + Duration::from_millis(i));
        }
        assert_eq!(
            skipped.load(Ordering::Relaxed),
            1,
            "a viewer's queue is deeper"
        );
        live.to_spectators_at(1, b"d", false, t2 + Duration::from_millis(100));
        assert_eq!(
            skipped.load(Ordering::Relaxed),
            2,
            "and no deeper than that"
        );
        live.guest_key_ask(1, t2 + Duration::from_millis(200));
        assert!(
            !live.want_key.load(Ordering::Relaxed),
            "a viewer's skip asks for nothing"
        );
        // Given a seat again: a player's depth and a player's ask, at once.
        let _ = kinds(&mut v);
        let t3 = t0 + Duration::from_secs(120);
        live.to_spectators_at(1, b"key", true, t3);
        live.to_spectators_at(1, b"d", false, t3);
        role.on.store(false, Ordering::Relaxed);
        live.to_spectators_at(1, b"d", false, t3 + Duration::from_millis(1));
        assert_eq!(skipped.load(Ordering::Relaxed), 3);
        assert!(live.want_key.load(Ordering::Relaxed));
    }

    /// How many keyframes the console is asked for over `secs` of pictures with `live`'s
    /// spectators doing what they do.
    fn asks_over(live: &Live, from: Instant, secs: u64) -> usize {
        let mut asks = 0;
        for f in 0..secs * 60 {
            let now = from + Duration::from_millis(f * 1000 / 60);
            live.to_spectators_at(1, b"delta", false, now);
            if live.want_key.swap(false, Ordering::Relaxed) {
                asks += 1;
            }
        }
        asks
    }

    /// One player who can't keep up: the console's one stream must not turn into keyframes for
    /// everyone. Before, it was one every 500 ms (the stream thread's own limit).
    #[test]
    fn a_lagging_player_does_not_set_the_keyframe_rate() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        let (tx, _other) = mpsc::channel(SPECTATOR_QUEUE);
        let (vtx, _video) = mpsc::channel::<Message>(1);
        live.add_spectator(
            Spectator {
                video: Some(vtx),
                ..Spectator::watcher(7, tx)
            },
            None,
        );
        live.want_key.store(false, Ordering::Relaxed);
        // The join's own ask has just gone: fill the queue with the first keyframe.
        let t0 = Instant::now();
        live.to_spectators_at(1, b"key", true, t0);
        let asks = asks_over(&live, t0, 10);
        assert!((3..=6).contains(&asks), "{asks} asks in 10 s");
        // Keyframes that still don't fit: it keeps falling behind, so far fewer.
        for i in 0..3 {
            live.to_spectators_at(1, b"key", true, t0 + Duration::from_secs(10 + i));
        }
        assert!(live.spectators.lock().unwrap()[0].lag_skips >= LAG_SKIPS);
        live.want_key.store(false, Ordering::Relaxed);
        let later = t0 + Duration::from_secs(14);
        // Waiting for a keyframe is no skip: the count stands while it waits.
        let asks = asks_over(&live, later, 20);
        assert!((3..=5).contains(&asks), "{asks} asks in 20 s");
        // Its own asks go through the same limit.
        live.want_key.store(false, Ordering::Relaxed);
        let t = later + Duration::from_secs(60);
        live.guest_key_ask(7, t);
        assert!(live.want_key.swap(false, Ordering::Relaxed));
        live.guest_key_ask(7, t + Duration::from_secs(1));
        assert!(!live.want_key.load(Ordering::Relaxed));
        // Nobody by that id: nothing.
        live.guest_key_ask(99, t + Duration::from_secs(100));
        assert!(!live.want_key.load(Ordering::Relaxed));
    }

    #[test]
    fn a_host_page_asking_is_not_held_to_the_guests_limit() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        let (tx, _rx) = mpsc::channel(8);
        live.add_spectator(Spectator::watcher(1, tx), None);
        let t = Instant::now();
        live.guest_key_ask(1, t);
        live.want_key.store(false, Ordering::Relaxed);
        // What the page's own branch and the live feed do.
        let (vtx, _vrx, ctx, _crx) = page();
        live.attach(vtx, ctx, false);
        assert!(live.want_key.load(Ordering::Relaxed));
    }

    /// A header that does not fit a watcher's full queue goes again before its next keyframe: a
    /// slow viewer otherwise decodes on with the old parameter sets after a profile switch.
    #[test]
    fn a_watcher_gets_a_lost_codec_header_again() {
        let live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        let (tx, mut rx) = mpsc::channel(2);
        live.spectators
            .lock()
            .unwrap()
            .push(Spectator::watcher(1, tx));
        live.to_spectators(1, b"key", true);
        live.to_spectators(1, b"d1", false);
        // Full: the switch's header is lost.
        *live.video_header.lock().unwrap() = Some(b"hdr2".to_vec());
        live.to_spectators(0, b"hdr2", false);
        assert_eq!(kinds(&mut rx), vec!["bin1", "bin1"]);
        live.to_spectators(1, b"d2", false);
        assert!(rx.try_recv().is_err(), "nothing before a keyframe");
        live.to_spectators(1, b"key2", true);
        let got: Vec<Vec<u8>> = std::iter::from_fn(|| rx.try_recv().ok())
            .map(|m| match m {
                Message::Binary(b) => b.to_vec(),
                _ => vec![],
            })
            .collect();
        assert_eq!(got, vec![b"\0hdr2".to_vec(), b"\x01key2".to_vec()]);
    }

    #[test]
    fn pad_states_from_before_the_stream_are_not_replayed() {
        let mut live = Live::new("10.0.0.9".into(), false, Duration::from_secs(60));
        let st = |b: u32| ControllerState {
            buttons: b,
            ..Default::default()
        };
        // A long wake: only where the pad is now counts.
        for b in 0..300 {
            live.push_pad(PAGE_SOURCE, Some(st(b)));
        }
        assert_eq!(live.pad.lock().unwrap().len(), 1);
        assert_eq!(live.pad.lock().unwrap().back().unwrap().buttons, 299);
        // Playing: all in order, and when the thread is held up the oldest goes, not a release.
        live.playing.store(true, Ordering::Relaxed);
        for b in 0..(PAD_QUEUE as u32 + 10) {
            live.push_pad(PAGE_SOURCE, Some(st(b)));
        }
        live.push_pad(PAGE_SOURCE, Some(st(0)));
        let g = live.pad.get_mut().unwrap();
        assert_eq!(g.len(), PAD_QUEUE);
        assert_eq!(g.back().unwrap().buttons, 0);
    }

    #[test]
    fn another_device_using_the_console_is_not_called_our_last_session() {
        use ps5upload_core::rp_stream::guard::NotReady;
        let e = anyhow::Error::new(NotReady::InUse(Duration::from_secs(30)));
        let v = error_status(&e);
        assert_eq!(v["code"], "in_use");
        assert_eq!(v["retry_s"], 30);
        let e = anyhow::Error::new(NotReady::Busy(Duration::from_secs(12)));
        assert_eq!(error_status(&e)["code"], "busy");
    }

    #[test]
    fn a_console_is_the_same_with_its_port() {
        assert!(same_console("10.0.0.2", "10.0.0.2:9120"));
        assert!(same_console("10.0.0.2:9295", "10.0.0.2:9120"));
        assert!(!same_console("10.0.0.2", "10.0.0.3"));
    }

    // ---- The page's socket, for real ----

    mod socket {
        use super::*;
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message as TMsg;

        async fn serve() -> String {
            let app = axum::Router::new().route("/ws", axum::routing::get(ws));
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = l.local_addr().unwrap();
            tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
            format!("ws://{addr}/ws")
        }

        /// A running session for 10.0.77.2, until dropped.
        struct Session(Arc<Live>);
        impl Session {
            fn start() -> Self {
                let live = Arc::new(Live::new("10.0.77.2".into(), false, DEFAULT_KEEP_ALIVE));
                *LIVE.lock().unwrap() = Some(live.clone());
                Session(live)
            }
        }
        impl Drop for Session {
            fn drop(&mut self) {
                *LIVE.lock().unwrap() = None;
            }
        }

        const ATTACH: &str =
            r#"{"host":"10.0.77.2:9120","regist_key":"","rp_key":"","attach_only":true}"#;

        /// A page that vanished without closing, mid-press: the socket says nothing and answers
        /// no ping. Its pad is let go within a few seconds rather than minutes.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_page_that_vanished_lets_go_of_the_pad() {
            let _turn = LIVE_TEST_LOCK.lock().await;
            let s = Session::start();
            let url = serve().await;
            // Named with a port: the same console, attached (not "busy").
            let (mut c, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
            c.send(TMsg::Text(ATTACH.into())).await.unwrap();
            let pad = r#"{"pad":{"buttons":1,"l2":0,"r2":0,"lx":0,"ly":0,"rx":0,"ry":0}}"#;
            c.send(TMsg::Text(pad.into())).await.unwrap();
            let held = async {
                loop {
                    if s.0.sources.set(u64::MAX - 1, None).buttons == 1 {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(3), held)
                .await
                .unwrap();
            assert!(s.0.viewer.lock().unwrap().is_some());
            // From here the client reads nothing, so it answers no ping: it is simply gone.
            // The viewer slot empties a moment before the pad is let go, so wait for both: under
            // a loaded test run the read could land between the two.
            let released = async {
                loop {
                    if s.0.viewer.lock().unwrap().is_none()
                        && s.0.sources.set(u64::MAX - 1, None).buttons == 0
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(5), released)
                .await
                .expect("the page was let go");
            assert_eq!(s.0.sources.set(u64::MAX - 1, None).buttons, 0);
            assert!(
                s.0.alone_since.lock().unwrap().is_some(),
                "the session waits"
            );
            drop(c);
        }

        /// `{"stop": true}` with friends playing asks the page first; with `"confirm_friends":
        /// true` it stops. `host_away` says how long no page has been attached.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_page_stop_with_friends_in_asks_first() {
            let _turn = LIVE_TEST_LOCK.lock().await;
            let s = Session::start();
            crate::join::test_party_with_guest("10.0.77.2", "Mia");
            assert_eq!(host_away("10.0.77.2"), None, "never attached, never left");
            *s.0.alone_since.lock().unwrap() = Some(Instant::now() - Duration::from_secs(90));
            assert!(host_away("10.0.77.2").unwrap() >= Duration::from_secs(90));
            assert_eq!(host_away("10.0.77.9"), None, "another console");
            let url = serve().await;
            let (mut c, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
            c.send(TMsg::Text(ATTACH.into())).await.unwrap();
            c.send(TMsg::Text(r#"{"stop":true}"#.into())).await.unwrap();
            let asked = async {
                loop {
                    match c.next().await {
                        Some(Ok(TMsg::Text(t))) => {
                            let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap();
                            if v["stage"] == "confirm_friends" {
                                return v;
                            }
                        }
                        Some(Ok(_)) => {}
                        other => panic!("closed: {other:?}"),
                    }
                }
            };
            let v = tokio::time::timeout(Duration::from_secs(3), asked)
                .await
                .expect("asked");
            assert_eq!(v["friends"], serde_json::json!(["Mia"]));
            assert!(!s.0.stop.load(Ordering::Relaxed));
            assert_eq!(host_away("10.0.77.2"), None, "a page is attached");
            c.send(TMsg::Text(r#"{"stop":true,"confirm_friends":true}"#.into()))
                .await
                .unwrap();
            let stopped = async {
                while !s.0.stop.load(Ordering::Relaxed) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(3), stopped)
                .await
                .expect("stopped");
            crate::join::test_close_party("10.0.77.2");
            drop(c);
        }

        /// A session told to stop is not joined: a start hears "busy, look again", a page coming
        /// back that it has gone. Attaching used to end with it, a minute later, with no word.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_session_on_its_way_out_is_not_joined() {
            let _turn = LIVE_TEST_LOCK.lock().await;
            let s = Session::start();
            s.0.stop.store(true, Ordering::Relaxed);
            assert_eq!(s.0.snapshot()["stopping"], true);
            let url = serve().await;
            let hear = |msg: &'static str| {
                let url = url.clone();
                async move {
                    let (mut c, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
                    c.send(TMsg::Text(msg.into())).await.unwrap();
                    loop {
                        match c.next().await {
                            Some(Ok(TMsg::Text(t))) => {
                                return serde_json::from_str::<serde_json::Value>(t.as_str())
                                    .unwrap()
                            }
                            Some(Ok(_)) => {}
                            other => panic!("closed: {other:?}"),
                        }
                    }
                }
            };
            let v = hear(ATTACH).await;
            assert_eq!(v["stage"], "ended");
            assert_eq!(v["reason"], "no session");
            let v = hear(r#"{"host":"10.0.77.2","regist_key":"","rp_key":"","attach_only":false}"#)
                .await;
            assert_eq!(v["code"], "busy");
            assert_eq!(v["retry_s"], STOPPING_RETRY_S);
        }

        /// A page that answers pings stays, however quiet it is itself.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_quiet_page_that_answers_pings_stays() {
            let _turn = LIVE_TEST_LOCK.lock().await;
            let s = Session::start();
            let url = serve().await;
            let (mut c, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
            c.send(TMsg::Text(ATTACH.into())).await.unwrap();
            let t0 = Instant::now();
            let mut pings = 0;
            while t0.elapsed() < PEER_PING_EVERY * (PEER_QUIET_PINGS + 3) {
                // Reading is what makes the client library answer.
                if let Ok(Some(Ok(TMsg::Ping(_)))) =
                    tokio::time::timeout(Duration::from_millis(50), c.next()).await
                {
                    pings += 1;
                }
            }
            assert!(pings >= 3, "{pings} pings");
            assert!(s.0.viewer.lock().unwrap().is_some());
        }

        /// A snapshot above tungstenite's 16 MiB frame limit (an upscaled 4K PNG): it must not end
        /// the player's own socket.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn a_big_snapshot_does_not_end_the_pages_socket() {
            let _turn = LIVE_TEST_LOCK.lock().await;
            let s = Session::start();
            let url = serve().await;
            let (mut c, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
            c.send(TMsg::Text(ATTACH.into())).await.unwrap();
            let mut big = vec![0u8; 20 * 1024 * 1024];
            big[0] = automation::KIND_SNAPSHOT;
            c.send(TMsg::Binary(big.into())).await.unwrap();
            c.send(TMsg::Text(r#"{"ping":1}"#.into())).await.unwrap();
            let pong = async {
                loop {
                    match c.next().await {
                        Some(Ok(TMsg::Text(t))) if t.as_str().contains("pong") => return true,
                        Some(Ok(_)) => {}
                        _ => return false,
                    }
                }
            };
            assert!(tokio::time::timeout(Duration::from_secs(5), pong)
                .await
                .unwrap());
            assert!(s.0.viewer.lock().unwrap().is_some());
        }
    }

    const KEY: &[u8] = &[0, 0, 0, 1, 0x65, 1, 2]; // H.264 IDR slice
    const DELTA: &[u8] = &[0, 0, 0, 1, 0x41, 1, 2]; // H.264 non-IDR slice

    fn page() -> (
        mpsc::Sender<Message>,
        mpsc::Receiver<Message>,
        mpsc::Sender<Message>,
        mpsc::Receiver<Message>,
    ) {
        let (vt, vr) = mpsc::channel(VIDEO_QUEUE);
        let (ct, cr) = mpsc::channel(CTL_QUEUE);
        (vt, vr, ct, cr)
    }

    fn kinds(rx: &mut mpsc::Receiver<Message>) -> Vec<String> {
        let mut out = vec![];
        while let Ok(m) = rx.try_recv() {
            out.push(match m {
                Message::Binary(b) => format!("bin{}", b[0]),
                Message::Text(t) => t.to_string(),
                _ => "other".into(),
            });
        }
        out
    }

    #[test]
    fn a_ping_is_answered_with_its_own_value() {
        let m: ClientMsg = serde_json::from_str(r#"{"ping": 1234.5}"#).unwrap();
        match pong(&m) {
            Some(Message::Text(t)) => {
                let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap();
                assert_eq!(v["pong"], 1234.5);
                // The engine's clock, for the page to line its own up with.
                assert!(v["engine_us"].is_u64());
            }
            other => panic!("no pong: {other:?}"),
        }
        let pad: ClientMsg = serde_json::from_str(r#"{"keyframe": true}"#).unwrap();
        assert!(pong(&pad).is_none());
    }

    #[test]
    fn low_latency_asks_for_a_shorter_video_queue() {
        let normal: StartReq =
            serde_json::from_str(r##"{"host": "h", "regist_key": "", "rp_key": ""}"##).unwrap();
        assert_eq!(normal.video_queue(), VIDEO_QUEUE);
        let low: StartReq = serde_json::from_str(
            r##"{"host": "h", "regist_key": "", "rp_key": "", "low_latency": true}"##,
        )
        .unwrap();
        assert_eq!(low.video_queue(), VIDEO_QUEUE_LOW_LATENCY);
    }

    #[test]
    fn keyframes_by_nal_type() {
        assert!(is_keyframe(KEY, false));
        assert!(!is_keyframe(DELTA, false));
        assert!(is_keyframe(&[0, 0, 1, 19 << 1, 1], true)); // HEVC IDR_W_RADL
        assert!(!is_keyframe(&[0, 0, 1, 1 << 1, 1], true)); // HEVC TRAIL_R
    }

    #[test]
    fn a_stream_lost_midway_has_its_own_code() {
        for msg in [
            "the console stopped sending: nothing for 15 s (the network dropped, or the console ended the stream)",
            "the console closed the Remote Play control connection",
        ] {
            assert_eq!(error_status(&anyhow::anyhow!(msg))["code"], "lost", "{msg}");
        }
        assert_eq!(
            error_status(&anyhow::anyhow!("something else"))["code"],
            "other"
        );
    }

    #[test]
    fn remote_play_switched_off_has_its_own_code() {
        let e = anyhow::anyhow!("session init refused (HTTP 403): 80108b12");
        assert_eq!(error_status(&e)["code"], "rp_off");
        let e = anyhow::anyhow!("session init refused (HTTP 403): 80108b99");
        assert_eq!(error_status(&e)["code"], "refused");
    }

    #[test]
    fn a_pairing_the_console_forgot_has_its_own_code() {
        // #1009: after a PS5 reset, session init answers 403 with 80108b26.
        for reason in ["80108b26", "80108B26", "80108b02"] {
            let e = anyhow::anyhow!("session init refused (HTTP 403): {reason}");
            assert_eq!(error_status(&e)["code"], "pairing_unknown", "{reason}");
        }
        // The same numbers outside session init (a pairing attempt) are not this.
        let e = anyhow::anyhow!("registration failed (HTTP 403): x (reason 80108b02)");
        assert_ne!(error_status(&e)["code"], "pairing_unknown");
        // Other refusals stay as they were.
        let e = anyhow::anyhow!("session init refused (HTTP 403): 80108b12");
        assert_eq!(error_status(&e)["code"], "rp_off");
    }

    #[test]
    fn a_panic_has_its_message() {
        let p = std::panic::catch_unwind(|| panic!("index out of bounds")).unwrap_err();
        assert_eq!(panic_text(&p), "index out of bounds");
    }

    #[test]
    fn a_page_that_asks_for_timing_gets_kind_7_and_watchers_still_get_kind_1() {
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, mut vr, ct, _cr) = page();
        live.attach(vt, ct, true);
        let (st, mut sr) = mpsc::channel(8);
        live.spectators.lock().unwrap().push(Spectator {
            need_key: false,
            ..Spectator::watcher(9, st)
        });
        let before = engine_us();
        assert!(sink.video(KEY, false));
        let after = engine_us();
        let Ok(Message::Binary(b)) = vr.try_recv() else {
            panic!("no video");
        };
        assert_eq!(b[0], KIND_VIDEO_TIMED);
        let t = u64::from_be_bytes(b[1..9].try_into().unwrap());
        assert!((before..=after).contains(&t));
        assert_eq!(&b[9..], KEY);
        let Ok(Message::Binary(w)) = sr.try_recv() else {
            panic!("no watcher video");
        };
        assert_eq!(w[0], 1);
        assert_eq!(&w[1..], KEY);

        // A page that did not ask (an older one) gets kind 1 as before.
        let (vt, mut vr, ct, _cr) = page();
        live.attach(vt, ct, false);
        live.need_key.store(false, Ordering::Relaxed);
        assert!(sink.video(KEY, false));
        assert_eq!(kinds(&mut vr), ["bin1"]);
    }

    #[test]
    fn a_player_whose_app_asks_for_timing_gets_kind_7_and_other_players_kind_1() {
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let player = |id: u64, timing: bool| {
            let (tx, other) = mpsc::channel(SPECTATOR_QUEUE);
            let (vtx, video) = mpsc::channel(4);
            live.add_spectator(
                Spectator {
                    video: Some(vtx.clone()),
                    need_key: false,
                    timing,
                    ..Spectator::watcher(id, tx)
                },
                Some(&vtx),
            );
            (video, other)
        };
        let (mut timed, _o1) = player(1, true);
        let (mut plain, _o2) = player(2, false);
        let before = engine_us();
        assert!(sink.video(KEY, false));
        let after = engine_us();
        let Ok(Message::Binary(b)) = timed.try_recv() else {
            panic!("no timed video");
        };
        assert_eq!(b[0], KIND_VIDEO_TIMED);
        let t = u64::from_be_bytes(b[1..9].try_into().unwrap());
        assert!((before..=after).contains(&t));
        assert_eq!(&b[9..], KEY);
        let Ok(Message::Binary(w)) = plain.try_recv() else {
            panic!("no plain video");
        };
        assert_eq!(w[0], 1);
        assert_eq!(&w[1..], KEY);
    }

    #[test]
    fn the_codec_a_player_is_told_says_hdr() {
        let _g = LIVE_TEST_LOCK.blocking_lock();
        let live = Arc::new(Live::new("10.0.0.41".into(), true, DEFAULT_KEEP_ALIVE));
        live.hdr.store(true, Ordering::Relaxed);
        live.bitrate_kbps.store(20_000, Ordering::Relaxed);
        *LIVE.lock().unwrap() = Some(live);
        assert_eq!(live_video("10.0.0.41"), Some(("h265_hdr", 20_000)));
        assert_eq!(live_video("10.0.0.42"), None);
        *LIVE.lock().unwrap() = None;
    }

    #[test]
    fn a_page_that_joins_gets_headers_and_waits_for_a_keyframe() {
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        // Nobody watching yet: frames are let go, the headers kept.
        assert!(sink.video(&[0, 0, 1, 0x67], true));
        assert!(sink.audio(&[2; 14], true));
        assert!(sink.video(KEY, false));
        sink.progress(Progress::FirstFrame(7));

        let (vt, mut vr, ct, mut cr) = page();
        live.attach(vt, ct, false);
        let ctl = kinds(&mut cr);
        assert_eq!(&ctl[..2], ["bin0", "bin3"]);
        assert!(ctl[2].contains("first_frame"));
        assert!(sink.wants_keyframe());
        // A delta before the keyframe is useless to the new page.
        sink.video(DELTA, false);
        sink.video(KEY, false);
        sink.video(DELTA, false);
        assert_eq!(kinds(&mut vr), ["bin1", "bin1"]);
    }

    #[test]
    fn a_second_page_takes_the_stream_and_the_first_is_told() {
        let live = Live::new("h".into(), false, DEFAULT_KEEP_ALIVE);
        let (vt, _vr, ct, mut cr) = page();
        let first = live.attach(vt, ct, false);
        let (vt2, _vr2, ct2, _cr2) = page();
        live.attach(vt2, ct2, false);
        assert!(kinds(&mut cr).iter().any(|m| m.contains("moved")));
        // The first page leaving afterwards does not detach the second.
        live.detach(first);
        assert!(live.viewer.lock().unwrap().is_some());
    }

    #[test]
    fn dualsense_effects_reach_the_page() {
        let live = Arc::new(Live::new("h".into(), false, Duration::from_secs(60)));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, _vr, ct, mut cr) = page();
        live.attach(vt, ct, false);
        let _ = kinds(&mut cr);
        sink.trigger_effects((0x21, [1; 10]), (0x05, [0; 10]));
        sink.dualsense_intensity(1, 2);
        sink.haptics(&[0u8; 120]);
        assert_eq!(
            kinds(&mut cr),
            vec![
                r#"{"triggers":{"left":[33,1,1,1,1,1,1,1,1,1,1],"right":[5,0,0,0,0,0,0,0,0,0,0]}}"#
                    .to_string(),
                r#"{"ds_intensity":[1,2]}"#.to_string(),
                "bin6".to_string(),
            ]
        );
        let s: StartReq = serde_json::from_str(
            r##"{"host": "h", "regist_key": "", "rp_key": "", "dualsense": true}"##,
        )
        .unwrap();
        assert!(s.dualsense);
    }

    /// #1009, #1013: what the console sent for the controller, the strengths its settings ask
    /// for, and every effect that did not go to the page, by why.
    #[test]
    fn the_session_counts_the_controller_effects_the_console_sent() {
        let live = Arc::new(Live::new("h".into(), false, Duration::from_secs(60)));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        // No page yet: the effects go nowhere.
        sink.haptics(&[0u8; 120]);
        let (vt, _vr) = mpsc::channel(8);
        let (ct, mut cr) = mpsc::channel(3);
        live.attach(vt, ct, false);
        let _ = take_all(&mut cr);
        sink.trigger_effects((0x21, [1; 10]), (0x05, [0; 10]));
        sink.trigger_effects((0x05, [0; 10]), (0x00, [0; 10]));
        sink.dualsense_intensity(1, 0);
        sink.light_bar([0, 0, 64]);
        sink.rumble(10, 20);
        // The page's queue (3) is full by now: these are dropped.
        sink.haptics(&[0u8; 120]);
        sink.haptics(&[0u8; 120]);
        let _ = take_all(&mut cr);
        live.page_off.store(true, Ordering::Relaxed);
        sink.haptics(&[0u8; 120]);
        sink.trigger_effects((0x26, [2; 10]), (0x26, [2; 10]));
        let v = live.pad_fx.json();
        assert_eq!(v["triggers"], 3);
        assert_eq!(v["triggers_engaged"], 2);
        assert_eq!(v["haptics"], 4);
        assert_eq!(v["rumble"], 1);
        assert_eq!(v["light"], 1);
        assert_eq!(v["light_last"], serde_json::json!([0, 0, 64]));
        assert_eq!(v["intensity"], 1);
        assert_eq!(v["haptics_setting"], "strong");
        assert_eq!(v["triggers_setting"], "off");
        assert_eq!(v["not_sent_no_page"], 1);
        // Two triggers and the strengths filled the queue of 3; rumble and two haptics found it
        // full (the light bar too, which is not counted: it is no effect on the pad's own).
        assert_eq!(v["not_sent_queue_full"], 3);
        assert_eq!(v["not_sent_picture_off"], 2);
        // A fresh session says nothing came: no settings, no colour.
        let fresh = Live::new("h".into(), false, Duration::from_secs(60))
            .pad_fx
            .json();
        assert_eq!(fresh["triggers"], 0);
        assert!(fresh["triggers_setting"].is_null());
        assert!(fresh["light_last"].is_null());
    }

    #[test]
    fn a_page_leaving_lets_go_of_the_pad_and_starts_the_wait() {
        let live = Arc::new(Live::new("h".into(), false, Duration::from_millis(0)));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, _vr, ct, _cr) = page();
        let id = live.attach(vt, ct, false);
        assert!(!sink.stopped());
        live.detach(id);
        assert_eq!(sink.input(), Some(ControllerState::default()));
        std::thread::sleep(Duration::from_millis(2));
        assert!(sink.stopped(), "no page came back within the wait");
    }

    #[test]
    fn only_the_attached_page_drives_the_mic() {
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        live.mic_enabled.store(true, Ordering::Relaxed);
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, _vr, ct, _cr) = page();
        let first = live.attach(vt, ct, false);
        // Frames before the mic is on are dropped.
        live.mic_frame(first, &[1; 40]);
        assert_eq!(sink.mic(), None);
        live.set_mic(first, true);
        live.set_mic(first, true); // no second On
        live.mic_frame(first, &[2; 40]);
        assert_eq!(sink.mic(), Some(MicInput::On));
        assert_eq!(sink.mic(), Some(MicInput::Frame(vec![2; 40])));
        assert_eq!(sink.mic(), None);
        // Another page takes over: the mic goes off, the old page is ignored.
        let (vt2, _vr2, ct2, _cr2) = page();
        let second = live.attach(vt2, ct2, false);
        assert_eq!(sink.mic(), Some(MicInput::Off));
        live.set_mic(first, true);
        live.mic_frame(first, &[3; 40]);
        assert_eq!(sink.mic(), None);
        live.set_mic(second, true);
        for _ in 0..MIC_QUEUE + 10 {
            live.mic_frame(second, &[4; 40]);
        }
        assert_eq!(sink.mic(), Some(MicInput::On));
        let mut n = 0;
        while let Some(MicInput::Frame(_)) = sink.mic() {
            n += 1;
        }
        assert_eq!(n, MIC_QUEUE, "a stalled stream drops voice, not memory");
        // Leaving turns it off.
        live.detach(second);
        assert_eq!(sink.mic(), Some(MicInput::Off));
    }

    #[test]
    fn a_pad_press_leaves_the_mic_on() {
        // A merge once put the "mic off" of a page leaving into every pad change: talking and
        // pressing a button (or a phone's, or an automation client's) cut the mic.
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        live.mic_enabled.store(true, Ordering::Relaxed);
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, _vr, ct, _cr) = page();
        let id = live.attach(vt, ct, false);
        live.set_mic(id, true);
        assert_eq!(sink.mic(), Some(MicInput::On));
        live.push_pad(PAGE_SOURCE, Some(ControllerState::default()));
        live.push_pad(3, Some(ControllerState::default()));
        assert_eq!(sink.mic(), None);
        assert!(live.mic_on.load(Ordering::Relaxed));
        live.detach(id);
        assert_eq!(sink.mic(), Some(MicInput::Off));
    }

    #[test]
    fn each_session_has_its_own_id_and_says_it() {
        let a = Live::new("h".into(), false, DEFAULT_KEEP_ALIVE);
        let b = Live::new("h".into(), false, DEFAULT_KEEP_ALIVE);
        assert!(b.session > a.session);
        assert_eq!(a.snapshot()["session"], a.session);
    }

    #[test]
    fn a_session_without_the_mic_ignores_it() {
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, _vr, ct, _cr) = page();
        let id = live.attach(vt, ct, false);
        live.set_mic(id, true);
        live.mic_frame(id, &[1; 40]);
        assert_eq!(sink.mic(), None);
        let s: StartReq =
            serde_json::from_str(r#"{"host":"h","regist_key":"","rp_key":""}"#).unwrap();
        assert!(!s.mic);
    }

    #[test]
    fn the_keyboard_is_only_on_when_asked_and_only_for_the_attached_page() {
        let s: StartReq =
            serde_json::from_str(r#"{"host":"h","regist_key":"","rp_key":""}"#).unwrap();
        assert!(!s.keyboard, "an older page gets no keyboard");
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        live.keyboard.enabled.store(true, Ordering::Relaxed);
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, _vr, ct, mut cr) = page();
        live.attach(vt, ct, false);
        sink.keyboard(KeyboardEvent::Open("ü".into()));
        assert_eq!(
            kinds(&mut cr),
            vec![r#"{"keyboard":{"open":true,"text":"ü"}}"#]
        );
        // A page that attaches now is told the keyboard is open.
        let (vt2, _vr2, ct2, mut cr2) = page();
        live.attach(vt2, ct2, false);
        assert!(kinds(&mut cr2)
            .iter()
            .any(|m| m == r#"{"keyboard":{"open":true,"text":"ü"}}"#));
        let m: ClientMsg = serde_json::from_str(r#"{"keyboard_text": "üx"}"#).unwrap();
        live.keyboard.page_typed(&m.keyboard);
        let m: ClientMsg = serde_json::from_str(r#"{"keyboard_accept": true}"#).unwrap();
        live.keyboard.page_typed(&m.keyboard);
        assert_eq!(
            sink.keyboard_input(),
            Some(KeyboardInput::Text("üx".into()))
        );
        assert_eq!(sink.keyboard_input(), Some(KeyboardInput::Accept));
        assert_eq!(sink.keyboard_input(), None);
    }

    #[test]
    fn a_slow_page_skips_to_the_next_keyframe() {
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, mut vr, ct, _cr) = page();
        live.attach(vt, ct, false);
        sink.wants_keyframe();
        // Waiting for its first keyframe is no skip.
        sink.video(DELTA, false);
        sink.video(KEY, false);
        for _ in 0..VIDEO_QUEUE + 3 {
            sink.video(DELTA, false);
        }
        assert_eq!(kinds(&mut vr).len(), VIDEO_QUEUE);
        assert!(sink.wants_keyframe());
        // …and the PS5 is asked for a lighter picture (13.1.52).
        assert!(sink.link_struggles());
        sink.video(DELTA, false);
        assert!(kinds(&mut vr).is_empty(), "deltas wait for the keyframe");
        sink.video(KEY, false);
        assert_eq!(kinds(&mut vr).len(), 1);
        // `page_skips` counts every picture skipped: the four that did not fit (the keyframe and
        // VIDEO_QUEUE - 1 deltas did; the first of the four finds the queue full, the other three
        // wait for the keyframe), then the one more delta.
        assert_eq!(live.dropped.load(Ordering::Relaxed), 5);
        // Caught up: a delta now goes through and counts nothing.
        sink.video(DELTA, false);
        assert_eq!(live.dropped.load(Ordering::Relaxed), 5);
    }

    #[test]
    fn a_page_that_asks_for_a_keyframe_keeps_its_picture() {
        let live = Arc::new(Live::new("h".into(), false, DEFAULT_KEEP_ALIVE));
        let mut sink = Sink {
            live: live.clone(),
            t0: Instant::now(),
        };
        let (vt, mut vr, ct, _cr) = page();
        live.attach(vt, ct, false);
        sink.wants_keyframe();
        sink.video(KEY, false);
        sink.video(DELTA, false);
        assert_eq!(kinds(&mut vr).len(), 2);
        // The media player asks so it has a keyframe to cut its buffer at.
        live.page_key_ask();
        assert!(sink.wants_keyframe(), "the console is asked");
        sink.video(DELTA, false);
        sink.video(DELTA, false);
        assert_eq!(
            kinds(&mut vr).len(),
            2,
            "pictures keep coming until it arrives"
        );
        sink.video(KEY, false);
        assert_eq!(kinds(&mut vr).len(), 1);
    }
}
