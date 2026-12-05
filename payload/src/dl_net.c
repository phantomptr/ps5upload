/* "Download to PS5": the connection under http_download.c. See dl_net.h.
 *
 * TLS here uses BearSSL (already linked for tailnet). By default its minimal X.509 engine checks
 * the server's chain against Mozilla's roots (dl_roots.h), the host name and the dates. When the
 * user turned the check off, an X.509 engine that takes the server's public key from its first
 * certificate and checks NOTHING else is used instead; it exists only in this file. */

#include "dl_net.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "bearssl.h"
#include "dl_dns.h"
#include "dl_roots.h"

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

enum { MAX_ADDRS = 4, SLICE_MS = 250 };

/* ---- an X.509 "engine" that verifies nothing ---- */

typedef struct {
    const br_x509_class *vtable;
    br_x509_decoder_context dc;
    unsigned certs; /* certificates seen in this chain */
    int ok;         /* the first one decoded and has a usable key */
} noverify_x509;

static void nv_start_chain(const br_x509_class **ctx, const char *server_name) {
    noverify_x509 *n = (noverify_x509 *)(void *)ctx;
    (void)server_name;
    n->certs = 0;
    n->ok = 0;
}

static void nv_start_cert(const br_x509_class **ctx, uint32_t length) {
    noverify_x509 *n = (noverify_x509 *)(void *)ctx;
    (void)length;
    if (n->certs == 0) br_x509_decoder_init(&n->dc, NULL, NULL);
}

static void nv_append(const br_x509_class **ctx, const unsigned char *buf, size_t len) {
    noverify_x509 *n = (noverify_x509 *)(void *)ctx;
    if (n->certs == 0) br_x509_decoder_push(&n->dc, buf, len);
}

static void nv_end_cert(const br_x509_class **ctx) {
    noverify_x509 *n = (noverify_x509 *)(void *)ctx;
    if (n->certs == 0)
        n->ok = br_x509_decoder_last_error(&n->dc) == 0 && br_x509_decoder_get_pkey(&n->dc) != NULL;
    if (n->certs < 1000) n->certs++;
}

static unsigned nv_end_chain(const br_x509_class **ctx) {
    noverify_x509 *n = (noverify_x509 *)(void *)ctx;
    return n->certs && n->ok ? 0 : BR_ERR_X509_EMPTY_CHAIN;
}

static const br_x509_pkey *nv_get_pkey(const br_x509_class *const *ctx, unsigned *usages) {
    noverify_x509 *n = (noverify_x509 *)(uintptr_t)ctx;
    if (usages) *usages = BR_KEYTYPE_KEYX | BR_KEYTYPE_SIGN;
    return n->ok ? br_x509_decoder_get_pkey(&n->dc) : NULL;
}

static const br_x509_class NOVERIFY_VTABLE = {
    sizeof(noverify_x509), nv_start_chain, nv_start_cert, nv_append, nv_end_cert, nv_end_chain, nv_get_pkey,
};

/* ---- the connection ---- */

struct dl_conn {
    int fd;
    int tls;
    int err; /* the DL_NET_* that ended the last low-level read or write */
    int (*cancelled)(void *);
    void *arg;
    br_ssl_client_context sc;
    br_x509_minimal_context xm; /* the checking engine (or, unchecked, only what init_full wants) */
    noverify_x509 nv;
    br_sslio_context ioc;
    unsigned char iobuf[BR_SSL_BUFSIZE_BIDI];
};

static long long now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

/* Waits until fd is ready for `events`, polling the cancel flag. 0, DL_NET_TIMEOUT or
 * DL_NET_CANCELLED. */
static int wait_fd(dl_conn *c, short events, int timeout_ms) {
    long long until = now_ms() + timeout_ms;
    for (;;) {
        if (c->cancelled && c->cancelled(c->arg)) return DL_NET_CANCELLED;
        long long left = until - now_ms();
        if (left <= 0) return DL_NET_TIMEOUT;
        struct pollfd p = {.fd = c->fd, .events = events, .revents = 0};
        int r = poll(&p, 1, left < SLICE_MS ? (int)left : SLICE_MS);
        if (r > 0) return 0; /* ready, or an error the next call reports */
        if (r < 0 && errno != EINTR) return DL_NET_IO;
    }
}

/* Loopback, "this network", link-local, multicast and reserved addresses are refused: a server
 * must not be able to point the console at its own local services. LAN servers are fine. */
static int address_allowed(uint32_t ip) {
    return (ip >> 24) != 0 && (ip >> 24) != 127 && (ip >> 16) != 0xa9fe && (ip >> 28) < 14;
}

