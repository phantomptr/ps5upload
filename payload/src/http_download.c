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

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

enum {
    LINE_CAP = 8192,           /* one status or header line */
    HEADER_BYTES_CAP = 65536,  /* all header lines of one response together */
    HEADER_COUNT_CAP = 128,    /* header lines in one response */
    TRAILER_BYTES_CAP = 16384, /* a chunked body's trailer section */
    BUF_CAP = 32768,           /* bytes read from the network at once */
    INTERIM_CAP = 8,           /* 1xx answers skipped before the real one */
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
    size_t pos, end;
    unsigned char buf[BUF_CAP];
    char line[LINE_CAP];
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

static const char *fill(dl_state *s) {
    if (s->sink->cancelled(s->sink->arg)) return HTTP_DL_CANCELLED;
    if (s->pos < s->end) return NULL;
    int n = dl_net_read(s->conn, s->buf, sizeof s->buf);
    if (n <= 0) return net_error(s, n);
    if ((size_t)n > sizeof s->buf) return E_BROKEN; /* never: the transport broke its contract */
    s->pos = 0;
    s->end = (size_t)n;
    return NULL;
}

/* One line ending in CRLF (or a bare LF) into s->line, NUL-terminated and without the ending.
 * Control characters other than TAB are refused; so is a line of LINE_CAP bytes or more. */
static const char *read_line(dl_state *s, size_t *out_len) {
    size_t n = 0;
    for (;;) {
        const char *err = fill(s);
        if (err) return err;
        unsigned char c = s->buf[s->pos++];
        if (c == '\n') {
            if (n && s->line[n - 1] == '\r') n--;
            s->line[n] = '\0';
            *out_len = n;
            return NULL;
        }
        if (n && s->line[n - 1] == '\r') return E_BAD_HTTP; /* a CR inside a line */
        if ((c < 0x20 && c != '\t' && c != '\r') || c == 0x7f) return E_BAD_HTTP;
        if (n + 1 >= sizeof s->line) return E_HEADERS_BIG;
        s->line[n++] = (char)c;
    }
}

/* A decimal (base 10) or hex (base 16) number filling all of s[0..n): 1 with *out, 0 on any
 * other character, an empty string or overflow. */
static int parse_number(const char *s, size_t n, unsigned base, uint64_t *out) {
    uint64_t v = 0;
    if (n == 0 || n > 20) return 0;
    for (size_t i = 0; i < n; i++) {
        unsigned d;
        int c = lower((unsigned char)s[i]);
        if (c >= '0' && c <= '9') d = (unsigned)(c - '0');
        else if (base == 16 && c >= 'a' && c <= 'f') d = (unsigned)(c - 'a' + 10);
        else return 0;
        if (v > (UINT64_MAX - d) / base) return 0;
        v = v * base + d;
    }
    *out = v;
    return 1;
}

static int is_tchar(int c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
           (c && strchr("!#$%&'*+-.^_`|~", c));
}

typedef struct {
    int code;
    int has_length, chunked, web_page, has_location;
    uint64_t length;
} head_info;

static const char *read_head(dl_state *s, head_info *h) {
    size_t len;
    for (int interim = 0;; interim++) {
        memset(h, 0, sizeof *h);
        const char *err = read_line(s, &len);
        if (err) return err == E_CLOSED ? "The server closed the connection without answering" : err;
        /* "HTTP/1.x NNN[ reason]" */
        const char *l = s->line;
        if (len < 12 || strncmp(l, "HTTP/1.", 7) != 0 || (l[7] != '0' && l[7] != '1') || l[8] != ' ' ||
            l[9] < '1' || l[9] > '5' || l[10] < '0' || l[10] > '9' || l[11] < '0' || l[11] > '9' ||
            (len > 12 && l[12] != ' '))
            return E_BAD_HTTP;
        h->code = (l[9] - '0') * 100 + (l[10] - '0') * 10 + (l[11] - '0');

        size_t total = 0;
        for (int count = 0;; count++) {
            err = read_line(s, &len);
            if (err) return err;
            if (len == 0) break;
            total += len + 2;
            if (count >= HEADER_COUNT_CAP || total > HEADER_BYTES_CAP) return E_HEADERS_BIG;
            char *line = s->line;
            /* A folded line (leading space) and space before the colon are refused. */
            size_t name_len = 0;
            while (name_len < len && is_tchar((unsigned char)line[name_len])) name_len++;
            if (name_len == 0 || name_len >= len || line[name_len] != ':') return E_BAD_HTTP;
            line[name_len] = '\0';
            char *value = line + name_len + 1;
            size_t value_len = len - name_len - 1;
            while (value_len && (*value == ' ' || *value == '\t')) {
                value++;
                value_len--;
            }
            while (value_len && (value[value_len - 1] == ' ' || value[value_len - 1] == '\t')) value_len--;
            value[value_len] = '\0';

            if (strcasecmp(line, "Content-Length") == 0) {
                uint64_t v;
                if (!parse_number(value, value_len, 10, &v) || (h->has_length && v != h->length))
                    return "The server sent an invalid file size";
                h->has_length = 1;
                h->length = v;
            } else if (strcasecmp(line, "Transfer-Encoding") == 0) {
                if (h->chunked || strcasecmp(value, "chunked") != 0)
                    return "The server used a transfer encoding this download does not support";
                h->chunked = 1;
            } else if (strcasecmp(line, "Content-Encoding") == 0) {
                if (strcasecmp(value, "identity") != 0)
                    return "The server sent the file compressed; it was asked for the original file";
            } else if (strcasecmp(line, "Content-Type") == 0) {
                size_t media = strcspn(value, "; \t");
                h->web_page = (media == 9 && strncasecmp(value, "text/html", 9) == 0) ||
                              (media == 21 && strncasecmp(value, "application/xhtml+xml", 21) == 0);
            } else if (strcasecmp(line, "Location") == 0) {
                if (h->has_location || value_len >= sizeof s->location) return "The server sent an invalid redirect";
                memcpy(s->location, value, value_len + 1);
                h->has_location = 1;
            }
        }
        /* 100 Continue, 102, 103 Early Hints: the real answer follows. 101 is never asked for. */
        if (h->code >= 200 || h->code == 101) return NULL;
        if (interim + 1 >= INTERIM_CAP) return E_BAD_HTTP;
    }
}

static const char *body_bytes(dl_state *s, uint64_t size) {
    while (size) {
        const char *err = fill(s);
        if (err) return err;
        size_t n = s->end - s->pos;
        if ((uint64_t)n > size) n = (size_t)size;
        err = s->sink->write(s->sink->arg, s->buf + s->pos, n);
        if (err) return err;
        s->pos += n;
        size -= n;
    }
    return NULL;
}

static const char *chunked_body(dl_state *s) {
    size_t len;
    for (;;) {
        const char *err = read_line(s, &len);
        if (err) return err;
        /* "SIZE[;extensions]", hex, optionally followed by spaces. */
        size_t digits = strcspn(s->line, "; \t");
        uint64_t size;
        if (!parse_number(s->line, digits, 16, &size)) return "The server sent an invalid chunk size";
        if (size == 0) break;
        err = body_bytes(s, size);
        if (err) return err;
        err = read_line(s, &len);
        if (err) return err;
        if (len != 0) return "The server sent an invalid chunk ending";
    }
    /* The trailer section, up to its blank line. Its fields are read and ignored. */
    size_t total = 0;
    for (;;) {
        const char *err = read_line(s, &len);
        if (err) return err;
        if (len == 0) return NULL;
        total += len + 2;
        if (total > TRAILER_BYTES_CAP) return E_HEADERS_BIG;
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
    s->pos = s->end = 0;
    const char *err = NULL;
    rc = dl_net_write(s->conn, s->request, (size_t)n);
    if (rc != 0) err = net_error(s, rc);
    head_info h;
    if (!err) err = read_head(s, &h);
    if (!err) {
        int redirect = h.code == 301 || h.code == 302 || h.code == 303 || h.code == 307 || h.code == 308;
        if (redirect) {
            if (!h.has_location || !http_dl_resolve(url, s->location, next))
                err = "The server sent an invalid redirect";
        } else if (h.code != 200) {
            err = status_message(s, h.code, u->host);
        } else if (h.web_page) {
            err = E_WEB_PAGE;
        } else if (h.has_length && h.chunked) {
            err = E_BAD_HTTP; /* both: a sign of a broken or hostile server */
        } else if (!h.has_length && !h.chunked) {
            err = "The server did not say how big the file is";
        } else {
            err = s->sink->start(s->sink->arg, h.has_length ? h.length : 0);
            if (!err) err = h.chunked ? chunked_body(s) : body_bytes(s, h.length);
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
