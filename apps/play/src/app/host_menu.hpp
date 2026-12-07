// PS5Upload Play - what the host can do to one person from the TV (room_host.cpp's menu): a
// player's rows and, since viewers (13.0.8), a viewer's. Built from the room as PS5Upload says it
// each time, so a row is only there while the thing can be done; the screen keeps its cursor by
// what a row does (`act`, `to`), never by its number. Pure logic.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "companion.hpp"
#include "pick.hpp"

#include <cstdint>
#include <cstring>

namespace play::host_menu
{
struct Item
{
    enum Act : std::uint8_t
    {
        mute_voice,
        mute_chat,
        give_p1,
        take_back,
        move,     // a player to the free Player `to`
        remove,
        // viewers (13.0.8)
        to_watch, // a player to watching (their seat is free again)
        v_pause,  // pause / resume this viewer's picture
        v_talk,   // let this viewer talk / stop
        v_seat,   // a seat for this viewer: Player `to`
        // Quick Play (13.1.12, pick.hpp)
        pad_take,  // take their controller back (they stay and can watch)
        pad_give,  // give it back
        retry,     // another turn on the PS5's picker after theirs ran out
        give_user, // give them one of the PS5's users instead (assign_list.hpp)
    } act;
    int to = 0;
};

// With nobody in yet: tell the host to make the room findable only while it is not (Private).
// A Friends or Public room already is, so the hint would ask for what is set.
inline bool suggest_findable(const CompanionDoc &d) noexcept
{
    return d.room.known && std::strcmp(d.room.vis, "friends") != 0 && std::strcmp(d.room.vis, "public") != 0;
}

// The room takes viewers at all, as far as this PS5Upload says (an older one says nothing).
inline bool viewers_known(const CompanionDoc &d) noexcept
{
    return d.viewers_max >= 0;
}

// Is Player `seat` taken by a guest?
inline bool seat_taken(const CompanionDoc &d, int seat) noexcept
{
    for (int k = 0; k < d.n_guests && k < 4; ++k)
        if (d.guests[k].player == seat)
            return true;
    return false;
}

// To watching: while the room takes viewers and a place to watch is free. Not for the stream's
// own controller (Player 1 goes back with "Take Player 1 back"), and not for one of several
// controllers of a PS5 (they share its picture: the engine keeps them together). Nor for one
// whose app is too old to watch (`can_watch`: PS5Upload would refuse it).
inline bool may_watch(const CompanionDoc &d, const CompanionDoc::Guest &g) noexcept
{
    if (!(viewers_known(d) && d.viewers_max > 0 && d.n_viewers < d.viewers_max && g.player != 1 && !g.group && g.can_watch))
        return false;
    // other controllers of their PS5 play in their group
    for (int k = 0; k < d.n_guests && k < 4; ++k)
        if (d.guests[k].group == g.id)
            return false;
    return true;
}

// "Give a PS5 user instead": where PS5Upload takes it, never for the stream's own controller.
inline bool may_give_user(const CompanionDoc &d, const CompanionDoc::Guest &g) noexcept
{
    const pick::Pick p = pick::parse(g.pick);
    return d.assign_known && g.player != 1 && !g.stream_seat && p != pick::Pick::stream_seat &&
           p != pick::Pick::taken_back && p != pick::Pick::stopped;
}

// A player's menu: their controller (try again, take back / give back), a PS5 user instead, mute
// voice, mute chat, seats (give / take back Player 1, move), move to watching, remove.
inline int player_items(const CompanionDoc &d, const CompanionDoc::Guest &g, Item *out, int cap) noexcept
{
    int n = 0;
    auto add = [&](Item::Act a, int to = 0) {
        if (n < cap)
            out[n++] = Item{a, to};
    };
    const pick::Pick p = pick::parse(g.pick);
    if (g.player != 1)
    {
        if (pick::can_retry(p))
            add(Item::retry);
        if (pick::can_take(p))
            add(Item::pad_take);
        else if (pick::can_give(p))
            add(Item::pad_give);
    }
    if (may_give_user(d, g))
        add(Item::give_user);
    add(Item::mute_voice);
    add(Item::mute_chat);
    if (g.player == 1)
        add(Item::take_back);
    else
    {
        // Player 1 is the stream's controller (the host's user): never for people from Rooms,
        // and only where "A friend on the stream's controller" is on (the engine says why not).
        if (!g.from_rooms && d.stream_seat && !seat_taken(d, 1))
            add(Item::give_p1);
        // the free guest seats (Players 2 to the room's size)
        for (int to = 2; to <= d.max_players + 1 && to <= 4; ++to)
            if (!seat_taken(d, to))
                add(Item::move, to);
    }
    if (may_watch(d, g))
        add(Item::to_watch);
    add(Item::remove);
    return n;
}

// A viewer's ask for a seat the host can answer now (their app can take one).
inline bool asks_seat(const CompanionDoc::Viewer &v) noexcept
{
    return v.asks_seat && v.can_play && std::strcmp(v.state, "left") != 0;
}

// A viewer's menu: pause or resume their picture, let them talk, mute their chat, a seat (each
// free Player 2-4, when their app can take one), remove.
inline int viewer_items(const CompanionDoc &d, const CompanionDoc::Viewer &v, Item *out, int cap) noexcept
{
    int n = 0;
    auto add = [&](Item::Act a, int to = 0) {
        if (n < cap)
            out[n++] = Item{a, to};
    };
    add(Item::v_pause);
    add(Item::v_talk);
    add(Item::mute_chat);
    if (v.can_play)
        for (int to = 2; to <= d.max_players + 1 && to <= 4; ++to)
            if (!seat_taken(d, to))
                add(Item::v_seat, to);
    add(Item::remove);
    return n;
}
} // namespace play::host_menu
