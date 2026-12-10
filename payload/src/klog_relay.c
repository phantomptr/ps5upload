/* The kernel log from a local log server when /dev/klog is held elsewhere. See klog_relay.h. */
#include "klog_relay.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "power_phase.h"
#include "proc_identity.h"

size_t klog_ansi_strip(klog_ansi_t *st, char *buf, size_t len) {
    size_t w = 0;
    for (size_t r = 0; r < len; r++) {
        unsigned char c = (unsigned char)buf[r];
        switch (st->state) {
        case 0:
            if (c == 0x1b) {
                st->state = 1;
            } else {
                buf[w++] = (char)c;
            }
            break;
        case 1:
            /* ESC [ starts a CSI sequence; any other byte ends a two-byte escape. */
            st->state = c == '[' ? 2 : 0;
            break;
        default:
            /* CSI parameters and intermediates run until a final byte 0x40..0x7e. */
            if (c >= 0x40 && c <= 0x7e) st->state = 0;
            break;
        }
    }
    return w;
}

int klog_use_relay(int open_failed, long read_n, int (*relay_up)(void)) {
    if (!open_failed && read_n > 0) return 0;
    return relay_up != NULL && relay_up();
}

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cv = PTHREAD_COND_INITIALIZER;
static char g_ring[KLOG_RELAY_RING];
static size_t g_head; /* oldest byte */
static size_t g_len;  /* bytes held */
static int g_running;
static atomic_int g_connected;
static atomic_uint g_conn_wakes; /* power_phase_wakes() when the live connection was made */
static atomic_int g_port = KLOG_RELAY_PORT;

void klog_relay_set_port(int port) { atomic_store(&g_port, port); }

static int64_t mono_s(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec;
}

/* Non-blocking connect that gives up after KLOG_RELAY_CONNECT_MS; the socket stays non-blocking
 * (the reader waits in poll). */
static int relay_connect(void) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) != 0) {
        close(fd);
        return -1;
    }
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons((unsigned short)atomic_load(&g_port));
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&sa, sizeof(sa)) != 0) {
        if (errno != EINPROGRESS && errno != EINTR) {
            close(fd);
            return -1;
        }
        struct pollfd p = {fd, POLLOUT, 0};
        int r;
        do {
            r = poll(&p, 1, KLOG_RELAY_CONNECT_MS);
        } while (r < 0 && errno == EINTR);
        int err = 0;
        socklen_t el = sizeof(err);
        if (r <= 0 || getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &el) != 0 || err != 0) {
            close(fd);
            return -1;
        }
    }
    return fd;
}

