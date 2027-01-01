/* Host test of the stream install serve session (payload/smb/smbd_serve.h), with the console's
 * own filesystem as the share side (smbd_localfs.c) behind a wrapper that fails reads on cue and
 * "reconnects", as a dropped SMB server would.
 *
 * Proves: ranges, a whole GET, HEAD, 404 and 416 answers; the tail read first and the head read
 * again come back right; a read failure in the middle of a body that recovers still gives the whole
 * body (never a short answer) and counts a reconnect; coverage is exact (re-reads never fill a gap);
 * a session that is done and idle, or stalled, ends by itself (the daemon's idle exit); a share that
 * stays unreadable fails the session; the scan refusal (serve_busy_on) holds only while Sony still
 * has bytes to read; a server that cannot read from the middle is refused before Sony is handed the
 * package (its end is read at the start), and one that starts refusing mid-install fails the session at
 * once instead of after the retry time.
 *
 * #1017, several reads in flight (serve_opts_t.window): on a share whose every read takes a few
 * milliseconds, a whole GET is much faster with a window than one read at a time; every byte of the
 * package is read from the share exactly once and comes out right, also with short answers, a
 * server that caps the reads out at once, and reads that fail mid-window (all out fail together,
 * as a dropped connection does); a refusal mid-window still fails at once; and a session stopped
 * with reads out waits for them before its memory goes (ASan).
 *
 * The thread that reads the share has the stack the daemon names for it, not the system's default:
 * on the PS5 that default is 64 KiB, and a share's client (WebDAV with redirects, TLS) needs more. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <pthread.h>
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "smbd_fs.h"
#include "smbd_json.h"
#include "smbd_log.h"
#include "smbd_serve.h"

/* The line the daemon's log gets at its start about the session threads' stack (serve_log_stack). */
static char g_stack_line[240];
static int g_stack_lines;

void smbd_log(const char *fmt, ...) {
    va_list ap;
    if (strstr(fmt, "session threads")) {
        va_start(ap, fmt);
        vsnprintf(g_stack_line, sizeof g_stack_line, fmt, ap);
        va_end(ap);
        g_stack_lines++;
    }
    if (!getenv("SERVE_TEST_LOG")) return;
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
}

void smbd_name_thread(void) {}

static int g_fail;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            g_fail++;                                                    \
        }                                                                \
    } while (0)

/* ---- the share: local files, reads that fail on cue ---- */

static xfs_ops_t g_ops;
static const xfs_ops_t *g_local;
static volatile int g_fail_reads;   /* this many reads fail (XE_DISCONNECTED) */
static volatile int g_fail_forever; /* every read fails */
static volatile int g_reconnects;
static volatile int g_reads;
static volatile int g_no_seek;      /* reads past offset 0 are refused (an FTP server with no REST) */
static volatile unsigned g_delay_us; /* every read of the share takes this long (a NAS on a LAN) */
static uint8_t *g_hits;              /* when set: how many times each byte was read from the share */
static uint64_t g_hits_len;

/* The stack of the thread that reads the share (the session's own, never the test's): its size in
 * bytes once a read ran on it, 0 before that or where this system cannot say. */
static pthread_t g_test_thread;
static volatile size_t g_reader_stack;

static size_t this_thread_stack(void) {
#if defined(__APPLE__)
    return pthread_get_stacksize_np(pthread_self());
#elif defined(__linux__)
    pthread_attr_t at;
    size_t sz = 0;
    if (pthread_getattr_np(pthread_self(), &at) != 0) return 0;
    if (pthread_attr_getstacksize(&at, &sz) != 0) sz = 0;
    pthread_attr_destroy(&at);
    return sz;
#else
    return 0;
#endif
}

static long long raw_pread(xfs_t *fs, void *fh, void *buf, size_t n, uint64_t off) {
    long long k;
    __sync_add_and_fetch(&g_reads, 1);
    if (!g_reader_stack && !pthread_equal(pthread_self(), g_test_thread)) g_reader_stack = this_thread_stack();
    if (g_no_seek && off > 0) return XE_NOT_SUPPORTED;
    if (g_fail_forever) return XE_DISCONNECTED;
    if (g_fail_reads > 0) {
        __sync_sub_and_fetch(&g_fail_reads, 1);
        return XE_DISCONNECTED;
    }
    k = g_local->pread(fs, fh, buf, n, off);
    if (k > 0 && g_hits) {
        uint64_t i;
        for (i = off; i < off + (uint64_t)k && i < g_hits_len; i++)
            if (g_hits[i] < 255) g_hits[i]++;
    }
    return k;
}

