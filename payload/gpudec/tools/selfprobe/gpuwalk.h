/* Looks an address up in the GPU's page tables, reading only.
   Entry bits: Linux amdgpu_vm.h (GFX10). Table layout as documented for 14.x by
   mja00/galberik-userland: 2 MiB per last-level table, 64 KiB leaves at +0 and,
   where a 64 KiB entry says so, 8 KiB leaves at +0x800. */
#pragma once
#include <stddef.h>
#include <stdint.h>

#define GPTE_VALID 1ull
#define GPTE_READ  (1ull << 5)
#define GPDE_LEAF  (1ull << 54)
#define GPTE_MORE  (1ull << 56)
#define GPU_ADDR   0x0000FFFFFFFFF000ull
#define GPU_NEXT   0x0000FFFFFFFFFFC0ull
#define GPU_PHYS_END 0x1000000000ull

typedef int (*gpu_read_fn)(uint64_t addr, uint64_t *out); /* 0 on success */
typedef struct { uint64_t entry[5], phys; int levels, shift; } gpuwalk_t;

/* 0: found and readable by the GPU. 1: not mapped. -1: tables not understood. */
static inline int gpu_walk(gpu_read_fn rd, uint64_t dmap, uint64_t root, uint64_t va, gpuwalk_t *w) {
    uint64_t t = root, e;
    *w = (gpuwalk_t){0};
    for (int shift = 39; shift >= 21; shift -= 9) {
        if (rd(t + ((va >> shift) & 511) * 8, &e)) return -1;
        w->entry[w->levels++] = e;
        if (!(e & GPTE_VALID)) return 1;
        if (e & GPDE_LEAF) { w->shift = shift; goto leaf; }
        if ((e & GPU_NEXT) == 0 || (e & GPU_NEXT) >= GPU_PHYS_END) return -1;
        t = dmap + (e & GPU_NEXT);
    }
    if (rd(t + ((va >> 16) & 31) * 8, &e)) return -1;
    w->entry[w->levels++] = e;
    if (!(e & GPTE_VALID)) return 1;
    w->shift = 16;
    if (e & GPTE_MORE) {
        if (rd(t + 0x800 + ((va >> 13) & 255) * 8, &e)) return -1;
        w->entry[w->levels++] = e;
        if (!(e & GPTE_VALID)) return 1;
        w->shift = 13;
    }
leaf:;
    uint64_t in = (1ull << w->shift) - 1;
    w->phys = (e & GPU_ADDR & ~in) | (va & in);
    /* 4 KiB aligned frames inside an 8 KiB leaf would make the line above wrong */
    if (w->shift == 13 && (e & 0x1000)) return -1;
    if (w->phys >= GPU_PHYS_END) return -1;
    return e & GPTE_READ ? 0 : 1;
}
