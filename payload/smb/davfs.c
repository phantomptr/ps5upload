/* See davfs.h.
 *
 * Connections: up to max_conns keep-alive connections per opened server, each with its own response
 * reader (http1.h). A request takes one, sends, reads the answer's head; the caller reads the body
 * and gives the connection back (or drops it when the body was not read to its end or the server
 * said Connection: close). A connection the server closed while it sat idle is found out by the next
 * request on it, which is sent again once on a new connection.
 *
 * Reads are GETs of exactly the asked range. A server that ignores Range answers 200 with the whole
 * file: taken at offset 0 only, and that response is then parked on its connection for the handle,
 * so the next read from where it stopped goes on with it (a copy reads front to back). Windowed
 * reads (read_window) are the same ranged GETs run by up to max_conns worker threads at once
 * (configured per connection from the supported download concurrency values, default 4).
 *
 * Writes: one PUT per file, its body sent with chunked transfer coding as the copy writes it, on a
 * connection the handle keeps until close. Under Digest the PUT asks for 100-continue first, so a
 * nonce that went stale is renewed before any of the file is sent.
 *
 * Redirects (request): a read may be sent on to another server (a NAS hands the reader on to the
 * cloud storage it shows). Which addresses that may lead to is net_scope.h's rule, applied by nio.c
 * to the address a connection is made to; a folder's listing and the share's own folder must be
 * answered where they were asked (dav_moved_t). Nothing of a URL's size (8 KiB) is kept on a
 * stack: a stream install's reader thread runs all of this (hop_t).
 *
 * Locking: d->mu guards the pool, the parked state, the window queue, the auth state and the
 * redirect counts; it is never held across network I/O. */
#include "davfs.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>

#include "dav_xml.h"
#include "dav_url.h"
#include "http1.h"
#include "http_auth.h"
#include "nio.h"
#include "smbd_log.h"

#define DAV_CONNS DAVFS_CONNS_DEFAULT
#define DAV_MAX_CONNS DAVFS_MAX_CONNS
#define DAV_CHUNK (4u * 1024u * 1024u)
#define DAV_WIN_BLOCK (4u * 1024u * 1024u)
#define DAV_WIN_QUEUE 16
#define DAV_LIST_MAX 100000u
#define DAV_PROPFIND_MAX (64ull * 1024ull * 1024ull)
#define DAV_PUT_COMMIT_MS (5 * 60 * 1000)
#define DAV_EXPECT_MS 1500
#define DAV_DRAIN_MAX (256u * 1024u) /* an error body read off to keep the connection */
#define DAV_REQ_MAX (DAV_URL_MAX * 3u + 4096u)
#define WORKER_STACK (256u * 1024u)
#define DAV_REDIR_PAIRS 16 /* pairs of servers whose first redirect is logged, per connection */

typedef struct {
    nio_t *io;
    http1_rd *rd;
    dav_origin_t origin; /* the origin this socket is connected to */
    int has_origin;
    int home;   /* reached at an address at home, not a public one (nio_home) */
    int busy;
    int dead;   /* drop when released (a reconnect happened, or it broke) */
    int reused; /* carried a request before */
    /* a 200 GET parked for a handle: its body, and where in the file it is */
    int parked;
    void *owner;
    int parked_drop; /* its framing or Connection cannot be reused after the body ends */
    uint64_t at;
    http1_body body;
} dconn_t;

typedef struct {
    xread_t *r;
    void *fh;
} wjob_t;

typedef struct {
    rconn_t c;
    int https;
    int step_ms;
    dav_origin_t origin;              /* the configured endpoint; credentials belong only here */
    char host_hdr[SMBP_HOST_MAX + 16]; /* the Host header and the Destination origin's authority */
    char root[SMBP_PATH_MAX];          /* "/" + base, no trailing slash; "" = the server's "/" */
    pthread_mutex_t mu;
    pthread_cond_t cv; /* a connection came back */
    int max_conns; /* concurrent connections/workers, 4..16 from the supported whitelist */
    dconn_t conns[DAV_MAX_CONNS];
    http_auth_t auth;
    /* windowed reads */
    pthread_cond_t wcv;    /* a job queued (workers) */
    pthread_cond_t donecv; /* a job done (the waiter) */
    wjob_t q[DAV_WIN_QUEUE];
    unsigned qhead, qlen;
    unsigned active; /* queued or running, not done */
    unsigned unseen; /* done since the last read_wait */
    pthread_t workers[DAV_MAX_CONNS];
    unsigned nworkers;
    int stop;
    int no_expect; /* the server did not answer Expect: 100-continue: PUTs no longer ask */
    /* redirects on this connection (redir_note): the pairs of servers seen, and the counts */
    uint64_t redir_seen[DAV_REDIR_PAIRS];
    unsigned redir_pairs;
    uint64_t redir_followed, redir_refused, redir_said;
} dav_t;

typedef struct {
    char *target; /* the encoded request target */
    uint64_t size;
    int write;
    /* a write: its connection once the PUT started */
    dconn_t *wc;
    uint64_t wpos;
    int failed;
} dfile_t;

typedef struct {
    struct dent {
        char *name;
        xkind_t kind;
        uint64_t size;
        uint64_t mtime;
        int bad;
    } *v;
    size_t n, cap, i;
} ddir_t;

static const xfs_ops_t k_dav_ops;

int davfs_owns(const xfs_t *fs) { return fs->ops == &k_dav_ops; }

/* A request head held an Authorization header (Basic is the password in base64): wiped before free. */
static void req_free(char *req) {
    if (req) {
        volatile char *v = req;
        size_t i;
        for (i = 0; i < DAV_REQ_MAX; i++) v[i] = 0;
        free(req);
    }
}

/* ---- connections ---- */

static int cancelled(const dav_t *d) { return d->c.cancel && *d->c.cancel; }

static long conn_read(void *arg, void *buf, size_t len) {
    dconn_t *k = arg;
    return nio_read(k->io, buf, len);
}

static int rd_cancelled(void *arg) {
    (void)arg;
    return 0; /* nio polls the cancel flag itself */
}

static void conn_drop_locked(dconn_t *k) {
    if (k->io) nio_close(k->io);
    k->io = NULL;
    k->parked = 0;
    k->owner = NULL;
    k->parked_drop = 0;
    k->reused = 0;
    k->dead = 0;
    k->has_origin = 0;
    k->home = 0;
    memset(&k->origin, 0, sizeof k->origin);
}

/* Whether a kept connection may carry a request that `reach` governs: one made to an address at
 * home is not for a request that has been to a server on the internet. */
static int conn_reach_ok(const dconn_t *k, nio_reach_t reach) { return reach != NIO_TO_PUBLIC || !k->home; }

/* A connection of the pool, busy and connected. `fresh` asks for a new one (the old one closed).
 * `reach`: which addresses it may be made to (NIO_TO_ANY for the saved server, else the rule for a
 * redirect: net_scope.h); *turned (may be NULL): the addresses the rule turned away. */
static int take(dav_t *d, dconn_t **out, int fresh, const dav_origin_t *origin, rfs_cert_t *cert, nio_reach_t reach,
                nio_turned_t *turned) {
    dconn_t *k = NULL;
    int i, rc;
    if (turned) memset(turned, 0, sizeof *turned);
    pthread_mutex_lock(&d->mu);
    for (;;) {
        if (cancelled(d)) {
            pthread_mutex_unlock(&d->mu);
            return XE_CANCELLED;
        }
        /* an idle, connected, unparked one */
        if (!fresh)
            for (i = 0; i < d->max_conns && !k; i++)
                if (!d->conns[i].busy && d->conns[i].io && !d->conns[i].parked && d->conns[i].has_origin &&
                    dav_origin_same(&d->conns[i].origin, origin) && conn_reach_ok(&d->conns[i], reach))
                    k = &d->conns[i];
        /* an empty slot */
        for (i = 0; i < d->max_conns && !k; i++)
            if (!d->conns[i].busy && !d->conns[i].io) k = &d->conns[i];
        /* an idle one whose parked answer (or connection) is given up */
        for (i = 0; i < d->max_conns && !k; i++)
            if (!d->conns[i].busy) k = &d->conns[i];
        if (k) break;
        {
            struct timespec ts;
            clock_gettime(CLOCK_REALTIME, &ts);
            ts.tv_sec += 1;
            pthread_cond_timedwait(&d->cv, &d->mu, &ts);
        }
    }
    k->busy = 1;
    if (fresh || k->parked || k->dead || !k->has_origin || !dav_origin_same(&k->origin, origin) ||
        !conn_reach_ok(k, reach))
        conn_drop_locked(k);
    k->origin = *origin;
    k->has_origin = 1;
    pthread_mutex_unlock(&d->mu);
    if (!k->rd) {
        k->rd = malloc(sizeof *k->rd);
        if (!k->rd) {
            pthread_mutex_lock(&d->mu);
            k->busy = 0;
            pthread_cond_broadcast(&d->cv);
            pthread_mutex_unlock(&d->mu);
            return XE_NOMEM;
        }
    }
    if (!k->io) {
        rc = nio_connect_to(&k->io, origin->host, origin->port, d->step_ms, d->c.cancel, reach, turned);
        if (rc == 0) k->home = nio_home(k->io);
        if (rc == 0 && origin->https) {
            /* The user's accepted key belongs to the configured origin only. A redirect
             * to another HTTPS origin gets normal CA, hostname and date verification,
             * never either an unverified socket or a recycled pin from this server. */
            if (dav_origin_same(origin, &d->origin))
                rc = nio_tls(k->io, origin->host, d->c.host_key, NULL, cert);
            else
                rc = nio_tls_public(k->io, origin->host, cert);
        }
        if (rc != 0) {
            if (rc == XE_TLS || rc == XE_HOST_KEY_UNKNOWN || rc == XE_HOST_KEY_CHANGED) {
                const char *shown = cert && cert->subject[0] && cert->issuer[0] ? cert->issuer : "";
                smbd_log("webdav TLS %s:%u (%s): xerr %d bearssl %d issuer \"%s\"; %s", origin->host,
                         (unsigned)origin->port,
                         origin->https && dav_origin_same(origin, &d->origin) ? "accepted key" : "public roots",
                         rc, nio_tls_error(k->io), shown,
                         origin->https && dav_origin_same(origin, &d->origin) ? "key not accepted"
                                                                           : "certificate not trusted for this name");
            }
            pthread_mutex_lock(&d->mu);
            conn_drop_locked(k);
            k->busy = 0;
            pthread_cond_broadcast(&d->cv);
            pthread_mutex_unlock(&d->mu);
            return rc;
        }
        http1_init(k->rd, conn_read, k, rd_cancelled);
    }
    nio_set_timeout(k->io, d->step_ms);
    *out = k;
    return 0;
}

