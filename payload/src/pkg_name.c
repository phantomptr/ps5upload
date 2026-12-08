/* See include/pkg_name.h. A port of engine/crates/ps5upload-fpkg/src/pkg_name.rs (PS5 packages):
 * the same reads, the same checks in the same order, the same refusals, with the container read
 * through a small overlay instead of whole (a big game's container carries ~100 MiB of image
 * digests, which the helper must not hold). Runs on web workers (256 KiB stacks): every buffer of
 * any size is on the heap. */
#include "pkg_name.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "pkg_info.h"

#define BLOCK 0x10000ull
#define SIG_AT 0x1000u
#define MOD_LEN 384u
#define HDR_REGION (SIG_AT + MOD_LEN)
#define CNT_HEAD 0x1000u
#define CNT_MAX_ENTRIES 4096u
#define CNT_MAX_BYTES (1ull << 30)
#define ENCRYPTED 0x80000000u
#define MAX_PARAM (1u << 20)
#define MAX_TABLE (4u << 20)
#define MAX_MANIFEST (64ull << 20)
#define MAX_CRC_TABLE (64ull << 20)
#define MAX_CD (16u << 20)
#define MAX_JSON_DEPTH 64
#define HASH_CHUNK (64u * 1024u)

#define ID_DIGESTS 0x0001u
#define ID_ENTRY_KEYS 0x0010u
#define ID_IMAGE_KEY 0x0020u
#define ID_GENERAL 0x0080u
#define ID_METAS 0x0100u
#define ID_PARAM_JSON 0x2000u

static void say(char *err, size_t cap, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
static void say(char *err, size_t cap, const char *fmt, ...) {
    va_list ap;
    if (!err || !cap) return;
    va_start(ap, fmt);
    vsnprintf(err, cap, fmt, ap);
    va_end(ap);
}

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static uint64_t be64(const uint8_t *p) { return (uint64_t)be32(p) << 32 | be32(p + 4); }
static uint16_t le16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t le32(const uint8_t *p) { return (uint32_t)le16(p) | (uint32_t)le16(p + 2) << 16; }
static uint64_t le64(const uint8_t *p) { return (uint64_t)le32(p) | (uint64_t)le32(p + 4) << 32; }
static void put_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}
static void put_le64(uint8_t *p, uint64_t v) {
    put_le32(p, (uint32_t)v);
    put_le32(p + 4, (uint32_t)(v >> 32));
}

/* ---- SHA3-256 ---- */

typedef struct {
    uint64_t s[25];
    size_t n;
} sha3_t;

#define ROTL64(x, y) (((x) << (y)) | ((x) >> (64 - (y))))

static void keccakf(uint64_t st[25]) {
    static const uint64_t rc[24] = {
        0x0000000000000001ull, 0x0000000000008082ull, 0x800000000000808aull, 0x8000000080008000ull,
        0x000000000000808bull, 0x0000000080000001ull, 0x8000000080008081ull, 0x8000000000008009ull,
        0x000000000000008aull, 0x0000000000000088ull, 0x0000000080008009ull, 0x000000008000000aull,
        0x000000008000808bull, 0x800000000000008bull, 0x8000000000008089ull, 0x8000000000008003ull,
        0x8000000000008002ull, 0x8000000000000080ull, 0x000000000000800aull, 0x800000008000000aull,
        0x8000000080008081ull, 0x8000000000008080ull, 0x0000000080000001ull, 0x8000000080008008ull,
    };
    static const int rotc[24] = { 1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44 };
    static const int piln[24] = { 10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1 };
    uint64_t bc[5], t;
    int r, i, j;
    for (r = 0; r < 24; r++) {
        for (i = 0; i < 5; i++) bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
        for (i = 0; i < 5; i++) {
            t = bc[(i + 4) % 5] ^ ROTL64(bc[(i + 1) % 5], 1);
            for (j = 0; j < 25; j += 5) st[j + i] ^= t;
        }
        t = st[1];
        for (i = 0; i < 24; i++) {
            j = piln[i];
            bc[0] = st[j];
            st[j] = ROTL64(t, rotc[i]);
            t = bc[0];
        }
        for (j = 0; j < 25; j += 5) {
            for (i = 0; i < 5; i++) bc[i] = st[j + i];
            for (i = 0; i < 5; i++) st[j + i] ^= (~bc[(i + 1) % 5]) & bc[(i + 2) % 5];
        }
        st[0] ^= rc[r];
    }
}

#define SHA3_RATE 136u

static void sha3_init(sha3_t *h) { memset(h, 0, sizeof *h); }

static void sha3_update(sha3_t *h, const void *data, size_t n) {
    const uint8_t *p = data;
    size_t i;
    for (i = 0; i < n; i++) {
        h->s[h->n / 8] ^= (uint64_t)p[i] << (8 * (h->n % 8));
        if (++h->n == SHA3_RATE) {
            keccakf(h->s);
            h->n = 0;
        }
    }
}

static void sha3_final(sha3_t *h, uint8_t out[32]) {
    int i;
    h->s[h->n / 8] ^= (uint64_t)0x06 << (8 * (h->n % 8));
    h->s[(SHA3_RATE - 1) / 8] ^= (uint64_t)0x80 << (8 * ((SHA3_RATE - 1) % 8));
    keccakf(h->s);
    for (i = 0; i < 32; i++) out[i] = (uint8_t)(h->s[i / 8] >> (8 * (i % 8)));
}

void pkg_name_sha3(const void *data, size_t n, uint8_t out[32]) {
    sha3_t h;
    sha3_init(&h);
    sha3_update(&h, data, n);
    sha3_final(&h, out);
}

/* ---- CRC-32C (playgo-chunk.crc) and CRC-32 (the ZIP's) ---- */

static uint32_t g_crc32c[256], g_crc32[256];
static pthread_once_t g_crc_once = PTHREAD_ONCE_INIT;

static void crc_tables(void) {
    uint32_t i, c, d;
    int k;
    for (i = 0; i < 256; i++) {
        c = i;
        d = i;
        for (k = 0; k < 8; k++) {
            c = c & 1 ? (c >> 1) ^ 0x82F63B78u : c >> 1;
            d = d & 1 ? (d >> 1) ^ 0xEDB88320u : d >> 1;
        }
        g_crc32c[i] = c;
        g_crc32[i] = d;
    }
}

uint32_t pkg_name_crc32c(uint32_t crc, const void *data, size_t n) {
    const uint8_t *p = data;
    pthread_once(&g_crc_once, crc_tables);
    crc = ~crc;
    while (n--) crc = g_crc32c[(crc ^ *p++) & 0xFF] ^ (crc >> 8);
    return ~crc;
}

uint32_t pkg_name_crc32(uint32_t crc, const void *data, size_t n) {
    const uint8_t *p = data;
    pthread_once(&g_crc_once, crc_tables);
    crc = ~crc;
    while (n--) crc = g_crc32[(crc ^ *p++) & 0xFF] ^ (crc >> 8);
    return ~crc;
}

/* ---- RSA: PKCS#1 v1.5 encryption under the metadata modulus (fpkg rsa.rs, keys.rs) ---- */

static const uint8_t METADATA_MODULUS[MOD_LEN] = {
    0xab, 0x1d, 0xbd, 0x43, 0x39, 0x49, 0x33, 0x16, 0xa3, 0x5c, 0x40, 0x4e, 0x2c, 0x22, 0x97, 0xb8,
    0x33, 0x68, 0x5c, 0x1a, 0xd3, 0x54, 0xe8, 0xc5, 0xba, 0x78, 0x88, 0xd1, 0xb0, 0xfa, 0xf2, 0x5a,
    0x8f, 0x14, 0xaa, 0x06, 0x52, 0x8f, 0xa4, 0x65, 0x86, 0x6e, 0xd4, 0x23, 0x03, 0xd3, 0x00, 0x91,
    0x0b, 0xd9, 0xd8, 0x41, 0x01, 0xfe, 0x54, 0xc1, 0x2b, 0xfc, 0x4f, 0x7f, 0x9c, 0x3a, 0x7a, 0xc9,
    0x13, 0x33, 0xfd, 0x2c, 0xdc, 0xcb, 0x14, 0x00, 0x76, 0x1a, 0xde, 0x5c, 0x2e, 0xbc, 0xa0, 0x11,
    0x6d, 0x8c, 0x30, 0x4b, 0x8b, 0x47, 0xf3, 0x3c, 0x41, 0x37, 0x72, 0x84, 0x9e, 0x9e, 0x1d, 0x18,
    0x3b, 0x4d, 0x7b, 0xbc, 0x99, 0x4c, 0x37, 0xed, 0x78, 0x87, 0xd4, 0x86, 0x94, 0x23, 0x4b, 0x71,
    0xac, 0xcb, 0x4d, 0xb9, 0x50, 0x70, 0x33, 0x66, 0x18, 0x97, 0x6e, 0xd6, 0x7b, 0x1c, 0x40, 0x1a,
    0x21, 0x13, 0xd4, 0x39, 0x88, 0x03, 0x40, 0x49, 0x9f, 0x65, 0x6b, 0x7a, 0xee, 0xb3, 0x86, 0xc0,
    0x67, 0x98, 0xc2, 0xd1, 0x44, 0xeb, 0xb5, 0x84, 0xb5, 0x65, 0x7b, 0x28, 0xe2, 0x90, 0x94, 0x49,
    0x31, 0x79, 0x9b, 0x0b, 0x09, 0xb2, 0x71, 0xa1, 0xd9, 0x37, 0x0b, 0xfe, 0x4f, 0x84, 0xba, 0xcc,
    0x78, 0xea, 0x3c, 0x91, 0x7d, 0x30, 0x0d, 0x53, 0xd5, 0xc5, 0x6a, 0x34, 0x0b, 0x2b, 0x07, 0x56,
    0x08, 0x0f, 0x28, 0x32, 0x53, 0x63, 0xeb, 0x9b, 0xc8, 0x4e, 0xb9, 0x1d, 0x70, 0x46, 0x8e, 0xef,
    0x8b, 0xd4, 0xab, 0x30, 0x2f, 0x13, 0xf3, 0x00, 0x41, 0x70, 0x95, 0x79, 0xca, 0xa5, 0x4e, 0x8b,
    0xd7, 0x64, 0x23, 0x56, 0xec, 0x85, 0x23, 0x0a, 0x15, 0x14, 0xe0, 0x06, 0x67, 0x56, 0x84, 0x23,
    0x08, 0x1d, 0x64, 0x39, 0x96, 0x88, 0x33, 0xa5, 0x1c, 0x5b, 0x2f, 0xc7, 0xb6, 0xef, 0x00, 0x62,
    0x3f, 0xb7, 0x25, 0x89, 0x9a, 0x29, 0x67, 0xcb, 0xc1, 0x4c, 0xee, 0xae, 0xfe, 0x87, 0x47, 0x28,
    0x02, 0x95, 0xa3, 0x1c, 0x90, 0x89, 0x59, 0xb3, 0x7e, 0xce, 0xb0, 0x06, 0x41, 0x82, 0xc5, 0x33,
    0x66, 0x4d, 0xed, 0x63, 0x55, 0xff, 0x31, 0x3c, 0xf8, 0x2a, 0x89, 0x1a, 0x42, 0xdc, 0x88, 0x65,
    0x5f, 0xdd, 0xfe, 0x71, 0xe6, 0x50, 0xe5, 0x1b, 0x14, 0x90, 0xa8, 0x88, 0xce, 0x38, 0xd6, 0xfb,
    0x85, 0x0e, 0x20, 0xd1, 0x24, 0x08, 0xcd, 0xb0, 0xf0, 0xef, 0xab, 0x2f, 0xf1, 0x9f, 0x9a, 0x95,
    0x80, 0x2d, 0x43, 0x75, 0x60, 0xc0, 0xc9, 0x86, 0xc5, 0xf2, 0xcb, 0xb2, 0x0e, 0x2b, 0x89, 0x7f,
    0x6b, 0xcb, 0x67, 0xa5, 0x65, 0x7b, 0x47, 0x24, 0xdb, 0xda, 0x2c, 0xb3, 0x8f, 0xe2, 0x3d, 0x73,
    0x8c, 0xf2, 0x6f, 0x8c, 0xc0, 0x6e, 0x0f, 0x12, 0x21, 0xfe, 0x74, 0x0d, 0x0e, 0x36, 0x81, 0x71,
};

#define LIMBS (MOD_LEN / 4)

static void limbs_from_be(const uint8_t *b, uint32_t out[LIMBS]) {
    size_t i;
    for (i = 0; i < LIMBS; i++) out[i] = be32(b + MOD_LEN - 4 * (i + 1));
}

static int limbs_cmp(const uint32_t *a, const uint32_t *b) {
    int i;
    for (i = (int)LIMBS - 1; i >= 0; i--)
        if (a[i] != b[i]) return a[i] < b[i] ? -1 : 1;
    return 0;
}

static void limbs_sub(uint32_t *a, const uint32_t *b) {
    uint64_t borrow = 0;
    size_t i;
    for (i = 0; i < LIMBS; i++) {
        uint64_t d = (uint64_t)a[i] - b[i] - borrow;
        a[i] = (uint32_t)d;
        borrow = (d >> 63) & 1;
    }
}

/* out = a + b mod n (a, b < n). out may be a or b. */
static void limbs_add_mod(uint32_t *out, const uint32_t *a, const uint32_t *b, const uint32_t *n) {
    uint64_t carry = 0;
    size_t i;
    for (i = 0; i < LIMBS; i++) {
        uint64_t s = (uint64_t)a[i] + b[i] + carry;
        out[i] = (uint32_t)s;
        carry = s >> 32;
    }
    if (carry || limbs_cmp(out, n) >= 0) limbs_sub(out, n);
}

/* out = a * b mod n, by double-and-add over the bits of b. */
static void limbs_mul_mod(uint32_t *out, const uint32_t *a, const uint32_t *b, const uint32_t *n) {
    uint32_t acc[LIMBS];
    int i, bit;
    memset(acc, 0, sizeof acc);
    for (i = (int)LIMBS - 1; i >= 0; i--)
        for (bit = 31; bit >= 0; bit--) {
            limbs_add_mod(acc, acc, acc, n);
            if ((b[i] >> bit) & 1) limbs_add_mod(acc, acc, a, n);
        }
    memcpy(out, acc, sizeof acc);
}

