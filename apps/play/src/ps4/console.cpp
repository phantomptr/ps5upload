// PS5Upload Play - PS4 port: the CPU this app runs on (console.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "console.hpp"

#include <cpuid.h>
#include <cstring>

namespace play::ps4::console
{
Cpu read() noexcept
{
    Cpu c;
    unsigned a = 0, b = 0, cx = 0, d = 0;
    if (__get_cpuid(0, &a, &b, &cx, &d))
    {
        char vendor[13] = {};
        std::memcpy(vendor, &b, 4);
        std::memcpy(vendor + 4, &d, 4);
        std::memcpy(vendor + 8, &cx, 4);
        c.amd = std::strcmp(vendor, "AuthenticAMD") == 0;
    }
    if (__get_cpuid(1, &a, &b, &cx, &d))
        c.eax = a;
    unsigned top = 0;
    if (__get_cpuid(0x80000000u, &top, &b, &cx, &d) && top >= 0x80000004u)
    {
        for (unsigned i = 0; i < 3; ++i)
        {
            unsigned r[4] = {};
            __get_cpuid(0x80000002u + i, &r[0], &r[1], &r[2], &r[3]);
            std::memcpy(c.brand + i * 16, r, 16);
        }
        c.brand[48] = 0;
    }
    return c;
}
} // namespace play::ps4::console