/* Gives a connection back: kept (keep = 1, its answer read to the end) or closed. */
static void give(dav_t *d, dconn_t *k, int keep) {
    pthread_mutex_lock(&d->mu);
    if (!keep || k->dead) conn_drop_locked(k);
    else k->reused = 1;
    k->busy = 0;
    pthread_cond_broadcast(&d->cv);
    pthread_mutex_unlock(&d->mu);
}

/* ---- requests ---- */

typedef struct {
    http_digest_ch_t ch;
    int has_cr;
    uint64_t cr_start;
    int cr_bad;
    int has_loc; /* one Location came, and its value is where rh_arg_t said to put it */
    int loc_long;
    int loc_multi;
    int close;
} rh_t;

/* What the header callback is handed: the answer's fields, and where a Location's value goes
 * (DAV_URL_MAX bytes, on the heap: hop_t), NULL for a caller that follows no redirect. */
typedef struct {
    rh_t *rh;
    char *loc;
} rh_arg_t;

static int on_header(void *arg, const char *name, char *value, size_t vlen) {
    rh_arg_t *a = arg;
    rh_t *r = a->rh;
    if (!name) {
        memset(r, 0, sizeof *r);
        if (a->loc) a->loc[0] = '\0';
        return 0;
    }
    if (!strcasecmp(name, "WWW-Authenticate")) {
        http_digest_offer(&r->ch, value);
    } else if (!strcasecmp(name, "Content-Range")) {
        /* "bytes a-b/total" */
        uint64_t a0 = 0;
        size_t i = 0, k;
        r->has_cr = 1;
        if (strncasecmp(value, "bytes ", 6) != 0) {
            r->cr_bad = 1;
            return 0;
        }
        i = 6;
        while (value[i] == ' ') i++;
        k = i;
        while (value[i] >= '0' && value[i] <= '9') i++;
        if (i == k || value[i] != '-' || !http1_number(value + k, i - k, 10, &a0)) r->cr_bad = 1;
        else r->cr_start = a0;
    } else if (!strcasecmp(name, "Location")) {
        if (!a->loc) {
            /* nobody follows it */
        } else if (r->has_loc || r->loc_long || r->loc_multi) {
            r->loc_multi = 1;
        } else if (vlen < DAV_URL_MAX) {
            memcpy(a->loc, value, vlen);
            a->loc[vlen] = '\0';
            r->has_loc = 1;
        } else r->loc_long = 1;
    } else if (!strcasecmp(name, "Connection")) {
        if (strcasestr(value, "close")) r->close = 1;
    }
    return 0;
}

/* An answer's head from k into *h and *rh; a Location's value into `loc` (DAV_URL_MAX bytes) when
 * one is given. 0 or HTTP1_E_*. */
static int read_head(dconn_t *k, http1_head *h, rh_t *rh, char *loc) {
    rh_arg_t a;
    a.rh = rh;
    a.loc = loc;
    return http1_read_head(k->rd, h, on_header, &a);
}

static int rd_err(const dconn_t *k, int rc) {
    if (rc == HTTP1_E_NET) return k->rd->net == 0 ? XE_DISCONNECTED : (int)k->rd->net;
    if (rc == HTTP1_E_CANCELLED) return XE_CANCELLED;
    return XE_IO;
}

/* The request head into buf. -1 when it does not fit. The sign-in is written straight into buf,
 * which the caller wipes (req_free): nothing the size of a URL is built on the stack here. */
static int head_text(dav_t *d, const dav_origin_t *origin, int auth_allowed, char *buf, size_t cap,
                     const char *method, const char *target, const char *extra, int has_body, size_t blen, int chunked) {
    static const char auth_name[] = "Authorization: ";
    char host[DAV_URL_HOST_MAX + 16];
    const char *ua;
    int k, n;
    if (dav_origin_host_header(origin, host, sizeof host) != 0) return -1;
    ua = smbd_user_agent_for_host(d->c.user_agent, origin->host);
    k = snprintf(buf, cap, "%s %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: %s\r\nAccept-Encoding: identity\r\n", method,
                 target, host, ua);
    if (k < 0 || (size_t)k >= cap) return -1;
    if (auth_allowed) {
        size_t at = (size_t)k + sizeof auth_name - 1;
        int al;
        if (at + 3 > cap) return -1;
        pthread_mutex_lock(&d->mu);
        al = http_auth_header(&d->auth, method, target, buf + at, cap - at);
        pthread_mutex_unlock(&d->mu);
        if (al < 0 || at + (size_t)al + 3 > cap) return -1;
        if (al > 0) {
            memcpy(buf + k, auth_name, sizeof auth_name - 1);
            memcpy(buf + at + (size_t)al, "\r\n", 3);
            k = (int)(at + (size_t)al) + 2;
        } else {
            buf[k] = '\0'; /* no sign-in: nothing was written */
        }
    }
    if (extra) {
        n = snprintf(buf + k, cap - (size_t)k, "%s", extra);
        if (n < 0 || (size_t)n >= cap - (size_t)k) return -1;
        k += n;
    }
    if (chunked) {
        n = snprintf(buf + k, cap - (size_t)k, "Transfer-Encoding: chunked\r\n");
        if (n < 0 || (size_t)n >= cap - (size_t)k) return -1;
        k += n;
    } else if (has_body) {
        n = snprintf(buf + k, cap - (size_t)k, "Content-Length: %zu\r\n", blen);
        if (n < 0 || (size_t)n >= cap - (size_t)k) return -1;
        k += n;
    }
    if ((size_t)k + 3 > cap) return -1;
    memcpy(buf + k, "\r\n", 3);
    return k + 2;
}

/* After a 401: 1 when the request is worth sending again with the renewed sign-in. */
static int renew(dav_t *d, const rh_t *rh) {
    int again = 0;
    if (!rh->ch.ok) return 0;
    pthread_mutex_lock(&d->mu);
    if (d->auth.scheme == HTTP_AUTH_BASIC) {
        http_auth_use_digest(&d->auth, &rh->ch);
        again = 1;
    } else if (d->auth.scheme == HTTP_AUTH_DIGEST) {
        again = http_auth_renew(&d->auth, &rh->ch);
    }
    pthread_mutex_unlock(&d->mu);
    return again;
}

/* Reads off the rest of an answer to keep its connection; gives it back either way. */
static void finish(dav_t *d, dconn_t *k, const http1_head *h, const rh_t *rh, int no_body) {
    http1_body b;
    int keep = !rh->close && http1_body_init(&b, h, no_body, 0) == 0 && (h->has_length || h->chunked || no_body);
    if (keep && http1_body_drain(k->rd, &b, DAV_DRAIN_MAX) != 0) keep = 0;
    give(d, k, keep);
}

/* One request to the exact chosen URL. 0 returns a busy connection whose body is unread (finish()
 * it). A reused connection that the server had closed is tried once more on a fresh one, and a
 * same-origin 401 gets one renewed sign-in. Credentials never cross an origin boundary. `reach`:
 * take(); turned->n is not 0 only when no connection was made and the address rule turned some
 * away. `loc` (DAV_URL_MAX bytes, or NULL): where a Location's value goes. */
static int request_once(dav_t *d, const dav_url_t *url, nio_reach_t reach, nio_turned_t *turned, const char *method,
                        const char *extra, const void *body, size_t blen, dconn_t **out, http1_head *h, rh_t *rh,
                        char *loc, int timeout_ms, rfs_cert_t *cert) {
    char *req = malloc(DAV_REQ_MAX);
    int attempt, fresh = 0, renewed = 0, rc = XE_IO;
    int auth_allowed = dav_origin_same(&url->origin, &d->origin);
    if (!req) return XE_NOMEM;
    for (attempt = 0; attempt < 4; attempt++) {
        dconn_t *k;
        int n, was_reused;
        rc = take(d, &k, fresh, &url->origin, cert, reach, turned);
        if (rc != 0) break;
        if (turned) memset(turned, 0, sizeof *turned); /* connected: what fails from here on is not the rule's doing */
        was_reused = k->reused;
        n = head_text(d, &url->origin, auth_allowed, req, DAV_REQ_MAX, method, url->target, extra, body != NULL, blen, 0);
        if (n < 0) {
            give(d, k, 1);
            rc = XE_BAD_NAME;
            break;
        }
        rc = nio_write(k->io, req, (size_t)n);
        if (rc == 0 && body && blen) rc = nio_write(k->io, body, blen);
        if (rc == 0) rc = nio_flush(k->io);
        if (rc == 0) {
            nio_set_timeout(k->io, timeout_ms);
            rc = read_head(k, h, rh, loc);
            if (rc != 0) rc = rd_err(k, rc);
            else nio_set_timeout(k->io, d->step_ms);
        }
        if (rc != 0) {
            give(d, k, 0);
            /* a kept connection the server had closed: once more on a new one */
            if (was_reused && !fresh && (rc == XE_DISCONNECTED || rc == XE_IO)) {
                fresh = 1;
                continue;
            }
            break;
        }
        if (h->code == 401 && auth_allowed && !renewed && renew(d, rh)) {
            renewed = 1;
            finish(d, k, h, rh, !strcmp(method, "HEAD"));
            continue;
        }
        *out = k;
        req_free(req);
        return 0;
    }
    req_free(req);
    return rc;
}

