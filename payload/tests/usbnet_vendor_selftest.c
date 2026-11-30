/* The USB adapter daemon's receive depth (payload/usbnet/vendor.c, #986), on the host, with a fake
 * console USB layer behind ioctl() and poll():
 *   - serving asks for every receive transfer vnd_open set up, and a console that takes them all
 *     has all of them waiting for the chip;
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
        ((struct usb_fs_open *)arg)->max_packet_length = 1024;
    } else if (request == USB_FS_START) {
        int i = ((struct usb_fs_start *)arg)->ep_index;
        if (i < VND_MAX_RX) {
            if (g_pending >= g_take) {
                g_refusals++;
                errno = ENOMEM;
                rc = -1;
            } else {
                g_started[i] = 1;
                g_pending++;
            }
        }
    } else if (request == USB_FS_COMPLETE) {
        if (g_done_n) {
            ((struct usb_fs_complete *)arg)->ep_index = (uint8_t)g_done[--g_done_n];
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

static void no_frames(const struct frame *frames, int count) {
    (void)frames;
    (void)count;
}

static void reset(int take) {
    pthread_mutex_lock(&g_mu);
    g_take = take;
    g_pending = g_refusals = g_done_n = 0;
    memset(g_started, 0, sizeof g_started);
    pthread_mutex_unlock(&g_mu);
    pthread_mutex_lock(&g_said_mu);
    g_says = 0;
    pthread_mutex_unlock(&g_said_mu);
    adapter_gone = 0;
    memset(&g_perf, 0, sizeof g_perf);
}

static int run_up(int take) {
    static const struct vnd_hooks hooks = {no_frames};
    static const struct vnd_settings serving = {VND_MAX_RX, 1, VND_TX_BYTES};
    reset(take);
    if (vnd_open(3, RTL_8159, 1, 2, &hooks) != 0 || vnd_start() != 0) return -1;
    settle();
    if (locked_read(&g_pending) != VND_RX_SAFE) return -2; /* joining: the eight that ran before */
    vnd_configure(&serving);
    settle();
    return 0;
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
    printf("a console that takes every receive transfer\n");
    check(run_up(VND_MAX_RX) == 0, "opens, starts with eight");
    check(locked_read(&g_pending) == VND_MAX_RX, "serving: all 32 waiting for the chip");
    check(g_perf.rx_depth == VND_MAX_RX && !said("receive transfers:") && !vnd_gone(), "no fallback, nothing said");
    fail_one(5);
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
    printf("a console that takes twelve\n");
    check(run_up(12) == 0, "opens, starts with eight");
    check(locked_read(&g_pending) == 12, "serving: the twelve it took are waiting");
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

int main(void) {
    test_rule();
    test_all_taken();
    test_refused();
    if (failures) {
        printf("%d failure(s)\n", failures);
        return 1;
    }
    printf("all passed\n");
    return 0;
}
