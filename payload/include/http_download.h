#ifndef PS5UPLOAD_HTTP_DOWNLOAD_H
#define PS5UPLOAD_HTTP_DOWNLOAD_H

/* "Download to PS5": HTTP/1.1 GETs made by the helper itself, the body written to a sink.
 *
 * The response comes from an untrusted server, so everything is bounded: one fixed state block
 * per connection (no allocation that grows with the input), every header line and the header
 * block as a whole have a size limit, numbers are checked for overflow, and anything outside
 * the small subset of HTTP this needs is refused rather than guessed at.
 *
 * Pieces, retry and parallel connections. The first request asks for the first piece as a byte
 * range. A server that answers with that range (206) sends the file in pieces (HTTP_DL_CHUNK_MIN
 * or more each): up to `connections` at once, each piece re-asked from where it stopped when a
 * connection breaks, with a growing pause between tries. Every range answer must name the same
 * size and the same ETag / Last-Modified as the first, so a file that changes on the server is
 * never stitched from two versions: the download starts again from the beginning instead. A
 * server that answers with the whole file (200) is read in one go, and started again from the
 * beginning (a few times) when the connection breaks. An earlier attempt's pieces (`resume`) are
 * reused only when the server's answer names the same size and the same ETag or Last-Modified.
 *
 * HTTPS is checked against Mozilla's root certificates (dl_net.h). `allow_unverified` turns the
 * check off for a server the user trusts, and also allows a redirect from HTTPS to plain HTTP.
 *
 * The network side is dl_net.h; the host self-test (payload/tests/http_download_selftest.c)
 * swaps it for scripted and simulated servers. */

#include <stddef.h>
#include <stdint.h>

enum {
    HTTP_DL_URL_CAP = 4096,   /* a URL, NUL included */
    HTTP_DL_MSG_CAP = 128,    /* an error message: the AVA1 job message is 128 bytes */
    HTTP_DL_REDIRECTS = 5,    /* redirects followed; the 6th is refused */
    HTTP_DL_TAG_CAP = 128,    /* an ETag or Last-Modified value kept; longer ones are not used */
    HTTP_DL_MAX_CONNS = 8,
    HTTP_DL_DEFAULT_CONNS = 4,
    HTTP_DL_CHUNKS_MAX = 32768, /* pieces per file: the piece size grows for bigger files */
    HTTP_DL_TRIES = 8,          /* tries of one piece in a row that bring no new byte */
    HTTP_DL_RESTARTS = 3,       /* starts from the beginning (a changed file, a server without ranges) */
};

#define HTTP_DL_CHUNK_MIN (64ull << 20)

/* What an earlier attempt kept: the file's size, its ETag / Last-Modified, the piece size and
 * which pieces are in the file. */
typedef struct {
    uint64_t total;
    uint64_t chunk;
    uint32_t n_chunks;
    char etag[HTTP_DL_TAG_CAP];          /* a strong ETag, or "" */
    char last_modified[HTTP_DL_TAG_CAP]; /* or "" */
    const unsigned char *done;           /* n_chunks bits, bit i = byte i/8, 1 << (i%8) */
} http_dl_resume;

/* How the file arrives: given to the sink's start(). */
typedef struct {
    int ranged;      /* 1: in pieces, in any order, possibly several at once */
    int resumed;     /* 1: pieces in `done` are already in the file and are not sent again */
    uint64_t total;  /* the size; 0 = not known (a chunked answer that is not ranged) */
    uint64_t chunk;  /* ranged: bytes per piece (the last may be shorter) */
    uint32_t n_chunks;
    const unsigned char *done;
    const char *etag;          /* "" when none */
    const char *last_modified; /* "" when none */
} http_dl_info;

typedef struct {
    void *arg;
    /* 1 when the user cancelled. Polled from every connection's thread. */
    int (*cancelled)(void *arg);
    /* The body is about to start, or to start AGAIN from the beginning (resumed = 0 and nothing
     * done: empty the file). Return NULL to go on, or an error message to stop. */
    const char *(*start)(void *arg, const http_dl_info *info);
    /* Body bytes at `off`. With ranges, several threads call it at once. NULL or an error. */
    const char *(*write_at)(void *arg, uint64_t off, const void *bytes, size_t len);
    /* Ranged: piece `idx` is completely written (all its write_at calls returned). May be NULL. */
    void (*piece_done)(void *arg, uint32_t idx);
} http_dl_sink;

typedef struct {
    int allow_unverified;           /* no certificate check; a redirect to plain HTTP is fine */
    int connections;                /* 1..HTTP_DL_MAX_CONNS; 0 = HTTP_DL_DEFAULT_CONNS */
    int dns_fallback;               /* ask a public DNS when the PS5's finds nothing (dl_dns.h) */
    uint64_t chunk_min;             /* 0 = HTTP_DL_CHUNK_MIN (the self-test uses small pieces) */
    unsigned backoff_ms;            /* first pause between tries; 0 = 1000 (doubles, up to 30 s) */
    int tries;                      /* tries of one piece in a row with no new byte; 0 = HTTP_DL_TRIES */
    const http_dl_resume *resume;   /* NULL: none */
    /* Out: 1 when the download stopped on a network problem after its tries, with the pieces
     * that arrived still good: starting it again with them as `resume` continues it. */
    int gave_up;
} http_dl_opts;

/* The message returned when the sink's `cancelled` said so. */
extern const char HTTP_DL_CANCELLED[];

/* Download `url`. NULL on success (the whole body went to the sink), otherwise a message for the
 * user: a constant, or text written into `msg`. */
const char *http_download(const char *url, http_dl_opts *opts, const http_dl_sink *sink,
                          char msg[HTTP_DL_MSG_CAP]);

/* ---- exposed for the self-test ---- */

typedef struct {
    int tls;             /* 1 = https */
    int port;            /* 1..65535, the scheme's default when the URL has none */
    int explicit_port;   /* the URL named the port */
    char host[254];      /* lower case: a DNS name or an IPv4 literal */
    size_t origin_len;   /* bytes of "scheme://authority" at the start of the URL */
    size_t target_off;   /* where the path (or query) starts; == strlen(url) when there is none */
} http_dl_url;

/* 1 when `url` is an http:// or https:// URL this downloader accepts: printable ASCII only, no
 * fragment, no user name or password, no IPv6 literal, a host of letters, digits, '.', '-' and
 * '_', and a port in range. */
int http_dl_parse_url(const char *url, http_dl_url *u);

/* Resolves a redirect's Location value against the URL it answered. Bytes a URL may not hold
 * (spaces, non-ASCII) are percent-encoded; a fragment is dropped. 1 with the absolute URL in
 * `out`, 0 when it is not an http(s) target this downloader accepts or does not fit. */
int http_dl_resolve(const char *base, const char *location, char out[HTTP_DL_URL_CAP]);

/* Reads a Content-Range value "bytes A-B/T". 1 with the numbers (A <= B < T), else 0. */
int http_dl_content_range(const char *v, uint64_t *a, uint64_t *b, uint64_t *t);

/* The piece size for a file of `total` bytes: at least `min`, a whole number of MiB, and few
 * enough pieces to fit HTTP_DL_CHUNKS_MAX. */
uint64_t http_dl_chunk_size(uint64_t total, uint64_t min);

#endif
