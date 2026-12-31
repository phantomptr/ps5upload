/* Host self-test for Stream & Install's relay (src/stream_relay.c): a fake engine dials lanes in and
 * answers chunk requests, a fake engine URL answers the fallback's ranges over HTTP, and installer
 * clients read the loopback URL. Every byte the installer gets is checked against the package's
 * pattern. Loopback sockets only. */
#include "stream_relay.h"

#include <arpa/inet.h>
#include <errno.h>
#include <inttypes.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

static int g_fail;
#define CHECK(c, ...)                                                                                                  \
    do {                                                                                                               \
        if (!(c)) {                                                                                                    \
            g_fail++;                                                                                                  \
            fprintf(stderr, "FAIL %s:%d: %s: ", __FILE__, __LINE__, #c);                                              \
            fprintf(stderr, __VA_ARGS__);                                                                              \
            fprintf(stderr, "\n");                                                                                     \
        }                                                                                                              \
    } while (0)

static uint8_t pat(uint64_t i) {
    return (uint8_t)((i * 2654435761u) >> 11) ^ (uint8_t)(i >> 20);
}

static void nap(int ms) {
    struct timespec ts = {ms / 1000, (long)(ms % 1000) * 1000000L};
    nanosleep(&ts, NULL);
}

static int send_all(int fd, const void *b, size_t n) {
    const uint8_t *p = b;
    while (n) {
        ssize_t k = send(fd, p, n, MSG_NOSIGNAL);
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return -1;
        p += k;
        n -= (size_t)k;
    }
    return 0;
}

static int recv_all(int fd, void *b, size_t n) {
    uint8_t *p = b;
    while (n) {
        ssize_t k = recv(fd, p, n, 0);
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return -1;
        p += k;
        n -= (size_t)k;
    }
    return 0;
}

static int dial(uint16_t port) {
    struct sockaddr_in a;
    int fd = socket(AF_INET, SOCK_STREAM, 0), one = 1;
    struct timeval tv = {20, 0};
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&a, sizeof a) != 0) {
        close(fd);
        return -1;
    }
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
#ifdef SO_NOSIGPIPE
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    return fd;
}

static int listen_any(uint16_t *port) {
    struct sockaddr_in a;
    socklen_t al = sizeof a;
    int fd = socket(AF_INET, SOCK_STREAM, 0), one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(fd, (struct sockaddr *)&a, sizeof a) || listen(fd, 64) || getsockname(fd, (struct sockaddr *)&a, &al)) {
        close(fd);
        return -1;
    }
    *port = ntohs(a.sin_port);
    return fd;
}

/* ---- the fake engine URL (fallback and pass-through) ---- */

static uint16_t g_origin_port;
static int g_origin_fd = -1;
static volatile int g_origin_stop;
static uint64_t g_origin_size;
static volatile int g_origin_reqs, g_origin_relay_hdr, g_origin_crc;

static void *origin_conn(void *arg) {
    int fd = (int)(intptr_t)arg;
    char req[4096];
    size_t have = 0;
    for (;;) {
        char *e, *rg;
        uint64_t s = 0, en = 0;
        size_t hl;
        req[have] = 0;
        while (!(e = strstr(req, "\r\n\r\n"))) {
            ssize_t k = recv(fd, req + have, sizeof req - 1 - have, 0);
            if (k <= 0) goto out;
            have += (size_t)k;
            req[have] = 0;
        }
        hl = (size_t)(e - req) + 4;
        __sync_fetch_and_add(&g_origin_reqs, 1);
        if (strstr(req, "X-PS5Upload-Relay: 1")) __sync_fetch_and_add(&g_origin_relay_hdr, 1);
        if (strstr(req, ".crc HTTP/1.1")) {
            const char *body = "CRCDATA-0123";
            char h[256];
            int n = snprintf(h, sizeof h, "HTTP/1.1 200 OK\r\nContent-Length: %zu\r\nConnection: close\r\n\r\n%s",
                             strlen(body), body);
            __sync_fetch_and_add(&g_origin_crc, 1);
            send_all(fd, h, (size_t)n);
            goto out;
        }
        rg = strstr(req, "Range: bytes=");
        if (!rg || sscanf(rg, "Range: bytes=%" SCNu64 "-%" SCNu64, &s, &en) != 2 || en >= g_origin_size) {
            send_all(fd, "HTTP/1.1 416 X\r\nContent-Length: 0\r\n\r\n", 37);
            goto out;
        }
        {
            char h[256];
            uint64_t len = en - s + 1, i;
            uint8_t *b = malloc(len);
            int n = snprintf(h, sizeof h,
                             "HTTP/1.1 206 Partial Content\r\nContent-Length: %" PRIu64 "\r\nContent-Range: bytes %" PRIu64
                             "-%" PRIu64 "/%" PRIu64 "\r\n\r\n",
                             len, s, en, g_origin_size);
            for (i = 0; i < len; i++) b[i] = pat(s + i);
            if (send_all(fd, h, (size_t)n) || send_all(fd, b, len)) {
                free(b);
                goto out;
            }
            free(b);
        }
        memmove(req, req + hl, have - hl);
        have -= hl;
    }
out:
    close(fd);
    return NULL;
}

static void *origin_main(void *arg) {
    (void)arg;
    while (!g_origin_stop) {
        struct pollfd p = {g_origin_fd, POLLIN, 0};
        pthread_t t;
        int fd;
        if (poll(&p, 1, 100) <= 0) continue;
        fd = accept(g_origin_fd, NULL, NULL);
        if (fd < 0) continue;
        pthread_create(&t, NULL, origin_conn, (void *)(intptr_t)fd);
        pthread_detach(t);
    }
    return NULL;
}

/* ---- the fake engine's lanes ---- */

typedef struct {
    uint16_t port;
    uint8_t token[16];
    uint64_t size;
    int drop_after;     /* close after this many answers (0: never) */
    int truncate_at;    /* on this answer, send half the body and close (0: never) */
    int delay_ms;       /* per answer */
    int bad_token;
    int refuse_reads;   /* answer every request "could not read" (status 1, no body) */
    volatile int hold;  /* while set, a request read is not answered (the test lets go) */
    volatile int received; /* requests read */
    volatile int answered, refused, done;
    volatile int ahead; /* requests that were already waiting when an answer was due (pipelining) */
    volatile uint64_t bytes;
    int fd;
} lane_t;

/* A fake engine's lane hangs up: its side first (the relay reads its end), then whatever requests the
 * relay sent ahead are read and dropped until the relay closes. Closing with requests unread makes
 * the host reset the connection, and macOS's loopback at times loses that reset, so the relay waited
 * its whole lane time (10 s) for an answer that never came: the test, not the relay. */
static void hang_up(int fd) {
    uint8_t junk[256];
    shutdown(fd, SHUT_WR);
    while (recv(fd, junk, sizeof junk, 0) > 0) {
    }
}

static void *lane_main(void *arg) {
    lane_t *l = arg;
    uint8_t h[32], ack[8];
    int fd = dial(l->port);
    l->fd = fd;
    if (fd < 0) {
        l->refused = 1;
        l->done = 1;
        return NULL;
    }
    memset(h, 0, sizeof h);
    memcpy(h, "SRL1", 4);
    srelay_put_le32(h + 4, 1);
    memcpy(h + 8, l->token, 16);
    if (l->bad_token) h[8] ^= 0xff;
    if (send_all(fd, h, sizeof h) || recv_all(fd, ack, sizeof ack) || memcmp(ack, "SRLA", 4) || srelay_le32(ack + 4)) {
        l->refused = 1;
        close(fd);
        l->done = 1;
        return NULL;
    }
    for (;;) {
        uint64_t off;
        uint32_t len, i;
        uint8_t *b;
        if (recv_all(fd, h, sizeof h) || memcmp(h, "SRQ1", 4)) break;
        off = srelay_le64(h + 8);
        len = srelay_le32(h + 16);
        l->received++;
        while (l->hold) nap(1);
        if (l->refuse_reads) {
            memcpy(h, "SRP1", 4);
            srelay_put_le32(h + 16, 0);
            srelay_put_le32(h + 20, 1);
            l->answered++;
            if (send_all(fd, h, sizeof h)) break;
            continue;
        }
        if (l->delay_ms) nap(l->delay_ms);
        {
            struct pollfd pf = {fd, POLLIN, 0};
            if (poll(&pf, 1, 0) == 1) l->ahead++;
        }
        memcpy(h, "SRP1", 4);
        b = malloc(len);
        for (i = 0; i < len; i++) b[i] = pat(off + i);
        srelay_put_le32(h + 20, 0);
        l->answered++;
        if (l->truncate_at && l->answered == l->truncate_at) {
            send_all(fd, h, sizeof h);
            send_all(fd, b, len / 2);
            free(b);
            hang_up(fd);
            break;
        }
        if (send_all(fd, h, sizeof h) || send_all(fd, b, len)) {
            free(b);
            break;
        }
        l->bytes += len;
        free(b);
        if (l->drop_after && l->answered >= l->drop_after) {
            hang_up(fd);
            break;
        }
    }
    close(fd);
    l->done = 1;
    return NULL;
}

