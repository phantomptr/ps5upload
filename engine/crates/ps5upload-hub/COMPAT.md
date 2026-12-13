# Hub compatibility: the Play Rooms hub (13.0.0) and released apps

Checked on 2026-11-28, before the Fly app `ps5upload-hub` is redeployed with Play Rooms. The new hub
is `play-13` at 61aacb43c; the released one is tag `v12.6.46` (the hub on Fly today is that
protocol: v1, no rooms). Nothing was deployed and Fly was not touched.

**Verdict: go.** The new hub runs released 12.6.46 apps exactly as the old one does, a new app
on the old hub keeps internet invites and turns Rooms off quietly, and Play Rooms work end to end
on the new hub once the two bugs below are fixed (both are in the apps, not the hub; fixed on
this branch). Deploy the hub before the website's Rooms page goes live (see "Order").

## How it was run

- **Where.** A Linux container (Playwright 1.65.1's Ubuntu image with Rust 1.99.1), the hub and
  the engine built in it from each tag. Not on the Mac: macOS's application firewall drops
  incoming UDP on the LAN addresses to any new, unsigned binary (checked with a 20-line UDP
  listener: loopback gets the packet, 192.168.x and the Tailscale address don't), so WebRTC
  between Chromium and a freshly built engine never connects there, whichever hub runs. On the Mac
  the 12.6.46 run got through signalling to ICE with both hubs and stopped at the same point.
- **What plays the host.** Each tag's own engine test build with its Play Together code, routes,
  WebRTC and hub client, and a pretend console session (the `e2e_internet_guest_fixture` fakes;
  12.6.46 has no replayed host). **The guest** is each tag's own website page (`site/join/`,
  `site/pad/`, `site/rooms/`) served from a local origin in headless Chromium. **The hub** is a
  real `ps5upload-hub` process of either tag (`PS5UPLOAD_E2E_HUB_BIN`).
- **Specs.** `client/e2e/play-together-internet.spec.ts` (invite → name → host allows → Player 2,
  route `internet direct`, `lan` path, and the timing table through a 0/100/200 ms hub) and
  `phone-pad-internet.spec.ts` (a phone as a controller, presses reach the console, rumble, a
  watcher gets the picture) from each tag; `play-rooms-internet.spec.ts` (new, this branch).
- **Left out, the same for every hub:** the guest page's picture step (`E2E_SKIP_PICTURE`; this
  Chromium build never draws the H.264 frame on the join page in the container, also 12.6.46 on
  its own hub; the phone page's picture does draw) and "the invite service can't be reached"
  (it uses no hub; it fails on 12.6.46 with its own hub too).

## Results

| Test | App | Hub | Runs | Result |
|---|---|---|---|---|
| Baseline | 12.6.46 | 12.6.46 | 1 | pass (4/4) |
| 1. Old apps on the new hub: invite, join, WebRTC, phone pad, timing | 12.6.46 | 13.0 | 3 | **pass** (4/4 each) |
| 2. New app on the old hub: invite, join, WebRTC, phone pad, timing | 13.0 | 12.6.46 | 2 | **pass** (4/4 each) |
| 2. New app on the old hub: a Public room | 13.0 | 12.6.46 | 2 | **pass** after fix 2 |
| 3. New on new: invite, join, WebRTC, phone pad, timing | 13.0 | 13.0 | 1 | pass (4/4) |
| 3. New on new: Play Rooms end to end | 13.0 | 13.0 | 3 | **pass** after fix 1 |
| 4. Load test, Linux (musl, the production image) | | 13.0 | 3 | **pass** |

Join to channel open (median of 3, ms) through a hub 0 / 100 / 200 ms away, Join pressed at once:
12.6.46 on its hub 309 / 435 / 960; 12.6.46 on the new hub 121–206 / 452–465 / 954–977; 13.0 on the
old hub 117–185 / 402–450 / 946–953; 13.0 on the new hub 125 / 452 / 949. The same within noise.

**Test 2 in detail.** A Public room on the old hub: the engine's room says `not_listed: old_hub`,
`/api/join/rooms` answers the hub's 404 (the apps show "Your rooms service has no public rooms"),
an internet invite on the same hub plays as Player 2, and over the next 40 s the lobby opens no
socket (it waits 10 minutes), the old hub counts no errors and logs only its start line and a
count summary, and the engine logs nothing about it.

**Test 3 in detail.** Lobby opened and its card made with the hub's real proof of work (18
bits); the card in `GET /rooms` with `pw: true` and no address anywhere; CORS: our origin gets
`access-control-allow-origin` for itself, an app (no Origin) gets the list without CORS headers,
another origin gets 403; in Chromium a page on our origin reads the list and a page on another
origin is blocked; the website's Rooms page shows the card (its requests to hub.phantomptr.com answered by the local hub); `GET /rooms/<id>/preview` relays the
host engine's details (no address); the engine's proxy `/api/join/rooms` has the room; the guest
page from the card: name, password, the one-time rules notice, the knock sealed to the room key,
the host sees `password_ok: true`, allows, WebRTC through the hub's signalling, Player 2 via
`internet`; the hub's log never names the room or the guest.

