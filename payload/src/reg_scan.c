/* Read-only registry reads (`reg.read`): see include/reg_scan.h. */
#include "reg_scan.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef REG_SCAN_HOST_TEST
#include <pthread.h>
#include <time.h>

#include "sony_api_lock.h"
#include "sys_registry.h"
#endif

/* ── Which values never leave the console ──────────────────────────────────────────────────────
 *
 * Key ids are <category:8><entry:8><sub:8><index:8>. The per-user settings live in 0x07800000-
 * 0x07FFFFFF, 0x10000 per user slot (and Sony's template keys above the 16 slots), and inside a
 * user's block the offset says what it is: 0x0300 the passcode, 0x0500 the account id, 0x0600 the
 * sign-in id (an email), 0x7800 Remote Play, 0xB000 PSN (online id, birth date, account ids),
 * 0xC000 broadcasting (access tokens). Outside the user blocks a string or binary value is shown
 * only for the settings categories below; everything else (PSN, network and Wi-Fi keys, security,
 * Remote Play pairing keys, sign-in, browser, companion pairing ...) is answered as redacted. */
static int user_block(uint32_t key) {
    return key >= 0x07800000u && key < 0x08000000u;
}

int reg_scan_redacted(uint32_t key, int is_int) {
    uint32_t cat = key >> 24;
    if (user_block(key)) {
        uint32_t off = key & 0xFFFFu;
        if (off >= 0x0300u && off < 0x0400u) return 1; /* passcode, whatever its type */
        if (is_int) return 0;
        if (off >= 0x0500u && off < 0x0700u) return 1;
        if (off >= 0x7800u && off < 0x7900u) return 1;
        if (off >= 0xB000u && off < 0xB100u) return 1;
        if (off >= 0xC000u && off < 0xC100u) return 1;
        return 0;
    }
    /* Remote Play's pairing (0x41-0x43), security (0x38) and the wake-up sign-in (0x4F): nothing. */
    if (cat == 0x38u || cat == 0x41u || cat == 0x42u || cat == 0x43u || cat == 0x4Fu) return 1;
    if (is_int) return 0;
    switch (cat) {
    case 0x01u: /* the registry's own version keys */
    case 0x02u: /* system */
    case 0x05u: /* date and time */
    case 0x07u: /* users (outside the per-user blocks: counts and order) */
    case 0x09u: /* accessibility */
    case 0x0Au: /* video out */
    case 0x0Bu: /* audio out */
    case 0x0Cu: /* audio in */
        return 0;
    default:
        return 1;
    }
}

/* ── The request ──────────────────────────────────────────────────────────────────────────────── */

typedef struct {
    char type; /* i s b a */
    uint32_t size;
    uint32_t key;
    uint32_t count;
    uint32_t step;
} item_t;

static const char *json_str_field(const char *b, size_t n, const char *name, size_t *len) {
    char pat[32];
    int k = snprintf(pat, sizeof pat, "\"%s\"", name);
    const char *e = b + n;
    if (k <= 0 || (size_t)k >= sizeof pat) return NULL;
    for (const char *p = b; p + k < e; p++) {
        if (memcmp(p, pat, (size_t)k) != 0) continue;
        const char *q = p + k;
        while (q < e && (*q == ' ' || *q == ':' || *q == '\t')) q++;
        if (q >= e || *q != '"') return NULL;
        q++;
        const char *z = q;
        while (z < e && *z != '"') {
            if (*z == '\\') return NULL; /* the grammar has no escapes */
            z++;
        }
        if (z >= e) return NULL;
        *len = (size_t)(z - q);
        return q;
    }
    return NULL;
}

/* -1 absent, -2 malformed, else 0 with *out set. */
static int json_uint_field(const char *b, size_t n, const char *name, uint64_t max, uint64_t *out) {
    char pat[32];
    int k = snprintf(pat, sizeof pat, "\"%s\"", name);
    const char *e = b + n;
    if (k <= 0 || (size_t)k >= sizeof pat) return -2;
    for (const char *p = b; p + k < e; p++) {
        if (memcmp(p, pat, (size_t)k) != 0) continue;
        const char *q = p + k;
        uint64_t v = 0;
        int digits = 0;
        while (q < e && (*q == ' ' || *q == ':' || *q == '\t')) q++;
        while (q < e && *q >= '0' && *q <= '9') {
            v = v * 10u + (uint64_t)(*q - '0');
            if (v > max) return -2;
            digits++;
            q++;
        }
        if (!digits) return -2;
        *out = v;
        return 0;
    }
    return -1;
}

