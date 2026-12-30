/* See nio.h. */
#include "nio.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "bearssl.h"
#include "dl_roots.h"
#include "net_scope.h"

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

#define SLICE_MS 250
#define LEAF_MAX (16u * 1024u) /* the leaf certificate kept to read its names (a real one is 1-3 KiB) */

/* ---- the pinning X.509 engine ----
 *
 * It takes the server's key from the first (leaf) certificate and hashes that certificate's DER as
 * it arrives. The chain, the names and the dates are not checked: the fingerprint the user accepted
 * is the trust. A leaf that does not match (or no accepted fingerprint at all) fails the handshake
 * before any key exchange is finished, so nothing is sent to that server. */

typedef struct {
    const br_x509_class *vtable;
    br_x509_decoder_context dc;
    br_sha256_context sha;
    unsigned certs;
    int ok;       /* the leaf decoded and has a key */
    int verdict;  /* 0, or XE_HOST_KEY_UNKNOWN / XE_HOST_KEY_CHANGED once the chain ended */
    uint8_t *der; /* the leaf, up to LEAF_MAX bytes */
    size_t der_len;
    int der_over;
    const char *pin;
    rfs_cert_t seen;
} pin_x509;

static void px_start_chain(const br_x509_class **ctx, const char *server_name) {
    pin_x509 *p = (pin_x509 *)(void *)ctx;
    (void)server_name;
    p->certs = 0;
    p->ok = 0;
    p->verdict = 0;
    p->der_len = 0;
    p->der_over = 0;
    memset(&p->seen, 0, sizeof p->seen);
}

static void px_start_cert(const br_x509_class **ctx, uint32_t length) {
    pin_x509 *p = (pin_x509 *)(void *)ctx;
    (void)length;
    if (p->certs == 0) {
        br_x509_decoder_init(&p->dc, NULL, NULL);
        br_sha256_init(&p->sha);
    }
}

static void px_append(const br_x509_class **ctx, const unsigned char *buf, size_t len) {
    pin_x509 *p = (pin_x509 *)(void *)ctx;
    if (p->certs != 0) return;
    br_x509_decoder_push(&p->dc, buf, len);
    br_sha256_update(&p->sha, buf, len);
    if (p->der && !p->der_over) {
        if (p->der_len + len > LEAF_MAX) {
            p->der_over = 1;
        } else {
            memcpy(p->der + p->der_len, buf, len);
            p->der_len += len;
        }
    }
}

static void px_end_cert(const br_x509_class **ctx) {
    pin_x509 *p = (pin_x509 *)(void *)ctx;
    if (p->certs == 0) {
        uint8_t h[32];
        char b64[48];
        p->ok = br_x509_decoder_last_error(&p->dc) == 0 && br_x509_decoder_get_pkey(&p->dc) != NULL;
        br_sha256_out(&p->sha, h);
        if (nio_base64(h, sizeof h, 0, b64, sizeof b64) == 0) {
            memcpy(p->seen.fingerprint, "SHA256:", 7);
            memcpy(p->seen.fingerprint + 7, b64, strlen(b64) + 1);
        }
        if (p->der && !p->der_over)
            (void)nio_cert_info(p->der, p->der_len, p->seen.subject, sizeof p->seen.subject, p->seen.issuer,
                                sizeof p->seen.issuer, &p->seen.not_after);
    }
    if (p->certs < 1000) p->certs++;
}

static unsigned px_end_chain(const br_x509_class **ctx) {
    pin_x509 *p = (pin_x509 *)(void *)ctx;
    if (!p->certs || !p->ok) return BR_ERR_X509_EMPTY_CHAIN;
    if (!p->pin || !p->pin[0]) {
        p->verdict = XE_HOST_KEY_UNKNOWN;
        return BR_ERR_X509_NOT_TRUSTED;
    }
    if (strcmp(p->pin, p->seen.fingerprint) != 0) {
        p->verdict = XE_HOST_KEY_CHANGED;
        return BR_ERR_X509_NOT_TRUSTED;
    }
    return 0;
}

static const br_x509_pkey *px_get_pkey(const br_x509_class *const *ctx, unsigned *usages) {
    pin_x509 *p = (pin_x509 *)(uintptr_t)ctx;
    if (usages) *usages = BR_KEYTYPE_KEYX | BR_KEYTYPE_SIGN;
    return p->ok ? br_x509_decoder_get_pkey(&p->dc) : NULL;
}

