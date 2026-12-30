/* Where an address is, and which addresses a WebDAV redirect may send the daemon to.
 *
 * A WebDAV server may answer a read with a redirect (davfs.c follows it: a NAS that hands the
 * reader on to the cloud storage it shows). The server alone chooses where that leads. Without a
 * rule, a server on the internet could point the console at itself (127.0.0.1: the installer
 * daemon's port, which has no key) or at a device on the home network, and make it send a request
 * there that nobody asked for.
 *
 * The rule for a connection that leaves the server the person saved (another host or port):
 *   - never loopback, the unspecified address, a link-local address, multicast or broadcast;
 *   - a private address, or one of this console's own, only while the request has stayed at home:
 *     the saved server, and every server the request was sent on to since, was itself reached at
 *     an address that is not a public one. A NAS at home that sends a read to another address at
 *     home is ordinary; a server on the internet must not send the console into the home network,
 *     and neither may one that a NAS at home sent it on to;
 *   - a public address: yes.
 * The saved server itself is not judged: it is the address the person typed.
 *
 * The address judged is the one a connection is made to, after the name was resolved, and each
 * address a name leads to is judged on its own (nio.c). Whether a public address is this console's
 * own is seen on the connection itself (its two ends have the same address), before anything is
 * sent; the console's interfaces are not listed for it (getifaddrs is not a call this daemon has
 * ever made on a console).
 *
 * An IPv4-mapped IPv6 address is its IPv4 address; so is the old IPv4-compatible form, and an
 * address that only leads to an IPv4 one (NAT64's 64:ff9b::/96, 6to4's 2002::/16) is judged as
 * that one. 198.18.0.0/15 counts as public: it is what a router that answers names itself hands
 * out for every server on the internet.
 *
 * Pure and header-only; host-tested in payload/tests/net_scope_selftest.c. */
#ifndef PS5UPLOAD_NET_SCOPE_H
#define PS5UPLOAD_NET_SCOPE_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

/* An IP address in network byte order: a[0..3] (v6 = 0) or a[0..15] (v6 = 1). */
typedef struct {
    int v6;
    uint8_t a[16];
} net_addr_t;

typedef enum {
    NET_SCOPE_PUBLIC = 0,    /* anywhere else */
    NET_SCOPE_PRIVATE = 1,   /* 10/8, 172.16/12, 192.168/16, 100.64/10, 192.0.0/24; fc00::/7, fec0::/10,
                              * 64:ff9b:1::/48 */
    NET_SCOPE_LOOPBACK = 2,  /* 127/8, ::1 */
    NET_SCOPE_LINKLOCAL = 3, /* 169.254/16, fe80::/10 */
    NET_SCOPE_UNSPEC = 4,    /* 0/8, :: */
    NET_SCOPE_MULTICAST = 5, /* 224/4, 240/4 (the broadcast address too); ff00::/8 */
} net_scope_t;

static inline net_scope_t net_scope_v4(const uint8_t a[4]) {
    if (a[0] == 0) return NET_SCOPE_UNSPEC;
    if (a[0] == 127) return NET_SCOPE_LOOPBACK;
    if (a[0] >= 224) return NET_SCOPE_MULTICAST;
    if (a[0] == 169 && a[1] == 254) return NET_SCOPE_LINKLOCAL;
    if (a[0] == 10) return NET_SCOPE_PRIVATE;
    if (a[0] == 172 && (a[1] & 0xf0) == 16) return NET_SCOPE_PRIVATE;
    if (a[0] == 192 && a[1] == 168) return NET_SCOPE_PRIVATE;
    if (a[0] == 100 && (a[1] & 0xc0) == 64) return NET_SCOPE_PRIVATE;
    if (a[0] == 192 && a[1] == 0 && a[2] == 0) return NET_SCOPE_PRIVATE;
    return NET_SCOPE_PUBLIC;
}

/* The IPv4 address `a` is: a plain one, IPv4-mapped (::ffff:a.b.c.d) or the old IPv4-compatible
 * form (::a.b.c.d; `::` and `::1` are not that). 1 with out[0..3] set, else 0. */
