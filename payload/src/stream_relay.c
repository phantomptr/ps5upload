/* Stream & Install through the USB Ethernet adapter (#986, EXPERIMENTAL): the helper's relay. The
 * design is in stream_relay.h. One mutex (g_mu) guards every relay field and one condition variable
 * (r->cv) wakes whoever waits on the cache; no socket call is ever made under the mutex. A slot's
 * bytes are written only by the one fetcher that holds it FETCHING and read only by installer
 * connections that pin it READY, so its data is never touched under the lock either.
 *
 * Plain POSIX so the self-test runs it on the host as it is. */
#include "stream_relay.h"

#include "../installer/http_range.h"
#include "../smb/smbd_json.h"
#include "usbnet_proto.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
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

#define LOG_EVERY_MS 10000
#define WAIT_MS_DEFAULT 60000   /* an installer request waits this long for one chunk */
#define GRACE_MS_DEFAULT 2000   /* the lanes may all be down this long before the fallback starts */
#define LANE_IO_MS_DEFAULT 10000 /* a lane that takes longer than this for one chunk is dead */
#define HTTP_IDLE_MS 60000      /* a kept-alive installer connection with no request */
#define HELLO_MS 5000
/* Lane connections still in their hello (token not yet checked). Each holds a thread for up to HELLO_MS;
 * past this many, new ones are closed at once so a silent flood cannot pile up threads. */
#define LANE_PENDING_MAX (SRELAY_LANES_MAX + 8)
#define FB_CONNECT_MS 3000
#define TRIES_MAX 6
#define REQ_MAX 8192
#define HEAD_MAX 4096           /* an engine response head */
#define PASS_BUF 16384          /* one pass-through copy */
#define TICK_MS 200
#define THREAD_STACK (256 * 1024)
#define HEADS 8 /* places the installer reads at (its connections, and its reads elsewhere) */
#define DIAG_LOG 48 /* #986: installer requests and unread evictions kept for the summary */
#define FIXED_LAST_MODIFIED ((time_t)1700000000) /* a fixed validator in the past, as the engine's */

_Static_assert(SRELAY_LANE_PORT == USBNET_RELAY_PORT, "the adapter forwards the relay lane's port");

enum { SL_FREE = 0, SL_WANTED, SL_FETCHING, SL_READY, SL_FAILED };
enum { PATH_LANE = 0, PATH_FB = 1 };

typedef struct {
    int64_t chunk;
    int state, pins, waiters, used, prefetch, tries;
    uint32_t len;
    uint64_t stamp;
    uint64_t want; /* range-ahead: the installer request (its tag) that asked for it; 0 none */
    uint8_t *data;
} slot_t;

typedef struct {
    uint64_t bytes, fetches, busy_ms;
    int inflight;
    long long busy_since;
} path_stat_t;

typedef struct relay {
    char id[17];
    uint8_t token[SRELAY_TOKEN_BYTES];
    char name[160];
    uint64_t size, nchunks;
    char fb_host[16];
    uint16_t fb_port;
    char fb_path[512]; /* the package's path on the engine; its directory is the pass-through base */
    int lane_only;
    unsigned readahead, cache_mb;
    /* #986 range-ahead: on (1) unless relay_start turned it off; it turns itself off after a chunk
     * failed or an installer request timed out. Tags of installer requests, chunks it asked for,
     * chunks given back unfetched when a request ended early, requests whose installer went away. */
    int range_ahead;
    uint64_t req_serial, ranged, range_cancelled, inst_gone;
    uint16_t http_port, lane_port;
    int http_fd, lane_fd;
    /* cache */
    slot_t *slots;
    unsigned nslots;
    uint64_t clock;
    int64_t hi;
    /* #986: where the installer is reading. A head moves with the reads that go on from it; one
     * that no read moved for `readahead` chunk reads is left behind, and the read-ahead past it no
     * longer counts. */
    struct {
        int64_t at;
        uint64_t seen;
    } heads[HEADS];
    uint64_t reads;
    /* lanes */
    int lane_fds[SRELAY_LANES_MAX];
    int lanes_live, lanes_ever, lane_drops;
    int lanes_pending; /* accepted lane connections whose hello is not checked yet (g_mu) */
    long long down_since; /* when the last lane went (or the relay started without one); 0 while one is live */
    /* fallback */
    int fb_fds[SRELAY_FALLBACK_CONNS];
    int fb_workers, fb_starts, fb_active;
    /* installer connections */
    int conns[SRELAY_HTTP_CONNS_MAX];
    int nconns;
    /* figures */
    path_stat_t path[2];
    uint64_t inst_requests, inst_bytes, hits, misses, waits, prefetched, evicted_unused, refetches, timeouts,
        truncated, passthrough, failed;
    /* #986, Stream & Install over the adapter: what the installer's reads look like and where the
     * time goes. Requests that started where an earlier one ended (seq) or not (jumps), the most
     * installer connections at once, the time the installer waited for a chunk, the time lanes
     * waited for work, and requests sent while an earlier one on the same lane was unanswered. */
    uint64_t inst_seq, inst_jumps, inst_wait_ms, lane_idle_ms, lane_pipelined;
    /* #986: chunks that crossed the lanes (or the fallback) more than once, and their bytes; split by
     * why the earlier copy left the cache: thrown away unread, or thrown away after it was read and
     * then read again. Two bits a chunk (fetched once, last copy thrown away unread); NULL when the
     * bitmaps could not be had (the figures then stay 0). */
    uint64_t refetched, refetched_bytes, refetched_unread, refetched_read;
    uint8_t *fetched_map, *dropped_map;
    /* #986: the first installer requests (ms since start, first and last chunk) and the first
     * fetched-ahead chunks thrown away unread (the chunk, the chunk that took its slot, demand or
     * read-ahead, and whether a request still wanted it), for the summary. */
    struct { uint32_t ms; int32_t first, last; } rq_log[DIAG_LOG];
    unsigned rq_n;
    struct { uint32_t ms; int32_t victim, taker; uint8_t demand, wanted; } ev_log[DIAG_LOG];
    unsigned ev_n;
    uint64_t recent_end[8];
    unsigned recent_next;
    int conns_max;
    srelay_ranges_t covered;
    long long started_ms, last_touch_ms, last_log_ms;
    volatile int stopping;
    int refs;
    pthread_cond_t cv;
} relay_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static relay_t *g_r;
static int g_paused;
static uint16_t g_http_port = SRELAY_HTTP_PORT, g_lane_port = SRELAY_LANE_PORT;
static unsigned g_wait_ms = WAIT_MS_DEFAULT, g_grace_ms = GRACE_MS_DEFAULT, g_lane_io_ms = LANE_IO_MS_DEFAULT;

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...) {
    char line[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line, sizeof line, fmt, ap);
    va_end(ap);
    fprintf(stderr, "[relay] %s\n", line);
}

/* ---- pure parts ---- */

void srelay_put_le32(uint8_t *p, uint32_t v) {
    for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i));
}
void srelay_put_le64(uint8_t *p, uint64_t v) {
    for (int i = 0; i < 8; i++) p[i] = (uint8_t)(v >> (8 * i));
}
uint32_t srelay_le32(const uint8_t *p) {
    uint32_t v = 0;
    for (int i = 3; i >= 0; i--) v = (v << 8) | p[i];
    return v;
}
uint64_t srelay_le64(const uint8_t *p) {
    uint64_t v = 0;
    for (int i = 7; i >= 0; i--) v = (v << 8) | p[i];
    return v;
}

int srelay_parse_url(const char *url, char host[16], uint16_t *port, char *path, size_t path_cap) {
    const char *p, *colon, *slash;
    size_t hl;
    unsigned long pn;
    char *end;
    struct in_addr a;
    if (!url || strncmp(url, "http://", 7)) return 0;
    p = url + 7;
    slash = strchr(p, '/');
    if (!slash) return 0;
    colon = memchr(p, ':', (size_t)(slash - p));
    hl = (size_t)((colon ? colon : slash) - p);
    if (hl == 0 || hl > 15) return 0;
    memcpy(host, p, hl);
    host[hl] = '\0';
    if (inet_pton(AF_INET, host, &a) != 1) return 0;
    if (colon) {
        if (colon + 1 == slash) return 0;
        errno = 0;
        pn = strtoul(colon + 1, &end, 10);
        if (errno || end != slash || pn == 0 || pn > 65535) return 0;
        *port = (uint16_t)pn;
    } else {
        *port = 80;
    }
    if (strlen(slash) >= path_cap) return 0;
    for (const char *q = slash; *q; q++)
        if ((unsigned char)*q <= 0x20 || (unsigned char)*q >= 0x7f) return 0;
    strcpy(path, slash);
    return 1;
}

void srelay_ranges_add(srelay_ranges_t *r, uint64_t start, uint64_t end) {
    size_t i, j, k;
    if (end < start) return;
    /* first range that ends at or after start-1 (touching counts) */
    for (i = 0; i < r->n && r->end[i] + 1 < start && r->end[i] != UINT64_MAX; i++) {
    }
    if (i < r->n && r->start[i] <= (end == UINT64_MAX ? end : end + 1)) {
        /* merge with i and every following range it reaches */
        uint64_t s = r->start[i] < start ? r->start[i] : start;
        uint64_t e = r->end[i] > end ? r->end[i] : end;
        for (j = i + 1; j < r->n && r->start[j] <= (e == UINT64_MAX ? e : e + 1); j++)
            if (r->end[j] > e) e = r->end[j];
        r->start[i] = s;
        r->end[i] = e;
        k = j - (i + 1);
        if (k) {
            memmove(&r->start[i + 1], &r->start[j], (r->n - j) * sizeof r->start[0]);
            memmove(&r->end[i + 1], &r->end[j], (r->n - j) * sizeof r->end[0]);
            r->n -= k;
        }
        return;
    }
    if (r->n >= SRELAY_RANGES_MAX) {
        r->lost++;
        return;
    }
    memmove(&r->start[i + 1], &r->start[i], (r->n - i) * sizeof r->start[0]);
    memmove(&r->end[i + 1], &r->end[i], (r->n - i) * sizeof r->end[0]);
    r->start[i] = start;
    r->end[i] = end;
    r->n++;
}

