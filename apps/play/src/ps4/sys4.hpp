// PS5Upload Play - PS4 spike (docs/PS4_SPIKE.md): the PS4 system calls the spike uses. Declared
// here (as src/ps5/sys.hpp does) rather than through the toolchain's headers; the signatures and
// the pad sample layout match the OpenOrbis PS4 Toolchain's include/orbis.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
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
    int sceKernelUsleep(std::uint32_t us);
    int sceKernelCreateEqueue(std::uint64_t *eq, const char *name);
    int sceKernelWaitEqueue(std::uint64_t eq, void *events, int count, int *out, std::uint32_t *timeout_us);
    // system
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
}

namespace play::ps4
{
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
// Shows a 1920x1080 picture in the app's RGBA byte order (waits for the flip).
void present(const std::uint32_t *ui) noexcept;
} // namespace display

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
