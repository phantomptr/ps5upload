/* Host test for src/reg_scan.c (`reg.read`): the request grammar, typed and auto reads, ranges,
 * redaction of secrets, the probe cap, resume with "skip", the time budget, and the lock held in
 * short chunks. Built with -DREG_SCAN_HOST_TEST against the real source; the registry is faked. */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "reg_scan.h"

#define NOT_FOUND 0x800d0203u

/* The fake registry: a few ints, a string and a binary value. */
static int fake_int(uint32_t key, int *v, uint32_t *rc) {
    switch (key) {
    case 0x07806c02u: *v = 1; return *rc = 0, 0;        /* user 1 keyremap_enable */
    case 0x07816c02u: *v = 0; return *rc = 0, 0;        /* user 2 */
    case 0x02020000u: *v = 7; return *rc = 0, 0;        /* system language */
    case 0x07800300u: *v = 1234; return *rc = 0, 0;     /* a passcode stored as an int: never shown */
    case 0x41010000u: *v = 99; return *rc = 0, 0;       /* Remote Play pairing: never shown */
    case 0x07806c03u: case 0x07806c06u: case 0x07800200u: case 0x07800600u: case 0x19020000u:
        *rc = REG_RC_WRONG_TYPE; return -1;          /* a string or binary key */
    default: *rc = NOT_FOUND; return -1;
    }
}
static int g_bin_calls;
static int fake_str(uint32_t key, char *buf, size_t cap, uint32_t *rc) {
    const char *v = NULL;
    if (key == 0x07800200u) v = "Player \"One\"";
    if (key == 0x07800600u) v = "someone@example.com"; /* sign-in id: redacted */
    if (key == 0x19020000u) v = "psn-thing";            /* PSN category: redacted */
    if (!v) {
        *rc = (key == 0x07806c03u || key == 0x07806c06u || key == 0x07806c02u || key == 0x02020000u)
                  ? REG_RC_WRONG_TYPE : NOT_FOUND;
        return -1;
    }
    if (strlen(v) + 1 > cap) {
        *rc = 0x800d0201u;
        return -1;
    }
    strcpy(buf, v);
    *rc = 0;
    return 0;
}
static int fake_bin(uint32_t key, void *buf, size_t size, uint32_t *rc) {
    g_bin_calls++;
    if ((key == 0x07806c03u && size == 16) || (key == 0x07806c06u && size == 73)) {
        for (size_t i = 0; i < size; i++) ((unsigned char *)buf)[i] = (unsigned char)i;
        *rc = 0;
        return 0;
    }
    *rc = (key == 0x07806c03u || key == 0x07806c06u) ? REG_RC_WRONG_SIZE
          : (key == 0x07806c02u || key == 0x07800200u) ? REG_RC_WRONG_TYPE : NOT_FOUND;
    return -1;
}

static int g_locked, g_lock_calls, g_max_held, g_held;
static long long g_now, g_tick = 1;
static void fake_lock(void) {
    assert(!g_locked);
    g_locked = 1;
    g_lock_calls++;
    g_held = 0;
}
static void fake_unlock(void) {
    assert(g_locked);
    g_locked = 0;
}
static long long fake_now(void) {
    if (g_locked && ++g_held > g_max_held) g_max_held = g_held;
    return g_now += g_tick;
}
static const reg_scan_ops_t OPS = {fake_int, fake_str, fake_bin, fake_lock, fake_unlock, fake_now};

static char out[REG_SCAN_OUT_MAX];

static const char *run(const char *body) {
    int n = reg_scan_json(&OPS, body, strlen(body), out, sizeof out);
    assert(n > 0 && (size_t)n < sizeof out);
    assert(!g_locked);
    return out;
}

static void has(const char *s) {
    if (!strstr(out, s)) {
        fprintf(stderr, "missing %s in %s\n", s, out);
        assert(0);
    }
}
static void lacks(const char *s) {
    if (strstr(out, s)) {
        fprintf(stderr, "unexpected %s in %s\n", s, out);
        assert(0);
    }
}