static int json_true_field(const char *b, size_t n, const char *name) {
    char pat[32];
    int k = snprintf(pat, sizeof pat, "\"%s\"", name);
    const char *e = b + n;
    if (k <= 0 || (size_t)k >= sizeof pat) return 0;
    for (const char *p = b; p + k < e; p++) {
        if (memcmp(p, pat, (size_t)k) != 0) continue;
        const char *q = p + k;
        while (q < e && (*q == ' ' || *q == ':' || *q == '\t')) q++;
        return (size_t)(e - q) >= 4 && memcmp(q, "true", 4) == 0;
    }
    return 0;
}

/* A number in decimal or 0x hex, at most `max`; advances *p. */
static int parse_num(const char **p, const char *e, uint64_t max, uint64_t *out) {
    const char *q = *p;
    uint64_t v = 0;
    int digits = 0;
    if (e - q >= 2 && q[0] == '0' && (q[1] == 'x' || q[1] == 'X')) {
        q += 2;
        while (q < e) {
            int d;
            if (*q >= '0' && *q <= '9') d = *q - '0';
            else if (*q >= 'a' && *q <= 'f') d = *q - 'a' + 10;
            else if (*q >= 'A' && *q <= 'F') d = *q - 'A' + 10;
            else break;
            v = v * 16u + (uint64_t)d;
            if (v > max) return -1;
            digits++;
            q++;
        }
    } else {
        while (q < e && *q >= '0' && *q <= '9') {
            v = v * 10u + (uint64_t)(*q - '0');
            if (v > max) return -1;
            digits++;
            q++;
        }
    }
    if (!digits) return -1;
    *p = q;
    *out = v;
    return 0;
}

/* Parses the "q" string into items; returns the count, or -1 malformed, -2 too many. */
static int parse_items(const char *q, size_t len, item_t *items, size_t max, uint64_t *total) {
    const char *p = q, *e = q + len;
    size_t n = 0;
    *total = 0;
    while (p < e) {
        item_t it;
        uint64_t v;
        if (n >= max) return -2;
        memset(&it, 0, sizeof it);
        it.type = *p++;
        if (it.type != 'i' && it.type != 's' && it.type != 'b' && it.type != 'a') return -1;
        if (p < e && *p >= '0' && *p <= '9') {
            if (parse_num(&p, e, REG_SCAN_VALUE_MAX, &v) != 0 || v == 0) return -1;
            it.size = (uint32_t)v;
        }
        if (it.type == 'i' && it.size && it.size != 4) return -1;
        if (it.type == 'b' && !it.size) return -1;
        if (it.type == 's' && !it.size) it.size = REG_SCAN_STR_DEFAULT;
        if (p >= e || *p != ':') return -1;
        p++;
        if (parse_num(&p, e, 0xFFFFFFFFull, &v) != 0) return -1;
        it.key = (uint32_t)v;
        it.count = 1;
        it.step = 1;
        if (p < e && *p == '+') {
            p++;
            if (parse_num(&p, e, REG_SCAN_MAX_PROBES, &v) != 0 || v == 0) return -1;
            it.count = (uint32_t)v;
            if (p < e && *p == '/') {
                p++;
                if (parse_num(&p, e, 0x01000000ull, &v) != 0 || v == 0) return -1;
                it.step = (uint32_t)v;
            }
        }
        if ((uint64_t)it.key + (uint64_t)(it.count - 1) * it.step > 0xFFFFFFFFull) return -1;
        *total += it.count;
        if (*total > REG_SCAN_MAX_PROBES) return -2;
        items[n++] = it;
        if (p < e) {
            if (*p != ',') return -1;
            p++;
            if (p >= e) return -1; /* a trailing comma */
        }
    }
    return (int)n;
}

/* ── The answer ───────────────────────────────────────────────────────────────────────────────── */

typedef struct {
    char *out;
    size_t cap;
    size_t at;
    int bad;
} buf_t;

static void put(buf_t *b, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void put(buf_t *b, const char *fmt, ...) {
    va_list ap;
    int k;
    if (b->bad) return;
    va_start(ap, fmt);
    k = vsnprintf(b->out + b->at, b->cap - b->at, fmt, ap);
    va_end(ap);
    if (k < 0 || (size_t)k >= b->cap - b->at) {
        b->bad = 1;
        return;
    }
    b->at += (size_t)k;
}

static uint32_t fnv1a(const uint8_t *p, size_t n) {
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < n; i++) {
        h ^= p[i];
        h *= 16777619u;
    }
    return h;
}

