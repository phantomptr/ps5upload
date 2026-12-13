//! Play Rooms: the host's room controls and the room views (a child of join.rs, so it reaches the
//! party's own fields). Design: play-rooms 5 and 10.1.
//!
//! Host routes (this computer, or a peer `PS5UPLOAD_ALLOW_IP` admits, like the rest of
//! `/api/join`):
//! * `POST /api/join/room {addr, name?, player?, visibility?, size?, password? ("" removes),
//!   approval?, chat?, voice?, start_muted?, viewers?, lang?, region?, nearby?, preview?, cover_art?, lock?,
//!   game?, public_ok?}` → the room (`room` of `GET /api/join`); 409 `size_below_players` (with
//!   `in`), `public_needs_anywhere`, `password_short`, `password_long`, `name` (with `why`; also
//!   for `player`, with `field: "player"`), 400 `bad`. `viewers` (13.0.8): how many may watch,
//!   0-4 (0: nobody; more is 400 `bad`); it limits who comes next, and removes nobody who is
//!   watching. `watchers` is its name from 13.0 (held to the most allowed, never an error). `player` is the host's own name in rooms
//!   ("" goes back to the default). Works with the room closed too (`addr` then only names the
//!   console): everything but `lock` and `game` is kept for the next room.
//! * `GET /api/join` carries `room_saved` (open or closed): the settings the next room opens
//!   with ([`saved_view`]), so "Create a Play Room" shows them as they are.
//! * `POST /api/join/kick {addr, player | id, block?: "room" | "always"}` → `{ok}`. `id` (a
//!   guest's id from `guests` or `viewers`) is how a viewer is named: they have no player number.
//! * `POST /api/join/unblock {addr?, tag}` → `{ok}`.
//! * `POST /api/join/assign {addr, player | id, user}` → `{ok, player, seated}`: the host gives
//!   one player a PS5 user (optional: players pick Quick Play on the TV by default, 13.1.12). Only a signed-in user, never
//!   the host's own, never one another player has. 400 `player`/`user`, 404 `no_guest`, 409
//!   `not_waiting` (a viewer, or seated already), `signed_out`, `host_user`, `host_unknown`,
//!   `in_use`; 502 `unreachable`.
//! * `POST /api/join/host_user {addr, user}` → `{ok, host_user}`: the host's own user (Player
//!   1), chosen and confirmed before the room opens; 409 `open` to change it while one is open,
//!   `signed_out`; 502 `unreachable`.
//! * Mutes and the chat/voice modes: join_comms.rs (`/api/join/mute`, `/api/join/comms`); the
//!   room's own settings route hands the modes over too.
//! * `POST /api/join/seat {addr, player | id, to: 2-4 | 1 | "back" | "watch" | "seat"}` →
//!   `{ok, player}`; 409 `not_free`, `stranger`, `no_stream_seat`, `no_guest`, `not_on_seat`,
//!   `failed`. Viewers (13.0.8): `to: "watch"` moves a player to watching (their seat is free at
//!   once; `player` 0 in the answer): 409 `no_viewers` (the room takes none), `viewers_full`,
//!   `old_client` (their page or app is from before viewers and would still show a controller),
//!   `group` (one of several controllers on one PS5), `viewer` (already watching). `to: "seat"`
//!   (the lowest free player) or `to: 2-4` with a viewer's `id` gives them a seat: 409 `full`
//!   (no seat free), `not_free`, `old_client`, `old_helper`, `failed`. Neither needs a reconnect:
//!   the guest is told `{"role": {"role", "player", "was"}}`.
//!   `to: "pass"` (#1076, a player's number or anyone's `id`): the host passes the stream's own
//!   controller (Player 1, the host's PS5 user) to a viewer or a player and keeps watching: the
//!   host's controller stops driving it, the picture stays on, and "Friends may get Player 1"
//!   is not needed (it is about a host with no picture). Taken back with `to: "back"` (a viewer
//!   then watches again, a player gets a pad of their own); a phone playing on the stream or a
//!   new session takes it back too. 409 `stranger` (from the public Rooms list), `not_free`
//!   (someone has it), `no_session`, `old_client` (a viewer's page from before viewers),
//!   `group`, `failed`. The guest is told `{"role": {"role": "player", "player": 1, "was"}}`.
//! * `POST /api/join/viewer {addr, id | all: true, pause?: bool, talk?: bool}` → `{ok, changed}`:
//!   the host pauses (`pause: true`) or resumes a viewer's picture and sound (a viewer the host
//!   paused stays paused until resumed; resuming also ends a pause the room made for the
//!   players), and lets a viewer talk in the room's voice (`talk`; a viewer only listens
//!   otherwise). 404 `no_viewer`, 400 `nothing`. `seat_ask: false` (with an `id`) is the host's
//!   "not now" to that viewer's ask for a seat: it stops showing and the viewer is told
//!   `{"seat_ask": {"ok": false, "why": "not_now", "retry_s": n}}`; 404 `no_ask` when no ask of
//!   theirs shows.
//! * `POST /api/join/close {addr, confirm_friends?}`: with friends in, 409 `friends_playing`
//!   (`friends`: their names) unless confirmed (`confirm_friends: true`, `?confirm_friends=1` or
//!   the `X-Confirm-Friends: 1` header).
//!
//! Public (the home network and Tailscale reach it, like `/api/join/ws`):
//! * `GET /api/join/preview` → the preview document (join_room.rs `preview`), 404
//!   `{"why":"no_room"}` when no room is open, 429 `{"why":"slow_down","retry_s"}` with
//!   `Retry-After`. Never an address.

use super::*;
use crate::join_room::{self as jr, Block, Visibility};

#[derive(serde::Deserialize)]
pub struct CloseBody {
    #[serde(alias = "console", alias = "host")]
    pub(crate) addr: String,
    #[serde(default, deserialize_with = "crate::together_guard::de_confirm")]
    pub(crate) confirm_friends: bool,
}

/// `POST /api/join/close`: closes the room; asks first while friends are in (the engine's
/// "friends playing" guard, together_guard.rs: 409 `friends_playing` with their names).
pub async fn close(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(cq): Query<crate::together_guard::ConfirmQuery>,
    Json(b): Json<CloseBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let friends = friends_playing(&b.addr);
    if let Some(r) =
        crate::together_guard::check(Some(&b.addr), &headers, b.confirm_friends || cq.yes())
    {
        return r;
    }
    close_party(&b.addr);
    let mut v = state_json(&b.addr);
    v["left"] = friends.into();
    Json(v).into_response()
}

/// The lobby's listing as the room it lists shows it (join_net/lobby.rs). A room open on another
/// console of this engine isn't on the hub (one lobby per engine): "not listed right now".
pub(crate) fn set_listed(l: jr::Listed) {
    with_parties(|m| {
        let lobby = lobby_key(m);
        for (k, p) in m.iter_mut() {
            p.room.listed = if Some(k) == lobby.as_ref() || matches!(l, jr::Listed::Off) {
                l.clone()
            } else {
                jr::Listed::Not("other_console".into())
            };
        }
    });
}

/// The console whose room the engine's one lobby on the hub stands for: the room opened first
/// (it stays the lobby's while it is open). Its card, its preview and every knock on the lobby
/// are that room's, whatever other console also hosts on this engine (13.0.0 audit: the card was
/// the map's first and a knock with two rooms open was refused).
pub(crate) fn lobby_console() -> Option<String> {
    with_parties(|m| lobby_key(m).and_then(|k| m.get(&k).map(|p| p.console.clone())))
}

fn lobby_key(m: &std::collections::HashMap<String, Party>) -> Option<String> {
    m.iter()
        // A private room ("Play from another device") is never listed.
        .filter(|(_, p)| !p.is_private())
        .min_by(|a, b| {
            a.1.room
                .opened_at
                .cmp(&b.1.room.opened_at)
                .then(a.0.cmp(b.0))
        })
        .map(|(k, _)| k.clone())
}

/// What the lobby's card is made from (the lobby's room: one lobby per engine).
pub(crate) struct CardIn {
    pub console: String,
    pub host: String,
    pub locked: bool,
    pub host_away: bool,
    pub game: Option<jr::Game>,
    pub guests_in: u8,
    pub size: u8,
    pub viewers_in: u8,
    /// How long the room has been open (a locked summary shows it, to the minute).
    pub open_s: u64,
    /// The room's code (kept while it is open; None before its first invite): its fingerprint
    /// goes on the card (`ck`, 13.1.10).
    pub code: Option<String>,
}

pub(crate) fn card_input() -> Option<CardIn> {
    let c = with_parties(|m| {
        let p = m.get(&lobby_key(m)?)?;
        Some(CardIn {
            console: p.console.clone(),
            host: crate::join_names::effective(&p.host_name).to_string(),
            locked: p.room.locked,
            host_away: p.host_gone.is_some(),
            game: p.room.game.clone(),
            guests_in: p.guests_in() as u8,
            size: p.settings.max_players.clamp(1, MAX_GUESTS) + 1,
            viewers_in: p.viewers_in() as u8,
            open_s: p.room.opened_at.elapsed().as_secs(),
            code: p.invite_code(),
        })
    })?;
    let away = c.host_away || host_device_away(&c.console);
    Some(CardIn {
        host_away: away,
        ..c
    })
}

/// The preview of the lobby's room (the hub's relayed preview).
pub(crate) fn preview_any() -> Option<serde_json::Value> {
    let key = with_parties(|m| lobby_key(m))?;
    preview_of(&key)
}

#[derive(serde::Deserialize, Default)]
pub struct RoomBody {
    #[serde(alias = "console", alias = "host")]
    addr: String,
    #[serde(default)]
    name: Option<String>,
    /// The host's own name in rooms; "" goes back to the default.
    #[serde(default)]
    player: Option<String>,
    #[serde(default)]
    visibility: Option<Visibility>,
    #[serde(default)]
    size: Option<u8>,
    #[serde(default)]
    password: Option<String>,
    /// Any of `friends`, `password`, `household`: the others are kept (PS5Upload Play turns one
    /// switch at a time).
    #[serde(default)]
    approval: Option<ApprovalSet>,
    #[serde(default)]
    chat: Option<jr::ChatMode>,
    #[serde(default)]
    voice: Option<jr::VoiceMode>,
    #[serde(default)]
    start_muted: Option<bool>,
    /// How many may watch (0-4; 0: nobody).
    #[serde(default)]
    viewers: Option<u8>,
    /// `viewers` as 13.0 named it (0-2 then): held to the most allowed.
    #[serde(default)]
    watchers: Option<u8>,
    /// "" or "any": any language.
    #[serde(default)]
    lang: Option<String>,
    /// A region, "hidden", or "" (from the time zone).
    #[serde(default)]
    region: Option<String>,
    #[serde(default)]
    nearby: Option<bool>,
    #[serde(default)]
    preview: Option<jr::PreviewShows>,
    /// Show the game's cover, blurred, in the Rooms list.
    #[serde(default)]
    cover_art: Option<bool>,
    #[serde(default)]
    lock: Option<bool>,
    /// `{title, id}` picked before playing, or null to follow the console.
    #[serde(default)]
    game: Option<serde_json::Value>,
    #[serde(default)]
    public_ok: Option<bool>,
}

