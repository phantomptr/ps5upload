/* Host self-test for "Download to PS5"'s HTTP client (payload/src/http_download.c).
 *
 * dl_net.h is replaced by scripted connections, so every answer a server could send is tried
 * without a network: URLs and redirects, Content-Length and chunked bodies, the error messages,
 * malformed and oversized input, cancel, and a fuzz loop over mutated answers. Built with
 * AddressSanitizer and UBSan by `make test-payload`, so an out-of-bounds read or write fails it. */

#include "dl_net.h"
#include "http_download.h"

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <time.h>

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

/* A simulated file server (sim_*): the answer is made from the request. */
typedef struct {
    uint64_t size;
    int ranges;           /* answers Range with 206 */
    int version;          /* the bytes and the ETag change with it */
    int no_etag;
    int change_after;     /* requests after which the file changes (0 never) */
    int cut_first;        /* the first N answers stop after cut_at body bytes */
    uint64_t cut_at;
    int always_cut;
    int max_conc;         /* more connections at once than this get 429 (0 no limit) */
    uint64_t tiny;        /* answer each range with at most this many bytes (0 off) */
    unsigned read_us;     /* a pause per body read, so connections really overlap (0 none) */
    int conc, peak, requests, limited;
    uint64_t served;      /* body bytes sent */
} sim_cfg;

struct dl_conn {
    const step *s;
    size_t off;
    char request[8192];
    size_t request_len;
    /* sim */
    char head[512];
    size_t head_len;
    uint64_t body_a, body_len, cut, sent;
    int version, counted;
};

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static const step *g_steps;
static size_t g_n_steps, g_opened;
static int g_open_now; /* connections open at the moment: must be 0 when a download ends */
static size_t g_piece = 7; /* bytes per read: splits lines, CRLFs and chunk sizes */
static uint32_t g_rng = 1;
static int g_random_pieces;
static int g_loose;       /* fuzzing: any host, port and scheme */
static int g_repeat_last; /* opens past the script reuse its last step */
static int g_last_flags;
static sim_cfg *g_sim;

static uint32_t rnd(void) {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 17;
    g_rng ^= g_rng << 5;
    return g_rng;
}

static unsigned char sim_byte(int version, uint64_t off) {
    return (unsigned char)((off * 131u) ^ (off >> 11) ^ (uint64_t)(version * 7));
}

int dl_net_open(dl_conn **out, const char *host, int port, int flags, int (*cancelled)(void *), void *arg) {
    (void)cancelled;
    (void)arg;
    pthread_mutex_lock(&g_mu);
    g_last_flags = flags;
    g_opened++;
    if (g_sim) {
        pthread_mutex_unlock(&g_mu);
        dl_conn *c = calloc(1, sizeof *c);
        if (!c) return DL_NET_NOMEM;
        pthread_mutex_lock(&g_mu);
        g_open_now++;
        pthread_mutex_unlock(&g_mu);
        *out = c;
        return 0;
    }
    size_t i = g_opened - 1;
    if (i >= g_n_steps && g_repeat_last && g_n_steps) i = g_n_steps - 1;
    CHECK(i < g_n_steps);
    if (i >= g_n_steps) {
        pthread_mutex_unlock(&g_mu);
        return DL_NET_UNREACH;
    }
    const step *s = &g_steps[i];
    if (!g_loose) {
        if (s->host) CHECK(strcmp(host, s->host) == 0);
        if (s->port) CHECK(port == s->port);
        CHECK(((flags & DL_NET_TLS_ON) != 0) == s->tls);
    }
    if (s->open_rc) {
        pthread_mutex_unlock(&g_mu);
        return s->open_rc;
    }
    dl_conn *c = calloc(1, sizeof *c);
    if (!c) {
        pthread_mutex_unlock(&g_mu);
        return DL_NET_NOMEM;
    }
    c->s = s;
    g_open_now++;
    pthread_mutex_unlock(&g_mu);
    *out = c;
    return 0;
}

static const char *hdr(const char *req, const char *name) {
    const char *p = strstr(req, name);
    return p ? p + strlen(name) : NULL;
}

