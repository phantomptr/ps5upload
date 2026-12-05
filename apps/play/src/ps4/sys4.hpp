// PS5Upload Play - PS4 spike (docs/PS4_SPIKE.md): the PS4 system calls the spike uses. Declared
// here (as src/ps5/sys.hpp does) rather than through the toolchain's headers; the signatures and
// the pad sample layout match the OpenOrbis PS4 Toolchain's include/orbis.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../ps5/vdec2.hpp" // libSceVideodec2: the same structures as the PS5's

#include <cstddef>
#include <cstdint>

extern "C"
{
    // kernel
    std::size_t sceKernelGetDirectMemorySize();
    int sceKernelAllocateDirectMemory(std::int64_t start, std::int64_t end, std::size_t len, std::size_t align,
                                      int type, std::int64_t *phys);
    int sceKernelMapDirectMemory(void **addr, std::size_t len, int prot, int flags, std::int64_t phys,
                                 std::size_t align);
    int sceKernelReleaseDirectMemory(std::int64_t phys, std::size_t len);
    int sceKernelMunmap(void *addr, std::size_t len);
    int sceKernelUsleep(std::uint32_t us);
    int sceKernelCreateEqueue(std::uint64_t *eq, const char *name);
    int sceKernelWaitEqueue(std::uint64_t eq, void *events, int count, int *out, std::uint32_t *timeout_us);
    // system
    int sceSysmoduleLoadModule(std::uint32_t id);
    int sceSystemServiceHideSplashScreen();
    int sceSystemServiceLoadExec(const char *path, const char *const *argv);
    int sceSystemServiceParamGetInt(int param, int *value);
    int sceUserServiceInitialize(const void *params);
    int sceUserServiceGetInitialUser(std::int32_t *user);
    int sceUserServiceGetUserName(std::int32_t user, char *name, std::size_t size);
    // video out
    int sceVideoOutOpen(std::int32_t user, std::int32_t bus, std::int32_t index, const void *param);
    void sceVideoOutSetBufferAttribute(void *attr, std::uint32_t format, std::uint32_t tiling, std::uint32_t aspect,
                                       std::uint32_t w, std::uint32_t h, std::uint32_t pitch);
    int sceVideoOutRegisterBuffers(std::int32_t handle, std::int32_t start, void *const *bufs, std::int32_t n,
                                   const void *attr);
    int sceVideoOutSetFlipRate(std::int32_t handle, std::int32_t rate);
    int sceVideoOutAddFlipEvent(std::uint64_t eq, std::int32_t handle, void *udata);
    int sceVideoOutSubmitFlip(std::int32_t handle, std::int32_t index, std::uint32_t mode, std::int64_t arg);
    int sceVideoOutGetFlipStatus(std::int32_t handle, void *status);
    // pad
    int scePadInit();
    int scePadOpen(std::int32_t user, std::int32_t type, std::int32_t index, const void *param);
    int scePadRead(std::int32_t handle, void *samples, std::int32_t count);
    // audio out (the same calls as the PS5's)
    int sceAudioOutInit();
    int sceAudioOutOpen(std::int32_t user, std::int32_t type, std::int32_t index, std::uint32_t len,
                        std::uint32_t freq, std::uint32_t param);
    int sceAudioOutOutput(std::int32_t handle, const void *buffer);
}

