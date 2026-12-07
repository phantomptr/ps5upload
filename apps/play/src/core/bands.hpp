// PS5Upload Play - the overlay's bands over the picture.
//
// The layer is blended over the stream only in its top and bottom bands. The top band may be the
// whole screen (the Room menu, chat, the controller cards); the bottom band then has nothing
// left to add. Both apps' displays use this, so a menu is never cut at the middle of the screen.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once

namespace play::bands
{
// `top` rows from the top and `bottom` rows from the bottom, each within the screen's `h` rows
// and never overlapping (the top wins).
constexpr void clamp(int &top, int &bottom, int h) noexcept
{
    top = top < 0 ? 0 : top > h ? h : top;
    bottom = bottom < 0 ? 0 : bottom > h - top ? h - top : bottom;
}
} // namespace play::bands
