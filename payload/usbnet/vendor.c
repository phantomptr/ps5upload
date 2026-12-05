/* SPDX-License-Identifier: GPL-3.0-or-later
 * Adapted from tom-ps5-usbnet (https://github.com/wujiezero/tom-ps5-usbnet, GPL-3.0-or-later),
 * src/vendor.c, for PS5Upload's USB adapter daemon (payload/usbnet/README.md). */
/* See vendor.h. The chip's own framing: one bulk transfer holds many frames, each after
 * a descriptor and on a boundary of the chip's (16 bytes and 16 on the RTL8157 and RTL8159; 8 and 4
 * going out, 24 and 8 coming in, on the RTL8156B), and USB sees one frame.
 *
 * Sending: frames are copied into the transfer being filled, which starts at once if
 * fewer than `queue` transfers are in flight, so a lone frame never waits. Under load
 * frames pile up to `tx_bytes` until a completion starts the next transfer.
 *
 * Receiving: every pending transfer is VND_RX_BYTES long, the size Linux uses, unless a larger
 * size was asked for (vnd_set_rx; the buffers then come out of the same pool, fewer of them), and
 * how much the chip puts in one is set at bring-up from that size. That never exceeds the
 * transfer, so an aggregate always ends with its transfer. vendor.h has the two modes (classic:
 * one thread; pipelined: a USB thread and an lwIP thread with a queue between them).
 *
 * Failures: each kind is counted on its own and the totals are said when the run ends.
 * A bulk OUT that fails for any reason has the endpoint reset before the next one goes,
 * since a host controller halts an endpoint on a transaction error as it does on a
 * stall. If they keep failing the adapter counts as lost. */
#include "adapter.h"
#include "perf.h"
#include "usbn_log.h"
#include "vendor.h"

#include <sys/ioctl.h>

#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define TX_TRANSFERS (VND_MAX_QUEUE + 1)
#define EP_TX0 VND_MAX_RX
#define EP_COUNT (EP_TX0 + TX_TRANSFERS)
#define MAX_FRAMES (VND_RX_MAX_KIB * 1024 / 80) /* a minimum frame with FCS and descriptor */
#define MIN_FRAME 60
#define TX_TIMEOUT_MS 1000
#define RESERVE_TIMEOUT_MS 500L
#define POLL_MS 20
#define THREAD_STACK (1024 * 1024)
#define MAX_RX_ERRORS 1000
#define MAX_LOGGED 4                    /* of each kind; after that, every time the count doubles */
#define USB_STATUS_STALLED 22
#define TX_DEAD_FAILURES 8              /* in a row, and for this long, with none getting through */
#define TX_DEAD_MS 5000LL
#define DELIVER_WAIT_MS 100             /* the lwIP thread's longest wait, to see a stop */
#define CORE_SAMPLE 1024                /* transfers between two looks at the core a thread is on */

enum { ERR_OUT, ERR_IN, ERR_START, ERR_COMPLETE, ERR_SCAN, ERR_KINDS };
static const char *const g_error_names[ERR_KINDS] = {"bulk OUT status", "bulk IN status", "USB_FS_START errno", "USB_FS_COMPLETE errno",
    "bulk IN aggregate cut short"};

static size_t g_tx_align = 16, g_tx_header = 16;
static enum rtl_chip g_chip = RTL_8159;
/* Large packets: set before the receive thread starts, read-only after. */
static size_t g_frame_max = MAX_FRAME;
static int g_rx_csum;

struct tx_transfer {
    int busy, frames;
    size_t used;
};

static uint8_t g_rx_pool[VND_RX_POOL] __attribute__((aligned(64)));
static uint8_t g_tx_data[TX_TRANSFERS][VND_TX_BYTES] __attribute__((aligned(16)));
/* Set before vnd_open, fixed while it runs. */
static int g_rx_want_kib, g_rx_want_deep;
static enum vnd_rx_mode g_rx_want_mode = VND_RX_PIPELINED;
/* The receive buffers: the static pool, or "Maximum speed"'s own (malloc'd at vnd_open, freed at
 * vnd_close after the console's USB layer let go of the endpoints). */
static uint8_t *g_rx_mem = g_rx_pool;
static size_t g_rx_mem_bytes = VND_RX_POOL;
static void *g_buffer[EP_COUNT][1];
static uint32_t g_length[EP_COUNT][1];
static struct usb_fs_endpoint g_endpoints[EP_COUNT];
static struct rtl_frame_view g_views[MAX_FRAMES];
static struct frame g_frames[MAX_FRAMES];
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_queued = PTHREAD_COND_INITIALIZER;

