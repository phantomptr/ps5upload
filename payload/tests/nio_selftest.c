/* Host self-test for the pure parts of payload/smb/nio.c: base64, the certificate fingerprint (the
 * desktop app's "SHA256:<base64 no pad>" of the DER, engine remote/host_key.rs), and the names and
 * expiry read from a certificate for the trust prompt; then a fuzz loop over mutated certificates
 * (ASan + UBSan under `make test-payload`).
 *
 * And which addresses a connection may be made to (nio_connect_to, net_scope.h): the rule is
 * applied to every address a name leads to, as it is about to be connected to. Everything here
 * listens on 127.0.0.1; built with NIO_SELFTEST, a listener can stand for a server on the internet
 * or at home (nio_selftest_stand_in). */
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include "bearssl_ssl.h"
#include "nio.h"

static int failures;
#define CHECK(c)                                                                                                     \
    do {                                                                                                             \
        if (!(c)) {                                                                                                  \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);                                             \
            failures++;                                                                                              \
        }                                                                                                            \
    } while (0)

/* Public-CA verification is only meaningful for a DNS name. In particular, redirects to
 * an address literal must not accidentally fall back to trust-on-first-use or skip the
 * hostname check. Connecting to a local listening socket keeps this test off the network. */
static void test_public_requires_hostname(void) {
    int ls = socket(AF_INET, SOCK_STREAM, 0), one = 1, len = sizeof(struct sockaddr_in);
    struct sockaddr_in sa;
    nio_t *c = NULL;
    rfs_cert_t cert;
    CHECK(ls >= 0);
    if (ls < 0) return;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    sa.sin_port = 0;
    (void)setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    CHECK(bind(ls, (struct sockaddr *)&sa, sizeof sa) == 0);
    CHECK(listen(ls, 2) == 0);
    CHECK(getsockname(ls, (struct sockaddr *)&sa, (socklen_t *)&len) == 0);
    CHECK(nio_connect(&c, "127.0.0.1", ntohs(sa.sin_port), 2000, NULL) == 0);
    if (c) {
        memset(&cert, 0xa5, sizeof cert);
        CHECK(nio_tls_public(c, "127.0.0.1", &cert) == XE_TLS);
        CHECK(nio_tls_error(c) == 0); /* refused before any TLS handshake */
        CHECK(cert.fingerprint[0] == '\0');
        nio_close(c);
    }
    close(ls);
    CHECK(nio_tls_public(NULL, "example.com", NULL) == XE_BAD_REQUEST);
    CHECK(nio_tls_error(NULL) == 0);
}