/* ---- redirects ---- */

/* What following one request's redirects needs, on the heap for the length of the request: a URL
 * is 8 KiB and so is a Location. A stream install's reader thread runs this, and a thread's stack
 * on the PS5 is small; nothing of that size goes on one. */
typedef struct {
    dav_url_t cur;              /* the URL being asked */
    char location[DAV_URL_MAX]; /* where its answer sends the request */
    char asked[DAV_PATH_MAX];   /* the path being asked, read as an href's is (dav_href_path) */
    char named[DAV_PATH_MAX];   /* and the path of the place the answer names */
} hop_t;

/* A request that must be answered where it was asked: a folder's listing (its entries are matched
 * against the folder's own path, and uploads, renames and deletes go to the path the share has)
 * and the share's own folder. A redirect that names that same folder on the saved server is
 * followed (its slash added or left out). One that names another folder or another server is not,
 * and this says where it led, so the person can save that address: following it listed the folder
 * as empty, and uploads to it failed. */
typedef struct {
    int moved;                          /* the request was refused for that */
    char server[DAV_URL_HOST_MAX + 24]; /* "https://nas.example:5006"; "" when it cannot be shown */
    char path[200];                     /* the folder named there ("/dav/files"); "" when too long to
                                         * show whole, or not text */
} dav_moved_t;

/* The requests that name a folder, which a server may want asked for with a slash at its end. */
static int names_folder(const char *method) {
    return !strcmp(method, "PROPFIND") || !strcmp(method, "MKCOL") || !strcmp(method, "DELETE") ||
           !strcmp(method, "MOVE");
}

/* The path `u` names into `out` (DAV_PATH_MAX), read as an href's is: decoded, without the slash
 * at its end ("" when it cannot be read). 1 when it was read and `u` has no query. *slash: the
 * last byte of the path is a slash. */
static int bare_path(const dav_url_t *u, char *out, int *slash) {
    size_t n = strcspn(u->target, "?");
    int dir = 0;
    *slash = n > 0 && u->target[n - 1] == '/';
    if (dav_href_path(u->target, n, out, DAV_PATH_MAX, &dir) != 0) {
        out[0] = '\0';
        return 0;
    }
    return u->target[n] == '\0';
}

static void moved_fill(dav_moved_t *mv, const dav_url_t *to, const char *named) {
    char host[DAV_URL_HOST_MAX + 16];
    size_t i, n = strlen(named);
    int k;
    mv->moved = 1;
    mv->server[0] = '\0';
    mv->path[0] = '\0';
    if (dav_origin_host_header(&to->origin, host, sizeof host) != 0) return;
    k = snprintf(mv->server, sizeof mv->server, "%s://%s", to->origin.https ? "https" : "http", host);
    if (k < 0 || (size_t)k >= sizeof mv->server) {
        mv->server[0] = '\0';
        return;
    }
    /* the folder too, when all of it fits and it is text (a cut one would name another folder) */
    if (n >= sizeof mv->path) return;
    for (i = 0; i < n; i++)
        if ((unsigned char)named[i] < 0x20 || named[i] == 0x7f) return;
    memcpy(mv->path, named, n + 1);
}

/* The message for the person: the address to save instead. */
static void moved_detail(const dav_moved_t *mv, char *detail, size_t cap) {
    int k = -1;
    if (!detail || !cap) return;
    if (mv->server[0]) {
        k = snprintf(detail, cap, "the server redirects to %s%s; use that address", mv->server, mv->path);
        if (k < 0 || (size_t)k >= cap)
            k = snprintf(detail, cap, "the server redirects to %s; use that address", mv->server);
    }
    if (k < 0 || (size_t)k >= cap)
        k = snprintf(detail, cap, "the server redirects elsewhere; use the address it names");
    if (k < 0 || (size_t)k >= cap) detail[0] = '\0';
}

static uint64_t key_add(uint64_t k, const void *p, size_t n) {
    const unsigned char *b = p;
    while (n--) k = (k ^ *b++) * 0x100000001b3ull;
    return k;
}

/* What became of a redirect, for the log: each kind is said once for a pair of servers. */
enum {
    RN_FOLLOWED = 0,
    RN_ADDRESS,   /* the address rule (net_scope.h) */
    RN_DOWNGRADE, /* https to http */
    RN_HOPS,      /* more than DAV_URL_MAX_REDIRECTS in a row */
    RN_LOCATION,  /* no Location that can be used */
    RN_METHOD,    /* this request is not sent to another server */
    RN_STAY,      /* a listing, or the share's own folder, at another place */
    RN_303,       /* a 303 for a request that is not a read */
};

/* A redirect from one server to another was followed (RN_FOLLOWED) or not (any other kind):
 * counted, and 1 the first time this pair of servers is seen with this kind on the connection,
 * for the one line the log gets about it. A copy sent on to cloud storage is redirected for every
 * block; a line for each pushed what a failure had logged out of the log within a few GiB. */
static int redir_note(dav_t *d, const dav_origin_t *from, const dav_origin_t *to, int kind) {
    uint64_t key = 0xcbf29ce484222325ull;
    unsigned i;
    int first = 0;
    unsigned char bits[5];
    bits[0] = (unsigned char)kind;
    bits[1] = (unsigned char)(from->https ? 1 : 0);
    bits[2] = (unsigned char)(to->https ? 1 : 0);
    bits[3] = 0;
    bits[4] = 0;
    key = key_add(key, bits, sizeof bits);
    key = key_add(key, &from->port, sizeof from->port);
    key = key_add(key, from->host, strlen(from->host) + 1);
    key = key_add(key, &to->port, sizeof to->port);
    key = key_add(key, to->host, strlen(to->host) + 1);
    pthread_mutex_lock(&d->mu);
    if (kind != RN_FOLLOWED) d->redir_refused++;
    else d->redir_followed++;
    for (i = 0; i < d->redir_pairs && d->redir_seen[i] != key; i++) {
    }
    if (i == d->redir_pairs && d->redir_pairs < DAV_REDIR_PAIRS) {
        d->redir_seen[d->redir_pairs++] = key;
        d->redir_said++;
        first = 1;
    }
    pthread_mutex_unlock(&d->mu);
    return first;
}

/* The log's one line for a redirect that is not followed: who answered, the server the answer
 * names (`to`; NULL when it names none that can be read) and why. Servers and ports only, never a
 * path or a query: those of a redirect carry sign-in tokens, and the log goes into bug reports.
 * Said the first time for these two servers and this reason on the connection; the rest are
 * counted (dav_free). */
static void refused_log(dav_t *d, int kind, const char *method, const dav_origin_t *from, int code,
                        const dav_origin_t *to, const char *why) {
    if (!redir_note(d, from, to ? to : from, kind)) return;
    if (to)
        smbd_log("webdav redirect: %s %s:%u HTTP %d -> %s:%u refused: %s; more like it between these two are "
                 "counted, not logged",
                 method, from->host, (unsigned)from->port, code, to->host, (unsigned)to->port, why);
    else
        smbd_log("webdav redirect: %s %s:%u HTTP %d refused: %s; more like it are counted, not logged", method,
                 from->host, (unsigned)from->port, code, why);
}

/* Why the address rule turned a redirect away, in words for that line: the kinds of address it led
 * to (nio_turned_t). `back`: the redirect named the saved server again. `from_outside`: the
 * request was not at home any more. */
static void turned_text(const nio_turned_t *t, int back, int from_outside, int xerr, char *out, size_t cap) {
    static const struct {
        unsigned bit;
        const char *what;
    } kinds[] = {
        {NIO_NOT_LOOPBACK, "loopback"},
        {NIO_NOT_PRIVATE, "a private address"},
        {NIO_NOT_OWN, "the PS5's own address"},
        {NIO_NOT_LINKLOCAL, "a link-local address"},
        {NIO_NOT_MULTICAST, "a multicast or broadcast address"},
        {NIO_NOT_UNSPEC, "the unspecified address"},
        {NIO_NOT_UNREAD, "an address that cannot be read"},
    };
    size_t at = 0, i;
    int k, some = 0;
    if (!cap) return;
    k = snprintf(out, cap, "%s", back ? "the saved server's name now leads to " : "it leads to ");
    if (k > 0 && (size_t)k < cap) at = (size_t)k;
    for (i = 0; i < sizeof kinds / sizeof kinds[0]; i++) {
        if (!(t->why & kinds[i].bit)) continue;
        k = snprintf(out + at, cap - at, "%s%s", some ? " and " : "", kinds[i].what);
        if (k < 0 || (size_t)k >= cap - at) break; /* what fits is said; the line stays whole */
        at += (size_t)k;
        some = 1;
    }
    k = snprintf(out + at, cap - at, "%s%s (%d address%s, xerr %d)", some ? "" : "an address the rule does not allow",
                 back ? ", after a public one" : from_outside ? ", from a server on the internet" : "", t->n,
                 t->n == 1 ? "" : "es", xerr);
    if (k < 0 || (size_t)k >= cap - at) out[at] = '\0';
}

