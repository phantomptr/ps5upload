/* Host self-test for "Download to PS5"'s HTTP client (payload/src/http_download.c).
 *
 * dl_net.h is replaced by scripted connections, so every answer a server could send is tried
 * without a network: URLs and redirects, Content-Length and chunked bodies, the error messages,
 * malformed and oversized input, cancel, and a fuzz loop over mutated answers. Built with
 * AddressSanitizer and UBSan by `make test-payload`, so an out-of-bounds read or write fails it. */

#include "dl_net.h"
#include "http_download.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int failures;
#define CHECK(cond)                                                                    \
    do {                                                                               \
        if (!(cond)) {                                                                 \
            fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #cond); \
            failures++;                                                                \
        }                                                                              \
    } while (0)

/* ---- scripted network ---- */

typedef struct {
    const char *host;
    int port, tls;
    int open_rc;       /* what dl_net_open returns */
    const char *reply; /* the server's bytes */
    size_t reply_len;  /* 0 = strlen(reply) */
    int end_rc;        /* what a read past the reply returns: 0 = DL_NET_CLOSED */
    const char *want_request_prefix; /* NULL = not checked */
} step;

struct dl_conn {
    const step *s;
    size_t off;
    char request[8192];
    size_t request_len;
};

static const step *g_steps;
static size_t g_n_steps, g_opened;
static int g_open_now; /* connections open at the moment: must be 0 when a download ends */
static size_t g_piece = 7; /* bytes per read: splits lines, CRLFs and chunk sizes */
static uint32_t g_rng = 1;
static int g_random_pieces;
static int g_loose; /* fuzzing: any host, port and scheme */
static struct dl_conn g_conn;

static uint32_t rnd(void) {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 17;
    g_rng ^= g_rng << 5;
    return g_rng;
}

int dl_net_open(dl_conn **out, const char *host, int port, int tls, int (*cancelled)(void *), void *arg) {
    (void)cancelled;
    (void)arg;
    CHECK(g_opened < g_n_steps);
    if (g_opened >= g_n_steps) return DL_NET_UNREACH;
    const step *s = &g_steps[g_opened++];
    if (!g_loose) {
        if (s->host) CHECK(strcmp(host, s->host) == 0);
        if (s->port) CHECK(port == s->port);
        CHECK(tls == s->tls);
    }
    if (s->open_rc) return s->open_rc;
    memset(&g_conn, 0, sizeof g_conn);
    g_conn.s = s;
    g_open_now++;
    *out = &g_conn;
    return 0;
}

int dl_net_write(dl_conn *c, const void *buf, size_t len) {
    CHECK(len < sizeof c->request);
    if (len >= sizeof c->request) return DL_NET_IO;
    memcpy(c->request, buf, len);
    c->request[len] = '\0';
    c->request_len = len;
    if (c->s->want_request_prefix)
        CHECK(strncmp(c->request, c->s->want_request_prefix, strlen(c->s->want_request_prefix)) == 0);
    return 0;
}

int dl_net_read(dl_conn *c, void *buf, size_t len) {
    size_t total = c->s->reply_len ? c->s->reply_len : strlen(c->s->reply);
    if (c->off >= total) return c->s->end_rc ? c->s->end_rc : DL_NET_CLOSED;
    size_t piece = g_random_pieces ? 1 + rnd() % 64 : g_piece;
    size_t n = total - c->off;
    if (n > len) n = len;
    if (n > piece) n = piece;
    memcpy(buf, c->s->reply + c->off, n);
    c->off += n;
    return (int)n;
}

void dl_net_close(dl_conn *c) {
    CHECK(c == &g_conn);
    g_open_now--;
}

/* ---- sink ---- */

typedef struct {
    int starts;
    uint64_t total;
    char data[1 << 16];
    size_t len;
    size_t cancel_after; /* cancel once this many bytes arrived; 0 = never */
    int cancelled_now;
} sink_out;