/* openssl req -x509 -newkey ec (P-256) -subj "/O=Test/CN=nas.local" -days 3650 -set_serial 7 */
static const unsigned char CERT[] = {
    0x30, 0x82, 0x01, 0x87, 0x30, 0x82, 0x01, 0x2e, 0xa0, 0x03, 0x02, 0x01, 0x02, 0x02, 0x01, 0x07,
    0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02, 0x30, 0x23, 0x31, 0x0d,
    0x30, 0x0b, 0x06, 0x03, 0x55, 0x04, 0x0a, 0x0c, 0x04, 0x54, 0x65, 0x73, 0x74, 0x31, 0x12, 0x30,
    0x10, 0x06, 0x03, 0x55, 0x04, 0x03, 0x0c, 0x09, 0x6e, 0x61, 0x73, 0x2e, 0x6c, 0x6f, 0x63, 0x61,
    0x6c, 0x30, 0x1e, 0x17, 0x0d, 0x32, 0x36, 0x31, 0x32, 0x30, 0x33, 0x30, 0x39, 0x31, 0x30, 0x31,
    0x33, 0x5a, 0x17, 0x0d, 0x33, 0x36, 0x31, 0x31, 0x33, 0x30, 0x30, 0x39, 0x31, 0x30, 0x31, 0x33,
    0x5a, 0x30, 0x23, 0x31, 0x0d, 0x30, 0x0b, 0x06, 0x03, 0x55, 0x04, 0x0a, 0x0c, 0x04, 0x54, 0x65,
    0x73, 0x74, 0x31, 0x12, 0x30, 0x10, 0x06, 0x03, 0x55, 0x04, 0x03, 0x0c, 0x09, 0x6e, 0x61, 0x73,
    0x2e, 0x6c, 0x6f, 0x63, 0x61, 0x6c, 0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce,
    0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
    0x04, 0xa9, 0xc4, 0x63, 0x9b, 0x10, 0xa7, 0xe6, 0x7f, 0xdc, 0xf3, 0x7d, 0x93, 0x75, 0xcf, 0xda,
    0x8a, 0x3c, 0xd7, 0x69, 0x06, 0x0b, 0x26, 0x8e, 0x88, 0xf3, 0x9f, 0x5d, 0xd2, 0xab, 0x1f, 0x42,
    0xfa, 0x11, 0xc7, 0x3a, 0xca, 0x65, 0x65, 0x7d, 0x65, 0xa2, 0xbf, 0x93, 0xbd, 0xfa, 0xec, 0xfa,
    0x14, 0x8a, 0xaa, 0x0d, 0xc2, 0x84, 0xd8, 0x7f, 0xa2, 0x68, 0x74, 0x7b, 0xdc, 0x35, 0xd2, 0x35,
    0xce, 0xa3, 0x53, 0x30, 0x51, 0x30, 0x1d, 0x06, 0x03, 0x55, 0x1d, 0x0e, 0x04, 0x16, 0x04, 0x14,
    0xcc, 0x41, 0x88, 0x85, 0x28, 0x3c, 0x8c, 0x29, 0xdb, 0xc5, 0x2b, 0xa6, 0x7f, 0x02, 0x51, 0xdc,
    0xd6, 0x22, 0xe4, 0xcf, 0x30, 0x1f, 0x06, 0x03, 0x55, 0x1d, 0x23, 0x04, 0x18, 0x30, 0x16, 0x80,
    0x14, 0xcc, 0x41, 0x88, 0x85, 0x28, 0x3c, 0x8c, 0x29, 0xdb, 0xc5, 0x2b, 0xa6, 0x7f, 0x02, 0x51,
    0xdc, 0xd6, 0x22, 0xe4, 0xcf, 0x30, 0x0f, 0x06, 0x03, 0x55, 0x1d, 0x13, 0x01, 0x01, 0xff, 0x04,
    0x05, 0x30, 0x03, 0x01, 0x01, 0xff, 0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04,
    0x03, 0x02, 0x03, 0x47, 0x00, 0x30, 0x44, 0x02, 0x1f, 0x5f, 0x24, 0x2a, 0xf1, 0x11, 0x94, 0xb4,
    0xda, 0x85, 0x25, 0x1d, 0x3c, 0x5c, 0xfe, 0xda, 0x90, 0xef, 0xe1, 0xb6, 0xb8, 0x0b, 0xf2, 0x94,
    0x64, 0x15, 0xe8, 0xd6, 0xc2, 0x62, 0x61, 0xf1, 0x02, 0x21, 0x00, 0xf3, 0x12, 0xdd, 0x2e, 0x8b,
    0x13, 0x1b, 0x0f, 0x87, 0xcf, 0x19, 0xff, 0x0c, 0x1c, 0x19, 0x4e, 0xdc, 0x57, 0xaf, 0x32, 0x47,
    0x29, 0x46, 0x9b, 0x95, 0xec, 0xd0, 0x54, 0xc7, 0x69, 0x2d, 0xda,
};

/* A disposable self-signed P-256 certificate for redirect.test, plus its private scalar.
 * It is a fixture only: nio_tls_public must reject it even though the leaf name matches. */
