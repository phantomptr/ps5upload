/* See http_auth.h. */
#include "http_auth.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bearssl.h"
#include "nio.h"

static int lower(int c) { return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c; }

static int eq_ci(const char *a, size_t an, const char *b) {
    size_t i;
    if (an != strlen(b)) return 0;
    for (i = 0; i < an; i++)
        if (lower((unsigned char)a[i]) != lower((unsigned char)b[i])) return 0;
    return 1;
}

static int is_ws(int c) { return c == ' ' || c == '\t'; }

/* Reads the challenge's `key=value` pairs (value quoted with \-escapes, or bare up to a comma) and
 * hands each to `take`. */
static void pairs(const char *p, void (*take)(void *, const char *, size_t, const char *, size_t), void *arg) {
    char val[HTTP_AUTH_FIELD];
    while (*p) {
        const char *k, *eq;
        size_t kn, vn = 0;
        while (*p == ',' || is_ws((unsigned char)*p)) p++;
        if (!*p) break;
        k = p;
        eq = strchr(p, '=');
        if (!eq) break;
        kn = (size_t)(eq - k);
        while (kn && is_ws((unsigned char)k[kn - 1])) kn--;
        p = eq + 1;
        while (is_ws((unsigned char)*p)) p++;
        if (*p == '"') {
            p++;
            while (*p && *p != '"') {
                if (*p == '\\' && p[1]) p++;
                if (vn + 1 < sizeof val) val[vn++] = *p;
                p++;
            }
            if (*p == '"') p++;
        } else {
            while (*p && *p != ',') {
                if (vn + 1 < sizeof val) val[vn++] = *p;
                p++;
            }
            while (vn && is_ws((unsigned char)val[vn - 1])) vn--;
        }
        val[vn] = '\0';
        take(arg, k, kn, val, vn);
    }
}

typedef struct {
    http_digest_ch_t *c;
    int have_realm, have_nonce, bad_alg, qop_seen, qop_auth;
} parse_t;

static void take(void *arg, const char *k, size_t kn, const char *v, size_t vn) {
    parse_t *s = arg;
    if (eq_ci(k, kn, "realm")) {
        memcpy(s->c->realm, v, vn + 1);
        s->have_realm = 1;
    } else if (eq_ci(k, kn, "nonce")) {
        memcpy(s->c->nonce, v, vn + 1);
        s->have_nonce = 1;
    } else if (eq_ci(k, kn, "opaque")) {
        memcpy(s->c->opaque, v, vn + 1);
        s->c->has_opaque = 1;
    } else if (eq_ci(k, kn, "algorithm")) {
        if (eq_ci(v, vn, "MD5")) s->c->alg = HTTP_DIGEST_MD5;
        else if (eq_ci(v, vn, "SHA-256")) s->c->alg = HTTP_DIGEST_SHA256;
        else s->bad_alg = 1;
    } else if (eq_ci(k, kn, "qop")) {
        const char *q = v;
        s->qop_seen = 1;
        while (*q) {
            size_t n;
            while (*q == ',' || is_ws((unsigned char)*q)) q++;
            n = strcspn(q, ", \t");
            if (n && eq_ci(q, n, "auth")) s->qop_auth = 1;
            q += n;
        }
    } else if (eq_ci(k, kn, "stale")) {
        s->c->stale = eq_ci(v, vn, "true");
    }
}

int http_digest_parse(const char *header, http_digest_ch_t *out) {
    parse_t s;
    const char *p = header;
    memset(out, 0, sizeof *out);
    while (is_ws((unsigned char)*p)) p++;
    if (!eq_ci(p, 6, "digest") || !(is_ws((unsigned char)p[6]))) return -1;
    memset(&s, 0, sizeof s);
    s.c = out;
    pairs(p + 7, take, &s);
    if (s.bad_alg || (s.qop_seen && !s.qop_auth) || !s.have_realm || !s.have_nonce) {
        memset(out, 0, sizeof *out);
        return -1;
    }
    out->qop = s.qop_auth;
    out->ok = 1;
    return 0;
}

void http_digest_offer(http_digest_ch_t *best, const char *header) {
    http_digest_ch_t c;
    if (http_digest_parse(header, &c) != 0) return;
    if (!best->ok || (best->alg != HTTP_DIGEST_SHA256 && c.alg == HTTP_DIGEST_SHA256)) *best = c;
}

void http_auth_init(http_auth_t *a, const char *user, const char *password) {
    memset(a, 0, sizeof *a);
    if (!user || !user[0]) return;
    snprintf(a->user, sizeof a->user, "%s", user);
    snprintf(a->password, sizeof a->password, "%s", password ? password : "");
    a->scheme = HTTP_AUTH_BASIC;
}

void http_auth_use_digest(http_auth_t *a, const http_digest_ch_t *ch) {
    if (a->scheme == HTTP_AUTH_NONE || !ch->ok) return;
    a->scheme = HTTP_AUTH_DIGEST;
    a->ch = *ch;
    a->nc = 0;
}

int http_auth_renew(http_auth_t *a, const http_digest_ch_t *fresh) {
    if (a->scheme != HTTP_AUTH_DIGEST || !fresh->ok) return 0;
    if (!fresh->stale && strcmp(fresh->nonce, a->ch.nonce) == 0) return 0;
    a->ch = *fresh;
    a->nc = 0;
    return 1;
}

static void hex(const uint8_t *b, size_t n, char *out) {
    static const char d[] = "0123456789abcdef";
    size_t i;
    for (i = 0; i < n; i++) {
        out[2 * i] = d[b[i] >> 4];
        out[2 * i + 1] = d[b[i] & 15];
    }
    out[2 * n] = '\0';
}