static void lane_go(lane_t *l, pthread_t *t) {
    pthread_create(t, NULL, lane_main, l);
}

/* ---- the installer's side ---- */

/* GET [s, e] (e == UINT64_MAX: no Range header) of url path on port; checks the body against the
 * pattern. Returns the HTTP status, -1 on a broken response; *bad counts wrong bytes. */
static int get_range(uint16_t port, const char *path, uint64_t s, uint64_t e, uint64_t *bad, uint64_t *got) {
    char req[512], head[4096], *eoh;
    size_t have = 0;
    int fd = dial(port), code = -1, n;
    uint64_t cl = 0, i = 0, start = s;
    const char *v;
    *bad = 0;
    *got = 0;
    if (fd < 0) return -1;
    if (e == UINT64_MAX)
        n = snprintf(req, sizeof req, "GET %s?&product=0284&r=00000000 HTTP/1.1\r\nHost: x\r\n\r\n", path);
    else
        n = snprintf(req, sizeof req, "GET %s HTTP/1.1\r\nHost: x\r\nRange: bytes=%" PRIu64 "-%" PRIu64 "\r\n\r\n", path, s,
                     e);
    if (send_all(fd, req, (size_t)n)) goto out;
    for (;;) {
        ssize_t k = recv(fd, head + have, sizeof head - 1 - have, 0);
        if (k <= 0) goto out;
        have += (size_t)k;
        head[have] = 0;
        if ((eoh = strstr(head, "\r\n\r\n"))) break;
    }
    sscanf(head, "HTTP/1.1 %d", &code);
    v = strstr(head, "Content-Length: ");
    if (v) cl = strtoull(v + 16, NULL, 10);
    if (e == UINT64_MAX) start = 0;
    {
        size_t hl = (size_t)(eoh - head) + 4;
        for (size_t j = hl; j < have; j++, i++)
            if ((uint8_t)head[j] != pat(start + i)) (*bad)++;
    }
    while (i < cl) {
        uint8_t buf[65536];
        size_t want = cl - i < sizeof buf ? (size_t)(cl - i) : sizeof buf;
        ssize_t k = recv(fd, buf, want, 0);
        if (k <= 0) {
            code = -1;
            break;
        }
        for (ssize_t j = 0; j < k; j++, i++)
            if (buf[j] != pat(start + i)) (*bad)++;
    }
    *got = i;
out:
    close(fd);
    return code;
}

/* ---- the method ---- */

typedef struct {
    char id[20], url_path[256];
    uint16_t http_port, lane_port;
    uint8_t token[16];
} started_t;

static int call(const char *body, char *out, size_t cap) {
    return stream_relay_call(body, strlen(body), out, cap);
}

static int jstr(const char *j, const char *key, char *out, size_t cap) {
    char k[64];
    const char *p, *e;
    snprintf(k, sizeof k, "\"%s\":\"", key);
    p = strstr(j, k);
    if (!p) return 0;
    p += strlen(k);
    e = strchr(p, '"');
    if (!e || (size_t)(e - p) >= cap) return 0;
    memcpy(out, p, (size_t)(e - p));
    out[e - p] = 0;
    return 1;
}

/* A number `key` inside the object `section` (or at the top when section is NULL). */
static uint64_t jnum(const char *j, const char *section, const char *key) {
    char k[64];
    const char *p = j;
    if (section) {
        snprintf(k, sizeof k, "\"%s\":{", section);
        p = strstr(j, k);
        if (!p) return UINT64_MAX;
    }
    snprintf(k, sizeof k, "\"%s\":", key);
    p = strstr(p, k);
    if (!p) return UINT64_MAX;
    return strtoull(p + strlen(k), NULL, 10);
}

static int start_relay(uint64_t size, const char *extra, started_t *st) {
    char body[1024], out[4096], url[256], tok[40];
    snprintf(body, sizeof body,
             "{\"op\":\"relay_start\",\"size\":%" PRIu64 ",\"name\":\"UP0000-TEST00000_00-0000000000000000.pkg\","
             "\"fallback\":\"http://127.0.0.1:%u/pkg-host/abc/UP0000-TEST00000_00-0000000000000000.pkg\"%s}",
             size, g_origin_port, extra ? extra : "");
    if (call(body, out, sizeof out) <= 0 || !strstr(out, "\"ok\":true")) {
        fprintf(stderr, "start refused: %s\n", out);
        return -1;
    }
    if (!jstr(out, "id", st->id, sizeof st->id) || !jstr(out, "url", url, sizeof url) || !jstr(out, "token", tok, sizeof tok))
        return -1;
    st->lane_port = (uint16_t)jnum(out, NULL, "lane_port");
    {
        const char *p = strstr(url, "127.0.0.1:");
        st->http_port = (uint16_t)strtoul(p + 10, NULL, 10);
        snprintf(st->url_path, sizeof st->url_path, "%s", strchr(p + 10, '/'));
    }
    for (int i = 0; i < 16; i++) {
        unsigned v;
        sscanf(tok + 2 * i, "%2x", &v);
        st->token[i] = (uint8_t)v;
    }
    CHECK(strlen(url) <= 127, "the installer refuses a URL of 128 bytes or more: %zu", strlen(url));
    return 0;
}

static void status_of(const started_t *st, char *out, size_t cap) {
    char body[128];
    snprintf(body, sizeof body, "{\"op\":\"relay_status\",\"id\":\"%s\"}", st->id);
    call(body, out, cap);
}

/* The relay counts a piece once it is sent, so the reader can have the last byte a moment before
   the count has it. */
static void status_when_covered(const started_t *st, uint64_t size, char *out, size_t cap) {
    for (int i = 0; i < 200; i++) {
        status_of(st, out, cap);
        if (jnum(out, "installer", "covered") >= size) return;
        usleep(10 * 1000);
    }
}

static void stop_relay(const started_t *st, char *out, size_t cap) {
    char body[128];
    snprintf(body, sizeof body, "{\"op\":\"relay_stop\",\"id\":\"%s\"}", st->id);
    call(body, out, cap);
}

static long long mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* Waits until the relay's status shows `section`.`key` at least `lo` and at most `hi` (60 s at
 * most, by the clock: a throttled runner stretches every nap); 1 when it did. Tests wait on what the
 * relay reports, not on a fixed nap: a slow (sanitized, loaded) runner can take longer than any nap
 * to dial a lane in, and with no lane for the grace (200 ms here) the relay rightly fetches over its
 * fallback instead, so the lanes carry nothing. */
static int wait_status(const started_t *st, const char *section, const char *key, uint64_t lo, uint64_t hi) {
    char out[8192];
    long long until = mono_ms() + 60000;
    for (;;) {
        uint64_t v;
        status_of(st, out, sizeof out);
        v = jnum(out, section, key);
        if (v != UINT64_MAX && v >= lo && v <= hi) return 1;
        if (mono_ms() >= until) return 0;
        nap(2);
    }
}

/* The lanes dialed in are all live, so the fallback cannot start while the test reads. */
static void lanes_live(const started_t *st, int n) {
    CHECK(wait_status(st, "lanes", "live", (uint64_t)n, UINT64_MAX - 1), "%d lane(s) came up", n);
}

static lane_t lane_for(const started_t *st, uint64_t size) {
    lane_t l;
    memset(&l, 0, sizeof l);
    l.port = st->lane_port;
    memcpy(l.token, st->token, 16);
    l.size = size;
    return l;
}

/* ---- tests ---- */

