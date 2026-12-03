/* Host self-test for the shared HTTP/1.1 response reader (payload/src/http1.c): heads, interim
 * answers, the header callback, the three body framings, two responses on one connection
 * (keep-alive), drain, the limits, cancel, and a fuzz loop over mutated responses read in random
 * pieces. (Download to PS5's own self-test drives the same reader through http_download.c.) */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "http1.h"

static int failures;

#define CHECK(cond)                                                                                    \
    do {                                                                                               \
        if (!(cond)) {                                                                                 \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                            \
            failures++;                                                                                \
        }                                                                                              \
    } while (0)

typedef struct {
    const char *data;
    size_t len, at, piece;
    long end_code; /* what a read past the end answers (0 = closed) */
    int cancel_after; /* reads before cancelled() says yes (0 = never) */
    int reads;
} src_t;

static uint32_t g_rng = 5;
static uint32_t rnd(void) {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 17;
    g_rng ^= g_rng << 5;
    return g_rng;
}

static long rd(void *arg, void *buf, size_t len) {
    src_t *s = arg;
    size_t n = s->piece ? s->piece : rnd() % 37 + 1;
    s->reads++;
    if (s->at >= s->len) return s->end_code;
    if (n > len) n = len;
    if (n > s->len - s->at) n = s->len - s->at;
    memcpy(buf, s->data + s->at, n);
    s->at += n;
    return (long)n;
}

static int cancelled(void *arg) {
    src_t *s = arg;
    return s->cancel_after && s->reads >= s->cancel_after;
}

typedef struct {
    int resets;
    char etag[64];
} hdrs_t;

static int on_header(void *arg, const char *name, char *value, size_t value_len) {
    hdrs_t *h = arg;
    if (!name) {
        h->resets++;
        h->etag[0] = '\0';
        return 0;
    }
    if (!strcmp(name, "ETag") && value_len < sizeof h->etag) memcpy(h->etag, value, value_len + 1);
    if (!strcmp(name, "X-Refuse")) return -1;
    return 0;
}

static http1_rd g_rd;

/* Reads one response from `s` (already set up) into body (cap). The body length or an HTTP1_E_*. */
static long one(src_t *s, http1_head *h, hdrs_t *hd, char *body, size_t cap, int no_body, int until_close) {
    http1_body b;
    long total = 0;
    int rc = http1_read_head(&g_rd, h, on_header, hd);
    if (rc) return rc;
    (void)s;
    if (http1_body_init(&b, h, no_body, until_close) != 0) return HTTP1_E_BAD;
    for (;;) {
        long n = http1_body_read(&g_rd, &b, body + total, cap - (size_t)total);
        if (n < 0) return n;
        if (n == 0) break;
        total += n;
        if ((size_t)total >= cap) return -100;
    }
    return total;
}

static long run(const char *resp, size_t piece, http1_head *h, hdrs_t *hd, char *body, size_t cap) {
    static src_t s;
    memset(&s, 0, sizeof s);
    memset(hd, 0, sizeof *hd);
    s.data = resp;
    s.len = strlen(resp);
    s.piece = piece;
    http1_init(&g_rd, rd, &s, cancelled);
    return one(&s, h, hd, body, cap, 0, 1);
}

static void test_basics(void) {
    http1_head h;
    hdrs_t hd;
    char body[256];
    size_t piece;
    for (piece = 1; piece < 9; piece++) {
        long n = run("HTTP/1.1 206 Partial\r\nContent-Length: 5\r\nETag: \"x\"  \r\n\r\nhello", piece, &h, &hd, body,
                     sizeof body);
        CHECK(n == 5 && h.code == 206 && h.has_length && h.length == 5 && !memcmp(body, "hello", 5));
        CHECK(!strcmp(hd.etag, "\"x\""));
        n = run("HTTP/1.1 207 Multi\r\nTransfer-Encoding: chunked\r\n\r\n3;ext=1\r\nabc\r\n2\r\nde\r\n0\r\nT: x\r\n\r\n",
                piece, &h, &hd, body, sizeof body);
        CHECK(n == 5 && h.chunked && !memcmp(body, "abcde", 5));
        n = run("HTTP/1.0 200 OK\r\n\r\nuntil close", piece, &h, &hd, body, sizeof body);
        CHECK(n == 11 && !memcmp(body, "until close", 11));
        n = run("HTTP/1.1 100 Continue\r\nX: 1\r\n\r\nHTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n", piece, &h, &hd,
                body, sizeof body);
        CHECK(n == 0 && h.code == 201 && hd.resets == 2);
    }
}

