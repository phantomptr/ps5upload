/* The USB adapter daemon's TCP on the host, with large packets off and on (payload/usbnet/net.c with
 * its lwIP and sys_arch.c, built as for the console but for the host). The adapter is a fake link
 * in memory, and this test is the computer at the other end: it answers ARP and speaks just enough
 * TCP, frame by frame, to open a connection to a listening lwIP socket, upload to it, and take a
 * download from it.
 *
 * Run once per mode ("off", "on"): the mode is set before the stack starts, as in the daemon.
 *
 *   off: the MTU is 1500; lwIP offers a segment size of 1460 and never sends more, whatever the
 *        other end offers; no frame over 1514 bytes leaves; the chip's checksum word is never
 *        taken, so a corrupted segment is dropped even when a (made-up) chip flag says it is good.
 *   on:  the MTU is 9000; with a large-packet computer both directions use 8960-byte segments;
 *        with an ordinary computer (it offers 1460) lwIP sends 1460-byte segments, so a
 *        computer that was not set up for large packets still works; a frame the chip vouches
 *        for skips lwIP's TCP checksum, one it does not vouch for is verified and a corrupted one
 *        dropped; a bad IPv4 header is dropped whatever the chip said; a frame larger than the
 *        MTU allows is dropped and counted.
 * No real network is touched. */
#include "../usbnet/net.h"
#include "../usbnet/rtl.h"

#include "lwip/sockets.h"
#include "lwip/stats.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

void usbn_net_assert(const char *what, const char *file, int line) {
    fprintf(stderr, "lwIP assertion %s at %s:%d\n", what, file, line);
    abort();
}

static int failures;
static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* ---- the fake link: frames lwIP sends, queued for the test ---- */

#define QMAX 512
#define FRAME_ROOM (HUGE_FRAME + 64)
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static uint8_t g_slot[FRAME_ROOM];
static uint8_t g_q[QMAX][FRAME_ROOM];
static size_t g_qlen[QMAX], g_longest;
static int g_qhead, g_qcount, g_lost;

static uint8_t *fake_reserve(void) {
    pthread_mutex_lock(&g_mu); /* held until commit, as the real one is */
    return g_slot;
}

static void fake_commit(size_t len) {
    if (len > g_longest) g_longest = len;
    if (g_qcount < QMAX && len <= FRAME_ROOM) {
        int at = (g_qhead + g_qcount) % QMAX;
        memcpy(g_q[at], g_slot, len);
        g_qlen[at] = len;
        g_qcount++;
    } else {
        g_lost++;
    }
    pthread_mutex_unlock(&g_mu);
}

static size_t take_frame(uint8_t *out) {
    size_t n = 0;
    pthread_mutex_lock(&g_mu);
    if (g_qcount) {
        n = g_qlen[g_qhead];
        memcpy(out, g_q[g_qhead], n);
        g_qhead = (g_qhead + 1) % QMAX;
        g_qcount--;
    }
    pthread_mutex_unlock(&g_mu);
    return n;
}

/* ---- the computer at the other end ---- */

#define PORT 9120
static const uint8_t g_mac[6] = {0x02, 0x00, 0x00, 0x00, 0x00, 0x01};
static const uint8_t g_pc_mac[6] = {0x02, 0x00, 0x00, 0x00, 0x00, 0xfe};
static const uint8_t g_ip[4] = {192, 168, 77, 50}, g_pc_ip[4] = {192, 168, 77, 1};

static uint16_t be16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }
static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static void put16(uint8_t *p, unsigned v) { p[0] = (uint8_t)(v >> 8), p[1] = (uint8_t)v; }
static void put32(uint8_t *p, uint32_t v) { put16(p, v >> 16), put16(p + 2, v & 0xffff); }

static uint32_t sum16(const uint8_t *p, size_t n, uint32_t sum) {
    size_t i;
    for (i = 0; i + 1 < n; i += 2) sum += (uint32_t)(p[i] << 8 | p[i + 1]);
    if (n & 1) sum += (uint32_t)p[n - 1] << 8;
    return sum;
}
static uint16_t fold(uint32_t sum) {
    while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
    return (uint16_t)~sum;
}

