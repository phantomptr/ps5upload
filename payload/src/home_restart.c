/* ps5upload: restart the PS5's home screen. See include/home_restart.h.
 *
 * The first half (selection, sequence, refusals, reply) has no console call and is host-tested with
 * -DHOME_RESTART_HOST_TEST (payload/tests/home_restart_selftest.c). The second half is the console:
 * the process table, kill(), the helper's locks. */
#include "home_restart.h"

#include <signal.h>
#include <stdio.h>
#include <string.h>

int home_restart_select(const uint8_t *buf, size_t len, const char *name, int32_t self_pid, home_ident_t *out) {
    size_t off = 0;
    int matches = 0;
    if ((!buf && len) || !name || !out) return -1;
    while (off < len) {
        int32_t size, pid;
        const char *pname;
        if (len - off < sizeof size) return -1;
        memcpy(&size, buf + off, sizeof size);
        /* Every record must hold the fields read below; one that does not means the layout is not
         * the one this code knows, and then no record of the snapshot is trusted. */
        if (size <= 0 || (size_t)size > len - off ||
            (size_t)size < HOME_RESTART_KI_NAME + HOME_RESTART_KI_NAME_SIZE)
            return -1;
        pname = (const char *)(buf + off + HOME_RESTART_KI_NAME);
        if (!memchr(pname, 0, HOME_RESTART_KI_NAME_SIZE)) return -1;
        if (strcmp(pname, name) == 0) {
            home_ident_t id;
            memcpy(&pid, buf + off + HOME_RESTART_KI_PID, sizeof pid);
            if (pid <= 1 || pid == self_pid) return -1;
            id.pid = pid;
            memcpy(&id.start_sec, buf + off + HOME_RESTART_KI_START_SEC, sizeof id.start_sec);
            memcpy(&id.start_usec, buf + off + HOME_RESTART_KI_START_USEC, sizeof id.start_usec);
            /* Without a start time the pid is all there is, and a pid is not an identity. */
            if (id.start_sec <= 0 || id.start_usec < 0 || id.start_usec >= 1000000) return -1;
            *out = id;
            matches++;
        }
        off += (size_t)size;
    }
    return matches;
}

/* Polls until `id` is no longer that process or `wait_ms` has passed. Returns the last answer of
 * ops->same (0 gone, 1 still it, -1 could not tell) and adds the time slept to *slept_ms. */
static int wait_gone(const home_restart_ops_t *ops, const home_ident_t *id, unsigned wait_ms, unsigned *slept_ms) {
    unsigned waited = 0;
    int s = ops->same(ops->ctx, id);
    while (s != 0 && waited < wait_ms) {
        ops->sleep_ms(ops->ctx, HOME_RESTART_POLL_MS);
        waited += HOME_RESTART_POLL_MS;
        *slept_ms += HOME_RESTART_POLL_MS;
        s = ops->same(ops->ctx, id);
    }
    return s;
}

