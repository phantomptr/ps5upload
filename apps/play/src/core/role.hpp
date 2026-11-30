// PS5Upload Play - a guest's role in a Play Room (13.0.8): a player has a seat and a controller in
// the game; a viewer watches and hears it and has neither. The host's engine says the role
// ("joined", the status every second, `{"role": …}` when the host moves someone, `{"viewer": …}`
// when a viewer's picture is paused or back) and this keeps it: what the person is told when it
// changes, and what this app may send while it lasts. An engine from before viewers says no role
// at all: everyone is a player, as before. Pure logic: no sockets, no clock.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstdint>
#include <cstdio>
#include <cstring>

namespace play::role
{
enum class Role : std::uint8_t
{
    player,
    viewer,
};

// What changed last, for the words on the TV.
enum class Note : std::uint8_t
{
    none,
    seated,         // the host gave a seat: "You have a seat now: Player N"
    watching,       // the host moved them from a seat to watching
    paused_players, // the picture is paused to keep the game smooth for the players
    paused_host,    // the host paused the picture
    resumed,        // the picture is back
};

struct State
{
    bool known = false; // the engine names roles (13.0.8 on)
    Role role = Role::player;
    int player = 0;      // the seat (0 for a viewer)
    bool paused = false; // a viewer's picture and sound are paused
    char why[8] = {};    // "players" or "host" while paused
    bool talk = false;   // the host lets this viewer talk
    Note note = Note::none;
    std::uint32_t rev = 0; // bumps with every new note