/* hash of the parts joined by ':' (each NUL-terminated; NULL ends the list), as hex into out */
static void hash_join(int alg, char *out, const char *const *parts) {
    uint8_t h[32];
    size_t i;
    if (alg == HTTP_DIGEST_SHA256) {
        br_sha256_context c;
        br_sha256_init(&c);
        for (i = 0; parts[i]; i++) {
            if (i) br_sha256_update(&c, ":", 1);
            br_sha256_update(&c, parts[i], strlen(parts[i]));
        }
        br_sha256_out(&c, h);
        hex(h, 32, out);
    } else {
        br_md5_context c;
        br_md5_init(&c);
        for (i = 0; parts[i]; i++) {
            if (i) br_md5_update(&c, ":", 1);
            br_md5_update(&c, parts[i], strlen(parts[i]));
        }
        br_md5_out(&c, h);
        hex(h, 16, out);
    }
    memset(h, 0, sizeof h);
}

void http_digest_response(int alg, const char *user, const char *realm, const char *password, const char *method,
                          const char *uri, const char *nonce, uint32_t nc, const char *cnonce, int qop, char *out) {
    char ha1[65], ha2[65], ncs[9];
    {
        const char *p[] = {user, realm, password, NULL};
        hash_join(alg, ha1, p);
    }
    {
        const char *p[] = {method, uri, NULL};
        hash_join(alg, ha2, p);
    }
    if (qop) {
        const char *p[] = {ha1, nonce, ncs, cnonce, "auth", ha2, NULL};
        snprintf(ncs, sizeof ncs, "%08x", (unsigned)nc);
        hash_join(alg, out, p);
    } else {
        const char *p[] = {ha1, nonce, ha2, NULL};
        hash_join(alg, out, p);
    }
    memset(ha1, 0, sizeof ha1);
}

/* `s` with " and \ escaped, appended at *o (cap). 0 or -1. */
static int put_quoted(char *out, size_t cap, size_t *o, const char *s) {
    for (; *s; s++) {
        if ((*s == '"' || *s == '\\') && *o + 1 < cap) out[(*o)++] = '\\';
        if (*o + 1 >= cap) return -1;
        out[(*o)++] = *s;
    }
    out[*o] = '\0';
    return 0;
}

static int put(char *out, size_t cap, size_t *o, const char *s) {
    size_t n = strlen(s);
    if (*o + n + 1 > cap) return -1;
    memcpy(out + *o, s, n + 1);
    *o += n;
    return 0;
}

int http_auth_header(http_auth_t *a, const char *method, const char *uri, char *out, size_t cap) {
    if (a->scheme == HTTP_AUTH_NONE) return 0;
    if (a->scheme == HTTP_AUTH_BASIC) {
        char raw[2 * HTTP_AUTH_FIELD + 2];
        int k = snprintf(raw, sizeof raw, "%s:%s", a->user, a->password), rc;
        if (k < 0 || (size_t)k >= sizeof raw || cap < 7) return -1;
        memcpy(out, "Basic ", 6);
        rc = nio_base64((const uint8_t *)raw, (size_t)k, 1, out + 6, cap - 6);
        memset(raw, 0, sizeof raw);
        return rc == 0 ? (int)strlen(out) : -1;
    }
    {
        char resp[65], cnonce[33], ncs[16];
        uint8_t rnd[16];
        size_t o = 0;
        int ok;
        a->nc++;
        arc4random_buf(rnd, sizeof rnd);
        hex(rnd, sizeof rnd, cnonce);
        http_digest_response(a->ch.alg, a->user, a->ch.realm, a->password, method, uri, a->ch.nonce, a->nc, cnonce,
                             a->ch.qop, resp);
        snprintf(ncs, sizeof ncs, "%08x", (unsigned)a->nc);
        ok = put(out, cap, &o, "Digest username=\"") == 0 && put_quoted(out, cap, &o, a->user) == 0 &&
             put(out, cap, &o, "\", realm=\"") == 0 && put_quoted(out, cap, &o, a->ch.realm) == 0 &&
             put(out, cap, &o, "\", nonce=\"") == 0 && put_quoted(out, cap, &o, a->ch.nonce) == 0 &&
             put(out, cap, &o, "\", uri=\"") == 0 && put_quoted(out, cap, &o, uri) == 0 &&
             put(out, cap, &o, "\", algorithm=") == 0 &&
             put(out, cap, &o, a->ch.alg == HTTP_DIGEST_SHA256 ? "SHA-256" : "MD5") == 0 &&
             put(out, cap, &o, ", response=\"") == 0 && put(out, cap, &o, resp) == 0 && put(out, cap, &o, "\"") == 0;
        if (ok && a->ch.qop)
            ok = put(out, cap, &o, ", qop=auth, nc=") == 0 && put(out, cap, &o, ncs) == 0 &&
                 put(out, cap, &o, ", cnonce=\"") == 0 && put(out, cap, &o, cnonce) == 0 && put(out, cap, &o, "\"") == 0;
        if (ok && a->ch.has_opaque)
            ok = put(out, cap, &o, ", opaque=\"") == 0 && put_quoted(out, cap, &o, a->ch.opaque) == 0 &&
                 put(out, cap, &o, "\"") == 0;
        return ok ? (int)o : -1;
    }
}

void http_auth_wipe(http_auth_t *a) {
    volatile char *p = a->password;
    size_t i;
    for (i = 0; i < sizeof a->password; i++) p[i] = 0;
}
