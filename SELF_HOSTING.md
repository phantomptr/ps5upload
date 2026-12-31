# Hosting the Play Rooms hub and guest pages yourself

An internet invite is a link to a small **guest page** (`/join/`, `/pad/` for a phone controller,
`/share/` for Share links). The page and the host's engine are introduced by a **hub**, a
signalling server, and then talk to each other directly (peer to peer). The hub never sees the
picture, the sound or the controls, and there is no relay server. A guest who joins from an
**invite link** also pins the engine's certificate fingerprint carried in that link, so even a
dishonest hub cannot impersonate the engine to them. A guest who joins by **room code or from the
public rooms list** takes the fingerprint from the hub instead, so for those two routes the
confidentiality of the stream rests on the hub being honest: run a hub you trust.

By default the pages are `https://ps5upload.phantomptr.com/` and the hub is
`wss://hub.phantomptr.com/ws`. The same official hub also answers at
`wss://ps5hub.phantomptr.com/ws`: links and invites naming either name work the same. You don't
need to change anything. Host them yourself only if you
want invites to go through your own name.

**The engine API has no password. Never put it on the internet.** Only the hub (below) may be
published.

For your own Tailscale control and relay server, see
[Your own Tailscale server](#your-own-tailscale-server-control-and-relay).

## Two ways

1. **The hub built into the engine** (simplest, when the engine already runs on a server with a
   reverse proxy and HTTPS): one public name, such as `play.example.com`, serves the hub and the
   pages. See [The built-in hub](#the-built-in-hub).
2. **The standalone hub** ([engine/crates/ps5upload-hub](engine/crates/ps5upload-hub/deploy/README.md))
   on any small server, with the guest pages (`site/join/`, `site/pad/`, `site/share/`, and
   `site/rooms/` with `site/app-icon/` for the Rooms page, and `site/play/`, `site/me/` and
   `site/car/` for playing your own PS5 from another device, of the same release) on any HTTPS web
   host. Then point the engine at both, in Settings › Play Room › Advanced or with `PS5UPLOAD_HUB_URL` and `PS5UPLOAD_PAGE_BASE`. The hub only accepts browsers
   from the origins in `HUB_ALLOWED_ORIGINS`; setting it replaces the list, so name all of them:
   your pages' origin and the app's (`tauri://localhost,http://tauri.localhost,https://tauri.localhost`).

The default hub only accepts its own pages and the app. With your own pages, use your own hub too:
Settings warns when the pages are yours and the hub is still the default one.

## The built-in hub

Off unless you turn it on. It listens apart from the engine API and serves only `/ws` (the hub),
`/join/`, `/pad/`, `/share/`, `/rooms/`, `/play/`, `/me/`, `/car/` (the pages of the engine's own version), the hub's room
list and lookups (`/rooms`, `/rooms/find` and the like) and `/health`. Every other
path, the engine API included, answers 404.

| Variable | What it does |
|---|---|
| `PS5UPLOAD_HUB_LISTEN` | Turns it on: where it listens, such as `127.0.0.1:19115`, a port, or `on` for `0.0.0.0:19115` |
| `PS5UPLOAD_HUB_PUBLIC_URL` | Its public address, such as `https://play.example.com` (no path). Invites then use `wss://play.example.com/ws` and `https://play.example.com/join/` |
| `PS5UPLOAD_HUB_STUN` | Optional: also answer STUN on this UDP port (`3478`, or `on`), first in the STUN servers. A reverse proxy does not carry UDP: forward the port to the server itself |
| `PS5UPLOAD_HUB_URL`, `PS5UPLOAD_PAGE_BASE` | Use another hub or other pages than the public address gives |
| `PS5UPLOAD_TRUSTED_PROXY` | A proxy that is not on the same machine (loopback is believed already), so the hub's limits count each friend, not the proxy |

The hub's limits are its `HUB_*` settings, as for the standalone hub. The engine reaches its own
hub on the machine itself; links carry the public address. A setting saved in Settings › Play
Together wins over these variables, and Settings shows which one is in force.

### Example: engine and Caddy

Caddy gets the certificate and forwards WebSockets by itself. Both use host networking, so Caddy
reaches the hub on `127.0.0.1` and the hub listens there only.

`compose.yaml` (start from [engine/compose.yaml](engine/compose.yaml) and add the two hub lines):

```yaml
services:
  ps5upload:
    image: ghcr.io/phantomptr/ps5upload-engine-webui:latest
    network_mode: host
    restart: unless-stopped
    environment:
      PS5_ADDR: "192.168.1.50"
      PS5UPLOAD_ALLOW_IP: "192.168.1.0/24"    # the engine API: your LAN only
      PS5UPLOAD_HUB_LISTEN: "127.0.0.1:19115" # the built-in hub, for Caddy only
      PS5UPLOAD_HUB_PUBLIC_URL: "https://play.example.com"
    volumes:
      - ps5upload-data:/data

  caddy:
    image: caddy:2
    network_mode: host
    restart: unless-stopped
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data

volumes:
  ps5upload-data:
  caddy-data:
```

`Caddyfile`, next to it. It names the hub's port only, never the engine's `19113`:

```
play.example.com {
    reverse_proxy 127.0.0.1:19115
}
```

Point `play.example.com` at your public address and forward TCP 80 and 443 on your router to this
server. Do not forward 19113. Friends still connect to the engine directly for the game itself, as
with the default hub (the router port in Settings › Play Room).

With nginx instead, forward the WebSocket headers:

```nginx
location / {
    proxy_pass http://127.0.0.1:19115;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 3600s;
}
```

### Room codes on your own page

Friends can type a room's code on your own join page, as on the website: give them
`https://play.example.com/join/` once and share only the code each time. The page asks the hub
that serves it which room the code is (`/join/hub.json` says the hub is this same address), so
nothing goes through the public hub. A code from your hub works only on your page, and the
website's codes only there.

With the standalone hub and the pages on another web host, put a `hub.json` beside the join page
(`join/hub.json`) naming your hub, and list the pages' origin in `HUB_ALLOWED_ORIGINS`:

```json
{ "hub": "hub.example.com" }
```

Without that file the page shows no code box; full invite links work either way.

**Play › Another device** works the same way: the app shows your own short address
(`play.example.com/me`), the code is looked up on your hub, and `/car` is the page to bookmark in a
car's browser. `/play` is the page that leads to all of them. The hub must be from the same release or newer (13.1.35).

### The Rooms page on your own address

`https://play.example.com/rooms/` lists the public rooms on your hub, as the website's Rooms page
does for the public hub, and opens them on your own join page. Your bare join page links to it.
It asks the hub named by `rooms/hub.json` beside it: the built-in hub serves that file itself. With
the standalone hub, copy `site/rooms/` and `site/app-icon/` next to `site/join/`, and put the same
`hub.json` in `rooms/`. Rooms on your hub are not on the website's list, and the website's are not
on yours.

### Play on my PS5 / PS4 from your own page

A friend who picks **Play on my PS5 / PS4** on your join page types the code PS5Upload Play shows
on their console. When the room is on the hub your page's `hub.json` names, the page finds the
console and sends the room there itself; nothing goes through the website or the public hub. The
page must be HTTPS (it seals the hand-off to the console).

PS5Upload Play looks for the console and the room on the hub it uses, so the friend's console has
to use your hub too (see [Your hub in PS5Upload Play](#your-hub-in-ps5upload-play) below).
Without it, the page can't find the console's code. Scanning the QR code on the TV opens the
website's page, which only works with the public hub; type the code instead. Pages without a
`hub.json` (and invites for a room on another hub) hand over to the website as before.

### Your hub in PS5Upload Play

PS5Upload Play keeps a list of hubs in **Settings › Rooms hub**. The PS5Upload hub is always in
it and can't be removed. To add yours on a console: **Add a hub**, type a name, then its address
(`https://play.example.com`; the app talks to `wss://play.example.com/ws`). Press ✕ on a hub to
use it. Rooms, room codes, the phone code on the home screen and the app's own internet way all
use the hub in use, one at a time; switching takes effect at once, without a restart. △ removes
a hub you added (the PS5Upload hub is used again if it was the one in use).

- The list is kept in `/data/ps5upload-play/hubs.json` on the console.
- `/data/ps5upload-play/hub.txt` (one line, `wss://…/ws`) still works: when the app opens, a new
  address in it is added to the list once and used. Choosing another hub in Settings afterwards
  sticks; change hub.txt to a new address to make it take over again.
- An invite whose link names a hub that isn't in the list (for example a room on a friend's hub)
  never uses it silently: the app asks **Use it this time**, **Save it and use it** or
  **Cancel**. A hub already in the list is used for that invite without asking. Room codes only
  go to the hub in use.
- The hub the PS5Upload engine is set to (Settings › Play Room › Advanced) is not added to the
  console's list by itself; add it on the console if you want to use it there.

### Check it

- `curl https://play.example.com/health` prints `ok`.
- `curl -i https://play.example.com/api/join` answers `404`: the engine API is not there.
- `curl https://play.example.com/join/hub.json` prints `{"hub":null}`: the join page offers room codes.
- `https://play.example.com/rooms/` shows your hub's public rooms.
- In the app, Settings › Play Room › Advanced shows the hub and the guest page address as set
  on the engine's server. A new invite starts with `https://play.example.com/join/`.

## Your own Tailscale server (control and relay)

The app's Tailscale works with a self-hosted control server such as Headscale, and with the relay
(DERP) servers that server hands out. Use this when you would rather go through your own server
than Tailscale's relays, for example when your ISP keeps falling back to a relay.

**Sign in to your server:** before you sign in, open **Advanced › Control server** and enter its
address (`https://hs.example.com`). Do it in **Settings › Tailscale** on each phone or computer,
and in the PS5's Tailscale panel (Connection) for the console. Approve the new devices in your
server if it asks. Changing the address later signs that device out.

**Your own relay:** the app uses whichever relays your control server lists. With Headscale, turn
on its built-in DERP server and leave out Tailscale's list:

```yaml
# headscale config.yaml
derp:
  server:
    enabled: true
    region_id: 999
    region_code: "home"
    region_name: "My relay"
    stun_listen_addr: "0.0.0.0:3478"
    ipv4: 203.0.113.10        # the server's public IPv4: the PS5 needs it (see below)
  urls: []                    # no Tailscale relays
  paths: []
```

Things that must be right, or the PS5 can't connect:

- **Certificates:** the app trusts Let's Encrypt certificates only (as Tailscale's own clients
  do), over TLS 1.2 or later. The relay always needs one (Headscale can get it itself, or put it
  behind Caddy). The control server may also use a plain `http://` address, since Tailscale's
  protocol encrypts that session itself, but then its built-in relay has no certificate either.
- **An IPv4 address for each relay:** the PS5 can't look up names, so every relay in your map
  needs its `ipv4`. The control server's own name is looked up by the app and handed to the PS5.
- **Ports:** TCP 443 (or your control port) and UDP 3478 (STUN) open on the server. Direct
  connections still go device to device; the relay is used only when they can't.

Not supported: a plain WireGuard tunnel or config file. The app only speaks Tailscale's protocol.
