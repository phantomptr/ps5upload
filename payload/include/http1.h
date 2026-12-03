/* A pure HTTP/1.1 response reader, transport-agnostic (a read callback), shared by the helper's
 * "Download to PS5" (http_download.c) and the network-shares daemon's WebDAV client (smb/davfs.c).
 * Host-tested and fuzzed in payload/tests/http1_selftest.c.
 *
 * The response comes from an untrusted server, so everything is bounded: one fixed reader block
 * (no allocation), every header line (HTTP1_LINE_CAP) and the header block as a whole
 * (HTTP1_HEADER_BYTES_CAP, HTTP1_HEADER_COUNT_CAP) have a limit, numbers are checked for overflow,
 * a chunked body's trailer has a limit, and anything outside the small subset of HTTP this needs
 * (folded header lines, a space before a colon, a transfer encoding other than chunked, control
 * characters in a line) is refused rather than guessed at. */
#ifndef PS5UPLOAD_HTTP1_H
#define PS5UPLOAD_HTTP1_H

#include <stddef.h>
#include <stdint.h>

enum {
    HTTP1_LINE_CAP = 8192,           /* one status or header line */
    HTTP1_HEADER_BYTES_CAP = 65536,  /* all header lines of one response together */
    HTTP1_HEADER_COUNT_CAP = 128,    /* header lines in one response */
    HTTP1_TRAILER_BYTES_CAP = 16384, /* a chunked body's trailer section */
    HTTP1_BUF_CAP = 32768,           /* bytes read from the network at once */
    HTTP1_INTERIM_CAP = 8,           /* 1xx answers skipped before the real one */
};

/* What a reader call ended with. */
enum {
    HTTP1_OK = 0,
    HTTP1_E_NET = -1,       /* the read callback returned <= 0: its value is in rd->net */
    HTTP1_E_CANCELLED = -2, /* rd->cancelled said so */
    HTTP1_E_BAD = -3,       /* not HTTP (a bad status line, header line, control character) */
    HTTP1_E_BIG = -4,       /* a line, the header block or the trailer is too long, or too many headers */
    HTTP1_E_LENGTH = -5,    /* an invalid or contradicting Content-Length */
    HTTP1_E_TE = -6,        /* a transfer encoding other than chunked (or chunked twice) */
    HTTP1_E_HEADER = -7,    /* the header callback refused a header (its reason is the caller's) */
    HTTP1_E_CHUNK = -8,     /* an invalid chunk size */
    HTTP1_E_CHUNK_END = -9, /* a chunk not followed by its CRLF */
};

/* > 0: bytes read into buf (at most len); <= 0: closed (0) or a transport error (the caller's code). */
typedef long (*http1_read_fn)(void *arg, void *buf, size_t len);

typedef struct {
    http1_read_fn read;
    void *arg;
    /* Optional: checked before every use of the buffer, buffered bytes or not. */
    int (*cancelled)(void *arg);
    long net;          /* the read callback's last <= 0 answer (after HTTP1_E_NET) */
    int status_line;   /* 1 when the last error came while reading a status line */
    int stop_at_100;   /* set by the caller: a 100 Continue is returned, not skipped (a request sent
                        * with Expect: 100-continue waits for it before its body) */
    size_t pos, end;
    unsigned char buf[HTTP1_BUF_CAP];
    char line[HTTP1_LINE_CAP];
} http1_rd;

/* A reader over `read` (pos/end reset: a new connection, or keep-alive between responses). */
void http1_init(http1_rd *rd, http1_read_fn read, void *arg, int (*cancelled)(void *));

typedef struct {
    int code;
    int has_length;
    uint64_t length;
    int chunked;
} http1_head;

/* Called once with name == NULL at the start of every response read (1xx included: reset any
 * state), then for each header other than Content-Length and Transfer-Encoding with its name and
 * trimmed value (both NUL-terminated; value_len excludes the NUL). Return 0 to go on, else the read
 * ends HTTP1_E_HEADER. */
typedef int (*http1_header_fn)(void *arg, const char *name, char *value, size_t value_len);

/* Reads a status line and its headers, skipping 1xx answers (101 is returned). 0 or HTTP1_E_*. */
int http1_read_head(http1_rd *rd, http1_head *h, http1_header_fn on_header, void *arg);

/* A body as the head framed it. */
typedef struct {
    int mode;       /* 0 = length, 1 = chunked, 2 = until the connection closes, 3 = done */
    uint64_t left;  /* bytes left in the body (length) or in this chunk (chunked) */
    int in_chunk;   /* chunked: a chunk's CRLF is due before the next size line */
} http1_body;

/* The body framing of `h`: Content-Length, chunked, or (neither, `until_close` set) the rest of the
 * connection; neither and not until_close = an empty body. A response that has both a length and
 * chunked is refused (HTTP1_E_BAD). `no_body` (a HEAD answer, 204, 304) = empty. 0 or HTTP1_E_BAD. */
int http1_body_init(http1_body *b, const http1_head *h, int no_body, int until_close);

/* The next body bytes as they sit in the reader's buffer: 0 with *p / *n set (n > 0), 1 at the end
 * of the body (a chunked body's trailer has been read), or HTTP1_E_*. Consume what was used with
 * http1_body_consume (at most n). A connection that closes before a framed body ended is
 * HTTP1_E_NET with rd->net 0; for an until-close body that close is the end (1). */
int http1_body_peek(http1_rd *rd, http1_body *b, const unsigned char **p, size_t *n);
void http1_body_consume(http1_rd *rd, http1_body *b, size_t n);
/* Copies at most `cap` body bytes: > 0, 0 at the end, or HTTP1_E_*. */
long http1_body_read(http1_rd *rd, http1_body *b, void *out, size_t cap);
/* Reads and drops the rest of the body (at most `max` bytes, else HTTP1_E_BIG): so the connection
 * can carry the next request. 0 or HTTP1_E_*. */
int http1_body_drain(http1_rd *rd, http1_body *b, uint64_t max);

/* A decimal (base 10) or hex (base 16) number filling all of s[0..n): 1 with *out, 0 on any other
 * character, an empty string or overflow. */
int http1_number(const char *s, size_t n, unsigned base, uint64_t *out);

#endif
