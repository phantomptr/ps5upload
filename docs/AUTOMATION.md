# Testing PS5Upload end to end without a person

How an agent (or a script) tests each part of PS5Upload on real consoles through the engine's MCP
server and API, and what still needs a person. The MCP tools are listed in [MCP.md](../MCP.md); the
Remote Play routes they use are in [AUTOMATION.md](../AUTOMATION.md); every route is in
[API.md](../API.md).

Everything here answers only to the computer the engine runs on. Tools marked destructive in their
annotations (deleting, installing over something, power, closing a game) still need the owner's
yes, and so do Remote Play starts, which take the console's one Remote Play slot.

## Seeing and driving the PS5

The picture comes from a Remote Play stream (`rp_start`, then `rp_frame`). Without an app page
showing the stream, pictures come from the stream through ffmpeg, at most one a second.

- **`rp_sequence`** runs a list of steps in one call: presses held and let go, waits, pictures,
  and waits for the screen. Example: move down, press ✕, wait for the screen to settle, look:

  ```json
  {"console": "192.168.1.100", "session": 3, "steps": [
    {"buttons": ["down"]},
    {"buttons": ["cross"], "wait_ms": 300},
    {"until": "stable", "stable_ms": 800, "timeout_ms": 8000},
    {"frame": true}
  ]}
  ```

  It answers with the pictures asked for, in order, and stops at the first failure or when the
  stream ends (`stopped` says which step and why). At most 60 steps, 10 pictures and 120 s.
- **`rp_wait`** waits until the picture changes (`until: change`, against a `frame_id` from an
  earlier picture, or the picture when it starts) or holds still (`until: stable`), with a
  timeout. Use it instead of guessing how long a menu or a load takes. `threshold` is the percent
  of the picture that counts as a change (default 0.5). On a PS5 home screen, a focus ring moving
  one place changes about 1%, a still screen about 0.2% and the animated background about 0.3%
  between pictures, so the default catches a focus move and lets the background be.
- **`rp_frame`**, **`rp_input`** and **`rp_input_release`** stay for single steps.

A sent press only means it was sent: always look at a picture after it.

## Rooms, viewers and seat asks

**`room_test_guest`** joins a Play Together room as a guest run by the engine itself, the way a
friend's page or app does. With it, one agent tests a room alone:

1. `rp_start` on the console, then `together_open`.
2. `room_test_guest` with `own_room` (the console) and `let_in: true`: the engine makes its own
   invite, the test guest asks, and the engine answers the ask as the host. Or pass `link` from
   `together_invite`, and answer with `together_decide` yourself.
   - `role: "viewer"` watches; `role: "player"` gets a controller on the console (the TV then asks
     "Who's using this controller?").
   - `via: "internet"` (or the internet `link`) goes through the engine's bridge: the hub
     introduces the two sides and the picture comes peer to peer. On one network the connection
     stays on it (`path.path: "lan"`).
   - `seat_ask: true` asks the host for a seat once in. `pad` presses buttons as a player. A
     guest's ✕ counts only after a move while the console asks who is using the controller
     (`status.move_first`).
3. `room_test_guest_status` reports `stage`, `role`, `player`, pictures and keyframes received,
   `first_frame_ms`, `fps`, `max_gap_ms`, `rtt_ms`, the `seat_ask` answers and the host's last
   `status`. `together_status` shows the same guest from the host's side (`asks_seat` for a viewer
   who asked).
4. `room_test_guest_stop` leaves cleanly. Each one also leaves by itself after `stay_s`.

Checked on a PS5 Pro (firmware 13.60) on 2026-11-29, against a room hosted by another engine on
the same computer:

| Test | Result |
|---|---|
| Viewer, home network link | joined as viewer, 60 fps, first picture 4.1 s after joining (a viewer waits for the next keyframe), round trip under 1 ms, seat ask answered `ok` and shown to the host, left cleanly |
| Viewer, internet link through the bridge | the same, the bridge's channel on `lan`, round trip 9-10 ms |
| Player, home network link | Player 2, the TV asked "Who's using this controller?", a press was sent, left cleanly and the TV went back to the home screen |

The API routes behind these tools are `POST /api/join/test-guest` (start), `GET
/api/join/test-guest?id=` (report), `POST /api/join/test-guest/act` (seat ask, pad, leave) and
`POST /api/join/test-guest/stop`. A Play Room knock over the hub (Rooms, Friends, Play again over
the internet) is not covered yet: the test guest joins by invite link or code.

## The PS5 app (PS5Upload Play)

Its screens are on the TV, so the Remote Play tools drive it: `games_launch` (or the home screen
with `rp_sequence`), then `rp_sequence` with `until: stable` after each press. Rooms it hosts or
joins are tested with `room_test_guest` as above.

## Installs

- `install_preflight` before, `install_pkg` to start, `install_wait` to follow.
- **`install_watch`** waits for the end and gathers what a person would read off the TV: the
  install's `hint` and `reason`, the console's error code in hex with what it is known to mean
  (`code_meaning`, only for codes PS5Upload has measured), free space on every drive against the
  package's size (`space`), and, when a Remote Play stream runs on that console, a picture of the
  TV (`screen`), which shows any error dialog. It starts no stream itself.
- Sony's own notifications cannot be read, so the TV picture is the way to read a dialog.

## Transfers

