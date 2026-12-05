/* The USB adapter daemon's receive depth (payload/usbnet/vendor.c, #986), on the host, with a fake
 * console USB layer behind ioctl() and poll():
 *   - serving (main.c's VND_RX_SERVING) keeps eight waiting, as up to 13.0.11, even on a console
 *     that would take all 32: 13.0.12's 32 made uploads through the adapter end early;
 *   - asked for every receive transfer vnd_open set up, a console that takes them all has all of
 *     them waiting for the chip;
 *   - a console that refuses one more past the eight that ran before: the depth stays at what it
 *     took, said once, the adapter is not counted as lost, and no further starts are tried;
 *   - a bulk IN that comes back failed with the deeper ring: back to eight;
 *   - the rule itself (vnd_rx_depth_after_refusal) at its edges. */
#include "../usbnet/adapter.h"
#include "../usbnet/perf.h"
#include "../usbnet/vendor.h"

#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

int usbn_test_ioctl(int fd, unsigned long request, ...);
int usbn_test_poll(struct pollfd *fds, nfds_t n, int ms);

static int failures;
static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

int adapter_gone;
void checkpoint(void) {}

static pthread_mutex_t g_said_mu = PTHREAD_MUTEX_INITIALIZER;
static char g_said[32][300];
static int g_says;
void say(const char *fmt, ...) {
    va_list ap;
    pthread_mutex_lock(&g_said_mu);
    va_start(ap, fmt);
    vsnprintf(g_said[g_says % 32], sizeof g_said[0], fmt, ap);
    va_end(ap);
    g_says++;
    pthread_mutex_unlock(&g_said_mu);
}

static int said(const char *part) {
    int i, n = 0;
    pthread_mutex_lock(&g_said_mu);
    for (i = 0; i < g_says && i < 32; i++)
        if (strstr(g_said[i], part)) n++;
    pthread_mutex_unlock(&g_said_mu);
    return n;
}

/* ---- the fake console: receive endpoints are 0..VND_MAX_RX-1 (vendor.c's layout) ---- */

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static struct usb_fs_endpoint *g_eps;
static int g_take; /* receive transfers the console accepts at once */
static int g_pending, g_refusals;
static unsigned char g_started[64];
static int g_done[64], g_done_n;
/* #986: the largest receive transfer the console takes (0: any), the sizes it gave, and the
 * endpoints closed again */
static uint32_t g_max_rx;
static uint32_t g_opened_size[64];
static int g_opens, g_closes;
/* the receive endpoints in the order they were started: the oldest finishes first */
static int g_order[4096], g_order_n;

int usbn_test_ioctl(int fd, unsigned long request, ...) {
    va_list ap;
    void *arg;
    int rc = 0;
    (void)fd;
    va_start(ap, request);
    arg = va_arg(ap, void *);
    va_end(ap);
    pthread_mutex_lock(&g_mu);
    if (request == USB_FS_INIT) {
        g_eps = ((struct usb_fs_init *)arg)->pEndpoints;
    } else if (request == USB_FS_OPEN) {
        struct usb_fs_open *op = arg;
        op->max_packet_length = 1024;
        if (op->ep_index < VND_MAX_RX) {
            g_opens++;
            if (g_max_rx && op->max_bufsize > g_max_rx) op->max_bufsize = g_max_rx; /* gives less than asked */
            g_opened_size[op->ep_index] = op->max_bufsize;
        }
    } else if (request == USB_FS_CLOSE) {
        g_closes++;
    } else if (request == USB_FS_START) {
        int i = ((struct usb_fs_start *)arg)->ep_index;
        if (i < VND_MAX_RX) {
            if (g_pending >= g_take) {
                g_refusals++;
                errno = ENOMEM;
                rc = -1;
            } else {
                g_started[i] = 1;
                if (g_order_n < 4096) g_order[g_order_n++] = i;
                g_pending++;
            }
        }
    } else if (request == USB_FS_COMPLETE) {
        if (g_done_n) { /* in the order they finished, as the console's USB layer gives them */
            ((struct usb_fs_complete *)arg)->ep_index = (uint8_t)g_done[0];
            g_done_n--;
            memmove(g_done, g_done + 1, sizeof g_done[0] * (size_t)g_done_n);
        } else {
            errno = EBUSY;
            rc = -1;
        }
    } else if (request != USB_FS_UNINIT) {
        errno = EINVAL;
        rc = -1;
    }
    pthread_mutex_unlock(&g_mu);
    return rc;
}