static void test_pure(void) {
    char host[16], path[128];
    uint16_t port = 0;
    uint8_t b[8];
    srelay_ranges_t *r = calloc(1, sizeof *r);
    CHECK(srelay_parse_url("http://192.168.1.20:41237/pkg-host/x/y.pkg", host, &port, path, sizeof path) &&
              !strcmp(host, "192.168.1.20") && port == 41237 && !strcmp(path, "/pkg-host/x/y.pkg"),
          "parse");
    CHECK(srelay_parse_url("http://10.0.0.1/a", host, &port, path, sizeof path) && port == 80, "default port");
    CHECK(!srelay_parse_url("https://10.0.0.1/a", host, &port, path, sizeof path), "https refused");
    CHECK(!srelay_parse_url("http://engine.local:80/a", host, &port, path, sizeof path), "names refused");
    CHECK(!srelay_parse_url("http://10.0.0.1:0/a", host, &port, path, sizeof path), "port 0");
    CHECK(!srelay_parse_url("http://10.0.0.1:80/a b", host, &port, path, sizeof path), "space");
    CHECK(!srelay_parse_url("http://10.0.0.1:80", host, &port, path, sizeof path), "no path");
    srelay_put_le64(b, 0x0102030405060708ULL);
    CHECK(b[0] == 8 && srelay_le64(b) == 0x0102030405060708ULL, "le64");
    srelay_put_le32(b, 0xa1b2c3d4u);
    CHECK(b[0] == 0xd4 && srelay_le32(b) == 0xa1b2c3d4u, "le32");
    srelay_ranges_add(r, 100, 199);
    srelay_ranges_add(r, 300, 399);
    CHECK(r->n == 2 && srelay_ranges_bytes(r) == 200, "two apart");
    srelay_ranges_add(r, 200, 299); /* fills the gap exactly: adjacency merges */
    CHECK(r->n == 1 && r->start[0] == 100 && r->end[0] == 399, "joined");
    srelay_ranges_add(r, 0, 49);
    srelay_ranges_add(r, 150, 160); /* inside */
    CHECK(r->n == 2 && srelay_ranges_bytes(r) == 350, "inside and before: %zu %" PRIu64, r->n, srelay_ranges_bytes(r));
    CHECK(srelay_ranges_has(r, 0, 49) && srelay_ranges_has(r, 120, 399) && srelay_ranges_has(r, 399, 399),
          "has: inside a range");
    CHECK(!srelay_ranges_has(r, 40, 120) && !srelay_ranges_has(r, 50, 50) && !srelay_ranges_has(r, 300, 400) &&
              !srelay_ranges_has(r, 1000, 1000),
          "has: a gap, past the end");
    srelay_ranges_add(r, 40, 500);
    CHECK(r->n == 1 && r->start[0] == 0 && r->end[0] == 500, "spans all");
    memset(r, 0, sizeof *r);
    for (uint64_t i = 0; i < SRELAY_RANGES_MAX + 10; i++) srelay_ranges_add(r, i * 10, i * 10 + 4);
    CHECK(r->n == SRELAY_RANGES_MAX && r->lost == 10, "full: never coalesces a gap (%zu, lost %" PRIu64 ")", r->n, r->lost);
    CHECK(srelay_ranges_bytes(r) == (uint64_t)SRELAY_RANGES_MAX * 5, "full: reports only what was read");
    free(r);
}

static void test_ranges(void) {
    const uint64_t size = 10 * 1024 * 1024 + 12345;
    started_t st;
    lane_t l1, l2;
    pthread_t t1, t2;
    uint64_t bad, got;
    char out[8192], path[300];
    int code;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    l1 = lane_for(&st, size);
    l2 = lane_for(&st, size);
    lane_go(&l1, &t1);
    lane_go(&l2, &t2);
    lanes_live(&st, 2);
    code = get_range(st.http_port, st.url_path, 0, UINT64_MAX, &bad, &got);
    CHECK(code == 200 && got == size && bad == 0, "whole file: %d %" PRIu64 " bad %" PRIu64, code, got, bad);
    code = get_range(st.http_port, st.url_path, SRELAY_CHUNK - 10, 3 * SRELAY_CHUNK + 10, &bad, &got);
    CHECK(code == 206 && got == 2 * SRELAY_CHUNK + 21 && bad == 0, "across chunks: %d %" PRIu64, code, got);
    code = get_range(st.http_port, st.url_path, size - 100, size - 1, &bad, &got);
    CHECK(code == 206 && got == 100 && bad == 0, "the tail: %d", code);
    code = get_range(st.http_port, st.url_path, size, size + 10, &bad, &got);
    CHECK(code == 416, "past the end: %d", code);
    snprintf(path, sizeof path, "/r/0000000000000000/UP0000-TEST00000_00-0000000000000000.pkg");
    code = get_range(st.http_port, path, 0, 9, &bad, &got);
    CHECK(code == 404, "another relay's id: %d", code);
    /* a debug package's .crc beside it: passed through to the engine's URL */
    {
        int fd = dial(st.http_port), n;
        char req[512], resp[512] = "";
        size_t have = 0;
        char *slash = strrchr(st.url_path, '/');
        n = snprintf(req, sizeof req, "GET %.*s/UP0000-TEST00000_00-0000000000000000.crc HTTP/1.1\r\nHost: x\r\n\r\n",
                     (int)(slash - st.url_path), st.url_path);
        send_all(fd, req, (size_t)n);
        for (;;) {
            ssize_t k = recv(fd, resp + have, sizeof resp - 1 - have, 0);
            if (k <= 0) break;
            have += (size_t)k;
        }
        resp[have] = 0;
        close(fd);
        CHECK(strstr(resp, "200 OK") && strstr(resp, "CRCDATA-0123") && g_origin_crc == 1, "crc passed through: %s", resp);
    }
    status_when_covered(&st, size, out, sizeof out);
    CHECK(jnum(out, "installer", "covered") == size, "coverage is the whole package: %s", out);
    CHECK(jnum(out, "fallback", "bytes") == 0, "no fallback while the lanes are up");
    CHECK(jnum(out, "lanes", "ever") == 2, "two lanes");
    stop_relay(&st, out, sizeof out);
    CHECK(strstr(out, "\"active\":false") != NULL, "stopped: %s", out);
    pthread_join(t1, NULL);
    pthread_join(t2, NULL);
    code = get_range(st.http_port, st.url_path, 0, 9, &bad, &got);
    CHECK(code == -1, "nothing answers after the stop: %d", code);
}

typedef struct {
    uint16_t port;
    const char *path;
    uint64_t size;
    unsigned seed;
    int reads;
    volatile int bad, done;
} reader_t;

static void *reader_main(void *arg) {
    reader_t *rd = arg;
    for (int i = 0; i < rd->reads; i++) {
        uint64_t s, e, bad, got;
        int code;
        rd->seed = rd->seed * 1103515245u + 12345u;
        s = (uint64_t)(rd->seed >> 4) % rd->size;
        rd->seed = rd->seed * 1103515245u + 12345u;
        e = s + 1 + (rd->seed >> 8) % (3 * SRELAY_CHUNK);
        if (e >= rd->size) e = rd->size - 1;
        code = get_range(rd->port, rd->path, s, e, &bad, &got);
        if (code != 206 || bad || got != e - s + 1) rd->bad++;
    }
    rd->done = 1;
    return NULL;
}

static void test_concurrency(void) {
    const uint64_t size = 40 * 1024 * 1024 + 7;
    started_t st;
    lane_t l[4];
    pthread_t lt[4], rt[8];
    reader_t rd[8];
    char out[8192];
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    for (int i = 0; i < 4; i++) {
        l[i] = lane_for(&st, size);
        l[i].delay_ms = 2;
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 4);
    for (int i = 0; i < 8; i++) {
        memset(&rd[i], 0, sizeof rd[i]);
        rd[i].port = st.http_port;
        rd[i].path = st.url_path;
        rd[i].size = size;
        rd[i].seed = 77u + (unsigned)i * 31u;
        rd[i].reads = 12;
        pthread_create(&rt[i], NULL, reader_main, &rd[i]);
    }
    for (int i = 0; i < 8; i++) {
        pthread_join(rt[i], NULL);
        CHECK(rd[i].bad == 0, "reader %d: %d bad reads", i, rd[i].bad);
    }
    status_of(&st, out, sizeof out);
    {
        int busy = 0;
        for (int i = 0; i < 4; i++) busy += l[i].answered > 0;
        CHECK(busy >= 3, "several lanes carried chunks at once: %d", busy);
    }
    CHECK(jnum(out, "installer", "requests") == 96, "every request counted: %s", out);
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 4; i++) pthread_join(lt[i], NULL);
}

static void test_cache_bound(void) {
    const uint64_t size = 64ull * 1024 * 1024;
    started_t st;
    lane_t l[3];
    pthread_t lt[3];
    uint64_t bad, got, fetched = 0;
    char out[8192];
    int code;
    g_origin_size = size;
    CHECK(start_relay(size, ",\"cache_mb\":16,\"readahead\":64", &st) == 0, "start");
    for (int i = 0; i < 3; i++) {
        l[i] = lane_for(&st, size);
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 3);
    /* the installer's way: in pieces, front to back. Like the installer, it works on each piece
     * before the next: it waits until the read-ahead the piece started (at least the next 7 chunks)
     * has all come in, so a slow runner's chunks still on their way do not count as misses. */
    for (uint64_t off = 0; off < size; off += 4 * SRELAY_CHUNK) {
        code = get_range(st.http_port, st.url_path, off, off + 4 * SRELAY_CHUNK - 1, &bad, &got);
        CHECK(code == 206 && bad == 0 && got == 4 * SRELAY_CHUNK, "piece at %" PRIu64 ": %d", off, code);
        CHECK(wait_status(&st, "cache", "pending", 0, 0), "read-ahead past %" PRIu64 " came in", off);
    }
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "cache", "slots") == 16 && jnum(out, "cache", "mb") == 16, "16 MB of cache: %s", out);
    CHECK(jnum(out, "cache", "readahead") == 8, "read-ahead leaves room for what is served: %" PRIu64,
          jnum(out, "cache", "readahead"));
    CHECK(jnum(out, "cache", "depth") <= 8, "prefetch depth bounded");
    CHECK(jnum(out, "fallback", "bytes") == 0, "the lanes carried it all: %s", out);
    CHECK(jnum(out, "cache", "evicted_unread") == 0, "read-ahead was never thrown away unread");
    CHECK(jnum(out, "cache", "hits") > jnum(out, "cache", "misses"), "read-ahead turned misses into hits: %s", out);
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 3; i++) pthread_join(lt[i], NULL);
    /* counted once the lanes are done: a lane adds its bytes after the relay already has them */
    for (int i = 0; i < 3; i++) fetched += l[i].bytes;
    CHECK(fetched >= size && fetched <= size + 8 * SRELAY_CHUNK, "each chunk fetched about once: %" PRIu64, fetched);
    /* the clamp */
    CHECK(start_relay(size, ",\"cache_mb\":4096", &st) == 0, "start big");
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "cache", "mb") == SRELAY_CACHE_MB_MAX, "the cache never passes its ceiling: %s", out);
    stop_relay(&st, out, sizeof out);
}

