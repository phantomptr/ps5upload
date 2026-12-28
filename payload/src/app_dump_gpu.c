/* GPU-assisted SELF decryption for app dumps on firmware 14.00, 14.10, 14.20, 14.22, 14.23 and
 * 14.40. On those versions the CPU traps when it reads a game's execute-only pages. The companion
 * in payload/gpudec/ instead loads the encrypted executables while the game is open, then after
 * the game closes has the GPU copy the loaded pages out. Every output is checked against the
 * SHA-256 in its SELF before it is placed in the dump.
 *
 * The method and companion are adapted from ps5-app-dumper (EchoStretch, slopmaster33 and
 * contributors), GPL-3.0-or-later, pinned at commit b7a37d1342ca. This file adapts its host-side
 * protocol to ps5upload's dump job, cancellation, progress, notifications and result shape. */
#include "app_dump_gpu.h"

#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef __PROSPERO__

#include <arpa/inet.h>
#include <dirent.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include <ps5/kernel.h>

#include "app_dump_int.h"
#include "fw_spoof.h"
#include "notif.h"
#include "sony_api_lock.h"

#define GPUDEC_USED GPUDEC_WORK "/last-boot"
#define ELFLDR_PORT 9021
#define QUIET_MAX 400 /* seconds without output; the companion waits up to 300 for the game */

static int g_runs, g_failed;

static int firmware(void) { return (int)(fw_safe_kernel_version() >> 16); }

static long boot_time(void) {
    struct timeval tv = {0};
    size_t n = sizeof tv;
    return sysctlbyname("kern.boottime", &tv, &n, NULL, 0) ? 0 : (long)tv.tv_sec;
}

int gpudec_available(void) { return gpudec_firmware((unsigned)firmware()); }

int gpudec_used(void) {
    long then = 0, now = boot_time();
    int runs = 0, failed = 1, n = 0;
    FILE *f = fopen(GPUDEC_USED, "r");
    if (f) {
        n = fscanf(f, "%ld %d %d", &then, &runs, &failed);
        fclose(f);
        if (n < 3) {
            runs = 1;
            failed = 1;
        }
        /* Setting the console clock can move kern.boottime by a little. */
        if (n >= 1 && now && labs(now - then) < 60) {
            if (runs > g_runs) g_runs = runs;
            g_failed |= failed;
        }
    }
    return g_failed;
}

/* Marked failed before the companion starts and clean only after it reports END, so a GPU job
 * that takes the helper (or console) down is not repeated until the next boot. */
static void mark(int failed) {
    FILE *f;
    g_failed = failed;
    if (ad_mkdirs(GPUDEC_WORK) != 0) return;
    if ((f = fopen(GPUDEC_USED, "w"))) {
        fprintf(f, "%ld %d %d\n", boot_time(), g_runs, failed);
        fclose(f);
    }
}

static void note(const app_dump_hooks_t *h, const char *text) {
    if (h && h->note && text && text[0]) h->note(h->arg, text);
}

static void note_fmt(const app_dump_hooks_t *h, const char *fmt, ...)
    __attribute__((format(printf, 2, 3)));

static void note_fmt(const app_dump_hooks_t *h, const char *fmt, ...) {
    char msg[300];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(msg, sizeof msg, fmt, ap);
    va_end(ap);
    note(h, msg);
}

