# Play Rooms: join any room by its room code

Status: agreed with the owner 2026-12-06 (design, then the decisions after the security, logic and
cross-client audits of the same day); building for 13.1.10.

## The model

1. **Names.** A **Play Room**. Each room has a **room code** (6 characters of `join.rs`
   `CODE_ALPHABET`) and a **room link** (the link, also as a QR). The same words in every app
   and on the website; "invite code", "short code" and "Play Together" go.
2. **Two kinds of room.** **Public** (in the Rooms list) and **Private** (not listed). Friends as a
   visibility is merged into Private: an old setting or client saying `friends` means Private.
   People who have played in a host's room before see that host's open room under
   "Played with before" whatever its kind.
3. **The room code finds the room, from anywhere.** One code for as long as the room is open;
   only the host's **New code** (or closing the room) changes it.
4. **The password is the lock.** When a room has one, a guest who came by the room code must
   type it. The host's approval rules then apply.
5. **The host decides.** Every ask goes to the host, except people who've played here (their
   friend pass counts on every way in: list, code, link), the host's own PS5s, and the right
   password when the host turned on "password lets people in".
6. **The room link is a trusted pass.** It carries the invite key, so it skips the password as
   today. The room code is the public, typeable way in and is checked like a list entry.
7. **"Show on this network"** (asking without a code on the same Wi-Fi) is off for Private rooms.
8. **4 players at most** (the host is Player 1; the PS5 takes four controllers), viewers apart.
9. **Few settings.** Visible: Public/Private, Password, Size, "Let people I've played with in
   without asking", Viewers. The rest under Advanced or defaulted from Public/Private.

## The flow

1. The host's engine opens the room with its room code and puts the code's **fingerprint** on its
   hub card: `ck = base64url(SHA-256("ps5upload-room-code/1:" + CODE)[..16])` (22 characters,
   `CODE` upper case). New code: the card's `ck` changes at once. Closed room: card and `ck` go.
2. The guest types the code (any case; spaces and dashes ignored). Its app computes `ck` and asks
   `GET /rooms/find?k=<ck>`: `{"room":"<lobby id>","pk":"<room key>","pw":true,"slots":[1,4],
   "proto":2,…}` (what `/rooms/status` says of that room, plus its id), 404 `{"why":"no_room"}`,
   or 429 `{"why":"rate_limited","retry_s":N}`.
3. `pw: true`: the app asks for the password. It knocks with `code` (and the password) sealed to
   the room key. The engine checks the code (constant time) as its own entry kind, then the
   password, then approval. Wrong code: `no` with why `code`.
4. Let in: the sealed `ok` carries the ways to reach the host, best first: `lan`, `ts`, then peer
   to peer (WebRTC) through the hub. A guest on the same network connects directly.
5. Not found on the hub (an older host engine, or a hub without `find`): the app looks for the
   code on its own network by itself, then says "No open room has that code. Check it with your
   friend."

## Every device

| Device | Way in |
|---|---|
| Browser, phone | Rooms list or link; **Have a room code?** box on the Rooms page and join page |
| Desktop app | Rooms list, link, or **Join with a room code or link** |
| PS5 / PS4 app | Home rows (nearby, played with before), Rooms list, **Join with a room code** (code keyboard, sends after the 6th character; no computer picker), phone QR or the console code beside it (13.1.13: a separate 6-character code for *this console*, not a room; docs/EASY_JOIN.md) |

PS4 until WebRTC is ported: rooms only reachable over the internet are marked on their cards and
say so before the code is typed.

## Safety

- The hub keeps `ck` only as an index and never returns it (list, status, find, previews, logs,
  metrics). A `ck` reveals its code to anyone who tries all 887 million codes, so it must not leak.
- `find` misses are limited per client (IPv4 address or IPv6 /64), per IPv6 /48, and hub-wide.
  Hits don't count. The host's engine counts wrong codes per room and tells the host
  ("Many wrong codes. Change it?") instead of changing a code people were given.
- A found room still needs the code, the password and the host's approval: a guess gains a knock.
- `find` returns nothing a Private room keeps to itself (name, host, tag, region, language).
- One client holds at most 3 seats in a room on the hub.
- A guest is never seated in the host's PS5 account from the "Who's using this controller?"
  picker; strangers always get the profile the host chose.
- Join links only use our own hub.

## Compatibility

Additive. An engine without `ck`: its rooms are found by code on its own network only, as before.
A hub without `find` answers 404: apps fall back the same way. Older engines ignore the knock's
`code`; newer apps only send it to a room found by code. Saved `friends` visibility reads as
Private.

## Work (13.1.10, each with tests)

1. Hub: `ck` index, `GET /rooms/find`, miss limits, seat cap per client, PROTOCOL.md; deploy.
2. Engine: `ck` on the card, one code per room, the `code` entry kind (code, password, approval),
   wrong-code count, `lan`/`ts` in `ok`, Friends → Private, nearby off for Private, the profile
   picker guard.
3. Apps (website, join page, desktop, PS5/PS4 Play): the room code box, the password step, the
   ways order, plain errors, "Room code" everywhere.
4. Settings: five visible, the rest under Advanced.
5. Later: WebRTC on the PS4 build.
