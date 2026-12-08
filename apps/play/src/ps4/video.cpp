// PS5Upload Play - PS4 port (docs/PS4_SPIKE.md): the game's pictures. Modelled on
// src/ps5/video.cpp: a queue of access units from the network thread, one hardware decoder
// (libSceVideodec2, H.264 only, depth 1), keyframe waits, and the screen (display.cpp converts
// NV12 to the linear A8R8G8B8 framebuffers). Not run on a PS4 yet: the memory types below
// (Onion for what the CPU reads, Garlic for the decoder's GPU memory), the H.264 level the decoder
// takes, and whether its pictures are linear NV12 as on the PS5 are all unmeasured.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../app/log.hpp"
#include "../core/proto.hpp"
#include "../net/net.hpp"
#include "sys4.hpp"

#include <cstring>
#include <pthread.h>

namespace play::ps4::video
{
namespace
{
constexpr unsigned kFrames = 16, kAuSlots = 8, kQueue = 16; // a burst after a network stall fits
// 2 MiB an access unit (the PS5 takes 4): a 1080p H.264 keyframe at stream bit rates is far less.
constexpr std::size_t kAuMax = 2u << 20;
constexpr std::size_t kAuMin = 4; // a start code and one byte: anything shorter is not a picture
constexpr std::uint32_t kSysmoduleVideodec2 = 0xcf; // ORBIS_SYSMODULE_VIDEODEC2 (207, as the PS5)

// ---- the decoder ----------------------------------------------------------------------------
Mem queue_mem;
VdecComputeMemory queue_info{};
void *compute_queue = nullptr;

// The decoder library is unloaded while the app is away (give_back): a decoder deleted and its
// queue given back still made the PS4 report CE-34878-0 on close (closetest4).
bool lib_loaded = false;

bool take_queue() noexcept
{
    if (compute_queue)
        return true;
    if (!lib_loaded)
    {
        const int rc = sceSysmoduleLoadModule(kSysmoduleVideodec2);
        log("video: load libSceVideodec2 again %#x", rc);
        lib_loaded = rc == 0;
    }
    VdecComputeConfig config{};
    config.this_size = sizeof config;
    const int rc = sceVideodec2AllocateComputeQueue(&config, &queue_info, &compute_queue);
    log("video: compute queue %#x", rc);
    if (rc != 0)
        compute_queue = nullptr;
    return rc == 0;
}

struct Decoder
{
    void *dec = nullptr;
    Mem cpu, gpu, cpu_gpu, frames, au[kAuSlots];
    std::size_t frame_size = 0;
    bool held[kFrames] = {};
    unsigned au_next = 0;
};
Decoder dec;

void delete_decoder(Decoder &d) noexcept
{
    if (d.dec)
        log("video: delete decoder %#x", sceVideodec2DeleteDecoder(d.dec));
    d.dec = nullptr;
}

void close_decoder(Decoder &d) noexcept
{
    delete_decoder(d);
    for (auto &a : d.au)
        mem_free(a);
    mem_free(d.frames);
    mem_free(d.cpu_gpu);
    mem_free(d.gpu);
    mem_free(d.cpu);
    d = Decoder{};
}

int create(Decoder &d, VdecConfig &c, std::uint32_t level) noexcept
{
    c.max_level = level;
    VdecMemory m{};
    m.this_size = sizeof m;
    int rc = sceVideodec2QueryDecoderMemoryInfo(&c, &m);
    if (rc != 0)
    {
        log("video: memory query (level %u) %#x", level, rc);
        return rc;
    }
    log("video: level %u needs cpu %zu KiB, gpu %zu KiB, cpu+gpu %zu KiB, pictures %zu KiB (align %u)", level,
        static_cast<std::size_t>(m.cpu_memory_size >> 10), static_cast<std::size_t>(m.gpu_memory_size >> 10),
        static_cast<std::size_t>(m.cpu_gpu_memory_size >> 10), static_cast<std::size_t>(m.max_frame_buffer_size >> 10),
        m.frame_buffer_alignment);
    const std::size_t align = m.frame_buffer_alignment > k16K ? m.frame_buffer_alignment : k16K;
    d.frame_size = round_up(m.max_frame_buffer_size, align);
    // The pictures are read by the CPU (display.cpp): cached Onion memory, not write-combined.
    bool ok = (!m.cpu_memory_size || mem_direct(d.cpu, m.cpu_memory_size, k16K, kMemWbOnion, kProtCpuGpuRw)) &&
              (!m.gpu_memory_size || mem_direct(d.gpu, m.gpu_memory_size, k16K, kMemWcGarlic, kProtCpuGpuRw)) &&
              (!m.cpu_gpu_memory_size ||
               mem_direct(d.cpu_gpu, m.cpu_gpu_memory_size, k16K, kMemWbOnion, kProtCpuGpuRw)) &&
              mem_direct(d.frames, d.frame_size * kFrames, align, kMemWbOnion, kProtCpuGpuRw);
    for (unsigned i = 0; ok && i < kAuSlots; ++i)
        ok = mem_direct(d.au[i], kAuMax, k16K, kMemWbOnion, kProtCpuGpuRw);
    if (!ok)
        return -1;
    if (d.cpu.addr)
        std::memset(d.cpu.addr, 0, d.cpu.len);
    m.cpu_memory = d.cpu.addr;
    m.gpu_memory = d.gpu.addr;
    m.cpu_gpu_memory = d.cpu_gpu.addr;
    return sceVideodec2CreateDecoder(&c, &m, &d.dec);
}

// The decoder and the compute queue go back when a stream ends (see take_queue).
// In that order: the decoder, then its queue, then the memory both used (the queue may still
// reference it until it is released).
void give_back(Decoder &d) noexcept
{
    delete_decoder(d);
    if (compute_queue)
    {
        log("video: compute queue given back %#x", sceVideodec2ReleaseComputeQueue(compute_queue));
        compute_queue = nullptr;
    }
    close_decoder(d);
}

// Away (the PS4's screens are up): the library goes too, with every thread it started.
void unload_lib() noexcept
{
    if (lib_loaded && !compute_queue)
    {
        log("video: unload libSceVideodec2 %#x", sceSysmoduleUnloadModule(kSysmoduleVideodec2));
        lib_loaded = false;
    }
}

bool open_decoder(Decoder &d) noexcept
{
    close_decoder(d);
    if (!take_queue())
        return false;
    VdecConfig c{};
    c.this_size = sizeof c;
    c.resource_type = 1;
    c.codec_type = kCodecAvc;
    c.profile = 100; // High
    c.max_frame_width = 1920;
    c.max_frame_height = 1088;
    c.max_dpb_frame_count = -1;
    c.decode_pipeline_depth = 1;
    c.compute_queue = compute_queue;
    c.cpu_affinity_mask = 0x3f; // the six cores a PS4 app has
    c.cpu_thread_priority = 700;
    c.optimize_progressive_video = true;
    const std::uint64_t t0 = net::now_us();
    // The PS5 asks for level 5.2; the PS4's decoder may stop lower (unmeasured), so step down.
    static const std::uint32_t kLevels[] = {52, 51, 42};
    for (const std::uint32_t level : kLevels)
    {
        const int rc = create(d, c, level);
        log("video: H.264 decoder (level %u) %#x in %.1f ms", level, rc,
            static_cast<double>(net::now_us() - t0) / 1000.0);
        if (rc == 0)
            return true;
        d.dec = nullptr;
        close_decoder(d);
    }
    return false;
}

int free_frame(Decoder &d, VdecFrameBuffer &fb) noexcept
{
    for (unsigned i = 0; i < kFrames; ++i)
        if (!d.held[i])
        {
            fb = {};
            fb.this_size = sizeof fb;
            fb.frame_buffer = static_cast<std::uint8_t *>(d.frames.addr) + i * d.frame_size;
            fb.frame_buffer_size = d.frame_size;
            return static_cast<int>(i);
        }
    return -1;
}

void frame_back(Decoder &d, const void *buffer) noexcept
{
    const auto *base = static_cast<const std::uint8_t *>(d.frames.addr);
    const auto *b = static_cast<const std::uint8_t *>(buffer);
    if (!b || b < base || !d.frame_size)
        return;
    const std::size_t i = static_cast<std::size_t>(b - base) / d.frame_size;
    if (i < kFrames)
        d.held[i] = false;
}

// ---- the queue between the network thread and the decoder ----------------------------------
struct Slot
{
    std::uint8_t *data = nullptr;
    std::size_t len = 0;
};
Slot slots[kQueue];
unsigned q_head = 0, q_count = 0;
pthread_mutex_t q_lock = PTHREAD_MUTEX_INITIALIZER;
pthread_cond_t q_cond = PTHREAD_COND_INITIALIZER;
bool active = false, waiting_key = true;
// The app is behind the PS4's own screens (home, the PS menu): no decoder and no compute queue held
// then, so the PS4 closing it from there sees nothing in use (CE-34878-0).
bool away = false;
unsigned generation = 0;
std::uint8_t header_buf[16384];
std::size_t header_len = 0;
Stats st;
float decode_avg = 0;

void show(const VdecOutput &out) noexcept
{
    // 8-bit NV12; the byte pitch is in the newer output structure, the pixel pitch in both.
    const std::size_t pitch = out.frame_pitch_in_bytes ? out.frame_pitch_in_bytes : out.frame_pitch;
    if (!st.shown)
        log("video: pictures %ux%u, format %u, pitch %u (%u bytes)", out.frame_width, out.frame_height,
            out.frame_format, out.frame_pitch, out.frame_pitch_in_bytes);
    // The chroma plane starts right after the reported height (as measured on the PS5).
    display::present_nv12(static_cast<const std::uint8_t *>(out.frame_buffer), pitch, out.frame_width,
                          out.frame_height, out.frame_height);
    ++st.shown;
}

void *thread_main(void *) noexcept
{
    unsigned seen_gen = 0;
    unsigned errors_in_row = 0;
    for (;;)
    {
        pthread_mutex_lock(&q_lock);
        while (q_count == 0 && seen_gen == generation)
            pthread_cond_wait(&q_cond, &q_lock);
        const bool is_active = active && !away;
        const unsigned gen = generation;
        // Take the next access unit straight into the decoder's own buffer, under the lock:
        // the network thread may reuse its queue slot as soon as it is popped.
        Mem *au = nullptr;
        std::size_t n = 0;
        bool more = false;
        if (q_count && seen_gen == gen)
        {
            const Slot &item = slots[q_head];
            if (dec.dec && item.len <= kAuMax)
            {
                au = &dec.au[dec.au_next++ % kAuSlots];
                n = item.len;
                std::memcpy(au->addr, item.data, n);
            }
            q_head = (q_head + 1) % kQueue;
            --q_count;
            more = q_count > 0;
        }
        pthread_mutex_unlock(&q_lock);
        if (seen_gen != gen)
        {
            // A new session: start with a clean decoder.
            seen_gen = gen;
            errors_in_row = 0;
            if (is_active)
                open_decoder(dec);
            else
            {
                give_back(dec);
                if (away)
                    unload_lib();
            }
            continue;
        }
        if (!au)
            continue;
        VdecInput in{};
        in.this_size = sizeof in;
        in.au_data = au->addr;
        in.au_size = n;
        in.pts_data = st.decoded;
        in.dts_data = ~0ull;
        VdecFrameBuffer fb;
        const int frame = free_frame(dec, fb);
        VdecOutput out{};
        out.this_size = sizeof out;
        const std::uint64_t t0 = net::now_us();
        const int rc = frame >= 0 ? sceVideodec2Decode(dec.dec, &in, &fb, &out) : -1;
        const float ms = static_cast<float>(net::now_us() - t0) / 1000.0f;
        decode_avg = decode_avg * 0.95f + ms * 0.05f;
        if (frame >= 0 && fb.is_accepted)
            dec.held[frame] = true;
        if (rc != 0)
        {
            ++st.errors;
            if (st.errors < 10)
                log("video: decode %#x (%zu bytes)", rc, n);
            pthread_mutex_lock(&q_lock);
            waiting_key = true;
            pthread_mutex_unlock(&q_lock);
            if (++errors_in_row >= 5)
            {
                log("video: decoder reset after errors");
                open_decoder(dec);
                errors_in_row = 0;
            }
            continue;
        }
        errors_in_row = 0;
        ++st.decoded;
        if (!out.is_valid || !out.frame_buffer)
            continue;
        if (out.is_error_frame)
            ++st.errors;
        // Behind (more waiting): decode on, show only the newest.
        if (more)
            ++st.skipped;
        else
            show(out);
        frame_back(dec, out.frame_buffer);
    }
    return nullptr;
}
} // namespace

bool init() noexcept
{
    const std::uint64_t t0 = net::now_us();
    int rc = sceSysmoduleLoadModule(kSysmoduleVideodec2);
    log("video: load libSceVideodec2 %#x in %.1f ms", rc, static_cast<double>(net::now_us() - t0) / 1000.0);
    lib_loaded = rc == 0;
    VdecComputeMemory info{};
    info.this_size = sizeof info;
    rc = sceVideodec2QueryComputeMemoryInfo(&info);
    if (rc != 0 || !mem_direct(queue_mem, info.cpu_gpu_memory_size, k16K, kMemWbOnion, kProtCpuGpuRw))
    {
        log("video: compute memory query %#x", rc);
        return false;
    }
    queue_info = info;
    queue_info.cpu_gpu_memory = queue_mem.addr;
    queue_info.cpu_gpu_memory_size = queue_mem.len;
    // The compute queue is taken only while a stream plays (open_session) and given back when it
    // ends: a queue held when the PS4 closes the app made it report CE-34878-0 on every close.
    static Mem slot_mem;
    if (!mem_direct(slot_mem, kAuMax * kQueue, k16K, kMemWbOnion, kProtCpuGpuRw))
        return false;
    for (unsigned i = 0; i < kQueue; ++i)
        slots[i].data = static_cast<std::uint8_t *>(slot_mem.addr) + kAuMax * i;
    pthread_t t;
    return pthread_create(&t, nullptr, thread_main, nullptr) == 0;
}

void begin(bool hevc) noexcept
{
    pthread_mutex_lock(&q_lock);
    // No HEVC decoder here: the session shows no picture (the engine tells the app so).
    active = !hevc;
    if (hevc)
    {
        st.hevc_refused = true;
        log("video: the host sends HEVC; this build decodes H.264 only");
    }
    waiting_key = true;
    header_len = 0;
    q_count = 0;
    ++generation;
    pthread_cond_signal(&q_cond);
    pthread_mutex_unlock(&q_lock);
}

void end() noexcept
{
    pthread_mutex_lock(&q_lock);
    active = false;
    q_count = 0;
    ++generation; // the decoder thread gives the decoder and its queue back
    pthread_cond_signal(&q_cond);
    pthread_mutex_unlock(&q_lock);
}

void header(const std::uint8_t *d, std::size_t n) noexcept
{
    if (n > sizeof header_buf)
        return;
    pthread_mutex_lock(&q_lock);
    std::memcpy(header_buf, d, n);
    header_len = n;
    waiting_key = true; // new parameter sets: start again at a keyframe
    pthread_mutex_unlock(&q_lock);
}

void access_unit(const std::uint8_t *d, std::size_t n) noexcept
{
    pthread_mutex_lock(&q_lock);
    if (!active || away || !slots[0].data) // not joined, behind the PS4's screens, or no memory
    {
        pthread_mutex_unlock(&q_lock);
        return;
    }
    if (n < kAuMin)
    {
        // Nothing a decoder can read: dropped, and decoding starts again at the next keyframe
        // (handed on, it would fail and five failures rebuild the decoder).
        ++st.dropped;
        waiting_key = true;
        pthread_mutex_unlock(&q_lock);
        return;
    }
    const bool key = proto::is_keyframe(d, n, false);
    if (waiting_key && !key)
    {
        ++st.dropped;
        pthread_mutex_unlock(&q_lock);
        return;
    }
    if (q_count == kQueue)
    {
        // Far behind: drop what waits and start again at a keyframe.
        st.dropped += q_count;
        q_count = 0;
        ++st.key_waits;
        if (!key)
        {
            waiting_key = true;
            ++st.dropped;
            pthread_mutex_unlock(&q_lock);
            return;
        }
    }
    Slot &s = slots[(q_head + q_count) % kQueue];
    std::size_t at = 0;
    if (key && header_len && header_len + n <= kAuMax)
    {
        // The parameter sets go in front of the keyframe, in the same access unit.
        std::memcpy(s.data, header_buf, header_len);
        at = header_len;
    }
    if (at + n > kAuMax)
    {
        // Too big to queue: wait for a keyframe (the app asks the host for one).
        ++st.dropped;
        waiting_key = true;
        pthread_mutex_unlock(&q_lock);
        return;
    }
    std::memcpy(s.data + at, d, n);
    s.len = at + n;
    ++q_count;
    if (key)
        waiting_key = false;
    pthread_cond_signal(&q_cond);
    pthread_mutex_unlock(&q_lock);
}

void set_away(bool now_away) noexcept
{
    pthread_mutex_lock(&q_lock);
    if (away != now_away)
    {
        away = now_away;
        q_count = 0;
        waiting_key = true; // back: start again at a keyframe (asked for, as after a loss)
        ++generation;       // the decoder thread gives back or takes the decoder and its queue
        pthread_cond_signal(&q_cond);
    }
    pthread_mutex_unlock(&q_lock);
}

bool wants_keyframe() noexcept
{
    pthread_mutex_lock(&q_lock);
    const bool w = active && !away && waiting_key;
    pthread_mutex_unlock(&q_lock);
    return w;
}

Stats stats() noexcept
{
    pthread_mutex_lock(&q_lock);
    Stats s = st;
    pthread_mutex_unlock(&q_lock);
    s.decode_ms = decode_avg;
    return s;
}
} // namespace play::ps4::video
