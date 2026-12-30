/* The WebDAV client (smb/davfs.c) against fake servers on 127.0.0.1: what it does with the
 * redirects a server sends. Host only; run under ASan/UBSan by the Makefile.
 *
 * Four listeners. The first is the server the person saved. The others are where its redirects
 * lead: built with NIO_SELFTEST, each can stand for a server on the internet or an address at home
 * (nio_selftest_stand_in), and one stands for nothing: it is this machine's loopback, as the
 * console's own installer port is.
 *
 * Proves: a read sent on to another path or another server arrives whole, with the query the
 * server signed byte for byte and without the share's sign-in on another server; a redirect to
 * loopback is never connected to, whoever sends it, and neither is one from a server on the
 * internet to an address at home (or from a server a NAS at home sent the read on to); a NAS at
 * home sending a read to another address at home works; a folder's listing and the share's own
 * folder are not followed to another place (the person is told the address instead of seeing an
 * empty folder), while the redirect that only adds a folder's slash is, and is asked again on the
 * saved server whatever server the answer names (a NAS behind a proxy); a redirect back to the
 * saved server is not the way into the home network when its name leads there by then; a redirect
 * loop ends; one
 * log line per pair of servers, however many blocks are read, and a count at the end; several
 * reads in flight at once (the worker threads a faster copy and a stream install use) follow a
 * redirect together, and are refused together. */
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <unistd.h>

#include "davfs.h"
#include "nio.h"
#include "rfs.h"

static int failures;
#define CHECK(c, ...)                                            \
    do {                                                         \
        if (!(c)) {                                              \
            fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
            fprintf(stderr, __VA_ARGS__);                        \
            fprintf(stderr, "\n");                               \
            failures++;                                          \
        }                                                        \
    } while (0)

/* ---- what davfs.c needs from the rest of the daemon ---- */

static pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
static char g_log[64][400];
static int g_nlog;

/* A redirect's path and query carry sign-in tokens, and the log goes into bug reports: a line about
 * a redirect names servers and ports and nothing of a URL. Every such line is held to that here as
 * it is written (the "/" of "hop 1/10" apart). */
static int g_redirect_lines, g_redirect_leaks;
static void redirect_line_names_no_url(const char *line) {
    char copy[400];
    char *hop;
    static const char *const of_a_url[] = {"/", "?", "tok", "sign", "store", "install", "blobs", "hop2", "final", "%"};
    size_t i;
    if (!strstr(line, "webdav redirect")) return;
    g_redirect_lines++;
    snprintf(copy, sizeof copy, "%s", line);
    hop = strstr(copy, "(hop ");
    if (hop) {
        char *end = strchr(hop, ')');
        if (end) memset(hop, ' ', (size_t)(end - hop) + 1);
    }
    for (i = 0; i < sizeof of_a_url / sizeof of_a_url[0]; i++) {
        if (!strstr(copy, of_a_url[i])) continue;
        g_redirect_leaks++;
        fprintf(stderr, "FAIL a redirect's log line carries part of a URL (\"%s\"): %s\n", of_a_url[i], line);
    }
}

void smbd_log(const char *fmt, ...) {
    va_list ap;
    pthread_mutex_lock(&g_log_mu);
    if (g_nlog < 64) {
        va_start(ap, fmt);
        vsnprintf(g_log[g_nlog], sizeof g_log[0], fmt, ap);
        va_end(ap);
        if (getenv("DAVFS_TEST_LOG")) fprintf(stderr, "  log: %s\n", g_log[g_nlog]);
        redirect_line_names_no_url(g_log[g_nlog]);
        g_nlog++;
    }
    pthread_mutex_unlock(&g_log_mu);
}

void rconn_clear(rconn_t *c) {
    memset(c->password, 0, sizeof c->password);
    memset(c->ssh_key, 0, sizeof c->ssh_key);
    memset(c->user_agent, 0, sizeof c->user_agent);
}

static int logged(const char *part) {
    int i, n = 0;
    pthread_mutex_lock(&g_log_mu);
    for (i = 0; i < g_nlog; i++)
        if (strstr(g_log[i], part)) n++;
    pthread_mutex_unlock(&g_log_mu);
    return n;
}

static int logged_both(const char *a, const char *b) {
    int i, n = 0;
    pthread_mutex_lock(&g_log_mu);
    for (i = 0; i < g_nlog; i++)
        if (strstr(g_log[i], a) && strstr(g_log[i], b)) n++;
    pthread_mutex_unlock(&g_log_mu);
    return n;
}

static void log_clear(void) {
    pthread_mutex_lock(&g_log_mu);
    g_nlog = 0;
    pthread_mutex_unlock(&g_log_mu);
}

/* ---- the servers ---- */

#define FILE_SIZE (300u * 1024u + 13u)
#define NSRV 4
#define SAVED 0 /* the server the share names */
#define OTHER 1 /* where its redirects lead */
#define LOOP 2  /* this machine's loopback, as it is: stands for nothing */
#define HOME2 3 /* an address at home */
#define SEEN_MAX 256
#define CONNS_MAX 256

typedef struct {
    char method[16];
    char target[1024];
    char host[128];
    char range[64];
    char depth[8];
    int has_auth;
    size_t body_len;
} req_t;

typedef struct {
    int id;
    int lfd;
    uint16_t port;
    pthread_t accept_th;
    pthread_mutex_t mu;
    int stopping;
    int conns;    /* connections accepted */
    int requests; /* requests read */
    req_t seen[SEEN_MAX];
    int nseen;
    int fds[CONNS_MAX]; /* the connections still open (-1: ended) */
    pthread_t ths[CONNS_MAX];
    int nths;
} srv_t;

static srv_t g_srv[NSRV];

static unsigned char file_byte(uint64_t i) { return (unsigned char)(i * 131u + (i >> 9) + 7u); }

static int send_all(int fd, const void *b, size_t n) {
    const char *p = b;
    while (n) {
        ssize_t w = send(fd, p, n, MSG_NOSIGNAL);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) return -1;
        p += w;
        n -= (size_t)w;
    }
    return 0;
}

static void reply(int fd, const char *status, const char *headers, const void *body, size_t blen) {
    char head[1400];
    int n = snprintf(head, sizeof head, "HTTP/1.1 %s\r\nContent-Length: %zu\r\n%s\r\n", status, blen, headers ? headers : "");
    if (n > 0 && (size_t)n < sizeof head && send_all(fd, head, (size_t)n) == 0 && blen) (void)send_all(fd, body, blen);
}