static int s_cancelled(void *arg) {
    sink_out *o = arg;
    return o->cancel_after && o->len >= o->cancel_after;
}

static const char *s_start(void *arg, uint64_t total) {
    sink_out *o = arg;
    o->starts++;
    o->total = total;
    return NULL;
}

static const char *s_write(void *arg, const void *b, size_t n) {
    sink_out *o = arg;
    CHECK(o->starts == 1);
    if (o->len + n > sizeof o->data) return "sink full";
    memcpy(o->data + o->len, b, n);
    o->len += n;
    return NULL;
}

static char g_msg[HTTP_DL_MSG_CAP];

static const char *run(const char *url, int unverified, const step *steps, size_t n, sink_out *o) {
    g_steps = steps;
    g_n_steps = n;
    g_opened = 0;
    g_open_now = 0;
    memset(o, 0, sizeof *o);
    http_dl_sink sink = {.arg = o, .cancelled = s_cancelled, .start = s_start, .write = s_write};
    const char *err = http_download(url, unverified, &sink, g_msg);
    CHECK(g_open_now == 0); /* every connection was closed */
    return err;
}

static int is(const char *err, const char *want) { return err && strstr(err, want) != NULL; }

/* ---- tests ---- */

static void test_parse_url(void) {
    http_dl_url u;
    CHECK(http_dl_parse_url("http://Example.COM/a/b?c=d", &u));
    CHECK(!u.tls && u.port == 80 && !u.explicit_port && strcmp(u.host, "example.com") == 0);
    CHECK(u.origin_len == strlen("http://Example.COM") && u.target_off == u.origin_len);
    CHECK(http_dl_parse_url("HTTPS://10.0.0.2:8443", &u));
    CHECK(u.tls && u.port == 8443 && u.explicit_port && strcmp(u.host, "10.0.0.2") == 0);
    CHECK(http_dl_parse_url("http://cdn_1.example.net?x", &u));
    CHECK(http_dl_parse_url("http://h:65535/", &u) && u.port == 65535);

    const char *bad[] = {
        "", "ftp://h/x", "http//h/x", "http://", "http:///x", "http://user:pw@h/x", "http://[::1]/x",
        "http://h:0/", "http://h:65536/", "http://h:123456/", "http://h:/x", "http://h:8a/",
        "http://h/a b", "http://h/a\x01", "http://h/\x80", "http://h/x#frag", "http://h\\x/",
        "http://h%41/", "javascript:alert(1)", "http://exa mple/",
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        int ok = http_dl_parse_url(bad[i], &u);
        if (ok) fprintf(stderr, "accepted bad URL %zu: %s\n", i, bad[i]);
        CHECK(!ok);
    }
    /* Length limit: HTTP_DL_URL_CAP - 1 bytes is the longest. */
    static char longest[HTTP_DL_URL_CAP + 8];
    memset(longest, 'a', sizeof longest - 1);
    memcpy(longest, "http://h/", 9);
    longest[HTTP_DL_URL_CAP - 1] = '\0';
    CHECK(http_dl_parse_url(longest, &u));
    longest[HTTP_DL_URL_CAP - 1] = 'a';
    longest[HTTP_DL_URL_CAP] = '\0';
    CHECK(!http_dl_parse_url(longest, &u));
    /* A host one byte too long for the buffer. */
    static char host[300];
    memcpy(host, "http://", 7);
    memset(host + 7, 'h', 254);
    host[7 + 254] = '\0';
    CHECK(!http_dl_parse_url(host, &u));
    host[7 + 253] = '\0';
    CHECK(http_dl_parse_url(host, &u));
}

