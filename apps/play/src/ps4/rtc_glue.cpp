// PS5Upload Play - PS4 port: what the WebRTC library (rtc/, Rust std for x86_64-unknown-freebsd)
// needs that OpenOrbis's musl libc.a does not have. The rest of its imports are libkernel's
// (tools/ps4-preflight.py lists them on every build); __emutls_get_address is src/ps4/emutls.c.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../net/net.hpp"
#include "../net/tls.hpp"

#include <cstddef>
#include <cstdint>

// FreeBSD's arc4random_buf: Rust's std takes the keys of its hash maps (RandomState) from it, and
// nothing else in the library does (its keys and certificates come from getrandom's custom
// backend, prtc_platform_random in src/net/rtc.cpp). The console's generator (kern.arandom, as the
// app's TLS uses); should that ever fail, the app's own mixer, which is good enough for hash keys.
extern "C" void arc4random_buf(void *buf, std::size_t n)
{
    auto *p = static_cast<std::uint8_t *>(buf);
    if (!play::net::secure_random(p, n))
        play::net::random_bytes(p, n);
}