static void test_keepalive(void) {
    static const char two[] = "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabcHTTP/1.1 404 Not Found\r\n"
                              "Transfer-Encoding: chunked\r\n\r\n4\r\nnope\r\n0\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n";
    src_t s;
    http1_head h;
    hdrs_t hd;
    http1_body b;
    char body[64];
    memset(&s, 0, sizeof s);
    memset(&hd, 0, sizeof hd);
    s.data = two;
    s.len = strlen(two);
    s.piece = 5;
    http1_init(&g_rd, rd, &s, NULL);
    CHECK(one(&s, &h, &hd, body, sizeof body, 0, 0) == 3 && h.code == 200);
    CHECK(http1_read_head(&g_rd, &h, NULL, NULL) == 0 && h.code == 404);
    CHECK(http1_body_init(&b, &h, 0, 0) == 0 && http1_body_drain(&g_rd, &b, 1024) == 0);
    CHECK(one(&s, &h, &hd, body, sizeof body, 1, 0) == 0 && h.code == 204);
    /* Expect: 100-continue: the 100 is handed back when asked, then the real answer */
    memset(&s, 0, sizeof s);
    s.data = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n";
    s.len = strlen(s.data);
    s.piece = 4;
    http1_init(&g_rd, rd, &s, NULL);
    g_rd.stop_at_100 = 1;
    CHECK(http1_read_head(&g_rd, &h, NULL, NULL) == 0 && h.code == 100);
    g_rd.stop_at_100 = 0;
    CHECK(http1_read_head(&g_rd, &h, NULL, NULL) == 0 && h.code == 201);
    /* a framed body cut short: closed (net 0) */
    memset(&s, 0, sizeof s);
    s.data = "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort";
    s.len = strlen(s.data);
    s.piece = 3;
    http1_init(&g_rd, rd, &s, NULL);
    CHECK(one(&s, &h, &hd, body, sizeof body, 0, 0) == HTTP1_E_NET && g_rd.net == 0);
    /* drain past its cap */
    memset(&s, 0, sizeof s);
    s.data = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n";
    s.len = strlen(s.data);
    s.piece = 64;
    http1_init(&g_rd, rd, &s, NULL);
    CHECK(http1_read_head(&g_rd, &h, NULL, NULL) == 0);
    CHECK(http1_body_init(&b, &h, 0, 0) == 0);
    s.end_code = -7;
    CHECK(http1_body_drain(&g_rd, &b, 10) == HTTP1_E_NET && g_rd.net == -7);
}