struct conn {
    uint16_t port;      /* the computer's */
    uint32_t snd, rcv;  /* next to send, next expected */
    uint32_t acked;     /* what lwIP has acknowledged */
    unsigned their_mss; /* from lwIP's SYN-ACK */
    unsigned longest;   /* the longest segment lwIP sent */
    size_t got;         /* downloaded bytes, in order */
    int got_bad, fin;
};

enum { BAD_NONE, BAD_TCP, BAD_IP };

/* One TCP segment from the computer to lwIP. `chip` is what the adapter's chip would say of its
 * checksums (RTL_CSUM_*); `bad` breaks a checksum. */
static void pc_send(struct conn *c, unsigned flags, const uint8_t *data, size_t len, unsigned mss_option, int bad, unsigned chip) {
    static uint8_t f[FRAME_ROOM];
    uint8_t *ip = f + 14, *tcp = ip + 20, pseudo[12];
    size_t optlen = mss_option ? 4 : 0, tcplen = 20 + optlen + len;
    struct frame fr = {f, 14 + 20 + tcplen, chip};
    uint16_t sum;

    memset(f, 0, 14 + 20 + 24);
    memcpy(f, g_mac, 6);
    memcpy(f + 6, g_pc_mac, 6);
    f[12] = 0x08;
    ip[0] = 0x45;
    put16(ip + 2, (unsigned)(20 + tcplen));
    ip[6] = 0x40; /* don't fragment */
    ip[8] = 64, ip[9] = 6;
    memcpy(ip + 12, g_pc_ip, 4);
    memcpy(ip + 16, g_ip, 4);
    put16(ip + 10, fold(sum16(ip, 20, 0)));
    if (bad == BAD_IP) ip[10] ^= 0x55;
    put16(tcp, c->port);
    put16(tcp + 2, PORT);
    put32(tcp + 4, c->snd);
    put32(tcp + 8, c->rcv);
    tcp[12] = (uint8_t)((20 + optlen) / 4 << 4);
    tcp[13] = (uint8_t)flags;
    put16(tcp + 14, 65535);
    if (mss_option) {
        tcp[20] = 2, tcp[21] = 4;
        put16(tcp + 22, mss_option);
    }
    if (len) memcpy(tcp + 20 + optlen, data, len);
    memcpy(pseudo, g_pc_ip, 4);
    memcpy(pseudo + 4, g_ip, 4);
    pseudo[8] = 0, pseudo[9] = 6;
    put16(pseudo + 10, (unsigned)tcplen);
    sum = fold(sum16(tcp, tcplen, sum16(pseudo, 12, 0)));
    put16(tcp + 16, sum);
    if (bad == BAD_TCP) tcp[16] ^= 0x55;
    net_frames(&fr, 1);
    c->snd += (uint32_t)len + ((flags & 0x03) ? 1 : 0);
}

static uint8_t pattern(size_t i) { return (uint8_t)(i * 7 + (i >> 8) * 13 + 3); }

/* Takes what lwIP sent, answering ARP and noting this connection's segments: acknowledgements,
 * in-order data (checked against the pattern) and the end. Returns after `ms` or when `until`
 * says so. */