static const br_x509_class PIN_VTABLE = {
    sizeof(pin_x509), px_start_chain, px_start_cert, px_append, px_end_cert, px_end_chain, px_get_pkey,
};

/* Public verification and leaf capture in one pass. The minimal engine validates the
 * chain, name and dates; px only retains the diagnostic view of what was shown. Keeping
 * both callbacks separate means a redirect never silently turns into trust-on-first-use. */
typedef struct {
    const br_x509_class *vtable;
    br_x509_minimal_context xm;
    pin_x509 px;
} public_x509;

static void pub_start_chain(const br_x509_class **ctx, const char *server_name) {
    public_x509 *p = (public_x509 *)(void *)ctx;
    br_x509_minimal_vtable.start_chain((const br_x509_class **)(void *)&p->xm, server_name);
    px_start_chain((const br_x509_class **)&p->px.vtable, server_name);
}

static void pub_start_cert(const br_x509_class **ctx, uint32_t length) {
    public_x509 *p = (public_x509 *)(void *)ctx;
    br_x509_minimal_vtable.start_cert((const br_x509_class **)(void *)&p->xm, length);
    px_start_cert((const br_x509_class **)&p->px.vtable, length);
}

static void pub_append(const br_x509_class **ctx, const unsigned char *buf, size_t len) {
    public_x509 *p = (public_x509 *)(void *)ctx;
    br_x509_minimal_vtable.append((const br_x509_class **)(void *)&p->xm, buf, len);
    px_append((const br_x509_class **)&p->px.vtable, buf, len);
}

static void pub_end_cert(const br_x509_class **ctx) {
    public_x509 *p = (public_x509 *)(void *)ctx;
    br_x509_minimal_vtable.end_cert((const br_x509_class **)(void *)&p->xm);
    px_end_cert((const br_x509_class **)&p->px.vtable);
}

static unsigned pub_end_chain(const br_x509_class **ctx) {
    public_x509 *p = (public_x509 *)(void *)ctx;
    unsigned rc = br_x509_minimal_vtable.end_chain((const br_x509_class **)(void *)&p->xm);
    (void)px_end_chain((const br_x509_class **)&p->px.vtable);
    return rc;
}

static const br_x509_pkey *pub_get_pkey(const br_x509_class *const *ctx, unsigned *usages) {
    public_x509 *p = (public_x509 *)(uintptr_t)ctx;
    return br_x509_minimal_vtable.get_pkey((const br_x509_class *const *)&p->xm, usages);
}

static const br_x509_class PUBLIC_VTABLE = {
    sizeof(public_x509), pub_start_chain, pub_start_cert, pub_append, pub_end_cert,
    pub_end_chain, pub_get_pkey,
};

/* ---- the connection ---- */

typedef struct {
    br_ssl_client_context sc;
    br_x509_minimal_context xm; /* br_ssl_client_init_full wants one; replaced by the pin engine */
    pin_x509 px;
    public_x509 public_x509;
    br_sslio_context ioc;
    unsigned char iobuf[BR_SSL_BUFSIZE_BIDI];
} tls_t;

struct nio {
    int fd;
    int timeout_ms;
    const volatile int *cancel;
    int err;      /* the xerr_t that ended the last low-level read or write */
    int eof;      /* the peer closed TCP */
    int resumed;
    int tls_err;  /* BearSSL engine error for diagnostics (BR_ERR_OK when none) */
    int home;     /* connected to an address at home (net_scope_home) */
    tls_t *tls;
};

#ifdef NIO_SELFTEST
int (*nio_selftest_stand_in)(uint16_t port, net_addr_t *as, int *own);
#endif

static long long now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

static int wait_fd(nio_t *c, short events, int timeout_ms) {
    long long until = now_ms() + timeout_ms;
    for (;;) {
        long long left;
        struct pollfd p;
        int r;
        if (c->cancel && *c->cancel) return XE_CANCELLED;
        left = until - now_ms();
        if (left <= 0) return XE_TIMEOUT;
        p.fd = c->fd;
        p.events = events;
        p.revents = 0;
        r = poll(&p, 1, left < SLICE_MS ? (int)left : SLICE_MS);
        if (r > 0) return 0;
        if (r < 0 && errno != EINTR) return XE_IO;
    }
}

static long plain_read(nio_t *c, void *buf, size_t len) {
    for (;;) {
        ssize_t n;
        int w = wait_fd(c, POLLIN, c->timeout_ms);
        if (w) return w;
        n = recv(c->fd, buf, len, 0);
        if (n > 0) return (long)n;
        if (n == 0) {
            c->eof = 1;
            return 0;
        }
        if (errno == ECONNRESET) return XE_DISCONNECTED;
        if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) return XE_IO;
    }
}

