/* Builds the GPU command list used by gpucopy.c. No console headers, so the
   same code is checked on a PC by gpucopy_test.c.

   Packet layouts: Linux drivers/gpu/drm/amd/amdgpu/nvd.h (PACKET3_DMA_DATA,
   PACKET3_WRITE_DATA). */
#pragma once

#include <stddef.h>
#include <stdint.h>

#define PM4_TYPE3(op, body) (0xC0000000u | (((uint32_t)(body) - 1u) << 16) | ((uint32_t)(op) << 8))
#define PM4_NOP        0x10
#define PM4_WRITE_DATA 0x37
#define PM4_DMA_DATA   0x50

#define DMA_SEL_MEMORY 0u /* straight to memory */
#define DMA_SEL_L2     3u /* through the GPU's L2 cache */
#define DMA_MAX_BYTES  0x3FFFFFFu

#define GPUCOPY_WORDS 26

static inline size_t pm4_copy(uint32_t *w, uint64_t dst, uint64_t src, uint32_t len, uint32_t sel) {
    w[0] = PM4_TYPE3(PM4_DMA_DATA, 6);
    w[1] = (1u << 31) | (sel << 29) | (sel << 20); /* CP_SYNC: finish before the next packet */
    w[2] = (uint32_t)src;
    w[3] = (uint32_t)(src >> 32);
    w[4] = (uint32_t)dst;
    w[5] = (uint32_t)(dst >> 32);
    w[6] = len & DMA_MAX_BYTES;
    return 7;
}

static inline size_t pm4_write32(uint32_t *w, uint64_t dst, uint32_t value) {
    w[0] = PM4_TYPE3(PM4_WRITE_DATA, 4);
    w[1] = (5u << 8) | (1u << 20); /* memory, wait for the write to land */
    w[2] = (uint32_t)dst;
    w[3] = (uint32_t)(dst >> 32);
    w[4] = value;
    return 5;
}

static inline size_t pm4_nop(uint32_t *w) {
    w[0] = PM4_TYPE3(PM4_NOP, 1);
    w[1] = 0;
    return 2;
}

typedef struct { uint64_t src, dst, mark; uint32_t len, sel, val; } gpucopy_t;

/* copy A, marker A, copy B, marker B, padding */
static inline size_t gpucopy_build(uint32_t *w, const gpucopy_t *a, const gpucopy_t *b) {
    size_t n = 0;
    n += pm4_copy(w + n, a->dst, a->src, a->len, a->sel);
    n += pm4_write32(w + n, a->mark, a->val);
    n += pm4_copy(w + n, b->dst, b->src, b->len, b->sel);
    n += pm4_write32(w + n, b->mark, b->val);
    n += pm4_nop(w + n);
    return n;
}
