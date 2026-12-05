/* Host self-test for "Download to PS5"'s DNS fallback answer parser (dl_dns.c) and its resume
 * records (dl_resume.c). Both read bytes that may be hostile or damaged (a DNS answer from the
 * network, a record left on a disk that lost power), so each has fixed cases and a fuzz loop of
 * mutated input. Built with AddressSanitizer and UBSan: any out-of-bounds access fails it. No
 * network is used. */

#include "dl_dns.h"
#include "dl_resume.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int failures;
#define CHECK(cond)                                                                    \
    do {                                                                               \
        if (!(cond)) {                                                                 \
            fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #cond); \
            failures++;                                                                \
        }                                                                              \
    } while (0)

static uint32_t g_rng = 7;
static uint32_t rnd(void) {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 17;
    g_rng ^= g_rng << 5;
    return g_rng;
}

/* ---- DNS ---- */

/* An answer to `q` (its question echoed) with a CNAME and two A records, names compressed. */
static size_t make_answer(const unsigned char *q, size_t ql, unsigned char *out) {
    memcpy(out, q, ql);
    out[2] = 0x81;
    out[3] = 0x80; /* response, recursion available, no error */
    out[7] = 3;    /* three answers */
    size_t n = ql;
    static const unsigned char cname[] = {0xc0, 0x0c, 0, 5, 0, 1, 0, 0, 0, 60, 0, 6, 3, 'c', 'd', 'n', 0xc0, 0x0c};
    memcpy(out + n, cname, sizeof cname);
    n += sizeof cname;
    static const unsigned char a1[] = {0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34};
    static const unsigned char a2[] = {0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 0, 0, 7};
    memcpy(out + n, a1, sizeof a1);
    n += sizeof a1;
    memcpy(out + n, a2, sizeof a2);
    n += sizeof a2;
    return n;
}

static void test_dns(void) {
    unsigned char q[DL_DNS_MSG_CAP], a[DL_DNS_MSG_CAP];
    uint32_t ips[4];
    size_t ql = dl_dns_query(q, "Files.Example.com", 0x1234);
    CHECK(ql == 12 + 19 + 4);
    CHECK(q[0] == 0x12 && q[1] == 0x34 && q[2] == 1 && q[5] == 1);
    CHECK(q[12] == 5 && memcmp(q + 13, "Files", 5) == 0 && q[ql - 5] == 0);
    CHECK(dl_dns_query(q, "a.example.", 1) == 12 + 11 + 4); /* a trailing dot */

    /* Names that cannot be asked. */
    static char long_label[80], long_name[300];
    memset(long_label, 'a', 64);
    long_label[64] = '\0';
    memset(long_name, 'a', 260);
    for (int i = 10; i < 260; i += 10) long_name[i] = '.';
    long_name[260] = '\0';
    const char *bad[] = {"", ".", "a..b", ".a", long_label, long_name, "a b", "a/b", "\x80.com", "a\\.b"};
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) CHECK(dl_dns_query(q, bad[i], 1) == 0);

    ql = dl_dns_query(q, "files.example.com", 0xbeef);
    size_t al = make_answer(q, ql, a);
    CHECK(dl_dns_parse(a, al, 0xbeef, "files.example.com", ips, 4) == 2);
    CHECK(ips[0] == 0x5db8d822u && ips[1] == 0x0a000007u);
    CHECK(dl_dns_parse(a, al, 0xbeef, "FILES.example.com.", ips, 4) == 2);
    CHECK(dl_dns_parse(a, al, 0xbeef, "files.example.com", ips, 1) == 1); /* max respected */
    /* Not the answer to this question. */
    CHECK(dl_dns_parse(a, al, 0xbeee, "files.example.com", ips, 4) == -1);
    CHECK(dl_dns_parse(a, al, 0xbeef, "other.example.com", ips, 4) == -1);
    CHECK(dl_dns_parse(a, al, 0xbeef, "files.example", ips, 4) == -1);
    CHECK(dl_dns_parse(a, al, 0xbeef, "files.example.com.au", ips, 4) == -1);
    unsigned char m[DL_DNS_MSG_CAP];
    memcpy(m, a, al);
    m[2] &= 0x7f; /* a question, not an answer */
    CHECK(dl_dns_parse(m, al, 0xbeef, "files.example.com", ips, 4) == -1);
    memcpy(m, a, al);
    m[3] |= 3; /* NXDOMAIN */
    CHECK(dl_dns_parse(m, al, 0xbeef, "files.example.com", ips, 4) == -1);
    memcpy(m, a, al);
    m[2] |= 2; /* truncated */
    CHECK(dl_dns_parse(m, al, 0xbeef, "files.example.com", ips, 4) == -1);
    /* Cut anywhere: never read past the end, never a wrong success. */
    for (size_t cut = 0; cut < al; cut++) {
        int r = dl_dns_parse(a, cut, 0xbeef, "files.example.com", ips, 4);
        CHECK(r == -1);
    }
    /* No answers: 0, not an error. */
    memcpy(m, q, ql);
    m[2] = 0x81;
    m[3] = 0x80;
    CHECK(dl_dns_parse(m, ql, 0xbeef, "files.example.com", ips, 4) == 0);
    /* A compression pointer loop in an answer name ends. */
    memcpy(m, a, al);
    m[ql] = 0xc0;
    m[ql + 1] = (unsigned char)ql; /* points at itself */
    (void)dl_dns_parse(m, al, 0xbeef, "files.example.com", ips, 4);

    /* Fuzz: mutated answers. */
    for (unsigned it = 0; it < 200000; it++) {
        size_t len = al;
        memcpy(m, a, al);
        unsigned edits = 1 + rnd() % 8;
        for (unsigned e = 0; e < edits; e++) {
            size_t at = rnd() % (len ? len : 1);
            switch (rnd() % 3) {
            case 0: m[at] = (unsigned char)rnd(); break;
            case 1: len = at; break;
            default:
                if (len < sizeof m) m[len++] = (unsigned char)rnd();
                break;
            }
        }
        int r = dl_dns_parse(m, len, 0xbeef, "files.example.com", ips, 4);
        CHECK(r >= -1 && r <= 4);
    }
}

