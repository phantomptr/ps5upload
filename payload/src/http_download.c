/* "Download to PS5": the HTTP/1.1 client. See http_download.h for the rules.
 *
 * The design (a sink the body streams into, redirects resolved here, the AVA1 operation that
 * writes a .part file and renames it) follows the first version contributed by @toovoo (#1028).
 *
 * Memory safety: each connection has one heap block of fixed size (conn_state); every copy into
 * a buffer is length-checked first; numbers parsed from the response are checked for overflow;
 * the only allocation an answer sizes is the piece bitmaps, capped at HTTP_DL_CHUNKS_MAX bits.
 *
 * Threads: with ranges, up to `connections` workers (the caller's thread is one) each take the
 * lowest piece nobody has and fetch it. The job's shared state is under job.mu; `stop` is read
 * without it (atomically) by every wait, so one fatal error, a changed file or a cancel ends all
 * of them within a quarter second. */

#include "http_download.h"
#include "dl_net.h"
#include "http1.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

enum {
    REQUEST_CAP = HTTP_DL_URL_CAP + 2 * HTTP_DL_TAG_CAP + 640,
    WORKER_STACK = 256 * 1024,
    BACKOFF_CAP_MS = 30000,
};

const char HTTP_DL_CANCELLED[] = "cancelled";

static const char E_CLOSED[] = "The server closed the connection before the download finished";
static const char E_STALLED[] = "The download server stopped responding";
static const char E_BROKEN[] = "The connection to the download server broke";
static const char E_TLS[] = "The HTTPS connection to the download server failed";
static const char E_BAD_HTTP[] = "The server sent an invalid HTTP answer";
static const char E_HEADERS_BIG[] = "The server sent too many or too long HTTP headers";
static const char E_WEB_PAGE[] = "The link opened a web page, not a file. Use a direct download link.";
static const char E_BAD_RANGE[] = "The server sent a part of the file that was not asked for";
static const char E_REDIRECT[] = "The server sent an invalid redirect";
static const char E_NOMEM[] = "The PS5 is out of memory for the download";

/* What an error means for the download. */
enum {
    K_FATAL,    /* stop */
    K_RETRY,    /* the network or the server had a problem: try again after a pause */
    K_LIMIT,    /* the server is busy or limits connections (429, 503): fewer connections */
    K_CHANGED,  /* the file on the server is not the one being downloaded: start again */
    K_REFOLLOW, /* the address a redirect gave stopped working: ask the link again */
};

/* ---- URLs ---- */

static int lower(int c) { return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c; }

static int prefix_ci(const char *s, const char *prefix) {
    for (; *prefix; s++, prefix++)
        if (lower((unsigned char)*s) != *prefix) return 0;
    return 1;
}

int http_dl_parse_url(const char *url, http_dl_url *u) {
    size_t len = strnlen(url, HTTP_DL_URL_CAP);
    if (len == 0 || len >= HTTP_DL_URL_CAP) return 0;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)url[i];
        if (c <= 0x20 || c >= 0x7f || c == '\\' || c == '#') return 0;
    }
    memset(u, 0, sizeof *u);
    size_t scheme;
    if (prefix_ci(url, "https://")) {
        u->tls = 1;
        scheme = 8;
    } else if (prefix_ci(url, "http://")) {
        scheme = 7;
    } else {
        return 0;
    }
    const char *auth = url + scheme;
    size_t auth_len = strcspn(auth, "/?");
    /* No user name or password, no IPv6 literal. */
    if (auth_len == 0 || memchr(auth, '@', auth_len) || memchr(auth, '[', auth_len)) return 0;
    const char *colon = memchr(auth, ':', auth_len);
    size_t host_len = colon ? (size_t)(colon - auth) : auth_len;
    if (host_len == 0 || host_len >= sizeof u->host) return 0;
    for (size_t i = 0; i < host_len; i++) {
        int c = lower((unsigned char)auth[i]);
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_'))
            return 0;
        u->host[i] = (char)c;
    }
    u->host[host_len] = '\0';
    u->port = u->tls ? 443 : 80;
    if (colon) {
        const char *p = colon + 1, *stop = auth + auth_len;
        size_t digits = (size_t)(stop - p);
        if (digits == 0 || digits > 5) return 0;
        int port = 0;
        for (; p < stop; p++) {
            if (*p < '0' || *p > '9') return 0;
            port = port * 10 + (*p - '0');
        }
        if (port < 1 || port > 65535) return 0;
        u->port = port;
        u->explicit_port = 1;
    }
    u->origin_len = scheme + auth_len;
    u->target_off = u->origin_len;
    return 1;
}

/* Appends `src[0..n)` to out (at *used), percent-encoding what a URL may not hold. 0 when it
 * does not fit. */
static int append_encoded(char *out, size_t *used, const char *src, size_t n) {
    static const char hex[] = "0123456789ABCDEF";
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)src[i];
        if (c <= 0x20 || c >= 0x7f || c == '\\') {
            if (*used + 3 >= HTTP_DL_URL_CAP) return 0;
            out[(*used)++] = '%';
            out[(*used)++] = hex[c >> 4];
            out[(*used)++] = hex[c & 15];
        } else {
            if (*used + 1 >= HTTP_DL_URL_CAP) return 0;
            out[(*used)++] = (char)c;
        }
    }
    out[*used] = '\0';
    return 1;
}