static void gpu_toast(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

static void gpu_toast(const char *fmt, ...) {
    char msg[300];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(msg, sizeof msg, fmt, ap);
    va_end(ap);
    (void)notif_send_serialised(msg, NOTIF_LEVEL_INFO);
}

/* Removes one generated tree without following links. */
static int remove_tree(const char *path) {
    struct stat st;
    if (lstat(path, &st) != 0) return errno == ENOENT ? 0 : -1;
    if (!S_ISDIR(st.st_mode)) return unlink(path) == 0 || errno == ENOENT ? 0 : -1;
    DIR *d = opendir(path);
    if (!d) return -1;
    int rc = 0;
    struct dirent *e;
    while (rc == 0 && (e = readdir(d))) {
        char p[PATH_MAX];
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (snprintf(p, sizeof p, "%s/%s", path, e->d_name) >= (int)sizeof p) rc = -1;
        else rc = remove_tree(p);
    }
    closedir(d);
    if (rc == 0 && rmdir(path) != 0 && errno != ENOENT) rc = -1;
    return rc;
}

/* The working folder is private to this job. Keep only the boot marker. */
static int clean_work(void) {
    DIR *d = opendir(GPUDEC_WORK);
    struct dirent *e;
    int rc = 0;
    if (!d) return errno == ENOENT ? 0 : -1;
    while ((e = readdir(d))) {
        char p[PATH_MAX];
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..") || !strcmp(e->d_name, "last-boot")) continue;
        if (snprintf(p, sizeof p, "%s/%s", GPUDEC_WORK, e->d_name) >= (int)sizeof p || remove_tree(p) != 0) rc = -1;
    }
    closedir(d);
    return rc;
}

static void prune_empty(const char *dir) {
    DIR *d = opendir(dir);
    struct dirent *e;
    if (!d) return;
    while ((e = readdir(d))) {
        char p[PATH_MAX];
        struct stat st;
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (snprintf(p, sizeof p, "%s/%s", dir, e->d_name) >= (int)sizeof p) continue;
        if (lstat(p, &st) == 0 && S_ISDIR(st.st_mode)) prune_empty(p);
    }
    closedir(d);
    (void)rmdir(dir);
}

static int fsync_close(int fd) {
    if (fd < 0) return -1;
    int rc = fsync(fd);
    if (close(fd) != 0) rc = -1;
    return rc;
}

/* Writes beside the target and renames within that folder. A failed placement leaves the
 * encrypted copy in the dump untouched. */
static int place(const char *from, const char *to, unsigned long want) {
    static unsigned char buf[0x40000];
    char tmp[PATH_MAX], magic[4] = {0};
    unsigned long done = 0;
    ssize_t n = -1;
    int in = -1, out = -1, ok = 0;
    if (strlen(to) + 6 >= sizeof tmp || ad_mkparent(to) != 0) return -1;
    snprintf(tmp, sizeof tmp, "%s.part", to);
    in = open(from, O_RDONLY);
    if (in < 0) goto out;
    out = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (out < 0) goto out;
    while ((n = read(in, buf, sizeof buf)) > 0) {
        if (!done) memcpy(magic, buf, 4);
        if (ad_write_all(out, buf, (size_t)n) != 0) {
            n = -1;
            break;
        }
        done += (unsigned long)n;
    }
    if (n == 0 && done == want && !memcmp(magic, "\x7f" "ELF", 4))
        ok = fsync_close(out) == 0;
    else if (out >= 0) {
        close(out);
    }
    out = -1;
    if (ok && rename(tmp, to) == 0) {
        ok = 1;
    } else {
        ok = 0;
        (void)unlink(tmp);
    }
out:
    if (in >= 0) close(in);
    if (out >= 0) close(out);
    return ok ? 0 : -1;
}

static int same_file(const char *a, const char *b) {
    static unsigned char x[0x40000], y[0x40000];
    int fa = open(a, O_RDONLY), fb = open(b, O_RDONLY), ok = fa >= 0 && fb >= 0;
    while (ok) {
        ssize_t n = read(fa, x, sizeof x), got = 0, k;
        if (n < 0) {
            ok = 0;
            break;
        }
        while (ok && got < n) {
            k = read(fb, y + got, (size_t)(n - got));
            if (k <= 0) ok = 0;
            else got += k;
        }
        if (!ok) break;
        if (n == 0) {
            ok = read(fb, y, 1) == 0;
            break;
        }
        if (memcmp(x, y, (size_t)n)) ok = 0;
    }
    if (fa >= 0) close(fa);
    if (fb >= 0) close(fb);
    return ok;
}

typedef struct {
    const char *app_dir;
    struct { const char *mount, *dump; } half[2]; /* game, update */
    int fself, right_game, ended, cancelled, cleanup_failed;
    const app_dump_hooks_t *hooks;
    gpudec_result_t *res;
    char *err;
    size_t err_size;
    char **done;
    int done_count, done_room;
} run_t;

/* In a merged PS4 dump the update's file replaces the base game's. The game's working copy is
 * dropped whenever the update produced a saved result, even if placing that result later fails:
 * an incomplete dump must never silently fall back to the older executable. */
static int update_replaces(run_t *r, const char *rel) {
    const char *mount = r->half[1].mount;
    size_t mlen = strlen(mount), rlen = strlen(rel);
    if (!mlen || !r->half[1].dump[0] || strcmp(r->half[0].dump, r->half[1].dump)) return 0;
    for (int i = 0; i < r->done_count; i++) {
        const char *line = r->done[i], *p = line + 5;
        size_t n = strlen(line);
        if (n < 7 || strcmp(line + n - 7, ", saved")) continue;
        if (strncmp(p, mount, mlen) || p[mlen] != '/' || strncmp(p + mlen + 1, rel, rlen) ||
            p[mlen + 1 + rlen] != ',')
            continue;
        return 1;
    }
    return 0;
}

/* Places one decrypted file after the companion has exited. GOOD/PART/BAD are the companion's
 * SHA-256 verdict; saved/not saved is its read-back check of the working copy. */
static void on_file(run_t *r, char *line, int half) {
    const char *mount = r->half[half].mount, *dump = r->half[half].dump;
    size_t len = strlen(mount);
    int good = line[0] == 'G';
    char *rel = line + 5, *saved = strrchr(rel, ','), *bytes;
    unsigned long size;
    char from[PATH_MAX], to[PATH_MAX], tmp[PATH_MAX + 8];
    if (!len || strncmp(rel, mount, len) || rel[len] != '/') return;
    rel += len + 1;
    if (!saved || strcmp(saved, ", saved")) return;
    *saved = '\0';
    if (!(bytes = strrchr(rel, ','))) return;
    *bytes = '\0';
    size = strtoul(bytes + 1, NULL, 10);
    if (!r->right_game || rel[0] == '/' || strstr(rel, "..")) return;

    if (snprintf(from, sizeof from, GPUDEC_WORK "/%s/%s%s", mount, rel, good ? "" : ".unverified") >=
        (int)sizeof from)
        return;
    if (!dump[0]) {
        unlink(from);
        return;
    }
    if (!half && update_replaces(r, rel)) {
        unlink(from);
        if (r->res->files > 0) r->res->files--;
        ad_add(r->hooks, 1, size);
        return;
    }
    if (snprintf(to, sizeof to, "%s/%s", dump, rel) >= (int)sizeof to) return;
    if (place(from, to, size) != 0) {
        fprintf(stderr, "app_dump_gpu: could not put %s into the dump, errno %d; it is still in %s\n", rel,
                errno, from);
        return;
    }
    if (!same_file(from, to)) {
        fprintf(stderr, "app_dump_gpu: %s reads back wrong from the dump, a good copy is in %s\n", rel, from);
        r->res->misplaced++;
        ad_add(r->hooks, 1, size);
        return;
    }
    unlink(from);
    if (good) r->res->good++;
    else if (line[0] == 'P') {
        r->res->uncheckable++;
        fprintf(stderr, "app_dump_gpu: decrypted but cannot be checked: %s\n", rel);
    } else {
        r->res->unverified++;
        fprintf(stderr, "app_dump_gpu: decrypted but SHA-256 differs: %s\n", rel);
    }
    ad_add(r->hooks, 1, size);
    if (r->fself) {
        if (snprintf(tmp, sizeof tmp, "%s.tmp", to) >= (int)sizeof tmp) return;
        if (rename(to, tmp) == 0) {
            if (app_dump_elf2fself(tmp, to) == 0) unlink(tmp);
            else {
                rename(tmp, to);
                fprintf(stderr, "app_dump_gpu: FSELF of %s failed\n", rel);
            }
        }
    }
}

static int close_running_game(char *err, size_t err_size) {
    typedef int (*get_app_fn)(void);
    typedef int (*kill_app_fn)(int, int, int, int);
    static int resolved;
    static get_app_fn get_app;
    static kill_app_fn kill_app;
    int id, rc;
    if (!resolved) {
        void *h = dlopen("libSceSystemService.sprx", RTLD_LAZY);
        if (h) {
            get_app = (get_app_fn)dlsym(h, "sceSystemServiceGetAppIdOfRunningBigApp");
            kill_app = (kill_app_fn)dlsym(h, "sceSystemServiceKillApp");
        }
        resolved = 1;
    }
    if (!get_app || !kill_app) {
        snprintf(err, err_size, "this console build cannot close titles");
        return -1;
    }
    pthread_mutex_lock(&sony_api_lock);
    id = get_app();
    rc = id > 0 ? kill_app(id, -1, 0, 0) : 0;
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);
    if (rc != 0) {
        snprintf(err, err_size, "could not close the running game (0x%x)", (unsigned)rc);
        return -1;
    }
    return 0;
}

