// PS5Upload Play - staying on the same person while a list changes under the cursor.
// The engine pushes the room's lists all the time: a row number kept from an earlier frame can
// point at somebody else by the time a button is pressed. What was chosen is kept by identity (a
// guest's id, a blocked device's tag, a speaker id) and looked up again when it is acted on.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "companion.hpp"

#include <cstring>

namespace play::stay
{
// The seat (player number) the guest with this id holds now; 0: they are not in the room any
// more (whoever sits in their old seat is somebody else).
inline int seat_of(const CompanionDoc &d, long long guest_id) noexcept
{
    for (int k = 0; k < d.n_guests && k < 4; ++k)
        if (d.guests[k].id == guest_id)
            return d.guests[k].player;
    return 0;
}

// Where this tag is in the blocked list now; -1: not there (or no tag given).
inline int blocked_at(const CompanionDoc::Room &r, const char *tag) noexcept
{
    if (!tag || !*tag)
        return -1;
    for (int i = 0; i < r.n_blocked && i < 8; ++i)
        if (!std::strcmp(r.blocked[i].tag, tag))
            return i;
    return -1;
}

// A cursor over [rows before `base`][one row per id][`tail` rows after], kept on what it was on.
struct Cursor
{
    enum Kind : std::uint8_t
    {
        fixed, // a row before the list (or nothing kept yet)
        item,  // one of the list's rows: `id` from the list `source`
        after, // the `tail`-th row after the list
    } kind = fixed;
    int id = -1;
    int source = 0; // which list the id is from (ids of different lists are not the same people)
    int tail = 0;
};

// What the cursor at `sel` is on.
inline Cursor mark(int sel, int base, const int *ids, int n, int source) noexcept
{
    Cursor c;
    if (sel < base)
        return c;
    if (sel < base + n)
    {
        c.kind = Cursor::item;
        c.id = ids[sel - base];
        c.source = source;
    }
    else
    {
        c.kind = Cursor::after;
        c.tail = sel - base - n;
    }
    return c;
}

// The row for a kept cursor in the list as it is now, never past the last row. *lost: it was on a
// list row whose id is gone (the row it lands on is somebody or something else).
inline int resolve(const Cursor &c, int sel, int base, const int *ids, int n, int n_tail, int source,
                   bool *lost) noexcept
{
    *lost = false;
    const int last = base + n + n_tail - 1;
    if (sel < base)
        return sel;
    if (c.kind == Cursor::item)
    {
        if (c.source == source)
            for (int i = 0; i < n; ++i)
                if (ids[i] == c.id)
                    return base + i;
        *lost = true;
        return sel > last ? last : sel;
    }
    if (c.kind == Cursor::after)
    {
        const int at = base + n + c.tail;
        return at > last ? last : at;
    }
    return sel > last ? last : sel;
}
} // namespace play::stay
