#include "ssh_buf.h"

#include <string.h>

void sshr_init(sshr_t *r, const void *p, size_t n) {
    r->p = p;
    r->n = n;
    r->bad = 0;
}

static int need(sshr_t *r, size_t k) {
    if (r->bad || r->n < k) {
        r->bad = 1;
        return 0;
    }
    return 1;
}

uint8_t sshr_u8(sshr_t *r) {
    uint8_t v;
    if (!need(r, 1)) return 0;
    v = r->p[0];
    r->p++;
    r->n--;
    return v;
}

uint32_t ssh_get_u32(const uint8_t *p) {
    return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

void ssh_put_u32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

uint32_t sshr_u32(sshr_t *r) {
    uint32_t v;
    if (!need(r, 4)) return 0;
    v = ssh_get_u32(r->p);
    r->p += 4;
    r->n -= 4;
    return v;
}

uint64_t sshr_u64(sshr_t *r) {
    uint64_t hi = sshr_u32(r);
    return hi << 32 | sshr_u32(r);
}

int sshr_bool(sshr_t *r) { return sshr_u8(r) != 0; }

int sshr_bytes(sshr_t *r, const uint8_t **out, size_t len) {
    if (!need(r, len)) return -1;
    *out = r->p;
    r->p += len;
    r->n -= len;
    return 0;
}

int sshr_str(sshr_t *r, const uint8_t **out, size_t *len) {
    uint32_t l = sshr_u32(r);
    if (r->bad) return -1;
    if (sshr_bytes(r, out, l) != 0) return -1;
    *len = l;
    return 0;
}

int sshr_mpint_pos(sshr_t *r, const uint8_t **out, size_t *len) {
    const uint8_t *p;
    size_t n;
    if (sshr_str(r, &p, &n) != 0) return -1;
    if (n > 0 && (p[0] & 0x80)) { /* negative */
        r->bad = 1;
        return -1;
    }
    while (n > 0 && p[0] == 0) {
        p++;
        n--;
    }
    *out = p;
    *len = n;
    return 0;
}

int sshr_done(const sshr_t *r) { return !r->bad && r->n == 0; }

void sshw_init(sshw_t *w, void *p, size_t cap) {
    w->p = p;
    w->cap = cap;
    w->len = 0;
    w->bad = 0;
}

void sshw_bytes(sshw_t *w, const void *p, size_t n) {
    if (w->bad || w->cap - w->len < n) {
        w->bad = 1;
        return;
    }
    if (n) memcpy(w->p + w->len, p, n);
    w->len += n;
}

void sshw_u8(sshw_t *w, uint8_t v) { sshw_bytes(w, &v, 1); }

void sshw_u32(sshw_t *w, uint32_t v) {
    uint8_t b[4];
    ssh_put_u32(b, v);
    sshw_bytes(w, b, 4);
}

void sshw_u64(sshw_t *w, uint64_t v) {
    sshw_u32(w, (uint32_t)(v >> 32));
    sshw_u32(w, (uint32_t)v);
}

void sshw_str(sshw_t *w, const void *p, size_t n) {
    if (n > 0xffffffffu) {
        w->bad = 1;
        return;
    }
    sshw_u32(w, (uint32_t)n);
    sshw_bytes(w, p, n);
}

void sshw_cstr(sshw_t *w, const char *s) { sshw_str(w, s, strlen(s)); }

void sshw_mpint(sshw_t *w, const uint8_t *mag, size_t n) {
    while (n > 0 && mag[0] == 0) {
        mag++;
        n--;
    }
    if (n > 0 && (mag[0] & 0x80)) {
        sshw_u32(w, (uint32_t)(n + 1));
        sshw_u8(w, 0);
        sshw_bytes(w, mag, n);
    } else {
        sshw_str(w, mag, n);
    }
}

int ssh_namelist_has(const uint8_t *list, size_t len, const char *name) {
    size_t nl = strlen(name), i = 0;
    if (nl == 0) return 0;
    while (i <= len) {
        size_t j = i;
        while (j < len && list[j] != ',') j++;
        if (j - i == nl && memcmp(list + i, name, nl) == 0) return 1;
        i = j + 1;
    }
    return 0;
}

int ssh_namelist_pick(const char *ours, const uint8_t *theirs, size_t tlen, char *out, size_t cap) {
    const char *s = ours;
    while (*s) {
        const char *e = strchr(s, ',');
        size_t n = e ? (size_t)(e - s) : strlen(s);
        char one[128];
        if (n > 0 && n < sizeof one) {
            memcpy(one, s, n);
            one[n] = '\0';
            if (ssh_namelist_has(theirs, tlen, one)) {
                if (n >= cap) return -1;
                memcpy(out, one, n + 1);
                return 0;
            }
        }
        if (!e) break;
        s = e + 1;
    }
    return -1;
}

static const char k_b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

int ssh_b64_enc(const uint8_t *in, size_t n, char *out, size_t cap, int nopad) {
    size_t i, o = 0;
    if (cap == 0) return -1;
    for (i = 0; i < n; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16;
        size_t k = n - i < 3 ? n - i : 3, j, emit;
        if (k > 1) v |= (uint32_t)in[i + 1] << 8;
        if (k > 2) v |= in[i + 2];
        emit = nopad ? k + 1 : 4;
        if (cap - o <= emit) return -1;
        for (j = 0; j < 4; j++) {
            if (j <= k) out[o++] = k_b64[(v >> (18 - 6 * j)) & 63];
            else if (!nopad) out[o++] = '=';
        }
    }
    out[o] = '\0';
    return (int)o;
}

static int b64v(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

long ssh_b64_dec(const char *in, size_t n, uint8_t *out, size_t cap) {
    uint32_t acc = 0;
    int bits = 0, pad = 0;
    size_t i, o = 0;
    for (i = 0; i < n; i++) {
        char c = in[i];
        int v;
        if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue;
        if (c == '=') {
            pad++;
            continue;
        }
        if (pad) return -1; /* data after padding */
        v = b64v(c);
        if (v < 0) return -1;
        acc = (acc << 6 | (uint32_t)v) & 0xffffffu;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (o >= cap) return -1;
            out[o++] = (uint8_t)(acc >> bits);
        }
    }
    if (pad > 2 || bits >= 6) return -1;
    return (long)o;
}