static void on_line(run_t *r, char *line) {
    size_t n = strlen(line);
    while (n && line[n - 1] == '\r') line[--n] = '\0';
    if (!strncmp(line, "PROBE ", 6)) {
        fprintf(stderr, "app_dump_gpu: helper: %s\n", line + 6);
        return;
    }
    if (strncmp(line, "> ", 2)) return;
    line += 2;
    int a, b;
    static const char step_a[] = "STEP A executables of ";
    if (!strncmp(line, step_a, sizeof step_a - 1)) {
        r->right_game = !strcmp(line + sizeof step_a - 1, r->app_dir);
        note(r->hooks, "preparing GPU decryption - keep the game open");
    } else if (sscanf(line, "%d files, %d MB", &a, &b) == 2) {
        r->res->files = a;
        note_fmt(r->hooks, "GPU decryption: %d executable(s), %d MB", a, b);
    } else if (sscanf(line, "load %d of %d:", &a, &b) == 2) {
        fprintf(stderr, "app_dump_gpu: %s\n", line);
        note(r->hooks, line);
    } else if (strstr(line, "CLOSE THE GAME NOW")) {
        char why[160] = "";
        note(r->hooks, "closing the game");
        sleep(3);
        if (close_running_game(why, sizeof why) == 0) {
            note(r->hooks, "closing the game - if it stays open, close it yourself");
            gpu_toast("Closing the game.\nStill open after 30 seconds? Close it yourself.\nThen stay on the home screen.");
        } else {
            fprintf(stderr, "app_dump_gpu: %s\n", why);
            note(r->hooks, "close the game now (PS button, Options, Close Game)");
            gpu_toast("Close the game now.\nPS button, Options, Close Game.\nThen stay on the home screen.");
        }
    } else if (!strncmp(line, "game closed", 11)) {
        note(r->hooks, "game closed - wait 20 seconds and do not touch the console");
        gpu_toast("Game closed.\nDo not touch anything.\nPlease wait 20 seconds...");
    } else if (!strncmp(line, "STEP C", 6)) {
        note(r->hooks, "decrypting through the GPU - stay on the home screen");
    } else if (!strncmp(line, "GOOD ", 5) || !strncmp(line, "PART ", 5) || !strncmp(line, "BAD  ", 5)) {
        if (r->done_count == r->done_room) {
            int room = r->done_room + 128;
            char **more = realloc(r->done, (size_t)room * sizeof *more);
            if (more) {
                r->done = more;
                r->done_room = room;
            }
        }
        if (r->done_count < r->done_room && (r->done[r->done_count] = strdup(line))) r->done_count++;
        else fprintf(stderr, "app_dump_gpu: out of memory, left in " GPUDEC_WORK ": %s\n", line);
        note_fmt(r->hooks, "GPU decryption: %d of %d ready", r->done_count, r->res->files);
    } else if (!strncmp(line, "STOP", 4)) {
        snprintf(r->err, r->err_size, "%s", line + 4 + (line[4] == ' '));
        fprintf(stderr, "app_dump_gpu: stopped: %s\n", r->err);
    } else if (!strncmp(line, "NOTE ", 5)) {
        fprintf(stderr, "app_dump_gpu: %s\n", line + 5);
    } else if (!strncmp(line, "CLEANUP", 7)) {
        r->cleanup_failed = 1;
        fprintf(stderr, "app_dump_gpu: cleanup failed; restart the PS5 before the next dump\n");
    } else if (!strncmp(line, "END ", 4)) {
        r->ended = 1;
    }
}

