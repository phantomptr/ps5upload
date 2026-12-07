# Easy join and host (PS5Upload Play)

Goal (owner, 2026-11-27): a friend's PS5 joins a game, and a host invites, with as little typing
as possible. Principles: no typing in the common cases; at most a 6-character code otherwise; the
host always approves (TV, phone or computer); works without the helper where it can; nothing ever
listens on a PS5 (the app only dials out).

Press counts start with PS5Upload Play open on its home screen ("✕" = one press of a button,
"move" = one d-pad step). Opening the app from the PS5 home screen is one more ✕ in every row.

## Every way a guest PS5 and a host can meet

| # | Way | Guest steps (presses / typed characters) | Needs | Notes |
|---|---|---|---|---|
| 1 | **Same home network, nearby list** | the host's game is already on the app's home screen: ✕ (1 press, 0 typed) | host's engine answers the UDP probe (`play_discovery`, on by default); Play Together open | the host approves; no code. Before this change: Join › pick computer › "ask without a code" (3 presses + reading). |
| 2 | **Tailscale, helper mesh** | same as 1 once the helper lists the engine (1 press) | helper running on the guest PS5 (its forward), host on system Tailscale | the helper's mesh says nothing about Play Together being open, so these engines show in "Join a room" (2 presses), not as a ready-made row. |
| 3 | **Play again (remembered friend)** | "Play again with Alex": ✕ (1 press) | the guest joined that host before from this app (it keeps the host's friend pass); the host's engine reachable (LAN, or Tailscale through the helper) | works even when Play Together is closed: the engine opens it for the console being played when the host says yes. The host still approves every time. |
| 4 | **Phone-assisted, TV-login pattern ("Play on my PS5")** | the app's home screen shows a QR code. Scan it with the phone, or type the 6-character console code shown under it (13.1.13) (0 presses on the PS5; △ once if the waiting room lapsed), tap "Play on my PS5" on the phone (1 tap). The app starts joining by itself. | the app reaches the hub over TLS (`wss://hub.phantomptr.com/ws`, BearSSL in the app); the invite must be playable from this PS5 (see "What the app can play") | the phone page keeps the last invite link opened on it (30 min), so the order doesn't matter: open the friend's link, then scan, or scan, then open the link. |
| 5 | **Host pushes to a remembered friend's PS5** | the friend's TV shows "Alex invites you to play": ✕ (1 press) | the friend's app open on its home screen (its waiting room is on the hub while the home screen shows: 30 minutes at a stretch, renewed while shown; △ opens it again if it lapsed); the host's PS5Upload has that friend's PS5 from an earlier game | "Send invite to <friend>'s PS5" in PS5Upload › Play › Play Together. The friend's app asks before joining: a push is not the person in front of the TV. |
| 6 | **Invite link or QR on the host's TV, scanned by a phone** | phone joins in its browser (already existed) | — | the host app's Host screen already shows the invite code and QR; the guest page now also offers "Play on my PS5" (way 4). |
| 7 | **Short code** | Join a room › computer (✕) › "Enter a code" (✕) › 6 characters on the code keyboard (≈ 4 moves + ✕ each, ≈ 30 presses) | the host's engine reachable | the fallback. The keyboard only has the code's 31 characters in a big 8 × 4 grid and jumps to Join after the 6th. |
| 8 | **Typed engine address** | address keypad (12–21 presses) | — | last resort; kept. |
| 9 | **Guest's own PS5Upload pushes to its PS5** ("Play on my PS5" in the guest's desktop app) | 1 click on the computer | the guest's engine would need the app's waiting-room id | not built: the phone page covers the same need (the link usually arrives on the phone). Later: the app can tell nearby engines its room. |
| 10 | **Internet invite played by the app itself** | as way 3, 4 or 5 (the invite arrives the same way) | nothing more (13.0.15); PS5Upload on the guest's own home network only for a network the app can't cross (the bridge, ROUTES.md §6) | the app tries the link's `lan` / `ts` pages first; when none answers it joins the host's room peer to peer itself (WebRTC, the hub only to introduce), then through this home's PS5Upload if that fails on this network's side. A strict network says plainly what would get through. |

