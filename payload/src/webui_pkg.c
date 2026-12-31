/* See include/webui_pkg.h. Runs on the web workers (256 KiB stacks) and, for the install, on an
 * AVA1 operation worker (512 KiB): every buffer of any size is on the heap. No Sony API is called
 * here: the installer daemon makes the install call in its own process. A cancel on the console
 * (#1017) goes through install_cancel_ps5.c, which makes its own calls under sony_api_lock. */
#include "webui_pkg.h"

#include <arpa/inet.h>
#include <errno.h>
#include <stdarg.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include "statvfs_avail.h"
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "ava1_data.h"
#include "ava1_app_gen.h"
#include "ava1_op.h"
#include "ava1_wire.h"
#include "console_convert.h"
#include "fs_jobs.h"
#include "path_policy.h"
#include "pkg_info.h"
#include "pkg_name.h"
#include "pkg_parts.h"
#include "runtime.h"
#include "pkg_install_logic.h"
#include "sigpipe_guard.h"
#include "console_tasks.h"
#include "mesh.h"
#include "webui_codec.h"
#include "webui_api.h"
#include "webui_installer.h"
#include "webui_smb.h"
#include "console_events.h"
#include "install_wait.h"
#include "lease_runtime.h"
#include "leases.h"

#define IO_BLOCK (64u * 1024u)
#define REPLY_MAX 2048u
/* The loader closes :9021 for a moment when it is replaced (~1 s) and after a failed accept (3 s):
 * a refused connect is retried this long (engine installer_client send_to_loader_retrying). */
#define LOADER_RETRY_MS 8000
#define LOADER_POLL_MS 250
/* After the daemon is sent, how long it may take to answer hello. */
/* The installer daemon waits 25 s before it is ready when the console was switched on in the last two
 * minutes (payload/installer/main.c, BOOT_STEPS x BOOT_STEP_MS): 20 s here gave up before that. */
#define DAEMON_UP_MS 40000
/* No byte read by Sony for this long: the install stalled (engine DELIVERY_STALL_MS). */
#define STALL_MS (5 * 60 * 1000)
/* The daemon not answering a job poll for this long: it is gone. */
#define DAEMON_LOST_MS 60000
/* A game's app.pkg appearing after the last byte was read (engine PLAIN_PATH_CONTENT_WAIT). */
#define CONTENT_WAIT_MS 90000

/* One install at a time; payload loads wait for it. */
static int g_installing;
/* The loader takes one ELF per connection: the daemon send and a payload load never interleave. */
static pthread_mutex_t g_loader_mu = PTHREAD_MUTEX_INITIALIZER;

int webui_pkg_installing(void) { return __atomic_load_n(&g_installing, __ATOMIC_SEQ_CST); }

/* The install Sony has taken from this helper (#1017): what a cancel on the console looks for, and
 * whether one ran (the job's watch then ends it as cancelled). */
static pthread_mutex_t g_taken_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_taken;
static char g_taken_cid[40], g_taken_kind[8];
static int g_console_cancelled;

static void taken_set(const pkg_info_t *info) {
    pthread_mutex_lock(&g_taken_mu);
    g_taken = 1;
    snprintf(g_taken_cid, sizeof g_taken_cid, "%s", info->content_id);
    snprintf(g_taken_kind, sizeof g_taken_kind, "%s", pkg_info_kind(info));
    __atomic_store_n(&g_console_cancelled, 0, __ATOMIC_SEQ_CST);
    pthread_mutex_unlock(&g_taken_mu);
}

static void taken_clear(void) {
    pthread_mutex_lock(&g_taken_mu);
    g_taken = 0;
    g_taken_cid[0] = g_taken_kind[0] = '\0';
    pthread_mutex_unlock(&g_taken_mu);
}

static int console_cancelled(void) { return __atomic_load_n(&g_console_cancelled, __ATOMIC_SEQ_CST); }

int webui_pkg_taken(char *content_id, size_t cap, char *kind, size_t kind_cap) {
    int t;
    pthread_mutex_lock(&g_taken_mu);
    t = g_taken;
    if (t) {
        snprintf(content_id, cap, "%s", g_taken_cid);
        snprintf(kind, kind_cap, "%s", g_taken_kind);
    }
    pthread_mutex_unlock(&g_taken_mu);
    return t;
}

int webui_pkg_console_cancel(const char *content_id, const char *kind, ic_result_t *r) {
    char cid[40] = "", k[8] = "";
    int ours = webui_pkg_taken(cid, sizeof cid, k, sizeof k), rc;
    if (content_id && content_id[0] && (!ours || strcmp(content_id, cid) != 0)) {
        /* another surface's install (the PC app's): only the console's task is cancelled */
        ours = 0;
        snprintf(cid, sizeof cid, "%s", content_id);
        snprintf(k, sizeof k, "%s", kind ? kind : "");
    } else if (!ours) {
        r->cause = "no_install";
        r->task = IC_INVALID_TASK;
        r->subtype = 0;
        r->rc = 0;
        return -1;
    }
    rc = install_cancel_run(cid, k, r);
    if (rc == 0 && ours) {
        /* still the same install (it did not end meanwhile): its job ends as cancelled */
        pthread_mutex_lock(&g_taken_mu);
        if (g_taken && !strcmp(g_taken_cid, cid)) __atomic_store_n(&g_console_cancelled, 1, __ATOMIC_SEQ_CST);
        pthread_mutex_unlock(&g_taken_mu);
    }
    return rc;
}

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void sleep_ms(unsigned ms) {
    struct timespec ts = { (time_t)(ms / 1000), (long)(ms % 1000) * 1000000L };
    nanosleep(&ts, NULL);
}

/* ---- reading a package ---- */

static int fd_read(void *ctx, uint64_t off, void *buf, size_t len) {
    int fd = *(int *)ctx;
    size_t got = 0;
    while (got < len) {
        ssize_t n = pread(fd, (char *)buf + got, len - got, (off_t)(off + got));
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        got += (size_t)n;
    }
    return 0;
}

/* A readable regular file the page may name: normalised into `norm`, open. -1 with *cause and *http. */
static int open_checked(const char *path, char *norm, size_t cap, struct stat *st, int *http, const char **cause) {
    const ava1_data_cfg_t *cfg = ava1_data_cfg();
    int fd;
    if (snprintf(norm, cap, "%s", path) >= (int)cap || fsj_normalize_path(norm) != 0) {
        *http = 400;
        *cause = "bad_path";
        return -1;
    }
    if (path_in_protected(norm) || !cfg->may_read || !cfg->may_read(norm, 0)) {
        *http = 403;
        *cause = "path_not_allowed";
        return -1;
    }
    /* O_NONBLOCK for the open only: the name may be a FIFO, and a plain open of one waits for a
     * writer that never comes, with a web worker. It is refused just below (not a regular file);
     * for a regular file the flag means nothing and is taken off again. */
    fd = open(norm, O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        *http = errno == ENOENT ? 404 : 403;
        *cause = errno == ENOENT ? "not_found" : "read_failed";
        return -1;
    }
    if (fstat(fd, st) != 0 || !S_ISREG(st->st_mode)) {
        close(fd);
        *http = 400;
        *cause = "not_a_file";
        return -1;
    }
    {
        int fl = fcntl(fd, F_GETFL, 0);
        if (fl >= 0) (void)fcntl(fd, F_SETFL, fl & ~O_NONBLOCK);
    }
    return fd;
}

/* A cause with a file's name in it ("pkg_part_missing: Game_2.pkg") has to outlive the call that
 * found it: the callers pass a cause on as a plain string. The last few are kept. */
static const char *keep_cause(const char *text) {
    static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    static char kept[16][PKG_PARTS_WHY_MAX];
    static unsigned next;
    char *k;
    pthread_mutex_lock(&mu);
    k = kept[next++ % 16];
    snprintf(k, PKG_PARTS_WHY_MAX, "%s", text);
    pthread_mutex_unlock(&mu);
    return k;
}

/* Reads the package at `path`. The first part of a set (#1317, pkg_parts.h) is read as the whole
 * package, and refused when the set is not whole. *set_out (NULL: not wanted) is the package to read
 * more of; the caller frees it. */
static int read_pkg(const char *path, char *norm, size_t cap, pkg_info_t *info, uint64_t *size, pkg_parts_t **set_out,
                    const char **cause) {
    struct stat st;
    int http = 0, fd;
    unsigned i;
    const char *bad;
    pkg_parts_t *set;
    if (!pkg_ends_with_ci(path, ".pkg") && !pkg_parts_counted_first(path)) {
        *cause = "pkg_not_pkg";
        return 400;
    }
    fd = open_checked(path, norm, cap, &st, &http, cause);
    if (fd < 0) return http;
    *size = (uint64_t)st.st_size;
    if (set_out) *set_out = NULL;
    /* A link is never a set: it is read as before, as the one file it points at. */
    set = pkg_parts_find(norm, &bad);
    if (set) {
        char *part = malloc(PKG_PARTS_PATH_MAX), *why = malloc(PKG_PARTS_WHY_MAX);
        int refused = 0;
        close(fd);
        fd = -1;
        if (!part || !why) {
            *cause = "out_of_memory";
            refused = 500;
        }
        /* the same rule for every part as for the file that was named */
        for (i = 1; i < pkg_parts_count(set) && !refused; i++) {
            const ava1_data_cfg_t *cfg = ava1_data_cfg();
            if (pkg_parts_path(set, i, part, PKG_PARTS_PATH_MAX) == 0 && !path_in_protected(part) &&
                cfg->may_read(part, 0))
                continue;
            *cause = "path_not_allowed";
            refused = 403;
        }
        if (!refused && pkg_parts_check(set, why, PKG_PARTS_WHY_MAX) != 0) {
            *cause = keep_cause(why);
            refused = 400;
        }
        free(part);
        free(why);
        if (refused) {
            pkg_parts_free(set);
            return refused;
        }
        *size = pkg_parts_total(set);
        bad = pkg_info_read(pkg_parts_read, set, *size, info);
    } else {
        bad = pkg_info_read(fd_read, &fd, *size, info);
    }
    if (fd >= 0) close(fd);
    if (!bad && (!set || pkg_parts_count(set) < 2) && pkg_info_is_sc_part(norm, info)) bad = "pkg_later_part";
    if (bad) {
        pkg_parts_free(set);
        *cause = bad;
        return strcmp(bad, "pkg_no_memory") == 0 ? 500 : 400;
    }
    if (set_out) *set_out = set;
    else pkg_parts_free(set);
    return 200;
}