/* ---- resume records ---- */

static dl_resume_rec g_a, g_b;
static char g_text[64 * 1024];

static void sample(dl_resume_rec *r) {
    memset(r, 0, sizeof *r);
    snprintf(r->path, sizeof r->path, "/data/homebrew/Game Name (v1).pkg");
    snprintf(r->url, sizeof r->url, "https://files.example.com/a/b.pkg?token=abc&x=1");
    r->total = 5368709121ull; /* 5 GiB + 1 */
    r->chunk = 64ull << 20;
    r->n_chunks = (uint32_t)((r->total + r->chunk - 1) / r->chunk);
    snprintf(r->etag, sizeof r->etag, "\"abc-123\"");
    snprintf(r->last_modified, sizeof r->last_modified, "Mon, 01 Jan 2024 00:00:00 GMT");
    r->done[0] = 0xff;
    r->done[3] = 0x81;
    r->done[(r->n_chunks - 1) / 8] |= (unsigned char)(1u << ((r->n_chunks - 1) % 8));
}

static void test_resume(void) {
    sample(&g_a);
    size_t n = dl_resume_format(&g_a, g_text, sizeof g_text);
    CHECK(n > 0 && n == strlen(g_text));
    CHECK(dl_resume_parse(g_text, n, &g_b) == 0);
    CHECK(memcmp(&g_a, &g_b, sizeof g_a) == 0);
    /* 8 + 2 pieces of 64 MiB + the last (1 byte). */
    CHECK(dl_resume_done_bytes(&g_a) == 10ull * (64ull << 20) + 1);

    /* Not valid, so not written. */
    dl_resume_rec r;
    sample(&r);
    r.etag[0] = r.last_modified[0] = '\0'; /* nothing to check the server's file against */
    CHECK(dl_resume_format(&r, g_text, sizeof g_text) == 0);
    sample(&r);
    r.n_chunks++;
    CHECK(dl_resume_format(&r, g_text, sizeof g_text) == 0);
    sample(&r);
    r.url[3] = '\n'; /* would break the line format */
    CHECK(dl_resume_format(&r, g_text, sizeof g_text) == 0);
    sample(&r);
    r.path[0] = 'x';
    CHECK(dl_resume_format(&r, g_text, sizeof g_text) == 0);
    sample(&r);
    CHECK(dl_resume_format(&r, g_text, 100) == 0); /* does not fit */

    /* Damaged text is refused, whatever the damage. */
    n = dl_resume_format(&g_a, g_text, sizeof g_text);
    for (size_t cut = 0; cut < n; cut++) CHECK(dl_resume_parse(g_text, cut, &g_b) != 0);
    char *bad = malloc(sizeof g_text);
    const char *swaps[][2] = {{"total 5368709121", "total 0"},
                              {"chunk 67108864", "chunk 0"},
                              {"total 5368709121", "total 99999999999999999999999"},
                              {"chunk 67108864", "chunk 1"}, /* too many pieces */
                              {"ps5upload-dl 1", "ps5upload-dl 2"},
                              {"etag ", "tag "},
                              {"done ff", "done fg"},
                              {"done ff", "done FF"}};
    for (size_t i = 0; i < sizeof swaps / sizeof swaps[0]; i++) {
        const char *at = strstr(g_text, swaps[i][0]);
        CHECK(at != NULL);
        if (!at) continue;
        size_t pre = (size_t)(at - g_text);
        int bl = snprintf(bad, sizeof g_text, "%.*s%s%s", (int)pre, g_text, swaps[i][1], at + strlen(swaps[i][0]));
        CHECK(dl_resume_parse(bad, (size_t)bl, &g_b) != 0);
    }
    /* A bit set past the last piece. */
    sample(&r);
    r.done[(r.n_chunks - 1) / 8] |= 0x80;
    n = dl_resume_format(&r, g_text, sizeof g_text);
    if (r.n_chunks % 8) CHECK(n == 0 || dl_resume_parse(g_text, n, &g_b) != 0);

    /* Fuzz: mutated records never crash and, when accepted, are valid. */
    n = dl_resume_format(&g_a, g_text, sizeof g_text);
    for (unsigned it = 0; it < 50000; it++) {
        size_t len = n;
        memcpy(bad, g_text, n);
        unsigned edits = 1 + rnd() % 6;
        for (unsigned e = 0; e < edits; e++) {
            size_t at = rnd() % len;
            switch (rnd() % 3) {
            case 0: bad[at] = (char)rnd(); break;
            case 1: len = at ? at : 1; break;
            default: bad[at] = "0123456789af \n"[rnd() % 14]; break;
            }
        }
        if (dl_resume_parse(bad, len, &g_b) == 0) {
            CHECK(g_b.n_chunks > 0 && g_b.n_chunks <= HTTP_DL_CHUNKS_MAX && g_b.chunk > 0);
            CHECK(dl_resume_done_bytes(&g_b) <= g_b.total);
        }
    }
    free(bad);

    /* Save and load through a file. */
    char dir[] = "/tmp/ps5upload-dl-resume-XXXXXX", file[128];
    if (mkdtemp(dir)) {
        snprintf(file, sizeof file, "%s/x.state", dir);
        CHECK(dl_resume_save(file, &g_a) == 0);
        CHECK(dl_resume_load(file, &g_b) == 0 && memcmp(&g_a, &g_b, sizeof g_a) == 0);
        dl_resume_rec empty;
        memset(&empty, 0, sizeof empty);
        CHECK(dl_resume_save(file, &empty) != 0);                         /* invalid: not written */
        CHECK(dl_resume_load(file, &g_b) == 0);                           /* the old one stays */
        CHECK(access(file, F_OK) == 0);
        char tmp[160];
        snprintf(tmp, sizeof tmp, "%s.tmp", file);
        CHECK(access(tmp, F_OK) != 0);
        unlink(file);
        CHECK(dl_resume_load(file, &g_b) != 0);
        rmdir(dir);
    }
}

int main(void) {
    test_dns();
    test_resume();
    if (failures) {
        fprintf(stderr, "dl_dns/dl_resume self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("dl_dns/dl_resume self-test: all checks passed\n");
    return 0;
}