static void test_resolve(void) {
    static char out[HTTP_DL_URL_CAP];
    const char *base = "https://a.test/dir/file.bin?q=1";
    struct {
        const char *loc, *want;
    } cases[] = {
        {"http://b.test/x", "http://b.test/x"},
        {"HTTPS://b.test:444/x?y", "HTTPS://b.test:444/x?y"},
        {"//c.test/y", "https://c.test/y"},
        {"/root.bin", "https://a.test/root.bin"},
        {"other.bin", "https://a.test/dir/other.bin"},
        {"../up.bin", "https://a.test/dir/../up.bin"},
        {"?q=2", "https://a.test/dir/file.bin?q=2"},
        {"/with space/é", "https://a.test/with%20space/%C3%A9"},
        {"/frag#part", "https://a.test/frag"},
        {"  /trimmed  ", "https://a.test/trimmed"},
    };
    for (size_t i = 0; i < sizeof cases / sizeof cases[0]; i++) {
        int ok = http_dl_resolve(base, cases[i].loc, out);
        if (!ok || strcmp(out, cases[i].want) != 0)
            fprintf(stderr, "resolve %zu: '%s' -> '%s' (ok %d), want '%s'\n", i, cases[i].loc, out, ok, cases[i].want);
        CHECK(ok && strcmp(out, cases[i].want) == 0);
    }
    CHECK(http_dl_resolve("http://a.test", "x.bin", out) && strcmp(out, "http://a.test/x.bin") == 0);
    CHECK(http_dl_resolve("http://a.test?z", "x.bin", out) && strcmp(out, "http://a.test/x.bin") == 0);
    const char *bad[] = {"", "#only", "ftp://b.test/x", "javascript:alert(1)", "data:text/plain,hi",
                         "http://user@b.test/", "//[::1]/x", "file:///etc/passwd", "   "};
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        int ok = http_dl_resolve(base, bad[i], out);
        if (ok) fprintf(stderr, "resolved bad location %zu: %s -> %s\n", i, bad[i], out);
        CHECK(!ok && out[0] == '\0');
    }
    /* Percent-encoding cannot overflow: 2000 non-ASCII bytes become 6000. */
    static char huge[2100];
    huge[0] = '/';
    memset(huge + 1, 0xff, 2000);
    huge[2001] = '\0';
    CHECK(!http_dl_resolve(base, huge, out));
    CHECK(!http_dl_resolve("not a url", "/x", out));
}