/* #986: the PS5's installer reads near the package's end early. Read-ahead used to follow the
 * furthest chunk asked for, so after that read there was nothing past it to fetch: every later
 * chunk was a miss fetched on demand (the tester's install: 700 hits, 16048 misses, depth 0, about
 * 80 MB/s). Now it follows each request: a tail read, then front to back, mostly hits. */
static void test_tail_first_readahead(void) {
    const uint64_t size = 48ull * 1024 * 1024 + 321;
    started_t st;
    lane_t l[2];
    pthread_t lt[2];
    uint64_t bad, got, hits, misses;
    char out[8192];
    int code;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    for (int i = 0; i < 2; i++) {
        l[i] = lane_for(&st, size);
        l[i].delay_ms = 1;
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 2);
    code = get_range(st.http_port, st.url_path, size - 65536, size - 1, &bad, &got);
    CHECK(code == 206 && bad == 0 && got == 65536, "tail: %d", code);
    for (uint64_t off = 0; off < size; off += 256 * 1024) {
        uint64_t e = off + 256 * 1024 - 1;
        if (e >= size) e = size - 1;
        code = get_range(st.http_port, st.url_path, off, e, &bad, &got);
        CHECK(code == 206 && bad == 0 && got == e - off + 1, "piece at %" PRIu64 ": %d", off, code);
        if (code != 206) break;
        nap(3); /* the installer works on what it read; a reader with no pause at all outruns any read-ahead */
    }
    status_of(&st, out, sizeof out);
    hits = jnum(out, "cache", "hits");
    misses = jnum(out, "cache", "misses");
    CHECK(jnum(out, "cache", "prefetched") > 0, "read-ahead ran after a read at the end: %s", out);
    /* 49 chunks: without read-ahead every chunk's first piece is a miss (49+), with it a few. A chunk
     * still on its way counts as a miss too, so a slow (sanitized) build gets more than a fast one. */
    CHECK(misses <= 16, "read-ahead turned the front-to-back reads into hits: %" PRIu64 " hits, %" PRIu64 " misses", hits,
          misses);
    CHECK(jnum(out, "installer", "jumps") >= 1 && jnum(out, "installer", "sequential") >= 100,
          "the installer's pattern is counted: %s", out);
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 2; i++) pthread_join(lt[i], NULL);
}

/* #986, 13.0.22: the installer also reads a little at a few places near the package's end before it
 * reads front to back. Each such read started read-ahead past it, and those chunks then waited unread
 * until the front-to-back reads got there, near the end of the install. They filled the read-ahead's
 * whole budget ("prefetch depth 16" all through the tester's install), so nothing more was read
 * ahead: every chunk was fetched on demand again (54 MB/s). Read-ahead nobody is reading toward any
 * more no longer holds the budget, and its slots can be taken for the reads that go on. */
static void test_stale_readahead(void) {
    const uint64_t size = 96ull * 1024 * 1024 + 77, piece = 4ull * SRELAY_CHUNK;
    started_t st;
    lane_t l[3];
    pthread_t lt[3];
    uint64_t bad, got, misses;
    char out[8192];
    int code;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    for (int i = 0; i < 3; i++) {
        l[i] = lane_for(&st, size);
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 3);
    /* the end, then two small reads near it (one chunk, then 64 KiB), as the installer does */
    {
        const uint64_t at[3][2] = {{size - 65536, size - 1}, {size - 30ull * SRELAY_CHUNK, size - 29ull * SRELAY_CHUNK - 1},
                                   {size - 20ull * SRELAY_CHUNK, size - 20ull * SRELAY_CHUNK + 65535}};
        for (int i = 0; i < 3; i++) {
            code = get_range(st.http_port, st.url_path, at[i][0], at[i][1], &bad, &got);
            CHECK(code == 206 && bad == 0 && got == at[i][1] - at[i][0] + 1, "read near the end %d: %d", i, code);
            CHECK(wait_status(&st, "cache", "pending", 0, 0), "its read-ahead came in");
        }
    }
    status_of(&st, out, sizeof out);
    misses = jnum(out, "cache", "misses");
    /* front to back up to the reads near the end, in the installer's big pieces; each piece's
     * read-ahead is let come in, so only chunks never asked ahead of time are misses */
    for (uint64_t off = 0; off + piece <= size - 32ull * SRELAY_CHUNK; off += piece) {
        code = get_range(st.http_port, st.url_path, off, off + piece - 1, &bad, &got);
        CHECK(code == 206 && bad == 0 && got == piece, "piece at %" PRIu64 ": %d", off, code);
        if (code != 206) break;
        CHECK(wait_status(&st, "cache", "pending", 0, 0), "read-ahead past %" PRIu64 " came in", off);
    }
    status_of(&st, out, sizeof out);
    misses = jnum(out, "cache", "misses") - misses;
    /* 64 chunks read: on 13.0.22 every one was a miss (64); with read-ahead following the reads,
     * only the first piece's and those while the reads near the end still count as live */
    CHECK(misses <= 24, "read-ahead kept going after reads near the end: %" PRIu64 " misses of 64 chunks: %s", misses, out);
    CHECK(jnum(out, "cache", "depth") <= jnum(out, "cache", "readahead"), "prefetch depth bounded: %s", out);
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 3; i++) pthread_join(lt[i], NULL);
}

/* #986: a lane keeps a second request waiting while the engine answers the first, so the link does
 * not idle for a round trip between chunks; the answers still come back in order. */
static void test_lane_pipelining(void) {
    const uint64_t size = 24ull * 1024 * 1024 + 5;
    started_t st;
    lane_t l;
    pthread_t t;
    uint64_t bad, got;
    char out[8192];
    int code;
    g_origin_size = size;
    CHECK(start_relay(size, ",\"policy\":\"lane\"", &st) == 0, "start");
    l = lane_for(&st, size);
    l.delay_ms = 3;
    lane_go(&l, &t);
    lanes_live(&st, 1);
    code = get_range(st.http_port, st.url_path, 0, size - 1, &bad, &got);
    CHECK(code == 206 && bad == 0 && got == size, "whole package through one lane: %d, %" PRIu64 " bad", code, bad);
    status_of(&st, out, sizeof out);
    CHECK(l.ahead > 0, "the lane had a request waiting before it answered the last: %d", l.ahead);
    CHECK(jnum(out, "lanes", "pipelined") > 0, "pipelined requests counted: %s", out);
    stop_relay(&st, out, sizeof out);
    pthread_join(t, NULL);
}

static void test_lane_drop_fallback(void) {
    const uint64_t size = 24 * 1024 * 1024 + 99;
    started_t st;
    lane_t l;
    pthread_t t;
    uint64_t bad, got;
    char out[8192];
    int code, hdr0 = g_origin_relay_hdr;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    l = lane_for(&st, size);
    l.drop_after = 5;
    lane_go(&l, &t);
    lanes_live(&st, 1);
    code = get_range(st.http_port, st.url_path, 0, UINT64_MAX, &bad, &got);
    CHECK(code == 200 && got == size && bad == 0, "the whole package although the lane dropped: %d %" PRIu64 " bad %" PRIu64,
          code, got, bad);
    pthread_join(t, NULL);
    status_when_covered(&st, size, out, sizeof out);
    CHECK(jnum(out, "lanes", "drops") == 1, "the drop is counted: %s", out);
    CHECK(jnum(out, "fallback", "starts") == 1 && jnum(out, "fallback", "bytes") > 0, "fell back: %s", out);
    CHECK(g_origin_relay_hdr > hdr0, "fallback fetches say they are the relay's");
    CHECK(jnum(out, "installer", "covered") == size, "coverage whole");
    /* the lane comes back: the fallback gives way */
    l = lane_for(&st, size);
    lane_go(&l, &t);
    lanes_live(&st, 1);
    code = get_range(st.http_port, st.url_path, 0, 2 * SRELAY_CHUNK - 1, &bad, &got);
    CHECK(code == 206 && bad == 0, "after the lane is back: %d", code);
    /* the relay's manager turns the fallback off on its next tick */
    for (long long until = mono_ms() + 60000; mono_ms() < until;) {
        status_of(&st, out, sizeof out);
        if (strstr(out, "\"fallback\":{\"active\":false")) break;
        nap(5);
    }
    CHECK(strstr(out, "\"fallback\":{\"active\":false") != NULL, "fallback off once a lane is back: %s", out);
    stop_relay(&st, out, sizeof out);
    pthread_join(t, NULL);
}

