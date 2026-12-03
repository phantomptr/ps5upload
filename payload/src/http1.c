/* See include/http1.h. The rules are the ones "Download to PS5" grew (http_download.c), moved here
 * unchanged so the WebDAV client reads responses the same way. */
#include "http1.h"

#include <string.h>
#include <strings.h>

static int lower(int c) { return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c; }

void http1_init(http1_rd *rd, http1_read_fn read, void *arg, int (*cancelled)(void *)) {
    rd->read = read;
    rd->arg = arg;
    rd->cancelled = cancelled;
    rd->net = 0;
    rd->status_line = 0;
    rd->stop_at_100 = 0;
    rd->pos = rd->end = 0;
}

static int fill(http1_rd *rd) {
    long n;
    if (rd->cancelled && rd->cancelled(rd->arg)) return HTTP1_E_CANCELLED;
    if (rd->pos < rd->end) return 0;
    n = rd->read(rd->arg, rd->buf, sizeof rd->buf);
    if (n <= 0) {
        rd->net = n;
        return HTTP1_E_NET;
    }
    if ((size_t)n > sizeof rd->buf) { /* never: the transport broke its contract */
        rd->net = -1;
        return HTTP1_E_NET;
    }
    rd->pos = 0;
    rd->end = (size_t)n;
    return 0;
}

/* One line ending in CRLF (or a bare LF) into rd->line, NUL-terminated and without the ending.
 * Control characters other than TAB are refused; so is a line of HTTP1_LINE_CAP bytes or more. */
static int read_line(http1_rd *rd, size_t *out_len) {
    size_t n = 0;
    for (;;) {
        unsigned char c;
        int err = fill(rd);
        if (err) return err;
        c = rd->buf[rd->pos++];
        if (c == '\n') {
            if (n && rd->line[n - 1] == '\r') n--;
            rd->line[n] = '\0';
            *out_len = n;
            return 0;
        }
        if (n && rd->line[n - 1] == '\r') return HTTP1_E_BAD; /* a CR inside a line */
        if ((c < 0x20 && c != '\t' && c != '\r') || c == 0x7f) return HTTP1_E_BAD;
        if (n + 1 >= sizeof rd->line) return HTTP1_E_BIG;
        rd->line[n++] = (char)c;
    }
}

