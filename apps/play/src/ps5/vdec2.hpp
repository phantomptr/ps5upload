// PS5Upload Play - libSceVideodec2's structures and calls, as the PS5 VLC port's
// ps5/modules/ps5vdec.c (GPL-2.0-or-later, https://github.com/ZiZc3/VLC) found them. The PS5 build
// (sys.hpp) and the PS4 build (src/ps4/sys4.hpp) both use them: the PS4's libSceVideodec2 takes the
// same structures (the sizes the PS4 emulator shadPS4 checks match; not yet run on a PS4).
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstddef>
#include <cstdint>

// ---- libSceVideodec2 (layouts as the VLC port found them) ---------------------------------
enum : std::uint32_t
{
    kCodecAvc = 1,
    kCodecHevc = 974921,
};
struct VdecConfig
{
    std::uint64_t this_size;
    std::uint32_t resource_type;
    std::uint32_t codec_type;
    std::uint32_t profile;
    std::uint32_t max_level;
    std::int32_t max_frame_width;
    std::int32_t max_frame_height;
    std::int32_t max_dpb_frame_count;
    std::uint32_t decode_pipeline_depth;
    void *compute_queue;
    std::uint64_t cpu_affinity_mask;
    std::int32_t cpu_thread_priority;
    bool optimize_progressive_video;
    bool check_memory_type;
    std::uint8_t reserved0;
    std::uint8_t reserved1;
    void *extra_config_info;
};
struct VdecMemory
{
    std::uint64_t this_size;
    std::uint64_t cpu_memory_size;
    void *cpu_memory;
    std::uint64_t gpu_memory_size;
    void *gpu_memory;
    std::uint64_t cpu_gpu_memory_size;
    void *cpu_gpu_memory;
    std::uint64_t max_frame_buffer_size;
    std::uint32_t frame_buffer_alignment;
    std::uint32_t reserved0;
};
struct VdecInput
{
    std::uint64_t this_size;
    void *au_data;
    std::uint64_t au_size;
    std::uint64_t pts_data;
    std::uint64_t dts_data;
    std::uint64_t attached_data;
};
struct VdecOutput
{
    std::uint64_t this_size;
    bool is_valid;
    bool is_error_frame;
    std::uint8_t picture_count;
    std::uint32_t codec_type;
    std::uint32_t frame_width;
    std::uint32_t frame_pitch;
    std::uint32_t frame_height;
    void *frame_buffer;
    std::uint64_t frame_buffer_size;
    std::uint32_t frame_format;
    std::uint32_t frame_pitch_in_bytes;
};
struct VdecFrameBuffer
{
    std::uint64_t this_size;
    void *frame_buffer;
    std::uint64_t frame_buffer_size;
    bool is_accepted;
};
struct VdecComputeMemory
{
    std::uint64_t this_size;
    std::uint64_t cpu_gpu_memory_size;
    void *cpu_gpu_memory;
};
struct VdecComputeConfig
{
    std::uint64_t this_size;
    std::uint16_t compute_pipe_id;
    std::uint16_t compute_queue_id;
    bool check_memory_type;
    std::uint8_t reserved0;
    std::uint16_t reserved1;
};
static_assert(sizeof(VdecConfig) == 0x48);
static_assert(sizeof(VdecMemory) == 0x48);
static_assert(sizeof(VdecInput) == 0x30);
static_assert(sizeof(VdecOutput) == 0x38);
static_assert(sizeof(VdecFrameBuffer) == 0x20);
static_assert(sizeof(VdecComputeMemory) == 0x18);
static_assert(sizeof(VdecComputeConfig) == 0x10);
extern "C"
{
    int sceVideodec2QueryComputeMemoryInfo(VdecComputeMemory *info);
    int sceVideodec2AllocateComputeQueue(const VdecComputeConfig *config, const VdecComputeMemory *memory,
                                         void **queue);
    int sceVideodec2ReleaseComputeQueue(void *compute_queue);
    int sceVideodec2QueryDecoderMemoryInfo(const VdecConfig *config, VdecMemory *memory);
    int sceVideodec2CreateDecoder(const VdecConfig *config, const VdecMemory *memory, void **decoder);
    int sceVideodec2DeleteDecoder(void *decoder);
    int sceVideodec2Decode(void *decoder, const VdecInput *input, VdecFrameBuffer *frame, VdecOutput *output);
    int sceVideodec2Flush(void *decoder, VdecFrameBuffer *frame, VdecOutput *output);
    int sceVideodec2Reset(void *decoder);
}