static void test_no_lane_at_all(void) {
    const uint64_t size = 3 * 1024 * 1024;
    started_t st;
    uint64_t bad, got;
    char out[8192];
    int code;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    code = get_range(st.http_port, st.url_path, 0, UINT64_MAX, &bad, &got);
    CHECK(code == 200 && got == size && bad == 0, "no lane ever came: served over the console's network: %d", code);
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "lanes", "ever") == 0 && jnum(out, "fallback", "bytes") == size, "all by fallback: %s", out);
    stop_relay(&st, out, sizeof out);
}

typedef struct {
    uint16_t port;
    const char *path;
    uint64_t from, to;
    int code;
    uint64_t bad, got;
} getter_t;

static void *getter_main(void *arg) {
    getter_t *g = arg;
    g->code = get_range(g->port, g->path, g->from, g->to, &g->bad, &g->got);
    return NULL;
}

/* Two installer connections, each reading its own part of the package front to back in 16 MiB
 * requests, the way the PS5's installer reads a big package (#986). Each part's read-ahead and
 * range-ahead must not push out the other's unread chunks: a chunk fetched twice is adapter time
 * lost (the tester's 64.6 GB package cost 73.6 GB of lane traffic). */
typedef struct {
    uint16_t port;
    const char *path;
    uint64_t first, last; /* chunks */
    uint64_t step;        /* chunks per request */
    int bad;
} part_reader_t;

static void *part_reader_main(void *arg) {
    part_reader_t *r = arg;
    for (uint64_t c = r->first; c <= r->last; c += r->step) {
        uint64_t e = c + r->step - 1 > r->last ? r->last : c + r->step - 1, bad = 0, got = 0;
        int code = get_range(r->port, r->path, c * SRELAY_CHUNK, (e + 1) * SRELAY_CHUNK - 1, &bad, &got);
        if (code != 206 || bad || got != (e - c + 1) * SRELAY_CHUNK) r->bad++;
    }
    return NULL;
}

static void test_two_readers_waste(void) {
    const uint64_t chunks = 320, size = chunks * SRELAY_CHUNK;
    started_t st;
    lane_t l[6];
    pthread_t lt[6], rt[2];
    part_reader_t rd[2];
    char out[8192];
    uint64_t fetched = 0;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    for (int i = 0; i < 6; i++) {
        l[i] = lane_for(&st, size);
        l[i].delay_ms = 27; /* the tester's adapter: 223 MB/s over 6 lanes, about 27 ms a chunk each */
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 6);
    for (int i = 0; i < 2; i++) {
        rd[i].port = st.http_port;
        rd[i].path = st.url_path;
        rd[i].first = i * (chunks / 2);
        rd[i].last = (i + 1) * (chunks / 2) - 1;
        rd[i].bad = 0;
        rd[i].step = 19; /* the tester's installer asked about 18.8 MiB per request */
        pthread_create(&rt[i], NULL, part_reader_main, &rd[i]);
    }
    for (int i = 0; i < 2; i++) pthread_join(rt[i], NULL);
    CHECK(rd[0].bad == 0 && rd[1].bad == 0, "both readers got every byte right");
    status_of(&st, out, sizeof out);
    uint64_t evicted = jnum(out, "cache", "evicted_unread"), misses = jnum(out, "cache", "misses");
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 6; i++) {
        pthread_join(lt[i], NULL);
        fetched += l[i].bytes;
    }
    fprintf(stderr, "  two readers: %" PRIu64 " MiB fetched for %" PRIu64 " MiB, %" PRIu64 " evicted unread, %" PRIu64 " misses\n",
            fetched / SRELAY_CHUNK, chunks, evicted, misses);
    /* at most the read-ahead past each part's end on top of the package itself */
    CHECK(fetched <= size + 2ull * 16 * SRELAY_CHUNK, "nothing fetched twice: %" PRIu64 " MiB for %" PRIu64,
          fetched / SRELAY_CHUNK, chunks);
}

/* ---- #986: each chunk crosses the adapter once ----
 *
 * The tester's 64.6 GB install moved 73.6 GB over the adapter: about 7.5 GB was fetched ahead,
 * thrown out of the cache before the installer read it, and fetched again. The installer asks for
 * ~18.8 MB at a time (not on chunk boundaries) over up to 2 connections. Below, installers read a
 * package once, every byte checked; the lanes must carry each chunk about once (under 1% again, as
 * the relay counts it and as the fake engine saw it), and as fast as before. */

typedef struct {
    int conns;           /* the installer's connections */
    int parts;           /* 1: connection i reads part i of the package; 0: they take turns along it */
    const char *order;   /* parts: the order the installer reads the connections' answers in ("AAB") */
    int threads;         /* 1: each connection on its own thread, reading as fast as it can */
    uint64_t chunks;     /* the package's size, in chunks (and a bit) */
    int delay_ms;        /* a lane's time for one chunk */
    unsigned mbps;       /* the installer's speed (0: as fast as answers come) */
    const char *extra;   /* more of relay_start's body */
} waste_t;

#define WASTE_STEP 18800000ull /* the tester's installer: 64569 MB in 3434 requests */