static int plain_write(nio_t *c, const void *buf, size_t len) {
    const unsigned char *p = buf;
    while (len) {
        ssize_t n;
        int w = wait_fd(c, POLLOUT, c->timeout_ms);
        if (w) return w;
        n = send(c->fd, p, len, MSG_NOSIGNAL);
        if (n > 0) {
            p += n;
            len -= (size_t)n;
        } else if (n < 0 && (errno == EPIPE || errno == ECONNRESET)) {
            return XE_DISCONNECTED;
        } else if (n < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
            return XE_IO;
        }
    }
    return 0;
}

static int low_read(void *ctx, unsigned char *buf, size_t len) {
    nio_t *c = ctx;
    long n = plain_read(c, buf, len > 0x7fffffff ? 0x7fffffff : len);
    if (n > 0) return (int)n;
    c->err = n == 0 ? XE_DISCONNECTED : (int)n;
    return -1;
}

static int low_write(void *ctx, const unsigned char *buf, size_t len) {
    nio_t *c = ctx;
    int w = plain_write(c, buf, len);
    if (w == 0) return len > 0x7fffffff ? 0x7fffffff : (int)len;
    c->err = w;
    return -1;
}

static int connect_addr(nio_t *c, const struct sockaddr *sa, socklen_t sl) {
    int one = 1, fl, w, soerr = 0;
    socklen_t el = sizeof soerr;
    c->fd = socket(sa->sa_family, SOCK_STREAM, 0);
    if (c->fd < 0) return XE_UNREACHABLE;
    (void)setsockopt(c->fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
#ifdef SO_NOSIGPIPE
    (void)setsockopt(c->fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    {
        int sz = 1024 * 1024; /* room for a fast LAN link's window */
        (void)setsockopt(c->fd, SOL_SOCKET, SO_RCVBUF, &sz, sizeof sz);
        (void)setsockopt(c->fd, SOL_SOCKET, SO_SNDBUF, &sz, sizeof sz);
    }
    fl = fcntl(c->fd, F_GETFL, 0);
    if (fl < 0 || fcntl(c->fd, F_SETFL, fl | O_NONBLOCK) != 0) return XE_UNREACHABLE;
    if (connect(c->fd, sa, sl) == 0) return 0;
    if (errno != EINPROGRESS) return XE_UNREACHABLE;
    w = wait_fd(c, POLLOUT, c->timeout_ms);
    if (w) return w;
    if (getsockopt(c->fd, SOL_SOCKET, SO_ERROR, &soerr, &el) != 0) return XE_UNREACHABLE;
    if (soerr == 0) return 0;
    return soerr == ETIMEDOUT ? XE_TIMEOUT : XE_UNREACHABLE;
}

/* ---- where a connection may be made to (net_scope.h) ---- */

/* The IP address (and port, host order) in a socket address. 0, or -1 for another family. */
static int addr_of(const struct sockaddr *sa, socklen_t sl, net_addr_t *out, uint16_t *port) {
    memset(out, 0, sizeof *out);
    if (sa->sa_family == AF_INET && sl >= (socklen_t)sizeof(struct sockaddr_in)) {
        struct sockaddr_in in;
        memcpy(&in, sa, sizeof in);
        memcpy(out->a, &in.sin_addr, 4);
        *port = ntohs(in.sin_port);
        return 0;
    }
    if (sa->sa_family == AF_INET6 && sl >= (socklen_t)sizeof(struct sockaddr_in6)) {
        struct sockaddr_in6 in6;
        memcpy(&in6, sa, sizeof in6);
        out->v6 = 1;
        memcpy(out->a, &in6.sin6_addr, 16);
        *port = ntohs(in6.sin6_port);
        return 0;
    }
    return -1;
}

int nio_self(const nio_t *c) {
    struct sockaddr_storage here, there;
    socklen_t hl = sizeof here, tl = sizeof there;
    net_addr_t a, b;
    uint16_t pa, pb;
    if (c->fd < 0) return 0;
    if (getsockname(c->fd, (struct sockaddr *)&here, &hl) != 0) return 0;
    if (getpeername(c->fd, (struct sockaddr *)&there, &tl) != 0) return 0;
    if (addr_of((const struct sockaddr *)&here, hl, &a, &pa) != 0) return 0;
    if (addr_of((const struct sockaddr *)&there, tl, &b, &pb) != 0) return 0;
    return net_addr_same(&a, &b);
}

/* Ends a connection that must not be used with a reset, not a FIN: to a program that reads until
 * the end of its input (the console's ELF loader), a FIN says "that was all of it". */
static void drop_reset(nio_t *c) {
    struct linger lg;
    lg.l_onoff = 1;
    lg.l_linger = 0;
    (void)setsockopt(c->fd, SOL_SOCKET, SO_LINGER, &lg, sizeof lg);
    close(c->fd);
    c->fd = -1;
}

/* The kind of address the rule turned away, for the log (nio_turned_t). */
static unsigned not_kind(net_scope_t sc) {
    switch (sc) {
    case NET_SCOPE_LOOPBACK:
        return NIO_NOT_LOOPBACK;
    case NET_SCOPE_LINKLOCAL:
        return NIO_NOT_LINKLOCAL;
    case NET_SCOPE_UNSPEC:
        return NIO_NOT_UNSPEC;
    case NET_SCOPE_MULTICAST:
        return NIO_NOT_MULTICAST;
    case NET_SCOPE_PRIVATE:
        return NIO_NOT_PRIVATE;
    case NET_SCOPE_PUBLIC:
        break;
    }
    return NIO_NOT_OWN; /* a public address is turned away only as this console's own */
}

/* Connects `c` to the first address of `res` that answers, trying at most four. An address `reach`
 * does not allow is never tried, and is not one of the four; *turned (may be NULL) says how many
 * those were and of which kinds. */
static int connect_list(nio_t *c, const struct addrinfo *res, nio_reach_t reach, nio_turned_t *turned) {
    const struct addrinfo *a;
    int rc = XE_UNREACHABLE, tries = 0, no = 0;
    unsigned why = 0;
    int home = reach == NIO_TO_HOME;
    for (a = res; a && tries < 4; a = a->ai_next) {
        net_addr_t to;
        net_scope_t sc = NET_SCOPE_PUBLIC;
        uint16_t port = 0;
        int known, stood = 0, stood_own = 0, own = 0;
        if ((a->ai_family != AF_INET && a->ai_family != AF_INET6) || !a->ai_addr) continue;
        known = addr_of(a->ai_addr, a->ai_addrlen, &to, &port) == 0;
        if (known) {
#ifdef NIO_SELFTEST
            if (nio_selftest_stand_in && net_scope_of(&to) == NET_SCOPE_LOOPBACK)
                stood = nio_selftest_stand_in(port, &to, &stood_own);
#endif
            sc = net_scope_of(&to);
        }
        /* an address that cannot be read cannot be judged: tried for the saved server only */
        if (reach != NIO_TO_ANY && (!known || !net_hop_allowed(sc, 0, home))) {
            no++;
            why |= known ? not_kind(sc) : NIO_NOT_UNREAD;
            continue;
        }
        tries++;
        rc = connect_addr(c, a->ai_addr, a->ai_addrlen);
        if (rc == 0) {
            /* Whether a public address is this console's own shows only now: both ends of the
             * connection have it. Nothing has been sent yet. */
            if (stood) own = stood_own;
            else if (known && sc == NET_SCOPE_PUBLIC) own = nio_self(c);
            if (reach != NIO_TO_ANY && !net_hop_allowed(sc, own, home)) {
                drop_reset(c);
                no++;
                why |= own ? NIO_NOT_OWN : not_kind(sc);
                rc = XE_UNREACHABLE;
                continue;
            }
            c->home = known && net_scope_home(sc, own);
            break;
        }
        if (rc == XE_CANCELLED) break;
        if (c->fd >= 0) close(c->fd);
        c->fd = -1;
    }
    if (turned) {
        turned->n = no;
        turned->why = why;
    }
    return rc;
}

static nio_t *nio_new(int timeout_ms, const volatile int *cancel) {
    nio_t *c = calloc(1, sizeof *c);
    if (!c) return NULL;
    c->fd = -1;
    c->timeout_ms = timeout_ms > 0 ? timeout_ms : 10000;
    c->cancel = cancel;
    return c;
}

int nio_connect_addrs(nio_t **out, const struct addrinfo *res, int timeout_ms, const volatile int *cancel,
                      nio_reach_t reach, nio_turned_t *turned) {
    nio_t *c;
    int rc;
    *out = NULL;
    if (turned) memset(turned, 0, sizeof *turned);
    c = nio_new(timeout_ms, cancel);
    if (!c) return XE_NOMEM;
    rc = connect_list(c, res, reach, turned);
    if (rc != 0) {
        nio_close(c);
        return rc;
    }
    *out = c;
    return 0;
}

int nio_connect_to(nio_t **out, const char *host, uint16_t port, int timeout_ms, const volatile int *cancel,
                   nio_reach_t reach, nio_turned_t *turned) {
    struct addrinfo hints, *res = NULL;
    char ps[8];
    int rc;
    *out = NULL;
    if (turned) memset(turned, 0, sizeof *turned);
    memset(&hints, 0, sizeof hints);
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = AI_NUMERICSERV;
    snprintf(ps, sizeof ps, "%u", (unsigned)port);
    if (getaddrinfo(host, ps, &hints, &res) != 0 || !res) return XE_UNREACHABLE;
    rc = nio_connect_addrs(out, res, timeout_ms, cancel, reach, turned);
    freeaddrinfo(res);
    return rc;
}

int nio_connect(nio_t **out, const char *host, uint16_t port, int timeout_ms, const volatile int *cancel) {
    return nio_connect_to(out, host, port, timeout_ms, cancel, NIO_TO_ANY, NULL);
}

int nio_home(const nio_t *c) { return c->home; }

int nio_tls(nio_t *c, const char *sni, const char *pin, const nio_t *resume, rfs_cert_t *cert) {
    unsigned char seed[32];
    struct in_addr a4;
    struct in6_addr a6;
    tls_t *t;
    int rc;
    if (c->tls) return XE_BAD_REQUEST;
    t = calloc(1, sizeof *t);
    if (!t) return XE_NOMEM;
    t->px.der = malloc(LEAF_MAX);
    c->tls = t;
    c->tls_err = BR_ERR_OK;
    br_ssl_client_init_full(&t->sc, &t->xm, NULL, 0);
    /* TLS 1.2 only (BearSSL has no 1.3). Servers that insist on the reuse of the control
     * connection's session for data connections need 1.2 anyway. */
    br_ssl_engine_set_versions(&t->sc.eng, BR_TLS12, BR_TLS12);
    t->px.vtable = &PIN_VTABLE;
    t->px.pin = pin;
    br_ssl_engine_set_x509(&t->sc.eng, &t->px.vtable);
    br_ssl_engine_set_buffer(&t->sc.eng, t->iobuf, sizeof t->iobuf, 1);
    arc4random_buf(seed, sizeof seed);
    br_ssl_engine_inject_entropy(&t->sc.eng, seed, sizeof seed);
    memset(seed, 0, sizeof seed);
    if (sni && (inet_pton(AF_INET, sni, &a4) == 1 || inet_pton(AF_INET6, sni, &a6) == 1)) sni = NULL;
    if (resume && resume->tls) {
        br_ssl_session_parameters pp;
        br_ssl_engine_get_session_parameters(&resume->tls->sc.eng, &pp);
        br_ssl_engine_set_session_parameters(&t->sc.eng, &pp);
        memset(&pp, 0, sizeof pp);
    }
    if (!br_ssl_client_reset(&t->sc, sni, resume && resume->tls ? 1 : 0)) return XE_TLS;
    br_sslio_init(&t->ioc, &t->sc.eng, low_read, c, low_write, c);
    c->err = 0;
    /* runs the handshake to its end (the engine can send application data) */
    rc = br_sslio_flush(&t->ioc) == 0 ? 0 : -1;
    if (cert) *cert = t->px.seen;
    free(t->px.der);
    t->px.der = NULL;
    if (rc != 0) {
        c->tls_err = br_ssl_engine_last_error(&t->sc.eng);
        if (t->px.verdict) return t->px.verdict;
        if (c->err == XE_CANCELLED || c->err == XE_TIMEOUT) return c->err;
        return XE_TLS;
    }
    c->resumed = t->px.certs == 0;
    return 0;
}

int nio_tls_public(nio_t *c, const char *sni, rfs_cert_t *cert) {
    unsigned char seed[32];
    struct in_addr a4;
    struct in6_addr a6;
    tls_t *t;
    int rc;
    if (cert) memset(cert, 0, sizeof *cert);
    if (!c || c->tls) return XE_BAD_REQUEST;
    /* The trust store checks a DNS name. An address cannot be checked by a CA and is
     * never treated as if the configured host's pin still applied. */
    if (!sni || !sni[0] || inet_pton(AF_INET, sni, &a4) == 1 || inet_pton(AF_INET6, sni, &a6) == 1)
        return XE_TLS;
    t = calloc(1, sizeof *t);
    if (!t) return XE_NOMEM;
    t->public_x509.px.der = malloc(LEAF_MAX);
    if (!t->public_x509.px.der) {
        free(t);
        return XE_NOMEM;
    }
    c->tls = t;
    c->tls_err = BR_ERR_OK;
    /* Start with the same cipher/profile setup as the PowerShell download path, then
     * replace its X.509 callback with our combined verifier and certificate observer. */
    br_ssl_client_init_full(&t->sc, &t->public_x509.xm, DL_ROOTS, DL_ROOTS_NUM);
    t->public_x509.vtable = &PUBLIC_VTABLE;
    t->public_x509.px.vtable = &PIN_VTABLE;
    br_ssl_engine_set_x509(&t->sc.eng, &t->public_x509.vtable);
    br_ssl_engine_set_versions(&t->sc.eng, BR_TLS12, BR_TLS12);
    {
        time_t now = time(NULL);
        br_x509_minimal_set_time(&t->public_x509.xm, (uint32_t)(now / 86400) + 719528u,
                                 (uint32_t)(now % 86400));
    }
    br_ssl_engine_set_buffer(&t->sc.eng, t->iobuf, sizeof t->iobuf, 1);
    arc4random_buf(seed, sizeof seed);
    br_ssl_engine_inject_entropy(&t->sc.eng, seed, sizeof seed);
    memset(seed, 0, sizeof seed);
    if (!br_ssl_client_reset(&t->sc, sni, 0)) {
        c->tls_err = br_ssl_engine_last_error(&t->sc.eng);
        free(t->public_x509.px.der);
        free(t);
        c->tls = NULL;
        return XE_TLS;
    }
    br_sslio_init(&t->ioc, &t->sc.eng, low_read, c, low_write, c);
    c->err = 0;
    rc = br_sslio_flush(&t->ioc) == 0 ? 0 : -1;
    if (cert) *cert = t->public_x509.px.seen;
    c->tls_err = br_ssl_engine_last_error(&t->sc.eng);
    free(t->public_x509.px.der);
    t->public_x509.px.der = NULL;
    if (rc != 0) {
        if (c->err == XE_CANCELLED || c->err == XE_TIMEOUT) return c->err;
        return XE_TLS;
    }
    return 0;
}

int nio_tls_error(const nio_t *c) { return c ? c->tls_err : 0; }

long nio_read(nio_t *c, void *buf, size_t len) {
    int n;
    if (len > 0x7fffffff) len = 0x7fffffff;
    if (!c->tls) return plain_read(c, buf, len);
    c->err = 0;
    n = br_sslio_read(&c->tls->ioc, buf, len);
    if (n > 0) return n;
    {
        int e = br_ssl_engine_last_error(&c->tls->sc.eng);
        if (e == BR_ERR_OK) return 0; /* the peer's close_notify */
        /* a TCP close without close_notify at a record boundary: the end of an FTPS data stream
         * from servers that do not send one (the FTP reply says whether the transfer was complete) */
        if (c->eof && (e == BR_ERR_IO || c->err == XE_DISCONNECTED)) return 0;
        if (c->err) return c->err;
        return XE_TLS;
    }
}

int nio_write(nio_t *c, const void *buf, size_t len) {
    if (!c->tls) return plain_write(c, buf, len);
    c->err = 0;
    if (br_sslio_write_all(&c->tls->ioc, buf, len) != 0) return c->err ? c->err : XE_TLS;
    return 0;
}

int nio_flush(nio_t *c) {
    if (!c->tls) return 0;
    c->err = 0;
    if (br_sslio_flush(&c->tls->ioc) != 0) return c->err ? c->err : XE_TLS;
    return 0;
}

int nio_shutdown(nio_t *c) {
    int rc = 0;
    if (c->tls) {
        br_ssl_engine_context *e = &c->tls->sc.eng;
        rc = nio_flush(c);
        br_ssl_engine_close(e);
        /* send the close_notify alert; do not wait for the server's */
        while (rc == 0 && (br_ssl_engine_current_state(e) & BR_SSL_SENDREC)) {
            size_t len;
            unsigned char *buf = br_ssl_engine_sendrec_buf(e, &len);
            if ((rc = plain_write(c, buf, len)) != 0) break;
            br_ssl_engine_sendrec_ack(e, len);
        }
    }
    if (c->fd >= 0) (void)shutdown(c->fd, SHUT_WR);
    return rc;
}

void nio_set_timeout(nio_t *c, int timeout_ms) { c->timeout_ms = timeout_ms > 0 ? timeout_ms : 10000; }

int nio_peer(const nio_t *c, char *buf, size_t cap) {
    struct sockaddr_storage ss;
    socklen_t sl = sizeof ss;
    if (getpeername(c->fd, (struct sockaddr *)&ss, &sl) != 0) return -1;
    if (ss.ss_family == AF_INET)
        return inet_ntop(AF_INET, &((struct sockaddr_in *)&ss)->sin_addr, buf, (socklen_t)cap) ? 0 : -1;
    if (ss.ss_family == AF_INET6)
        return inet_ntop(AF_INET6, &((struct sockaddr_in6 *)&ss)->sin6_addr, buf, (socklen_t)cap) ? 0 : -1;
    return -1;
}

int nio_is_tls(const nio_t *c) { return c->tls != NULL; }

int nio_resumed(const nio_t *c) { return c->resumed; }

void nio_close(nio_t *c) {
    if (!c) return;
    if (c->fd >= 0) close(c->fd);
    if (c->tls) {
        free(c->tls->px.der);
        memset(c->tls, 0, sizeof *c->tls); /* session keys */
        free(c->tls);
    }
    free(c);
}

/* ---- pure ---- */

int nio_base64(const uint8_t *in, size_t n, int pad, char *out, size_t cap) {
    static const char t[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t i, o = 0, need = (n + 2) / 3 * 4 + 1;
    if (!pad) need = n / 3 * 4 + (n % 3 ? n % 3 + 1 : 0) + 1;
    if (need > cap) return -1;
    for (i = 0; i + 2 < n; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16 | (uint32_t)in[i + 1] << 8 | in[i + 2];
        out[o++] = t[v >> 18];
        out[o++] = t[(v >> 12) & 63];
        out[o++] = t[(v >> 6) & 63];
        out[o++] = t[v & 63];
    }
    if (n - i == 1) {
        uint32_t v = (uint32_t)in[i] << 16;
        out[o++] = t[v >> 18];
        out[o++] = t[(v >> 12) & 63];
        if (pad) {
            out[o++] = '=';
            out[o++] = '=';
        }
    } else if (n - i == 2) {
        uint32_t v = (uint32_t)in[i] << 16 | (uint32_t)in[i + 1] << 8;
        out[o++] = t[v >> 18];
        out[o++] = t[(v >> 12) & 63];
        out[o++] = t[(v >> 6) & 63];
        if (pad) out[o++] = '=';
    }
    out[o] = '\0';
    return 0;
}

void nio_fingerprint(const uint8_t *der, size_t len, char out[RFS_FP_MAX]) {
    br_sha256_context s;
    uint8_t h[32];
    br_sha256_init(&s);
    br_sha256_update(&s, der, len);
    br_sha256_out(&s, h);
    memcpy(out, "SHA256:", 7);
    (void)nio_base64(h, sizeof h, 0, out + 7, RFS_FP_MAX - 7);
}

/* A DER element at p[0..n): its tag, the start and length of its contents, and where the next one
 * starts. 0 or -1. Lengths are checked against what is left; long forms of up to 4 bytes. */
static int der_next(const uint8_t *p, size_t n, unsigned *tag, size_t *off, size_t *len) {
    size_t l, k, i;
    if (n < 2) return -1;
    *tag = p[0];
    if ((p[0] & 0x1f) == 0x1f) return -1; /* multi-byte tags never occur in what is read here */
    l = p[1];
    k = 2;
    if (l & 0x80) {
        size_t nb = l & 0x7f;
        if (nb == 0 || nb > 4 || n < 2 + nb) return -1;
        l = 0;
        for (i = 0; i < nb; i++) l = l << 8 | p[2 + i];
        k = 2 + nb;
    }
    if (l > n - k) return -1;
    *off = k;
    *len = l;
    return 0;
}

/* The commonName (2.5.4.3) of a Name (SEQUENCE OF SET OF AttributeTypeAndValue), printable bytes only. */
static void name_cn(const uint8_t *p, size_t n, char *out, size_t cap) {
    static const uint8_t cn_oid[] = {0x55, 0x04, 0x03};
    size_t at = 0;
    if (cap) out[0] = '\0';
    while (at < n) {
        unsigned tag;
        size_t off, len, sat = 0;
        const uint8_t *set;
        if (der_next(p + at, n - at, &tag, &off, &len) != 0 || tag != 0x31) return;
        set = p + at + off;
        while (sat < len) {
            unsigned t2, t3, t4;
            size_t o2, l2, o3, l3, o4, l4;
            const uint8_t *atv;
            if (der_next(set + sat, len - sat, &t2, &o2, &l2) != 0 || t2 != 0x30) return;
            atv = set + sat + o2;
            if (der_next(atv, l2, &t3, &o3, &l3) == 0 && t3 == 0x06 && l3 == sizeof cn_oid &&
                memcmp(atv + o3, cn_oid, sizeof cn_oid) == 0 &&
                der_next(atv + o3 + l3, l2 - o3 - l3, &t4, &o4, &l4) == 0 &&
                (t4 == 0x0c || t4 == 0x13 || t4 == 0x16 || t4 == 0x14)) {
                const uint8_t *v = atv + o3 + l3 + o4;
                size_t i, w = 0;
                for (i = 0; i < l4 && w + 1 < cap; i++)
                    if (v[i] >= 0x20 && v[i] != 0x7f) out[w++] = (char)v[i];
                out[w] = '\0';
            }
            sat += o2 + l2;
        }
        at += off + len;
    }
}

static int digits(const uint8_t *p, size_t n, int *out) {
    size_t i;
    int v = 0;
    for (i = 0; i < n; i++) {
        if (p[i] < '0' || p[i] > '9') return -1;
        v = v * 10 + (p[i] - '0');
    }
    *out = v;
    return 0;
}

static int64_t days_from_civil(int64_t y, unsigned m, unsigned d) {
    int64_t era;
    unsigned yoe, doy, doe;
    y -= m <= 2;
    era = (y >= 0 ? y : y - 399) / 400;
    yoe = (unsigned)(y - era * 400);
    doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + (int64_t)doe - 719468;
}

/* UTCTime (YYMMDDHHMMSSZ) or GeneralizedTime (YYYYMMDDHHMMSSZ) -> Unix seconds. */
static int der_time(unsigned tag, const uint8_t *p, size_t n, int64_t *out) {
    int y, mo, d, h, mi, s;
    size_t yl = tag == 0x17 ? 2 : 4;
    if ((tag != 0x17 && tag != 0x18) || n < yl + 10 || p[n - 1] != 'Z') return -1;
    if (digits(p, yl, &y) || digits(p + yl, 2, &mo) || digits(p + yl + 2, 2, &d) || digits(p + yl + 4, 2, &h) ||
        digits(p + yl + 6, 2, &mi) || digits(p + yl + 8, 2, &s))
        return -1;
    if (yl == 2) y += y < 50 ? 2000 : 1900;
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return -1;
    *out = days_from_civil(y, (unsigned)mo, (unsigned)d) * 86400 + h * 3600 + mi * 60 + s;
    return 0;
}

int nio_cert_info(const uint8_t *der, size_t len, char *subject, size_t scap, char *issuer, size_t icap,
                  int64_t *not_after) {
    unsigned tag;
    size_t off, l, at, i;
    const uint8_t *tbs;
    size_t tl;
    if (scap) subject[0] = '\0';
    if (icap) issuer[0] = '\0';
    *not_after = 0;
    /* Certificate ::= SEQUENCE { tbsCertificate SEQUENCE {...}, ... } */
    if (der_next(der, len, &tag, &off, &l) != 0 || tag != 0x30) return -1;
    {
        size_t o2;
        if (der_next(der + off, l, &tag, &o2, &tl) != 0 || tag != 0x30) return -1;
        tbs = der + off + o2;
    }
    at = 0;
    /* [0] version (optional), serialNumber, signature, issuer, validity, subject */
    for (i = 0; i < 6 && at < tl; i++) {
        if (der_next(tbs + at, tl - at, &tag, &off, &l) != 0) return -1;
        if (i == 0 && tag != 0xa0) i++; /* no version field */
        if (i == 3 && tag == 0x30) name_cn(tbs + at + off, l, issuer, icap);
        if (i == 4 && tag == 0x30) {
            unsigned t1, t2;
            size_t o1, l1, o2, l2;
            const uint8_t *v = tbs + at + off;
            if (der_next(v, l, &t1, &o1, &l1) == 0 && der_next(v + o1 + l1, l - o1 - l1, &t2, &o2, &l2) == 0)
                (void)der_time(t2, v + o1 + l1 + o2, l2, not_after);
        }
        if (i == 5 && tag == 0x30) name_cn(tbs + at + off, l, subject, scap);
        at += off + l;
    }
    return 0;
}