int main(void) {
    /* Typed reads. */
    run("{\"q\":\"i:0x07806c02,b16:0x07806c03,s:0x07800200\"}");
    has("{\"key\":125856770,\"type\":\"int\",\"value\":1}");
    has("{\"key\":125856771,\"type\":\"bin\",\"size\":16,\"hex\":\"000102030405060708090a0b0c0d0e0f\"}");
    has("\"value\":\"Player \\\"One\\\"\"");
    has("\"probed\":3,\"found\":3,\"next\":-1");

    /* Auto: int, then string, then binary: a given size, or the one Sony accepts. */
    run("{\"q\":\"a:0x07806c02,a:0x07800200,a16:0x07806c03,a:0x07806c06,a:0x07806c05\",\"misses\":true}");
    has("\"found\":4");
    has("{\"key\":125856770,\"type\":\"int\",\"value\":1}");
    has("{\"key\":125829632,\"type\":\"str\",\"value\":");
    has("{\"key\":125856771,\"type\":\"bin\",\"size\":16,");
    has("{\"key\":125856774,\"type\":\"bin\",\"size\":73,");
    has("\"i:0x800d0203\":1"); /* 0x6c05 does not exist: one int try, one string try, no binary */
    has("\"s:0x800d0203\":1");
    lacks("\"b:0x");
    /* A missing key costs no binary search. */
    g_bin_calls = 0;
    run("{\"q\":\"a:0x07806d00+100\"}");
    assert(g_bin_calls == 0);

    /* A range with a step: user 1 and user 2's keyremap_enable, 16 slots apart. */
    run("{\"q\":\"i:0x07806c02+16/0x10000\"}");
    has("{\"key\":125856770,\"type\":\"int\",\"value\":1}");
    has("{\"key\":125922306,\"type\":\"int\",\"value\":0}");
    has("\"probed\":16,\"found\":2");

    /* Secrets: hashed, never shown. */
    run("{\"q\":\"i:0x07800300,s:0x07800600,s:0x19020000,i:0x41010000,i:0x02020000\"}");
    lacks("1234");
    lacks("example.com");
    lacks("psn-thing");
    lacks("\"value\":99");
    has("{\"key\":125829888,\"type\":\"int\",\"redacted\":true,\"size\":4,\"hash\":\"");
    has("\"redacted\":true,\"size\":19,\"hash\":\"");
    has("{\"key\":33685504,\"type\":\"int\",\"value\":7}");
    assert(reg_scan_redacted(0x07806c03u, 0) == 0);
    assert(reg_scan_redacted(0x0780b00cu, 0) == 1);  /* online id */
    assert(reg_scan_redacted(0x0780b012u, 1) == 0);  /* an int in the PSN block (age) */
    assert(reg_scan_redacted(0x0780c00bu, 0) == 1);  /* broadcast token */
    assert(reg_scan_redacted(0x14010000u, 0) == 1);  /* network */
    assert(reg_scan_redacted(0x14010000u, 1) == 0);
    assert(reg_scan_redacted(0x42800100u, 1) == 1);  /* Remote Play 2 */
    assert(reg_scan_redacted(0x09010000u, 0) == 0);  /* accessibility */

    /* Bad requests and the cap. */
    run("{}");
    has("\"err\":\"bad_request\"");
    run("{\"q\":\"x:1\"}");
    has("\"err\":\"bad_request\"");
    run("{\"q\":\"b:1\"}"); /* binary needs a size */
    has("\"err\":\"bad_request\"");
    run("{\"q\":\"i:1+8192,i:5\"}");
    has("\"err\":\"too_many\"");
    run("{\"q\":\"i:0xFFFFFFFF+2\"}");
    has("\"err\":\"bad_request\"");
    run("{\"q\":\"i:1,\"}");
    has("\"err\":\"bad_request\"");

    /* The lock is held for at most a chunk at a time. */
    g_max_held = 0;
    g_lock_calls = 0;
    run("{\"q\":\"a:0x07800000+1000\"}");
    has("\"probed\":1000");
    assert(g_max_held <= (int)REG_SCAN_LOCK_CHUNK + 1);
    assert(g_lock_calls >= 1000 / (int)REG_SCAN_LOCK_CHUNK);

    /* The time budget stops early and "next" resumes with "skip". */
    g_tick = 10;
    run("{\"q\":\"i:0x07806c00+500\",\"budget_ms\":1000}");
    lacks("\"next\":-1");
    {
        const char *p = strstr(out, "\"next\":");
        long next;
        char body[128];
        assert(p);
        next = strtol(p + 7, NULL, 10);
        assert(next > 0 && next < 500);
        g_tick = 1;
        snprintf(body, sizeof body, "{\"q\":\"i:0x07806c00+500\",\"skip\":%ld}", next);
        run(body);
        has("\"next\":-1");
    }

    printf("reg_scan selftest: ok\n");
    return 0;
}