static int plain_read(dl_conn *c, void *buf, size_t len) {
    for (;;) {
        int w = wait_fd(c, POLLIN, DL_NET_IDLE_MS);
        if (w) return w;
        ssize_t n = recv(c->fd, buf, len, 0);
        if (n > 0) return n > INT32_MAX ? INT32_MAX : (int)n;
        if (n == 0) return DL_NET_CLOSED;
        if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) return DL_NET_IO;
    }
}

static int plain_write(dl_conn *c, const void *buf, size_t len) {
    const unsigned char *p = buf;
    while (len) {
        int w = wait_fd(c, POLLOUT, DL_NET_IDLE_MS);
        if (w) return w;
        ssize_t n = send(c->fd, p, len, MSG_NOSIGNAL);
        if (n > 0) {
            p += n;
            len -= (size_t)n;
        } else if (n < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
            return DL_NET_IO;
        }
    }
    return 0;
}

/* BearSSL's low-level callbacks: -1 on any failure, the cause kept in c->err. */
static int low_read(void *ctx, unsigned char *buf, size_t len) {
    dl_conn *c = ctx;
    int n = plain_read(c, buf, len);
    if (n > 0) return n;
    c->err = n;
    return -1;
}

static int low_write(void *ctx, const unsigned char *buf, size_t len) {
    dl_conn *c = ctx;
    int w = plain_write(c, buf, len);
    if (w == 0) return len > INT32_MAX ? INT32_MAX : (int)len;
    c->err = w;
    return -1;
}