enum {
    REDIR_NO = 0,     /* not followed */
    REDIR_FOLLOW = 1, /* hp->cur is asked next */
    REDIR_SLASH = 2,  /* hp->cur's path is asked next, on the saved server */
};

/* What the redirect in hp->location leads to: the answer (status `code`) of the server `from` to
 * the request for hp->cur. REDIR_FOLLOW and REDIR_SLASH: hp->cur is now the URL the answer names.
 * REDIR_NO: not followed (logged; `mv`, when given, says where it led). Or XE_NOMEM.
 *
 * GET is allowed to follow a redirect to another origin (without its credentials). Unsafe
 * methods stay on the configured origin so an MKCOL/DELETE/MOVE can never be replayed on a
 * different host and a MOVE's request-local Destination header cannot become stale across
 * origins. All methods preserve their method and fixed body on 301/302/307/308. A 303 is only
 * followed for GET/HEAD; in particular PROPFIND never turns into GET. HTTPS never becomes HTTP.
 *
 * One answer is taken before any of that (REDIR_SLASH): the slash a server adds to a folder that
 * was asked for without it. The request is asked again with the slash on the server it was sent
 * to, whatever server the answer names: a server behind a proxy writes its own name, its own port
 * or "http" there. That is how it was before redirects were followed (the Location's path was
 * all that was read), and a share on such a server must go on opening. Only the saved server's
 * own answer to a request that names a folder is read this way, and nothing is sent anywhere
 * else for it.
 *
 * `stay` (a decoded path, or NULL) and `mv`: dav_moved_t. */
static int redirect_next(dav_t *d, hop_t *hp, const dav_origin_t *from, int code, const char *method,
                         const char *stay, dav_moved_t *mv) {
    int a_slash = 0, n_slash = 0, a_bare, n_bare, r;
    a_bare = names_folder(method) && dav_origin_same(from, &d->origin) && bare_path(&hp->cur, hp->asked, &a_slash);
    r = dav_url_redirect(&hp->cur, code, hp->location, &hp->cur);
    if (r == DAV_URL_REDIRECT_NOMEM) return XE_NOMEM;
    if (r == DAV_URL_REDIRECT_DOWNGRADE) {
        /* where it leads all the same: that may be no more than the folder's slash, and a
         * listing that is not followed names the place */
        int r2 = dav_url_resolve(&hp->cur, hp->location, &hp->cur);
        if (r2 == DAV_URL_ENOMEM) return XE_NOMEM;
        if (r2 != 0) {
            refused_log(d, RN_DOWNGRADE, method, from, code, NULL, "https to http");
            return REDIR_NO;
        }
    } else if (r != DAV_URL_FOLLOW) {
        refused_log(d, RN_LOCATION, method, from, code, NULL,
                    r == DAV_URL_REDIRECT_TOO_LONG ? "its Location is too long"
                                                   : "its Location is not an http or https address that can be used");
        return REDIR_NO;
    }
    n_bare = bare_path(&hp->cur, hp->named, &n_slash);
    if (a_bare && n_bare && !a_slash && n_slash && !strcmp(hp->asked, hp->named)) return REDIR_SLASH;
    if (r == DAV_URL_REDIRECT_DOWNGRADE) {
        refused_log(d, RN_DOWNGRADE, method, from, code, &hp->cur.origin, "https to http");
        if (stay && mv) moved_fill(mv, &hp->cur, hp->named);
        return REDIR_NO;
    }
    if (!dav_origin_same(from, &hp->cur.origin) && !dav_url_method_may_cross_origin(method)) {
        refused_log(d, RN_METHOD, method, from, code, &hp->cur.origin, "this request is not sent to another server");
        return REDIR_NO;
    }
    if (stay && !(n_bare && dav_origin_same(&hp->cur.origin, &d->origin) && !strcmp(hp->named, stay))) {
        if (mv) moved_fill(mv, &hp->cur, hp->named);
        refused_log(d, RN_STAY, method, from, code, &hp->cur.origin,
                    "a listing and the share's own folder are not followed to another folder or server");
        return REDIR_NO;
    }
    if (code == 303 && !dav_url_method_may_303(method)) {
        refused_log(d, RN_303, method, from, code, &hp->cur.origin, "a 303 would turn this request into a GET");
        return REDIR_NO;
    }
    return REDIR_FOLLOW;
}

/* One request, with the redirects its answers name (redirect_next). 0 returns a busy connection
 * whose body is unread (finish() it).
 *
 * Where a redirect may lead is net_scope.h's rule, applied to the address the next connection is
 * made to: a request that has left the saved server never goes to loopback, a link-local or a
 * multicast address, and goes to an address at home (the console's own too) only while every
 * server it has been to, the saved one first, was itself at home. A redirect back to the saved
 * server is held to the second half of that too.
 *
 * `stay` (a decoded path, or NULL) and `mv`: dav_moved_t. */
static int request(dav_t *d, const char *method, const char *target, const char *extra, const void *body, size_t blen,
                   dconn_t **out, http1_head *h, rh_t *rh, int timeout_ms, rfs_cert_t *cert, const char *stay,
                   dav_moved_t *mv) {
    hop_t *hp;
    dav_origin_t from = d->origin;
    unsigned hops = 0;
    int home = 1, code = 0, rc;
    if (mv) memset(mv, 0, sizeof *mv);
    hp = malloc(sizeof *hp);
    if (!hp) return XE_NOMEM;
    if (dav_url_init(&hp->cur, &d->origin, target) != 0) {
        free(hp);
        return XE_BAD_NAME;
    }
    for (;;) {
        dconn_t *k;
        int saved = dav_origin_same(&hp->cur.origin, &d->origin);
        nio_turned_t turned = {0, 0};
        /* The saved server, as the request was made, is not judged: it is the address the person
         * typed. Named again by a redirect it is the same server by its name only, and a name can
         * lead to another address at the next connection (whoever answers for the name decides):
         * a request that is not at home then reaches a public address there, or nothing. */
        nio_reach_t reach = saved && (!hops || home) ? NIO_TO_ANY : home ? NIO_TO_HOME : NIO_TO_PUBLIC;
        rc = request_once(d, &hp->cur, reach, &turned, method, extra, body, blen, &k, h, rh, hp->location, timeout_ms,
                          cert);
        if (rc != 0) {
            if (hops && turned.n) {
                char why[200];
                turned_text(&turned, saved, reach == NIO_TO_PUBLIC, rc, why, sizeof why);
                refused_log(d, RN_ADDRESS, method, &from, code, &hp->cur.origin, why);
                rc = XE_IO;
            } else if (hops && rc != XE_CANCELLED) {
                smbd_log("webdav redirect: %s %s:%u not reached after %u redirect%s (xerr %d)", method,
                         hp->cur.origin.host, (unsigned)hp->cur.origin.port, hops, hops == 1 ? "" : "s", rc);
            }
            break;
        }
        if (h->code != 301 && h->code != 302 && h->code != 303 && h->code != 307 && h->code != 308) {
            *out = k;
            break;
        }
        code = h->code;
        home = home && k->home;
        from = hp->cur.origin;
        finish(d, k, h, rh, !strcmp(method, "HEAD"));
        rc = XE_IO; /* a redirect that is not followed */
        if (hops >= DAV_URL_MAX_REDIRECTS) {
            refused_log(d, RN_HOPS, method, &from, code, NULL, "too many redirects in a row");
        } else if (!rh->has_loc || rh->loc_long || rh->loc_multi) {
            refused_log(d, RN_LOCATION, method, &from, code, NULL,
                        rh->loc_long ? "its Location is too long" : "no single Location in the answer");
        } else {
            int next = redirect_next(d, hp, &from, code, method, stay, mv);
            if (next == REDIR_FOLLOW || next == REDIR_SLASH) {
                hops++;
                if (redir_note(d, &from, &hp->cur.origin, RN_FOLLOWED))
                    smbd_log("webdav redirect: %s %s:%u HTTP %d -> %s:%u (hop %u/%u)%s; more between these two are "
                             "counted, not logged",
                             method, from.host, (unsigned)from.port, code, hp->cur.origin.host,
                             (unsigned)hp->cur.origin.port, hops, DAV_URL_MAX_REDIRECTS,
                             next == REDIR_SLASH ? ": the folder's slash, asked again on the saved server" : "");
                if (next == REDIR_SLASH) hp->cur.origin = d->origin;
                continue;
            }
            if (next < 0) rc = next;
        }
        /* a redirect a listing or the share's own folder could not follow: the person is told */
        if (mv && rc == XE_IO) mv->moved = 1;
        break;
    }
    free(hp);
    return rc;
}

/* An HTTP status as an xerr_t (0 for 2xx). */
static int status_err(int code) {
    if (code >= 200 && code < 300) return 0;
    switch (code) {
    case 401:
    case 403: return XE_AUTH;
    case 404:
    case 410:
    case 409: return XE_NOT_FOUND;
    case 412: return XE_EXISTS;
    case 423: return XE_ACCESS;
    case 507: return XE_NO_SPACE;
    default: return XE_IO;
    }
}