static struct {
    int fd;
    struct vnd_hooks hooks;
    struct vnd_settings set;
    pthread_t thread, deliver;
    int thread_running, deliver_running, opened, stop, gone;
    int tx_limit;
    int rx_cap;                         /* the most receive transfers the console took (#986) */
    /* receive buffers: how large, how many, the mode, and why the size is not what was asked */
    int rx_bytes, rx_bufs, rx_eps, deep;
    enum vnd_rx_mode mode;
    const char *rx_why;
    unsigned char rx_busy[VND_MAX_RX];
    int rx_buf[VND_MAX_RX];             /* the buffer each busy receive endpoint fills */
    int rx_pending, done[VND_MAX_RX], done_count;
    /* pipelined: free buffers (a stack), and filled ones waiting for lwIP (a ring, in order) */
    int free_buf[VND_MAX_RX], free_count;
    int queue_buf[VND_MAX_RX], queue_len[VND_MAX_RX], queue_head, queue_count;
    struct tx_transfer tx[TX_TRANSFERS];
    int fill, outstanding;
    int tx_reset;                       /* the next bulk OUT resets the endpoint first */
    unsigned tx_failed_run;
    long long tx_failed_since;
    unsigned rx_errors;
    unsigned long errors[ERR_KINDS], tx_done, rx_done;
} g;

void vnd_lock(void)
{
    pthread_mutex_lock(&g_lock);
}

void vnd_unlock(void)
{
    pthread_mutex_unlock(&g_lock);
}

