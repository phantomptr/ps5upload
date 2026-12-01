/* Two peers through the C ABI with an in-memory network and a simulated clock: offer/answer,
 * ICE, DTLS, SCTP, the "join" channel open, a message each way, then a bulk transfer (wall-clock
 * timed: the whole stack's CPU cost, both ends on one core). Optional loss: loop <loss-percent>.
 * SPDX-License-Identifier: GPL-3.0-or-later */
#include "ps5rtc.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef __PROSPERO__
/* The console build takes its randomness from the app: the same kern.arandom sysctl the app's
 * secure_random() uses (src/net/tls.cpp; libSceRandom is not loaded for the app). */
#include <sys/types.h>
#include <sys/sysctl.h>
int prtc_platform_random(uint8_t *out, size_t n) {
    while (n) {
        size_t k = n < 256 ? n : 256, want = k;
        const int mib[2] = {1 /* CTL_KERN */, 37 /* KERN_ARND */};
        if (sysctl(mib, 2, out, &k, NULL, 0) != 0 || k != want) return -1;
        out += k;
        n -= k;
    }
    return 0;
}
#endif

#define QMAX 4096
#define MTU 2048
typedef struct {
    prtc_addr src, dst;
    size_t len;
    uint8_t data[MTU];
} pkt;
static pkt q[QMAX];
static int qn;
static uint64_t now = 1000000;
static int loss_pct;
static unsigned rng = 12345;

static const prtc_addr A = {{10, 0, 0, 1}, 5000}, B = {{10, 0, 0, 2}, 6000};

typedef struct {
    prtc *p;
    const char *name;
    uint64_t next;
    int open, got_hello;
    size_t got_bytes;
} side;

static void drive(side *s) {
    static uint8_t buf[256 * 1024];
    prtc_event ev;
    for (;;) {
        int r = prtc_poll(s->p, &ev, buf, sizeof buf);
        if (r != PRTC_OK) {
            printf("%s: poll %d\n", s->name, r);
            exit(1);
        }
        switch (ev.kind) {
        case PRTC_EV_TIMEOUT:
            s->next = ev.at_us;
            return;
        case PRTC_EV_TRANSMIT:
            rng = rng * 1103515245 + 12345;
            if (loss_pct && (rng >> 16) % 100 < (unsigned)loss_pct) break;
            if (qn == QMAX || ev.len > MTU) {
                printf("queue full / big packet\n");
                exit(1);
            }
            q[qn].src = ev.src;
            q[qn].dst = ev.dst;
            q[qn].len = ev.len;
            memcpy(q[qn].data, buf, ev.len);
            qn++;
            break;
        case PRTC_EV_OPEN:
            s->open = 1;
            printf("%s: channel open at %.3f s\n", s->name, (now - 1000000) / 1e6);
            break;
        case PRTC_EV_DATA:
            if (ev.len == 5 && !memcmp(buf, "hello", 5)) s->got_hello = 1;
            s->got_bytes += ev.len;
            break;
        case PRTC_EV_CONNECTED:
            printf("%s: connected at %.3f s\n", s->name, (now - 1000000) / 1e6);
            break;
        default:
            break;
        }
    }
}

static void deliver(side *a, side *b) {
    int n = qn;
    static pkt cur[QMAX];
    memcpy(cur, q, n * sizeof(pkt));
    qn = 0;
    for (int i = 0; i < n; i++) {
        side *to = cur[i].dst.port == A.port ? a : b;
        prtc_input(to->p, now, cur[i].src, cur[i].dst, cur[i].data, cur[i].len);
    }
}

static void step(side *a, side *b) {
    drive(a);
    drive(b);
    if (qn) {
        now += 500; /* 0.5 ms one way */
        deliver(a, b);
        return;
    }
    uint64_t t = a->next < b->next ? a->next : b->next;
    if (t > now) now = t;
    prtc_timeout(a->p, now);
    prtc_timeout(b->p, now);
}

int main(int argc, char **argv) {
    if (argc > 1) loss_pct = atoi(argv[1]);
    side a = {prtc_new(now, "join"), "guest", 0, 0, 0, 0}, b = {prtc_new(now, "join"), "host", 0, 0, 0, 0};
    if (!a.p || !b.p) return 1;
    prtc_add_local(a.p, A, 0, A, NULL, 0);
    prtc_add_local(b.p, B, 0, B, NULL, 0);
    static char offer[16384], answer[16384];
    if (prtc_offer(a.p, offer, sizeof offer) < 0) return 2;
    if (prtc_answer(b.p, offer, answer, sizeof answer) < 0) return 3;
    if (prtc_accept_answer(a.p, answer) != PRTC_OK) return 4;
    printf("offer %zu bytes, answer %zu bytes\n", strlen(offer), strlen(answer));

    for (int i = 0; i < 100000 && !(a.open && b.open); i++) step(&a, &b);
    if (!(a.open && b.open)) {
        printf("channel never opened\n");
        return 5;
    }
    if (prtc_send(a.p, (const uint8_t *)"hello", 5, 0) != PRTC_OK) return 6;
    for (int i = 0; i < 1000 && !b.got_hello; i++) step(&a, &b);
    if (prtc_send(b.p, (const uint8_t *)"hello", 5, 0) != PRTC_OK) return 7;
    for (int i = 0; i < 1000 && !a.got_hello; i++) step(&a, &b);
    if (!a.got_hello || !b.got_hello) {
        printf("hello lost\n");
        return 8;
    }
    printf("hello both ways\n");

    /* Bulk: host -> guest, 16 KiB messages (as pictures would come) */
    const size_t total = 64u << 20, msg = 16384;
    static uint8_t chunk[16384];
    memset(chunk, 0xa5, sizeof chunk);
    size_t sent = 0, base = a.got_bytes;
    uint64_t sim0 = now;
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    for (long i = 0; a.got_bytes - base < total && i < 50000000; i++) {
        while (sent < total && prtc_send(b.p, chunk, msg, 1) == PRTC_OK) sent += msg;
        step(&a, &b);
    }
    clock_gettime(CLOCK_MONOTONIC, &t1);
    double wall = (t1.tv_sec - t0.tv_sec) + (t1.tv_nsec - t0.tv_nsec) / 1e9;
    printf("bulk: %zu MiB received in %.2f s wall (%.0f Mbit/s of CPU, both ends on one core), "
           "%.2f s simulated, loss %d%%\n",
           (a.got_bytes - base) >> 20, wall, (a.got_bytes - base) * 8 / wall / 1e6, (now - sim0) / 1e6,
           loss_pct);
    int ok = a.got_bytes - base >= total;
    prtc_free(a.p);
    prtc_free(b.p);
    puts(ok ? "PASS" : "FAIL");
    return ok ? 0 : 9;
}
