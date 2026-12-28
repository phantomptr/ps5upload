/* Firmware gates and result types for GPU-assisted SELF decryption on firmware 14.xx.
 *
 * The method comes from ps5-app-dumper (EchoStretch, GPL-3.0-or-later; see README credits).
 * The CPU cannot read a game's execute-only pages on 14.xx, so a companion ELF loads the
 * executables while the title runs and has the GPU copy their pages out after it closes. */
#ifndef PS5UPLOAD_GPUDEC_H
#define PS5UPLOAD_GPUDEC_H

#include <stddef.h>
#include <stdint.h>

#ifndef GPUDEC_WORK
#define GPUDEC_WORK "/data/ps5upload/gpudec"
#endif

/* Optional list for a later partial retry; absent means every executable of the game. */
#define GPUDEC_ONLY GPUDEC_WORK "/only"

/* Proven on 14.00 and 14.10; the others use the same pager table entry and GPU path but have not
 * been demonstrated as widely. 14.42 and newer are excluded: the pager address differs there. */
static inline int gpudec_proven(unsigned fw) { return fw == 0x1400u || fw == 0x1410u; }

static inline int gpudec_firmware(unsigned fw) {
    return gpudec_proven(fw) || fw == 0x1420u || fw == 0x1422u || fw == 0x1423u || fw == 0x1440u;
}

typedef struct {
    int files;       /* encrypted executables the game has */
    int good;        /* placed and matching the SHA-256 in the SELF */
    int uncheckable; /* placed; the SELF omits debug data covered by that hash */
    int unverified;  /* placed, but the digest differs for no known reason */
    int misplaced;   /* written to the dump but read back wrong */
    int encrypted;   /* executables left encrypted or otherwise unusable */
} gpudec_result_t;

static inline int gpudec_placed(const gpudec_result_t *r) {
    return r->good + r->uncheckable + r->unverified;
}

/* An original with debug data has its section table behind that data, and the SELF leaves both
 * out. The header's digest covers the original, so it cannot match; the console needs neither. */
static inline int gpudec_cut_off(uint64_t shoff, uint16_t shnum, uint16_t shentsize, uint64_t size) {
    return shnum && (shoff >= size || size - shoff < (uint64_t)shnum * shentsize);
}

/* PS4 SELF and PS5 SELF magic in host byte order, and whether a header still marks any segment
 * encrypted. A fake-signed SELF has the magic but no encrypted segment. */
static inline int gpudec_self_magic(const unsigned char *h, size_t n) {
    return n >= 4 && (!__builtin_memcmp(h, "\x4f\x15\x3d\x1d", 4) ||
                      !__builtin_memcmp(h, "\x54\x14\xf5\xee", 4));
}

static inline int gpudec_still_encrypted(const unsigned char *h, size_t n) {
    size_t segs;
    if (!gpudec_self_magic(h, n)) return 0;
    segs = n >= 32 ? (size_t)(h[24] | h[25] << 8) : 0;
    if (!segs || segs > (n - 32) / 32) return 1;
    for (size_t i = 0; i < segs; i++)
        if (h[32 + i * 32] & 2) return 1;
    return 0;
}

#endif /* PS5UPLOAD_GPUDEC_H */