/* A string value as JSON: printable ASCII as is, quotes and backslashes escaped, anything else
 * \u00XX (registry strings are short UTF-8 or ASCII; the engine shows them, nothing parses them). */
static void put_json_string(buf_t *b, const char *s, size_t n) {
    put(b, "\"");
    for (size_t i = 0; i < n && !b->bad; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') put(b, "\\%c", c);
        else if (c >= 0x20 && c < 0x7F) put(b, "%c", c);
        else put(b, "\\u%04x", c);
    }
    put(b, "\"");
}

#define MISS_KINDS 12
typedef struct {
    char kind;
    uint32_t rc;
    unsigned n;
} miss_t;

static void note_miss(miss_t *m, int *count, char kind, uint32_t rc) {
    for (int i = 0; i < *count; i++) {
        if (m[i].kind == kind && m[i].rc == rc) {
            m[i].n++;
            return;
        }
    }
    if (*count < MISS_KINDS) {
        m[*count].kind = kind;
        m[*count].rc = rc;
        m[*count].n = 1;
        (*count)++;
    }
}

static int refuse(char *out, size_t cap, const char *err) {
    int k = snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\"}", err);
    return (k < 0 || (size_t)k >= cap) ? -1 : k;
}

/* Room an entry may need at most: a 2048-byte binary value is 4096 hex characters, a string up to
 * six output bytes per input byte. */
#define ENTRY_ROOM (REG_SCAN_VALUE_MAX * 6u + 128u)

