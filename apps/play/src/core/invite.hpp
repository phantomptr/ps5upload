// PS5Upload Play - easy join (docs/EASY_JOIN.md): Play Together invite links handed to the app
// (the phone's "Play on my PS5", a host's "Send invite"), the hand-off message on the hub, and the
// waiting room's ids. Pure code: no sockets, tested on a computer.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstddef>
#include <cstdint>

namespace play::invite
{
// One way to reach the host's engine directly: the home network's address, or a Tailscale one
// (100.64.0.0/10, reached through the helper's forward).
struct Route
{
    char addr[16] = {}; // dotted IPv4
    std::uint16_t port = 0;
    bool tailnet = false;
    char path[80] = {}; // the guest socket's path ("/api/join/ws", or under the engine's prefix)
    // Where the app dials it (the helper's forward on 127.0.0.1 for a Tailscale one); empty: addr.
    char dial_addr[16] = {};
    std::uint16_t dial_port = 0;
};

struct Invite
{
    char key[132] = {};   // the invite key (k= / i=): it only lets a guest ask
    char name[48] = {};   // the host's name, when said
    Route routes[6];
    int n_routes = 0;
    bool internet = false; // the link is an internet invite (room, fp, hub)
    // An internet invite's room on the hub (22 base64url characters) and the host engine's
    // certificate fingerprint (hex with colons): what the bridge needs (docs/ROUTES.md §6). Empty
    // when the link has none that can be used.
    char room[24] = {};
    char fp[100] = {};
    char nonce[40] = {};   // the hand-off's `t` (the phone that scanned this TV's code)
    // The first direct route the link named, as it named it (kept when none of them answers):
    // which remembered host this invite is from.
    char home_addr[16] = {};
    std::uint16_t home_port = 0;
    // A Play Room handed over from the phone (the website's join page, a room card's "Play on my
    // PS5"): `https://…/join/#lobby=<id>&hub=<host>&n=<host name>&tag=<tag>&pw=1&via=rooms|friends`.
    // No key: it is joined like a card from Rooms (a knock on the room's lobby through this home's
    // PS5Upload). `lobby` empty for every other link.
    char lobby[24] = {};
    char tag[8] = {};
    char via[12] = {}; // "rooms" or "friends"
    bool pw = false;
    // The room takes viewers (the link's `watch=1` or `watch=2`, from a card that said so).
    bool watch_ok = false;
    // The phone asked this PS5 to watch, not to play (the hand-off's `"role": "viewer"`, 13.0.10; no
    // role = a player, as before).
    bool viewer = false;
    // A room code handed over from the phone (13.1.13): the phone page's "type a room code" sends
    // {"code": {"code", "password"?, "t"}} to this console's waiting room. The code as the app's
    // own code keyboard holds it (6 characters, no dash), and the room's password when the phone
    // had one ("" none: the keyboard asks if the room wants one). `code` empty for every invite.
    // A Play Room handed over with its password typed on the phone (`invite.password`, 13.1.13) sets
    // `password` too: the app knocks with it once instead of asking on the TV's keyboard.
    char code[8] = {};
    char password[68] = {};
    // The console code the phone typed (the hand-off's top-level "cc", 13.1.13; the waiting room
    // takes it only from a sealed hand-off): 6 characters, no dash; "-" when it said something that
    // is not a code (never the console's). Empty when it said none.
    char cc[8] = {};
    // The hub the link names (`hub=<host>[:port]`, #1166): where its room or lobby is. Empty when
    // it names none (then: the hub this app uses). The app uses it only when it is in its list of
    // hubs, or after asking the person (App::join_invite); never by itself.
    char hub[64] = {};
};

// A Play Together link: `http://<engine>:<port>[/prefix]/join[/]#i=<key>[&n=<name>]`, or the one
// link for everywhere `https://…/join/#room=…&k=<key>&fp=…&hub=…[&lan=<page>][&ts=<page>][&n=…]`,
// or a Play Room's `https://…/join/#lobby=<id>[&n=…][&tag=…][&pw=1][&via=rooms|friends]`.
// Adds its direct routes (only private or Tailscale IPv4 addresses on http) to `inv` and sets the
// key (a link with another key than one already read is refused). False: not a Play Together link.
bool add_link(const char *link, Invite &inv) noexcept;

// The hand-off's data (a hub signal from a guest of the app's room):
// {"invite": {"link", "links"?: [...], "name"?, "t"?, "role"?: "viewer", "password"?}}, or a room
// code {"code": {"code": "K7M-2QX", "password"?: "…", "t"?}} (inv.code set, nothing else but the
// nonce and the password); either may carry a top-level "cc" (the console code: inv.cc). False
// when it is neither, has no key, the code is not one, or a password is longer than 64 characters.
bool parse_handoff(const char *text, std::size_t len, Invite &inv) noexcept;

// Private (10/8, 172.16/12, 192.168/16) or Tailscale (100.64/10) IPv4: where the app goes directly.
bool private_v4(const char *addr, bool *tailnet) noexcept;

// ---- the waiting room ------------------------------------------------------------------------
// The hub's bound room id for a secret (hub.rs room_for_secret): base64url of
// SHA-256("ps5upload-hub room\0" + secret), 21 characters, then 'h'. out: 23 bytes.
void room_for_secret(const char *secret, char out[23]) noexcept;
// A room code's fingerprint for the hub (docs/ROOM_CODES.md): base64url without padding of the
// first 16 bytes of SHA-256("ps5upload-room-code/1:" + CODE), 22 characters. The code is read as
// people type it (lower case, spaces and dashes: proto::normalize_code); false when it is not a
// code. The code itself never goes to the hub, only this.
bool code_key(const char *code, char out[23]) noexcept;
// The console code's fingerprint for the hub (docs/EASY_JOIN.md, 13.1.13): as code_key, with the
// domain "ps5upload-console-code/1:". False when it is not a code.
bool console_code_key(const char *code, char out[23]) noexcept;
// The console code on the home screen (13.1.13): 6 characters of the room-code alphabet, made from
// random bytes without modulo bias (a byte of 248 or more is passed over). Made new each time the
// waiting room opens, every kRotateUs while it stays open, and after each hand-off it let through.
struct ConsoleCode
{
    static constexpr std::uint64_t kRotateUs = 30ull * 60 * 1000000;
    char code[8] = {}; // raw (no dash); empty: none yet
    std::uint64_t made_us = 0;
    // From these random bytes; false (and no code) when they ran out first.
    bool make(const std::uint8_t *rnd, std::size_t n, std::uint64_t now_us) noexcept;
    bool due(std::uint64_t now_us) const noexcept
    {
        return !code[0] || now_us - made_us >= kRotateUs;
    }
    // A hand-off's "cc" against this code, in constant time (false when either is empty).
    bool matches(const char *cc) const noexcept;
    void clear() noexcept;
};
// base64url without padding of n bytes into out (terminated); returns its length.
std::size_t b64url(const std::uint8_t *in, std::size_t n, char *out, std::size_t cap) noexcept;
// The QR code's link: `<page>#ps5=<room>&t=<nonce>&hub=<hub host>[&k=<console key>]` (k: the
// console's public key for a sealed hand-off; null or "" leaves it out).
std::size_t qr_link(char *out, std::size_t cap, const char *page, const char *room, const char *nonce,
                    const char *hub_host, const char *pk = nullptr) noexcept;
// "wss://hub.example/ws" -> "hub.example" (with a port when it has one); false when unreadable.
bool hub_host(const char *url, char *out, std::size_t cap) noexcept;
} // namespace play::invite