int http_dl_resolve(const char *base, const char *location, char out[HTTP_DL_URL_CAP]) {
    http_dl_url b, check;
    size_t used = 0;
    out[0] = '\0';
    if (!http_dl_parse_url(base, &b)) return 0;
    size_t loc_len = strcspn(location, "#");
    while (loc_len && (location[0] == ' ' || location[0] == '\t')) {
        location++;
        loc_len--;
    }
    while (loc_len && (location[loc_len - 1] == ' ' || location[loc_len - 1] == '\t')) loc_len--;
    if (loc_len == 0) return 0;

    /* A scheme: letters first, then letters, digits, '+', '-', '.', ending in ':' before any
     * '/', '?'. */
    size_t s = 0;
    if ((location[0] | 0x20) >= 'a' && (location[0] | 0x20) <= 'z') {
        s = 1;
        while (s < loc_len) {
            int c = lower((unsigned char)location[s]);
            if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.'))
                break;
            s++;
        }
        if (s >= loc_len || location[s] != ':') s = 0;
    }

    int ok;
    if (s) {
        /* Absolute: only http and https. */
        if (!(s == 4 && prefix_ci(location, "http")) && !(s == 5 && prefix_ci(location, "https")))
            return 0;
        ok = append_encoded(out, &used, location, loc_len);
    } else if (loc_len >= 2 && location[0] == '/' && location[1] == '/') {
        ok = append_encoded(out, &used, b.tls ? "https:" : "http:", b.tls ? 6 : 5) &&
             append_encoded(out, &used, location, loc_len);
    } else if (location[0] == '/') {
        ok = append_encoded(out, &used, base, b.origin_len) && append_encoded(out, &used, location, loc_len);
    } else {
        /* Relative to the base's path: a query replaces the query, anything else the last
         * path segment. */
        const char *path = base + b.target_off;
        size_t path_len = strcspn(path, "?");
        size_t keep = path_len;
        if (location[0] != '?')
            while (keep && path[keep - 1] != '/') keep--;
        ok = append_encoded(out, &used, base, b.origin_len);
        if (ok && (keep == 0 || path[0] != '/')) ok = append_encoded(out, &used, "/", 1);
        if (ok) ok = append_encoded(out, &used, path, keep) && append_encoded(out, &used, location, loc_len);
    }
    if (!ok || !http_dl_parse_url(out, &check)) {
        out[0] = '\0';
        return 0;
    }
    return 1;
}

/* ---- shared and per-connection state ---- */

typedef struct job job;

typedef struct {
    job *j;
    dl_conn *conn;
    http1_rd rd;
    const char *header_err; /* why the header callback refused a header */
    int web_page, has_location, has_range, retire;
    uint64_t r_a, r_b, r_t; /* Content-Range */
    char etag[HTTP_DL_TAG_CAP], lm[HTTP_DL_TAG_CAP];
    char msg[HTTP_DL_MSG_CAP];
    char location[HTTP_DL_URL_CAP];
    char urls[2][HTTP_DL_URL_CAP];
    char final[HTTP_DL_URL_CAP]; /* where the last request ended up after redirects */
    char request[REQUEST_CAP];
} conn_state;

struct job {
    const http_dl_sink *sink;
    http_dl_opts *opts;
    const char *url; /* the link as given */
    pthread_mutex_t mu;
    char eff[HTTP_DL_URL_CAP]; /* the address the file was last answered from */
    uint64_t total, chunk;
    uint32_t n_chunks, next_hint;
    unsigned char *done, *claimed;
    char etag[HTTP_DL_TAG_CAP], lm[HTTP_DL_TAG_CAP];
    int stop, restart, gave_up, active;
    const char *err; /* HTTP_DL_CANCELLED, or err_msg */
    char err_msg[HTTP_DL_MSG_CAP];
};

static int bit(const unsigned char *m, uint32_t i) { return (m[i / 8] >> (i % 8)) & 1; }
static void set_bit(unsigned char *m, uint32_t i) { m[i / 8] |= (unsigned char)(1u << (i % 8)); }
static void clear_bit(unsigned char *m, uint32_t i) { m[i / 8] &= (unsigned char)~(1u << (i % 8)); }

static int stop_now(void *arg) {
    conn_state *cs = arg;
    job *j = cs->j;
    return __atomic_load_n(&j->stop, __ATOMIC_ACQUIRE) || j->sink->cancelled(j->sink->arg);
}

/* Ends the job with `err` (the first error wins). */
static void fail_job(job *j, const char *err, int gave_up) {
    pthread_mutex_lock(&j->mu);
    /* A connection stopped because another one stopped the job (a changed file, an error) is
     * not a cancel of its own: only the user's cancel or a real error is recorded. */
    int internal_stop = err == HTTP_DL_CANCELLED && !j->sink->cancelled(j->sink->arg);
    if (!j->err && !j->restart && !internal_stop) {
        if (err == HTTP_DL_CANCELLED || j->sink->cancelled(j->sink->arg)) {
            j->err = HTTP_DL_CANCELLED;
        } else {
            snprintf(j->err_msg, sizeof j->err_msg, "%s", err);
            j->err = j->err_msg;
            j->gave_up = gave_up;
        }
    }
    __atomic_store_n(&j->stop, 1, __ATOMIC_RELEASE);
    pthread_mutex_unlock(&j->mu);
}