/* The simulated server reads the request and makes its answer. */
static void sim_answer(dl_conn *c) {
    sim_cfg *g = g_sim;
    pthread_mutex_lock(&g_mu);
    g->requests++;
    if (g->change_after && g->requests == g->change_after + 1) g->version++;
    int version = g->version;
    g->conc++;
    c->counted = 1;
    if (g->conc > g->peak) g->peak = g->conc;
    int limited = g->max_conc && g->conc > g->max_conc;
    if (limited) g->limited++;
    int cut = g->always_cut || g->cut_first > 0;
    if (g->cut_first > 0) g->cut_first--;
    pthread_mutex_unlock(&g_mu);
    char etag[32] = "";
    if (!g->no_etag) snprintf(etag, sizeof etag, "ETag: \"v%d\"\r\n", version);
    if (limited) {
        c->head_len = (size_t)snprintf(c->head, sizeof c->head, "HTTP/1.1 429 Too Many\r\nContent-Length: 0\r\n\r\n");
        return;
    }
    const char *range = hdr(c->request, "Range: bytes=");
    const char *ifr = hdr(c->request, "If-Range: ");
    char want_tag[16];
    snprintf(want_tag, sizeof want_tag, "\"v%d\"", version);
    int if_ok = !ifr || g->no_etag || strncmp(ifr, want_tag, strlen(want_tag)) == 0;
    c->version = version;
    if (range && g->ranges && if_ok) {
        unsigned long long a = 0, b = 0;
        int n = sscanf(range, "%llu-%llu", &a, &b);
        if (n < 2 || b >= g->size) b = g->size - 1;
        if (g->tiny && b - a + 1 > g->tiny) b = a + g->tiny - 1;
        if (g->size == 0 || a >= g->size) {
            c->head_len = (size_t)snprintf(c->head, sizeof c->head,
                                           "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */%llu\r\nContent-Length: 0\r\n\r\n",
                                           (unsigned long long)g->size);
            return;
        }
        c->body_a = a;
        c->body_len = b - a + 1;
        c->head_len = (size_t)snprintf(c->head, sizeof c->head,
                                       "HTTP/1.1 206 Partial Content\r\n%sLast-Modified: Mon, 1 Jan 2024 00:00:0%d GMT\r\n"
                                       "Content-Range: bytes %llu-%llu/%llu\r\nContent-Length: %llu\r\n\r\n",
                                       etag, version % 10, a, b, (unsigned long long)g->size,
                                       (unsigned long long)c->body_len);
    } else {
        c->body_a = 0;
        c->body_len = g->size;
        c->head_len = (size_t)snprintf(c->head, sizeof c->head, "HTTP/1.1 200 OK\r\n%sContent-Length: %llu\r\n\r\n",
                                       etag, (unsigned long long)g->size);
    }
    c->cut = cut ? (g->cut_at < c->body_len ? g->cut_at : c->body_len / 2) : c->body_len;
}

int dl_net_write(dl_conn *c, const void *buf, size_t len) {
    CHECK(len < sizeof c->request);
    if (len >= sizeof c->request) return DL_NET_IO;
    memcpy(c->request, buf, len);
    c->request[len] = '\0';
    c->request_len = len;
    if (g_sim) {
        sim_answer(c);
        return 0;
    }
    if (c->s->want_request_prefix)
        CHECK(strncmp(c->request, c->s->want_request_prefix, strlen(c->s->want_request_prefix)) == 0);
    return 0;
}

int dl_net_read(dl_conn *c, void *buf, size_t len) {
    if (g_sim) {
        unsigned char *out = buf;
        size_t n = 0;
        while (n < len && c->off < c->head_len) out[n++] = (unsigned char)c->head[c->off++];
        if (n) return (int)n;
        if (c->sent >= c->cut) return c->sent < c->body_len ? DL_NET_IO : DL_NET_CLOSED;
        size_t take = len;
        if (g_sim->read_us) usleep(g_sim->read_us);
        if (take > 4096) take = 4096;
        if (take > c->cut - c->sent) take = (size_t)(c->cut - c->sent);
        for (size_t i = 0; i < take; i++) out[i] = sim_byte(c->version, c->body_a + c->sent + i);
        c->sent += take;
        pthread_mutex_lock(&g_mu);
        g_sim->served += take;
        pthread_mutex_unlock(&g_mu);
        return (int)take;
    }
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
    pthread_mutex_lock(&g_mu);
    g_open_now--;
    if (g_sim && c->counted) g_sim->conc--;
    pthread_mutex_unlock(&g_mu);
    free(c);
}