/* ---- paths ---- */

/* The decoded server path of `rel` ("" or "a/b"): root + "/" + rel; "" for the server's "/". */
static int full_path(const dav_t *d, const char *rel, char *out, size_t cap) {
    int k;
    while (*rel == '/') rel++;
    k = snprintf(out, cap, "%s%s%s", d->root, rel[0] ? "/" : "", rel);
    return k < 0 || (size_t)k >= cap ? -1 : 0;
}

/* The encoded request target of a decoded server path (+ "/" for a collection). */
static char *target_of(const char *full, int slash) {
    size_t cap = strlen(full) * 3 + 4;
    char *t = malloc(cap);
    int n;
    if (!t) return NULL;
    n = dav_encode_path(full[0] ? full : "/", t, cap);
    if (n < 0) {
        free(t);
        return NULL;
    }
    if (slash && n > 0 && t[n - 1] != '/') {
        t[n] = '/';
        t[n + 1] = '\0';
    }
    return t;
}

/* ---- PROPFIND ---- */

typedef struct {
    const char *self;   /* the decoded path asked about */
    int depth;
    ddir_t *dir;        /* depth 1: the children */
    dav_item_t *one;    /* depth 0: the item itself */
    int found;
    int err;
} pf_t;

static int pf_item(void *arg, const dav_item_t *it) {
    pf_t *p = arg;
    size_t sl = strlen(p->self);
    const char *name;
    if (!strcmp(it->path, p->self)) {
        if (p->one) *p->one = *it;
        p->found = 1;
        return 0;
    }
    if (p->depth == 0) {
        /* a server that answers a file's PROPFIND with another href for it: take the first */
        if (p->one && !p->found) {
            *p->one = *it;
            p->found = 1;
        }
        return 0;
    }
    /* a child: "<self>/<name>" with no further slash */
    if (strncmp(it->path, p->self, sl) != 0 || it->path[sl] != '/') return 0;
    name = it->path + sl + 1;
    if (!name[0] || strchr(name, '/')) return 0;
    {
        ddir_t *d = p->dir;
        struct dent *e;
        if (d->n >= DAV_LIST_MAX) return 0;
        if (d->n == d->cap) {
            size_t nc = d->cap ? d->cap * 2 : 64;
            struct dent *nv = realloc(d->v, nc * sizeof *nv);
            if (!nv) {
                p->err = XE_NOMEM;
                return 1;
            }
            d->v = nv;
            d->cap = nc;
        }
        e = &d->v[d->n];
        memset(e, 0, sizeof *e);
        e->name = strdup(name);
        if (!e->name) {
            p->err = XE_NOMEM;
            return 1;
        }
        e->kind = it->is_dir ? XK_DIR : XK_FILE;
        e->size = it->is_dir ? 0 : it->size;
        e->mtime = it->mtime > 0 ? (uint64_t)it->mtime : 0;
        e->bad = !smbp_name_readable(name);
        d->n++;
    }
    return 0;
}

/* PROPFIND of `full`. depth 0 or 1; depth PF_QUOTA = depth 0 asking for quota-available-bytes. */
#define PF_QUOTA 2
static int propfind(dav_t *d, const char *full, int depth, ddir_t *dir, dav_item_t *one, char *detail, size_t dcap,
                    rfs_cert_t *cert) {
    const char *body = depth == PF_QUOTA ? DAV_PROPFIND_QUOTA_BODY : DAV_PROPFIND_BODY;
    char *target;
    int rc, stay;
    if (depth == PF_QUOTA) depth = 0;
    /* A listing, and the share's own folder, are answered where they were asked (dav_moved_t): the
     * entries below are matched against `full`, which is then the path that answered (its slash
     * apart). Any other item may be answered from where the server keeps it (the one item it names
     * is taken). */
    stay = depth == 1 || !strcmp(full, d->root);
    target = target_of(full, depth == 1);
    if (!target) return XE_BAD_NAME;
    do {
        dconn_t *k;
        http1_head h;
        rh_t rh;
        http1_body b;
        dav_xml_t *x;
        pf_t pf;
        dav_moved_t mv;
        uint64_t seen = 0;
        rc = request(d, "PROPFIND", target, depth ? "Depth: 1\r\nContent-Type: application/xml; charset=utf-8\r\n"
                                                  : "Depth: 0\r\nContent-Type: application/xml; charset=utf-8\r\n",
                     body, strlen(body), &k, &h, &rh, d->step_ms, cert, stay ? full : NULL, stay ? &mv : NULL);
        if (rc != 0) {
            if (stay && mv.moved) moved_detail(&mv, detail, dcap);
            break;
        }
        if (h.code == 405 || h.code == 501) {
            finish(d, k, &h, &rh, 0);
            if (detail && dcap)
                snprintf(detail, dcap, "the server does not answer PROPFIND (HTTP %d): not a WebDAV server, or the "
                                       "folder is not under its WebDAV root", h.code);
            rc = XE_IO;
            break;
        }
        if (h.code != 207 && h.code != 200) {
            smbd_log("webdav PROPFIND %s:%u: HTTP %d; not a usable WebDAV answer", k->origin.host,
                     (unsigned)k->origin.port, h.code);
            finish(d, k, &h, &rh, 0);
            rc = status_err(h.code);
            if (rc == XE_AUTH && detail && dcap) snprintf(detail, dcap, "the server refused the sign-in (HTTP %d)", h.code);
            else if (detail && dcap && rc == XE_IO) snprintf(detail, dcap, "PROPFIND answered HTTP %d", h.code);
            break;
        }
        x = malloc(sizeof *x);
        if (!x) {
            give(d, k, 0);
            rc = XE_NOMEM;
            break;
        }
        memset(&pf, 0, sizeof pf);
        pf.self = full;
        pf.depth = depth;
        pf.dir = dir;
        pf.one = one;
        dav_xml_init(x, pf_item, &pf);
        rc = http1_body_init(&b, &h, 0, !h.has_length && !h.chunked) == 0 ? 0 : XE_IO;
        while (rc == 0) {
            const unsigned char *p;
            size_t n;
            int r = http1_body_peek(k->rd, &b, &p, &n);
            if (r == 1) break;
            if (r < 0) {
                rc = rd_err(k, r);
                break;
            }
            seen += n;
            if (seen > DAV_PROPFIND_MAX) {
                rc = XE_IO;
                break;
            }
            r = dav_xml_feed(x, p, n);
            http1_body_consume(k->rd, &b, n);
            if (r < 0) rc = XE_IO;
            else if (r > 0) rc = pf.err ? pf.err : XE_NOMEM;
        }
        if (rc == 0 && dav_xml_end(x) != 0) rc = XE_IO;
        if (rc == XE_IO && detail && dcap && !detail[0]) snprintf(detail, dcap, "the server's PROPFIND answer is not readable");
        free(x);
        give(d, k, rc == 0 && b.mode == 3 && !rh.close && (h.has_length || h.chunked));
        if (rc == 0 && depth == 0 && !pf.found) rc = XE_NOT_FOUND;
        break;
    } while (0);
    free(target);
    return rc;
}

/* ---- ops ---- */

static int d_stat(xfs_t *fs, const char *path, xstat_t *st) {
    dav_t *d = fs->impl;
    char full[SMBP_PATH_MAX + 512];
    dav_item_t *it;
    int rc;
    if (full_path(d, path, full, sizeof full) != 0) return XE_BAD_NAME;
    it = malloc(sizeof *it);
    if (!it) return XE_NOMEM;
    memset(it, 0, sizeof *it);
    rc = propfind(d, full, 0, NULL, it, NULL, 0, NULL);
    if (rc == 0) {
        st->kind = it->is_dir ? XK_DIR : XK_FILE;
        st->size = it->is_dir ? 0 : it->size;
        st->mtime = it->mtime > 0 ? (uint64_t)it->mtime : 0;
    }
    free(it);
    return rc;
}

static void free_dir(ddir_t *dd) {
    size_t i;
    for (i = 0; i < dd->n; i++) free(dd->v[i].name);
    free(dd->v);
    free(dd);
}

static int d_opendir(xfs_t *fs, const char *path, void **dir) {
    dav_t *d = fs->impl;
    char full[SMBP_PATH_MAX + 512];
    ddir_t *dd;
    dav_item_t *self;
    int rc;
    if (full_path(d, path, full, sizeof full) != 0) return XE_BAD_NAME;
    dd = calloc(1, sizeof *dd);
    self = calloc(1, sizeof *self);
    if (!dd || !self) {
        free(dd);
        free(self);
        return XE_NOMEM;
    }
    rc = propfind(d, full, 1, dd, self, NULL, 0, NULL);
    /* the folder itself is listed in its answer; a file asked for as a folder is not one */
    if (rc == 0 && dd->n == 0 && self->path[0] && !self->is_dir && !strcmp(self->path, full)) rc = XE_NOT_DIR;
    free(self);
    if (rc != 0) {
        free_dir(dd);
        return rc;
    }
    *dir = dd;
    return 0;
}

static int d_readdir(xfs_t *fs, void *dir, char *name, size_t cap, xstat_t *st) {
    ddir_t *dd = dir;
    struct dent *e;
    (void)fs;
    if (dd->i >= dd->n) return 0;
    e = &dd->v[dd->i++];
    if (e->bad || strlen(e->name) >= cap) return XE_BAD_NAME;
    memcpy(name, e->name, strlen(e->name) + 1);
    st->kind = e->kind;
    st->size = e->size;
    st->mtime = e->mtime;
    return 1;
}