int usbn_test_poll(struct pollfd *fds, nfds_t n, int ms) {
    int ready;
    (void)n;
    (void)ms;
    usleep(1000);
    pthread_mutex_lock(&g_mu);
    ready = g_done_n > 0;
    pthread_mutex_unlock(&g_mu);
    fds[0].revents = ready ? POLLIN : 0;
    return ready;
}

/* A receive transfer comes back failed, with `status`. */
static void fail_one(int status) {
    int i;
    pthread_mutex_lock(&g_mu);
    for (i = 0; i < VND_MAX_RX; i++)
        if (g_started[i]) {
            g_started[i] = 0;
            g_pending--;
            g_eps[i].status = status;
            g_done[g_done_n++] = i;
            break;
        }
    pthread_mutex_unlock(&g_mu);
}

static int locked_read(const int *value) {
    int n;
    pthread_mutex_lock(&g_mu);
    n = *value;
    pthread_mutex_unlock(&g_mu);
    return n;
}

static void settle(void) {
    usleep(60 * 1000); /* a few dozen turns of the receive thread */
}

/* The waits below end as soon as what they wait for is true; the bound is only there so that a
 * real loss fails the check instead of hanging, and is far above any slow machine's delay. */
#define WAIT_MS 10000

/* Until `want` receive transfers wait for the chip (when `exact`) or fewer than `want` do, or
 * WAIT_MS passed. 1 if so. */
static int wait_pending(int want, int exact) {
    int k;
    for (k = 0; k < WAIT_MS; k++) {
        int p = locked_read(&g_pending);
        if (exact ? p == want : p < want) return 1;
        usleep(1000);
    }
    return 0;
}

/* Until `part` was said, or WAIT_MS passed. 1 if it was. */
static int wait_said(const char *part) {
    int k;
    for (k = 0; k < WAIT_MS; k++) {
        if (said(part)) return 1;
        usleep(1000);
    }
    return 0;
}

static void no_frames(const struct frame *frames, int count) {
    (void)frames;
    (void)count;
}

static void reset(int take) {
    pthread_mutex_lock(&g_mu);
    g_take = take;
    g_max_rx = 0;
    g_opens = g_closes = g_order_n = 0;
    memset(g_opened_size, 0, sizeof g_opened_size);
    g_pending = g_refusals = g_done_n = 0;
    memset(g_started, 0, sizeof g_started);
    pthread_mutex_unlock(&g_mu);
    pthread_mutex_lock(&g_said_mu);
    g_says = 0;
    pthread_mutex_unlock(&g_said_mu);
    adapter_gone = 0;
    memset(&g_perf, 0, sizeof g_perf);
}

static int run_up_at(int take, int depth) {
    int k;
    static const struct vnd_hooks hooks = {no_frames};
    const struct vnd_settings serving = {depth, 1, VND_TX_BYTES};
    reset(take);
    if (vnd_open(3, RTL_8159, 1, 2, &hooks) != 0 || vnd_start() != 0) return -1;
    settle();
    if (locked_read(&g_pending) != VND_RX_SAFE) return -2; /* joining: the eight that ran before */
    vnd_configure(&serving);
    /* the receive thread fills up to what was asked or what the console took, and a console that
     * took fewer has refused one more: wait for that, however slow the machine, then a few more
     * turns so that a start past it would show */
    (void)wait_pending(take < depth ? take : depth, 1);
    for (k = 0; take < depth && k < WAIT_MS && !locked_read(&g_refusals); k++) usleep(1000);
    settle();
    return 0;
}

static int run_up(int take) {
    return run_up_at(take, VND_MAX_RX);
}

static void test_serving_depth(void) {
    printf("serving's depth on a console that would take every receive transfer\n");
    check(VND_RX_SERVING == 8 && VND_RX_SERVING == VND_RX_SAFE, "serving asks for eight, as up to 13.0.11");
    check(run_up_at(VND_MAX_RX, VND_RX_SERVING) == 0, "opens, starts with eight");
    check(locked_read(&g_pending) == 8 && g_perf.rx_depth == 8, "eight waiting for the chip, not 32");
    fail_one(0); /* status 0: one comes back fine */
    (void)wait_pending(8, 1);
    settle();
    check(locked_read(&g_pending) == 8, "a transfer that came back is started again: still eight, never more");
    check(locked_read(&g_refusals) == 0 && !said("receive transfers:") && !vnd_gone(), "no refusal, no fallback, nothing said");
    vnd_close();
    check(!adapter_gone, "the adapter is not counted as lost");
}

