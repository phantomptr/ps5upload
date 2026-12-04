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
 * once instead of after the retry time. */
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

void smbd_log(const char *fmt, ...) {
    va_list ap;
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

static long long flaky_pread(xfs_t *fs, void *fh, void *buf, size_t n, uint64_t off) {
    __sync_add_and_fetch(&g_reads, 1);
    if (g_no_seek && off > 0) return XE_NOT_SUPPORTED;
    if (g_fail_forever) return XE_DISCONNECTED;
    if (g_fail_reads > 0) {
        __sync_sub_and_fetch(&g_fail_reads, 1);
        return XE_DISCONNECTED;
    }
    return g_local->pread(fs, fh, buf, n, off);
}

static int flaky_reconnect(xfs_t *fs) {
    (void)fs;
    __sync_add_and_fetch(&g_reconnects, 1);
    return g_fail_forever ? XE_UNREACHABLE : 0;
}

static void share_init(xfs_t *fs) {
    localfs_init(fs);
    g_local = fs->ops;
    g_ops = *fs->ops;
    g_ops.pread = flaky_pread;
    g_ops.reconnect = flaky_reconnect;
    g_ops.close_read = NULL;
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

int main(void) {
    serve_info_t si;
    serve_opts_t o;
    resp_t r;
    char target[128], state[16];
    uint64_t covered;
    int i;
    make_file();
    memset(&o, 0, sizeof o);
    o.block = BLOCK;
    o.cache_bytes = 8 * BLOCK; /* small: the cache must drop blocks, never the head or tail */
    o.backoff_ms = quick_backoff;
    o.retry_s = 2;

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
    http(si.port, "GET", target, "bytes=1000000-3999999", &r); /* across several blocks and evictions */
    CHECK(r.status == 206 && same(&r, 1000000, 3000000));
    resp_free(&r);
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
    status_of(si.id, &covered, state, sizeof state);
    CHECK(covered == FILE_SIZE);
    CHECK(!serve_busy_on("nas|445|games")); /* complete: a scan may go ahead */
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
    snprintf(target, sizeof target, "/%s/PPSA01234.pkg", si.id);
    http(si.port, "GET", target, "bytes=0-99", &r);
    resp_free(&r);
    usleep(1300 * 1000);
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

    unlink(g_path);
    free(g_data);
    if (g_fail) {
        fprintf(stderr, "%d check(s) failed\n", g_fail);
        return 1;
    }
    printf("smbd serve selftest: ok\n");
    return 0;
}
