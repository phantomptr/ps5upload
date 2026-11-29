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
} // namespace play::role
