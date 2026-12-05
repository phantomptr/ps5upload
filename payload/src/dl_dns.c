/* "Download to PS5" DNS fallback. See dl_dns.h. */

#include "dl_dns.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

static int lower(int c) { return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c; }

size_t dl_dns_query(unsigned char out[DL_DNS_MSG_CAP], const char *host, uint16_t id) {
    size_t n = 12, hl = strlen(host);
    if (hl == 0 || hl > 253) return 0;
    memset(out, 0, 12);
    out[0] = (unsigned char)(id >> 8);
    out[1] = (unsigned char)id;
    out[2] = 0x01; /* recursion desired */
    out[5] = 1;    /* one question */
    const char *p = host;
    while (*p) {
        size_t l = strcspn(p, ".");
        if (l == 0 || l > 63) return 0;
        for (size_t i = 0; i < l; i++) {
            int c = lower((unsigned char)p[i]);
            if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_')) return 0;
        }
        out[n++] = (unsigned char)l;
        memcpy(out + n, p, l);
        n += l;
        p += l;
        if (*p == '.') {
            p++;
            if (!*p) break; /* a trailing dot */
        }
    }
    out[n++] = 0;
    out[n++] = 0;
    out[n++] = 1; /* A */
    out[n++] = 0;
    out[n++] = 1; /* IN */
    return n;
}

/* Skips a (possibly compressed) name at *off. 0 or -1. */
static int skip_name(const unsigned char *m, size_t len, size_t *off) {
    size_t o = *off;
    for (int labels = 0; labels < 128; labels++) {
        if (o >= len) return -1;
        unsigned l = m[o];
        if (l == 0) {
            *off = o + 1;
            return 0;
        }
        if ((l & 0xc0) == 0xc0) {
            if (o + 2 > len) return -1;
            *off = o + 2; /* a pointer ends the name here */
            return 0;
        }
        if (l & 0xc0) return -1;
        o += 1 + l;
    }
    return -1;
}

/* 1 when the uncompressed name at *off is `host` (case-insensitive, an optional trailing dot). */
static int name_is(const unsigned char *m, size_t len, size_t *off, const char *host) {
    size_t o = *off, h = 0, hl = strlen(host);
    if (hl && host[hl - 1] == '.') hl--;
    for (int labels = 0; labels < 128; labels++) {
        if (o >= len) return 0;
        unsigned l = m[o++];
        if (l == 0) {
            *off = o;
            return h == hl;
        }
        if (l & 0xc0) return 0; /* a question name is never compressed */
        if (o + l > len) return 0;
        if (h) {
            if (h >= hl || host[h] != '.') return 0;
            h++;
        }
        if (h + l > hl) return 0;
        for (unsigned i = 0; i < l; i++)
            if (lower(m[o + i]) != lower((unsigned char)host[h + i])) return 0;
        h += l;
        o += l;
    }
    return 0;
}

int dl_dns_parse(const unsigned char *m, size_t len, uint16_t id, const char *host, uint32_t *out, int max) {
    if (len < 12 || len > 65535) return -1;
    if (((unsigned)m[0] << 8 | m[1]) != id) return -1;
    if (!(m[2] & 0x80) || (m[2] & 0x78) || (m[2] & 0x02)) return -1; /* a response, QUERY, not truncated */
    if ((m[3] & 0x0f) != 0) return -1;                                /* no error */
    unsigned qd = (unsigned)m[4] << 8 | m[5], an = (unsigned)m[6] << 8 | m[7];
    if (qd != 1) return -1;
    size_t o = 12;
    if (!name_is(m, len, &o, host)) return -1;
    if (o + 4 > len || m[o] != 0 || m[o + 1] != 1 || m[o + 2] != 0 || m[o + 3] != 1) return -1;
    o += 4;
    int n = 0;
    for (unsigned i = 0; i < an; i++) {
        if (skip_name(m, len, &o) != 0 || o + 10 > len) return -1;
        unsigned type = (unsigned)m[o] << 8 | m[o + 1], cls = (unsigned)m[o + 2] << 8 | m[o + 3];
        size_t rdl = (size_t)m[o + 8] << 8 | m[o + 9];
        o += 10;
        if (o + rdl > len) return -1;
        if (type == 1 && cls == 1 && rdl == 4 && n < max)
            out[n++] = (uint32_t)m[o] << 24 | (uint32_t)m[o + 1] << 16 | (uint32_t)m[o + 2] << 8 | m[o + 3];
        o += rdl;
    }
    return n;
}

static long long now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

static int ask(uint32_t server, const char *host, uint32_t *out, int max, int (*cancelled)(void *), void *arg) {
    unsigned char q[DL_DNS_MSG_CAP], a[DL_DNS_MSG_CAP];
    uint16_t id;
    arc4random_buf(&id, sizeof id);
    size_t ql = dl_dns_query(q, host, id);
    if (!ql) return 0;
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return 0;
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_port = htons(53);
    sa.sin_addr.s_addr = htonl(server);
    int n = 0;
    if (sendto(fd, q, ql, 0, (struct sockaddr *)&sa, sizeof sa) == (ssize_t)ql) {
        long long until = now_ms() + DL_DNS_WAIT_MS;
        for (;;) {
            long long left = until - now_ms();
            if (left <= 0 || (cancelled && cancelled(arg))) break;
            struct pollfd p = {.fd = fd, .events = POLLIN, .revents = 0};
            int r = poll(&p, 1, left < 250 ? (int)left : 250);
            if (r < 0 && errno != EINTR) break;
            if (r <= 0) continue;
            struct sockaddr_in from;
            socklen_t fl = sizeof from;
            ssize_t got = recvfrom(fd, a, sizeof a, 0, (struct sockaddr *)&from, &fl);
            if (got <= 0) continue;
            /* Only the server asked; anything else is ignored, not trusted. */
            if (fl < sizeof from || from.sin_addr.s_addr != sa.sin_addr.s_addr || from.sin_port != sa.sin_port)
                continue;
            int r2 = dl_dns_parse(a, (size_t)got, id, host, out, max);
            if (r2 < 0) continue;
            n = r2;
            break;
        }
    }
    close(fd);
    return n;
}

int dl_dns_lookup(const char *host, uint32_t *out, int max, int (*cancelled)(void *), void *arg) {
    static const uint32_t servers[] = {0x01010101u /* 1.1.1.1 */, 0x08080808u /* 8.8.8.8 */};
    for (size_t i = 0; i < sizeof servers / sizeof servers[0]; i++) {
        if (cancelled && cancelled(arg)) return 0;
        int n = ask(servers[i], host, out, max, cancelled, arg);
        if (n > 0) return n;
    }
    return 0;
}
