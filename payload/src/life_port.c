/* The "still running" port (#903): see life_port.h. */
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include "life_port.h"
#include "power_phase.h"

/* How long a start-up keeps trying to take the port from a helper that is still exiting. Its exit
 * is bounded by its watchdog (8 s, 60 s while a Sony call runs). */
#define LIFE_PORT_TRY_MS 90000
#define LIFE_PORT_STEP_MS 500
/* The listener is checked this often for a wake (it waits in poll, never in accept). */
#define LIFE_PORT_POLL_MS 1000
/* A listener failing this long is bound again. */
#define LIFE_PORT_BROKEN_MS 3000

static int life_port_bind(void) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
    /* accept after poll must never block: a connection can go away in between. */
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) (void)fcntl(fd, F_SETFL, fl | O_NONBLOCK);
    int one = 1;
    /* Never SO_REUSEPORT: two helpers must not hold it at once, that is the point. */
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    struct sockaddr_in a;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(LIFE_PORT);
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(fd, (struct sockaddr *)&a, sizeof a) != 0 || listen(fd, 16) != 0) {
        int e = errno;
        close(fd);
        errno = e;
        return -1;
    }
    return fd;
}

/* Takes the port, trying for up to LIFE_PORT_TRY_MS (a predecessor still exiting holds it). */
static int life_port_take(void) {
    for (int waited = 0; waited <= LIFE_PORT_TRY_MS; waited += LIFE_PORT_STEP_MS) {
        int fd = life_port_bind();
        if (fd >= 0) return fd;
        usleep(LIFE_PORT_STEP_MS * 1000);
    }
    return -1;
}

static long long life_port_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* Takes the port, and keeps trying every LIFE_PORT_RETRY_MS after the first LIFE_PORT_TRY_MS: a
 * port that stays closed makes the app wait a fixed time for every helper send (#903). */
static int life_port_take_forever(const char *why) {
    int fd = life_port_take();
    long long last_log = 0;
    while (fd < 0) {
        if (life_port_log_due(life_port_now_ms(), &last_log))
            fprintf(stderr, "life port: could not take :%d %s (%s); trying again every %d s\n", LIFE_PORT, why,
                    strerror(errno), LIFE_PORT_RETRY_MS / 1000);
        usleep(LIFE_PORT_RETRY_MS * 1000);
        fd = life_port_bind();
    }
    if (last_log != 0) fprintf(stderr, "life port: took :%d after all\n", LIFE_PORT);
    return fd;
}

static void *life_port_main(void *arg) {
    (void)arg;
    int fd = life_port_take_forever("at start-up");
    fprintf(stderr, "life port: :%d open until this helper is gone\n", LIFE_PORT);
    unsigned wakes = power_phase_wakes();
    int failing_ms = 0;
    /* Accept and drop at once, so a full queue never looks like a closed port. The fd is closed here
     * only to bind it again; the process's end closes the last one. */
    for (;;) {
        /* On 13.60 the helper survives rest but its listeners go deaf: after a wake (power_phase.h),
         * or when the listener keeps failing (the network went away under it), bind it again, or
         * the app would take this helper for gone while it still runs (#903). */
        unsigned w = power_phase_wakes();
        if (w != wakes || failing_ms >= LIFE_PORT_BROKEN_MS) {
            fprintf(stderr, "life port: %s; binding :%d again\n",
                    w != wakes ? "the console woke from rest" : "the listener keeps failing", LIFE_PORT);
            wakes = w;
            failing_ms = 0;
            close(fd);
            fd = life_port_take_forever("again");
            continue;
        }
        struct pollfd p = {fd, POLLIN, 0};
        int r = poll(&p, 1, LIFE_PORT_POLL_MS);
        if (r == 0) continue;
        if (r < 0 || (p.revents & (POLLERR | POLLNVAL))) {
            if (r < 0 && errno == EINTR) continue;
            failing_ms += LIFE_PORT_POLL_MS;
            usleep(100 * 1000);
            continue;
        }
        int c = accept(fd, NULL, NULL);
        if (c >= 0) {
            close(c);
            failing_ms = 0;
            continue;
        }
        int failing = 0;
        int wait_ms = life_port_accept_backoff_ms(errno, &failing);
        if (failing) failing_ms += wait_ms;
        if (wait_ms > 0) usleep((useconds_t)wait_ms * 1000u);
    }
    return NULL;
}

void life_port_start(void) {
    pthread_t t;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&t, &attr, life_port_main, NULL) != 0)
        fprintf(stderr, "life port: no thread; the app waits a fixed time instead\n");
    pthread_attr_destroy(&attr);
}