static const unsigned char SELF_SIGNED_CERT[] = {
    0x30, 0x82, 0x01, 0xa4, 0x30, 0x82, 0x01, 0x4a, 0xa0, 0x03, 0x02, 0x01,
    0x02, 0x02, 0x01, 0x09, 0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce,
    0x3d, 0x04, 0x03, 0x02, 0x30, 0x31, 0x31, 0x17, 0x30, 0x15, 0x06, 0x03,
    0x55, 0x04, 0x0a, 0x0c, 0x0e, 0x50, 0x53, 0x35, 0x55, 0x70, 0x6c, 0x6f,
    0x61, 0x64, 0x20, 0x54, 0x65, 0x73, 0x74, 0x31, 0x16, 0x30, 0x14, 0x06,
    0x03, 0x55, 0x04, 0x03, 0x0c, 0x0d, 0x72, 0x65, 0x64, 0x69, 0x72, 0x65,
    0x63, 0x74, 0x2e, 0x74, 0x65, 0x73, 0x74, 0x30, 0x1e, 0x17, 0x0d, 0x32,
    0x36, 0x31, 0x32, 0x32, 0x36, 0x31, 0x39, 0x33, 0x35, 0x35, 0x37, 0x5a,
    0x17, 0x0d, 0x33, 0x36, 0x31, 0x32, 0x32, 0x33, 0x31, 0x39, 0x33, 0x35,
    0x35, 0x37, 0x5a, 0x30, 0x31, 0x31, 0x17, 0x30, 0x15, 0x06, 0x03, 0x55,
    0x04, 0x0a, 0x0c, 0x0e, 0x50, 0x53, 0x35, 0x55, 0x70, 0x6c, 0x6f, 0x61,
    0x64, 0x20, 0x54, 0x65, 0x73, 0x74, 0x31, 0x16, 0x30, 0x14, 0x06, 0x03,
    0x55, 0x04, 0x03, 0x0c, 0x0d, 0x72, 0x65, 0x64, 0x69, 0x72, 0x65, 0x63,
    0x74, 0x2e, 0x74, 0x65, 0x73, 0x74, 0x30, 0x59, 0x30, 0x13, 0x06, 0x07,
    0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48,
    0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04, 0xed, 0x62, 0xdf,
    0x19, 0x8c, 0x46, 0x8d, 0x40, 0x65, 0xdb, 0x3a, 0x80, 0x77, 0xf9, 0x93,
    0x08, 0x36, 0xac, 0xf0, 0xc1, 0xfa, 0x73, 0xd0, 0x50, 0xf2, 0xf9, 0x27,
    0x90, 0x49, 0xba, 0xb2, 0x63, 0xc0, 0xb0, 0x9e, 0x4d, 0xb8, 0xce, 0xd3,
    0x4a, 0xb5, 0x26, 0xc1, 0xfd, 0x5f, 0xc7, 0xb4, 0x9a, 0xea, 0x9d, 0x26,
    0x94, 0xa4, 0x83, 0xa9, 0xae, 0x54, 0x1a, 0x7f, 0x50, 0x04, 0xd2, 0x5d,
    0xe6, 0xa3, 0x53, 0x30, 0x51, 0x30, 0x1d, 0x06, 0x03, 0x55, 0x1d, 0x0e,
    0x04, 0x16, 0x04, 0x14, 0xeb, 0x30, 0x53, 0x32, 0x22, 0x18, 0x90, 0x62,
    0x00, 0x90, 0x43, 0x98, 0xb6, 0xca, 0xbe, 0x68, 0x5f, 0xff, 0x71, 0x13,
    0x30, 0x1f, 0x06, 0x03, 0x55, 0x1d, 0x23, 0x04, 0x18, 0x30, 0x16, 0x80,
    0x14, 0xeb, 0x30, 0x53, 0x32, 0x22, 0x18, 0x90, 0x62, 0x00, 0x90, 0x43,
    0x98, 0xb6, 0xca, 0xbe, 0x68, 0x5f, 0xff, 0x71, 0x13, 0x30, 0x0f, 0x06,
    0x03, 0x55, 0x1d, 0x13, 0x01, 0x01, 0xff, 0x04, 0x05, 0x30, 0x03, 0x01,
    0x01, 0xff, 0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04,
    0x03, 0x02, 0x03, 0x48, 0x00, 0x30, 0x45, 0x02, 0x21, 0x00, 0xeb, 0xbb,
    0x44, 0x0f, 0xdd, 0xec, 0x8e, 0x44, 0xd8, 0xff, 0x79, 0xbd, 0x0c, 0x8a,
    0x74, 0x4b, 0x92, 0x23, 0xdd, 0x27, 0x25, 0x55, 0x10, 0x1b, 0x73, 0x2b,
    0xa4, 0x35, 0x75, 0x85, 0x5e, 0x57, 0x02, 0x20, 0x0f, 0x8f, 0xf3, 0xc7,
    0x3a, 0xdf, 0x3a, 0x1d, 0xca, 0x9f, 0x0f, 0x2b, 0x3d, 0x5e, 0x5d, 0xa7,
    0xe5, 0x3b, 0xb2, 0xb8, 0xfc, 0x84, 0x5f, 0x3c, 0x7e, 0x5a, 0x77, 0xe2,
    0x66, 0x80, 0x69, 0x7c,
};