static void ring_put(const char *p, size_t n) {
    pthread_mutex_lock(&g_mu);
    for (size_t i = 0; i < n; i++) {
        size_t at = (g_head + g_len) % KLOG_RELAY_RING;
        g_ring[at] = p[i];
        if (g_len < KLOG_RELAY_RING) {
            g_len++;
        } else {
            g_head = (g_head + 1) % KLOG_RELAY_RING; /* full: the oldest byte goes */
        }
    }
    pthread_cond_broadcast(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

/* One connection at a time to the log server; reconnects every 2 s while it is gone. Waits in poll
 * (never in recv), so a wake from rest or a connection silent for KLOG_RELAY_SILENT_S is noticed
 * and replaced: on 13.60 a socket can go deaf across rest without ever failing. */
static void *relay_thread(void *arg) {
    int fd = (int)(long)arg;
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);
    klog_ansi_t ansi = {0};
    char buf[2048];
    unsigned wakes = atomic_load(&g_conn_wakes);
    int64_t last_rx = mono_s();
    for (;;) {
        if (fd < 0) {
            sleep(2);
            wakes = power_phase_wakes();
            fd = relay_connect();
            ansi.state = 0;
            last_rx = mono_s();
            if (fd >= 0) {
                atomic_store(&g_conn_wakes, wakes);
                atomic_store(&g_connected, 1);
            }
            continue;
        }
        struct pollfd p = {fd, POLLIN, 0};
        int r = poll(&p, 1, KLOG_RELAY_POLL_MS);
        int drop = 0;
        if (power_phase_wakes() != wakes || mono_s() - last_rx >= KLOG_RELAY_SILENT_S) {
            drop = 1; /* a wake (the socket may be deaf) or a long silence: connect again */
        } else if (r < 0) {
            if (errno != EINTR) drop = 1;
        } else if (r > 0) {
            ssize_t n = recv(fd, buf, sizeof(buf), 0);
            if (n > 0) {
                last_rx = mono_s();
                size_t kept = klog_ansi_strip(&ansi, buf, (size_t)n);
                if (kept > 0) ring_put(buf, kept);
            } else if (n == 0 || (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK)) {
                drop = 1;
            }
        }
        if (drop) {
            atomic_store(&g_connected, 0);
            close(fd);
            fd = -1;
        }
    }
    return NULL;
}

int klog_relay_available(void) {
    pthread_mutex_lock(&g_mu);
    int running = g_running;
    pthread_mutex_unlock(&g_mu);
    /* A connection made before the latest wake is not trusted: the reader replaces it. */
    if (running) return atomic_load(&g_connected) && atomic_load(&g_conn_wakes) == power_phase_wakes();
    unsigned wakes = power_phase_wakes();
    int fd = relay_connect();
    if (fd < 0) return 0;
    pthread_mutex_lock(&g_mu);
    if (g_running) { /* another caller started it meanwhile */
        pthread_mutex_unlock(&g_mu);
        close(fd);
        return 1;
    }
    atomic_store(&g_conn_wakes, wakes);
    pthread_t t;
    if (pthread_create(&t, NULL, relay_thread, (void *)(long)fd) != 0) {
        pthread_mutex_unlock(&g_mu);
        close(fd);
        return 0;
    }
    pthread_detach(t);
    g_running = 1;
    atomic_store(&g_connected, 1);
    pthread_mutex_unlock(&g_mu);
    return 1;
}

size_t klog_relay_drain(char *buf, size_t cap, int wait_ms) {
    pthread_mutex_lock(&g_mu);
    if (g_len == 0 && wait_ms > 0) {
        struct timeval now;
        gettimeofday(&now, NULL);
        struct timespec until;
        long long ns = (long long)now.tv_usec * 1000 + (long long)wait_ms * 1000000;
        until.tv_sec = now.tv_sec + (time_t)(ns / 1000000000);
        until.tv_nsec = (long)(ns % 1000000000);
        while (g_len == 0) {
            if (pthread_cond_timedwait(&g_cv, &g_mu, &until) != 0) break;
        }
    }
    size_t n = g_len < cap ? g_len : cap;
    for (size_t i = 0; i < n; i++) buf[i] = g_ring[(g_head + i) % KLOG_RELAY_RING];
    g_head = (g_head + n) % KLOG_RELAY_RING;
    g_len -= n;
    pthread_mutex_unlock(&g_mu);
    return n;
}

void klog_relay_discard(void) {
    pthread_mutex_lock(&g_mu);
    g_head = 0;
    g_len = 0;
    pthread_mutex_unlock(&g_mu);
}

size_t klog_relay_pending(void) {
    pthread_mutex_lock(&g_mu);
    size_t n = g_len;
    pthread_mutex_unlock(&g_mu);
    return n;
}

size_t klog_read_result(int open_failed, long read_n, char *buf, size_t cap) {
    if (!open_failed && read_n > 0) {
        /* Ours worked: a relay started earlier (when /dev/klog was held) must not answer later with
         * lines from back then. Nothing is connected or started here. */
        klog_relay_discard();
        return (size_t)read_n;
    }
    if (klog_use_relay(open_failed, read_n, klog_relay_available)) return klog_relay_drain(buf, cap, 300);
    return 0;
}