static void d_closedir(xfs_t *fs, void *dir) {
    (void)fs;
    if (dir) free_dir(dir);
}

/* A request whose status is all that matters. A same-origin redirect is followed with the same
 * method, and a collection's trailing-slash redirect is asked again here whatever server it names
 * (redirect_next). Other cross-origin redirects are refused; only the read-only operations in
 * request() may leave the configured origin. */
static int simple(dav_t *d, const char *method, const char *target, const char *extra, int *code) {
    dconn_t *k;
    http1_head h;
    rh_t rh;
    int rc = request(d, method, target, extra, NULL, 0, &k, &h, &rh, d->step_ms, NULL, NULL, NULL);
    if (rc != 0) return rc;
    *code = h.code;
    if (h.code < 200 || h.code >= 300)
        smbd_log("webdav %s %s:%u: HTTP %d (xerr %d)", method, k->origin.host,
                 (unsigned)k->origin.port, h.code, status_err(h.code));
    finish(d, k, &h, &rh, 0);
    return rc;
}

static int d_mkdir(xfs_t *fs, const char *path) {
    dav_t *d = fs->impl;
    char full[SMBP_PATH_MAX + 512], *t;
    int rc, code = 0;
    if (full_path(d, path, full, sizeof full) != 0 || !(t = target_of(full, 0))) return XE_BAD_NAME;
    rc = simple(d, "MKCOL", t, NULL, &code);
    free(t);
    if (rc != 0) return rc;
    if (code == 405) return XE_EXISTS;
    return status_err(code);
}

static int d_unlink(xfs_t *fs, const char *path) {
    dav_t *d = fs->impl;
    char full[SMBP_PATH_MAX + 512], *t;
    xstat_t st;
    int rc, code = 0;
    if (!path[0]) return XE_BAD_REQUEST;
    /* DELETE of a collection removes its whole tree: a file only */
    if ((rc = d_stat(fs, path, &st)) != 0) return rc;
    if (st.kind == XK_DIR) return XE_IS_DIR;
    if (full_path(d, path, full, sizeof full) != 0 || !(t = target_of(full, 0))) return XE_BAD_NAME;
    rc = simple(d, "DELETE", t, NULL, &code);
    free(t);
    return rc != 0 ? rc : status_err(code);
}

static int d_rmdir(xfs_t *fs, const char *path) {
    dav_t *d = fs->impl;
    char full[SMBP_PATH_MAX + 512], *t;
    void *dir = NULL;
    int rc, code = 0;
    if (!path[0]) return XE_BAD_REQUEST;
    /* only an empty folder (DELETE would take a whole tree) */
    if ((rc = d_opendir(fs, path, &dir)) != 0) return rc;
    rc = ((ddir_t *)dir)->n ? XE_IO : 0;
    d_closedir(fs, dir);
    if (rc != 0) return rc;
    if (full_path(d, path, full, sizeof full) != 0 || !(t = target_of(full, 1))) return XE_BAD_NAME;
    rc = simple(d, "DELETE", t, NULL, &code);
    free(t);
    return rc != 0 ? rc : status_err(code);
}

static int d_rename(xfs_t *fs, const char *from, const char *to, int replace) {
    dav_t *d = fs->impl;
    char ff[SMBP_PATH_MAX + 512], ft[SMBP_PATH_MAX + 512], *tf, *tt, *extra;
    int rc, code = 0;
    size_t cap;
    if (full_path(d, from, ff, sizeof ff) != 0 || full_path(d, to, ft, sizeof ft) != 0) return XE_BAD_NAME;
    tf = target_of(ff, 0);
    tt = target_of(ft, 0);
    cap = (tt ? strlen(tt) : 0) + sizeof d->host_hdr + 64;
    extra = malloc(cap);
    if (!tf || !tt || !extra) {
        free(tf);
        free(tt);
        free(extra);
        return XE_NOMEM;
    }
    snprintf(extra, cap, "Destination: %s://%s%s\r\nOverwrite: %s\r\n", d->https ? "https" : "http", d->host_hdr, tt,
             replace ? "T" : "F");
    rc = simple(d, "MOVE", tf, extra, &code);
    free(tf);
    free(tt);
    free(extra);
    return rc != 0 ? rc : status_err(code);
}

static int d_free_space(xfs_t *fs, const char *path, uint64_t *out) {
    dav_t *d = fs->impl;
    char full[SMBP_PATH_MAX + 512];
    dav_item_t *it = calloc(1, sizeof *it);
    int rc;
    if (!it) return XE_NOMEM;
    rc = full_path(d, path, full, sizeof full) != 0 ? XE_BAD_NAME : propfind(d, full, PF_QUOTA, NULL, it, NULL, 0, NULL);
    if (rc == 0 && !it->has_quota) rc = XE_NOT_SUPPORTED;
    if (rc == 0) *out = it->quota_avail;
    free(it);
    return rc;
}

/* ---- reads ---- */

static int d_open_read(xfs_t *fs, const char *path, void **fh) {
    dav_t *d = fs->impl;
    char full[SMBP_PATH_MAX + 512];
    xstat_t st;
    dfile_t *f;
    int rc = d_stat(fs, path, &st);
    if (rc != 0) return rc;
    if (st.kind == XK_DIR) return XE_IS_DIR;
    if (full_path(d, path, full, sizeof full) != 0) return XE_BAD_NAME;
    f = calloc(1, sizeof *f);
    if (!f) return XE_NOMEM;
    f->target = target_of(full, 0);
    if (!f->target) {
        free(f);
        return XE_NOMEM;
    }
    f->size = st.size;
    *fh = f;
    return 0;
}

/* Reads from a 200 body parked (or just started) on k for `f`, at k->at == off. */
static long long read_body(dav_t *d, dconn_t *k, uint8_t *buf, size_t n) {
    size_t got = 0;
    (void)d;
    while (got < n) {
        long r = http1_body_read(k->rd, &k->body, buf + got, n - got);
        if (r < 0) return rd_err(k, (int)r);
        if (r == 0) break;
        got += (size_t)r;
    }
    k->at += got;
    return (long long)got;
}

static long long d_pread(xfs_t *fs, void *fh, void *buf, size_t n, uint64_t off) {
    dav_t *d = fs->impl;
    dfile_t *f = fh;
    dconn_t *k = NULL;
    http1_head h;
    rh_t rh;
    char range[96];
    int i, rc;
    long long got;
    if (!f || f->write) return XE_BAD_REQUEST;
    if (n == 0) return 0;
    /* a parked whole-file answer for this handle, sitting at off */
    pthread_mutex_lock(&d->mu);
    for (i = 0; i < d->max_conns; i++) {
        dconn_t *c = &d->conns[i];
        if (!c->busy && c->parked && c->owner == f && c->at == off && c->io && !c->dead) {
            k = c;
            k->busy = 1;
            break;
        }
    }
    pthread_mutex_unlock(&d->mu);
    if (k) {
        got = read_body(d, k, buf, n);
        pthread_mutex_lock(&d->mu);
        if (got < 0 || k->body.mode == 3) {
            int keep = got >= 0 && k->body.mode == 3 && !k->parked_drop;
            k->parked = 0;
            k->owner = NULL;
            k->parked_drop = 0;
            if (!keep) conn_drop_locked(k);
            else k->reused = 1;
        }
        k->busy = 0;
        pthread_cond_broadcast(&d->cv);
        pthread_mutex_unlock(&d->mu);
        return got;
    }
    if (f->size && off >= f->size) return 0;
    snprintf(range, sizeof range, "Range: bytes=%llu-%llu\r\n", (unsigned long long)off,
             (unsigned long long)(off + n - 1));
    rc = request(d, "GET", f->target, range, NULL, 0, &k, &h, &rh, d->step_ms, NULL, NULL, NULL);
    if (rc != 0) return rc;
    if (h.code == 416) {
        finish(d, k, &h, &rh, 0);
        return 0;
    }
    if (h.code == 206) {
        http1_body b;
        size_t want = n;
        if (rh.has_cr && (rh.cr_bad || rh.cr_start != off)) {
            smbd_log("webdav GET %s:%u: HTTP 206 with a mismatched Content-Range for offset %llu",
                     k->origin.host, (unsigned)k->origin.port, (unsigned long long)off);
            give(d, k, 0); /* bytes from elsewhere must not be copied as if they were these */
            return XE_IO;
        }
        if (http1_body_init(&b, &h, 0, !h.has_length && !h.chunked) != 0) {
            smbd_log("webdav GET %s:%u: HTTP 206 has invalid body framing", k->origin.host,
                     (unsigned)k->origin.port);
            give(d, k, 0);
            return XE_IO;
        }
        k->body = b;
        k->at = off;
        got = read_body(d, k, buf, want);
        if (got < 0) {
            give(d, k, 0);
            return got;
        }
        /* more than asked: not reused (the rest is not read) */
        give(d, k, k->body.mode == 3 && !rh.close && (h.has_length || h.chunked));
        return got;
    }
    if (h.code == 200) {
        if (off != 0) {
            smbd_log("webdav GET %s:%u: HTTP 200 ignored Range at offset %llu", k->origin.host,
                     (unsigned)k->origin.port, (unsigned long long)off);
            give(d, k, 0);
            return XE_NOT_SUPPORTED; /* the server does not support partial reads */
        }
        if (http1_body_init(&k->body, &h, 0, !h.has_length && !h.chunked) != 0) {
            smbd_log("webdav GET %s:%u: HTTP 200 has invalid body framing", k->origin.host,
                     (unsigned)k->origin.port);
            give(d, k, 0);
            return XE_IO;
        }
        k->at = 0;
        got = read_body(d, k, buf, n);
        pthread_mutex_lock(&d->mu);
        if (got < 0) {
            conn_drop_locked(k);
        } else if (k->body.mode == 3) {
            if (rh.close || (!h.has_length && !h.chunked)) conn_drop_locked(k);
            else k->reused = 1;
        } else {
            k->parked = 1; /* the rest stays on this connection for the next read from here */
            k->owner = f;
            k->parked_drop = rh.close || (!h.has_length && !h.chunked);
        }
        k->busy = 0;
        pthread_cond_broadcast(&d->cv);
        pthread_mutex_unlock(&d->mu);
        return got;
    }
    rc = status_err(h.code);
    smbd_log("webdav GET %s:%u: HTTP %d at offset %llu (xerr %d)", k->origin.host,
             (unsigned)k->origin.port, h.code, (unsigned long long)off, rc ? rc : XE_IO);
    finish(d, k, &h, &rh, 0);
    return rc ? rc : XE_IO;
}

