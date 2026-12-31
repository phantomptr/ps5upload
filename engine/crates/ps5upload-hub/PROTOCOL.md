# Play Together hub protocol, v1

The contract between the hub (`ps5upload-hub`), the host's engine and the guest page
(`https://ps5upload.phantomptr.com`). The hub only introduces the two sides: it forwards
signalling messages (SDP offers and answers, ICE candidates) that it never reads. Media goes peer
to peer over WebRTC; there is no relay.

Endpoint: `wss://hub.phantomptr.com/ws`.

## Transport

- WebSocket, **JSON text frames only**, one message per frame, each at most **16 KiB**
  (16384 bytes of UTF-8). A binary frame is an error.
- `Origin`: a browser must come from an allowed origin (by default
  `https://ps5upload.phantomptr.com` and the PS5Upload app's own pages: `tauri://localhost`,
  `http://tauri.localhost`, `https://tauri.localhost`); anything else gets HTTP 403 before the upgrade. A client
  that sends no `Origin` (the engine) is allowed. The same hub built into an engine
  (`PS5UPLOAD_HUB_LISTEN`, SELF_HOSTING.md) also allows its own public origin.
- Keepalive: the hub sends a WebSocket ping every 20 s to a peer it has not heard from in that
  time (a peer that pings the hub itself, like the engine, gets none). A peer that sends nothing
  at all (no message, no pong) for 60 s is closed with code 1001.
- A new socket must send `host` or `join` within 10 s, or it is closed (4000, reason
  `timeout`).
- Connections: at most 32 open at once from one client and 2,000 in all; past either the upgrade
  is refused with HTTP 429 (per client) or 503 (the hub is full). Browsers and WebSocket libraries answer
  pings on their own; nothing to implement beyond reading the socket.
- `v` is the protocol version. It is required (`1`) on `host` and `join`, optional on the rest,
  and when present it must be `1`.
- An app's own client names itself in `X-PS5Upload-Client: <product>/<version>` on the upgrade
  and on every HTTP ask (`engine/13.0.17`, `play/1.2.0`); see "Clients" below.

## Clients

Who may use the hub, and how it tells (`src/client.rs`, `HUB_CLIENT_GATE`):

| Client | Known by |
|--------|----------|
| The guest, pad and Rooms pages on the website; the app's own pages | `Origin` in the allowed list (anything else: 403, always) |
| The PS5Upload engine (desktop, phone, Docker): hosting, the bridge for PS5Upload Play, shares, the friends lookup, its rooms proxy | `X-PS5Upload-Client: engine/<app version>` (since 13.0.17) |
| PS5Upload Play on the PS5 | `X-PS5Upload-Client: play/<app version>`; releases before it by `User-Agent: PS5UploadPlay` |

A browser page joins (`join`, `signal`, `leave`); only an app hosts.

`HUB_CLIENT_GATE`:

- `off` (the default, and a hub built into an engine): nobody is refused for who they are.
- `report`: nobody is refused; every socket and rooms ask is counted by kind
  (`hub_clients_total{via,client}`: `engine`, `play`, `play_legacy`, `browser`, `unidentified`,
  `unknown`, `old`), browser pages that host in `hub_browser_hosts_total`, and the summary log
  line carries `client_gate=` and `unknown_clients=`.
- `enforce`: a socket with no `Origin` and no client header (engines before 13.0.17 and programs
  that are not ours), or a header that names no app of ours, gets `{"t":"error","why":"unknown_client"}`
  and close 4000 `unknown_client` as soon as it opens; a browser page's `host` gets the same. An
  app below `HUB_CLIENT_MIN_ENGINE` / `HUB_CLIENT_MIN_PLAY` (unset: any version; a Play that
  does not say its version counts as below) gets `update_app`. The HTTP endpoints answer 403
  `{"why":"unknown_client"}` or `{"why":"update_app"}`. Refusals:
  `hub_clients_refused_total{why}`.
- **Old apps are told to update** (`HUB_CLIENT_TELL_OLD`, control line `tell_old on|off`; on by
  default, `enforce` only). A client with no `Origin` and no client header (engines 12.4 to
  13.0.16, which can't be changed) is still refused, but in words its app shows, with the version
  `V` = 13.0.17 or `HUB_CLIENT_MIN_ENGINE` when that is higher:
  - the socket's error is `{"t":"error","why":"This PS5Upload is too old for internet invites and
    rooms: update to V or newer from github.com/phantomptr/ps5upload/releases/latest"}` (close
    4000 `unknown_client` as before). Those engines put `why` in the invite panel as it came:
    "Couldn't reach the PS5Upload invite service, … (This PS5Upload is too old …)".
  - `GET /rooms` answers 200 with one card that can't be joined (`no-store`, any query):
    `{"you":{},"proto":{"min":3,"latest":3},"app":{"latest":V},"rooms":[{"room":
    "PS5Upload-update-needed","name":"Update PS5Upload to use rooms","host":"PS5Upload","tag":"",
    "game":{"title":"Update to V or newer: github.com/phantomptr/ps5upload/releases/latest",
    "id":null},"proto":2,"ver":"","caps":[],"slots":[0,1],"pw":false,"age_s":0}],"next":null}`
    (`tests/fixtures/old_app_update_list.json`). 13.0.0 to 13.0.16 show the card with a greyed
    "Update to join" button (its protocol, 2, is below the list's minimum, 3; the button's own
    version is the card protocol's, "13.0.0 or newer", so the card's text names the real one)
    and "A newer PS5Upload is available (V)" above the list (`app.latest`: `HUB_APP_LATEST` when
    it is at least V). The id has 23 characters, so it is never a hub room.
  - `GET /rooms/status` answers `{"every_s":3600,"rooms":{}}`, `GET /rooms/art` `{"art":{}}`, and
    `GET /rooms/<any id>/preview` a preview with the card's name and line and no players.
  - Counted as `hub_clients_refused_total{why="update_shown"}` (not `unknown_client`), and the
    rooms endpoints' `result="update"`. A client header that names nothing of ours keeps
    `unknown_client`; an app below the minimum keeps `update_app` (13.0.17 and later show it).

The gate and the minimum versions can change at run time with the control lines `client_gate
off|report|enforce`, `min_engine 13.0.17|off`, `min_play 1.2.0|off`, `tell_old on|off` (below,
"Running it").

What this does not do: the apps are open source, so a program can send the same header, and a
program outside a browser can claim our site's `Origin`. The gate keeps other websites off the
hub (a browser always sends the real `Origin`), refuses programs that do not pretend to be ours,
and makes the rest visible in the counts; it does not prove who is on the other end. The
per-client limits, the proof of work on cards and the blocklist are what bound abuse.

## Identifiers

| Name | Made by | Form |
|------|---------|------|
| `room` | the host (engine) | 22 base64url characters (`A-Z a-z 0-9 - _`), made from the secret: the first 21 characters of base64url(SHA-256(`ps5upload-hub room` + one zero byte + `secret`)), then `h`. Older apps: 16 random bytes, no padding (such an id never ends in `h`) |
| `secret` | the host (engine) | 43 base64url characters: 32 random bytes, no padding |
| `gid` | the hub | 12 base64url characters (9 random bytes), unique within the room |

The invite link carries the `room` only. The `secret` never leaves the host; the hub keeps only
its SHA-256 and uses it to let the same host take the room back after a reconnect.

