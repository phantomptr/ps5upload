# Play Rooms in PS5Upload Play (13.0.0)

What the app does for Play Rooms, how it talks to the engine, the hub and the helper, and where it
departs from the designs (the Play Rooms design, 2026-11-28, and the integration design,
2026-11-27, in the docs repo). Code: `src/core/{rooms,chat,voice,seats,textkb,notice}.*`,
`src/net/seal.*`, `src/app/{rooms_net,rooms_ui,room_host,room_overlay,seats_app}.cpp`,
`src/voice/voice_io.cpp`.

## Screens

- **Home** (role-aware): the best next step first — back to a game this PS5 was in (kept 5 minutes,
  `resume.txt`), a friend's room open (the hub's `/rooms/status`, at its `every_s` pace), a pushed
  invite, a game nearby, Play again — then Join a room, Host from this PS5, Settings,
  Thanks & Support, Close. Footer: the PS5Upload this PS5 knows and the version.
- **Join** (the Join list, laid out as the website's Rooms page): two tabs beside the title,
  Public and Private (L2/R2; the one last on show is kept in the settings, `rooms_tab=private`;
  Public by default). A small bar on top with Enter a code and Type an address (← → between them;
  ↑ from the first room comes back to the one it left).
  - **Public**: Your friends' rooms, Shared with you, Nearby, Public rooms (the hub's list, asked
    without `locked=1`), then More rooms. A card: the game's letter on a grey tile, Room name ·
    Host TAG, Game · players · watching · language · region · Needs a password, then the expected
    round trip as bars and words (measured, last time, or about), Works from here and the host's
    connection (Open / Moderate / Strict, the list's `net`); what ✕ does on the right. L1/R1 cycle
    the sorts on the list this PS5 already has (no new ask); △ opens the filter sheet (Has space,
    No password, Works with my version, Close to you (about 70 ms or less), Can watch, Works with
    my connection, Language, Game on the keyboard); "△ Filter · Filters on (N)" while any is on.
    Close to you sends `near=1` (the hub's same-or-neighbouring region, about 30 or 70 ms) and is
    applied here by the best number there is: a measured Details round trip first, then the last
    games with the host, then the hub's estimate (≤ 70 ms; none at all: the hub's word stands).
    No public rooms: "No public rooms right now. This list updates by itself."; with a filter on:
    "No rooms match your filters. Press △ to change them." □ opens Details. A card focused for a
    second fetches its Details (a public card only after the notice): the host engine's preview,
    and for a game nearby a real round trip (5 checks on `/api/join/probe`). Measured values never
    re-sort the card under the cursor.
  - **Private** (heading "Private rooms"): "Private rooms need the host's code to join." beside Enter a code, then "N
    private games running now · M players", "1 private game running now · 1 player" at one (the hub's `private` totals for `locked=1&only=locked`;
    a hub from before the tabs ignores `only` and sends public rooms too: those are left out and
    the line counts the locked cards there are), then the locked cards (rooms::Locked) greyed with
    a padlock: the game when the hub knows it, players, how long it has been open. A locked card
    has no room id, so nothing on it can be joined or knocked on (the focused card says "Private
    room. Ask the host for the code."; ✕ does nothing, no note over the list). A friend's room
    shown in full on Public (its `/rooms/status` `lid`) is not shown again locked. No filters, no
    sorts. None: "No private games right now."
  Each tab's list is read again by itself every 30 s while on show (one page only; a 429's wait
  first), and the cursor stays on its row through it; leaving the list and opening it again goes
  back to that row on that tab once the list has come. Switching tabs puts the cursor on the bar.
  Cover pictures are not drawn (the hub's blur codes would need the engine's decoder on the PS5).
- **Joining a room** = the same flow as an invite: name → password (the keyboard) → waiting (with
  the real round trip and Players on this PS5) → playing. Name taken: ✕ Join as "Sam (2)", □ Pick
  another name. Wrong password: "Wrong password. N tries left." and ✕ types it again.
