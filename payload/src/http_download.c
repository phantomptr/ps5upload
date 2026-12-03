/* "Download to PS5": the HTTP/1.1 client. See http_download.h for the rules.
 *
 * The design (a sink the body streams into, redirects resolved here, the AVA1 operation that
 * writes a .part file and renames it) follows the first version contributed by @toovoo (#1028).
 *
 * Memory safety: everything lives in one heap block of fixed size (dl_state) allocated per
 * download; every copy into a buffer is length-checked first; numbers parsed from the response
 * are checked for overflow; no input decides an allocation size. */

#include "http_download.h"
#include "dl_net.h"
#include "http1.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

/* The response is read by http1.c (its line, header and trailer limits are the ones this client
 * always had). */
enum {
    REQUEST_CAP = HTTP_DL_URL_CAP + 512,
};

const char HTTP_DL_CANCELLED[] = "cancelled";

static const char E_CLOSED[] = "The server closed the connection before the download finished";
static const char E_STALLED[] = "The download server stopped responding";
static const char E_BROKEN[] = "The connection to the download server broke";
static const char E_TLS[] = "The HTTPS connection to the download server failed";
static const char E_BAD_HTTP[] = "The server sent an invalid HTTP answer";
static const char E_HEADERS_BIG[] = "The server sent too many or too long HTTP headers";
static const char E_WEB_PAGE[] = "The link opened a web page, not a file. Use a direct download link.";

typedef struct {
    dl_conn *conn;
    const http_dl_sink *sink;
    char *msg;
    http1_rd rd;
    const char *header_err; /* why the header callback refused a header */
    int web_page, has_location;
    char location[HTTP_DL_URL_CAP];
    char urls[2][HTTP_DL_URL_CAP];
    char request[REQUEST_CAP];
} dl_state;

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

/* ---- reading the response ---- */

static const char *net_error(dl_state *s, int rc) {
    switch (rc) {
    case DL_NET_CANCELLED: return HTTP_DL_CANCELLED;
    case DL_NET_TIMEOUT: return E_STALLED;
    case DL_NET_TLS: return E_TLS;
    case DL_NET_CLOSED: return E_CLOSED;
    default: (void)s; return E_BROKEN;
    }
}

static long rd_read(void *arg, void *buf, size_t len) {
    dl_state *s = arg;
    return dl_net_read(s->conn, buf, len);
}

static int rd_cancelled(void *arg) {
    dl_state *s = arg;
    return s->sink->cancelled(s->sink->arg);
}

/* A reader error as the message this client always gave for it. */
static const char *rd_error(dl_state *s, int rc) {
    switch (rc) {
    case HTTP1_E_NET: return net_error(s, (int)s->rd.net);
    case HTTP1_E_CANCELLED: return HTTP_DL_CANCELLED;
    case HTTP1_E_BIG: return E_HEADERS_BIG;
    case HTTP1_E_LENGTH: return "The server sent an invalid file size";
    case HTTP1_E_TE: return "The server used a transfer encoding this download does not support";
    case HTTP1_E_HEADER: return s->header_err ? s->header_err : E_BAD_HTTP;
    case HTTP1_E_CHUNK: return "The server sent an invalid chunk size";
    case HTTP1_E_CHUNK_END: return "The server sent an invalid chunk ending";
    default: return E_BAD_HTTP;
    }
}

static int on_header(void *arg, const char *name, char *value, size_t value_len) {
    dl_state *s = arg;
    if (!name) { /* a new response (a 1xx one is followed by the real one) */
        s->web_page = 0;
        s->has_location = 0;
        s->header_err = NULL;
        return 0;
    }
    if (strcasecmp(name, "Content-Encoding") == 0) {
        if (strcasecmp(value, "identity") != 0) {
            s->header_err = "The server sent the file compressed; it was asked for the original file";
            return -1;
        }
    } else if (strcasecmp(name, "Content-Type") == 0) {
        size_t media = strcspn(value, "; \t");
        s->web_page = (media == 9 && strncasecmp(value, "text/html", 9) == 0) ||
                      (media == 21 && strncasecmp(value, "application/xhtml+xml", 21) == 0);
    } else if (strcasecmp(name, "Location") == 0) {
        if (s->has_location || value_len >= sizeof s->location) {
            s->header_err = "The server sent an invalid redirect";
            return -1;
        }
        memcpy(s->location, value, value_len + 1);
        s->has_location = 1;
    }
    return 0;
}

static const char *read_head(dl_state *s, http1_head *h) {
    int rc = http1_read_head(&s->rd, h, on_header, s);
    const char *err;
    if (rc == 0) return NULL;
    err = rd_error(s, rc);
    return s->rd.status_line && err == E_CLOSED ? "The server closed the connection without answering" : err;
}

/* The body, as the head framed it, to the sink. */
static const char *body(dl_state *s, const http1_head *h) {
    http1_body b;
    if (http1_body_init(&b, h, 0, 0) != 0) return E_BAD_HTTP;
    for (;;) {
        const unsigned char *p;
        size_t n;
        const char *err;
        int rc = http1_body_peek(&s->rd, &b, &p, &n);
        if (rc == 1) return NULL;
        if (rc < 0) return rd_error(s, rc);
        err = s->sink->write(s->sink->arg, p, n);
        if (err) return err;
        http1_body_consume(&s->rd, &b, n);
    }
}