/* Connects c->fd to ip:port within DL_NET_CONNECT_MS. 0 or a DL_NET_* error. */
static int connect_one(dl_conn *c, uint32_t ip, int port) {
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_port = htons((uint16_t)port);
    sa.sin_addr.s_addr = htonl(ip);
    c->fd = socket(AF_INET, SOCK_STREAM, 0);
    if (c->fd < 0) return DL_NET_UNREACH;
    int one = 1;
    (void)setsockopt(c->fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
#ifdef SO_NOSIGPIPE
    (void)setsockopt(c->fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    int fl = fcntl(c->fd, F_GETFL, 0);
    if (fl < 0 || fcntl(c->fd, F_SETFL, fl | O_NONBLOCK) != 0) return DL_NET_UNREACH;
    if (connect(c->fd, (struct sockaddr *)&sa, sizeof sa) == 0) return 0;
    if (errno != EINPROGRESS) return errno == ECONNREFUSED ? DL_NET_REFUSED : DL_NET_UNREACH;
    int w = wait_fd(c, POLLOUT, DL_NET_CONNECT_MS);
    if (w) return w;
    int soerr = 0;
    socklen_t sl = sizeof soerr;
    if (getsockopt(c->fd, SOL_SOCKET, SO_ERROR, &soerr, &sl) != 0) return DL_NET_UNREACH;
    if (soerr == 0) return 0;
    return soerr == ECONNREFUSED ? DL_NET_REFUSED : soerr == ETIMEDOUT ? DL_NET_TIMEOUT : DL_NET_UNREACH;
}

static void close_fd(dl_conn *c) {
    if (c->fd >= 0) close(c->fd);
    c->fd = -1;
}

int dl_net_open(dl_conn **out, const char *host, int port, int flags, int (*cancelled)(void *),
                void *arg) {
    uint32_t addrs[MAX_ADDRS];
    size_t n_addrs = 0;
    int seen = 0, literal_host = 0;
    int tls = (flags & DL_NET_TLS_ON) != 0, verify = tls && !(flags & DL_NET_NO_VERIFY);
    struct in_addr literal;
    *out = NULL;
    if (inet_pton(AF_INET, host, &literal) == 1) {
        seen = literal_host = 1;
        if (address_allowed(ntohl(literal.s_addr))) addrs[n_addrs++] = ntohl(literal.s_addr);
    } else {
        struct addrinfo hints, *res = NULL;
        memset(&hints, 0, sizeof hints);
        hints.ai_family = AF_INET;
        hints.ai_socktype = SOCK_STREAM;
        if (getaddrinfo(host, NULL, &hints, &res) == 0 && res) {
            for (const struct addrinfo *a = res; a && n_addrs < MAX_ADDRS; a = a->ai_next) {
                if (a->ai_family != AF_INET || !a->ai_addr || a->ai_addrlen < sizeof(struct sockaddr_in)) continue;
                uint32_t ip = ntohl(((const struct sockaddr_in *)(const void *)a->ai_addr)->sin_addr.s_addr);
                seen = 1;
                if (address_allowed(ip)) addrs[n_addrs++] = ip;
            }
            freeaddrinfo(res);
        }
        /* Nothing usable from the PS5's DNS (it failed, or a blocking DNS answered 0.0.0.0):
         * ask a public one, when allowed. Its addresses pass the same rule. */
        if (!n_addrs && (flags & DL_NET_DNS_FALLBACK)) {
            uint32_t pub[MAX_ADDRS];
            int got = dl_dns_lookup(host, pub, MAX_ADDRS, cancelled, arg);
            if (cancelled && cancelled(arg)) return DL_NET_CANCELLED;
            fprintf(stderr, "[download] the PS5's DNS found no usable address for %s; a public DNS found %d\n",
                    host, got);
            for (int i = 0; i < got; i++) {
                seen = 1;
                if (address_allowed(pub[i])) addrs[n_addrs++] = pub[i];
            }
        }
    }
    /* A checked certificate is matched to a name: a link with an address cannot be checked. */
    if (verify && literal_host) return DL_NET_CERT_ADDR;
    if (!n_addrs) return seen ? DL_NET_BLOCKED : DL_NET_DNS;

    dl_conn *c = calloc(1, sizeof *c);
    if (!c) return DL_NET_NOMEM;
    c->fd = -1;
    c->tls = tls;
    c->cancelled = cancelled;
    c->arg = arg;
    int rc = DL_NET_UNREACH;
    for (size_t i = 0; i < n_addrs; i++) {
        rc = connect_one(c, addrs[i], port);
        if (rc == 0 || rc == DL_NET_CANCELLED) break;
        close_fd(c);
    }
    if (rc != 0) {
        dl_net_close(c);
        return rc;
    }

    if (tls) {
        unsigned char seed[32];
        br_ssl_client_init_full(&c->sc, &c->xm, verify ? DL_ROOTS : NULL, verify ? DL_ROOTS_NUM : 0);
        if (verify) {
            /* The PS5's clock, as BearSSL counts it: days since 1 January of year 0. */
            time_t t = time(NULL);
            br_x509_minimal_set_time(&c->xm, (uint32_t)(t / 86400) + 719528u, (uint32_t)(t % 86400));
        } else {
            c->nv.vtable = &NOVERIFY_VTABLE;
            br_ssl_engine_set_x509(&c->sc.eng, &c->nv.vtable);
        }
        br_ssl_engine_set_buffer(&c->sc.eng, c->iobuf, sizeof c->iobuf, 1);
        arc4random_buf(seed, sizeof seed);
        br_ssl_engine_inject_entropy(&c->sc.eng, seed, sizeof seed);
        memset(seed, 0, sizeof seed);
        /* SNI (and the name checked) with a name; none for an address (never checked, above). */
        if (!br_ssl_client_reset(&c->sc, literal_host ? NULL : host, 0)) {
            dl_net_close(c);
            return DL_NET_TLS;
        }
        br_sslio_init(&c->ioc, &c->sc.eng, low_read, c, low_write, c);
        if (br_sslio_flush(&c->ioc) != 0) { /* runs the handshake */
            int e = br_ssl_engine_last_error(&c->sc.eng);
            rc = c->err ? c->err : DL_NET_TLS;
            if (rc == DL_NET_CLOSED) rc = DL_NET_TLS;
            if (e == BR_ERR_X509_EXPIRED) rc = DL_NET_CERT_DATE;
            else if (e == BR_ERR_X509_BAD_SERVER_NAME) rc = DL_NET_CERT_NAME;
            else if (e > BR_ERR_X509_OK && e < BR_ERR_X509_OK + 32) rc = DL_NET_CERT;
            dl_net_close(c);
            return rc;
        }
    }
    *out = c;
    return 0;
}

int dl_net_write(dl_conn *c, const void *buf, size_t len) {
    if (!c->tls) return plain_write(c, buf, len);
    c->err = 0;
    if (br_sslio_write_all(&c->ioc, buf, len) != 0 || br_sslio_flush(&c->ioc) != 0)
        return c->err ? c->err : DL_NET_TLS;
    return 0;
}

int dl_net_read(dl_conn *c, void *buf, size_t len) {
    if (len > INT32_MAX) len = INT32_MAX;
    if (!c->tls) return plain_read(c, buf, len);
    c->err = 0;
    int n = br_sslio_read(&c->ioc, buf, len);
    if (n > 0) return n;
    if (c->err) return c->err;
    /* A close_notify from the server ends the stream cleanly. */
    return br_ssl_engine_last_error(&c->sc.eng) == BR_ERR_OK ? DL_NET_CLOSED : DL_NET_TLS;
}

void dl_net_close(dl_conn *c) {
    if (!c) return;
    close_fd(c);
    free(c);
}