static int pc_pump(struct conn *c, int ms, int (*until)(struct conn *)) {
    static uint8_t f[FRAME_ROOM], reply[64];
    long long end = now_ms() + ms;

    for (;;) {
        size_t n = take_frame(f), hl, off, len, i;
        const uint8_t *ip = f + 14, *tcp;

        if (until && until(c)) return 1;
        if (!n) {
            if (now_ms() >= end) return until ? until(c) : 0;
            usleep(1000);
            continue;
        }
        if (n >= 42 && be16(f + 12) == 0x0806 && be16(f + 20) == 1 && !memcmp(f + 38, g_pc_ip, 4)) {
            struct frame fr = {reply, 60, 0};
            memset(reply, 0, sizeof reply);
            memcpy(reply, f + 6, 6);
            memcpy(reply + 6, g_pc_mac, 6);
            reply[12] = 0x08, reply[13] = 0x06;
            reply[15] = 1, reply[16] = 0x08, reply[18] = 6, reply[19] = 4, reply[21] = 2;
            memcpy(reply + 22, g_pc_mac, 6);
            memcpy(reply + 28, g_pc_ip, 4);
            memcpy(reply + 32, f + 22, 6);
            memcpy(reply + 38, f + 28, 4);
            net_frames(&fr, 1);
            continue;
        }
        if (n < 54 || be16(f + 12) != 0x0800 || ip[9] != 6) continue;
        hl = (size_t)(ip[0] & 15) * 4;
        tcp = ip + hl;
        if (be16(tcp + 2) != c->port || be16(tcp) != PORT) continue;
        off = (size_t)(tcp[12] >> 4) * 4;
        len = be16(ip + 2) - hl - off;
        if (tcp[13] & 0x10) c->acked = be32(tcp + 8);
        if ((tcp[13] & 0x12) == 0x12) { /* SYN-ACK: its segment size */
            for (i = 20; i + 3 < off; i += tcp[i] == 1 ? 1 : (tcp[i + 1] ? tcp[i + 1] : 1)) {
                if (tcp[i] == 0) break;
                if (tcp[i] == 2 && tcp[i + 1] == 4) c->their_mss = be16(tcp + i + 2);
            }
            c->rcv = be32(tcp + 4) + 1;
            continue;
        }
        if (len > c->longest) c->longest = (unsigned)len;
        if (be32(tcp + 4) != c->rcv) continue; /* not the next byte: wait for it again */
        for (i = 0; i < len; i++)
            if (tcp[off + i] != pattern(c->got + i)) c->got_bad = 1;
        c->got += len;
        c->rcv += (uint32_t)len;
        if (tcp[13] & 0x01) {
            c->fin = 1;
            c->rcv++;
        }
        if (len || (tcp[13] & 0x01)) pc_send(c, 0x10, NULL, 0, 0, BAD_NONE, 0);
    }
}

static int until_open(struct conn *c) { return c->their_mss != 0; }
static int until_acked(struct conn *c) { return (int32_t)(c->acked - c->snd) >= 0; }
static int until_fin(struct conn *c) { return c->fin; }

/* ---- the listening side: an lwIP socket, as fwd.c has ---- */

static struct {
    size_t want, reply; /* bytes to read from the next connection, then to write to it */
    size_t read;
    int bad, done;
} g_job;

static void *server(void *unused) {
    struct sockaddr_in a;
    int ls = lwip_socket(AF_INET, SOCK_STREAM, 0), on = 1;
    static uint8_t buf[64 * 1024];

    (void)unused;
    memset(&a, 0, sizeof a);
    a.sin_len = sizeof a;
    a.sin_family = AF_INET;
    a.sin_port = lwip_htons(PORT);
    if (ls < 0 || lwip_bind(ls, (struct sockaddr *)&a, sizeof a) != 0 || lwip_listen(ls, 4) != 0) {
        fprintf(stderr, "listen failed\n");
        exit(2);
    }
    for (;;) {
        int fd = lwip_accept(ls, NULL, NULL);
        size_t sent = 0, i;

        if (fd < 0) continue;
        lwip_setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
        while (g_job.read < g_job.want) {
            ssize_t n = lwip_read(fd, buf, sizeof buf);
            if (n <= 0) break;
            for (i = 0; i < (size_t)n; i++)
                if (buf[i] != pattern(g_job.read + i)) g_job.bad = 1;
            g_job.read += (size_t)n;
        }
        while (sent < g_job.reply) {
            size_t chunk = g_job.reply - sent > sizeof buf ? sizeof buf : g_job.reply - sent;
            ssize_t n;
            for (i = 0; i < chunk; i++) buf[i] = pattern(sent + i);
            n = lwip_write(fd, buf, chunk);
            if (n <= 0) break;
            sent += (size_t)n;
        }
        lwip_close(fd);
        g_job.done = 1;
    }
    return NULL;
}

