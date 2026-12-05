// PS5Upload Play - PS4 port (docs/PS4_SPIKE.md): the screen. Three linear 1920x1080 framebuffers
// in write-combined direct memory (the OpenOrbis graphics sample's setup), A8R8G8B8 sRGB. The
// app's canvas (R,G,B,A in memory) and decoded NV12 pictures (nv12.cpp, scaled to fill the screen)
// are written in by the caller and three worker threads, as the PS5's display.cpp does; the
// overlay bands are blended over pictures. Not run on a PS4 yet.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../app/log.hpp"
#include "../net/net.hpp"
#include "nv12.hpp"
#include "sys4.hpp"

#include <atomic>
#include <cstdlib>
#include <cstring>
#include <pthread.h>

namespace play::ps4::display
{
namespace
{
constexpr unsigned kW = 1920, kH = 1080, kBuffers = 3, kThreads = 4; // kThreads: workers + caller
constexpr std::size_t kFrameBytes = std::size_t{kW} * kH * 4;
constexpr std::uint32_t kFormatA8R8G8B8Srgb = 0x80000000u;
constexpr std::uint32_t kTilingLinear = 1;
constexpr std::uint32_t kFlipVsync = 1;

int video = -1;
std::uint64_t flip_queue = 0;
std::uint32_t *fbs[kBuffers];
unsigned next_buf = 0;
std::int64_t flip_arg = 0;
pthread_mutex_t present_lock = PTHREAD_MUTEX_INITIALIZER;
std::atomic<std::uint64_t> last_video_us{0};
Stats st;
float convert_avg = 0;
std::uint64_t last_picture_us = 0;

// ---- the overlay, kept here so a picture never reads a half-drawn one ----------------------
std::uint32_t *ov = nullptr; // full-size layer (the app's RGBA); only the bands are used
int ov_top = 0, ov_bottom = 0;
pthread_mutex_t ov_lock = PTHREAD_MUTEX_INITIALIZER;

// ---- worker threads -------------------------------------------------------------------------
struct Job
{
    bool picture = false;
    std::uint32_t *dst = nullptr;
    const std::uint32_t *ui = nullptr;
    nv12::Picture pic;
};
Job job;
nv12::Scale scale; // for the current picture size
alignas(64) std::uint32_t tmp_src[kThreads][nv12::kMaxSrcW];
alignas(64) std::uint32_t tmp_out[kThreads][nv12::kMaxOutW];
unsigned generation = 0, done = 0;
pthread_mutex_t job_lock = PTHREAD_MUTEX_INITIALIZER;
pthread_cond_t job_start = PTHREAD_COND_INITIALIZER, job_end = PTHREAD_COND_INITIALIZER;

void rows(unsigned part) noexcept
{
    const unsigned y0 = kH * part / kThreads, y1 = kH * (part + 1) / kThreads;
    if (!job.picture)
    {
        nv12::ui_row(job.ui + std::size_t{y0} * kW, job.dst + std::size_t{y0} * kW, std::size_t{y1 - y0} * kW);
        return;
    }
    nv12::convert_rows(job.pic, scale, job.dst, kW, y0, y1, ov, ov_top, ov_bottom, tmp_src[part], tmp_out[part]);
}

void *worker(void *arg) noexcept
{
    const unsigned index = static_cast<unsigned>(reinterpret_cast<std::uintptr_t>(arg));
    unsigned seen = 0;
    for (;;)
    {
        pthread_mutex_lock(&job_lock);
        while (generation == seen)
            pthread_cond_wait(&job_start, &job_lock);
        seen = generation;
        pthread_mutex_unlock(&job_lock);
        rows(index + 1);
        pthread_mutex_lock(&job_lock);
        ++done;
        pthread_cond_signal(&job_end);
        pthread_mutex_unlock(&job_lock);
    }
    return nullptr;
}

unsigned workers = 0; // started

void run_job() noexcept
{
    if (!workers)
    {
        for (unsigned p = 0; p < kThreads; ++p)
            rows(p);
        return;
    }
    pthread_mutex_lock(&job_lock);
    done = 0;
    ++generation;
    pthread_cond_broadcast(&job_start);
    pthread_mutex_unlock(&job_lock);
    rows(0);
    pthread_mutex_lock(&job_lock);
    while (done < workers)
        pthread_cond_wait(&job_end, &job_lock);
    pthread_mutex_unlock(&job_lock);
}

// The buffer to draw next: the one after the last shown, once at most one flip still waits
// (three buffers: one on screen, one waiting for its vblank, one being drawn).
std::uint32_t *acquire() noexcept
{
    for (int i = 0; i < 40; ++i)
    {
        FlipStatus s{};
        if (sceVideoOutGetFlipStatus(video, &s) != 0 || s.pending <= 1)
            break;
        ++st.waits;
        std::uint8_t ev[64];
        int got = 0;
        std::uint32_t timeout = 1000;
        sceKernelWaitEqueue(flip_queue, ev, 1, &got, &timeout);
    }
    return fbs[next_buf];
}

void flip() noexcept
{
    __asm__ volatile("sfence" ::: "memory");
    const int rc = sceVideoOutSubmitFlip(video, static_cast<int>(next_buf), kFlipVsync, ++flip_arg);
    if (st.flips < 3 || rc != 0)
    {
        static unsigned said;
        if (said++ < 10)
            log("display: flip %lld -> %#x", static_cast<long long>(flip_arg), rc);
    }
    ++st.flips;
    next_buf = (next_buf + 1) % kBuffers;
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
                                           kMemWcGarlic, &phys);
    void *mem = nullptr;
    if (rc == 0)
        rc = sceKernelMapDirectMemory(&mem, len, kProtCpuGpuRw, 0, phys, kAlign);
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
    void *bufs[kBuffers] = {fbs[0], fbs[1], fbs[2]};
    rc = sceVideoOutRegisterBuffers(video, 0, bufs, kBuffers, attr);
    log("display: register %u buffers %#x", kBuffers, rc);
    if (rc != 0)
        return false;
    sceVideoOutSetFlipRate(video, 0);
    ov = static_cast<std::uint32_t *>(std::calloc(std::size_t{kW} * kH, 4));
    for (unsigned i = 0; i + 1 < kThreads; ++i)
    {
        pthread_t t;
        if (pthread_create(&t, nullptr, worker, reinterpret_cast<void *>(static_cast<std::uintptr_t>(i))) == 0)
            ++workers;
        else
            log("display: worker %u failed", i);
    }
    // a worker that did not start leaves its rows to the caller
    if (workers != kThreads - 1)
        workers = 0;
    return true;
}

void present(const std::uint32_t *ui) noexcept
{
    if (video < 0)
        return;
    pthread_mutex_lock(&present_lock);
    job.picture = false;
    job.dst = acquire();
    job.ui = ui;
    run_job();
    flip();
    pthread_mutex_unlock(&present_lock);
}

void present_nv12(const std::uint8_t *y, std::size_t pitch, unsigned w, unsigned h, unsigned luma_rows) noexcept
{
    if (video < 0 || !y || !w || !h || w > nv12::kMaxSrcW || h > nv12::kMaxSrcH || pitch < w)
        return;
    // Decoders round the height up to whole macroblocks: 1088 holds a 1080 picture.
    if (h == 1088)
        h = 1080;
    pthread_mutex_lock(&present_lock);
    if (w != scale.src_w || h != scale.src_h)
    {
        nv12::make_scale(scale, w, h, kW, kH);
        log("display: pictures are %ux%u (pitch %zu, chroma after %u rows)", w, h, pitch, luma_rows);
    }
    job.picture = true;
    job.dst = acquire();
    const std::uint64_t t0 = net::now_us();
    job.pic.y = y;
    job.pic.uv = y + pitch * luma_rows;
    job.pic.pitch = pitch;
    job.pic.w = w;
    job.pic.h = h;
    pthread_mutex_lock(&ov_lock);
    if (!ov)
        ov_top = ov_bottom = 0;
    run_job();
    pthread_mutex_unlock(&ov_lock);
    flip();
    const float ms = static_cast<float>(net::now_us() - t0) / 1000.0f;
    const std::uint64_t now = net::now_us();
    // gaps under 0.5 s: a longer one is the stream pausing, not a hitch
    if (last_picture_us && now - last_picture_us < 500000)
    {
        const float gap = static_cast<float>(now - last_picture_us) / 1000.0f;
        if (gap > 25.0f)
            ++st.slow;
        if (gap > st.worst_ms)
            st.worst_ms = gap;
    }
    last_picture_us = now;
    last_video_us = now;
    convert_avg = convert_avg * 0.95f + ms * 0.05f;
    pthread_mutex_unlock(&present_lock);
}

void set_overlay(const std::uint32_t *layer, int top, int bottom) noexcept
{
    if (!ov)
        return;
    top = top < 0 ? 0 : top > static_cast<int>(kH) / 2 ? static_cast<int>(kH) / 2 : top;
    bottom = bottom < 0 ? 0 : bottom > static_cast<int>(kH) / 2 ? static_cast<int>(kH) / 2 : bottom;
    pthread_mutex_lock(&ov_lock);
    if (top)
        std::memcpy(ov, layer, static_cast<std::size_t>(top) * kW * 4);
    if (bottom)
    {
        const std::size_t from = static_cast<std::size_t>(kH - static_cast<unsigned>(bottom)) * kW;
        std::memcpy(ov + from, layer + from, static_cast<std::size_t>(bottom) * kW * 4);
    }
    ov_top = top;
    ov_bottom = bottom;
    pthread_mutex_unlock(&ov_lock);
}

std::uint64_t since_video_us() noexcept
{
    const std::uint64_t t = last_video_us.load();
    return t ? net::now_us() - t : ~0ull;
}

Stats stats() noexcept
{
    pthread_mutex_lock(&present_lock);
    Stats s = st;
    st.worst_ms = 0;
    pthread_mutex_unlock(&present_lock);
    s.convert_ms = convert_avg;
    return s;
}
} // namespace play::ps4::display