void pkg_name_rsa_metadata(const uint8_t *msg, size_t n, uint8_t out[384]) {
    uint8_t block[MOD_LEN];
    uint32_t m[LIMBS], nn[LIMBS], acc[LIMBS];
    const uint32_t e = 65537;
    int bit;
    size_t i;
    if (n + 11 > MOD_LEN) n = MOD_LEN - 11;
    memset(block, 0, sizeof block);
    block[1] = 0x02;
    for (i = 2; i < MOD_LEN - n - 1; i++) block[i] = 0xFF;
    memcpy(block + MOD_LEN - n, msg, n);
    limbs_from_be(block, m);
    limbs_from_be(METADATA_MODULUS, nn);
    memset(acc, 0, sizeof acc);
    acc[0] = 1;
    for (bit = 16; bit >= 0; bit--) {
        limbs_mul_mod(acc, acc, acc, nn);
        if ((e >> bit) & 1) limbs_mul_mod(acc, acc, m, nn);
    }
    for (i = 0; i < LIMBS; i++) {
        uint8_t *p = out + MOD_LEN - 4 * (i + 1);
        p[0] = (uint8_t)(acc[i] >> 24);
        p[1] = (uint8_t)(acc[i] >> 16);
        p[2] = (uint8_t)(acc[i] >> 8);
        p[3] = (uint8_t)acc[i];
    }
}

/* ---- the file ---- */

static int rd_fd(int fd, uint64_t off, void *buf, size_t len) {
    size_t got = 0;
    while (got < len) {
        ssize_t k = pread(fd, (char *)buf + got, len - got, (off_t)(off + got));
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return -1;
        got += (size_t)k;
    }
    return 0;
}

/* The package through its reader: refused past its end. */
static int rd(const pkg_name_src_t *src, uint64_t off, void *buf, size_t len) {
    if (off > src->len || len > src->len - off) return -1;
    return len ? src->read(src->ctx, off, buf, len) : 0;
}

static int wr(int fd, uint64_t off, const void *buf, size_t len) {
    size_t put = 0;
    while (put < len) {
        ssize_t k = pwrite(fd, (const char *)buf + put, len - put, (off_t)(off + put));
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return -1;
        put += (size_t)k;
    }
    return 0;
}

/* A read of `len` at `off`, refused past the end before anything is allocated. NULL on failure. */
static uint8_t *read_alloc(const pkg_name_src_t *src, uint64_t flen, uint64_t off, uint64_t len) {
    uint8_t *b;
    if (off > flen || len > flen - off || len > (64ull << 20) + 0x10000) return NULL;
    b = malloc(len ? (size_t)len : 1);
    if (!b) return NULL;
    if (len && rd(src, off, b, (size_t)len) != 0) {
        free(b);
        return NULL;
    }
    return b;
}

/* ---- the container, through an overlay ---- */

typedef struct {
    uint32_t id, flags1, off, size;
} ent_t;

/* A working copy of part of the container: what a rename changes is changed here, and every read
 * of the container sees it. */
typedef struct {
    uint64_t at;
    uint32_t len;
    uint8_t *b;
} reg_t;

enum { R_HEAD, R_PARAM, R_TABLE, R_GENERAL, R_COUNT };

typedef struct {
    const pkg_name_src_t *src;
    uint64_t flen, base, end;
    ent_t *e;
    uint32_t ne;
    uint64_t body_off, body_size;
    char content_id[40];
    reg_t r[R_COUNT];
} cnt_t;

static void cnt_free(cnt_t *c) {
    int i;
    free(c->e);
    for (i = 0; i < R_COUNT; i++) free(c->r[i].b);
    memset(c, 0, sizeof *c);
}

static const ent_t *cnt_entry(const cnt_t *c, uint32_t id) {
    uint32_t i;
    for (i = 0; i < c->ne; i++)
        if (c->e[i].id == id) return &c->e[i];
    return NULL;
}

static int cnt_index(const cnt_t *c, uint32_t id) {
    uint32_t i;
    for (i = 0; i < c->ne; i++)
        if (c->e[i].id == id) return (int)i;
    return -1;
}

/* The container's bytes [off, off+len) as they stand (the file under the working copies). */
static int cnt_read(const cnt_t *c, uint64_t off, void *buf, size_t len) {
    int i;
    if (off > c->end || len > c->end - off) return -1;
    if (len && rd(c->src, c->base + off, buf, len) != 0) return -1;
    for (i = 0; i < R_COUNT; i++) {
        const reg_t *r = &c->r[i];
        uint64_t from, to;
        if (!r->b || r->at >= off + len || r->at + r->len <= off) continue;
        from = r->at > off ? r->at : off;
        to = r->at + r->len < off + len ? r->at + r->len : off + len;
        memcpy((uint8_t *)buf + (from - off), r->b + (from - r->at), (size_t)(to - from));
    }
    return 0;
}

static int cnt_hash(const cnt_t *c, sha3_t *h, uint64_t off, uint64_t len) {
    uint8_t *buf = malloc(HASH_CHUNK);
    int rc = 0;
    if (!buf) return -1;
    while (len && rc == 0) {
        size_t k = len < HASH_CHUNK ? (size_t)len : HASH_CHUNK;
        rc = cnt_read(c, off, buf, k);
        if (rc == 0) sha3_update(h, buf, k);
        off += k;
        len -= k;
    }
    free(buf);
    return rc;
}

/* SHA3 of the container's [off, off+len): 0, or -1 when out of range. */
static int cnt_sha3(const cnt_t *c, uint64_t off, uint64_t len, uint8_t out[32]) {
    sha3_t h;
    sha3_init(&h);
    if (off > c->end || len > c->end - off || cnt_hash(c, &h, off, len) != 0) return -1;
    sha3_final(&h, out);
    return 0;
}

static int entry_sha3(const cnt_t *c, uint32_t id, uint8_t out[32]) {
    const ent_t *e = cnt_entry(c, id);
    return e ? cnt_sha3(c, e->off, e->size, out) : -1;
}

/* An entry's slot in the digest table (container offset), or -1. */
static int64_t table_slot(const cnt_t *c, uint32_t id) {
    const ent_t *t = cnt_entry(c, ID_DIGESTS);
    int i = cnt_index(c, id);
    if (!t || i < 0 || (uint64_t)(i + 1) * 32 > t->size) return -1;
    return (int64_t)t->off + i * 32;
}

/* The general digests' param slot (the sixth), or -1. */
static int64_t ps5_param_slot(const cnt_t *c) {
    const ent_t *g = cnt_entry(c, ID_GENERAL);
    if (!g || 0x20 + 6 * 32 > g->size) return -1;
    return (int64_t)g->off + 0x20 + 5 * 32;
}

static int slot_is(const cnt_t *c, int64_t at, const uint8_t want[32]) {
    uint8_t held[32];
    return at >= 0 && cnt_read(c, (uint64_t)at, held, 32) == 0 && memcmp(held, want, 32) == 0;
}

static int set_slot(cnt_t *c, int64_t at, const uint8_t v[32]) {
    int i;
    if (at < 0) return -1;
    for (i = 0; i < R_COUNT; i++) {
        reg_t *r = &c->r[i];
        if (r->b && (uint64_t)at >= r->at && (uint64_t)at + 32 <= r->at + r->len) {
            memcpy(r->b + ((uint64_t)at - r->at), v, 32);
            return 0;
        }
    }
    return -1;
}

static uint8_t *head(cnt_t *c) { return c->r[R_HEAD].b; }

/* CNT+0x100's input: the region from the body's start that the header sizes at 0x1C. */
static int ps5_rollup(const cnt_t *c, uint8_t out[32]) {
    const uint8_t *h = c->r[R_HEAD].b;
    return cnt_sha3(c, be64(h + 0x20), be32(h + 0x1C), out);
}

/* CNT+0x120's input: the keys, the image key, the general digests and the first rows of the entry
 * table (as many as the header counts at 0x14). */
static int second_rollup(const cnt_t *c, uint8_t out[32]) {
    static const uint32_t ids[3] = { ID_ENTRY_KEYS, ID_IMAGE_KEY, ID_GENERAL };
    const uint8_t *h = c->r[R_HEAD].b;
    uint64_t rows = (uint64_t)(h[0x14] << 8 | h[0x15]) * 32;
    const ent_t *m = cnt_entry(c, ID_METAS);
    sha3_t s;
    int i;
    sha3_init(&s);
    for (i = 0; i < 3; i++) {
        const ent_t *e = cnt_entry(c, ids[i]);
        if (!e || cnt_hash(c, &s, e->off, e->size) != 0) return -1;
    }
    if (!m || m->off > c->end || rows > c->end - m->off || cnt_hash(c, &s, m->off, rows) != 0) return -1;
    sha3_final(&s, out);
    return 0;
}

/* Whether every digest a rename recomputes holds in the container as it is (the proof that these
 * formulas are this package's). NULL, or the name of the first that does not. */
static const char *ps5_holds(const cnt_t *c) {
    uint8_t param[32], general[32], d[32];
    const uint8_t *h = c->r[R_HEAD].b;
    int have_param = entry_sha3(c, ID_PARAM_JSON, param) == 0;
    int have_general = entry_sha3(c, ID_GENERAL, general) == 0;
    if (!have_param || !slot_is(c, table_slot(c, ID_PARAM_JSON), param)) return "param.json's entry digest";
    if (!have_general || !slot_is(c, table_slot(c, ID_GENERAL), general)) return "the general digests' entry digest";
    if (!slot_is(c, ps5_param_slot(c), param)) return "the general digests' param slot";
    if (ps5_rollup(c, d) != 0 || memcmp(d, h + 0x100, 32) != 0) return "the header rollup digest";
    if (second_rollup(c, d) != 0 || memcmp(d, h + 0x120, 32) != 0) return "the second rollup digest";
    if (entry_sha3(c, ID_DIGESTS, d) != 0 || memcmp(d, h + 0x140, 32) != 0) return "the digest table's digest";
    if (cnt_sha3(c, c->body_off, c->body_size, d) != 0 || memcmp(d, h + 0x160, 32) != 0) return "the body digest";
    if (cnt_sha3(c, 0, 0xFE0, d) != 0 || memcmp(d, h + 0xFE0, 32) != 0) return "the package digest";
    return NULL;
}

/* Loads a working copy of [at, at+len) as region i. -1 when it overlaps another (never in a real
 * package: refused rather than handled). */
static int cnt_region(cnt_t *c, int i, uint64_t at, uint32_t len) {
    int k;
    if (len > MAX_TABLE) return -1; /* the largest region a rename loads; callers check it first too */
    for (k = 0; k < R_COUNT; k++)
        if (c->r[k].b && at < c->r[k].at + c->r[k].len && c->r[k].at < at + len) return -1;
    c->r[i].b = malloc(len ? len : 1);
    if (!c->r[i].b) return -1;
    if (len && rd(c->src, c->base + at, c->r[i].b, len) != 0) {
        free(c->r[i].b);
        c->r[i].b = NULL;
        return -1;
    }
    c->r[i].at = at;
    c->r[i].len = len;
    return 0;
}

/* The container at `base` (cnt.rs read): its header, entry table and extent. */
static int cnt_load(const pkg_name_src_t *src, uint64_t flen, uint64_t base, cnt_t *c, char *err, size_t cap) {
    uint8_t *h0 = malloc(CNT_HEAD), *rows = NULL;
    uint32_t count, table, i;
    uint64_t end, body_end;
    memset(c, 0, sizeof *c);
    c->src = src;
    c->flen = flen;
    c->base = base;
    if (!h0) return PKG_NAME_ERR_READ;
    if (base > flen || CNT_HEAD > flen - base || rd(src, base, h0, CNT_HEAD) != 0) {
        say(err, cap, "the package is shorter than its container");
        free(h0);
        return PKG_NAME_ERR_READ;
    }
    if (be32(h0) != 0x7F434E54u) {
        say(err, cap, "embedded CNT magic mismatch");
        free(h0);
        return PKG_NAME_ERR_READ;
    }
    count = be32(h0 + 0x10);
    table = be32(h0 + 0x18);
    if (count > CNT_MAX_ENTRIES) {
        say(err, cap, "CNT claims %u entries (at most %u accepted)", count, CNT_MAX_ENTRIES);
        free(h0);
        return PKG_NAME_ERR_READ;
    }
    body_end = be64(h0 + 0x20) + be64(h0 + 0x28);
    if (body_end < be64(h0 + 0x20)) {
        say(err, cap, "CNT body region overflows");
        free(h0);
        return PKG_NAME_ERR_READ;
    }
    rows = malloc((size_t)count * 32 + 1);
    if (!rows || (uint64_t)table + (uint64_t)count * 32 > flen - base ||
        (count && rd(src, base + table, rows, (size_t)count * 32) != 0)) {
        say(err, cap, "the container's entry table can't be read");
        free(rows);
        free(h0);
        return PKG_NAME_ERR_READ;
    }
    end = (uint64_t)table + (uint64_t)count * 32;
    if (body_end > end) end = body_end;
    c->e = calloc(count ? count : 1, sizeof *c->e);
    if (!c->e) {
        free(rows);
        free(h0);
        return PKG_NAME_ERR_READ;
    }
    for (i = 0; i < count; i++) {
        const uint8_t *r = rows + (size_t)i * 32;
        c->e[i].id = be32(r);
        c->e[i].flags1 = be32(r + 8);
        c->e[i].off = be32(r + 16);
        c->e[i].size = be32(r + 20);
        if ((uint64_t)c->e[i].off + c->e[i].size > end) end = (uint64_t)c->e[i].off + c->e[i].size;
    }
    c->ne = count;
    free(rows);
    if (end < CNT_HEAD) end = CNT_HEAD;
    if (end > CNT_MAX_BYTES) {
        say(err, cap, "CNT claims %llu bytes (at most %llu accepted)", (unsigned long long)end,
            (unsigned long long)CNT_MAX_BYTES);
        free(h0);
        cnt_free(c);
        return PKG_NAME_ERR_READ;
    }
    if (end > flen - base) {
        say(err, cap, "the package ends inside its container");
        free(h0);
        cnt_free(c);
        return PKG_NAME_ERR_READ;
    }
    c->end = end;
    c->body_off = be64(h0 + 0x20);
    c->body_size = be64(h0 + 0x28);
    memcpy(c->content_id, h0 + 0x40, 0x24);
    c->content_id[0x24] = '\0';
    free(h0);
    /* The header and its signature, as one working copy. */
    if (cnt_region(c, R_HEAD, 0, end < HDR_REGION ? (uint32_t)end : HDR_REGION) != 0) {
        say(err, cap, "the container's header can't be read");
        cnt_free(c);
        return PKG_NAME_ERR_READ;
    }
    return 0;
}

/* ---- param.json ---- */

typedef struct {
    size_t s, e;
} span_t;

