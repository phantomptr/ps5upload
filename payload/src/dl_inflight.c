#include "dl_inflight.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define PREFIX ".ps5upload-dl-"
#define SUFFIX ".part"

typedef struct {
    char path[DL_INFLIGHT_PATH_MAX];
    int live; /* 1: a download of this run owns it; 0: a previous run's leftover */
} entry;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static entry g_e[DL_INFLIGHT_KEEP];
static size_t g_n;
static char g_state[256];
static int (*g_may_write)(const char *);
static int (*g_keep)(const char *);

int dl_inflight_name_ok(const char *path) {
    const char *name, *p;
    size_t len, i;
    if (!path || path[0] != '/') return 0;
    len = strlen(path);
    if (len >= DL_INFLIGHT_PATH_MAX) return 0;
    /* no "." or ".." component, no empty one */
    for (p = path; *p;) {
        const char *c = p + 1, *e = strchr(c, '/');
        size_t cl = e ? (size_t)(e - c) : strlen(c);
        if (cl == 0 || (cl == 1 && c[0] == '.') || (cl == 2 && c[0] == '.' && c[1] == '.')) return 0;
        p = c + cl;
    }
    name = strrchr(path, '/') + 1;
    if (name == path + 1) return 0; /* never a file in / */
    if (strlen(name) != sizeof PREFIX - 1 + 16 + sizeof SUFFIX - 1) return 0;
    if (strncmp(name, PREFIX, sizeof PREFIX - 1) != 0) return 0;
    for (i = 0; i < 16; i++) {
        char ch = name[sizeof PREFIX - 1 + i];
        if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return 0;
    }
    return strcmp(name + sizeof PREFIX - 1 + 16, SUFFIX) == 0;
}

/* Caller holds g_mu. The whole record, rewritten in place: a cut last line has no newline and
 * is not read back, so a crash mid-write loses at most that path. */
static void write_locked(void) {
    static char buf[DL_INFLIGHT_KEEP * (DL_INFLIGHT_PATH_MAX + 1)];
    size_t n = 0, i;
    int fd;
    if (!g_state[0]) return;
    if (g_n == 0) {
        (void)unlink(g_state);
        return;
    }
    for (i = 0; i < g_n; i++) {
        size_t l = strlen(g_e[i].path);
        memcpy(buf + n, g_e[i].path, l);
        n += l;
        buf[n++] = '\n';
    }
    fd = open(g_state, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0644);
    if (fd < 0) return;
    if (write(fd, buf, n) == (ssize_t)n) (void)fsync(fd);
    close(fd);
}

static void drop_locked(size_t i) {
    memmove(&g_e[i], &g_e[i + 1], (g_n - i - 1) * sizeof g_e[0]);
    g_n--;
}

static size_t find_locked(const char *path) {
    size_t i;
    for (i = 0; i < g_n; i++)
        if (strcmp(g_e[i].path, path) == 0) return i;
    return g_n;
}

/* Caller holds g_mu. 0 = keep the entry for a later sweep; 1 = forget it (gone, or never to be
 * deleted); 2 = it was deleted now. */
static int settle_locked(const char *path, time_t now) {
    struct stat st;
    char dir[DL_INFLIGHT_PATH_MAX];
    if (!dl_inflight_name_ok(path)) return 1;
    if (lstat(path, &st) != 0) {
        size_t dl;
        if (errno != ENOENT) return 0;
        /* Gone. Forgotten only when its folder is there: a drive not mounted yet keeps it. */
        dl = (size_t)(strrchr(path, '/') - path);
        memcpy(dir, path, dl);
        dir[dl] = '\0';
        return stat(dir, &st) == 0;
    }
    if (!S_ISREG(st.st_mode)) return 1;                 /* a link or a folder now: never deleted */
    if (!g_may_write || !g_may_write(path)) return 1;   /* outside the write rule: never deleted */
    if (g_keep && g_keep(path)) return 0;               /* a download can continue it */
    if (now - st.st_mtime < DL_INFLIGHT_MIN_AGE) return 0; /* still changing, or too recent to tell */
    if (unlink(path) == 0) {
        fprintf(stderr, "[download] removed a download left unfinished by an earlier run: %s\n", path);
        return 2;
    }
    return errno == ENOENT;
}

