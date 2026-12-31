/* The log kept in memory around a rest (rest_log.h). */
#include "rest_log.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER; /* a leaf: nothing is called under it */
static int g_file = -1;          /* the log file, open all the time once known */
static int g_pr = -1, g_pw = -1; /* the pipe */
static atomic_int g_held;
/* stdio's error flags at the hold. They stay set once a write failed, and clearing them (clearerr)
 * would be a libc import this helper never had: so a burst is told only the first time. */
static int g_failed_before;
static char g_text[REST_LOG_CAP];
static rest_buf_t g_buf = {g_text, sizeof g_text, 0, 0, 0};

/* A writer that never stops must not keep a drain going for good. */
#define DRAIN_MAX 256

int rest_log_init(void) {
    struct stat st;
    int p[2], i, fl, rc = -1;
    pthread_mutex_lock(&g_mu);
    if (atomic_load(&g_held) || fstat(STDERR_FILENO, &st) != 0 || !S_ISREG(st.st_mode)) goto out;
    if (g_pr < 0) {
        if (pipe(p) != 0) goto out;
        for (i = 0; i < 2; i++) {
            fl = fcntl(p[i], F_GETFL, 0);
            if (fl < 0 || fcntl(p[i], F_SETFL, fl | O_NONBLOCK) != 0) { /* a pipe that can block: never */
                close(p[0]);
                close(p[1]);
                goto out;
            }
            (void)fcntl(p[i], F_SETFD, FD_CLOEXEC);
        }
        g_pr = p[0];
        g_pw = p[1];
    }
    if (g_file < 0) g_file = fcntl(STDERR_FILENO, F_DUPFD, 3);
    else if (dup2(STDERR_FILENO, g_file) < 0) goto out;
    if (g_file < 0) goto out;
    (void)fcntl(g_file, F_SETFD, FD_CLOEXEC);
    rc = 0;
out:
    pthread_mutex_unlock(&g_mu);
    return rc;
}

void rest_log_hold(void) {
    pthread_mutex_lock(&g_mu);
    if (g_pr >= 0 && g_file >= 0 && !atomic_load(&g_held)) {
        g_failed_before = ferror(stdout) || ferror(stderr);
        atomic_store(&g_held, 1);
        (void)dup2(g_pw, STDOUT_FILENO);
        (void)dup2(g_pw, STDERR_FILENO);
    }
    pthread_mutex_unlock(&g_mu);
}

/* Under g_mu. */
static void drain_locked(void) {
    char b[4096];
    ssize_t n;
    int i;
    for (i = 0; i < DRAIN_MAX && (n = read(g_pr, b, sizeof b)) > 0; i++) rest_buf_add(&g_buf, b, (size_t)n);
}

void rest_log_drain(void) {
    if (!atomic_load(&g_held)) return;
    pthread_mutex_lock(&g_mu);
    if (atomic_load(&g_held)) drain_locked();
    pthread_mutex_unlock(&g_mu);
}

int rest_log_add(const char *line, size_t n) {
    int held;
    if (!atomic_load(&g_held)) return 0;
    pthread_mutex_lock(&g_mu);
    held = atomic_load(&g_held);
    if (held) {
        drain_locked(); /* what was printed before it stays before it */
        rest_buf_add(&g_buf, line, n);
    }
    pthread_mutex_unlock(&g_mu);
    return held;
}

/* Under g_mu: the pipe and the buffer to the file. A write that fails is tried a few times, as pp_log does. */
static size_t flush_locked(void) {
    size_t at = 0;
    int tries = 0;
    drain_locked();
    while (at < g_buf.len && tries < 5) {
        ssize_t w = write(g_file, g_buf.p + at, g_buf.len - at);
        if (w > 0) {
            at += (size_t)w;
            continue;
        }
        tries++;
        if (w < 0 && errno != EINTR) usleep(100 * 1000);
    }
    g_buf.len = 0;
    return at;
}

size_t rest_log_release(unsigned *lost, int *burst) {
    size_t n = 0;
    *lost = 0;
    *burst = 0;
    pthread_mutex_lock(&g_mu);
    if (atomic_load(&g_held)) {
        /* The old lines first, with new ones still going to the pipe; then back to the file; then
         * whatever a writer had put in the pipe in between. */
        n = flush_locked();
        n += flush_locked();
        (void)dup2(g_file, STDOUT_FILENO);
        (void)dup2(g_file, STDERR_FILENO);
        atomic_store(&g_held, 0);
        n += flush_locked();
        *lost = g_buf.lost;
        *burst = !g_failed_before && (ferror(stdout) || ferror(stderr));
        g_buf.lost = 0;
        g_buf.full = 0;
    }
    pthread_mutex_unlock(&g_mu);
    return n;
}

int rest_log_fd(void) { return atomic_load(&g_held) ? g_file : STDERR_FILENO; }

void rest_log_crash(void) {
    char b[1024];
    ssize_t n;
    int i;
    if (!atomic_exchange(&g_held, 0)) return;
    (void)dup2(g_file, STDOUT_FILENO);
    (void)dup2(g_file, STDERR_FILENO);
    if (g_buf.len <= g_buf.cap) (void)!write(g_file, g_buf.p, g_buf.len);
    for (i = 0; i < DRAIN_MAX && (n = read(g_pr, b, sizeof b)) > 0; i++) (void)!write(g_file, b, (size_t)n);
}
