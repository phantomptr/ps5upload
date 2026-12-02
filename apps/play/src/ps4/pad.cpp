// PS5Upload Play - PS4 spike (docs/PS4_SPIKE.md): the controller for the menus. One thread reads
// it every 8 ms (as src/ps5/padio.cpp, without streaming to a host, rumble, light or chords). The
// libScePad bits are the same as the PS5's (core/proto.hpp's proto::pad).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../app/log.hpp"
#include "../core/proto.hpp"
#include "sys4.hpp"

#include <pthread.h>

namespace play::ps4::pad
{
namespace
{
namespace pb = proto::pad;
int handle = -1;
pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
State state;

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

void *thread_main(void *) noexcept
{
    PadSample s[16];
    PadSample cur{};
    cur.lx = cur.ly = cur.rx = cur.ry = 128;
    unsigned logged = 0;
    for (;;)
    {
        beat(Beat::pad, 0);
        const int n = scePadRead(handle, s, 16);
        std::uint32_t went_down = 0;
        for (int i = 0; i < n; ++i)
        {
            const std::uint32_t was = (cur.buttons & ~pb::kIntercepted) | sticks_as_dpad(cur);
            cur = s[i];
            const std::uint32_t is = (cur.buttons & ~pb::kIntercepted) | sticks_as_dpad(cur);
            if (!(cur.buttons & pb::kIntercepted))
                went_down |= is & ~was;
        }
        if (went_down && logged < 40)
            ++logged, log("pad: pressed %#x", went_down);
        const bool front = !(cur.buttons & pb::kIntercepted);
        pthread_mutex_lock(&lock);
        state.held = front ? (cur.buttons | sticks_as_dpad(cur)) & ~pb::kIntercepted : 0;
        state.pressed |= went_down;
        state.in_front = front;
        pthread_mutex_unlock(&lock);
        sceKernelUsleep(8000);
    }
    return nullptr;
}
} // namespace

bool open(int user) noexcept
{
    const int rc = scePadInit();
    handle = scePadOpen(user, 0, 0, nullptr);
    log("pad: init %#x, open %#x (user %#x)", rc, handle, user);
    if (handle < 0)
        return false;
    pthread_t t;
    return pthread_create(&t, nullptr, thread_main, nullptr) == 0;
}

State take() noexcept
{
    pthread_mutex_lock(&lock);
    State s = state;
    state.pressed = 0;
    pthread_mutex_unlock(&lock);
    return s;
}
} // namespace play::ps4::pad