/// The approvals a room change turns on or off (absent: as they are).
#[derive(serde::Deserialize, Default, Clone, Copy)]
pub(crate) struct ApprovalSet {
    #[serde(default)]
    friends: Option<bool>,
    #[serde(default)]
    password: Option<bool>,
    #[serde(default)]
    household: Option<bool>,
}

fn conflict(err: &str, extra: serde_json::Value) -> Response {
    let mut v = serde_json::json!({"error": err});
    if let serde_json::Value::Object(o) = extra {
        for (k, x) in o {
            v[k] = x;
        }
    }
    (StatusCode::CONFLICT, Json(v)).into_response()
}

/// Applies a room change to the settings (checked first, nothing applied on a refusal).
pub(crate) fn apply_room(b: &RoomBody) -> Result<(), Box<Response>> {
    apply_room_checked(b).map_err(Box::new)
}

/// "Mute all" / "Unmute all" also sets "New players start muted" in the room's settings, so a
/// later room change (lock, unlock, visibility…) hands the same to chat and voice instead of
/// undoing it.
pub(crate) async fn keep_mute_all(console: &str, on: bool) {
    let body = serde_json::json!({"addr": console, "start_muted": on});
    let Ok(b) = serde_json::from_value::<RoomBody>(body) else {
        return;
    };
    let _ = tokio::task::spawn_blocking(move || apply_room(&b)).await;
}

#[allow(clippy::result_large_err)]
fn apply_room_checked(b: &RoomBody) -> Result<(), Response> {
    let mut s = settings();
    let mut room = s.room.clone();
    if let Some(n) = &b.name {
        room.name = if n.trim().is_empty() {
            None
        } else {
            Some(jr::room_name(n).map_err(|e| {
                conflict(
                    "name",
                    serde_json::json!({"why": format!("{e:?}").to_lowercase()}),
                )
            })?)
        };
    }
    if let Some(n) = &b.player {
        room.player = if n.trim().is_empty() {
            None
        } else {
            Some(jr::player_name(n).map_err(|e| {
                conflict(
                    "name",
                    serde_json::json!({"why": format!("{e:?}").to_lowercase(), "field": "player"}),
                )
            })?)
        };
    }
    if let Some(v) = b.visibility {
        if v != Visibility::Private && !s.internet_invites {
            return Err(conflict("public_needs_anywhere", serde_json::json!({})));
        }
        room.visibility = v;
    }
    if let Some(n) = b.size {
        if !(2..=jr::SIZE_MAX).contains(&n) {
            return Err(bad(StatusCode::BAD_REQUEST, "bad"));
        }
        let most_in = with_party(&host_key(&b.addr), |p| p.guests_in()).unwrap_or(0);
        if usize::from(n - 1) < most_in {
            return Err(conflict(
                "size_below_players",
                serde_json::json!({"in": most_in + 1}),
            ));
        }
        s.max_players = n - 1;
    }
    if let Some(a) = b.approval {
        if let Some(v) = a.friends {
            room.approval.friends = v;
        }
        if let Some(v) = a.password {
            room.approval.password = v;
        }
        if let Some(v) = a.household {
            room.approval.household = v;
        }
    }
    if let Some(c) = b.chat {
        room.chat = Some(c);
    }
    if let Some(v) = b.voice {
        room.voice = Some(v);
    }
    if let Some(m) = b.start_muted {
        room.start_muted = Some(m);
    }
    if let Some(w) = b.watchers {
        room.viewers = w.min(jr::VIEWERS_MAX);
    }
    if let Some(n) = b.viewers {
        if n > jr::VIEWERS_MAX {
            return Err(bad(StatusCode::BAD_REQUEST, "bad"));
        }
        room.viewers = n;
    }
    if let Some(l) = &b.lang {
        room.lang = match l.as_str() {
            "" | "any" => None,
            l if jr::LANGS.contains(&l) => Some(l.to_string()),
            _ => return Err(bad(StatusCode::BAD_REQUEST, "bad")),
        };
    }
    if let Some(r) = &b.region {
        room.region = match r.as_str() {
            "" | "auto" => None,
            r if jr::region_ok(r) => Some(r.to_string()),
            _ => return Err(bad(StatusCode::BAD_REQUEST, "bad")),
        };
    }
    if let Some(n) = b.nearby {
        room.nearby = n;
    }
    if let Some(p) = b.preview {
        room.preview = p;
    }
    if let Some(c) = b.cover_art {
        room.cover_art = c;
    }
    if let Some(ok) = b.public_ok {
        room.public_ok = ok;
    }
    // The password last (it is saved apart, and only once everything else is fine).
    if let Some(pw) = &b.password {
        if let Err(e) = jr::set_password(Some(pw)) {
            return Err(conflict(
                match e {
                    crate::room_seal::PwErr::Short => "password_short",
                    crate::room_seal::PwErr::Long => "password_long",
                },
                serde_json::json!({"min": crate::room_seal::PW_MIN}),
            ));
        }
        if pw.is_empty() {
            // "The password lets people in without asking" goes with it (and says so: the
            // view shows approval.password false).
            room.approval.password = false;
        }
    }
    s.room = room;
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(s.clone());
    save_invites(&s);
    SETTINGS_REV.fetch_add(1, Ordering::Relaxed);
    let key = host_key(&b.addr);
    let host_name = b.player.is_some().then(|| jr::host_player_now(&s.room));
    with_parties(|m| {
        for (k, p) in m.iter_mut() {
            p.settings = s.clone();
            if let Some(h) = &host_name {
                p.host_name = h.clone();
            }
            if *k == key {
                if let Some(l) = b.lock {
                    p.room.locked = l;
                }
                if let Some(g) = &b.game {
                    p.room.game = game_from(g);
                }
            }
        }
    });
    // Chat and voice follow the room's modes (join_comms.rs enforces them).
    let consoles: Vec<String> = with_parties(|m| m.values().map(|p| p.console.clone()).collect());
    for c in consoles {
        hand_modes(&c, &s.room);
    }
    crate::join_net::lobby::changed();
    Ok(())
}

/// The room's chat and voice modes to chat and voice (join_comms.rs).
pub(crate) fn hand_modes(console: &str, cfg: &jr::RoomCfg) {
    let public = cfg.visibility == Visibility::Public;
    crate::join_comms::set_modes(console, |m| {
        m.chat = cfg.chat();
        m.voice = cfg.voice();
        m.start_muted = cfg.start_muted();
        m.public = public;
    });
}

fn game_from(v: &serde_json::Value) -> Option<jr::Game> {
    let id = v.get("id")?.as_str()?;
    let title = v.get("title")?.as_str()?;
    let b = id.as_bytes();
    let ok = b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit);
    let t = title.trim();
    (ok && !t.is_empty() && t.chars().count() <= 64).then(|| jr::Game {
        title: t.to_string(),
        id: id.to_string(),
        picked: true,
    })
}

/// `POST /api/join/room`.
pub async fn room(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<RoomBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    // PBKDF2 for a new password: off the async threads.
    let addr = b.addr.clone();
    let r = tokio::task::spawn_blocking(move || apply_room(&b)).await;
    match r {
        Ok(Ok(())) => Json(state_json(&addr)).into_response(),
        Ok(Err(resp)) => *resp,
        Err(_) => bad(StatusCode::INTERNAL_SERVER_ERROR, "failed"),
    }
}

/// The room as the host's views show it (`room` of `GET /api/join`).
pub(crate) fn room_view(p: &Party, now: Instant) -> serde_json::Value {
    let cfg = &p.settings.room;
    serde_json::json!({
        "name": cfg.name_for(&p.host_name),
        "name_custom": cfg.name.is_some(),
        // The host's own name as guests see it, and whether the host typed it.
        "player": crate::join_names::effective(&p.host_name),
        "player_custom": cfg.player.is_some(),
        "visibility": cfg.visibility.word(),
        "size": p.settings.max_players.clamp(1, MAX_GUESTS) + 1,
        "password": jr::has_password(),
        "approval": cfg.approval,
        "lock": p.room.locked,
        "chat": cfg.chat(),
        "voice": cfg.voice(),
        "start_muted": cfg.start_muted(),
        // How many may watch (0: nobody) and how many do. `watchers`: the first, as 13.0 named it.
        "viewers_max": p.viewers_max(),
        "viewers_in": p.viewers_in(),
        "watchers": p.viewers_max(),
        "lang": cfg.lang,
        "region": cfg.region,
        "nearby": cfg.nearby,
        "preview_shows": cfg.preview,
        "cover_art": cfg.cover_art,
        "public_ok": cfg.public_ok,
        "game": p.room.game,
        "listed": p.room.listed.json(),
        "blocked": p.room.blocked.iter().map(Block::json)
            .chain(jr::blocked_always_list().iter().map(Block::json))
            .collect::<Vec<_>>(),
        "many_wrong_passwords": jr::many_wrong_passwords(),
        // Many wrong room codes (13.1.10): "Many wrong codes. Change it?" (New link).
        "many_wrong_codes": jr::many_wrong_codes(),
        "open_for_s": now.saturating_duration_since(p.room.opened_at).as_secs(),
        "host_tag": jr::host_tag(),
        "lobby": crate::join_net::lobby::lobby_id(),
        "proto": jr::PROTO,
        "caps": jr::caps(),
        // The ready check (or null), and the host's PS5 link (engine to console).
        "ready": p.room.ready_json(now),
        "host_link": host_link(&p.console),
    })
}

/// The settings the next room opens with (`room_saved` of `GET /api/join`, open or closed): what
/// the engine keeps across closing the room, restarts and updates, one set for every console.
/// `name` and `player` are the host's own (null: the default, given beside them); the password is
/// only "set or not". Lock, the picked game, room-only blocks and mutes are a room's own and
/// start fresh each time.
pub(crate) fn saved_view(s: &Settings) -> serde_json::Value {
    let cfg = &s.room;
    let player = jr::host_player_now(cfg);
    serde_json::json!({
        "name": cfg.name,
        "name_default": jr::default_name(&player),
        "player": cfg.player,
        "player_default": player,
        "visibility": cfg.visibility.word(),
        "size": s.max_players.clamp(1, MAX_GUESTS) + 1,
        "password": jr::has_password(),
        "approval": cfg.approval,
        // The host's own choices (null: by who can see the room, as a new room has them).
        "chat": cfg.chat,
        "voice": cfg.voice,
        "start_muted": cfg.start_muted,
        "viewers_max": cfg.viewers.min(jr::VIEWERS_MAX),
        "watchers": cfg.viewers.min(jr::VIEWERS_MAX),
        "lang": cfg.lang,
        "region": cfg.region,
        "nearby": cfg.nearby,
        "preview_shows": cfg.preview,
        "cover_art": cfg.cover_art,
        "public_ok": cfg.public_ok,
        // Blocked on this computer (kept); a room's own blocks end with the room.
        "blocked": jr::blocked_always_list().iter().map(Block::json).collect::<Vec<_>>(),
    })
}