int home_restart_run(const home_restart_ops_t *ops, home_restart_result_t *r) {
    home_ident_t id, now;
    unsigned slept = 0, waited = 0;
    int n, s, rc;
    memset(r, 0, sizeof *r);
    memset(&id, 0, sizeof id);

    n = ops->find(ops->ctx, &id);
    r->matches = n < 0 ? 0 : n;
    if (n < 0) {
        r->err = "process_table_unreadable";
        return -1;
    }
    if (n == 0) {
        r->err = "home_screen_not_found";
        return -1;
    }
    if (n != 1) {
        r->err = "home_screen_ambiguous";
        return -1;
    }
    if (id.pid <= 1) { /* select refuses these already; the sequence does not rely on it */
        r->err = "process_table_unreadable";
        return -1;
    }
    r->old = id;

    /* Identity again right before the first signal: the lookup above read the whole table. */
    s = ops->same(ops->ctx, &id);
    if (s != 1) {
        r->err = s == 0 ? "home_screen_changed" : "process_table_unreadable";
        return -1;
    }
    rc = ops->signal(ops->ctx, id.pid, SIGTERM);
    if (rc != 0) {
        r->err = "signal_failed";
        r->sig_errno = rc;
        return -1;
    }

    s = wait_gone(ops, &id, HOME_RESTART_TERM_WAIT_MS, &slept);
    if (s == 0) {
        r->outcome = "quit";
    } else if (s < 0) {
        /* Not known to be the same process: the second signal is not sent. */
        r->outcome = "unknown";
    } else {
        /* wait_gone's last answer is the identity check: pid, start time and name, read just now. */
        rc = ops->signal(ops->ctx, id.pid, SIGKILL);
        if (rc == 0) r->kill_sent = 1;
        else r->sig_errno = rc;
        s = wait_gone(ops, &id, HOME_RESTART_KILL_WAIT_MS, &slept);
        if (s == 0) r->outcome = r->kill_sent ? "forced" : "quit";
        else r->outcome = s < 0 ? "unknown" : "still_there";
    }
    r->gone_after_ms = slept;
    if (s != 0) return 0;

    /* The system starts the home screen again by itself: look for it, only to report it. */
    for (;;) {
        memset(&now, 0, sizeof now);
        if (ops->find(ops->ctx, &now) == 1 && !home_ident_equal(&now, &id)) {
            r->new_pid = now.pid;
            r->new_after_ms = waited;
            break;
        }
        if (waited >= HOME_RESTART_NEW_WAIT_MS) break;
        ops->sleep_ms(ops->ctx, HOME_RESTART_NEW_POLL_MS);
        waited += HOME_RESTART_NEW_POLL_MS;
    }
    return 0;
}

const char *home_restart_refusal(const home_restart_gate_t *g) {
    if (!g) return NULL;
    if (g->running) return "restart_running";
    if (g->cooldown_ms > 0) return "restart_too_soon";
    if (g->installing) return "install_running";
    if (g->launching) return "launch_running";
    if (g->sony_busy) return "console_busy";
    if (g->shell_call) return "shell_call_running";
    return NULL;
}

int64_t home_restart_cooldown_left(int64_t now_ms, int64_t last_ms) {
    int64_t since;
    if (last_ms < 0) return 0;
    since = now_ms - last_ms;
    if (since < 0) return HOME_RESTART_COOLDOWN_MS;
    return since >= HOME_RESTART_COOLDOWN_MS ? 0 : HOME_RESTART_COOLDOWN_MS - since;
}

int home_restart_json(const home_restart_result_t *r, char *out, size_t cap) {
    int n;
    if (r->err)
        n = snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\",\"matches\":%d,\"errno\":%d}", r->err, r->matches,
                     r->sig_errno);
    else
        n = snprintf(out, cap,
                     "{\"ok\":true,\"outcome\":\"%s\",\"old_pid\":%d,\"forced\":%s,\"kill_sent\":%s,"
                     "\"gone_after_ms\":%u,\"new_pid\":%d,\"new_after_ms\":%u}",
                     r->outcome ? r->outcome : "unknown", (int)r->old.pid,
                     (r->outcome && strcmp(r->outcome, "forced") == 0) ? "true" : "false",
                     r->kill_sent ? "true" : "false", r->gone_after_ms, (int)r->new_pid, r->new_after_ms);
    return (n < 0 || (size_t)n >= cap) ? -1 : n;
}

int home_restart_refusal_json(const char *token, int64_t wait_ms, char *out, size_t cap) {
    long long wait_s = wait_ms > 0 ? (long long)((wait_ms + 999) / 1000) : 0;
    int n = snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\",\"wait_s\":%lld}", token ? token : "failed", wait_s);
    return (n < 0 || (size_t)n >= cap) ? -1 : n;
}

#ifndef HOME_RESTART_HOST_TEST
/* ── The console ─────────────────────────────────────────────────────────── */

#include <errno.h>
#include <pthread.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

#include <sys/types.h>
#include <sys/sysctl.h>
#include <sys/user.h>

#include "plog.h"
#include "register.h"
#include "shellui_rpc.h"
#include "sony_api_lock.h"
#include "webui_pkg.h"