**Test 4 (Linux, `rust:1.100.0-alpine3.24`, the hub's production build image).** 1,000 rooms
(lobby + invite socket each), 60 s steady + 40 s flood, all three runs:

| Run | Host connects failed | Host sockets dropped | Resident (idle / rooms / peak) | People's list p99 (steady / flood) | 429s to people | Hub CPU (steady / flood) |
|---|---|---|---|---|---|---|
| 1 | 0 | 0 | 1.7 / 24.6 / 26.0 MiB | 7.6 / 1.0 ms | 0 | 3 % / 100 % |
| 2 | 0 | 0 | 1.7 / 24.6 / 26.0 MiB | 3.5 / 5.5 ms | 0 | 3 % / 97 % |
| 3 | 0 | 0 | 1.7 / 24.6 / 26.0 MiB | 3.1 / 3.0 ms | 0 | 3 % / 97 % |

Every run: 1,000 cards at the end, 500 knocks answered, robots slowed (3.7–4.2 million 429s,
7 temporary blocks), at the design's rates 25.0 GB a month out (budget 100: keepalive 19.4,
status 2.4, renewals 1.6, lists 1.2, knocks 0.2, previews 0.1). The flood switches cut-back mode
on (by projected traffic), as designed. Outbound during the flood is mostly refusals: about 820 MB
in 40 s of 429s to 5 robots (~195 bytes each). The hub stays up and people are served; a long
flood is a Fly bill ($0.02/GB), not an outage (FLY.md, "Floods").

**The "72 host sockets failed" glitch: not reproduced.** 0 in the 3 Linux runs, 0 in a Mac run
today and in two earlier Mac logs from 2026-11-27 (`host sockets dropped 0` everywhere,
which the test asserts). The message printed every WebSocket that could not connect, knocking
guests (172.16.x) included, as "a host could not connect", while dropped hosts are counted
separately and fail the run. The likely cause (a hypothesis: that run's log is gone) is the test
machine itself: on macOS ~16k ephemeral ports, kept 30 s after close (`net.inet.tcp.msl` 15000),
against roughly 14k short connections a run makes (an estimate from its counts); the test's
comments show the robot loops were paced for exactly that. The message now says which it was
(`tests/load.rs`). Nothing points at the hub.

## Bugs found and fixed

1. **Every password or friend-pass knock from the website and the apps read as "Wrong
   password".** The page's `seal()` (client/src/lib/room/knock.ts, used by the join page and the
   desktop and phone apps) sealed differently from what the engine opens (room_seal.rs) and
   PS5Upload Play seals (src/net/seal.cpp): no version byte, the ephemeral key in the HKDF info,
   the gid as AES-GCM additional data, and `pw`/`pass`/`c` instead of `secret`/`challenge`. Found by
   test 3 (the guest got "Wrong password." for the right one). Fixed in the page to the engine's
   format (the gid and the challenge stay bound: both are inside the sealed text, which the engine
   checks). Tests: `room_seal::tests::opens_what_the_web_page_seals` opens blobs made by the page's
   own `seal()`; `room.test.ts` opens the page's blob the engine's way. Embedded and site pages
   rebuilt (`join_page.html`, `pad_page.html`, `site/join/`, `site/pad/`).
