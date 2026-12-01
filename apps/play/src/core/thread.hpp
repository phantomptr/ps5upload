// PS5Upload Play - a thread with a stack its work fits in.
//
// A thread made with no attributes gets 64 KiB of stack on the console (FW 13.60; the helper
// measured it, payload/src/runtime.c), against 512 KiB or more on a computer, so code that runs
// fine in the host tests can run off its stack only on the PS5. The WebRTC library is one: making
// a peer (its DTLS key and certificate) alone takes about 87 KiB (tests/test_rtc.cpp measures it).
// The app dies at once when that happens, with nothing in its log.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstddef>
#include <pthread.h>

namespace play
{
// The guest's threads (its socket, the way switches, the WebRTC channel): several times what the
// WebRTC library is measured to need, beside the guest's own frames.
constexpr std::size_t kBigStack = 512 * 1024;

// pthread_create with a stack of `stack` bytes. 0 or an error number, as pthread_create.
inline int start_thread(pthread_t *t, void *(*fn)(void *), void *arg, std::size_t stack = kBigStack) noexcept
{
    pthread_attr_t a;
    if (pthread_attr_init(&a) != 0)
        return pthread_create(t, nullptr, fn, arg);
    pthread_attr_setstacksize(&a, stack);
    const int r = pthread_create(t, &a, fn, arg);
    pthread_attr_destroy(&a);
    return r;
}
} // namespace play
