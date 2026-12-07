// PS5Upload Play - Quick Play (13.1.12): players choose who they are on the PS5's own picker
// (Quick Play, or a free user), one at a time per console; the host can take a controller back
// and give it again. What PS5Upload says about each player (`pick`) in words, for the host's
// rows and the player's own screen, and which actions fit. Pure logic.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../ui/strings.hpp"

#include <cstdio>
#include <cstring>

namespace play::pick
{
enum class Pick : unsigned char
{
    none, // an older PS5Upload says nothing
    picking,
    queued,
    playing,
    user,
    waiting_user,
    host_pick,
    taken_user,
    timed_out,
    stopped,
    taken_back,
    stream_seat,
};

inline Pick parse(const char *w) noexcept
{
    struct
    {
        const char *w;
        Pick p;
    } const k[] = {{"picking", Pick::picking},     {"queued", Pick::queued},
                   {"playing", Pick::playing},     {"user", Pick::user},
                   {"waiting_user", Pick::waiting_user}, {"host_pick", Pick::host_pick},
                   {"taken_user", Pick::taken_user}, {"timed_out", Pick::timed_out},
                   {"stopped", Pick::stopped},     {"taken_back", Pick::taken_back},
                   {"stream_seat", Pick::stream_seat}};
    if (w)
        for (const auto &e : k)
            if (!std::strcmp(w, e.w))
                return e.p;
    return Pick::none;
}

// "Take back controller": the player has (or is getting) one.
inline bool can_take(Pick p) noexcept
{
    switch (p)
    {
    case Pick::picking:
    case Pick::queued:
    case Pick::playing:
    case Pick::user:
    case Pick::waiting_user:
    case Pick::host_pick:
    case Pick::taken_user:
    case Pick::timed_out: return true;
    default: return false;
    }
}

// "Give controller back": the host took it, or it went off after the host's profile 3 times.
inline bool can_give(Pick p) noexcept
{
    return p == Pick::stopped || p == Pick::taken_back;
}

// "Try again": their turn on the picker ran out.
inline bool can_retry(Pick p) noexcept
{
    return p == Pick::timed_out;
}

// The PS5's picker is theirs now: press PS (the chord), then Quick Play.
inline bool picker_up(Pick p) noexcept
{
    return p == Pick::picking || p == Pick::host_pick || p == Pick::taken_user;
}

// Something the host should look at (a dot on the row).
inline bool needs_host(Pick p) noexcept
{
    return p == Pick::timed_out || p == Pick::stopped;
}

// What one player's row says to the host: `name` the player, `user` the user they play as ("" a
// Quick Play guest or not known), `quick` they picked Quick Play, `leftover` the user was left
// free by an earlier player, `queue_pos` 1 = next. `old_wait`: an older PS5Upload has them
// waiting for the host to give a user. Empty when there is nothing to say.
inline void host_line(Pick p, const char *name, const char *user, bool quick, bool leftover, int queue_pos,
                      bool old_wait, char *out, std::size_t cap) noexcept
{
    using ui::S;
    using ui::tr;
    out[0] = 0;
    switch (p)
    {
    case Pick::picking: std::snprintf(out, cap, tr(S::pk_picking), name); break;
    case Pick::queued:
        if (queue_pos > 1)
            std::snprintf(out, cap, tr(S::pk_queued_n), name, queue_pos);
        else
            std::snprintf(out, cap, tr(S::pk_queued), name);
        break;
    case Pick::playing:
    case Pick::user:
        if (quick || !user || !user[0])
        {
            if (quick || p == Pick::playing)
                std::snprintf(out, cap, tr(S::pk_quick), name);
        }
        else if (leftover)
            std::snprintf(out, cap, tr(S::pk_leftover), name, user);
        else
            std::snprintf(out, cap, tr(S::as_plays_as), name, user);
        break;
    case Pick::waiting_user: std::snprintf(out, cap, tr(S::as_seating), name); break;
    case Pick::host_pick: std::snprintf(out, cap, tr(S::pk_host_pick), name); break;
    case Pick::taken_user: std::snprintf(out, cap, tr(S::pk_taken_user), name); break;
    case Pick::timed_out: std::snprintf(out, cap, tr(S::pk_timed_out), name); break;
    case Pick::stopped: std::snprintf(out, cap, tr(S::pk_stopped), name); break;
    case Pick::taken_back: std::snprintf(out, cap, tr(S::pk_taken_back), name); break;
    case Pick::stream_seat: break;
    case Pick::none:
        if (old_wait)
            std::snprintf(out, cap, tr(S::pk_wait_old), name);
        else if (user && user[0])
            std::snprintf(out, cap, tr(S::as_plays_as), name, user);
        break;
    }
}

// What the player's own screen says at the top (null: nothing from the pick). `free_guest`: a
// free guest user to choose ("" none).
inline const char *guest_line(Pick p, int queue_pos, const char *free_guest, char *out, std::size_t cap) noexcept
{
    using ui::S;
    using ui::tr;
    switch (p)
    {
    case Pick::picking:
        if (free_guest && free_guest[0])
        {
            std::snprintf(out, cap, tr(S::gp_free_guest), free_guest);
            return out;
        }
        return tr(S::gp_picking);
    case Pick::queued:
        if (queue_pos > 1)
        {
            std::snprintf(out, cap, tr(S::gp_queued_n), queue_pos);
            return out;
        }
        return tr(S::gp_queued);
    case Pick::waiting_user: return tr(S::gp_waiting_user);
    case Pick::host_pick: return tr(S::gp_host_pick);
    case Pick::taken_user: return tr(S::gp_taken_user);
    case Pick::timed_out: return tr(S::gp_timed_out);
    case Pick::stopped: return tr(S::gp_stopped);
    case Pick::taken_back: return tr(S::gp_taken_back);
    default: return nullptr;
    }
}

// The big "To press PS on your friend's PS5" card: while the picker is theirs, until it was done
// once on this PS5 (the chord pressed, or "Got it"); after that a small reminder line instead.
struct Card
{
    bool big = false, line = false;
};
inline Card ps_card(Pick p, bool seated, bool done_before, bool dismissed_now) noexcept
{
    Card c;
    if (!seated || !picker_up(p))
        return c;
    c.big = !done_before && !dismissed_now;
    c.line = !c.big;
    return c;
}

// ---- the PS5's "Who's using this controller?" (13.1.13) ---------------------------------------
// Its row is [Add User] [the host's profile] [User1]…, with the cursor on the host's profile, and
// picking that ends the game for everyone. While the engine says this player's picker may be up
// (`picker`), the app keeps the middle of the screen clear (no Controls sheet, no big card) and
// says at the top what to pick; when a ✕ there was held back (`pick_guard.blocked`), that.
enum class Warn : unsigned char
{
    none,
    never_host, // the picker may be up: never the host's profile
    blocked,    // a ✕ on the host's profile was held back
};

inline Warn picker_warn(bool seated, bool picker, bool blocked) noexcept
{
    if (!seated || !picker)
        return Warn::none;
    return blocked ? Warn::blocked : Warn::never_host;
}

// The top banner's words for `w` (null for none). `host`: the host's PS5 user ("" or null: "the
// host"), from `pick_guard.host`, else `host_user`.
inline const char *warn_line(Warn w, const char *host, char *out, std::size_t cap) noexcept
{
    using ui::S;
    using ui::tr;
    const bool named = host && host[0];
    switch (w)
    {
    case Warn::never_host:
        if (!named)
            return tr(S::pg_never_plain);
        std::snprintf(out, cap, tr(S::pg_never), host);
        return out;
    case Warn::blocked:
        if (!named)
            return tr(S::pg_blocked_plain);
        std::snprintf(out, cap, tr(S::pg_blocked), host);
        return out;
    case Warn::none: break;
    }
    return nullptr;
}

// Nothing of the app's may cover the middle of the picture: the picker may be up there.
inline bool middle_free(bool seated, bool picker) noexcept
{
    return !(seated && picker);
}

// The Controls sheet due at a join comes up once the engine has said where the picker is (its
// first status; an older PS5Upload that never says: after kSheetWaitUs), and never while the
// picker may be up: it waits until that is done.
constexpr unsigned long long kSheetWaitUs = 3000000;
inline bool sheet_may_open(bool seated, bool picker, unsigned statuses, unsigned long long since_join_us) noexcept
{
    return middle_free(seated, picker) && (statuses > 0 || since_join_us >= kSheetWaitUs);
}

// The big "To press PS" card gives way to its one-line reminder at the bottom while the picker may
// be up (the card sits in the middle of the picture).
inline Card ps_card_clear(Card c, bool middle_is_free) noexcept
{
    if (c.big && !middle_is_free)
        c.big = false, c.line = true;
    return c;
}
} // namespace play::pick