2. **On an older hub the lobby left a room behind for 2 minutes.** An old hub ignores `lobby` and
   opens a plain room; the engine closed the socket without `leave`, so the room waited 2 minutes
   for a reclaim and counted toward the computer's 8 rooms on that hub, every 10 minutes. Now it
   sends `leave` first. Test: `join_net::lobby::tests::an_older_hub_gets_its_room_back_and_a_long_wait`
   (fails without the fix); test 2 checks the old hub has only the invite's room open.

## Not fixed (note)

- **Order.** The website's Rooms page calls the hub's `/rooms` from the browser. An old hub has no
  `/rooms` and sends no CORS header, so a browser can't read its 404 and the page would say "Can't
  reach the rooms list" instead of "no public rooms". Deploy the hub first, then the site.
- `ava1_only_tests::transfer_rar_with_no_ava1_listener_is_helper_not_ava1` fails on this branch
  (400 instead of 202), before and apart from these changes; nothing here touches it.

## Re-running

```sh
# Linux box (Playwright image + Rust), the two checkouts mounted read-only, then per checkout:
cargo build -p ps5upload-hub && cargo test -p ps5upload-engine --lib --no-run   # in engine/
cd client && npm ci
# old app, new hub (and the other way round with the other checkout and hub binary):
PS5UPLOAD_E2E_INTERNET=1 PS5UPLOAD_E2E_HUB_BIN=<new hub> E2E_SKIP_PICTURE=1 PS5UPLOAD_E2E_TIMING=1 \
  npx playwright test play-together-internet phone-pad-internet --grep-invert "be reached"
# rooms on the new hub; on an old hub add PS5UPLOAD_E2E_HUB_OLD=1 and its binary:
PS5UPLOAD_E2E_INTERNET=1 npx playwright test play-rooms-internet
# load (in rust:1.100.0-alpine3.24 with musl-dev and procps):
cargo test -p ps5upload-hub --release --test load -- --ignored --nocapture
```

`E2E_SKIP_PICTURE` exists only in the container's copy of the 12.6.46 and 13.0 invite specs (a
two-line guard around the picture step); the committed specs still check the picture.

## 13.0.8: cover blurs on the Rooms list (`art`, `GET /rooms/art`)

Added on 2026-11-29. Not deployed: nothing here was run against the Fly app, and no PS5 was
used (the cover comes from the engine's artwork cache or the console; in the tests it is a
generated picture).

What changed on the wire, all of it additive (`v` stays 1, `proto` stays 2):

- a card may carry `art` (1–48 base64url characters; anything else is dropped, the card is kept);
- a listed room with one carries `"art":"<10 characters>"` in `GET /rooms` (19 bytes);
- `GET /rooms/art?i=<ids>` returns the codes for ids.

| Who | With | What happens | Checked by |
|---|---|---|---|
| Engine before 13.0.8 (no `art`) | new hub | the card is listed as before, with no `art` in the list | `tests/rooms.rs` `the_list_carries_an_art_id_and_the_codes_are_asked_for_by_id` (room four), `rooms::tests::a_cover_blur_code_is_kept_or_dropped_never_a_reason_to_refuse` |
| New engine (sends `art`) | hub before 13.0.8 | the old hub ignores the unknown field (PROTOCOL.md: "unknown fields ignored"); the card is listed without a cover | by reading `parse_card` at `v13.0.6`; not run against an old hub binary |
| App or website before 13.0.8 | new hub | the list's extra `art` key is ignored (`readCard` reads named fields only); cards show a letter | by reading `client/src/lib/room/rooms.ts` at `v13.0.6`; `roomArt.test.ts` reads a list entry with and without `art` |
| New app or website | hub before 13.0.8 | no card has an `art` id, so `/rooms/art` is never asked; if it is (a mixed fleet), the 404 is taken quietly, cards show a letter and the lookup rests for 10 minutes | `roomArt.test.ts` "falls back to the letter quietly…", `e2e/standalone-pages-scroll.spec.ts` "a rooms service without covers…" |
| New phone app | computer's engine before 13.0.8 (no `/api/join/rooms/art`) | the engine's 404 sends the one ask to the hub itself (default hub only) | `roomArt.test.ts` "goes through the engine in the apps…" |
| A card whose `art` is not a code | new hub | dropped; the room is listed | hub tests above (room five: markup as `art`) |
| New engine, new hub, new page | | the code reaches the hub with the card, the list has the id, the lookup the code, the engine's proxy passes it on | `ps5upload-engine` `the_lobby_lists_the_room_and_runs_a_sealed_knock`; the page side with a mocked hub in `e2e/standalone-pages-scroll.spec.ts` |