### What each needs and what crosses the network

| Way | Helper | Hub | TLS in the app | Engine change |
|---|---|---|---|---|
| 1 Nearby list | no | no | no | discovery answer says `together` (how many Play Togethers are open) |
| 2 Tailscale | yes (forward) | no | no | none |
| 3 Play again | no (yes over Tailscale) | no | no | friend passes (`remember` / `again` in the hello) |
| 4 Phone | no | yes (the app hosts a room) | **yes** | none (hub protocol v1 rooms as they are) |
| 5 Host push | no | yes | yes | `POST /api/join/friends/send` (engine joins the friend's room as a guest) |
| 7 Code | no | no | no | none |

## Chosen set

1. **Nearby games on the home screen** (way 1): one press. The app probes the network while the
   home screen is up; an engine whose answer says `together > 0` becomes a row "Join <name>'s
   game" at the top, selected. ✕ asks the host (a "nearby" hello: no code needed when exactly one
   Play Together is open there; the host decides).
2. **Play again** (way 3): one press, also when Play Together is closed (the host is still asked).
3. **Phone-assisted "Play on my PS5"** (way 4): zero presses on the PS5, one tap on the phone.
4. **Host pushes an invite to a remembered friend's PS5** (way 5): one click for the host, one
   press for the friend.
5. **Code fallback** (way 7): kept as it is.

Why not the others: a QR the host's TV shows and the friend's *PS5* reads is impossible (no camera
on the PS5); the guest's own desktop pushing to its PS5 (9) needs the app's room id first and the
phone covers it. Internet play (10) is not a way of its own: any invite from 3, 4 or 5 that only
the internet reaches goes through this home's PS5Upload (ROUTES.md §6).

### What the app can play from an invite it was handed

