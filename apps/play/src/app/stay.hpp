// PS5Upload Play - staying on the same person while a list changes under the cursor.
// The engine pushes the room's lists all the time: a row number kept from an earlier frame can
// point at somebody else by the time a button is pressed. What was chosen is kept by identity (a
// guest's id, a blocked device's tag, a speaker id) and looked up again when it is acted on.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "companion.hpp"

#include <cstdint>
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

// The viewer with this id as the room has them now; null: they are not watching any more (they
// left, or the host gave them a seat: then they are among the guests).
inline const CompanionDoc::Viewer *viewer_of(const CompanionDoc &d, long long id) noexcept
{
    for (int k = 0; k < d.n_viewers && k < 16; ++k)
        if (d.viewers[k].id == id)
            return &d.viewers[k];
    return nullptr;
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
// A cursor over rows of any kind (a list the network changes with fixed rows above or below it),
// kept on its row by a short key that names the row: an address, a room's id, the row's kind.
// `where` says which screen the key is from (another screen's is no key at all).
struct Kept
{
    int where = -1;
    char key[96] = {};
};

// The row the kept cursor is on in the rows as they are now (key_of(i, out, cap) writes row i's
// key), never past the last row. *lost: its row is gone, so the row it lands on is another one
// (what was pressed for the old row is not done to the new one).
template <class KeyOf>
int keep_row(const Kept &k, int where, int sel, int n, KeyOf key_of, bool *lost) noexcept
{
    *lost = false;
    if (n <= 0)
        return 0;
    const int at = sel < 0 ? 0 : sel >= n ? n - 1 : sel;
    if (k.where != where || !k.key[0])
        return at;
    char key[sizeof k.key];
    // still where it was (also when two rows have the same key)
    key[0] = 0;
    key_of(at, key, sizeof key);
    if (!std::strcmp(key, k.key))
        return at;
    for (int i = 0; i < n; ++i)
    {
        key[0] = 0;
        key_of(i, key, sizeof key);
        if (!std::strcmp(key, k.key))
            return i;
    }
    *lost = true;
    return at;
}

// Back on a list from a sheet opened over it (the Join list's Filter): the row the cursor was on
// before the sheet opened (`before`, kept with mark_row then), found by its key. When that row is
// gone (the filter hid it) or nothing was kept: `fallback`, and *found is false, so nothing picked on
// the old row (watching instead of joining) is carried over to the row it lands on.
template <class KeyOf>
int back_to_row(const Kept &before, int where, int n, int fallback, KeyOf key_of, bool *found) noexcept
{
    *found = false;
    if (n <= 0)
        return 0;
    if (before.where == where && before.key[0])
    {
        char key[sizeof before.key];
        for (int i = 0; i < n; ++i)
        {
            key[0] = 0;
            key_of(i, key, sizeof key);
            if (!std::strcmp(key, before.key))
            {
                *found = true;
                return i;
            }
        }
    }
    return fallback < 0 ? 0 : fallback >= n ? n - 1 : fallback;
}

// After the cursor's row went and another one slid under it, a press comes too soon to have been
// meant for the new row: a thumb already on its way down takes about this long. Presses that do
// something are not taken for this long (moving the cursor always is).
constexpr std::uint64_t kLostPauseUs = 700000;
// `lost_at`: when the cursor last landed on another row that way (0: never).
inline bool too_soon(std::uint64_t lost_at, std::uint64_t now) noexcept
{
    return lost_at != 0 && now >= lost_at && now - lost_at < kLostPauseUs;
}

// Remembers the row the cursor is on now.
template <class KeyOf>
void mark_row(Kept &k, int where, int sel, int n, KeyOf key_of) noexcept
{
    k = Kept{};
    if (sel < 0 || sel >= n)
        return;
    k.where = where;
    key_of(sel, k.key, sizeof k.key);
}
} // namespace play::stay
