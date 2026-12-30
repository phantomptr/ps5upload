/* Host self-test of the rule for where a WebDAV redirect may send the share daemon
 * (payload/smb/net_scope.h): every class of address, a saved server at home and one on the
 * internet, IPv6 addresses that carry an IPv4 one, and a name that leads to several addresses.
 * Pure: no socket is opened. */
#include <arpa/inet.h>
#include <stdio.h>
#include <string.h>

#include "net_scope.h"

static int g_checks, g_fail;

#define CHECK(c)                                                         \
    do {                                                                 \
        g_checks++;                                                      \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            g_fail++;                                                    \
        }                                                                \
    } while (0)

static net_addr_t addr(const char *text) {
    net_addr_t a;
    memset(&a, 0, sizeof a);
    if (strchr(text, ':')) {
        a.v6 = 1;
        if (inet_pton(AF_INET6, text, a.a) != 1) {
            fprintf(stderr, "FAIL: not an IPv6 address in the test: %s\n", text);
            g_fail++;
        }
    } else if (inet_pton(AF_INET, text, a.a) != 1) {
        fprintf(stderr, "FAIL: not an IPv4 address in the test: %s\n", text);
        g_fail++;
    }
    return a;
}

static void scope_is(const char *text, net_scope_t want) {
    net_addr_t a = addr(text);
    net_scope_t got = net_scope_of(&a);
    g_checks++;
    if (got != want) {
        fprintf(stderr, "FAIL: %s is scope %d, want %d\n", text, (int)got, (int)want);
        g_fail++;
    }
}

/* What a redirect that leaves the saved server may reach, by where the request has been. */
static void hop(const char *text, int from_home, int from_internet) {
    net_addr_t a = addr(text);
    net_scope_t s = net_scope_of(&a);
    g_checks += 2;
    if (net_hop_allowed(s, 0, 1) != from_home) {
        fprintf(stderr, "FAIL: %s from a server at home: %d, want %d\n", text, !from_home, from_home);
        g_fail++;
    }
    if (net_hop_allowed(s, 0, 0) != from_internet) {
        fprintf(stderr, "FAIL: %s from a server on the internet: %d, want %d\n", text, !from_internet, from_internet);
        g_fail++;
    }
}

static void test_scopes(void) {
    /* loopback: 127.0.0.0/8, ::1 */
    scope_is("127.0.0.1", NET_SCOPE_LOOPBACK);
    scope_is("127.0.0.0", NET_SCOPE_LOOPBACK);
    scope_is("127.255.255.255", NET_SCOPE_LOOPBACK);
    scope_is("127.1.2.3", NET_SCOPE_LOOPBACK);
    scope_is("::1", NET_SCOPE_LOOPBACK);
    scope_is("126.255.255.255", NET_SCOPE_PUBLIC);
    scope_is("128.0.0.0", NET_SCOPE_PUBLIC);
    /* unspecified: 0.0.0.0 (all of 0/8), :: */
    scope_is("0.0.0.0", NET_SCOPE_UNSPEC);
    scope_is("0.255.255.255", NET_SCOPE_UNSPEC);
    scope_is("::", NET_SCOPE_UNSPEC);
    scope_is("1.0.0.0", NET_SCOPE_PUBLIC);
    /* link-local: 169.254.0.0/16, fe80::/10 */
    scope_is("169.254.0.0", NET_SCOPE_LINKLOCAL);
    scope_is("169.254.169.254", NET_SCOPE_LINKLOCAL);
    scope_is("169.254.255.255", NET_SCOPE_LINKLOCAL);
    scope_is("169.253.255.255", NET_SCOPE_PUBLIC);
    scope_is("169.255.0.0", NET_SCOPE_PUBLIC);
    scope_is("fe80::1", NET_SCOPE_LINKLOCAL);
    scope_is("febf:ffff::1", NET_SCOPE_LINKLOCAL);
    scope_is("fe7f::1", NET_SCOPE_PUBLIC);
    /* multicast and broadcast */
    scope_is("224.0.0.1", NET_SCOPE_MULTICAST);
    scope_is("239.255.255.250", NET_SCOPE_MULTICAST);
    scope_is("240.0.0.1", NET_SCOPE_MULTICAST);
    scope_is("255.255.255.255", NET_SCOPE_MULTICAST);
    scope_is("223.255.255.255", NET_SCOPE_PUBLIC);
    scope_is("ff02::1", NET_SCOPE_MULTICAST);
    scope_is("ff0e::1", NET_SCOPE_MULTICAST);
    /* private: 10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7 */
    scope_is("10.0.0.0", NET_SCOPE_PRIVATE);
    scope_is("10.255.255.255", NET_SCOPE_PRIVATE);
    scope_is("9.255.255.255", NET_SCOPE_PUBLIC);
    scope_is("11.0.0.0", NET_SCOPE_PUBLIC);
    scope_is("172.16.0.0", NET_SCOPE_PRIVATE);
    scope_is("172.31.255.255", NET_SCOPE_PRIVATE);
    scope_is("172.15.255.255", NET_SCOPE_PUBLIC);
    scope_is("172.32.0.0", NET_SCOPE_PUBLIC);
    scope_is("192.168.0.0", NET_SCOPE_PRIVATE);
    scope_is("192.168.255.255", NET_SCOPE_PRIVATE);
    scope_is("192.167.255.255", NET_SCOPE_PUBLIC);
    scope_is("192.169.0.0", NET_SCOPE_PUBLIC);
    scope_is("100.64.0.0", NET_SCOPE_PRIVATE);
    scope_is("100.127.255.255", NET_SCOPE_PRIVATE);
    scope_is("100.63.255.255", NET_SCOPE_PUBLIC);
    scope_is("100.128.0.0", NET_SCOPE_PUBLIC);
    scope_is("192.0.0.1", NET_SCOPE_PRIVATE);
    scope_is("fc00::1", NET_SCOPE_PRIVATE);
    scope_is("fdff:ffff::1", NET_SCOPE_PRIVATE);
    scope_is("fec0::1", NET_SCOPE_PRIVATE);
    scope_is("fbff::1", NET_SCOPE_PUBLIC);
    scope_is("64:ff9b:1::1", NET_SCOPE_PRIVATE);
    /* public */
    scope_is("8.8.8.8", NET_SCOPE_PUBLIC);
    scope_is("203.0.113.9", NET_SCOPE_PUBLIC);
    scope_is("198.18.0.1", NET_SCOPE_PUBLIC); /* what a router's own name service may answer with */
    scope_is("2001:4860:4860::8888", NET_SCOPE_PUBLIC);
    scope_is("2606:4700::1111", NET_SCOPE_PUBLIC);
}

