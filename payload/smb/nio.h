/* The daemon's outgoing connections for FTP and WebDAV: TCP with a timeout on every step and a cancel
 * flag, optionally TLS 1.2 (BearSSL) pinned to one certificate fingerprint (rfs.h).
 *
 * Every wait is bounded by the connection's step timeout (no byte moved for that long = XE_TIMEOUT)
 * and polls `cancel` four times a second (XE_CANCELLED). Errors are negative xerr_t (smbd_path.h). */
#ifndef PS5UPLOAD_NIO_H
#define PS5UPLOAD_NIO_H

#include <stddef.h>
#include <stdint.h>

#include "rfs.h"

typedef struct nio nio_t;

/* Connect to host:port (a name, an IPv4 or an IPv6 literal) within `timeout_ms`; later steps wait
 * at most that long too. 0 with *out set, or XE_UNREACHABLE / XE_TIMEOUT / XE_CANCELLED / XE_NOMEM. */
int nio_connect(nio_t **out, const char *host, uint16_t port, int timeout_ms, const volatile int *cancel);

/* Which addresses a connection may be made to (the rule and its reasons: net_scope.h). */
typedef enum {
    NIO_TO_ANY = 0,    /* wherever the name leads: the server the person saved */
    NIO_TO_PUBLIC = 1, /* a redirect from a server on the internet: never an address at home, this
                        * console's own included, nor loopback, link-local or multicast */
    NIO_TO_HOME = 2,   /* a redirect from a server at home: never loopback, link-local or multicast */
} nio_reach_t;

/* What the rule turned away of the addresses a name led to, for the log. */
typedef struct {
    int n;        /* how many addresses */
    unsigned why; /* NIO_NOT_*: the kinds they were */
} nio_turned_t;
enum {
    NIO_NOT_LOOPBACK = 1,  /* this machine's loopback */
    NIO_NOT_LINKLOCAL = 2, /* a link-local address */
    NIO_NOT_UNSPEC = 4,    /* the unspecified address */
    NIO_NOT_MULTICAST = 8, /* a multicast or the broadcast address */
    NIO_NOT_PRIVATE = 16,  /* a private address (NIO_TO_PUBLIC) */
    NIO_NOT_OWN = 32,      /* this console's own public address (NIO_TO_PUBLIC): seen once the
                            * connection was made, which was dropped before anything was sent */
    NIO_NOT_UNREAD = 64,   /* an address that could not be read */
};

/* nio_connect, to an address `reach` allows. The address judged is each one the name leads to, as
 * it is about to be connected to (never the name), so a name with a public and a loopback address
 * reaches the public one only. *turned (may be NULL): the addresses the rule turned away; with
 * none left to try the answer is XE_UNREACHABLE. */
int nio_connect_to(nio_t **out, const char *host, uint16_t port, int timeout_ms, const volatile int *cancel,
                   nio_reach_t reach, nio_turned_t *turned);
/* The same for a resolver's answer the caller holds (nio_connect_to's second half; the self-test
 * hands it a name with several addresses). */
struct addrinfo;
int nio_connect_addrs(nio_t **out, const struct addrinfo *res, int timeout_ms, const volatile int *cancel,
                      nio_reach_t reach, nio_turned_t *turned);
/* 1 when the connection was made to an address at home: not a public one, or this console's own. */
int nio_home(const nio_t *c);
/* 1 when the connection is to this machine itself: both of its ends have the same address. */
int nio_self(const nio_t *c);

#ifdef NIO_SELFTEST
#include "net_scope.h"
/* Host self-tests only; never built into the console's daemon. A test's servers all listen on
 * 127.0.0.1: this says which address the one on `port` stands for (a server on the internet, a NAS
 * at home) and whether that is "this console's own" (which is used as on the console: once the
 * connection is made). 1 with *as and *own set, 0 for no stand-in. */
extern int (*nio_selftest_stand_in)(uint16_t port, net_addr_t *as, int *own);
#endif

/* TLS 1.2 on the connection. `sni`: the server name to send (NULL or an address literal: none).
 * `pin`: the accepted fingerprint ("" or NULL: none, so the handshake fails XE_HOST_KEY_UNKNOWN).
 * `resume` (may be NULL): a TLS connection whose session this one offers to resume (an FTPS data
 * connection resumes its control connection's, as servers that require that need). `cert` (may be
 * NULL) gets what the server showed. 0, XE_HOST_KEY_UNKNOWN, XE_HOST_KEY_CHANGED, XE_TLS, or a
 * transport error. */
int nio_tls(nio_t *c, const char *sni, const char *pin, const nio_t *resume, rfs_cert_t *cert);

/* TLS 1.2 with the standard Mozilla trust anchors, certificate dates and `sni` as the
 * checked DNS name. Unlike nio_tls this is not trust-on-first-use: redirects may use it
 * for HTTPS hosts other than the one the user pinned. An address literal is refused.
 * `cert` (may be NULL) describes the leaf certificate, including on failure. */
int nio_tls_public(nio_t *c, const char *sni, rfs_cert_t *cert);

/* Last BearSSL error reported by nio_tls or nio_tls_public on this connection, or
 * BR_ERR_OK. Diagnostic only; valid until the connection is closed. */
int nio_tls_error(const nio_t *c);

/* Some bytes (at most `len`): > 0, 0 = the peer closed (cleanly), or < 0. */
long nio_read(nio_t *c, void *buf, size_t len);
/* All `len` bytes. 0 or < 0. Buffered under TLS until nio_flush (and every nio_read flushes first). */
int nio_write(nio_t *c, const void *buf, size_t len);
int nio_flush(nio_t *c);
/* Ends the sending side (TLS close_notify, then a TCP half close) without waiting for the peer: how
 * an FTP upload's data connection says the file is complete. 0 or < 0. */
int nio_shutdown(nio_t *c);
/* Another step timeout from now on. */
void nio_set_timeout(nio_t *c, int timeout_ms);
/* The peer's numeric address ("192.168.1.10", "fe80::1"), for an FTP passive reply that names
 * another one. */
int nio_peer(const nio_t *c, char *buf, size_t cap);
/* 1 when the connection runs TLS. */
int nio_is_tls(const nio_t *c);
/* 1 when the last nio_tls resumed a session (no certificate was sent). */
int nio_resumed(const nio_t *c);
void nio_close(nio_t *c);

/* "SHA256:" + unpadded base64 of SHA-256(der) into out (RFS_FP_MAX). Pure. */
void nio_fingerprint(const uint8_t *der, size_t len, char out[RFS_FP_MAX]);
/* Unpadded (pad = 0) or padded base64 of `in` into out; -1 when it does not fit (NUL included). */
int nio_base64(const uint8_t *in, size_t n, int pad, char *out, size_t cap);

/* The subject and issuer common names and notAfter of a DER certificate (pure, any input). 0, or -1
 * when it is not a certificate this can read (the fields are then "" / 0). */
int nio_cert_info(const uint8_t *der, size_t len, char *subject, size_t scap, char *issuer, size_t icap,
                  int64_t *not_after);

#endif
