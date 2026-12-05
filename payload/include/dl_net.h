#ifndef PS5UPLOAD_DL_NET_H
#define PS5UPLOAD_DL_NET_H

/* The network side of "Download to PS5" (http_download.c): one outgoing TCP connection,
 * optionally wrapped in TLS. HTTPS is checked against Mozilla's root certificates (dl_roots.h):
 * the chain, the host name and the dates. Only when the user turned the check off
 * (DL_NET_NO_VERIFY) is the server's key taken without any check. Used by nothing else: the
 * tailnet client keeps its own TLS.
 *
 * Every wait is bounded and cancellable: `cancelled(arg)` is polled about four times a second. */

#include <stddef.h>

typedef struct dl_conn dl_conn;

enum {
    DL_NET_CLOSED = 0,     /* dl_net_read: the server closed the connection */
    DL_NET_DNS = -1,       /* the name did not resolve */
    DL_NET_BLOCKED = -2,   /* it resolved only to addresses a download may not use (loopback, ...) */
    DL_NET_REFUSED = -3,   /* nothing listens there */
    DL_NET_TIMEOUT = -4,   /* no answer in time */
    DL_NET_UNREACH = -5,   /* could not connect for another reason */
    DL_NET_TLS = -6,       /* the TLS handshake or a TLS record failed */
    DL_NET_IO = -7,        /* the connection broke */
    DL_NET_NOMEM = -8,
    DL_NET_CANCELLED = -9,
    DL_NET_CERT = -10,       /* the certificate is not from a known authority (or is broken) */
    DL_NET_CERT_NAME = -11,  /* the certificate is for another name */
    DL_NET_CERT_DATE = -12,  /* expired or not valid yet: or the PS5's clock is wrong */
    DL_NET_CERT_ADDR = -13,  /* a checked HTTPS link with an IP address: nothing to match the name to */
};

enum {
    DL_NET_TLS_ON = 1,       /* HTTPS */
    DL_NET_NO_VERIFY = 2,    /* with HTTPS: take the server's key without any check */
    DL_NET_DNS_FALLBACK = 4, /* the PS5's DNS found nothing usable: ask a public one (dl_dns.h) */
};

enum {
    DL_NET_CONNECT_MS = 15000, /* per address tried */
    DL_NET_IDLE_MS = 30000,    /* a read or write that makes no progress */
};

/* 0 with *out set, or a DL_NET_* error. `flags`: DL_NET_TLS_ON, DL_NET_NO_VERIFY, DL_NET_DNS_FALLBACK. */
int dl_net_open(dl_conn **out, const char *host, int port, int flags, int (*cancelled)(void *),
                void *arg);
/* 0 when all of `buf` was sent, or a DL_NET_* error. */
int dl_net_write(dl_conn *c, const void *buf, size_t len);
/* > 0 bytes read, DL_NET_CLOSED, or a DL_NET_* error. */
int dl_net_read(dl_conn *c, void *buf, size_t len);
void dl_net_close(dl_conn *c);

#endif