- **In game**: chat lines bottom-left (the last 3, fading after 6 s, links spelled with "·", rude
  words hidden in quick-only rooms by default), unread count and the mic's state top-right, who is
  talking top-left. **Chat**: TOUCHPAD + △ opens it over the game (the last lines, scrolling back
  through the engine's 50, a row of quick messages, the keyboard: ✕ types, R2 sends, ○ closes; the
  game gets nothing while it is open). **Mic**: TOUCHPAD + L1 on/off; hold TOUCHPAD + R1 to talk.
  How I talk: "Mic on/off" (speech only goes, through the voice gate: never silence) or "Push to
  talk". **Room menu**: TOUCHPAD + □, or hold OPTIONS + TOUCHPAD, then △ (none of a shortcut's
  buttons reach the game, and no PS press follows): your ping and the host's PS5 link, 16 quick messages, Type a message, My
  mic, How I talk, game sound while others talk, Show chat, each person (←/→ volume, □ mute for
  you, △ Tell the host), Rules & responsibility, Leave room. While it is open the game gets
  "nothing pressed".
- **Host** (L1/R1 tabs): My room (the room's line and listing, your PS5 link, asks with source,
  tag, password ✓ and the round trip, players with bars, **Chat** (the room's chat as its host, from the doc's `room.chat_log`: read, quick messages, type), room settings: who can see it,
  password, size, approvals, chat, voice, new players muted, mute all, lock, blocked, name; New
  invite code; Close room), Remote Play, This PS5. Rows are kept by identity, so a new ask never
  moves the cursor. Ending or loosening actions (close, wider visibility, removing the password,
  approvals on, unlock, PS & Create to friends, a friend on the stream's controller, invites
  anywhere) ask in words first and are only for the stream's PS5 user or the console's owner
  when the engine names them (`session.user`, `console.owner`). An ask from the host's own
  device says so and △ is "It's me" (Player 1); a Ready check row shows who said ready; a
  player's menu (△) mutes voice or chat, moves them to a free Player, gives Player 1 (the owner
  only, never to people from Rooms) or takes it back, and removes them. What PS5Upload refused
  (one ready check a minute, …) is said under the list for a few seconds.
