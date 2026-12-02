// PS5Upload Play - PS4 spike (docs/PS4_SPIKE.md): the screen. Two linear 1920x1080 framebuffers
// in write-combined direct memory (the OpenOrbis graphics sample's setup), A8R8G8B8 sRGB; the
// app's canvas is R,G,B,A in memory, so red and blue are swapped while copying.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../app/log.hpp"
#include "sys4.hpp"

#include <cstring>

namespace play::ps4::display
{
namespace
{
constexpr unsigned kW = 1920, kH = 1080, kBuffers = 2;
constexpr std::size_t kFrameBytes = std::size_t{kW} * kH * 4;
constexpr std::uint32_t kFormatA8R8G8B8Srgb = 0x80000000u;
constexpr std::uint32_t kTilingLinear = 1;
constexpr std::uint32_t kFlipVsync = 1;

int video = -1;
std::uint64_t flip_queue = 0;
std::uint32_t *fbs[kBuffers];
unsigned next_buf = 0;
std::int64_t flip_arg = 0;

void wait_flip(std::int64_t arg) noexcept
{
    for (int tries = 0; tries < 8; ++tries)
    {
        FlipStatus st{};
        sceVideoOutGetFlipStatus(video, &st);
        if (st.flip_arg >= arg)
            return;
        std::uint8_t ev[64];
        int got = 0;
        std::uint32_t timeout = 50000;
        if (sceKernelWaitEqueue(flip_queue, ev, 1, &got, &timeout) != 0 && got == 0)
            return;
    }
}
} // namespace

bool open() noexcept
{
    video = sceVideoOutOpen(0xff, 0, 0, nullptr);
    log("display: sceVideoOutOpen %#x", video);
    if (video < 0)
        return false;
    const int qrc = sceKernelCreateEqueue(&flip_queue, "play flip");
    const int frc = qrc == 0 ? sceVideoOutAddFlipEvent(flip_queue, video, nullptr) : -1;
    log("display: flip queue %#x, flip event %#x", qrc, frc);
    constexpr std::size_t kAlign = 0x200000;
    const std::size_t len = (kFrameBytes * kBuffers + kAlign - 1) & ~(kAlign - 1);
    std::int64_t phys = 0;
    int rc = sceKernelAllocateDirectMemory(0, static_cast<std::int64_t>(sceKernelGetDirectMemorySize()), len, kAlign,
                                           3 /* write-combined */, &phys);
    void *mem = nullptr;
    if (rc == 0)
        rc = sceKernelMapDirectMemory(&mem, len, 0x33 /* CPU+GPU read/write */, 0, phys, kAlign);
    log("display: %zu MiB of direct memory: %#x", len >> 20, rc);
    if (rc != 0 || !mem)
        return false;
    for (unsigned i = 0; i < kBuffers; ++i)
    {
        fbs[i] = reinterpret_cast<std::uint32_t *>(static_cast<std::uint8_t *>(mem) + kFrameBytes * i);
        std::memset(fbs[i], 0, kFrameBytes);
    }
    alignas(16) std::uint8_t attr[64] = {}; // OrbisVideoOutBufferAttribute (40 bytes)
    sceVideoOutSetBufferAttribute(attr, kFormatA8R8G8B8Srgb, kTilingLinear, 0, kW, kH, kW);
    void *bufs[kBuffers] = {fbs[0], fbs[1]};
    rc = sceVideoOutRegisterBuffers(video, 0, bufs, kBuffers, attr);
    log("display: register buffers %#x", rc);
    if (rc != 0)
        return false;
    sceVideoOutSetFlipRate(video, 0);
    return true;
}

void present(const std::uint32_t *ui) noexcept
{
    if (video < 0)
        return;
    std::uint32_t *dst = fbs[next_buf];
    const std::size_t n = std::size_t{kW} * kH;
    for (std::size_t i = 0; i < n; ++i)
    {
        const std::uint32_t p = ui[i];
        dst[i] = 0xff000000u | (p & 0xff) << 16 | (p & 0xff00) | (p >> 16 & 0xff);
    }
    __asm__ volatile("sfence" ::: "memory");
    const int rc = sceVideoOutSubmitFlip(video, static_cast<int>(next_buf), kFlipVsync, ++flip_arg);
    static unsigned shown;
    if (shown++ < 3 || rc != 0)
        log("display: flip %lld -> %#x", static_cast<long long>(flip_arg), rc);
    // The other buffer is written next: wait until this one is on screen so it is not shown half-drawn.
    wait_flip(flip_arg);
    next_buf = (next_buf + 1) % kBuffers;
}
} // namespace play::ps4::display