/// The host's PS5 link: the round trip between this engine and the console in the running session
/// (Remote Play's own), as `{rtt_ms, tier}`; null until measured.
pub(crate) fn host_link(console: &str) -> serde_json::Value {
    match crate::rp_stream_api::console_rtt_ms(console) {
        Some(ms) => serde_json::json!({
            "rtt_ms": ms,
            "tier": crate::join_route::engine_tier(Some(ms), false, None).map(|t| t.word()),
        }),
        None => serde_json::Value::Null,
    }
}

/// What a guest's status carries about the room (`{"room": …}` beside `status`).
pub(crate) fn guest_room(p: &Party, id: u64, now: Instant) -> Option<serde_json::Value> {
    let me = p.guests.iter().find(|g| g.id == id && g.active())?;
    let cfg = &p.settings.room;
    let (_, tier, _) = me.route_tier(now);
    let mut players = vec![serde_json::json!({
        "name": crate::join_names::effective(&p.host_name), "player": 1, "seat": 1, "host": true, "you": false,
    })];
    players.extend(
        p.guests
            .iter()
            .filter(|g| g.active() && !g.viewer())
            .map(|g| {
                serde_json::json!({
                    "name": crate::join_names::effective(&g.name),
                    "player": g.player,
                    "seat": g.player,
                    "id": g.id,
                    "you": g.id == id,
                })
            }),
    );
    // Who watches (never in `players`: a page from before viewers shows that list as seats).
    let viewers: Vec<serde_json::Value> = p
        .guests
        .iter()
        .filter(|g| g.active() && g.viewer())
        .map(|g| {
            serde_json::json!({
                "name": crate::join_names::effective(&g.name),
                "id": g.id,
                "you": g.id == id,
                "paused": g.pause.is_some(),
            })
        })
        .collect();
    Some(serde_json::json!({
        "name": cfg.name_for(&p.host_name),
        "size": p.settings.max_players.clamp(1, MAX_GUESTS) + 1,
        "players": players,
        "viewers": viewers,
        "viewers_max": p.viewers_max(),
        "you": {"rtt_ms": me.stats.rtt_now(), "tier": tier},
        "host_link": host_link(&p.console),
        "chat": cfg.chat(),
        "voice": cfg.voice(),
        "locked": p.room.locked,
        "playing_for_min": now.saturating_duration_since(p.room.opened_at).as_secs() / 60,
        "ready": p.room.ready_json(now),
        // The room's lobby on the hub (as in "joined"): what a guest keeps for "Alex's room is
        // open" and Rooms › Friends later; null while the room has none.
        "lobby": crate::join_net::lobby::lobby_id(),
        "proto": jr::PROTO,
        "caps": jr::caps(),
    }))
}

#[derive(serde::Deserialize)]
pub struct ReadyBody {
    #[serde(alias = "console", alias = "host")]
    pub(crate) addr: String,
    #[serde(default)]
    pub(crate) start: bool,
}

/// `POST /api/join/ready {addr, start: true}`: the host starts a ready check (design 7.5): everyone
/// in gets "Ready?" for 30 s. 409 `nobody`, `running`, `slow_down` (one a minute at most),
/// `not_open`.
pub async fn ready(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<ReadyBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    if !b.start {
        return bad(StatusCode::BAD_REQUEST, "start");
    }
    match ready_start(&b.addr) {
        Ok(v) => Json(serde_json::json!({"ok": true, "ready": v})).into_response(),
        Err(e) => conflict(e, serde_json::json!({})),
    }
}

/// Starts a ready check on `addr` for everyone in now: the check as the views show it.
pub(crate) fn ready_start(addr: &str) -> Result<serde_json::Value, &'static str> {
    let now = Instant::now();
    let (v, fx, console) = with_party(&host_key(addr), |p| {
        // Only those who can answer: connected now, with a page or app that knows the check (an
        // older one never would, and "Everyone's ready" could never come).
        let players: Vec<u64> = p
            .guests
            .iter()
            .filter(|g| g.active() && !g.viewer() && g.can_answer_ready())
            .map(|g| g.id)
            .collect();
        p.room.ready_start(players, now)?;
        crate::log_at!(
            Info,
            "together",
            "join: the host started a ready check on {}",
            p.console
        );
        // Everyone in is asked "Ready?" at once (the room push then carries who said so).
        let ask = serde_json::json!({"ready": {"left_s": jr::READY_FOR.as_secs()}});
        let fx: Vec<Effect> = p
            .guests
            .iter()
            .filter(|g| g.active() && !g.viewer() && g.can_answer_ready())
            .filter_map(|g| g.conn.as_ref())
            .map(|c| Effect::Say(c.tx.clone(), Out::Text(ask.clone())))
            .collect();
        Ok((p.room.ready_json(now), fx, p.console.clone()))
    })
    .unwrap_or(Err("not_open"))?;
    apply(&console, fx);
    Ok(v)
}

#[derive(serde::Deserialize)]
pub struct KickBody {
    #[serde(alias = "console", alias = "host")]
    pub(crate) addr: String,
    #[serde(default)]
    pub(crate) player: Option<u8>,
    /// A guest's id: how a viewer (no player number) is named.
    #[serde(default)]
    pub(crate) id: Option<u64>,
    /// "room": not back in this room; "always": not on this computer either.
    #[serde(default)]
    pub(crate) block: Option<String>,
}

/// Whom a host action is for: a player by number, or anyone in (a viewer has no number) by
/// their guest id.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Sel {
    Player(u8),
    Id(u64),
}

impl Sel {
    /// From a body's `id` and `player` (`id` wins). None: neither given.
    pub(crate) fn from(id: Option<u64>, player: Option<u8>) -> Option<Sel> {
        id.map(Sel::Id).or(player.map(Sel::Player))
    }

    /// The same from a JSON body (PS5Upload Play's intents).
    pub(crate) fn from_json(b: &serde_json::Value) -> Option<Sel> {
        Sel::from(
            b["id"].as_u64(),
            b["player"].as_u64().and_then(|p| u8::try_from(p).ok()),
        )
    }

    /// The guest it names, still in. A player number never names a viewer (theirs is 0). Never
    /// the host on their own device ("Play as me"): no seat move, pass, user or pad is theirs to
    /// be given; only [`Sel::pick_any`] (remove) and the host's End reach them.
    pub(crate) fn pick<'a>(&self, p: &'a Party) -> Option<&'a Guest> {
        self.pick_any(p).filter(|g| !g.meta.owner)
    }

    /// [`Sel::pick`], the "Play as me" guest included (by id only: they have no player number).
    pub(crate) fn pick_any<'a>(&self, p: &'a Party) -> Option<&'a Guest> {
        p.guests.iter().find(|g| {
            g.active()
                && match *self {
                    Sel::Id(id) => g.id == id,
                    Sel::Player(n) => n != 0 && g.player == n && !g.watching(),
                }
        })
    }
}

/// `POST /api/join/kick {addr, player | id, block?}`.
pub async fn kick(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<KickBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let block = match b.block.as_deref() {
        None | Some("") => None,
        Some("room") => Some(false),
        Some("always") => Some(true),
        Some(_) => return bad(StatusCode::BAD_REQUEST, "block"),
    };
    let Some(who) = Sel::from(b.id, b.player) else {
        return bad(StatusCode::BAD_REQUEST, "player");
    };
    let ok = kick_sel(&b.addr, who, block);
    Json(serde_json::json!({ "ok": ok })).into_response()
}

/// Removes a player (or, by id, a viewer: the same way) on `addr`; `block`: Some(false) not back
/// in this room, Some(true) not on this computer either (needs their device tag; their address
/// and hub id are blocked for the room's life too, so a reset tag doesn't get them back).
pub(crate) fn kick_sel(addr: &str, who: Sel, block: Option<bool>) -> bool {
    let now = Instant::now();
    let mut pass = None;
    let fx = with_party(&host_key(addr), |p| {
        let g = who.pick_any(p)?;
        let id = g.id;
        // Removed (or blocked): their friend pass no longer asks to play again.
        pass = g.meta.friend.clone();
        if let Some(always) = block {
            let b = Block {
                tag_sha256: g.meta.who.tag_sha256.clone(),
                tag: g.meta.tag.clone(),
                addr: g.meta.who.addr.or(g.ip),
                cid: g.meta.who.cid.clone(),
                name: crate::join_names::effective(&g.name).to_string(),
                at_unix: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0),
                always,
            };
            if always {
                jr::block_always(b.clone());
            }
            p.room.blocked.push(b);
        }
        Some(p.leave(id, "kicked", now))
    })
    .flatten();
    let ok = fx.is_some();
    apply(addr, fx.unwrap_or_default());
    if let Some(id) = pass.filter(|_| ok) {
        if crate::join_friends::revoke(&id) {
            crate::log_at!(
                Info,
                "together",
                "join: {who:?} on {addr} removed: their friend pass is taken back"
            );
            crate::join_net::lobby::changed();
        }
    }
    ok
}

#[derive(serde::Deserialize)]
pub struct AssignBody {
    #[serde(alias = "console", alias = "host")]
    pub(crate) addr: String,
    #[serde(default)]
    pub(crate) player: Option<u8>,
    #[serde(default)]
    pub(crate) id: Option<u64>,
    pub(crate) user: u32,
}

/// The users signed in on `console` now.
async fn signed_in(console: &str) -> Result<Vec<vpad::ConsoleUser>, &'static str> {
    let c = console.to_string();
    match tokio::task::spawn_blocking(move || link::port_for(&c).users(&c)).await {
        Ok(Ok(u)) => {
            users_seen(console, &u);
            Ok(u)
        }
        _ => Err("unreachable"),
    }
}