static const unsigned char SELF_SIGNED_KEY[] = {
    0x73, 0x71, 0x2e, 0x0e, 0x09, 0xac, 0x6e, 0x53, 0x7b, 0xdc, 0x30, 0x81,
    0xc6, 0x5d, 0xba, 0x0e, 0x83, 0x6c, 0x81, 0x8a, 0x8c, 0x57, 0x4b, 0x55,
    0x27, 0x87, 0xc0, 0x61, 0x45, 0x3f, 0x07, 0x3d,
};

typedef struct {
    int listener;
    int accepted;
} self_signed_server;

static int test_sock_read(void *ctx, unsigned char *buf, size_t len) {
    int fd = *(int *)ctx;
    ssize_t n = recv(fd, buf, len, 0);
    return n <= 0 ? -1 : (int)n;
}

static int test_sock_write(void *ctx, const unsigned char *buf, size_t len) {
    int fd = *(int *)ctx;
    ssize_t n = send(fd, buf, len, 0);
    return n <= 0 ? -1 : (int)n;
}

static void *serve_self_signed(void *arg) {
    self_signed_server *s = arg;
    br_ssl_server_context sc;
    br_sslio_context ioc;
    br_x509_certificate chain = {(unsigned char *)SELF_SIGNED_CERT, sizeof SELF_SIGNED_CERT};
    br_ec_private_key key = {BR_EC_secp256r1, (unsigned char *)SELF_SIGNED_KEY, sizeof SELF_SIGNED_KEY};
    unsigned char iobuf[BR_SSL_BUFSIZE_BIDI], seed[32];
    int fd = accept(s->listener, NULL, NULL);
    if (fd < 0) return NULL;
    s->accepted = 1;
    memset(seed, 0x5a, sizeof seed);
    br_ssl_server_init_full_ec(&sc, &chain, 1, BR_KEYTYPE_EC, &key);
    br_ssl_engine_set_buffer(&sc.eng, iobuf, sizeof iobuf, 1);
    br_ssl_engine_inject_entropy(&sc.eng, seed, sizeof seed);
    memset(seed, 0, sizeof seed);
    if (br_ssl_server_reset(&sc)) {
        br_sslio_init(&ioc, &sc.eng, test_sock_read, &fd, test_sock_write, &fd);
        (void)br_sslio_flush(&ioc); /* the client refuses the certificate during this handshake */
    }
    close(fd);
    return NULL;
}

/* Unlike the address-literal precheck, this drives a real local TLS handshake. The leaf
 * names redirect.test but has no path to a Mozilla root, so it must be refused while the
 * diagnostic observer still sees the leaf. */