/* One request sent on a new connection; its fd, or -1. */
static int req_send(uint16_t port, const char *path, uint64_t s, uint64_t e) {
    char req[512];
    int fd = dial(port), n;
    if (fd < 0) return -1;
    n = snprintf(req, sizeof req, "GET %s HTTP/1.1\r\nHost: x\r\nRange: bytes=%" PRIu64 "-%" PRIu64 "\r\n\r\n", path, s, e);
    if (send_all(fd, req, (size_t)n)) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Its answer, read whole and checked at `mbps` MB/s (0: as it comes); 0 when it was right. */
static int req_recv(int fd, uint64_t s, uint64_t e, unsigned mbps) {
    char head[4096], *eoh = NULL;
    size_t have = 0;
    uint64_t cl, i = 0, bad = 0;
    long long t0 = mono_ms();
    int code = 0;
    const char *v;
    while (!eoh) {
        ssize_t k = recv(fd, head + have, sizeof head - 1 - have, 0);
        if (k <= 0) return close(fd), -1;
        have += (size_t)k;
        head[have] = 0;
        eoh = strstr(head, "\r\n\r\n");
    }
    sscanf(head, "HTTP/1.1 %d", &code);
    v = strstr(head, "Content-Length: ");
    cl = v ? strtoull(v + 16, NULL, 10) : 0;
    for (size_t j = (size_t)(eoh - head) + 4; j < have; j++, i++) bad += (uint8_t)head[j] != pat(s + i);
    while (i < cl) {
        uint8_t buf[65536];
        size_t want = cl - i < sizeof buf ? (size_t)(cl - i) : sizeof buf;
        ssize_t k = recv(fd, buf, want, 0);
        if (k <= 0) break;
        for (ssize_t j = 0; j < k; j++, i++) bad += buf[j] != pat(s + i);
        if (mbps)
            while (mono_ms() < t0 + (long long)(i / 1000 / mbps)) nap(1);
    }
    close(fd);
    return code == 206 && !bad && i == e - s + 1 ? 0 : -1;
}

/* threads: connections take the next request along the package as soon as their last is read */
typedef struct {
    pthread_mutex_t mu;
    uint64_t next, size;
    uint16_t port;
    const char *path;
    unsigned mbps;
    int bad;
} turns_t;

static void *turns_main(void *arg) {
    turns_t *t = arg;
    for (;;) {
        uint64_t s, e;
        int fd, bad;
        pthread_mutex_lock(&t->mu);
        s = t->next;
        e = s + WASTE_STEP - 1 >= t->size ? t->size - 1 : s + WASTE_STEP - 1;
        t->next = s < t->size ? e + 1 : s;
        pthread_mutex_unlock(&t->mu);
        if (s >= t->size) break;
        fd = req_send(t->port, t->path, s, e);
        bad = fd < 0 || req_recv(fd, s, e, t->mbps) != 0;
        pthread_mutex_lock(&t->mu);
        t->bad += bad;
        pthread_mutex_unlock(&t->mu);
    }
    return NULL;
}

/* one installer thread: a request in flight on each connection, the answers read in turn (or in
 * `order`), a connection's next request sent once its answer was read; an answer waiting its turn
 * stops the relay's sender for it, as the PS5's does */
static int one_reader(const waste_t *w, const started_t *st, uint64_t size) {
    uint64_t start[8], end[8], next[8], stop[8];
    int fd[8], open_n = 0, bad = 0;
    const char *order = w->order;
    for (int i = 0; i < w->conns; i++) {
        next[i] = w->parts ? size / (uint64_t)w->conns * (uint64_t)i : WASTE_STEP * (uint64_t)i;
        stop[i] = !w->parts || i == w->conns - 1 ? size : size / (uint64_t)w->conns * (uint64_t)(i + 1);
        fd[i] = -2;
    }
    for (uint64_t k = 0;; k++) {
        int i;
        if (k < (uint64_t)w->conns) {
            i = (int)k;
        } else {
            if (!open_n) break;
            i = order ? order[k % strlen(order)] - 'A' : (int)(k % (uint64_t)w->conns);
            if (fd[i] == -2) {
                order = NULL; /* that part is done: the rest in turn */
                continue;
            }
            bad += fd[i] < 0 || req_recv(fd[i], start[i], end[i], w->mbps) != 0;
            open_n--;
        }
        start[i] = next[i];
        end[i] = next[i] + WASTE_STEP - 1 >= stop[i] ? stop[i] - 1 : next[i] + WASTE_STEP - 1;
        next[i] = w->parts ? end[i] + 1 : next[i] + WASTE_STEP * (uint64_t)w->conns;
        fd[i] = -2;
        if (start[i] < stop[i]) {
            fd[i] = req_send(st->http_port, st->url_path, start[i], end[i]);
            open_n++;
        }
    }
    return bad;
}

static void waste_run(const waste_t *w) {
    const uint64_t size = w->chunks * SRELAY_CHUNK + 12345;
    started_t st;
    lane_t l[6];
    pthread_t lt[6], rt[8];
    turns_t t;
    char out[8192];
    int bad = 0;
    long long t0;
    uint64_t fetched = 0, refetched, evicted, allow;
    g_origin_size = size;
    CHECK(start_relay(size, w->extra, &st) == 0, "start");
    for (int i = 0; i < 6; i++) {
        l[i] = lane_for(&st, size);
        l[i].delay_ms = w->delay_ms;
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 6);
    t0 = mono_ms();
    if (w->threads) {
        memset(&t, 0, sizeof t);
        pthread_mutex_init(&t.mu, NULL);
        t.size = size;
        t.port = st.http_port;
        t.path = st.url_path;
        t.mbps = w->mbps;
        for (int i = 0; i < w->conns; i++) pthread_create(&rt[i], NULL, turns_main, &t);
        for (int i = 0; i < w->conns; i++) pthread_join(rt[i], NULL);
        bad = t.bad;
        pthread_mutex_destroy(&t.mu);
    } else {
        bad = one_reader(w, &st, size);
    }
    t0 = mono_ms() - t0;
    CHECK(bad == 0, "every request read whole and right: %d bad", bad);
    CHECK(wait_status(&st, "cache", "pending", 0, 0), "every fetch settled");
    status_of(&st, out, sizeof out);
    evicted = jnum(out, "cache", "evicted_unread");
    refetched = jnum(out, "cache", "refetched_bytes");
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 6; i++) {
        pthread_join(lt[i], NULL);
        fetched += l[i].bytes;
    }
    fprintf(stderr,
            "  %d connection(s)%s%s%s at %u MB/s%s: %" PRIu64 " MiB fetched for %" PRIu64 " MiB (%" PRIu64
            " MiB again, %" PRIu64 " thrown away unread) in %lld ms\n",
            w->conns, w->parts ? ", parts" : ", in turns", w->order ? " " : "", w->order ? w->order : "", w->mbps,
            w->extra ? w->extra : "", fetched / SRELAY_CHUNK, size / SRELAY_CHUNK, refetched / SRELAY_CHUNK, evicted,
            t0);
    /* parts: read-ahead past a part's end is fetched for the next part (read by it later, or already) */
    allow = size + size / 100 + SRELAY_CHUNK + (w->parts ? (uint64_t)w->conns * 16 * SRELAY_CHUNK : 0);
    CHECK(fetched <= allow, "each chunk fetched about once: %" PRIu64 " MiB for %" PRIu64 " MiB", fetched / SRELAY_CHUNK,
          size / SRELAY_CHUNK);
    CHECK(refetched <= size / 100, "under 1%% fetched again: %" PRIu64 " MiB", refetched / SRELAY_CHUNK);
}

static void test_each_chunk_once(void) {
    static const waste_t runs[] = {
        /* the tester's shape: 2 connections in turns, an installer slower than the adapter */
        {2, 0, NULL, 0, 400, 8, 250, NULL},
        {4, 0, NULL, 0, 400, 8, 250, NULL},
        /* connections on their own, each taking the next request when its last is read */
        {4, 0, NULL, 1, 400, 8, 0, NULL},
        /* two parts, one read twice as often, and a small cache with slow lanes */
        {2, 1, "AAB", 0, 300, 8, 250, ",\"cache_mb\":16"},
        {2, 0, NULL, 0, 300, 27, 0, ",\"cache_mb\":16"},
    };
    for (size_t i = 0; i < sizeof runs / sizeof runs[0]; i++) waste_run(&runs[i]);
}

static void test_truncated(void) {
    const uint64_t size = 8 * 1024 * 1024;
    started_t st;
    lane_t a, b;
    pthread_t ta, tb;
    uint64_t bad, got;
    char out[8192];
    int code;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    a = lane_for(&st, size);
    a.truncate_at = 2;
    b = lane_for(&st, size);
    /* Lane a is the only lane until it has cut an answer short; only then does b come to carry the rest.
     * With both up from the start, the relay may give every request to b, and nothing is cut short. */
    lane_go(&a, &ta);
    lanes_live(&st, 1);
    {
        getter_t g = {st.http_port, st.url_path, 0, UINT64_MAX, 0, 0, 0};
        pthread_t tg;
        int waited = 0;
        pthread_create(&tg, NULL, getter_main, &g);
        while (!a.done && waited < 10000) {
            nap(5);
            waited += 5;
        }
        CHECK(a.done && a.answered >= 2, "lane a cut an answer short: answered %d", a.answered);
        lane_go(&b, &tb);
        pthread_join(tg, NULL);
        code = g.code;
        bad = g.bad;
        got = g.got;
    }
    CHECK(code == 200 && got == size && bad == 0, "a truncated answer is fetched again: %d bad %" PRIu64, code, bad);
    pthread_join(ta, NULL);
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "errors", "truncated") == 1 && jnum(out, "cache", "retried") >= 1, "counted: %s", out);
    stop_relay(&st, out, sizeof out);
    pthread_join(tb, NULL);
}

typedef struct {
    uint16_t port;
    const char *path;
    uint64_t size;
    int code;
    uint64_t bad, got;
} whole_t;

static void *whole_main(void *arg) {
    whole_t *w = arg;
    w->code = get_range(w->port, w->path, 0, UINT64_MAX, &w->bad, &w->got);
    return NULL;
}

static void test_lane_only(void) {
    const uint64_t size = 6 * 1024 * 1024;
    started_t st;
    lane_t l, l2;
    pthread_t t, t2, rt;
    whole_t w;
    char out[8192];
    int reqs0;
    g_origin_size = size;
    CHECK(start_relay(size, ",\"policy\":\"lane\"", &st) == 0, "start");
    reqs0 = g_origin_reqs;
    l = lane_for(&st, size);
    l.drop_after = 2;
    lane_go(&l, &t);
    lanes_live(&st, 1);
    memset(&w, 0, sizeof w);
    w.port = st.http_port;
    w.path = st.url_path;
    w.size = size;
    pthread_create(&rt, NULL, whole_main, &w);
    pthread_join(t, NULL); /* the lane dropped after two chunks */
    nap(600);              /* longer than the fallback's grace: with "lane" it must not start */
    l2 = lane_for(&st, size);
    lane_go(&l2, &t2); /* the engine dials again */
    pthread_join(rt, NULL);
    CHECK(w.code == 200 && w.got == size && w.bad == 0, "lane only: waits for the lane: %d", w.code);
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "fallback", "bytes") == 0 && g_origin_reqs == reqs0, "never used the console's network: %s", out);
    CHECK(jnum(out, "lanes", "drops") == 1 && jnum(out, "lanes", "ever") == 2, "one drop, two lanes: %s", out);
    stop_relay(&st, out, sizeof out);
    pthread_join(t2, NULL);
}

/* ---- range-ahead (#986) ---- */

/* Waits (60 s at most, by the clock) until *v is at least lo; 1 when it was. */
static int wait_int(volatile int *v, int lo) {
    long long until = mono_ms() + 60000;
    while (*v < lo) {
        if (mono_ms() >= until) return 0;
        nap(1);
    }
    return 1;
}

/* An installer request the test sends and then hangs up on without reading the answer. */
static int send_get(uint16_t port, const char *path, uint64_t s, uint64_t e) {
    char req[512];
    int fd = dial(port), n;
    if (fd < 0) return -1;
    n = snprintf(req, sizeof req, "GET %s HTTP/1.1\r\nHost: x\r\nRange: bytes=%" PRIu64 "-%" PRIu64 "\r\n\r\n", path, s, e);
    if (send_all(fd, req, (size_t)n)) {
        close(fd);
        return -1;
    }
    return fd;
}