/// `POST /api/join/assign {addr, player | id, user}` → `{ok, player, seated}`: the host gives
/// this one player a PS5 user ("Give a PS5 user instead", optional: players pick Quick Play on
/// the TV by default since 13.1.12), so their saves stay with one user. Also while they pick or
/// play: their pad is made again, seated in it (or, while the helper's companion starts, as soon
/// as it runs: `seated` false). The user is theirs while they stay, also away within the return
/// window; free again once they leave or move to watching. 400 `player`, 404 `no_guest`, 409
/// `not_waiting` (a viewer, or on the stream's own controller), `signed_out`, `host_user`,
/// `host_unknown`, `in_use`; 502 `unreachable`.
pub async fn assign(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<AssignBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let Some(who) = Sel::from(b.id, b.player) else {
        return bad(StatusCode::BAD_REQUEST, "player");
    };
    match assign_sel(&b.addr, who, b.user).await {
        Ok((player, seated)) => {
            Json(serde_json::json!({ "ok": true, "player": player, "seated": seated }))
                .into_response()
        }
        Err("no_guest") => bad(StatusCode::NOT_FOUND, "no_guest"),
        Err("unreachable") => bad(StatusCode::BAD_GATEWAY, "unreachable"),
        Err(why) => bad(StatusCode::CONFLICT, why),
    }
}

/// [`assign`] once the request is checked: their player, and whether they are seated now.
pub(crate) async fn assign_sel(
    addr: &str,
    who: Sel,
    user: u32,
) -> Result<(u8, bool), &'static str> {
    let key = host_key(addr);
    let users = signed_in(addr).await?;
    let host = host_user(addr).map(|(id, _)| id);
    let given = with_party(&key, |p| {
        let id = who.pick(p)?.id;
        let console = p.console.clone();
        let taken = p.taken_users(id);
        let g = p.guest_mut(id)?;
        if !g.active() || g.viewer() || !(vpad::FIRST_SLOT..=vpad::LAST_SLOT).contains(&g.player) {
            return Some(Err("not_waiting"));
        }
        if g.on_seat() {
            return Some(Err("not_waiting"));
        }
        let (name, front) = match assign_check(&users, host, &taken, user) {
            Ok(v) => v,
            Err(e) => return Some(Err(e)),
        };
        g.assigned = Some(Assigned {
            user,
            name: name.clone(),
            owner: front,
            by: By::Host,
        });
        // Quick Play (13.1.12): giving a user is optional, also while they pick or play (their
        // pad is made again in it) or after a take back (the host's choice gives it back).
        g.qp.fresh();
        g.qp.had = None;
        g.awaits_seat = !g.slot_open;
        Some(Ok((
            g.id,
            g.player,
            g.slot_open,
            g.pad_token.clone(),
            console,
            name,
        )))
    })
    .flatten();
    let (id, player, had_pad, token, console, name) = match given {
        None => return Err("no_guest"),
        Some(Err(e)) => return Err(e),
        Some(Ok(v)) => v,
    };
    crate::log_at!(
        Info,
        "together",
        "join: the host gave Player {player} (guest {id}) on {console} the user {name}"
    );
    if had_pad {
        // Their user signed out mid-game and the host gave another one: the pad is made again in
        // it (the old one goes first).
        link::send(
            &console,
            link::Cmd::Close {
                slot: player,
                token,
            },
        );
        with_party(&key, |p| {
            if let Some(g) = p.guest_mut(id).filter(|g| g.active()) {
                g.slot_open = false;
                g.awaits_seat = true;
                g.user_gone = false;
            }
        });
    }
    // Seated now if the helper's companion runs; else as soon as it does (companion_seen).
    seat_waiting(&console).await;
    let seated = with_party(&key, |p| {
        p.guests
            .iter()
            .any(|g| g.id == id && g.active() && !g.awaits_seat && g.slot_open)
    })
    .unwrap_or(false);
    Ok((player, seated))
}

#[derive(serde::Deserialize)]
pub struct HostUserBody {
    #[serde(alias = "console", alias = "host")]
    pub(crate) addr: String,
    pub(crate) user: u32,
}

/// `POST /api/join/host_user {addr, user}` → `{ok, host_user: {id, name}}`: the host's own user
/// on that PS5 (Player 1, the one the stream plays as), chosen and confirmed by the host before
/// the room opens. Never given to a player. 409 `open` to change it while a room is open on it
/// (choosing it the first time is fine then), `signed_out`; 502 `unreachable`.
pub async fn host_user_set(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<HostUserBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    match host_user_sel(&b.addr, b.user).await {
        Ok((id, name)) => Json(serde_json::json!({
            "ok": true,
            "host_user": {"id": id, "name": name},
        }))
        .into_response(),
        Err("unreachable") => bad(StatusCode::BAD_GATEWAY, "unreachable"),
        Err(why) => bad(StatusCode::CONFLICT, why),
    }
}

/// [`host_user_set`] once the request is checked.
pub(crate) async fn host_user_sel(addr: &str, user: u32) -> Result<(u32, String), &'static str> {
    let had = host_user(addr).map(|(id, _)| id);
    if with_party(&host_key(addr), |_| ()).is_some() && had.is_some_and(|h| h != user) {
        return Err("open");
    }
    let users = signed_in(addr).await?;
    let Some(u) = users.iter().find(|u| u.id == user) else {
        return Err("signed_out");
    };
    let name = clean_name(Some(&u.name));
    set_host_user(addr, Some((user, name.clone())));
    crate::log_at!(
        Info,
        "together",
        "join: the host's own user on {addr} is {name}"
    );
    Ok((user, name))
}

#[derive(serde::Deserialize)]
pub struct UnblockBody {
    #[serde(default, alias = "console", alias = "host")]
    addr: Option<String>,
    tag: String,
}

/// `POST /api/join/unblock {addr?, tag}`: lets them ask again (this room and this computer).
pub async fn unblock(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<UnblockBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let ok = unblock_tag(b.addr.as_deref(), &b.tag);
    Json(serde_json::json!({ "ok": ok })).into_response()
}

/// Unblocks `tag` on this computer and in the room on `addr` (every room when None).
pub(crate) fn unblock_tag(addr: Option<&str>, tag: &str) -> bool {
    let mut ok = jr::unblock_always(tag);
    with_parties(|m| {
        for (k, p) in m.iter_mut() {
            if addr.is_none_or(|a| host_key(a) == *k) {
                let n = p.room.blocked.len();
                p.room.blocked.retain(|x| !jr::tag_is(x, tag));
                ok |= p.room.blocked.len() != n;
            }
        }
    });
    ok
}

#[derive(serde::Deserialize)]
pub struct SeatBody {
    #[serde(alias = "console", alias = "host")]
    addr: String,
    #[serde(default)]
    player: Option<u8>,
    /// A guest's id: how a viewer (no player number) is named.
    #[serde(default)]
    id: Option<u64>,
    /// 2-4: another pad; 1: give Player 1 (the stream's controller); "back": take Player 1 back;
    /// "watch": to watching; "seat": a viewer to the lowest free player.
    to: serde_json::Value,
}

#[derive(serde::Deserialize)]
pub struct ViewerBody {
    #[serde(alias = "console", alias = "host")]
    addr: String,
    #[serde(default)]
    id: Option<u64>,
    /// Every viewer.
    #[serde(default)]
    all: bool,
    #[serde(default)]
    pause: Option<bool>,
    #[serde(default)]
    talk: Option<bool>,
    /// false: "not now" to this viewer's ask for a seat (true is no word here: yes is the seat
    /// move, `POST /api/join/seat`).
    #[serde(default)]
    seat_ask: Option<bool>,
}

/// `POST /api/join/viewer {addr, id | all: true, pause?, talk?}`: pause or resume a viewer's
/// picture and sound, let a viewer talk or only listen.
pub async fn viewer_set(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<ViewerBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let decline = b.seat_ask == Some(false);
    if b.pause.is_none() && b.talk.is_none() && !decline {
        return bad(StatusCode::BAD_REQUEST, "nothing");
    }
    let who = match (b.all, b.id) {
        (true, _) if decline => return bad(StatusCode::BAD_REQUEST, "id"),
        (true, _) => None,
        (false, Some(id)) => Some(id),
        (false, None) => return bad(StatusCode::BAD_REQUEST, "id"),
    };
    if decline {
        if let Err(why) = decline_seat_ask(&b.addr, who.unwrap_or_default()) {
            return bad(StatusCode::NOT_FOUND, why);
        }
    }
    let changed = if b.pause.is_none() && b.talk.is_none() {
        Ok(0)
    } else {
        set_viewer(&b.addr, who, b.pause, b.talk)
    };
    match changed.map(|n| n.max(usize::from(decline))) {
        Ok(n) => Json(serde_json::json!({"ok": true, "changed": n})).into_response(),
        Err(why) => bad(StatusCode::NOT_FOUND, why),
    }
}

/// The host pauses or resumes viewer `id` (None: every viewer), and lets them talk or not. How
/// many it changed; Err("no_viewer") when `id` is nobody watching (also: a player's id).
pub(crate) fn set_viewer(
    addr: &str,
    id: Option<u64>,
    pause: Option<bool>,
    talk: Option<bool>,
) -> Result<usize, &'static str> {
    let key = host_key(addr);
    let (console, fx, n, roles) = with_party(&key, |p| {
        let ids: Vec<u64> = p
            .guests
            .iter()
            .filter(|g| g.active() && g.viewer() && id.is_none_or(|i| i == g.id))
            .map(|g| g.id)
            .collect();
        if ids.is_empty() && id.is_some() {
            return Err("no_viewer");
        }
        let mut fx = Vec::new();
        let mut n = 0;
        let mut roles = Vec::new();
        for i in ids {
            let mut changed = false;
            if let Some(on) = pause {
                let f = p.set_pause(i, on.then_some(Pause::Host));
                changed |= !f.is_empty();
                fx.extend(f);
            }
            if let Some(g) = p.guest_mut(i) {
                if let Some(t) = talk.filter(|t| *t != g.may_talk) {
                    g.may_talk = t;
                    changed = true;
                    roles.push((i, t));
                    if let Some(c) = &g.conn {
                        fx.push(Effect::Say(
                            c.tx.clone(),
                            Out::Text(serde_json::json!({"viewer": g.viewer_json()})),
                        ));
                    }
                }
            }
            n += usize::from(changed);
        }
        Ok((p.console.clone(), fx, n, roles))
    })
    .ok_or("no_viewer")??;
    apply(&console, fx);
    for (i, t) in roles {
        crate::join_comms::set_role(&console, i, true, t, None);
    }
    Ok(n)
}

/// The host's "not now" to viewer `id`'s ask for a seat ([`Party::decline_seat_ask`]).
pub(crate) fn decline_seat_ask(addr: &str, id: u64) -> Result<(), &'static str> {
    let key = host_key(addr);
    let (console, fx) = with_party(&key, |p| {
        p.decline_seat_ask(id, Instant::now())
            .map(|fx| (p.console.clone(), fx))
    })
    .ok_or("no_ask")??;
    apply(&console, fx);
    Ok(())
}

