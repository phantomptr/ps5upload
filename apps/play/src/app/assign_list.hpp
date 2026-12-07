// PS5Upload Play - which PS5 user a player plays as, given by the host on the TV (room_host.cpp's
// "Give a PS5 user instead"). Since Quick Play (13.1.12) players choose on the PS5's own picker
// and this is optional; a PS5Upload from 13.1.11 still has every player wait, with no
// controller, until the host gives one (`need`). The same rules as PS5Upload's player card
// (client/src/screens/Play/PlayRoom/roomSetup.ts assignOptions / assignNeed / preselect), from the
// status PS5Upload sends (`together.ps5_users`, each player's `user`). Pure logic.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "companion.hpp"

#include <cstdint>
#include <cstdio>
#include <cstring>

namespace play::assign
{
// One user of the list: free to give, played by another player (`by` their name), or signed out
// on the PS5 (sign it in there first). The host's own user is never in it.
struct Option
{
    enum Why : std::uint8_t
    {
        free,
        playing,
        signed_out,
    } why = free;
    std::uint32_t id = 0;
    char name[48] = {};
    char by[48] = {};
};

// What a player's row asks of the host about their user.
enum class Need : std::uint8_t
{
    none,         // seated in their user (or on the stream's own controller): nothing to do
    choose,       // choose one of the free users
    no_free,      // no free signed-in user: sign one in on the PS5, or let them watch
    signed_out,   // their user signed out on the PS5: sign it in again, or give another
    seating,      // given, being seated (the helper may still be starting)
    host_unknown, // PS5Upload doesn't know the host's own user: nothing can be given yet
};

// The list for `g`: signed-in users first (free ones, then ones in use with who has them), then
// signed-out ones. Never the host's own, never one without a name.
inline int options(const CompanionDoc &d, const CompanionDoc::Guest &g, Option *out, int cap) noexcept
{
    int n = 0;
    for (int rank = 0; rank < 3; ++rank)
        for (int i = 0; i < d.n_users && i < 16; ++i)
        {
            const auto &u = d.users[i];
            if (!u.id || !u.name[0] || u.id == d.host_user)
                continue;
            const CompanionDoc::Guest *holder = nullptr;
            for (int k = 0; k < d.n_guests && k < 4; ++k)
                if (d.guests[k].id != g.id && d.guests[k].user == u.id)
                    holder = &d.guests[k];
            const Option::Why why = !u.signed_in ? Option::signed_out : holder ? Option::playing : Option::free;
            if (static_cast<int>(why) != rank || n >= cap)
                continue;
            Option &o = out[n++];
            o = Option{};
            o.why = why;
            o.id = u.id;
            std::snprintf(o.name, sizeof o.name, "%s", u.name);
            if (holder)
                std::snprintf(o.by, sizeof o.by, "%s", holder->name);
        }
    return n;
}

inline bool any_free(const Option *o, int n) noexcept
{
    for (int i = 0; i < n; ++i)
        if (o[i].why == Option::free)
            return true;
    return false;
}

inline Need need(const CompanionDoc &d, const CompanionDoc::Guest &g) noexcept
{
    if (!d.assign_known || g.stream_seat || g.player == 1)
        return Need::none;
    if (g.user_gone)
        return Need::signed_out;
    if (!g.wait_profile)
        return Need::none;
    if (g.seating)
        return Need::seating;
    // not read yet: the list asks for them (nothing is said to be missing meanwhile)
    if (d.n_users < 0)
        return Need::choose;
    if (!d.host_user)
        return Need::host_unknown;
    Option o[16];
    return any_free(o, options(d, g, o, 16)) ? Need::choose : Need::no_free;
}

// The optional list ("Give a PS5 user instead", 13.1.12): what the screen says for `g` whether or
// not they wait for one. `none`: nothing can be given (an older PS5Upload, the stream's own
// controller).
inline Need offer(const CompanionDoc &d, const CompanionDoc::Guest &g) noexcept
{
    if (!d.assign_known || g.stream_seat || g.player == 1)
        return Need::none;
    if (g.user_gone)
        return Need::signed_out;
    if (g.seating || !std::strcmp(g.pick, "waiting_user"))
        return Need::seating;
    if (d.n_users < 0)
        return Need::choose;
    if (!d.host_user)
        return Need::host_unknown;
    Option o[16];
    return any_free(o, options(d, g, o, 16)) ? Need::choose : Need::no_free;
}

// The row offered first for `g`: the user they played as last time here, when it is free now;
// else the first free one. Never given without the host's ✕. -1: none free.
inline int preselect(const Option *o, int n, const CompanionDoc::Guest &g) noexcept
{
    for (int i = 0; i < n; ++i)
        if (g.last_user && o[i].id == g.last_user && o[i].why == Option::free)
            return i;
    for (int i = 0; i < n; ++i)
        if (o[i].why == Option::free)
            return i;
    return -1;
}

// The guest `id` in the room now (a player, not a viewer), or null.
inline const CompanionDoc::Guest *player_of(const CompanionDoc &d, long long id) noexcept
{
    for (int i = 0; i < d.n_guests && i < 4; ++i)
        if (d.guests[i].id == id)
            return &d.guests[i];
    return nullptr;
}
} // namespace play::assign