static long long now_ns(void)
{
    struct timespec ts;

    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

static int dead_errno(int code)
{
    return code == ENXIO || code == ENODEV || code == EIO || code == EBADF || code == ENOENT;
}

/* One kind filling the log must not hide another, and a failure that goes on for an hour
 * must still show when it began and how fast it grew. */
static void note_error(int kind, int value)
{
    unsigned long n = ++g.errors[kind];

    if (n <= MAX_LOGGED) say("%s: %d", g_error_names[kind], value);
    else if (!(n & (n - 1))) say("%s: %d, %lu so far", g_error_names[kind], value, n);
}

static void lose(const char *why, int value)
{
    if (g.gone) return;
    g.gone = 1;
    say("adapter lost: %s %d", why, value);
}

/* ---- transfers: the lock is held ----------------------------------------- */

static void set_rx_depth(int depth)
{
    g.set.rx_depth = depth;
    __atomic_store_n(&g_perf.rx_depth, (uint64_t)depth, __ATOMIC_RELAXED);
}

/* The console refused a receive transfer above the depth that ran before (vendor.h): stay at what
 * it took from now on, for this run. */
static void rx_refused(int pending, const char *what)
{
    int was = g.set.rx_depth, depth;

    if (g.gone) return;
    depth = vnd_rx_depth_after_refusal(was, pending);
    if (depth == was) return;
    g.rx_cap = depth;
    set_rx_depth(depth);
    say("receive transfers: %s with %d waiting, %d from now on (was %d)", what, pending, depth, was);
}

static int start_endpoint(int index)
{
    struct usb_fs_start start;
    int code;

    memset(&start, 0, sizeof start);
    start.ep_index = (uint8_t)index;
    if (ioctl(g.fd, USB_FS_START, &start) == 0) return 0;
    code = errno;
    note_error(ERR_START, code);
    if (dead_errno(code)) lose("USB_FS_START errno", code);
    return -1;
}

static uint8_t *rx_buffer(int b)
{
    return g_rx_mem + (size_t)b * (size_t)g.rx_bytes;
}

/* Starts receive endpoint `i` into buffer `b`. 0, or -1 if the console refused it (the buffer
 * is then still the caller's). The buffer's address is read again by the console's USB layer when
 * the transfer is reaped, so it stays the endpoint's until then. */
static int start_rx_into(int i, int b)
{
    struct usb_fs_endpoint *ep = &g_endpoints[i];

    g_buffer[i][0] = rx_buffer(b);
    g_length[i][0] = (uint32_t)g.rx_bytes;
    ep->nFrames = 1;
    ep->aFrames = 0;
    ep->status = 0;
    if (start_endpoint(i) != 0) {
        rx_refused(g.rx_pending, "one more was refused");
        return -1;
    }
    g.rx_buf[i] = b;
    g.rx_busy[i] = 1;
    g.rx_pending++;
    return 0;
}

/* Classic: endpoint `i` always fills buffer `i`. */
static void start_rx(int i)
{
    (void)start_rx_into(i, i);
}

static void free_push(int b)
{
    if (g.free_count < VND_MAX_RX) g.free_buf[g.free_count++] = b;
}

/* Pipelined: a filled buffer for the lwIP thread, in the order the transfers came back. */
static void queue_push(int b, size_t len)
{
    int slot;

    if (g.queue_count >= VND_MAX_RX) { /* cannot happen: there are no more buffers than slots */
        free_push(b);
        return;
    }
    slot = (g.queue_head + g.queue_count) % VND_MAX_RX;
    g.queue_buf[slot] = b;
    g.queue_len[slot] = (int)len;
    g.queue_count++;
    perf_max(&g_perf.q_max, (uint64_t)g.queue_count);
    pthread_cond_signal(&g_queued);
}

/* Starts the transfer being filled, if the queue has room. */
static void launch(void)
{
    struct tx_transfer *t;
    struct usb_fs_endpoint *ep;

    if (g.fill < 0 || g.outstanding >= g.set.queue) return;
    if (g.tx_reset && g.outstanding) return;    /* the endpoint is reset with nothing else on it */
    t = &g.tx[g.fill];
    if (!t->frames) return;
    ep = &g_endpoints[EP_TX0 + g.fill];
    g_length[EP_TX0 + g.fill][0] = (uint32_t)t->used;
    ep->nFrames = 1;
    ep->aFrames = 0;
    ep->status = 0;
    if (g.tx_reset) ep->flags |= USB_FS_FLAG_CLEAR_STALL;
    else ep->flags &= (uint8_t)~USB_FS_FLAG_CLEAR_STALL;
    if (start_endpoint(EP_TX0 + g.fill) != 0) {
        t->frames = 0;
        t->used = 0;
        return;
    }
    g.tx_reset = 0;
    t->busy = 1;
    g.outstanding++;
    g.fill = -1;
}

static void finish_tx(int i, unsigned status)
{
    struct tx_transfer *t = &g.tx[i];

    if (status) {
        note_error(ERR_OUT, (int)status);
        g.tx_reset = 1;
        if (!g.tx_failed_run++) g.tx_failed_since = now_ns();
        else if (g.tx_failed_run >= TX_DEAD_FAILURES && now_ns() - g.tx_failed_since >= TX_DEAD_MS * 1000000LL)
            lose("bulk OUT failures in a row:", (int)g.tx_failed_run);
    } else {
        if (g.tx_failed_run) say("bulk OUT works again after %u failures", g.tx_failed_run);
        g.tx_failed_run = 0;
        g.tx_done++;
        perf_add(&g_perf.tx_xfers, 1);
    }
    t->busy = 0;
    t->frames = 0;
    t->used = 0;
    g.outstanding--;
    launch();
}

static void finish_rx(int i, unsigned status)
{
    int b = g.rx_buf[i];

    g.rx_busy[i] = 0;
    g.rx_pending--;
    if (status) {
        g.rx_errors++;
        note_error(ERR_IN, (int)status);
        if (status == USB_STATUS_STALLED) g_endpoints[i].flags |= USB_FS_FLAG_CLEAR_STALL;
        rx_refused(0, "a bulk IN failed");
        if (g.rx_errors >= MAX_RX_ERRORS) lose("bulk IN failures:", (int)g.rx_errors);
        if (g.mode == VND_RX_PIPELINED) free_push(b);
        return;
    }
    g.rx_done++;
    g_endpoints[i].flags &= (uint8_t)~USB_FS_FLAG_CLEAR_STALL;
    if (g.mode == VND_RX_PIPELINED) {
        size_t len = g_endpoints[i].aFrames ? g_length[i][0] : 0;

        if (len) queue_push(b, len);
        else free_push(b);
        return;
    }
    if (g.done_count < VND_MAX_RX) g.done[g.done_count++] = i;
}

/* Takes every finished transfer. Received ones stay in g.done for the receive thread. */
static int reap(void)
{
    int taken = 0, rx_taken = 0;

    for (;;) {
        struct usb_fs_complete done;
        unsigned status;
        int i;

        memset(&done, 0, sizeof done);
        if (ioctl(g.fd, USB_FS_COMPLETE, &done) != 0) {
            int code = errno;

            if (code != EBUSY) {
                note_error(ERR_COMPLETE, code);
                if (dead_errno(code)) lose("USB_FS_COMPLETE errno", code);
            }
            /* Every receive transfer came back and none is waiting: until the receive thread
             * re-arms one, the chip has nowhere to put what arrives (perf.h). */
            if (taken) {
                if (rx_taken) {
                    if (g.rx_pending == 0) perf_add(&g_perf.ring_empty, 1);
                    /* how many were still waiting for the chip when a batch came back */
                    perf_add(&g_perf.ring_reaps, 1);
                    perf_add(&g_perf.ring_waiting, (uint64_t)g.rx_pending);
                }
                perf_max(&g_perf.batch_max, (uint64_t)taken);
            }
            return taken;
        }
        taken++;
        i = done.ep_index;
        status = g_endpoints[i].status;
        if (i >= EP_TX0) {
            finish_tx(i - EP_TX0, status);
        } else {
            rx_taken++;
            finish_rx(i, status);
        }
    }
}

static int wait_for_completion(int ms)
{
    struct pollfd pfd;

    pfd.fd = g.fd;
    pfd.events = POLLIN | POLLRDNORM;
    pfd.revents = 0;
    return poll(&pfd, 1, ms);
}

/* ---- receive thread(s) --------------------------------------------------- */

/* The core the calling thread runs on (the APIC id CPUID reports, halved as the helper's own
 * clock measurement reads it), +1 so that 0 means "not known"; for the status, never a decision. */
static uint64_t core_now(void)
{
#if defined(__x86_64__)
    uint32_t a, b, c, d;

    __asm__ volatile("cpuid" : "=a"(a), "=b"(b), "=c"(c), "=d"(d) : "a"(1u), "c"(0u));
    (void)a;
    (void)c;
    (void)d;
    return (uint64_t)((b >> 24) >> 1) + 1;
#else
    return 0;
#endif
}

static void sample_core(uint64_t *field, unsigned *count)
{
    if ((*count)++ % CORE_SAMPLE == 0) __atomic_store_n(field, core_now(), __ATOMIC_RELAXED);
}

static void deliver_buffer(const uint8_t *data, size_t len)
{
    size_t count = 0, k;
    int result = rtl_rx_scan(g_chip, data, len, g_views, MAX_FRAMES, &count);

    if (result) {                       /* the frames before the bad descriptor still go up */
        pthread_mutex_lock(&g_lock);
        note_error(ERR_SCAN, result);
        pthread_mutex_unlock(&g_lock);
    }

    for (k = 0; k < count; k++) {
        g_frames[k].data = g_views[k].data;
        g_frames[k].len = g_views[k].len;
        g_frames[k].csum = g_rx_csum ? rtl_rx_csum(g_chip, &g_views[k]) : 0;
    }
    perf_add(&g_perf.xfers, 1);
    perf_add(&g_perf.xfer_bytes, len);
    perf_add(&g_perf.xfer_frames, count);
    if (count) {
        uint64_t t0 = perf_ticks();

        g.hooks.frames(g_frames, (int)count);
        perf_add(&g_perf.rx_lwip, perf_ticks() - t0);
    }
}

static void deliver_frames(void)
{
    int indexes[VND_MAX_RX], ready, i;

    pthread_mutex_lock(&g_lock);
    ready = g.done_count;
    memcpy(indexes, g.done, sizeof indexes[0] * (size_t)ready);
    g.done_count = 0;
    pthread_mutex_unlock(&g_lock);
    for (i = 0; i < ready; i++) {
        int k = indexes[i];
        size_t len = g_endpoints[k].aFrames ? g_length[k][0] : 0;

        if (len) deliver_buffer(rx_buffer(k), len);
        pthread_mutex_lock(&g_lock);
        if (!g.gone && g.rx_pending < g.set.rx_depth) start_rx(k);
        pthread_mutex_unlock(&g_lock);
    }
}

/* Fills up after a larger rx_depth, or after a transfer failed (classic), and after every reap
 * and every buffer lwIP gave back (pipelined): every idle endpoint gets a free buffer until the
 * depth is reached. With none free, lwIP is behind: counted (rx_starved), and the endpoint waits
 * for the next buffer lwIP gives back. */
static void refill_rx(void)
{
    int i;

    for (i = 0; i < g.rx_eps && g.rx_pending < g.set.rx_depth && !g.gone; i++) {
        if (g.rx_busy[i]) continue;
        if (g.mode != VND_RX_PIPELINED) {
            start_rx(i);
            continue;
        }
        if (!g.free_count) {
            perf_add(&g_perf.rx_starved, 1);
            break;
        }
        if (start_rx_into(i, g.free_buf[g.free_count - 1]) != 0) break;
        g.free_count--;
    }
}

/* Classic: reap, hand to lwIP, start again, in one thread. Pipelined: reap and start again only;
 * the filled buffers go to the queue (finish_rx). */
static void *receive_thread(void *unused)
{
    int ready = 0;
    unsigned samples = 0;
    uint64_t t0 = perf_ticks();

    (void)unused;
    for (;;) {
        int taken;
        uint64_t t1;

        pthread_mutex_lock(&g_lock);
        if (g.stop || g.gone) {
            pthread_cond_broadcast(&g_queued);
            pthread_mutex_unlock(&g_lock);
            return NULL;
        }
        taken = reap();
        if (g.mode == VND_RX_PIPELINED || !g.done_count) refill_rx();
        pthread_mutex_unlock(&g_lock);
        if (g.mode != VND_RX_PIPELINED) deliver_frames();
        if (taken) sample_core(&g_perf.rx_core, &samples);
        if (vnd_rx_next(&ready, taken) != VND_RX_REAP) {
            if (ready > 0) {            /* a poll that stays ready must not spin (vendor.h) */
                t1 = perf_ticks();
                usleep(50);
                perf_add(&g_perf.rx_nap, perf_ticks() - t1);
                perf_add(&g_perf.naps, 1);
            }
            t1 = perf_ticks();
            ready = wait_for_completion(POLL_MS);
            perf_add(&g_perf.rx_poll, perf_ticks() - t1);
        }
        t1 = perf_ticks();
        perf_add(&g_perf.rx_loop, t1 - t0);
        t0 = t1;
    }
}

static void deadline_in(struct timespec *ts, int ms)
{
    clock_gettime(CLOCK_REALTIME, ts);
    ts->tv_nsec += (long)ms * 1000000L;
    ts->tv_sec += ts->tv_nsec / 1000000000L;
    ts->tv_nsec %= 1000000000L;
}

/* Pipelined: takes the filled buffers in order, hands their frames to lwIP, gives each buffer
 * back and starts any endpoint that was waiting for one. */
static void *deliver_thread(void *unused)
{
    unsigned samples = 0;
    uint64_t t0 = perf_ticks();

    (void)unused;
    pthread_mutex_lock(&g_lock);
    for (;;) {
        int buf, len;
        uint64_t t1;

        if (g.stop || g.gone) break;
        if (!g.queue_count) {
            struct timespec until;

            t1 = perf_ticks();
            deadline_in(&until, DELIVER_WAIT_MS);
            (void)pthread_cond_timedwait(&g_queued, &g_lock, &until);
            perf_add(&g_perf.lw_wait, perf_ticks() - t1);
            continue;
        }
        buf = g.queue_buf[g.queue_head];
        len = g.queue_len[g.queue_head];
        perf_add(&g_perf.q_pops, 1);
        perf_add(&g_perf.q_waiting, (uint64_t)g.queue_count);
        g.queue_head = (g.queue_head + 1) % VND_MAX_RX;
        g.queue_count--;
        pthread_mutex_unlock(&g_lock);
        deliver_buffer(rx_buffer(buf), (size_t)len);
        sample_core(&g_perf.lw_core, &samples);
        pthread_mutex_lock(&g_lock);
        free_push(buf);
        refill_rx();
        t1 = perf_ticks();
        perf_add(&g_perf.lw_loop, t1 - t0);
        t0 = t1;
    }
    pthread_mutex_unlock(&g_lock);
    return NULL;
}

/* ---- public -------------------------------------------------------------- */

static int open_endpoint(int index, unsigned endpoint, uint32_t bufsize, uint32_t *got_bufsize, uint32_t *got_packet)
{
    struct usb_fs_open op;

    memset(&op, 0, sizeof op);
    op.ep_index = (uint8_t)index;
    op.ep_no = (uint8_t)endpoint;
    op.max_bufsize = bufsize;
    op.max_frames = 1;
    if (ioctl(g.fd, USB_FS_OPEN, &op) != 0) return -1;
    *got_bufsize = op.max_bufsize;
    *got_packet = op.max_packet_length;
    return 0;
}

static void close_endpoint(int index)
{
    struct usb_fs_close op;

    memset(&op, 0, sizeof op);
    op.ep_index = (uint8_t)index;
    (void)ioctl(g.fd, USB_FS_CLOSE, &op);
}

int vnd_rx_kib_clamp(int kib)
{
    if (kib <= 0) return 0;
    kib = (kib + 15) / 16 * 16;
    return kib < VND_RX_MIN_KIB ? VND_RX_MIN_KIB : kib > VND_RX_MAX_KIB ? VND_RX_MAX_KIB : kib;
}

int vnd_rx_buffers_in(size_t pool, int bytes)
{
    int n = bytes > 0 ? (int)(pool / (size_t)bytes) : 0;

    return n > VND_MAX_RX ? VND_MAX_RX : n;
}

int vnd_rx_buffers_for(int bytes)
{
    return vnd_rx_buffers_in(VND_RX_POOL, bytes);
}

int vnd_rx_endpoints_for(int buffers, int deep)
{
    return deep && buffers > VND_RX_DEEP_DEPTH ? VND_RX_DEEP_DEPTH : buffers;
}

void vnd_set_rx_deep(int on)
{
    g_rx_want_deep = on != 0;
}

int vnd_rx_deep(void)
{
    return g.deep;
}

int vnd_rx_serving_depth(void)
{
    return g.deep ? VND_RX_DEEP_DEPTH : VND_RX_SERVING;
}

void vnd_set_rx(int kib, enum vnd_rx_mode mode)
{
    g_rx_want_kib = vnd_rx_kib_clamp(kib);
    g_rx_want_mode = mode == VND_RX_CLASSIC ? VND_RX_CLASSIC : VND_RX_PIPELINED;
}

int vnd_rx_kib(void)
{
    return g.rx_bytes / 1024;
}

int vnd_rx_buffers(void)
{
    return g.rx_bufs;
}

enum vnd_rx_mode vnd_rx_mode(void)
{
    return g.mode;
}

const char *vnd_rx_why(void)
{
    return g.rx_why ? g.rx_why : "";
}

/* Opens the receive endpoints for transfers of `bytes`: 0, or -1 with every one it opened
 * closed again. */
static int open_rx(unsigned bulk_in, int bytes)
{
    uint32_t got = 0, packet = 0;
    int i, bufs = vnd_rx_buffers_in(g_rx_mem_bytes, bytes), n = vnd_rx_endpoints_for(bufs, g.deep);

    for (i = 0; i < n; i++) {
        got = 0;
        if (open_endpoint(i, bulk_in, (uint32_t)bytes, &got, &packet) != 0 || got < (uint32_t)bytes) {
            say("USB_FS_OPEN bulk IN %d of %d KiB: errno %d, max_bufsize=%u", i, bytes / 1024, errno, got);
            if (got) close_endpoint(i);
            while (i-- > 0) close_endpoint(i);
            return -1;
        }
    }
    g.rx_bytes = bytes;
    g.rx_bufs = bufs;
    g.rx_eps = n;
    return 0;
}

int vnd_open(int fd, enum rtl_chip chip, unsigned bulk_in, unsigned bulk_out, const struct vnd_hooks *hooks)
{
    struct usb_fs_init init;
    struct rtl_format format;
    uint32_t got = 0, packet = 0;
    int i, want = g_rx_want_kib ? g_rx_want_kib * 1024 : VND_RX_BYTES;

    if (rtl_get_format(chip, &format) != 0) return -1;
    g_chip = chip;
    g_tx_align = format.tx_align;
    g_tx_header = format.tx_header;
    memset(&g, 0, sizeof g);
    g.fd = fd;
    g.hooks = *hooks;
    g.fill = -1;
    g.tx_limit = VND_TX_BYTES;
    g.rx_cap = VND_MAX_RX;
    g.mode = g_rx_want_mode;
    g.rx_why = "";
    set_rx_depth(VND_RX_SAFE);
    g.set.queue = 1;
    g.set.tx_bytes = 16 * 1024;
    memset(g_endpoints, 0, sizeof g_endpoints);
    for (i = 0; i < EP_COUNT; i++) {
        g_buffer[i][0] = i < EP_TX0 ? NULL : (void *)g_tx_data[i - EP_TX0];
        g_endpoints[i].ppBuffer = g_buffer[i];
        g_endpoints[i].pLength = g_length[i];
        g_endpoints[i].flags = i < EP_TX0 ? USB_FS_FLAG_SINGLE_SHORT_OK : 0;
        g_endpoints[i].timeout = i < EP_TX0 ? 0 : TX_TIMEOUT_MS;
    }
    memset(&init, 0, sizeof init);
    init.pEndpoints = g_endpoints;
    init.ep_index_max = EP_COUNT;
    if (ioctl(fd, USB_FS_INIT, &init) != 0) {
        say("USB_FS_INIT: errno %d", errno);
        return -1;
    }
    g.opened = 1;
    if (g_rx_want_deep && g.mode == VND_RX_PIPELINED) {
        uint8_t *mem = malloc(VND_RX_DEEP_POOL);

        if (mem) {
            g_rx_mem = mem;
            g_rx_mem_bytes = VND_RX_DEEP_POOL;
            g.deep = 1;
        } else {
            g.rx_why = "not enough memory for more receive buffers";
            say("maximum speed: no memory for %d KiB of receive buffers, the usual ones instead", VND_RX_DEEP_POOL / 1024);
        }
    }
    if (open_rx(bulk_in, want) != 0 && g.deep) {
        /* "Maximum speed"'s endpoints refused: the usual buffers and endpoints, then as below. */
        say("maximum speed: %d receive transfers of %d KiB refused, the usual ones instead", VND_RX_DEEP_DEPTH, want / 1024);
        g.deep = 0;
        g.rx_why = "the console's USB layer did not take more receive transfers";
        free(g_rx_mem);
        g_rx_mem = g_rx_pool;
        g_rx_mem_bytes = VND_RX_POOL;
        if (open_rx(bulk_in, want) == 0) goto opened;
    } else if (g.rx_bytes) {
        goto opened;
    }
    /* A larger size the console does not take: the size every console took. */
    if (want == VND_RX_BYTES || open_rx(bulk_in, VND_RX_BYTES) != 0) return -1;
    g.rx_why = "the console's USB layer did not take the larger receive transfers";
    say("receive transfers: %d KiB refused, %d KiB as before", want / 1024, VND_RX_BYTES / 1024);
opened:
    for (i = 0; i < g.rx_eps; i++) g_buffer[i][0] = rx_buffer(i);
    if (g.mode == VND_RX_PIPELINED)
        for (i = g.rx_bufs - 1; i >= 0; i--) free_push(i);
    __atomic_store_n(&g_perf.rx_kib, (uint64_t)(g.rx_bytes / 1024), __ATOMIC_RELAXED);
    __atomic_store_n(&g_perf.rx_mode, (uint64_t)g.mode, __ATOMIC_RELAXED);
    for (i = EP_TX0; i < EP_COUNT; i++) {
        if (open_endpoint(i, bulk_out, VND_TX_BYTES, &got, &packet) != 0) {
            say("USB_FS_OPEN bulk OUT: errno %d", errno);
            return -1;
        }
        if (got < (uint32_t)g.tx_limit) g.tx_limit = (int)got;
    }
    checkpoint();
    return g.tx_limit >= VND_MIN_TX ? 0 : -1;
}

static int spawn(pthread_t *thread, void *(*main)(void *))
{
    pthread_attr_t attr;
    int result;

    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, THREAD_STACK);
    result = pthread_create(thread, &attr, main, NULL);
    pthread_attr_destroy(&attr);
    if (result) say("pthread_create: %d", result);
    return result;
}

