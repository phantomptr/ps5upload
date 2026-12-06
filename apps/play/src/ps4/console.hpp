// PS5Upload Play - PS4 port: is this console a PS4? A PS5 installs PS4 packages and launches them
// in its PS4 mode, and launching a PS4 test package has powered a PS5 (FW 13.60) off before the
// app even started (docs/PS4_SPIKE.md). Where one does start on a PS5, the PS4 app says it is the
// wrong one and closes instead of running there.
// The signal is the CPU, read with CPUID (an instruction, no system call): every PS4 and PS4 Pro
// has AMD Jaguar cores, family 16h; the PS5's Zen 2 cores are family 17h. Not checked on a PS5:
// whether its PS4 mode reports its own CPU or a Jaguar to a PS4 app (if the latter, this check
// lets the app run there, as before).
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstdint>

namespace play::ps4::console
{
// The CPU family from CPUID leaf 1's EAX (base family, plus the extended family when the base is 0xF).
constexpr unsigned family_of(std::uint32_t eax) noexcept
{
    const unsigned base = (eax >> 8) & 0xF;
    return base == 0xF ? base + ((eax >> 20) & 0xFF) : base;
}
constexpr unsigned model_of(std::uint32_t eax) noexcept
{
    const unsigned base = (eax >> 4) & 0xF;
    return ((eax >> 8) & 0xF) >= 0xF ? (((eax >> 16) & 0xF) << 4) | base : base;
}
constexpr unsigned kJaguar = 0x16;
// AMD's (vendor "AuthenticAMD") family 16h: the only CPU a PS4 has.
constexpr bool is_ps4_cpu(bool amd, std::uint32_t eax) noexcept
{
    return amd && family_of(eax) == kJaguar;
}

struct Cpu
{
    bool amd = false;
    std::uint32_t eax = 0; // CPUID leaf 1
    char brand[49] = {};   // CPUID 0x80000002-4, for the log
};
Cpu read() noexcept;
} // namespace play::ps4::console