/// A player moves to watching (the host's "Move to viewers"): their controller is taken off the
/// console and their seat is free at once; their socket, picture and sound stay, now as a
/// viewer's (no reconnect). 409 words: the module's header.
pub(crate) fn to_viewer(addr: &str, who: Sel) -> Result<u8, &'static str> {
    let key = host_key(addr);
    let now = Instant::now();
    let (console, fx, id, talk) = with_party(&key, |p| {
        let g = who.pick(p).ok_or("no_guest")?;
        if g.viewer() {
            return Err("viewer");
        }
        // One of several controllers on one PS5 shares a socket's picture: not a viewer's.
        if p.group_of(g).is_some() {
            return Err("group");
        }
        if !g.meta.caps.iter().any(|c| c == "viewers") {
            return Err("old_client");
        }
        let (max, n) = (p.viewers_max(), p.viewers_in() as u8);
        if max == 0 {
            return Err("no_viewers");
        }
        if n >= max {
            return Err("viewers_full");
        }
        let id = g.id;
        let console = p.console.clone();
        p.room.ready_gone(id, now);
        let g = p.guest_mut(id).ok_or("no_guest")?;
        let was = g.player;
        let mut fx = Vec::new();
        if g.slot_open {
            g.slot_open = false;
            fx.push(Effect::Link(link::Cmd::Close {
                slot: g.player,
                token: g.pad_token.clone(),
            }));
        }
        if g.player == STREAM_SEAT && g.seat_move == SeatMove::No {
            g.seat_input_at = None;
            fx.push(Effect::SeatPad(id, None));
            fx.push(Effect::Seat(None));
        }
        // The role first: from here on nothing of theirs reaches the console.
        g.stats.watch.paused.store(false, Ordering::Relaxed);
        g.stats.watch.on.store(true, Ordering::Relaxed);
        g.seat_move = SeatMove::No;
        g.player = 0;
        g.playing = true;
        g.cross_guard = false;
        g.plays_as = None;
        g.seat = None;
        g.seat_note = None;
        // Viewers need no user: the one they had is free for another player.
        g.assigned = None;
        g.qp = quickplay::QuickPick::default();
        g.awaits_seat = false;
        g.user_gone = false;
        g.meta.me = false;
        // "Let all from that PS5 in" was about its players.
        g.group_ok = false;
        g.pause = None;
        g.watch_since = Some(now);
        if let Some(c) = &g.conn {
            fx.push(Effect::Say(
                c.tx.clone(),
                Out::Text(serde_json::json!({
                    "role": {"role": "viewer", "player": 0, "was": was},
                    "viewer": g.viewer_json(),
                })),
            ));
        }
        fx.push(Effect::Log(format!(
            "join: the host moved Player {was} on {console} to watching (guest {id})"
        )));
        Ok((console, fx, id, g.may_talk))
    })
    .ok_or("not_open")??;
    apply(&console, fx);
    crate::join_comms::set_role(&console, id, true, talk, None);
    Ok(0)
}

/// What a pass needs, checked under the party's lock: `None` the guest may have it.
pub(crate) fn pass_refusal(p: &Party, g: &Guest) -> Option<&'static str> {
    if !g.active() {
        return Some("no_guest");
    }
    // Never the host's own PS5 user for someone from the public Rooms list.
    if g.meta.stranger() {
        return Some("stranger");
    }
    if g.seat_move != SeatMove::No {
        return Some("failed");
    }
    if g.viewer() && !g.meta.caps.iter().any(|c| c == "viewers") {
        return Some("old_client");
    }
    // One of several controllers on one PS5: their picture is the group's, not one player's.
    if p.group_of(g).is_some() {
        return Some("group");
    }
    if p.guests
        .iter()
        .any(|x| x.active() && x.player == STREAM_SEAT && x.id != g.id)
    {
        return Some("not_free");
    }
    None
}

/// The party's side of a pass ([`pass_seat`]): `claim` takes the stream's controller for the guest
/// on the engine's side (false: someone has it). A viewer keeps their viewer's place and takes no
/// player's: they sit in the host's own seat, so the room's player count stays as it was.
pub(crate) fn pass_in(
    p: &mut Party,
    who: Sel,
    now: Instant,
    claim: impl FnOnce(u64) -> bool,
) -> Result<(Vec<Effect>, u64, bool), &'static str> {
    let g = who.pick(p).ok_or("no_guest")?;
    if let Some(why) = pass_refusal(p, g) {
        return Err(why);
    }
    let id = g.id;
    if g.on_seat() {
        return Err("not_free"); // already theirs
    }
    if !claim(id) {
        return Err("not_free");
    }
    p.room.ready_gone(id, now);
    let g = p.guest_mut(id).ok_or("no_guest")?;
    let viewer = g.viewer();
    let was = g.player;
    let mut fx = Vec::new();
    if g.slot_open {
        g.slot_open = false;
        fx.push(Effect::Link(link::Cmd::Close {
            slot: g.player,
            token: g.pad_token.clone(),
        }));
    }
    g.passed_from = Some(if viewer { 0 } else { was });
    g.player = STREAM_SEAT;
    g.playing = true;
    g.cross_guard = false;
    g.seat_ask = None;
    g.watch_since = None;
    g.pause = None;
    // The role last: from here their pad states drive the stream's controller.
    g.stats.watch.paused.store(false, Ordering::Relaxed);
    g.stats.watch.on.store(false, Ordering::Relaxed);
    if let Some(c) = &g.conn {
        fx.push(Effect::Say(
            c.tx.clone(),
            Out::Text(serde_json::json!({
                "role": {"role": "player", "player": STREAM_SEAT, "was": was},
            })),
        ));
    }
    fx.push(Effect::Log(format!(
        "join: the host passed the stream's controller on {} to guest {id} and watches",
        p.console
    )));
    Ok((fx, id, viewer))
}

/// The host passes the stream's own controller to a viewer or a player and keeps watching
/// (#1076). 409 words: the module's header.
pub(crate) fn pass_seat(addr: &str, who: Sel) -> Result<u8, &'static str> {
    let key = host_key(addr);
    let console = with_party(&key, |p| p.console.clone()).ok_or("not_open")?;
    if !crate::rp_stream_api::seat_passable(&console) {
        return Err(if session_of(&console).is_some() {
            "not_free"
        } else {
            "no_session"
        });
    }
    let (fx, id, was_viewer) = with_party(&key, |p| {
        // The engine's own record first (under the party's lock, as the watch reads it): the
        // stream's controller is theirs, passed; their input reaches it from here on.
        pass_in(p, who, Instant::now(), |id| {
            crate::rp_stream_api::pass_seat(&console, id)
        })
    })
    .ok_or("not_open")??;
    apply(&console, fx);
    if was_viewer {
        crate::join_comms::set_role(&console, id, false, false, Some(STREAM_SEAT));
    }
    Ok(STREAM_SEAT)
}

/// What giving a viewer a seat needs next.
enum ToSeat {
    Try(u8, String),
    Full,
}

/// A viewer gets a seat (the host's "Give a seat"): Player `want`, or the lowest free one. Their
/// player number is held while its controller is made ([`SeatMove::Seating`]); they stay a
/// viewer until it is theirs, and go back to watching if it cannot be made. No reconnect.
pub(crate) async fn to_seat(addr: &str, id: u64, want: Option<u8>) -> Result<u8, &'static str> {
    let key = host_key(addr);
    let console = with_party(&key, |p| p.console.clone()).ok_or("not_open")?;
    let c = console.clone();
    match tokio::task::spawn_blocking(move || helper_has_vpad(&c)).await {
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => return Err("old_helper"),
        _ => return Err("failed"),
    }
    let mut tried = Vec::new();
    loop {
        let step = with_party(&key, |p| -> Result<ToSeat, &'static str> {
            let g = p
                .guests
                .iter()
                .find(|g| g.id == id && g.active())
                .ok_or("no_guest")?;
            if !g.viewer() {
                return Err("not_viewer");
            }
            if !g.meta.caps.iter().any(|c| c == "viewers") {
                return Err("old_client");
            }
            // Their place among the players, held from now (their viewer's place is free).
            let holding = g.seat_move == SeatMove::Seating;
            if !holding && g.seat_move != SeatMove::No {
                return Err("failed");
            }
            let seats = usize::from(p.settings.max_players.clamp(1, MAX_GUESTS));
            let taken = p.guests_in() - usize::from(holding);
            if taken >= seats {
                return Ok(ToSeat::Full);
            }
            let last = (vpad::FIRST_SLOT + p.settings.max_players.clamp(1, MAX_GUESTS) - 1)
                .min(vpad::LAST_SLOT);
            // (the number they already hold from a try before does not count as taken)
            let free = |n: u8| {
                (vpad::FIRST_SLOT..=last).contains(&n)
                    && !tried.contains(&n)
                    && !p
                        .guests
                        .iter()
                        .any(|x| x.active() && x.id != id && x.player == n)
            };
            let n = match want {
                Some(n) if free(n) => n,
                Some(_) => return Err("not_free"),
                None => match (vpad::FIRST_SLOT..=last).find(|n| free(*n)) {
                    Some(n) => n,
                    None => return Ok(ToSeat::Full),
                },
            };
            let g = p.guest_mut(id).ok_or("no_guest")?;
            g.seat_move = SeatMove::Seating;
            g.player = n;
            Ok(ToSeat::Try(n, g.pad_token.clone()))
        })
        .ok_or("not_open")?;
        // Back to watching: the number held is let go.
        let back = |why: &'static str| {
            with_party(&key, |p| {
                if let Some(g) = p.guest_mut(id).filter(|g| g.seat_move == SeatMove::Seating) {
                    g.seat_move = SeatMove::No;
                    g.player = 0;
                }
            });
            Err(why)
        };
        let (player, token) = match step {
            Ok(ToSeat::Try(n, t)) => (n, t),
            Ok(ToSeat::Full) => return back("full"),
            Err(why) => return back(why),
        };
        // A viewer has no user (it was freed as they moved to watching): a free Quick Play guest
        // if there is one, else their pad has nobody on it and they pick on the TV in turn, as a
        // new player does.
        let seat = assigned_seat(&key, id, player)
            .or_else(|| quickplay::give_leftover(&key, &console, id, player));
        let r = open_slot(&console, player, &token, seat.as_ref()).await;
        if r == link::OpenResult::Busy && want.is_none() {
            tried.push(player);
            continue;
        }
        if !r.is_ok() {
            return back(if r == link::OpenResult::Busy {
                "not_free"
            } else {
                "failed"
            });
        }
        let now = Instant::now();
        let fx = with_party(&key, |p| {
            let g = p
                .guest_mut(id)
                .filter(|g| g.active() && g.seat_move == SeatMove::Seating)?;
            g.seat_move = SeatMove::No;
            g.slot_open = true;
            g.playing = false;
            g.cross_guard = true;
            g.moved = false;
            g.cross_open = false;
            g.pad_made(&r, Some(seat.clone()));
            g.pause = None;
            g.may_talk = false;
            g.watch_since = None;
            g.joined_at = now;
            // The role last: only now may their input reach the console, on a pad that is theirs.
            g.stats.watch.paused.store(false, Ordering::Relaxed);
            g.stats.watch.on.store(false, Ordering::Relaxed);
            let note = serde_json::json!({"role": {"role": "player", "player": player, "was": 0}});
            let mut fx = vec![Effect::Log(format!(
                "join: the host gave viewer {id} on {console} a seat: Player {player}"
            ))];
            if let Some(c) = &g.conn {
                fx.push(Effect::Say(c.tx.clone(), Out::Text(note)));
            }
            Some(fx)
        })
        .flatten();
        let Some(fx) = fx else {
            // Removed or gone while the pad was made: nobody to close it later.
            link::send(
                &console,
                link::Cmd::Close {
                    slot: player,
                    token,
                },
            );
            return back("no_guest");
        };
        apply(&console, fx);
        crate::join_comms::set_role(&console, id, false, false, Some(player));
        return Ok(player);
    }
}