typedef struct {
    char key[PKG_NAME_KEY_CAP];
    span_t span; /* the string literal, quotes included */
    char value[PKG_NAME_TEXT_CAP];
} jname_t;

typedef struct {
    int n;
    jname_t nm[PKG_NAME_MAX_ENTRIES];
    int has_default;
    char default_lang[PKG_NAME_KEY_CAP + 1]; /* one byte more: a longer value matches no key */
    span_t *ws;
    size_t nws, ws_cap;
    size_t close;
} pdoc_t;

static void pdoc_free(pdoc_t *d) {
    if (!d) return;
    free(d->ws);
    free(d);
}

static size_t spare_ws(const pdoc_t *d) {
    size_t i, s = 0;
    for (i = 0; i < d->nws; i++) s += d->ws[i].e - d->ws[i].s;
    return s;
}

/* The name shown by default: the default language's, else the top-level one, else the first. */
static int pdoc_default(const pdoc_t *d) {
    int i;
    if (d->has_default)
        for (i = 0; i < d->n; i++)
            if (!strcmp(d->nm[i].key, d->default_lang)) return i;
    for (i = 0; i < d->n; i++)
        if (!d->nm[i].key[0]) return i;
    return d->n ? 0 : -1;
}

typedef struct {
    const uint8_t *b;
    size_t n, i;
    pdoc_t *d;
    char err[160];
} scan_t;

enum { P_ROOT, P_LOC, P_LANG, P_OTHER };

static int sc_bad(scan_t *s, const char *what) {
    snprintf(s->err, sizeof s->err, "%s at byte %zu", what, s->i);
    return -1;
}