An invite link is `http://<engine>:<port>/join#i=<key>` (the home network's) or the one link for
everywhere, `https://ps5upload.phantomptr.com/join/#room=…&k=<key>&fp=…&hub=…[&lan=<page>][&ts=<page>]`.
The app tries, in order: the home network's page (`lan`, or the link itself) with the key on
`/api/join/ws`; the Tailscale page (`ts`) through the helper's forward; then, for the one link,
the app's own way: it joins the host's room (`#room`) on the hub, checks the host engine's
certificate (`#fp`), and the key goes in the hello inside the data channel; then the bridge, when
that can't cross this network: this home's PS5Upload does the same for it (ROUTES.md §6,
`App::join_invite`). A home-network link that doesn't answer still says the host must be on the
same network or on Tailscale.

## Flows (as built)

**Same network.** Host: PS5Upload › Play › Play Together › Open (or the host app). Guest: open
PS5Upload Play → "Join Alex's game" is first → ✕ → "Waiting for your friend to let you in" →
the host sees the ask in PS5Upload, PS5Upload Play and as a TV notification → Let in → playing.

**Play again.** After any game joined from the app, the host is remembered with its friend pass
(Settings › "Forget remembered computers" forgets them too). Next time the home screen shows
"Play again with Alex" (with the address it was played at); ✕ sends `{"hello": {"again": pass}}`.
The engine finds the console it was for: Play Together open → a normal ask; closed but the console
is being played → it opens Play Together, asks, and closes it again if the host says no; not being
played → "Your friend isn't playing right now".

**Phone.** The app's home screen shows a QR code (right side) "Got an invite on your phone? Open it
on your phone, choose Play on my PS5 / PS4, then scan this", and under it, once the hub took it,
"Or type this code on your phone:" with the console code in big letters (`7KM-29P`, 13.1.13). The
QR is `https://ps5upload.phantomptr.com/join/#ps5=<room>&t=<nonce>&hub=<hub>&k=<console key>`.
The room is open while the home screen is up: a stretch of 30 minutes, renewed each frame the
screen is drawn (owner rule: small hub load, so it is closed the moment the screen goes). If the
app stopped drawing it for longer (in the background), the stretch lapses and the QR gives way to
"The phone code is off. Press △ to show it again".

**Console code and sealed hand-off (13.1.13).** At each launch the app makes a P-256 key pair (the
private key only in memory). Each time the waiting room opens from off it makes a 6-character
console code (the room-code alphabet, from secure random bytes without modulo bias). When the
hub's `hosted` says `"caps": ["ccode"]` the app sends
`{"v":1,"t":"ccode","cc":"<fingerprint>","pk":"<console key>"}` (again on every new link, a
reclaim included); the fingerprint is `base64url(SHA-256("ps5upload-console-code/1:" + CODE)[..16])`,
22 characters, and the code itself never goes to the hub. The code shows on the TV once the hub
answers `{"t":"ccode","ok":true}`; an older hub (no caps) gets no `ccode` (it would close the link)
and the TV shows no code. The code is new every 30 minutes while the room is open, and right after
every hand-off the app answered `invite_ok: true` (single use). The phone that typed it asks the
hub's `/consoles/find?k=<fingerprint>` for the room and key, joins the room and seals the hand-off
to the key (seal.hpp: the knock's layout, HKDF salt = the room id's 22 ASCII characters, info
"ps5upload play handoff v1"), adding `"cc": "<CODE>"`. A phone that scanned the QR has `k` and seals
too (without `cc`, with `t`). The phone page: with an invite
opened in the last 30 minutes on that phone it shows "Play <host>'s game on your PS5" (one tap);
otherwise "Open your friend's invite link on this phone", plus a paste box. An invite page offers
a small "Play on my PS5" under Join: on the website it sends at once when a PS5 was scanned in the
last 10 minutes (else the hint to scan); an invite opened on the home network (the host's own
page, which can't reach the website's storage or the hub) hands over to the website
(`/join/#play=<link>`), which then shows the same one-tap button. The page joins the app's room on
the hub and signals the link; the app checks it can reach the host (probes the direct routes,
Tailscale through the helper), answers, and starts joining.

**Host push.** Each time a guest app joins with `remember`, it also gives its waiting room
(`inbox: {room, hub}`). PS5Upload › Play › Play Together lists "Friends' PS5s"; "Send invite"
joins that room on the hub and sends the current invite (the one link). The friend's app shows
"Alex invites you to play" with ✕ Join / ○ Not now.

## Interfaces

### App: hub client (`src/net/hub.hpp`)

A small JSON-over-WebSocket client for the hub, TLS by BearSSL (`src/net/tls.hpp`). The waiting
room holds the app's one long-lived hub connection; the app's own internet way opens a second one
for the introduction only and leaves it when its channel opens (ROUTES.md §6).

```cpp
namespace play::net {
class HubLink {
  public:
    // url: "wss://hub.phantomptr.com/ws" (TLS, the ISRG roots) or "ws://host:port/ws" (tests).
    bool open(const char *url, unsigned timeout_ms) noexcept;
    void close() noexcept;
    bool is_open() const noexcept;
    bool send_json(const char *text) noexcept;              // one text frame
    enum class Got { message, timeout, closed };
    Got next(unsigned timeout_ms) noexcept;                  // answers pings itself
    const char *text() const noexcept; std::size_t size() const noexcept; // the last message
    const char *error() const noexcept;
};
}
```

`src/app/waiting_room.hpp` builds on it: the app's own room (hub protocol v1 `host` with a bound
room id from a secret kept in `/data/ps5upload-play/room.txt`), the hand-off messages below, and
reconnects with backoff.

### Hand-off message (in a hub `signal`'s `data`, guest → the app's room)

```json
{"invite": {"link": "<join link>", "name": "<host name, optional>", "t": "<nonce, phone only>", "role": "viewer"}}
```

`role` (13.0.10, optional): `"viewer"` when the phone's **Watch on my PS5** sent it; missing (or any
other value) is a player, as before, so an older app plays. The phone offers it only for a Play
Room whose link says it takes viewers (`watch=1` or `watch=2`); the app joins such a room as a
viewer, and for an invite link asks to watch and leaves at once if the host's PS5Upload is from
before viewers (it would seat a player).

A room code typed on the phone page (13.1.13):

```json
{"code": {"code": "K7M2QX", "password": "<optional>", "t": "<nonce, phone only>"}}
```