`upload_file`, `upload_dir` and `upload_archive` start jobs; `jobs_wait` follows one; `queue_*`
lines several up. Check the result with `files_stat`, `files_list` and `files_hash` (compare with
the source's hash). `files_download` brings a file back.

## Saves

`saves_list`, `saves_backups_list` and `saves_sync_state` read. `saves_backup_now` makes a backup;
while the game runs it waits until that is closed, unless `while_running` is `now`.
`saves_restore` writes a save back over the console's: destructive, so only with the owner's yes.
`saves_restore_to_console` does the same with a backup made on another PS5.

## The app's own screens

`scripts/app-ui.mjs` opens the PS5Upload web UI in a headless browser, goes to a screen, clicks,
types and waits by test id or by text, and returns screenshots, the text on screen, the test ids it
can see and any page errors, as one JSON report.

Setup, once: in `client/`, `npm ci --ignore-scripts` and `npm run build:vite`.

An engine built with the web UI (the Docker image) serves it at its own address. The desktop engine
does not; the script then serves `client/dist` itself on a free local port and passes `/api`, `/ws`
and the engine's other paths through to `--url`. Requests that change things (POST, PUT, PATCH,
DELETE to `/api`) are refused unless `--allow-writes` is given; the report lists them. Some reads
are POSTs too, so a screen can look emptier in a read-only run.

```sh
node scripts/app-ui.mjs [--url http://127.0.0.1:19113] [--route /home]
     [--steps '<json array>' | --steps-file steps.json] [--out <dir>]
     [--width 1440 --height 900] [--headed] [--allow-writes]
     [--storage '{"key":"value"}'] [--settle-ms 1500] [--text-from main|body|<css>]
```

Steps, in order (each takes an optional `timeout` in ms, default 10000):

| Step | Does |
|---|---|
| `{"goto": "/files"}` | goes to another screen |
| `{"click": "<testid>"}` | clicks the first visible element with that `data-testid` |
| `{"click_text": "Install"}` | clicks a button, link or tab with that name, else any element showing that text (`"exact": true` for an exact match) |
| `{"click_css": "a[href='/games']"}` | clicks by CSS selector |
| `{"fill": ["<testid>", "text"]}` | types into an input |
| `{"press": "Enter"}` | presses a key |
| `{"wait_ms": 500}` | waits |
| `{"wait_for": "<testid>"}` | waits until that test id is visible |
| `{"wait_text": "Done"}` | waits until that text is visible |
| `{"screenshot": "name"}` | saves `<out>/name.png` (`"full": true` for the whole page) |
| `{"text": "<testid>"}` | puts that element's text in the step's result |

A failed step stops the run, saves `failed-step-N.png`, and exits 1; bad options exit 2.

```sh
node scripts/app-ui.mjs --route /games --steps '[{"wait_for":"collection-summary"},{"text":"collection-summary"},{"screenshot":"games"}]'
node scripts/app-ui.mjs --route /home --width 390 --height 844 --steps '[{"screenshot":"home-phone"}]'
```

Screens use plain paths: `/home`, `/games` (`?tab=all|ready|files`), `/games/<TITLE_ID>`,
`/send`, `/files`, `/volumes`, `/cleanup`, `/console`, `/hardware`, `/payloads`, `/saves`,
`/cheats`, `/captures`, `/share`, `/play`, `/tasks`, `/notifications`, `/processes`, `/settings`,
`/mcp-api` and more. Every sidebar link has the test id `sidebar-link`, so go to a screen with
`goto` or `click_css` (`a[href='/games']`). The report's `testids` lists what can be clicked next.

## What still needs a person

- **Pairing Remote Play** with a console for the first time: the PS5 shows a code to type in.
- **A PS5 sign-in passcode** when the console asks for one: only the owner knows it
  (`rp_passcode` passes it on when given).
- **Anything only the owner may allow**: installs over a game, deleting, power, restoring a save,
  letting a guest play as the owner's own profile.
- **Two Remote Play streams at once**: an engine streams one console at a time, so watching a room
  host and the PS5 app's screen on another console needs two engines (each with its own pairing)
  or a turn each. See the plan below.
- **Reading the TV without a stream**: a console-side capture is being added to the helper;
  until then, a Remote Play stream is how an agent sees the screen.

## Not done yet: two Remote Play sessions in one engine

The engine holds one Remote Play session (`LIVE` in `rp_stream_api.rs`); a start for another
console answers `busy_other`. The console-side protocol code keeps nothing global that would stop
a second session (its guards are per console and each session binds its own port), so the limit
is in the engine. Lifting it for automation only, as a second session that is never the one the
app shows:

- keep `LIVE` as the main session for every existing caller, and add a second map of extra
  sessions by console, started only by `POST /api/ps5/rp/start` with an explicit opt-in;
- look sessions up by console in the frame, input, stop, live feed and Play Together lookups, so
  `rp_*` tools can take `console` or `session` for either;
- make three things per session that are engine-wide today: the "started by the API" mark that
  keeps a headless session alive (`API_SESSION` in `rp_control.rs`; a second start would let the
  first one time out), the session history the diagnostics write to (`note_last`), and the
  controller readout (`PADS` in `rp_diag.rs`);
- keep phones, Go live, instant replay and the app's page on the main session only, and refuse a
  page that tries to attach to an extra one;
- keep `GET /api/ps5/rp/session` as it is for older pages, and add a list of all sessions.

About 250 to 400 lines in six or seven files, plus tests, and it needs both consoles streaming at
once to check. It was left out of this round because it touches every caller of the one session
and could not be checked on two consoles here.