static void test_public_rejects_self_signed(void) {
    int ls = socket(AF_INET, SOCK_STREAM, 0), one = 1, len = sizeof(struct sockaddr_in);
    struct sockaddr_in sa;
    self_signed_server srv;
    pthread_t tid;
    nio_t *c = NULL;
    int started;
    CHECK(ls >= 0);
    if (ls < 0) return;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    sa.sin_port = 0;
    (void)setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    CHECK(bind(ls, (struct sockaddr *)&sa, sizeof sa) == 0);
    CHECK(listen(ls, 1) == 0);
    CHECK(getsockname(ls, (struct sockaddr *)&sa, (socklen_t *)&len) == 0);
    srv.listener = ls;
    srv.accepted = 0;
    started = pthread_create(&tid, NULL, serve_self_signed, &srv) == 0;
    CHECK(started);
    if (started) {
        CHECK(nio_connect(&c, "127.0.0.1", ntohs(sa.sin_port), 2000, NULL) == 0);
        if (c) {
            rfs_cert_t cert;
            memset(&cert, 0xa5, sizeof cert);
            CHECK(nio_tls_public(c, "redirect.test", &cert) == XE_TLS);
            CHECK(nio_tls_error(c) != 0);
            CHECK(!strncmp(cert.fingerprint, "SHA256:", 7));
            nio_close(c);
        }
        CHECK(pthread_join(tid, NULL) == 0);
        CHECK(srv.accepted);
    }
    close(ls);
}

/* ---- where a connection may be made to ---- */

/* A listener on 127.0.0.1 (a port the system picks): its descriptor, or -1. */
static int listen_local(uint16_t *port) {
    struct sockaddr_in sa;
    socklen_t len = sizeof sa;
    int one = 1, ls = socket(AF_INET, SOCK_STREAM, 0);
    if (ls < 0) return -1;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    (void)setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    if (bind(ls, (struct sockaddr *)&sa, sizeof sa) != 0 || listen(ls, 8) != 0 ||
        getsockname(ls, (struct sockaddr *)&sa, &len) != 0 || fcntl(ls, F_SETFL, O_NONBLOCK) != 0) {
        close(ls);
        return -1;
    }
    *port = ntohs(sa.sin_port);
    return ls;
}

/* A connection waiting on the listener, taken off it: its descriptor, or -1 when there is none.
 * One that was made is there by the time connect() returned, so nothing is waited for. */
static int waiting(int ls) { return accept(ls, NULL, NULL); }

/* The listeners that stand for another address, by port (0: unused). */
static struct {
    uint16_t port;
    const char *as;
    int own;
} g_stand[4];

static int stand_in(uint16_t port, net_addr_t *as, int *own) {
    size_t i;
    for (i = 0; i < sizeof g_stand / sizeof g_stand[0]; i++) {
        if (!g_stand[i].port || g_stand[i].port != port) continue;
        memset(as, 0, sizeof *as);
        if (strchr(g_stand[i].as, ':')) {
            as->v6 = 1;
            if (inet_pton(AF_INET6, g_stand[i].as, as->a) != 1) return 0;
        } else if (inet_pton(AF_INET, g_stand[i].as, as->a) != 1) {
            return 0;
        }
        *own = g_stand[i].own;
        return 1;
    }
    return 0;
}

/* A resolver's answer of two IPv4 addresses on 127.0.0.1, in this order. */
static void two_addresses(struct addrinfo ai[2], struct sockaddr_in sa[2], uint16_t first, uint16_t second) {
    int i;
    memset(ai, 0, 2 * sizeof ai[0]);
    memset(sa, 0, 2 * sizeof sa[0]);
    for (i = 0; i < 2; i++) {
        sa[i].sin_family = AF_INET;
        sa[i].sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        sa[i].sin_port = htons(i == 0 ? first : second);
        ai[i].ai_family = AF_INET;
        ai[i].ai_socktype = SOCK_STREAM;
        ai[i].ai_addr = (struct sockaddr *)&sa[i];
        ai[i].ai_addrlen = sizeof sa[i];
    }
    ai[0].ai_next = &ai[1];
}