`code`: 6 characters of the room-code alphabet, any case, a dash or spaces allowed; `password`
missing or empty when the phone has none (at most 64 characters). The app answers `true` without
probing anything and joins exactly as its own **Enter a room code** does (the hub finds the room,
then the notice, the password and the knock); a password from the phone is tried once for that
room, and none or a wrong one brings up the keyboard as usual. The nonce rules are the invite's: a
code that isn't from this TV's own QR code waits on the home screen for the person to choose it.
An older app can't read it and answers `why: "link"`; the phone then asks for an update.

A Play Room link may carry the password typed on the phone (13.1.13):
`{"invite": {"link": "…#lobby=…&pw=1", "password": "<at most 64>"}}`; the app knocks with it once
instead of asking on the TV keyboard (a wrong one brings up the keyboard). Longer than 64: the
whole hand-off is refused (`link`).

Sealed (13.1.13): `{"sealed": "<blob>"}`, the plaintext being one of the above, plus a top-level
`"cc": "<CODE>"` when the phone typed the console code. A blob that doesn't open with this launch's
key is answered `why: "sealed"`; a `cc` that isn't the current console code (constant-time compare)
`why: "code"`; a matching `cc` counts as the phone in front of this TV, like a matching `t`. A `cc`
in an unsealed hand-off is ignored. An app from before 13.1.13 answers a sealed one `why: "link"`.

Answer (app → that guest): `{"invite_ok": true}` or `{"invite_ok": false, "why": "link" | "busy" | "route" | "sealed" | "code"}`.
`route`: none of the link's routes answers from this PS5, and (for an internet link or a Play Room)
this home has no PS5Upload to play it through. An internet link or a Play Room this PS5 can only
play through its home's PS5Upload is answered `true` (ROUTES.md §6; a Play Room was answered
`route` before 13.0.10 even with one).
`t` equal to the nonce in the QR on the TV means "the person in front of this TV sent it": the app
joins at once. Without it (a host's push) the app asks first. Data is capped at 2 KiB by the app
(the hub caps it at 12 KiB); a link that is not a Play Together link is answered `link`.

### Engine

* Discovery answer (UDP 19261): `"together": n` (Play Togethers open here whose host is playing).
* Guest hello: `"remember": true` → `"joined"` carries `"friend": "<pass>"` (43 base64url
  characters, kept by the engine only as SHA-256 in `play_together_friends.json`, mode 0600, at
  most 64, forgotten after 180 days unused); `"inbox": {"room", "hub"}` stored with it;
  `"again": "<pass>"` asks again (one ask per pass every 20 s at most, else `slow_down`).
* Host API (this computer / `PS5UPLOAD_ALLOW_IP` only): `GET /api/join/friends`, `POST
  /api/join/friends/forget {id}`, `POST /api/join/friends/send {id, addr}`.

## Security

* **Nothing listens on a PS5.** The app dials out to the engine and to the hub; its waiting room
  is a hub room it hosts.
* **Who can push what to whom.** The phone page and a host's engine can put an invite *link* in
  front of the app (no code runs, nothing is installed, no setting changes). A pushed invite needs
  ✕ on the TV unless it carries the nonce only the TV shows (QR); the nonce changes every app start.
  The console code works the same way: only the TV shows it, it is checked inside the sealed
  hand-off (the hub sees only its fingerprint), and it changes after each use, every 30 minutes and
  each time the waiting room opens. Guessing it goes through the hub's rate-limited `/consoles/find`.
  The worst a stranger who learned a room id can do is show "X invites you" on that TV, which the
  person can ignore; the hub's join and signal limits (30 joins, 60 signals a minute) bound it.
* **The host always approves.** "again" and "nearby" are asks; the host's Let in is required.
  "again" while Play Together is closed may open it, only for the console being played, and closes
  it again when the host says no. The TV notification is the existing one (6 a minute per console,
  one per address every 30 s).
* **Friend passes.** 256-bit random, only their SHA-256 kept, never logged; given only to a guest
  the host let in that asked for one; bound to one console; forgettable (`forget`, Settings in the
  app). A stolen pass gets an ask, never a seat.
* **Invites expire.** Play Together invites keep their 30-minute life; the phone page keeps a link
  30 minutes and a scanned PS5 10 minutes; the app drops a pending push after 5 minutes.
* **TLS.** The app checks the hub's certificate against the ISRG roots (Let's Encrypt) and the
  name; the link it receives is checked by the app (only `http(s)` Play Together links, private or
  Tailscale addresses for the direct routes). An invite's `k` key is no more powerful than
  before: it only lets a guest ask.