int vnd_start(void)
{
    int i;

    pthread_mutex_lock(&g_lock);
    if (g.mode == VND_RX_PIPELINED) refill_rx();
    else
        for (i = 0; i < g.set.rx_depth && i < g.rx_eps; i++) start_rx(i);
    pthread_mutex_unlock(&g_lock);
    if (g.mode == VND_RX_PIPELINED) {
        if (spawn(&g.deliver, deliver_thread) != 0) return -1;
        g.deliver_running = 1;
    }
    if (spawn(&g.thread, receive_thread) != 0) return -1;
    g.thread_running = 1;
    return 0;
}

void vnd_close(void)
{
    struct usb_fs_uninit uninit;

    pthread_mutex_lock(&g_lock);
    g.stop = 1;
    pthread_cond_broadcast(&g_queued);
    pthread_mutex_unlock(&g_lock);
    if (g.thread_running) pthread_join(g.thread, NULL);
    if (g.deliver_running) pthread_join(g.deliver, NULL);
    g.thread_running = g.deliver_running = 0;
    if (g.opened)
        say("usb: out %lu ok, %lu failed; in %lu ok, %lu failed, %lu cut short; start errors %lu, completion errors %lu", g.tx_done,
            g.errors[ERR_OUT], g.rx_done, g.errors[ERR_IN], g.errors[ERR_SCAN], g.errors[ERR_START], g.errors[ERR_COMPLETE]);
    if (g.opened && !g.gone) {
        memset(&uninit, 0, sizeof uninit);
        if (ioctl(g.fd, USB_FS_UNINIT, &uninit) != 0) say("USB_FS_UNINIT: errno %d", errno);
    }
    if (g.gone) adapter_gone = 1;
    g.opened = 0;
    /* "Maximum speed"'s buffers, once nothing can reach them: kept when the adapter was lost
     * without an uninit (the process ends soon after). */
    if (g_rx_mem != g_rx_pool && !g.gone) {
        free(g_rx_mem);
        g_rx_mem = g_rx_pool;
        g_rx_mem_bytes = VND_RX_POOL;
    }
}