static void test_rule(void) {
    printf("the rule\n");
    check(vnd_rx_depth_after_refusal(8, 7) == 8 && vnd_rx_depth_after_refusal(4, 0) == 4,
          "at or below eight: kept, a failure there is not about depth");
    check(vnd_rx_depth_after_refusal(32, 12) == 12 && vnd_rx_depth_after_refusal(32, 31) == 31,
          "above: what the console took");
    check(vnd_rx_depth_after_refusal(32, 3) == 8 && vnd_rx_depth_after_refusal(32, 0) == 8 &&
              vnd_rx_depth_after_refusal(12, 8) == 8,
          "never below eight");
    check(vnd_rx_depth_after_refusal(20, 20) == 19 && vnd_rx_depth_after_refusal(20, 25) == 19,
          "a refusal with as many waiting as asked for still lowers it");
}

static void test_all_taken(void) {
    printf("a deeper ring (32) on a console that takes every receive transfer\n");
    check(run_up(VND_MAX_RX) == 0, "opens, starts with eight");
    check(locked_read(&g_pending) == VND_MAX_RX, "asked for 32: all 32 waiting for the chip");
    check(g_perf.rx_depth == VND_MAX_RX && !said("receive transfers:") && !vnd_gone(), "no fallback, nothing said");
    fail_one(5);
    (void)wait_said("receive transfers: a bulk IN failed");
    settle();
    check(said("receive transfers: a bulk IN failed with 0 waiting, 8 from now on (was 32)") == 1 &&
              g_perf.rx_depth == VND_RX_SAFE && !vnd_gone(),
          "a bulk IN that failed: back to eight, said once");
    check(locked_read(&g_pending) == VND_MAX_RX - 1, "the others keep waiting; none is started above eight");
    vnd_close();
    check(!adapter_gone, "the adapter is not counted as lost");
}

static void test_refused(void) {
    int refusals;
    printf("a deeper ring (32) on a console that takes twelve\n");
    check(run_up(12) == 0, "opens, starts with eight");
    check(locked_read(&g_pending) == 12, "asked for 32: the twelve it took are waiting");
    check(said("receive transfers: one more was refused with 12 waiting, 12 from now on (was 32)") == 1 &&
              g_perf.rx_depth == 12,
          "the depth stays at twelve, said once");
    refusals = locked_read(&g_refusals);
    settle();
    check(refusals == 1 && locked_read(&g_refusals) == 1, "no start is tried again past what it took");
    check(!vnd_gone(), "the adapter is still there");
    vnd_close();
    check(!adapter_gone && said("start errors 1,") == 1, "the one refusal is in the run's totals, nothing lost");
}

/* ---- #986, fourth round: the receive pool, the pipelined mode, larger transfers ---- */

static pthread_mutex_t g_seen_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_seen_cv = PTHREAD_COND_INITIALIZER;
static uint32_t g_seen[256];
static int g_seen_n, g_lwip_us, g_lwip_held;

/* lwIP, as the daemon's hook: notes each frame's number, taking g_lwip_us per transfer. While
 * held (hold_lwip), it waits before the transfer: lwIP is "still on it" for as long as the test
 * needs, however slow the machine, instead of for a time the test guesses. */
static void note_frames(const struct frame *frames, int count) {
    int k, us;
    pthread_mutex_lock(&g_seen_mu);
    while (g_lwip_held) pthread_cond_wait(&g_seen_cv, &g_seen_mu);
    us = g_lwip_us;
    pthread_mutex_unlock(&g_seen_mu);
    if (us) usleep((useconds_t)us);
    pthread_mutex_lock(&g_seen_mu);
    for (k = 0; k < count && g_seen_n < 256; k++) {
        uint32_t n;
        memcpy(&n, frames[k].data + 14, sizeof n);
        g_seen[g_seen_n++] = n;
    }
    pthread_cond_broadcast(&g_seen_cv);
    pthread_mutex_unlock(&g_seen_mu);
}

static void lwip_takes(int us) {
    pthread_mutex_lock(&g_seen_mu);
    g_lwip_us = us;
    pthread_mutex_unlock(&g_seen_mu);
}

