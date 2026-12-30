#ifndef PS5UPLOAD_INSTALL_WAIT_H
#define PS5UPLOAD_INSTALL_WAIT_H

/* The wait for the installer daemon's answer to an install request (webui_pkg.c start_install).
 *
 * Sony's install call can run for minutes before the daemon answers, so the wait is a setting
 * (120 to 600 s). As one read of that length it outlived the console's install lock, which is
 * taken for 120 s and renewed while an install is watched: other devices stopped seeing that an
 * install runs. And a Stop was not seen until the wait was over.
 *
 * So the wait is made in short slices, and after each slice with no answer the caller's `tick`
 * runs: it renews the lock, and says whether the wait is to end (a Stop).
 *
 * Header-only, libc and sockets only, so the host self-test can include it
 * (payload/tests/install_wait_selftest.c). */

#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/types.h>
#include <time.h>

#define INSTALL_WAIT_SLICE_MS 1000

enum {
    INSTALL_WAIT_ANSWER = 0,   /* a line came (or as much of one as fits) */
    INSTALL_WAIT_NONE = -1,    /* the daemon closed the connection, or it failed, with no answer */
    INSTALL_WAIT_STOPPED = -2, /* `tick` ended the wait */
    INSTALL_WAIT_TIME_UP = -3  /* the whole wait went by with no answer */
};

/* The daemon's one-line answer from the connected socket `s` into `reply` (NUL-terminated, the
 * newline and what follows it cut), waiting at most `wait_ms` in all, `slice_ms` at a time. After a
 * slice in which nothing came, `tick(arg)` runs (tick may be NULL); when it answers non-zero the
 * wait ends there. Sets the socket's receive timeout. One of INSTALL_WAIT_*. */
static inline int install_wait_reply(int s, char *reply, size_t cap, long long wait_ms, int slice_ms,
                                     int (*tick)(void *), void *arg) {
    struct timespec t0, now;
    size_t got = 0;
    int time_up = 0;
    char *nl;
    if (!reply || cap < 2) return INSTALL_WAIT_NONE;
    reply[0] = '\0';
    if (slice_ms < 1) slice_ms = 1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    while (got + 1 < cap) {
        struct timeval tv;
        long long left;
        ssize_t n;
        clock_gettime(CLOCK_MONOTONIC, &now);
        left = wait_ms - ((long long)(now.tv_sec - t0.tv_sec) * 1000 + (now.tv_nsec - t0.tv_nsec) / 1000000);
        if (left <= 0) {
            time_up = 1;
            break;
        }
        if (left > slice_ms) left = slice_ms;
        tv.tv_sec = (time_t)(left / 1000);
        tv.tv_usec = (suseconds_t)((left % 1000) * 1000);
        (void)setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
        n = recv(s, reply + got, cap - 1 - got, 0);
        if (n > 0) {
            got += (size_t)n;
            if (memchr(reply, '\n', got)) break;
            continue;
        }
        if (n == 0) break; /* the daemon closed */
        if (errno == EINTR) continue;
        if (errno != EAGAIN && errno != EWOULDBLOCK) break;
        /* a slice went by with nothing */
        if (tick && tick(arg)) {
            reply[0] = '\0';
            return INSTALL_WAIT_STOPPED;
        }
    }
    reply[got] = '\0';
    nl = strchr(reply, '\n');
    if (nl) *nl = '\0';
    return got ? INSTALL_WAIT_ANSWER : time_up ? INSTALL_WAIT_TIME_UP : INSTALL_WAIT_NONE;
}

/* How the wait ended, in words for the log. */
static inline const char *install_wait_text(int ended) {
    switch (ended) {
    case INSTALL_WAIT_ANSWER:
        return "the installer answered";
    case INSTALL_WAIT_STOPPED:
        return "stopped by the job's Stop";
    case INSTALL_WAIT_TIME_UP:
        return "no answer, the wait is over";
    case INSTALL_WAIT_NONE:
        return "the installer was not reached or closed the connection with no answer";
    }
    return "unknown";
}

/* The helper's one log line about the wait for an install's answer: how it ended and after how
 * long, into `out` (cut to `cap`, always terminated). Nothing of the request is in it. */
static inline void install_wait_line(char *out, size_t cap, int ended, long long waited_ms, int wait_s) {
    int k;
    if (!out || !cap) return;
    if (waited_ms < 0) waited_ms = 0;
    k = snprintf(out, cap, "[pkg] the wait for the installer's answer to an install: %s, after %lld.%lld s of %d s",
                 install_wait_text(ended), waited_ms / 1000, (waited_ms % 1000) / 100, wait_s);
    if (k < 0) out[0] = '\0';
}

#endif
