#include "http_download.h"
#include "tailnet.h"
#include "tailnet_stream.h"

#include <stdio.h>
#include <string.h>
#include <strings.h>

enum { URL_CAP = 4096, HEADER_CAP = 16384, REDIRECT_LIMIT = 5, IO_TIMEOUT_MS = 10000 };

typedef struct {
    char host[254];
    int port;
    int secure;
    const char *authority;
    size_t authority_len;
    const char *target;
} url_parts;

typedef struct {
    tn_stream *stream;
    const http_download_sink *sink;
    unsigned char buffer[32 * 1024];
    size_t pos, end;
    /* The first body bytes are held back until they show the body is not a web page. */
    int sniff;
    unsigned char head[64];
    size_t head_len;
} response;

static const char *const WEB_PAGE = "The link opened a web page, not a file. Use a direct download link.";

static int space(unsigned char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\f'; }

/* 1 when the body starts like an HTML document, 0 when it does not, -1 when more bytes are
 * needed to tell. `final` means no more bytes will come. Other markup (an XML declaration,
 * an SVG) is not a web page. */
static int web_page(const unsigned char *b, size_t len, int final) {
    static const unsigned char bom[] = { 0xef, 0xbb, 0xbf };
    static const char *const tags[] = { "<!doctype html", "<html" };
    size_t i = 0;
    if (len >= 3 && memcmp(b, bom, 3) == 0) i = 3;
    else if (!final && len < 3 && memcmp(b, bom, len) == 0) return -1;
    while (i < len && space(b[i])) i++;
    if (i == len) return final ? 0 : -1;
    if (b[i] != '<') return 0;
    int pending = 0;
    for (size_t t = 0; t < sizeof tags / sizeof tags[0]; t++) {
        size_t tag = strlen(tags[t]), have = len - i < tag ? len - i : tag;
        if (strncasecmp((const char *)b + i, tags[t], have) != 0) continue;
        if (have < tag || i + tag == len) {
            pending = 1;
            continue;
        }
        unsigned char next = b[i + tag];
        if (space(next) || next == '>') return 1;
    }
    return pending && !final ? -1 : 0;
}

/* Passes body bytes to the sink, after the check above while it is still undecided. */
static const char *emit(response *r, const unsigned char *bytes, size_t n) {
    if (r->sniff) {
        size_t take = sizeof r->head - r->head_len;
        if (take > n) take = n;
        memcpy(r->head + r->head_len, bytes, take);
        r->head_len += take;
        bytes += take;
        n -= take;
        int page = web_page(r->head, r->head_len, r->head_len == sizeof r->head);
        if (page < 0) return NULL;
        if (page > 0) return WEB_PAGE;
        r->sniff = 0;
        const char *err = r->sink->write(r->sink->arg, r->head, r->head_len);
        if (err) return err;
    }
    return n ? r->sink->write(r->sink->arg, bytes, n) : NULL;
}

/* The body ended while its first bytes were still held back. */
static const char *finish(response *r) {
    if (!r->sniff) return NULL;
    r->sniff = 0;
    if (web_page(r->head, r->head_len, 1) > 0) return WEB_PAGE;
    return r->head_len ? r->sink->write(r->sink->arg, r->head, r->head_len) : NULL;
}

/* A type that says nothing about the body, so its first bytes are checked. */
static int generic_type(const char *type) {
    static const char *const generic[] = {
        "", "application/octet-stream", "binary/octet-stream", "application/force-download",
        "application/x-download", "application/download", "text/plain",
    };
    for (size_t i = 0; i < sizeof generic / sizeof generic[0]; i++)
        if (strcasecmp(type, generic[i]) == 0) return 1;
    return 0;
}

static int parse_url(const char *url, url_parts *u) {
    if (strlen(url) >= URL_CAP || strchr(url, '#')) return 0;
    for (const unsigned char *p = (const unsigned char *)url; *p; p++)
        if (*p <= 0x20 || *p >= 0x7f || *p == '\\') return 0;

    u->secure = strncmp(url, "https://", 8) == 0;
    if (!u->secure && strncmp(url, "http://", 7) != 0) return 0;
    u->authority = url + (u->secure ? 8 : 7);
    u->authority_len = strcspn(u->authority, "/?");
    u->target = u->authority + u->authority_len;
    const char *colon = memchr(u->authority, ':', u->authority_len);
    size_t len = colon ? (size_t)(colon - u->authority) : u->authority_len;
    if (len == 0 || len >= sizeof u->host) return 0;
    for (size_t i = 0; i < len; i++) {
        char c = u->authority[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '.' || c == '-')) return 0;
    }
    memcpy(u->host, u->authority, len);
    u->host[len] = '\0';
    u->port = u->secure ? 443 : 80;
    if (colon) {
        if (u->target == colon + 1) return 0;
        u->port = 0;
        for (const char *p = colon + 1; p < u->target; p++) {
            if (*p < '0' || *p > '9') return 0;
            u->port = u->port * 10 + *p - '0';
            if (u->port > 65535) return 0;
        }
        if (u->port == 0) return 0;
    }
    return 1;
}