static int is_ws(uint8_t c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r'; }

static int sc_ws(scan_t *s) {
    size_t start = s->i;
    while (s->i < s->n && is_ws(s->b[s->i])) s->i++;
    if (s->i > start) {
        pdoc_t *d = s->d;
        if (d->nws == d->ws_cap) {
            size_t nc = d->ws_cap ? d->ws_cap * 2 : 64;
            span_t *w = realloc(d->ws, nc * sizeof *w);
            if (!w) return sc_bad(s, "out of memory");
            d->ws = w;
            d->ws_cap = nc;
        }
        d->ws[d->nws].s = start;
        d->ws[d->nws].e = s->i;
        d->nws++;
    }
    return 0;
}

static int hexval(uint8_t c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* Valid UTF-8 (RFC 3629: no overlongs, surrogates or code points past U+10FFFF). */
static int utf8_ok(const uint8_t *p, size_t n) {
    size_t i = 0;
    while (i < n) {
        uint8_t c = p[i];
        size_t need, k;
        uint8_t lo = 0x80, hi = 0xBF;
        if (c < 0x80) {
            i++;
            continue;
        }
        if (c >= 0xC2 && c <= 0xDF) need = 1;
        else if (c >= 0xE0 && c <= 0xEF) need = 2;
        else if (c >= 0xF0 && c <= 0xF4) need = 3;
        else return 0;
        if (c == 0xE0) lo = 0xA0;
        if (c == 0xED) hi = 0x9F;
        if (c == 0xF0) lo = 0x90;
        if (c == 0xF4) hi = 0x8F;
        if (need >= n - i) return 0;
        for (k = 1; k <= need; k++) {
            uint8_t b = p[i + k];
            if (k == 1 ? (b < lo || b > hi) : (b < 0x80 || b > 0xBF)) return 0;
        }
        i += need + 1;
    }
    return 1;
}

static size_t put_utf8(uint8_t *o, uint32_t cp) {
    if (cp < 0x80) {
        o[0] = (uint8_t)cp;
        return 1;
    }
    if (cp < 0x800) {
        o[0] = (uint8_t)(0xC0 | cp >> 6);
        o[1] = (uint8_t)(0x80 | (cp & 0x3F));
        return 2;
    }
    if (cp < 0x10000) {
        o[0] = (uint8_t)(0xE0 | cp >> 12);
        o[1] = (uint8_t)(0x80 | ((cp >> 6) & 0x3F));
        o[2] = (uint8_t)(0x80 | (cp & 0x3F));
        return 3;
    }
    o[0] = (uint8_t)(0xF0 | cp >> 18);
    o[1] = (uint8_t)(0x80 | ((cp >> 12) & 0x3F));
    o[2] = (uint8_t)(0x80 | ((cp >> 6) & 0x3F));
    o[3] = (uint8_t)(0x80 | (cp & 0x3F));
    return 4;
}

/* The text of the JSON string body b[0..n) (no quotes), as serde_json reads it, into out (cap
 * bytes with its NUL; out NULL: only checked). 0, -1 it does not read, -2 it does not fit. */
static int json_unescape(const uint8_t *b, size_t n, char *out, size_t cap) {
    size_t i = 0, o = 0;
    uint8_t tmp[4];
    int too_long = 0;
    while (i < n) {
        uint8_t c = b[i];
        size_t k = 0, j;
        if (c < 0x20) return -1;
        if (c != '\\') {
            tmp[0] = c;
            k = 1;
            i++;
        } else {
            uint8_t e;
            if (i + 1 >= n) return -1;
            e = b[i + 1];
            i += 2;
            switch (e) {
            case '"': tmp[0] = '"'; k = 1; break;
            case '\\': tmp[0] = '\\'; k = 1; break;
            case '/': tmp[0] = '/'; k = 1; break;
            case 'b': tmp[0] = '\b'; k = 1; break;
            case 'f': tmp[0] = '\f'; k = 1; break;
            case 'n': tmp[0] = '\n'; k = 1; break;
            case 'r': tmp[0] = '\r'; k = 1; break;
            case 't': tmp[0] = '\t'; k = 1; break;
            case 'u': {
                uint32_t cp = 0;
                int q;
                if (i + 4 > n) return -1;
                for (q = 0; q < 4; q++) {
                    int h = hexval(b[i + q]);
                    if (h < 0) return -1;
                    cp = cp << 4 | (uint32_t)h;
                }
                i += 4;
                if (cp >= 0xDC00 && cp <= 0xDFFF) return -1;
                if (cp >= 0xD800 && cp <= 0xDBFF) {
                    uint32_t lo = 0;
                    if (i + 6 > n || b[i] != '\\' || b[i + 1] != 'u') return -1;
                    for (q = 0; q < 4; q++) {
                        int h = hexval(b[i + 2 + q]);
                        if (h < 0) return -1;
                        lo = lo << 4 | (uint32_t)h;
                    }
                    if (lo < 0xDC00 || lo > 0xDFFF) return -1;
                    i += 6;
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                }
                k = put_utf8(tmp, cp);
                break;
            }
            default: return -1;
            }
        }
        if (out) {
            if (o + k + 1 > cap) too_long = 1;
            else
                for (j = 0; j < k; j++) out[o++] = (char)tmp[j];
        }
    }
    if (out) {
        out[o < cap ? o : cap - 1] = '\0';
        if (!too_long && !utf8_ok((const uint8_t *)out, o)) return -1;
    } else if (!utf8_ok(b, n)) {
        /* raw bytes must be UTF-8 (escapes are ASCII, so checking the raw body is enough) */
        return -1;
    }
    return too_long ? -2 : 0;
}

/* A string literal at the cursor: its place (quotes included) and, with out, its text. */
static int sc_string(scan_t *s, span_t *sp, char *out, size_t cap, int *too_long) {
    size_t start = s->i;
    int r;
    if (too_long) *too_long = 0;
    if (s->i >= s->n || s->b[s->i] != '"') return sc_bad(s, "a string was expected");
    s->i++;
    for (;;) {
        if (s->i >= s->n) return sc_bad(s, "a string does not end");
        if (s->b[s->i] == '"') break;
        s->i += s->b[s->i] == '\\' ? 2 : 1;
    }
    s->i++;
    if (s->i > s->n) return sc_bad(s, "a string does not end");
    r = json_unescape(s->b + start + 1, s->i - start - 2, out, cap);
    if (r == -1 || (r == -2 && !too_long)) {
        snprintf(s->err, sizeof s->err, "a string at byte %zu does not read", start);
        return -1;
    }
    if (r == -2) *too_long = 1;
    if (sp) {
        sp->s = start;
        sp->e = s->i;
    }
    return 0;
}

static int sc_value(scan_t *s, int place, const char *lang, int depth);

static int push_name(scan_t *s, const char *key) {
    jname_t *nm;
    int too_long = 0;
    if (s->d->n >= PKG_NAME_MAX_ENTRIES) return sc_bad(s, "too many names");
    if (!key) return sc_bad(s, "a language's key is too long");
    nm = &s->d->nm[s->d->n];
    snprintf(nm->key, sizeof nm->key, "%s", key);
    if (sc_string(s, &nm->span, nm->value, sizeof nm->value, &too_long) != 0) return -1;
    if (too_long) return sc_bad(s, "a name is too long to read");
    s->d->n++;
    return 0;
}

static int sc_object(scan_t *s, int place, const char *lang, int depth) {
    char *key = malloc(256);
    int rc = -1;
    if (!key) return sc_bad(s, "out of memory");
    s->i++;
    if (sc_ws(s)) goto out;
    if (s->i < s->n && s->b[s->i] == '}') {
        if (depth == 0) s->d->close = s->i;
        s->i++;
        rc = 0;
        goto out;
    }
    for (;;) {
        int long_key = 0, is_string;
        if (sc_ws(s) || sc_string(s, NULL, key, 256, &long_key)) goto out;
        if (long_key) key[0] = '\0';
        if (sc_ws(s)) goto out;
        if (s->i >= s->n || s->b[s->i] != ':') {
            sc_bad(s, "a colon was expected");
            goto out;
        }
        s->i++;
        if (sc_ws(s)) goto out;
        is_string = s->i < s->n && s->b[s->i] == '"';
        if (place == P_ROOT && !long_key && !strcmp(key, "titleName") && is_string) {
            if (push_name(s, "")) goto out;
        } else if (place == P_LANG && !long_key && !strcmp(key, "titleName") && is_string) {
            if (push_name(s, lang)) goto out;
        } else if (place == P_LOC && !long_key && !strcmp(key, "defaultLanguage") && is_string) {
            int tl = 0;
            if (sc_string(s, NULL, s->d->default_lang, sizeof s->d->default_lang, &tl)) goto out;
            if (tl || strlen(s->d->default_lang) >= PKG_NAME_KEY_CAP) s->d->default_lang[0] = '\x01';
            s->d->has_default = 1;
        } else {
            int inner = P_OTHER;
            const char *inner_lang = NULL;
            if (place == P_ROOT && !long_key && !strcmp(key, "localizedParameters")) inner = P_LOC;
            else if (place == P_LOC) {
                inner = P_LANG;
                inner_lang = long_key || strlen(key) >= PKG_NAME_KEY_CAP ? NULL : key;
            }
            if (sc_value(s, inner, inner_lang, depth + 1)) goto out;
        }
        if (sc_ws(s)) goto out;
        if (s->i < s->n && s->b[s->i] == ',') {
            s->i++;
        } else if (s->i < s->n && s->b[s->i] == '}') {
            if (depth == 0) s->d->close = s->i;
            s->i++;
            rc = 0;
            goto out;
        } else {
            sc_bad(s, "an object does not end");
            goto out;
        }
    }
out:
    free(key);
    return rc;
}

static int sc_value(scan_t *s, int place, const char *lang, int depth) {
    uint8_t c;
    if (depth > MAX_JSON_DEPTH) return sc_bad(s, "nested too deep");
    if (s->i >= s->n) return sc_bad(s, "the text ends early");
    c = s->b[s->i];
    if (c == '{') return sc_object(s, place, lang, depth);
    if (c == '[') {
        s->i++;
        if (sc_ws(s)) return -1;
        if (s->i < s->n && s->b[s->i] == ']') {
            s->i++;
            return 0;
        }
        for (;;) {
            if (sc_ws(s) || sc_value(s, P_OTHER, NULL, depth + 1) || sc_ws(s)) return -1;
            if (s->i < s->n && s->b[s->i] == ',') s->i++;
            else if (s->i < s->n && s->b[s->i] == ']') {
                s->i++;
                return 0;
            } else return sc_bad(s, "a list does not end");
        }
    }
    if (c == '"') return sc_string(s, NULL, NULL, 0, NULL);
    {
        size_t start = s->i;
        while (s->i < s->n) {
            uint8_t k = s->b[s->i];
            if (k == ',' || k == '}' || k == ']' || is_ws(k)) break;
            s->i++;
        }
        if (s->i == start) return sc_bad(s, "a value was expected");
    }
    return 0;
}

/* A param.json as stored in a container: one object, perhaps after a byte-order mark and before
 * zero padding. NULL with the reason in err (cap 160+). */
static pdoc_t *scan_param(const uint8_t *b, size_t n, char *err, size_t cap) {
    scan_t s;
    size_t k;
    memset(&s, 0, sizeof s);
    s.d = calloc(1, sizeof *s.d);
    if (!s.d) {
        say(err, cap, "out of memory");
        return NULL;
    }
    s.b = b;
    s.n = n;
    if (n >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF) s.i = 3;
    if (sc_ws(&s)) goto bad;
    if (s.i >= n || b[s.i] != '{') {
        sc_bad(&s, "no object");
        goto bad;
    }
    if (sc_value(&s, P_ROOT, NULL, 0) || sc_ws(&s)) goto bad;
    for (k = s.i; k < n; k++)
        if (b[k] != 0) {
            sc_bad(&s, "something follows the object");
            goto bad;
        }
    return s.d;
bad:
    say(err, cap, "%s", s.err);
    pdoc_free(s.d);
    return NULL;
}

/* `name` as a JSON string literal (quotes included), as serde_json writes it. */
static size_t json_literal(const char *name, char *out) {
    size_t o = 0;
    const unsigned char *p = (const unsigned char *)name;
    out[o++] = '"';
    for (; *p; p++) {
        if (*p == '"' || *p == '\\') {
            out[o++] = '\\';
            out[o++] = (char)*p;
        } else if (*p < 0x20) {
            o += (size_t)snprintf(out + o, 7, "\\u%04x", *p);
        } else {
            out[o++] = (char)*p;
        }
    }
    out[o++] = '"';
    out[o] = '\0';
    return o;
}

typedef struct {
    int i;
    char name[PKG_NAME_TEXT_CAP];
} edit_t;

typedef struct {
    size_t at, len;
    const char *put;
    size_t put_len;
} step_t;

static int step_cmp(const void *a, const void *b) {
    const step_t *x = a, *y = b;
    /* stable for equal starts: by the order they were made (put pointer order is not it), see seq */
    return x->at < y->at ? -1 : x->at > y->at ? 1 : 0;
}

/* The tokens of a JSON text with every byte of insignificant whitespace (and trailing zero padding)
 * left out; with `subst`, the edited names' literals replaced by their new ones. */
static uint8_t *compact(const uint8_t *b, size_t n, const pdoc_t *d, const edit_t *ed, int ne, char **lits,
                        size_t *out_n) {
    uint8_t *o = malloc(n + (size_t)ne * (2 * PKG_NAME_TEXT_CAP + 8) + 1);
    size_t i = 0, k = 0;
    int in_str = 0, j;
    if (!o) return NULL;
    while (i < n) {
        uint8_t c = b[i];
        if (!in_str && ed) {
            int hit = -1;
            for (j = 0; j < ne; j++)
                if (d->nm[ed[j].i].span.s == i) hit = j;
            if (hit >= 0) {
                size_t L = strlen(lits[hit]);
                memcpy(o + k, lits[hit], L);
                k += L;
                i = d->nm[ed[hit].i].span.e;
                continue;
            }
        }
        if (in_str) {
            o[k++] = c;
            if (c == '\\' && i + 1 < n) {
                o[k++] = b[i + 1];
                i += 2;
                continue;
            }
            if (c == '"') in_str = 0;
        } else if (c == '"') {
            in_str = 1;
            o[k++] = c;
        } else if (!is_ws(c) && c != 0) {
            o[k++] = c;
        }
        i++;
    }
    *out_n = k;
    return o;
}

/* `b` (a stored param.json, read as `d`) with each edit set, at the same length: spaces go in
 * before the closing brace when it gets shorter, whitespace between tokens comes out (from the end
 * backwards) when it gets longer. Checked: the result has the same tokens but for those names, and
 * reads back with them. NULL with the reason (*refused set). */
static uint8_t *edit_param(const uint8_t *b, size_t n, const pdoc_t *d, const edit_t *ed, int ne, char *err,
                           size_t cap) {
    step_t *steps = calloc((size_t)ne + d->nws + 1, sizeof *steps);
    char **lits = calloc((size_t)ne + 1, sizeof *lits);
    char *spaces = NULL;
    uint8_t *out = NULL, *ca = NULL, *cb = NULL;
    size_t ns = 0, oldl = 0, newl = 0, at = 0, k = 0, cn = 0, dn = 0, i;
    int j;
    pdoc_t *back = NULL;
    if (n > MAX_PARAM) { /* the caller loads at most this much; checked here too */
        free(steps);
        free(lits);
        say(err, cap, "param.json is larger than %u bytes", MAX_PARAM);
        return NULL;
    }
    if (!steps || !lits) goto oom;
    for (j = 0; j < ne; j++) {
        const span_t *sp = &d->nm[ed[j].i].span;
        lits[j] = malloc(2 * PKG_NAME_TEXT_CAP + 8);
        if (!lits[j]) goto oom;
        steps[ns].at = sp->s;
        steps[ns].len = sp->e - sp->s;
        steps[ns].put = lits[j];
        steps[ns].put_len = json_literal(ed[j].name, lits[j]);
        oldl += steps[ns].len;
        newl += steps[ns].put_len;
        ns++;
    }
    if (newl < oldl) {
        spaces = malloc(oldl - newl);
        if (!spaces) goto oom;
        memset(spaces, ' ', oldl - newl);
        steps[ns].at = d->close;
        steps[ns].len = 0;
        steps[ns].put = spaces;
        steps[ns].put_len = oldl - newl;
        ns++;
    } else {
        size_t need = newl - oldl, r;
        for (r = d->nws; r-- > 0 && need > 0;) {
            size_t len = d->ws[r].e - d->ws[r].s, take = need < len ? need : len;
            steps[ns].at = d->ws[r].e - take;
            steps[ns].len = take;
            steps[ns].put = "";
            steps[ns].put_len = 0;
            ns++;
            need -= take;
        }
        if (need > 0) {
            int same = 1;
            for (j = 1; j < ne; j++)
                if (strcmp(ed[j].name, ed[0].name)) same = 0;
            say(err, cap,
                "%s %zu byte(s) too long for this package: its param.json has no more room, and the package is "
                "changed without moving anything in it",
                ne == 1 || same ? "the new name is" : "the new names are", need);
            goto fail;
        }
    }
    qsort(steps, ns, sizeof *steps, step_cmp);
    out = malloc(n);
    if (!out) goto oom;
    for (i = 0; i < ns; i++) {
        if (steps[i].at < at) {
            say(err, cap, "the param.json's names overlap");
            goto fail;
        }
        memcpy(out + k, b + at, steps[i].at - at);
        k += steps[i].at - at;
        memcpy(out + k, steps[i].put, steps[i].put_len);
        k += steps[i].put_len;
        at = steps[i].at + steps[i].len;
    }
    memcpy(out + k, b + at, n - at);
    k += n - at;
    if (k != n) {
        say(err, cap, "the renamed param.json did not come out right; nothing was changed");
        goto fail;
    }
    /* The same tokens but for the names, and the names read back as written. */
    ca = compact(b, n, d, ed, ne, lits, &cn);
    cb = compact(out, n, NULL, NULL, 0, NULL, &dn);
    if (!ca || !cb) goto oom;
    back = scan_param(out, n, err, cap);
    if (cn != dn || memcmp(ca, cb, cn) != 0 || !back || back->n != d->n) {
        say(err, cap, "the renamed param.json did not come out right; nothing was changed");
        goto fail;
    }
    for (j = 0; j < d->n; j++) {
        const char *want = d->nm[j].value;
        int q;
        for (q = 0; q < ne; q++)
            if (ed[q].i == j) want = ed[q].name;
        if (strcmp(back->nm[j].value, want) || strcmp(back->nm[j].key, d->nm[j].key)) {
            say(err, cap, "the renamed param.json did not come out right; nothing was changed");
            goto fail;
        }
    }
    goto done;
oom:
    say(err, cap, "out of memory");
fail:
    free(out);
    out = NULL;
done:
    pdoc_free(back);
    free(ca);
    free(cb);
    if (lits)
        for (j = 0; j < ne; j++) free(lits[j]);
    free(lits);
    free(spaces);
    free(steps);
    return out;
}

/* The longest plain name edit_param can put into the entries `which`. */
static size_t param_room(const pdoc_t *d, const int *which, int n) {
    size_t old = 0, s;
    int i;
    if (n == 0) return PKG_NAME_MAX_BYTES;
    for (i = 0; i < n; i++) old += d->nm[which[i]].span.e - d->nm[which[i]].span.s;
    s = (old + spare_ws(d)) / (size_t)n;
    return s > 2 ? s - 2 : 0;
}

/* ---- pfsimage.xml ---- */

static long find_bytes(const uint8_t *h, size_t n, const char *needle, size_t from) {
    size_t L = strlen(needle), i;
    if (from > n || L > n - from) return -1;
    for (i = from; i + L <= n; i++)
        if (!memcmp(h + i, needle, L)) return (long)i;
    return -1;
}

/* The text between <tag> and </tag>, the first of them. */
static int element(const uint8_t *x, size_t n, const char *tag, span_t *sp) {
    char open[64], close[64];
    long a, b;
    snprintf(open, sizeof open, "<%s>", tag);
    snprintf(close, sizeof close, "</%s>", tag);
    a = find_bytes(x, n, open, 0);
    if (a < 0) return 0;
    a += (long)strlen(open);
    b = find_bytes(x, n, close, (size_t)a);
    if (b < 0) return 0;
    sp->s = (size_t)a;
    sp->e = (size_t)b;
    return 1;
}

/* text with &lt; &gt; &quot; &apos; &amp; read back (in that order, as the engine does). */
static char *xml_unescape(const uint8_t *t, size_t n) {
    static const char *const from[5] = { "&lt;", "&gt;", "&quot;", "&apos;", "&amp;" };
    static const char to[5] = { '<', '>', '"', '\'', '&' };
    char *a = malloc(n + 1), *b;
    int r;
    if (!a) return NULL;
    memcpy(a, t, n);
    a[n] = '\0';
    for (r = 0; r < 5; r++) {
        size_t L = strlen(from[r]), i = 0, o = 0;
        b = malloc(strlen(a) + 1);
        if (!b) {
            free(a);
            return NULL;
        }
        while (a[i]) {
            if (!strncmp(a + i, from[r], L)) {
                b[o++] = to[r];
                i += L;
            } else b[o++] = a[i++];
        }
        b[o] = '\0';
        free(a);
        a = b;
    }
    return a;
}

static size_t xml_escape(const char *t, char *out) {
    size_t o = 0;
    for (; *t; t++) {
        const char *rep = *t == '&' ? "&amp;" : *t == '<' ? "&lt;" : *t == '>' ? "&gt;" : *t == '"' ? "&quot;" : NULL;
        if (rep) {
            memcpy(out + o, rep, strlen(rep));
            o += strlen(rep);
        } else out[o++] = *t;
    }
    out[o] = '\0';
    return o;
}

static int ishex(uint8_t c) { return hexval(c) >= 0; }

/* Sets the digest <tag> holds (32 0xNN bytes) to `now`, in place. Left alone when the manifest has
 * no such element; -1 when it holds anything but `was`. */
static int set_manifest_digest(uint8_t *x, size_t n, const char *tag, const uint8_t was[32], const uint8_t now[32],
                               char *err, size_t cap) {
    span_t in;
    size_t at[64], na = 0, i;
    int upper = 0;
    if (!element(x, n, tag, &in)) return 0;
    i = in.s;
    while (i + 4 <= in.e) {
        if (x[i] == '0' && x[i + 1] == 'x' && ishex(x[i + 2]) && ishex(x[i + 3])) {
            if (na == 64) break;
            at[na++] = i + 2;
            i += 4;
        } else i++;
    }
    if (na != 32) goto wrong;
    for (i = 0; i < 32; i++)
        if ((uint8_t)(hexval(x[at[i]]) << 4 | hexval(x[at[i] + 1])) != was[i]) goto wrong;
    for (i = 0; i < na; i++)
        if ((x[at[i]] >= 'A' && x[at[i]] <= 'F') || (x[at[i] + 1] >= 'A' && x[at[i] + 1] <= 'F')) upper = 1;
    for (i = 0; i < 32; i++) {
        char hx[3];
        snprintf(hx, sizeof hx, upper ? "%02X" : "%02x", now[i]);
        x[at[i]] = (uint8_t)hx[0];
        x[at[i] + 1] = (uint8_t)hx[1];
    }
    return 0;
wrong:
    say(err, cap, "the %s in the package's manifest (pfsimage.xml) is not the container's", tag);
    return -1;
}

/* Runs of indentation that mean nothing (pkg_name.rs manifest_indentation). Count in *n. */
static span_t *manifest_indentation(const uint8_t *x, size_t n, size_t *count) {
    span_t *out = NULL;
    size_t cnt = 0, capr = 0, line = 0;
    long nl;
    while ((nl = find_bytes(x, n, "\n", line)) >= 0) {
        size_t start = (size_t)nl + 1, end = start, before, tag_end;
        int closing_next, self_closing, opening_before = 0;
        while (end < n && (x[end] == ' ' || x[end] == '\t')) end++;
        line = start;
        if (end == start || end >= n || x[end] != '<') continue;
        before = (nl > 0 && x[nl - 1] == '\r') ? (size_t)nl - 1 : (size_t)nl;
        if (before == 0 || x[before - 1] != '>') continue;
        closing_next = end + 1 < n && x[end + 1] == '/';
        tag_end = before - 1;
        self_closing = tag_end >= 1 && x[tag_end - 1] == '/';
        if (!self_closing) {
            size_t p = tag_end;
            int found = 0;
            while (p-- > 0)
                if (x[p] == '<') {
                    found = 1;
                    break;
                }
            if (found) opening_before = !(p + 1 < n && (x[p + 1] == '/' || x[p + 1] == '?' || x[p + 1] == '!'));
        }
        if (closing_next && opening_before) continue;
        if (cnt == capr) {
            size_t nc = capr ? capr * 2 : 64;
            span_t *w = realloc(out, nc * sizeof *w);
            if (!w) {
                free(out);
                *count = 0;
                return NULL;
            }
            out = w;
            capr = nc;
        }
        out[cnt].s = start;
        out[cnt].e = end;
        cnt++;
    }
    *count = cnt;
    return out;
}

/* The longest plain name set_manifest_name can put in place of `old`; (size_t)-1 when the
 * manifest's name is not changed with the package's (it has none, or holds another). */
static size_t manifest_room(const uint8_t *x, size_t n, const char *old) {
    span_t in;
    char *held;
    size_t cnt = 0, spare = 0, i;
    span_t *runs;
    int same;
    if (!element(x, n, "titleName", &in)) return (size_t)-1;
    held = xml_unescape(x + in.s, in.e - in.s);
    same = held && !strcmp(held, old);
    free(held);
    if (!same) return (size_t)-1;
    runs = manifest_indentation(x, n, &cnt);
    for (i = 0; i < cnt; i++) spare += runs[i].e - runs[i].s;
    free(runs);
    return (in.e - in.s) + spare;
}

typedef struct {
    size_t s, e;
    int near; /* sort key: 0 after the name (by start), 1 before it (nearest first) */
} cut_t;

static int cut_cmp(const void *a, const void *b) {
    const cut_t *x = a, *y = b;
    if (x->near != y->near) return x->near - y->near;
    if (x->near == 0) return x->s < y->s ? -1 : x->s > y->s;
    return x->s > y->s ? -1 : x->s < y->s;
}

/* xml with <titleName> changed from old to now, at the same length. 1 changed (*out), 0 left as
 * it is (no such element, or another name), -1 refused. */
static int set_manifest_name(const uint8_t *x, size_t n, const char *old, const char *now, uint8_t **outp,
                             char *err, size_t cap) {
    static const char CLOSE[] = "</titleName>";
    span_t in;
    char *held, *put;
    size_t pl, after, k = 0;
    uint8_t *out;
    int same;
    *outp = NULL;
    if (!element(x, n, "titleName", &in)) return 0;
    held = xml_unescape(x + in.s, in.e - in.s);
    same = held && !strcmp(held, old);
    free(held);
    if (!same) return 0;
    put = malloc(strlen(now) * 6 + 1);
    out = malloc(n);
    if (!put || !out) {
        free(put);
        free(out);
        say(err, cap, "out of memory");
        return -1;
    }
    pl = xml_escape(now, put);
    after = in.e + strlen(CLOSE);
    if (pl <= in.e - in.s) {
        memcpy(out, x, in.s);
        k = in.s;
        memcpy(out + k, put, pl);
        k += pl;
        memcpy(out + k, CLOSE, strlen(CLOSE));
        k += strlen(CLOSE);
        memset(out + k, ' ', (in.e - in.s) - pl);
        k += (in.e - in.s) - pl;
        memcpy(out + k, x + after, n - after);
        k += n - after;
    } else {
        size_t need = pl - (in.e - in.s), cnt = 0, i, ns = 0, at = 0;
        span_t *runs = manifest_indentation(x, n, &cnt);
        cut_t *cuts = calloc(cnt + 1, sizeof *cuts);
        step_t *steps = calloc(cnt + 2, sizeof *steps);
        if ((!runs && cnt) || !cuts || !steps) {
            free(runs);
            free(cuts);
            free(steps);
            free(put);
            free(out);
            say(err, cap, "out of memory");
            return -1;
        }
        for (i = 0; i < cnt; i++) {
            cuts[i].s = runs[i].s;
            cuts[i].e = runs[i].e;
            cuts[i].near = runs[i].s >= after ? 0 : 1;
        }
        free(runs);
        qsort(cuts, cnt, sizeof *cuts, cut_cmp);
        for (i = 0; i < cnt && need > 0; i++) {
            size_t len = cuts[i].e - cuts[i].s, take = need < len ? need : len;
            steps[ns].at = cuts[i].e - take;
            steps[ns].len = take;
            steps[ns].put = "";
            steps[ns].put_len = 0;
            ns++;
            need -= take;
        }
        free(cuts);
        if (need > 0) {
            free(steps);
            free(put);
            free(out);
            say(err, cap,
                "the new name is %zu byte(s) too long for this package: its manifest (pfsimage.xml) has no more room",
                need);
            return -1;
        }
        steps[ns].at = in.s;
        steps[ns].len = in.e - in.s;
        steps[ns].put = put;
        steps[ns].put_len = pl;
        ns++;
        qsort(steps, ns, sizeof *steps, step_cmp);
        for (i = 0; i < ns; i++) {
            if (steps[i].at < at) {
                free(steps);
                free(put);
                free(out);
                say(err, cap, "the manifest's name sits where its indentation is");
                return -1;
            }
            memcpy(out + k, x + at, steps[i].at - at);
            k += steps[i].at - at;
            memcpy(out + k, steps[i].put, steps[i].put_len);
            k += steps[i].put_len;
            at = steps[i].at + steps[i].len;
        }
        memcpy(out + k, x + at, n - at);
        k += n - at;
        free(steps);
    }
    free(put);
    if (k != n) {
        free(out);
        say(err, cap, "the renamed manifest did not come out right; nothing was changed");
        return -1;
    }
    *outp = out;
    return 1;
}

/* ---- the ZIP that ends a package (si.rs) ---- */

typedef struct {
    int ok;
    char name[160];
    uint64_t offset, size, local, central;
    uint32_t crc;
    uint16_t flags;
} member_t;

typedef struct {
    uint64_t zip_start;
    member_t crc, xml;
} si_t;

static int ends_with(const uint8_t *s, size_t n, const char *suf) {
    size_t L = strlen(suf);
    return n >= L && !memcmp(s + n - L, suf, L);
}

/* 1 a ZIP was read, 0 the package has none, -1 it is malformed (err). */
static int si_read(const pkg_name_src_t *src, uint64_t flen, si_t *si, char *err, size_t cap) {
    uint64_t tail_len, tail_start, eocd, cd_size, cd_off, cd_abs;
    uint8_t *tail, *cd;
    size_t rel, pos = 0;
    unsigned entries, i;
    int found = 0;
    memset(si, 0, sizeof *si);
    if (flen < 22) return 0;
    tail_len = flen < 22 + 0xFFFF ? flen : 22 + 0xFFFF;
    tail_start = flen - tail_len;
    tail = read_alloc(src, flen, tail_start, tail_len);
    if (!tail) {
        say(err, cap, "the package's end can't be read");
        return -1;
    }
    for (rel = (size_t)tail_len - 22 + 1; rel-- > 0;)
        if (le32(tail + rel) == 0x06054b50u) {
            found = 1;
            break;
        }
    if (!found) {
        free(tail);
        return 0;
    }
    entries = le16(tail + rel + 10);
    cd_size = le32(tail + rel + 12);
    cd_off = le32(tail + rel + 16);
    free(tail);
    eocd = tail_start + rel;
    if (cd_size == 0 || cd_size + cd_off > eocd) return 0;
    if (cd_size > MAX_CD) {
        say(err, cap, "SI central directory is too large");
        return -1;
    }
    cd_abs = eocd - cd_size;
    si->zip_start = cd_abs - cd_off;
    cd = read_alloc(src, flen, cd_abs, cd_size);
    if (!cd) {
        say(err, cap, "SI central directory can't be read");
        return -1;
    }
    for (i = 0; i < entries; i++) {
        uint16_t flags, method, nl, extra, comment;
        uint32_t crc;
        uint64_t size, local, offset;
        uint8_t lh[30];
        const uint8_t *nm;
        if (pos + 46 > cd_size || le32(cd + pos) != 0x02014b50u) {
            say(err, cap, "SI central directory is malformed");
            free(cd);
            return -1;
        }
        flags = le16(cd + pos + 8);
        method = le16(cd + pos + 10);
        crc = le32(cd + pos + 16);
        size = le32(cd + pos + 24);
        nl = le16(cd + pos + 28);
        extra = le16(cd + pos + 30);
        comment = le16(cd + pos + 32);
        local = si->zip_start + le32(cd + pos + 42);
        if (pos + 46 + nl > cd_size) {
            say(err, cap, "SI central directory name out of range");
            free(cd);
            return -1;
        }
        nm = cd + pos + 46;
        if (method != 0) {
            say(err, cap, "SI member %.*s is not STORED", (int)(nl > 120 ? 120 : nl), (const char *)nm);
            free(cd);
            return -1;
        }
        if (local > flen || 30 > flen - local || rd(src, local, lh, 30) != 0 || le32(lh) != 0x04034b50u) {
            say(err, cap, "SI member %.*s has no local header", (int)(nl > 120 ? 120 : nl), (const char *)nm);
            free(cd);
            return -1;
        }
        offset = local + 30 + le16(lh + 26) + le16(lh + 28);
        {
            member_t *m = NULL;
            if (!si->crc.ok && ends_with(nm, nl, "/playgo-chunk.crc")) m = &si->crc;
            else if (!si->xml.ok && ends_with(nm, nl, "pfsimage.xml")) m = &si->xml;
            if (m) {
                m->ok = 1;
                snprintf(m->name, sizeof m->name, "%.*s", (int)(nl < sizeof m->name ? nl : sizeof m->name - 1),
                         (const char *)nm);
                m->offset = offset;
                m->size = size;
                m->local = local;
                m->central = cd_abs + pos;
                m->crc = crc;
                m->flags = flags;
            }
        }
        pos += 46 + (size_t)nl + extra + comment;
    }
    free(cd);
    return 1;
}

/* ---- names, the plan ---- */

typedef struct {
    pkg_name_patch_t *p;
    int n, cap;
} patches_t;

static int patch_push(patches_t *ps, uint64_t off, const uint8_t *data, uint32_t len) {
    if (ps->n == ps->cap) {
        int nc = ps->cap ? ps->cap * 2 : 16;
        pkg_name_patch_t *w = realloc(ps->p, (size_t)nc * sizeof *w);
        if (!w) return -1;
        ps->p = w;
        ps->cap = nc;
    }
    ps->p[ps->n].data = malloc(len ? len : 1);
    if (!ps->p[ps->n].data) return -1;
    memcpy(ps->p[ps->n].data, data, len);
    ps->p[ps->n].offset = off;
    ps->p[ps->n].len = len;
    ps->n++;
    return 0;
}

/* The first and last bytes that differ between old and now (same length), as one patch. */
static int changed(patches_t *ps, uint64_t base, size_t at, const uint8_t *old, const uint8_t *now, size_t len) {
    size_t first, last;
    for (first = 0; first < len && old[first] == now[first]; first++) {
    }
    if (first == len) return 0;
    for (last = len - 1; last > first && old[last] == now[last]; last--) {
    }
    return patch_push(ps, base + at + first, now + first, (uint32_t)(last - first + 1));
}

static int patch_cmp(const void *a, const void *b) {
    const pkg_name_patch_t *x = a, *y = b;
    return x->offset < y->offset ? -1 : x->offset > y->offset;
}

static void refuse(pkg_names_t *n, const char *code, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
static void refuse(pkg_names_t *n, const char *code, const char *fmt, ...) {
    va_list ap;
    n->refusal = code;
    va_start(ap, fmt);
    vsnprintf(n->reason, sizeof n->reason, fmt, ap);
    va_end(ap);
}

static void names_finish(pkg_names_t *n) {
    int i;
    n->name[0] = '\0';
    if (n->default_index >= 0) snprintf(n->name, sizeof n->name, "%s", n->entries[n->default_index].name);
    n->other_names = 0;
    for (i = 0; i < n->count; i++)
        if (strcmp(n->entries[i].name, n->name)) n->other_names++;
}

typedef struct {
    int ps5;          /* 1: a fake PS5 package read (perhaps with a refusal); 0: refused before */
    uint64_t flen;
    uint64_t cnt_offset;
    cnt_t cnt;
    pdoc_t *doc;
    pkg_names_t *names;
} loaded_t;

static void loaded_free(loaded_t *L) {
    cnt_free(&L->cnt);
    pdoc_free(L->doc);
    free(L->names);
    memset(L, 0, sizeof *L);
}

/* The package through src, as far as its names go (pkg_name.rs load + Ps5::load). */
static int load(const pkg_name_src_t *src, loaded_t *L, char *err, size_t cap) {
    uint8_t fih[0x100];
    pkg_names_t *n;
    const ent_t *pe;
    memset(L, 0, sizeof *L);
    if (!src || !src->read) {
        say(err, cap, "the package can't be read");
        return PKG_NAME_ERR_READ;
    }
    L->flen = src->len;
    n = L->names = calloc(1, sizeof *n);
    if (!n) {
        say(err, cap, "out of memory");
        return PKG_NAME_ERR_READ;
    }
    n->default_index = -1;
    snprintf(n->platform, sizeof n->platform, "ps5");
    if (L->flen < 4 || rd(src, 0, fih, 4) != 0) {
        say(err, cap, "this is not a PS4 or PS5 package");
        loaded_free(L);
        return PKG_NAME_ERR_READ;
    }
    if (!memcmp(fih, "\x7FLIH", 4)) {
        refuse(n, "patch",
               "this is an update that holds only what changed (a delta): the name comes from the game it updates");
        return 0;
    }
    if (!memcmp(fih, "\x7F" "CNT", 4)) {
        snprintf(n->platform, sizeof n->platform, "ps4");
        refuse(n, "ps4", "this is a PS4 package: its name can be changed in the PS5Upload app on a computer");
        return 0;
    }
    if (memcmp(fih, "\x7F" "FIH", 4) != 0) {
        say(err, cap, "this is not a PS4 or PS5 package");
        loaded_free(L);
        return PKG_NAME_ERR_READ;
    }
    if (L->flen < sizeof fih || rd(src, 0, fih, sizeof fih) != 0) {
        say(err, cap, "FIH header truncated");
        loaded_free(L);
        return PKG_NAME_ERR_READ;
    }
    if (le64(fih + 0x10) + le64(fih + 0x18) < le64(fih + 0x10)) {
        say(err, cap, "FIH outer image range overflows");
        loaded_free(L);
        return PKG_NAME_ERR_READ;
    }
    if (fih[5] != 0) {
        refuse(n, "retail",
               "this is an official package: its name is under its publisher's signature, which only the publisher "
               "can make again, so it can't be changed");
        return 0;
    }
    L->cnt_offset = le64(fih + 0x58);
    {
        int rc = cnt_load(src, L->flen, L->cnt_offset, &L->cnt, err, cap);
        if (rc != 0) {
            loaded_free(L);
            return rc;
        }
    }
    L->ps5 = 1;
    snprintf(n->content_id, sizeof n->content_id, "%s", L->cnt.content_id);
    pe = cnt_entry(&L->cnt, ID_PARAM_JSON);
    if (!pe) {
        refuse(n, "no_name", "the package has no param.json");
    } else if (pe->flags1 & ENCRYPTED) {
        refuse(n, "unsupported", "the package's param.json is encrypted");
    } else if (pe->size > MAX_PARAM) {
        refuse(n, "unsupported", "the package's param.json is too large to rewrite");
    } else if (cnt_region(&L->cnt, R_PARAM, pe->off, pe->size) != 0) {
        refuse(n, "unsupported", "the package's param.json sits where its header is");
    } else {
        char why[200];
        L->doc = scan_param(L->cnt.r[R_PARAM].b, pe->size, why, sizeof why);
        if (!L->doc) refuse(n, "unsupported", "the package's param.json does not read: %s", why);
        else if (L->doc->n == 0) refuse(n, "no_name", "the package's param.json holds no name (titleName)");
    }
    if (L->doc) {
        int i;
        n->count = L->doc->n;
        for (i = 0; i < L->doc->n; i++) {
            snprintf(n->entries[i].key, sizeof n->entries[i].key, "%s", L->doc->nm[i].key);
            snprintf(n->entries[i].name, sizeof n->entries[i].name, "%s", L->doc->nm[i].value);
        }
        n->default_index = pdoc_default(L->doc);
    }
    names_finish(n);
    if (!n->refusal) {
        const ent_t *t = cnt_entry(&L->cnt, ID_DIGESTS), *g = cnt_entry(&L->cnt, ID_GENERAL);
        const char *why;
        if (L->cnt.end < HDR_REGION) {
            refuse(n, "unsupported", "the package's container is too short to hold its header");
        } else if ((t && (t->size > MAX_TABLE || cnt_region(&L->cnt, R_TABLE, t->off, t->size) != 0)) ||
                   (g && (g->size > MAX_TABLE || cnt_region(&L->cnt, R_GENERAL, g->off, g->size) != 0))) {
            refuse(n, "unsupported", "the package's digest tables are laid out in a way this helper does not know");
        } else if ((why = ps5_holds(&L->cnt)) != NULL) {
            refuse(n, "unsupported",
                   "%s does not hold in this package, so its digests follow a rule this app does not know (or the "
                   "package is damaged)",
                   why);
        }
    }
    return 0;
}

static int targets(const pkg_names_t *n, int all, int *out) {
    int i, k = 0;
    for (i = 0; i < n->count; i++)
        if (all || !strcmp(n->entries[i].name, n->name)) out[k++] = i;
    return k;
}

/* The room a new name has (Ps5::names_with_room). */
static void with_room(const pkg_name_src_t *src, loaded_t *L) {
    pkg_names_t *n = L->names;
    size_t manifest = (size_t)-1, spare;
    int which[PKG_NAME_MAX_ENTRIES], k, i, def;
    si_t si;
    char scratch[160];
    if (n->refusal || !L->doc) return;
    /* A manifest that can't be read here limits nothing here: the rename reads it again and says. */
    if (si_read(src, L->flen, &si, scratch, sizeof scratch) == 1 && si.xml.ok && si.xml.size <= MAX_MANIFEST) {
        uint8_t *x = read_alloc(src, L->flen, si.xml.offset, si.xml.size);
        if (x) {
            manifest = manifest_room(x, (size_t)si.xml.size, n->name);
            free(x);
        }
    }
    k = targets(n, 0, which);
    n->room_default = param_room(L->doc, which, k);
    if (manifest < n->room_default) n->room_default = manifest;
    if (n->room_default > PKG_NAME_MAX_BYTES) n->room_default = PKG_NAME_MAX_BYTES;
    k = targets(n, 1, which);
    n->room_all = param_room(L->doc, which, k);
    if (manifest < n->room_all) n->room_all = manifest;
    if (n->room_all > PKG_NAME_MAX_BYTES) n->room_all = PKG_NAME_MAX_BYTES;
    spare = spare_ws(L->doc);
    def = pdoc_default(L->doc);
    n->room_shared = spare;
    for (i = 0; i < L->doc->n; i++) {
        size_t sl = L->doc->nm[i].span.e - L->doc->nm[i].span.s;
        snprintf(n->lang[i].key, sizeof n->lang[i].key, "%s", L->doc->nm[i].key);
        n->lang[i].used = sl > 2 ? sl - 2 : 0;
        n->lang[i].max = PKG_NAME_MAX_BYTES;
        if (i == def && manifest < n->lang[i].max) n->lang[i].max = manifest;
        n->room_shared += n->lang[i].used;
    }
    n->has_room = 1;
}

int pkg_name_read_src(const pkg_name_src_t *src, pkg_names_t *out, char *err, size_t cap) {
    loaded_t L;
    int rc = load(src, &L, err, cap);
    if (rc != 0) return rc;
    if (L.ps5) with_room(src, &L);
    memcpy(out, L.names, sizeof *out);
    loaded_free(&L);
    return 0;
}

static int is_space_cp(uint32_t c) {
    return (c >= 0x09 && c <= 0x0D) || c == 0x20 || c == 0x85 || c == 0xA0 || c == 0x1680 ||
           (c >= 0x2000 && c <= 0x200A) || c == 0x2028 || c == 0x2029 || c == 0x202F || c == 0x205F || c == 0x3000;
}

/* The code point at s[i] (valid UTF-8) and its length. */
static uint32_t cp_at(const unsigned char *s, size_t i, size_t *len) {
    unsigned char c = s[i];
    if (c < 0x80) {
        *len = 1;
        return c;
    }
    if (c < 0xE0) {
        *len = 2;
        return (uint32_t)(c & 0x1F) << 6 | (s[i + 1] & 0x3F);
    }
    if (c < 0xF0) {
        *len = 3;
        return (uint32_t)(c & 0x0F) << 12 | (uint32_t)(s[i + 1] & 0x3F) << 6 | (s[i + 2] & 0x3F);
    }
    *len = 4;
    return (uint32_t)(c & 0x07) << 18 | (uint32_t)(s[i + 1] & 0x3F) << 12 | (uint32_t)(s[i + 2] & 0x3F) << 6 |
           (s[i + 3] & 0x3F);
}

int pkg_name_clean(const char *name, char *out, size_t out_cap, const char **code, char *err, size_t cap) {
    const unsigned char *s = (const unsigned char *)name;
    size_t n = name ? strlen(name) : 0, a = 0, b, i, len;
    if (code) *code = NULL;
    if (!name || !utf8_ok(s, n)) {
        if (code) *code = "name_control";
        say(err, cap, "the name is not valid text");
        return PKG_NAME_ERR_REFUSED;
    }
    while (a < n && is_space_cp(cp_at(s, a, &len))) a += len;
    b = n;
    while (b > a) {
        size_t k = b - 1;
        while (k > a && (s[k] & 0xC0) == 0x80) k--;
        if (!is_space_cp(cp_at(s, k, &len))) break;
        b = k;
    }
    if (a == b) {
        if (code) *code = "name_empty";
        say(err, cap, "the name is empty");
        return PKG_NAME_ERR_REFUSED;
    }
    for (i = a; i < b; i += len) {
        uint32_t c = cp_at(s, i, &len);
        if (c < 0x20 || (c >= 0x7F && c <= 0x9F)) {
            if (code) *code = "name_control";
            say(err, cap, "the name holds a control character (a line break or a tab)");
            return PKG_NAME_ERR_REFUSED;
        }
    }
    if (b - a > PKG_NAME_MAX_BYTES) {
        if (code) *code = "name_too_long";
        say(err, cap,
            "the name is %zu bytes long; at most %u fit (about %u letters, fewer in scripts that take more bytes "
            "each)",
            b - a, PKG_NAME_MAX_BYTES, PKG_NAME_MAX_BYTES);
        return PKG_NAME_ERR_REFUSED;
    }
    if (b - a + 1 > out_cap) {
        say(err, cap, "the name does not fit");
        return PKG_NAME_ERR_REFUSED;
    }
    memcpy(out, s + a, b - a);
    out[b - a] = '\0';
    return 0;
}

static void label(const char *key, char *out, size_t cap) {
    if (!key[0]) snprintf(out, cap, "the name outside any language");
    else snprintf(out, cap, "\"%s\"", key);
}

/* The change as edits (index, name), sorted by index. -2 refused. */
static int make_edits(const pkg_names_t *n, const pkg_name_change_t *chg, edit_t *ed, int *ne, char *err, size_t cap) {
    int i, j, k = 0;
    if (chg->name) {
        char clean[PKG_NAME_TEXT_CAP];
        int which[PKG_NAME_MAX_ENTRIES], c;
        if (pkg_name_clean(chg->name, clean, sizeof clean, NULL, err, cap) != 0) return PKG_NAME_ERR_REFUSED;
        c = targets(n, chg->all_languages, which);
        for (i = 0; i < c; i++) {
            ed[k].i = which[i];
            snprintf(ed[k].name, sizeof ed[k].name, "%s", clean);
            k++;
        }
        *ne = k;
        return 0;
    }
    if (chg->n <= 0) {
        say(err, cap, "no names were given");
        return PKG_NAME_ERR_REFUSED;
    }
    for (j = 0; j < chg->n; j++) {
        char clean[PKG_NAME_TEXT_CAP], why[256], lb[64];
        int found = 0, q;
        label(chg->keys[j], lb, sizeof lb);
        for (q = 0; q < j; q++)
            if (!strcmp(chg->keys[q], chg->keys[j])) {
                say(err, cap, "%s is named twice", lb);
                return PKG_NAME_ERR_REFUSED;
            }
        if (pkg_name_clean(chg->names[j], clean, sizeof clean, NULL, why, sizeof why) != 0) {
            say(err, cap, "%s: %s", lb, why);
            return PKG_NAME_ERR_REFUSED;
        }
        for (i = 0; i < n->count; i++)
            if (!strcmp(n->entries[i].key, chg->keys[j])) {
                if (k >= PKG_NAME_MAX_ENTRIES) break;
                ed[k].i = i;
                snprintf(ed[k].name, sizeof ed[k].name, "%s", clean);
                k++;
                found = 1;
            }
        if (!found) {
            say(err, cap, "this package has no name for %s: a language's name can be changed, but a language can't be added",
                lb);
            return PKG_NAME_ERR_REFUSED;
        }
    }
    /* by index, stable */
    for (i = 1; i < k; i++) {
        edit_t t = ed[i];
        j = i;
        while (j > 0 && ed[j - 1].i > t.i) {
            ed[j] = ed[j - 1];
            j--;
        }
        ed[j] = t;
    }
    *ne = k;
    return 0;
}

void pkg_name_plan_free(pkg_name_plan_t *p) {
    int i;
    if (!p) return;
    for (i = 0; i < p->npatches; i++) free(p->patches[i].data);
    free(p->patches);
    free(p->expect);
    free(p->crc_blocks);
    memset(p, 0, sizeof *p);
}

static int src_read_cb(void *ctx, uint64_t off, void *buf, size_t len) { return rd(ctx, off, buf, len); }

/* Whether the package preview (pkg_info.c) reads `name` as the package's title. */
static int reader_reads(const pkg_name_src_t *src, uint64_t flen, const char *name) {
    pkg_info_t *info = calloc(1, sizeof *info);
    int r = 0;
    if (!info) return 0;
    if (!pkg_info_read(src_read_cb, (void *)src, flen, info)) r = !strcmp(info->title, name);
    free(info);
    return r;
}

typedef struct {
    uint8_t was[32], now[32];
} dpair_t;

static int u64_cmp(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return x < y ? -1 : x > y;
}

/* A ZIP member's CRC-32 in its local header and the central directory, brought up to date when
 * both held the right one for the member as it was. */
static int zip_crc(const pkg_name_src_t *src, uint64_t flen, const member_t *m, const uint8_t *old, const uint8_t *now, size_t n,
                   patches_t *ps, pkg_name_plan_t *plan) {
    uint8_t local[4], was[4], is[4];
    uint32_t c;
    if (!memcmp(old, now, n)) return 0;
    if (m->local + 18 > flen || rd(src, m->local + 14, local, 4) != 0) return -1;
    c = pkg_name_crc32(0, old, n);
    put_le32(was, c);
    if ((m->flags & 8) || memcmp(local, was, 4) != 0 || m->crc != c) return 0;
    put_le32(is, pkg_name_crc32(0, now, n));
    if (changed(ps, m->local + 14, 0, was, is, 4) || changed(ps, m->central + 16, 0, was, is, 4)) return -1;
    if (plan->nzip < 2) snprintf(plan->zip_members[plan->nzip++], sizeof plan->zip_members[0], "%s", m->name);
    return 0;
}

/* The trailing ZIP's part of a rename (Ps5::plan_zip). */
static int plan_zip(const pkg_name_src_t *src, uint64_t flen, const si_t *zip, const dpair_t d[3], patches_t *ps, pkg_name_plan_t *plan,
                    char *err, size_t cap) {
    int in_count = ps->n, i;
    pkg_name_patch_t *inc = ps->p;
    uint64_t *blocks = NULL;
    int nb = 0;
    for (i = 0; i < in_count; i++)
        if (inc[i].offset + inc[i].len > zip->zip_start) {
            say(err, cap, "the package's container runs into the ZIP that ends it");
            return PKG_NAME_ERR_REFUSED;
        }
    if (zip->crc.ok) {
        const member_t *m = &zip->crc;
        uint8_t *old, *now, *block;
        int total = 0;
        for (i = 0; i < in_count; i++)
            total += (int)((inc[i].offset + inc[i].len - 1) / BLOCK - inc[i].offset / BLOCK + 1);
        if (m->size != (zip->zip_start + BLOCK - 1) / BLOCK * 4 || m->size > MAX_CRC_TABLE) {
            say(err, cap,
                "the package's block checksums (playgo-chunk.crc) are not one per 64 KiB block, so they can't be "
                "brought up to date");
            return PKG_NAME_ERR_REFUSED;
        }
        blocks = malloc((size_t)(total ? total : 1) * sizeof *blocks);
        if (!blocks) goto oom;
        for (i = 0; i < in_count; i++) {
            uint64_t b;
            for (b = inc[i].offset / BLOCK; b <= (inc[i].offset + inc[i].len - 1) / BLOCK; b++) blocks[nb++] = b;
        }
        qsort(blocks, (size_t)nb, sizeof *blocks, u64_cmp);
        {
            int w = 0;
            for (i = 0; i < nb; i++)
                if (!w || blocks[w - 1] != blocks[i]) blocks[w++] = blocks[i];
            nb = w;
        }
        old = read_alloc(src, flen, m->offset, m->size);
        now = old ? malloc((size_t)m->size ? (size_t)m->size : 1) : NULL;
        block = malloc(BLOCK);
        if (!old || !now || !block) {
            free(old);
            free(now);
            free(block);
            goto oom;
        }
        memcpy(now, old, (size_t)m->size);
        for (i = 0; i < nb; i++) {
            uint64_t start = blocks[i] * BLOCK, len = zip->zip_start - start < BLOCK ? zip->zip_start - start : BLOCK;
            size_t at = (size_t)blocks[i] * 4;
            uint8_t c[4];
            int q;
            if (rd(src, start, block, (size_t)len) != 0) {
                free(old);
                free(now);
                free(block);
                free(blocks);
                say(err, cap, "the package can't be read");
                return PKG_NAME_ERR_READ;
            }
            put_le32(c, pkg_name_crc32c(0, block, (size_t)len));
            if (memcmp(old + at, c, 4) != 0) {
                free(old);
                free(now);
                free(block);
                free(blocks);
                say(err, cap,
                    "the package's block checksums (playgo-chunk.crc) don't match its bytes: it is damaged or made "
                    "another way, and is left as it is");
                return PKG_NAME_ERR_REFUSED;
            }
            /* the block with the container's changes written over it */
            for (q = 0; q < in_count; q++) {
                uint64_t ps0 = inc[q].offset, pe = inc[q].offset + inc[q].len, from, to;
                if (ps0 >= start + len || pe <= start) continue;
                from = ps0 > start ? ps0 : start;
                to = pe < start + len ? pe : start + len;
                memcpy(block + (from - start), inc[q].data + (from - ps0), (size_t)(to - from));
            }
            put_le32(now + at, pkg_name_crc32c(0, block, (size_t)len));
            if (changed(ps, m->offset, at, old + at, now + at, 4)) {
                free(old);
                free(now);
                free(block);
                goto oom;
            }
            inc = ps->p; /* the array may have moved */
        }
        free(block);
        if (zip_crc(src, flen, m, old, now, (size_t)m->size, ps, plan) != 0) {
            free(old);
            free(now);
            goto oom;
        }
        free(old);
        free(now);
        plan->crc_blocks = blocks;
        plan->ncrc = nb;
        blocks = NULL;
    }
    if (zip->xml.ok) {
        const member_t *m = &zip->xml;
        uint8_t *old, *now = NULL;
        static const char *const tags[3] = { "param-digest", "package-digest", "body-digest" };
        if (m->size > MAX_MANIFEST) {
            say(err, cap, "the package's manifest (pfsimage.xml) is too large to rewrite");
            return PKG_NAME_ERR_REFUSED;
        }
        old = read_alloc(src, flen, m->offset, m->size);
        if (!old) goto oom;
        if (strcmp(plan->previous, plan->name) != 0) {
            int r = set_manifest_name(old, (size_t)m->size, plan->previous, plan->name, &now, err, cap);
            if (r < 0) {
                free(old);
                return PKG_NAME_ERR_REFUSED;
            }
        }
        if (!now) {
            now = malloc((size_t)m->size ? (size_t)m->size : 1);
            if (!now) {
                free(old);
                goto oom;
            }
            memcpy(now, old, (size_t)m->size);
        }
        for (i = 0; i < 3; i++)
            if (set_manifest_digest(now, (size_t)m->size, tags[i], d[i].was, d[i].now, err, cap) != 0) {
                free(old);
                free(now);
                return PKG_NAME_ERR_REFUSED;
            }
        if (changed(ps, m->offset, 0, old, now, (size_t)m->size) ||
            zip_crc(src, flen, m, old, now, (size_t)m->size, ps, plan) != 0) {
            free(old);
            free(now);
            goto oom;
        }
        free(old);
        free(now);
    }
    return 0;
oom:
    free(blocks);
    say(err, cap, "out of memory");
    return PKG_NAME_ERR_READ;
}

/* The digests over param.json, innermost first, in the working copies (Ps5::plan). */
static int recompute(cnt_t *c, uint8_t param_digest[32], uint8_t body_digest[32], uint8_t package_digest[32]) {
    uint8_t d[32], sig[MOD_LEN];
    uint8_t *h = head(c);
    const ent_t *pe = cnt_entry(c, ID_PARAM_JSON);
    if (!pe || cnt_sha3(c, pe->off, pe->size, param_digest) != 0) return -1;
    if (set_slot(c, table_slot(c, ID_PARAM_JSON), param_digest) != 0) return -1;
    if (set_slot(c, ps5_param_slot(c), param_digest) != 0) return -1;
    if (entry_sha3(c, ID_GENERAL, d) != 0 || set_slot(c, table_slot(c, ID_GENERAL), d) != 0) return -1;
    if (ps5_rollup(c, d) != 0) return -1;
    memcpy(h + 0x100, d, 32);
    if (second_rollup(c, d) != 0) return -1;
    memcpy(h + 0x120, d, 32);
    if (entry_sha3(c, ID_DIGESTS, d) != 0) return -1;
    memcpy(h + 0x140, d, 32);
    if (cnt_sha3(c, c->body_off, c->body_size, body_digest) != 0) return -1;
    memcpy(h + 0x160, body_digest, 32);
    if (cnt_sha3(c, 0, 0xFE0, package_digest) != 0) return -1;
    memcpy(h + 0xFE0, package_digest, 32);
    if (cnt_sha3(c, 0, SIG_AT, d) != 0) return -1;
    pkg_name_rsa_metadata(d, 32, sig);
    memcpy(h + SIG_AT, sig, MOD_LEN);
    return 0;
}

int pkg_name_plan_src(const pkg_name_src_t *src, const pkg_name_change_t *chg, pkg_name_plan_t *plan, char *err, size_t cap) {
    loaded_t L;
    pkg_names_t *n;
    edit_t *ed = NULL, *real = NULL;
    int ne = 0, nr = 0, i, rc;
    patches_t ps = { 0 };
    uint8_t *saved[R_COUNT] = { 0 };
    memset(plan, 0, sizeof *plan);
    rc = load(src, &L, err, cap);
    if (rc != 0) return rc;
    n = L.names;
    if (n->refusal) {
        say(err, cap, "%s", n->reason);
        loaded_free(&L);
        return PKG_NAME_ERR_REFUSED;
    }
    ed = calloc(PKG_NAME_MAX_ENTRIES, sizeof *ed);
    real = calloc(PKG_NAME_MAX_ENTRIES, sizeof *real);
    plan->expect = calloc(PKG_NAME_MAX_ENTRIES, sizeof *plan->expect);
    if (!ed || !real || !plan->expect) {
        say(err, cap, "out of memory");
        rc = PKG_NAME_ERR_READ;
        goto out;
    }
    rc = make_edits(n, chg, ed, &ne, err, cap);
    if (rc != 0) goto out;
    /* new_plan: a name set to what it already holds is left alone, byte for byte */
    for (i = 0; i < ne; i++)
        if (strcmp(n->entries[ed[i].i].name, ed[i].name)) real[nr++] = ed[i];
    plan->count = n->count;
    memcpy(plan->expect, n->entries, (size_t)n->count * sizeof *plan->expect);
    for (i = 0; i < nr; i++) snprintf(plan->expect[real[i].i].name, PKG_NAME_TEXT_CAP, "%s", real[i].name);
    snprintf(plan->previous, sizeof plan->previous, "%s", n->name);
    if (n->default_index >= 0) snprintf(plan->name, sizeof plan->name, "%s", plan->expect[n->default_index].name);
    else snprintf(plan->name, sizeof plan->name, "%s", n->name);
    plan->changed = nr;
    plan->len = L.flen;
    plan->reader_reads_name = reader_reads(src, L.flen, n->name);
    if (nr == 0) goto out;
    {
        reg_t *pr = &L.cnt.r[R_PARAM];
        uint8_t *np = edit_param(pr->b, pr->len, L.doc, real, nr, err, cap);
        dpair_t dg[3];
        const char *why;
        static const int keep[3] = { R_PARAM, R_TABLE, R_GENERAL };
        si_t zip;
        int z;
        if (!np) {
            rc = PKG_NAME_ERR_REFUSED;
            goto out;
        }
        for (i = 0; i < R_COUNT; i++) {
            reg_t *r = &L.cnt.r[i];
            if (!r->b) continue;
            /* cnt_region never loads more than MAX_TABLE; checked here too */
            saved[i] = r->len <= MAX_TABLE ? malloc(r->len ? r->len : 1) : NULL;
            if (!saved[i]) {
                free(np);
                say(err, cap, "out of memory");
                rc = PKG_NAME_ERR_READ;
                goto out;
            }
            memcpy(saved[i], r->b, r->len);
        }
        if (cnt_sha3(&L.cnt, pr->at, pr->len, dg[0].was) != 0) {
            free(np);
            say(err, cap, "the container lost an entry while it was read");
            rc = PKG_NAME_ERR_REFUSED;
            goto out;
        }
        memcpy(dg[1].was, head(&L.cnt) + 0xFE0, 32);
        memcpy(dg[2].was, head(&L.cnt) + 0x160, 32);
        memcpy(pr->b, np, pr->len);
        free(np);
        if (recompute(&L.cnt, dg[0].now, dg[2].now, dg[1].now) != 0) {
            say(err, cap, "the container lost an entry while it was read");
            rc = PKG_NAME_ERR_REFUSED;
            goto out;
        }
        if ((why = ps5_holds(&L.cnt)) != NULL) {
            say(err, cap, "the renamed container did not come out right (%s does not hold); nothing was changed", why);
            rc = PKG_NAME_ERR_REFUSED;
            goto out;
        }
        /* the patches, region by region as the engine makes them */
        for (i = 0; i < 3; i++) {
            reg_t *r = &L.cnt.r[keep[i]];
            if (r->b && changed(&ps, L.cnt_offset, (size_t)r->at, saved[keep[i]], r->b, r->len)) goto oom;
        }
        if (changed(&ps, L.cnt_offset, 0x100, saved[R_HEAD] + 0x100, head(&L.cnt) + 0x100, 0x80) ||
            changed(&ps, L.cnt_offset, 0xFE0, saved[R_HEAD] + 0xFE0, head(&L.cnt) + 0xFE0, HDR_REGION - 0xFE0))
            goto oom;
        z = si_read(src, L.flen, &zip, err, cap);
        if (z < 0) {
            rc = PKG_NAME_ERR_READ;
            goto out;
        }
        if (z == 1) {
            rc = plan_zip(src, L.flen, &zip, dg, &ps, plan, err, cap);
            if (rc != 0) goto out;
        }
        qsort(ps.p, (size_t)ps.n, sizeof *ps.p, patch_cmp);
        {
            uint64_t end = 0;
            for (i = 0; i < ps.n; i++) {
                if (ps.p[i].offset < end || ps.p[i].offset + ps.p[i].len > plan->len) {
                    say(err, cap, "the planned changes overlap; nothing was changed");
                    rc = PKG_NAME_ERR_REFUSED;
                    goto out;
                }
                end = ps.p[i].offset + ps.p[i].len;
            }
        }
    }
    goto out;
oom:
    say(err, cap, "out of memory");
    rc = PKG_NAME_ERR_READ;
out:
    plan->patches = ps.p;
    plan->npatches = ps.n;
    for (i = 0; i < R_COUNT; i++) free(saved[i]);
    free(ed);
    free(real);
    loaded_free(&L);
    if (rc != 0) pkg_name_plan_free(plan);
    return rc;
}

int pkg_name_check_src(const pkg_name_src_t *src, const pkg_name_plan_t *plan, char *err, size_t cap) {
    loaded_t L;
    pkg_names_t *n;
    char why[400];
    int rc, i;
    rc = load(src, &L, why, sizeof why);
    if (rc != 0) {
        say(err, cap, "the renamed package does not check out: %s", why);
        return PKG_NAME_ERR_REFUSED;
    }
    n = L.names;
#define WRONG(...)                                                       \
    do {                                                                 \
        snprintf(why, sizeof why, __VA_ARGS__);                          \
        say(err, cap, "the renamed package does not check out: %s", why); \
        loaded_free(&L);                                                 \
        return PKG_NAME_ERR_REFUSED;                                     \
    } while (0)
    if (n->refusal) WRONG("%s", n->reason);
    if (n->count != plan->count || strcmp(n->name, plan->name)) WRONG("its names are not the ones written");
    for (i = 0; i < n->count; i++)
        if (strcmp(n->entries[i].key, plan->expect[i].key) || strcmp(n->entries[i].name, plan->expect[i].name))
            WRONG("its names are not the ones written");
    if (L.flen != plan->len) WRONG("its length changed");
    if (plan->changed > 0) {
        uint8_t d[32], sig[MOD_LEN];
        if (cnt_sha3(&L.cnt, 0, SIG_AT, d) != 0) WRONG("its header does not read");
        pkg_name_rsa_metadata(d, 32, sig);
        if (memcmp(sig, head(&L.cnt) + SIG_AT, MOD_LEN) != 0) WRONG("its header signature is not the one written");
    }
    if (plan->ncrc || plan->nzip) {
        si_t zip;
        if (si_read(src, L.flen, &zip, why, sizeof why) != 1) WRONG("the ZIP that ends it no longer reads");
        if (zip.crc.ok) {
            uint8_t *block = malloc(BLOCK);
            if (!block) WRONG("out of memory");
            for (i = 0; i < plan->ncrc; i++) {
                uint64_t b = plan->crc_blocks[i], start = b * BLOCK,
                         len = zip.zip_start - start < BLOCK ? zip.zip_start - start : BLOCK;
                uint8_t held[4], c[4];
                if (rd(src, start, block, (size_t)len) != 0 || rd(src, zip.crc.offset + b * 4, held, 4) != 0) {
                    free(block);
                    WRONG("block %llu does not read", (unsigned long long)b);
                }
                put_le32(c, pkg_name_crc32c(0, block, (size_t)len));
                if (memcmp(held, c, 4) != 0) {
                    free(block);
                    WRONG("block %llu's checksum is wrong", (unsigned long long)b);
                }
            }
            free(block);
        }
        for (i = 0; i < plan->nzip; i++) {
            const member_t *m = !strcmp(zip.crc.name, plan->zip_members[i]) && zip.crc.ok ? &zip.crc
                                : !strcmp(zip.xml.name, plan->zip_members[i]) && zip.xml.ok ? &zip.xml
                                                                                            : NULL;
            uint8_t *data, local[4], c[4];
            uint32_t crc;
            if (!m) WRONG("%s is gone from its ZIP", plan->zip_members[i]);
            data = read_alloc(src, L.flen, m->offset, m->size);
            if (!data) WRONG("%s does not read", plan->zip_members[i]);
            crc = pkg_name_crc32(0, data, (size_t)m->size);
            free(data);
            put_le32(c, crc);
            if (m->crc != crc || rd(src, m->local + 14, local, 4) != 0 || memcmp(local, c, 4) != 0)
                WRONG("%s's ZIP checksum is wrong", plan->zip_members[i]);
        }
    }
    if (plan->reader_reads_name) {
        pkg_info_t *info = calloc(1, sizeof *info);
        const char *bad;
        if (!info) WRONG("out of memory");
        bad = pkg_info_read(src_read_cb, (void *)src, L.flen, info);
        if (bad) {
            free(info);
            WRONG("it no longer reads (%s)", bad);
        }
        if (strcmp(info->title, plan->name)) {
            snprintf(why, sizeof why, "it reads as \"%.200s\"", info->title);
            free(info);
            say(err, cap, "the renamed package does not check out: %s", why);
            loaded_free(&L);
            return PKG_NAME_ERR_REFUSED;
        }
        free(info);
    }
#undef WRONG
    loaded_free(&L);
    return 0;
}

/* ---- the same over a file, and over a stream ---- */

static int fd_src_read(void *ctx, uint64_t off, void *buf, size_t len) { return rd_fd(*(int *)ctx, off, buf, len); }

/* A reader over the regular file open on *fd: 0, or -1. */
static int fd_src(int *fd, pkg_name_src_t *s) {
    struct stat st;
    if (fstat(*fd, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
    s->read = fd_src_read;
    s->ctx = fd;
    s->len = (uint64_t)st.st_size;
    return 0;
}

int pkg_name_read(int fd, pkg_names_t *out, char *err, size_t cap) {
    pkg_name_src_t s;
    if (fd_src(&fd, &s) != 0) {
        say(err, cap, "the package can't be read");
        return PKG_NAME_ERR_READ;
    }
    return pkg_name_read_src(&s, out, err, cap);
}

int pkg_name_plan(int fd, const pkg_name_change_t *chg, pkg_name_plan_t *plan, char *err, size_t cap) {
    pkg_name_src_t s;
    if (fd_src(&fd, &s) != 0) {
        memset(plan, 0, sizeof *plan);
        say(err, cap, "the package can't be read");
        return PKG_NAME_ERR_READ;
    }
    return pkg_name_plan_src(&s, chg, plan, err, cap);
}

int pkg_name_check(int fd, const pkg_name_plan_t *plan, char *err, size_t cap) {
    pkg_name_src_t s;
    if (fd_src(&fd, &s) != 0) {
        say(err, cap, "the renamed package does not check out: it can't be read");
        return PKG_NAME_ERR_REFUSED;
    }
    return pkg_name_check_src(&s, plan, err, cap);
}

void pkg_name_overlay(const pkg_name_plan_t *plan, uint64_t off, void *buf, size_t len) {
    int lo = 0, hi, i;
    if (!plan || !len) return;
    /* the first patch that ends past off (patches are in offset order and never overlap) */
    hi = plan->npatches;
    while (lo < hi) {
        int mid = lo + (hi - lo) / 2;
        if (plan->patches[mid].offset + plan->patches[mid].len <= off) lo = mid + 1;
        else hi = mid;
    }
    for (i = lo; i < plan->npatches; i++) {
        const pkg_name_patch_t *p = &plan->patches[i];
        uint64_t from, to;
        if (p->offset >= off + len) break;
        from = p->offset > off ? p->offset : off;
        to = p->offset + p->len < off + len ? p->offset + p->len : off + len;
        memcpy((uint8_t *)buf + (from - off), p->data + (from - p->offset), (size_t)(to - from));
    }
}

typedef struct {
    const pkg_name_src_t *base;
    const pkg_name_plan_t *plan;
} overlay_t;

static int overlay_read(void *ctx, uint64_t off, void *buf, size_t len) {
    const overlay_t *o = ctx;
    if (rd(o->base, off, buf, len) != 0) return -1;
    pkg_name_overlay(o->plan, off, buf, len);
    return 0;
}

int pkg_name_plan_stream(const pkg_name_src_t *src, const pkg_name_change_t *chg, pkg_name_plan_t *plan, char *err,
                         size_t cap) {
    overlay_t o;
    pkg_name_src_t renamed;
    int rc = pkg_name_plan_src(src, chg, plan, err, cap);
    if (rc != 0) return rc;
    if (plan->npatches == 0) return 0;
    o.base = src;
    o.plan = plan;
    renamed.read = overlay_read;
    renamed.ctx = &o;
    renamed.len = src->len;
    rc = pkg_name_check_src(&renamed, plan, err, cap);
    if (rc != 0) pkg_name_plan_free(plan);
    return rc;
}

/* ---- writing it: the undo journal ---- */

#define JOURNAL_MAGIC "P5UNDO01"
#define JOURNAL_MAX (256ull << 20)

int pkg_name_journal_path(const char *path, char *out, size_t cap) {
    const char *slash = strrchr(path, '/');
    int k;
    if (slash) k = snprintf(out, cap, "%.*s/.%s.name-undo", (int)(slash - path), path, slash + 1);
    else k = snprintf(out, cap, ".%s.name-undo", path);
    return k > 0 && (size_t)k < cap ? 0 : -1;
}

static void sync_dir_of(const char *path) {
    char dir[1024];
    const char *slash = strrchr(path, '/');
    int fd;
    if (!slash) snprintf(dir, sizeof dir, ".");
    else if (slash == path) snprintf(dir, sizeof dir, "/");
    else snprintf(dir, sizeof dir, "%.*s", (int)(slash - path), path);
    fd = open(dir, O_RDONLY);
    if (fd >= 0) {
        (void)fsync(fd);
        close(fd);
    }
}

int pkg_name_settle(const char *path, int *restored, char *err, size_t cap) {
    char jp[1100];
    struct stat st;
    uint8_t *j = NULL;
    int jfd, fd = -1;
    size_t n, at;
    uint64_t len;
    uint32_t count, i;
    if (restored) *restored = 0;
    if (pkg_name_journal_path(path, jp, sizeof jp) != 0) {
        say(err, cap, "the path is too long");
        return -1;
    }
    jfd = open(jp, O_RDONLY);
    if (jfd < 0) return 0;
    if (fstat(jfd, &st) != 0 || !S_ISREG(st.st_mode) || (uint64_t)st.st_size > JOURNAL_MAX) {
        close(jfd);
        say(err, cap, "an earlier rename's undo journal can't be read");
        return -1;
    }
    n = (size_t)st.st_size;
    j = malloc(n ? n : 1);
    if (!j || (n && rd_fd(jfd, 0, j, n) != 0)) {
        close(jfd);
        free(j);
        say(err, cap, "an earlier rename's undo journal can't be read");
        return -1;
    }
    close(jfd);
    /* A journal that is not whole was being written when it stopped: the package had not been
     * touched yet (it is written only once its journal is on disk). */
    if (n < 24 || memcmp(j, JOURNAL_MAGIC, 8) != 0 || pkg_name_crc32(0, j, n - 4) != le32(j + n - 4)) {
        free(j);
        (void)unlink(jp);
        sync_dir_of(jp);
        return 0;
    }
    len = le64(j + 8);
    count = le32(j + 16);
    fd = open(path, O_RDWR);
    if (fd < 0 || fstat(fd, &st) != 0 || (uint64_t)st.st_size != len) {
        if (fd >= 0) close(fd);
        free(j);
        say(err, cap, "an earlier rename of this package was cut off, and the package is no longer the one it "
                      "changed; its undo journal is left beside it");
        return -1;
    }
    at = 20;
    for (i = 0; i < count; i++) {
        uint64_t off;
        uint32_t l;
        if (at + 12 > n - 4) break;
        off = le64(j + at);
        l = le32(j + at + 8);
        at += 12;
        if (l > n - 4 - at || wr(fd, off, j + at, l) != 0) {
            close(fd);
            free(j);
            say(err, cap, "an earlier rename's undo journal could not be applied");
            return -1;
        }
        at += l;
    }
    if (fsync(fd) != 0) {
        close(fd);
        free(j);
        say(err, cap, "an earlier rename's undo journal could not be applied");
        return -1;
    }
    close(fd);
    free(j);
    (void)unlink(jp);
    sync_dir_of(jp);
    if (restored) *restored = 1;
    return 0;
}

/* The journal: magic, the package's length, the patch count, each patch's offset, length and the
 * bytes it overwrites, and a CRC-32 of all of it. On disk (fsync'd) before 0 is returned. */
static int write_journal(const char *jp, int fd, const pkg_name_plan_t *plan, char *err, size_t cap) {
    size_t n = 24, at = 20;
    uint8_t *j;
    int i, jfd;
    for (i = 0; i < plan->npatches; i++) n += 12 + plan->patches[i].len;
    j = malloc(n);
    if (!j) {
        say(err, cap, "out of memory");
        return -1;
    }
    memcpy(j, JOURNAL_MAGIC, 8);
    put_le64(j + 8, plan->len);
    put_le32(j + 16, (uint32_t)plan->npatches);
    for (i = 0; i < plan->npatches; i++) {
        put_le64(j + at, plan->patches[i].offset);
        put_le32(j + at + 8, plan->patches[i].len);
        at += 12;
        if (rd_fd(fd, plan->patches[i].offset, j + at, plan->patches[i].len) != 0) {
            free(j);
            say(err, cap, "the package can't be read");
            return -1;
        }
        at += plan->patches[i].len;
    }
    put_le32(j + at, pkg_name_crc32(0, j, at));
    jfd = open(jp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (jfd < 0 || wr(jfd, 0, j, n) != 0 || fsync(jfd) != 0) {
        if (jfd >= 0) close(jfd);
        (void)unlink(jp);
        free(j);
        say(err, cap, "the undo journal can't be written beside the package (is the drive read-only or full?)");
        return -1;
    }
    close(jfd);
    free(j);
    sync_dir_of(jp);
    return 0;
}

int pkg_name_apply(const char *path, const pkg_name_change_t *chg, pkg_name_plan_t *plan, char *warning,
                   size_t wcap, char *err, size_t cap) {
    char jp[1100], why[400];
    int fd, rc, i, wrote = 0;
    if (warning && wcap) warning[0] = '\0';
    memset(plan, 0, sizeof *plan);
    if (pkg_name_journal_path(path, jp, sizeof jp) != 0) {
        say(err, cap, "the path is too long");
        return PKG_NAME_ERR_READ;
    }
    if (pkg_name_settle(path, NULL, err, cap) != 0) return PKG_NAME_ERR_READ;
    fd = open(path, O_RDWR);
    if (fd < 0) {
        say(err, cap, errno == EROFS || errno == EACCES || errno == EPERM
                          ? "the package can't be written where it is (the drive or share is read-only)"
                          : "the package can't be opened");
        return PKG_NAME_ERR_READ;
    }
    rc = pkg_name_plan(fd, chg, plan, err, cap);
    if (rc != 0 || plan->npatches == 0) {
        close(fd);
        return rc;
    }
    if (write_journal(jp, fd, plan, err, cap) != 0) {
        close(fd);
        pkg_name_plan_free(plan);
        return PKG_NAME_ERR_READ;
    }
    for (i = 0; i < plan->npatches; i++) {
        if (wr(fd, plan->patches[i].offset, plan->patches[i].data, plan->patches[i].len) != 0) break;
        wrote = 1;
    }
    if (i == plan->npatches && fsync(fd) == 0) {
        rc = pkg_name_check(fd, plan, why, sizeof why);
        if (rc == 0) {
            close(fd);
            if (unlink(jp) != 0) {
                /* An emptied journal is one that was never finished: a later open drops it and
                 * leaves the package alone, instead of undoing this rename. */
                int t = open(jp, O_WRONLY | O_TRUNC);
                if (t < 0 || fsync(t) != 0) {
                    if (warning)
                        say(warning, wcap,
                            "the name is changed, but its undo journal could not be removed; opening the package "
                            "here again may undo the change");
                }
                if (t >= 0) close(t);
            } else sync_dir_of(jp);
            return 0;
        }
        say(err, cap, "%s; the package was put back as it was", why);
    } else {
        say(err, cap, "the package could not be written; it was put back as it was");
    }
    close(fd);
    (void)wrote;
    /* put back from the journal (the same code a later open would run) */
    if (pkg_name_settle(path, NULL, why, sizeof why) != 0)
        say(err, cap, "the rename failed and the package could not be put back yet (%s): it is put back the next "
                      "time it is opened here",
            why);
    pkg_name_plan_free(plan);
    return PKG_NAME_ERR_REFUSED;
}

/* ---- JSON ---- */

typedef struct {
    char *b;
    size_t cap, n;
    int over;
} jb_t;

static void jb_put(jb_t *j, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void jb_put(jb_t *j, const char *fmt, ...) {
    va_list ap;
    int k;
    if (j->over) return;
    va_start(ap, fmt);
    k = vsnprintf(j->b + j->n, j->cap - j->n, fmt, ap);
    va_end(ap);
    if (k < 0 || (size_t)k >= j->cap - j->n) j->over = 1;
    else j->n += (size_t)k;
}

/* "text" as a JSON string (invalid UTF-8 and control bytes read '?'). */
static void jb_str(jb_t *j, const char *s) {
    const unsigned char *p = (const unsigned char *)s;
    size_t n = strlen(s), i = 0;
    jb_put(j, "\"");
    while (i < n && !j->over) {
        unsigned char c = p[i];
        if (c == '"' || c == '\\') {
            jb_put(j, "\\%c", c);
            i++;
        } else if (c < 0x20) {
            jb_put(j, "?");
            i++;
        } else if (c < 0x80) {
            jb_put(j, "%c", c);
            i++;
        } else {
            size_t need = c >= 0xF0 ? 4 : c >= 0xE0 ? 3 : 2;
            if (i + need <= n && utf8_ok(p + i, need)) {
                jb_put(j, "%.*s", (int)need, (const char *)p + i);
                i += need;
            } else {
                jb_put(j, "?");
                i++;
            }
        }
    }
    jb_put(j, "\"");
}

static void jb_entries(jb_t *j, const pkg_name_entry_t *e, int n) {
    int i;
    jb_put(j, "[");
    for (i = 0; i < n; i++) {
        jb_put(j, "%s{\"key\":", i ? "," : "");
        jb_str(j, e[i].key);
        jb_put(j, ",\"name\":");
        jb_str(j, e[i].name);
        jb_put(j, "}");
    }
    jb_put(j, "]");
}

int pkg_name_names_json(const pkg_names_t *n, char *out, size_t cap) {
    jb_t j = { out, cap, 0, 0 };
    int i;
    jb_put(&j, "{\"platform\":");
    jb_str(&j, n->platform);
    jb_put(&j, ",\"content_id\":");
    jb_str(&j, n->content_id);
    jb_put(&j, ",\"name\":");
    jb_str(&j, n->name);
    jb_put(&j, ",\"default_language\":");
    if (n->default_index >= 0) jb_str(&j, n->entries[n->default_index].key);
    else jb_put(&j, "null");
    jb_put(&j, ",\"entries\":");
    jb_entries(&j, n->entries, n->count);
    jb_put(&j, ",\"other_names\":%d,\"refusal\":", n->other_names);
    if (n->refusal) {
        jb_put(&j, "{\"code\":");
        jb_str(&j, n->refusal);
        jb_put(&j, ",\"reason\":");
        jb_str(&j, n->reason);
        jb_put(&j, "}");
    } else jb_put(&j, "null");
    jb_put(&j, ",\"max_bytes\":%u,\"room\":", PKG_NAME_MAX_BYTES);
    if (n->has_room) {
        jb_put(&j, "{\"default_name\":%zu,\"all_languages\":%zu,\"shared\":%zu,\"languages\":[", n->room_default,
               n->room_all, n->room_shared);
        for (i = 0; i < n->count; i++) {
            jb_put(&j, "%s{\"key\":", i ? "," : "");
            jb_str(&j, n->lang[i].key);
            jb_put(&j, ",\"used\":%zu,\"max\":%zu}", n->lang[i].used, n->lang[i].max);
        }
        jb_put(&j, "]}");
    } else jb_put(&j, "null");
    jb_put(&j, "}");
    return j.over ? -1 : (int)j.n;
}

int pkg_name_plan_json(const pkg_name_plan_t *p, const char *warning, char *out, size_t cap) {
    jb_t j = { out, cap, 0, 0 };
    uint64_t bytes = 0;
    int i;
    for (i = 0; i < p->npatches; i++) bytes += p->patches[i].len;
    jb_put(&j, "{\"platform\":\"ps5\",\"previous\":");
    jb_str(&j, p->previous);
    jb_put(&j, ",\"name\":");
    jb_str(&j, p->name);
    jb_put(&j, ",\"changed\":%d,\"entries\":", p->changed);
    jb_entries(&j, p->expect, p->count);
    jb_put(&j, ",\"written_bytes\":%llu", (unsigned long long)bytes);
    if (warning && warning[0]) {
        jb_put(&j, ",\"warning\":");
        jb_str(&j, warning);
    }
    jb_put(&j, "}");
    return j.over ? -1 : (int)j.n;
}