* **No new unauthenticated host powers.** The new engine routes are host-only; the discovery
  answer adds one number, stays no larger than the probe and only answers home networks.

## Touchpoints (one press to the next step)

| Touchpoint | Next step offered | State |
|---|---|---|
| App home screen | "Join <host>'s game", "Play again with <host>", QR for the phone | built |
| Guest join page (phone) | "Play on my PS5" (with the TV's QR scanned, or a hint how) | built |
| App host screen | invite code + QR (phones join in the browser or send to their PS5) | existed |
| Desktop Play Together | "Friends' PS5s" › Send invite | built |
| Helper TV notification for an ask | says "Answer in PS5Upload or PS5Upload Play" | existed |
| Guest join page: PS5Upload Play not on that PS5 | "Install PS5Upload Play" via the friend's PS5Upload or Minion | later (guidance pass) |
| Minion | "Open PS5Upload Play" / "Join a friend" | later (guidance pass) |
| "What's new" / discovery copy | — | later (separate pass) |

## Hub

The waiting room and the hand-off use protocol v1 rooms and signals. Owner rule: the hub only
introduces; it keeps nothing for easy join. Remembered hosts, friend passes, lists and status live
in the app (`friends.txt`, `room.txt`) and the engine (`play_together_friends.json`), never on the
hub. The one addition (13.1.13) is the console code: a hub that offers `caps: ["ccode"]` keeps one
fingerprint and console key per room, only while the host socket is up, and answers
`GET /consoles/find?k=<fingerprint>` (ps5upload-hub PROTOCOL.md).

### Hub load per join (measured with play-cli against the live hub and the stand-in)

| Who | Connected | Messages | Bytes (WebSocket, before TLS) |
|---|---|---|---|
| The app's waiting room | while the home screen is up (30 min stretches, renewed while shown) | `host`, `hosted`, a `ccode` and its answer (a new one every 30 min and after each hand-off), then nothing but the hub's ping every 20 s when quiet, an answer per hand-off, `leave` | 328 in / 322 out for the upgrade, `host`, `hosted` and `leave`; + about 60 per hand-off |
| A phone's hand-off | about 1 s | `join`, `joined`, one `signal` out, one `signal` back, `leave` | under 1.5 KB |
| A host's "Send invite" | about 1 s (10 s at most) | the same five | under 2 KB |

The app's room is one socket of the hub's 2,000 and one room of its 5,000, only while someone
looks at the home screen; nothing polls. The stand-in end-to-end run (three hand-offs and one
refusal) moved 10 messages in and 5 out, 738 and 519 bytes.

## Verified (2026-11-27)

* **PS5 Pro, FW 13.60, live hub** (the app installed by hand, launched, then removed): the app
  resolves hub.phantomptr.com (libSceNet's resolver, with its own memory pool), opens TLS 1.2 with
  BearSSL against the ISRG roots and the console's clock, and hosts its bound room about 1 s after
  start; the room id stays the same across runs (`room.txt`). From the Mac, as a phone, over the
  live hub: a home-network link was answered `invite_ok: true` (its route probed from the PS5) in
  0.8 s, an unreachable one `invite_ok: false, why: route`, a non-link `why: link`.
* Found on the Pro and fixed: `sceRandomGetRandomNumber` ends the app (libSceRandom is not loaded
  for it): random bytes now come from the kernel (`sysctl` kern.arandom). The app's data folder
  was 0755, so the helper could not delete it (uninstall with data): now 0777.
* Not on hardware: auto-join from the TV's own QR (its nonce is only on the screen; the stand-in
  end-to-end run covers it), "Join <host>'s game" and "Play again" (they need an engine with this
  change on the network: the Mac's firewall holds a test engine off the LAN), and a host's "Send
  invite" (the engine's hand-off is tested against a real hub in its unit tests).