- **Host a room from the couch** (13.0.10): with a PS5Upload that takes it (`remote_play.host`
  in the doc), My room with the room closed has **Host a room**, and Home's Host opens it by
  itself once (the owner only, like every loosening action). Four rows (who can join: Anyone
  with the code / Friends / Public; friends who play 1-3; people who can watch: nobody to 4; a
  password, typed on the app's keyboard, □ for none), a fifth when Remote Play is paired as more
  than one PS5 user (who it signs in), then Start: "Start Remote Play on <name> and open the
  room" when nothing streams, else "Open the room". Public asks the notice and the first-time
  confirm as My room does. The first time anyone may watch, "A viewer sees everything on your
  PS5's screen…" shows (once on this PS5, kept up for that visit). **The second-user check**: a
  controller used at the PS5 ends a Remote Play stream signed in as the same user, so when the
  user Remote Play would sign in is signed in here (this app's user or another controller's), the
  screen says so and offers another paired user; with none it says to pair a second PS5 user
  (the FAQ entry "Can I play on the PS5 itself while Play (Remote Play) runs?"). Start's progress
  (starting, the passcode to type in PS5Upload, opening the room) shows under the rows; a refusal
  says why in words; once the room is open the app goes back to My room.
- **Seat asks while the host plays**: a viewer's ask for a seat also shows as a PS5 notification
  ("<name> is watching and asks for a seat"), as an ask to get in does, a few a minute at most.
- **Ready check as a guest**: the host's "Ready?" shows over the game with the seconds left;
  "I'm ready" is first in the Room menu and answers for every player of this PS5.
- **Talking where Create is the game's** (the host lets guests use Create): the mic itself is
  the talk toggle ("How I talk: While my mic is on"), never a game button.
- **Notice** (once per version, Settings › Rules & responsibility shows it again), **Thanks &
  Support** (the names from `client/src/data/supporters.json`, bundled; a newer list from a
  nearby engine's `GET /api/support`; Ko-fi and the site's thanks page as QR codes), **How it
  works** (3 pages, first run), **Controls**.

## Voice

- Capture: `libSceAudioIn` voice chat port, 16 kHz mono, grain 256, its own thread, opened only
  when the person turns the mic on (off on every join). Opus VOIP, wideband, DTX and in-band FEC,
  at the engine's `kbps`/`frame_ms` (24/20 or 12/40).
- Nothing goes out unless: mic on, the room's voice not off, not muted by the host, a live mic
  (silent state 0), the app in front, not paused, and push-to-talk held (Create, kept from the
  game while the guest's PS & Create are blocked) or open mic in an open-mic room **with a
  headset** (no echo cancelling here; the headset bit of `sceAudioOutGetPortState` is 0x40 as in
  PS4 headers — not yet seen on hardware).
- Playback: each speaker (by `sid`) through its own jitter buffer (40–100 ms) and Opus decoder at
  48 kHz, mixed into the game's sound, which dips by "a little" (−6 dB) or "more" (−12 dB) while
  someone talks (50 ms down, 400 ms back). Volume 0–200 % and mute per person, this PS5 only.
- **The host's own voice on the TV** (13.1.13, `room_overlay.cpp` `host_voice_frame`): on a hosting
  screen of an open room whose voice is on, with a PS5Upload whose doc says
  `remote_play.host_voice`, the companion socket asks `{"voice_link": {"on": true, "notice"}}`
  and from then on carries what a host page's Remote Play socket does: the room's bundles in
  (played over the menu's sound: `sound::voices_alone`), `voice`/`comms`/`muted`/`comms_refused`
  (read with `rooms::parse_room_push`), `{"room_mic": …}` and the mic's frames out (voice_io's
  `set_host`: the same capture thread, gate and rules as a guest's). My room has **My mic**,
  **How I talk** and a row per person (←/→ volume, □ mute for this TV); TOUCHPAD + L1 and hold
  TOUCHPAD + R1 work on the host screens. One host voice at a time: the engine hears the last of
  the host's devices to turn the mic on (`mic_from`); when PS5Upload on the computer takes it, the
  TV's mic goes off with a note. A game started on this PS5 closes the app (docs/PHASE0.md), and
  the voice with it: this is for the time Play is open. Not tested on a PS5 yet.

## Wire (as the engines merged into play-13 speak it)

- Chat and voice: API.md "Play Rooms chat and voice" — `{"notice": n}` once the notice is accepted
  (sent on every join when `comms.accepted` is false), `{"chat": {"quick"|"text"}}`,
  `{"mic": ...}`, `{"flag": sid}`, binary up `[0x0A][seq][level][Opus]`, down `[0x0B][n]…`;
  `comms`, `voice` (people by sid, you, pace), `muted`, `chat` (ids, `x`), `chat_history`,
  `comms_refused` (every `why` in words; `notice` shows the notice).
- Hub (PROTOCOL.md "Rooms"): short GETs over the app's own TLS client — `GET /rooms` (sort,
  filters, page), `GET /rooms/status?r=` at `every_s`, `GET /rooms/<id>/preview`. A 429 is waited
  out silently (Retry-After, jittered); other failures back off doubling to about a minute.
- Helper (app API 2): `/v1/version`, `/v1/play/grants` (one-time, pairs without a code: the
  companion hello carries `grant` and `app_id`), `/v1/intent` (read at start: `join`/`rooms` open
  the Join list, `host` the host screen), `id` on `/v1/mesh` entries. Older helpers: everything
  falls back to discovery and the code.

## What the engine speaks with the app (all in the engine since rooms-gaps)

Checked against the real engine by `make -C apps/play e2e-engine` (the engine's
`play_cli_e2e_tests.rs` runs this app's `play-cli`). Where the forms first differed, one was picked
for the engine, PS5Upload UI and this app alike (docs/ROOMS_DEVIATIONS.md "Reconciled"): asks and
guests say how they came as `came` (`via` is `lan`/`internet`); a wrong password is
`{"stage": "refused", "why": "password", "tries_left"}` on the guest socket; a taken name is a
refusal with `suggest`; the status and the room push come in one message; the host's quick message
carries `notice`; a group ask has `players` (names) and `group` (the first player's id); `decide`
also takes `allow: "me"` (the host's own device, Player 1) and the TV can start a `ready` check.
A room handed over from the phone (`…/join/#lobby=<id>&n=&tag=&pw=1&via=`) is joined as that
room's card.

1. **Knocks on the guest socket** (Nearby, Play again, LAN/Tailscale rooms): the hello says
   `"knock": {"via": "rooms"|"friends"|"nearby"|"again"}`, plus `"device"` (base64url of this
   PS5's 16-byte id), `"proto": 2` and `"caps": [...]`. A room with a password answers
   `{"knock": "challenge", "c": "<base64url>", "pk": "<room key>"}`; the app answers
   `{"knock": "sealed", "blob": "<base64url>"}`; then `{"knock": "wait"}` / `{"knock": "no",
   "why", "tries_left"}` or the usual stages. A `name_taken` refusal (with `suggest`) ends the try (the app joins
   again with the name chosen).
2. **The sealed blob** (`src/net/seal.hpp`, checked against Python `cryptography` in `make test`):
   `0x01 ‖ ephemeral P-256 point (65) ‖ nonce (12) ‖ AES-128-GCM(ciphertext ‖ tag)`, key =
   HKDF-SHA256(ECDH x, salt = the challenge's bytes, info = "ps5upload room knock v1", 16 B),
   plaintext `{"secret","gid","challenge"}` (gid "" on the guest socket, the hub's gid on a lobby).
3. **Public and friends' rooms from the PS5 itself** (13.0.15, `src/app/guest_rtc.cpp`,
   ROUTES.md §2): the app joins the room's lobby on the hub (`{"v":1,"t":"join","room":"<id>"}`)
   and knocks with `{"knock": {"via", "name", "device", "proto", "caps", "role"?, "client":
   "ps5", "ver"}}` (`role: "viewer"` to watch). The lobby answers `challenge` (`c`, `pk`: the app
   seals the password with its own `gid` from `joined`), `wait`, `no` (`why`, `left`) or `ok`
   (`token`, the engine's certificate `fp`). After `ok` the app offers WebRTC (one `"join"` data
   channel), checks the answer's certificate against `fp`, trickles what STUN finds, leaves the
   hub once the channel opens, and says the usual hello with the token. Cards show **Works from
   here**.
   **Through this home's PS5Upload** (the fallback, when the app's own way can't cross this
   network): `/api/join/bridge` with `{"bridge": {"v": 2, "lobby": "<id>", "knock": {…the same…}}}`;
   the bridge relays the lobby's knock answers (`challenge` with `pk` and `gid`, `wait`, `no`) and
   takes the app's `{"knock": "sealed"}`, so the password never reaches the bridge in the clear;
   then `{"bridge": "open"}` and the usual hello. With no PS5Upload at home a strict network's
   failure says that PS5Upload at home (or Tailscale) would get through.
4. **Host controls on the companion socket** (`/api/play/app`, token-scoped): `{"room": {key:
   value}}` (visibility, password, approval, chat, voice, start_muted, lock, name),
   `{"kick": {"player", "block": "room"|"always"}}`, `{"unblock": {"tag"}}`, `{"mute": {"player",
   "voice", "chat"} | {"all": true, "voice"}}`, `{"decide": {"ask", "allow": "group"}}`,
   `{"chat": {"quick"}}`. The doc carries `room` (as `GET /api/join`), each guest's `tag`,
   `from_rooms`, `muted`, `group`, each ask's `came`, `tag`, `password_ok`, `rtt_hint`, `players`
   (a group), and `session.user` / `console.owner`. Chat and voice modes and mutes must reach
   `join_comms`. **Hosting** (13.0.10): `{"host": {"set": {"visibility", "size", "viewers",
   "password"?}, "user"?}}` applies the room's settings, starts Remote Play for this console with
   no page (the start route's refusals: `no_credentials`, `no_such_user`, `busy_other`,
   `busy_user`, `busy`; one at a time: `starting`), answers `{"done": "host", "ok", "stage",
   "started", "user"}`, then `{"hosting": {"req", "stage": "passcode" | "room" | "open" |
   "failed", "error"?}}` (`error`: the start's end code such as `asleep`, `rp_off`, `in_use`, or
   `timeout`, `old_helper`, `unreachable`). The doc's `remote_play` has `users: [{name, chosen}]`
   and `host: true`. **Giving a player a PS5 user** (13.1.11; picking on the TV is off): a
   waiting player's row in My room offers "Choose a user" (✕), a list with the desktop's rules
   (`assign_list.hpp`: never the host's own user, in use shown with who has it, signed out
   greyed, last time's user first, nothing given before ✕; no free user: "Move to viewers" when
   they may watch). `{"users": {}}` has the PS5's users read again; `{"assign": {"id", "user"}}`
   gives one, with `POST /api/join/assign`'s checks and refusals (`signed_out`, `in_use`,
   `host_user`, `host_unknown`, `not_waiting`). The doc's `together.ps5_users` (`{users: [{id,
   name, signed_in, foreground}], host: {id, name, chosen}}`, null before read; absent from an
   older PS5Upload, which is sent neither intent) and each player's `user`, `wait_profile`,
   `wait_why`, `user_gone`, `last_user`, `stream_seat`.
5. **Many controllers**: a seat's hello has `"media": false` and `"group": "<first player's
   token>"`; `{"release": 1}` frees the first player's place while the others play on.
6. **Discovery** answers `you: {known, streaming, paired, name}`; `joined` names the host's
   `lobby` (kept with the friend pass for "<friend>'s room is open").
7. **The room push** `{"room": {name, size, players: [{id, name, color, seat, you}], you, host_link,
   chat, voice, muted}}` is read when the engine sends it; the app works from `comms`/`voice`
   alone too.

## Tests

- `make -C apps/play test`: `test_rooms` (lists, sorts, filters, previews, the room push, comms
  and voice state, refusals, names, chat cleaning/rate/log/history, voice framing and gating,
  push-to-talk on Create and the Room-menu chord, the notice gate, engine-id pairings, the
  keyboard, seats, the sealed knock) and `seal_check.py`; the e2e against the stand-in engine
  (`tests/fake_engine.py`): sealed knocks (direct and through the bridge), wrong password, name
  taken, chat before/after the notice, history, ids, voice up/down, groups, the hub list with a
  429, friends' rooms, Details with a measured round trip, room controls from the TV, helper
  grants and intent, Host a room (one `host` intent with the other paired user, its progress, a
  refusal), Choose a user (the users read, the list, `assign` by id, a refusal).
- `make -C apps/play shots`: every new screen (`rooms`, `rooms-card`, `rooms-locked`,
  `rooms-empty`, `rooms-reopened`, `rooms-details`, `rooms-filter`, `rooms-filter-close`,
  `ps5-public-sorted`, `ps5-tab-switch`, `ps5-private`, `ps5-private-empty`, `ps5-private-totals`,
  `ps5-public-empty`, `ps5-public-empty-filtered`, `ps5-public-filters-on`, `rooms-offline`, `keyboard`, `notice`, `thanks`, `welcome`, `help`, `name-taken`,
  `wrong-password`, `asking-ping`, `asking-seats`, `playing-chat`, `playing-room-menu`,
  `host-room`, `host-this-ps5`, `host-close`, `host-idle-can-host`, `host-start`,
  `host-start-starting`, `host-start-failed`, `host-start-same-user`); `LANG_CODE=xx` for each
  language.

## On hardware (Pro, FW 13.60, 2026-11-27, helper 12.6.45, test install removed afterwards)

- The app starts; main, pad, sound and voice threads all go round (`alive:` line each minute; a
  watchdog names a thread that stops).
- The Join list fetched the production hub's `GET /rooms` through the app's own DNS + TLS: `http
  404` (the hub on Fly isn't redeployed with Rooms yet), shown as "Your rooms service has no
  public rooms". The waiting room still opens on the hub.
- Found and fixed: `sceUserServiceGetLoginUserIdList` into a 4-id buffer left the app quiet after
  its first frame; the buffer is now 64 ids (the first 4 read).
- Not tried on hardware: capture → Opus → the engine (the capture itself is proven in MIC.md), a
  second signed-in user's controller (the Pro has one user), the Room menu and host tabs on the
  TV (the screenshots cover their layout), helper grants and intent (the console runs helper
  12.6.45, app API 1: the app fell back as designed).