/// `POST /api/join/seat`: Move to Player N, Give Player 1, Take Player 1 back.
pub async fn seat(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<SeatBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let Some(who) = Sel::from(b.id, b.player) else {
        return bad(StatusCode::BAD_REQUEST, "player");
    };
    match move_sel(&b.addr, who, &b.to).await {
        Ok(player) => Json(serde_json::json!({"ok": true, "player": player})).into_response(),
        Err(why) => conflict(why, serde_json::json!({})),
    }
}

/// A seat change for a player or (by id) a viewer: `to` "watch" moves a player to watching,
/// "seat" or 2-4 gives a viewer a seat, and the rest are a player's moves ([`move_seat`]).
pub(crate) async fn move_sel(
    addr: &str,
    who: Sel,
    to: &serde_json::Value,
) -> Result<u8, &'static str> {
    if to.as_str() == Some("watch") {
        return to_viewer(addr, who);
    }
    if to.as_str() == Some("pass") {
        return pass_seat(addr, who);
    }
    // (id, a viewer, their player number)
    let found = with_party(&host_key(addr), |p| {
        who.pick(p).map(|g| (g.id, g.viewer(), g.player))
    })
    .ok_or("not_open")?;
    let (id, viewer, player) = found.ok_or("no_guest")?;
    if viewer {
        let want = match (to.as_str(), to.as_u64()) {
            (Some("seat"), _) => None,
            // Never the stream's own controller straight from watching: a seat first.
            (None, Some(n)) if n != u64::from(STREAM_SEAT) => {
                Some(u8::try_from(n).map_err(|_| "bad")?)
            }
            _ => return Err("bad"),
        };
        return to_seat(addr, id, want).await;
    }
    if to.as_str() == Some("seat") {
        return Err("not_viewer");
    }
    move_seat(addr, player, to).await
}

/// What a seat change needs, checked under the lock.
enum SeatPlan {
    Back,
    Give(u64),
    Move { id: u64, from: u8, token: String },
}

pub(crate) async fn move_seat(
    addr: &str,
    player: u8,
    to: &serde_json::Value,
) -> Result<u8, &'static str> {
    let key = host_key(addr);
    let console = with_party(&key, |p| p.console.clone()).ok_or("not_open")?;
    let to_back = to.as_str() == Some("back");
    let to_n = to.as_u64().map(|n| n as u8);
    let seat_free = crate::rp_stream_api::stream_seat_free(&console);
    let plan = with_party(&key, |p| -> Result<SeatPlan, &'static str> {
        let g = Sel::Player(player).pick(p).ok_or("no_guest")?;
        if to_back {
            return if g.player == STREAM_SEAT {
                Ok(SeatPlan::Back)
            } else {
                Err("not_on_seat")
            };
        }
        let to = to_n.ok_or("bad")?;
        if to == STREAM_SEAT {
            if g.meta.stranger() {
                return Err("stranger");
            }
            if !p.settings.stream_seat {
                return Err("no_stream_seat");
            }
            if !seat_free
                || p.guests
                    .iter()
                    .any(|x| x.active() && x.player == STREAM_SEAT)
            {
                return Err("not_free");
            }
            return Ok(SeatPlan::Give(g.id));
        }
        let last = (vpad::FIRST_SLOT + p.settings.max_players.clamp(1, MAX_GUESTS) - 1)
            .min(vpad::LAST_SLOT);
        if !(vpad::FIRST_SLOT..=last).contains(&to)
            || p.guests.iter().any(|x| x.active() && x.player == to)
        {
            return Err("not_free");
        }
        if g.player == STREAM_SEAT {
            return Err("not_on_seat");
        }
        Ok(SeatPlan::Move {
            id: g.id,
            from: g.player,
            token: g.pad_token.clone(),
        })
    })
    .ok_or("not_open")??;
    match plan {
        SeatPlan::Back => {
            let fx =
                with_party(&key, |p| p.give_back_seat("the host took it back")).unwrap_or_default();
            apply(&console, fx);
            Ok(STREAM_SEAT)
        }
        SeatPlan::Give(id) => {
            let fx = with_party(&key, |p| {
                let g = p.guest_mut(id)?;
                let mut fx = Vec::new();
                if g.slot_open {
                    g.slot_open = false;
                    fx.push(Effect::Link(link::Cmd::Close {
                        slot: g.player,
                        token: g.pad_token.clone(),
                    }));
                }
                g.player = STREAM_SEAT;
                g.playing = true;
                g.cross_guard = false;
                fx.push(Effect::Seat(Some(id)));
                fx.push(Effect::Log(format!(
                    "join: the host gave the stream's controller on {console} to guest {id}"
                )));
                Some(fx)
            })
            .flatten()
            .ok_or("no_guest")?;
            apply(&console, fx);
            crate::rp_stream_api::guest_seat(&console, Some(id));
            Ok(STREAM_SEAT)
        }
        SeatPlan::Move { id, from, token } => {
            let to = to_n.unwrap_or(from);
            link::send(
                &console,
                link::Cmd::Close {
                    slot: from,
                    token: token.clone(),
                },
            );
            // Their own user moves with them; with none, the pad on the new number has nobody on
            // it and they pick on the TV in turn.
            let seat = assigned_seat(&key, id, to);
            let r = open_slot(&console, to, &token, seat.as_ref()).await;
            let ok = r.is_ok();
            // Removed or left while the pad was being made: nobody to move, so the new pad goes
            // again (nothing else would close it) and the old one stays closed.
            let gone = !with_party(&key, |p| p.guests.iter().any(|g| g.id == id && g.active()))
                .unwrap_or(false);
            if gone {
                if ok {
                    link::send(&console, link::Cmd::Close { slot: to, token });
                }
                return Err("no_guest");
            }
            let fx = with_party(&key, |p| {
                let g = p.guest_mut(id).filter(|g| g.active())?;
                if ok {
                    g.player = to;
                    g.slot_open = true;
                    g.pad_made(&r, Some(seat.clone()));
                    let note = serde_json::json!({"seat": {"player": to, "was": from}});
                    g.conn
                        .as_ref()
                        .map(|c| vec![Effect::Say(c.tx.clone(), Out::Text(note))])
                } else {
                    g.slot_open = false;
                    None
                }
            })
            .flatten()
            .unwrap_or_default();
            apply(&console, fx);
            if ok {
                crate::log_at!(
                    Info,
                    "together",
                    "join: the host moved Player {from} to Player {to} on {console}"
                );
                Ok(to)
            } else {
                // Back where they were, in their own user (best effort).
                let back = assigned_seat(&key, id, from);
                let _ = open_slot(&console, from, &token, back.as_ref()).await;
                with_party(&key, |p| {
                    if let Some(g) = p.guest_mut(id) {
                        g.slot_open = true;
                    }
                });
                Err("failed")
            }
        }
    }
}

/// Previews answered (join_room.rs `PreviewLimit`).
static PREVIEWS: Mutex<Option<jr::PreviewLimit>> = Mutex::new(None);

/// The preview of the room on `key` (None: none open).
pub(crate) fn preview_of(key: &str) -> Option<serde_json::Value> {
    let now = Instant::now();
    let stream = live_codec_info(key);
    let link = with_party(key, |p| p.console.clone())
        .and_then(|c| crate::rp_stream_api::console_rtt_ms(&c))
        .map(|ms| {
            (
                ms,
                crate::join_route::engine_tier(Some(ms), false, None).map_or("poor", |t| t.word()),
            )
        });
    with_party(key, |p| {
        let mut players = vec![jr::PreviewPlayer {
            name: crate::join_names::effective(&p.host_name).to_string(),
            seat: 1,
            kind: "host",
            tier: None,
            rtt_ms: None,
        }];
        // Players only: who watches is a count (`room.viewers`), never names.
        let seated = p.guests.iter().filter(|g| g.active() && !g.viewer());
        players.extend(seated.map(|g| {
            let (_, tier, _) = g.route_tier(now);
            jr::PreviewPlayer {
                name: crate::join_names::effective(&g.name).to_string(),
                seat: g.player,
                kind: match (g.client.kind.as_deref(), g.client.app.as_deref()) {
                    (Some("ps5"), _) => "ps5",
                    (Some("ps4"), _) => "ps4",
                    (_, Some(_)) => "app",
                    _ => "web",
                },
                tier,
                rtt_ms: g.stats.rtt_now(),
            }
        }));
        jr::preview(&jr::PreviewIn {
            host_name: crate::join_names::effective(&p.host_name).to_string(),
            host_tag: jr::host_tag(),
            cfg: p.settings.room.clone(),
            size: p.settings.max_players.clamp(1, MAX_GUESTS) + 1,
            password: jr::has_password(),
            game: p.room.game.clone(),
            stream: stream.clone(),
            codec: codec_word(&p.console),
            host_link: link,
            players,
            asking: p.pending.len(),
            open_for: now.saturating_duration_since(p.room.opened_at),
            viewers: (p.viewers_in() as u8, p.viewers_max()),
            locked: p.room.locked,
        })
    })
}

fn live_codec_info(key: &str) -> Option<serde_json::Value> {
    let console = with_party(key, |p| p.console.clone())?;
    let (codec, kbps) = crate::rp_stream_api::live_video(&console)?;
    Some(serde_json::json!({
        "codec": if codec == "h264" { "h264" } else { "hevc" },
        "hdr": codec == "h265_hdr",
        "kbps": kbps,
    }))
}

