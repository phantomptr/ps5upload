// PS5Upload Play - the console's system calls the app uses, and their structures.
// The libSceVideodec2 layouts and call order follow the PS5 VLC port's ps5/modules/ps5vdec.c
// (GPL-2.0-or-later, https://github.com/ZiZc3/VLC); the video-out and pad structures are
// PS5Term's (GPL-3.0-or-later). Measured on the console in phase 0 (docs/PHASE0.md).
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
    int sceKernelReleaseDirectMemory(std::int64_t phys, std::size_t len);
    int sceKernelMapFlexibleMemory(void **addr, std::size_t len, int prot, int flags);
    int sceKernelAvailableFlexibleMemorySize(std::size_t *size);
    int sceKernelMunmap(void *addr, std::size_t len);
    int sceKernelUsleep(std::uint32_t us);
    int sceKernelSendNotificationRequest(int device, void *request, std::size_t size, int blocking);
    // system
    int sceSysmoduleLoadModule(std::uint16_t id);
    int sceSystemServiceHideSplashScreen();
    int sceSystemServiceLoadExec(const char *path, const char *const *argv);
    int sceSystemServicePowerTick();
    int sceSystemServiceParamGetInt(int param, int *value);
    int sceUserServiceInitialize(const void *params);
    int sceUserServiceGetInitialUser(std::int32_t *user);
    int sceUserServiceGetUserName(std::int32_t user, char *name, std::size_t size);
    int sceUserServiceGetLoginUserIdList(void *list);
    // video out
    int sceVideoOutOpen(std::int32_t user, std::int32_t bus, std::int32_t index, const void *param);
    int sceVideoOutSetFlipRate(std::int32_t handle, std::int32_t rate);
    int sceVideoOutSubmitFlip(std::int32_t handle, std::int32_t index, std::uint32_t mode, std::int64_t arg);
    int sceVideoOutWaitVblank(std::int32_t handle);
    // pad: the calls both consoles share are in src/pad/pad_sys.hpp; this one is the PS5's only
    int scePadSetVibrationMode(std::int32_t handle, std::int32_t mode);
    // audio
    int sceAudioOutInit();
    int sceAudioOutOpen(std::int32_t user, std::int32_t type, std::int32_t index, std::uint32_t len,
                        std::uint32_t freq, std::uint32_t param);
    int sceAudioOutOutput(std::int32_t handle, const void *buffer);
    int sceAudioOutGetPortState(std::int32_t handle, void *state);
}

// ---- video out (PS5Term) --------------------------------------------------------------------
struct VideoBuffer
{
    void *data;
    void *metadata;
    void *reserved0;
    void *reserved1;
};
struct VideoAttribute
{
    std::uint8_t reserved[80];
};
struct VideoFlipStatus
{
    std::uint64_t count;
    std::uint64_t process_time;
    std::uint64_t tsc;
    std::int64_t flip_arg;
    std::uint64_t submit_tsc;
    std::uint64_t reserved0;
    std::int32_t gc_queue_num;
    std::int32_t flip_pending_num;
    std::int32_t current_buffer;
    std::uint32_t reserved1;
    std::uint8_t spare[64]; // room in case the console's structure is larger
};
extern "C" void sceVideoOutSetBufferAttribute2(VideoAttribute *attribute, std::uint64_t format, std::uint32_t tiling,
                                               std::uint32_t width, std::uint32_t height, std::uint64_t option,
                                               std::uint32_t dcc_control, std::uint64_t dcc_clear_color);
extern "C" int sceVideoOutRegisterBuffers2(std::int32_t handle, std::int32_t set_index, std::int32_t start,
                                           VideoBuffer *buffers, std::int32_t count, VideoAttribute *attribute,
                                           std::int32_t category, void *option);
extern "C" int sceVideoOutGetFlipStatus(std::int32_t handle, VideoFlipStatus *status);

#include "vdec2.hpp" // libSceVideodec2 (shared with the PS4 build)

// ---- pad: the sample (ScePadData, 120 bytes) and the shared calls -------------------------------
#include "../pad/pad_sys.hpp" // play::PadSample is core/padmap.hpp's

namespace play::ps5
{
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
// Big buffers come from flexible memory: the app's malloc heap is small.
std::uint8_t *big_alloc(std::size_t size) noexcept;
} // namespace play::ps5