/* The offsets the host-tested half reads are the SDK's own: a layout change fails the build. */
_Static_assert(offsetof(struct kinfo_proc, ki_pid) == HOME_RESTART_KI_PID, "kinfo_proc: pid");
_Static_assert(sizeof(((struct kinfo_proc *)0)->ki_pid) == 4, "kinfo_proc: pid width");
_Static_assert(offsetof(struct kinfo_proc, ki_comm) == HOME_RESTART_KI_NAME, "kinfo_proc: name");
_Static_assert(sizeof(((struct kinfo_proc *)0)->ki_comm) == HOME_RESTART_KI_NAME_SIZE, "kinfo_proc: name width");
_Static_assert(offsetof(struct kinfo_proc, ki_start) == HOME_RESTART_KI_START_SEC, "kinfo_proc: start");
_Static_assert(offsetof(struct kinfo_proc, ki_start) + sizeof(((struct kinfo_proc *)0)->ki_start.tv_sec) ==
                   HOME_RESTART_KI_START_USEC,
               "kinfo_proc: start microseconds");
_Static_assert(sizeof(((struct kinfo_proc *)0)->ki_start) == 16, "kinfo_proc: start width");

#define HR_SNAPSHOT_MAX (16u * 1024u * 1024u)
#define HR_SONY_WAIT_MS 3000

/* One home.restart at a time, and the time of the last one that signalled (monotonic ms; -1: none). */
static pthread_mutex_t g_hr_mu = PTHREAD_MUTEX_INITIALIZER;
static int64_t g_hr_last_ms = -1;