/// The open room a preview is for: the only one (or the one whose lobby id is `room`).
fn preview_key(room: Option<&str>) -> Option<String> {
    let lobby = crate::join_net::lobby::lobby_id();
    with_parties(|m| {
        if let Some(r) = room.filter(|r| !r.is_empty()) {
            if lobby.as_deref() != Some(r) {
                return None;
            }
        }
        (m.len() == 1).then(|| m.keys().next().cloned()).flatten()
    })
}

#[derive(serde::Deserialize, Default)]
pub struct PreviewQuery {
    #[serde(default)]
    room: Option<String>,
}

/// `GET /api/join/preview` (public on the home network and Tailscale).
pub async fn preview(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    Query(q): Query<PreviewQuery>,
) -> Response {
    let now = Instant::now();
    if let Some(r) = crate::public_limit::PREVIEW.gate(peer.ip()) {
        return r;
    }
    if !peer.ip().is_loopback() {
        let r = PREVIEWS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert_with(jr::PreviewLimit::default)
            .take(peer.ip(), now);
        if let Err(s) = r {
            return crate::public_limit::slow_down(s);
        }
    }
    let Some(key) = preview_key(q.room.as_deref()) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"why": "no_room"})),
        )
            .into_response();
    };
    match preview_of(&key) {
        Some(v) => Json(v).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"why": "no_room"})),
        )
            .into_response(),
    }
}

// ── The rooms list, through this engine (design 10.1 `GET /api/join/rooms`) ─────────────────────

/// The hub's HTTP base for its WebSocket address (`wss://hub/ws` → `https://hub`), this engine's
/// own built-in hub over loopback.
pub(crate) fn hub_http(ws_url: &str) -> Option<String> {
    let url = crate::builtin_hub::dial(ws_url).unwrap_or_else(|| ws_url.to_string());
    let (scheme, rest) = url
        .strip_prefix("wss://")
        .map(|r| ("https", r))
        .or_else(|| url.strip_prefix("ws://").map(|r| ("http", r)))?;
    let host = rest.split('/').next()?;
    (!host.is_empty()).then(|| format!("{scheme}://{host}"))
}

/// The hub's `host[:port]` from its WebSocket address (`wss://hub.example/ws` → `hub.example`), as
/// the apps' join links name it. The address in the settings, not the loopback a built-in hub dials.
pub(crate) fn hub_host(ws_url: &str) -> Option<String> {
    let rest = ws_url
        .strip_prefix("wss://")
        .or_else(|| ws_url.strip_prefix("ws://"))?;
    let host = rest.split('/').next()?;
    (!host.is_empty()).then(|| host.to_string())
}

/// A list answer tagged with the hub it came from (`"hub"`), so a room picked from it is joined on
/// that hub and not the default one (a custom hub's list, the default hub's knock).
fn tag_list(path: &str, body: String) -> String {
    if !(path == "/rooms" || path.starts_with("/rooms?")) {
        return body;
    }
    let Some(host) = hub_host(&settings().hub_url) else {
        return body;
    };
    match serde_json::from_str::<serde_json::Value>(&body) {
        Ok(serde_json::Value::Object(mut m)) => {
            m.insert("hub".into(), serde_json::Value::String(host));
            serde_json::Value::Object(m).to_string()
        }
        _ => body,
    }
}

/// The hub said "slow down" until then: asks wait it out here instead of going out.
static HUB_WAIT: Mutex<Option<Instant>> = Mutex::new(None);
/// Answers kept a few seconds by query (the hub caches too; this spares the trip).
type HubCache = HashMap<String, (Instant, u16, String)>;
static HUB_CACHE: Mutex<Option<HubCache>> = Mutex::new(None);
const HUB_CACHE_FOR: Duration = Duration::from_secs(5);

#[derive(serde::Deserialize, Default)]
pub struct RoomsQuery {
    /// Friends lookup (`/api/join/rooms/status?r=`): lobby ids (comma separated, at most 16).
    #[serde(default)]
    r: Option<String>,
}

fn lobby_ids_ok(s: &str) -> bool {
    // 16-32 like the apps (`hubRooms.ts`): today's hub hands out 22, another hub may not.
    s.len() <= 16 * 33
        && s.split(',').all(|id| {
            (16..=32).contains(&id.len())
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

/// The hub path of the friends lookup for `ids` (None: bad ids).
pub(crate) fn status_path(ids: &str) -> Option<String> {
    lobby_ids_ok(ids).then(|| format!("/rooms/status?r={ids}"))
}

/// The hub path of one room's preview (None: a bad id).
pub(crate) fn preview_path(id: &str) -> Option<String> {
    (lobby_ids_ok(id) && !id.contains(',')).then(|| format!("/rooms/{id}/preview"))
}

/// The hub path of the list, with its own query passed on (only its known keys, each short).
pub(crate) fn rooms_path(query: Option<&str>) -> Option<String> {
    let keep: Vec<&str> = query
        .unwrap_or("")
        .split('&')
        .filter(|kv| {
            let k = kv.split('=').next().unwrap_or("");
            matches!(
                k,
                "sort"
                    | "game"
                    | "free"
                    | "nopw"
                    | "proto"
                    | "lang"
                    | "region"
                    | "near"
                    | "me"
                    | "page"
                    | "net"
                    | "locked"
                    | "only"
            ) && kv.len() <= 300 // a 32-character search, percent-encoded (CJK: 9 bytes each)
        })
        .collect();
    Some(if keep.is_empty() {
        "/rooms".to_string()
    } else {
        format!("/rooms?{}", keep.join("&"))
    })
}

/// The hub path of the cover lookup for art `ids` (None: not ids): 1 to 64 ids of 10 base64url
/// characters, comma separated, as the hub's list gives them.
pub(crate) fn art_path(ids: &str) -> Option<String> {
    use ps5upload_hub::rooms::{ART_ID_LEN, ART_MAX_IDS};
    let ok = ids.len() <= ART_MAX_IDS * (ART_ID_LEN + 1)
        && ids.split(',').all(|id| {
            id.len() == ART_ID_LEN
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        });
    ok.then(|| format!("/rooms/art?i={ids}"))
}

/// `GET /api/join/rooms?<the hub's /rooms query>`: the hub's public list, from the hub in the
/// settings, for this engine's own UIs (one place for the custom hub and caching). The same paths
/// as the hub's: `/api/join/rooms/status?r=<ids>` (friends lookup) and
/// `/api/join/rooms/<id>/preview` (Details through the hub). A hub's 429 comes back as it was
/// (`Retry-After`), and further asks wait it out here (with a little jitter) instead of going out.
pub async fn rooms_proxy(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    uri: axum::http::Uri,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    hub_proxy(rooms_path(uri.query()), Ask::Rooms).await
}

/// `GET /api/join/rooms/status?r=<lobby ids>`: the hub's `/rooms/status` (friends' rooms open).
pub async fn rooms_status_proxy(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<RoomsQuery>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    hub_proxy(q.r.as_deref().and_then(status_path), Ask::Rooms).await
}

#[derive(serde::Deserialize, Default)]
pub struct RoomsArtQuery {
    /// Art ids from the list (comma separated, at most 64).
    #[serde(default)]
    i: Option<String>,
}

/// `GET /api/join/rooms/art?i=<art ids>`: the hub's `/rooms/art` (the blur codes of the covers
/// on the list's cards, by the ids the list gave). 400 `bad` for anything that is not ids; a hub
/// without it answers its own 404, passed on (the apps then show a letter).
pub async fn rooms_art_proxy(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<RoomsArtQuery>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    hub_proxy(q.i.as_deref().and_then(art_path), Ask::Rooms).await
}

#[derive(serde::Deserialize, Default)]
pub struct RoomsFindQuery {
    /// A room code's fingerprint (`ck`, 22 base64url characters).
    #[serde(default)]
    k: Option<String>,
}

/// The hub path of the lookup by code for the fingerprint `k` (None: not one).
pub(crate) fn find_path(k: &str) -> Option<String> {
    ps5upload_hub::rooms::valid_ck(k).then(|| format!("/rooms/find?k={k}"))
}

/// `GET /api/join/rooms/find?k=<ck>` (13.1.10): the hub's `/rooms/find` (the room whose card
/// carries this code fingerprint), its answers passed on as they are: 200, 404 `no_room`, 429
/// `rate_limited` (with `Retry-After`; a hub before 13.1.10: its own 404). 400 `bad` for
/// anything that is not a fingerprint. Never cached, and a 429 here holds up only lookups by
/// code, not the list.
pub async fn rooms_find_proxy(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<RoomsFindQuery>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    hub_proxy(q.k.as_deref().and_then(find_path), Ask::Find).await
}

#[derive(serde::Deserialize, Default)]
pub struct ConsolesFindQuery {
    /// A console code's fingerprint (`cc`, 22 base64url characters).
    #[serde(default)]
    k: Option<String>,
}

/// The hub path of the console lookup for the fingerprint `k` (None: not one).
pub(crate) fn console_find_path(k: &str) -> Option<String> {
    ps5upload_hub::rooms::valid_cc(k).then(|| format!("/consoles/find?k={k}"))
}

/// `GET /api/join/consoles/find?k=<cc>` (13.1.13): the hub's `/consoles/find` (the PS5Upload
/// Play waiting room showing this console code, and the console's key), its answers passed on as
/// they are: 200 `{"room","pk"}`, 404 `no_console`, 429 `rate_limited` (with `Retry-After`; its
/// misses share the hub's buckets with `/rooms/find`; a hub before 13.1.13: its own 404). 400
/// `bad` for anything that is not a fingerprint. Never cached.
pub async fn consoles_find_proxy(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<ConsolesFindQuery>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    hub_proxy(q.k.as_deref().and_then(console_find_path), Ask::Find).await
}

/// The hub's `/self/find` for a code's lookup id (join_self.rs `find`).
pub(crate) async fn self_find(l: Option<&str>) -> Response {
    let path = l
        .filter(|l| ps5upload_hub::self_codes::valid_lookup(l))
        .map(|l| format!("/self/find?l={l}"));
    hub_proxy(path, Ask::Find).await
}

/// Tests: the console lookup through this engine's proxy (status and body).
#[cfg(test)]
pub(crate) async fn consoles_find_proxy_for_test(k: &str) -> (u16, String) {
    let r = hub_proxy(console_find_path(k), Ask::Find).await;
    let code = r.status().as_u16();
    let body = axum::body::to_bytes(r.into_body(), 64 * 1024)
        .await
        .unwrap_or_default();
    (code, String::from_utf8_lossy(&body).into_owned())
}

/// Tests: the lookup by code through this engine's proxy (status and body).
#[cfg(test)]
pub(crate) async fn rooms_find_proxy_for_test(k: &str) -> (u16, String) {
    let r = hub_proxy(find_path(k), Ask::Find).await;
    let code = r.status().as_u16();
    let body = axum::body::to_bytes(r.into_body(), 64 * 1024)
        .await
        .unwrap_or_default();
    (code, String::from_utf8_lossy(&body).into_owned())
}

/// Tests: the art lookup through this engine's proxy (status and body).
#[cfg(test)]
pub(crate) async fn rooms_art_proxy_for_test(ids: &str) -> (u16, String) {
    let r = hub_proxy(art_path(ids), Ask::Rooms).await;
    let code = r.status().as_u16();
    let body = axum::body::to_bytes(r.into_body(), 64 * 1024)
        .await
        .unwrap_or_default();
    (code, String::from_utf8_lossy(&body).into_owned())
}

/// `GET /api/join/rooms/{id}/preview`: the hub's relayed preview of one room.
pub async fn rooms_preview_proxy(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    hub_proxy(preview_path(&id), Ask::Rooms).await
}

/// What a proxied ask is: the list and its lookups share a wait after a 429 and a short cache;
/// a lookup by code has neither (its 429 is about wrong codes, and a room just found or gone
/// must show at once).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Ask {
    Rooms,
    Find,
}

/// One proxied ask of the hub at `path` (None: a bad ask).
async fn hub_proxy(path: Option<String>, ask: Ask) -> Response {
    let Some(base) = hub_http(&settings().hub_url) else {
        return bad(StatusCode::BAD_GATEWAY, "hub");
    };
    let Some(path) = path else {
        return bad(StatusCode::BAD_REQUEST, "bad");
    };
    let now = Instant::now();
    if let Some(t) = HUB_WAIT
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .filter(|_| ask == Ask::Rooms)
    {
        if t > now {
            return crate::public_limit::slow_down(t.duration_since(now).as_secs().max(1));
        }
    }
    let cached = HUB_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|m| m.get(&path).cloned());
    if let Some((at, code, body)) = cached.filter(|_| ask == Ask::Rooms) {
        if now.saturating_duration_since(at) < HUB_CACHE_FOR {
            return hub_answer(code, tag_list(&path, body), None);
        }
    }
    let url = format!("{base}{path}");
    let got = tokio::task::spawn_blocking(move || {
        let cfg = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(6)))
            .build();
        let agent = ureq::Agent::new_with_config(cfg);
        let mut r = agent
            .get(&url)
            .header(
                ps5upload_hub::client::CLIENT_HEADER,
                crate::join_net::hub::client_id(),
            )
            .call()
            .map_err(|e| e.to_string())?;
        let code = r.status().as_u16();
        let retry = r
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok());
        let body = r
            .body_mut()
            .with_config()
            .limit(64 * 1024)
            .read_to_string()
            .map_err(|e| e.to_string())?;
        Ok::<_, String>((code, retry, body))
    })
    .await;
    let hub = settings().hub_url;
    match got {
        Ok(Ok((code, retry, body))) => {
            // What the list learnt about the rooms server (hub_status.rs): answered, refused as
            // too old, or failed.
            if code == 200 {
                crate::hub_status::note_live(&hub, crate::api_types::HubState::Online, None);
            } else if code == 403 {
                let why = serde_json::from_str::<serde_json::Value>(&body)
                    .ok()
                    .and_then(|v| v.get("why").and_then(|w| w.as_str()).map(str::to_string));
                if let Some(w) = why {
                    crate::hub_status::note_frame_error(&hub, &w);
                }
            } else if code >= 500 {
                crate::hub_status::note_live(
                    &hub,
                    crate::api_types::HubState::Unreachable,
                    Some(format!("http {code}")),
                );
            }
            if code == 429 && ask == Ask::Find {
                let wait = retry.unwrap_or(60).clamp(1, 3600);
                return hub_answer(code, body, Some(wait));
            }
            if code == 429 {
                let wait = Duration::from_secs(retry.unwrap_or(10).clamp(1, 600));
                let mut b = [0u8; 1];
                let _ = getrandom::fill(&mut b);
                let jit = Duration::from_millis(u64::from(b[0]) * 8);
                *HUB_WAIT.lock().unwrap_or_else(|e| e.into_inner()) = Some(now + wait + jit);
                return hub_answer(code, body, Some(wait.as_secs()));
            }
            if code == 200 && ask == Ask::Rooms {
                let mut g = HUB_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                let m = g.get_or_insert_with(HashMap::new);
                if m.len() > 128 {
                    m.clear();
                }
                m.insert(path.clone(), (now, code, body.clone()));
            }
            hub_answer(code, tag_list(&path, body), None)
        }
        Ok(Err(e)) => {
            // Why the hub didn't answer (DNS, refused, TLS, timeout): the app only says "can't
            // reach", so the reason lives in the log and the bug report.
            crate::log_warn!("rooms: hub {base} unreachable: {e}");
            crate::hub_status::note_connect_failed(&hub, &e);
            bad(StatusCode::BAD_GATEWAY, "hub")
        }
        Err(e) => {
            crate::log_warn!("rooms: hub ask failed: {e}");
            bad(StatusCode::BAD_GATEWAY, "hub")
        }
    }
}