namespace play::ps4
{
// Direct memory types (OpenOrbis _types/kernel.h) and CPU+GPU read/write protection.
constexpr int kMemWbOnion = 0;  // cached, coherent with the CPU: what the CPU reads
constexpr int kMemWcGarlic = 3; // write-combined: what the GPU or the display reads
constexpr int kProtCpuGpuRw = 0x33;
constexpr std::size_t k16K = 0x4000;
struct Mem
{
    void *addr = nullptr;
    std::size_t len = 0;
    std::int64_t phys = -1;
};
inline std::size_t round_up(std::size_t v, std::size_t a) noexcept
{
    return (v + a - 1) & ~(a - 1);
}
bool mem_direct(Mem &m, std::size_t len, std::size_t align, int type, int prot) noexcept;
void mem_free(Mem &m) noexcept;

// OrbisPadData (120 bytes, the same layout as the PS5's sample).
struct PadSample
{
    std::uint32_t buttons;
    std::uint8_t lx, ly, rx, ry, l2, r2;
    std::uint8_t pad0[2];
    float orientation[4];
    float accel[3];
    float gyro[3];
    std::uint8_t touch_count;
    std::uint8_t pad1[3];
    std::uint32_t pad2;
    std::uint8_t touch[16];
    std::uint8_t connected;
    std::uint8_t pad3[3];
    std::uint64_t timestamp;
    std::uint8_t extension[16];
    std::uint8_t connected_count;
    std::uint8_t remaining[15];
};
static_assert(sizeof(PadSample) == 120);

// OrbisVideoOutFlipStatus
struct FlipStatus
{
    std::uint64_t num, ptime, stime;
    std::int64_t flip_arg;
    std::uint64_t reserved[2];
    std::int32_t gpu_pending, pending, current;
    std::uint32_t reserved1;
};

namespace display
{
bool open() noexcept;
// Shows a 1920x1080 picture in the app's RGBA byte order.
void present(const std::uint32_t *ui) noexcept;
// Shows one decoded NV12 picture (up to 1920x1088; smaller ones scaled to fill the screen).
// `pitch` in bytes; the chroma plane starts `luma_rows` rows after `y`.
void present_nv12(const std::uint8_t *y, std::size_t pitch, unsigned w, unsigned h, unsigned luma_rows) noexcept;
// The overlay bands (copied): rows [0, top) and [1080 - bottom, 1080) of `layer`.
void set_overlay(const std::uint32_t *layer, int top, int bottom) noexcept;
// How long ago the last decoded picture went to the screen (us; huge when never).
std::uint64_t since_video_us() noexcept;
struct Stats
{
    unsigned flips = 0, waits = 0;
    float convert_ms = 0;
    unsigned slow = 0; // pictures more than 25 ms after the one before
    float worst_ms = 0;
};
Stats stats() noexcept;
} // namespace display

// The game's pictures: H.264 only (no HEVC or HDR on the PS4), libSceVideodec2, depth 1.
namespace video
{
bool init() noexcept;
// A session starts; an HEVC one is refused (no picture; the engine warns the app about it).
void begin(bool hevc) noexcept;
void end() noexcept;
void header(const std::uint8_t *d, std::size_t n) noexcept;
void access_unit(const std::uint8_t *d, std::size_t n) noexcept;
bool wants_keyframe() noexcept;
struct Stats
{
    unsigned decoded = 0, shown = 0, skipped = 0, dropped = 0, errors = 0, key_waits = 0;
    float decode_ms = 0;
    bool hevc_refused = false; // the host sent HEVC, which this build does not decode
};
Stats stats() noexcept;
} // namespace video

// One 48 kHz stereo output: the game's sound while joined (Opus), the menu music and button
// sounds otherwise.
namespace sound
{
bool init(const std::uint8_t *music_pcm, std::size_t music_bytes) noexcept;
void stream_begin() noexcept;
void stream_end() noexcept;
void stream_header(const std::uint8_t *d, std::size_t n) noexcept;
void stream_packet(std::uint16_t index, const std::uint8_t *d, std::size_t n) noexcept;
void music(bool on, int volume_percent) noexcept;
void sounds(bool on) noexcept;
void blip(int kind) noexcept; // platform::Blip's order: move, choose, back, bad
struct Stats
{
    unsigned decoded = 0, concealed = 0, recovered = 0, underruns = 0, dropped = 0, late = 0, decode_errors = 0;
};
Stats stats() noexcept;
} // namespace sound

namespace pad
{
bool open(int user) noexcept;
struct State
{
    std::uint32_t held = 0, pressed = 0;
    bool in_front = true;
};
State take() noexcept;
} // namespace pad
} // namespace play::ps4