static long long flaky_pread(xfs_t *fs, void *fh, void *buf, size_t n, uint64_t off) {
    if (g_delay_us) usleep(g_delay_us);
    return raw_pread(fs, fh, buf, n, off);
}

/* ---- the share's window (read_window / read_start / read_wait), as smbd_smbfs.c's ----
 * A queued read is answered g_delay_us after it was queued, however many are out (they overlap,
 * as reads in flight on one connection do). g_credits caps the reads out ("not now" past it);
 * g_short answers at most half of what was asked. A read failing as a dropped connection fails
 * every read out at once and the wait itself. Only the fetcher thread calls these. */

#define WQ_MAX 64
static int g_window_on;
static unsigned g_credits; /* 0 = WQ_MAX */
static int g_short;
static struct {
    xread_t *r;
    void *fh;
    double due;
} g_q[WQ_MAX];
static unsigned g_nq, g_max_nq, g_busy;

static double now_s(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

static size_t w_read_window(xfs_t *fs) {
    (void)fs;
    return g_window_on ? 1024u * 1024u : 0;
}

static int w_read_start(xfs_t *fs, void *fh, xread_t *r) {
    if (!r->len || r->done) {
        fprintf(stderr, "FAIL: read_start misuse\n");
        g_fail++;
    }
    if (g_nq >= (g_credits ? g_credits : WQ_MAX)) {
        g_busy++;
        return 1;
    }
    (void)fs;
    g_q[g_nq].r = r;
    g_q[g_nq].fh = fh;
    g_q[g_nq].due = now_s() + (double)g_delay_us / 1e6;
    g_nq++;
    if (g_nq > g_max_nq) g_max_nq = g_nq;
    return 0;
}

static int w_read_wait(xfs_t *fs) {
    double first = 0, t;
    unsigned i;
    if (!g_nq) return 0;
    for (i = 0; i < g_nq; i++)
        if (!first || g_q[i].due < first) first = g_q[i].due;
    t = now_s();
    if (first > t) usleep((useconds_t)((first - t) * 1e6) + 1);
    t = now_s();
    for (i = 0; i < g_nq;) {
        xread_t *r = g_q[i].r;
        void *fh = g_q[i].fh;
        size_t want = r->len;
        if (g_q[i].due > t) {
            i++;
            continue;
        }
        g_q[i] = g_q[--g_nq];
        if (g_short && want > 1) want /= 2;
        r->got = raw_pread(fs, fh, r->buf, want, r->off);
        r->done = 1;
        if (r->got == XE_DISCONNECTED) { /* the connection: every read out fails with it */
            while (g_nq) {
                g_nq--;
                g_q[g_nq].r->got = XE_DISCONNECTED;
                g_q[g_nq].r->done = 1;
            }
            return XE_DISCONNECTED;
        }
    }
    return 0;
}

/* A share's handles end with its connection, and the server only forgets them. The files here are
 * local ones, so what is open on `fs` is closed for it (the last one opened: it has one at a time). */
static pthread_mutex_t g_open_mu = PTHREAD_MUTEX_INITIALIZER;
static xfs_t *g_open_fs;
static void *g_open_fh;

static int w_open_read(xfs_t *fs, const char *path, void **fh) {
    int rc = g_local->open_read(fs, path, fh);
    if (rc == 0) {
        pthread_mutex_lock(&g_open_mu);
        g_open_fs = fs;
        g_open_fh = *fh;
        pthread_mutex_unlock(&g_open_mu);
    }
    return rc;
}

static int w_close(xfs_t *fs, void *fh) {
    pthread_mutex_lock(&g_open_mu);
    if (g_open_fh == fh) g_open_fh = NULL;
    pthread_mutex_unlock(&g_open_mu);
    return g_local->close(fs, fh);
}

static int flaky_reconnect(xfs_t *fs) {
    void *old = NULL;
    pthread_mutex_lock(&g_open_mu);
    if (g_open_fs == fs) {
        old = g_open_fh;
        g_open_fh = NULL;
    }
    pthread_mutex_unlock(&g_open_mu);
    if (old) (void)g_local->close(fs, old);
    if (g_nq) { /* the fetcher reconnects only once every read it sent is in */
        fprintf(stderr, "FAIL: reconnect with %u read(s) out\n", g_nq);
        g_fail++;
    }
    __sync_add_and_fetch(&g_reconnects, 1);
    return g_fail_forever ? XE_UNREACHABLE : 0;
}

static void share_init(xfs_t *fs) {
    localfs_init(fs);
    g_local = fs->ops;
    g_ops = *fs->ops;
    g_ops.open_read = w_open_read;
    g_ops.close = w_close;
    g_ops.pread = flaky_pread;
    g_ops.reconnect = flaky_reconnect;
    g_ops.close_read = NULL;
    g_ops.read_window = w_read_window;
    g_ops.read_start = w_read_start;
    g_ops.read_wait = w_read_wait;
    fs->ops = &g_ops;
}

static unsigned quick_backoff(unsigned attempt) {
    (void)attempt;
    return 20;
}

/* ---- an HTTP client ---- */

typedef struct {
    int status;
    char head[2048];
    uint8_t *body;
    size_t len;
    int closed_early; /* the connection ended before Content-Length bytes */
} resp_t;

static int dial(uint16_t port) {
    struct sockaddr_in a;
    struct timeval tv = { 20, 0 };
    int s = socket(AF_INET, SOCK_STREAM, 0);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    if (connect(s, (struct sockaddr *)&a, sizeof a) != 0) {
        close(s);
        return -1;
    }
    return s;
}

/* One request on its own connection (Connection: close). */
static void http(uint16_t port, const char *method, const char *target, const char *range, resp_t *r) {
    char req[512], *p;
    size_t hl = 0, want = 0;
    int s = dial(port);
    memset(r, 0, sizeof *r);
    if (s < 0) return;
    snprintf(req, sizeof req, "%s %s HTTP/1.1\r\nHost: x\r\n%s%s%sConnection: close\r\n\r\n", method, target,
             range ? "Range: " : "", range ? range : "", range ? "\r\n" : "");
    (void)send(s, req, strlen(req), 0);
    while (hl < sizeof r->head - 1) {
        ssize_t k = recv(s, r->head + hl, 1, 0);
        if (k <= 0) break;
        hl++;
        r->head[hl] = '\0';
        if (hl >= 4 && !memcmp(r->head + hl - 4, "\r\n\r\n", 4)) break;
    }
    sscanf(r->head, "HTTP/1.1 %d", &r->status);
    p = strstr(r->head, "Content-Length: ");
    if (p) want = strtoull(p + 16, NULL, 10);
    if (!strcmp(method, "HEAD")) want = 0;
    r->body = malloc(want + 1);
    while (r->len < want) {
        ssize_t k = recv(s, r->body + r->len, want - r->len, 0);
        if (k <= 0) break;
        r->len += (size_t)k;
    }
    r->closed_early = r->len < want;
    close(s);
}

static void resp_free(resp_t *r) { free(r->body); }

/* ---- fixtures ---- */

#define FILE_SIZE (5u * 1024u * 1024u + 12345u)
#define BLOCK (256u * 1024u)

static uint8_t *g_data;
static char g_path[256];

static void make_file(void) {
    FILE *f;
    uint32_t i, x = 12345;
    g_data = malloc(FILE_SIZE);
    for (i = 0; i < FILE_SIZE; i++) {
        x = x * 1103515245u + 12345u;
        g_data[i] = (uint8_t)(x >> 16);
    }
    const char *tmp = getenv("TMPDIR");
    snprintf(g_path, sizeof g_path, "%s/ps5u-serve-selftest-%d.pkg", tmp && tmp[0] ? tmp : "/tmp", (int)getpid());
    f = fopen(g_path, "wb");
    fwrite(g_data, 1, FILE_SIZE, f);
    fclose(f);
}

static void status_of(const char *id, uint64_t *covered, char *state, size_t cap) {
    sj_buf_t b;
    sj_init(&b, 0);
    *covered = 0;
    state[0] = '\0';
    if (serve_status(id, &b) == 0) {
        (void)sj_u64(b.buf, b.len, "covered", covered);
        (void)sj_str(b.buf, b.len, "state", state, cap);
    }
    sj_free(&b);
}

static int start(serve_info_t *si, const serve_opts_t *o) {
    xfs_t fs;
    share_init(&fs);
    return serve_start(&fs, NULL, g_path, "PPSA01234.pkg", "nas|445|games", o, si);
}

static int same(const resp_t *r, uint64_t from, uint64_t len) {
    return r->len == len && !memcmp(r->body, g_data + from, (size_t)len);
}

/* Every byte of the file read from the share exactly once since hits_reset. */
static void hits_reset(void) { memset(g_hits, 0, g_hits_len); }

static int hits_once(void) {
    uint64_t i;
    for (i = 0; i < g_hits_len; i++)
        if (g_hits[i] != 1) {
            fprintf(stderr, "byte %llu read %u time(s)\n", (unsigned long long)i, g_hits[i]);
            return 0;
        }
    return 1;
}

/* A new session with `o`, the whole file in one GET, the session stopped: the seconds the GET took
 * (-1 when the body was wrong). */
static double whole_get(const serve_opts_t *o) {
    serve_info_t si;
    resp_t r;
    char target[128];
    double t0, t;
    int ok;
    if (start(&si, o) != 0) return -1;
    snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
    t0 = now_s();
    http(si.port, "GET", target, NULL, &r);
    t = now_s() - t0;
    ok = r.status == 200 && !r.closed_early && same(&r, 0, FILE_SIZE);
    resp_free(&r);
    (void)serve_stop(si.id);
    return ok ? t : -1;
}

/* ---- #1140: what is served instead of the share's bytes (a package renamed in what is read) ---- */

typedef struct {
    uint64_t off;
    uint32_t len;
    uint8_t v;
} fake_patch_t;

/* Spans a block edge (BLOCK and 64 KiB), the very start and the very end. */
static const fake_patch_t g_patches[] = {
    { 0, 16, 0xA1 }, { BLOCK - 5, 11, 0xB2 }, { 3 * 65536 - 1, 2, 0xC3 }, { 2u * 1024u * 1024u, 70000, 0xD4 },
    { FILE_SIZE - 9, 9, 0xE5 },
};
static int g_overlay_freed;

static void fake_overlay(void *ctx, uint64_t off, void *buf, size_t len) {
    size_t i;
    (void)ctx;
    for (i = 0; i < sizeof g_patches / sizeof g_patches[0]; i++) {
        const fake_patch_t *p = &g_patches[i];
        uint64_t from = p->off > off ? p->off : off, to = p->off + p->len < off + len ? p->off + p->len : off + len;
        if (from < to) memset((uint8_t *)buf + (from - off), p->v, (size_t)(to - from));
    }
}

static void fake_overlay_free(void *ctx) {
    (void)ctx;
    g_overlay_freed++;
}

/* The whole file in one GET (and a range across a patch) through a session with the overlay: what
 * comes out is the file with the patches laid over it. */
static int overlay_served(const serve_opts_t *base) {
    serve_opts_t o = *base;
    serve_info_t si;
    resp_t r;
    char target[128];
    uint8_t *want = malloc(FILE_SIZE);
    int ok;
    static int ctx;
    memcpy(want, g_data, FILE_SIZE);
    fake_overlay(NULL, 0, want, FILE_SIZE);
    o.overlay = fake_overlay;
    o.overlay_ctx = &ctx;
    o.overlay_free = fake_overlay_free;
    if (start(&si, &o) != 0) {
        free(want);
        return 0;
    }
    snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
    http(si.port, "GET", target, "bytes=-20", &r); /* the tail, read before the session started */
    ok = r.status == 206 && r.len == 20 && !memcmp(r.body, want + FILE_SIZE - 20, 20);
    resp_free(&r);
    http(si.port, "GET", target, "bytes=262140-262150", &r);
    ok = ok && r.status == 206 && r.len == 11 && !memcmp(r.body, want + 262140, 11);
    resp_free(&r);
    http(si.port, "GET", target, NULL, &r);
    ok = ok && r.status == 200 && !r.closed_early && r.len == FILE_SIZE && !memcmp(r.body, want, FILE_SIZE);
    resp_free(&r);
    (void)serve_stop(si.id);
    free(want);
    return ok;
}

int main(void) {
    serve_info_t si;
    serve_opts_t o;
    resp_t r;
    char target[128], state[16];
    uint64_t covered;
    int i;
    g_test_thread = pthread_self();
    make_file();
    memset(&o, 0, sizeof o);
    o.block = BLOCK;
    o.cache_bytes = 8 * BLOCK; /* small: the cache must drop blocks, never the head or tail */
    o.backoff_ms = quick_backoff;
    o.retry_s = 2;

    /* ---- stream window policy: WebDAV follows its configured connections; others keep default ---- */
    CHECK(serve_window_slots(1, 1, 4) == 4);
    CHECK(serve_window_slots(1, 1, 6) == 6);
    CHECK(serve_window_slots(1, 1, 8) == 8);
    CHECK(serve_window_slots(1, 1, 12) == 12);
    CHECK(serve_window_slots(1, 1, 14) == 14);
    CHECK(serve_window_slots(1, 1, 16) == 16);
    CHECK(serve_window_slots(0, 1, 16) == SERVE_WINDOW);
    CHECK(serve_window_slots(1, 0, 16) == 0);

    /* ---- ranges, tail first, head again ---- */
    CHECK(start(&si, &o) == 0);
    CHECK(si.size == FILE_SIZE && si.port > 0);
    snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
    CHECK(strlen("http://127.0.0.1:65535") + strlen(target) < 128); /* Sony's 127-byte limit */
    http(si.port, "GET", target, "bytes=-70000", &r); /* the tail first, as Sony does */
    CHECK(r.status == 206 && same(&r, FILE_SIZE - 70000, 70000));
    CHECK(strstr(r.head, "Content-Range: bytes 5185225-5255224/5255225") != NULL);
    resp_free(&r);
    for (i = 0; i < 3; i++) { /* the first 64 KiB again and again */
        http(si.port, "GET", target, "bytes=0-65535", &r);
        CHECK(r.status == 206 && same(&r, 0, 65536));
        resp_free(&r);
    }
    status_of(si.id, &covered, state, sizeof state);
    CHECK(covered == 70000 + 65536); /* re-reads add nothing */
    CHECK(!strcmp(state, "serving"));
    CHECK(serve_busy_on("nas|445|games") && !serve_busy_on("nas|445|other"));
    CHECK(serve_being_read()); /* asked for, not all of it yet: no other install may start */
    http(si.port, "GET", target, "bytes=1000000-3999999", &r); /* across several blocks and evictions */
    CHECK(r.status == 206 && same(&r, 1000000, 3000000));
    resp_free(&r);
    /* those blocks were read on the session's reader thread: with the stack the daemon gives it
     * (256 KiB, a page or a guard more where the system rounds), not this system's default */
    if (g_reader_stack) {
        if (g_reader_stack < 256u * 1024u || g_reader_stack > 320u * 1024u)
            fprintf(stderr, "  the reader thread's stack is %zu bytes\n", (size_t)g_reader_stack);
        CHECK(g_reader_stack >= 256u * 1024u && g_reader_stack <= 320u * 1024u);
    } else {
        CHECK(this_thread_stack() == 0); /* only where the size cannot be read */
    }
    /* ... and the daemon's log is told that size once, at its start: here it is taken */
    serve_log_stack();
    if (g_stack_lines != 1 || !strstr(g_stack_line, "ask for a 256 KiB stack: taken"))
        fprintf(stderr, "  the stack line (%d): %s\n", g_stack_lines, g_stack_line);
    CHECK(g_stack_lines == 1 && strstr(g_stack_line, "ask for a 256 KiB stack: taken") != NULL);
    http(si.port, "HEAD", target, NULL, &r);
    CHECK(r.status == 200 && strstr(r.head, "Content-Length: 5255225") && strstr(r.head, "Accept-Ranges: bytes"));
    resp_free(&r);
    http(si.port, "GET", "/nope/PPSA01234.pkg", NULL, &r);
    CHECK(r.status == 404);
    resp_free(&r);
    http(si.port, "GET", target, "bytes=9999999-", &r);
    CHECK(r.status == 416);
    resp_free(&r);

    /* ---- a read that fails mid-body and recovers: the whole body still arrives ---- */
    /* (a fresh session: the last request read these blocks ahead already) */
    CHECK(serve_stop(si.id) == 0);
    CHECK(start(&si, &o) == 0);
    snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
    g_reconnects = 0;
    g_fail_reads = 3;
    http(si.port, "GET", target, "bytes=4000000-4999999", &r);
    CHECK(r.status == 206 && !r.closed_early && same(&r, 4000000, 1000000));
    CHECK(g_fail_reads == 0 && g_reconnects >= 1);
    resp_free(&r);

    /* ---- coverage: only when every byte went out ---- */
    status_of(si.id, &covered, state, sizeof state);
    CHECK(covered < FILE_SIZE);
    http(si.port, "GET", target, NULL, &r); /* the whole file, 200 */
    CHECK(r.status == 200 && same(&r, 0, FILE_SIZE));
    resp_free(&r);
    /* The last block is counted right after it was sent: the reader can be here before that. */
    for (int i = 0; i < 300; i++) {
        status_of(si.id, &covered, state, sizeof state);
        if (covered == FILE_SIZE) break;
        usleep(10000);
    }
    CHECK(covered == FILE_SIZE);
    CHECK(!serve_busy_on("nas|445|games")); /* complete: a scan may go ahead */
    CHECK(!serve_being_read());
    CHECK(serve_stop(si.id) == 0);
    CHECK(!serve_active());
    status_of(si.id, &covered, state, sizeof state); /* the last session is still reported */
    CHECK(covered == FILE_SIZE && !strcmp(state, "ended"));

    /* ---- done and idle: ends by itself (the daemon may then exit) ---- */
    o.done_idle_s = 1;
    CHECK(start(&si, &o) == 0);
    snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
    http(si.port, "GET", target, NULL, &r);
    CHECK(r.status == 200 && same(&r, 0, FILE_SIZE));
    resp_free(&r);
    CHECK(serve_active());
    usleep(1300 * 1000);
    CHECK(!serve_active());
    status_of(si.id, &covered, state, sizeof state);
    CHECK(!strcmp(state, "ended"));

    /* ---- stalled: nothing asked for a while, not complete ---- */
    o.done_idle_s = 0;
    o.stall_s = 1;
    CHECK(start(&si, &o) == 0);
    CHECK(!serve_being_read()); /* nothing asked for yet */
    snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
    http(si.port, "GET", target, "bytes=0-99", &r);
    resp_free(&r);
    CHECK(serve_being_read());
    usleep(1300 * 1000);
    CHECK(!serve_being_read()); /* it stopped asking: by itself, nobody has to end it */
    CHECK(!serve_active());
    status_of(si.id, &covered, state, sizeof state);
    CHECK(!strcmp(state, "failed") && covered == 100);

    /* ---- a share that never comes back: the session fails, the answer ends ---- */
    o.stall_s = 0;
    CHECK(start(&si, &o) == 0);
    snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
    g_fail_forever = 1;
    http(si.port, "GET", target, "bytes=2000000-2099999", &r);
    CHECK(r.status == 206 && r.closed_early); /* only after retry_s */
    resp_free(&r);
    status_of(si.id, &covered, state, sizeof state);
    CHECK(!strcmp(state, "failed"));
    CHECK(!serve_active());
    g_fail_forever = 0;

    /* ---- a server that cannot read from the middle: refused at the start (the copy way takes it) ---- */
    g_no_seek = 1;
    CHECK(start(&si, &o) == XE_NOT_SUPPORTED);
    CHECK(!serve_active());
    g_no_seek = 0;

    /* ---- the header read meets that refusal first: kept as the server's answer, not "no package" ---- */
    {
        xfs_t fs;
        serve_hdr_t h;
        uint8_t buf[64];
        share_init(&fs);
        h.fs = &fs;
        h.err = 0;
        CHECK(fs.ops->open_read(&fs, g_path, &h.fh) == 0);
        g_no_seek = 1;
        CHECK(serve_hdr_read(&h, 0, buf, sizeof buf) == 0 && h.err == 0 && !memcmp(buf, g_data, sizeof buf));
        CHECK(serve_hdr_read(&h, 4096, buf, sizeof buf) == -1 && h.err == XE_NOT_SUPPORTED);
        g_no_seek = 0;
        h.err = 0;
        CHECK(serve_hdr_read(&h, 4096, buf, sizeof buf) == 0 && h.err == 0 && !memcmp(buf, g_data + 4096, sizeof buf));
        /* past the end: the file is short, not unreadable (no error kept) */
        CHECK(serve_hdr_read(&h, FILE_SIZE - 10, buf, sizeof buf) == -1 && h.err == 0);
        fs.ops->close(&fs, h.fh);
    }

    /* ---- one that starts refusing mid-install: the session fails at once, not after retry_s ---- */
    {
        serve_opts_t slow = o;
        struct timespec t0, t1;
        slow.retry_s = 30;
        CHECK(start(&si, &slow) == 0);
        snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
        g_no_seek = 1;
        clock_gettime(CLOCK_MONOTONIC, &t0);
        http(si.port, "GET", target, "bytes=2000000-2099999", &r);
        clock_gettime(CLOCK_MONOTONIC, &t1);
        CHECK(r.status == 206 && r.closed_early);
        CHECK(t1.tv_sec - t0.tv_sec < 25); /* well under retry_s, however slow the run */
        resp_free(&r);
        status_of(si.id, &covered, state, sizeof state);
        CHECK(!strcmp(state, "failed"));
        CHECK(!serve_active());
        g_no_seek = 0;
    }

    /* ---- a new session ends the old one; a bad name or a folder is refused ---- */
    {
        serve_info_t a, b2;
        xfs_t fs;
        CHECK(start(&a, &o) == 0);
        CHECK(start(&b2, &o) == 0);
        CHECK(strcmp(a.id, b2.id) != 0);
        status_of(a.id, &covered, state, sizeof state);
        CHECK(!strcmp(state, "ended") || !strcmp(state, "stopped"));
        share_init(&fs);
        CHECK(serve_start(&fs, NULL, g_path, "../x.pkg", "", &o, &a) == XE_BAD_REQUEST);
        share_init(&fs);
        CHECK(serve_start(&fs, NULL, "/tmp", "x.pkg", "", &o, &a) == XE_IS_DIR);
        serve_stop_all();
        CHECK(!serve_active());
    }

    /* ---- #1017: several reads in flight on a slow share ---- */
    {
        serve_opts_t w = o, one;
        double t_one, t_win;
        g_hits_len = FILE_SIZE;
        g_hits = calloc(1, FILE_SIZE);
        w.block = 64u * 1024u; /* 81 blocks */
        w.cache_bytes = 128u * w.block; /* the whole file fits: nothing is dropped and read again */
        w.retry_s = 5;
        one = w;
        g_window_on = 1;
        g_delay_us = 4000;

        /* one read at a time: at least 81 x 4 ms */
        hits_reset();
        t_one = whole_get(&one);
        CHECK(t_one > 0 && hits_once());
        CHECK(g_max_nq == 0); /* no window asked for: never a queued read */

        /* a window of 8: the same bytes, each read once, in a fraction of the time */
        w.window = 8;
        hits_reset();
        t_win = whole_get(&w);
        CHECK(t_win > 0 && hits_once());
        CHECK(g_max_nq > 1 && g_max_nq <= 8);
        CHECK(t_win * 2 < t_one);
        printf("  slow share, whole file: one read at a time %.0f ms, window of 8 %.0f ms\n", t_one * 1000, t_win * 1000);

        /* the reads out are what makes it fast: a window of 2 is slower than one of 8 */
        {
            serve_opts_t w2 = w;
            double t2;
            w2.window = 2;
            hits_reset();
            t2 = whole_get(&w2);
            CHECK(t2 > 0 && hits_once());
            CHECK(t_win < t2);
        }

        /* answers shorter than asked: the rest of each block is asked for at its own offset */
        g_short = 1;
        hits_reset();
        CHECK(whole_get(&w) > 0 && hits_once());
        g_short = 0;

        /* a server that lets only 3 reads out at once ("not now" past them) */
        g_credits = 3;
        g_max_nq = 0;
        g_busy = 0;
        hits_reset();
        CHECK(whole_get(&w) > 0 && hits_once());
        CHECK(g_max_nq == 3 && g_busy > 0);
        g_credits = 0;

        /* reads failing mid-window (each drop fails every read out): reconnected, the whole body
         * still arrives, and no byte comes from the share twice (the blocks that came in are kept) */
        {
            serve_info_t si2;
            char t2[128];
            hits_reset(); /* before the start: its read of the tail counts too */
            CHECK(start(&si2, &w) == 0);
            snprintf(t2, sizeof t2, "/%s/PPSA01234.pkg", si2.id);
            g_reconnects = 0;
            g_fail_reads = 3;
            http(si2.port, "GET", t2, NULL, &r);
            CHECK(r.status == 200 && !r.closed_early && same(&r, 0, FILE_SIZE));
            resp_free(&r);
            CHECK(g_fail_reads == 0 && g_reconnects >= 1);
            CHECK(hits_once());
            status_of(si2.id, &covered, state, sizeof state);
            CHECK(covered == FILE_SIZE && !strcmp(state, "serving"));
            CHECK(serve_stop(si2.id) == 0);
        }

        /* a refusal mid-window fails the session at once, not after retry_s */
        {
            serve_info_t si2;
            serve_opts_t slow = w;
            char t2[128];
            double t0;
            slow.retry_s = 30;
            CHECK(start(&si2, &slow) == 0);
            snprintf(t2, sizeof t2, "/%s/PPSA01234.pkg", si2.id);
            g_no_seek = 1;
            t0 = now_s();
            http(si2.port, "GET", t2, "bytes=2000000-2999999", &r);
            CHECK(r.status == 206 && r.closed_early);
            CHECK(now_s() - t0 < 25);
            resp_free(&r);
            status_of(si2.id, &covered, state, sizeof state);
            CHECK(!strcmp(state, "failed"));
            g_no_seek = 0;
            serve_stop_all();
        }

        /* stopped with reads out: they come in before the session's memory goes (ASan would see a
         * read landing in a freed block) */
        {
            serve_info_t si2;
            char t2[128];
            g_delay_us = 150000;
            CHECK(start(&si2, &w) == 0);
            snprintf(t2, sizeof t2, "/%s/PPSA01234.pkg", si2.id);
            http(si2.port, "GET", t2, "bytes=0-99", &r); /* sets read-ahead going */
            CHECK(r.status == 206 && same(&r, 0, 100));
            resp_free(&r);
            usleep(20000);
            CHECK(serve_stop(si2.id) == 0);
            CHECK(g_nq == 0);
            g_delay_us = 0;
        }

        /* #1140: the overlay on blocks read with several reads in flight */
        g_delay_us = 0;
        g_overlay_freed = 0;
        CHECK(overlay_served(&w));
        CHECK(g_overlay_freed == 1);

        g_window_on = 0;
        free(g_hits);
        g_hits = NULL;
    }

    /* ---- #1140: the overlay, one read at a time; freed once, also when the start is refused ---- */
    g_overlay_freed = 0;
    CHECK(overlay_served(&o));
    CHECK(g_overlay_freed == 1);
    {
        serve_opts_t ov = o;
        serve_info_t a;
        xfs_t fs;
        int ctx = 0;
        ov.overlay = fake_overlay;
        ov.overlay_ctx = &ctx;
        ov.overlay_free = fake_overlay_free;
        g_overlay_freed = 0;
        share_init(&fs);
        CHECK(serve_start(&fs, NULL, g_path, "../x.pkg", "", &ov, &a) == XE_BAD_REQUEST);
        share_init(&fs);
        CHECK(serve_start(&fs, NULL, "/tmp", "x.pkg", "", &ov, &a) == XE_IS_DIR);
        g_no_seek = 1;
        CHECK(start(&a, &ov) == XE_NOT_SUPPORTED);
        g_no_seek = 0;
        CHECK(g_overlay_freed == 3);
        CHECK(!serve_active());
    }

    unlink(g_path);
    free(g_data);
    if (g_fail) {
        fprintf(stderr, "%d check(s) failed\n", g_fail);
        return 1;
    }
    printf("smbd serve selftest: ok\n");
    return 0;
}