static uint16_t g_next_port = 40000;
/* The computer sends its opening SYN twice, as when lwIP's answer was slow or lost. */
static int g_syn_twice;

/* Opens a connection from a computer that offers `pc_mss`. */
static int open_conn(struct conn *c, unsigned pc_mss, size_t want, size_t reply) {
    memset(c, 0, sizeof *c);
    memset(&g_job, 0, sizeof g_job);
    g_job.want = want;
    g_job.reply = reply;
    c->port = g_next_port++;
    c->snd = 1000;
    pc_send(c, 0x02, NULL, 0, pc_mss, BAD_NONE, 0);
    if (!pc_pump(c, 3000, until_open)) return 0;
    if (g_syn_twice) {
        c->snd = 1000;
        pc_send(c, 0x02, NULL, 0, pc_mss, BAD_NONE, 0);
        pc_pump(c, 100, NULL);
    }
    pc_send(c, 0x10, NULL, 0, 0, BAD_NONE, 0);
    return 1;
}

/* Uploads `total` bytes in segments of `seg`, each as the chip would mark a good one (or not at
 * all). 1 when lwIP acknowledged them all. */
static int upload(struct conn *c, size_t total, size_t seg, size_t *at, unsigned chip) {
    static uint8_t data[HUGE_MTU];
    size_t end = *at + total, i;

    while (*at < end) {
        size_t n = end - *at > seg ? seg : end - *at;
        for (i = 0; i < n; i++) data[i] = pattern(*at + i);
        pc_send(c, 0x18, data, n, 0, BAD_NONE, chip);
        *at += n;
        if (!pc_pump(c, 3000, until_acked)) return 0;
    }
    return 1;
}

/* The download and the close. */
static int finish(struct conn *c) {
    int ok = pc_pump(c, 8000, until_fin);
    long long end = now_ms() + 2000;

    pc_send(c, 0x11, NULL, 0, 0, BAD_NONE, 0);
    while (!g_job.done && now_ms() < end) pc_pump(c, 20, NULL);
    return ok && g_job.done;
}

/* A whole exchange with a computer that offers `pc_mss`: what lwIP offered, the longest segment
 * it sent, and whether every byte arrived in both directions. */
static int exchange(unsigned pc_mss, size_t up, size_t down, unsigned chip, unsigned *offered, unsigned *longest) {
    struct conn c;
    size_t at = 0, seg;
    int ok;

    if (!open_conn(&c, pc_mss, up, down)) return 0;
    seg = c.their_mss < pc_mss ? c.their_mss : pc_mss;
    ok = upload(&c, up, seg, &at, chip);
    ok = finish(&c) && ok;
    *offered = c.their_mss;
    *longest = c.longest;
    return ok && c.got == down && !c.got_bad && g_job.read == up && !g_job.bad;
}

/* One segment of 1000 bytes on a fresh connection, broken as asked and marked as asked: whether
 * lwIP took it (acknowledged it and handed it to the socket). The connection is then finished
 * with a good copy, so nothing is left half open. */
static int takes(int bad, unsigned chip) {
    static uint8_t data[1000];
    struct conn c;
    size_t at = 0, i;
    uint32_t before;
    int taken;

    if (!open_conn(&c, 1460, sizeof data, 0)) return -1;
    for (i = 0; i < sizeof data; i++) data[i] = pattern(i);
    before = c.snd;
    pc_send(&c, 0x18, data, sizeof data, 0, bad, chip);
    taken = pc_pump(&c, 600, until_acked);
    if (!taken) {
        c.snd = before;
        if (!upload(&c, sizeof data, sizeof data, &at, 0)) return -1;
    }
    if (!finish(&c) || g_job.read != sizeof data || g_job.bad) return -1;
    return taken;
}