int srelay_ranges_has(const srelay_ranges_t *r, uint64_t start, uint64_t end) {
    size_t lo = 0, hi = r->n;
    if (end < start) return 1;
    /* the last range that starts at or before `start` (they are sorted and never touch) */
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (r->start[mid] <= start) lo = mid + 1;
        else hi = mid;
    }
    return lo > 0 && r->end[lo - 1] >= end;
}

uint64_t srelay_ranges_bytes(const srelay_ranges_t *r) {
    uint64_t t = 0;
    for (size_t i = 0; i < r->n; i++) t += r->end[i] - r->start[i] + 1;
    return t;
}

uint64_t srelay_range_chunks(uint64_t start, uint64_t end, uint64_t size, int64_t *c0, int64_t *c1) {
    *c0 = 0;
    *c1 = -1;
    if (size == 0 || start >= size || end < start) return 0;
    if (end >= size) end = size - 1;
    *c0 = (int64_t)(start / SRELAY_CHUNK);
    *c1 = (int64_t)(end / SRELAY_CHUNK);
    return (uint64_t)(*c1 - *c0) + 1;
}

unsigned srelay_range_budget(unsigned nslots) {
    return nslots > 16 ? nslots - 8 : nslots / 2;
}

/* ---- sockets ---- */

static void no_sigpipe(int fd) {
#ifdef SO_NOSIGPIPE
    int one = 1;
    (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#else
    (void)fd;
#endif
}

/* Waits for `events` on fd in short slices, so a stopping relay is noticed. 1 ready, 0 timed out or
 * stopping, -1 error. */
static int wait_fd(relay_t *r, int fd, short events, int ms) {
    long long until = now_ms() + ms;
    for (;;) {
        struct pollfd p = {fd, events, 0};
        long long left = until - now_ms();
        int n;
        if (r->stopping || left <= 0) return 0;
        n = poll(&p, 1, left < TICK_MS ? (int)left : TICK_MS);
        if (n > 0) return (p.revents & (POLLERR | POLLNVAL)) && !(p.revents & (events | POLLHUP)) ? -1 : 1;
        if (n < 0 && errno != EINTR) return -1;
    }
}

static int send_all(relay_t *r, int fd, const void *b, size_t len, int ms) {
    const uint8_t *p = b;
    while (len) {
        ssize_t n;
        if (wait_fd(r, fd, POLLOUT, ms) != 1) return -1;
        n = send(fd, p, len, MSG_NOSIGNAL);
        if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (n <= 0) return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

/* Exactly len bytes, or -1 (closed, timed out, stopping). */
static int recv_all(relay_t *r, int fd, void *b, size_t len, int ms) {
    uint8_t *p = b;
    while (len) {
        ssize_t n;
        if (wait_fd(r, fd, POLLIN, ms) != 1) return -1;
        n = recv(fd, p, len, 0);
        if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (n <= 0) return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

static int listen_loopback(uint16_t port, uint16_t *bound) {
    struct sockaddr_in a;
    socklen_t al = sizeof a;
    int one = 1, fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(fd, (struct sockaddr *)&a, sizeof a) != 0 || listen(fd, 32) != 0 ||
        getsockname(fd, (struct sockaddr *)&a, &al) != 0) {
        close(fd);
        return -1;
    }
    *bound = ntohs(a.sin_port);
    return fd;
}

static int connect_to(relay_t *r, const char *host, uint16_t port, int ms) {
    struct sockaddr_in a;
    int fd = socket(AF_INET, SOCK_STREAM, 0), fl, err = 0, one = 1;
    socklen_t el = sizeof err;
    if (fd < 0) return -1;
    no_sigpipe(fd);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    if (inet_pton(AF_INET, host, &a.sin_addr) != 1) {
        close(fd);
        return -1;
    }
    fl = fcntl(fd, F_GETFL, 0);
    (void)fcntl(fd, F_SETFL, fl | O_NONBLOCK);
    if (connect(fd, (struct sockaddr *)&a, sizeof a) != 0) {
        if (errno != EINPROGRESS || wait_fd(r, fd, POLLOUT, ms) != 1 ||
            getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &el) != 0 || err) {
            close(fd);
            return -1;
        }
    }
    (void)fcntl(fd, F_SETFL, fl);
    (void)setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    return fd;
}

/* ---- threads and the relay's lifetime ---- */

/* Takes a reference for a new thread (g_mu held). */
static int spawn(relay_t *r, void *(*fn)(void *), void *arg) {
    pthread_t t;
    pthread_attr_t at;
    int rc;
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, THREAD_STACK);
    pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
    r->refs++;
    rc = pthread_create(&t, &at, fn, arg);
    pthread_attr_destroy(&at);
    if (rc != 0) r->refs--;
    return rc;
}

static void put_ref(relay_t *r) {
    pthread_mutex_lock(&g_mu);
    r->refs--;
    pthread_cond_broadcast(&r->cv);
    pthread_mutex_unlock(&g_mu);
}

static void path_begin(relay_t *r, int p) {
    if (r->path[p].inflight++ == 0) r->path[p].busy_since = now_ms();
}
static void path_end(relay_t *r, int p, uint64_t bytes) {
    r->path[p].bytes += bytes;
    if (bytes) r->path[p].fetches++;
    if (--r->path[p].inflight == 0) r->path[p].busy_ms += (uint64_t)(now_ms() - r->path[p].busy_since);
}
static double path_mbps(const relay_t *r, int p) {
    uint64_t ms = r->path[p].busy_ms;
    if (r->path[p].inflight) ms += (uint64_t)(now_ms() - r->path[p].busy_since);
    return ms ? (double)r->path[p].bytes / 1e6 / ((double)ms / 1000.0) : 0.0;
}

/* Shuts every socket of the relay so each thread's next wait returns (g_mu held). */
static void shut_all_locked(relay_t *r) {
    int i;
    r->stopping = 1;
    for (i = 0; i < SRELAY_LANES_MAX; i++)
        if (r->lane_fds[i] >= 0) shutdown(r->lane_fds[i], SHUT_RDWR);
    for (i = 0; i < SRELAY_FALLBACK_CONNS; i++)
        if (r->fb_fds[i] >= 0) shutdown(r->fb_fds[i], SHUT_RDWR);
    for (i = 0; i < SRELAY_HTTP_CONNS_MAX; i++)
        if (r->conns[i] >= 0) shutdown(r->conns[i], SHUT_RDWR);
    pthread_cond_broadcast(&r->cv);
}

/* Chunk c lies in the read-ahead of a place the installer is still reading at (#986). The PS5's
 * installer reads a little at a few places near the package's end before it reads front to back;
 * the read-ahead past those reads waits unread until the end of the install. In 13.0.22 it held the
 * whole read-ahead budget all that time ("prefetch depth 16" all through the tester's install), so
 * nothing else was read ahead and every chunk was fetched on demand (54 MB/s). */
static int live_locked(const relay_t *r, int64_t c) {
    for (unsigned i = 0; i < HEADS; i++)
        if (r->heads[i].at >= 0 && r->reads - r->heads[i].seen <= r->readahead && c > r->heads[i].at &&
            c <= r->heads[i].at + (int64_t)r->readahead)
            return 1;
    return 0;
}

/* The installer read chunk c: the head it moves on from (a read at or up to `readahead` chunks
 * past it), or else the head left behind longest starts over at c. */
static void head_locked(relay_t *r, int64_t c) {
    unsigned pick = 0;
    r->reads++;
    for (unsigned i = 0; i < HEADS; i++)
        if (r->heads[i].at >= 0 && c >= r->heads[i].at && c <= r->heads[i].at + (int64_t)r->readahead + 1) {
            r->heads[i].at = c;
            r->heads[i].seen = r->reads;
            return;
        }
    for (unsigned i = 1; i < HEADS; i++)
        if (r->heads[i].seen < r->heads[pick].seen) pick = i;
    r->heads[pick].at = c;
    r->heads[pick].seen = r->reads;
}

/* Read-ahead not read yet that a live head reads toward: what the read-ahead budget counts. */
static unsigned depth_locked(const relay_t *r) {
    unsigned d = 0;
    for (unsigned i = 0; i < r->nslots; i++)
        if (r->slots[i].prefetch && !r->slots[i].want && !r->slots[i].used && r->slots[i].state != SL_FREE &&
            r->slots[i].state != SL_FAILED && live_locked(r, r->slots[i].chunk))
            d++;
    return d;
}

/* Chunks installer requests asked for ahead (range-ahead) and have not read yet. */
static unsigned range_depth_locked(const relay_t *r) {
    unsigned d = 0;
    for (unsigned i = 0; i < r->nslots; i++)
        if (r->slots[i].want && !r->slots[i].used && r->slots[i].state != SL_FREE && r->slots[i].state != SL_FAILED) d++;
    return d;
}

/* Chunks asked for and not in yet (wanted or on their way): 0 once every fetch has settled. */
static unsigned pending_locked(const relay_t *r) {
    unsigned n = 0;
    for (unsigned i = 0; i < r->nslots; i++)
        if (r->slots[i].state == SL_WANTED || r->slots[i].state == SL_FETCHING) n++;
    return n;
}

/* The diagnostics above, as two lines (empty ones are left out). */
static void diag_locked(relay_t *r) {
    char line[DIAG_LOG * 28 + 64];
    size_t n = 0;
    if (r->rq_n) {
        n = (size_t)snprintf(line, sizeof line, "%s: first installer requests (ms first-last):", r->id);
        for (unsigned i = 0; i < r->rq_n && n < sizeof line; i++)
            n += (size_t)snprintf(line + n, sizeof line - n, " %u:%d-%d", r->rq_log[i].ms, r->rq_log[i].first,
                                  r->rq_log[i].last);
        say("%s", line);
    }
    if (r->ev_n) {
        n = (size_t)snprintf(line, sizeof line, "%s: first unread chunks thrown away (ms chunk<-taker):", r->id);
        for (unsigned i = 0; i < r->ev_n && n < sizeof line; i++)
            n += (size_t)snprintf(line + n, sizeof line - n, " %u:%d<-%d%s%s", r->ev_log[i].ms, r->ev_log[i].victim,
                                  r->ev_log[i].taker, r->ev_log[i].demand ? "d" : "a", r->ev_log[i].wanted ? "w" : "");
        say("%s", line);
    }
}

static void summary_locked(relay_t *r, const char *why) {
    diag_locked(r);
    say("%s %s: installer %" PRIu64 " requests, %" PRIu64 " MB read (%" PRIu64 " MB distinct of %" PRIu64
        " MB); lanes %" PRIu64 " MB at %.1f MB/s (%d connected, %d drops); console network %" PRIu64
        " MB at %.1f MB/s (%d fallbacks); cache %u MB: %" PRIu64 " hits, %" PRIu64 " misses, %" PRIu64
        " prefetched, %" PRIu64 " evicted unread, %" PRIu64 " retried; fetched again %" PRIu64 " chunks, %" PRIu64
        " MB (%" PRIu64 " thrown away unread, %" PRIu64 " read before); %" PRIu64 " timeouts, %" PRIu64 " truncated; "
        "%" PRIu64 " sequential / %" PRIu64 " jumps, at most %d connections, waited %" PRIu64 " ms for chunks; "
        "range-ahead %s: %" PRIu64 " chunks asked, %" PRIu64 " given back, %" PRIu64 " requests ended early",
        r->id, why, r->inst_requests, r->inst_bytes / 1000000, srelay_ranges_bytes(&r->covered) / 1000000,
        r->size / 1000000, r->path[PATH_LANE].bytes / 1000000, path_mbps(r, PATH_LANE), r->lanes_ever, r->lane_drops,
        r->path[PATH_FB].bytes / 1000000, path_mbps(r, PATH_FB), r->fb_starts, r->cache_mb, r->hits, r->misses,
        r->prefetched, r->evicted_unused, r->refetches, r->refetched, r->refetched_bytes / 1000000, r->refetched_unread,
        r->refetched_read, r->timeouts, r->truncated, r->inst_seq, r->inst_jumps, r->conns_max, r->inst_wait_ms,
        r->range_ahead ? "on" : "off", r->ranged, r->range_cancelled, r->inst_gone);
}

/* Ends the current relay (any thread but its own). Waits a bounded time for its threads; a relay
 * whose threads did not all leave is not freed (a leak beats a use after free). */
static void end_relay(relay_t *r, const char *why) {
    long long until;
    pthread_mutex_lock(&g_mu);
    if (g_r == r) g_r = NULL;
    summary_locked(r, why);
    shut_all_locked(r);
    until = now_ms() + 8000;
    while (r->refs > 0 && now_ms() < until) {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_nsec += 50 * 1000000L;
        if (ts.tv_nsec >= 1000000000L) {
            ts.tv_sec++;
            ts.tv_nsec -= 1000000000L;
        }
        pthread_cond_timedwait(&r->cv, &g_mu, &ts);
    }
    if (r->refs > 0) {
        say("%s: %d thread(s) did not leave; its memory is kept", r->id, r->refs);
        pthread_mutex_unlock(&g_mu);
        return;
    }
    pthread_mutex_unlock(&g_mu);
    if (r->http_fd >= 0) close(r->http_fd);
    if (r->lane_fd >= 0) close(r->lane_fd);
    for (unsigned i = 0; i < r->nslots; i++) free(r->slots[i].data);
    free(r->slots);
    free(r->fetched_map);
    free(r->dropped_map);
    pthread_cond_destroy(&r->cv);
    free(r);
}

/* ---- the cache (g_mu held) ---- */

static int bit_get(const uint8_t *m, int64_t c) {
    return m && c >= 0 ? (m[c >> 3] >> (c & 7)) & 1 : 0;
}
static void bit_put(uint8_t *m, int64_t c, int v) {
    if (!m || c < 0) return;
    if (v) m[c >> 3] |= (uint8_t)(1u << (c & 7));
    else m[c >> 3] &= (uint8_t)~(1u << (c & 7));
}

static slot_t *find_locked(relay_t *r, int64_t c) {
    for (unsigned i = 0; i < r->nslots; i++)
        if (r->slots[i].state != SL_FREE && r->slots[i].chunk == c) return &r->slots[i];
    return NULL;
}

/* The installer has read every byte of chunk c already (#986): read-ahead does not fetch it again,
 * and its slot is the first one given up. A chunk two requests share (the installer's requests do
 * not end on chunk boundaries) is read in part by the first and stays until the second has read
 * the rest. */
static int read_whole_locked(const relay_t *r, int64_t c) {
    uint64_t off = (uint64_t)c * SRELAY_CHUNK, left = r->size - off;
    return srelay_ranges_has(&r->covered, off, off + (left < SRELAY_CHUNK ? left : SRELAY_CHUNK) - 1);
}

/* How readily an idle slot is given up: 0 read whole already (or failed); 1 not read whole, asked
 * for by no request, read toward by no live head and untouched for STALE_TICKS cache events: what
 * a reader left behind (a jump; reads near the package's end before the rest, #986); 2 everything
 * else: data fetched for a reader and not all read yet. */
#define STALE_TICKS(r) (8ull * (r)->nslots)
static int keep_rank(const relay_t *r, const slot_t *s) {
    if (s->state == SL_FAILED || read_whole_locked(r, s->chunk)) return 0;
    if (s->want || live_locked(r, s->chunk) || r->clock - s->stamp <= STALE_TICKS(r)) return 2;
    return 1;
}

/* A slot for chunk c. Read-ahead (demand 0) takes only a free slot, one read whole, or one a reader
 * left behind long ago: it never pushes out data fetched for a reader that has not read it yet, so
 * it runs only as far ahead as the cache has room for (#986: up to 13.1.8 it also took read-ahead
 * that no head was reading toward right now, which was often still to be read: the installer's
 * other connection, or the second half of a chunk two requests share; 7.5 GB of a 64.6 GB install
 * crossed the adapter twice; it also fetched again chunks the installer had read whole already).
 * Demand may take any idle slot: read ones first, then what was left behind (oldest first), and
 * only then unread data, the one asked for last (it is needed last). NULL when nothing can be taken
 * now. */
static slot_t *claim_locked(relay_t *r, int64_t c, int demand) {
    slot_t *best = NULL;
    int best_rank = 0;
    for (unsigned i = 0; i < r->nslots && !best; i++)
        if (r->slots[i].state == SL_FREE) best = &r->slots[i];
    if (!best) {
        for (unsigned i = 0; i < r->nslots; i++) {
            slot_t *s = &r->slots[i];
            int rank;
            if (s->pins || s->waiters || (s->state != SL_READY && s->state != SL_FAILED)) continue;
            rank = keep_rank(r, s);
            if (!demand && rank == 2) continue;
            if (!best || rank < best_rank ||
                (rank == best_rank && (rank == 2 ? s->stamp > best->stamp : s->stamp < best->stamp)))
                best = s, best_rank = rank;
        }
    }
    if (!best) return NULL;
    if (best->state == SL_READY) bit_put(r->dropped_map, best->chunk, !best->used);
    if (best->state == SL_READY && best->prefetch && !best->used) {
        r->evicted_unused++;
        if (r->ev_n < DIAG_LOG) {
            r->ev_log[r->ev_n].ms = (uint32_t)(now_ms() - r->started_ms);
            r->ev_log[r->ev_n].victim = (int32_t)best->chunk;
            r->ev_log[r->ev_n].taker = (int32_t)c;
            r->ev_log[r->ev_n].demand = (uint8_t)(demand != 0);
            r->ev_log[r->ev_n].wanted = (uint8_t)(best->want != 0 || live_locked(r, best->chunk));
            r->ev_n++;
        }
    }
    best->chunk = c;
    best->state = SL_WANTED;
    best->used = 0;
    best->prefetch = !demand;
    best->want = 0;
    best->tries = 0;
    best->len = 0;
    best->stamp = ++r->clock;
    return best;
}

/* Read-ahead past chunk `from`, the one the installer just asked for: up to `readahead` chunks
 * after it, while fewer than `readahead` fetched-ahead chunks wait unread in all. It follows each
 * request, not the furthest chunk asked for: until 13.0.21 it ran past the highest chunk the
 * installer had touched, so one read near the package's end (the installer reads there early) left
 * nothing to read ahead for the rest of the install, every chunk was a miss fetched on demand, and
 * Stream & Install through the adapter ran at about 80 MB/s (#986). Several installer connections
 * reading in different places each get read-ahead. */
static void prefetch_locked(relay_t *r, int64_t from) {
    unsigned depth = depth_locked(r), limit = r->readahead;
    if (r->range_ahead) {
        /* the read-ahead past a request shares range-ahead's budget, the request's own chunks first */
        unsigned budget = srelay_range_budget(r->nslots), ranged = range_depth_locked(r);
        unsigned left = ranged < budget ? budget - ranged : 0;
        if (left < limit) limit = left;
    }
    for (unsigned k = 1; k <= r->readahead && depth < limit; k++) {
        int64_t c = from + (int64_t)k;
        slot_t *s;
        if (c < 0 || (uint64_t)c >= r->nchunks) break;
        if (find_locked(r, c) || read_whole_locked(r, c)) continue;
        s = claim_locked(r, c, 0);
        if (!s) break;
        r->prefetched++;
        depth++;
    }
    pthread_cond_broadcast(&r->cv);
}

/* Range-ahead (#986): the installer request tagged `tag` will read chunks [from, last]; ask for
 * every one not in the cache yet, while fewer than srelay_range_budget() chunks asked for ahead
 * wait unread. Read-ahead already on its way for one of them now belongs to the request. Takes only
 * the slots read-ahead may take, so it never pushes out data a reader still needs. Topped up as
 * the request is served (each chunk read gives back room). */
static void range_ahead_locked(relay_t *r, uint64_t tag, int64_t from, int64_t last) {
    unsigned budget, depth;
    if (!r->range_ahead || !tag || from > last) return;
    budget = srelay_range_budget(r->nslots);
    depth = range_depth_locked(r);
    for (int64_t c = from; c <= last && depth < budget; c++) {
        slot_t *s;
        if (c < 0 || (uint64_t)c >= r->nchunks) break;
        s = find_locked(r, c);
        if (s) {
            if (!s->want && !s->used && s->state != SL_FAILED) {
                s->want = tag;
                depth++;
            }
            continue;
        }
        s = claim_locked(r, c, 0);
        if (!s) break;
        s->want = tag;
        r->ranged++;
        depth++;
    }
    pthread_cond_broadcast(&r->cv);
}

/* The request tagged `tag` is over (served, or ended early): what it asked for and no fetcher has
 * taken yet is given back; what is on its way or in stays as ordinary read-ahead. */
static void range_drop_locked(relay_t *r, uint64_t tag) {
    for (unsigned i = 0; i < r->nslots; i++) {
        slot_t *s = &r->slots[i];
        if (!tag || s->want != tag) continue;
        s->want = 0;
        if (s->state == SL_WANTED && !s->waiters && !s->pins && !s->used) {
            s->state = SL_FREE;
            r->range_cancelled++;
        }
    }
    pthread_cond_broadcast(&r->cv);
}

/* Range-ahead turns itself off for this relay: the read-ahead before it takes over. */
static void range_off_locked(relay_t *r, const char *why) {
    if (!r->range_ahead) return;
    r->range_ahead = 0;
    say("%s: range-ahead off (%s): reading ahead as before", r->id, why);
}

static uint32_t chunk_len(const relay_t *r, int64_t c) {
    uint64_t off = (uint64_t)c * SRELAY_CHUNK;
    uint64_t left = r->size - off;
    return left < SRELAY_CHUNK ? (uint32_t)left : SRELAY_CHUNK;
}

/* How soon a wanted chunk is fetched: someone waits for it (2), an installer request asked for it
 * (1, range-ahead), read-ahead (0). */
static int urgency(const slot_t *s) {
    return s->waiters > 0 ? 2 : s->want ? 1 : 0;
}

/* Work for a fetcher: a chunk someone waits for, then one a request asked for, then read-ahead;
 * lowest first within each. Marks it FETCHING. NULL when there is none. */
static slot_t *work_locked(relay_t *r) {
    slot_t *best = NULL;
    for (unsigned i = 0; i < r->nslots; i++) {
        slot_t *s = &r->slots[i];
        if (s->state != SL_WANTED) continue;
        if (!best || urgency(s) > urgency(best) || (urgency(s) == urgency(best) && s->chunk < best->chunk)) best = s;
    }
    if (best) best->state = SL_FETCHING;
    return best;
}

static void fetched_locked(relay_t *r, slot_t *s, int ok, uint32_t len) {
    if (ok) {
        s->state = SL_READY;
        s->len = len;
        s->stamp = ++r->clock;
        if (bit_get(r->fetched_map, s->chunk)) {
            r->refetched++;
            r->refetched_bytes += len;
            if (bit_get(r->dropped_map, s->chunk)) r->refetched_unread++;
            else r->refetched_read++;
        }
        bit_put(r->fetched_map, s->chunk, 1);
    } else {
        s->tries++;
        r->refetches++;
        s->state = s->tries >= TRIES_MAX ? SL_FAILED : SL_WANTED;
        if (s->state == SL_FAILED) {
            r->failed++;
            range_off_locked(r, "a chunk could not be fetched");
        }
    }
    pthread_cond_broadcast(&r->cv);
}

static void abs_deadline(struct timespec *ts, int ms) {
    clock_gettime(CLOCK_REALTIME, ts);
    ts->tv_sec += ms / 1000;
    ts->tv_nsec += (long)(ms % 1000) * 1000000L;
    if (ts->tv_nsec >= 1000000000L) {
        ts->tv_sec++;
        ts->tv_nsec -= 1000000000L;
    }
}

/* The installer's connection `fd` closed (or broke) while it waited: nothing more it asked for is
 * worth fetching. A request it sent ahead on the same connection is not a close. Never under g_mu. */
static int peer_gone(int fd) {
    struct pollfd p = {fd, POLLIN, 0};
    char b;
    ssize_t n;
    if (fd < 0 || poll(&p, 1, 0) != 1) return 0;
    if (p.revents & (POLLERR | POLLNVAL)) return 1;
    if (!(p.revents & (POLLIN | POLLHUP))) return 0;
    n = recv(fd, &b, 1, MSG_PEEK | MSG_DONTWAIT);
    return n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR);
}

/* One wait on the cache (g_mu held, and held again on return). At most once a tick (*checked: when
 * it was last) the installer's connection is looked at, outside the lock: 1 when it went away. */
static int wait_tick(relay_t *r, int fd, long long *checked) {
    struct timespec ts;
    int gone;
    abs_deadline(&ts, TICK_MS);
    pthread_cond_timedwait(&r->cv, &g_mu, &ts);
    if (fd < 0 || r->stopping || now_ms() - *checked < TICK_MS) return 0;
    *checked = now_ms();
    pthread_mutex_unlock(&g_mu);
    gone = peer_gone(fd);
    pthread_mutex_lock(&g_mu);
    if (gone) r->inst_gone++;
    return gone;
}

/* The installer wants chunk c, on connection fd (-1: not looked at), for the request tagged `tag`
 * that reads on to chunk `last`: a pinned READY slot, or NULL (it timed out, failed, the
 * installer went away, or the relay ends). Asks for it, for the rest of the request (range-ahead)
 * and for the read-ahead past it. */
static slot_t *acquire(relay_t *r, int64_t c, int fd, uint64_t tag, int64_t last) {
    slot_t *s;
    long long until = now_ms() + g_wait_ms, checked = now_ms();
    int counted = 0, gone = 0;
    pthread_mutex_lock(&g_mu);
    r->last_touch_ms = now_ms();
    if (c > r->hi) r->hi = c;
    head_locked(r, c);
    for (;;) {
        if (r->stopping) break;
        s = find_locked(r, c);
        if (s && s->state == SL_READY) {
            if (!counted) r->hits++;
            s->pins++;
            s->used = 1;
            s->stamp = ++r->clock;
            range_ahead_locked(r, tag, c + 1, last);
            prefetch_locked(r, c);
            pthread_mutex_unlock(&g_mu);
            return s;
        }
        if (!counted) {
            r->misses++;
            counted = 1;
        }
        if (s && s->state == SL_FAILED) {
            /* It failed before this request came (read-ahead while the lanes were down): asked for
             * again now, once; a failure while this request waits ends it below. */
            if (s->waiters || s->pins) break;
            s->state = SL_FREE;
            s = NULL;
        }
        if (!s) s = claim_locked(r, c, 1);
        if (s) {
            long long waited = now_ms();
            s->waiters++;
            r->waits++;
            range_ahead_locked(r, tag, c + 1, last);
            prefetch_locked(r, c);
            while (!r->stopping && s->chunk == c && s->state != SL_READY && s->state != SL_FAILED && now_ms() < until &&
                   !gone)
                gone = wait_tick(r, fd, &checked);
            s->waiters--;
            r->inst_wait_ms += (uint64_t)(now_ms() - waited);
            if (s->chunk == c && s->state == SL_READY && !r->stopping) {
                s->pins++;
                s->used = 1;
                s->stamp = ++r->clock;
                pthread_mutex_unlock(&g_mu);
                return s;
            }
            if (s->chunk == c && s->state == SL_FAILED) {
                if (!s->waiters && !s->pins) s->state = SL_FREE;
                break;
            }
        } else {
            /* every slot is in use: wait for one to come free */
            gone = wait_tick(r, fd, &checked);
        }
        if (gone) break;
        if (now_ms() >= until) {
            r->timeouts++;
            range_off_locked(r, "the installer waited too long for a chunk");
            break;
        }
    }
    pthread_mutex_unlock(&g_mu);
    return NULL;
}

static void release(relay_t *r, slot_t *s) {
    pthread_mutex_lock(&g_mu);
    s->pins--;
    pthread_cond_broadcast(&r->cv);
    pthread_mutex_unlock(&g_mu);
}

/* ---- lanes: the engine dials in over the adapter ---- */

typedef struct {
    relay_t *r;
    int fd;
} conn_arg_t;

/* A chunk request goes out (lane_ask) and its answer is read later (lane_take): a lane keeps up to
 * SRELAY_LANE_PIPE requests unanswered, so the engine has the next one before it finishes the
 * last and the link never idles for a round trip between chunks. The engine answers a lane's
 * requests one by one, in order (every engine so far does), so nothing changes in the frames. */
static int lane_ask(relay_t *r, int fd, const slot_t *s, uint32_t id) {
    uint8_t h[SRELAY_LANE_HDR];
    memset(h, 0, sizeof h);
    memcpy(h, "SRQ1", 4);
    srelay_put_le32(h + 4, id);
    srelay_put_le64(h + 8, (uint64_t)s->chunk * SRELAY_CHUNK);
    srelay_put_le32(h + 16, chunk_len(r, s->chunk));
    return send_all(r, fd, h, sizeof h, (int)g_lane_io_ms) != 0 ? -1 : 0;
}

static int lane_take(relay_t *r, int fd, slot_t *s, uint32_t id, uint32_t *got) {
    uint8_t h[SRELAY_LANE_HDR];
    uint64_t off = (uint64_t)s->chunk * SRELAY_CHUNK;
    uint32_t want = chunk_len(r, s->chunk), len;
    if (recv_all(r, fd, h, sizeof h, (int)g_lane_io_ms) != 0) return -1;
    len = srelay_le32(h + 16);
    if (memcmp(h, "SRP1", 4) || srelay_le32(h + 4) != id || srelay_le64(h + 8) != off) return -1; /* out of step */
    if (srelay_le32(h + 20) != 0) {
        if (len) return -1;
        return -2; /* the engine could not read it: the lane is fine */
    }
    if (len != want) return -1;
    if (recv_all(r, fd, s->data, len, (int)g_lane_io_ms) != 0) {
        pthread_mutex_lock(&g_mu);
        r->truncated++;
        pthread_mutex_unlock(&g_mu);
        return -1;
    }
    *got = len;
    return 0;
}

static void *lane_thread(void *arg) {
    conn_arg_t *a = arg;
    relay_t *r = a->r;
    int fd = a->fd, slot_i = -1, ok = 0, nq = 0;
    uint8_t h[SRELAY_LANE_HDR], ack[8];
    uint32_t id = 0, status = 1, qid[SRELAY_LANE_PIPE];
    slot_t *q[SRELAY_LANE_PIPE];
    free(a);
    if (recv_all(r, fd, h, sizeof h, HELLO_MS) == 0 && !memcmp(h, "SRL1", 4) && srelay_le32(h + 4) == 1) {
        uint8_t diff = 0;
        for (int i = 0; i < SRELAY_TOKEN_BYTES; i++) diff |= (uint8_t)(h[8 + i] ^ r->token[i]);
        if (!diff) status = 0;
    }
    pthread_mutex_lock(&g_mu);
    r->lanes_pending--;
    if (status == 0 && !r->stopping) {
        for (int i = 0; i < SRELAY_LANES_MAX; i++)
            if (r->lane_fds[i] < 0) {
                slot_i = i;
                break;
            }
        if (slot_i < 0) status = 1;
    }
    if (status == 0 && slot_i >= 0) {
        r->lane_fds[slot_i] = fd;
        r->lanes_live++;
        r->lanes_ever++;
        r->down_since = 0;
        ok = 1;
        pthread_cond_broadcast(&r->cv);
    }
    pthread_mutex_unlock(&g_mu);
    memcpy(ack, "SRLA", 4);
    srelay_put_le32(ack + 4, ok ? 0 : 1);
    if (!ok) {
        (void)send_all(r, fd, ack, sizeof ack, 1000);
        say("%s: a lane was refused (wrong token, no room, or the relay is ending)", r->id);
        close(fd);
        put_ref(r);
        return NULL;
    }
    if (send_all(r, fd, ack, sizeof ack, HELLO_MS) != 0) {
        pthread_mutex_lock(&g_mu);
        r->lane_fds[slot_i] = -1;
        if (--r->lanes_live == 0) r->down_since = now_ms();
        pthread_cond_broadcast(&r->cv);
        pthread_mutex_unlock(&g_mu);
        close(fd);
        put_ref(r);
        return NULL;
    }
    for (;;) {
        slot_t *s = NULL;
        uint32_t got = 0;
        int rc;
        pthread_mutex_lock(&g_mu);
        if (!nq) {
            long long idle = now_ms();
            while (!r->stopping && !(s = work_locked(r))) {
                struct timespec ts;
                abs_deadline(&ts, TICK_MS);
                pthread_cond_timedwait(&r->cv, &g_mu, &ts);
            }
            r->lane_idle_ms += (uint64_t)(now_ms() - idle);
        } else if (nq < SRELAY_LANE_PIPE && !r->stopping) {
            s = work_locked(r); /* no wait: an answer is due */
        }
        if (r->stopping) {
            if (s) fetched_locked(r, s, 0, 0);
            pthread_mutex_unlock(&g_mu);
            break;
        }
        if (s) {
            path_begin(r, PATH_LANE);
            if (nq) r->lane_pipelined++;
        }
        pthread_mutex_unlock(&g_mu);
        if (s) {
            q[nq] = s;
            qid[nq++] = ++id;
            if (lane_ask(r, fd, s, id) != 0) break;
            if (nq < SRELAY_LANE_PIPE) continue; /* another request before the oldest answer */
        }
        rc = lane_take(r, fd, q[0], qid[0], &got);
        pthread_mutex_lock(&g_mu);
        path_end(r, PATH_LANE, rc == 0 ? got : 0);
        fetched_locked(r, q[0], rc == 0, got);
        pthread_mutex_unlock(&g_mu);
        for (int i = 1; i < nq; i++) q[i - 1] = q[i], qid[i - 1] = qid[i];
        nq--;
        if (rc == -1) break;
    }
    pthread_mutex_lock(&g_mu);
    /* requests this lane sent and never got answered go back to be fetched again */
    for (int i = 0; i < nq; i++) {
        path_end(r, PATH_LANE, 0);
        fetched_locked(r, q[i], 0, 0);
    }
    r->lane_fds[slot_i] = -1;
    r->lanes_live--;
    if (!r->stopping) {
        r->lane_drops++;
        say("%s: a lane dropped (%d left)", r->id, r->lanes_live);
    }
    if (!r->lanes_live) r->down_since = now_ms();
    pthread_cond_broadcast(&r->cv);
    pthread_mutex_unlock(&g_mu);
    close(fd);
    put_ref(r);
    return NULL;
}

static void *lane_listener(void *arg) {
    relay_t *r = arg;
    while (!r->stopping) {
        int fd;
        conn_arg_t *a;
        if (wait_fd(r, r->lane_fd, POLLIN, 1000) != 1) continue;
        fd = accept(r->lane_fd, NULL, NULL);
        if (fd < 0) continue;
        no_sigpipe(fd);
        {
            int one = 1;
            (void)setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
        }
        a = malloc(sizeof *a);
        if (a) {
            /* filled in before the thread starts: it reads and frees `a` at once, without the lock */
            a->r = r;
            a->fd = fd;
        }
        pthread_mutex_lock(&g_mu);
        if (!a || r->stopping || r->lanes_pending >= LANE_PENDING_MAX) {
            pthread_mutex_unlock(&g_mu);
            free(a);
            close(fd);
            continue;
        }
        r->lanes_pending++; /* before the thread can run and take it back */
        if (spawn(r, lane_thread, a) != 0) {
            r->lanes_pending--;
            pthread_mutex_unlock(&g_mu);
            free(a);
            close(fd);
            continue;
        }
        pthread_mutex_unlock(&g_mu);
    }
    put_ref(r);
    return NULL;
}

/* ---- the fallback: the engine's own URL over the console's network ---- */

/* Reads an HTTP response head into buf (NUL-terminated); returns its length (up to and including
 * the blank line), or -1. Bytes past the head stay in buf after it: *extra says how many. */
static int read_head(relay_t *r, int fd, char *buf, size_t cap, size_t *have, int ms) {
    size_t n = 0;
    for (;;) {
        char *e;
        ssize_t k;
        buf[n] = '\0';
        e = strstr(buf, "\r\n\r\n");
        if (e) {
            *have = n;
            return (int)(e - buf) + 4;
        }
        if (n + 1 >= cap) return -1;
        if (wait_fd(r, fd, POLLIN, ms) != 1) return -1;
        k = recv(fd, buf + n, cap - 1 - n, 0);
        if (k < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (k <= 0) return -1;
        n += (size_t)k;
    }
}

static int status_code(const char *head) {
    int code = 0;
    if (strncmp(head, "HTTP/1.", 7)) return 0;
    if (sscanf(head + 8, " %3d", &code) != 1) return 0;
    return code;
}

/* GET [off, off+len) of `path` on the engine over fd; the body into dst. 0, or -1 (the connection
 * is no good after it). `head` (HEAD_MAX bytes) is the caller's: the fallback thread owns one on the
 * heap, so no buffer of this size sits on a thread stack. */
static int fb_get(relay_t *r, int fd, const char *path, uint64_t off, uint32_t len, uint8_t *dst, char *head) {
    char req[1024], v[64];
    size_t have = 0;
    int hl, n;
    uint64_t cl, s, e;
    n = snprintf(req, sizeof req,
                 "GET %s HTTP/1.1\r\nHost: %s:%u\r\nRange: bytes=%" PRIu64 "-%" PRIu64
                 "\r\nUser-Agent: ps5upload-relay\r\nX-PS5Upload-Relay: 1\r\nConnection: keep-alive\r\n\r\n",
                 path, r->fb_host, r->fb_port, off, off + len - 1);
    if (n <= 0 || (size_t)n >= sizeof req || send_all(r, fd, req, (size_t)n, (int)g_lane_io_ms) != 0) return -1;
    hl = read_head(r, fd, head, HEAD_MAX, &have, (int)g_lane_io_ms);
    if (hl < 0 || status_code(head) != 206) return -1;
    if (!inst_http_header(head, "Content-Length", v, sizeof v)) return -1;
    cl = strtoull(v, NULL, 10);
    if (cl != len) return -1;
    if (!inst_http_header(head, "Content-Range", v, sizeof v) ||
        sscanf(v, "bytes %" SCNu64 "-%" SCNu64, &s, &e) != 2 || s != off || e != off + len - 1)
        return -1;
    if (have > (size_t)hl) {
        size_t extra = have - (size_t)hl;
        if (extra > len) return -1;
        memcpy(dst, head + hl, extra);
        dst += extra;
        len -= (uint32_t)extra;
    }
    if (recv_all(r, fd, dst, len, (int)g_lane_io_ms) != 0) {
        pthread_mutex_lock(&g_mu);
        r->truncated++;
        pthread_mutex_unlock(&g_mu);
        return -1;
    }
    return 0;
}

static int fb_wanted_locked(const relay_t *r) {
    return !r->lane_only && !r->lanes_live && r->down_since && now_ms() - r->down_since >= (long long)g_grace_ms;
}

static void *fb_thread(void *arg) {
    conn_arg_t *a = arg;
    relay_t *r = a->r;
    int me = a->fd, fd = -1, fails = 0;
    char *head = malloc(HEAD_MAX); /* this thread's response-head buffer, freed when it leaves */
    free(a);
    for (;;) {
        slot_t *s = NULL;
        uint32_t got;
        int rc;
        pthread_mutex_lock(&g_mu);
        while (head && !r->stopping && fb_wanted_locked(r) && !(s = work_locked(r))) {
            struct timespec ts;
            abs_deadline(&ts, TICK_MS);
            pthread_cond_timedwait(&r->cv, &g_mu, &ts);
        }
        if (!s) {
            r->fb_fds[me] = -1; /* the place is free again */
            r->fb_workers--;
            pthread_mutex_unlock(&g_mu);
            break;
        }
        path_begin(r, PATH_FB);
        pthread_mutex_unlock(&g_mu);
        if (fd < 0) {
            fd = connect_to(r, r->fb_host, r->fb_port, FB_CONNECT_MS);
            pthread_mutex_lock(&g_mu);
            r->fb_fds[me] = fd >= 0 ? fd : -2;
            if (r->stopping && fd >= 0) shutdown(fd, SHUT_RDWR);
            pthread_mutex_unlock(&g_mu);
        }
        got = chunk_len(r, s->chunk);
        rc = fd >= 0 ? fb_get(r, fd, r->fb_path, (uint64_t)s->chunk * SRELAY_CHUNK, got, s->data, head) : -1;
        pthread_mutex_lock(&g_mu);
        path_end(r, PATH_FB, rc == 0 ? got : 0);
        fetched_locked(r, s, rc == 0, got);
        if (rc != 0 && fd >= 0) {
            r->fb_fds[me] = -2;
            close(fd);
            fd = -1;
        }
        pthread_mutex_unlock(&g_mu);
        if (rc != 0) {
            /* back off, in slices, so a relay that ends (rest mode) is not kept waiting */
            long long until = now_ms() + 200LL * (++fails < 10 ? fails : 10);
            while (!r->stopping && now_ms() < until) {
                struct timespec ts = {0, 50 * 1000000L};
                nanosleep(&ts, NULL);
            }
        } else {
            fails = 0;
        }
    }
    if (fd >= 0) close(fd);
    free(head);
    put_ref(r);
    return NULL;
}

/* ---- the installer's side: HTTP on 127.0.0.1 ---- */

static int send_simple(relay_t *r, int fd, int code, const char *text, int keep) {
    char h[256];
    int n = snprintf(h, sizeof h, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\nConnection: %s\r\n\r\n", code, text,
                     keep ? "keep-alive" : "close");
    return send_all(r, fd, h, (size_t)n, 5000);
}

/* Any other file beside the package (a debug package's .crc): one request passed through to the
 * engine over the console's network, as it answers (status, headers and body). */
static int passthrough(relay_t *r, int fd, const char *name, const char *range, int head_only) {
    char path[768], req[1200], v[64], *head;
    const char *slash = strrchr(r->fb_path, '/');
    size_t dir = slash ? (size_t)(slash - r->fb_path) + 1 : 0, have = 0;
    int up, n, hl, code;
    uint64_t cl = 0;
    uint8_t *buf;
    if (snprintf(path, sizeof path, "%.*s%s", (int)dir, r->fb_path, name) >= (int)sizeof path) return -1;
    /* the response head and the copy buffer: one heap block for this request, freed below */
    head = malloc(HEAD_MAX + PASS_BUF);
    if (!head) {
        send_simple(r, fd, 503, "Service Unavailable", 0);
        return -1;
    }
    buf = (uint8_t *)head + HEAD_MAX;
    up = connect_to(r, r->fb_host, r->fb_port, FB_CONNECT_MS);
    if (up < 0) {
        free(head);
        send_simple(r, fd, 502, "Bad Gateway", 0);
        return -1;
    }
    n = snprintf(req, sizeof req, "%s %s HTTP/1.1\r\nHost: %s:%u\r\n%s%s%sX-PS5Upload-Relay: 1\r\nConnection: close\r\n\r\n",
                 head_only ? "HEAD" : "GET", path, r->fb_host, r->fb_port, range ? "Range: " : "", range ? range : "",
                 range ? "\r\n" : "");
    if (n <= 0 || (size_t)n >= sizeof req || send_all(r, up, req, (size_t)n, 10000) != 0 ||
        (hl = read_head(r, up, head, HEAD_MAX, &have, 10000)) < 0) {
        close(up);
        free(head);
        send_simple(r, fd, 502, "Bad Gateway", 0);
        return -1;
    }
    code = status_code(head);
    if (inst_http_header(head, "Content-Length", v, sizeof v)) cl = strtoull(v, NULL, 10);
    {
        /* our own head: the status line and the headers that matter for a range */
        char out[1024], cr[96] = "";
        int on;
        if (inst_http_header(head, "Content-Range", v, sizeof v)) snprintf(cr, sizeof cr, "Content-Range: %s\r\n", v);
        on = snprintf(out, sizeof out,
                      "HTTP/1.1 %d %s\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\n"
                      "Content-Length: %" PRIu64 "\r\n%sConnection: close\r\n\r\n",
                      code ? code : 502, code == 200 ? "OK" : code == 206 ? "Partial Content" : "Relayed", cl, cr);
        if (send_all(r, fd, out, (size_t)on, 10000) != 0) {
            close(up);
            free(head);
            return -1;
        }
    }
    if (!head_only) {
        uint64_t left = cl;
        size_t extra = have - (size_t)hl;
        int bad = 0;
        if (extra > left) extra = (size_t)left;
        if (extra) {
            bad = send_all(r, fd, head + hl, extra, 10000) != 0;
            left -= extra;
        }
        while (left && !bad) {
            size_t k = left < PASS_BUF ? (size_t)left : PASS_BUF;
            bad = recv_all(r, up, buf, k, 10000) != 0 || send_all(r, fd, buf, k, 10000) != 0;
            left -= k;
        }
    }
    close(up);
    free(head);
    pthread_mutex_lock(&g_mu);
    r->passthrough++;
    pthread_mutex_unlock(&g_mu);
    return -1; /* Connection: close */
}

/* What the installer's reads look like (#986): a request that starts where one of the last few
 * ended (on any connection) is sequential, any other a jump. */
static void note_request(relay_t *r, uint64_t start, uint64_t end) {
    int seq = 0;
    pthread_mutex_lock(&g_mu);
    for (unsigned i = 0; i < sizeof r->recent_end / sizeof r->recent_end[0]; i++)
        if (r->recent_end[i] && r->recent_end[i] == start) seq = 1;
    if (seq || start == 0) r->inst_seq++;
    else r->inst_jumps++;
    if (r->rq_n < DIAG_LOG) {
        r->rq_log[r->rq_n].ms = (uint32_t)(now_ms() - r->started_ms);
        r->rq_log[r->rq_n].first = (int32_t)(start / SRELAY_CHUNK);
        r->rq_log[r->rq_n].last = (int32_t)(end / SRELAY_CHUNK);
        r->rq_n++;
    }
    r->recent_end[r->recent_next++ % (sizeof r->recent_end / sizeof r->recent_end[0])] = end + 1;
    pthread_mutex_unlock(&g_mu);
}

/* Serves [start, end] of the package from the cache. 0 (the connection can serve more), -1. */
static int serve_range(relay_t *r, int fd, uint64_t start, uint64_t end, int partial, int keep, int head_only) {
    char h[512];
    int hl;
    uint64_t pos = start, tag;
    int64_t c0, last;
    int sent_head = 0, rc = -1;
    if (partial)
        hl = inst_http_hdr_206(h, sizeof h, start, end, r->size, time(NULL), FIXED_LAST_MODIFIED, keep);
    else
        hl = inst_http_hdr_200(h, sizeof h, r->size, time(NULL), FIXED_LAST_MODIFIED, keep);
    if (hl < 0) return -1;
    if (head_only) return send_all(r, fd, h, (size_t)hl, 10000) == 0 && keep ? 0 : -1;
    (void)srelay_range_chunks(start, end, r->size, &c0, &last);
    pthread_mutex_lock(&g_mu);
    tag = ++r->req_serial;
    pthread_mutex_unlock(&g_mu);
    while (pos <= end) {
        int64_t c = (int64_t)(pos / SRELAY_CHUNK);
        uint64_t coff = pos - (uint64_t)c * SRELAY_CHUNK;
        slot_t *s = acquire(r, c, fd, tag, last);
        uint64_t take;
        if (!s) {
            if (!sent_head) send_simple(r, fd, 503, "Service Unavailable", 0);
            goto done;
        }
        if (s->len <= coff) {
            release(r, s);
            goto done;
        }
        take = s->len - coff;
        if (take > end - pos + 1) take = end - pos + 1;
        rc = 0;
        if (!sent_head) {
            rc = send_all(r, fd, h, (size_t)hl, 30000);
            sent_head = 1;
        }
        if (rc == 0) rc = send_all(r, fd, s->data + coff, (size_t)take, 30000);
        release(r, s);
        if (rc != 0) goto done;
        pthread_mutex_lock(&g_mu);
        r->inst_bytes += take;
        srelay_ranges_add(&r->covered, pos, pos + take - 1);
        r->last_touch_ms = now_ms();
        pthread_mutex_unlock(&g_mu);
        pos += take;
    }
    rc = keep ? 0 : -1;
done:
    /* what this request asked for ahead and nobody fetched yet goes back (it ended early) */
    pthread_mutex_lock(&g_mu);
    range_drop_locked(r, tag);
    pthread_mutex_unlock(&g_mu);
    return pos <= end ? -1 : rc;
}

static int plain_name(const char *n) {
    return n[0] && !strchr(n, '/') && !strchr(n, '\\') && !strstr(n, "..") && strlen(n) < 200;
}

static void *http_conn(void *arg) {
    conn_arg_t *a = arg;
    relay_t *r = a->r;
    int fd = a->fd;
    char *req = malloc(REQ_MAX + 1);
    size_t have = 0;
    free(a);
    while (req && !r->stopping) {
        inst_http_req_t h;
        char range[128], prefix[64], *e;
        const char *name;
        size_t hl;
        int keep, rc;
        req[have] = '\0';
        while (!(e = strstr(req, "\r\n\r\n"))) {
            ssize_t k;
            if (have >= REQ_MAX || wait_fd(r, fd, POLLIN, HTTP_IDLE_MS) != 1) goto out;
            k = recv(fd, req + have, REQ_MAX - have, 0);
            if (k < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (k <= 0) goto out;
            have += (size_t)k;
            req[have] = '\0';
        }
        hl = (size_t)(e - req) + 4;
        if (inst_http_parse_head(req, hl, &h) != 0 || (!h.is_get && !h.is_head)) {
            send_simple(r, fd, 400, "Bad Request", 0);
            goto out;
        }
        keep = h.keep_alive;
        pthread_mutex_lock(&g_mu);
        r->inst_requests++;
        r->last_touch_ms = now_ms();
        pthread_mutex_unlock(&g_mu);
        snprintf(prefix, sizeof prefix, "/r/%s/", r->id);
        if (strncmp(h.target, prefix, strlen(prefix)) || !plain_name(h.target + strlen(prefix))) {
            char nf[256];
            int n = inst_http_hdr_404(nf, sizeof nf, keep);
            rc = n > 0 && send_all(r, fd, nf, (size_t)n, 5000) == 0 && keep ? 0 : -1;
        } else {
            name = h.target + strlen(prefix);
            if (strcmp(name, r->name)) {
                int has = inst_http_header(req, "Range", range, sizeof range);
                rc = passthrough(r, fd, name, has ? range : NULL, h.is_head);
            } else {
                uint64_t s = 0, en = r->size ? r->size - 1 : 0;
                inst_range_result_t rr = INST_RANGE_NONE;
                if (inst_http_header(req, "Range", range, sizeof range)) rr = inst_parse_range(range, r->size, &s, &en);
                if (rr == INST_RANGE_UNSAT || r->size == 0) {
                    char x[256];
                    int n = inst_http_hdr_416(x, sizeof x, r->size, keep);
                    rc = n > 0 && send_all(r, fd, x, (size_t)n, 5000) == 0 && keep ? 0 : -1;
                } else {
                    if (rr == INST_RANGE_NONE) s = 0, en = r->size - 1;
                    note_request(r, s, en);
                    rc = serve_range(r, fd, s, en, rr == INST_RANGE_OK, keep, h.is_head);
                }
            }
        }
        if (rc != 0) break;
        memmove(req, req + hl, have - hl);
        have -= hl;
    }
out:
    free(req);
    pthread_mutex_lock(&g_mu);
    for (int i = 0; i < SRELAY_HTTP_CONNS_MAX; i++)
        if (r->conns[i] == fd) r->conns[i] = -1;
    r->nconns--;
    pthread_mutex_unlock(&g_mu);
    close(fd);
    put_ref(r);
    return NULL;
}

static void *http_listener(void *arg) {
    relay_t *r = arg;
    while (!r->stopping) {
        int fd, slot = -1;
        conn_arg_t *a;
        if (wait_fd(r, r->http_fd, POLLIN, 1000) != 1) continue;
        fd = accept(r->http_fd, NULL, NULL);
        if (fd < 0) continue;
        no_sigpipe(fd);
        a = malloc(sizeof *a);
        pthread_mutex_lock(&g_mu);
        for (int i = 0; i < SRELAY_HTTP_CONNS_MAX; i++)
            if (r->conns[i] < 0) {
                slot = i;
                break;
            }
        if (!a || slot < 0 || r->stopping) {
            pthread_mutex_unlock(&g_mu);
            free(a);
            close(fd);
            continue;
        }
        a->r = r;
        a->fd = fd;
        r->conns[slot] = fd;
        if (++r->nconns > r->conns_max) r->conns_max = r->nconns;
        if (spawn(r, http_conn, a) != 0) {
            r->conns[slot] = -1;
            r->nconns--;
            pthread_mutex_unlock(&g_mu);
            free(a);
            close(fd);
            continue;
        }
        pthread_mutex_unlock(&g_mu);
    }
    put_ref(r);
    return NULL;
}

/* ---- the manager: fallback workers, idle end, the periodic log line ---- */

static void *manager(void *arg) {
    relay_t *r = arg;
    int idle = 0;
    pthread_mutex_lock(&g_mu);
    while (!r->stopping) {
        struct timespec ts;
        long long now = now_ms();
        int demand = 0;
        for (unsigned i = 0; i < r->nslots; i++)
            if (r->slots[i].state == SL_WANTED) demand = 1;
        if (fb_wanted_locked(r) && demand && r->fb_workers < SRELAY_FALLBACK_CONNS) {
            if (!r->fb_active) {
                r->fb_active = 1;
                r->fb_starts++;
                say("%s: no lane for %u ms: fetching over the console's own network", r->id, g_grace_ms);
            }
            for (int i = 0; i < SRELAY_FALLBACK_CONNS && r->fb_workers < SRELAY_FALLBACK_CONNS; i++) {
                conn_arg_t *a;
                if (r->fb_fds[i] != -1) continue;
                a = malloc(sizeof *a);
                if (!a) break;
                a->r = r;
                a->fd = i;
                r->fb_fds[i] = -2; /* taken, not connected yet */
                r->fb_workers++;
                if (spawn(r, fb_thread, a) != 0) {
                    r->fb_fds[i] = -1;
                    r->fb_workers--;
                    free(a);
                    break;
                }
            }
        }
        if (r->fb_active && r->lanes_live) {
            r->fb_active = 0;
            say("%s: a lane is back: fetching through the adapter again", r->id);
        }
        if (now - r->last_log_ms >= LOG_EVERY_MS && now - r->last_touch_ms < LOG_EVERY_MS) {
            r->last_log_ms = now;
            say("%s: lanes %d (%" PRIu64 " MB, %.1f MB/s), console network %s (%" PRIu64 " MB, %.1f MB/s), cache %" PRIu64
                " hits / %" PRIu64 " misses, fetched again %" PRIu64 " MB, prefetch depth %u, range-ahead %s (%u unread, %" PRIu64
                " asked), installer %" PRIu64 " MB",
                r->id, r->lanes_live, r->path[PATH_LANE].bytes / 1000000, path_mbps(r, PATH_LANE),
                r->fb_active ? "on" : "off", r->path[PATH_FB].bytes / 1000000, path_mbps(r, PATH_FB), r->hits, r->misses,
                r->refetched_bytes / 1000000, depth_locked(r), r->range_ahead ? "on" : "off", range_depth_locked(r), r->ranged,
                r->inst_bytes / 1000000);
            say("%s: installer %d connections (at most %d), %" PRIu64 " requests of %" PRIu64 " KiB on average, %" PRIu64
                " sequential / %" PRIu64 " jumps, waited %" PRIu64 " ms for chunks; lanes waited %" PRIu64
                " ms for work, %" PRIu64 " requests sent ahead of an answer",
                r->id, r->nconns, r->conns_max, r->inst_requests, r->inst_requests ? r->inst_bytes / r->inst_requests / 1024 : 0,
                r->inst_seq, r->inst_jumps, r->inst_wait_ms, r->lane_idle_ms, r->lane_pipelined);
        }
        if (now - r->last_touch_ms >= (long long)SRELAY_IDLE_S * 1000) {
            idle = 1;
            break;
        }
        abs_deadline(&ts, 100);
        pthread_cond_timedwait(&r->cv, &g_mu, &ts);
    }
    if (idle && g_r == r) {
        /* this thread ends the relay: it takes it out of reach first, so nobody else does, and gives
         * up its own reference, so end_relay does not wait for it */
        g_r = NULL;
        r->refs--;
        pthread_mutex_unlock(&g_mu);
        end_relay(r, "ended: nobody read from it or asked about it for an hour");
        return NULL;
    }
    r->refs--;
    pthread_cond_broadcast(&r->cv);
    pthread_mutex_unlock(&g_mu);
    return NULL;
}

/* ---- the method ---- */

static void hex(char *out, const uint8_t *b, size_t n) {
    static const char d[] = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) {
        out[2 * i] = d[b[i] >> 4];
        out[2 * i + 1] = d[b[i] & 15];
    }
    out[2 * n] = '\0';
}

static void random_bytes(uint8_t *b, size_t n) {
#if defined(__PROSPERO__) || defined(__FreeBSD__) || defined(__APPLE__)
    arc4random_buf(b, n);
#else
    if (getentropy(b, n) != 0) /* the host self-test on Linux; never on a console */
        for (size_t i = 0; i < n; i++) b[i] = (uint8_t)(rand() ^ (int)now_ms());
#endif
}

static int status_json_locked(relay_t *r, uint64_t from, char *out, size_t cap, int final) {
    sj_buf_t b;
    size_t i, k = 0;
    uint64_t next = 0;
    int n;
    sj_init(&b, cap);
    sj_fmt(&b, "{\"ok\":true,\"id\":\"%s\",\"active\":%s,\"size\":%" PRIu64, r->id, final || r->stopping ? "false" : "true",
           r->size);
    sj_fmt(&b, ",\"installer\":{\"requests\":%" PRIu64 ",\"bytes\":%" PRIu64 ",\"covered\":%" PRIu64
               ",\"ranges_count\":%zu,\"ranges_lost\":%" PRIu64 ",\"ranges\":[",
           r->inst_requests, r->inst_bytes, srelay_ranges_bytes(&r->covered), r->covered.n, r->covered.lost);
    for (i = 0; i < r->covered.n; i++) {
        if (r->covered.end[i] < from) continue;
        if (k == SRELAY_RANGES_PAGE) {
            next = r->covered.start[i];
            break;
        }
        sj_fmt(&b, "%s[%" PRIu64 ",%" PRIu64 "]", k ? "," : "", r->covered.start[i], r->covered.end[i]);
        k++;
    }
    sj_fmt(&b,
           "],\"ranges_next\":%" PRIu64 ",\"sequential\":%" PRIu64 ",\"jumps\":%" PRIu64 ",\"conns_max\":%d,\"wait_ms\":%" PRIu64
           "}",
           next, r->inst_seq, r->inst_jumps, r->conns_max, r->inst_wait_ms);
    sj_fmt(&b,
           ",\"lanes\":{\"live\":%d,\"ever\":%d,\"drops\":%d,\"bytes\":%" PRIu64 ",\"mbps\":%.1f,\"idle_ms\":%" PRIu64
           ",\"pipelined\":%" PRIu64 "}",
           r->lanes_live, r->lanes_ever, r->lane_drops, r->path[PATH_LANE].bytes, path_mbps(r, PATH_LANE), r->lane_idle_ms,
           r->lane_pipelined);
    sj_fmt(&b, ",\"fallback\":{\"active\":%s,\"starts\":%d,\"bytes\":%" PRIu64 ",\"mbps\":%.1f}",
           r->fb_active ? "true" : "false", r->fb_starts, r->path[PATH_FB].bytes, path_mbps(r, PATH_FB));
    sj_fmt(&b,
           ",\"cache\":{\"mb\":%u,\"slots\":%u,\"readahead\":%u,\"depth\":%u,\"pending\":%u,\"hits\":%" PRIu64 ",\"misses\":%" PRIu64
           ",\"waits\":%" PRIu64 ",\"prefetched\":%" PRIu64 ",\"evicted_unread\":%" PRIu64 ",\"retried\":%" PRIu64
           ",\"refetched\":%" PRIu64 ",\"refetched_bytes\":%" PRIu64 ",\"refetched_unread\":%" PRIu64
           ",\"refetched_read\":%" PRIu64 "}",
           r->cache_mb, r->nslots, r->readahead, depth_locked(r), pending_locked(r), r->hits, r->misses, r->waits, r->prefetched,
           r->evicted_unused, r->refetches, r->refetched, r->refetched_bytes, r->refetched_unread, r->refetched_read);
    sj_fmt(&b,
           ",\"range_ahead\":{\"on\":%s,\"budget\":%u,\"depth\":%u,\"asked\":%" PRIu64 ",\"given_back\":%" PRIu64
           ",\"ended_early\":%" PRIu64 "}",
           r->range_ahead ? "true" : "false", srelay_range_budget(r->nslots), range_depth_locked(r), r->ranged,
           r->range_cancelled, r->inst_gone);
    sj_fmt(&b, ",\"errors\":{\"timeouts\":%" PRIu64 ",\"truncated\":%" PRIu64 ",\"failed\":%" PRIu64 ",\"passthrough\":%" PRIu64
               "}}",
           r->timeouts, r->truncated, r->failed, r->passthrough);
    if (b.err || b.len >= cap) {
        sj_free(&b);
        return -1;
    }
    memcpy(out, b.buf, b.len + 1);
    n = (int)b.len;
    sj_free(&b);
    return n;
}

static int refuse(char *out, size_t cap, const char *why) {
    return snprintf(out, cap, "{\"ok\":false,\"error\":\"%s\"}", why);
}

static int relay_start(const char *body, size_t len, char *out, size_t cap) {
    char name[160] = "", fb[600] = "", policy[16] = "", path[512], host[16];
    uint64_t size = 0, cache_mb = SRELAY_CACHE_MB_DEFAULT, ra = SRELAY_READAHEAD_DEFAULT;
    uint16_t port = 0;
    relay_t *r, *old;
    unsigned i;
    uint8_t tok[8];
    int range_ahead = 1;
    if (sj_bool(body, len, "range_ahead", &range_ahead) < 0) return refuse(out, cap, "bad_request");
    if (sj_str(body, len, "name", name, sizeof name) != 1 || sj_str(body, len, "fallback", fb, sizeof fb) != 1 ||
        sj_u64(body, len, "size", &size) != 1 || size == 0 || sj_str(body, len, "policy", policy, sizeof policy) < 0 ||
        sj_u64(body, len, "cache_mb", &cache_mb) < 0 || sj_u64(body, len, "readahead", &ra) < 0 || !plain_name(name))
        return refuse(out, cap, "bad_request");
    if (!srelay_parse_url(fb, host, &port, path, sizeof path)) return refuse(out, cap, "bad_url");
    if (cache_mb < SRELAY_CACHE_MB_MIN) cache_mb = SRELAY_CACHE_MB_MIN;
    if (cache_mb > SRELAY_CACHE_MB_MAX) cache_mb = SRELAY_CACHE_MB_MAX;
    pthread_mutex_lock(&g_mu);
    if (g_paused) {
        pthread_mutex_unlock(&g_mu);
        return refuse(out, cap, "paused");
    }
    old = g_r;
    g_r = NULL;
    pthread_mutex_unlock(&g_mu);
    if (old) end_relay(old, "replaced by a new relay");

    r = calloc(1, sizeof *r);
    if (!r) return refuse(out, cap, "no_memory");
    random_bytes(r->token, sizeof r->token);
    random_bytes(tok, sizeof tok);
    hex(r->id, tok, sizeof tok);
    snprintf(r->name, sizeof r->name, "%s", name);
    snprintf(r->fb_host, sizeof r->fb_host, "%s", host);
    snprintf(r->fb_path, sizeof r->fb_path, "%s", path);
    r->fb_port = port;
    r->size = size;
    r->nchunks = (size + SRELAY_CHUNK - 1) / SRELAY_CHUNK;
    /* the refetch figures' bitmaps: 8 KB for a 64 GB package; without them only the figures are lost */
    r->fetched_map = calloc((size_t)(r->nchunks / 8 + 1), 1);
    r->dropped_map = calloc((size_t)(r->nchunks / 8 + 1), 1);
    r->lane_only = !strcmp(policy, "lane");
    r->range_ahead = range_ahead != 0;
    r->cache_mb = (unsigned)cache_mb;
    r->nslots = (unsigned)cache_mb * (1024u * 1024u / SRELAY_CHUNK);
    if ((uint64_t)r->nslots > r->nchunks + 1) r->nslots = (unsigned)r->nchunks + 1;
    /* room for the read-ahead, the chunks being served and their neighbours (the lesson of the link
     * fetcher: a cache no larger than what is in flight evicts live data) */
    if (ra > SRELAY_READAHEAD_DEFAULT * 4) ra = SRELAY_READAHEAD_DEFAULT * 4;
    r->readahead = r->nslots > 8 ? (unsigned)(ra < r->nslots - 8 ? ra : r->nslots - 8) : 0;
    r->hi = -1;
    for (i = 0; i < HEADS; i++) r->heads[i].at = -1;
    r->http_fd = r->lane_fd = -1;
    for (i = 0; i < SRELAY_LANES_MAX; i++) r->lane_fds[i] = -1;
    for (i = 0; i < SRELAY_FALLBACK_CONNS; i++) r->fb_fds[i] = -1;
    for (i = 0; i < SRELAY_HTTP_CONNS_MAX; i++) r->conns[i] = -1;
    pthread_cond_init(&r->cv, NULL);
    r->slots = calloc(r->nslots, sizeof *r->slots);
    for (i = 0; r->slots && i < r->nslots; i++) {
        r->slots[i].chunk = -1;
        r->slots[i].data = malloc(SRELAY_CHUNK);
        if (!r->slots[i].data) break;
    }
    if (!r->slots || i < r->nslots) {
        if (r->slots)
            for (i = 0; i < r->nslots; i++) free(r->slots[i].data);
        free(r->slots);
        pthread_cond_destroy(&r->cv);
        free(r);
        return refuse(out, cap, "no_memory");
    }
    r->http_fd = listen_loopback(g_http_port, &r->http_port);
    r->lane_fd = listen_loopback(g_lane_port, &r->lane_port);
    r->started_ms = r->last_touch_ms = r->down_since = r->last_log_ms = now_ms();
    pthread_mutex_lock(&g_mu);
    if (r->http_fd < 0 || r->lane_fd < 0 || spawn(r, http_listener, r) != 0 || spawn(r, lane_listener, r) != 0 ||
        spawn(r, manager, r) != 0) {
        pthread_mutex_unlock(&g_mu);
        end_relay(r, "could not start");
        return refuse(out, cap, "no_listener");
    }
    g_r = r;
    say("%s started: %" PRIu64 " MB, cache %u MB (%u chunks), read-ahead %u, range-ahead %s (up to %u chunks), policy %s",
        r->id, size / 1000000, r->cache_mb, r->nslots, r->readahead, r->range_ahead ? "on" : "off",
        srelay_range_budget(r->nslots), r->lane_only ? "lane only" : "fall back to the console's network");
    {
        char t[2 * SRELAY_TOKEN_BYTES + 1];
        int n;
        hex(t, r->token, sizeof r->token);
        n = snprintf(out, cap,
                     "{\"ok\":true,\"id\":\"%s\",\"token\":\"%s\",\"url\":\"http://127.0.0.1:%u/r/%s/%s\",\"lane_port\":%u,"
                     "\"cache_mb\":%u,\"readahead\":%u,\"range_ahead\":%s}",
                     r->id, t, r->http_port, r->id, r->name, r->lane_port, r->cache_mb, r->readahead,
                     r->range_ahead ? "true" : "false");
        pthread_mutex_unlock(&g_mu);
        return n;
    }
}

int stream_relay_call(const char *body, size_t len, char *out, size_t cap) {
    char op[16] = "", id[20] = "";
    uint64_t from = 0;
    int n;
    if (!body || sj_str(body, len, "op", op, sizeof op) != 1) return refuse(out, cap, "bad_request");
    if (!strcmp(op, "relay_start")) return relay_start(body, len, out, cap);
    if (sj_str(body, len, "id", id, sizeof id) < 0 || sj_u64(body, len, "from", &from) < 0)
        return refuse(out, cap, "bad_request");
    pthread_mutex_lock(&g_mu);
    if (!g_r || strcmp(g_r->id, id)) {
        pthread_mutex_unlock(&g_mu);
        return refuse(out, cap, "no_relay");
    }
    if (!strcmp(op, "relay_status")) {
        g_r->last_touch_ms = now_ms();
        n = status_json_locked(g_r, from, out, cap, 0);
        pthread_mutex_unlock(&g_mu);
        return n;
    }
    if (!strcmp(op, "relay_stop")) {
        relay_t *r = g_r;
        n = status_json_locked(r, from, out, cap, 1);
        g_r = NULL;
        pthread_mutex_unlock(&g_mu);
        end_relay(r, "stopped by the engine");
        return n;
    }
    pthread_mutex_unlock(&g_mu);
    return refuse(out, cap, "bad_op");
}

void stream_relay_pause(int paused) {
    relay_t *r;
    pthread_mutex_lock(&g_mu);
    g_paused = paused != 0;
    r = paused ? g_r : NULL;
    if (r) g_r = NULL;
    pthread_mutex_unlock(&g_mu);
    if (r) end_relay(r, "ended: the console is going to rest");
}

void stream_relay_shutdown(void) {
    relay_t *r;
    pthread_mutex_lock(&g_mu);
    r = g_r;
    g_r = NULL;
    pthread_mutex_unlock(&g_mu);
    if (r) end_relay(r, "ended: the helper is exiting");
}

void stream_relay_test_ports(uint16_t http_port, uint16_t lane_port) {
    g_http_port = http_port;
    g_lane_port = lane_port;
}

void stream_relay_test_timing(unsigned wait_ms, unsigned grace_ms, unsigned lane_io_ms) {
    g_wait_ms = wait_ms ? wait_ms : WAIT_MS_DEFAULT;
    g_grace_ms = grace_ms ? grace_ms : GRACE_MS_DEFAULT;
    g_lane_io_ms = lane_io_ms ? lane_io_ms : LANE_IO_MS_DEFAULT;
}