static void test_range_pure(void) {
    int64_t c0, c1;
    const uint64_t M = SRELAY_CHUNK;
    CHECK(srelay_range_chunks(0, M - 1, 10 * M, &c0, &c1) == 1 && c0 == 0 && c1 == 0, "one chunk");
    CHECK(srelay_range_chunks(M - 1, M, 10 * M, &c0, &c1) == 2 && c0 == 0 && c1 == 1, "a byte either side of a border");
    CHECK(srelay_range_chunks(3 * M + 5, 21 * M - 1, 64 * M, &c0, &c1) == 18 && c0 == 3 && c1 == 20,
          "the installer's 18 MB: %" PRId64 "-%" PRId64, c0, c1);
    CHECK(srelay_range_chunks(0, UINT64_MAX - 1, 5 * M + 1, &c0, &c1) == 6 && c1 == 5, "clamped to the package");
    CHECK(srelay_range_chunks(5 * M + 1, 6 * M, 5 * M + 1, &c0, &c1) == 0, "past the end");
    CHECK(srelay_range_chunks(9, 8, 5 * M, &c0, &c1) == 0, "backwards");
    CHECK(srelay_range_chunks(0, 0, 0, &c0, &c1) == 0, "empty package");
    CHECK(srelay_range_budget(32) == 24 && srelay_range_budget(64) == 56, "8 chunks stay for serving");
    CHECK(srelay_range_budget(16) == 8 && srelay_range_budget(9) == 4 && srelay_range_budget(2) == 1 &&
              srelay_range_budget(1) == 0,
          "half of a small cache");
}

/* One request asks for every chunk of its range the moment it arrives, spread over the lanes, and
 * read-ahead past it stays within the same budget. The lanes hold every answer until the test has
 * looked, so nothing here depends on how fast anything runs. */
static void test_range_ahead_spread(void) {
    const uint64_t size = 64ull * SRELAY_CHUNK + 99;
    started_t st;
    lane_t l[4];
    pthread_t lt[4];
    getter_t g;
    pthread_t tg;
    char out[8192];
    uint64_t fetched = 0;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    for (int i = 0; i < 4; i++) {
        l[i] = lane_for(&st, size);
        l[i].hold = 1;
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 4);
    memset(&g, 0, sizeof g);
    g.port = st.http_port;
    g.path = st.url_path;
    g.from = 0;
    g.to = 12ull * SRELAY_CHUNK - 1;
    pthread_create(&tg, NULL, getter_main, &g);
    /* chunk 0 is waited for; 1-11 are the request's own; read-ahead adds 12-16 (16 past chunk 0) */
    CHECK(wait_status(&st, "range_ahead", "asked", 11, 11), "the whole request was asked for at once");
    CHECK(wait_status(&st, "cache", "pending", 17, 17), "the request and the read-ahead past it");
    for (int i = 0; i < 4; i++) CHECK(wait_int(&l[i].received, 1), "lane %d was given part of the request", i);
    status_of(&st, out, sizeof out);
    CHECK(strstr(out, "\"range_ahead\":{\"on\":true") != NULL, "on by default: %s", out);
    CHECK(jnum(out, "range_ahead", "depth") == 11, "11 of the request's chunks wait: %s", out);
    CHECK(jnum(out, "range_ahead", "depth") + jnum(out, "cache", "depth") <= jnum(out, "range_ahead", "budget"),
          "the request and the read-ahead stay within one budget: %s", out);
    for (int i = 0; i < 4; i++) l[i].hold = 0;
    pthread_join(tg, NULL);
    CHECK(g.code == 206 && g.bad == 0 && g.got == 12ull * SRELAY_CHUNK, "the request: %d, %" PRIu64 " bad", g.code, g.bad);
    CHECK(wait_status(&st, "cache", "pending", 0, 0), "everything asked for came in");
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "range_ahead", "given_back") == 0 && jnum(out, "range_ahead", "ended_early") == 0,
          "a request read to its end gives nothing back: %s", out);
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 4; i++) {
        pthread_join(lt[i], NULL);
        fetched += l[i].bytes;
    }
    /* the request's 12 chunks and at most 16 of read-ahead past its last: nothing fetched twice */
    CHECK(fetched >= 12ull * SRELAY_CHUNK && fetched <= 28ull * SRELAY_CHUNK, "each chunk fetched once: %" PRIu64, fetched);
}

/* A request larger than the budget asks for as much as the budget allows and tops up as it is read;
 * the cache never grows past its slots. */
static void test_range_ahead_bound(void) {
    const uint64_t size = 40ull * SRELAY_CHUNK;
    started_t st;
    lane_t l[2];
    pthread_t lt[2];
    getter_t g;
    pthread_t tg;
    char out[8192];
    g_origin_size = size;
    CHECK(start_relay(size, ",\"cache_mb\":16", &st) == 0, "start");
    for (int i = 0; i < 2; i++) {
        l[i] = lane_for(&st, size);
        l[i].hold = 1;
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 2);
    memset(&g, 0, sizeof g);
    g.port = st.http_port;
    g.path = st.url_path;
    g.to = 30ull * SRELAY_CHUNK - 1;
    pthread_create(&tg, NULL, getter_main, &g);
    /* 16 slots: a budget of 8 (chunks 1-8), none left for read-ahead past chunk 0 */
    CHECK(wait_status(&st, "range_ahead", "asked", 8, 8), "as much as the budget allows");
    CHECK(wait_status(&st, "cache", "pending", 9, 9), "chunk 0 and the budget");
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "range_ahead", "depth") == jnum(out, "range_ahead", "budget") && jnum(out, "cache", "depth") == 0,
          "the budget is full and read-ahead waits: %s", out);
    for (int i = 0; i < 2; i++) l[i].hold = 0;
    pthread_join(tg, NULL);
    CHECK(g.code == 206 && g.bad == 0 && g.got == 30ull * SRELAY_CHUNK, "the request: %d, %" PRIu64 " bad", g.code, g.bad);
    CHECK(wait_status(&st, "cache", "pending", 0, 0), "everything asked for came in");
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "range_ahead", "asked") >= 20 && jnum(out, "range_ahead", "asked") <= 29,
          "topped up as it was read: %s", out);
    CHECK(jnum(out, "cache", "slots") == 16 && jnum(out, "cache", "evicted_unread") == 0, "within the cache: %s", out);
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 2; i++) pthread_join(lt[i], NULL);
}

/* The installer closes a request before it is served: what it asked for and no lane has taken yet
 * is given back, and the relay goes on serving. */
static void test_range_ahead_cancel(void) {
    const uint64_t size = 48ull * SRELAY_CHUNK;
    started_t st;
    lane_t l[2];
    pthread_t lt[2];
    uint64_t bad, got;
    char out[8192];
    int fd, code;
    g_origin_size = size;
    CHECK(start_relay(size, NULL, &st) == 0, "start");
    for (int i = 0; i < 2; i++) {
        l[i] = lane_for(&st, size);
        l[i].hold = 1;
        lane_go(&l[i], &lt[i]);
    }
    lanes_live(&st, 2);
    fd = send_get(st.http_port, st.url_path, 0, 20ull * SRELAY_CHUNK - 1);
    CHECK(fd >= 0, "request sent");
    CHECK(wait_status(&st, "range_ahead", "asked", 19, 19), "the request was asked for");
    /* each lane holds two requests: chunk 0 and the three lowest of the request */
    CHECK(wait_int(&l[0].received, 1) && wait_int(&l[1].received, 1), "the lanes took their share");
    CHECK(wait_status(&st, "lanes", "pipelined", 2, 2), "both lanes have a second request out");
    close(fd);
    CHECK(wait_status(&st, "range_ahead", "ended_early", 1, 1), "the closed request was noticed");
    CHECK(wait_status(&st, "cache", "pending", 4, 4), "only what the lanes hold is still on its way");
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "range_ahead", "given_back") >= 10 && jnum(out, "range_ahead", "depth") <= 3,
          "what nobody had taken was given back: %s", out);
    for (int i = 0; i < 2; i++) l[i].hold = 0;
    CHECK(wait_status(&st, "cache", "pending", 0, 0), "the lanes' answers came in");
    code = get_range(st.http_port, st.url_path, 2ull * SRELAY_CHUNK, 9ull * SRELAY_CHUNK - 1, &bad, &got);
    CHECK(code == 206 && bad == 0 && got == 7ull * SRELAY_CHUNK, "the relay goes on: %d", code);
    stop_relay(&st, out, sizeof out);
    for (int i = 0; i < 2; i++) pthread_join(lt[i], NULL);
}

/* "range_ahead":false keeps the read-ahead as before; a chunk that cannot be fetched turns
 * range-ahead off by itself. */