/* ---- sink ---- */

typedef struct {
    int starts, ranged, resumed;
    uint64_t total;
    unsigned char *data; /* the file, `cap` bytes */
    size_t cap;
    size_t len;          /* the highest offset written */
    size_t cancel_after; /* cancel once this many bytes arrived; 0 = never */
    uint64_t written;
    int pieces_done;
    unsigned char done_seen[HTTP_DL_CHUNKS_MAX / 8];
    pthread_mutex_t mu;
} sink_out;

static unsigned char g_small[1 << 16];

static int s_cancelled(void *arg) {
    sink_out *o = arg;
    pthread_mutex_lock(&o->mu);
    int c = o->cancel_after && o->written >= o->cancel_after;
    pthread_mutex_unlock(&o->mu);
    return c;
}

static const char *s_start(void *arg, const http_dl_info *info) {
    sink_out *o = arg;
    pthread_mutex_lock(&o->mu);
    o->starts++;
    o->total = info->total;
    o->ranged = info->ranged;
    o->resumed = info->resumed;
    if (!info->resumed) {
        o->len = 0;
        o->pieces_done = 0;
        memset(o->done_seen, 0, sizeof o->done_seen);
    }
    CHECK(info->etag && info->last_modified);
    if (info->ranged) CHECK(info->chunk && info->n_chunks && info->done);
    pthread_mutex_unlock(&o->mu);
    return NULL;
}

static const char *s_write(void *arg, uint64_t off, const void *b, size_t n) {
    sink_out *o = arg;
    pthread_mutex_lock(&o->mu);
    CHECK(o->starts >= 1);
    if (!o->ranged) CHECK(off == o->len); /* in order without ranges */
    if (off + n > o->cap) {
        pthread_mutex_unlock(&o->mu);
        return "sink full";
    }
    pthread_mutex_unlock(&o->mu);
    memcpy(o->data + off, b, n);
    pthread_mutex_lock(&o->mu);
    if (off + n > o->len) o->len = (size_t)(off + n);
    o->written += n;
    pthread_mutex_unlock(&o->mu);
    return NULL;
}

static void s_piece(void *arg, uint32_t idx) {
    sink_out *o = arg;
    pthread_mutex_lock(&o->mu);
    CHECK(!(o->done_seen[idx / 8] & (1u << (idx % 8)))); /* each piece once */
    o->done_seen[idx / 8] |= (unsigned char)(1u << (idx % 8));
    o->pieces_done++;
    pthread_mutex_unlock(&o->mu);
}

static char g_msg[HTTP_DL_MSG_CAP];
static http_dl_opts g_opts;

static void sink_init(sink_out *o, unsigned char *data, size_t cap) {
    memset(o, 0, sizeof *o);
    pthread_mutex_init(&o->mu, NULL);
    o->data = data;
    o->cap = cap;
}

static const char *run_opts(const char *url, http_dl_opts *opts, const step *steps, size_t n, sink_out *o) {
    g_steps = steps;
    g_n_steps = n;
    g_opened = 0;
    g_open_now = 0;
    size_t cancel_after = o->cancel_after;
    sink_init(o, g_small, sizeof g_small);
    o->cancel_after = cancel_after;
    if (!opts->backoff_ms) opts->backoff_ms = 1;
    http_dl_sink sink = {.arg = o, .cancelled = s_cancelled, .start = s_start, .write_at = s_write, .piece_done = s_piece};
    const char *err = http_download(url, opts, &sink, g_msg);
    CHECK(g_open_now == 0); /* every connection was closed */
    return err;
}