static const char *fill(response *r) {
    if (r->sink->cancelled(r->sink->arg)) return "cancelled";
    if (r->pos < r->end) return NULL;
    int n = tn_stream_read(r->stream, r->buffer, sizeof r->buffer);
    if (n == TN_E_TIMEOUT) return "The download server stopped responding";
    if (n <= 0) return "The server closed the connection before the download finished";
    r->pos = 0;
    r->end = (size_t)n;
    return NULL;
}

static const char *line(response *r, char *out, size_t cap) {
    size_t n = 0;
    for (;;) {
        const char *err = fill(r);
        if (err) return err;
        unsigned char c = r->buffer[r->pos++];
        if (c == '\n' && n && out[n - 1] == '\r') {
            out[n - 1] = '\0';
            return NULL;
        }
        if (n + 1 >= cap || (n && out[n - 1] == '\r') ||
            (c < 0x20 && c != '\r' && c != '\t') || c == 0x7f)
            return "The server sent invalid HTTP headers or chunk framing";
        out[n++] = (char)c;
    }
}

static int number(const char *s, unsigned base, uint64_t *out) {
    uint64_t n = 0;
    if (!*s) return 0;
    for (; *s; s++) {
        unsigned v;
        if (*s >= '0' && *s <= '9') v = (unsigned)(*s - '0');
        else if (*s >= 'a' && *s <= 'f') v = (unsigned)(*s - 'a' + 10);
        else if (*s >= 'A' && *s <= 'F') v = (unsigned)(*s - 'A' + 10);
        else return 0;
        if (v >= base || n > (UINT64_MAX - v) / base) return 0;
        n = n * base + v;
    }
    *out = n;
    return 1;
}

static const char *body_bytes(response *r, uint64_t size) {
    while (size) {
        const char *err = fill(r);
        if (err) return err;
        size_t n = r->end - r->pos;
        if (size < n) n = (size_t)size;
        err = emit(r, r->buffer + r->pos, n);
        if (err) return err;
        r->pos += n;
        size -= n;
    }
    return NULL;
}

static const char *chunks(response *r) {
    char header[1024];
    for (;;) {
        uint64_t size;
        const char *err = line(r, header, sizeof header);
        if (err) return err;
        char *extension = strchr(header, ';');
        if (extension) *extension = '\0';
        size_t len = strlen(header);
        while (len && (header[len - 1] == ' ' || header[len - 1] == '\t')) header[--len] = '\0';
        if (!number(header, 16, &size)) return "The server sent an invalid HTTP chunk size";
        if (!size) break;
        err = body_bytes(r, size);
        if (err) return err;
        err = line(r, header, 3);
        if (err) return err;
        if (header[0]) return "The server sent an invalid HTTP chunk terminator";
    }

    /* Consume the trailer section, including its terminating blank line. */
    for (size_t remaining = HEADER_CAP; remaining > 0;) {
        const char *err = line(r, header, sizeof header);
        if (err || !header[0]) return err;
        size_t used = strlen(header) + 2;
        if (used > remaining) break;
        remaining -= used;
    }
    return "The server sent too many HTTP trailers";
}

/* The current URL is absolute. A redirect may replace its origin, path or query. */
static int redirect_url(const char *url, const url_parts *u, char *location, char *out) {
    char *fragment = strchr(location, '#');
    if (fragment) *fragment = '\0';
    if (!location[0]) return 0;
    int n;
    size_t origin = (size_t)(u->target - url);
    if (strncmp(location, "//", 2) == 0) {
        n = snprintf(out, URL_CAP, "%s:%s", u->secure ? "https" : "http", location);
    } else if (location[0] == '/') {
        n = snprintf(out, URL_CAP, "%.*s%s", (int)origin, url, location);
    } else if (strchr(location, ':') && strcspn(location, ":/?") == (size_t)(strchr(location, ':') - location)) {
        n = snprintf(out, URL_CAP, "%s", location);
    } else {
        size_t path_len = strcspn(u->target, "?");
        size_t prefix = origin + path_len;
        if (location[0] != '?')
            while (prefix > origin && url[prefix - 1] != '/') prefix--;
        n = snprintf(out, URL_CAP, "%.*s%s%s", (int)prefix, url,
                     prefix == origin && location[0] != '?' ? "/" : "", location);
    }
    url_parts next;
    return n > 0 && n < URL_CAP && parse_url(out, &next) && (!u->secure || next.secure);
}

