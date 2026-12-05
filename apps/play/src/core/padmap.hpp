// PS5Upload Play - the controller's sample as libScePad gives it on both consoles (the PS5's
// DualSense and the PS4's DualShock 4 share the 120-byte ScePadData layout and the button bits),
// and how a sample becomes what the menus see and what goes to the host. Pure: tested on the host
// (tests/test_ps4.cpp); src/pad/padio.cpp reads the pads with it.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "proto.hpp"

#include <cstddef>
#include <cstdint>

namespace play
{
struct PadTouch
{
    std::uint16_t x, y;
    std::uint8_t id;
    std::uint8_t reserved[3];
};
// ScePadData (120 bytes; measured on the PS5 in phase 0, the same in the PS4 SDK's layout).
struct PadSample
{
    std::uint32_t buttons;
    std::uint8_t lx, ly, rx, ry, l2, r2;
    std::uint8_t pad0[2];
    float orientation[4];
    float accel[3]; // g
    float gyro[3];  // rad/s
    std::uint8_t touch_count;
    std::uint8_t pad1[3];
    std::uint32_t pad2;
    PadTouch touch[2];
    std::uint8_t connected; // a byte (reading 4 bytes gave 0xB0000001)
    std::uint8_t pad3[3];
    std::uint64_t timestamp;
    std::uint8_t extension[16];
    std::uint8_t connected_count;
    std::uint8_t remaining[15];
};
static_assert(sizeof(PadSample) == 120);
static_assert(offsetof(PadSample, accel) == 0x1c);
static_assert(offsetof(PadSample, gyro) == 0x28);
static_assert(offsetof(PadSample, touch_count) == 0x34);
static_assert(offsetof(PadSample, touch) == 0x3c);
static_assert(offsetof(PadSample, connected) == 0x4c);

namespace padmap
{
// A sample with nothing pressed and the sticks centred.
PadSample neutral() noexcept;
// The left stick pushed far enough counts as the d-pad (for the menus).
std::uint32_t sticks_as_dpad(const PadSample &s) noexcept;
// The system has the pad (home screen, control center): the intercepted bit.
inline bool in_front(const PadSample &s) noexcept
{
    return !(s.buttons & proto::pad::kIntercepted);
}
// What the menus see held: the buttons and the left stick as the d-pad; nothing while the
// system has the pad.
std::uint32_t menu_held(const PadSample &s) noexcept;
// Takes `n` new samples in order into `cur`; returns the menu bits that went down meanwhile
// (none lost between reads; none while the system had the pad).
std::uint32_t fold(PadSample &cur, const PadSample *s, int n) noexcept;

// The touchpad's own resolution (the engine always takes 1920 x 1080).
struct Touchpad
{
    unsigned w = 1920, h = 1080;
};
// From scePadGetControllerInformation's bytes: the resolution is two little-endian u16 at 4 and 6
// (after the f32 pixel density) on both consoles. An implausible size keeps `t` as it was.
bool touchpad_from_info(const std::uint8_t *info, Touchpad &t) noexcept;
// What goes to the host: `buttons` (after the chords), the sticks, triggers, up to two touches
// scaled to 1920 x 1080, and the motion sensors.
proto::PadState to_state(const PadSample &s, std::uint32_t buttons, const Touchpad &tp) noexcept;

// When to send: buttons, sticks or touch changed, motion alone every kMotionUs, and a heartbeat
// every kHeartbeatUs. Another controller's own seat sends on a change and the heartbeat only.
constexpr std::uint64_t kMotionUs = 8000, kHeartbeatUs = 100000;
inline bool due(bool changed, std::uint64_t now, std::uint64_t last_send, std::uint64_t last_motion) noexcept
{
    return changed || now - last_motion >= kMotionUs || now - last_send >= kHeartbeatUs;
}
inline bool due_extra(bool changed, std::uint64_t now, std::uint64_t last_send) noexcept
{
    return changed || now - last_send >= kHeartbeatUs;
}

// The host's rumble and light bar as one word each (handed to the pad thread atomically).
inline std::uint32_t pack_rumble(std::uint8_t left, std::uint8_t right) noexcept
{
    return static_cast<std::uint32_t>(left) << 8 | right;
}
// libScePad's vibration parameter: {large (left) motor, small (right) motor}.
inline void unpack_rumble(std::uint32_t v, std::uint8_t out[2]) noexcept
{
    out[0] = static_cast<std::uint8_t>(v >> 8);
    out[1] = static_cast<std::uint8_t>(v);
}
inline std::uint32_t pack_light(std::uint8_t r, std::uint8_t g, std::uint8_t b) noexcept
{
    return 0x1000000u | static_cast<std::uint32_t>(r) << 16 | static_cast<std::uint32_t>(g) << 8 | b;
}
constexpr std::uint32_t kLightReset = 0;
// libScePad's light bar colour {r, g, b, 0}; false: give the light bar back to the system.
inline bool unpack_light(std::uint32_t v, std::uint8_t out[4]) noexcept
{
    out[0] = static_cast<std::uint8_t>(v >> 16);
    out[1] = static_cast<std::uint8_t>(v >> 8);
    out[2] = static_cast<std::uint8_t>(v);
    out[3] = 0;
    return (v & 0x1000000u) != 0;
}
} // namespace padmap
} // namespace play