/* Parked answers of a handle that goes: their connections cannot carry another request. */
static void unpark(dav_t *d, dfile_t *f) {
    int i;
    pthread_mutex_lock(&d->mu);
    for (i = 0; i < d->max_conns; i++)
        if (d->conns[i].parked && d->conns[i].owner == f) {
            if (d->conns[i].busy) d->conns[i].dead = 1;
            else conn_drop_locked(&d->conns[i]);
            d->conns[i].owner = NULL;
        }
    pthread_mutex_unlock(&d->mu);
}

/* ---- windowed reads ---- */

static void *worker(void *arg) {
    xfs_t fs;
    dav_t *d = arg;
    fs.ops = &k_dav_ops;
    fs.impl = d;
    pthread_mutex_lock(&d->mu);
    for (;;) {
        wjob_t j;
        long long got;
        while (!d->stop && d->qlen == 0) pthread_cond_wait(&d->wcv, &d->mu);
        if (d->stop) break;
        j = d->q[d->qhead];
        d->qhead = (d->qhead + 1) % DAV_WIN_QUEUE;
        d->qlen--;
        pthread_mutex_unlock(&d->mu);
        got = d_pread(&fs, j.fh, j.r->buf, j.r->len, j.r->off);
        pthread_mutex_lock(&d->mu);
        j.r->got = got;
        j.r->done = 1;
        d->active--;
        d->unseen++;
        pthread_cond_broadcast(&d->donecv);
    }
    pthread_mutex_unlock(&d->mu);
    return NULL;
}

static size_t d_read_window(xfs_t *fs) {
    (void)fs;
    return DAV_WIN_BLOCK;
}

static int d_read_start(xfs_t *fs, void *fh, xread_t *r) {
    dav_t *d = fs->impl;
    int rc = 0;
    pthread_mutex_lock(&d->mu);
    if (d->active >= (unsigned)d->max_conns) {
        rc = d->active ? 1 : XE_BUSY;
    } else {
        /* a worker per read in flight, made as they are first needed */
        if (d->nworkers <= d->active) {
            pthread_attr_t at;
            pthread_attr_init(&at);
            pthread_attr_setstacksize(&at, WORKER_STACK);
            if (pthread_create(&d->workers[d->nworkers], &at, worker, d) == 0) d->nworkers++;
            pthread_attr_destroy(&at);
        }
        if (d->nworkers == 0) {
            rc = XE_NOMEM;
        } else if (d->nworkers <= d->active) {
            rc = d->active ? 1 : XE_NOMEM;
        } else {
            r->done = 0;
            r->got = 0;
            d->q[(d->qhead + d->qlen) % DAV_WIN_QUEUE].r = r;
            d->q[(d->qhead + d->qlen) % DAV_WIN_QUEUE].fh = fh;
            d->qlen++;
            d->active++;
            pthread_cond_signal(&d->wcv);
        }
    }
    pthread_mutex_unlock(&d->mu);
    return rc;
}

static int d_read_wait(xfs_t *fs) {
    dav_t *d = fs->impl;
    /* reads end on the workers whenever they do: one that ended since the last wait counts */
    pthread_mutex_lock(&d->mu);
    while (!d->unseen && d->active) pthread_cond_wait(&d->donecv, &d->mu);
    d->unseen = 0;
    pthread_mutex_unlock(&d->mu);
    return 0;
}

/* ---- writes ---- */

static int d_open_write(xfs_t *fs, const char *path, int resume, void **fh) {
    dav_t *d = fs->impl;
    char full[SMBP_PATH_MAX + 512];
    dfile_t *f;
    if (resume) return XE_NOT_SUPPORTED; /* no partial PUT: the copy writes the file again from 0 */
    if (full_path(d, path, full, sizeof full) != 0) return XE_BAD_NAME;
    f = calloc(1, sizeof *f);
    if (!f) return XE_NOMEM;
    f->write = 1;
    f->target = target_of(full, 0);
    if (!f->target) {
        free(f);
        return XE_NOMEM;
    }
    *fh = f;
    return 0;
}

/* The PUT's head, on a connection of the handle's own. Under Digest it waits briefly for the
 * server's 100 Continue (or its refusal) first, so a stale nonce is renewed before the body. */
static int put_start(dav_t *d, dfile_t *f) {
    char *req = malloc(DAV_REQ_MAX);
    int attempt, rc = XE_IO;
    if (!req) return XE_NOMEM;
    for (attempt = 0; attempt < 3; attempt++) {
        dconn_t *k;
        int n, digest, was_reused;
        http1_head h;
        rh_t rh;
        rc = take(d, &k, attempt > 0, &d->origin, NULL, NIO_TO_ANY, NULL);
        if (rc != 0) break;
        was_reused = k->reused;
        pthread_mutex_lock(&d->mu);
        digest = d->auth.scheme == HTTP_AUTH_DIGEST && !d->no_expect;
        pthread_mutex_unlock(&d->mu);
        n = head_text(d, &d->origin, 1, req, DAV_REQ_MAX, "PUT", f->target,
                      digest ? "Content-Type: application/octet-stream\r\nExpect: 100-continue\r\n"
                             : "Content-Type: application/octet-stream\r\n",
                      0, 0, 1);
        if (n < 0) {
            give(d, k, 1);
            rc = XE_BAD_NAME;
            break;
        }
        rc = nio_write(k->io, req, (size_t)n);
        if (rc == 0) rc = nio_flush(k->io);
        if (rc != 0) {
            give(d, k, 0);
            if (was_reused) continue;
            break;
        }
        if (digest) {
            int r;
            nio_set_timeout(k->io, DAV_EXPECT_MS);
            k->rd->stop_at_100 = 1;
            r = read_head(k, &h, &rh, NULL);
            k->rd->stop_at_100 = 0;
            nio_set_timeout(k->io, d->step_ms);
            if (r == 0 && h.code == 100) {
                /* go on: send the body */
            } else if (r == HTTP1_E_NET && k->rd->net == XE_TIMEOUT && k->rd->status_line && k->rd->pos == k->rd->end) {
                /* no 100 from this server: send the body, and do not wait for one again */
                pthread_mutex_lock(&d->mu);
                d->no_expect = 1;
                pthread_mutex_unlock(&d->mu);
            } else if (r == 0 && h.code == 417) {
                give(d, k, 0);
                pthread_mutex_lock(&d->mu);
                d->no_expect = 1;
                pthread_mutex_unlock(&d->mu);
                continue;
            } else if (r != 0) {
                rc = rd_err(k, r);
                give(d, k, 0);
                if (was_reused && (rc == XE_DISCONNECTED || rc == XE_IO)) continue;
                break;
            } else {
                /* a final answer before the body: the PUT is refused (or the sign-in is stale) */
                give(d, k, 0);
                if (h.code == 401 && renew(d, &rh)) continue;
                rc = h.code == 413 ? XE_NO_SPACE : status_err(h.code);
                if (!rc) rc = XE_IO;
                smbd_log("webdav PUT %s:%u: refused before body, HTTP %d (xerr %d)", d->origin.host,
                         (unsigned)d->origin.port, h.code, rc);
                break;
            }
        }
        f->wc = k;
        req_free(req);
        return 0;
    }
    req_free(req);
    return rc;
}

static long long d_pwrite(xfs_t *fs, void *fh, const void *buf, size_t n, uint64_t off) {
    dav_t *d = fs->impl;
    dfile_t *f = fh;
    char hdr[24];
    int rc, hl;
    if (!f || !f->write || f->failed) return XE_IO;
    if (off != f->wpos) return XE_IO; /* a PUT goes front to back */
    if (n == 0) return 0;
    if (!f->wc && (rc = put_start(d, f)) != 0) {
        f->failed = 1;
        return rc;
    }
    hl = snprintf(hdr, sizeof hdr, "%zx\r\n", n);
    rc = nio_write(f->wc->io, hdr, (size_t)hl);
    if (rc == 0) rc = nio_write(f->wc->io, buf, n);
    if (rc == 0) rc = nio_write(f->wc->io, "\r\n", 2);
    if (rc != 0) {
        f->failed = 1;
        return rc;
    }
    f->wpos += n;
    return (long long)n;
}