/* An IPv6 address that is, or leads to, an IPv4 one is judged as that one. */
static void test_ipv4_in_ipv6(void) {
    net_addr_t a, b;
    uint8_t v4[4];
    scope_is("::ffff:127.0.0.1", NET_SCOPE_LOOPBACK);
    scope_is("::ffff:7f00:1", NET_SCOPE_LOOPBACK);
    scope_is("::ffff:0.0.0.0", NET_SCOPE_UNSPEC);
    scope_is("::ffff:169.254.1.1", NET_SCOPE_LINKLOCAL);
    scope_is("::ffff:224.0.0.1", NET_SCOPE_MULTICAST);
    scope_is("::ffff:255.255.255.255", NET_SCOPE_MULTICAST);
    scope_is("::ffff:10.1.2.3", NET_SCOPE_PRIVATE);
    scope_is("::ffff:172.16.0.1", NET_SCOPE_PRIVATE);
    scope_is("::ffff:192.168.1.1", NET_SCOPE_PRIVATE);
    scope_is("::ffff:100.64.0.1", NET_SCOPE_PRIVATE);
    scope_is("::ffff:8.8.8.8", NET_SCOPE_PUBLIC);
    /* the old IPv4-compatible form */
    scope_is("::127.0.0.1", NET_SCOPE_LOOPBACK);
    scope_is("::192.168.1.1", NET_SCOPE_PRIVATE);
    scope_is("::8.8.8.8", NET_SCOPE_PUBLIC);
    scope_is("::2", NET_SCOPE_UNSPEC); /* 0.0.0.2 */
    /* through NAT64 and 6to4 */
    scope_is("64:ff9b::7f00:1", NET_SCOPE_LOOPBACK);
    scope_is("64:ff9b::c0a8:101", NET_SCOPE_PRIVATE);
    scope_is("64:ff9b::808:808", NET_SCOPE_PUBLIC);
    scope_is("2002:7f00:1::1", NET_SCOPE_LOOPBACK);
    scope_is("2002:c0a8:101::1", NET_SCOPE_PRIVATE);
    scope_is("2002:a9fe:101::1", NET_SCOPE_LINKLOCAL);
    scope_is("2002:808:808::1", NET_SCOPE_PUBLIC);

    a = addr("::ffff:192.168.1.50");
    CHECK(net_addr_v4(&a, v4) && v4[0] == 192 && v4[1] == 168 && v4[2] == 1 && v4[3] == 50);
    a = addr("::1");
    CHECK(!net_addr_v4(&a, v4));
    a = addr("::");
    CHECK(!net_addr_v4(&a, v4));
    a = addr("2001:db8::1");
    CHECK(!net_addr_v4(&a, v4) && !net_addr_v4_through(&a, v4));

    /* the same address, whichever way it is written */
    a = addr("192.168.1.50");
    b = addr("::ffff:192.168.1.50");
    CHECK(net_addr_same(&a, &b) && net_addr_same(&b, &a));
    b = addr("192.168.1.51");
    CHECK(!net_addr_same(&a, &b));
    a = addr("2001:db8::1");
    b = addr("2001:db8::1");
    CHECK(net_addr_same(&a, &b));
    b = addr("2001:db8::2");
    CHECK(!net_addr_same(&a, &b));
    a = addr("192.0.2.4");
    b = addr("2002:c000:204::1"); /* leads to it, but is not it */
    CHECK(!net_addr_same(&a, &b));
}