**Order.** Deploy the hub first, then release the apps and the website's Rooms page. Either order
is safe (every row above), but covers only show once all three are new: a host's engine 13.0.8
(sends the code), the hub (keeps it), and the viewer's page or app (asks and draws). A hub
deployed first changes nothing for today's apps. Apps released first send a field today's hub
drops, and show letters.

**Not checked.** The new engine against the released hub binary and the released apps against
the new hub were not run end to end for this change (the rows marked "by reading"); the 13.0.0
runs above cover the same paths without the new field. PS5Upload Play (`apps/play`) does not
show covers on its Rooms list: out of scope here, it ignores the new list key.

## 13.0.8: viewers in Play Rooms (`viewers` on the card, the list and the status)

Added on 2026-11-29. Not deployed: nothing here was run against the Fly app, and no PS5 was
used (the engine's tests use a fake helper, a fake stream and this hub in-process).

What changed on the wire, all of it additive (`v` stays 1, `proto` stays 2):

- a card may carry `viewers: [in, max]` (max 0–8, in ≤ max; a wrong shape refuses the card as a
  wrong `slots` does) and the capability `"viewers"`;
- a room that takes viewers carries `"viewers":[in,max]` in `GET /rooms` and `GET /rooms/status`;
- a knock may say `"role": "viewer"` (opaque to the hub: it is the host engine that reads it).

| Who | With | What happens | Checked by |
|---|---|---|---|
| Engine before 13.0.8 (no `viewers`) | new hub | the card is taken as before; the list and status entries have no `viewers` key (no viewers) | `tests/rooms.rs` `a_card_is_created_listed_updated_renewed_and_delisted` (the first card), `rooms::tests::a_card_says_its_viewers_or_has_none` |
| New engine (sends `viewers` and the `viewers` capability) | hub before 13.0.8 | the old hub ignores the unknown field and lists the card with its `slots`; the capability is one more word in `caps` (8 of at most 16). Nobody sees a viewers count, so no page offers "Watch" from the list; an invite link still lets a new page ask to watch | by reading `parse_card` before this change (it reads named fields only); `ps5upload-engine` `older_pages_apps_engines_and_hubs_work_as_before` parses the new card with the field taken away. Not run against an old hub binary |
| App, website or PS5Upload Play before 13.0.8 | new hub, new engine | the extra `viewers` key in the list, the status, the preview (`room.viewers`) and the engine's messages is ignored; they join as players exactly as before (a hello or knock without `role`) | by reading `client/src/lib/room/rooms.ts` (`readCard` reads named fields only); `ps5upload-engine` `older_pages_apps_engines_and_hubs_work_as_before` (a hello with no `role`, `caps` or `proto`) |
| New page or app | engine before 13.0.8 | that engine's card and hello answer have no `"viewers"` capability, so "Watch" is not offered. (13.0 engines list `"watch"`, which never admitted anyone: it is not the signal.) A `role` sent anyway is an unknown hello field there: the guest would be asked about as a **player**, which is why the capability must be checked first | by reading `join_room.rs` `CAPS` and `Hello` at `v13.0.6` |
| A host's older app or web UI | new engine | `GET /api/join` keeps `guests` for players only (viewers are in the new `viewers` list), so nobody shows as "Player 0". The room still takes 2 viewers by default: someone who asks to watch shows in `pending` like any ask, and "Allow" lets them watch; the old UI then does not list them | `ps5upload-engine` `a_viewer_joins_a_full_room_and_nothing_of_theirs_reaches_the_console` (`guests` has the player only) |
| A saved room from 13.0 (`watchers` 0–2) | new engine | read as the viewers' limit, as it is; the new engine writes the same key (0–4) | `older_pages_apps_engines_and_hubs_work_as_before` |
| A room saved by the new engine with 3 or 4 | engine before 13.0.8 | that engine takes 0–2 only and falls back to its default (2) for that one field; nothing else is lost | by reading `RoomCfg::from_stored` at `v13.0.6` |
| New engine, new hub | | a viewer knocks over the hub with `role`, the host answers, the answer says `role`, and the list shows `viewers` `[0,3]` then `[1,3]` beside unchanged `slots` | `ps5upload-engine` `a_viewer_knocks_over_the_hub_and_the_list_has_both_counts` |

**Order.** Either order is safe (every row above). Deploy the hub first: until it is new, the
Rooms list has no viewers count and pages cannot offer "Watch" on a card (links and codes work
with any hub).

**Not checked.** The new engine against the released hub binary, and the released apps against
the new engine, were not run end to end (the rows marked "by reading"). The pages and apps that
show "Watch" are not part of this change (the engine and the hub only).

## 13.0.8: the host's network letter (`net`, `GET /rooms?net=`)

Added on 2026-11-29. Not deployed: nothing here was run against the Fly app, a real router or a
PS5.

What changed on the wire, all of it additive (`v` stays 1, `proto` stays 2):

- a card may carry `net`: `"o"` (open), `"m"` (moderate) or `"s"` (strict), the result of the host
  engine's own connection check; anything else is dropped and the card is kept;
- a listed room that said one carries `"net":"o"` in `GET /rooms` (10 bytes);
- `GET /rooms?net=o` (or `m`, `s`) lists only rooms that said that letter; another value filters
  nothing;
- between engines and pages (through the hub's `signal`, which it never reads): an answer may
  carry `"net":"<letter>"` beside `sdp`, and an app guest's offer may too.

The hub code is in three small hunks of `src/rooms.rs` (the `Card` field with `NETS` and
`valid_net`, the list query's `net`, the list entry) and one test at the end of `tests/rooms.rs`.

| Who | With | What happens | Checked by |
|---|---|---|---|
| Engine before 13.0.8 (no `net`) | new hub | the card is listed as before, with no `net`; viewers show "Not known"; `?net=o` leaves it out | `tests/rooms.rs` `the_list_carries_the_hosts_network_letter_and_filters_on_it` (the older room), `rooms::tests::a_host_network_word_is_one_letter_or_dropped_never_a_reason_to_refuse` |
| New engine (sends `net`) | hub before 13.0.8 | the old hub ignores the unknown field; the list has no `net`; viewers show "Not known" | by reading `parse_card` at `v13.0.6`; not run against an old hub binary |
| New engine whose check has not run or could not tell | any hub | no `net` on the card | `ps5upload-engine` `netcheck::tests::the_card_carries_the_letter_the_hub_takes` |
| App or website before 13.0.8 | new hub | the list's extra `net` key is ignored (`readCard` reads named fields only) | by reading `client/src/lib/room/rooms.ts` at `v13.0.6` |
| New app | hub before 13.0.8 | `?net=o` is an unknown key there and filters nothing; the app drops rooms that are not known to be open itself, so the filter shows no rooms rather than wrong ones | `client/src/lib/room/netWhy.test.ts` "Works with my connection…" |
| New app | engine before 13.0.8 as its proxy (`/api/join/rooms`) | the old engine drops the unknown `net` key from the query; as the row above | by reading `rooms_path` at `v13.0.6`; the new one in `netcheck::tests::the_rooms_proxy_passes_the_network_filter_on` |
| A card whose `net` is not one of the letters | new hub | dropped; the room is listed | hub tests above (markup as `net`) |
| Page or engine before 13.0.8 | an answer or offer with `net` | the extra key beside `sdp` is ignored | by reading `rtcTransport.ts` `onSignal` and `hub.rs` at `v13.0.6` |
| Engine before 13.0.8 as host | new page or app guest | no `net` in the answer: the guest's reason uses what it can see itself, else the general message | `client/src/join/rtcTransport.test.ts` "nothing known of either router…" |

**Order.** Either order is safe (every row above). The filter and the Details line only say
something once the host's engine (sends the letter), the hub (keeps it) and the viewer's app are
all new.

**Not checked.** No row was run against the released hub binary or the released apps. PS5Upload
Play (`apps/play`) ignores the new list key and the bridge's new `"reason"` beside
`{"bridge":"failed","why":"no_direct"}`: it shows its general message, as before.

## 13.1.35: self-play codes (`scode` in a plain `hosted`'s `caps`, `GET /self/find`)

Added on 2026-12-12. Not deployed: nothing here was run against the Fly app, a PS5 or a car.

- A plain room's `hosted.caps` is `["ccode","scode"]`; its host may send `scode` (set or clear a
  lookup id and sealed blob) and gets `{"t":"scode","ok":…}`.
- `GET /self/find?l=<lid>` answers `{"b":[…],"tries_left":N}`, 404 `no_code` or 429 `rate_limited`.

| Who | With | What happens | Checked by |
|-----|------|--------------|------------|
| Engine or Play before 13.1.35 | new hub | one more word in `caps`; they never send `scode` | `tests/hub.rs`, `tests/clients.rs` (the new `hosted`) |
| New engine | hub before 13.1.35 | no `scode` in `caps`: the engine sends none, and the host's card shows no code and says codes aren't available right now (`why: "hub_old"`); remembered devices still join the engine's lasting room | `join_net/hub.rs` `send_scode` (sent only with the cap) |
| New `/me` page | hub before 13.1.35 | `/self/find` is a 404 without JSON or CORS headers: a browser on the website can't read it, so the page says it couldn't reach the service; a page served with the hub (the built-in one) says codes aren't available | the 13.1.34 hub's answer to `curl -i`, and `client/e2e/self-play-car.spec.ts` with `PS5UPLOAD_E2E_OLD_HUB` (its hub is proxied, so it sees the 404) |
| Anyone | new hub | every `/self/find` takes a try, found or not; these buckets are their own | `tests/rooms.rs` `self_code_lookups_are_few_per_client` |

**Order.** Deploy the hub first: codes work only once the hub says `scode`.

## 13.1.13: console codes (`caps` on a plain `hosted`, `ccode`, `GET /consoles/find`)

Added on 2026-12-06. Not deployed: nothing here was run against the Fly app or a PS5.

What changed on the wire, all of it additive (`v` stays 1):

- a plain (non-lobby) room's `hosted` gains `"caps":["ccode"]` (new rooms and reclaims); a
  lobby's `hosted` is unchanged;
- a plain room's host may send `{"v":1,"t":"ccode","cc","pk"}` / `{"v":1,"t":"ccode"}`, answered
  `{"t":"ccode","ok":true|false}` (never a close);
- `GET /consoles/find?k=<cc>` answers `{"room","pk"}`, 404 `no_console` or 429 `rate_limited`;
  its misses share `/rooms/find`'s buckets.

| Who | With | What happens | Checked by |
|---|---|---|---|
| Engine or Play before 13.1.13 | new hub | the extra `caps` on `hosted` is an unknown field there; they read `t` and `room` only and never send `ccode` | `join_net/hub.rs` reads `t` (by reading it); `tests/hub.rs`, `tests/clients.rs` (the new `hosted`) |
| New Play | hub before 13.1.13 | no `caps` on `hosted`: Play sends no `ccode` (an old hub would close the socket on it) and shows no console code; the QR route works as before | Play's check of `caps` (apps/play) |
| New phone page or app | hub before 13.1.13 | `/consoles/find` is a 404 without JSON: the code can't be used, the QR route still works | by reading the router at `v13.1.12` |
| New app | engine before 13.1.13 as its proxy | `/api/join/consoles/find` is not a route there (404) | by reading `join.rs` at `v13.1.12`; the new one in `join_room_tests.rs` |
| Anyone | new hub | a miss on `/consoles/find` counts against `/rooms/find` and back | `tests/rooms.rs` `console_misses_share_the_code_lookup_limits` |

**Order.** Deploy the hub first: console codes show on Play only once its hub says `ccode`.

## 13.0.20: the Private tab (`GET /rooms?locked=1&only=locked`, `"private"` counts)

Added on 2026-12-02. Not deployed.

- `only=locked` lists the locked summaries alone and adds `"private":{"rooms","players"}`, the
  count of all of them (not just the page). Without it nothing changes.
- The apps' Public tab no longer sends `locked=1`; their Private tab sends
  `locked=1&only=locked`.

| Who | With | What happens | Checked by |
|---|---|---|---|
| App, website or PS5 app before 13.0.20 | new hub | they never send `only`: the list is as in 13.0.19 | `tests/rooms.rs` (no `private` without `only=locked`) |
| New app, website or PS5 app | hub before 13.0.20 | `only` is an unknown key: `locked=1` gives public rows and locked rows mixed, and no count; the Private tab keeps only the locked rows and counts those it has read | by reading `parse_list_query` at `v13.0.19`; `client/e2e/rooms-tabs.spec.ts` (the older hub), `client/src/lib/room/lockedRooms.test.tsx` |
| New app | engine before 13.0.20 as its proxy | the old proxy drops `only`: as with an older hub | by reading `rooms_path` at `v13.0.19`; the new one in `join_room::tests::the_rooms_proxy_passes_the_locked_filter_on` |

**Order.** Either order is safe; the exact count shows once the hub is deployed.

## 13.0.19: Private and Friends rooms as locked cards (`sum`, `up_s`, `GET /rooms?locked=1`)

Added on 2026-12-01. Not deployed: nothing here was run against the Fly app or a PS5.

What changed on the wire, all of it additive (`v` stays 1, `proto` stays 2):

- the lobby's `hosted` lists `"sum"` in `caps`;
- a card may carry `"sum": true` (a Friends card) or be `{"sum": "only", game, slots, proto, ver}`
  (a Private room's summary), and `up_s` (time open, sent with a create);
- `GET /rooms?locked=1` adds locked rows `{"lid","locked":true,"game"?,"slots","age_s"}`;
  without `locked=1` the list is unchanged;
- `GET /rooms/status` carries `"lid"` for a Friends room that shows a summary; a Private
  summary is never answered there or by the preview.

| Who | With | What happens | Checked by |
|---|---|---|---|
| Engine before 13.0.19 (no `sum`) | new hub | its cards as before; its Private and Friends rooms are not in the list at all | `tests/rooms.rs` `private_and_friends_rooms_show_as_locked_summaries_that_leak_nothing` (the "Old friends" card) |
| New engine | hub before 13.0.19 | no `"sum"` in `caps`: no Private summary is sent (the lobby socket stays open for Play again and does nothing else); a Friends card's `sum` and `up_s` are unknown fields there and ignored | by reading `parse_card` and `HUB_CAPS` at `v13.0.18`; the engine's check in `lobby.rs` (`sum_ok`) |
| New engine, Private room | any hub | the lobby now opens for a Private room whenever internet invites are on (before: only with a friend pass). One more hub socket and lobby room per host; the panel still says Private | `join::tests::rooms::the_lobby_lists_the_room_and_runs_a_sealed_knock` (the Private part) |
| App, website or PS5 app before 13.0.19 | new hub | they don't send `locked=1`: no locked rows, the list is the same | `tests/rooms.rs` (the plain `/rooms` there) |
| New app or website | hub before 13.0.19 | `locked=1` is an unknown key there: no locked rows, nothing else changes | by reading `parse_list_query` at `v13.0.18` |
| New app | engine before 13.0.19 as its proxy | the old proxy drops `locked`: no locked rows | by reading `rooms_path` at `v13.0.18`; the new one in `join_room::tests::the_rooms_proxy_passes_the_locked_filter_on` |

**Order.** Either order is safe. Locked cards appear only once the hub, the host's engine and
the viewer's app (or the website) are all new. Deploying the hub first means they show from the
moment the release is out; deploying it after means the release's apps show none until then.

**Not checked.** Nothing was run against the released hub binary or released apps.