static void test_off(void) {
    struct net_counts counts;
    unsigned offered = 0, longest = 0;
    unsigned long tcp_bad = lwip_stats.tcp.chkerr;

    printf("large packets off\n");
    check(net_mtu() == 1500, "the MTU is 1500");
    check(exchange(1460, 20000, 60000, 0, &offered, &longest) && offered == 1460 && longest == 1460,
          "an ordinary computer: 1460 offered, 1460-byte segments, every byte both ways");
    check(exchange(8960, 20000, 60000, 0, &offered, &longest) && offered == 1460 && longest == 1460,
          "a computer set to large packets: still 1460 offered and 1460-byte segments");
    /* lwIP reads the segment size again from a repeated SYN, without its own limit to the MTU:
     * net.c's hook keeps it at what the MTU allows, as the old ceiling of 1460 did. */
    g_syn_twice = 1;
    check(exchange(8960, 20000, 60000, 0, &offered, &longest) && offered == 1460 && longest == 1460,
          "the same computer sending its SYN twice: still 1460-byte segments, every byte both ways");
    g_syn_twice = 0;
    check(g_longest == 1514 && !g_lost, "no frame over 1514 bytes left");
    check(takes(BAD_TCP, RTL_CSUM_TCP) == 0 && lwip_stats.tcp.chkerr == tcp_bad + 1,
          "a corrupted segment is dropped by lwIP's own check, whatever a chip flag says");
    net_counts(&counts);
    check(counts.rx_csum_chip == 0 && counts.rx_oversize == 0, "nothing was taken on the chip's word, nothing counted as too large");
}

static void test_on(void) {
    static uint8_t big[LARGE_FRAME + 5];
    struct net_counts before, counts;
    struct frame fr = {big, 0, 0};
    unsigned offered = 0, longest = 0;
    unsigned long tcp_bad, ip_bad;

    printf("large packets on\n");
    check(net_mtu() == LARGE_MTU, "the MTU is 9000");
    net_counts(&before);
    check(exchange(8960, 90000, 200000, RTL_CSUM_TCP, &offered, &longest) && offered == 8960 && longest == 8960,
          "a computer set to large packets: 8960 offered, 8960-byte segments both ways, every byte");
    net_counts(&counts);
    check(g_longest == LARGE_FRAME && !g_lost, "the longest frame that left is 9014 bytes");
    check(counts.rx_csum_chip - before.rx_csum_chip >= 11, "its segments were taken on the chip's word");
    check(exchange(1460, 20000, 60000, 0, &offered, &longest) && offered == 8960 && longest == 1460,
          "an ordinary computer (it offers 1460): lwIP sends it 1460-byte segments, every byte both ways");
    g_syn_twice = 1;
    check(exchange(1460, 20000, 60000, 0, &offered, &longest) && longest == 1460 &&
              exchange(8960, 20000, 60000, RTL_CSUM_TCP, &offered, &longest) && longest == 8960,
          "either computer sending its SYN twice: the same segment sizes");
    g_syn_twice = 0;

    tcp_bad = lwip_stats.tcp.chkerr;
    net_counts(&before);
    check(takes(BAD_NONE, 0) == 1 && lwip_stats.tcp.chkerr == tcp_bad, "a good segment the chip did not check is verified here and taken");
    net_counts(&counts);
    check(counts.rx_csum_chip == before.rx_csum_chip, "and not counted as the chip's");
    check(takes(BAD_TCP, 0) == 0 && lwip_stats.tcp.chkerr == tcp_bad + 1,
          "a corrupted segment the chip did not vouch for is verified here and dropped");
    check(takes(BAD_TCP, RTL_CSUM_UDP) == 0 && lwip_stats.tcp.chkerr == tcp_bad + 2,
          "the chip's word for another kind of packet does not count: verified and dropped");
    /* The proof that the check is skipped, not a wish: the chip says good, so lwIP does not look. */
    check(takes(BAD_TCP, RTL_CSUM_TCP) == 1 && lwip_stats.tcp.chkerr == tcp_bad + 2,
          "a segment the chip vouches for is not checked again (its bad checksum goes unseen)");
    ip_bad = lwip_stats.ip.chkerr;
    check(takes(BAD_IP, RTL_CSUM_TCP) == 0 && lwip_stats.ip.chkerr == ip_bad + 1,
          "a bad IPv4 header is dropped whatever the chip said");

    net_counts(&before);
    memset(big, 0, sizeof big);
    memcpy(big, g_mac, 6);
    memcpy(big + 6, g_pc_mac, 6);
    big[12] = 0x08;
    fr.len = LARGE_FRAME + 5;
    net_frames(&fr, 1);
    net_counts(&counts);
    check(counts.rx_oversize == before.rx_oversize + 1 && counts.rx_frames == before.rx_frames,
          "a frame larger than the MTU allows is dropped and counted");
    fr.len = LARGE_FRAME + 4;
    net_frames(&fr, 1);
    net_counts(&counts);
    check(counts.rx_oversize == before.rx_oversize + 1 && counts.rx_frames == before.rx_frames + 1,
          "one of exactly the largest size (with a VLAN tag) is not");
}