/* ---- what is installed ---- */

static int file_nonempty(const char *p) {
    struct stat st;
    return stat(p, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0;
}

static int path_exists(const char *p) {
    struct stat st;
    return lstat(p, &st) == 0;
}

static int valid_title_id(const char *t) {
    size_t i;
    if (strlen(t) != 9) return 0;
    for (i = 0; i < 4; i++)
        if (t[i] < 'A' || t[i] > 'Z') return 0;
    for (; i < 9; i++)
        if (t[i] < '0' || t[i] > '9') return 0;
    return 1;
}

/* The title's app.pkg on internal storage or an extended drive (engine pkg_install probe_app_pkg_at). */
static int app_installed(const char *tid) {
    static const char *const roots[] = { "", "/mnt/ext0", "/mnt/ext1" };
    char p[160];
    size_t i;
    if (!valid_title_id(tid)) return 0;
    for (i = 0; i < sizeof roots / sizeof roots[0]; i++) {
        snprintf(p, sizeof p, "%s/user/app/%s/app.pkg", roots[i], tid);
        if (file_nonempty(p)) return 1;
    }
    return 0;
}

/* ShadowMount+ registered the title from a disk image (its links in /user/app/<id>): Sony's
 * installer would install over a live image registration (memory: smp-install-collision). */
static int image_mounted(const char *tid) {
    char p[160];
    if (!valid_title_id(tid)) return 0;
    snprintf(p, sizeof p, "/user/app/%s/mount.lnk", tid);
    if (path_exists(p)) return 1;
    snprintf(p, sizeof p, "/user/app/%s/mount_img.lnk", tid);
    return path_exists(p);
}

static int is_game(const pkg_info_t *p) { return strcmp(pkg_info_kind(p), "game") == 0; }

/* The guard both the route and the job apply. 200, or an HTTP status with *cause. */
static int install_guard(const pkg_info_t *p, int replace, const char **cause) {
    if (is_game(p) && image_mounted(p->title_id)) {
        *cause = "pkg_install_image_mounted";
        return 409;
    }
    if (is_game(p) && !replace && app_installed(p->title_id)) {
        *cause = "pkg_install_already_installed";
        return 409;
    }
    return 200;
}

/* ---- /api/pkg/info, /api/pkg/icon ---- */

static void put_str(char *out, size_t cap, size_t *at, const char *key, const char *v, int comma) {
    int k;
    if (*at + 1 >= cap) return;
    k = snprintf(out + *at, cap - *at, "%s\"%s\":\"", comma ? "," : "", key);
    if (k < 0 || (size_t)k >= cap - *at) {
        *at = cap - 1;
        return;
    }
    *at += (size_t)k;
    *at += webui_json_escape(out + *at, cap - *at, v, strlen(v));
    if (*at + 2 >= cap) {
        *at = cap - 1;
        return;
    }
    out[(*at)++] = '"';
    out[*at] = '\0';
}

int webui_pkg_info_json(const char *path, char *out, size_t cap, const char **cause) {
    char norm[1024];
    pkg_info_t info;
    pkg_parts_t *set = NULL;
    uint64_t size = 0;
    size_t at = 0;
    int st, k;
    unsigned parts;
    st = read_pkg(path, norm, sizeof norm, &info, &size, &set, cause);
    if (st != 200) return st;
    parts = set ? pkg_parts_count(set) : 1;
    pkg_parts_free(set);
    if (cap < 64) {
        *cause = "internal";
        return 500;
    }
    out[at++] = '{';
    out[at] = '\0';
    put_str(out, cap, &at, "title", info.title, 0);
    put_str(out, cap, &at, "title_id", info.title_id, 1);
    put_str(out, cap, &at, "content_id", info.content_id, 1);
    put_str(out, cap, &at, "version", info.app_ver, 1);
    put_str(out, cap, &at, "category", info.category, 1);
    put_str(out, cap, &at, "kind", pkg_info_kind(&info), 1);
    put_str(out, cap, &at, "platform", info.platform, 1);
    put_str(out, cap, &at, "fw", info.fw, 1);
    k = snprintf(out + at, cap - at,
                 ",\"size\":%llu,\"fake\":%s,\"icon\":%s,\"installed\":%s,\"image_mounted\":%s,\"staged\":%s,"
                 "\"installing\":%s,\"parts\":%u}",
                 (unsigned long long)size, info.fih && info.fake ? "true" : "false", info.icon_len ? "true" : "false",
                 is_game(&info) && app_installed(info.title_id) ? "true" : "false",
                 is_game(&info) && image_mounted(info.title_id) ? "true" : "false",
                 "false" /* staged: a drive's package installs where it is now (#1073); kept for old pages */,
                 webui_pkg_installing() ? "true" : "false", parts);
    if (k < 0 || (size_t)k >= cap - at) {
        *cause = "internal";
        return 500;
    }
    return 200;
}

int webui_pkg_icon(const char *path, uint8_t **png, size_t *len, const char **cause) {
    char norm[1024];
    pkg_info_t info;
    pkg_parts_t *set = NULL;
    uint64_t size = 0;
    int fd = -1, st, rc;
    *png = NULL;
    *len = 0;
    st = read_pkg(path, norm, sizeof norm, &info, &size, &set, cause);
    if (st != 200) return st;
    if (!info.icon_len) {
        pkg_parts_free(set);
        *cause = "pkg_no_icon";
        return 404;
    }
    *png = malloc(info.icon_len);
    if (!*png) {
        pkg_parts_free(set);
        *cause = "out_of_memory";
        return 500;
    }
    if (set) {
        rc = pkg_parts_read(set, info.icon_off, *png, info.icon_len);
    } else {
        struct stat sb;
        int http = 0;
        fd = open_checked(path, norm, sizeof norm, &sb, &http, cause);
        rc = fd >= 0 ? fd_read(&fd, info.icon_off, *png, info.icon_len) : -1;
        if (fd >= 0) close(fd);
    }
    pkg_parts_free(set);
    if (rc != 0) {
        free(*png);
        *png = NULL;
        *cause = "read_failed";
        return 500;
    }
    *len = info.icon_len;
    return 200;
}

/* ---- the console's install lock, shared with the apps (#1073) ----
 *
 * The apps' queues take the mesh lock "install" before an install (client uploadQueue.ts); the page
 * takes the same lock as "This PS5" for as long as its install runs, so each side waits for the
 * other by name instead of finding out from the installer daemon's "busy". */
#define INSTALL_LOCK "install"
#define INSTALL_LOCK_TTL_S 120
#define INSTALL_LOCK_RENEW_MS 30000
/* The lock lives as long as it is renewed: every wait an install makes renews it (lock_renew),
 * also the wait for the daemon's answer, which can be longer than the lock's own time
 * (install_wait.h), and the copy to internal storage. Each of them comes back to renew well
 * inside the lock's time. */
_Static_assert(INSTALL_WAIT_SLICE_MS < INSTALL_LOCK_RENEW_MS && 2 * INSTALL_LOCK_RENEW_MS <= INSTALL_LOCK_TTL_S * 1000,
               "the install lock must be renewed at least twice within its own time");

/* Another device holds the install lock: 409 with *cause pkg_install_busy_by (its name in `who`), or
 * title_busy when it installs this very title. 200 when nobody else does. */
static int lock_refusal(const char *title_id, const char **cause, char *who, size_t who_cap) {
    char label[128];
    int console = 0;
    if (!mesh_lock_holder(INSTALL_LOCK, who, who_cap, label, sizeof label, &console) || console) return 200;
    *cause = title_id && title_id[0] && strstr(label, title_id) ? "title_busy" : "pkg_install_busy_by";
    return 409;
}

/* Take or renew the lock for this install; 0, or -1 with the refusal as the job's message. */
static void lock_label(char *label, size_t cap, const char *title, const char *title_id) {
    snprintf(label, cap, "Installing %s%s%s%s", title && title[0] ? title : "a package",
             title_id && title_id[0] ? " (" : "", title_id ? title_id : "", title_id && title_id[0] ? ")" : "");
}

static int lock_take(ava1_op_ctx_t *c, const char *title, const char *title_id) {
    char label[160], who[64], held[128];
    int r;
    lock_label(label, sizeof label, title, title_id);
    r = mesh_console_lock(1, INSTALL_LOCK, label, INSTALL_LOCK_TTL_S, who, sizeof who, held, sizeof held);
    if (r != 0) return 0; /* taken, or the mesh is not running: nothing to wait for */
    if (title_id && title_id[0] && strstr(held, title_id)) ava1_op_message(c, "title_busy");
    else ava1_op_message(c, "pkg_install_busy_by: %s", who);
    return -1;
}

static int g_lock_held; /* 0: the app that asked holds it for this install (parts_of) */

static void lock_release(void) {
    g_lock_held = 0;
    (void)mesh_console_lock(0, INSTALL_LOCK, NULL, 0, NULL, 0, NULL, 0);
}

/* The lock held for the install that runs (one at a time: g_installing), renewed while it runs. */
static char g_lock_title[128], g_lock_tid[16];
static long long g_lock_renewed;

static int lock_hold(ava1_op_ctx_t *c, const char *title, const char *title_id) {
    snprintf(g_lock_title, sizeof g_lock_title, "%s", title ? title : "");
    snprintf(g_lock_tid, sizeof g_lock_tid, "%s", title_id ? title_id : "");
    g_lock_renewed = now_ms();
    g_lock_held = lock_take(c, g_lock_title, g_lock_tid) == 0;
    return g_lock_held ? 0 : -1;
}

static void lock_renew(void) {
    if (!g_lock_held || now_ms() - g_lock_renewed < INSTALL_LOCK_RENEW_MS) return;
    g_lock_renewed = now_ms();
    /* our own lock renews; a device that forced it away keeps it (Sony's install goes on anyway) */
    {
        char label[160];
        lock_label(label, sizeof label, g_lock_title, g_lock_tid);
        (void)mesh_console_lock(1, INSTALL_LOCK, label, INSTALL_LOCK_TTL_S, NULL, 0, NULL, 0);
    }
}

int webui_pkg_install_check(const char *path, int replace, const char **cause, char *who, size_t who_cap) {
    char norm[1024];
    pkg_info_t info;
    uint64_t size = 0;
    int st;
    if (who && who_cap) who[0] = '\0';
    if (!strncmp(path, "smb://", 6)) {
        /* a package on a share: streamed (its header is read by the job, through the SMB daemon) */
        if (!pkg_ends_with_ci(path, ".pkg")) {
            *cause = "pkg_not_pkg";
            return 400;
        }
        memset(&info, 0, sizeof info);
    } else {
        st = read_pkg(path, norm, sizeof norm, &info, &size, NULL, cause);
        if (st != 200) return st;
    }
    if (webui_pkg_installing()) {
        *cause = "pkg_install_busy";
        return 409;
    }
    /* A conversion (or Convert inspecting an archive) holds the drive: say so, not "another install". */
    if (console_convert_building()) {
        *cause = "convert_busy";
        return 409;
    }
    st = lock_refusal(info.title_id, cause, who ? who : norm, who ? who_cap : sizeof norm);
    if (st != 200) return st;
    /* Another surface's install (an app, an engine queue, a second engine): the lease table holds the
     * install slot and the title for it (leases.h). A queue waits on pkg_install_busy; the same
     * title is refused. A package on a share has no local path (its header is read by the job). */
    {
        const char *paths[1] = { norm };
        lease_hit_t hit;
        int local = strncmp(path, "smb://", 6) != 0;
        if (lease_guard_check(LEASE_OP_INSTALL, paths, local ? 1 : 0, valid_title_id(info.title_id) ? info.title_id : "",
                              LEASE_DEVICE_CONSOLE, "page", &hit, NULL, 0, NULL, 0)) {
            /* another device's install names it ("pkg_install_busy_by" + who), as the mesh lock does */
            *cause = lease_install_cause(&hit, who, who ? who_cap : 0);
            return 409;
        }
    }
    return info.title_id[0] ? install_guard(&info, replace, cause) : 200;
}

/* ---- local sockets: the loader (:9021) and the installer daemon (:9115) ---- */

/* A connected TCP socket to 127.0.0.1:port, or -1 with errno. */
static int connect_local(int port, int timeout_s) {
    struct sockaddr_in a;
    struct timeval tv = { timeout_s, 0 };
    int s = socket(AF_INET, SOCK_STREAM, 0);
    if (s < 0) return -1;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons((uint16_t)port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    (void)setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    (void)setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
    if (connect(s, (struct sockaddr *)&a, sizeof a) != 0) {
        int e = errno;
        close(s);
        errno = e;
        return -1;
    }
    return s;
}

static int send_all(int s, const void *b, size_t n) {
    const char *p = b;
    while (n) {
        ssize_t w = send(s, p, n, MSG_NOSIGNAL);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) return -1;
        p += w;
        n -= (size_t)w;
    }
    return 0;
}

/* Closes a loader connection whose image was cut short with a reset (SO_LINGER 0), not a FIN:
 * EOF is the loader's "run it", and a cut image must never run. */
static void close_reset(int s) {
    struct linger lg = {1, 0};
    (void)setsockopt(s, SOL_SOCKET, SO_LINGER, &lg, sizeof lg);
    close(s);
}

/* Streams an image to the loader: from `mem`, or (mem NULL) `len` bytes of `fd` from offset 0.
 * The caller holds g_loader_mu. A refused connect is retried (LOADER_RETRY_MS); nothing is ever
 * opened without sending at once (a loader handed a silent connection waits on it). Half-closes,
 * as the engine does: EOF is the loader's "run it". 0, or -1 with *cause. */
static int loader_send(const uint8_t *mem, int fd, uint64_t len, const char **cause) {
    long long deadline = now_ms() + LOADER_RETRY_MS;
    uint8_t *buf = NULL;
    uint64_t sent = 0;
    int s;
    for (;;) {
        s = connect_local(WEBUI_LOADER_PORT, 30);
        if (s >= 0) break;
        if (errno == ECONNREFUSED && now_ms() < deadline) {
            sleep_ms(LOADER_POLL_MS);
            continue;
        }
        *cause = "loader_unreachable";
        return -1;
    }
    if (!mem) {
        buf = malloc(IO_BLOCK);
        if (!buf) {
            close(s);
            *cause = "out_of_memory";
            return -1;
        }
    }
    while (sent < len) {
        size_t n = len - sent > IO_BLOCK ? IO_BLOCK : (size_t)(len - sent);
        const uint8_t *p = mem ? mem + sent : buf;
        if (!mem && fd_read(&fd, sent, buf, n) != 0) {
            *cause = "read_failed";
            break;
        }
        if (send_all(s, p, n) != 0) {
            *cause = "loader_send_failed";
            break;
        }
        sent += n;
    }
    free(buf);
    if (sent != len) {
        close_reset(s); /* no EOF: a cut image is never run */
        return -1;
    }
    (void)shutdown(s, SHUT_WR);
    close(s);
    return 0;
}

/* One JSON line to the daemon, its one-line answer back (NUL-terminated, newline cut). 0, or -1
 * (not listening: errno ECONNREFUSED; or no answer). */
static int daemon_talk(const char *req, char *reply, size_t cap, int timeout_s) {
    size_t got = 0;
    int s = connect_local(WEBUI_INSTALLER_PORT, timeout_s);
    if (s < 0) return -1;
    if (send_all(s, req, strlen(req)) != 0 || send_all(s, "\n", 1) != 0) {
        close(s);
        return -1;
    }
    while (got + 1 < cap) {
        ssize_t n = recv(s, reply + got, cap - 1 - got, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        got += (size_t)n;
        if (memchr(reply, '\n', got)) break;
    }
    close(s);
    reply[got] = '\0';
    {
        char *nl = strchr(reply, '\n');
        if (nl) *nl = '\0';
    }
    return got ? 0 : -1;
}

/* daemon_talk for the install request, whose answer can be minutes away (Sony's call): the wait is
 * made a second at a time, and `tick` runs between (install_wait.h). One of INSTALL_WAIT_*. */
static int daemon_talk_wait(const char *req, char *reply, size_t cap, int wait_s, int (*tick)(void *), void *arg) {
    int rc, s = connect_local(WEBUI_INSTALLER_PORT, 5);
    if (cap) reply[0] = '\0';
    if (s < 0) return INSTALL_WAIT_NONE;
    if (send_all(s, req, strlen(req)) != 0 || send_all(s, "\n", 1) != 0) {
        close(s);
        return INSTALL_WAIT_NONE;
    }
    rc = install_wait_reply(s, reply, cap, (long long)wait_s * 1000, INSTALL_WAIT_SLICE_MS, tick, arg);
    close(s);
    return rc;
}

static int reply_ok(const char *r) {
    int ok = 0;
    return webui_json_bool(r, strlen(r), "ok", &ok) == 1 && ok;
}

/* The daemon answering hello with at least the embedded version: 1; an older one: 2; none: 0. */
static int daemon_hello(char *reply, size_t cap) {
    char ver[32];
    if (daemon_talk("{\"op\":\"hello\"}", reply, cap, 5) != 0 || !reply_ok(reply)) return 0;
    if (webui_json_str(reply, strlen(reply), "version", ver, sizeof ver) != 1) return 0;
    return pkg_version_older(ver, webui_installer_version) ? 2 : 1;
}

/* installer.ensure (leases.h, G10): the helper is the one owner of the daemon. One ensure at a time
 * (an install's own ensure too: two at once both sent the daemon to the loader); a daemon that refuses
 * to stop because it serves an install is kept (an older version included), and the next ensure
 * upgrades it. */
static pthread_mutex_t g_ensure_mu = PTHREAD_MUTEX_INITIALIZER;

/* The daemon up and current: 0, or -1 with *cause. Sends the embedded one when needed. Caller holds
 * g_ensure_mu. */
static int ensure_daemon_locked(const char **cause) {
    char *reply = malloc(REPLY_MAX);
    long long until;
    int h;
    if (!reply) {
        *cause = "out_of_memory";
        return -1;
    }
    h = daemon_hello(reply, REPLY_MAX);
    if (h == 1) {
        free(reply);
        return 0;
    }
    if (h == 2) {
        /* An older daemon: stop it (it finishes a serving job's reads first only if asked
         * again later; the engine replaces it the same way), wait for its port to close. */
        /* One serving another surface's install refuses ("busy", 1.5.0+): keep it and install
         * with it; replacing it now would cut that install. */
        if (daemon_talk("{\"op\":\"stop\"}", reply, REPLY_MAX, 5) == 0 && !reply_ok(reply) && strstr(reply, "\"busy\"")) {
            free(reply);
            return 0;
        }
        until = now_ms() + 5000;
        while (now_ms() < until) {
            int s = connect_local(WEBUI_INSTALLER_PORT, 2);
            if (s < 0) break;
            close(s);
            sleep_ms(250);
        }
    }
    pthread_mutex_lock(&g_loader_mu);
    if (loader_send(webui_installer_elf, -1, webui_installer_elf_len, cause) != 0) {
        pthread_mutex_unlock(&g_loader_mu);
        free(reply);
        return -1;
    }
    pthread_mutex_unlock(&g_loader_mu);
    until = now_ms() + DAEMON_UP_MS;
    while (now_ms() < until) {
        sleep_ms(500);
        if (daemon_hello(reply, REPLY_MAX) == 1) {
            free(reply);
            return 0;
        }
    }
    free(reply);
    *cause = "pkg_install_daemon_not_up";
    return -1;
}

static int ensure_daemon(const char **cause) {
    int rc;
    pthread_mutex_lock(&g_ensure_mu);
    rc = ensure_daemon_locked(cause);
    pthread_mutex_unlock(&g_ensure_mu);
    return rc;
}

/* Someone else installs now (the page, or a surface of another device holding the install slot): an
 * older daemon, which cannot say it is busy, must not be stopped under them. The asking device's own
 * install, the one the daemon is wanted for, doesn't count: it kept 1.6.5 running until the PS5
 * restarted. */
static int install_running(const char *asker_hex) {
    return webui_pkg_installing() || lease_install_by_other(asker_hex);
}

/* A daemon's version or state word, for the JSON reply: plain characters only. */
static void plain_word(char *s) {
    for (; *s; s++)
        if (!((*s >= '0' && *s <= '9') || (*s >= 'a' && *s <= 'z') || (*s >= 'A' && *s <= 'Z') || *s == '.' ||
              *s == '-' || *s == '_'))
            *s = '_';
}

int webui_pkg_installer_ensure_json(const char *asker_hex, char *out, size_t cap) {
    char *reply = malloc(REPLY_MAX), ver[32] = "", state[32] = "";
    const char *cause = NULL;
    int h, sent = 0, listening = 0, k;
    const char *reason = "";
    if (!reply) return snprintf(out, cap, "{\"ok\":false,\"err\":\"out_of_memory\"}");
    pthread_mutex_lock(&g_ensure_mu);
    h = daemon_hello(reply, REPLY_MAX);
    if (h == 2 && install_running(asker_hex)) {
        listening = 1;
        reason = "upgrade_skipped_serving";
        h = 1;
    } else if (h == 2) {
        char stop[256];
        if (daemon_talk("{\"op\":\"stop\"}", stop, sizeof stop, 5) == 0 && !reply_ok(stop) && strstr(stop, "\"busy\"")) {
            listening = 1;
            reason = "upgrade_skipped_serving";
            h = 1;
        }
    }
    if (h == 1) listening = 1;
    else if (ensure_daemon_locked(&cause) == 0) {
        listening = 1;
        sent = 1;
    } else {
        reason = cause ? cause : "pkg_install_daemon_not_up";
    }
    if (listening && daemon_talk("{\"op\":\"hello\"}", reply, REPLY_MAX, 5) == 0) {
        (void)webui_json_str(reply, strlen(reply), "version", ver, sizeof ver);
        (void)webui_json_str(reply, strlen(reply), "state", state, sizeof state);
        plain_word(ver);
        plain_word(state);
    }
    pthread_mutex_unlock(&g_ensure_mu);
    free(reply);
    k = snprintf(out, cap,
                 "{\"ok\":true,\"listening\":%s,\"sent\":%s,\"version\":\"%s\",\"state\":\"%s\",\"reason\":\"%s\","
                 "\"error\":\"%s\",\"bundled\":\"%s\"}",
                 listening ? "true" : "false", sent ? "true" : "false", ver, state, reason, listening ? "" : reason,
                 webui_installer_version);
    return k < 0 || (size_t)k >= cap ? -1 : k;
}

/* ---- the install job ---- */

typedef struct {
    ava1_op_ctx_t *c;
} stage_ctx_t;

static int stage_cancelled(void *arg) { return ava1_op_cancelled(((stage_ctx_t *)arg)->c); }
/* Called for every piece copied: a copy of a large package takes longer than the install lock
 * lasts, so it is renewed here as in the other waits. */
static void stage_file(void *arg, uint64_t bytes) {
    ava1_op_add(((stage_ctx_t *)arg)->c, 0, bytes);
    lock_renew();
}

/* Copies the package to WEBUI_PKG_STAGE_DIR/<name>. 0, -1 with a message set, -2 cancelled. */
static int stage_copy(ava1_op_ctx_t *c, const char *src, uint64_t size, const pkg_info_t *info, char *dst, size_t cap) {
    char name[64];
    struct statvfs sv;
    stage_ctx_t sc = { c };
    fsj_hooks_t h;
    int rc;
    pkg_stage_name(info->content_id, arc4random(), name, sizeof name);
    (void)mkdir("/user/data/ps5upload", 0777);
    (void)mkdir(WEBUI_PKG_STAGE_DIR, 0777);
    if (snprintf(dst, cap, "%s/%s", WEBUI_PKG_STAGE_DIR, name) >= (int)cap) {
        ava1_op_message(c, "pkg_install_internal");
        return -1;
    }
    if (statvfs(WEBUI_PKG_STAGE_DIR, &sv) == 0) {
        uint64_t avail = statvfs_avail_bytes(&sv);
        if (avail < size + WEBUI_PKG_STAGE_MARGIN) {
            ava1_op_message(c, "pkg_install_no_space: %llu", (unsigned long long)(size + WEBUI_PKG_STAGE_MARGIN));
            return -1;
        }
    }
    memset(&h, 0, sizeof h);
    h.cancelled = stage_cancelled;
    h.file = stage_file;
    h.arg = &sc;
    ava1_op_message(c, "pkg_install_staging");
    rc = fsj_copy_atomic(src, dst, &h);
    if (rc == -2) return -2;
    if (rc != 0) {
        ava1_op_message(c, "pkg_install_stage_failed");
        return -1;
    }
    return 0;
}

/* start_install's last refusal, as its message says it (one install at a time: g_installing). */
static char g_why[96];

static void say(ava1_op_ctx_t *c, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void say(ava1_op_ctx_t *c, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(g_why, sizeof g_why, fmt, ap);
    va_end(ap);
    ava1_op_message(c, "%s", g_why);
}

/* Between the slices of the wait for the daemon's answer: the install lock is renewed, and a Stop
 * ends the wait. */
static int install_wait_tick(void *arg) {
    lock_renew();
    return ava1_op_cancelled((ava1_op_ctx_t *)arg);
}

/* Whether start_install ended because the job was stopped while the daemon was still asking Sony.
 * That call cannot be taken back: Sony may accept it yet, and read the package. So nothing it may
 * read is taken away then (the callers keep the copy and the stream as they are). */
static int start_was_stopped(void) { return strcmp(g_why, "pkg_install_cancelled") == 0; }

/* The daemon's answer to install: the job id (1), or a failure message set (0, also in g_why). */
static int start_install(ava1_op_ctx_t *c, const char *key, const char *path, const char *hint, char *job, size_t cap) {
    char *req = malloc(4096), *reply = malloc(REPLY_MAX), err[48];
    size_t at;
    uint64_t code = 0;
    int ok = 0;
    if (!req || !reply) {
        free(req);
        free(reply);
        say(c, "pkg_install_internal");
        return 0;
    }
    at = (size_t)snprintf(req, 4096, "{\"op\":\"install\",\"%s\":\"", key);
    at += webui_json_escape(req + at, 4096 - at, path, strlen(path));
    if (at + 128 < 4096) {
        int talked, wait_s = webui_api_install_wait_s();
        long long asked_at = now_ms();
        char line[200];
        snprintf(req + at, 4096 - at, "\",\"name_hint\":\"%s\"}", hint);
        /* Only the install answer uses the configurable long wait; hello/stop and job polls stay short. */
        talked = daemon_talk_wait(req, reply, REPLY_MAX, wait_s, install_wait_tick, c);
        /* for a bug report: how this wait ended and how long it was (one line per install) */
        install_wait_line(line, sizeof line, talked, now_ms() - asked_at, wait_s);
        fprintf(stderr, "%s\n", line);
        if (talked == INSTALL_WAIT_STOPPED) {
            say(c, "pkg_install_cancelled");
        } else if (talked != INSTALL_WAIT_ANSWER) {
            say(c, "pkg_install_daemon_lost");
        } else if (reply_ok(reply) && webui_json_str(reply, strlen(reply), "job", job, cap) == 1 && job[0]) {
            ok = 1;
        } else if (webui_json_u64(reply, strlen(reply), "code", &code) == 1) {
            say(c, "pkg_install_refused: 0x%08llX", (unsigned long long)code);
        } else if (webui_json_str(reply, strlen(reply), "error", err, sizeof err) == 1) {
            say(c, "pkg_install_daemon_%s", err);
        } else {
            say(c, "pkg_install_daemon_lost");
        }
    } else {
        say(c, "pkg_install_internal");
    }
    free(req);
    free(reply);
    return ok;
}

/* Follows the daemon's job until Sony has read every byte. 1 complete, 0 failed (message set), -2
 * cancelled on the console (#1017). */
static int watch_delivery(ava1_op_ctx_t *c, const char *job) {
    char req[128], *reply = malloc(REPLY_MAX), phase[24];
    uint64_t served = 0, total = 0, code = 0, shown = 0;
    long long last_move = now_ms(), last_answer = now_ms();
    int result = -1;
    if (!reply) {
        ava1_op_message(c, "pkg_install_internal");
        return 0;
    }
    snprintf(req, sizeof req, "{\"op\":\"job\",\"job\":\"%s\"}", job);
    while (result < 0) {
        sleep_ms(1000);
        lock_renew();
        if (console_cancelled()) {
            ava1_op_message(c, "pkg_install_cancelled");
            result = -2;
            break;
        }
        if (daemon_talk(req, reply, REPLY_MAX, 5) == 0 && reply_ok(reply) &&
            webui_json_str(reply, strlen(reply), "phase", phase, sizeof phase) == 1) {
            size_t rl = strlen(reply);
            uint64_t s = 0;
            last_answer = now_ms();
            (void)webui_json_u64(reply, rl, "total", &total);
            (void)webui_json_u64(reply, rl, "code", &code);
            if (webui_json_u64(reply, rl, "bytes_served", &s) == 1 && s > served) {
                served = s;
                last_move = now_ms();
            }
            if (served > shown) {
                ava1_op_add(c, 0, served - shown);
                shown = served;
            }
            if (strcmp(phase, "failed") == 0) {
                ava1_op_message(c, "pkg_install_refused: 0x%08llX", (unsigned long long)code);
                result = 0;
            } else if (strcmp(phase, "done") == 0 || strcmp(phase, "accepted") == 0 || (total > 0 && served >= total)) {
                result = 1;
            } else if (now_ms() - last_move >= STALL_MS) {
                ava1_op_message(c, "pkg_install_stalled");
                result = 0;
            }
        } else if (now_ms() - last_answer >= DAEMON_LOST_MS) {
            ava1_op_message(c, "pkg_install_daemon_lost");
            result = 0;
        }
    }
    free(reply);
    return result;
}

/* After Sony read every byte: a game's app.pkg appearing says it installed. Sets the job's result
 * and message; the apps' installed lists are told the titles changed. */
static void finish_verdict(ava1_op_ctx_t *c, const pkg_info_t *info) {
    char result[512];
    const char *verdict = "delivered";
    size_t at;
    if (is_game(info) && valid_title_id(info->title_id)) {
        long long until = now_ms() + CONTENT_WAIT_MS;
        ava1_op_message(c, "pkg_install_finishing");
        while (now_ms() < until && !app_installed(info->title_id)) {
            sleep_ms(2000);
            lock_renew();
        }
        if (app_installed(info->title_id)) verdict = "installed";
    }
    at = (size_t)snprintf(result, sizeof result, "{\"verdict\":\"%s\",\"title_id\":\"%s\",\"kind\":\"%s\",\"content_id\":\"",
                          verdict, valid_title_id(info->title_id) ? info->title_id : "", pkg_info_kind(info));
    if (at < sizeof result) at += webui_json_escape(result + at, sizeof result - at, info->content_id, strlen(info->content_id));
    if (at + 3 <= sizeof result) {
        memcpy(result + at, "\"}", 3);
        (void)ava1_op_set_result(c, result, at + 2);
    }
    ctasks_titles_changed();
    ava1_op_message(c, "pkg_install_%s", verdict);
}

/* ---- stream install from a share (#1073) ---- */

/* Follows the serve session until Sony has read every byte of the package: exact coverage, never a
 * sum of bytes sent (re-reads would end it early: memory stream-delivery-coverage-not-sum), never
 * the daemon's "accepted". 1 complete, 0 failed (message set: `lost` when what serves it is gone), -2
 * cancelled on the console (#1017). */
static int watch_stream(ava1_op_ctx_t *c, const char *session, uint64_t total, const char *lost) {
    char err[48], state[16];
    uint64_t covered = 0, shown = 0;
    long long last_move = now_ms(), last_answer = now_ms();
    for (;;) {
        char *r;
        sleep_ms(1000);
        lock_renew();
        if (console_cancelled()) {
            ava1_op_message(c, "pkg_install_cancelled");
            return -2;
        }
        r = webui_smb_serve_status(session, err, sizeof err);
        if (!r) {
            /* the SMB daemon gone (or the session with it): Sony cannot read the rest */
            if (now_ms() - last_answer >= DAEMON_LOST_MS || !strcmp(err, "unknown_job")) {
                ava1_op_message(c, "%s", lost);
                return 0;
            }
            continue;
        }
        last_answer = now_ms();
        {
            size_t rl = strlen(r);
            uint64_t cv = 0;
            if (webui_json_u64(r, rl, "covered", &cv) == 1 && cv > covered) {
                covered = cv;
                last_move = now_ms();
            }
            if (webui_json_str(r, rl, "state", state, sizeof state) != 1) state[0] = '\0';
        }
        free(r);
        if (covered > shown) {
            ava1_op_add(c, 0, covered - shown);
            shown = covered;
        }
        if (total && covered >= total) return 1;
        if (strcmp(state, "serving") != 0) {
            ava1_op_message(c, "%s", lost);
            return 0;
        }
        if (now_ms() - last_move >= STALL_MS) {
            ava1_op_message(c, "pkg_install_stalled");
            return 0;
        }
    }
}

/* Every surface sees who installs what (console_events.h): the journal says an install started and
 * how it ended, and a title that went in moves titles_rev. */
static void announce_started(const pkg_info_t *info) {
    char d[CEV_DATA_MAX], t[600];
    (void)webui_json_escape(t, sizeof t, info->title, strlen(info->title));
    snprintf(d, sizeof d, "\"title_id\":\"%s\",\"name\":\"%.300s\",\"surface\":\"minion\",\"device\":\"console\"",
             valid_title_id(info->title_id) ? info->title_id : "", t);
    cev_emit("install.started", d);
}

static void announce_ended(const pkg_info_t *info, int ok) {
    char d[96];
    snprintf(d, sizeof d, "\"title_id\":\"%s\",\"ok\":%s", valid_title_id(info->title_id) ? info->title_id : "",
             ok ? "true" : "false");
    cev_emit("install.ended", d);
    if (ok && valid_title_id(info->title_id)) cev_titles_changed(info->title_id, "installed");
}

/* A token from a serve start that is the share's own answer (the copy way would meet it too). */
static int share_refused(const char *err) {
    return !strcmp(err, "unknown_share") || !strcmp(err, "bad_path") || !strcmp(err, "not_a_pkg") ||
           !strcmp(err, "not_found") || !strcmp(err, "is_dir") || !strcmp(err, "pkg_later_part");
}

/* Name on the PS5 (#1140) for an install the page asked to rename: the job's result says how it
 * went, {"renamed":"<name>"} or {"name_kept":"<why>"} (the queue shows the second beside the item). */
static void name_outcome(ava1_op_ctx_t *c, const char *renamed, const char *kept) {
    char body[64 + 2 * 400];
    size_t at;
    const char *v = renamed ? renamed : kept;
    at = (size_t)snprintf(body, sizeof body, "{\"%s\":\"", renamed ? "renamed" : "name_kept");
    (void)webui_json_escape(body + at, sizeof body - at - 3, v, strlen(v));
    /* What was written (the escape answers the full length, more than fits for a long name). */
    at = strlen(body);
    memcpy(body + at, "\"}", 3);
    (void)ava1_op_set_result(c, body, at + 2);
    if (kept) fprintf(stderr, "[pkg] the name could not be changed (%s); it installs with its own\n", kept);
}

/* Room for a game of `size` somewhere Sony may put it: internal storage or an extended drive (the
 * person's choice in Settings, which is not read here). Only when neither has it is it refused. */
static int install_room(uint64_t size) {
    static const char *const at[] = { "/user", "/mnt/ext0", "/mnt/ext1" };
    struct statvfs sv;
    unsigned i, seen = 0;
    for (i = 0; i < sizeof at / sizeof at[0]; i++) {
        if (statvfs(at[i], &sv) != 0) continue;
        seen++;
        if (statvfs_avail_bytes(&sv) >= size + WEBUI_PKG_STAGE_MARGIN) return 1;
    }
    return !seen;
}

/* The job's lease names the game and covers every part, so none is deleted or moved while Sony reads
 * the set (leases.h). */
static void note_parts(const char *first, const pkg_parts_t *set, const pkg_info_t *info) {
    unsigned n = pkg_parts_count(set), i;
    size_t cap = (size_t)n * PKG_PARTS_PATH_MAX, at = 0;
    char *list = n <= LEASE_PARTS_MAX ? malloc(cap) : NULL;
    for (i = 1; list && i < n; i++) {
        if (pkg_parts_path(set, i, list + at, cap - at - 1) != 0) continue;
        at += strlen(list + at);
        list[at++] = '\n';
    }
    if (list) list[at] = '\0';
    lease_runtime_install_info(first, valid_title_id(info->title_id) ? info->title_id : "", info->title);
    lease_runtime_install_parts(first, list);
    free(list);
}

/* The install of a package on a share, served from it to Sony's installer. Anything that fails
 * before Sony has the package ends with "pkg_install_stream_unavailable: <why>": the queue then
 * copies it in and installs that (cq_stream_falls_back). The caller holds g_installing. `rename`
 * (NULL: none): Name on the PS5, made in what Sony reads (the SMB daemon lays the renamed bytes
 * over the share's, smbd_serve.h); when it can't be, the package installs with its own name and
 * the result says why (name_outcome).
 *
 * `set` (NULL: a share): the package in parts on the PS5 (#1317) whose first part is `src`, served
 * the same way by the same daemon. The parts are only read, whatever happens, and nothing is ever
 * copied instead: a failure before Sony has it is "pkg_install_parts_unavailable: <why>", one after
 * is "pkg_install_parts_stopped" (the helper's daemon is gone: rest mode, a crash; or a part or its
 * drive is). `own_lock` = 0: the app that asked holds the install lock itself, as for all its
 * installs. */
static int stream_install(ava1_op_ctx_t *c, const char *src, const pkg_parts_t *set, int replace, const char *rename,
                          int rename_all, int own_lock, int *locked) {
    const char *unavailable = set ? "pkg_install_parts_unavailable" : "pkg_install_stream_unavailable";
    char err[PKG_PARTS_WHY_MAX], session[24] = "", name[48] = "", url[160], job[64] = "";
    char *rep;
    pkg_info_t *info = calloc(1, sizeof *info);
    uint64_t size = 0, port = 0;
    const char *cause = NULL;
    struct statvfs sv;
    int status = AVA1_ERR_IO, announced = 0;
    if (!info) {
        ava1_op_message(c, "pkg_install_internal");
        return AVA1_ERR_INTERNAL;
    }
    ava1_op_message(c, "pkg_install_stream_opening");
    rep = set ? webui_smb_serve_parts(src, err, sizeof err)
              : webui_smb_serve_start(src, rename, rename_all, err, sizeof err);
    if (!rep) {
        if (!strcmp(err, "share_busy_installing")) {
            /* the daemon still serves an install an earlier helper started: this one waits its turn */
            ava1_op_message(c, "pkg_install_busy");
            free(info);
            return AVA1_ERR_BUSY;
        }
        if (set && !strncmp(err, "pkg_part_", 9)) ava1_op_message(c, "%s", err); /* changed since it was checked */
        else if (!set && share_refused(err)) ava1_op_message(c, "%s", !strcmp(err, "not_a_pkg") ? "pkg_bad_header" : err);
        else ava1_op_message(c, "%s: %s", unavailable, err);
        free(info);
        return AVA1_ERR_IO;
    }
    {
        size_t rl = strlen(rep);
        (void)webui_json_str(rep, rl, "session", session, sizeof session);
        (void)webui_json_str(rep, rl, "name", name, sizeof name);
        (void)webui_json_u64(rep, rl, "port", &port);
        (void)webui_json_u64(rep, rl, "size", &size);
        (void)webui_json_str(rep, rl, "title_id", info->title_id, sizeof info->title_id);
        (void)webui_json_str(rep, rl, "content_id", info->content_id, sizeof info->content_id);
        (void)webui_json_str(rep, rl, "title", info->title, sizeof info->title);
        (void)webui_json_str(rep, rl, "version", info->app_ver, sizeof info->app_ver);
        (void)webui_json_str(rep, rl, "category", info->category, sizeof info->category);
        if (rename && rename[0]) {
            char *got = malloc(PKG_NAME_TEXT_CAP), *why = malloc(400);
            if (got && why && webui_json_str(rep, rl, "renamed", got, PKG_NAME_TEXT_CAP) == 1) {
                name_outcome(c, got, NULL);
            } else if (got && why) {
                if (webui_json_str(rep, rl, "rename_error", why, 400) != 1 || !why[0])
                    snprintf(why, 400, "the console's network-share reader is older than this helper");
                name_outcome(c, NULL, why);
            }
            free(got);
            free(why);
        }
    }
    free(rep);
    if (!session[0] || !port || port > 65535 || !size || !name[0]) {
        ava1_op_message(c, "%s: bad_reply", unavailable);
        goto stop;
    }
    if (set && size != pkg_parts_total(set)) {
        ava1_op_message(c, "%s: parts_changed", unavailable);
        goto stop;
    }
    if (install_guard(info, replace, &cause) != 200) {
        ava1_op_message(c, "%s", cause);
        status = AVA1_ERR_EXISTS;
        goto stop;
    }
    /* No staging copy: the console needs room for the installed game only, not twice its size. */
    if (set ? !install_room(size) : statvfs("/user", &sv) == 0 && statvfs_avail_bytes(&sv) < size + WEBUI_PKG_STAGE_MARGIN) {
        ava1_op_message(c, "%s: %llu", set ? "pkg_install_parts_no_space" : "pkg_install_no_space",
                        (unsigned long long)(size + WEBUI_PKG_STAGE_MARGIN));
        goto stop;
    }
    if (own_lock && lock_hold(c, info->title, valid_title_id(info->title_id) ? info->title_id : "") != 0) {
        status = AVA1_ERR_BUSY;
        goto stop;
    }
    *locked = own_lock;
    announce_started(info);
    announced = 1;
    if (ava1_op_cancelled(c)) {
        ava1_op_message(c, "pkg_install_cancelled");
        status = AVA1_ERR_CANCELLED;
        goto stop;
    }
    ava1_op_set_total(c, 0, size);
    ava1_op_message(c, "pkg_install_starting");
    if (ensure_daemon(&cause) != 0) {
        ava1_op_message(c, "%s: %s", unavailable, cause);
        goto stop;
    }
    /* Sony refuses a source of 128 bytes or more (memory install-url-length-limit): ~60 here */
    if (snprintf(url, sizeof url, "http://127.0.0.1:%u/%s/%s", (unsigned)port, session, name) >= 128) {
        ava1_op_message(c, "%s: url_too_long", unavailable);
        goto stop;
    }
    if (!start_install(c, "url", url, valid_title_id(info->title_id) ? info->title_id : "", job, sizeof job)) {
        if (start_was_stopped()) {
            /* Sony may still take the install and read it: the stream is left to end by itself
             * (smbd_serve.h: done, or nobody asking for it), never cut under a read. */
            if (announced) announce_ended(info, 0);
            free(info);
            return AVA1_ERR_CANCELLED;
        }
        /* the daemon busy with an app's install waits (the queue tries again); else copy it in */
        if (strcmp(g_why, "pkg_install_daemon_busy") == 0) status = AVA1_ERR_BUSY;
        else ava1_op_message(c, "%s: %s", unavailable, g_why);
        goto stop;
    }
    /* From here Sony owns the install: only a cancel on the console stops it (#1017), and the
     * session serves until it is done. */
    fprintf(stderr, "[pkg] stream install of %s from %s: job %s\n", info->title_id,
            set ? "its parts" : "a share", job);
    taken_set(info);
    ava1_op_message(c, "pkg_install_installing");
    {
        int w = watch_stream(c, session, size, set ? "pkg_install_parts_stopped" : "pkg_install_stream_failed");
        if (w != 1) {
            if (w == -2) webui_smb_serve_stop(session); /* the console no longer reads it */
            announce_ended(info, 0);
            free(info);
            return w == -2 ? AVA1_ERR_CANCELLED : AVA1_ERR_IO;
        }
    }
    finish_verdict(c, info);
    announce_ended(info, 1);
    free(info);
    return AVA1_STATUS_OK;
stop:
    webui_smb_serve_stop(session);
    if (announced) announce_ended(info, 0);
    free(info);
    return status;
}

/* Name on the PS5 in the queue's staged copy of a package from a share (#1140): changed in place as
 * /api/pkg/rename changes a package (journal, check, put back on failure). info's title follows. */
static void rename_staged(ava1_op_ctx_t *c, const char *path, const char *want, int all, pkg_info_t *info) {
    pkg_name_change_t chg;
    pkg_name_plan_t plan;
    char *why = malloc(400), warn[200];
    if (!why) return;
    memset(&chg, 0, sizeof chg);
    chg.name = want;
    chg.all_languages = all;
    if (pkg_name_apply(path, &chg, &plan, warn, sizeof warn, why, 400) == 0) {
        snprintf(info->title, sizeof info->title, "%s", plan.name);
        name_outcome(c, plan.name, NULL);
        pkg_name_plan_free(&plan);
    } else {
        name_outcome(c, NULL, why);
    }
    free(why);
}

static int op_pkg_install(void *arg, ava1_op_ctx_t *c, const uint8_t *args, size_t n) {
    char *src = malloc(1024), *norm = malloc(1024), *staged = malloc(1024), *job = malloc(64);
    pkg_info_t info;
    uint64_t size = 0, replace = 0, remove_after = 0, rename_all = 0;
    const char *cause = NULL;
    const char *install_path;
    char *rename = NULL;
    int st, status = AVA1_ERR_IO, delivered = 0, took = 0, rc, keep_copy = 0, smb = 0, locked = 0, announced = 0;
    int cancelled_on_console = 0, asked_parts;
    pkg_parts_t *set = NULL;
    (void)arg;
    (void)n;
    /* Before the check: `out` reads both, and with another buffer not allocated they were read
     * (and `staged` handed to unlink) uninitialised. */
    if (staged) staged[0] = '\0';
    if (job) job[0] = '\0';
    if (!src || !norm || !staged || !job) {
        ava1_op_message(c, "pkg_install_internal");
        status = AVA1_ERR_INTERNAL;
        goto out;
    }
    /* {"parts_of": <first part>} (#1317): an app's install of a package in parts. It is not "path", so
     * a helper from before this refuses it (pkg_install_missing_path) and never installs one part. */
    asked_parts = fsj_json_str((const char *)args, "parts_of", src, 1024) && src[0] == '/';
    if (!asked_parts && (!fsj_json_str((const char *)args, "path", src, 1024) || !src[0])) {
        ava1_op_message(c, "pkg_install_missing_path");
        status = AVA1_ERR_PROTOCOL;
        goto out;
    }
    (void)fsj_json_u64((const char *)args, "replace", &replace);
    (void)fsj_json_u64((const char *)args, "remove_after", &remove_after);
    /* Name on the PS5 for a package on a share (#1140, r_pkg_install cleaned it) */
    rename = malloc(PKG_NAME_TEXT_CAP);
    if (rename && !fsj_json_str((const char *)args, "rename_name", rename, PKG_NAME_TEXT_CAP)) rename[0] = '\0';
    (void)fsj_json_u64((const char *)args, "rename_all", &rename_all);
    smb = !strncmp(src, "smb://", 6);
    if (!smb) {
        st = read_pkg(src, norm, 1024, &info, &size, &set, &cause);
        if (st != 200) {
            ava1_op_message(c, "%s", cause);
            status = st == 403 ? AVA1_ERR_PATH : AVA1_ERR_IO;
            goto out;
        }
        if (set && pkg_parts_count(set) < 2 && !asked_parts) {
            pkg_parts_free(set); /* one file: installed from its path, as before */
            set = NULL;
        }
        if (asked_parts && !set) {
            ava1_op_message(c, "not_a_file"); /* a link: never a set */
            goto out;
        }
    }
    if (!smb && !set && remove_after && !pkg_needs_staging(norm) && !strncmp(norm, WEBUI_PKG_STAGE_DIR "/", sizeof WEBUI_PKG_STAGE_DIR) &&
        !strchr(norm + sizeof WEBUI_PKG_STAGE_DIR, '/')) {
        /* the Library's copy of a package from a share: removed like a staging copy, also when the
         * install is refused (only a file directly in the staging folder, never any other package) */
        snprintf(staged, 1024, "%s", norm);
    }
    {
        int expect = 0;
        if (!__atomic_compare_exchange_n(&g_installing, &expect, 1, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) {
            ava1_op_message(c, "pkg_install_busy");
            status = AVA1_ERR_BUSY;
            keep_copy = 1; /* nothing started: the Library copy stays for the retry */
            goto out;
        }
        took = 1;
    }
    /* Not beside a game being converted on the console: both write a drive hard and hold memory.
     * Our flag is set first (seq_cst), then the converter's is read; console_convert.c does the
     * same the other way round, so of two that start at once at least one backs out. */
    if (console_convert_building()) {
        ava1_op_message(c, "convert_busy");
        status = AVA1_ERR_BUSY;
        keep_copy = 1;
        goto out;
    }
    if (smb) {
        status = stream_install(c, src, NULL, replace != 0, rename && rename[0] ? rename : NULL, rename_all != 0, 1,
                                &locked);
        if (status == AVA1_STATUS_OK) delivered = 1;
        goto out;
    }
    if (set) {
        note_parts(src, set, &info); /* by the name the guard noted */
        status = stream_install(c, norm, set, replace != 0, NULL, 0, !asked_parts, &locked);
        goto out;
    }
    /* The queue's own copy of a package from a share, streaming having been impossible (#1140): the
     * name the page asked for is changed in that copy, which is ours to change, before it installs. */
    if (staged[0] && rename && rename[0]) rename_staged(c, norm, rename, rename_all != 0, &info);
    if (install_guard(&info, replace != 0, &cause) != 200) {
        ava1_op_message(c, "%s", cause);
        status = AVA1_ERR_EXISTS;
        goto out;
    }
    /* the console's install lock, shared with the apps' queues (#1073) */
    if (lock_hold(c, info.title, valid_title_id(info.title_id) ? info.title_id : "") != 0) {
        status = AVA1_ERR_BUSY;
        keep_copy = 1;
        goto out;
    }
    locked = 1;
    install_path = norm;
    /* Every surface sees who installs what (leases.h, console_events.h): the job's lease gets the
     * title, and the journal says it started. */
    lease_runtime_install_info(src, valid_title_id(info.title_id) ? info.title_id : "", info.title);
    announce_started(&info);
    announced = 1;
    /* A package on a USB drive or extended storage installs where it is, like one on internal
     * storage (#1073): the installer daemon reads it and serves it to Sony over loopback, so the
     * console needs room for the game once. Only when the daemon refuses it there is it copied to
     * internal storage first (pkg_needs_staging, as before). */
    ava1_op_set_total(c, 0, size);
    if (ava1_op_cancelled(c)) {
        ava1_op_message(c, "pkg_install_cancelled");
        status = AVA1_ERR_CANCELLED;
        goto out;
    }
    ava1_op_message(c, "pkg_install_starting");
    if (ensure_daemon(&cause) != 0) {
        ava1_op_message(c, "%s", cause);
        goto out;
    }
    /* From here Sony owns the install: a Stop no longer stops it (cutting the source mid-read
     * would leave a broken title); only a cancel on the console does (#1017, taken_set). */
    if (!start_install(c, "path", install_path, valid_title_id(info.title_id) ? info.title_id : "", job, 64)) {
        if (!strcmp(g_why, "pkg_install_daemon_busy")) {
            /* Busy started nothing: the copy stays for the retry, as for the other busy refusals. */
            status = AVA1_ERR_BUSY;
            keep_copy = 1;
            goto out;
        }
        if (start_was_stopped()) {
            /* Sony may still take the install and read the package: a copy of ours stays. */
            status = AVA1_ERR_CANCELLED;
            keep_copy = 1;
            goto out;
        }
        if (!pkg_needs_staging(norm)) goto out;
        fprintf(stderr, "[pkg] %s cannot be installed from its drive (%s); copying it to internal storage first\n",
                norm, g_why);
        job[0] = '\0';
        ava1_op_set_total(c, 0, 2 * size);
        rc = stage_copy(c, norm, size, &info, staged, 1024);
        if (rc == -2) {
            staged[0] = '\0';
            ava1_op_message(c, "pkg_install_cancelled");
            status = AVA1_ERR_CANCELLED;
            goto out;
        }
        if (rc != 0) {
            staged[0] = '\0';
            goto out;
        }
        install_path = staged;
        ava1_op_message(c, "pkg_install_starting");
        if (!start_install(c, "path", install_path, valid_title_id(info.title_id) ? info.title_id : "", job, 64)) {
            if (start_was_stopped()) {
                status = AVA1_ERR_CANCELLED;
                keep_copy = 1; /* as above: the staging copy is what Sony would read */
            }
            goto out;
        }
    }
    taken_set(&info);
    ava1_op_message(c, "pkg_install_installing");
    delivered = watch_delivery(c, job);
    if (delivered == -2) {
        /* cancelled on the console (#1017): nothing reads the staging copy any more */
        delivered = 0;
        cancelled_on_console = 1;
        status = AVA1_ERR_CANCELLED;
        goto out;
    }
    if (!delivered) goto out;
    finish_verdict(c, &info);
    status = AVA1_STATUS_OK;
out:
    if (locked) lock_release();
    /* The staging copy goes once Sony has read all of it; on a failure after the daemon took it,
     * it stays for a retry (the PC app's stale sweep of pkg_temp removes it later). A failure before
     * that (no daemon, a refusal) leaves nothing Sony is reading: remove it. A "busy" refusal started
     * nothing: the Library's copy is kept so the install can be tried again. */
    if (staged && staged[0] && !keep_copy && (delivered || cancelled_on_console || !job || !job[0]))
        (void)unlink(staged);
    taken_clear();
    if (took) __atomic_store_n(&g_installing, 0, __ATOMIC_SEQ_CST);
    if (announced) announce_ended(&info, status == AVA1_STATUS_OK);
    free(src);
    free(norm);
    free(staged);
    free(job);
    free(rename);
    pkg_parts_free(set);
    return status;
}

void webui_pkg_register_ops(void) { (void)ava1_op_register(AVA1_JOB_OP_PKG_INSTALL, op_pkg_install, NULL); }

/* ---- /api/pkg/name, /api/pkg/rename (#1140) ---- */

/* The page may change files here: the writable roots, as the data layer's may_write applies them. */
static int may_change(const char *norm) { return is_path_allowed(norm) && !path_tree_op_refused(norm); }

/* A package the page names for its name: normalised into norm. 200, or a status with *cause. A
 * package on a share is not a file here: its name can't be changed in place (#1140). */
static int name_path(const char *path, char *norm, size_t cap, const char **cause) {
    if (!strncmp(path, "smb://", 6)) {
        *cause = "pkg_name_share";
        return 400;
    }
    if (!pkg_ends_with_ci(path, ".pkg")) {
        *cause = "pkg_not_pkg";
        return 400;
    }
    if (snprintf(norm, cap, "%s", path) >= (int)cap || fsj_normalize_path(norm) != 0) {
        *cause = "bad_path";
        return 400;
    }
    if (path_in_protected(norm)) {
        *cause = "path_not_allowed";
        return 403;
    }
    return 200;
}

/* An earlier rename a crash cut off is put back before the package is read (only where the page may
 * write: elsewhere there is no journal of ours). 200, or 409 pkg_name_journal with the reason. */
static int settle_first(const char *norm, const char **cause, char *detail, size_t dcap) {
    if (!may_change(norm)) return 200;
    if (pkg_name_settle(norm, NULL, detail, dcap) != 0) {
        *cause = "pkg_name_journal";
        return 409;
    }
    return 200;
}

/* The names of a package on a share (#1140), read by the SMB daemon over the share. The file there
 * is not changed: Install makes the change in what the console reads (stream_install), so the page
 * may offer it ("on_share":true). */
/* A daemon or share token as a string that lives on (*cause is never a buffer of the caller's). */
static const char *share_token(const char *t) {
    static const char *const known[] = { "unknown_share", "bad_path", "not_found", "is_dir", "smb_auth",
                                         "access_denied", "smb_no_share", "smb_unreachable", "smb_timeout",
                                         "smb_disconnected", "tls_failed", "busy", "smb_daemon_unavailable",
                                         "smb_not_supported", "host_key_unknown", "host_key_changed", "out_of_memory" };
    size_t i;
    for (i = 0; i < sizeof known / sizeof known[0]; i++)
        if (!strcmp(t, known[i])) return known[i];
    return "io_error";
}

static int share_names_json(const char *path, char *out, size_t cap, const char **cause, char *detail, size_t dcap) {
    char err[48], *r;
    size_t rl;
    int k;
    if (!pkg_ends_with_ci(path, ".pkg")) {
        *cause = "pkg_not_pkg";
        return 400;
    }
    r = webui_smb_pkg_names(path, err, sizeof err);
    if (!r) {
        *cause = share_token(err[0] ? err : "smb_daemon_unavailable");
        return webui_smb_http_status(*cause);
    }
    rl = strlen(r);
    if (webui_json_str(r, rl, "error", err, sizeof err) == 1 && err[0]) {
        if (!strcmp(err, "not_a_pkg")) {
            if (detail && dcap) (void)webui_json_str(r, rl, "detail", detail, dcap);
            *cause = "pkg_name_unreadable";
            free(r);
            return 400;
        }
        *cause = share_token(err);
        free(r);
        return webui_smb_http_status(*cause);
    }
    k = (int)rl;
    if (k < 2 || r[k - 1] != '}' || (size_t)k + 40 > cap) {
        free(r);
        *cause = "internal";
        return 500;
    }
    memcpy(out, r, (size_t)k - 1);
    snprintf(out + k - 1, cap - (size_t)k + 1, ",\"writable\":true,\"on_share\":true}");
    free(r);
    return 200;
}

int webui_pkg_name_json(const char *path, char *out, size_t cap, const char **cause, char *detail, size_t dcap) {
    char norm[1024];
    struct stat st;
    pkg_names_t *names;
    int http = 0, fd, st_code, k, writable;
    if (detail && dcap) detail[0] = '\0';
    if (!strncmp(path, "smb://", 6)) return share_names_json(path, out, cap, cause, detail, dcap);
    st_code = name_path(path, norm, sizeof norm, cause);
    if (st_code != 200) return st_code;
    st_code = settle_first(norm, cause, detail, dcap);
    if (st_code != 200) return st_code;
    fd = open_checked(norm, norm, sizeof norm, &st, &http, cause);
    if (fd < 0) return http;
    names = calloc(1, sizeof *names);
    if (!names) {
        close(fd);
        *cause = "out_of_memory";
        return 500;
    }
    if (pkg_name_read(fd, names, detail, dcap) != 0) {
        close(fd);
        free(names);
        *cause = "pkg_name_unreadable";
        return 400;
    }
    close(fd);
    writable = may_change(norm) && access(norm, W_OK) == 0;
    k = pkg_name_names_json(names, out, cap);
    free(names);
    if (k < 2 || (size_t)k + 24 > cap) {
        *cause = "internal";
        return 500;
    }
    /* and whether the file can be written where it is (a read-only drive: Install offers to go on
     * without the name change) */
    snprintf(out + k - 1, cap - (size_t)k + 1, ",\"writable\":%s}", writable ? "true" : "false");
    return 200;
}

int webui_pkg_rename(const char *path, const pkg_name_change_t *chg, char *out, size_t cap, const char **cause,
                     char *detail, size_t dcap) {
    char norm[1024], key[1100], warn[200], label[160];
    const char *keys[1];
    int modes[1] = { LEASE_CHANGE }, st_code, rc;
    lease_hit_t hit;
    uint64_t lease;
    pkg_name_plan_t plan;
    const char *base;
    if (detail && dcap) detail[0] = '\0';
    st_code = name_path(path, norm, sizeof norm, cause);
    if (st_code != 200) return st_code;
    if (!may_change(norm)) {
        *cause = "path_not_allowed";
        return 403;
    }
    if (access(norm, F_OK) != 0) {
        *cause = "not_found";
        return 404;
    }
    if (access(norm, W_OK) != 0) {
        *cause = "pkg_name_read_only";
        return 409;
    }
    /* Nobody may read or change it meanwhile: an install served from it, a copy of it, an upload
     * over it (they hold leases on the path); and none starts while the name changes. */
    {
        const char *paths[1] = { norm };
        char why[256];
        if (lease_guard_check(LEASE_OP_OVERWRITE, paths, 1, NULL, LEASE_DEVICE_CONSOLE, "page", &hit, why, sizeof why,
                              NULL, 0)) {
            const char *msg = strstr(why, ": ");
            snprintf(detail, dcap, "%s", msg ? msg + 2 : why);
            *cause = "pkg_name_busy";
            return 409;
        }
    }
    snprintf(key, sizeof key, "path:%s", norm);
    keys[0] = key;
    base = strrchr(norm, '/');
    snprintf(label, sizeof label, "Renaming %s", base ? base + 1 : norm);
    memset(&hit, 0, sizeof hit);
    lease = lease_runtime_console_take(keys, modes, 1, "pkg.rename", label, &hit);
    if (!lease) {
        if (hit.token) {
            snprintf(detail, dcap, "%s", hit.label);
            *cause = "pkg_name_busy";
            return 409;
        }
        /* a key the table can't hold (never for a real path): the guard above is what stands */
    }
    rc = pkg_name_apply(norm, chg, &plan, warn, sizeof warn, detail, dcap);
    lease_runtime_console_release(lease);
    if (rc != 0) {
        *cause = rc == PKG_NAME_ERR_REFUSED ? "pkg_name_refused" : "pkg_name_failed";
        return rc == PKG_NAME_ERR_REFUSED ? 400 : 500;
    }
    if (pkg_name_plan_json(&plan, warn, out, cap) < 0) {
        pkg_name_plan_free(&plan);
        *cause = "internal";
        return 500;
    }
    pkg_name_plan_free(&plan);
    return 200;
}

static int name_call_fail(char *out, size_t cap, const char *cause, const char *detail) {
    int k = snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\",\"detail\":\"", cause);
    if (k < 0 || (size_t)k >= cap) return -1;
    k += (int)webui_json_escape(out + k, cap - (size_t)k, detail, strlen(detail));
    if ((size_t)k + 3 > cap) return -1;
    memcpy(out + k, "\"}", 3);
    return k + 2;
}

int webui_pkg_name_call(const char *body, size_t n, char *out, size_t cap) {
    static const char read_head[] = "{\"ok\":true,\"names\":", done_head[] = "{\"ok\":true,\"renamed\":";
    char op[16] = "", path[1024] = "", detail[400] = "", name[PKG_NAME_TEXT_CAP];
    const char *cause = "internal", *head;
    size_t at, len;
    int st, all = 0;
    if (webui_json_str(body, n, "op", op, sizeof op) != 1 || webui_json_str(body, n, "path", path, sizeof path) != 1 ||
        path[0] != '/' || webui_json_bool(body, n, "all_languages", &all) < 0)
        return name_call_fail(out, cap, "bad_request", "");
    head = !strcmp(op, "read") ? read_head : !strcmp(op, "rename") ? done_head : NULL;
    if (!head) return name_call_fail(out, cap, "bad_request", "");
    at = strlen(head);
    if (cap < at + 2) return -1;
    /* the answer is built after its head, one byte kept for the closing brace */
    if (head == read_head) {
        st = webui_pkg_name_json(path, out + at, cap - at - 1, &cause, detail, sizeof detail);
    } else {
        pkg_name_change_t chg;
        memset(&chg, 0, sizeof chg);
        if (webui_json_str(body, n, "name", name, sizeof name) != 1)
            return name_call_fail(out, cap, "bad_request", "");
        chg.name = name;
        chg.all_languages = all;
        st = webui_pkg_rename(path, &chg, out + at, cap - at - 1, &cause, detail, sizeof detail);
    }
    if (st != 200) return name_call_fail(out, cap, cause, detail);
    memcpy(out, head, at);
    len = at + strlen(out + at);
    out[len++] = '}';
    out[len] = '\0';
    return (int)len;
}

/* ---- /api/payload/load ---- */

/* 1 when the file carries the ps5upload helper's marker. -1 on a read error. */
static int is_helper_image(int fd, uint64_t size) {
    uint8_t *buf = malloc(IO_BLOCK);
    char carry[16];
    size_t have = 0;
    uint64_t off = 0;
    int hit = 0;
    if (!buf) return -1;
    while (off < size && !hit) {
        size_t n = size - off > IO_BLOCK ? IO_BLOCK : (size_t)(size - off);
        if (fd_read(&fd, off, buf, n) != 0) {
            free(buf);
            return -1;
        }
        hit = pkg_scan_marker(buf, n, carry, &have);
        off += n;
    }
    free(buf);
    return hit;
}

int webui_payload_load(const char *path, uint64_t *sent, const char **cause) {
    char norm[1024];
    struct stat st;
    uint8_t magic[4];
    int http = 0, fd, helper;
    *sent = 0;
    if (!pkg_is_payload_name(path)) {
        *cause = "payload_not_payload";
        return 400;
    }
    fd = open_checked(path, norm, sizeof norm, &st, &http, cause);
    if (fd < 0) return http;
    if (st.st_size < 64 || fd_read(&fd, 0, magic, 4) != 0 || memcmp(magic, "\x7f" "ELF", 4) != 0) {
        close(fd);
        *cause = "payload_not_elf";
        return 400;
    }
    if ((uint64_t)st.st_size > WEBUI_PAYLOAD_MAX) {
        close(fd);
        *cause = "payload_too_large";
        return 413;
    }
    helper = is_helper_image(fd, (uint64_t)st.st_size);
    if (helper != 0) {
        close(fd);
        *cause = helper > 0 ? "payload_is_helper" : "read_failed";
        return helper > 0 ? 409 : 500;
    }
    if (webui_pkg_installing()) {
        close(fd);
        *cause = "pkg_install_busy";
        return 409;
    }
    /* trylock: this runs on a web worker, and a send in progress can hold the loader for a long
     * while (a loader that is not up yet is retried for LOADER_RETRY_MS, then the image goes out).
     * Waiting here parked one worker per request until none was left for the page. A second load
     * meanwhile is told so at once. */
    if (pthread_mutex_trylock(&g_loader_mu) != 0) {
        close(fd);
        *cause = "loader_busy";
        return 503;
    }
    if (loader_send(NULL, fd, (uint64_t)st.st_size, cause) != 0) {
        pthread_mutex_unlock(&g_loader_mu);
        close(fd);
        return strcmp(*cause, "loader_unreachable") == 0 ? 502 : 500;
    }
    pthread_mutex_unlock(&g_loader_mu);
    close(fd);
    *sent = (uint64_t)st.st_size;
    return 200;
}