int http1_number(const char *s, size_t n, unsigned base, uint64_t *out) {
    uint64_t v = 0;
    size_t i;
    if (n == 0 || n > 20) return 0;
    for (i = 0; i < n; i++) {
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

int http1_read_head(http1_rd *rd, http1_head *h, http1_header_fn on_header, void *arg) {
    size_t len;
    int interim;
    for (interim = 0;; interim++) {
        const char *l;
        size_t total = 0;
        int count, err;
        memset(h, 0, sizeof *h);
        if (on_header && on_header(arg, NULL, NULL, 0) != 0) return HTTP1_E_HEADER;
        rd->status_line = 1;
        err = read_line(rd, &len);
        if (err) return err;
        rd->status_line = 0;
        /* "HTTP/1.x NNN[ reason]" */
        l = rd->line;
        if (len < 12 || strncmp(l, "HTTP/1.", 7) != 0 || (l[7] != '0' && l[7] != '1') || l[8] != ' ' || l[9] < '1' ||
            l[9] > '5' || l[10] < '0' || l[10] > '9' || l[11] < '0' || l[11] > '9' || (len > 12 && l[12] != ' '))
            return HTTP1_E_BAD;
        h->code = (l[9] - '0') * 100 + (l[10] - '0') * 10 + (l[11] - '0');

        for (count = 0;; count++) {
            char *line, *value;
            size_t name_len = 0, value_len;
            err = read_line(rd, &len);
            if (err) return err;
            if (len == 0) break;
            total += len + 2;
            if (count >= HTTP1_HEADER_COUNT_CAP || total > HTTP1_HEADER_BYTES_CAP) return HTTP1_E_BIG;
            line = rd->line;
            /* A folded line (leading space) and space before the colon are refused. */
            while (name_len < len && is_tchar((unsigned char)line[name_len])) name_len++;
            if (name_len == 0 || name_len >= len || line[name_len] != ':') return HTTP1_E_BAD;
            line[name_len] = '\0';
            value = line + name_len + 1;
            value_len = len - name_len - 1;
            while (value_len && (*value == ' ' || *value == '\t')) {
                value++;
                value_len--;
            }
            while (value_len && (value[value_len - 1] == ' ' || value[value_len - 1] == '\t')) value_len--;
            value[value_len] = '\0';

            if (strcasecmp(line, "Content-Length") == 0) {
                uint64_t v;
                if (!http1_number(value, value_len, 10, &v) || (h->has_length && v != h->length)) return HTTP1_E_LENGTH;
                h->has_length = 1;
                h->length = v;
            } else if (strcasecmp(line, "Transfer-Encoding") == 0) {
                if (h->chunked || strcasecmp(value, "chunked") != 0) return HTTP1_E_TE;
                h->chunked = 1;
            } else if (on_header && on_header(arg, line, value, value_len) != 0) {
                return HTTP1_E_HEADER;
            }
        }
        /* 100 Continue, 102, 103 Early Hints: the real answer follows. 101 is never asked for. */
        if (h->code >= 200 || h->code == 101) return 0;
        if (h->code == 100 && rd->stop_at_100) return 0;
        if (interim + 1 >= HTTP1_INTERIM_CAP) return HTTP1_E_BAD;
    }
}

int http1_body_init(http1_body *b, const http1_head *h, int no_body, int until_close) {
    memset(b, 0, sizeof *b);
    if (no_body) {
        b->mode = 3;
        return 0;
    }
    if (h->has_length && h->chunked) return HTTP1_E_BAD; /* both: a sign of a broken or hostile server */
    if (h->chunked) {
        b->mode = 1;
    } else if (h->has_length) {
        b->mode = h->length ? 0 : 3;
        b->left = h->length;
    } else {
        b->mode = until_close ? 2 : 3;
    }
    return 0;
}

int http1_body_peek(http1_rd *rd, http1_body *b, const unsigned char **p, size_t *n) {
    int err;
    size_t avail;
    if (b->mode == 3) return 1;
    if (b->mode == 1 && b->left == 0) {
        size_t len, digits;
        uint64_t size;
        if (b->in_chunk) {
            err = read_line(rd, &len);
            if (err) return err;
            if (len != 0) return HTTP1_E_CHUNK_END;
            b->in_chunk = 0;
        }
        /* "SIZE[;extensions]", hex, optionally followed by spaces. */
        err = read_line(rd, &len);
        if (err) return err;
        digits = strcspn(rd->line, "; \t");
        if (!http1_number(rd->line, digits, 16, &size)) return HTTP1_E_CHUNK;
        if (size == 0) {
            /* The trailer section, up to its blank line. Its fields are read and ignored. */
            size_t total = 0;
            for (;;) {
                err = read_line(rd, &len);
                if (err) return err;
                if (len == 0) break;
                total += len + 2;
                if (total > HTTP1_TRAILER_BYTES_CAP) return HTTP1_E_BIG;
            }
            b->mode = 3;
            return 1;
        }
        b->left = size;
        b->in_chunk = 1;
    }
    err = fill(rd);
    if (err) {
        if (b->mode == 2 && err == HTTP1_E_NET && rd->net == 0) {
            b->mode = 3;
            return 1;
        }
        return err;
    }
    avail = rd->end - rd->pos;
    if (b->mode != 2 && (uint64_t)avail > b->left) avail = (size_t)b->left;
    *p = rd->buf + rd->pos;
    *n = avail;
    return 0;
}

void http1_body_consume(http1_rd *rd, http1_body *b, size_t n) {
    rd->pos += n;
    if (b->mode == 0) {
        b->left -= n;
        if (b->left == 0) b->mode = 3;
    } else if (b->mode == 1) {
        b->left -= n;
    }
}

long http1_body_read(http1_rd *rd, http1_body *b, void *out, size_t cap) {
    const unsigned char *p;
    size_t n;
    int rc;
    if (cap == 0) return 0;
    rc = http1_body_peek(rd, b, &p, &n);
    if (rc == 1) return 0;
    if (rc < 0) return rc;
    if (n > cap) n = cap;
    memcpy(out, p, n);
    http1_body_consume(rd, b, n);
    return (long)n;
}

int http1_body_drain(http1_rd *rd, http1_body *b, uint64_t max) {
    uint64_t seen = 0;
    for (;;) {
        const unsigned char *p;
        size_t n;
        int rc = http1_body_peek(rd, b, &p, &n);
        if (rc == 1) return 0;
        if (rc < 0) return rc;
        seen += n;
        if (seen > max) return HTTP1_E_BIG;
        http1_body_consume(rd, b, n);
    }
}