static void test_errors(void) {
    http1_head h;
    hdrs_t hd;
    char body[64];
    static char big[HTTP1_LINE_CAP + 64];
    http1_body b;
    CHECK(run("HTTP/2 200 OK\r\n\r\n", 0, &h, &hd, body, sizeof body) == HTTP1_E_BAD);
    CHECK(run("HTTP/1.1 200 OK\r\n bad: fold\r\n\r\n", 0, &h, &hd, body, sizeof body) == HTTP1_E_BAD);
    CHECK(run("HTTP/1.1 200 OK\r\nName : x\r\n\r\n", 0, &h, &hd, body, sizeof body) == HTTP1_E_BAD);
    CHECK(run("HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n", 0, &h, &hd, body, sizeof body) ==
          HTTP1_E_LENGTH);
    CHECK(run("HTTP/1.1 200 OK\r\nContent-Length: 99999999999999999999999\r\n\r\n", 0, &h, &hd, body, sizeof body) ==
          HTTP1_E_LENGTH);
    CHECK(run("HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n", 0, &h, &hd, body, sizeof body) == HTTP1_E_TE);
    CHECK(run("HTTP/1.1 200 OK\r\nX-Refuse: 1\r\n\r\n", 0, &h, &hd, body, sizeof body) == HTTP1_E_HEADER);
    CHECK(run("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n", 0, &h, &hd, body, sizeof body) ==
          HTTP1_E_CHUNK);
    CHECK(run("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\naX\r\n", 0, &h, &hd, body, sizeof body) ==
          HTTP1_E_CHUNK_END);
    CHECK(run("HTTP/1.1 200 OK\r\nX: a\rb\r\n\r\n", 0, &h, &hd, body, sizeof body) == HTTP1_E_BAD);
    memset(big, 'a', sizeof big - 1);
    memcpy(big, "HTTP/1.1 200 OK\r\nX: ", 20);
    CHECK(run(big, 4096, &h, &hd, body, sizeof body) == HTTP1_E_BIG);
    {
        h.has_length = h.chunked = 1;
        CHECK(http1_body_init(&b, &h, 0, 0) == HTTP1_E_BAD);
    }
    /* a closed connection on the status line says so */
    CHECK(run("", 0, &h, &hd, body, sizeof body) == HTTP1_E_NET && g_rd.status_line && g_rd.net == 0);
    CHECK(run("HTTP/1.1 200 OK\r\nX: 1", 0, &h, &hd, body, sizeof body) == HTTP1_E_NET && !g_rd.status_line);
    /* too many interim answers */
    {
        char many[1024];
        size_t o = 0;
        int i;
        for (i = 0; i < HTTP1_INTERIM_CAP; i++) o += (size_t)snprintf(many + o, sizeof many - o, "HTTP/1.1 100 C\r\n\r\n");
        CHECK(run(many, 0, &h, &hd, body, sizeof body) == HTTP1_E_BAD);
    }
    /* cancel */
    {
        src_t s;
        memset(&s, 0, sizeof s);
        s.data = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello";
        s.len = strlen(s.data);
        s.piece = 2;
        s.cancel_after = 3;
        http1_init(&g_rd, rd, &s, cancelled);
        CHECK(one(&s, &h, &hd, body, sizeof body, 0, 0) == HTTP1_E_CANCELLED);
    }
}

static void fuzz(unsigned n) {
    static const char *seeds[] = {
        "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello",
        "HTTP/1.1 207 M\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n",
        "HTTP/1.1 100 C\r\n\r\nHTTP/1.0 206 P\r\nContent-Range: bytes 0-1/2\r\n\r\nab",
    };
    static const char tok[][12] = {"\r\n", "\r", "\n", ":", " ", "\t", "0", "f", "FFFFFFFF", ";", "HTTP/1.1 ", "\x7f"};
    char buf[512];
    unsigned i;
    for (i = 0; i < n; i++) {
        const char *seed = seeds[rnd() % 3];
        size_t len = strlen(seed), k, m = rnd() % 6 + 1;
        src_t s;
        http1_head h;
        hdrs_t hd;
        http1_body b;
        memcpy(buf, seed, len);
        for (k = 0; k < m; k++) {
            size_t pos = rnd() % len;
            const char *t = tok[rnd() % 12];
            size_t tl = strlen(t);
            if (rnd() % 2 && len + tl < sizeof buf) {
                memmove(buf + pos + tl, buf + pos, len - pos);
                memcpy(buf + pos, t, tl);
                len += tl;
            } else {
                buf[pos] = (char)(rnd() % 256);
            }
        }
        memset(&s, 0, sizeof s);
        memset(&hd, 0, sizeof hd);
        s.data = buf;
        s.len = len;
        http1_init(&g_rd, rd, &s, NULL);
        if (http1_read_head(&g_rd, &h, on_header, &hd) == 0 && http1_body_init(&b, &h, 0, rnd() % 2) == 0) {
            char out[64];
            long r;
            int guard = 0;
            while ((r = http1_body_read(&g_rd, &b, out, rnd() % 64 + 1)) > 0 && guard++ < 1000) CHECK(r <= 64);
            CHECK(g_rd.pos <= g_rd.end);
        }
    }
}

int main(void) {
    test_basics();
    test_keepalive();
    test_errors();
    fuzz(50000);
    if (failures) {
        fprintf(stderr, "http1 self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("http1 self-test: all checks passed (50000 fuzz cases)\n");
    return 0;
}