static void test_reach(void) {
    static const char *const loopback_names[] = {"127.0.0.1", "localhost", "127.1", "2130706433", "0x7f.0.0.1",
                                                 "::ffff:127.0.0.1"};
    uint16_t lp = 0, pub = 0, nas = 0, mine = 0, gone = 0;
    int ll = listen_local(&lp), lpub = listen_local(&pub), lnas = listen_local(&nas), lmine = listen_local(&mine);
    int lgone = listen_local(&gone), fd, rc;
    nio_turned_t turned = {-1, 0};
    nio_t *c = NULL;
    size_t i;
    CHECK(ll >= 0 && lpub >= 0 && lnas >= 0 && lmine >= 0 && lgone >= 0);
    if (ll < 0 || lpub < 0 || lnas < 0 || lmine < 0 || lgone < 0) return;
    close(lgone); /* a server that does not answer: its port refuses at once */
    g_stand[0].port = pub;
    g_stand[0].as = "203.0.113.9"; /* a server on the internet */
    g_stand[1].port = nas;
    g_stand[1].as = "192.168.1.20"; /* a NAS at home */
    g_stand[2].port = mine;
    g_stand[2].as = "198.51.100.7"; /* the console's own address on the internet */
    g_stand[2].own = 1;
    g_stand[3].port = gone;
    g_stand[3].as = "203.0.113.10";
    nio_selftest_stand_in = stand_in;

    /* The saved server itself is not judged: it is the address the person typed. */
    CHECK(nio_connect(&c, "127.0.0.1", lp, 2000, NULL) == 0);
    if (c) {
        CHECK(nio_home(c) == 1); /* loopback is at home */
        CHECK(nio_self(c) == 1); /* both ends are 127.0.0.1 */
        nio_close(c);
        c = NULL;
    }
    fd = waiting(ll);
    CHECK(fd >= 0);
    if (fd >= 0) close(fd);

    /* A redirect never leads to loopback, from a server at home or on the internet, however the
     * address is written and whatever name leads to it. No connection is even started. */
    for (i = 0; i < sizeof loopback_names / sizeof loopback_names[0]; i++) {
        nio_reach_t reach;
        for (reach = NIO_TO_PUBLIC; reach <= NIO_TO_HOME; reach++) {
            turned.n = -1;
            rc = nio_connect_to(&c, loopback_names[i], lp, 2000, NULL, reach, &turned);
            if (rc == 0 || c) fprintf(stderr, "  connected to %s as a redirect (reach %d)\n", loopback_names[i], (int)reach);
            CHECK(rc != 0 && c == NULL);
            if (c) {
                nio_close(c);
                c = NULL;
            }
            fd = waiting(ll);
            CHECK(fd < 0);
            if (fd >= 0) close(fd);
        }
    }
    /* where the name did resolve, the rule is what turned it away */
    turned.n = -1;
    CHECK(nio_connect_to(&c, "127.0.0.1", lp, 2000, NULL, NIO_TO_HOME, &turned) == XE_UNREACHABLE && turned.n == 1);
    CHECK(turned.why == NIO_NOT_LOOPBACK); /* and the log is told which kind of address it was */
    turned.n = -1;
    CHECK(nio_connect_to(&c, "localhost", lp, 2000, NULL, NIO_TO_PUBLIC, &turned) == XE_UNREACHABLE && turned.n >= 1);

    /* A server on the internet: reached from either kind of server, and it is not at home. */
    CHECK(nio_connect_to(&c, "127.0.0.1", pub, 2000, NULL, NIO_TO_PUBLIC, &turned) == 0 && turned.n == 0);
    if (c) {
        CHECK(nio_home(c) == 0);
        nio_close(c);
        c = NULL;
    }
    CHECK(nio_connect_to(&c, "127.0.0.1", pub, 2000, NULL, NIO_TO_HOME, &turned) == 0 && turned.n == 0);
    if (c) nio_close(c);
    c = NULL;
    while ((fd = waiting(lpub)) >= 0) close(fd);

    /* A NAS at home: only from a server at home. */
    CHECK(nio_connect_to(&c, "127.0.0.1", nas, 2000, NULL, NIO_TO_PUBLIC, &turned) == XE_UNREACHABLE && turned.n == 1);
    CHECK(turned.why == NIO_NOT_PRIVATE);
    CHECK(c == NULL);
    fd = waiting(lnas);
    CHECK(fd < 0);
    if (fd >= 0) close(fd);
    CHECK(nio_connect_to(&c, "127.0.0.1", nas, 2000, NULL, NIO_TO_HOME, &turned) == 0 && turned.n == 0);
    if (c) {
        CHECK(nio_home(c) == 1);
        nio_close(c);
        c = NULL;
    }
    fd = waiting(lnas);
    CHECK(fd >= 0);
    if (fd >= 0) close(fd);

    /* The console's own address on the internet. That it is the console's own shows only once the
     * connection is made (both ends have it): it is dropped at once with nothing sent, by a reset
     * (to the console's loader, an ordinary close would mean "that was all of it"). */
    CHECK(nio_connect_to(&c, "127.0.0.1", mine, 2000, NULL, NIO_TO_PUBLIC, &turned) == XE_UNREACHABLE && turned.n == 1);
    CHECK(turned.why == NIO_NOT_OWN);
    CHECK(c == NULL);
    fd = waiting(lmine);
    if (fd >= 0) { /* the system may also have thrown the reset connection away before it was taken */
        char b[8];
        struct pollfd pf = {fd, POLLIN, 0};
        ssize_t n = -1;
        errno = 0;
        if (poll(&pf, 1, 2000) > 0) n = recv(fd, b, sizeof b, 0);
        CHECK(n < 0 && errno == ECONNRESET); /* never a byte, and not an ordinary end */
        close(fd);
    }
    CHECK(nio_connect_to(&c, "127.0.0.1", mine, 2000, NULL, NIO_TO_HOME, &turned) == 0);
    if (c) {
        CHECK(nio_home(c) == 1); /* the console's own address is at home */
        nio_close(c);
        c = NULL;
    }
    while ((fd = waiting(lmine)) >= 0) close(fd);

    /* A name with a public and a loopback address, in both orders: the public one is connected to,
     * the loopback one never is. */
    {
        struct addrinfo ai[2];
        struct sockaddr_in sa[2];
        two_addresses(ai, sa, pub, lp);
        CHECK(nio_connect_addrs(&c, ai, 2000, NULL, NIO_TO_PUBLIC, &turned) == 0 && turned.n == 0);
        if (c) nio_close(c);
        c = NULL;
        two_addresses(ai, sa, lp, pub);
        CHECK(nio_connect_addrs(&c, ai, 2000, NULL, NIO_TO_PUBLIC, &turned) == 0 && turned.n == 1);
        if (c) nio_close(c);
        c = NULL;
        fd = waiting(ll);
        CHECK(fd < 0);
        if (fd >= 0) close(fd);
        while ((fd = waiting(lpub)) >= 0) close(fd);
        /* its public address does not answer: the loopback one is still not tried instead */
        two_addresses(ai, sa, gone, lp);
        CHECK(nio_connect_addrs(&c, ai, 2000, NULL, NIO_TO_PUBLIC, &turned) != 0 && turned.n == 1);
        CHECK(c == NULL);
        two_addresses(ai, sa, gone, lp);
        CHECK(nio_connect_addrs(&c, ai, 2000, NULL, NIO_TO_HOME, &turned) != 0 && turned.n == 1);
        CHECK(c == NULL);
        fd = waiting(ll);
        CHECK(fd < 0);
        if (fd >= 0) close(fd);
        /* a public and a home address, from a server on the internet: the home one is left alone */
        two_addresses(ai, sa, gone, nas);
        CHECK(nio_connect_addrs(&c, ai, 2000, NULL, NIO_TO_PUBLIC, &turned) != 0 && turned.n == 1);
        CHECK(turned.why == NIO_NOT_PRIVATE);
        /* both kinds at once are both named */
        two_addresses(ai, sa, lp, nas);
        CHECK(nio_connect_addrs(&c, ai, 2000, NULL, NIO_TO_PUBLIC, &turned) != 0 && turned.n == 2);
        CHECK(turned.why == (NIO_NOT_LOOPBACK | NIO_NOT_PRIVATE));
        CHECK(c == NULL);
        fd = waiting(lnas);
        CHECK(fd < 0);
        if (fd >= 0) close(fd);
        /* the saved server: every address is tried, as before */
        two_addresses(ai, sa, gone, lp);
        CHECK(nio_connect_addrs(&c, ai, 2000, NULL, NIO_TO_ANY, &turned) == 0 && turned.n == 0 && turned.why == 0);
        if (c) nio_close(c);
        c = NULL;
        fd = waiting(ll);
        CHECK(fd >= 0);
        if (fd >= 0) close(fd);
    }
    nio_selftest_stand_in = NULL;
    memset(g_stand, 0, sizeof g_stand);
    close(ll);
    close(lpub);
    close(lnas);
    close(lmine);
}

