/* Which failed requests get a line in the helper's log (ava1_server's on_rpc_fail).
 *
 * The app looks for files that are often not there (a game's icon, its param.json), and each look
 * was a line: they pushed everything useful out of a bug report's log. A missing file is an
 * ordinary answer and prints nothing. The same failure again within RPC_FAIL_QUIET_S is counted,
 * and the count is said with the next line. */
#pragma once

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#define RPC_FAIL_QUIET_S 60

typedef struct {
    pthread_mutex_t lock;
    int64_t at; /* when the last line was printed; 0 = none yet */
    uint16_t method;
    int status;
    char cause[64];
    unsigned skipped; /* the same failure since then */
} rpc_fail_log_t;

#define RPC_FAIL_LOG_INIT {PTHREAD_MUTEX_INITIALIZER, 0, 0, 0, "", 0}

/* The answer for a file or folder that isn't there: fs.read's own text, or any that ends in the errno
 * (ENOENT 2, ENOTDIR 20). */
static inline int rpc_fail_not_there(const char *cause) {
    static const char *const ends[] = {"_errno_2", "_errno_20"};
    size_t n = strlen(cause), i;
    if (strcmp(cause, "fs_read_stat_failed") == 0) return 1;
    for (i = 0; i < sizeof ends / sizeof ends[0]; i++) {
        size_t e = strlen(ends[i]);
        if (n >= e && strcmp(cause + n - e, ends[i]) == 0) return 1;
    }
    return 0;
}

/* 1: print a line, and *skipped is how many of the last printed failure were left out since. */
static inline int rpc_fail_wants_line(rpc_fail_log_t *l, uint16_t method, int status, const char *cause,
                                      int64_t now, unsigned *skipped) {
    int same, print;
    *skipped = 0;
    if (!cause) cause = "";
    if (rpc_fail_not_there(cause)) return 0;
    pthread_mutex_lock(&l->lock);
    same = l->at != 0 && l->method == method && l->status == status &&
           strncmp(l->cause, cause, sizeof l->cause - 1) == 0;
    print = !same || now - l->at >= RPC_FAIL_QUIET_S || now < l->at;
    if (print) {
        *skipped = l->skipped;
        l->skipped = 0;
        l->at = now > 0 ? now : 1;
        l->method = method;
        l->status = status;
        snprintf(l->cause, sizeof l->cause, "%.*s", (int)(sizeof l->cause - 1), cause);
    } else {
        l->skipped++;
    }
    pthread_mutex_unlock(&l->lock);
    return print;
}