/* Ends the PUT and reads the server's answer (it may take a while to store a big file). */
static int put_finish(dav_t *d, dfile_t *f) {
    http1_head h;
    rh_t rh;
    dconn_t *k;
    int rc;
    if (!f->wc && (rc = put_start(d, f)) != 0) return rc; /* an empty file */
    k = f->wc;
    f->wc = NULL;
    rc = nio_write(k->io, "0\r\n\r\n", 5);
    if (rc == 0) rc = nio_flush(k->io);
    if (rc == 0) {
        nio_set_timeout(k->io, DAV_PUT_COMMIT_MS);
        rc = read_head(k, &h, &rh, NULL);
        rc = rc ? rd_err(k, rc) : 0;
        nio_set_timeout(k->io, d->step_ms);
    }
    if (rc != 0) {
        give(d, k, 0);
        return rc;
    }
    rc = h.code == 413 ? XE_NO_SPACE : status_err(h.code);
    if (h.code < 200 || h.code >= 300)
        smbd_log("webdav PUT %s:%u: commit answered HTTP %d (xerr %d)", d->origin.host,
                 (unsigned)d->origin.port, h.code, rc);
    finish(d, k, &h, &rh, 0);
    return rc;
}

static int d_close(xfs_t *fs, void *fh) {
    dav_t *d = fs->impl;
    dfile_t *f = fh;
    int rc = 0;
    if (!f) return 0;
    if (f->write) {
        if (f->failed) {
            if (f->wc) give(d, f->wc, 0);
            rc = XE_IO;
        } else {
            rc = put_finish(d, f);
        }
    } else {
        unpark(d, f);
    }
    free(f->target);
    free(f);
    return rc;
}

/* ---- the connection ---- */

static void drop_all(dav_t *d) {
    int i;
    pthread_mutex_lock(&d->mu);
    for (i = 0; i < DAV_MAX_CONNS; i++) {
        if (d->conns[i].busy) d->conns[i].dead = 1;
        else conn_drop_locked(&d->conns[i]);
    }
    pthread_mutex_unlock(&d->mu);
}

static int d_reconnect(xfs_t *fs) {
    dav_t *d = fs->impl;
    xstat_t st;
    drop_all(d);
    return d_stat(fs, "", &st);
}

static size_t d_chunk(xfs_t *fs) {
    (void)fs;
    return DAV_CHUNK;
}

static const xfs_ops_t k_dav_ops = {
    d_stat,  d_opendir, d_readdir, d_closedir,   d_mkdir,     d_open_read,   d_open_write,   d_pread,
    d_pwrite, d_close,  d_rename,  d_unlink,     d_rmdir,     d_free_space, d_reconnect,    d_chunk,
    d_read_window, d_read_start, d_read_wait, NULL,
};

static void dav_free(dav_t *d) {
    unsigned i;
    pthread_mutex_lock(&d->mu);
    d->stop = 1;
    pthread_cond_broadcast(&d->wcv);
    pthread_mutex_unlock(&d->mu);
    for (i = 0; i < d->nworkers; i++) pthread_join(d->workers[i], NULL);
    for (i = 0; i < DAV_MAX_CONNS; i++) {
        if (d->conns[i].io) nio_close(d->conns[i].io);
        free(d->conns[i].rd);
    }
    /* the count of what was not logged one by one (redir_note) */
    if (d->redir_followed + d->redir_refused > d->redir_said)
        smbd_log("webdav redirect: %s:%u: %llu followed and %llu refused on this connection; the first of each kind "
                 "between two servers is logged above",
                 d->origin.host, (unsigned)d->origin.port, (unsigned long long)d->redir_followed,
                 (unsigned long long)d->redir_refused);
    http_auth_wipe(&d->auth);
    rconn_clear(&d->c);
    pthread_mutex_destroy(&d->mu);
    pthread_cond_destroy(&d->cv);
    pthread_cond_destroy(&d->wcv);
    pthread_cond_destroy(&d->donecv);
    free(d);
}

int davfs_open(xfs_t *fs, const rconn_t *c, char *detail, size_t detail_cap, rfs_cert_t *cert) {
    dav_t *d;
    const char *b;
    size_t bl;
    int rc;
    uint16_t defport;
    dav_item_t *it;
    char ua[sizeof c->user_agent];
    if (detail_cap) detail[0] = '\0';
    if (cert) memset(cert, 0, sizeof *cert);
    memset(fs, 0, sizeof *fs);
    if (c->proto != RP_WEBDAV && c->proto != RP_WEBDAVS) return XE_BAD_REQUEST;
    /* Defense in depth for direct callers: reject, never silently truncate or strip a bad value. */
    if (smbd_user_agent_normalize_field(c->user_agent, ua, sizeof ua) != 0)
        return XE_BAD_REQUEST;
    d = calloc(1, sizeof *d);
    if (!d) return XE_NOMEM;
    d->c = *c;
    /* Direct callers get the default for zero or any unsupported value. */
    d->max_conns = davfs_conns_effective(c->dav_conns);
    memcpy(d->c.user_agent, ua, sizeof ua);
    d->https = c->proto == RP_WEBDAVS;
    defport = d->https ? 443 : 80;
    if (!d->c.port) d->c.port = defport;
    d->step_ms = (c->timeout_s > 0 ? c->timeout_s : 10) * 1000;
    if (dav_origin_init(&d->origin, d->https, d->c.host, d->c.port) != 0 ||
        dav_origin_host_header(&d->origin, d->host_hdr, sizeof d->host_hdr) != 0) {
        free(d);
        if (detail_cap) snprintf(detail, detail_cap, "the server address is not valid for WebDAV");
        return XE_BAD_NAME;
    }
    pthread_mutex_init(&d->mu, NULL);
    pthread_cond_init(&d->cv, NULL);
    pthread_cond_init(&d->wcv, NULL);
    pthread_cond_init(&d->donecv, NULL);
    /* "/" + base without its slashes at either end */
    b = c->base;
    while (*b == '/') b++;
    bl = strlen(b);
    while (bl && b[bl - 1] == '/') bl--;
    if (bl) snprintf(d->root, sizeof d->root, "/%.*s", (int)bl, b);
    http_auth_init(&d->auth, c->user, c->password);
    fs->ops = &k_dav_ops;
    fs->impl = d;

    it = calloc(1, sizeof *it);
    if (!it) {
        dav_free(d);
        memset(fs, 0, sizeof *fs);
        return XE_NOMEM;
    }
    /* A user: ask once unsigned, so a server that offers Digest is signed in to that way (Basic
     * would send the password as it is over plain http). Then the real check: the root's PROPFIND. */
    if (c->user[0]) {
        dconn_t *k;
        http1_head h;
        rh_t rh;
        dav_moved_t mv;
        char *t = target_of(d->root, 0);
        http_auth_t keep = d->auth;
        if (!t) {
            rc = XE_NOMEM;
            goto out;
        }
        memset(&d->auth, 0, sizeof d->auth); /* unsigned */
        rc = request(d, "PROPFIND", t, "Depth: 0\r\nContent-Type: application/xml; charset=utf-8\r\n", DAV_PROPFIND_BODY,
                     strlen(DAV_PROPFIND_BODY), &k, &h, &rh, d->step_ms, cert, d->root, &mv);
        d->auth = keep;
        memset(&keep, 0, sizeof keep);
        free(t);
        if (rc != 0) {
            if (mv.moved) moved_detail(&mv, detail, detail_cap);
            goto out;
        }
        if (h.code == 401 && rh.ch.ok) http_auth_use_digest(&d->auth, &rh.ch);
        finish(d, k, &h, &rh, 0);
    }
    rc = propfind(d, d->root, 0, NULL, it, detail, detail_cap, cert);
    if (rc == 0 && !it->is_dir) {
        rc = XE_NOT_DIR;
        if (detail_cap) snprintf(detail, detail_cap, "the WebDAV root is not a folder");
    }
out:
    free(it);
    if (rc != 0) {
        if (detail_cap && !detail[0]) {
            if (rc == XE_HOST_KEY_UNKNOWN) snprintf(detail, detail_cap, "the server's certificate is not trusted yet");
            else if (rc == XE_HOST_KEY_CHANGED) snprintf(detail, detail_cap, "the server's certificate changed");
            else if (rc == XE_TLS) snprintf(detail, detail_cap, "the TLS handshake failed (the PS5 speaks TLS 1.2)");
            else if (rc == XE_AUTH) snprintf(detail, detail_cap, "the server refused the sign-in");
            else if (rc == XE_DISCONNECTED)
                snprintf(detail, detail_cap, "the server closed the connection (check http or https and the port)");
            else if (rc == XE_NOT_FOUND) snprintf(detail, detail_cap, "the WebDAV folder was not found on the server");
        }
        dav_free(d);
        memset(fs, 0, sizeof *fs);
        return rc;
    }
    return 0;
}

void davfs_close(xfs_t *fs) {
    if (!davfs_owns(fs) || !fs->impl) return;
    dav_free(fs->impl);
    fs->impl = NULL;
}

const char *davfs_info(xfs_t *fs, char *buf, size_t cap) {
    dav_t *d = fs->impl;
    int scheme;
    if (!d) {
        if (cap) buf[0] = '\0';
        return buf;
    }
    pthread_mutex_lock(&d->mu);
    scheme = d->auth.scheme;
    pthread_mutex_unlock(&d->mu);
    snprintf(buf, cap, "WebDAV %s%s", d->https ? "https TLS1.2" : "http",
             scheme == HTTP_AUTH_DIGEST ? " Digest" : scheme == HTTP_AUTH_BASIC ? " Basic" : "");
    return buf;
}