static void restart_job(job *j) {
    pthread_mutex_lock(&j->mu);
    if (!j->err) j->restart = 1;
    __atomic_store_n(&j->stop, 1, __ATOMIC_RELEASE);
    pthread_mutex_unlock(&j->mu);
}

/* Waits `ms`, or less when the job stops. 0 when it did not. */
static int pause_ms(conn_state *cs, unsigned ms) {
    while (ms) {
        if (stop_now(cs)) return -1;
        unsigned step = ms < 100 ? ms : 100;
        struct timespec ts = {0, (long)step * 1000000L};
        nanosleep(&ts, NULL);
        ms -= step;
    }
    return stop_now(cs) ? -1 : 0;
}

static unsigned backoff(const job *j, int fails) {
    unsigned base = j->opts->backoff_ms ? j->opts->backoff_ms : 1000;
    unsigned ms = base;
    for (int i = 1; i < fails && ms < BACKOFF_CAP_MS; i++) ms *= 2;
    return ms < BACKOFF_CAP_MS ? ms : BACKOFF_CAP_MS;
}

/* ---- reading the response ---- */

static const char *net_error(int rc) {
    switch (rc) {
    case DL_NET_CANCELLED: return HTTP_DL_CANCELLED;
    case DL_NET_TIMEOUT: return E_STALLED;
    case DL_NET_TLS: return E_TLS;
    case DL_NET_CLOSED: return E_CLOSED;
    default: return E_BROKEN;
    }
}

static long rd_read(void *arg, void *buf, size_t len) {
    conn_state *cs = arg;
    return dl_net_read(cs->conn, buf, len);
}

/* A reader error as the message this client always gave for it; *kind says what to do. */
static const char *rd_error(conn_state *cs, int rc, int *kind) {
    *kind = K_FATAL;
    switch (rc) {
    case HTTP1_E_NET:
        if (cs->rd.net != DL_NET_CANCELLED) *kind = K_RETRY;
        return net_error((int)cs->rd.net);
    case HTTP1_E_CANCELLED: return HTTP_DL_CANCELLED;
    case HTTP1_E_BIG: return E_HEADERS_BIG;
    case HTTP1_E_LENGTH: return "The server sent an invalid file size";
    case HTTP1_E_TE: return "The server used a transfer encoding this download does not support";
    case HTTP1_E_HEADER: return cs->header_err ? cs->header_err : E_BAD_HTTP;
    case HTTP1_E_CHUNK: return "The server sent an invalid chunk size";
    case HTTP1_E_CHUNK_END: return "The server sent an invalid chunk ending";
    default: return E_BAD_HTTP;
    }
}

int http_dl_content_range(const char *v, uint64_t *a, uint64_t *b, uint64_t *t) {
    const char *dash, *slash;
    if (strncasecmp(v, "bytes ", 6) != 0) return 0;
    v += 6;
    while (*v == ' ') v++;
    dash = strchr(v, '-');
    slash = dash ? strchr(dash, '/') : NULL;
    if (!dash || !slash) return 0;
    if (!http1_number(v, (size_t)(dash - v), 10, a) || !http1_number(dash + 1, (size_t)(slash - dash - 1), 10, b) ||
        !http1_number(slash + 1, strlen(slash + 1), 10, t))
        return 0;
    return *a <= *b && *b < *t;
}

uint64_t http_dl_chunk_size(uint64_t total, uint64_t min) {
    uint64_t c = min ? min : HTTP_DL_CHUNK_MIN;
    while (total / c >= HTTP_DL_CHUNKS_MAX) c *= 2;
    return c;
}

static int on_header(void *arg, const char *name, char *value, size_t value_len) {
    conn_state *cs = arg;
    if (!name) { /* a new response (a 1xx one is followed by the real one) */
        cs->web_page = cs->has_location = cs->has_range = 0;
        cs->etag[0] = cs->lm[0] = '\0';
        cs->header_err = NULL;
        return 0;
    }
    if (strcasecmp(name, "Content-Encoding") == 0) {
        if (strcasecmp(value, "identity") != 0) {
            cs->header_err = "The server sent the file compressed; it was asked for the original file";
            return -1;
        }
    } else if (strcasecmp(name, "Content-Type") == 0) {
        size_t media = strcspn(value, "; \t");
        cs->web_page = (media == 9 && strncasecmp(value, "text/html", 9) == 0) ||
                       (media == 21 && strncasecmp(value, "application/xhtml+xml", 21) == 0);
    } else if (strcasecmp(name, "Location") == 0) {
        if (cs->has_location || value_len >= sizeof cs->location) {
            cs->header_err = E_REDIRECT;
            return -1;
        }
        memcpy(cs->location, value, value_len + 1);
        cs->has_location = 1;
    } else if (strcasecmp(name, "Content-Range") == 0) {
        /* "bytes *\/N" comes with a 416 (no such range): it names no part. */
        if (strncasecmp(value, "bytes */", 8) == 0) return 0;
        if (cs->has_range || !http_dl_content_range(value, &cs->r_a, &cs->r_b, &cs->r_t)) {
            cs->header_err = E_BAD_RANGE;
            return -1;
        }
        cs->has_range = 1;
    } else if (strcasecmp(name, "ETag") == 0) {
        /* Only a strong ETag names one exact version (a weak one, W/"...", does not). */
        if (value[0] == '"' && value_len < sizeof cs->etag) memcpy(cs->etag, value, value_len + 1);
    } else if (strcasecmp(name, "Last-Modified") == 0) {
        if (value_len < sizeof cs->lm) memcpy(cs->lm, value, value_len + 1);
    }
    return 0;
}