static void hold_lwip(int held) {
    pthread_mutex_lock(&g_seen_mu);
    g_lwip_held = held;
    pthread_cond_broadcast(&g_seen_cv);
    pthread_mutex_unlock(&g_seen_mu);
}

static int seen(void) {
    int n;
    pthread_mutex_lock(&g_seen_mu);
    n = g_seen_n;
    pthread_mutex_unlock(&g_seen_mu);
    return n;
}

/* Until lwIP has seen `n` frames, or WAIT_MS passed. 1 if it has. */
static int wait_seen(int n) {
    struct timespec until;
    int ok;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec += WAIT_MS / 1000;
    pthread_mutex_lock(&g_seen_mu);
    while (g_seen_n < n)
        if (pthread_cond_timedwait(&g_seen_cv, &g_seen_mu, &until) != 0) break;
    ok = g_seen_n >= n;
    pthread_mutex_unlock(&g_seen_mu);
    return ok;
}


/* The oldest started receive transfer comes back with one frame numbered `number`, written where
 * the console's USB layer writes it: the endpoint's buffer as it stands. 0, or -1 if none waits. */
static int complete_one(uint32_t number) {
    uint8_t frame[60];
    struct rtl_frame f = {frame, sizeof frame};
    size_t written = 0;
    int i = -1, k;
    memset(frame, 0, sizeof frame);
    frame[12] = 0x08;
    memcpy(frame + 14, &number, sizeof number);
    pthread_mutex_lock(&g_mu);
    for (k = 0; k < g_order_n; k++)
        if (g_started[g_order[k]]) {
            i = g_order[k];
            memmove(g_order + k, g_order + k + 1, sizeof g_order[0] * (size_t)(g_order_n - k - 1));
            g_order_n--;
            break;
        }
    if (i >= 0 && rtl_rx_fixture_encode(RTL_8159, &f, 1, g_eps[i].ppBuffer[0], g_eps[i].pLength[0], &written) == 0) {
        g_eps[i].pLength[0] = (uint32_t)written;
        g_eps[i].aFrames = 1;
        g_eps[i].status = 0;
        g_started[i] = 0;
        g_pending--;
        g_done[g_done_n++] = i;
    } else {
        i = -1;
    }
    pthread_mutex_unlock(&g_mu);
    return i >= 0 ? 0 : -1;
}

static int open_mode(int kib, enum vnd_rx_mode mode, int depth) {
    static const struct vnd_hooks hooks = {note_frames};
    const struct vnd_settings serving = {depth, 1, VND_TX_BYTES};
    reset(VND_MAX_RX);
    pthread_mutex_lock(&g_seen_mu);
    g_seen_n = 0;
    g_lwip_us = 0;
    g_lwip_held = 0;
    pthread_mutex_unlock(&g_seen_mu);
    vnd_set_rx(kib, mode);
    if (vnd_open(3, RTL_8159, 1, 2, &hooks) != 0 || vnd_start() != 0) return -1;
    vnd_configure(&serving);
    settle();
    return 0;
}

static int in_order(int n) {
    int k, ok = seen() == n;
    pthread_mutex_lock(&g_seen_mu);
    for (k = 0; ok && k < n; k++) ok = g_seen[k] == (uint32_t)(k + 1);
    pthread_mutex_unlock(&g_seen_mu);
    return ok;
}

static void test_pool(void) {
    printf("the receive pool: sizes and buffers\n");
    check(VND_RX_POOL == 32 * 48 * 1024 && vnd_rx_buffers_for(48 * 1024) == 32 && vnd_rx_buffers_for(64 * 1024) == 24 &&
              vnd_rx_buffers_for(96 * 1024) == 16 && vnd_rx_buffers_for(128 * 1024) == 12,
          "one pool of 1.5 MiB as before: 32 of 48 KiB, 24 of 64, 16 of 96, 12 of 128");
    check(vnd_rx_kib_clamp(0) == 0 && vnd_rx_kib_clamp(-5) == 0 && vnd_rx_kib_clamp(96) == 96 && vnd_rx_kib_clamp(100) == 112 &&
              vnd_rx_kib_clamp(4096) == 128 && vnd_rx_kib_clamp(1) == 32,
          "a size asked for is rounded to 16 KiB and kept between 32 and 128; 0 is the chip's own");
}

