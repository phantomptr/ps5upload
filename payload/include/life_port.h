#ifndef PS5UPLOAD_LIFE_PORT_H
#define PS5UPLOAD_LIFE_PORT_H

/* The "still running" port (#903). Open from start-up until the process is gone: the kernel closes
 * it when the process ends. The one exception: after a wake from rest (power_phase_wakes moved) or
 * a listener that keeps failing, it is closed and bound again at once (on 13.60 the helper survives
 * rest but its listeners go deaf). The app waits for it to close before it sends a new
 * helper, because the helper's own port (9120) closes when its stop begins, seconds before the
 * process is really gone. */
#include <errno.h>

#define LIFE_PORT 9121

/* Binds and serves the port on a thread of its own. A predecessor still holding it (a helper that
 * is still exiting) is waited for in the background; nothing else waits on this. */
void life_port_start(void);

/* When the port cannot be taken (after LIFE_PORT_TRY_MS at start-up, or after a rebind), it is tried
 * again every LIFE_PORT_RETRY_MS for as long as the helper runs, logging at most once per
 * LIFE_PORT_LOG_EVERY_MS: the port must not stay closed until the next helper start. */
#define LIFE_PORT_RETRY_MS 5000
#define LIFE_PORT_LOG_EVERY_MS (5 * 60 * 1000)
/* poll said a connection waits but accept found none (it went away in between): wait this long
 * before polling again, so a listener that keeps saying "ready" never spins. */
#define LIFE_PORT_EMPTY_ACCEPT_MS 50

/* Pure decisions (host self-test). Log a "still cannot take the port" line now? now_ms is a
 * monotonic clock, *last_ms the time of the previous line (0 = none yet); updated when it says 1. */
static inline int life_port_log_due(long long now_ms, long long *last_ms) {
    if (*last_ms != 0 && now_ms - *last_ms < LIFE_PORT_LOG_EVERY_MS) return 0;
    *last_ms = now_ms != 0 ? now_ms : 1;
    return 1;
}

/* After accept failed with errno e: how long to wait before polling again (ms), and whether it
 * counts toward a listener that keeps failing (*failing). A connection gone between poll and accept
 * (EAGAIN, EWOULDBLOCK, ECONNABORTED) or a signal (EINTR) is not a failure. */
static inline int life_port_accept_backoff_ms(int e, int *failing) {
    *failing = 0;
    if (e == EINTR) return 0;
    if (e == EAGAIN || e == EWOULDBLOCK || e == ECONNABORTED) return LIFE_PORT_EMPTY_ACCEPT_MS;
    *failing = 1;
    return 100;
}

#endif