static const char *status_message(conn_state *cs, int code, const char *host, int *kind) {
    const char *why = code == 401 || code == 403 ? " (access denied)"
                      : code == 404 || code == 410 ? " (not found)"
                      : code == 429 ? " (too many requests)"
                      : code >= 500 ? " (server error)"
                      : "";
    *kind = code == 429 || code == 503 ? K_LIMIT
            : code == 408 || code == 500 || code == 502 || code == 504 ? K_RETRY
            : code == 401 || code == 403 || code == 404 || code == 410 ? K_REFOLLOW
            : K_FATAL;
    snprintf(cs->msg, sizeof cs->msg, "%.60s answered HTTP %d%s", host, code, why);
    return cs->msg;
}

static const char *open_error(conn_state *cs, int rc, const char *host, int *kind) {
    /* A connection that worked before and fails now is worth another try. */
    *kind = cs->j->total || cs->j->eff[0] || cs->j->opts->resume ? K_RETRY : K_FATAL;
    switch (rc) {
    case DL_NET_DNS:
        snprintf(cs->msg, sizeof cs->msg, "The PS5 could not look up %.60s (DNS)", host);
        return cs->msg;
    case DL_NET_BLOCKED:
        snprintf(cs->msg, sizeof cs->msg, "%.60s points to an address the PS5 does not download from", host);
        *kind = K_FATAL;
        return cs->msg;
    case DL_NET_REFUSED:
        snprintf(cs->msg, sizeof cs->msg, "%.60s refused the connection", host);
        return cs->msg;
    case DL_NET_TIMEOUT:
        snprintf(cs->msg, sizeof cs->msg, "%.60s did not answer in time", host);
        *kind = K_RETRY;
        return cs->msg;
    case DL_NET_TLS: return E_TLS;
    case DL_NET_CERT:
        *kind = K_FATAL;
        snprintf(cs->msg, sizeof cs->msg, "%.50s's HTTPS certificate is not from a known authority", host);
        return cs->msg;
    case DL_NET_CERT_NAME:
        *kind = K_FATAL;
        snprintf(cs->msg, sizeof cs->msg, "%.50s's HTTPS certificate is for another name", host);
        return cs->msg;
    case DL_NET_CERT_ADDR:
        *kind = K_FATAL;
        return "An HTTPS link with an IP address can't be checked. Use the server's name, or turn off the check";
    case DL_NET_CERT_DATE:
        *kind = K_FATAL;
        snprintf(cs->msg, sizeof cs->msg, "%.40s's HTTPS certificate is out of date (check the PS5's clock)", host);
        return cs->msg;
    case DL_NET_CANCELLED: *kind = K_FATAL; return HTTP_DL_CANCELLED;
    case DL_NET_NOMEM: *kind = K_FATAL; return E_NOMEM;
    default:
        snprintf(cs->msg, sizeof cs->msg, "The PS5 could not connect to %.60s", host);
        return cs->msg;
    }
}

static void close_conn(conn_state *cs) {
    dl_net_close(cs->conn);
    cs->conn = NULL;
}

/* One request to `url` (no redirect followed). Leaves the connection open with the head read
 * into *h, or closes it and returns an error. `from`/`to`: a Range to ask (to == UINT64_MAX:
 * to the end); `ranged` 0 asks for the whole file. */
static const char *exchange(conn_state *cs, const char *url, const http_dl_url *u, int ranged, uint64_t from,
                            uint64_t to, const char *if_range, http1_head *h, int *kind) {
    const char *target = url + u->target_off;
    char port[8] = "", range[96] = "";
    job *j = cs->j;
    *kind = K_FATAL;
    /* The Host header carries the port only when the URL named one. */
    if (u->explicit_port) snprintf(port, sizeof port, ":%d", u->port);
    if (ranged) {
        int rl = to == UINT64_MAX ? snprintf(range, sizeof range, "Range: bytes=%llu-\r\n", (unsigned long long)from)
                                  : snprintf(range, sizeof range, "Range: bytes=%llu-%llu\r\n",
                                             (unsigned long long)from, (unsigned long long)to);
        if (rl < 0 || (size_t)rl >= sizeof range) return E_BAD_HTTP;
    }
    int n = snprintf(cs->request, sizeof cs->request,
                     "GET %s%s HTTP/1.1\r\nHost: %s%s\r\nUser-Agent: ps5upload\r\nAccept: */*\r\n"
                     "Accept-Encoding: identity\r\n%s%s%s%sConnection: close\r\n\r\n",
                     target[0] == '/' ? "" : "/", target, u->host, port, range,
                     ranged && if_range && if_range[0] ? "If-Range: " : "",
                     ranged && if_range && if_range[0] ? if_range : "",
                     ranged && if_range && if_range[0] ? "\r\n" : "");
    if (n < 0 || (size_t)n >= sizeof cs->request) return "The download link is too long";

    int flags = (u->tls ? DL_NET_TLS_ON : 0) | (j->opts->allow_unverified ? DL_NET_NO_VERIFY : 0) |
                (j->opts->dns_fallback ? DL_NET_DNS_FALLBACK : 0);
    int rc = dl_net_open(&cs->conn, u->host, u->port, flags, stop_now, cs);
    if (rc != 0) {
        cs->conn = NULL;
        return open_error(cs, rc, u->host, kind);
    }
    http1_init(&cs->rd, rd_read, cs, stop_now);
    rc = dl_net_write(cs->conn, cs->request, (size_t)n);
    if (rc != 0) {
        close_conn(cs);
        if (rc != DL_NET_CANCELLED) *kind = K_RETRY;
        return net_error(rc);
    }
    rc = http1_read_head(&cs->rd, h, on_header, cs);
    if (rc != 0) {
        const char *err = rd_error(cs, rc, kind);
        if (cs->rd.status_line && err == E_CLOSED) err = "The server closed the connection without answering";
        close_conn(cs);
        return err;
    }
    return NULL;
}