static void test_range_ahead_off(void) {
    const uint64_t size = 30ull * SRELAY_CHUNK + 7;
    started_t st;
    lane_t l;
    pthread_t lt;
    getter_t g;
    pthread_t tg;
    uint64_t bad, got;
    char out[8192];
    int code;
    g_origin_size = size;
    CHECK(start_relay(size, ",\"range_ahead\":false", &st) == 0, "start");
    l = lane_for(&st, size);
    l.hold = 1;
    lane_go(&l, &lt);
    lanes_live(&st, 1);
    memset(&g, 0, sizeof g);
    g.port = st.http_port;
    g.path = st.url_path;
    g.to = 12ull * SRELAY_CHUNK - 1;
    pthread_create(&tg, NULL, getter_main, &g);
    /* as before: chunk 0 and 16 chunks of read-ahead past it, nothing more */
    CHECK(wait_status(&st, "cache", "pending", 17, 17), "chunk 0 and the read-ahead");
    status_of(&st, out, sizeof out);
    CHECK(strstr(out, "\"range_ahead\":{\"on\":false") && jnum(out, "range_ahead", "asked") == 0, "off: %s", out);
    l.hold = 0;
    pthread_join(tg, NULL);
    CHECK(g.code == 206 && g.bad == 0 && g.got == 12ull * SRELAY_CHUNK, "served as before: %d", g.code);
    stop_relay(&st, out, sizeof out);
    pthread_join(lt, NULL);

    CHECK(start_relay(size, ",\"policy\":\"lane\"", &st) == 0, "start");
    l = lane_for(&st, size);
    l.refuse_reads = 1;
    lane_go(&l, &lt);
    lanes_live(&st, 1);
    code = get_range(st.http_port, st.url_path, 0, SRELAY_CHUNK - 1, &bad, &got);
    CHECK(code == 503, "a chunk the engine cannot read: %d", code);
    status_of(&st, out, sizeof out);
    CHECK(strstr(out, "\"range_ahead\":{\"on\":false") && jnum(out, "errors", "failed") >= 1,
          "range-ahead turned itself off: %s", out);
    /* Read-ahead chunks that failed with nobody waiting are fetched again when they are asked for. */
    CHECK(wait_status(&st, "errors", "failed", 17, 17), "the read-ahead failed too");
    l.refuse_reads = 0;
    code = get_range(st.http_port, st.url_path, SRELAY_CHUNK, 2ull * SRELAY_CHUNK - 1, &bad, &got);
    CHECK(code == 206 && bad == 0 && got == SRELAY_CHUNK, "a chunk that failed earlier is fetched again: %d", code);
    stop_relay(&st, out, sizeof out);
    pthread_join(lt, NULL);
}

/* A lane's thread reads what the listener hands it the moment it starts. Until 13.0.23 the listener
 * filled that in only after starting the thread, so a lane that dialed in could get a thread with no
 * relay and no socket, and the listener then wrote into memory the thread had freed (ASan: a
 * heap-use-after-free in lane_listener, 1 in 50 loaded runs). Many lanes dialing in at once, each
 * saying hello and leaving, give the race many chances; ASan stops the test if it happens. */
typedef struct {
    const started_t *st;
    int dials, acked;
} dialer_t;

static void *dialer_main(void *arg) {
    dialer_t *d = arg;
    for (int i = 0; i < d->dials; i++) {
        uint8_t h[32], ack[8];
        int fd = dial(d->st->lane_port);
        if (fd < 0) continue;
        memset(h, 0, sizeof h);
        memcpy(h, "SRL1", 4);
        srelay_put_le32(h + 4, 1);
        memcpy(h + 8, d->st->token, 16);
        if (!send_all(fd, h, sizeof h) && !recv_all(fd, ack, sizeof ack) && !memcmp(ack, "SRLA", 4)) d->acked++;
        close(fd);
    }
    return NULL;
}

static void test_lane_dial_storm(void) {
    const uint64_t size = 4 * 1024 * 1024;
    started_t st;
    dialer_t d[4];
    pthread_t t[4];
    char out[8192];
    int acked = 0;
    g_origin_size = size;
    CHECK(start_relay(size, ",\"policy\":\"lane\"", &st) == 0, "start");
    for (int i = 0; i < 4; i++) {
        d[i].st = &st;
        d[i].dials = 150;
        d[i].acked = 0;
        pthread_create(&t[i], NULL, dialer_main, &d[i]);
    }
    for (int i = 0; i < 4; i++) {
        pthread_join(t[i], NULL);
        acked += d[i].acked;
    }
    /* not all 600: on a starved runner the relay may give up on a hello after 5 s, as it should */
    CHECK(acked >= 300, "the lanes that dialed in were answered: %d of 600", acked);
    status_of(&st, out, sizeof out);
    CHECK(jnum(out, "lanes", "ever") >= 1, "lanes were taken: %s", out);
    stop_relay(&st, out, sizeof out);
}

static void test_refusals(void) {
    char out[1024];
    started_t st;
    lane_t l;
    pthread_t t;
    CHECK(call("{\"op\":\"relay_start\",\"size\":10,\"name\":\"a.pkg\",\"fallback\":\"https://1.2.3.4/x\"}", out, sizeof out) > 0 &&
              strstr(out, "bad_url"),
          "https fallback: %s", out);
    CHECK(call("{\"op\":\"relay_start\",\"size\":10,\"name\":\"../a.pkg\",\"fallback\":\"http://1.2.3.4:5/x\"}", out, sizeof out) > 0 &&
              strstr(out, "bad_request"),
          "a name with a path: %s", out);
    CHECK(call("{\"op\":\"relay_status\",\"id\":\"nope\"}", out, sizeof out) > 0 && strstr(out, "no_relay"), "unknown id");
    g_origin_size = 1024 * 1024;
    CHECK(start_relay(1024 * 1024, NULL, &st) == 0, "start");
    l = lane_for(&st, 1024 * 1024);
    l.bad_token = 1;
    lane_go(&l, &t);
    pthread_join(t, NULL);
    CHECK(l.refused, "a lane with the wrong token is refused");
    stop_relay(&st, out, sizeof out);
    stream_relay_pause(1);
    CHECK(call("{\"op\":\"relay_start\",\"size\":10,\"name\":\"a.pkg\",\"fallback\":\"http://1.2.3.4:5/x\"}", out, sizeof out) > 0 &&
              strstr(out, "paused"),
          "no relay starts while the console goes to rest: %s", out);
    stream_relay_pause(0);
}

int main(void) {
    pthread_t ot;
    signal(SIGPIPE, SIG_IGN);
    stream_relay_test_ports(0, 0);
    /* A lane gets the relay's own 10 s for one answer: no test stalls a lane (drops and cut-short
     * answers close the socket), and a slow (sanitized, background-QoS) runner's fake engine took
     * over 3 s for a pipelined 1 MB answer, so the relay dropped a lane that was only slow. */
    stream_relay_test_timing(20000, 200, 10000);
    g_origin_fd = listen_any(&g_origin_port);
    if (g_origin_fd < 0) {
        fprintf(stderr, "no loopback listener\n");
        return 1;
    }
    pthread_create(&ot, NULL, origin_main, NULL);
    {
        static const struct {
            const char *name;
            void (*fn)(void);
        } tests[] = {
            {"pure parts", test_pure},
            {"ranges, 404, 416, .crc pass-through", test_ranges},
            {"concurrent installer reads", test_concurrency},
            {"cache bound and read-ahead", test_cache_bound},
            {"read-ahead after a read at the end", test_tail_first_readahead},
            {"read-ahead after reads near the end", test_stale_readahead},
            {"pipelined lane requests", test_lane_pipelining},
            {"range-ahead: pure parts", test_range_pure},
            {"range-ahead: a request spread over lanes", test_range_ahead_spread},
            {"range-ahead: within the cache", test_range_ahead_bound},
            {"range-ahead: a request closed early", test_range_ahead_cancel},
            {"range-ahead: off, and off by itself", test_range_ahead_off},
            {"lane drop -> fallback -> lane back", test_lane_drop_fallback},
            {"no lane at all", test_no_lane_at_all},
            {"truncated lane answer", test_truncated},
            {"two readers: nothing fetched twice", test_two_readers_waste},
            {"each chunk crosses the adapter once", test_each_chunk_once},
            {"lane-only policy", test_lane_only},
            {"many lanes dialing in at once", test_lane_dial_storm},
            {"refusals", test_refusals},
        };
        const char *only = getenv("PS5U_RELAY_ONLY"); /* run only the tests whose name has this in it */
        for (size_t i = 0; i < sizeof tests / sizeof tests[0]; i++) {
            struct timespec a, b;
            int before = g_fail;
            if (only && *only && !strstr(tests[i].name, only)) continue;
            clock_gettime(CLOCK_MONOTONIC, &a);
            tests[i].fn();
            clock_gettime(CLOCK_MONOTONIC, &b);
            printf("  %-40s %s (%ld ms)\n", tests[i].name, g_fail == before ? "ok" : "FAILED",
                   (long)((b.tv_sec - a.tv_sec) * 1000 + (b.tv_nsec - a.tv_nsec) / 1000000));
        }
    }
    stream_relay_shutdown();
    g_origin_stop = 1;
    pthread_join(ot, NULL);
    close(g_origin_fd);
    if (g_fail) {
        fprintf(stderr, "stream relay self-test: %d failure(s)\n", g_fail);
        return 1;
    }
    printf("stream relay self-test: ok\n");
    return 0;
}
