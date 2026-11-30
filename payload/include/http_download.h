#ifndef PS5UPLOAD_HTTP_DOWNLOAD_H
#define PS5UPLOAD_HTTP_DOWNLOAD_H

/* "Download to PS5": one HTTP/1.1 GET made by the helper itself, its body streamed to a sink.
 *
 * The response comes from an untrusted server, so everything is bounded: one fixed state block
 * per download (no allocation that grows with the input), every header line and the header
 * block as a whole have a size limit, numbers are checked for overflow, and anything outside
 * the small subset of HTTP this needs is refused rather than guessed at.
 *
 * HTTPS here is encrypted but NOT verified: the helper carries no certificate store, so it
 * cannot tell the real server from someone in the middle. A download only uses HTTPS when the
 * caller passed `allow_unverified` (the user saw "not verified" and accepted it); the one
 * exception is a plain-HTTP link that the server redirects to HTTPS, which is no weaker than
 * the plain HTTP the user already chose. A redirect from HTTPS down to plain HTTP also needs
 * `allow_unverified`.
 *
 * The network side is dl_net.h; the host self-test (payload/tests/http_download_selftest.c)
 * swaps it for scripted replies. */

#include <stddef.h>
#include <stdint.h>

enum {
    HTTP_DL_URL_CAP = 4096,  /* a URL, NUL included */
    HTTP_DL_MSG_CAP = 128,   /* an error message: the AVA1 job message is 128 bytes */
    HTTP_DL_REDIRECTS = 5,   /* redirects followed; the 6th is refused */
};

typedef struct {
    void *arg;
    /* 1 when the user cancelled. Checked between reads and while waiting on the network. */
    int (*cancelled)(void *arg);
    /* The body is about to start. `total` is the Content-Length, or 0 for a chunked body whose
     * size is not known. Return NULL to go on, or an error message to stop. */
    const char *(*start)(void *arg, uint64_t total);
    /* Body bytes, in order. Return NULL to go on, or an error message to stop. */
    const char *(*write)(void *arg, const void *bytes, size_t len);
} http_dl_sink;

/* The message returned when the sink's `cancelled` said so. */
extern const char HTTP_DL_CANCELLED[];

/* Download `url`. NULL on success (the whole body went to the sink), otherwise a message for the
 * user: a constant, or text written into `msg`. */
const char *http_download(const char *url, int allow_unverified, const http_dl_sink *sink,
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

#endif