/* A request that follows redirects from `start_url`. NULL with the connection open and the
 * final answer's head in *h (cs->final is its address); otherwise an error. */
static const char *request(conn_state *cs, const char *start_url, int ranged, uint64_t from, uint64_t to,
                           const char *if_range, http1_head *h, int *kind) {
    http_dl_url u, to_u;
    const int allow_unverified = cs->j->opts->allow_unverified;
    snprintf(cs->urls[0], sizeof cs->urls[0], "%s", start_url);
    *kind = K_FATAL;
    for (int i = 0; i <= HTTP_DL_REDIRECTS; i++) {
        char *current = cs->urls[i % 2], *next = cs->urls[(i + 1) % 2];
        if (stop_now(cs)) return HTTP_DL_CANCELLED;
        if (!http_dl_parse_url(current, &u)) return E_REDIRECT;
        const char *err = exchange(cs, current, &u, ranged, from, to, if_range, h, kind);
        if (err) return err;
        int redirect = h->code == 301 || h->code == 302 || h->code == 303 || h->code == 307 || h->code == 308;
        if (!redirect) {
            snprintf(cs->final, sizeof cs->final, "%s", current);
            return NULL;
        }
        close_conn(cs);
        if (!cs->has_location || !http_dl_resolve(current, cs->location, next) || !http_dl_parse_url(next, &to_u))
            return E_REDIRECT;
        if (u.tls && !to_u.tls && !allow_unverified) return "The link redirected from HTTPS to plain HTTP";
    }
    return "The link redirected too many times";
}

/* The body of the open answer to the sink at `base`, at most `max` bytes. *got counts what was
 * written. NULL when the body ended; otherwise an error (*kind K_RETRY for the network). */
static const char *take_body(conn_state *cs, const http1_head *h, uint64_t base, uint64_t max, uint64_t *got,
                             int *kind) {
    const http_dl_sink *sink = cs->j->sink;
    http1_body b;
    *kind = K_FATAL;
    if (http1_body_init(&b, h, 0, 0) != 0) return E_BAD_HTTP;
    for (;;) {
        const unsigned char *p;
        size_t n;
        int rc = http1_body_peek(&cs->rd, &b, &p, &n);
        if (rc == 1) return NULL;
        if (rc < 0) return rd_error(cs, rc, kind);
        if (n > max - *got) return E_BAD_RANGE; /* more than was asked for */
        const char *err = sink->write_at(sink->arg, base + *got, p, n);
        if (err) return err;
        *got += n;
        http1_body_consume(&cs->rd, &b, n);
    }
}

/* ---- pieces ---- */

static uint64_t piece_len(const job *j, uint32_t idx) {
    uint64_t start = (uint64_t)idx * j->chunk;
    return j->total - start < j->chunk ? j->total - start : j->chunk;
}

/* The lowest piece nobody has. 0 when none is left. */
static int claim(job *j, uint32_t *idx) {
    int ok = 0;
    pthread_mutex_lock(&j->mu);
    for (uint32_t i = j->next_hint; i < j->n_chunks; i++) {
        if (!bit(j->done, i) && !bit(j->claimed, i)) {
            set_bit(j->claimed, i);
            *idx = i;
            ok = 1;
            break;
        }
    }
    pthread_mutex_unlock(&j->mu);
    return ok;
}

static void unclaim(job *j, uint32_t idx) {
    pthread_mutex_lock(&j->mu);
    clear_bit(j->claimed, idx);
    if (idx < j->next_hint) j->next_hint = idx;
    pthread_mutex_unlock(&j->mu);
}

static void piece_finished(job *j, uint32_t idx) {
    pthread_mutex_lock(&j->mu);
    set_bit(j->done, idx);
    while (j->next_hint < j->n_chunks && (bit(j->done, j->next_hint) || bit(j->claimed, j->next_hint)))
        j->next_hint++;
    pthread_mutex_unlock(&j->mu);
    if (j->sink->piece_done) j->sink->piece_done(j->sink->arg, idx);
}

/* Checks a range answer against the job: the same size, the same version. */
static const char *check_206(conn_state *cs, const http1_head *h, uint64_t a, uint64_t b, int *kind) {
    job *j = cs->j;
    *kind = K_FATAL;
    if (!cs->has_range || cs->r_a != a || cs->r_b > b) return E_BAD_RANGE;
    if (h->has_length && h->length != cs->r_b - cs->r_a + 1) return E_BAD_RANGE;
    *kind = K_CHANGED;
    if (cs->r_t != j->total) return "The file on the server changed during the download";
    if (j->etag[0] ? strcmp(cs->etag, j->etag) != 0 : (j->lm[0] && cs->lm[0] && strcmp(cs->lm, j->lm) != 0))
        return "The file on the server changed during the download";
    *kind = K_FATAL;
    return NULL;
}