int dl_inflight_sweep(time_t now) {
    int removed = 0;
    size_t i, before;
    pthread_mutex_lock(&g_mu);
    before = g_n;
    for (i = 0; i < g_n;) {
        int r = g_e[i].live ? 0 : settle_locked(g_e[i].path, now);
        if (r == 0) {
            i++;
            continue;
        }
        removed += r == 2;
        drop_locked(i);
    }
    if (g_n != before) write_locked();
    pthread_mutex_unlock(&g_mu);
    return removed;
}

void dl_inflight_open(const char *state_path, int (*may_write)(const char *), time_t now) {
    static char buf[DL_INFLIGHT_KEEP * (DL_INFLIGHT_PATH_MAX + 1)];
    ssize_t got = 0;
    int fd;
    pthread_mutex_lock(&g_mu);
    g_n = 0;
    g_may_write = may_write;
    if (!state_path || strlen(state_path) >= sizeof g_state) {
        g_state[0] = '\0';
        pthread_mutex_unlock(&g_mu);
        return;
    }
    snprintf(g_state, sizeof g_state, "%s", state_path);
    fd = open(g_state, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd >= 0) {
        got = read(fd, buf, sizeof buf);
        close(fd);
    }
    if (got > 0) {
        char *p = buf, *end = buf + got;
        while (p < end && g_n < DL_INFLIGHT_KEEP) {
            char *nl = memchr(p, '\n', (size_t)(end - p));
            if (!nl) break; /* a cut last line */
            *nl = '\0';
            if (dl_inflight_name_ok(p) && find_locked(p) == g_n) {
                snprintf(g_e[g_n].path, sizeof g_e[g_n].path, "%s", p);
                g_e[g_n].live = 0;
                g_n++;
            }
            p = nl + 1;
        }
    }
    pthread_mutex_unlock(&g_mu);
    (void)dl_inflight_sweep(now);
}

int dl_inflight_add(const char *part) {
    size_t i;
    if (!dl_inflight_name_ok(part)) return -1;
    pthread_mutex_lock(&g_mu);
    i = find_locked(part);
    if (i == g_n) {
        if (g_n == DL_INFLIGHT_KEEP) {
            /* Full: the oldest leftover of an earlier run makes room (it stays on the disk). */
            for (i = 0; i < g_n && g_e[i].live; i++) {
            }
            if (i == g_n) {
                pthread_mutex_unlock(&g_mu);
                return -1;
            }
            drop_locked(i);
        }
        i = g_n++;
        snprintf(g_e[i].path, sizeof g_e[i].path, "%s", part);
    }
    g_e[i].live = 1;
    write_locked();
    pthread_mutex_unlock(&g_mu);
    return 0;
}

void dl_inflight_remove(const char *part) {
    size_t i;
    if (!part) return;
    pthread_mutex_lock(&g_mu);
    i = find_locked(part);
    if (i < g_n && g_e[i].live) {
        drop_locked(i);
        write_locked();
    }
    pthread_mutex_unlock(&g_mu);
}

void dl_inflight_release(const char *part) {
    size_t i;
    if (!part) return;
    pthread_mutex_lock(&g_mu);
    i = find_locked(part);
    if (i < g_n && g_e[i].live) {
        g_e[i].live = 0;
        write_locked();
    }
    pthread_mutex_unlock(&g_mu);
}

void dl_inflight_set_keep(int (*keep)(const char *part)) {
    pthread_mutex_lock(&g_mu);
    g_keep = keep;
    pthread_mutex_unlock(&g_mu);
}

size_t dl_inflight_count(void) {
    size_t n;
    pthread_mutex_lock(&g_mu);
    n = g_n;
    pthread_mutex_unlock(&g_mu);
    return n;
}