static void test_pipelined(void) {
    int k, n = 3;
    struct perf_counts counts;
    printf("pipelined (the default): the USB thread starts transfers again while lwIP works\n");
    check(open_mode(0, VND_RX_PIPELINED, VND_RX_SERVING) == 0 && vnd_rx_mode() == VND_RX_PIPELINED && vnd_rx_kib() == 48 &&
              vnd_rx_buffers() == 32 && g_opens == 32 && g_opened_size[0] == 48 * 1024 && !vnd_rx_why()[0],
          "opens 32 receive transfers of 48 KiB, as before");
    check(locked_read(&g_pending) == 8 && g_perf.rx_kib == 48 && g_perf.rx_mode == 1, "eight waiting for the chip");
    /* lwIP is held on the first transfer for as long as the check below needs: a fixed sleep
     * here failed on a loaded 2-CPU runner (13.0.20) with the frames late, not out of order. */
    hold_lwip(1);
    for (k = 1; k <= n; k++) check(complete_one((uint32_t)k) == 0, "a transfer comes back");
    check(wait_pending(8, 1) && seen() == 0,
          "while lwIP is still on the first, all eight are waiting again (buffers from the pool)");
    lwip_takes(40000); /* lwIP takes 40 ms over each transfer */
    hold_lwip(0);
    check(wait_seen(n) && in_order(n), "lwIP got every frame, in the order the transfers came back");
    lwip_takes(3000);
    /* More than the pool can hold while lwIP is slow: endpoints wait for buffers, then fill up. */
    for (k = n + 1; k <= n + 40; k++) {
        int tries = 0;
        while (complete_one((uint32_t)k) != 0 && tries++ < 2000) usleep(500);
    }
    check(wait_seen(n + 40) && in_order(n + 40), "43 transfers through a slow lwIP: none lost, none out of order");
    check(wait_pending(8, 1), "and once lwIP caught up all eight wait again");
    perf_read(&counts); /* the lwIP thread may still be adding to them: read each atomically */
    check(counts.rx_starved > 0 && counts.q_max >= 20 && counts.q_max <= 32,
          "lwIP fell behind: the queue grew, endpoints found no free buffer for a while (counted)");
    check(counts.lw_loop > 0 && counts.rx_lwip > 0 && counts.q_pops == (uint64_t)(n + 40), "the lwIP thread's own counters");
    lwip_takes(30000);
    (void)complete_one(999);
    usleep(5000);
    vnd_close(); /* while lwIP is busy with a transfer: both threads end */
    check(!adapter_gone && !vnd_gone(), "closes while lwIP works, nothing lost");
}

static void test_classic(void) {
    int k;
    printf("classic (the kill switch): one thread, as up to 13.0.19\n");
    check(open_mode(0, VND_RX_CLASSIC, VND_RX_SERVING) == 0 && vnd_rx_mode() == VND_RX_CLASSIC && vnd_rx_kib() == 48 &&
              vnd_rx_buffers() == 32 && locked_read(&g_pending) == 8 && g_perf.rx_mode == 0,
          "32 transfers of 48 KiB, eight waiting");
    hold_lwip(1);
    for (k = 1; k <= 3; k++) (void)complete_one((uint32_t)k);
    check(wait_pending(8, 0) && seen() == 0, "a transfer waits for lwIP before it starts again");
    lwip_takes(40000);
    hold_lwip(0);
    check(wait_seen(3) && in_order(3) && wait_pending(8, 1), "every frame, in order, and eight waiting again");
    check(g_perf.lw_loop == 0 && g_perf.q_pops == 0, "no lwIP thread, no queue");
    vnd_close();
    vnd_set_rx(0, VND_RX_PIPELINED);
}