static const char *run(const char *url, int unverified, const step *steps, size_t n, sink_out *o) {
    memset(&g_opts, 0, sizeof g_opts);
    g_opts.allow_unverified = unverified;
    g_opts.tries = 2; /* the pauses add up otherwise */
    o->cancel_after = 0;
    return run_opts(url, &g_opts, steps, n, o);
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

    /* HTTPS at the start is checked (no "not verified" flag needed); the flag turns the check off. */
    step tls[] = {{"s.test", 443, 1, 0, ok, 0, 0, NULL}};
    err = run("https://s.test/x", 0, tls, 1, &o);
    CHECK(err == NULL && o.len == 1 && !(g_last_flags & DL_NET_NO_VERIFY));
    err = run("https://s.test/x", 1, tls, 1, &o);
    CHECK(err == NULL && (g_last_flags & DL_NET_NO_VERIFY));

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
        {DL_NET_CANCELLED, "cancelled"},     {DL_NET_CERT, "not from a known authority"},
        {DL_NET_CERT_NAME, "for another name"}, {DL_NET_CERT_DATE, "PS5's clock"},
        {DL_NET_CERT_ADDR, "IP address can't be checked"},
    };
    g_repeat_last = 1; /* a timeout is tried again */
    for (size_t i = 0; i < sizeof opens / sizeof opens[0]; i++) {
        step s[] = {{"dl.test", 443, 1, opens[i].rc, "", 0, 0, NULL}};
        err = run("https://dl.test/f", 1, s, 1, &o);
        CHECK(g_opened == (opens[i].rc == DL_NET_TIMEOUT ? 3u : 1u));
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
        {"HTTP/1.1 416 Range Not Satisfiable\r\n\r\n", "HTTP 416"},
        {"HTTP/1.1 206 Partial\r\nContent-Length: 1\r\n\r\nx", "not asked for"},
        {"HTTP/1.1 206 Partial\r\nContent-Range: bytes 5-5/9\r\nContent-Length: 1\r\n\r\nx", "not asked for"},
        {"HTTP/1.1 206 Partial\r\nContent-Range: bytes 0-0/*\r\n\r\nx", "not asked for"},
        {"HTTP/1.1 206 Partial\r\nContent-Range: bytes 0-3/9\r\nContent-Length: 1\r\n\r\nx", "not asked for"},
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
    g_repeat_last = 1; /* busy answers and broken bodies are tried again */
    for (size_t i = 0; i < sizeof answers / sizeof answers[0]; i++) {
        step s[] = {{"dl.test", 80, 0, 0, answers[i].reply, 0, 0, NULL}};
        err = run("http://dl.test/f", 0, s, 1, &o);
        if (!is(err, answers[i].want)) fprintf(stderr, "answer %zu: got '%s', want '%s'\n", i, err ? err : "(null)", answers[i].want);
        CHECK(is(err, answers[i].want));
    }
    g_repeat_last = 0;
    /* A busy server is asked again (with a pause) before giving up. */
    step busy[] = {{NULL, 0, 0, 0, "HTTP/1.1 503 Busy\r\n\r\n", 0, 0, NULL},
                   {NULL, 0, 0, 0, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", 0, 0, NULL}};
    CHECK(run("http://dl.test/f", 0, busy, 2, &o) == NULL && o.len == 2 && g_opened == 2);
    /* A server without ranges that drops: started again from the beginning. */
    step drop[] = {{NULL, 0, 0, 0, "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nab", 0, DL_NET_IO, NULL},
                   {NULL, 0, 0, 0, "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nabcd", 0, 0, NULL}};
    CHECK(run("http://dl.test/f", 0, drop, 2, &o) == NULL && o.starts == 2 && o.len == 4 && memcmp(o.data, "abcd", 4) == 0);
    g_repeat_last = 1;
    /* A NUL inside a header line. */
    static const char nul[] = "HTTP/1.1 200 OK\r\nX: a\0b\r\n\r\n";
    step sn[] = {{NULL, 0, 0, 0, nul, sizeof nul - 1, 0, NULL}};
    CHECK(is(run("http://dl.test/f", 0, sn, 1, &o), "invalid HTTP"));

    /* The server goes quiet mid-body. */
    step st[] = {{NULL, 0, 0, 0, "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc", 0, DL_NET_TIMEOUT, NULL}};
    CHECK(is(run("http://dl.test/f", 0, st, 1, &o), "stopped responding") && o.len == 3);
    step sb[] = {{NULL, 0, 1, 0, "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc", 0, DL_NET_TLS, NULL}};
    CHECK(is(run("https://dl.test/f", 1, sb, 1, &o), "HTTPS connection"));
    g_repeat_last = 0;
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
    memset(&g_opts, 0, sizeof g_opts);
    o.cancel_after = 100;
    const char *err = run_opts("http://dl.test/f", &g_opts, s, 1, &o);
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
    g_repeat_last = 1; /* every connection answers with the same bytes */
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
        step s[1];
        s[0] = (step){NULL, 0, 0, 0, buf, len ? len : 1, 0, NULL};
        if (!len) buf[0] = '\0';
        memset(&g_opts, 0, sizeof g_opts);
        g_opts.tries = 1;
        g_opts.chunk_min = 4;
        g_opts.connections = 1 + rnd() % 3;
        o.cancel_after = 0;
        const char *err = run_opts("http://fuzz.test/a/b", &g_opts, s, 1, &o);
        CHECK(o.starts <= 1 + HTTP_DL_RESTARTS);
        if (o.starts && o.total && !o.ranged) CHECK(o.len <= o.total);
        if (err) CHECK(strlen(err) < HTTP_DL_MSG_CAP);
    }
    g_random_pieces = 0;
    g_loose = 0;
    g_repeat_last = 0;
}

/* ---- the simulated server: pieces, retries, parallel, resume ---- */

enum { SIM_SIZE = 1000003, SIM_CHUNK = 65536 }; /* 16 pieces, the last one short */

static unsigned char g_file[SIM_SIZE + 64];

static int file_is(int version, size_t size) {
    for (size_t i = 0; i < size; i++)
        if (g_file[i] != sim_byte(version, i)) {
            fprintf(stderr, "byte %zu differs\n", i);
            return 0;
        }
    return 1;
}

static const char *sim_run(sim_cfg *cfg, http_dl_opts *opts, sink_out *o) {
    g_sim = cfg;
    g_opened = 0;
    g_open_now = 0;
    sink_init(o, g_file, sizeof g_file);
    opts->chunk_min = SIM_CHUNK;
    if (!opts->backoff_ms) opts->backoff_ms = 1;
    http_dl_sink sink = {.arg = o, .cancelled = s_cancelled, .start = s_start, .write_at = s_write, .piece_done = s_piece};
    const char *err = http_download("http://sim.test/big.bin", opts, &sink, g_msg);
    CHECK(g_open_now == 0);
    CHECK(cfg->conc == 0);
    g_sim = NULL;
    return err;
}

static void test_sim(void) {
    sink_out o;
    const char *err;
    http_dl_opts opts;

    /* Pieces over four connections. */
    /* a server that takes a moment per read: the connections overlap however busy the machine */
    sim_cfg c1 = {.size = SIM_SIZE, .ranges = 1, .version = 1, .read_us = 50};
    memset(&opts, 0, sizeof opts);
    memset(g_file, 0, sizeof g_file);
    err = sim_run(&c1, &opts, &o);
    CHECK(err == NULL && o.ranged && o.starts == 1 && o.total == SIM_SIZE && o.pieces_done == 16);
    CHECK(file_is(1, SIM_SIZE) && c1.peak > 1 && c1.peak <= HTTP_DL_DEFAULT_CONNS);
    CHECK(c1.served == SIM_SIZE); /* nothing fetched twice */

    /* One connection. */
    sim_cfg c2 = {.size = SIM_SIZE, .ranges = 1, .version = 2};
    memset(&opts, 0, sizeof opts);
    opts.connections = 1;
    err = sim_run(&c2, &opts, &o);
    CHECK(err == NULL && file_is(2, SIM_SIZE) && c2.peak == 1);

    /* Connections break part way: each piece goes on from where it stopped. */
    sim_cfg c3 = {.size = SIM_SIZE, .ranges = 1, .version = 3, .cut_first = 10, .cut_at = 5000};
    memset(&opts, 0, sizeof opts);
    err = sim_run(&c3, &opts, &o);
    CHECK(err == NULL && file_is(3, SIM_SIZE) && c3.served == SIM_SIZE && o.pieces_done == 16);

    /* A server without ranges: one answer, read in order. */
    sim_cfg c4 = {.size = SIM_SIZE, .ranges = 0, .version = 4};
    memset(&opts, 0, sizeof opts);
    err = sim_run(&c4, &opts, &o);
    CHECK(err == NULL && !o.ranged && o.starts == 1 && file_is(4, SIM_SIZE) && c4.peak == 1);

    /* ...that drops twice: started again from the beginning each time. */
    sim_cfg c5 = {.size = SIM_SIZE, .ranges = 0, .version = 5, .cut_first = 2, .cut_at = 300000};
    memset(&opts, 0, sizeof opts);
    err = sim_run(&c5, &opts, &o);
    CHECK(err == NULL && o.starts == 3 && file_is(5, SIM_SIZE));

    /* The file changes on the server part way: never stitched, started again on the new one. */
    sim_cfg c6 = {.size = SIM_SIZE, .ranges = 1, .version = 6, .change_after = 5};
    memset(&opts, 0, sizeof opts);
    err = sim_run(&c6, &opts, &o);
    CHECK(err == NULL && o.starts == 2 && file_is(7, SIM_SIZE));
    /* Without an ETag, Last-Modified tells the versions apart. */
    sim_cfg c6b = {.size = SIM_SIZE, .ranges = 1, .version = 1, .no_etag = 1, .change_after = 4};
    memset(&opts, 0, sizeof opts);
    err = sim_run(&c6b, &opts, &o);
    CHECK(err == NULL && o.starts == 2 && file_is(2, SIM_SIZE));

    /* A server that allows two connections: the others step back, nothing fails. */
    sim_cfg c7 = {.size = SIM_SIZE, .ranges = 1, .version = 8, .max_conc = 2};
    memset(&opts, 0, sizeof opts);
    opts.connections = 6;
    err = sim_run(&c7, &opts, &o);
    CHECK(err == NULL && file_is(8, SIM_SIZE) && o.pieces_done == 16);

    /* Always broken: given up after the tries, with the pieces that came kept (gave_up). */
    sim_cfg c8 = {.size = SIM_SIZE, .ranges = 1, .version = 9, .always_cut = 1, .cut_at = 0};
    memset(&opts, 0, sizeof opts);
    opts.tries = 2;
    err = sim_run(&c8, &opts, &o);
    CHECK(err != NULL && opts.gave_up == 1);
    /* A cut at 0 bytes gives half the body each time, so pieces do finish slowly: a server that
     * sends nothing at all never finishes one. */
    sim_cfg c8b = {.size = SIM_SIZE, .ranges = 1, .version = 9, .always_cut = 1, .cut_at = 1};
    memset(&opts, 0, sizeof opts);
    opts.tries = 1;
    err = sim_run(&c8b, &opts, &o);
    CHECK(err != NULL && opts.gave_up == 1);

    /* A server that answers every range with a few bytes: given up, not kept going forever. */
    sim_cfg c8c = {.size = SIM_SIZE, .ranges = 1, .version = 9, .tiny = 100};
    memset(&opts, 0, sizeof opts);
    opts.tries = 3;
    err = sim_run(&c8c, &opts, &o);
    CHECK(err != NULL && strstr(err, "too small") && c8c.requests < 64);
    /* ...but a server whose answers are short yet real (16 KiB each) still finishes. */
    sim_cfg c8d = {.size = SIM_SIZE, .ranges = 1, .version = 15, .tiny = 1u << 14};
    memset(&opts, 0, sizeof opts);
    err = sim_run(&c8d, &opts, &o);
    CHECK(err == NULL && file_is(15, SIM_SIZE));

    /* Resume: half the pieces kept, the same ETag: only the rest is fetched. */
    static unsigned char done[HTTP_DL_CHUNKS_MAX / 8];
    memset(done, 0, sizeof done);
    done[0] = 0x55; /* pieces 0, 2, 4, 6 */
    done[1] = 0xff; /* 8..15 */
    http_dl_resume r = {.total = SIM_SIZE, .chunk = SIM_CHUNK, .n_chunks = 16, .done = done};
    snprintf(r.etag, sizeof r.etag, "\"v10\"");
    sim_cfg c9 = {.size = SIM_SIZE, .ranges = 1, .version = 10};
    memset(&opts, 0, sizeof opts);
    opts.resume = &r;
    memset(g_file, 0, sizeof g_file);
    for (size_t i = 0; i < SIM_SIZE; i++) /* the kept pieces are already in the file */
        if ((done[(i / SIM_CHUNK) / 8] >> ((i / SIM_CHUNK) % 8)) & 1) g_file[i] = sim_byte(10, i);
    g_sim = &c9;
    g_opened = 0;
    g_open_now = 0;
    sink_init(&o, g_file, sizeof g_file);
    opts.chunk_min = SIM_CHUNK;
    opts.backoff_ms = 1;
    http_dl_sink sink = {.arg = &o, .cancelled = s_cancelled, .start = s_start, .write_at = s_write, .piece_done = s_piece};
    err = http_download("http://sim.test/big.bin", &opts, &sink, g_msg);
    g_sim = NULL;
    /* Pieces 1, 3, 5, 7 were missing; the first request re-fetches the first missing one only. */
    CHECK(err == NULL && o.resumed == 1 && o.starts == 1 && o.pieces_done == 4);
    CHECK(c9.served == 4 * SIM_CHUNK && file_is(10, SIM_SIZE));

    /* Resume with another ETag: the kept pieces are dropped and everything is fetched. */
    snprintf(r.etag, sizeof r.etag, "\"v99\"");
    sim_cfg c10 = {.size = SIM_SIZE, .ranges = 1, .version = 11};
    memset(&opts, 0, sizeof opts);
    opts.resume = &r;
    err = sim_run(&c10, &opts, &o);
    CHECK(err == NULL && o.resumed == 0 && o.starts == 1 && file_is(11, SIM_SIZE) && o.pieces_done == 16);

    /* An empty file: 416 to the range, then the whole (empty) answer. */
    sim_cfg c11 = {.size = 0, .ranges = 1, .version = 12};
    memset(&opts, 0, sizeof opts);
    err = sim_run(&c11, &opts, &o);
    if (err) fprintf(stderr, "empty: %s\n", err);
    CHECK(err == NULL && o.starts == 1 && o.total == 0 && o.len == 0);

    /* A file smaller than one piece. */
    sim_cfg c12 = {.size = 777, .ranges = 1, .version = 13};
    memset(&opts, 0, sizeof opts);
    err = sim_run(&c12, &opts, &o);
    CHECK(err == NULL && o.ranged && o.pieces_done == 1 && file_is(13, 777) && c12.requests == 1);

    /* Cancel during a parallel download ends every connection. */
    sim_cfg c13 = {.size = SIM_SIZE, .ranges = 1, .version = 14};
    memset(&opts, 0, sizeof opts);
    g_sim = &c13;
    g_opened = 0;
    g_open_now = 0;
    sink_init(&o, g_file, sizeof g_file);
    o.cancel_after = 300000;
    opts.chunk_min = SIM_CHUNK;
    opts.backoff_ms = 1;
    err = http_download("http://sim.test/big.bin", &opts, &sink, g_msg);
    g_sim = NULL;
    CHECK(err == HTTP_DL_CANCELLED && g_open_now == 0 && c13.conc == 0);
}

static void test_helpers(void) {
    uint64_t a, b, t;
    CHECK(http_dl_content_range("bytes 0-9/10", &a, &b, &t) && a == 0 && b == 9 && t == 10);
    CHECK(http_dl_content_range("BYTES 5-5/6", &a, &b, &t));
    const char *bad[] = {"bytes 9-0/10", "bytes 0-10/10", "bytes */10", "bytes 0-1/*", "items 0-1/2", "bytes -1/2",
                         "bytes 0-/2", "bytes 0-1/", "bytes 0-1/99999999999999999999999", "bytes 0x1-2/3"};
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) CHECK(!http_dl_content_range(bad[i], &a, &b, &t));
    CHECK(http_dl_chunk_size(1000, 0) == HTTP_DL_CHUNK_MIN);
    uint64_t big = 4ull << 40; /* 4 TiB */
    uint64_t c = http_dl_chunk_size(big, 0);
    CHECK((big + c - 1) / c <= HTTP_DL_CHUNKS_MAX && c >= HTTP_DL_CHUNK_MIN);
}

static double now_s(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + ts.tv_nsec / 1e9;
}
#define TIMED(call)                                                                    \
    do {                                                                               \
        double t0_ = now_s();                                                          \
        call;                                                                          \
        if (getenv("DLT_TIMES")) fprintf(stderr, "%-16s %.2fs\n", #call, now_s() - t0_); \
    } while (0)

int main(int argc, char **argv) {
    unsigned iterations = argc > 1 ? (unsigned)strtoul(argv[1], NULL, 10) : 20000;
    TIMED(test_parse_url());
    TIMED(test_resolve());
    TIMED(test_bodies());
    TIMED(test_redirects());
    TIMED(test_errors());
    TIMED(test_limits());
    TIMED(test_cancel());
    TIMED(test_helpers());
    TIMED(test_sim());
    TIMED(fuzz(iterations));
    if (failures) {
        fprintf(stderr, "http_download self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("http_download self-test: all checks passed (%u fuzz cases)\n", iterations);
    return 0;
}