static void redirect(int fd, const char *status, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
static void redirect(int fd, const char *status, const char *fmt, ...) {
    char loc[900], hdr[1000];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(loc, sizeof loc, fmt, ap);
    va_end(ap);
    snprintf(hdr, sizeof hdr, "Location: %s\r\n", loc);
    reply(fd, status, hdr, NULL, 0);
}

/* A multistatus: one <response> per (href, dir, size) given. */
static size_t xml_item(char *out, size_t cap, size_t at, const char *href, int dir, unsigned long long size) {
    int n;
    if (at >= cap) return at;
    if (dir)
        n = snprintf(out + at, cap - at,
                     "<D:response><D:href>%s</D:href><D:propstat><D:prop><D:resourcetype><D:collection/>"
                     "</D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
                     href);
    else
        n = snprintf(out + at, cap - at,
                     "<D:response><D:href>%s</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>%llu"
                     "</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
                     href, size);
    return n > 0 ? at + (size_t)n : at;
}

static void multistatus(int fd, const char *items, size_t ilen) {
    static const char open[] = "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\">";
    static const char close_[] = "</D:multistatus>";
    char *body = malloc(sizeof open + ilen + sizeof close_);
    size_t n = 0;
    if (!body) return;
    memcpy(body, open, sizeof open - 1);
    n = sizeof open - 1;
    memcpy(body + n, items, ilen);
    n += ilen;
    memcpy(body + n, close_, sizeof close_ - 1);
    n += sizeof close_ - 1;
    reply(fd, "207 Multi-Status", "Content-Type: application/xml; charset=utf-8\r\n", body, n);
    free(body);
}

/* The file's bytes for a Range request. */
static void send_file(int fd, const req_t *rq) {
    unsigned long long a = 0, b = FILE_SIZE - 1;
    char hdr[128];
    unsigned char *buf;
    size_t n, i;
    if (sscanf(rq->range, "bytes=%llu-%llu", &a, &b) != 2 || a >= FILE_SIZE) {
        reply(fd, "416 Range Not Satisfiable", NULL, NULL, 0);
        return;
    }
    if (b >= FILE_SIZE) b = FILE_SIZE - 1;
    n = (size_t)(b - a + 1);
    buf = malloc(n);
    if (!buf) return;
    for (i = 0; i < n; i++) buf[i] = file_byte(a + i);
    snprintf(hdr, sizeof hdr, "Content-Range: bytes %llu-%llu/%u\r\n", a, b, FILE_SIZE);
    reply(fd, "206 Partial Content", hdr, buf, n);
    free(buf);
}

static int is(const req_t *rq, const char *method, const char *target) {
    return !strcmp(rq->method, method) && !strcmp(rq->target, target);
}

/* The JSON a redirect would put in the path of a request aimed at the console's installer port. */
#define INSTALL_PATH "/{\"op\":\"install\",\"url\":\"http://203.0.113.9/a.pkg\"}"

/* The address the saved server's name leads to from the next connection on, once the route that
 * plays a name server changing its answer was asked (rebind.bin). */
static void stand(int id, const char *as, int own);
static const char *g_rebind_to;

static void serve_saved(int fd, const req_t *rq) {
    char x[2400];
    size_t n = 0;
    unsigned p1 = g_srv[OTHER].port, p2 = g_srv[LOOP].port, p0 = g_srv[SAVED].port;
    int propfind = !strcmp(rq->method, "PROPFIND"), get = !strcmp(rq->method, "GET");
    int deep = !strcmp(rq->depth, "1");
    if (propfind && (!strcmp(rq->target, "/dav") || !strcmp(rq->target, "/dav/"))) {
        n = xml_item(x, sizeof x, n, "/dav/", 1, 0);
        if (deep) {
            n = xml_item(x, sizeof x, n, "/dav/file.bin", 0, FILE_SIZE);
            n = xml_item(x, sizeof x, n, "/dav/sub/", 1, 0);
            n = xml_item(x, sizeof x, n, "/dav/moved/", 1, 0);
            n = xml_item(x, sizeof x, n, "/dav/x%20y.bin", 0, 5);
        }
        multistatus(fd, x, n);
    } else if (propfind && !strcmp(rq->target, "/dav/bye.bin")) {
        reply(fd, "404 Not Found", "Connection: close\r\n", NULL, 0); /* and this connection ends */
    } else if (propfind && !strncmp(rq->target, "/dav/", 5) && strstr(rq->target, ".bin")) {
        n = xml_item(x, sizeof x, n, rq->target, 0, FILE_SIZE);
        multistatus(fd, x, n);
    } else if (is(rq, "GET", "/dav/file.bin")) {
        send_file(fd, rq);
    } else if (is(rq, "GET", "/dav/same.bin")) {
        /* another path on this server, with a query it signed */
        redirect(fd, "302 Found", "/blobs/abc?sign=a%%2Fb%%2B&x=1");
    } else if (is(rq, "GET", "/blobs/abc?sign=a%2Fb%2B&x=1")) {
        send_file(fd, rq);
    } else if (is(rq, "GET", "/dav/reconn.bin")) {
        /* another path on this server, and this connection ends: the next one is made anew */
        reply(fd, "302 Found", "Location: /blobs/abc?sign=a%2Fb%2B&x=1\r\nConnection: close\r\n", NULL, 0);
    } else if (is(rq, "GET", "/dav/rebind.bin")) {
        /* the same, and from now on this server's name is answered with another address */
        stand(SAVED, g_rebind_to, 0);
        reply(fd, "302 Found", "Location: /internal/rebound\r\nConnection: close\r\n", NULL, 0);
    } else if (is(rq, "GET", "/internal/rebound")) {
        send_file(fd, rq);
    } else if (is(rq, "GET", "/dav/out.bin")) {
        redirect(fd, "302 Found", "http://127.0.0.1:%u/store/out?tok=1", p1);
    } else if (is(rq, "GET", "/dav/slashed.bin")) {
        /* a file's bytes kept on another server, at a path that differs by a slash */
        redirect(fd, "302 Found", "http://127.0.0.1:%u/dav/slashed.bin/", p1);
    } else if (is(rq, "GET", "/dav/lo.bin")) {
        redirect(fd, "302 Found", "http://127.0.0.1:%u" INSTALL_PATH, p2);
    } else if (is(rq, "GET", "/dav/localhost.bin")) {
        redirect(fd, "307 Temporary Redirect", "http://localhost:%u" INSTALL_PATH, p2);
    } else if (is(rq, "GET", "/dav/mapped.bin")) {
        redirect(fd, "302 Found", "http://[::ffff:127.0.0.1]:%u" INSTALL_PATH, p2);
    } else if (is(rq, "GET", "/dav/chain.bin")) {
        redirect(fd, "302 Found", "http://127.0.0.1:%u/hop2", p1);
    } else if (is(rq, "GET", "/dav/loop.bin")) {
        redirect(fd, "302 Found", "/dav/loop.bin");
    } else if (is(rq, "GET", "/dav/see-other.bin")) {
        redirect(fd, "303 See Other", "/dav/file.bin");
    } else if (propfind && !strcmp(rq->target, "/dav/sub")) {
        redirect(fd, "301 Moved Permanently", "/dav/sub/"); /* a folder asked for without its slash */
    } else if (propfind && !strcmp(rq->target, "/dav/sub/")) {
        n = xml_item(x, sizeof x, n, "/dav/sub/", 1, 0);
        if (deep) n = xml_item(x, sizeof x, n, "/dav/sub/a.txt", 0, 3);
        multistatus(fd, x, n);
    } else if (propfind && (!strcmp(rq->target, "/dav/moved") || !strcmp(rq->target, "/dav/moved/"))) {
        redirect(fd, "301 Moved Permanently", "/elsewhere/moved/"); /* the folder is kept at another path */
    } else if (propfind && !strcmp(rq->target, "/elsewhere/moved/")) {
        n = xml_item(x, sizeof x, n, "/elsewhere/moved/", 1, 0);
        if (deep) n = xml_item(x, sizeof x, n, "/elsewhere/moved/inside.txt", 0, 9);
        multistatus(fd, x, n);
    } else if (propfind && !strcmp(rq->target, "/dav/strip/")) {
        redirect(fd, "308 Permanent Redirect", "/dav/strip"); /* this server wants its folders without the slash */
    } else if (propfind && !strcmp(rq->target, "/dav/strip")) {
        n = xml_item(x, sizeof x, n, "/dav/strip", 1, 0);
        if (deep) n = xml_item(x, sizeof x, n, "/dav/strip/in.txt", 0, 4);
        multistatus(fd, x, n);
    } else if (propfind && !strcmp(rq->target, "/dav/see-other/")) {
        redirect(fd, "303 See Other", "/dav/sub/");
    } else if (propfind && (!strcmp(rq->target, "/old") || !strcmp(rq->target, "/old/"))) {
        redirect(fd, "302 Found", "/new/place/"); /* the whole share moved */
    } else if (propfind && !strcmp(rq->target, "/new/place/")) {
        n = xml_item(x, sizeof x, n, "/new/place/", 1, 0);
        if (deep) n = xml_item(x, sizeof x, n, "/new/place/game.pkg", 0, 77);
        multistatus(fd, x, n);
    } else if (propfind && (!strcmp(rq->target, "/gone") || !strcmp(rq->target, "/gone/"))) {
        redirect(fd, "308 Permanent Redirect", "http://127.0.0.1:%u/dav/", p1); /* ... to another server */
    } else if (propfind && (!strcmp(rq->target, "/proxied") || !strcmp(rq->target, "/proxied/sub"))) {
        /* a folder asked for without its slash, by a server that writes another name for itself
         * into the answer (it sits behind a proxy) */
        redirect(fd, "301 Moved Permanently", "http://127.0.0.1:%u%s/", p1, rq->target);
    } else if (propfind && !strcmp(rq->target, "/proxied/")) {
        n = xml_item(x, sizeof x, n, "/proxied/", 1, 0);
        if (deep) n = xml_item(x, sizeof x, n, "/proxied/game.pkg", 0, 77);
        multistatus(fd, x, n);
    } else if (propfind && !strcmp(rq->target, "/proxied/sub/")) {
        n = xml_item(x, sizeof x, n, "/proxied/sub/", 1, 0);
        multistatus(fd, x, n);
    } else if (propfind && !strcmp(rq->target, "/proxied/spin/")) {
        redirect(fd, "301 Moved Permanently", "/proxied/spin/"); /* to itself: nothing to add */
    } else if (is(rq, "MKCOL", "/proxied/newdir")) {
        redirect(fd, "301 Moved Permanently", "http://127.0.0.1:%u/proxied/newdir/", p1);
    } else if (is(rq, "MKCOL", "/proxied/newdir/")) {
        reply(fd, "201 Created", NULL, NULL, 0);
    } else if (is(rq, "MKCOL", "/dav/newdir")) {
        reply(fd, "201 Created", NULL, NULL, 0);
    } else if (is(rq, "MKCOL", "/dav/slashdir")) {
        redirect(fd, "301 Moved Permanently", "http://127.0.0.1:%u/dav/slashdir/", p0);
    } else if (is(rq, "MKCOL", "/dav/slashdir/")) {
        reply(fd, "201 Created", NULL, NULL, 0);
    } else if (is(rq, "MKCOL", "/dav/other303")) {
        redirect(fd, "303 See Other", "/dav/sub/");
    } else if (is(rq, "MKCOL", "/dav/x-origin")) {
        redirect(fd, "307 Temporary Redirect", "http://127.0.0.1:%u/dav/x-origin", p1);
    } else {
        (void)get;
        reply(fd, "404 Not Found", NULL, NULL, 0);
    }
}

static void serve_other(int fd, const req_t *rq) {
    char x[600];
    size_t n = 0;
    if (is(rq, "GET", "/store/out?tok=1")) {
        send_file(fd, rq);
    } else if (is(rq, "GET", "/dav/slashed.bin/")) {
        send_file(fd, rq);
    } else if (is(rq, "GET", "/hop2")) {
        redirect(fd, "302 Found", "http://127.0.0.1:%u/final", (unsigned)g_srv[HOME2].port);
    } else if (!strcmp(rq->method, "PROPFIND") && !strcmp(rq->target, "/dav/")) {
        n = xml_item(x, sizeof x, n, "/dav/", 1, 0);
        multistatus(fd, x, n);
    } else {
        reply(fd, "404 Not Found", NULL, NULL, 0);
    }
}

static void serve_home2(int fd, const req_t *rq) {
    if (is(rq, "GET", "/final")) send_file(fd, rq);
    else reply(fd, "404 Not Found", NULL, NULL, 0);
}

static const char *header(const char *head, const char *name) {
    size_t nl = strlen(name);
    const char *p = head;
    while ((p = strstr(p, "\r\n")) != NULL) {
        p += 2;
        if (!strncasecmp(p, name, nl) && p[nl] == ':') {
            p += nl + 1;
            while (*p == ' ') p++;
            return p;
        }
    }
    return NULL;
}

static void copy_value(char *out, size_t cap, const char *v) {
    size_t n = v ? strcspn(v, "\r\n") : 0;
    if (n >= cap) n = cap - 1;
    if (n) memcpy(out, v, n);
    out[n] = '\0';
}

typedef struct {
    srv_t *s;
    int fd;
    int slot; /* in s->fds */
} conn_arg_t;

static void *conn_main(void *arg) {
    conn_arg_t *ca = arg;
    srv_t *s = ca->s;
    int fd = ca->fd, slot = ca->slot;
    char *buf = malloc(16384);
    size_t have = 0;
    free(ca);
    while (buf) {
        char *end;
        req_t rq;
        size_t head_len, need;
        buf[have] = '\0';
        while ((end = strstr(buf, "\r\n\r\n")) == NULL && have < 16383) {
            ssize_t k = recv(fd, buf + have, 16383 - have, 0);
            if (k < 0 && errno == EINTR) continue;
            if (k <= 0) break;
            have += (size_t)k;
            buf[have] = '\0';
        }
        if (!end) break;
        head_len = (size_t)(end + 4 - buf);
        memset(&rq, 0, sizeof rq);
        if (sscanf(buf, "%15s %1023s", rq.method, rq.target) != 2) break;
        *end = '\0';
        copy_value(rq.host, sizeof rq.host, header(buf, "Host"));
        copy_value(rq.range, sizeof rq.range, header(buf, "Range"));
        copy_value(rq.depth, sizeof rq.depth, header(buf, "Depth"));
        rq.has_auth = header(buf, "Authorization") != NULL;
        {
            const char *cl = header(buf, "Content-Length");
            rq.body_len = cl ? (size_t)strtoul(cl, NULL, 10) : 0;
        }
        /* the body: read off, never looked at */
        need = head_len + rq.body_len;
        while (have < need) {
            char scratch[2048];
            size_t want = need - have;
            ssize_t k = recv(fd, scratch, want < sizeof scratch ? want : sizeof scratch, 0);
            if (k < 0 && errno == EINTR) continue;
            if (k <= 0) break;
            have += (size_t)k; /* counted only: the head is what the next request needs gone */
        }
        if (have < need) break;
        pthread_mutex_lock(&s->mu);
        s->requests++;
        if (s->nseen < SEEN_MAX) s->seen[s->nseen++] = rq;
        pthread_mutex_unlock(&s->mu);
        if (s->id == SAVED) serve_saved(fd, &rq);
        else if (s->id == OTHER) serve_other(fd, &rq);
        else if (s->id == HOME2) serve_home2(fd, &rq);
        else reply(fd, "200 OK", NULL, "never", 5); /* LOOP: a request here is the failure itself */
        have = 0; /* one request at a time: the client waits for each answer */
    }
    free(buf);
    /* out of the list first: srv_stop never touches a number that may be somebody else's by then */
    pthread_mutex_lock(&s->mu);
    s->fds[slot] = -1;
    pthread_mutex_unlock(&s->mu);
    close(fd);
    return NULL;
}

static void *accept_main(void *arg) {
    srv_t *s = arg;
    for (;;) {
        conn_arg_t *ca;
        int fd = accept(s->lfd, NULL, NULL), stopping;
        if (fd < 0) {
            if (errno == EINTR) continue;
            return NULL;
        }
        pthread_mutex_lock(&s->mu);
        stopping = s->stopping;
        pthread_mutex_unlock(&s->mu);
        if (stopping) { /* srv_stop's own connection, made to end this wait */
            close(fd);
            return NULL;
        }
        pthread_mutex_lock(&s->mu);
        s->conns++;
        ca = s->nths < CONNS_MAX ? malloc(sizeof *ca) : NULL;
        if (ca) {
            ca->s = s;
            ca->fd = fd;
            ca->slot = s->nths;
            s->fds[s->nths] = fd;
            if (pthread_create(&s->ths[s->nths], NULL, conn_main, ca) == 0) {
                s->nths++;
                ca = NULL;
                fd = -1;
            }
        }
        pthread_mutex_unlock(&s->mu);
        free(ca);
        if (fd >= 0) close(fd);
    }
}

static int srv_start(srv_t *s, int id) {
    struct sockaddr_in a;
    socklen_t al = sizeof a;
    int one = 1;
    memset(s, 0, sizeof *s);
    s->id = id;
    pthread_mutex_init(&s->mu, NULL);
    s->lfd = socket(AF_INET, SOCK_STREAM, 0);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (s->lfd < 0) return -1;
    (void)setsockopt(s->lfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    if (bind(s->lfd, (struct sockaddr *)&a, sizeof a) != 0 || listen(s->lfd, 32) != 0 ||
        getsockname(s->lfd, (struct sockaddr *)&a, &al) != 0)
        return -1;
    s->port = ntohs(a.sin_port);
    return pthread_create(&s->accept_th, NULL, accept_main, s) == 0 ? 0 : -1;
}

static void srv_stop(srv_t *s) {
    struct sockaddr_in a;
    int i, n, wake = socket(AF_INET, SOCK_STREAM, 0);
    pthread_mutex_lock(&s->mu);
    s->stopping = 1;
    pthread_mutex_unlock(&s->mu);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    a.sin_port = htons(s->port);
    if (wake >= 0) (void)connect(wake, (struct sockaddr *)&a, sizeof a); /* ends the accept */
    pthread_join(s->accept_th, NULL);
    if (wake >= 0) close(wake);
    close(s->lfd);
    pthread_mutex_lock(&s->mu);
    n = s->nths;
    for (i = 0; i < n; i++)
        if (s->fds[i] >= 0) shutdown(s->fds[i], SHUT_RDWR); /* a connection the client kept: its thread ends */
    pthread_mutex_unlock(&s->mu);
    for (i = 0; i < n; i++) pthread_join(s->ths[i], NULL);
}

static void counts_clear(void) {
    int i;
    for (i = 0; i < NSRV; i++) {
        pthread_mutex_lock(&g_srv[i].mu);
        g_srv[i].conns = 0;
        g_srv[i].requests = 0;
        g_srv[i].nseen = 0;
        pthread_mutex_unlock(&g_srv[i].mu);
    }
    log_clear();
}

static int conns(int id) {
    int n;
    pthread_mutex_lock(&g_srv[id].mu);
    n = g_srv[id].conns;
    pthread_mutex_unlock(&g_srv[id].mu);
    return n;
}

static int requests(int id) {
    int n;
    pthread_mutex_lock(&g_srv[id].mu);
    n = g_srv[id].requests;
    pthread_mutex_unlock(&g_srv[id].mu);
    return n;
}

/* How many requests a server saw for `method target`, and whether any of them carried a sign-in. */
static int saw(int id, const char *method, const char *target, int *with_auth) {
    int i, n = 0;
    if (with_auth) *with_auth = 0;
    pthread_mutex_lock(&g_srv[id].mu);
    for (i = 0; i < g_srv[id].nseen; i++)
        if (!strcmp(g_srv[id].seen[i].method, method) && !strcmp(g_srv[id].seen[i].target, target)) {
            n++;
            if (with_auth && g_srv[id].seen[i].has_auth) *with_auth = 1;
        }
    pthread_mutex_unlock(&g_srv[id].mu);
    return n;
}

static int saw_any_auth(int id) {
    int i, any = 0;
    pthread_mutex_lock(&g_srv[id].mu);
    for (i = 0; i < g_srv[id].nseen; i++)
        if (g_srv[id].seen[i].has_auth) any = 1;
    pthread_mutex_unlock(&g_srv[id].mu);
    return any;
}

/* ---- which address each listener stands for ---- */

static struct {
    const char *as; /* NULL: itself, this machine's loopback */
    int own;
} g_stand[NSRV];

static pthread_mutex_t g_stand_mu = PTHREAD_MUTEX_INITIALIZER;

static int stand_in(uint16_t port, net_addr_t *as, int *own) {
    int i, found = 0;
    pthread_mutex_lock(&g_stand_mu);
    for (i = 0; i < NSRV && !found; i++) {
        if (g_srv[i].port != port || !g_stand[i].as) continue;
        memset(as, 0, sizeof *as);
        if (inet_pton(AF_INET, g_stand[i].as, as->a) != 1) break;
        *own = g_stand[i].own;
        found = 1;
    }
    pthread_mutex_unlock(&g_stand_mu);
    return found;
}

#define INTERNET "203.0.113.9"
#define INTERNET2 "198.51.100.20"
#define AT_HOME "192.168.1.20"
#define AT_HOME2 "192.168.1.30"

static void stand(int id, const char *as, int own) {
    pthread_mutex_lock(&g_stand_mu);
    g_stand[id].as = as;
    g_stand[id].own = own;
    pthread_mutex_unlock(&g_stand_mu);
}

/* ---- the share ---- */

static int share_open(xfs_t *fs, const char *base, const char *user, char *detail, size_t dcap) {
    rconn_t c;
    rfs_cert_t cert;
    memset(&c, 0, sizeof c);
    c.proto = RP_WEBDAV;
    snprintf(c.host, sizeof c.host, "127.0.0.1");
    c.port = g_srv[SAVED].port;
    snprintf(c.base, sizeof c.base, "%s", base);
    if (user) {
        snprintf(c.user, sizeof c.user, "%s", user);
        snprintf(c.password, sizeof c.password, "secret");
    }
    c.timeout_s = 5;
    memset(fs, 0, sizeof *fs);
    return davfs_open(fs, &c, detail, dcap, &cert);
}

/* Reads `path` to its end in 64 KiB reads: 0 when every byte is the file's, else the failing read's
 * answer (or XE_IO for wrong bytes). */
static int read_whole(xfs_t *fs, const char *path) {
    static unsigned char got[FILE_SIZE + 65536];
    void *fh = NULL;
    uint64_t off = 0, i;
    int rc = fs->ops->open_read(fs, path, &fh);
    if (rc != 0) return rc;
    for (;;) {
        long long k = fs->ops->pread(fs, fh, got + off, 64 * 1024, off);
        if (k < 0) {
            rc = (int)k;
            break;
        }
        if (k == 0) break;
        off += (uint64_t)k;
        if (off > FILE_SIZE) break;
    }
    fs->ops->close(fs, fh);
    if (rc != 0) return rc;
    if (off != FILE_SIZE) return XE_IO;
    for (i = 0; i < FILE_SIZE; i++)
        if (got[i] != file_byte(i)) return XE_IO;
    return 0;
}

/* The names in a folder, joined by '|' in the order listed; the open's answer when it fails. */
static int list_names(xfs_t *fs, const char *path, char *out, size_t cap) {
    void *dir = NULL;
    char name[SMBP_NAME_MAX];
    xstat_t st;
    size_t at = 0;
    int rc = fs->ops->opendir(fs, path, &dir), k;
    out[0] = '\0';
    if (rc != 0) return rc;
    while ((k = fs->ops->readdir(fs, dir, name, sizeof name, &st)) > 0) {
        int n = snprintf(out + at, cap - at, "%s%s", at ? "|" : "", name);
        if (n > 0 && (size_t)n < cap - at) at += (size_t)n;
    }
    fs->ops->closedir(fs, dir);
    return k < 0 ? k : 0;
}

/* ---- the cases ---- */

/* A share at home whose reads are sent on: to another path, to a server on the internet. */
static void home_share_reads(void) {
    xfs_t fs;
    char detail[200], names[400];
    xstat_t st;
    int with_auth = 0, rc;
    stand(SAVED, NULL, 0);    /* 127.0.0.1: at home */
    stand(OTHER, INTERNET, 0); /* the cloud storage a NAS hands the reader on to */
    stand(HOME2, AT_HOME, 0);
    counts_clear();
    rc = share_open(&fs, "dav", "alice", detail, sizeof detail);
    CHECK(rc == 0, "the share opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;

    CHECK(list_names(&fs, "", names, sizeof names) == 0 && !strcmp(names, "file.bin|sub|moved|x y.bin"),
          "the folder lists (%s)", names);
    CHECK(read_whole(&fs, "file.bin") == 0, "a plain read arrives whole");

    /* another path on the same server: the signed query byte for byte, and still signed in */
    CHECK(read_whole(&fs, "same.bin") == 0, "a read sent on to another path arrives whole");
    CHECK(saw(SAVED, "GET", "/blobs/abc?sign=a%2Fb%2B&x=1", &with_auth) > 0 && with_auth,
          "the path the server named was asked as it wrote it, signed in as before");

    /* another server: followed, without the share's sign-in */
    CHECK(read_whole(&fs, "out.bin") == 0, "a read sent on to another server arrives whole");
    CHECK(saw(OTHER, "GET", "/store/out?tok=1", &with_auth) > 0 && !with_auth && !saw_any_auth(OTHER),
          "the other server was asked, and never shown the share's sign-in");
    CHECK(logged_both("webdav redirect: GET 127.0.0.1", "-> 127.0.0.1") >= 1, "the redirect is in the log");
    {
        char pair[64];
        int blocks = saw(OTHER, "GET", "/store/out?tok=1", NULL);
        snprintf(pair, sizeof pair, "-> 127.0.0.1:%u (hop", (unsigned)g_srv[OTHER].port);
        CHECK(blocks >= 5, "the file took several reads (%d)", blocks);
        CHECK(logged(pair) == 1, "one log line for the two servers, not one per read (%d for %d reads)", logged(pair),
              blocks);
    }

    /* a 303 turns no method into another for a read: it is a read already */
    CHECK(read_whole(&fs, "see-other.bin") == 0, "a 303 for a read is followed");

    /* the redirect that only adds a folder's slash */
    CHECK(fs.ops->stat(&fs, "sub", &st) == 0 && st.kind == XK_DIR, "a folder asked for without its slash is found");
    CHECK(list_names(&fs, "sub", names, sizeof names) == 0 && !strcmp(names, "a.txt"), "and lists (%s)", names);

    /* a redirect loop ends */
    {
        int before = requests(SAVED);
        rc = read_whole(&fs, "loop.bin");
        CHECK(rc == XE_IO, "a redirect loop ends in an error (%d)", rc);
        CHECK(saw(SAVED, "GET", "/dav/loop.bin", NULL) == 11, "after ten redirects (%d requests)",
              saw(SAVED, "GET", "/dav/loop.bin", NULL));
        CHECK(requests(SAVED) - before < 20, "and no more");
        CHECK(logged("refused: too many redirects in a row") == 1, "and the log says why");
    }

    /* writes never leave the saved server, and follow its own slash redirect */
    CHECK(fs.ops->mkdir(&fs, "newdir") == 0, "a folder is made");
    CHECK(fs.ops->mkdir(&fs, "slashdir") == 0, "a folder is made through the server's own redirect");
    rc = fs.ops->mkdir(&fs, "x-origin");
    CHECK(rc == XE_IO, "a folder is not made on another server (%d)", rc);
    CHECK(saw(OTHER, "MKCOL", "/dav/x-origin", NULL) == 0, "which never saw the request");
    CHECK(logged("refused: this request is not sent to another server") == 1, "and the log says why");
    /* ... and never turn into a read */
    rc = fs.ops->mkdir(&fs, "other303");
    CHECK(rc == XE_IO && saw(SAVED, "GET", "/dav/sub/", NULL) == 0, "a 303 for a folder to make is not followed (%d)", rc);
    CHECK(logged("refused: a 303 would turn this request into a GET") == 1, "and the log says why");

    davfs_close(&fs);
    CHECK(logged("followed and 3 refused on this connection") == 1, "the count is logged when the share closes");
}

/* Several reads of one file in flight at once, as a faster copy and a stream install make them:
 * every one follows the redirect on its own worker thread. `want`: 0 for a file that must arrive
 * whole, else the answer every read must end with. */
static void window_reads(xfs_t *fs, const char *path, int want) {
    enum { N = 10, PIECE = 32 * 1024 }; /* nine whole pieces and the file's last 12,301 bytes */
    static uint8_t bufs[N][PIECE];
    xread_t r[N];
    void *fh = NULL;
    int i, queued = 0, rc = fs->ops->open_read(fs, path, &fh);
    CHECK(rc == 0 && fh, "%s opens (rc %d)", path, rc);
    if (rc != 0) return;
    CHECK(fs->ops->read_window(fs) > 0, "the share reads with a window");
    memset(r, 0, sizeof r);
    while (queued < N) {
        xread_t *x = &r[queued];
        x->buf = bufs[queued];
        x->len = PIECE;
        x->off = (uint64_t)queued * PIECE;
        rc = fs->ops->read_start(fs, fh, x);
        if (rc == 0) {
            queued++;
        } else if (rc == 1) {
            CHECK(fs->ops->read_wait(fs) == 0, "a read in flight comes in"); /* as many out as the share takes */
        } else {
            CHECK(0, "a read is queued (rc %d)", rc);
            break;
        }
    }
    for (;;) {
        int left = 0;
        for (i = 0; i < queued; i++) left += !r[i].done;
        if (!left) break;
        CHECK(fs->ops->read_wait(fs) == 0, "the reads come in");
    }
    for (i = 0; i < queued; i++) {
        if (want != 0) {
            CHECK(r[i].got == want, "read %d of %s ends refused (%lld)", i, path, r[i].got);
        } else {
            uint64_t k, off = (uint64_t)i * PIECE, n = off + PIECE <= FILE_SIZE ? PIECE : FILE_SIZE - off;
            int same = r[i].got == (long long)n;
            for (k = 0; same && k < n; k++) same = bufs[i][k] == file_byte(off + k);
            CHECK(same, "read %d of %s is the file's bytes (%lld of %llu)", i, path, r[i].got, (unsigned long long)n);
        }
    }
    fs->ops->close(fs, fh);
}

static void reads_in_flight(void) {
    xfs_t fs;
    char detail[200], pair[64];
    int rc;
    /* a NAS at home hands every read on to a server on the internet */
    stand(SAVED, NULL, 0);
    stand(OTHER, INTERNET, 0);
    counts_clear();
    rc = share_open(&fs, "dav", "alice", detail, sizeof detail);
    CHECK(rc == 0, "the share opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    window_reads(&fs, "out.bin", 0);
    CHECK(saw(OTHER, "GET", "/store/out?tok=1", NULL) == 10, "each read went to the other server (%d)",
          saw(OTHER, "GET", "/store/out?tok=1", NULL));
    CHECK(!saw_any_auth(OTHER), "none of them with the share's sign-in");
    snprintf(pair, sizeof pair, "-> 127.0.0.1:%u (hop", (unsigned)g_srv[OTHER].port);
    CHECK(logged(pair) == 1, "one log line for all of them (%d)", logged(pair));
    /* and every one of them is turned away from loopback */
    window_reads(&fs, "lo.bin", XE_IO);
    CHECK(conns(LOOP) == 0, "loopback was never connected to by any of them (%d)", conns(LOOP));
    CHECK(logged("refused: it leads to loopback (") == 1, "with one log line (%d)",
          logged("refused: it leads to loopback ("));
    davfs_close(&fs);
}

/* Nothing a server sends leads to this machine's own loopback: the console's installer listens
 * there with no key, and the path of the request would be the server's to choose. */
static void never_to_loopback(const char *who, const char *saved_as) {
    static const char *const files[] = {"lo.bin", "localhost.bin", "mapped.bin"};
    xfs_t fs;
    char detail[200];
    size_t i;
    int rc;
    stand(SAVED, saved_as, 0);
    stand(OTHER, INTERNET2, 0);
    stand(LOOP, NULL, 0);
    counts_clear();
    rc = share_open(&fs, "dav", NULL, detail, sizeof detail);
    CHECK(rc == 0, "%s: the share opens (rc %d: %s)", who, rc, detail);
    if (rc != 0) return;
    for (i = 0; i < sizeof files / sizeof files[0]; i++) {
        rc = read_whole(&fs, files[i]);
        CHECK(rc == XE_IO, "%s: %s is refused (%d)", who, files[i], rc);
    }
    CHECK(conns(LOOP) == 0, "%s: loopback was never connected to (%d connections)", who, conns(LOOP));
    CHECK(requests(LOOP) == 0, "%s: and never sent a request (%d)", who, requests(LOOP));
    CHECK(logged("refused: it leads to loopback") >= 1, "%s: the refusal is in the log, with its reason", who);
    davfs_close(&fs);
}

/* A server on the internet must not send the console into the home network; a NAS at home may send
 * a read to another address at home. */
static void home_addresses(void) {
    xfs_t fs;
    char detail[200];
    int rc;

    /* on the internet -> at home: refused, never connected to */
    stand(SAVED, INTERNET, 0);
    stand(OTHER, AT_HOME, 0);
    counts_clear();
    rc = share_open(&fs, "dav", "alice", detail, sizeof detail);
    CHECK(rc == 0, "a share on the internet opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    rc = read_whole(&fs, "out.bin");
    CHECK(rc == XE_IO, "a server on the internet sends a read to an address at home: refused (%d)", rc);
    CHECK(conns(OTHER) == 0, "the address at home was never connected to (%d)", conns(OTHER));
    CHECK(logged("refused: it leads to a private address, from a server on the internet (1 address") == 1,
          "and the log says why");
    rc = read_whole(&fs, "out.bin");
    CHECK(rc == XE_IO && conns(OTHER) == 0, "again refused");
    CHECK(logged("it leads to a private address") == 1, "with no second line for the same two servers");
    davfs_close(&fs);
    CHECK(logged("refused on this connection") == 1, "the refusals are counted when the share closes");

    /* on the internet -> on the internet: followed */
    stand(OTHER, INTERNET2, 0);
    counts_clear();
    rc = share_open(&fs, "dav", "alice", detail, sizeof detail);
    CHECK(rc == 0, "a share on the internet opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    CHECK(read_whole(&fs, "out.bin") == 0, "a server on the internet sends a read to another one: followed");
    CHECK(!saw_any_auth(OTHER), "without the share's sign-in");
    davfs_close(&fs);

    /* on the internet -> the console's own address there: the connection is dropped before a byte */
    stand(OTHER, INTERNET2, 1);
    counts_clear();
    rc = share_open(&fs, "dav", NULL, detail, sizeof detail);
    CHECK(rc == 0, "a share on the internet opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    rc = read_whole(&fs, "out.bin");
    CHECK(rc == XE_IO, "a server on the internet sends a read to the console's own address: refused (%d)", rc);
    CHECK(requests(OTHER) == 0, "no request was sent there (%d)", requests(OTHER));
    CHECK(logged("refused: it leads to the PS5's own address, from a server on the internet") == 1, "and the log says why");
    davfs_close(&fs);

    /* at home -> at home: a NAS that hands the reader on to another machine at home */
    stand(SAVED, AT_HOME, 0);
    stand(OTHER, AT_HOME2, 0);
    counts_clear();
    rc = share_open(&fs, "dav", "alice", detail, sizeof detail);
    CHECK(rc == 0, "a share at home opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    CHECK(read_whole(&fs, "out.bin") == 0, "a NAS at home sends a read to another address at home: followed");
    /* ... and on from there to a third: still at home */
    stand(HOME2, "10.0.0.7", 0);
    CHECK(read_whole(&fs, "chain.bin") == 0, "and on to a third address at home");
    davfs_close(&fs);

    /* A connection kept from a read that stayed at home is not the way in for one that did not. The
     * share's name led to an address at home; then (its connection closed) to one on the internet,
     * as a name answered by somebody else's name server can. */
    stand(SAVED, AT_HOME, 0);
    stand(OTHER, AT_HOME2, 0);
    counts_clear();
    rc = share_open(&fs, "dav", NULL, detail, sizeof detail);
    CHECK(rc == 0, "a share at home opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    CHECK(read_whole(&fs, "out.bin") == 0, "its read is sent on to another address at home");
    {
        xstat_t st;
        int asked = requests(OTHER), made = conns(OTHER);
        CHECK(fs.ops->stat(&fs, "bye.bin", &st) == XE_NOT_FOUND, "the share's server closes its connection");
        stand(SAVED, INTERNET, 0);
        rc = read_whole(&fs, "out.bin");
        CHECK(rc == XE_IO, "the share now answers from the internet: the address at home is refused (%d)", rc);
        CHECK(requests(OTHER) == asked, "nothing was sent over the connection kept to it (%d more)", requests(OTHER) - asked);
        CHECK(conns(OTHER) == made, "and no new one was made (%d more)", conns(OTHER) - made);
    }
    davfs_close(&fs);

    /* at home -> on the internet -> at home: the request left home, and does not come back in.
     * (The same three servers with the one in the middle at home too are followed: above.) */
    stand(SAVED, AT_HOME, 0);
    stand(OTHER, INTERNET, 0);
    stand(HOME2, AT_HOME2, 0);
    counts_clear();
    rc = share_open(&fs, "dav", NULL, detail, sizeof detail);
    CHECK(rc == 0, "a share at home opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    rc = read_whole(&fs, "chain.bin");
    CHECK(rc == XE_IO, "a server on the internet a NAS sent the read on to sends it back home: refused (%d)", rc);
    CHECK(saw(OTHER, "GET", "/hop2", NULL) >= 1, "the server on the internet was asked");
    CHECK(conns(HOME2) == 0, "the address at home was never connected to (%d)", conns(HOME2));
    CHECK(logged("refused: it leads to a private address, from a server on the internet") == 1, "and the log says why");
    davfs_close(&fs);
    /* the same when the share is reached at this machine's own loopback address */
    stand(SAVED, NULL, 0);
    counts_clear();
    rc = share_open(&fs, "dav", NULL, detail, sizeof detail);
    CHECK(rc == 0, "a share on this machine opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    CHECK(read_whole(&fs, "chain.bin") == XE_IO && conns(HOME2) == 0, "and its read does not come back in either");
    davfs_close(&fs);
}

/* A folder's listing and the share's own folder are answered where they were asked. */
static void listings_stay(void) {
    xfs_t fs;
    char detail[200], names[400], want[200];
    xstat_t st;
    int rc;
    stand(SAVED, NULL, 0);
    stand(OTHER, AT_HOME, 0);
    counts_clear();

    /* the whole share moved to another folder: the person is told where, as before redirects were
     * followed (following it opened a share that listed as empty, and uploads to it failed) */
    rc = share_open(&fs, "old", NULL, detail, sizeof detail);
    snprintf(want, sizeof want, "the server redirects to http://127.0.0.1:%u/new/place; use that address",
             (unsigned)g_srv[SAVED].port);
    CHECK(rc == XE_IO, "a share whose folder moved does not open (rc %d)", rc);
    CHECK(!strcmp(detail, want), "and says where it moved to (\"%s\")", detail);
    CHECK(saw(SAVED, "PROPFIND", "/new/place/", NULL) == 0, "without asking there");
    CHECK(logged("refused: a listing and the share's own folder are not followed to another folder or server") == 1,
          "the log says why, without the folder's path");
    if (rc == 0) davfs_close(&fs);

    /* ... or to another server */
    counts_clear();
    rc = share_open(&fs, "gone", "alice", detail, sizeof detail);
    snprintf(want, sizeof want, "the server redirects to http://127.0.0.1:%u/dav; use that address",
             (unsigned)g_srv[OTHER].port);
    CHECK(rc == XE_IO, "a share that moved to another server does not open (rc %d)", rc);
    CHECK(!strcmp(detail, want), "and says where it moved to (\"%s\")", detail);
    CHECK(conns(OTHER) == 0, "without connecting there (%d)", conns(OTHER));
    if (rc == 0) davfs_close(&fs);

    /* inside a share that is where it says: one folder kept elsewhere */
    counts_clear();
    rc = share_open(&fs, "dav", NULL, detail, sizeof detail);
    CHECK(rc == 0, "the share opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    rc = list_names(&fs, "moved", names, sizeof names);
    CHECK(rc == XE_IO, "a folder the server keeps elsewhere does not list as an empty one (rc %d, \"%s\")", rc, names);
    CHECK(saw(SAVED, "PROPFIND", "/elsewhere/moved/", NULL) == 0, "and is not asked for there");
    /* what it is can still be asked: one item, taken from where the server keeps it */
    CHECK(fs.ops->stat(&fs, "moved", &st) == 0 && st.kind == XK_DIR, "though it is still seen to be a folder");
    /* the same folder on the same server, named without its slash: that is no other place */
    rc = list_names(&fs, "strip", names, sizeof names);
    CHECK(rc == 0 && !strcmp(names, "in.txt"), "a folder the server names without its slash lists (rc %d, \"%s\")", rc,
          names);
    /* a listing never becomes a GET */
    rc = list_names(&fs, "see-other", names, sizeof names);
    CHECK(rc == XE_IO, "a 303 for a listing is not followed (rc %d)", rc);
    CHECK(saw(SAVED, "GET", "/dav/sub/", NULL) == 0, "as a GET or at all");
    davfs_close(&fs);
}

/* A folder asked for without its slash: the server answers with the slash added, and one behind a
 * proxy writes its own name for itself into that answer. The folder is asked again on the saved
 * server, as it always was; the name in the answer is never connected to. */
static void folder_slash_from_another_name(void) {
    xfs_t fs;
    char detail[200], names[400];
    xstat_t st;
    int with_auth = 0, rc;
    stand(SAVED, INTERNET, 0);
    stand(OTHER, AT_HOME, 0); /* what the answer names would be an address at home */
    counts_clear();
    rc = share_open(&fs, "proxied", "alice", detail, sizeof detail);
    CHECK(rc == 0, "a share whose server names itself differently opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    CHECK(saw(SAVED, "PROPFIND", "/proxied/", &with_auth) >= 1 && with_auth,
          "its folder was asked again with the slash on the saved server, signed in");
    CHECK(list_names(&fs, "", names, sizeof names) == 0 && !strcmp(names, "game.pkg"), "and lists (%s)", names);
    CHECK(fs.ops->stat(&fs, "sub", &st) == 0 && st.kind == XK_DIR, "a folder in it is found the same way");
    CHECK(fs.ops->mkdir(&fs, "newdir") == 0, "and one is made the same way");
    CHECK(saw(SAVED, "MKCOL", "/proxied/newdir/", &with_auth) == 1 && with_auth, "on the saved server");
    CHECK(conns(OTHER) == 0, "the name in the answers was never connected to (%d)", conns(OTHER));
    CHECK(logged("the folder's slash, asked again on the saved server") == 1, "one log line says so (%d)",
          logged("the folder's slash, asked again on the saved server"));
    /* an answer that adds nothing is not that redirect, and it ends */
    {
        int before = requests(SAVED);
        rc = list_names(&fs, "spin", names, sizeof names);
        CHECK(rc == XE_IO, "a folder that redirects to itself does not list (rc %d)", rc);
        CHECK(requests(SAVED) - before <= 11, "and is given up (%d requests)", requests(SAVED) - before);
    }
    davfs_close(&fs);

    /* The slash is all that is taken from such an answer. The same server naming that other place
     * for a file's bytes is an ordinary redirect, under the rule for addresses: here it leads
     * from the internet to an address at home. */
    counts_clear();
    rc = share_open(&fs, "dav", NULL, detail, sizeof detail);
    CHECK(rc == 0, "the share opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    CHECK(read_whole(&fs, "out.bin") == XE_IO && conns(OTHER) == 0, "a read is not sent there");
    davfs_close(&fs);
    /* ... and a read goes where its answer sends it, also when that differs by a slash only: the
     * slash is asked again on the saved server for a folder, never for a file's bytes */
    stand(OTHER, INTERNET2, 0);
    counts_clear();
    rc = share_open(&fs, "dav", "alice", detail, sizeof detail);
    CHECK(rc == 0, "the share opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    CHECK(read_whole(&fs, "slashed.bin") == 0, "a read sent on to the same path with a slash arrives");
    CHECK(saw(OTHER, "GET", "/dav/slashed.bin/", &with_auth) >= 1 && !with_auth,
          "from the server it was sent on to, without the share's sign-in");
    CHECK(saw(SAVED, "GET", "/dav/slashed.bin/", NULL) == 0, "and the saved server was not asked for it");
    davfs_close(&fs);
}

/* A redirect that names the saved server again names it only: the connection for it is made anew,
 * to whatever address the name leads to by then. A server on the internet sends a read to a path
 * "of its own", ends the connection, and has its name answered with an address at home from then
 * on: the read does not go there. */
static void saved_name_moves(void) {
    xfs_t fs;
    char detail[200];
    int rc;
    stand(SAVED, INTERNET, 0);
    stand(OTHER, INTERNET2, 0);
    counts_clear();
    rc = share_open(&fs, "dav", "alice", detail, sizeof detail);
    CHECK(rc == 0, "a share on the internet opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    /* the name leads where it did: followed, over the new connection */
    CHECK(read_whole(&fs, "reconn.bin") == 0, "a read sent to another path of the same server arrives over a new connection");
    /* the name leads home now */
    g_rebind_to = AT_HOME;
    rc = read_whole(&fs, "rebind.bin");
    CHECK(rc == XE_IO, "the server's name leads to an address at home by then: refused (%d)", rc);
    CHECK(saw(SAVED, "GET", "/internal/rebound", NULL) == 0, "nothing was asked at that address (%d)",
          saw(SAVED, "GET", "/internal/rebound", NULL));
    CHECK(logged("refused: the saved server's name now leads to a private address, after a public one") == 1,
          "and the log says why (%d)", logged("the saved server's name now leads to"));
    davfs_close(&fs);
    /* ... or to this machine itself */
    stand(SAVED, INTERNET, 0);
    counts_clear();
    rc = share_open(&fs, "dav", "alice", detail, sizeof detail);
    CHECK(rc == 0, "a share on the internet opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    g_rebind_to = "127.0.0.1";
    rc = read_whole(&fs, "rebind.bin");
    CHECK(rc == XE_IO && saw(SAVED, "GET", "/internal/rebound", NULL) == 0, "or to this machine: refused (%d)", rc);
    CHECK(logged("refused: the saved server's name now leads to loopback, after a public one") == 1, "and the log says so");
    davfs_close(&fs);
    stand(SAVED, NULL, 0);
}

int main(void) {
    int i;
    signal(SIGPIPE, SIG_IGN);
    for (i = 0; i < NSRV; i++)
        if (srv_start(&g_srv[i], i) != 0) {
            fprintf(stderr, "davfs_selftest: no listening socket\n");
            return 1;
        }
    nio_selftest_stand_in = stand_in;

    home_share_reads();
    reads_in_flight();
    never_to_loopback("a share at home", NULL);
    never_to_loopback("a share at a private address", AT_HOME);
    never_to_loopback("a share on the internet", INTERNET);
    home_addresses();
    listings_stay();
    folder_slash_from_another_name();
    saved_name_moves();

    nio_selftest_stand_in = NULL;
    CHECK(g_redirect_lines >= 20, "the log had lines about redirects to look at (%d)", g_redirect_lines);
    CHECK(g_redirect_leaks == 0, "none of them carried a path or a query (%d did)", g_redirect_leaks);
    for (i = 0; i < NSRV; i++) srv_stop(&g_srv[i]);
    if (failures) {
        fprintf(stderr, "davfs_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("davfs_selftest: redirects are followed where they may lead, and nowhere else\n");
    return 0;
}