static const char *status_message(dl_state *s, int code, const char *host) {
    const char *why = code == 401 || code == 403 ? " (access denied)"
                      : code == 404 || code == 410 ? " (not found)"
                      : code == 429 ? " (too many requests)"
                      : code >= 500 ? " (server error)"
                      : "";
    snprintf(s->msg, HTTP_DL_MSG_CAP, "%.60s answered HTTP %d%s", host, code, why);
    return s->msg;
}

static const char *open_error(dl_state *s, int rc, const char *host) {
    switch (rc) {
    case DL_NET_DNS:
        snprintf(s->msg, HTTP_DL_MSG_CAP, "The PS5 could not look up %.60s (DNS)", host);
        return s->msg;
    case DL_NET_BLOCKED:
        snprintf(s->msg, HTTP_DL_MSG_CAP, "%.60s points to an address the PS5 does not download from", host);
        return s->msg;
    case DL_NET_REFUSED:
        snprintf(s->msg, HTTP_DL_MSG_CAP, "%.60s refused the connection", host);
        return s->msg;
    case DL_NET_TIMEOUT:
        snprintf(s->msg, HTTP_DL_MSG_CAP, "%.60s did not answer in time", host);
        return s->msg;
    case DL_NET_TLS: return E_TLS;
    case DL_NET_CANCELLED: return HTTP_DL_CANCELLED;
    case DL_NET_NOMEM: return "The PS5 is out of memory for the download";
    default:
        snprintf(s->msg, HTTP_DL_MSG_CAP, "The PS5 could not connect to %.60s", host);
        return s->msg;
    }
}

/* One request. NULL when done (the body went to the sink) or when `next` was set to a redirect
 * target; otherwise an error. */
static const char *exchange(dl_state *s, const char *url, const http_dl_url *u, char *next) {
    const char *target = url + u->target_off;
    /* The Host header carries the port only when the URL named one. */
    char port[8] = "";
    if (u->explicit_port) snprintf(port, sizeof port, ":%d", u->port);
    int n = snprintf(s->request, sizeof s->request,
                 "GET %s%s HTTP/1.1\r\nHost: %s%s\r\nUser-Agent: ps5upload\r\nAccept: */*\r\n"
                 "Accept-Encoding: identity\r\nConnection: close\r\n\r\n",
                 target[0] == '/' ? "" : "/", target, u->host, port);
    if (n < 0 || (size_t)n >= sizeof s->request) return "The download link is too long";

    int rc = dl_net_open(&s->conn, u->host, u->port, u->tls, s->sink->cancelled, s->sink->arg);
    if (rc != 0) {
        s->conn = NULL;
        return open_error(s, rc, u->host);
    }
    http1_init(&s->rd, rd_read, s, rd_cancelled);
    const char *err = NULL;
    rc = dl_net_write(s->conn, s->request, (size_t)n);
    if (rc != 0) err = net_error(s, rc);
    http1_head h;
    if (!err) err = read_head(s, &h);
    if (!err) {
        int redirect = h.code == 301 || h.code == 302 || h.code == 303 || h.code == 307 || h.code == 308;
        if (redirect) {
            if (!s->has_location || !http_dl_resolve(url, s->location, next))
                err = "The server sent an invalid redirect";
        } else if (h.code != 200) {
            err = status_message(s, h.code, u->host);
        } else if (s->web_page) {
            err = E_WEB_PAGE;
        } else if (h.has_length && h.chunked) {
            err = E_BAD_HTTP; /* both: a sign of a broken or hostile server */
        } else if (!h.has_length && !h.chunked) {
            err = "The server did not say how big the file is";
        } else {
            err = s->sink->start(s->sink->arg, h.has_length ? h.length : 0);
            if (!err) err = body(s, &h);
        }
    }
    dl_net_close(s->conn);
    s->conn = NULL;
    return err;
}

const char *http_download(const char *url, int allow_unverified, const http_dl_sink *sink,
                          char msg[HTTP_DL_MSG_CAP]) {
    http_dl_url u;
    msg[0] = '\0';
    if (!http_dl_parse_url(url, &u)) return "Use an http:// or https:// link with a DNS name or IPv4 address";
    if (u.tls && !allow_unverified)
        return "HTTPS downloads on the PS5 are not verified; allow that to use an https:// link";
    dl_state *s = calloc(1, sizeof *s);
    if (!s) return "The PS5 is out of memory for the download";
    s->sink = sink;
    s->msg = msg;
    memcpy(s->urls[0], url, strlen(url) + 1);
    const char *err = "The link redirected too many times";
    for (int i = 0; i <= HTTP_DL_REDIRECTS; i++) {
        char *current = s->urls[i % 2], *next = s->urls[(i + 1) % 2];
        next[0] = '\0';
        if (sink->cancelled(sink->arg)) {
            err = HTTP_DL_CANCELLED;
            break;
        }
        if (!http_dl_parse_url(current, &u)) {
            err = "The server sent an invalid redirect";
            break;
        }
        const char *e = exchange(s, current, &u, next);
        if (e) {
            err = e;
            break;
        }
        if (!next[0]) {
            err = NULL;
            break;
        }
        http_dl_url to;
        if (!http_dl_parse_url(next, &to)) {
            err = "The server sent an invalid redirect";
            break;
        }
        if (u.tls && !to.tls && !allow_unverified) {
            err = "The link redirected from HTTPS to plain HTTP";
            break;
        }
        err = "The link redirected too many times";
    }
    /* An error message built in msg stays valid: msg belongs to the caller. */
    free(s);
    return err;
}