static int clamp(int value, int low, int high)
{
    return value < low ? low : value > high ? high : value;
}

void vnd_set_large(int on, size_t frame_max)
{
    g_frame_max = on ? frame_max : MAX_FRAME;
    g_rx_csum = on != 0;
}

int vnd_tx_limit(void)
{
    return g.tx_limit;
}

void vnd_configure(const struct vnd_settings *wanted)
{
    pthread_mutex_lock(&g_lock);
    set_rx_depth(clamp(wanted->rx_depth, 1, g.rx_cap < g.rx_eps ? g.rx_cap : g.rx_eps));
    g.set.queue = clamp(wanted->queue, 1, VND_MAX_QUEUE);
    g.set.tx_bytes = clamp(wanted->tx_bytes, VND_MIN_TX, g.tx_limit);
    if (g.fill >= 0 && g.tx[g.fill].frames) launch();
    pthread_mutex_unlock(&g_lock);
}

int vnd_gone(void)
{
    int gone;

    pthread_mutex_lock(&g_lock);
    gone = g.gone;
    pthread_mutex_unlock(&g_lock);
    return gone;
}

void vnd_counts(struct vnd_counts *out)
{
    int i;

    pthread_mutex_lock(&g_lock);
    out->tx_done = g.tx_done;
    out->rx_done = g.rx_done;
    for (i = 0; i < ERR_KINDS; i++) out->errors[i] = g.errors[i];
    pthread_mutex_unlock(&g_lock);
}