int reg_scan_json(const reg_scan_ops_t *ops, const char *body, size_t n, char *out, size_t cap) {
    item_t items[REG_SCAN_MAX_ITEMS];
    const char *q;
    size_t qlen = 0;
    uint64_t total = 0, skip = 0, budget = REG_SCAN_BUDGET_DEFAULT_MS;
    int nitems, misses, found = 0, probed = 0, locked = 0, in_chunk = 0, miss_count = 0;
    long long next = -1, t0, now;
    uint64_t index = 0;
    miss_t miss[MISS_KINDS];
    buf_t b = {out, cap, 0, 0};
    char *val;

    if (!ops || !out || cap < 64) return -1;
    if (!body || n == 0 || n > REG_SCAN_REQ_MAX) return refuse(out, cap, "bad_request");
    q = json_str_field(body, n, "q", &qlen);
    if (!q || qlen == 0) return refuse(out, cap, "bad_request");
    if (json_uint_field(body, n, "skip", REG_SCAN_MAX_PROBES, &skip) == -2 ||
        json_uint_field(body, n, "budget_ms", REG_SCAN_BUDGET_MAX_MS, &budget) == -2)
        return refuse(out, cap, "bad_request");
    if (budget == 0) budget = REG_SCAN_BUDGET_DEFAULT_MS;
    misses = json_true_field(body, n, "misses");
    nitems = parse_items(q, qlen, items, REG_SCAN_MAX_ITEMS, &total);
    if (nitems == -2) return refuse(out, cap, "too_many");
    if (nitems < 0) return refuse(out, cap, "bad_request");
    val = malloc(REG_SCAN_VALUE_MAX + 1);
    if (!val) return refuse(out, cap, "out_of_memory");

    t0 = ops->now_ms();
    put(&b, "{\"ok\":true,\"entries\":[");
    for (int i = 0; i < nitems && next < 0; i++) {
        const item_t *it = &items[i];
        for (uint32_t c = 0; c < it->count; c++, index++) {
            uint32_t key = it->key + c * it->step, rc = 0;
            int ival = 0, got = 0;
            char type = 0;
            size_t vlen = 0;
            if (index < skip) continue;
            now = ops->now_ms();
            if (now - t0 >= (long long)budget || cap - b.at < ENTRY_ROOM + 512u) {
                next = (long long)index;
                break;
            }
            if (!locked) {
                ops->lock();
                locked = 1;
                in_chunk = 0;
            }
            uint32_t int_rc = 0, str_rc = 0;
            if (it->type == 'i' || it->type == 'a') {
                if (ops->get_int(key, &ival, &rc) == 0) {
                    got = 1;
                    type = 'i';
                } else {
                    int_rc = rc;
                    note_miss(miss, &miss_count, 'i', rc);
                }
            }
            if (!got && (it->type == 's' || it->type == 'a')) {
                size_t sz = it->type == 'a' ? REG_SCAN_STR_DEFAULT : it->size;
                if (sz > REG_SCAN_VALUE_MAX) sz = REG_SCAN_VALUE_MAX;
                memset(val, 0, sz + 1);
                if (ops->get_str(key, val, sz, &rc) == 0) {
                    got = 1;
                    type = 's';
                    val[sz] = '\0';
                    vlen = strnlen(val, sz);
                } else {
                    str_rc = rc;
                    note_miss(miss, &miss_count, 's', rc);
                }
            }
            /* Auto with no size: the key exists but is neither an int nor a string, so it is
             * binary, and Sony answers "wrong size" for every size but its own: find it. */
            if (!got && it->type == 'a' && !it->size && int_rc == REG_RC_WRONG_TYPE &&
                str_rc == REG_RC_WRONG_TYPE) {
                for (size_t sz = 1; sz <= REG_SCAN_VALUE_MAX; sz++) {
                    memset(val, 0, sz);
                    if (ops->get_bin(key, val, sz, &rc) == 0) {
                        got = 1;
                        type = 'b';
                        vlen = sz;
                        break;
                    }
                    if (rc != REG_RC_WRONG_SIZE) {
                        note_miss(miss, &miss_count, 'b', rc);
                        break;
                    }
                }
            }
            if (!got && (it->type == 'b' || (it->type == 'a' && it->size))) {
                size_t sz = it->size;
                memset(val, 0, sz);
                if (ops->get_bin(key, val, sz, &rc) == 0) {
                    got = 1;
                    type = 'b';
                    vlen = sz;
                } else {
                    note_miss(miss, &miss_count, 'b', rc);
                }
            }
            probed++;
            if (++in_chunk >= (int)REG_SCAN_LOCK_CHUNK) {
                ops->unlock();
                locked = 0;
            }
            if (!got) continue;
            put(&b, "%s{\"key\":%u,\"type\":\"%s\"", found ? "," : "", (unsigned)key,
                type == 'i' ? "int" : type == 's' ? "str" : "bin");
            if (reg_scan_redacted(key, type == 'i')) {
                uint32_t h = type == 'i' ? fnv1a((const uint8_t *)&ival, sizeof ival)
                                         : fnv1a((const uint8_t *)val, vlen);
                put(&b, ",\"redacted\":true,\"size\":%u,\"hash\":\"%08x\"}",
                    (unsigned)(type == 'i' ? 4 : vlen), (unsigned)h);
            } else if (type == 'i') {
                put(&b, ",\"value\":%d}", ival);
            } else if (type == 's') {
                put(&b, ",\"value\":");
                put_json_string(&b, val, vlen);
                put(&b, "}");
            } else {
                put(&b, ",\"size\":%u,\"hex\":\"", (unsigned)vlen);
                for (size_t k = 0; k < vlen && !b.bad; k++) put(&b, "%02x", (unsigned char)val[k]);
                put(&b, "\"}");
            }
            found++;
        }
    }
    if (locked) ops->unlock();
    free(val);
    put(&b, "],\"probed\":%d,\"found\":%d,\"next\":%lld,\"elapsed_ms\":%lld", probed, found, next,
        ops->now_ms() - t0);
    if (misses) {
        put(&b, ",\"miss\":{");
        for (int i = 0; i < miss_count; i++)
            put(&b, "%s\"%c:0x%08x\":%u", i ? "," : "", miss[i].kind, (unsigned)miss[i].rc, miss[i].n);
        put(&b, "}");
    }
    put(&b, "}");
    if (b.bad) return refuse(out, cap, "internal");
    return (int)b.at;
}

/* ── The console's ops ────────────────────────────────────────────────────────────────────────── */

#ifndef REG_SCAN_HOST_TEST
static int con_get_int(uint32_t key, int *val, uint32_t *rc) {
    return sys_registry_get_int(key, val, rc);
}
static int con_get_str(uint32_t key, char *buf, size_t cap, uint32_t *rc) {
    return sys_registry_get_str(key, buf, cap, rc);
}
static int con_get_bin(uint32_t key, void *buf, size_t size, uint32_t *rc) {
    return sys_registry_get_bin(key, buf, size, rc);
}
static void con_lock(void) {
    pthread_mutex_lock(&sony_api_lock);
}
static void con_unlock(void) {
    pthread_mutex_unlock(&sony_api_lock);
}
static long long con_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000L;
}
static const reg_scan_ops_t CONSOLE_OPS = {con_get_int, con_get_str, con_get_bin,
                                           con_lock,    con_unlock,  con_now_ms};

const reg_scan_ops_t *reg_scan_console_ops(void) {
    return &CONSOLE_OPS;
}
#endif