/* #986: the large-frame pool, with large packets on at 9000. */
static void test_pool(void) {
    struct net_counts before, counts;
    unsigned offered = 0, longest = 0;

    printf("large frames in buffers of their own\n");
    check(net_big_buffers() >= 400 && net_big_buffers() <= NET_BIG_POOL / LARGE_FRAME,
          "the pool: 4 MiB of buffers one 9000 frame long (with a VLAN tag's room)");
    net_counts(&before);
    check(exchange(8960, 900000, 200000, RTL_CSUM_TCP, &offered, &longest) && offered == 8960 && longest == 8960,
          "900 KB up in 8960-byte segments, every byte, as with lwIP's own buffers");
    net_counts(&counts);
    check(counts.rx_whole - before.rx_whole >= 100 && counts.rx_chained == before.rx_chained,
          "each large frame went into one buffer, none chained");
    check(exchange(1460, 20000, 20000, 0, &offered, &longest), "an ordinary computer's frames still take lwIP's own buffers");
    net_counts(&before);
    check(before.rx_whole == counts.rx_whole, "and never the pool");
    usleep(300000);
    /* Every buffer came back once lwIP was done with the data (the socket read it all): a second
     * upload larger than the pool uses it again in full. */
    check(exchange(8960, 6 * 1024 * 1024, 1000, RTL_CSUM_TCP, &offered, &longest), "6 MB up, more than the pool holds at once");
    net_counts(&counts);
    check(counts.rx_whole - before.rx_whole >= 6 * 1024 * 1024 / 8960 - 1, "all of it through the pool: its buffers come back");
}

/* #986: 16K packets. `tx_frame_max` as main.c works it out: a full 16K frame on the RTL8159,
 * one bulk OUT transfer's worth (16 KiB less its descriptor) on the RTL8157. */
static void test_huge(size_t tx_frame_max) {
    struct net_counts before, counts;
    unsigned offered = 0, longest = 0, out_mss = (unsigned)tx_frame_max - 54;

    printf("16K packets, frames out up to %u bytes\n", (unsigned)tx_frame_max);
    check(net_mtu() == HUGE_MTU, "the MTU is 16362");
    net_counts(&before);
    check(exchange(16322, 300000, 200000, RTL_CSUM_TCP, &offered, &longest) && offered == 16322 && longest == out_mss,
          "a 16K computer: 16322 offered, its 16322-byte segments taken, lwIP's own no larger than one frame out allows");
    net_counts(&counts);
    check(g_longest == tx_frame_max && !g_lost && counts.rx_whole - before.rx_whole >= 15 && counts.rx_chained == before.rx_chained,
          "the longest frame that left fits one transfer out; frames in went into one buffer each");
    check(exchange(8960, 90000, 90000, RTL_CSUM_TCP, &offered, &longest) && offered == 16322 && longest == 8960,
          "a computer at 9014 (Jumbo Packet 9014): 8960-byte segments both ways, as before");
    check(exchange(1460, 20000, 20000, 0, &offered, &longest) && longest == 1460, "an ordinary computer: 1460, as before");
    g_syn_twice = 1;
    check(exchange(16322, 20000, 60000, RTL_CSUM_TCP, &offered, &longest) && longest == out_mss,
          "a 16K computer sending its SYN twice: lwIP's segments still fit one frame out");
    g_syn_twice = 0;
    check(net_huge_verdict() == HUGE_KEEP && net_mtu() == HUGE_MTU, "16K frames arrived: 16K stays (#986)");
}