/* Bytes [a, b] of the file at the address `url`; *got grows by what arrived. */
static const char *fetch_range(conn_state *cs, const char *url, uint64_t a, uint64_t b, uint64_t *got, int *kind) {
    job *j = cs->j;
    http1_head h;
    const char *err = request(cs, url, 1, a, b, j->etag[0] ? j->etag : j->lm, &h, kind);
    if (err) return err;
    if (h.code == 206) {
        err = check_206(cs, &h, a, b, kind);
        if (!err) {
            uint64_t n = 0;
            err = take_body(cs, &h, a, cs->r_b - cs->r_a + 1, &n, kind);
            *got += n;
            if (!err && n != cs->r_b - cs->r_a + 1) {
                err = E_CLOSED;
                *kind = K_RETRY;
            }
        }
    } else if (h.code == 200 || h.code == 416) {
        /* The whole file instead of the range (it changed, If-Range, or ranges stopped), or no
         * such range any more (it shrank). */
        *kind = K_CHANGED;
        err = "The file on the server changed during the download";
    } else {
        http_dl_url u;
        err = status_message(cs, h.code, http_dl_parse_url(cs->final, &u) ? u.host : "The server", kind);
    }
    close_conn(cs);
    return err;
}

/* Piece `idx`, `got` bytes of it already written. Marks it done, or ends the job. */
static void run_piece(conn_state *cs, uint32_t idx, uint64_t got) {
    job *j = cs->j;
    const uint64_t start = (uint64_t)idx * j->chunk, len = piece_len(j, idx);
    int fails = 0, refollow = 0;
    char url[HTTP_DL_URL_CAP];
    while (got < len) {
        if (stop_now(cs)) return;
        pthread_mutex_lock(&j->mu);
        snprintf(url, sizeof url, "%s", refollow || !j->eff[0] ? j->url : j->eff);
        pthread_mutex_unlock(&j->mu);
        uint64_t before = got;
        int kind;
        const char *err = fetch_range(cs, url, start + got, start + len - 1, &got, &kind);
        /* Real progress: 64 KiB, or the rest of the piece. A server that answers each range with
         * a few bytes, or breaks after a few, is not kept going forever. */
        int real = got - before >= (len - before < (1u << 16) ? len - before : (1u << 16));
        if (!err) {
            if (real) {
                fails = 0;
            } else if (++fails > (j->opts->tries > 0 ? j->opts->tries : HTTP_DL_TRIES)) {
                fail_job(j, "The server sends the file in pieces too small to finish", 0);
                return;
            }
            continue;
        }
        if (stop_now(cs)) return;
        switch (kind) {
        case K_CHANGED: restart_job(j); return;
        case K_REFOLLOW:
            if (!refollow) {
                refollow = 1;
                continue;
            }
            fail_job(j, err, 0);
            return;
        case K_LIMIT:
            /* Busy: with other connections still going, this one steps back. */
            pthread_mutex_lock(&j->mu);
            int others = j->active > 1;
            if (others) j->active--;
            pthread_mutex_unlock(&j->mu);
            if (others) {
                unclaim(j, idx);
                cs->retire = 1;
                return;
            }
            /* fall through */
        case K_RETRY:
            fails = real ? 1 : fails + 1;
            if (fails > (j->opts->tries > 0 ? j->opts->tries : HTTP_DL_TRIES)) {
                fail_job(j, err, 1);
                return;
            }
            fprintf(stderr, "[download] piece %u: %s; trying again (%d)\n", idx, err, fails);
            if (pause_ms(cs, backoff(j, fails)) != 0) return;
            break;
        default: fail_job(j, err, 0); return;
        }
    }
    piece_finished(j, idx);
}

static void worker_loop(conn_state *cs) {
    uint32_t idx;
    while (!cs->retire && !stop_now(cs) && claim(cs->j, &idx)) run_piece(cs, idx, 0);
}

static void *worker_main(void *arg) {
    conn_state *cs = arg;
    job *j = cs->j;
    worker_loop(cs);
    if (!cs->retire) {
        pthread_mutex_lock(&j->mu);
        j->active--;
        pthread_mutex_unlock(&j->mu);
    }
    return NULL;
}

/* ---- the download ---- */

static int resume_ok(const http_dl_resume *r) {
    if (!r || !r->done || !r->total || !r->chunk || !r->n_chunks || r->n_chunks > HTTP_DL_CHUNKS_MAX) return 0;
    if ((r->total + r->chunk - 1) / r->chunk != r->n_chunks) return 0;
    return r->etag[0] || r->last_modified[0];
}

static uint32_t undone_count(const job *j) {
    uint32_t n = 0;
    for (uint32_t i = 0; i < j->n_chunks; i++) n += !bit(j->done, i);
    return n;
}