    bool viewer() const noexcept
    {
        return role == Role::viewer;
    }
};

// What the engine said: the role word ("player", "viewer", or "" when the message has none), the
// seat, and the viewer's block when one came with it.
struct Said
{
    const char *role = "";
    int player = 0;
    bool has_viewer = false;
    bool paused = false;
    const char *why = "";
    bool talk = false;
};

// Takes what the engine said into `s`. The first word of a join sets the role without a note
// (nothing changed for the person); every later difference is noted once. A message that names no
// role and carries no viewer's block changes nothing (an engine from before viewers).
inline void apply(State &s, const Said &m) noexcept
{
    const bool names = m.role && (!std::strcmp(m.role, "viewer") || !std::strcmp(m.role, "player"));
    if (!names && !m.has_viewer)
        return;
    const bool first = !s.known;
    Role to = s.role;
    if (names)
        to = !std::strcmp(m.role, "viewer") ? Role::viewer : Role::player;
    else if (first)
        return; // a viewer's block before any role was said: not for a player
    const auto say = [&](Note n) {
        if (first)
            return;
        s.note = n;
        ++s.rev;
    };
    if (names)
        s.known = true;
    if (to == Role::player)
    {
        const bool moved = s.role == Role::viewer;
        s.role = Role::player;
        if (m.player > 0)
            s.player = m.player;
        s.paused = s.talk = false;
        s.why[0] = 0;
        if (moved)
            say(Note::seated);
        return;
    }
    const bool moved = s.role == Role::player && !first;
    s.role = Role::viewer;
    s.player = 0;
    if (moved)
    {
        // nothing of a seat stays: until the engine says otherwise the picture is on, no talking
        s.paused = s.talk = false;
        s.why[0] = 0;
    }
    bool was_paused = s.paused;
    char was_why[sizeof s.why];
    std::snprintf(was_why, sizeof was_why, "%s", s.why);
    if (m.has_viewer)
    {
        s.paused = m.paused;
        std::snprintf(s.why, sizeof s.why, "%s", m.paused && m.why ? m.why : "");
        s.talk = m.talk;
    }
    if (moved)
        say(Note::watching);
    else if (s.paused && (!was_paused || std::strcmp(was_why, s.why) != 0))
        say(!std::strcmp(s.why, "host") ? Note::paused_host : Note::paused_players);
    else if (!s.paused && was_paused)
        say(Note::resumed);
}

// What this app sends up the guest socket.
enum class Up : std::uint8_t
{
    pad,      // the controller's state (binary)
    keyframe, // {"keyframe": true}
    ready,    // {"ready": true}
    release,  // {"release": 1}
    mic,      // {"mic": …}
    voice,    // room voice (binary)
    chat,
    notice,
    flag,
    ping,
    stats,
    leave,
    password,
};

// May it go? A viewer never sends what plays the game or asks the console for anything: the
// controller, a keyframe ask, a ready answer, a release; and their voice only when the host lets
// them talk. (The engine drops these too; not sending them is this app's own promise.)
inline bool may_send(const State &s, Up what) noexcept
{
    if (s.role != Role::viewer)
        return true;
    switch (what)
    {
    case Up::pad:
    case Up::keyframe:
    case Up::ready:
    case Up::release: return false;
    case Up::mic:
    case Up::voice: return s.talk;
    default: return true;
    }
}

// Asking the host for a seat while watching (13.0.10; engine join.rs `Party::seat_ask`): the
// app sends `{"seat_ask": true}` and the engine answers on the same socket `{"seat_ask": {"ok":
// true, "shown_s": n}}` (the host sees the ask that long) or `{"ok": false, "why": "full" |
// "slow_down" | "not_now" | "old_client" | "player", "retry_s"?: n}`. The status's viewer block
// says `asked_seat` while the ask still shows. This keeps the last answer and says what the Room
// menu's "Ask for a seat" row shows. Times are the caller's microseconds.
struct SeatAsk
{
    enum class Said : std::uint8_t
    {
        none,
        ok,   // the host sees it
        full, // no player's seat is free
        wait, // slow_down or not_now: ask again in retry_s
        no,   // old_client / player / a word not known: nothing to ask now
    } said = Said::none;
    std::uint64_t at_us = 0; // when the answer came
    int shown_s = 0, retry_s = 0;
    char why[12] = {};
    std::uint32_t rev = 0; // bumps with every answer (the screen says it once)
};

// The engine's answer. retry_s <= 0: not said.
inline void seat_answer(SeatAsk &a, bool ok, int shown_s, const char *why, int retry_s, std::uint64_t now_us) noexcept
{
    a.at_us = now_us ? now_us : 1;
    a.shown_s = ok && shown_s > 0 ? shown_s : 0;
    a.retry_s = retry_s > 0 ? retry_s : 0;
    std::snprintf(a.why, sizeof a.why, "%s", ok || !why ? "" : why);
    if (ok)
        a.said = SeatAsk::Said::ok;
    else if (!std::strcmp(a.why, "full"))
        a.said = SeatAsk::Said::full;
    else if ((!std::strcmp(a.why, "slow_down") || !std::strcmp(a.why, "not_now")) && a.retry_s > 0)
        a.said = SeatAsk::Said::wait;
    else if (!std::strcmp(a.why, "not_now") || !std::strcmp(a.why, "slow_down"))
        a.said = SeatAsk::Said::none; // no wait left: may ask again at once
    else
        a.said = SeatAsk::Said::no;
    ++a.rev;
}

// The status said whether the ask still shows to the host. An ask the host no longer sees (its
// time ran out, or the host answered) ends the "asked" state; one said in the first two seconds
// after the answer may be a status the engine built before the ask, and is not taken.
inline void seat_status(SeatAsk &a, bool asked_seat, std::uint64_t now_us) noexcept
{
    if (a.said == SeatAsk::Said::ok && !asked_seat && now_us >= a.at_us + 2000000)
        a.said = SeatAsk::Said::none;
}

// A new role (a seat given, or watching again): the last ask is over.
inline void seat_reset(SeatAsk &a) noexcept
{
    const std::uint32_t rev = a.rev;
    a = SeatAsk{};
    a.rev = rev;
}

// The row in the Room menu: hidden (not watching, or the engine can't take the ask), the ask,
// "Asked" (the host sees it), "No seat free", or "Ask again in N s" (left_s).
enum class SeatRow : std::uint8_t
{
    hidden,
    ask,
    asked,
    no_seat,
    wait,
};
struct SeatRowState
{
    SeatRow row = SeatRow::hidden;
    int left_s = 0;
    bool can_press() const noexcept
    {
        return row == SeatRow::ask;
    }
};
// `engine_viewers`: the host's engine knows viewers (it named a role). `seats_free`: what the room
// push says of the players' seats (1 one is free, 0 all taken, -1 not known). A "full" answer
// holds for 10 s unless the room push shows a free seat.
inline SeatRowState seat_row(const SeatAsk &a, const State &s, bool engine_viewers, int seats_free,
                             std::uint64_t now_us) noexcept
{
    SeatRowState r;
    if (!s.known || !s.viewer() || !engine_viewers)
        return r;
    const std::uint64_t since = now_us > a.at_us ? now_us - a.at_us : 0;
    switch (a.said)
    {
    case SeatAsk::Said::ok:
        if (since < static_cast<std::uint64_t>(a.shown_s) * 1000000u)
        {
            r.row = SeatRow::asked;
            return r;
        }
        break;
    case SeatAsk::Said::wait:
    {
        const std::uint64_t wait_us = static_cast<std::uint64_t>(a.retry_s) * 1000000u;
        if (since < wait_us)
        {
            r.row = SeatRow::wait;
            r.left_s = static_cast<int>((wait_us - since + 999999u) / 1000000u);
            return r;
        }
        break;
    }
    case SeatAsk::Said::full:
        if (since < 10000000u && seats_free != 1)
        {
            r.row = SeatRow::no_seat;
            return r;
        }
        break;
    case SeatAsk::Said::no: return r;
    case SeatAsk::Said::none: break;
    }
    r.row = seats_free == 0 ? SeatRow::no_seat : SeatRow::ask;
    return r;
}
} // namespace play::role