/* #986: a 16K computer behind a switch that drops 16K frames. Only the short segments that end
 * each write get through, past a hole: the adapter falls back to 9000 for the session, the stalled
 * connection completes once the computer sends smaller segments, and a new connection agrees on
 * 8960. */
static void test_huge_dropped(void) {
    static uint8_t data[1000];
    const size_t big = 16322, small = sizeof data, total = 3 * (big + small);
    struct conn c;
    size_t at = 0, i;
    uint32_t base;
    unsigned offered = 0, longest = 0;
    int k;

    printf("16K packets a switch drops: back to 9000 for the session\n");
    check(net_huge_verdict() == HUGE_KEEP, "nothing to say before anything arrived");
    check(open_conn(&c, 16322, total, 0), "a 16K computer connects (its small SYN gets through)");
    base = c.snd;
    for (k = 0; k < 3; k++) {
        c.snd += (uint32_t)big; /* a 16K segment the switch dropped */
        at += big;
        for (i = 0; i < small; i++) data[i] = pattern(at + i);
        pc_send(&c, 0x18, data, small, 0, BAD_NONE, RTL_CSUM_TCP);
        at += small;
        pc_pump(&c, 50, NULL);
        if (k < 2) check(net_huge_verdict() == HUGE_KEEP, "a hole or two: not yet");
    }
    check(net_huge_verdict() == HUGE_DROPPED, "16K offered, none arrived, segments past holes: they are dropped on the way");
    net_huge_fall_back();
    check(net_mtu() == LARGE_MTU && net_huge_verdict() == HUGE_KEEP, "9000 for the rest of the session, decided once");
    c.snd = base;
    at = 0;
    check(upload(&c, total, 8960, &at, RTL_CSUM_TCP) && finish(&c) && g_job.read == total && !g_job.bad,
          "the stalled connection completes once the computer sends 8960-byte segments");
    check(exchange(16322, 90000, 90000, RTL_CSUM_TCP, &offered, &longest) && offered == 8960 && longest <= 8960,
          "a new connection from the 16K computer agrees on 8960 and works");
}

int main(int argc, char **argv) {
    static const struct link_ops link = {fake_reserve, fake_commit};
    struct net_lease lease;
    pthread_t t;
    const char *mode = argc > 1 ? argv[1] : "";
    int on = !strcmp(mode, "on"), pool = !strcmp(mode, "pool"), huge = !strcmp(mode, "huge"), huge16 = !strcmp(mode, "huge16");
    int hugedrop = !strcmp(mode, "hugedrop");

    if (!on && !pool && !huge && !huge16 && !hugedrop && strcmp(mode, "off")) {
        fprintf(stderr, "usage: %s off|on|pool|huge|huge16|hugedrop\n", argv[0]);
        return 2;
    }
    printf("usbnet TCP over a fake link (%s)\n", mode);
    if (hugedrop) {
        net_set_mtu(HUGE_MTU, HUGE_FRAME);
        huge = 1;
    }
    if (huge || huge16) net_set_mtu(HUGE_MTU, huge ? HUGE_FRAME : 16 * 1024 - 16);
    else net_set_large(on || pool);
    net_set_big_pool(pool || huge || huge16);
    check(net_start(g_mac, &link) == 0, "the stack starts");
    net_link(1);
    check(net_up("192.168.77.50", "255.255.255.0", "") == 0 && net_address(&lease) == 0, "a static address");
    pthread_create(&t, NULL, server, NULL);
    usleep(200000);
    if (on) test_on();
    else if (pool) {
        test_pool();
        test_on();
    } else if (hugedrop) test_huge_dropped();
    else if (huge || huge16) test_huge(huge ? HUGE_FRAME : 16 * 1024 - 16);
    else test_off();
    if (!pool && !huge && !huge16) check(net_big_buffers() == 0, "no large-frame pool unless asked for");
    printf("%s (%d failed)\n", failures ? "FAILED" : "ok", failures);
    return failures ? 1 : 0;
}
