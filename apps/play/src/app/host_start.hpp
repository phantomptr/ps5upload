// PS5Upload Play - "Host a room" from the couch (room_host.cpp's wizard): who can join, how many
// friends play, how many may watch, a password, then one Start that has PS5Upload start Remote
// Play for this PS5 and open the room (the `host` intent, play_app.rs). Also the second-user
// check: a controller used at the PS5 ends a Remote Play stream signed in as the same user, so
// Remote Play should sign in as someone who is not playing on the couch. Pure logic.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/json.hpp"
#include "companion.hpp"

#include <cctype>
#include <cstddef>
#include <cstdio>
#include <cstring>

namespace play::host_start
{
struct Plan
{
    int vis = 0;     // who can join: 0 with the code only (private), 2 public (1 was friends, now private)
    int players = 1; // friends who play (1-3; the room's size is this + 1)
    int viewers = 0; // people who may watch (0 nobody, up to 16)
    // the password: 0 keep the room's (or none), 1 the one typed (`password`), 2 none
    int pw = 0;
    char password[72] = {};
    char user[48] = {}; // the paired PS5 user Remote Play signs in ("" the one PS5Upload uses)
};

inline const char *vis_word(int vis) noexcept
{
    return vis == 2 ? "public" : "private";
}

inline int vis_of(const char *word) noexcept
{
    return !std::strcmp(word, "public") ? 2 : 0; // "friends" (13.0 to 13.1.9) is Private
}

// The plan as the room is now (the last room's settings are the first guess).
inline Plan from_doc(const CompanionDoc &d) noexcept
{
    Plan p;
    p.vis = d.room.known ? vis_of(d.room.vis) : 0;
    p.players = d.max_players < 1 ? 1 : d.max_players > 3 ? 3 : d.max_players;
    p.viewers = d.viewers_max < 0 ? 0 : d.viewers_max > 16 ? 16 : d.viewers_max;
    return p;
}

// The `host` intent's body (what goes between the message's braces, before `req`):
// "host":{"set":{"visibility":"private","size":2,"viewers":0[,"password":"…"]}[,"user":"…"],
// "start_helper":true}. `start_helper` (13.1.20, #1168): a PS5Upload that knows it starts the
// helper first when the PS5 has none (the `helper` stage); an older one ignores it.
// `had_password`: the room has one now (a plan with none clears it). 0 when it did not fit.
inline std::size_t intent(char *out, std::size_t cap, const Plan &p, bool had_password) noexcept
{
    json::Writer w(out, cap);
    w.raw("\"host\":{\"set\":{").key("visibility").str(vis_word(p.vis));
    w.key("size").num(p.players + 1).key("viewers").num(p.viewers);
    if (p.pw == 1 && p.password[0])
        w.key("password").str(p.password);
    else if (p.pw == 2 && had_password)
        w.key("password").str("");
    w.raw("}");
    if (p.user[0])
        w.key("user").str(p.user);
    w.raw(",\"start_helper\":true}");
    return w.ok() ? w.len() : 0;
}

// Names the same person (any case, spaces around ignored)?
inline bool same_name(const char *a, const char *b) noexcept
{
    while (*a == ' ')
        ++a;
    while (*b == ' ')
        ++b;
    std::size_t la = std::strlen(a), lb = std::strlen(b);
    while (la && a[la - 1] == ' ')
        --la;
    while (lb && b[lb - 1] == ' ')
        --lb;
    if (!la || la != lb)
        return false;
    for (std::size_t i = 0; i < la; ++i)
        if (std::tolower(static_cast<unsigned char>(a[i])) != std::tolower(static_cast<unsigned char>(b[i])))
            return false;
    return true;
}

// The PS5 user Remote Play would sign in: the stream's when one runs, the one picked here, else
// the paired user PS5Upload uses (chosen), else its only one. "" when not known.
inline const char *rp_user(const CompanionDoc &d, const Plan &p) noexcept
{
    if (d.playing && d.stream_user[0])
        return d.stream_user;
    if (p.user[0])
        return p.user;
    for (int i = 0; i < d.n_rp_users; ++i)
        if (d.rp_users[i].chosen)
            return d.rp_users[i].name;
    return d.n_rp_users == 1 ? d.rp_users[0].name : "";
}

// One of `couch` (the users signed in at this PS5) is the user Remote Play would sign in: a
// controller used here would end the stream.
inline bool on_couch(const char *user, const char *const *couch, int n) noexcept
{
    if (!user || !*user)
        return false;
    for (int i = 0; i < n; ++i)
        if (couch[i] && same_name(user, couch[i]))
            return true;
    return false;
}

// The first paired user who is not on the couch (an index into rp_users), or -1.
inline int other_user(const CompanionDoc &d, const char *const *couch, int n) noexcept
{
    for (int i = 0; i < d.n_rp_users; ++i)
        if (!on_couch(d.rp_users[i].name, couch, n))
            return i;
    return -1;
}

// The next paired user to pick (`dir` +1 / -1) after the one Remote Play would sign in now: an
// index into rp_users, or -1 when there is none to pick.
inline int next_user(const CompanionDoc &d, const Plan &p, int dir) noexcept
{
    const int n = d.n_rp_users;
    if (n <= 0)
        return -1;
    const char *now = rp_user(d, p);
    int at = 0;
    for (int i = 0; i < n; ++i)
        if (same_name(now, d.rp_users[i].name))
            at = i;
    return ((at + dir) % n + n) % n;
}

// Picks paired user `i` (the chosen one is left to PS5Upload: nothing is asked of it).
inline void pick_user(const CompanionDoc &d, Plan &p, int i) noexcept
{
    if (i < 0 || i >= d.n_rp_users || d.rp_users[i].chosen)
        p.user[0] = 0;
    else
        std::snprintf(p.user, sizeof p.user, "%s", d.rp_users[i].name);
}
} // namespace play::host_start