static inline int net_addr_v4(const net_addr_t *a, uint8_t out[4]) {
    static const uint8_t zero[10] = {0};
    if (!a->v6) {
        memcpy(out, a->a, 4);
        return 1;
    }
    if (memcmp(a->a, zero, 10) != 0) return 0;
    if (a->a[10] == 0xff && a->a[11] == 0xff) {
        memcpy(out, a->a + 12, 4);
        return 1;
    }
    if (a->a[10] != 0 || a->a[11] != 0) return 0;
    if (a->a[12] == 0 && a->a[13] == 0 && a->a[14] == 0 && a->a[15] <= 1) return 0;
    memcpy(out, a->a + 12, 4);
    return 1;
}

/* The IPv4 address an IPv6 one leads to through a translator or a tunnel: NAT64's well-known
 * prefix (64:ff9b::a.b.c.d) and 6to4 (2002:AABB:CCDD::/48). 1 with out[0..3] set, else 0. */
static inline int net_addr_v4_through(const net_addr_t *a, uint8_t out[4]) {
    static const uint8_t nat64[12] = {0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0};
    if (!a->v6) return 0;
    if (memcmp(a->a, nat64, 12) == 0) {
        memcpy(out, a->a + 12, 4);
        return 1;
    }
    if (a->a[0] == 0x20 && a->a[1] == 0x02) {
        memcpy(out, a->a + 2, 4);
        return 1;
    }
    return 0;
}

static inline net_scope_t net_scope_of(const net_addr_t *a) {
    static const uint8_t zero[16] = {0};
    static const uint8_t nat64_local[6] = {0, 0x64, 0xff, 0x9b, 0, 1};
    uint8_t v4[4];
    if (net_addr_v4(a, v4) || net_addr_v4_through(a, v4)) return net_scope_v4(v4);
    if (memcmp(a->a, zero, 15) == 0) return a->a[15] == 0 ? NET_SCOPE_UNSPEC : NET_SCOPE_LOOPBACK;
    if (a->a[0] == 0xff) return NET_SCOPE_MULTICAST;
    if (a->a[0] == 0xfe && (a->a[1] & 0xc0) == 0x80) return NET_SCOPE_LINKLOCAL;
    if (a->a[0] == 0xfe && (a->a[1] & 0xc0) == 0xc0) return NET_SCOPE_PRIVATE;
    if ((a->a[0] & 0xfe) == 0xfc) return NET_SCOPE_PRIVATE;
    if (memcmp(a->a, nat64_local, 6) == 0) return NET_SCOPE_PRIVATE;
    return NET_SCOPE_PUBLIC;
}

/* The same address: an IPv4-mapped IPv6 address equals its IPv4 address. */
static inline int net_addr_same(const net_addr_t *a, const net_addr_t *b) {
    uint8_t x[4], y[4];
    int ax = net_addr_v4(a, x), by = net_addr_v4(b, y);
    if (ax || by) return ax && by && memcmp(x, y, 4) == 0;
    return memcmp(a->a, b->a, 16) == 0;
}

/* A server reached at an address of this scope is at home: anywhere but a public address. `own`:
 * the address is one of this console's own (then it is at home whatever its scope). */
static inline int net_scope_home(net_scope_t s, int own) {
    return own || s != NET_SCOPE_PUBLIC;
}

/* The rule at the top: may a redirect that leaves the saved server lead to an address of scope
 * `to`? `own`: it is one of this console's own addresses. `home`: the request has stayed at home
 * so far (net_scope_home of the saved server and of every server it was sent on to). */
static inline int net_hop_allowed(net_scope_t to, int own, int home) {
    switch (to) {
    case NET_SCOPE_LOOPBACK:
    case NET_SCOPE_LINKLOCAL:
    case NET_SCOPE_UNSPEC:
    case NET_SCOPE_MULTICAST:
        return 0;
    case NET_SCOPE_PRIVATE:
        return home ? 1 : 0;
    case NET_SCOPE_PUBLIC:
        return own ? (home ? 1 : 0) : 1;
    }
    return 0;
}

#endif