static int connect_local(int timeout_ms) {
    struct sockaddr_in a;
    int left = timeout_ms;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(ELFLDR_PORT);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    for (;;) {
        int s = socket(AF_INET, SOCK_STREAM, 0);
        if (s < 0) return -1;
        if (connect(s, (struct sockaddr *)&a, sizeof a) == 0) return s;
        close(s);
        if (errno != ECONNREFUSED || left <= 0) return -1;
        usleep(100 * 1000);
        left -= 100;
    }
}

static void close_reset(int s) {
    struct linger lg = {1, 0};
    (void)setsockopt(s, SOL_SOCKET, SO_LINGER, &lg, sizeof lg);
    close(s);
}

static int start_helper(char *err, size_t err_size) {
    uint32_t sent = 0;
    int s = connect_local(3000);
    if (s < 0) {
        snprintf(err, err_size, "elfldr does not answer on port %d", ELFLDR_PORT);
        return -1;
    }
    while (sent < gpudec_elf_len) {
        ssize_t n = send(s, gpudec_elf + sent, gpudec_elf_len - sent, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            snprintf(err, err_size, "the GPU helper could not be started");
            close_reset(s);
            return -1;
        }
        sent += (uint32_t)n;
    }
    (void)shutdown(s, SHUT_WR);
    return s;
}