/* The whole file in one answer (a server without ranges). */
static const char *whole(conn_state *cs, const http1_head *h, int *kind) {
    job *j = cs->j;
    http_dl_info info = {.total = h->has_length ? h->length : 0, .etag = "", .last_modified = ""};
    uint64_t got = 0;
    *kind = K_FATAL;
    if (h->has_length && h->chunked) return E_BAD_HTTP; /* both: a sign of a broken or hostile server */
    if (!h->has_length && !h->chunked) return "The server did not say how big the file is";
    const char *err = j->sink->start(j->sink->arg, &info);
    if (err) return err;
    err = take_body(cs, h, 0, h->has_length ? h->length : UINT64_MAX, &got, kind);
    if (!err && h->has_length && got != h->length) {
        *kind = K_RETRY;
        err = E_CLOSED;
    }
    return err;
}

/* One run from the first request to the end. NULL = the whole file arrived. *again: start over
 * (the file changed, or a server without ranges dropped; `whole_tries` counts the latter). */
static const char *run(job *j, conn_state **cs, const http_dl_resume **resume, int *again) {
    http_dl_opts *o = j->opts;
    const uint64_t chunk_min = o->chunk_min ? o->chunk_min : HTTP_DL_CHUNK_MIN;
    const http_dl_resume *r = resume_ok(*resume) ? *resume : NULL;
    conn_state *c0 = cs[0];
    http1_head h;
    int kind = K_FATAL, fails = 0, ranged = 1;
    uint64_t a = 0, b = chunk_min - 1;
    *again = 0;
    if (r) {
        uint32_t first = 0;
        while (first < r->n_chunks && bit(r->done, first)) first++;
        if (first == r->n_chunks) first = r->n_chunks - 1;
        a = (uint64_t)first * r->chunk;
        b = (a + r->chunk < r->total ? a + r->chunk : r->total) - 1;
    }
    /* The first request: the first piece needed. */
    for (;;) {
        const char *err = request(c0, j->url, ranged, a, b, r ? (r->etag[0] ? r->etag : r->last_modified) : NULL, &h, &kind);
        if (!err && h.code != 206 && h.code != 200 && !(h.code == 416 && ranged)) {
            http_dl_url u;
            err = status_message(c0, h.code, http_dl_parse_url(c0->final, &u) ? u.host : "The server", &kind);
            close_conn(c0);
        }
        if (!err && h.code == 416 && ranged) {
            close_conn(c0);
            if (r) { /* the kept pieces belong to a file that is not there any more */
                r = NULL;
                *resume = NULL;
                a = 0;
                b = chunk_min - 1;
            } else {
                ranged = 0; /* an empty file answers a range with 416: ask for all of it */
            }
            continue;
        }
        if (!err) break;
        if (stop_now(c0) || err == HTTP_DL_CANCELLED) return HTTP_DL_CANCELLED;
        if (kind != K_RETRY && kind != K_LIMIT) return err;
        if (++fails > (o->tries > 0 ? o->tries : HTTP_DL_TRIES)) {
            j->gave_up = 1;
            return err;
        }
        fprintf(stderr, "[download] %s; trying again (%d)\n", err, fails);
        if (pause_ms(c0, backoff(j, fails)) != 0) return HTTP_DL_CANCELLED;
    }
    if (c0->web_page) {
        close_conn(c0);
        return E_WEB_PAGE;
    }
    snprintf(j->eff, sizeof j->eff, "%s", c0->final);

    if (h.code == 200 && r) {
        /* The kept pieces were offered (If-Range) and the server sent the whole file: it is
         * another version. Start afresh, in pieces if the server has them. */
        close_conn(c0);
        *resume = NULL;
        *again = 1;
        return "The file on the server changed";
    }
    if (h.code == 200 || !ranged) {
        const char *err = h.code == 200 ? whole(c0, &h, &kind) : E_BAD_HTTP;
        close_conn(c0);
        *resume = NULL;
        if (err && kind == K_RETRY && !stop_now(c0)) *again = 2;
        return err;
    }

    /* 206: the server sends ranges. */
    if (!c0->has_range || c0->r_a != a || c0->r_b > b) {
        close_conn(c0);
        return E_BAD_RANGE;
    }
    j->total = c0->r_t;
    snprintf(j->etag, sizeof j->etag, "%s", c0->etag);
    snprintf(j->lm, sizeof j->lm, "%s", c0->lm);
    if (r && (j->total != r->total ||
              (r->etag[0] ? strcmp(j->etag, r->etag) != 0 : strcmp(j->lm, r->last_modified) != 0))) {
        /* Another version of the file: the kept pieces are of no use. */
        close_conn(c0);
        *resume = NULL;
        *again = 1;
        return "The file on the server changed";
    }
    j->chunk = r ? r->chunk : http_dl_chunk_size(j->total, chunk_min);
    j->n_chunks = (uint32_t)((j->total + j->chunk - 1) / j->chunk);
    size_t bytes = j->n_chunks / 8 + 1;
    j->done = calloc(1, bytes);
    j->claimed = calloc(1, bytes);
    if (!j->done || !j->claimed) {
        close_conn(c0);
        return E_NOMEM;
    }
    if (r) memcpy(j->done, r->done, (r->n_chunks + 7) / 8);
    uint32_t first = (uint32_t)(a / j->chunk);
    clear_bit(j->done, first); /* it is being fetched again now */
    http_dl_info info = {.ranged = 1, .resumed = r != NULL, .total = j->total, .chunk = j->chunk,
                         .n_chunks = j->n_chunks, .done = j->done, .etag = j->etag, .last_modified = j->lm};
    const char *err = j->sink->start(j->sink->arg, &info);
    if (err) {
        close_conn(c0);
        return err;
    }
    set_bit(j->claimed, first);

    /* More connections for the other pieces, while the first one reads its answer. */
    int want = o->connections > 0 ? o->connections : HTTP_DL_DEFAULT_CONNS;
    if (want > HTTP_DL_MAX_CONNS) want = HTTP_DL_MAX_CONNS;
    uint32_t left = undone_count(j);
    if ((uint32_t)want > left) want = (int)left;
    if (want < 1) want = 1;
    pthread_t th[HTTP_DL_MAX_CONNS];
    int started[HTTP_DL_MAX_CONNS] = {0};
    j->active = 1;
    for (int i = 1; i < want; i++) {
        pthread_attr_t at;
        if (!cs[i]) cs[i] = calloc(1, sizeof *cs[i]);
        if (!cs[i] || pthread_attr_init(&at) != 0) break;
        cs[i]->j = j;
        cs[i]->retire = 0;
        (void)pthread_attr_setstacksize(&at, WORKER_STACK);
        pthread_mutex_lock(&j->mu);
        j->active++;
        pthread_mutex_unlock(&j->mu);
        started[i] = pthread_create(&th[i], &at, worker_main, cs[i]) == 0;
        pthread_attr_destroy(&at);
        if (!started[i]) {
            pthread_mutex_lock(&j->mu);
            j->active--;
            pthread_mutex_unlock(&j->mu);
            break;
        }
    }

    uint64_t got = 0;
    err = take_body(c0, &h, a, c0->r_b - c0->r_a + 1, &got, &kind);
    close_conn(c0);
    if (err && kind != K_RETRY) {
        fail_job(j, err, 0);
    } else {
        run_piece(c0, first, got);
        worker_loop(c0);
    }
    if (!c0->retire) {
        pthread_mutex_lock(&j->mu);
        j->active--;
        pthread_mutex_unlock(&j->mu);
    }
    for (int i = 1; i < want; i++)
        if (started[i]) pthread_join(th[i], NULL);
    /* A piece a busy connection handed back just as the others ran out of work. */
    if (!j->err && !j->restart && undone_count(j) != 0) {
        c0->retire = 0;
        j->active = 1;
        worker_loop(c0);
    }

    if (j->err) return j->err;
    if (j->restart) {
        *resume = NULL;
        *again = 1;
        return "The file on the server changed during the download";
    }
    if (j->sink->cancelled(j->sink->arg)) return HTTP_DL_CANCELLED;
    if (undone_count(j) != 0) {
        j->gave_up = 1;
        return E_BROKEN;
    }
    return NULL;
}