fn hub_answer(code: u16, body: String, retry: Option<u64>) -> Response {
    let mut r = (
        StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY),
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response();
    if let Some(s) = retry {
        if let Ok(v) = axum::http::HeaderValue::from_str(&s.to_string()) {
            r.headers_mut().insert(axum::http::header::RETRY_AFTER, v);
        }
    }
    r
}

// ── The hosted-by marker on the console (helper `play.room`, method 203) ────────────────────────

/// The helper keeps a room this long unless told again (`ttl_s`); it is sent on every change and
/// at least every third of it.
pub(crate) const MARKER_TTL_S: u64 = 90;
const MARKER_LOOK: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
const MARKER_OLD_HELPER: Duration = Duration::from_secs(30 * 60);

fn bars(tier: Option<&str>) -> u8 {
    match tier {
        Some("excellent") => 4,
        Some("good") => 3,
        Some("playable") => 2,
        Some("poor") => 1,
        _ => 0,
    }
}

/// The room as the console's helper shows it to Minion and PS5Upload Play (`play.room` R: the
/// helper's contract in docs/ROOMS_DEVIATIONS.md). Never an address.
pub(crate) fn marker_json(p: &Party, now: Instant) -> serde_json::Value {
    let cfg = &p.settings.room;
    let comms = crate::join_comms::modes(&p.console);
    let players: Vec<serde_json::Value> = p
        .guests
        .iter()
        .filter(|g| g.active() && !g.viewer())
        .take(8)
        .map(|g| {
            let (route, tier, _) = g.route_tier(now);
            serde_json::json!({
                "name": crate::join_names::effective(&g.name),
                "ping_ms": g.stats.rtt_now(),
                "seat": g.player,
                "bars": bars(tier),
                "via": route,
            })
        })
        .collect();
    serde_json::json!({
        "name": cfg.name_for(&p.host_name),
        "visibility": cfg.visibility.word(),
        "locked": p.room.locked,
        "game": p.room.game.as_ref().map(|g| serde_json::json!({"name": g.title, "title_id": g.id})),
        "size": p.settings.max_players.clamp(1, MAX_GUESTS) + 1,
        "players": players,
        "playing": p.host_gone.is_none(),
        "asks": p.pending.len(),
        "chat": comms.chat.word(),
        "voice": comms.voice.word(),
    })
}

/// Keeps the helper on `console` told about its room while it is open, and `{room: null}` once
/// it closes. Runs beside the party's own watch; an older helper is asked again after a while.
pub(crate) fn spawn_marker(key: String, console: String) {
    if cfg!(test) {
        return;
    }
    tokio::spawn(async move {
        let mut sent: Option<(serde_json::Value, Instant)> = None;
        let mut old_until: Option<Instant> = None;
        let mut t = tokio::time::interval(MARKER_LOOK);
        t.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            t.tick().await;
            let now = Instant::now();
            let room = with_party(&key, |p| marker_json(p, now));
            let open = room.is_some();
            if old_until.is_some_and(|u| u > now) {
                if !open {
                    return;
                }
                continue;
            }
            let due = match (&sent, &room) {
                (_, None) => true,
                (None, Some(_)) => true,
                (Some((v, at)), Some(r)) => {
                    v != r || now.saturating_duration_since(*at).as_secs() >= MARKER_TTL_S / 3
                }
            };
            if due {
                let body = serde_json::json!({"room": room, "ttl_s": MARKER_TTL_S});
                let c = console.clone();
                let r = tokio::task::spawn_blocking(move || {
                    ps5upload_core::mgmt::call(
                        &c,
                        ps5upload_core::mgmt::m::PLAY_ROOM,
                        body.to_string().as_bytes(),
                    )
                })
                .await;
                match r {
                    Ok(Ok(_)) => sent = room.clone().map(|v| (v, now)),
                    Ok(Err(e)) if ps5upload_core::console_files::is_unsupported(&e) => {
                        crate::log_at!(
                            Debug,
                            "together",
                            "room: the helper on {console} is too old for play.room"
                        );
                        old_until = Some(now + MARKER_OLD_HELPER);
                    }
                    Ok(Err(e)) => {
                        crate::log_at!(Debug, "together", "room: play.room to {console}: {e:#}");
                    }
                    Err(_) => {}
                }
            }
            if !open {
                return;
            }
        }
    });
}

#[cfg(test)]
mod hub_host_tests {
    use super::{art_path, hub_host};

    #[test]
    fn art_lookups_are_passed_on_only_for_ids() {
        assert_eq!(
            art_path("AAAAAAAAAA").as_deref(),
            Some("/rooms/art?i=AAAAAAAAAA")
        );
        assert_eq!(
            art_path("AAAAAAAAAA,bbbbbbbb-_").as_deref(),
            Some("/rooms/art?i=AAAAAAAAAA,bbbbbbbb-_")
        );
        let many = vec!["AAAAAAAAAA"; 64].join(",");
        assert!(art_path(&many).is_some());
        let more = vec!["AAAAAAAAAA"; 65].join(",");
        assert_eq!(art_path(&more), None);
        for bad in [
            "",
            "short",
            "AAAAAAAAAAA",
            "AAAAAAAAAA,",
            "AAAAAAAAA/",
            "AAAAAAAAAA&x=1",
            "AAAAAAAAA?",
            "../status?r=",
            "AAAAAAAAA%",
        ] {
            assert_eq!(art_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn host_of_hub_addresses() {
        assert_eq!(
            hub_host("wss://hub.phantomptr.com/ws").as_deref(),
            Some("hub.phantomptr.com")
        );
        assert_eq!(
            hub_host("ws://192.168.1.5:19113/hub/ws").as_deref(),
            Some("192.168.1.5:19113")
        );
        assert_eq!(hub_host("https://hub.example/ws"), None);
        assert_eq!(hub_host("wss:///ws"), None);
    }
}