static void test_larger(void) {
    printf("larger receive transfers\n");
    check(open_mode(128, VND_RX_PIPELINED, VND_MAX_RX) == 0 && vnd_rx_kib() == 128 && vnd_rx_buffers() == 12 && g_opens == 12 &&
              g_opened_size[11] == 128 * 1024 && g_perf.rx_kib == 128,
          "128 KiB: twelve transfers from the same pool");
    check(locked_read(&g_pending) == 12 && g_perf.rx_depth == 12, "a depth asked above the buffers stays at the buffers");
    (void)complete_one(1);
    settle();
    check(in_order(1), "a frame through a 128 KiB transfer");
    vnd_close();

    reset(VND_MAX_RX);
    g_max_rx = 64 * 1024; /* a console that gives no more than 64 KiB */
    {
        static const struct vnd_hooks hooks = {note_frames};
        vnd_set_rx(128, VND_RX_PIPELINED);
        check(vnd_open(3, RTL_8159, 1, 2, &hooks) == 0 && vnd_rx_kib() == 48 && vnd_rx_buffers() == 32 && vnd_rx_why()[0] &&
                  said("receive transfers: 128 KiB refused, 48 KiB as before") == 1 && g_closes == 1,
              "a console that gives less: the one it opened is closed, 48 KiB as before, said once");
        check(vnd_start() == 0, "and it runs");
        settle();
        check(locked_read(&g_pending) == 8, "eight waiting");
        vnd_close();
    }
    vnd_set_rx(0, VND_RX_PIPELINED);
}

/* #986: the automatic size (128 KiB on the RTL8157/8159), and "Maximum speed": 32 buffers of 128 KiB
 * of their own with 16 waiting, back to the usual ones by itself. */
static void test_auto_and_deep(void) {
    printf("automatic transfer size and maximum speed\n");
    check(vnd_auto_rx_kib(RTL_8159, 0, 0, 0) == 128 && vnd_auto_rx_kib(RTL_8157, 0, 0, 0) == 128 &&
              vnd_auto_rx_kib(RTL_8156B, 0, 0, 0) == 0,
          "automatic: 128 KiB on the RTL8157 and RTL8159, the chip's own on the RTL8156B");
    check(vnd_auto_rx_kib(RTL_8159, 64, 0, 0) == 64 && vnd_auto_rx_kib(RTL_8159, 48, 0, 0) == 0 &&
              vnd_auto_rx_kib(RTL_8157, 96, 0, 1) == 96,
          "a size chosen by hand is kept; 48 KiB is the chip's own, exactly as before");
    check(vnd_auto_rx_kib(RTL_8159, 128, 1, 1) == 0 && vnd_auto_rx_kib(RTL_8156B, 0, 0, 1) == 128,
          "the previous method always the chip's own; maximum speed with 128 KiB");

    vnd_set_rx_deep(1);
    check(open_mode(128, VND_RX_PIPELINED, VND_RX_DEEP_DEPTH) == 0 && vnd_rx_deep() && vnd_rx_kib() == 128 &&
              vnd_rx_buffers() == 32 && g_opens == VND_RX_DEEP_DEPTH && vnd_rx_serving_depth() == VND_RX_DEEP_DEPTH &&
              !vnd_rx_why()[0],
          "maximum speed: 32 buffers of 128 KiB, 16 transfers opened");
    check(wait_pending(VND_RX_DEEP_DEPTH, 1) && g_perf.rx_depth == VND_RX_DEEP_DEPTH, "sixteen waiting for the chip");
    (void)complete_one(1);
    (void)complete_one(2);
    settle();
    check(in_order(2), "frames through it, in order");
    vnd_close();

    reset(VND_MAX_RX);
    g_max_rx = 64 * 1024; /* a console that gives no more than 64 KiB */
    {
        static const struct vnd_hooks hooks = {note_frames};
        vnd_set_rx(128, VND_RX_PIPELINED);
        check(vnd_open(3, RTL_8159, 1, 2, &hooks) == 0 && !vnd_rx_deep() && vnd_rx_kib() == 48 && vnd_rx_buffers() == 32 &&
                  vnd_rx_serving_depth() == VND_RX_SERVING && vnd_rx_why()[0] &&
                  said("maximum speed: 16 receive transfers of 128 KiB refused") == 1,
              "maximum speed refused: the usual buffers, then 48 KiB as before, said");
        vnd_close();
    }
    g_max_rx = 0;
    check(open_mode(128, VND_RX_CLASSIC, VND_RX_SERVING) == 0 && !vnd_rx_deep() && vnd_rx_buffers() == 12,
          "the previous method never uses it");
    vnd_close();
    vnd_set_rx_deep(0);
    vnd_set_rx(0, VND_RX_PIPELINED);
}

int main(void) {
    test_pool();
    test_auto_and_deep();
    test_pipelined();
    test_classic();
    test_larger();
    test_rule();
    test_serving_depth();
    test_all_taken();
    test_refused();
    if (failures) {
        printf("%d failure(s)\n", failures);
        return 1;
    }
    printf("all passed\n");
    return 0;
}
