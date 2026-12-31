#include "ava1_ends.h"

#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static char g_lines[AVA1_ENDS_KEEP][AVA1_ENDS_LINE];
static unsigned g_head, g_n; /* g_head: the oldest kept line */
static char g_path[256];
static atomic_int g_hold;
static int g_unwritten; /* under g_mu */

/* Caller holds g_mu. Keeps `line` (cut at a newline or to fit) as the newest. */
static void keep_locked(const char *line, size_t len) {
    unsigned slot;
    const char *nl = memchr(line, '\n', len);
    if (nl) len = (size_t)(nl - line);
    if (len >= AVA1_ENDS_LINE) len = AVA1_ENDS_LINE - 1;
    if (g_n < AVA1_ENDS_KEEP) {
        slot = (g_head + g_n) % AVA1_ENDS_KEEP;
        g_n++;
    } else {
        slot = g_head;
        g_head = (g_head + 1) % AVA1_ENDS_KEEP;
    }
    memcpy(g_lines[slot], line, len);
    g_lines[slot][len] = '\0';
}

/* Caller holds g_mu. */
static size_t text_locked(char *out, size_t cap) {
    size_t n = 0;
    unsigned i;
    if (!cap) return 0;
    for (i = 0; i < g_n; i++) {
        const char *l = g_lines[(g_head + i) % AVA1_ENDS_KEEP];
        size_t ll = strlen(l);
        if (n + ll + 1 >= cap) break;
        memcpy(out + n, l, ll);
        n += ll;
        out[n++] = '\n';
    }
    out[n] = '\0';
    return n;
}

/* Caller holds g_mu. The whole file, through a temporary in the same folder (the same drive:
 * a rename never crosses one here), so a reader never sees half of it. */
static void write_locked(void) {
    static char buf[AVA1_ENDS_KEEP * AVA1_ENDS_LINE + 1];
    char tmp[sizeof g_path + 8];
    size_t n;
    int fd;
    if (!g_path[0]) return;
    g_unwritten = atomic_load(&g_hold);
    if (g_unwritten) return;
    n = text_locked(buf, sizeof buf);
    snprintf(tmp, sizeof tmp, "%s.tmp", g_path);
    fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return;
    if (write(fd, buf, n) != (ssize_t)n) {
        close(fd);
        (void)unlink(tmp);
        return;
    }
    close(fd);
    if (rename(tmp, g_path) != 0) (void)unlink(tmp);
}

void ava1_ends_open(const char *path) {
    static char buf[AVA1_ENDS_KEEP * AVA1_ENDS_LINE * 2];
    ssize_t got = 0;
    off_t from = 0;
    int fd;
    pthread_mutex_lock(&g_mu);
    g_head = g_n = 0;
    if (!path || strlen(path) >= sizeof g_path) {
        g_path[0] = '\0';
        pthread_mutex_unlock(&g_mu);
        return;
    }
    snprintf(g_path, sizeof g_path, "%s", path);
    fd = open(g_path, O_RDONLY | O_CLOEXEC);
    if (fd >= 0) {
        off_t size = lseek(fd, 0, SEEK_END);
        /* Only the end can hold the newest lines: a file grown by hand is read from its tail. */
        if (size > (off_t)(sizeof buf - 1)) from = size - (off_t)(sizeof buf - 1);
        if (size > 0 && lseek(fd, from, SEEK_SET) == from) got = read(fd, buf, sizeof buf - 1);
        close(fd);
    }
    if (got > 0) {
        char *p = buf, *end = buf + got;
        if (from > 0) { /* a cut first line is not kept */
            char *nl = memchr(p, '\n', (size_t)(end - p));
            p = nl ? nl + 1 : end;
        }
        while (p < end) {
            char *nl = memchr(p, '\n', (size_t)(end - p));
            size_t len = nl ? (size_t)(nl - p) : (size_t)(end - p);
            if (len) keep_locked(p, len);
            p += len + 1;
        }
    }
    pthread_mutex_unlock(&g_mu);
}

void ava1_ends_add(const char *line) {
    char stamped[AVA1_ENDS_LINE];
    struct tm tm;
    time_t now = time(NULL);
    size_t n;
    if (!line) return;
    gmtime_r(&now, &tm);
    n = strftime(stamped, 32, "%Y-%m-%dT%H:%M:%SZ ", &tm);
    snprintf(stamped + n, sizeof stamped - n, "%s", line);
    pthread_mutex_lock(&g_mu);
    keep_locked(stamped, strlen(stamped));
    write_locked();
    pthread_mutex_unlock(&g_mu);
}

void ava1_ends_hold(int on) {
    atomic_store(&g_hold, on);
    if (on) return; /* never waits for a write that is under way */
    pthread_mutex_lock(&g_mu);
    if (g_unwritten) write_locked();
    pthread_mutex_unlock(&g_mu);
}

size_t ava1_ends_text(char *out, size_t cap) {
    size_t n;
    pthread_mutex_lock(&g_mu);
    n = text_locked(out, cap);
    pthread_mutex_unlock(&g_mu);
    return n;
}
