/* See smbd_serve.h. */
#define _GNU_SOURCE
#include "smbd_serve.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "../installer/http_range.h"
#include "../installer/jobs.h"
#include "smbd_log.h"
#include "smbd_path.h"

#define REQ_MAX 8192
#define IO_TIMEOUT_S 60
#define SLICE_MS 250
#define FIXED_LM ((time_t)1735689600) /* the installer daemon's: a fixed date in the past */

enum { SL_FREE = 0, SL_WANTED, SL_FETCHING, SL_READY };

typedef struct {
    int64_t blk;
    uint8_t *buf;
    uint32_t len;
    int state;
    int refs;    /* senders copying out of it */
    int waiters; /* requests waiting for it */
    double used;
} slot_t;

typedef struct session {
    xfs_t fs;
    void (*fs_close)(xfs_t *);
    void *fh;
    char path[SMBP_PATH_MAX];
    char id[17];
    char name[SERVE_NAME_MAX];
    char tag[SERVE_TAG_MAX];
    uint64_t size;
    uint32_t block;
    uint64_t nblocks;
    slot_t *slots;
    unsigned nslots;
    serve_opts_t opts;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    volatile int running;
    int failed;
    char err[32];
    int listen_fd;
    uint16_t port;
    pthread_t listener, fetcher;
    int have_listener, have_fetcher;
    volatile int workers;
    int conns[SERVE_CONNS_MAX];
    inst_coverage_t cov;
    uint64_t requests, reconnects;
    uint64_t ra_from; /* read-ahead starts here: the block after the last one asked for */
    double last_req;
} session_t;

typedef struct {
    int have;
    char id[17];
    char state[8];
    char err[32];
    uint64_t covered, total, requests, reconnects;
    uint16_t port;
} summary_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static session_t *g_live;
static summary_t g_last;