static int64_t hr_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* A sysctl(KERN_PROC, kind, arg) snapshot. 0 with *out (malloc'd, may be NULL when empty); -1 with
 * errno otherwise. The table can grow between the size probe and the read: asked again, with room. */
static int hr_snapshot(int kind, int arg, uint8_t **out, size_t *len) {
    int mib[4] = {CTL_KERN, KERN_PROC, kind, arg};
    int attempt;
    *out = NULL;
    *len = 0;
    for (attempt = 0; attempt < 3; attempt++) {
        size_t cap = 0, used;
        uint8_t *p;
        int rc, err;
        if (sysctl(mib, 4, NULL, &cap, NULL, 0) != 0) return -1;
        if (cap == 0) return 0;
        cap += cap / 8 + 4096;
        if (cap > HR_SNAPSHOT_MAX) {
            errno = ENOMEM;
            return -1;
        }
        p = malloc(cap);
        if (!p) {
            errno = ENOMEM;
            return -1;
        }
        used = cap;
        rc = sysctl(mib, 4, p, &used, NULL, 0);
        err = errno;
        if (rc == 0 && used <= cap) {
            *out = p;
            *len = used;
            return 0;
        }
        free(p);
        if (rc != 0 && err == ENOMEM) continue;
        errno = err ? err : EIO;
        return -1;
    }
    errno = ENOMEM;
    return -1;
}

static int hr_find(void *ctx, home_ident_t *out) {
    uint8_t *p = NULL;
    size_t n = 0;
    int rc;
    (void)ctx;
    if (hr_snapshot(KERN_PROC_PROC, 0, &p, &n) != 0) return -1;
    rc = home_restart_select(p, n, HOME_RESTART_PROC_NAME, (int32_t)getpid(), out);
    free(p);
    return rc;
}

static int hr_same(void *ctx, const home_ident_t *id) {
    uint8_t *p = NULL;
    size_t n = 0;
    home_ident_t now;
    int rc;
    (void)ctx;
    if (hr_snapshot(KERN_PROC_PID, (int)id->pid, &p, &n) != 0) return errno == ESRCH ? 0 : -1;
    if (n == 0) {
        free(p);
        return 0;
    }
    memset(&now, 0, sizeof now);
    rc = home_restart_select(p, n, HOME_RESTART_PROC_NAME, (int32_t)getpid(), &now);
    free(p);
    if (rc < 0) return -1;
    if (rc == 0) return 0; /* the pid is a process of another name now */
    return (rc == 1 && home_ident_equal(&now, id)) ? 1 : 0;
}

static int hr_signal(void *ctx, int32_t pid, int sig) {
    (void)ctx;
    if (pid <= 1 || pid == (int32_t)getpid()) return EPERM;
    if (sig != SIGTERM && sig != SIGKILL) return EINVAL;
    PLOG(PLOG_INFO, PLOG_HELPER, "[home_restart] signal %d to %s pid %d", sig, HOME_RESTART_PROC_NAME, (int)pid);
    if (kill((pid_t)pid, sig) == 0) return 0;
    return errno ? errno : EIO;
}

static void hr_sleep(void *ctx, unsigned ms) {
    (void)ctx;
    usleep((useconds_t)ms * 1000u);
}

/* sony_api_lock if it frees up within `ms`; 1 = held. Never a blocking lock: a Sony call that hangs
 * (a frozen home screen can be why) must not hang this request with it. */
static int hr_sony_trylock_for(int ms) {
    int64_t until = hr_now_ms() + ms;
    for (;;) {
        if (pthread_mutex_trylock(&sony_api_lock) == 0) return 1;
        if (hr_now_ms() >= until) return 0;
        usleep(20 * 1000);
    }
}

int home_restart_now(char *out, size_t cap) {
    static const home_restart_ops_t ops = {hr_find, hr_same, hr_signal, hr_sleep, NULL};
    home_restart_gate_t g;
    home_restart_result_t r;
    const char *token;
    int sony_held = 0, rpc_held = 0, n;

    memset(&g, 0, sizeof g);
    memset(&r, 0, sizeof r);
    if (pthread_mutex_trylock(&g_hr_mu) != 0) {
        g.running = 1;
        n = home_restart_refusal_json(home_restart_refusal(&g), 0, out, cap);
        return n > 0 ? n : 0;
    }
    g.cooldown_ms = home_restart_cooldown_left(hr_now_ms(), g_hr_last_ms);
    g.installing = webui_pkg_installing() ? 1 : 0;
    g.launching = register_ops_in_flight() > 0;
    token = home_restart_refusal(&g);
    if (!token) {
        /* Nothing of the helper's may be talking to the home screen while it restarts: its Sony
         * calls wait on sony_api_lock, its own call into that process on shellui_rpc's lock. Both
         * are held from here to the end (in that order, the order a game launch takes them). */
        if (!hr_sony_trylock_for(HR_SONY_WAIT_MS)) {
            g.sony_busy = 1;
        } else {
            sony_held = 1;
            /* Again now that no Sony call of ours runs: a launch sleeps between its calls. */
            g.installing = webui_pkg_installing() ? 1 : 0;
            g.launching = register_ops_in_flight() > 0;
            if (!home_restart_refusal(&g)) {
                if (shellui_rpc_hold() == 0) rpc_held = 1;
                else g.shell_call = 1;
            }
        }
        token = home_restart_refusal(&g);
    }
    if (token) {
        PLOG(PLOG_INFO, PLOG_HELPER, "[home_restart] refused: %s", token);
        n = home_restart_refusal_json(token, g.cooldown_ms, out, cap);
    } else {
        (void)home_restart_run(&ops, &r);
        if (!r.err) g_hr_last_ms = hr_now_ms();
        PLOG(PLOG_INFO, PLOG_HELPER, "[home_restart] %s%s old_pid=%d kill_sent=%d gone_after_ms=%u new_pid=%d new_after_ms=%u",
             r.err ? "refused: " : "", r.err ? r.err : (r.outcome ? r.outcome : "unknown"), (int)r.old.pid, r.kill_sent,
             r.gone_after_ms, (int)r.new_pid, r.new_after_ms);
        n = home_restart_json(&r, out, cap);
    }
    /* After a signal the pid and the addresses shellui_rpc keeps belong to a process that is going
     * or gone: its next use looks them up again. */
    if (rpc_held) shellui_rpc_release(!token && !r.err);
    if (sony_held) pthread_mutex_unlock(&sony_api_lock);
    pthread_mutex_unlock(&g_hr_mu);
    return n > 0 ? n : 0;
}
#endif /* HOME_RESTART_HOST_TEST */