int gpudec_run(const app_dump_hooks_t *h, const char *app_dir, const char *dump,
               const char *patch_dir, const char *patch_dump, int fself,
               gpudec_result_t *res, char *err, size_t err_size) {
    run_t r;
    char line[1024];
    size_t have = 0;
    int s = -1, rc = -1;
    const char *slash;
    if ((slash = strrchr(app_dir, '/'))) app_dir = slash + 1;
    if (patch_dir && (slash = strrchr(patch_dir, '/'))) patch_dir = slash + 1;
    memset(&r, 0, sizeof r);
    memset(res, 0, sizeof *res);
    if (err && err_size) err[0] = '\0';
    r.app_dir = app_dir;
    r.half[0].mount = app_dir;
    r.half[0].dump = dump ? dump : "";
    r.half[1].mount = patch_dir ? patch_dir : "";
    r.half[1].dump = patch_dump ? patch_dump : r.half[0].dump;
    r.fself = fself;
    r.hooks = h;
    r.res = res;
    r.err = err;
    r.err_size = err_size;

    if (!gpudec_available()) {
        snprintf(err, err_size, "not for this firmware");
        return -1;
    }
    if (gpudec_used()) {
        snprintf(err, err_size, "restart the PS5 first");
        return -1;
    }
    if (h && h->cancelled && h->cancelled(h->arg)) return -2;
    if (ad_mkdirs(GPUDEC_WORK) != 0) {
        snprintf(err, err_size, "no work folder can be made, errno %d", errno);
        return -1;
    }
    if (clean_work() != 0) {
        snprintf(err, err_size, "the previous GPU work files could not be removed, errno %d", errno);
        return -1;
    }
    note(h, "preparing GPU decryption - keep the game open");
    s = start_helper(err, err_size);
    if (s < 0) return -1;

    g_runs++;
    fprintf(stderr, "app_dump_gpu: GPU decryption run %d since boot\n", g_runs);
    note_fmt(h, "GPU decryption run %d since the console started", g_runs);
    if (!gpudec_proven((unsigned)firmware()))
        fprintf(stderr, "app_dump_gpu: testing path on firmware %x.%02x; proven on 14.00 and 14.10\n",
                firmware() >> 8, firmware() & 0xff);
    mark(1);

    for (;;) {
        struct pollfd pf = {.fd = s, .events = POLLIN};
        char buf[512];
        int pr = poll(&pf, 1, QUIET_MAX * 1000);
        if (pr < 0 && errno == EINTR) continue;
        if (pr <= 0) {
            snprintf(err, err_size, "no answer from the GPU helper");
            break;
        }
        ssize_t n = read(s, buf, sizeof buf);
        if (n <= 0) break;
        for (ssize_t i = 0; i < n; i++) {
            if (buf[i] == '\n') {
                line[have] = '\0';
                on_line(&r, line);
                have = 0;
            } else if (have + 1 < sizeof line) {
                line[have++] = buf[i];
            }
        }
        if (h && h->cancelled && h->cancelled(h->arg)) r.cancelled = 1;
    }
    close(s);
    if (r.ended && !r.cleanup_failed) mark(0);
    if (r.ended && !r.right_game) snprintf(err, err_size, "another game was running, not %s", app_dir);
    if (!r.ended && !err[0]) snprintf(err, err_size, "the GPU helper ended early");

    /* The update is applied last: in a merged PS4 dump its file is the one that counts. */
    if (!r.cancelled)
        for (int half = 0; half < 2; half++)
            for (int i = 0; i < r.done_count; i++) {
                char *l = strdup(r.done[i]);
                if (l) on_file(&r, l, half);
                free(l);
            }
    for (int i = 0; i < r.done_count; i++) free(r.done[i]);
    free(r.done);
    for (int half = 0; half < 2; half++) {
        char p[PATH_MAX];
        if (r.half[half].mount[0] && snprintf(p, sizeof p, GPUDEC_WORK "/%s", r.half[half].mount) < (int)sizeof p)
            prune_empty(p);
    }
    prune_empty(GPUDEC_WORK "/encrypted");
    res->encrypted = res->files > gpudec_placed(res) ? res->files - gpudec_placed(res) : 0;
    fprintf(stderr, "app_dump_gpu: %d of %d placed, %d good, %d unverified, %d uncheckable, %d misplaced, %d still encrypted\n",
            gpudec_placed(res), res->files, res->good, res->unverified, res->uncheckable, res->misplaced,
            res->encrypted);

    if (r.cancelled) rc = -2;
    else if (r.ended && r.right_game) rc = 0;
    if (r.ended && !r.cancelled) {
        int undone = res->encrypted > res->misplaced ? res->encrypted : res->misplaced;
        gpu_toast("Dump %s, %d of %d executables decrypted.%s", undone ? "INCOMPLETE" : "finished",
              gpudec_placed(res), res->files, gpudec_used() ? "\nRestart the PS5 now." : "");
    }
    return rc;
}

#else /* host build and other non-console builds */

unsigned char gpudec_elf[] = {0};
unsigned int gpudec_elf_len = 0;

int (*gpudec_host_run)(const app_dump_hooks_t *h, const char *app_dir, const char *dump, const char *patch_dir,
                       gpudec_result_t *res);

int gpudec_available(void) { return gpudec_host_run != NULL; }
int gpudec_used(void) { return 0; }

int gpudec_run(const app_dump_hooks_t *h, const char *app_dir, const char *dump,
               const char *patch_dir, const char *patch_dump, int fself,
               gpudec_result_t *res, char *err, size_t err_size) {
    (void)patch_dump;
    (void)fself;
    memset(res, 0, sizeof *res);
    if (gpudec_host_run) return gpudec_host_run(h, app_dir, dump, patch_dir, res);
    if (err && err_size) snprintf(err, err_size, "GPU decryption is console-only");
    return -1;
}

#endif
