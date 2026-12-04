/* Bounded readers and writers for SSH wire data (RFC 4251 section 5): every read is checked
 * against the bytes left, and a failed read leaves the reader in a failed state that every later
 * read reports too, so a parser can check once at the end. Pure; host-tested and fuzzed. */
#ifndef PS5UPLOAD_SSH_BUF_H
#define PS5UPLOAD_SSH_BUF_H

#include <stddef.h>
#include <stdint.h>

typedef struct {
    const uint8_t *p;
    size_t n; /* bytes left */
    int bad;  /* a read ran past the end (or a value was out of range) */
} sshr_t;

void sshr_init(sshr_t *r, const void *p, size_t n);
uint8_t sshr_u8(sshr_t *r);
uint32_t sshr_u32(sshr_t *r);
uint64_t sshr_u64(sshr_t *r);
int sshr_bool(sshr_t *r);
/* A string: *out points into the buffer (not NUL-terminated), *len its length. 0 or -1. */
int sshr_str(sshr_t *r, const uint8_t **out, size_t *len);
/* Raw bytes. 0 or -1. */
int sshr_bytes(sshr_t *r, const uint8_t **out, size_t len);
/* An mpint that must be non-negative: its magnitude without leading zero bytes. 0 or -1. */
int sshr_mpint_pos(sshr_t *r, const uint8_t **out, size_t *len);
/* 1 when the reader is good and has nothing left. */
int sshr_done(const sshr_t *r);

/* A writer into a caller's buffer; an overflow sets `bad` and writes nothing more. */
typedef struct {
    uint8_t *p;
    size_t cap;
    size_t len;
    int bad;
} sshw_t;

void sshw_init(sshw_t *w, void *p, size_t cap);
void sshw_u8(sshw_t *w, uint8_t v);
void sshw_u32(sshw_t *w, uint32_t v);
void sshw_u64(sshw_t *w, uint64_t v);
void sshw_bytes(sshw_t *w, const void *p, size_t n);
void sshw_str(sshw_t *w, const void *p, size_t n);
void sshw_cstr(sshw_t *w, const char *s);
/* An mpint of a non-negative big-endian magnitude (leading zeros dropped, a 0 byte added when the
 * top bit is set). */
void sshw_mpint(sshw_t *w, const uint8_t *mag, size_t n);

void ssh_put_u32(uint8_t *p, uint32_t v);
uint32_t ssh_get_u32(const uint8_t *p);

/* Name-lists (comma-separated, RFC 4251): 1 when `name` is one of the list's names. */
int ssh_namelist_has(const uint8_t *list, size_t len, const char *name);
/* The first name of `ours` (a C string list) that `theirs` has, copied into out (cap bytes).
 * 0, or -1 when they share none. */
int ssh_namelist_pick(const char *ours, const uint8_t *theirs, size_t tlen, char *out, size_t cap);

/* Base64 (standard alphabet). enc: no padding when nopad; returns the length written (out gets a
 * NUL) or -1 when it does not fit. dec: skips whitespace, accepts padding; returns the byte count
 * or -1 on bad input or overflow. */
int ssh_b64_enc(const uint8_t *in, size_t n, char *out, size_t cap, int nopad);
long ssh_b64_dec(const char *in, size_t n, uint8_t *out, size_t cap);

#endif
