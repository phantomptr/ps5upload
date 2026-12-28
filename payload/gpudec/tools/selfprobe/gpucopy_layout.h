/* Memory layout and checks shared by gpucopy.c and gpucopy_test.c. */
#pragma once

#include "gpucopy.h"

#define GPU_BYTES 0x100000u
#define COPY_LEN  0x4000u
#define OFF_CMD    0x00000u
#define OFF_SRC    0x10000u
#define OFF_DST_A  0x20000u
#define OFF_DST_B  0x30000u
#define OFF_MARK_A 0x80000u
#define OFF_MARK_B 0x80040u
#define MARK_A 0x41A5C3E1u
#define MARK_B 0x42B6D4F2u
#define FILL 0xEEu
#define WORD_LEN_B 18 /* length of the second copy, for sources under COPY_LEN */

static inline uint8_t src_byte(uint32_t i) {
    uint32_t x = (i + 1u) * 2654435761u;
    return (uint8_t)((x >> 24) ^ (x >> 11));
}

/* src_b = 0 copies the same source twice, the second time through the L2. */
static inline size_t layout_prepare(uint8_t *m, uint64_t gpu_base, uint64_t src_a, uint64_t src_b) {
    for (uint32_t i = 0; i < GPU_BYTES; i++) m[i] = FILL;
    for (uint32_t i = 0; i < COPY_LEN; i++) m[OFF_SRC + i] = src_byte(i);
    for (uint32_t i = 0; i < 4; i++) m[OFF_MARK_A + i] = m[OFF_MARK_B + i] = 0;
    gpucopy_t a = {src_a ? src_a : gpu_base + OFF_SRC, gpu_base + OFF_DST_A, gpu_base + OFF_MARK_A,
                   COPY_LEN, DMA_SEL_MEMORY, MARK_A};
    gpucopy_t b = {src_b ? src_b : gpu_base + OFF_SRC, gpu_base + OFF_DST_B, gpu_base + OFF_MARK_B,
                   COPY_LEN, src_b ? DMA_SEL_MEMORY : DMA_SEL_L2, MARK_B};
    return gpucopy_build((uint32_t *)(void *)(m + OFF_CMD), &a, &b);
}

/* Bytes that differ from the source. */
static inline uint32_t layout_bad(const volatile uint8_t *m, uint32_t off) {
    uint32_t bad = 0;
    for (uint32_t i = 0; i < COPY_LEN; i++) bad += m[off + i] != src_byte(i);
    return bad;
}

/* Bytes changed outside the two copies and two markers (or in the source). */
static inline uint32_t layout_stray(const volatile uint8_t *m) {
    uint32_t bad = layout_bad(m, OFF_SRC);
    for (uint32_t i = GPUCOPY_WORDS * 4; i < GPU_BYTES; i++) {
        if (i >= OFF_SRC && i < OFF_SRC + COPY_LEN) continue;
        if (i >= OFF_DST_A && i < OFF_DST_A + COPY_LEN) continue;
        if (i >= OFF_DST_B && i < OFF_DST_B + COPY_LEN) continue;
        if ((i >= OFF_MARK_A && i < OFF_MARK_A + 4) || (i >= OFF_MARK_B && i < OFF_MARK_B + 4)) continue;
        bad += m[i] != FILL;
    }
    return bad;
}

/* As above, but the second copy goes to a buffer of its own and may be larger. */
static inline size_t layout_big(uint8_t *m, uint64_t gpu_base, uint64_t control, uint64_t src, uint64_t dst, uint32_t len) {
    size_t n = layout_prepare(m, gpu_base, control, src);
    uint32_t *w = (uint32_t *)(void *)(m + OFF_CMD);
    w[WORD_LEN_B - 2] = (uint32_t)dst;
    w[WORD_LEN_B - 1] = (uint32_t)(dst >> 32);
    w[WORD_LEN_B] = len;
    return n;
}