int main(void) {
    char out[RFS_FP_MAX], b64[64], subj[128], iss[128];
    int64_t na;
    unsigned char buf[sizeof CERT];
    unsigned long long rng = 0x2545f4914f6cdd1dull;
    int k;
    nio_fingerprint((const unsigned char *)"", 0, out);
    CHECK(!strcmp(out, "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU")); /* the engine's own vector */
    nio_fingerprint(CERT, sizeof CERT, out);
    CHECK(!strcmp(out, "SHA256:MQlOfQ7wOG0HMMhvSRdQo94VF0Ld491FSZNioMMzICM")); /* openssl dgst -sha256 -binary | base64 */
    CHECK(nio_base64((const unsigned char *)"user:pw", 7, 1, b64, sizeof b64) == 0 && !strcmp(b64, "dXNlcjpwdw=="));
    CHECK(nio_base64((const unsigned char *)"ab", 2, 0, b64, sizeof b64) == 0 && !strcmp(b64, "YWI"));
    CHECK(nio_base64((const unsigned char *)"abc", 3, 1, b64, 4) == -1);
    CHECK(nio_cert_info(CERT, sizeof CERT, subj, sizeof subj, iss, sizeof iss, &na) == 0);
    CHECK(!strcmp(subj, "nas.local") && !strcmp(iss, "nas.local") && na == 2111649013ll);
    CHECK(nio_cert_info(CERT, 10, subj, sizeof subj, iss, sizeof iss, &na) == -1 && !subj[0] && na == 0);
    test_public_requires_hostname();
    test_public_rejects_self_signed();
    test_reach();
    for (k = 0; k < 200000 && !failures; k++) {
        size_t n = sizeof CERT, i;
        memcpy(buf, CERT, n);
        for (i = 0; i < 1 + (size_t)(k % 8); i++) {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            buf[(rng >> 8) % n] = (unsigned char)(rng >> 32);
        }
        if (k % 5 == 0) n = (size_t)((rng >> 20) % n);
        (void)nio_cert_info(buf, n, subj, sizeof subj, iss, sizeof iss, &na);
        CHECK(strlen(subj) < sizeof subj && strlen(iss) < sizeof iss);
    }
    if (failures) {
        fprintf(stderr, "nio selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("nio selftest: ok\n");
    return 0;
}