static double mono_s(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

static void abs_in(struct timespec *ts, unsigned ms) {
    clock_gettime(CLOCK_REALTIME, ts);
    ts->tv_sec += ms / 1000;
    ts->tv_nsec += (long)(ms % 1000) * 1000000L;
    if (ts->tv_nsec >= 1000000000L) {
        ts->tv_sec++;
        ts->tv_nsec -= 1000000000L;
    }
}

static unsigned default_backoff(unsigned attempt) {
    unsigned s = attempt < 3 ? 1u << attempt : 8u;
    return s * 1000u;
}

static void nap_ms(unsigned ms) {
    struct timespec ts = { (time_t)(ms / 1000), (long)(ms % 1000) * 1000000L };
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
}

/* ---- the cache ---- */

static int pinned(const session_t *s, int64_t b) {
    return b == 0 || (uint64_t)b + SERVE_TAIL_BLOCKS >= s->nblocks;
}

static slot_t *find_locked(session_t *s, int64_t b) {
    unsigned i;
    for (i = 0; i < s->nslots; i++)
        if (s->slots[i].state != SL_FREE && s->slots[i].blk == b) return &s->slots[i];
    return NULL;
}

/* A slot for block b: a free one, else the ready one used longest ago that nobody holds and that is
 * not the head or tail. NULL when every slot is busy. */
static slot_t *claim_locked(session_t *s, int64_t b) {
    slot_t *best = NULL;
    unsigned i;
    for (i = 0; i < s->nslots; i++) {
        slot_t *x = &s->slots[i];
        if (x->state == SL_FREE) {
            best = x;
            break;
        }
        if (x->state == SL_READY && !x->refs && !x->waiters && !pinned(s, x->blk) && (!best || x->used < best->used))
            best = x;
    }
    if (!best) return NULL;
    if (!best->buf) {
        best->buf = malloc(s->block);
        if (!best->buf) return NULL;
    }
    best->blk = b;
    best->len = 0;
    best->refs = 0;
    best->waiters = 0;
    best->state = SL_WANTED;
    return best;
}

/* The block's bytes from the share into buf: all of it (the last block: up to the end). 0 or < 0. */
static int read_block(session_t *s, int64_t b, uint8_t *buf, uint32_t len) {
    uint64_t off = (uint64_t)b * s->block;
    uint32_t got = 0;
    if (!s->fh) {
        int rc = s->fs.ops->open_read(&s->fs, s->path, &s->fh);
        if (rc != 0) {
            s->fh = NULL;
            return rc;
        }
    }
    while (got < len) {
        long long n = s->fs.ops->pread(&s->fs, s->fh, buf + got, len - got, off + got);
        if (n < 0) return (int)n;
        if (n == 0) return XE_IO; /* shorter than when the session started */
        got += (uint32_t)n;
    }
    return 0;
}

int serve_hdr_read(void *ctx, uint64_t off, void *buf, size_t len) {
    serve_hdr_t *h = ctx;
    size_t got = 0;
    while (got < len) {
        long long k = h->fs->ops->pread(h->fs, h->fh, (char *)buf + got, len - got, off + got);
        if (k < 0 && !h->err) h->err = (int)k;
        if (k <= 0) return -1;
        got += (size_t)k;
    }
    return 0;
}

static uint32_t block_len(const session_t *s, int64_t b) {
    uint64_t off = (uint64_t)b * s->block;
    uint64_t left = s->size - off;
    return left < s->block ? (uint32_t)left : s->block;
}

/* The next block to read: one a request waits for (lowest first), else read-ahead. Its slot is
 * marked fetching. NULL when there is nothing to do. */
static slot_t *next_locked(session_t *s) {
    slot_t *pick = NULL;
    uint64_t b, end;
    unsigned i;
    for (i = 0; i < s->nslots; i++) {
        slot_t *x = &s->slots[i];
        if (x->state == SL_WANTED && (!pick || x->blk < pick->blk)) pick = x;
    }
    if (pick) {
        pick->state = SL_FETCHING;
        return pick;
    }
    end = s->ra_from + SERVE_READAHEAD;
    if (end > s->nblocks) end = s->nblocks;
    for (b = s->ra_from; b < end; b++) {
        if (find_locked(s, (int64_t)b)) continue;
        pick = claim_locked(s, (int64_t)b);
        if (!pick) return NULL;
        pick->state = SL_FETCHING;
        return pick;
    }
    return NULL;
}

/* A read error no reconnect mends: the server cannot read from the middle (an FTP server with no
 * REST, a WebDAV server with no Range). Anything else may be a NAS coming back: tried again. */
static int refused_for_good(int rc) { return rc == XE_NOT_SUPPORTED; }

static void *fetcher(void *arg) {
    session_t *s = arg;
    uint8_t *tmp = malloc(s->block);
    double fail_since = 0;
    unsigned attempt = 0;
    smbd_name_thread();
    pthread_mutex_lock(&s->mu);
    if (!tmp) {
        s->failed = 1;
        snprintf(s->err, sizeof s->err, "out_of_memory");
        pthread_cond_broadcast(&s->cv);
    }
    while (s->running && !s->failed) {
        slot_t *x = next_locked(s);
        int64_t b;
        uint32_t len;
        int rc;
        if (!x) {
            struct timespec ts;
            abs_in(&ts, 1000);
            pthread_cond_timedwait(&s->cv, &s->mu, &ts);
            continue;
        }
        b = x->blk;
        len = block_len(s, b);
        pthread_mutex_unlock(&s->mu);
        /* read into a buffer of our own: the slot's could be handed to a sender the moment it is ready */
        rc = read_block(s, b, tmp, len);
        pthread_mutex_lock(&s->mu);
        if (rc == 0) {
            memcpy(x->buf, tmp, len);
            x->len = len;
            x->state = SL_READY;
            x->used = mono_s();
            fail_since = 0;
            attempt = 0;
            pthread_cond_broadcast(&s->cv);
            continue;
        }
        /* not read: a request waiting for it keeps waiting; read-ahead lets it go */
        x->state = x->waiters ? SL_WANTED : SL_FREE;
        if (!fail_since) fail_since = mono_s();
        if (refused_for_good(rc)) {
            /* the server says no, not "not now": waiting the retry time out would only hold Sony */
            smbd_log("serve %s: block %lld refused (%d); the session fails", s->id, (long long)b, rc);
            s->failed = 1;
            snprintf(s->err, sizeof s->err, "share_refused");
            pthread_cond_broadcast(&s->cv);
            break;
        }
        smbd_log("serve %s: block %lld not read (%d); trying again", s->id, (long long)b, rc);
        if (mono_s() - fail_since >= (double)s->opts.retry_s) {
            s->failed = 1;
            snprintf(s->err, sizeof s->err, "share_unreadable");
            pthread_cond_broadcast(&s->cv);
            break;
        }
        pthread_mutex_unlock(&s->mu);
        nap_ms(s->opts.backoff_ms(attempt++));
        /* every handle is invalid after a reconnect; the file is opened again by the next read */
        if (s->fs.ops->reconnect) {
            if (s->fs.ops->reconnect(&s->fs) == 0) {
                pthread_mutex_lock(&s->mu);
                s->reconnects++;
                pthread_mutex_unlock(&s->mu);
            }
            s->fh = NULL;
        } else if (s->fh) {
            s->fs.ops->close(&s->fs, s->fh);
            s->fh = NULL;
        }
        pthread_mutex_lock(&s->mu);
    }
    pthread_mutex_unlock(&s->mu);
    free(tmp);
    return NULL;
}

/* Block b ready and held (refs) for the caller: the slot, or NULL when the session ends or failed. */
static slot_t *get_block(session_t *s, int64_t b) {
    slot_t *x;
    pthread_mutex_lock(&s->mu);
    /* read-ahead follows the stream, not Sony's visits to the head and the tail */
    if (!pinned(s, b)) s->ra_from = (uint64_t)b + 1;
    for (;;) {
        if (!s->running || s->failed) {
            pthread_mutex_unlock(&s->mu);
            return NULL;
        }
        x = find_locked(s, b);
        if (x && x->state == SL_READY) {
            x->refs++;
            x->used = mono_s();
            pthread_mutex_unlock(&s->mu);
            return x;
        }
        if (!x) {
            x = claim_locked(s, b);
            if (x) pthread_cond_broadcast(&s->cv);
        }
        {
            struct timespec ts;
            if (x) x->waiters++;
            abs_in(&ts, 1000);
            pthread_cond_timedwait(&s->cv, &s->mu, &ts);
            if (x) {
                /* the slot is still this block's: it is only reused once nobody waits for it */
                x->waiters--;
            }
        }
    }
}

static void put_block(session_t *s, slot_t *x) {
    pthread_mutex_lock(&s->mu);
    x->refs--;
    pthread_mutex_unlock(&s->mu);
}

/* ---- HTTP ---- */

static int send_all(int fd, const void *b, size_t len) {
    const char *p = b;
    while (len) {
        ssize_t n = send(fd, p, len, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

/* The body of [start, end] block by block. 0 when all of it went out. */
static int send_range(session_t *s, int conn, uint64_t start, uint64_t end) {
    uint64_t off = start;
    while (off <= end) {
        int64_t b = (int64_t)(off / s->block);
        uint64_t in = off - (uint64_t)b * s->block, n;
        slot_t *x = get_block(s, b);
        if (!x) return -1;
        n = x->len > in ? x->len - in : 0;
        if (n > end - off + 1) n = end - off + 1;
        if (!n || send_all(conn, x->buf + in, (size_t)n) != 0) {
            put_block(s, x);
            return -1;
        }
        put_block(s, x);
        pthread_mutex_lock(&s->mu);
        inst_coverage_add(&s->cov, off, off + n - 1);
        s->last_req = mono_s(); /* a body still moving is not idle */
        pthread_mutex_unlock(&s->mu);
        off += n;
    }
    return 0;
}

/* One request: 1 when the connection may carry another. */
static int serve_one(session_t *s, int conn, const char *req, size_t rlen) {
    inst_http_req_t h;
    char expect[SERVE_NAME_MAX + 24], hdr[1024], rangev[128];
    uint64_t start = 0, end;
    inst_range_result_t rr = INST_RANGE_NONE;
    int hlen;
    if (inst_http_parse_head(req, rlen, &h) != 0) {
        hlen = inst_http_hdr_404(hdr, sizeof hdr, 0);
        if (hlen > 0) (void)send_all(conn, hdr, (size_t)hlen);
        return 0;
    }
    snprintf(expect, sizeof expect, "/%s/%s", s->id, s->name);
    if ((!h.is_get && !h.is_head) || strcmp(h.target, expect) != 0) {
        hlen = inst_http_hdr_404(hdr, sizeof hdr, h.keep_alive);
        if (hlen <= 0 || send_all(conn, hdr, (size_t)hlen) != 0) return 0;
        return h.keep_alive;
    }
    pthread_mutex_lock(&s->mu);
    s->requests++;
    s->last_req = mono_s();
    pthread_mutex_unlock(&s->mu);
    end = s->size ? s->size - 1 : 0;
    if (inst_http_header(req, "Range", rangev, sizeof rangev)) rr = inst_parse_range(rangev, s->size, &start, &end);
    if (rr == INST_RANGE_UNSAT) {
        hlen = inst_http_hdr_416(hdr, sizeof hdr, s->size, h.keep_alive);
        if (hlen <= 0 || send_all(conn, hdr, (size_t)hlen) != 0) return 0;
        return h.keep_alive;
    }
    if (rr == INST_RANGE_OK) {
        hlen = inst_http_hdr_206(hdr, sizeof hdr, start, end, s->size, time(NULL), FIXED_LM, h.keep_alive);
    } else {
        start = 0;
        end = s->size ? s->size - 1 : 0;
        hlen = inst_http_hdr_200(hdr, sizeof hdr, s->size, time(NULL), FIXED_LM, h.keep_alive);
    }
    if (hlen <= 0 || send_all(conn, hdr, (size_t)hlen) != 0) return 0;
    if (h.is_head || !s->size) return h.keep_alive;
    /* Never a short answer: send_range waits for the share as long as the session lives. */
    return send_range(s, conn, start, end) == 0 ? h.keep_alive : 0;
}

typedef struct {
    session_t *s;
    int conn;
} warg_t;

static void *worker(void *arg) {
    warg_t *w = arg;
    session_t *s = w->s;
    int conn = w->conn, slot = -1, i, served;
    char *req = malloc(REQ_MAX + 1);
    size_t rlen = 0;
    struct timeval tv = { IO_TIMEOUT_S, 0 };
    free(w);
    smbd_name_thread();
    pthread_mutex_lock(&s->mu);
    for (i = 0; i < SERVE_CONNS_MAX; i++)
        if (s->conns[i] < 0) {
            s->conns[i] = conn;
            slot = i;
            break;
        }
    pthread_mutex_unlock(&s->mu);
    setsockopt(conn, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    setsockopt(conn, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
    for (served = 0; req && s->running && served < 1000000; served++) {
        char *e = NULL;
        size_t one;
        int keep;
        req[rlen] = '\0';
        while ((e = strstr(req, "\r\n\r\n")) == NULL && rlen < REQ_MAX) {
            ssize_t n = recv(conn, req + rlen, REQ_MAX - rlen, 0);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            rlen += (size_t)n;
            req[rlen] = '\0';
        }
        if (!e) break;
        one = (size_t)(e + 4 - req);
        {
            char saved = req[one];
            req[one] = '\0';
            keep = serve_one(s, conn, req, one);
            req[one] = saved;
        }
        if (!keep) break;
        memmove(req, req + one, rlen - one);
        rlen -= one;
    }
    free(req);
    pthread_mutex_lock(&s->mu);
    if (slot >= 0) s->conns[slot] = -1;
    pthread_mutex_unlock(&s->mu);
    close(conn);
    __sync_sub_and_fetch(&s->workers, 1);
    return NULL;
}

/* 127.0.0.1 only, on a port the system picks. */
static int listen_loopback(uint16_t *port) {
    struct sockaddr_in a;
    socklen_t al = sizeof a;
    int one = 1, fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    a.sin_port = 0;
    if (bind(fd, (struct sockaddr *)&a, sizeof a) != 0 || listen(fd, SERVE_CONNS_MAX) != 0 ||
        getsockname(fd, (struct sockaddr *)&a, &al) != 0) {
        close(fd);
        return -1;
    }
    *port = ntohs(a.sin_port);
    return fd;
}

static void *listener(void *arg) {
    session_t *s = arg;
    smbd_name_thread();
    while (s->running) {
        struct pollfd pf = { s->listen_fd, POLLIN, 0 };
        int r = poll(&pf, 1, SLICE_MS), conn, yes = 1;
        pthread_t t;
        warg_t *w;
        if (r <= 0) {
            if (r < 0 && errno != EINTR) nap_ms(100);
            continue;
        }
        conn = accept(s->listen_fd, NULL, NULL);
        if (conn < 0) {
            nap_ms(50);
            continue;
        }
        setsockopt(conn, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof yes);
        if (__sync_add_and_fetch(&s->workers, 1) > SERVE_CONNS_MAX || !(w = malloc(sizeof *w))) {
            __sync_sub_and_fetch(&s->workers, 1);
            close(conn);
            continue;
        }
        w->s = s;
        w->conn = conn;
        if (pthread_create(&t, NULL, worker, w) != 0) {
            __sync_sub_and_fetch(&s->workers, 1);
            free(w);
            close(conn);
            continue;
        }
        pthread_detach(t);
    }
    return NULL;
}

/* ---- sessions ---- */

static void summarize(const session_t *s, const char *state) {
    memset(&g_last, 0, sizeof g_last);
    g_last.have = 1;
    snprintf(g_last.id, sizeof g_last.id, "%s", s->id);
    snprintf(g_last.state, sizeof g_last.state, "%s", s->failed ? "failed" : state);
    snprintf(g_last.err, sizeof g_last.err, "%s", s->err);
    g_last.covered = inst_coverage_bytes(&s->cov);
    g_last.total = s->size;
    g_last.requests = s->requests;
    g_last.reconnects = s->reconnects;
    g_last.port = s->port;
}

/* Ends a session nobody else can reach any more (detached from g_live). */
static void teardown(session_t *s) {
    int i;
    pthread_mutex_lock(&s->mu);
    s->running = 0;
    pthread_cond_broadcast(&s->cv);
    pthread_mutex_unlock(&s->mu);
    if (s->have_listener) pthread_join(s->listener, NULL);
    if (s->listen_fd >= 0) close(s->listen_fd);
    if (s->have_fetcher) pthread_join(s->fetcher, NULL);
    pthread_mutex_lock(&s->mu);
    for (i = 0; i < SERVE_CONNS_MAX; i++)
        if (s->conns[i] >= 0) shutdown(s->conns[i], SHUT_RDWR);
    pthread_cond_broadcast(&s->cv);
    pthread_mutex_unlock(&s->mu);
    for (i = 0; i < 500 && s->workers > 0; i++) nap_ms(10);
    if (s->fh) {
        if (s->fs.ops->close_read) s->fs.ops->close_read(&s->fs, s->fh);
        else s->fs.ops->close(&s->fs, s->fh);
        s->fh = NULL;
    }
    if (s->fs_close) s->fs_close(&s->fs);
    if (s->workers > 0) {
        /* a sender stuck in send(): freeing under it would crash the daemon */
        smbd_log("serve %s: %d connection(s) still busy at the end; kept", s->id, s->workers);
        return;
    }
    for (i = 0; i < (int)s->nslots; i++) free(s->slots[i].buf);
    free(s->slots);
    pthread_cond_destroy(&s->cv);
    pthread_mutex_destroy(&s->mu);
    free(s);
}

static int name_ok(const char *n) {
    size_t i, l = strlen(n);
    if (!l || l >= SERVE_NAME_MAX || n[0] == '.') return 0;
    for (i = 0; i < l; i++) {
        char c = n[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-'))
            return 0;
    }
    return 1;
}

int serve_start(xfs_t *fs, void (*fs_close)(xfs_t *), const char *path, const char *name, const char *tag,
                const serve_opts_t *opts, serve_info_t *out) {
    session_t *s, *old;
    xstat_t st;
    uint8_t rnd[8];
    int rc, i;
    if (!name_ok(name) || strlen(path) >= SMBP_PATH_MAX) {
        if (fs_close) fs_close(fs);
        return XE_BAD_REQUEST;
    }
    rc = fs->ops->stat(fs, path, &st);
    if (rc == 0 && st.kind != XK_FILE) rc = XE_IS_DIR;
    if (rc != 0) {
        if (fs_close) fs_close(fs);
        return rc;
    }
    s = calloc(1, sizeof *s);
    if (!s) {
        if (fs_close) fs_close(fs);
        return XE_NOMEM;
    }
    s->fs = *fs;
    s->fs_close = fs_close;
    s->listen_fd = -1;
    snprintf(s->path, sizeof s->path, "%s", path);
    snprintf(s->name, sizeof s->name, "%s", name);
    snprintf(s->tag, sizeof s->tag, "%s", tag ? tag : "");
    if (opts) s->opts = *opts;
    if (!s->opts.block) s->opts.block = SERVE_BLOCK;
    if (!s->opts.cache_bytes) s->opts.cache_bytes = SERVE_CACHE_BYTES;
    if (!s->opts.done_idle_s) s->opts.done_idle_s = SERVE_DONE_IDLE_S;
    if (!s->opts.stall_s) s->opts.stall_s = SERVE_STALL_S;
    if (!s->opts.retry_s) s->opts.retry_s = SERVE_RETRY_S;
    if (!s->opts.backoff_ms) s->opts.backoff_ms = default_backoff;
    s->block = s->opts.block;
    s->size = st.size;
    s->nblocks = (st.size + s->block - 1) / s->block;
    s->nslots = s->opts.cache_bytes / s->block;
    if (s->nslots < SERVE_TAIL_BLOCKS + 3) s->nslots = SERVE_TAIL_BLOCKS + 3;
    s->slots = calloc(s->nslots, sizeof *s->slots);
    pthread_mutex_init(&s->mu, NULL);
    pthread_cond_init(&s->cv, NULL);
    inst_coverage_reset(&s->cov);
    for (i = 0; i < SERVE_CONNS_MAX; i++) s->conns[i] = -1;
    arc4random_buf(rnd, sizeof rnd);
    for (i = 0; i < 8; i++) snprintf(s->id + 2 * i, 3, "%02x", rnd[i]);
    s->last_req = mono_s();
    s->running = 1;
    if (!s->slots) {
        teardown(s);
        return XE_NOMEM;
    }
    rc = s->fs.ops->open_read(&s->fs, s->path, &s->fh);
    if (rc != 0) {
        s->fh = NULL;
        teardown(s);
        return rc;
    }
    /* The last block, read now: Sony reads the end of a package first, and a server that cannot
     * read from the middle (no FTP REST, no HTTP Range) says so here, before Sony is handed the
     * package, so the helper can copy it in instead. The block stays in the cache. */
    if (s->size) {
        int64_t last = (int64_t)(s->nblocks - 1);
        slot_t *x = claim_locked(s, last); /* no thread runs yet: nothing to lock against */
        uint32_t len = block_len(s, last);
        if (!x) {
            teardown(s);
            return XE_NOMEM;
        }
        rc = read_block(s, last, x->buf, len);
        if (rc != 0) {
            smbd_log("serve: the end of %s could not be read (%d); not served", s->path, rc);
            x->state = SL_FREE;
            teardown(s);
            return rc;
        }
        x->len = len;
        x->state = SL_READY;
        x->used = mono_s();
    }
    s->listen_fd = listen_loopback(&s->port);
    if (s->listen_fd < 0) {
        teardown(s);
        return XE_IO;
    }
    if (pthread_create(&s->fetcher, NULL, fetcher, s) != 0) {
        teardown(s);
        return XE_NOMEM;
    }
    s->have_fetcher = 1;
    if (pthread_create(&s->listener, NULL, listener, s) != 0) {
        teardown(s);
        return XE_NOMEM;
    }
    s->have_listener = 1;
    pthread_mutex_lock(&g_mu);
    old = g_live;
    if (old) summarize(old, "ended");
    g_live = s;
    pthread_mutex_unlock(&g_mu);
    if (old) teardown(old);
    snprintf(out->id, sizeof out->id, "%s", s->id);
    out->port = s->port;
    out->size = s->size;
    smbd_log("serve %s: %llu bytes on 127.0.0.1:%u", s->id, (unsigned long long)s->size, (unsigned)s->port);
    return 0;
}

static void status_of(session_t *s, sj_buf_t *b) {
    uint64_t covered;
    double idle;
    int waiting = 0;
    unsigned i;
    pthread_mutex_lock(&s->mu);
    covered = inst_coverage_bytes(&s->cov);
    idle = mono_s() - s->last_req;
    for (i = 0; i < s->nslots; i++) waiting += s->slots[i].waiters;
    sj_raw(b, "{");
    sj_kv_str(b, 0, "id", s->id);
    sj_kv_str(b, 1, "kind", "serve");
    sj_kv_str(b, 1, "state", s->failed ? "failed" : "serving");
    sj_kv_str(b, 1, "error", s->err);
    sj_kv_str(b, 1, "name", s->name);
    sj_fmt(b, ",\"covered\":%llu,\"total\":%llu,\"requests\":%llu,\"reconnects\":%llu,\"idle_s\":%lld,\"waiting\":%d,\"port\":%u}",
           (unsigned long long)covered, (unsigned long long)s->size, (unsigned long long)s->requests,
           (unsigned long long)s->reconnects, (long long)idle, waiting, (unsigned)s->port);
    pthread_mutex_unlock(&s->mu);
}

/* The live session ended when its time is up. The caller holds g_mu; the session to tear down
 * (outside it) is returned. */
static session_t *expire_locked(void) {
    session_t *s = g_live;
    double idle;
    int complete, failed;
    if (!s) return NULL;
    pthread_mutex_lock(&s->mu);
    idle = mono_s() - s->last_req;
    complete = inst_coverage_complete(&s->cov, s->size);
    failed = s->failed;
    pthread_mutex_unlock(&s->mu);
    if (!failed && !(complete && idle >= s->opts.done_idle_s) && idle < s->opts.stall_s) return NULL;
    if (!failed && !complete) snprintf(s->err, sizeof s->err, "stalled");
    summarize(s, complete ? "ended" : "failed");
    g_live = NULL;
    smbd_log("serve %s: ended (%s)", s->id, g_last.state);
    return s;
}

int serve_status(const char *id, sj_buf_t *b) {
    int rc = XE_NOT_FOUND;
    session_t *gone;
    pthread_mutex_lock(&g_mu);
    gone = expire_locked();
    if (g_live && !strcmp(g_live->id, id)) {
        status_of(g_live, b);
        rc = 0;
    } else if (g_last.have && !strcmp(g_last.id, id)) {
        sj_raw(b, "{");
        sj_kv_str(b, 0, "id", g_last.id);
        sj_kv_str(b, 1, "kind", "serve");
        sj_kv_str(b, 1, "state", g_last.state);
        sj_kv_str(b, 1, "error", g_last.err);
        sj_fmt(b, ",\"covered\":%llu,\"total\":%llu,\"requests\":%llu,\"reconnects\":%llu,\"port\":%u}",
               (unsigned long long)g_last.covered, (unsigned long long)g_last.total, (unsigned long long)g_last.requests,
               (unsigned long long)g_last.reconnects, (unsigned)g_last.port);
        rc = 0;
    }
    pthread_mutex_unlock(&g_mu);
    if (gone) teardown(gone);
    return rc;
}

int serve_stop(const char *id) {
    session_t *s = NULL;
    pthread_mutex_lock(&g_mu);
    if (g_live && !strcmp(g_live->id, id)) {
        s = g_live;
        summarize(s, inst_coverage_complete(&s->cov, s->size) ? "ended" : "stopped");
        g_live = NULL;
    }
    pthread_mutex_unlock(&g_mu);
    if (!s) return XE_NOT_FOUND;
    teardown(s);
    return 0;
}

int serve_active(void) {
    session_t *gone;
    int live;
    pthread_mutex_lock(&g_mu);
    gone = expire_locked();
    live = g_live != NULL;
    pthread_mutex_unlock(&g_mu);
    if (gone) teardown(gone);
    return live;
}

int serve_busy_on(const char *tag) {
    int busy = 0;
    pthread_mutex_lock(&g_mu);
    if (g_live && tag && !strcmp(g_live->tag, tag)) {
        pthread_mutex_lock(&g_live->mu);
        busy = !g_live->failed && !inst_coverage_complete(&g_live->cov, g_live->size);
        pthread_mutex_unlock(&g_live->mu);
    }
    pthread_mutex_unlock(&g_mu);
    return busy;
}

int serve_list(sj_buf_t *b) {
    int any = 0;
    pthread_mutex_lock(&g_mu);
    if (g_live) {
        status_of(g_live, b);
        any = 1;
    }
    pthread_mutex_unlock(&g_mu);
    return any;
}

void serve_stop_all(void) {
    session_t *s;
    pthread_mutex_lock(&g_mu);
    s = g_live;
    if (s) summarize(s, "stopped");
    g_live = NULL;
    pthread_mutex_unlock(&g_mu);
    if (s) teardown(s);
}