static void test_rule(void) {
    /* never, whoever sends the request there */
    hop("127.0.0.1", 0, 0);
    hop("127.9.9.9", 0, 0);
    hop("::1", 0, 0);
    hop("::ffff:127.0.0.1", 0, 0);
    hop("0.0.0.0", 0, 0);
    hop("::", 0, 0);
    hop("169.254.169.254", 0, 0);
    hop("fe80::1", 0, 0);
    hop("224.0.0.251", 0, 0);
    hop("255.255.255.255", 0, 0);
    hop("ff02::fb", 0, 0);
    hop("64:ff9b::7f00:1", 0, 0);
    /* at home: only from a server at home */
    hop("10.0.0.5", 1, 0);
    hop("172.20.1.1", 1, 0);
    hop("192.168.1.1", 1, 0);
    hop("100.100.1.1", 1, 0);
    hop("fd00::5", 1, 0);
    hop("::ffff:192.168.1.1", 1, 0);
    hop("::ffff:10.0.0.1", 1, 0);
    /* on the internet: from either */
    hop("8.8.8.8", 1, 1);
    hop("203.0.113.9", 1, 1);
    hop("2001:4860:4860::8888", 1, 1);
    hop("::ffff:8.8.8.8", 1, 1);

    /* One of the console's own addresses is at home, even a public one (a console with an address
     * of its own on the internet, or a global IPv6 one). */
    CHECK(net_hop_allowed(NET_SCOPE_PUBLIC, 1, 0) == 0);
    CHECK(net_hop_allowed(NET_SCOPE_PUBLIC, 1, 1) == 1);
    CHECK(net_hop_allowed(NET_SCOPE_PRIVATE, 1, 0) == 0);
    CHECK(net_hop_allowed(NET_SCOPE_PRIVATE, 1, 1) == 1);
    CHECK(net_hop_allowed(NET_SCOPE_LOOPBACK, 1, 1) == 0);

    /* Which servers are at home: the saved server, and each one the request is sent on to. */
    CHECK(net_scope_home(NET_SCOPE_PRIVATE, 0));
    CHECK(net_scope_home(NET_SCOPE_LOOPBACK, 0));
    CHECK(net_scope_home(NET_SCOPE_LINKLOCAL, 0));
    CHECK(!net_scope_home(NET_SCOPE_PUBLIC, 0));
    CHECK(net_scope_home(NET_SCOPE_PUBLIC, 1));
}

/* A name with a public and a loopback address (and the other way round): each address is judged
 * on its own, so the public one may be tried and the loopback one never is, wherever it comes in
 * the answer (nio_selftest.c runs the same answer through the connecting loop). */
static void test_several_addresses(void) {
    static const char *const answer[] = {"203.0.113.9", "127.0.0.1", "::1", "192.168.1.20", "2001:db8::7", "::ffff:127.0.0.1"};
    static const int from_internet[] = {1, 0, 0, 0, 1, 0};
    static const int from_home[] = {1, 0, 0, 1, 1, 0};
    size_t i;
    for (i = 0; i < sizeof answer / sizeof answer[0]; i++) {
        net_addr_t a = addr(answer[i]);
        CHECK(net_hop_allowed(net_scope_of(&a), 0, 0) == from_internet[i]);
        CHECK(net_hop_allowed(net_scope_of(&a), 0, 1) == from_home[i]);
    }
}

int main(void) {
    test_scopes();
    test_ipv4_in_ipv6();
    test_rule();
    test_several_addresses();
    if (g_fail) {
        fprintf(stderr, "net_scope selftest: %d of %d checks FAILED\n", g_fail, g_checks);
        return 1;
    }
    printf("net_scope selftest: ok (%d checks)\n", g_checks);
    return 0;
}