static size_t next_header(const struct tx_transfer *t)
{
    return (t->used + g_tx_align - 1) & ~(g_tx_align - 1);
}

uint8_t *vnd_tx_reserve(void)
{
    long long deadline = now_ns() + RESERVE_TIMEOUT_MS * 1000000LL;
    uint64_t waited = 0;

    pthread_mutex_lock(&g_lock);
    for (;;) {
        int i;

        if (g.gone || g.stop) break;
        if (g.fill < 0)
            for (i = 0; i < TX_TRANSFERS; i++)
                if (!g.tx[i].busy) {
                    g.fill = i;
                    break;
                }
        if (g.fill >= 0) {
            size_t header = next_header(&g.tx[g.fill]);

            if (header + g_tx_header + g_frame_max <= (size_t)g.set.tx_bytes) {
                if (waited) {
                    perf_add(&g_perf.tx_wait, perf_ticks() - waited);
                    perf_add(&g_perf.tx_waits, 1);
                }
                return g_tx_data[g.fill] + header + g_tx_header;  /* the commit unlocks */
            }
        }
        if (!waited) waited = perf_ticks();
        if (now_ns() >= deadline) break;
        if (!reap()) {
            pthread_mutex_unlock(&g_lock);
            wait_for_completion(1);
            pthread_mutex_lock(&g_lock);
        }
    }
    if (waited) {
        perf_add(&g_perf.tx_wait, perf_ticks() - waited);
        perf_add(&g_perf.tx_waits, 1);
    }
    pthread_mutex_unlock(&g_lock);
    return NULL;
}

void vnd_tx_commit(size_t len)
{
    struct tx_transfer *t = &g.tx[g.fill];
    size_t header = next_header(t);
    uint8_t *slot = g_tx_data[g.fill] + header + g_tx_header;

    if (len < MIN_FRAME) {
        memset(slot + len, 0, MIN_FRAME - len);
        len = MIN_FRAME;
    }
    rtl_tx_header(g_chip, g_tx_data[g.fill] + header, len);
    t->used = header + g_tx_header + len;
    t->frames++;
    launch();
    pthread_mutex_unlock(&g_lock);
}

