// PS5Upload Play - a controller sample to the menus' bits and the host's pad state (padmap.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "padmap.hpp"

namespace play::padmap
{
namespace pb = proto::pad;

PadSample neutral() noexcept
{
    PadSample s{};
    s.lx = s.ly = s.rx = s.ry = 128;
    return s;
}

std::uint32_t sticks_as_dpad(const PadSample &s) noexcept
{
    std::uint32_t b = 0;
    if (s.lx < 64)
        b |= pb::kLeft;
    if (s.lx > 192)
        b |= pb::kRight;
    if (s.ly < 64)
        b |= pb::kUp;
    if (s.ly > 192)
        b |= pb::kDown;
    return b;
}

std::uint32_t menu_held(const PadSample &s) noexcept
{
    return in_front(s) ? (s.buttons | sticks_as_dpad(s)) & ~pb::kIntercepted : 0;
}

std::uint32_t fold(PadSample &cur, const PadSample *s, int n) noexcept
{
    std::uint32_t went_down = 0;
    for (int i = 0; i < n; ++i)
    {
        const std::uint32_t was = (cur.buttons & ~pb::kIntercepted) | sticks_as_dpad(cur);
        cur = s[i];
        const std::uint32_t is = (cur.buttons & ~pb::kIntercepted) | sticks_as_dpad(cur);
        if (in_front(cur))
            went_down |= is & ~was;
    }
    return went_down;
}

bool touchpad_from_info(const std::uint8_t *info, Touchpad &t) noexcept
{
    const unsigned w = static_cast<unsigned>(info[4] | info[5] << 8), h = static_cast<unsigned>(info[6] | info[7] << 8);
    if (w < 100 || w > 4096 || h < 100 || h > 4096)
        return false;
    t.w = w, t.h = h;
    return true;
}

proto::PadState to_state(const PadSample &s, std::uint32_t buttons, const Touchpad &tp) noexcept
{
    proto::PadState p;
    p.buttons = buttons;
    p.lx = s.lx, p.ly = s.ly, p.rx = s.rx, p.ry = s.ry, p.l2 = s.l2, p.r2 = s.r2;
    const int n = s.touch_count > 2 ? 2 : s.touch_count;
    p.touches = static_cast<std::uint8_t>(n);
    for (int i = 0; i < n; ++i)
    {
        // the engine takes 1920 x 1080 whatever the touchpad's own resolution
        const unsigned x = static_cast<unsigned>(s.touch[i].x) * 1920u / tp.w;
        const unsigned y = static_cast<unsigned>(s.touch[i].y) * 1080u / tp.h;
        p.touch[i] = {s.touch[i].id, static_cast<std::uint16_t>(x > 1919 ? 1919 : x),
                      static_cast<std::uint16_t>(y > 1079 ? 1079 : y)};
    }
    p.has_motion = true;
    for (int k = 0; k < 3; ++k)
    {
        p.gyro[k] = s.gyro[k];
        p.accel[k] = s.accel[k];
    }
    return p;
}
} // namespace play::padmap