static void test_bodies(void) {
    sink_out o;
    const char *err;
    step s1[] = {{"files.test", 80, 0, 0,
                  "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 11\r\n\r\nhello world",
                  0, 0, "GET /f.bin?x=1 HTTP/1.1\r\nHost: files.test\r\n"}};
    err = run("http://files.test/f.bin?x=1", 0, s1, 1, &o);
    CHECK(err == NULL && o.starts == 1 && o.total == 11 && o.len == 11 && memcmp(o.data, "hello world", 11) == 0);

    /* Bytes past Content-Length are not written. */
    step s2[] = {{"files.test", 8080, 0, 0, "HTTP/1.0 200 OK\r\nContent-Length: 3\r\n\r\nabcEXTRA", 0, 0,
                  "GET / HTTP/1.1\r\nHost: files.test:8080\r\n"}};
    err = run("http://files.test:8080", 0, s2, 1, &o);
    CHECK(err == NULL && o.len == 3 && memcmp(o.data, "abc", 3) == 0);

    /* Chunked, with extensions, uppercase hex, trailers, bare-LF lines. */
    step s3[] = {{"files.test", 80, 0, 0,
                  "HTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n"
                  "5;name=val\r\nhello\r\nA \r\n0123456789\r\n1\n!\n0\r\nX-Trailer: yes\r\n\r\n",
                  0, 0, NULL}};
    err = run("http://files.test/c", 0, s3, 1, &o);
    CHECK(err == NULL && o.total == 0 && o.len == 16 && memcmp(o.data, "hello0123456789!", 16) == 0);

    /* An empty file. */
    step s4[] = {{NULL, 0, 0, 0, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", 0, 0, NULL}};
    err = run("http://files.test/empty", 0, s4, 1, &o);
    CHECK(err == NULL && o.starts == 1 && o.len == 0);

    /* 100 Continue and 103 Early Hints come first. */
    step s5[] = {{NULL, 0, 0, 0,
                  "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n"
                  "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
                  0, 0, NULL}};
    err = run("http://files.test/", 0, s5, 1, &o);
    CHECK(err == NULL && o.len == 2);

    /* Binary data with NUL bytes passes through untouched, read one byte at a time. */
    static const char bin[] = "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n\0\r\n\xff";
    step s6[] = {{NULL, 0, 0, 0, bin, sizeof bin - 1, 0, NULL}};
    g_piece = 1;
    err = run("http://files.test/b", 0, s6, 1, &o);
    g_piece = 7;
    CHECK(err == NULL && o.len == 4 && memcmp(o.data, "\0\r\n\xff", 4) == 0);
}

static void test_redirects(void) {
    sink_out o;
    const char *err;
    const char *ok = "HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nX";

    step rel[] = {{"a.test", 80, 0, 0, "HTTP/1.1 302 Found\r\nLocation: next.bin\r\nContent-Length: 5\r\n\r\nmoved", 0, 0,
                   "GET /dir/start HTTP/1.1\r\n"},
                  {"a.test", 80, 0, 0, ok, 0, 0, "GET /dir/next.bin HTTP/1.1\r\n"}};
    err = run("http://a.test/dir/start", 0, rel, 2, &o);
    CHECK(err == NULL && o.len == 1 && o.starts == 1);

    /* Cross host, and http -> https without the "not verified" flag (no weaker than http). */
    step up[] = {{"a.test", 80, 0, 0, "HTTP/1.1 301 Moved\r\nLocation: https://cdn.test/f\r\n\r\n", 0, 0, NULL},
                 {"cdn.test", 443, 1, 0, ok, 0, 0, "GET /f HTTP/1.1\r\nHost: cdn.test\r\n"}};
    err = run("http://a.test/x", 0, up, 2, &o);
    CHECK(err == NULL && o.len == 1);

    /* https -> http needs the flag. */
    step down[] = {{"s.test", 443, 1, 0, "HTTP/1.1 307 Temporary\r\nLocation: http://p.test/f\r\n\r\n", 0, 0, NULL},
                   {"p.test", 80, 0, 0, ok, 0, 0, NULL}};
    err = run("https://s.test/x", 1, down, 2, &o);
    CHECK(err == NULL && o.len == 1);
    step down2[] = {{"a.test", 80, 0, 0, "HTTP/1.1 302 Found\r\nLocation: https://s.test/\r\n\r\n", 0, 0, NULL},
                    {"s.test", 443, 1, 0, "HTTP/1.1 302 Found\r\nLocation: http://p.test/f\r\n\r\n", 0, 0, NULL}};
    err = run("http://a.test/x", 0, down2, 2, &o);
    CHECK(is(err, "HTTPS to plain HTTP") && o.starts == 0);

    /* HTTPS at the start needs the flag, and nothing is opened without it. */
    err = run("https://s.test/x", 0, down, 0, &o);
    CHECK(is(err, "not verified") && g_opened == 0);

    /* Five redirects are followed; a sixth is refused. */
    step five[6], six[6];
    const char *hop = "HTTP/1.1 308 Permanent\r\nLocation: /again\r\n\r\n";
    for (int i = 0; i < 6; i++) {
        five[i] = (step){"a.test", 80, 0, 0, i < 5 ? hop : ok, 0, 0, NULL};
        six[i] = (step){"a.test", 80, 0, 0, hop, 0, 0, NULL};
    }
    err = run("http://a.test/", 0, five, 6, &o);
    CHECK(err == NULL && o.len == 1);
    err = run("http://a.test/", 0, six, 6, &o);
    CHECK(is(err, "redirected too many times") && g_opened == 6);

    /* Redirects that go nowhere useful. */
    const char *bad[] = {
        "HTTP/1.1 302 Found\r\n\r\n",
        "HTTP/1.1 302 Found\r\nLocation: ftp://a.test/x\r\n\r\n",
        "HTTP/1.1 302 Found\r\nLocation: /a\r\nLocation: /b\r\n\r\n",
        "HTTP/1.1 303 See Other\r\nLocation: \r\n\r\n",
        "HTTP/1.1 301 Moved\r\nLocation: http://127.0.0.1@evil/\r\n\r\n",
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        step b[] = {{"a.test", 80, 0, 0, bad[i], 0, 0, NULL}};
        err = run("http://a.test/", 0, b, 1, &o);
        CHECK(is(err, "invalid redirect") && o.starts == 0);
    }
}

static void test_errors(void) {
    sink_out o;
    const char *err;
    struct {
        int rc;
        const char *want;
    } opens[] = {
        {DL_NET_DNS, "could not look up dl.test"}, {DL_NET_REFUSED, "dl.test refused the connection"},
        {DL_NET_TIMEOUT, "did not answer in time"}, {DL_NET_BLOCKED, "does not download from"},
        {DL_NET_TLS, "HTTPS connection"},          {DL_NET_UNREACH, "could not connect to dl.test"},
        {DL_NET_CANCELLED, "cancelled"},
    };
    for (size_t i = 0; i < sizeof opens / sizeof opens[0]; i++) {
        step s[] = {{"dl.test", 443, 1, opens[i].rc, "", 0, 0, NULL}};
        err = run("https://dl.test/f", 1, s, 1, &o);
        if (!is(err, opens[i].want)) fprintf(stderr, "open %d: %s\n", opens[i].rc, err ? err : "(null)");
        CHECK(is(err, opens[i].want));
        CHECK(strlen(err) < HTTP_DL_MSG_CAP);
    }

    struct {
        const char *reply;
        const char *want;
    } answers[] = {
        {"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n", "answered HTTP 404 (not found)"},
        {"HTTP/1.1 403 Forbidden\r\n\r\n", "HTTP 403 (access denied)"},
        {"HTTP/1.1 503 Busy\r\n\r\n", "HTTP 503 (server error)"},
        {"HTTP/1.1 206 Partial\r\nContent-Length: 1\r\n\r\nx", "HTTP 206"},
        {"HTTP/1.1 101 Switching\r\n\r\n", "HTTP 101"},
        {"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: 1\r\n\r\nx", "web page"},
        {"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Encoding: gzip\r\n\r\nx", "compressed"},
        {"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n", "transfer encoding"},
        {"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n", "transfer encoding"},
        {"HTTP/1.1 200 OK\r\n\r\nno length", "did not say how big"},
        {"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n0\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nxx", "invalid file size"},
        {"HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n", "invalid file size"},
        {"HTTP/1.1 200 OK\r\nContent-Length: 1, 1\r\n\r\nx", "invalid file size"},
        {"HTTP/1.1 200 OK\r\nContent-Length: 99999999999999999999999\r\n\r\n", "invalid file size"},
        {"HTTP/1.1 200 OK\r\nContent-Length: 18446744073709551616\r\n\r\n", "invalid file size"},
        {"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort", "closed the connection before"},
        {"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\n", "invalid chunk size"},
        {"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n\r\n", "invalid chunk size"},
        {"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n10000000000000000\r\n", "invalid chunk size"},
        {"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nabX\r\n", "invalid chunk ending"},
        {"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n", "closed the connection before"},
        {"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n0\r\n", "closed the connection before"},
        {"", "without answering"},
        {"HTTP/2 200\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 20 OK\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 600 What\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 200OK\r\n\r\n", "invalid HTTP"},
        {"ICY 200 OK\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 200 OK\r\nNoColon\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 200 OK\r\nContent-Length : 1\r\n\r\nx", "invalid HTTP"},
        {"HTTP/1.1 200 OK\r\n Folded: yes\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 200 OK\r\n: empty\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 200 OK\r\nX: a\rb\r\n\r\n", "invalid HTTP"},
        {"HTTP/1.1 200 OK\r\nX: a\x01\r\n\r\n", "invalid HTTP"},
    };
    for (size_t i = 0; i < sizeof answers / sizeof answers[0]; i++) {
        step s[] = {{"dl.test", 80, 0, 0, answers[i].reply, 0, 0, NULL}};
        err = run("http://dl.test/f", 0, s, 1, &o);
        if (!is(err, answers[i].want)) fprintf(stderr, "answer %zu: got '%s', want '%s'\n", i, err ? err : "(null)", answers[i].want);
        CHECK(is(err, answers[i].want));
    }
    /* A NUL inside a header line. */
    static const char nul[] = "HTTP/1.1 200 OK\r\nX: a\0b\r\n\r\n";
    step sn[] = {{NULL, 0, 0, 0, nul, sizeof nul - 1, 0, NULL}};
    CHECK(is(run("http://dl.test/f", 0, sn, 1, &o), "invalid HTTP"));

    /* The server goes quiet mid-body. */
    step st[] = {{NULL, 0, 0, 0, "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc", 0, DL_NET_TIMEOUT, NULL}};
    CHECK(is(run("http://dl.test/f", 0, st, 1, &o), "stopped responding") && o.len == 3);
    step sb[] = {{NULL, 0, 1, 0, "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc", 0, DL_NET_TLS, NULL}};
    CHECK(is(run("https://dl.test/f", 1, sb, 1, &o), "HTTPS connection"));
}

static void test_limits(void) {
    sink_out o;
    /* One header line of 8 KiB is refused. */
    size_t cap = 20000;
    char *r = malloc(cap);
    int n = snprintf(r, cap, "HTTP/1.1 200 OK\r\nX-Long: ");
    memset(r + n, 'a', 8200);
    strcpy(r + n + 8200, "\r\nContent-Length: 0\r\n\r\n");
    step s1[] = {{NULL, 0, 0, 0, r, 0, 0, NULL}};
    CHECK(is(run("http://dl.test/f", 0, s1, 1, &o), "too many or too long"));

    /* 129 short headers are too many. */
    size_t big = 129 * 16 + 128;
    char *m = malloc(big);
    size_t used = (size_t)snprintf(m, big, "HTTP/1.1 200 OK\r\n");
    for (int i = 0; i < 129; i++) used += (size_t)snprintf(m + used, big - used, "X-H%03d: v\r\n", i);
    snprintf(m + used, big - used, "Content-Length: 0\r\n\r\n");
    step s2[] = {{NULL, 0, 0, 0, m, 0, 0, NULL}};
    CHECK(is(run("http://dl.test/f", 0, s2, 1, &o), "too many or too long"));

    /* An endless trailer section. */
    size_t tcap = 40000;
    char *t = malloc(tcap);
    used = (size_t)snprintf(t, tcap, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n");
    while (used + 40 < tcap) used += (size_t)snprintf(t + used, tcap - used, "X-Trailer: 0123456789abcdef\r\n");
    step s3[] = {{NULL, 0, 0, 0, t, 0, 0, NULL}};
    CHECK(is(run("http://dl.test/f", 0, s3, 1, &o), "too many or too long"));

    /* Too many interim answers. */
    char interim[400] = "";
    for (int i = 0; i < 9; i++) strcat(interim, "HTTP/1.1 100 Continue\r\n\r\n");
    strcat(interim, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    step s4[] = {{NULL, 0, 0, 0, interim, 0, 0, NULL}};
    CHECK(is(run("http://dl.test/f", 0, s4, 1, &o), "invalid HTTP"));
    free(r);
    free(m);
    free(t);
}

static void test_cancel(void) {
    sink_out o;
    static char reply[4096];
    int n = snprintf(reply, sizeof reply, "HTTP/1.1 200 OK\r\nContent-Length: 3000\r\n\r\n");
    memset(reply + n, 'z', 3000);
    reply[n + 3000] = '\0';
    step s[] = {{NULL, 0, 0, 0, reply, 0, 0, NULL}};
    g_steps = s;
    g_n_steps = 1;
    g_opened = 0;
    g_open_now = 0;
    memset(&o, 0, sizeof o);
    o.cancel_after = 100;
    http_dl_sink sink = {.arg = &o, .cancelled = s_cancelled, .start = s_start, .write = s_write};
    const char *err = http_download("http://dl.test/f", 0, &sink, g_msg);
    CHECK(err == HTTP_DL_CANCELLED && o.len >= 100 && o.len < 3000 && g_open_now == 0);
}

/* Mutated answers: whatever comes back, nothing is read or written out of bounds (ASan/UBSan
 * watch), every connection is closed, the sink never gets more than Content-Length, and the
 * message fits. */
static void fuzz(unsigned iterations) {
    static const char *seeds[] = {
        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 11\r\n\r\nhello world",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;e=1\r\nhello\r\nA\r\n0123456789\r\n0\r\nT: x\r\n\r\n",
        "HTTP/1.1 302 Found\r\nLocation: /next?a=b\r\n\r\n",
        "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok",
        "HTTP/1.1 301 Moved\r\nLocation: //other.test:81/x y\r\n\r\n",
    };
    static const char tokens[][12] = {"\r\n", "\r", "\n", ":", " ", "\t", "0", "f", "FFFFFFFF", ";", "\0",
                                      "\xff", "HTTP/1.1 ", "chunked", "Location:", "999999999"};
    static char buf[1024];
    sink_out o;
    g_random_pieces = 1;
    g_loose = 1;
    for (unsigned it = 0; it < iterations; it++) {
        const char *seed = seeds[rnd() % (sizeof seeds / sizeof seeds[0])];
        size_t len = strlen(seed);
        memcpy(buf, seed, len);
        unsigned edits = 1 + rnd() % 6;
        for (unsigned e = 0; e < edits && len > 0 && len < sizeof buf - 16; e++) {
            size_t at = len ? rnd() % len : 0;
            switch (rnd() % 4) {
            case 0: buf[at] = (char)(rnd() & 0xff); break;                 /* flip a byte */
            case 1: memmove(buf + at, buf + at + 1, len - at - 1); len--; break; /* drop one */
            case 2: {                                                        /* insert a token */
                const char *t = tokens[rnd() % (sizeof tokens / sizeof tokens[0])];
                size_t tl = t[0] ? strlen(t) : 1;
                memmove(buf + at + tl, buf + at, len - at);
                memcpy(buf + at, t, tl);
                len += tl;
                break;
            }
            default: len = at; break; /* cut */
            }
        }
        /* Every hop answers with the same bytes, so a redirect loop ends at the limit. */
        step s[HTTP_DL_REDIRECTS + 1];
        for (int i = 0; i <= HTTP_DL_REDIRECTS; i++) s[i] = (step){NULL, 0, 0, 0, buf, len ? len : 1, 0, NULL};
        if (!len) buf[0] = '\0';
        g_steps = s;
        g_n_steps = HTTP_DL_REDIRECTS + 1;
        g_opened = 0;
        g_open_now = 0;
        memset(&o, 0, sizeof o);
        http_dl_sink sink = {.arg = &o, .cancelled = s_cancelled, .start = s_start, .write = s_write};
        const char *err = http_download("http://fuzz.test/a/b", 0, &sink, g_msg);
        CHECK(g_open_now == 0);
        CHECK(o.starts <= 1);
        if (o.starts && o.total) CHECK(o.len <= o.total);
        if (err) CHECK(strlen(err) < HTTP_DL_MSG_CAP);
    }
    g_random_pieces = 0;
    g_loose = 0;
}

int main(int argc, char **argv) {
    unsigned iterations = argc > 1 ? (unsigned)strtoul(argv[1], NULL, 10) : 20000;
    test_parse_url();
    test_resolve();
    test_bodies();
    test_redirects();
    test_errors();
    test_limits();
    test_cancel();
    fuzz(iterations);
    if (failures) {
        fprintf(stderr, "http_download self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("http_download self-test: all checks passed (%u fuzz cases)\n", iterations);
    return 0;
}
