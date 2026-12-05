// PS5Upload Play - the controller thread, shared by the PS5 and the PS4 builds.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../app/platform.hpp"

#include <cstdint>

namespace play::padio
{
// What differs between the consoles.
struct Options
{
    // scePadSetVibrationMode (the PS5's DualSense: mode 2, the two classic motors); null on the
    // PS4, whose libScePad has no such call (the DualShock 4 has the two motors only).
    int (*vibration_mode)(std::int32_t handle, std::int32_t mode) = nullptr;
};
bool open(int user, const Options &o) noexcept;
platform::Input input() noexcept;
void stream_to(Guest *g) noexcept;
platform::Chords chords() noexcept;
platform::Chords chords_peek() noexcept;
// The Room menu has the controller: the game gets "nothing pressed".
void to_menu(bool on) noexcept;
// Create is push-to-talk (never sent to the game).
void ptt_on_create(bool on) noexcept;
void rumble(std::uint8_t left, std::uint8_t right) noexcept;
void light(std::uint8_t r, std::uint8_t g, std::uint8_t b) noexcept;
void light_reset() noexcept;
unsigned sent() noexcept;

// Many controllers on one console (integration design (d)): the other signed-in users'
// controllers. Each is read on the same thread; one with a connection of its own (attach) sends
// to it.
constexpr int kExtra = 3;
struct Extra
{
    int user = -1;           // -1: none in this place
    char name[40] = {};
    bool connected = false;
    bool cross = false;      // ✕ held now (hold 1 s to come along)
    bool in_front = true;
};
int extras(Extra *out) noexcept; // kExtra places
void attach(int user, Guest *g) noexcept; // null: stop sending that controller
bool extra_leave(int user) noexcept;      // its leave chord completed (latched until read)
void extra_rumble(int user, std::uint8_t left, std::uint8_t right) noexcept;
void extra_light(int user, std::uint8_t r, std::uint8_t g, std::uint8_t b) noexcept;
// Rumble changes applied to the controller (scePadSetVibration calls), and the last one's result.
struct Rumbles
{
    unsigned calls = 0, nonzero = 0;
    int last_rc = 0;
};
Rumbles rumbles() noexcept;
} // namespace play::padio