static const char *receive(response *r, const char *url, const url_parts *u, char *next,
                           char message[HTTP_DOWNLOAD_MESSAGE_CAP]) {
    char header[HEADER_CAP], location[URL_CAP] = "", type[128] = "";
    const char *err = line(r, header, sizeof header);
    if (err) return err;
    if (strlen(header) < 12 || strncmp(header, "HTTP/1.", 7) != 0 ||
        (header[7] != '0' && header[7] != '1') || header[8] != ' ' ||
        strspn(header + 9, "0123456789") != 3 || (header[12] && header[12] != ' '))
        return "The server sent an invalid HTTP response";
    int code = 100 * (header[9] - '0') + 10 * (header[10] - '0') + (header[11] - '0');
    int moving = code == 301 || code == 302 || code == 303 || code == 307 || code == 308;
    if (!moving && code != 200) {
        /* Fits the helper's 128-byte job message with any hostname. */
        snprintf(message, HTTP_DOWNLOAD_MESSAGE_CAP,
                 "The download server refused the request (HTTP %d from %.60s)", code, u->host);
        return message;
    }

    int length_seen = 0, chunked = 0;
    uint64_t length = 0;
    for (size_t remaining = HEADER_CAP;;) {
        err = line(r, header, sizeof header);
        if (err) return err;
        if (!header[0]) break;
        size_t n = strlen(header), used = n + 2;
        if (used > remaining) return "The server sent too many HTTP headers";
        remaining -= used;
        char *value = strchr(header, ':');
        if (!value || value == header || header[0] == ' ' || header[0] == '\t')
            return "The server sent an invalid HTTP header";
        *value++ = '\0';
        value += strspn(value, " \t");
        while (header + n > value && (header[n - 1] == ' ' || header[n - 1] == '\t')) header[--n] = '\0';
        if (moving) {
            if (strcasecmp(header, "Location") == 0) {
                if (location[0] || strlen(value) >= sizeof location) return "The server sent an invalid redirect";
                strcpy(location, value);
            }
        } else if (strcasecmp(header, "Content-Type") == 0) {
            size_t media = strcspn(value, "; \t");
            if (media >= sizeof type) media = sizeof type - 1;
            memcpy(type, value, media);
            type[media] = '\0';
        } else if (strcasecmp(header, "Content-Length") == 0) {
            if (length_seen || !number(value, 10, &length)) return "The server sent an invalid file size";
            length_seen = 1;
        } else if (strcasecmp(header, "Transfer-Encoding") == 0) {
            if (chunked || strcasecmp(value, "chunked") != 0) return "The server used an unsupported transfer encoding";
            chunked = 1;
        } else if (strcasecmp(header, "Content-Encoding") == 0 && strcasecmp(value, "identity") != 0) {
            return "The server compressed the response despite being asked for the original file";
        }
    }

    if (moving) return redirect_url(url, u, location, next) ? NULL : "The server sent an invalid or insecure redirect";
    if (length_seen == chunked) return "The server must supply a file size or chunked data";
    if (strcasecmp(type, "text/html") == 0 || strcasecmp(type, "application/xhtml+xml") == 0) return WEB_PAGE;
    r->sniff = generic_type(type);
    r->head_len = 0;
    err = r->sink->start(r->sink->arg, length);
    if (err) return err;
    err = chunked ? chunks(r) : body_bytes(r, length);
    return err ? err : finish(r);
}

const char *http_download(const char *url, const http_download_sink *sink,
                          char message[HTTP_DOWNLOAD_MESSAGE_CAP]) {
    char urls[2][URL_CAP], request[URL_CAP + 256];
    response r = { .sink = sink };
    if (strlen(url) >= URL_CAP) return "The download URL is too long";
    strcpy(urls[0], url);
    for (unsigned i = 0; i <= REDIRECT_LIMIT; i++) {
        url_parts u;
        char *current = urls[i % 2], *next = urls[(i + 1) % 2];
        next[0] = '\0';
        if (sink->cancelled(sink->arg)) return "cancelled";
        if (!parse_url(current, &u)) return "Use an HTTP or HTTPS link with a DNS name or IPv4 address";
        int n = snprintf(request, sizeof request,
                         "GET %s%s HTTP/1.1\r\nHost: %.*s\r\nUser-Agent: ps5upload\r\n"
                         "Accept-Encoding: identity\r\nConnection: close\r\n\r\n",
                         u.target[0] == '/' ? "" : "/", u.target, (int)u.authority_len, u.authority);
        if (n < 0 || (size_t)n >= sizeof request) return "The download URL is too long";
        int rc = tn_stream_open(&r.stream, u.host, u.port, u.secure, IO_TIMEOUT_MS);
        if (rc == TN_E_TLS) return "The PS5 could not verify the server's HTTPS certificate or establish TLS";
        if (rc == TN_E_DNS) {
            snprintf(message, HTTP_DOWNLOAD_MESSAGE_CAP, "The PS5 could not resolve %.60s", u.host);
            return message;
        }
        if (rc == TN_E_ARG) {
            /* A DNS block answers 0.0.0.0 or a local address, which the downloader refuses. */
            snprintf(message, HTTP_DOWNLOAD_MESSAGE_CAP,
                     "The PS5's DNS gave no usable address for %.60s (it may be blocked)", u.host);
            return message;
        }
        if (rc < 0) return "The PS5 could not connect to the download server";
        r.pos = r.end = 0;
        r.sniff = 0;
        const char *err = tn_stream_write(r.stream, request, (size_t)n) < 0
                          ? "The PS5 could not send the download request" : receive(&r, current, &u, next, message);
        tn_stream_close(r.stream);
        if (err || !next[0]) return err;
    }
    return "The download link redirected too many times";
}