A room id that ends in `h` is **bound** to its secret: the hub opens it only for the secret it
was made from, so nobody else with the link can open it, also on a hub that has just restarted
and has no rooms. The id is the proof; the hub stores nothing for it. An id of any other form (an
older app's) opens for any secret while it is free, as before: that host's room can be taken by
a link holder after a hub restart until the app is updated. Hosts and hubs of either age work
with each other.

## Messages

### Host

```
→ {"v":1,"t":"host","room":"<room>","secret":"<secret>"}
← {"t":"hosted","room":"<room>","caps":["ccode"]}
```

`caps` (13.1.13): what a plain room's host may send besides the messages here: `"ccode"`
(console codes, below). A hub before 13.1.13 answers `{"t":"hosted","room":"<room>"}` with no
`caps`, and closes a socket that sends a type it does not know (`unknown_type`), so a host sends
`ccode` only when it saw it there. A lobby room's `hosted` has its own `caps` ("Lobby rooms").

- New room: created, owned by this socket.
- Existing room, same secret (**reclaim**): this socket becomes the host. The previous host
  socket, if still open, is closed with code **4001** ("replaced"). After `hosted`, the hub
  sends one `{"t":"guest","gid":...}` for every guest still in the room, so the new socket can
  pick their negotiation back up.
- Existing room, different secret: `{"t":"error","why":"room_taken"}`, close.
- A bound room id (ending in `h`) with a secret it was not made from: `room_taken`, close,
  whether the room is open or not.
- A room whose host is gone waits **2 minutes** for a reclaim, then is removed (its id is free
  again: for any secret, or a bound id for its own only).

Host receives:

```
← {"t":"guest","gid":"<gid>"}                       a guest joined
← {"t":"signal","from":"<gid>","data":{...}}        from that guest
← {"t":"left","gid":"<gid>"}                        that guest left or disconnected
```

### Console code (host, 13.1.13)

PS5Upload Play shows a 6-character console code next to its QR code (`XXX-XXX`, from the room
code alphabet). A phone that types it finds the console's waiting room through
`GET /consoles/find` ("Other endpoints") and hands the invite over sealed to the console's key.
The hub sees only the code's fingerprint and the key:

```
→ {"v":1,"t":"ccode","cc":"<cc>","pk":"<pk>"}      set or replace this room's console code
→ {"v":1,"t":"ccode"}                              clear it
← {"t":"ccode","ok":true}
← {"t":"ccode","ok":false}                         not taken (below); the socket stays open
```

- `cc`: base64url, no padding, of the first 16 bytes of
  SHA-256(`"ps5upload-console-code/1:"` + the 6 characters upper case, no dash): 22 characters
  (`rooms::console_code_key`). `pk`: the console's P-256 public key, base64url of its 65-byte
  uncompressed point: 87 characters.
- One code per room: a new one replaces the old at once. Two rooms with the same `cc`: the
  newest wins (the older one clearing or leaving does not take it away).
- `ok:false` (never a close): a `cc` that is not 22 base64url characters, a `pk` that is not 87,
  only one of the two, a field that is not a string, or a socket that is not the current host of
  a plain room (no role yet, a guest, a lobby room's host, a replaced host).
- The code goes when the host's socket drops, when it closes the room (`leave`), when another
  socket reclaims the room (the new socket sends it again), and when the room is removed.

### Self-play code (host, 13.1.35)

"Play from another device": the host's app shows its owner a 10-character code (Crockford
base32, `XXXXX-XXXXX`, 50 bits) for 10 minutes and one use. The page on the owner's other device
(`<site>/me`) finds the host's room through `GET /self/find` ("Other endpoints") and opens a
blob only the code opens. The hub sees a lookup id that depends on the code's first 3 characters
only, and the blob:

```
→ {"v":1,"t":"scode","l":"<lid>","b":"<blob>"}      set or replace this room's code
→ {"v":1,"t":"scode"}                              clear it (used, ended)
← {"t":"scode","ok":true}
← {"t":"scode","ok":false}                         not taken (below); the socket stays open
```

- `l`: 16 base64url characters, the first 16 of base64url(SHA-256(`"ps5upload-self-code/1:lookup:"`
  + the code's first 3 characters)). `b`: exactly 464 base64url characters: a 12-byte nonce and
  AES-256-GCM of a 320-byte text (the room id, the engine's certificate fingerprint, a one-time
  key, the host's name and the hub, padded with spaces), under PBKDF2-HMAC-SHA256(the code,
  `"ps5upload-self-code/1:" + l`, 300,000 rounds), with that same string as associated data. The
  hub cannot open or forge it; the code never reaches the hub; what lets a device in (the
  one-time key, used once) is checked by the engine over a connection whose certificate the blob
  carries.
- One code per room, kept 10 minutes at most; at most 4 rooms per lookup id (`ok:false` for a
  fifth: the engine makes another code). It goes when the host clears it, its socket drops, it
  leaves, another socket reclaims the room, or the room is removed.
- `ok:false` (never a close): a field that is not of that form, only one of the two, or a socket
  that is not the current host of a plain room.
- A remembered device needs nothing new: it joins the host engine's lasting room (a bound room id
  that engine keeps) as any guest, and proves itself to the engine, not the hub.

### Guest

```
→ {"v":1,"t":"join","room":"<room>"}
← {"t":"joined","gid":"<gid>"}
← {"t":"signal","from":"host","data":{...}}
← {"t":"closed"}                                    the host left, closed the room, or removed this guest
```

- No such room, or its host is away: `{"t":"error","why":"no_room"}`, close.
- Room has 24 guests (8 before 13.1.12): `{"t":"error","why":"room_full"}`, close.
- This client already has 3 guests in the room, or its IPv6 /48 has 6 (13.1.10: one person
  can't take all of a room's places): `{"t":"error","why":"too_many_seats"}`, close. A guest that
  leaves frees its place for the same client.
- After `closed` the hub closes the socket (code 1000).
- A guest leaves once its connection to the host is up. One still in the room **3 minutes**
  after it joined is removed: `{"t":"error","why":"timeout"}`, close (4000); the host gets
  `left` for it. (The guest page holds a place it took early for a minute at most and gives ICE
  15 s, so no real guest stays that long; idle sockets cannot keep a room full.)

### Signal (both sides)

```
→ {"t":"signal","to":"host","data":{...}}           guest → its host
→ {"t":"signal","to":"<gid>","data":{...}}          host → one of its guests
```

Forwarded as `{"t":"signal","from":"host"|"<gid>","data":<data unchanged>}`.

- `data` must be a JSON **object** of at most **12 KiB** as sent (its text, spaces included), else
  `bad_data` and close. It is forwarded byte for byte.
  Its content is up to the engine and the page; the hub does not look inside. Suggested shapes:
  `{"sdp":{"type":"offer","sdp":"..."}}`, `{"ice":{"candidate":"...","sdpMid":"0","sdpMLineIndex":0}}`.
- A guest may only address `"host"`; a host only a `gid`. Anything else: `bad_target`, close.
- A host addressing a `gid` that has gone gets `{"t":"error","why":"no_peer"}`; this one error
  does **not** close the socket (the guest may have left a moment ago).
- A host over its signal limit is not closed: the signals past it are dropped (not forwarded,
  no error) until the minute is over. Guests make a host send (it answers each offer), so a
  limit that closed the host let anyone with the link cut it off.
- A guest over its own limit, or over its client's in the room (all that client's guests
  there together, those that left included), gets `rate_limited`, close. Joining again does not
  refill a client's: while it is used up, that client's `join` to the room gets `rate_limited`.

### Leave

```
→ {"t":"leave"}                        guest: leave the room. Host: close the room for good.
→ {"t":"leave","gid":"<gid>"}          host only: remove that guest.
```

- Guest leaves: the host gets `left`; the guest's socket is closed (1000).
- Host closes the room: every guest gets `closed`; the room is removed at once (no reclaim
  window); the host's socket is closed (1000).
- Host removes a guest: that guest gets `closed`. The host does **not** get `left` for it.
- Host socket drops without `leave`: every guest gets `closed`, the room waits 2 minutes for a
  reclaim.
- Guest socket drops: the host gets `left`.

## Errors

`{"t":"error","why":"<kind>"}`. Except `no_peer`, every error is followed by a close with code
**4000** and the kind as the close reason.

| `why` | When |
|-------|------|
| `bad_json` | not JSON, not an object, `t` missing or not a string, a field of the wrong type |
| `bad_version` | `v` missing on `host`/`join`, or not `1` |
| `unknown_type` | `t` is not `host`, `join`, `signal`, `leave` (or, on a lobby socket, `ad`, `unad`, `preview`; from 13.1.13 also `ccode`; from 13.1.35 also `scode`) |
| `too_large` | frame over 16 KiB (frames over 32 KiB are cut by the WebSocket layer, code 1009) |
| `bad_frame` | a binary frame |
| `bad_room` | `room` not 22 base64url characters |
| `bad_secret` | `secret` not 43 base64url characters |
| `bad_state` | `host`/`join` on a socket that already has a role; `signal`/`leave` before one |
| `bad_target` | a signal `to` the sender may not address |
| `bad_data` | signal `data` missing, not an object, or over 12 KiB |
| `room_taken` | `host` with the wrong secret (for a bound room id: one it was not made from) |
| `no_room` | `join` to a room that does not exist or has no host right now |
| `room_full` | `join` to a room with 24 guests (8 before 13.1.12) |
| `too_many_seats` | `join` from a client with 3 guests in that room already, or an IPv6 /48 with 6 (13.1.10) |
| `rate_limited` | over a per-minute limit (below; a host's signals past its limit are dropped instead) |
| `server_full` | `host` when the hub has 5,000 rooms |
| `too_many_rooms` | `host` from a client that already has 8 rooms |
| `no_peer` | signal to a guest that has gone (not fatal) |
| `timeout` | a guest still in its room 3 minutes after it joined |
| `unknown_client` | the client gate refused the socket (`enforce`: not one of our apps or pages), or a browser page sent `host`; an engine from before 13.0.17 gets the update text in `why` instead ("Clients") |
| `update_app` | the client gate refused an app below the hub's minimum version (`enforce`) |

## Limits (defaults)

| Limit | Default |
|-------|---------|
| guests per room | 8 |
| guests per client in one room (13.1.10; `HUB_MAX_GUESTS_PER_CLIENT`) | 3 |
| guests per IPv6 /48 in one room (13.1.10; `HUB_MAX_GUESTS_PER_V6_SITE`) | 6 |
| signals per guest | 60 per minute (was 20: one try of a browser that trickles each candidate went past it) |
| signals per guest client in one room (its guests together, joins again included) | 300 per minute (was 60) |
| signals per host (all its guests together) | 200 per minute (past it: dropped) |
| `join` attempts per client | 30 per minute (found or not) |
| rooms on the hub | 5,000 |
| rooms per client | 8 (a room counts toward its creator until removed) |
| open connections per client | 32 (HTTP 429 past it) |
| open connections per IPv6 /48 | 256 (HTTP 429 past it) |
| open connections on the hub | 2,000 (HTTP 503 past it) |
| time to send `host` or `join` | 10 s |
| room without host | removed after 2 minutes |
| guest in a room | removed 3 minutes after it joined |
| STUN requests per client (if STUN is on) | 60 per minute (over that: no answer) |

A *client* is an IPv4 address or an IPv6 /64. Behind a reverse proxy, the client address comes
from the proxy's header (last entry) only when the proxy is configured as trusted.

A guest's signals are its offer and each ICE candidate, one signal each, so a client should not
send the candidates the host cannot use: the engine takes UDP candidates with an address and
drops `.local` (mDNS) and TCP ones. The guest pages leave those out (Firefox on one network: 11
signals a try instead of 21).

## Close codes

| Code | Meaning |
|------|---------|
| 1000 | normal end (`leave`, `closed`) |
| 1001 | the hub is shutting down, or the peer was silent for 60 s |
| 1009 | frame over the hard cap (32 KiB) |
| 4000 | protocol error; the reason is the error kind |
| 4001 | replaced: the same room was reclaimed from another socket |

On 1001 from a shutdown a host should reconnect (with backoff) and send `host` again with the
same room and secret; its guests must `join` again. The hub keeps rooms in memory only, so
after a restart the room is new to it: the `host` with the same room and secret opens it again,
and a guest that comes back before its host gets `no_room` for a moment (the guest page tries
again for up to 20 s after a 1001).

## STUN

Optional and off by default; clients use public STUN servers (`stun:stun.cloudflare.com:3478`,
`stun:stun.l.google.com:19302`). When the hub runs it (`--stun` / `HUB_STUN_LISTEN`), it answers
RFC 5389 Binding requests with a success response carrying XOR-MAPPED-ADDRESS, on UDP, IPv4 and
IPv6. It ignores every other message and does no TURN. Its answer is 32 bytes (IPv4) or 44
(IPv6) for a request of at least 20, and at most 60 a minute per client, so a forged source
address gets at most about 2.6 KB a minute out of it: not worth anything as a reflector. It
is not run on Fly (no UDP there).

## Other endpoints

- `GET /health`: `ok`.
- `GET /rooms`, `/rooms/status`, `/rooms/art`, `/rooms/find`, `/rooms/<id>/preview`: Play Rooms,
  below.
- `GET /consoles/find?k=<cc>` (13.1.13): the waiting room whose host set this console code
  fingerprint (`ccode`, above) and the console's key: 200 `{"room":"<room id>","pk":"<pk>"}` and
  nothing else (never the `cc`, a name or an address). Not found (no room has it, or `k` is not
  22 base64url characters): 404 `{"why":"no_console"}`. Misses are limited exactly as on
  `/rooms/find`, in the **same** buckets (per client, per IPv6 /48, the whole hub; a miss on
  either route counts on both): past one, 429 `{"why":"rate_limited","retry_s":N}` with
  `Retry-After`, asked before any lookup (a right code waits too). Hits take nothing. The same
  gate as `/rooms/find`: CORS for our origins only (403 for others), the blocklist, the client
  gate, and the `/rooms/status` bucket. `max-age=0`. Not switched off with `HUB_ROOMS` (it is
  not the list). A hub before 13.1.13 answers 404 without JSON (and, to a browser on another
  origin, without CORS headers); its plain `hosted` has no `caps`, so no console code is set on
  it.
- `GET /self/find?l=<lid>` (13.1.35): the blobs of the "Play from another device" codes under
  this lookup id (`scode`, above): 200 `{"b":["<blob>",…],"tries_left":N}`, or 404
  `{"why":"no_code","tries_left":N}` (none, or `l` is not 16 base64url characters). Every lookup
  takes a try, found or not (a blob found may not open with the code typed): 6 at once per
  client and 3 a minute, 20 and 10 a minute per IPv6 /48, 240 and 120 a minute on the whole hub;
  past one, 429 `{"why":"rate_limited","retry_s":N}` with `Retry-After`, asked before any
  lookup. `tries_left` is the client's own. The same gate as `/consoles/find`. Metrics count
  results only (`hub_self_find_total`, `hub_self_codes_total`). A hub before 13.1.35 answers 404
  without JSON; its `hosted.caps` has no `scode`, so no engine sends it there.
- `/ws/` is `/ws`. A request to `/ws` that is not a WebSocket upgrade gets 400, 405 or 426.
- `GET /robots.txt`: `User-agent: *` / `Disallow: /`.
- `POST /v`: a website page view (`src/site.rs`). Only from the site's origin
  (`https://ps5upload.phantomptr.com`; any other origin except the homepage's, below, or none, gets 403). The body is at most
  512 bytes of JSON, `{"p": page path, "r": referring site's host}`; the hub adds 1 to the counter
  of (page, source), where the page is one of `/`, `/faq/`, `/rooms/` or `other`, and the source is
  the referrer sorted into a fixed list of names (`direct`, `site`, `google`, `reddit`, `github`
  and so on, else `other`). Nothing else is kept: no address, browser, cookie or id. A request
  with `DNT: 1` or `Sec-GPC: 1` is not counted (the page does not send one), and one client counts
  at most 30 views a minute. Always 204 (with the site's CORS header) unless the origin is wrong.
  The owner's homepage (`https://phantomptr.com`) may send it too: its views are counted apart,
  by its own fixed list of pages, and are only in the private metrics
  (`hub_home_views_total{page,source}`), not in `/site-stats`. That origin can do nothing else here.
- `GET /site-stats`: the PS5Upload site's counters as JSON, `{"started": unix seconds, "total": n, "views":
  {page: {source: n}}}`, totals since the hub started (they are in memory: a restart or a
  scale-to-zero stop starts them from 0 again, with a new `started`).
- For the owner's homepage only (`src/home.rs`; its origin gets the CORS header):
  - `GET /now`: `{"rooms": n}`, how many rooms the public list shows to anybody. A room that is not
    listed, or is locked, is not counted.
  - `GET /arcade`: the best ten scores of each game, `{"stack": [[score, name], ...], ...}`. A name
    is the index into a fixed list of 576 that the page has; no text from a visitor is taken.
  - `POST /arcade/start` `{"game"}` gives a `{"ticket"}`; `POST /arcade/score` `{"ticket", "score",
    "who"}` spends it. A score that is out of range, or could not be reached since the start, is
    refused. 20 starts a minute per client. All in memory: a restart starts from none (the site's
    daily job keeps the best).
- Anything else: 404. The hub's name is public, so scanners and crawlers ask for `/`, `/.env`
  and the like all day; these are counted by a fixed class of the path (`root`, `favicon`,
  `robots`, `well_known`, `ws_not_websocket`, `other`) and never logged.
- `GET /metrics`: Prometheus text, counts only (rooms, guests, connections, rooms opened,
  reclaimed, closed and expired, joins, signals, dropped host signals, expired guests, STUN
  requests, errors by kind, refusals by the limit that fired, stray HTTP requests by class, guests
  joined from an app's own client with no Origin (`hub_joins_app_total`: the bridge PS5Upload Play
  joins through), guest sockets closed with their open time in all
  (`hub_guests_left_total`, `hub_guest_connected_ms_total`: the load per join), and the client
  gate's counts (`hub_client_gate`, `hub_clients_total`, `hub_browser_hosts_total`,
  `hub_clients_refused_total`; "Clients"), and the website's page views
  (`hub_site_views_total{page,source}`, `hub_site_beacons_refused_total{why}`).
  Kept private: localhost only behind Caddy, or a separate private port (`HUB_METRICS_LISTEN`)
  on Fly.

## Privacy

The hub keeps everything in memory and nothing on disk. Its logs and metrics never hold a
client address, a room id, a gid, a secret or a payload: only event names, counts and error
kinds.

In plain words, for the people who use it:

- **What it is for.** The hub only helps devices find each other over the internet (an internet
  invite, PS5Upload Play's waiting room, and the Play Rooms list). It has no accounts and asks
  for no email, PlayStation account or real name.
- **What it sees.** The network address of each device that connects (needed to answer it and
  to stop floods), and what a host puts on a listed room's card: the room's name, the host's
  name and 4-character tag, the game, the player count, whether there is a password (never the
  password), the language and, if the host shows them, a coarse region and a few bytes that
  describe a blurred version of the game's cover (never the picture). For a Private room (13.0.19,
  while internet invites are on) it sees only the game, the player count and how long the room
  has been open, and shows them in the list as a locked card with no name and no way in; a Friends
  room shows the same locked card to everyone who is not a friend. Signalling messages pass
  through unread; they carry the network addresses the two devices use to connect, and in a
  lobby room they only start after the host lets the guest in.
- **Console codes (13.1.13).** For the code PS5Upload Play shows on the TV, the hub keeps only
  its fingerprint and the console's public key, while the waiting room is open, and answers them
  only with the room id and that key. A 6-character code is quick to work out from its
  fingerprint (as with room codes), so the fingerprint is never sent, logged or counted by value;
  what protects a code is that it is used once, changes every 30 minutes and when Play closes,
  and that wrong guesses are limited (`/consoles/find`). The invite, and a room password with
  it, goes from the phone to the console sealed to the console's key: the hub passes it on
  unread and cannot open it.
- **Self-play codes (13.1.35).** For "Play from another device" the hub keeps, for 10 minutes
  at most, a lookup id that says 3 of the code's 10 characters and a sealed blob it can't open
  (300,000 PBKDF2 rounds per guess of the other 35 bits). It never gets the code, and nothing it
  keeps lets anyone in: the engine checks that.
- **What it never sees.** Chat, voice, video, game streams, passwords, saves or files. Those go
  between the devices in the room, never through the hub (there is no media relay). This holds
  against an *honest-but-curious* hub. A guest joining from an invite link also pins the engine
  certificate fingerprint from the link, so an *actively malicious* hub cannot impersonate the
  engine to them either; a guest joining by room code or from the public list takes the
  fingerprint through the hub, so those two routes additionally trust the hub not to substitute
  its own keys. Binding the session to a secret the hub lacks (e.g. a PAKE over the code or
  password) would close that gap.
- **What it keeps, and for how long.** Everything is kept in memory only and nothing is written
  to disk or a database. A room's card goes when the room closes, when the host stops renewing
  it (150 s), or after 12 hours at most; a host-less room goes after 120 s and a waiting guest
  after 180 s. Rate-limit counters, keyed by address, go when their one-minute window ends; a
  client blocked for flooding is remembered for up to an hour after the block ends. A restart
  forgets everything. Region lookups, when a country table is loaded, keep only the region.
- **What it logs.** Only event names and counts (for example an hourly summary of how many
  rooms and joins there were). Never an address, a name, a tag, a room id, a secret or a
  message. The reverse proxy in `deploy/` keeps no access log. The hosting platform (Fly.io)
  runs its own network edge under its own terms.
- **Who it shares with.** Nobody. The room list never holds an address, and a host sees a
  guest only as a short per-room id, not an address.
- **What it can't do.** It does not read, record or moderate rooms. Hosts and players moderate
  their own rooms (remove, block, mute, hide); the operator can only switch listing off or block
  a tag, address range or word through the private control endpoint.

## A whole exchange

```
host  → {"v":1,"t":"host","room":"R","secret":"S"}
host  ← {"t":"hosted","room":"R","caps":["ccode"]}
guest → {"v":1,"t":"join","room":"R"}
guest ← {"t":"joined","gid":"G"}
host  ← {"t":"guest","gid":"G"}
host  → {"t":"signal","to":"G","data":{"sdp":{"type":"offer","sdp":"..."}}}
guest ← {"t":"signal","from":"host","data":{"sdp":{"type":"offer","sdp":"..."}}}
guest → {"t":"signal","to":"host","data":{"sdp":{"type":"answer","sdp":"..."}}}
host  ← {"t":"signal","from":"G","data":{"sdp":{"type":"answer","sdp":"..."}}}
        ... ICE candidates both ways the same way ...
guest → {"t":"leave"}
host  ← {"t":"left","gid":"G"}
```

Who sends the offer is up to the engine and the page; the hub does not care. Once the WebRTC
connection is up the guest leaves the hub (it would be removed 3 minutes after it joined anyway);
the host stays for new guests. The media does not depend on the hub.

## Rooms (Play Rooms, additive to v1)

Everything here is additive: `v` stays 1, invite rooms behave exactly as above, and an engine or
page that never sends the new fields sees no change. A room's own protocol number (`proto`, 2 for
13.0) travels inside the card and the list; it is not the hub's `v`.

### Lobby rooms

```
→ {"v":1,"t":"host","room":"<bound room>","secret":"<secret>","lobby":true}
← {"t":"hosted","room":"<room>","lobby":true,"caps":["ads","cid","knock","preview","status","sum","v16"],
   "ad_pow":{"n":"<nonce>","bits":18}}
```

- `room` must be a bound id (`room_for_secret`, ending in `h`), else `bad_room`. Engines make it
  from a `lobby_secret` kept apart from the invite secret, so a card never carries an invite room.
- Up to 24 guests at once, invite rooms too (13.1.12: 3 players and up to 16 viewers; 16 and 8 before). The 3-minute guest timeout stays.
- The host learns each guest's client id in this room: `← {"t":"guest","gid":"…","cid":"<8 base64url>"}`
  (a keyed hash of the guest's IPv4 or IPv6 /64 and the room, new key on every hub start; other
  rooms see another `cid`; never the address). Use it for password lockouts and room blocks.
- `HUB_KNOCKS=off` (or `knocks off` at run time): `{"t":"error","why":"no_lobby"}` and a normal
  close (1000). Fall back to invite rooms only.

### Cards (host socket of a lobby room)

```
→ {"t":"ad","ad":{…},"pow":"<answer>"}     create: needs the proof of work
→ {"t":"ad","ad":{…}}                        update (renews too)
→ {"t":"ad"}                                 renew only
← {"t":"ad_ok","until":<unix seconds>}       listed or known until (12 h after create)
← {"t":"ad_refused","why":"<why>"}           the socket stays open
→ {"t":"unad"}                               withdraw now
← {"t":"ad_gone","why":"<why>","ad_pow":{"n":"<new nonce>","bits":18}}
```

- Proof of work: find any `answer` (at most 64 characters) such that
  SHA-256(`ps5upload-hub ad` + one zero byte + `n` + `answer`) starts with `bits` zero bits
  (18 by default: about 260,000 hashes, well under a second). A nonce is spent by its create; the
  next one comes with `ad_gone`.
- One card per lobby room and socket. It dies with the socket (`closed`), on `unad`, when the
  room closes, when not renewed for 150 s (`stale`: renew at least every 2 minutes; any `ad`
  renews), and 12 h after create (`expired`: create again with the new nonce).
- `ad_gone` `why`: `unad`, `stale`, `expired`, `off` (rooms switched off), `blocked`, `old`
  (below `min_proto`).
- `ad_refused` `why`: `pow`, `name` (room or host name), `game`, `bad` (another field, a card over
  1 KiB, or a renewal with no card), `old`, `blocked`, `limit` (2 cards per client, 10 creates per
  client an hour), `busy` (500 cards on the hub, or cut-back mode: new cards wait, none are
  evicted), `rate` (more than about one update every 10 s; the card stays), `off`, `no_lobby`
  (an invite room). A refused update keeps the card as it was, except `old` and `blocked`.
- The card (every field checked; unknown fields ignored, the whole at most 1 KiB):

```json
{"listed": true, "locked": false, "name": "Couch chaos", "host": "Sam", "tag": "4F2A",
 "game": {"title": "It Takes Two", "id": "PPSA01234"},
 "proto": 2, "ver": "13.0.0", "caps": ["web", "ps5app", "preview", "chat", "voice"],
 "slots": [1, 4], "viewers": [0, 2], "pw": true, "lang": "en", "region": "eu-west",
 "pk": "<base64url>", "art": "<blur code>", "net": "o", "codec": "hevc"}
```

| Field | Rule |
|---|---|
| `listed` | true: Public (in the list); false: Friends (only `/rooms/status` answers it). Default true |
| `locked` | true: hidden from the list; `/rooms/status` says `locked`. Default false |
| `name` | 3–32 characters after cleaning (see Names) |
| `host` | the host's display name, 1–24 characters, same rules |
| `tag` | 4 hex digits (the host device's short tag), shown uppercase |
| `game` | optional; `id` `[A-Z]{4}[0-9]{5}`, `title` 1–64 printable characters, no links or markup |
| `proto` | 1–999; below the hub's minimum (2): `old` |
| `ver` | `N.N.N` |
| `caps` | up to 16 strings `[a-z0-9_]{1,16}` |
| `slots` | `[in, max]`, max 1–8, in ≤ max (full rooms stay listed) |
| `viewers` | optional (13.0.8): `[in, max]`, the people who watch without a player's place; max 0–16 (0–8 on a hub before 13.1.12, which has no `v16` in its `caps`), in ≤ max, both whole numbers. Absent or `null`: the room takes no viewers (what every engine before 13.0.8 sends). Anything else: `ad_refused` `bad`, as for a wrong `slots`. The players' `slots` and the `viewers` never count against each other: `"slots": [4, 4], "viewers": [1, 2]` is a full room that one more person may watch |
| `pw` | a password is set (the password itself never reaches the hub) |
| `lang` | one of the 21 app languages (`en`, `pt-BR`, `zh-CN` …) |
| `region` | one of `na-west na-east central-am south-am eu-west eu-east middle-east africa asia-south asia-east asia-se oceania`; `"auto"` or absent: from the connection's country only; `"hidden"`: none shown |
| `pk` | the room key (P-256 public key, base64url, 40–100 characters), for sealing knock secrets |
| `art` | optional (13.0.8): the game's cover as a blur code, 1–48 base64url characters. Not one of those, or no `game`: the field is dropped and the card is taken as if it had none (never `ad_refused`) |
| `net` | optional (13.0.8): how reachable the host's network is, one letter: `o` open (a port is open to the internet), `m` moderate (hole punching works with most guests), `s` strict (only a guest with an open side gets in). Anything else: the field is dropped and the card is taken as if it had none (never `ad_refused`) |
| `codec` | optional (13.1.11): the stream's video codec, `"h264"` or `"hevc"` (HDR is `hevc`), whatever the host's preview switches. PS5Upload Play on a PS4 shows H.264 only and marks the other rooms. Absent: not said (an older engine, or no stream yet). Anything else: the field is dropped and the card is taken as if it had none (never `ad_refused`). On a Private room's summary it is kept only with a `ck`, for `/rooms/find` |
| `sum` | optional (13.0.19): `true` on a Friends card (`listed: false`): the room also shows in the list as a locked summary (below). `"only"`: a Private room's summary, the whole card (below). Absent or `false`: no summary. Anything else: `ad_refused` `bad`. Ignored on a Public card (it shows in full) |
| `up_s` | optional (13.0.19): how long the room has been open, in seconds, 0 to 604800 (a week). Sent with a create; an update without it keeps the start the hub worked out. Anything else: `ad_refused` `bad` |
| `ck` | optional (13.1.10): the fingerprint of the room's invite code, exactly 22 base64url characters (below, "Room codes"). On every kind of card (Public, Friends, a Private room's summary). Anything else: the field is dropped and the card is taken as if it had none (never `ad_refused`) |

Locked summaries (`sum`, 13.0.19): a Private or Friends room may show in the list as a **locked
card**: a lock, its game, its player count and how long it has been open, never anything that
finds or opens the room. A Private room's card is the summary alone:

```json
{"sum": "only", "game": {"title": "Astro Bot", "id": "PPSA05678"}, "slots": [2, 4],
 "proto": 2, "ver": "13.0.19", "up_s": 3700}
```

Of it the hub keeps only `game`, `slots`, `proto`, `ver`, `up_s` (and `locked`, which hides it);
any other field is dropped unread. With a `ck` (13.1.10) it also keeps `ck`, `pk`, `pw` and
`viewers` (each dropped when it is not what a full card takes), for `/rooms/find` only: the list,
`/rooms/status` and previews never show them. A Friends card keeps every field as before (friends look it up
by id) and adds `"sum": true`. For either, the hub makes a **listing id** of its own: 16 base64url
characters (12 random bytes), unrelated to the room id, the secret or the host, kept while the
card shows a summary and made new whenever it starts to again (a room that turns Public and back
gets a new one). A listing id is not a room id (those are 22 characters): a `join` with it is
`bad_room`, and `/rooms/status` and `/rooms/<id>/preview` know nothing of it. A Private room's
summary is not answered by `/rooms/status` or `/rooms/<id>/preview` either (its lobby id is for
Play again only), and carries no cover. Summaries are cards: the same proof of work, renewals,
12-hour life, 2 per client, 10 creates an hour and `HUB_MAX_ADS`; a Private room's summary is
also refused `busy` once four fifths of `HUB_MAX_ADS` are in use, so rooms people can join always
have room. A hub before 13.0.19 does not list `sum` in its `caps`: engines send it no Private
summary, and it ignores `sum` and `up_s` on a Friends card.

Region shown: the hub looks up the host connection's country once at create (when it has a
country table), keeps only the coarse region, and drops the address at once; the card's own
region refines it within the same continent (a US host in Pacific time shows `na-west`). A VPN in
another continent keeps the country's region: that is where the traffic goes.

Viewers (`viewers`, 13.0.8): engines send it only for a room that takes viewers (their limit is
0–16 from 13.1.12, 0–4 before; a hub with `v16` in its `hosted` caps takes up to 16, an older one 8, and engines say at most 8 to it), with the capability `"viewers"` in `caps`. A page
or app offers "Watch" only for a card that has both: `caps` with `"viewers"` (the host engine
can admit one) and `viewers[1] > 0` (the host allows any); `viewers[0] < viewers[1]` says a
place is free. To watch, the guest's knock carries `"role": "viewer"` (the knock is opaque to
the hub, see Knocks; the answer's `ok` then carries `"role": "viewer"` too, and a `no` for it
carries `"role": "viewer"` with the usual `why`, `full` then counting the viewers' places, or
`no_viewers`). An engine before 13.0.8 sends no `viewers` and no such capability, and reads a
knock without `role`: nobody is offered watching there.

Cover blur (`art`): the host engine reduces the cover it already has for the game to 24 bytes (the
average colour and a few low-frequency components; the format is the engine's and the viewers',
`ps5upload-engine/src/room_art.rs`) and sends them as 32 base64url characters. The hub never
looks inside: it checks the characters and the length, keeps the code with the card, and drops it
with the card. The list carries only its **art id**, the first 10 characters of
base64url(SHA-256(the code's characters)): the same picture gives the same code on every engine,
so rooms on the same game share an id. Viewers ask for the codes by id (`GET /rooms/art`), once
per game, and draw the blur with their own decoder; a code is never used as a picture or as
markup. An engine before 13.0.8 sends no `art`; a hub before it ignores the field.

Host network (`net`): the host engine's own connection check
(`ps5upload-engine/src/join_net/netcheck.rs`) says whether friends on other networks can reach
it, and the card carries the result as one letter. The hub never tests anything itself: it
checks the letter, keeps it with the card, and passes it on in the list (`"net":"o"`, 10 bytes
with its key) so a viewer behind a strict router can pick rooms whose host has an open port
(`GET /rooms?net=o`). A card that says nothing (an engine before 13.0.8, or one whose check has
not run or could not tell) has no `net` in the list: viewers show it as unknown, and the `net=`
filter leaves it out. It says nothing about the address: no address, port or provider is in it.

Room codes (`ck`, 13.1.10): a room is found by its invite code (`join.rs` `CODE_ALPHABET`, 6
characters) from any network. The host engine never sends the code, only its fingerprint:

```
ck = base64url(SHA-256("ps5upload-room-code/1:" + CODE)[..16])      (no padding: 22 characters)
```

`CODE` upper case, as the alphabet has it (`K7M2QX` → `MIR1CYPYcDD89kfjB2Bl9w`). A new invite
code (New link, a renewal, an expired one replaced) is a card update with the new `ck`, which
replaces the old at once; a card without `ck` (no invite out right now) is found by none; a card
that goes (`unad`, its socket, `stale`, `expired`, …) takes its `ck` with it. Two cards with the
same `ck` (two codes whose fingerprints collide, about one chance in 2^128; or one engine's two
rooms): the newest claim wins, and the other has it again when that card goes. A `ck` gives its
code away to anyone who has it (6 characters: seconds of hashing), so the hub only looks rooms up
by it: no answer, list, status, preview, metric, log line or error ever holds one. The hub keeps
a `ck` only as long as its card and never computes one. The engine keeps one code for as long as
the room is open (an invite link that lapses after 30 minutes is made again with the same code);
only New link or closing the room changes it. Guests find the room with
`GET /rooms/find` (under "HTTP") and knock as for any room; the code itself goes sealed inside the
knock (see "Knocks"), so only the host checks it. An engine before 13.1.10 sends no `ck`: its
rooms are found by code only on their own network. A hub before it ignores the field.

Names: invisible characters (zero-width, bidirectional overrides, variation selectors) are
dropped and spaces collapsed; then only letters and digits of any script, spaces and
`- _ . , ! ? ' ’ & ( ) # + : * ~` are allowed (no `@`, `/`, emoji or symbols); no links
(`http`, `www`, `word.tld`, chat services), no invite-code-like tokens (`K7P2Q9`) or long digit
runs, no repeated-character or punctuation spam, a small multilingual word list, and the
reserved words (PS5Upload, phantomptr, official, admin, support, moderator, staff).

### Previews (host socket)

```
← {"t":"preview","pid":"<12 base64url>"}
→ {"t":"preview","pid":"<same>","data":{…}}      within 3 s, at most 2 KiB
```

The answer goes to everyone who asked for this room within 10 s. One that holds anything shaped
like an IP address is refused (viewers get 502). Answer only with what the host chose to show.

### Knocks (lobby rooms)

A lobby guest may send only knock signals until its host lets it in:

- `data` `{"knock":{…}}` starts a knock (forwarded as usual); `{"knock":"sealed",…}` follows a
  challenge (two at most per knock). The hub never reads inside; before approval `data` is at
  most 2 KiB (larger: `bad_data`, close).
- The host lets the guest in with `{"knock":"ok"}` or any signal that is not a knock answer (an
  offer). `{"knock":"no",…}` ends the knock; `wait` and `challenge` keep it open.
- A knock ends with its `ok` or `no` (13.1.10; before, only when the guest left): the same
  guest may knock again on its connection (a retry with a password or a friend pass).
- A guest already let in whose direct way failed (13.1.10) knocks again with its seat's token,
  `{"knock":{"resume":"<token>"}}`: the host engine answers `ok` at once (the same seat, the host
  not asked again; `"role":"viewer"` for a viewer's seat), or `{"knock":"no","why":"expired"}`
  when the token holds no seat any more. A guest let in that leaves the hub before ever
  connecting gives its seat back at once.
- A knock on a room found by its code (13.1.10) says so with `"code": true` in its first
  `{"knock":{…}}` (never the code itself: the hub forwards that part unsealed), with `via`
  `rooms` (or `friends`). The host engine then always answers `challenge`, and the guest seals
  the code with the password (`""` when none is asked) in one blob: plaintext
  `{"secret": "<password or \"\">", "code": "<CODE>", "gid", "challenge"}`
  (`ps5upload-engine/src/room_seal.rs`). The engine compares it (constant time, upper case,
  `CODE_ALPHABET` only) with the room's code: wrong, old or none sent is
  `{"knock":"no","why":"code","tries_left":N}`; wrong codes count toward the same per-guest
  lockout as wrong passwords (`locked_out` with `wait_s`), and many wrong codes in a room tell
  the host (who may make a New link; the code never changes by itself). A right code is not an
  invite: it only opens the way into the room whatever its visibility. The room password is then
  needed when one is set, and the host's approval runs as for any knock from that way (asked,
  unless the password lets people in by the host's choice). Only an invite link (its key) skips
  the password, as before.
- A code knock's `ok` (13.1.10) adds the ways to reach the host directly, best first, each only
  when the engine knows it: `"lan":"192.168.1.20:19113"` (its address on its home network, the
  one its invite links use) and `"ts":"100.101.102.103:19113"` (Tailscale). Only after approval,
  as the addresses in the connection's own candidates. The guest tries them in that order before
  peer to peer, and says hello there with the `ok`'s `token` (`{"hello":{"resume":"<token>"}}`):
  it is in at once, the host is not asked again. An engine before 13.1.10 ignores `code` (such a
  knock is a plain one) and sends neither.
- Answers to the guest, none of which closes the socket: `{"t":"error","why":"not_approved"}`
  (a non-knock signal before approval, dropped), `knock_pending` (one open knock per guest),
  `bad_knock`, `knocks_off`, and `{"t":"error","why":"rate_limited","retry_s":N}`: more than 5
  knocks from one client in one room (refilled one per 2 minutes), or more than 10 from one
  client across rooms (one a minute). Wait `retry_s`, then knock again.

### HTTP

CORS: a browser may call these from an allowed origin (`https://ps5upload.phantomptr.com`, the
app's own pages, and a built-in hub's own origin); the answer then carries
`access-control-allow-origin` for that origin and `vary: origin`. Any other `Origin`: 403. No
`Origin` (an app's own client): answered, no CORS headers, and under the client gate's
`enforce` only with the client header ("Clients"; else 403 `unknown_client` or `update_app`, or
for an app with no header at all the update card).
No cookies.

- `GET /rooms?sort=&game=&free=1&nopw=1&proto=&lang=&region=&near=1&me=&page=`

  ```json
  {"you": {"country": "DE", "region": "eu-west"},
   "proto": {"min": 2, "latest": 2}, "app": {"latest": "13.0.0"},
   "rooms": [{"room": "<lobby id>", "name": "Couch chaos", "host": "Sam", "tag": "4F2A",
              "game": {"title": "It Takes Two", "id": "PPSA01234"}, "proto": 2, "ver": "13.0.0",
              "caps": ["web", "viewers"], "slots": [1, 4], "viewers": [0, 2], "pw": true,
              "lang": "en", "region": "eu-west", "est_ms": 30, "age_s": 120, "art": "<art id>",
              "net": "o", "codec": "hevc"}],
   "next": 8}
  ```

  - `sort`: `best` (default: has space, then lowest estimate, then works with `proto`, then
    newest), `latency`, `game` (title A–Z), `players` (most in), `space` (most free seats),
    `newest`. Filters: `game` (a title id, exact; or text, part of the title, any case), `free`,
    `nopw`, `proto` (the viewer's: rooms within 2 protocols), `lang`, `region`, `near` (the
    viewer's region or a neighbour), `net` (13.0.8: `o`, `m` or `s`: only rooms whose host said
    that network word; anything else filters nothing). `me`: the viewer's own (time-zone) region, refining its
    country's. Unknown keys are ignored. `page`: the `next` of the previous page.
  - A page is at most 12 rooms and about 2 KiB (6 rooms in cut-back mode, with `"cutback":true`);
    at most 480 rooms deep. `you` holds the viewer's country and region when known (never its
    address); `est_ms` only when both regions are known; `region` only when the host shows one;
    `art` (10 base64url characters, 19 bytes with its key) only when the card has a cover blur.
    The blur code itself is never in the list. `viewers` (`[in, max]`, 13.0.8, 17 bytes with its
    key) only for a room that takes viewers (max above 0); none means nobody may watch. `free`
    and the sorts still look at the players' `slots` only.
    `net` (one letter, 10 bytes with its key) only
    when the card said one. `codec` (13.1.11, `"h264"` or `"hevc"`) only when the card said one;
    never on a locked summary's row.
  - Cached for 5 s per query shape and viewer region (30 s in cut-back mode), shared by everyone.
  - Not listed: Friends cards, locked rooms, cards below `min_proto`, blocked tags.
  - `locked=1` (13.0.19): the list also carries the locked summaries of Private and Friends rooms
    (`sum`, under "Cards"), after the rooms people can join in the `best` sort, each only
    `{"lid":"<16 base64url>","locked":true,"game":{"title":…,"id":…},"slots":[2,4],"age_s":3660}`
    (`game` only when the host said one; `age_s` is the time open, to the minute). Never a room
    id, name, host, tag, key, password flag, language, region, estimate, cover, network word or
    viewers. Filters on what a summary shows apply to it (`game`, `free`, `proto`); `nopw` lets it
    through unread, and `lang`, `region`, `near` and `net` leave every summary out, so no pair of
    queries tells what a summary keeps to itself. Without `locked=1` (every app before 13.0.19)
    there are none: an older app never meets a row it can't read.
  - `only=locked` (13.0.20, the apps' Private tab): only the locked summaries (as with
    `locked=1`, no public rows), and after `next` the count of every summary the query keeps and
    their players, `"private":{"rooms":12,"players":31}` (not just the page's). Counts only:
    nothing of any one room, and the same filters apply as to the rows. Without `only=locked`
    there is no `private` key.
  - Switched off: `{"off":true,"proto":{…},"rooms":[],"next":null}` (200).
- `GET /rooms/status?r=<id>,<id>…` (at most 16 ids; more are ignored): only the ids with a card
  (listed or not), never addresses:
  `{"every_s":60,"rooms":{"<id>":{"listed":false,"locked":false,"slots":[1,4],"viewers":[0,2],"pw":true,"proto":2,"game":{…},"pk":"…","codec":"h264"}}}`
  (`viewers` only for a room that takes any, as in the list; `codec`, 13.1.11, only when the card
  said one). A Friends room that shows a locked
  summary also carries its `"lid"` (13.0.19), so a friend's app shows the room in full and leaves
  its summary out of the list. A Private room's summary is never answered here, and a listing id
  is not a room id (nothing for it).
  `every_s` is how often to ask again (300 in cut-back mode). The room id is the capability: the
  host hands its lobby id to the people it let in (and a Public card shows it); ids are
  unguessable. Knowing an id only shows that the room is open and lets a device knock: who is a
  friend is the host engine's to check (its friend pass, sealed in the knock), never the hub's.
- `GET /rooms/art?i=<art id>,<art id>…` (13.0.8; at most 64 ids, each exactly 10 base64url
  characters; others and any past 64 are ignored, a query over 1 KiB is ignored whole): the blur
  codes of listed rooms' covers, `{"art":{"<art id>":"<blur code>",…}}`. Ids no listed room has
  are simply absent (also Friends cards, locked rooms and blocked tags: only what the list shows).
  `cache-control: public, max-age=86400` when every id asked for was found (a code never changes
  for its id); `max-age=60` when one was missing (its room may have just closed, and a day of
  "none" would outlive the next room on that game). Rooms switched off:
  `{"off":true,"art":{}}`. Today's codes are 32 characters, so each id found adds 47 bytes: the
  answer for one id is 57 bytes, for a page of 12 different games 585, for 64 ids about 3 KiB
  (at most 4.2 KiB with 48-character codes). Nothing is stored for this route: the answer is
  read from the cards (at most `HUB_MAX_ADS`), so memory is bounded by the rooms that are open.
  A hub before 13.0.8 answers 404 (and, to a browser on another origin, without CORS headers:
  either way the apps and the website show a card's letter and do not ask again for 10 minutes).
- `GET /rooms/find?k=<ck>` (13.1.10): the room whose card carries this code fingerprint (`ck`,
  under "Cards"), whatever its visibility: 200 with what `/rooms/status` answers for it plus its
  id, `{"room":"<lobby id>","listed":false,"locked":false,"slots":[1,4],"viewers":[0,2],"pw":true,"proto":2,"game":{…},"pk":"…"}`
  (`viewers`, `game` and `pk` only when the card has them; `lid` for a room that shows a locked
  summary). A Private room is answered from its summary: `listed:false`, `slots`, `proto`,
  `game`, and the `pk`, `pw` and `viewers` its summary kept with the `ck`. Never a name, host,
  tag, language, region, network word, cover or address, nor the `ck`. Not found (no card has
  it, or `k` is not 22 base64url characters): 404 `{"why":"no_room"}`. Misses are limited three
  ways, each a bucket: per client (as the other limits, IPv4 address or IPv6 /64) 10, then one a
  minute (10 per 10 minutes); per IPv6 /48 (all its /64s together) 30, then three a minute; on
  the whole hub 120, then one a second (about 86,000 a day: guessing one room's code takes years
  at that rate, and a person who typed a code wrong waits seconds). Past any of them: 429
  `{"why":"rate_limited","retry_s":N}` with `Retry-After`, asked before any lookup (a right code
  waits too). Hits take nothing. Kept in memory for at most `HUB_MAX_TRACKED_IPS` clients and
  as many /48s; one the table has no room for during a flood is answered 429 (`retry_s` 60).
  `max-age=0`. Rooms switched off: `{"off":true}` (200). A hub before 13.1.10 answers 404 without
  JSON (and, to a browser on another origin, without CORS headers): apps look on their own
  network only, as before.
- `GET /rooms/<id>/preview`: 200 with the host's preview; 404 `{"why":"no_room"}` (no card, a
  Private room's summary, or a listing id);
  503 `{"why":"off"}` (previews off or cut-back mode: "Details need a direct connection");
  504 `{"why":"no_answer"}` (the host did not answer in 3 s; shared for 10 s); 502 (the answer was
  refused). At most one request a room every 10 s reaches its host.

### Limits that leave people alone

Per client (IPv4 address or IPv6 /64), as token buckets: a burst well above what a person does,
then a steady refill. Past one: HTTP 429 `{"why":"slow_down","retry_s":N}` with `Retry-After`
(apps wait that long silently and try again). Only a flood that keeps going (30 s or more of
refusals) gets a temporary block: 2 minutes, doubling on repeats up to 30, forgotten after a clean
hour; a blocked client gets an empty 429 and the connection closed.

| Request | Burst | Then |
|---|---|---|
| `GET /rooms` | 30 | 1 a second |
| `GET /rooms/status`, `GET /rooms/art`, `GET /rooms/find` and `GET /consoles/find` (one bucket) | 20 | 1 every 3 s |
| `GET /rooms/find` and `GET /consoles/find` misses together, per client (13.1.10, consoles 13.1.13; 429 `rate_limited`, never a block) | 10 | 1 a minute |
| `GET /rooms/find` and `GET /consoles/find` misses together, per IPv6 /48 | 30 | 3 a minute |
| `GET /rooms/find` and `GET /consoles/find` misses together, the whole hub | 120 | 1 a second |
| `GET /rooms/<id>/preview` | 10 | 1 every 6 s |
| knocks, all rooms | 10 | 1 a minute |
| knocks, one room | 5 | 1 every 2 minutes |
| WebSocket upgrades | 120 | 2 a second (past it: 429 before the upgrade) |
| messages on one WebSocket | 100 | 30 a second (past it: `rate_limited`, close) |
| card updates | 6 | 1 every 10 s |
| card creates | 10 | 10 an hour |

### Running it

- Kill switches (env at start, and at run time): `HUB_ROOMS` (cards, list, status),
  `HUB_PREVIEW`, `HUB_KNOCKS`, `HUB_MIN_PROTO`, `HUB_LATEST_PROTO`, `HUB_APP_LATEST`, the client
  gate `HUB_CLIENT_GATE`, `HUB_CLIENT_MIN_ENGINE`, `HUB_CLIENT_MIN_PLAY`, `HUB_CLIENT_TELL_OLD`
  ("Clients"); blocklist
  `HUB_BLOCKLIST` (`tag 4F2A; ip 203.0.113.0/24; word …`). At run time, without a restart: the
  same lines in `HUB_CONTROL_FILE` (re-read when it changes) or `POST /admin/control` on the
  private metrics listener with `authorization: Bearer <HUB_ADMIN_TOKEN>` (deploy/FLY.md).
- Cut-back mode (automatic past 200 MiB resident or a projected 100 GB a month out; also
  `cutback on|off|auto`): list cache 30 s, 6 rooms a page, previews through the hub off, friends
  lookups every 5 minutes, new cards refused (existing ones stay). Past 220 MiB new sockets get
  503. One log line on each change.
- Budgets (`config.rs`): `HUB_MAX_ADS` 500, `HUB_MAX_ADS_PER_IP` 2, `HUB_AD_CREATES_PER_HOUR` 10,
  `HUB_AD_POW_BITS` 18, `HUB_AD_MAX_SECS` 43200, `HUB_AD_RENEW_SECS` 150, `HUB_LOBBY_GUESTS` 16,
  `HUB_LIST_CACHE_SECS` 5, `HUB_LIST_PAGE_ITEMS` 12, `HUB_LIST_PAGE_BYTES` 2048,
  `HUB_MEM_CUTBACK_MIB` 200, `HUB_MEM_REFUSE_MIB` 220, `HUB_OUT_BUDGET_GB` 100, `HUB_GEO_FILE`.
- Metrics (counts only): `hub_lobby_rooms`, `hub_ads_listed`, `hub_ads_friends`, `hub_ads_locked`,
  `hub_ads_total{kind}`, `hub_ads_removed_total{why}`, `hub_ads_refused_total{why}`,
  `hub_rooms_list_total{result}`, `hub_rooms_status_total{result}`, `hub_rooms_art_total{result}`,
  `hub_rooms_find_total{result}` (`found`, `missed`, `limited`, `off`, `blocked`, `update`),
  `hub_consoles_find_total{result}` (13.1.13: `found`, `missed`, `limited`, `blocked`, `update`),
  `hub_previews_total{result}`,
  `hub_knocks_total{result}`, `hub_out_bytes_total{class}`, `hub_out_projected_bytes_month`,
  `hub_throttled_total{class}`, `hub_clients_blocked`, `hub_temp_blocks_total`, `hub_cutback`,
  `hub_resident_bytes`, `hub_rooms_list_cache_entries`, `hub_geo_ranges`, `hub_blocklist_tags`,
  `hub_blocklist_ips`.
- Privacy: no response holds an address (tests check every one); cards hold only the fields above;
  logs hold event names and counts (`control`, `cutback`, `geo_file_unreadable`), never a name,
  tag, room id, code fingerprint (room or console) or address. `hub_out_bytes_total` has a
  `console` class for `/consoles/find` answers. Client keys and countries live in memory only.