const char *http_download(const char *url, http_dl_opts *opts, const http_dl_sink *sink,
                          char msg[HTTP_DL_MSG_CAP]) {
    http_dl_url u;
    conn_state *cs[HTTP_DL_MAX_CONNS] = {0};
    const http_dl_resume *resume = opts->resume;
    const char *err = NULL;
    int restarts = 0;
    msg[0] = '\0';
    opts->gave_up = 0;
    if (!http_dl_parse_url(url, &u)) return "Use an http:// or https:// link with a DNS name or IPv4 address";
    job *j = calloc(1, sizeof *j);
    cs[0] = calloc(1, sizeof *cs[0]);
    if (!j || !cs[0]) {
        free(j);
        free(cs[0]);
        return E_NOMEM;
    }
    pthread_mutex_init(&j->mu, NULL);
    for (;;) {
        int again = 0;
        j->sink = sink;
        j->opts = opts;
        j->url = url;
        cs[0]->j = j;
        cs[0]->retire = 0;
        err = run(j, cs, &resume, &again);
        if (err == HTTP_DL_CANCELLED || sink->cancelled(sink->arg)) {
            err = HTTP_DL_CANCELLED;
            break;
        }
        if (!err || !again || restarts >= HTTP_DL_RESTARTS) break;
        restarts++;
        fprintf(stderr, "[download] %s; starting again from the beginning (%d)\n", err, restarts);
        /* A fresh job for the next run. */
        free(j->done);
        free(j->claimed);
        j->done = j->claimed = NULL;
        j->total = j->chunk = 0;
        j->n_chunks = j->next_hint = 0;
        j->stop = j->restart = j->gave_up = j->active = 0;
        j->err = NULL;
        j->eff[0] = j->etag[0] = j->lm[0] = '\0';
        if (again == 2) { /* a server without ranges dropped: a pause first */
            conn_state *c0 = cs[0];
            if (pause_ms(c0, backoff(j, restarts)) != 0) {
                err = HTTP_DL_CANCELLED;
                break;
            }
        }
    }
    opts->gave_up = err && err != HTTP_DL_CANCELLED && j->gave_up;
    if (err && err != HTTP_DL_CANCELLED) {
        snprintf(msg, HTTP_DL_MSG_CAP, "%s", err);
        err = msg;
    }
    free(j->done);
    free(j->claimed);
    pthread_mutex_destroy(&j->mu);
    free(j);
    for (int i = 0; i < HTTP_DL_MAX_CONNS; i++) {
        if (cs[i] && cs[i]->conn) dl_net_close(cs[i]->conn);
        free(cs[i]);
    }
    return err;
}
