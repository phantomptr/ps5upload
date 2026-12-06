# Join any room by its code

Status: agreed with the owner 2026-12-06; building for 13.1.10.

## The problem

A guest on a console (PS5Upload Play on PS5 or PS4), a phone or a browser can join a Public room from
the list, but a Private or Friends room only through an invite link or, on the home network, by a
6-character code typed against a chosen computer ("Which computer is your friend's game on?",
then an address when none is found). Away from home a code does nothing. On the PS4 test build a
room picked from the list failed with "Couldn't reach PS5Upload at :0".

## The rule

- **The code connects.** It finds the room on the hub and lets the guest knock on it, from any
  network. Every room has one while it is open: Public, Friends and Private.
- **The password authorizes.** When the room has one, the host checks it as today. A code never
  replaces a password; a password never replaces the host's say.
- **The host decides.** Knocks are approved as today (ask, friends, password).

## The flow

1. The host's engine opens the room and makes its invite code (as today, `join.rs`
   `CODE_ALPHABET`, 6 characters). It puts the code's **fingerprint** on its hub card:
   `ck = base64url(SHA-256("ps5upload-room-code/1:" + CODE)[..16])` (22 characters), `CODE` upper
   case. A new code (New link) replaces `ck` at once; a closed room drops the card and with it `ck`.
   The code itself never reaches the hub.
2. The guest types the code. Its app computes the same `ck` and asks the hub:
   `GET /rooms/find?k=<ck>` → `{"room":"<lobby id>","pk":"<room key>","pw":true,"slots":[1,4],
   "proto":2,"caps":[…]}` (what `/rooms/status` answers for that room, plus its id), or 404
   `{"why":"no_room"}`. Answered for Public, Friends and Private cards alike.
3. The guest knocks on that room as for a listed one, with the code inside the sealed knock
   (`{"code":"<CODE>"}` next to the password, when one is asked). The host's engine checks the
   code against its current invite (constant-time compare). A wrong or old code: `no` with
   `why":"code"` (the app says "That code didn't work"). Then the password and approval rules
   run unchanged.
4. The host lets the guest in. Its sealed `ok` carries the ways to reach it, best first:
   `lan` (the host's address on its home network, e.g. `192.168.1.20:19113`), `ts` (Tailscale),
   then peer to peer (WebRTC) through the hub. The guest tries them in that order; a guest on the
   same network connects straight to the host and needs nothing else (so the PS4 build, which has
   no WebRTC yet, joins any room on its own network by code).

## Guessing and privacy

- A code has 31^6 ≈ 887 million values. The hub limits `/rooms/find` per client: 10 misses per
  10 minutes, then `{"why":"rate_limited","retry_s":N}` (429); hits do not count. A found room
  still needs the host's code check, password and approval, so a guess gains at most a knock,
  and knocks keep their own limits.
- The hub only ever sees fingerprints. It could brute-force one offline (6 characters), but it
  learns nothing it does not already hold: the room id is its own data. No hub log keeps `ck`.
- `find` never returns name, host, tag or region for a Private or Friends room: only what a knock
  needs (id, key, password flag, slots, proto, caps).

## Making it easy to use

- One box everywhere: **Join with a code** takes a code or a link. PS5Upload Play: Join › Enter a
  code goes straight to the code keyboard (no "which computer" step); a code not found on the hub
  falls back to the computers on this network, as before.
- The code shows in the host's room panel with **Copy** next to the invite link.
- Errors say what to do: "No open room has that code. Check it with your friend." / "That code
  didn't work." / "Too many wrong codes. Wait a minute, then try again." / on a PS4 with only
  internet ways: "This room is only reachable over the internet, which PS5Upload Play on PS4
  can't do yet. Join from the same network as the host."

## Compatibility

- Additive. An engine before this puts no `ck`: its rooms are found by code only on its network,
  as today. A hub before this answers 404 for `/rooms/find`: apps fall back as today.
- The knock's `code` field is ignored by older engines; a newer app only sends it to a room found
  by code.

## Work, in order (each with tests)

1. Hub: `ck` on cards (all visibilities), index `ck → room`, `GET /rooms/find`, miss limit,
   metrics, PROTOCOL.md. Deploy (Fly, free plan).
2. Engine (host): `ck` on the card and on code renewal; `code` check in knocks; `lan`/`ts` ways in
   the sealed `ok`.
3. Apps: desktop and web join page and PS5Upload Play: code → `find` → knock → ways.
4. PS4 build: WebRTC (the `apps/play/rtc` library for the PS4), so internet rooms work there too.
