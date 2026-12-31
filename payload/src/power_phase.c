/* The live power phase (power_phase.h): our standby request, a loopback socket probe and the wake
 * watchdog's clock readings decide it; this file pauses the tailnet node to match, keeps stderr.log
 * bounded, and writes one line per transition with both clocks and what the helper holds. While the
 * phase is not NORMAL nothing is written to the drive (#1454, hold_writes_locked): the lines are kept in
 * memory, with their own times, and written once the console has settled. Outside that, each line is
 * flushed to disk so it survives the console going down. */
#include "power_phase.h"

#include <arpa/inet.h>
#ifdef __PROSPERO__
#include <dlfcn.h>
#include <ps5/kernel.h>
#endif
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "ava1_ends.h"
#include "config.h"
#include "console_events.h"
#include "hw_info.h"
#include "kernel_rw_lock.h"
#include "mesh.h"
#include "rest_log.h"
#include "sony_api_lock.h"
#include "sys_time.h"
#include "tailnet_node.h"
#include "usbnet.h"

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pp_state g_pp = {PP_NORMAL, PP_WHY_NONE, 0, 0, PP_OK_PROBES, 0, 0, 0, 0};
/* What apply_tailnet_locked last asked the node for (-1 = nothing yet): each change is a line. */
static int g_tn_want = -1;
static atomic_int g_phase = PP_NORMAL;
static atomic_uint g_wakes;

/* Probe failures are logged once per episode, again when the errno or step changes, and at most
 * once a minute otherwise. Under g_mu. */
static int g_fail_logged_err;
static const char *g_fail_logged_step;
static int64_t g_fail_logged_s;
static uint32_t g_fail_count;

/* stderr.log beyond this is rotated at runtime (startup rotates at 512 KiB), never while the console
 * is in a transition. */
#define LOG_ROTATE_BYTES (8L * 1024 * 1024)
/* Every transition line, also on its own (pp_log). */
#ifndef POWER_LOG_PATH
#define POWER_LOG_PATH PS5UPLOAD2_RUNTIME_ROOT "/power.log"
#endif
#define POWER_LOG_MAX (256L * 1024)

static int64_t mono_s(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec;
}

static int64_t real_s(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) return (int64_t)time(NULL);
    return (int64_t)ts.tv_sec;
}

static const char *lock_state(pthread_mutex_t *m) {
    if (pthread_mutex_trylock(m) != 0) return "held";
    pthread_mutex_unlock(m);
    return "free";
}

/* One line, one write(2) (no interleaving with other threads), then fsync when it marks a
 * transition: the page cache does not survive the console crashing or losing power. */
/* One whole write, retried a few times 100 ms apart: around a rest or wake a write can fail for a
 * moment (a "settled" line once went missing from both logs). A partial write is kept as it is. */
static void write_retry(int fd, const char *buf, size_t len) {
    for (int tries = 0; tries < 5; tries++) {
        ssize_t w = write(fd, buf, len);
        if (w >= 0) return;
        if (errno != EINTR) usleep(100 * 1000);
    }
}

/* 1 while the helper writes nothing to the drive by itself. Changed under g_mu. */
static atomic_int g_no_writes;
static int g_exiting;            /* under g_mu: no more holding, the process is leaving */
static int64_t g_no_writes_s;    /* under g_mu: monotonic second it began */
/* power.log's lines of that time, under g_mu (every line written then is). */
static char g_power_text[16 * 1024];
static rest_buf_t g_power_held = {g_power_text, sizeof g_power_text, 0, 0, 0};

/* The transitions alone, also in their own small file: stderr.log keeps one .old generation, so
 * two helper starts after a crash can rotate the evidence away. Bounded (POWER_LOG_MAX, one .old). */
static void power_log_write(const char *text, size_t len) {
    struct stat st;
    if (stat(POWER_LOG_PATH, &st) == 0 && st.st_size > POWER_LOG_MAX) (void)rename(POWER_LOG_PATH, POWER_LOG_PATH ".old");
    int fd = open(POWER_LOG_PATH, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) return;
    write_retry(fd, text, len);
    (void)fsync(fd);
    close(fd);
}

static void pp_log(int durable, const char *fmt, ...) {
    char line[640];
    struct tm tm;
    time_t now = (time_t)real_s();
    int n = 0;
    if (gmtime_r(&now, &tm)) n = (int)strftime(line, sizeof line, "[power] %Y-%m-%dT%H:%M:%SZ ", &tm);
    if (n <= 0) n = snprintf(line, sizeof line, "[power] %lld ", (long long)now);
    va_list ap;
    va_start(ap, fmt);
    int m = vsnprintf(line + n, sizeof line - (size_t)n - 1, fmt, ap);
    va_end(ap);
    if (m < 0) m = 0;
    size_t len = (size_t)n + (size_t)m;
    if (len > sizeof line - 2) len = sizeof line - 2;
    line[len++] = '\n';
    int held = atomic_load(&g_no_writes);
    if (!rest_log_add(line, len)) write_retry(STDERR_FILENO, line, len);
    if (!durable) return;
    if (!held) (void)fsync(STDERR_FILENO);
    /* "[power] <time> pid=<n> <rest>" in ONE write: three writes once left a line without its time. */
    char out[sizeof line + 24];
    size_t head = (size_t)n <= len ? (size_t)n : len;
    int on = snprintf(out, sizeof out, "%.*spid=%d %.*s", (int)head, line, (int)getpid(), (int)(len - head), line + head);
    if (on <= 0) return;
    if ((size_t)on >= sizeof out) on = (int)sizeof out - 1;
    if (held) rest_buf_add(&g_power_held, out, (size_t)on);
    else power_log_write(out, (size_t)on);
}

/* Around a rest the internal drive refuses writes, and a console with the helper loaded sometimes did
 * not come back from one (#1454; that these writes were the cause is likely, not proven). So from the
 * first sign of a rest until the console has settled the helper writes nothing by itself: the log goes
 * to memory (rest_log.h), and so do the record of ended connections and the device list, which every
 * reconnecting app would write. Threads with state of their own ask power_phase_quiet(). What a person
 * asked for (a transfer, a changed setting) is written as always. Caller holds g_mu. */
static void hold_writes_locked(void) {
    if (atomic_load(&g_no_writes) || g_exiting) return;
    g_no_writes_s = mono_s();
    atomic_store(&g_no_writes, 1);
    rest_log_hold();
    ava1_ends_hold(1);
    mesh_hold_saves(1);
}

static void release_writes_locked(void) {
    unsigned lost = 0;
    int burst = 0;
    if (!atomic_load(&g_no_writes)) return;
    size_t n = rest_log_release(&lost, &burst);
    atomic_store(&g_no_writes, 0);
    if (g_power_held.len) power_log_write(g_power_held.p, g_power_held.len);
    lost += g_power_held.lost;
    g_power_held.len = 0;
    g_power_held.lost = 0;
    g_power_held.full = 0;
    ava1_ends_hold(0);
    mesh_hold_saves(0);
    pp_log(0, "the %llu bytes of log above were kept in memory for %llds and are written now; %u lines did not fit%s",
           (unsigned long long)n, (long long)(mono_s() - g_no_writes_s), lost,
           burst ? ", and more were lost in a burst" : "");
}

/* The system's own word that the console is going to rest, off or into a restart, about 22 s before it
 * suspends (pp_flags_awake; FW 14.42). Every other sign comes later or not at all when the rest is asked
 * for in the PS5's own menu: there the lines about ended connections went to the drive (#1454). */
static atomic_int g_announced;
static int g_flags_armed;     /* under g_mu: the flags have said "awake" since the start or the last expiry */
static int64_t g_announced_s; /* under g_mu: monotonic second of the announcement */
static int g_false_alarms;    /* under g_mu: announcements in a row that no rest followed (PP_FALSE_ALARMS) */
static int g_flags_said;      /* under g_mu: what the flags read first is in the log */

#ifdef __PROSPERO__
/* Looked up, not linked: a firmware without them must still start the helper. dlsym first (it answers in
 * focus_probe.c), then the kernel's own table as in indicator.c. */
typedef int (*evf_open_fn)(intptr_t *ef, const char *name);
typedef int (*evf_poll_fn)(intptr_t ef, uint64_t bits, uint32_t mode, uint64_t *out);
/* NULL: not there. *busy: the kernel lock is taken (never waited for under g_mu), ask again later. */
static void *evf_symbol(const char *name, int *busy) {
    void *p = dlsym(RTLD_DEFAULT, name);
    if (p) return p;
    (void)dlerror();
    if (pthread_mutex_trylock(&kernel_rw_lock) != 0) {
        *busy = 1;
        return NULL;
    }
    intptr_t k = kernel_dynlib_dlsym(getpid(), 1, name); /* 1: libkernel's handle */
    pthread_mutex_unlock(&kernel_rw_lock);
    return k <= 0x10000 || (uint64_t)k >= 0x0000800000000000ull ? NULL : (void *)k;
}
#define ANNOUNCED_MAX_S PP_ANNOUNCED_MAX_S
#define EVF_ANY_BIT 2u
#define EVF_NO_BIT_SET 0x80020010u /* a poll of a flag that is 0 */

/* Read-only: never set or cleared. 1 when both could be read. Caller holds g_mu. */
static int pp_read_flags(uint64_t *info, uint64_t *status) {
    static intptr_t ef_info, ef_status;
    static int opened; /* 1: yes, -1: this firmware has no such flags */
    static evf_poll_fn poll_flag;
    if (opened == 0) {
        int busy = 0;
        evf_open_fn open_flag = (evf_open_fn)evf_symbol("sceKernelOpenEventFlag", &busy);
        poll_flag = (evf_poll_fn)evf_symbol("sceKernelPollEventFlag", &busy);
        if (busy) return 0;
        opened = open_flag && poll_flag && open_flag(&ef_info, "SceSystemStateMgrInfo") == 0 &&
                         open_flag(&ef_status, "SceSystemStateMgrStatus") == 0
                     ? 1
                     : -1;
        if (opened < 0) pp_log(0, "the PS5's own rest flags cannot be opened here: the other signs decide");
    }
    if (opened < 0) return 0;
    *info = *status = 0;
    if (poll_flag(ef_info, ~0ULL, EVF_ANY_BIT, info) != 0) return 0;
    int rc = poll_flag(ef_status, ~0ULL, EVF_ANY_BIT, status);
    if ((uint32_t)rc == EVF_NO_BIT_SET) *status = 0;
    return rc == 0 || (uint32_t)rc == EVF_NO_BIT_SET;
}
#else
/* The host self-test's. */
extern int64_t g_test_announced_max_s;
#define ANNOUNCED_MAX_S g_test_announced_max_s
int pp_read_flags(uint64_t *info, uint64_t *status);
#endif

/* Caller holds g_mu. */
static void look_at_flags_locked(void) {
    uint64_t info = 0, status = 0;
    int ok = pp_read_flags(&info, &status);
    if (ok && !g_flags_said) {
        /* For a bug report from a firmware nobody has measured. */
        g_flags_said = 1;
        pp_log(0, "the PS5's own rest flags: info %u, status 0x%llx%s", (unsigned)(info & 0xffff),
               (unsigned long long)status, pp_flags_awake(info, status) ? "" : " (not read as awake)");
    }
    if (ok && pp_flags_awake(info, status)) {
        g_flags_armed = 1;
        if (atomic_load(&g_announced)) g_false_alarms++; /* a wake, seen by the next poll, takes it back */
        atomic_store(&g_announced, 0); /* a rest that was called off: the next poll writes the lines */
    } else if (atomic_load(&g_announced)) {
        /* Flags that stick, can no longer be read, or mean something else on another firmware must not
         * hold the log for good. */
        if (mono_s() - g_announced_s < ANNOUNCED_MAX_S) return;
        atomic_store(&g_announced, 0);
        g_flags_armed = 0;
        g_false_alarms++;
    } else if (ok && g_flags_armed && g_false_alarms < PP_FALSE_ALARMS) {
        g_announced_s = mono_s();
        /* The last line on the drive before the rest, while the drive still takes it. */
        pp_log(1, "the PS5 says it is going down (info %u, status 0x%llx)", (unsigned)(info & 0xffff),
               (unsigned long long)status);
        atomic_store(&g_announced, 1);
        hold_writes_locked();
    }
}

/* The drive follows the phase, and the system's announcement before it. Caller holds g_mu. */
static void apply_writes_locked(void) {
    if (g_pp.phase == PP_NORMAL && !atomic_load(&g_announced)) release_writes_locked();
    else hold_writes_locked();
    rest_log_drain();
}

void power_phase_exiting(void) {
    pthread_mutex_lock(&g_mu);
    g_exiting = 1;
    release_writes_locked();
    pthread_mutex_unlock(&g_mu);
}

/* What the helper holds right now, for the transition lines. Never blocks. */
static void snapshot(char *out, size_t cap) {
    struct stat st;
    long log_kib = fstat(rest_log_fd(), &st) == 0 ? (long)(st.st_size / 1024) : -1;
    snprintf(out, cap, "tailnet=%s fan_pin=%d sony_api_lock=%s kernel_rw_lock=%s log_kib=%ld downs=%u wakes=%u",
             tailnet_node_brief(), hw_fan_pinned_threshold(), lock_state(&sony_api_lock), lock_state(&kernel_rw_lock),
             log_kib, (unsigned)g_pp.downs, (unsigned)g_pp.wakes);
}

/* A loopback UDP socket that sends one byte to itself: no traffic leaves the console, and while the
 * console goes to rest these calls fail the way every socket call does (errno 163). 0, or -1 with
 * the errno and the step that failed. */
static int net_probe(int *err, const char **step) {
    struct sockaddr_in a;
    socklen_t alen = sizeof a;
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    if (s < 0) {
        *err = errno;
        *step = "socket";
        return -1;
    }
    /* Never wait here: as the console goes to rest a blocking send can sit until the wake. */
    int fl = fcntl(s, F_GETFL, 0);
    if (fl >= 0) (void)fcntl(s, F_SETFL, fl | O_NONBLOCK);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int rc = -1;
    char b = 'p';
    if (bind(s, (struct sockaddr *)&a, sizeof a) != 0) {
        *step = "bind";
    } else if (getsockname(s, (struct sockaddr *)&a, &alen) != 0) {
        *step = "getsockname";
    } else if (sendto(s, &b, 1, MSG_DONTWAIT, (struct sockaddr *)&a, sizeof a) != 1) {
        *step = "sendto";
    } else {
        rc = 0;
    }
    if (rc != 0) *err = errno;
    close(s);
    return rc;
}

/* Keep stderr.log bounded while the helper runs: rename it to .old and reopen (same directory, so
 * the rename never crosses a device). Only when fd 2 really is that file. Caller holds g_mu. */
static void log_size_guard(void) {
    struct stat st, cur;
    const char *path = PS5UPLOAD2_RUNTIME_ROOT "/stderr.log";
    if (atomic_load(&g_no_writes)) return;
    if (fstat(STDERR_FILENO, &st) != 0 || !S_ISREG(st.st_mode)) return;
    if (st.st_size < LOG_ROTATE_BYTES) return;
    if (stat(path, &cur) != 0 || cur.st_ino != st.st_ino || cur.st_dev != st.st_dev) return;
    if (rename(path, PS5UPLOAD2_RUNTIME_ROOT "/stderr.log.old") != 0) return;
    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) return;
    dup2(fd, STDOUT_FILENO);
    dup2(fd, STDERR_FILENO);
    if (fd != STDOUT_FILENO && fd != STDERR_FILENO) close(fd);
    (void)rest_log_init(); /* the file to hold and write back is the new one */
    pp_log(0, "stderr.log reached %lld KiB: the earlier part is stderr.log.old", (long long)(st.st_size / 1024));
}

/* The tailnet node follows the phase; a node busy starting or stopping is asked again next poll.
 * Caller holds g_mu. */
static void apply_tailnet_locked(void) {
    int want = !pp_net_usable(&g_pp);
    /* The USB adapter daemon too (usbnet.h): stopped from the first sign of rest, never blocks. */
    usbnet_set_paused(want);
    if (tailnet_node_set_paused(want) != 0) return; /* busy starting or stopping: next poll */
    if (want == g_tn_want) return;
    /* One line per change, written after the node has been told (its fsync never delays a pause). */
    int first = g_tn_want < 0;
    g_tn_want = want;
    if (!first || want)
        pp_log(1, "tailnet %s (phase=%s why=%s)", want ? "paused: no sockets until the console has settled" : "resumed",
               pp_phase_name(g_pp.phase), pp_why_name(g_pp.why));
}

static void log_transition_locked(const char *what, int64_t real_elapsed, int64_t mono_elapsed) {
    char snap[256];
    snapshot(snap, sizeof snap);
    pp_log(1, "%s: phase=%s why=%s mono=%llds clocks_moved real=%+llds mono=%+llds | %s", what,
           pp_phase_name(g_pp.phase), pp_why_name(g_pp.why), (long long)mono_s(), (long long)real_elapsed,
           (long long)mono_elapsed, snap);
}

/* Monotonic second of our own power request plus one (0: none). power_phase_falling_asleep(). */
static atomic_llong g_asked_s;

void power_phase_rest_refused(void) { atomic_store(&g_asked_s, 0); }

void power_phase_note_standby(void) {
    atomic_store(&g_asked_s, (long long)mono_s() + 1);
    pthread_mutex_lock(&g_mu);
    pp_on_standby(&g_pp, mono_s());
    atomic_store(&g_phase, g_pp.phase);
    apply_tailnet_locked();
    /* Written and flushed now: the system has not been told yet, and a console that never comes back
     * leaves this line behind. From here on nothing goes to the drive. */
    log_transition_locked("standby requested by this helper", 0, 0);
    apply_writes_locked();
    pthread_mutex_unlock(&g_mu);
}

void power_phase_note_off(void) {
    atomic_store(&g_asked_s, (long long)mono_s() + 1);
    pthread_mutex_lock(&g_mu);
    /* Memory does not survive a power-off: whatever is held goes out first, then this line. */
    release_writes_locked();
    pp_on_power_request(&g_pp, PP_WHY_OFF, mono_s());
    atomic_store(&g_phase, g_pp.phase);
    apply_tailnet_locked();
    log_transition_locked("restart or power-off requested by this helper", 0, 0);
    apply_writes_locked();
    pthread_mutex_unlock(&g_mu);
}

/* Every PP_ALIVE_S of monotonic time. Caller holds g_mu. */
#define PP_ALIVE_S 300
static int64_t g_alive_last_s;

static void alive_line(int64_t now) {
    if (g_alive_last_s != 0 && now - g_alive_last_s < PP_ALIVE_S) return;
    g_alive_last_s = now;
    char snap[256];
    snapshot(snap, sizeof snap);
    pp_log(1, "still running: mono=%llds | %s", (long long)now, snap);
}

static int gap_quiet(void);
static int64_t g_wall_owes_s; /* under g_mu: how far the wall clock was behind at the last wake (pp_wall_catches_up) */

int power_phase_poll(int64_t real_elapsed_s, int64_t mono_elapsed_s) {
    int err = 0;
    const char *step = "";
    /* Outside the lock: the standby path must never wait on a socket call. */
    int ok = net_probe(&err, &step) == 0;
    int64_t now = mono_s();
    /* The tailnet core closing its sockets by itself: a socket of its saw the network going away
     * (errno 163 ...) before our probe did, or its control connections failed back to back. */
    int tn_err = 0;
    char tn_what[160] = "";
    int tn_down = tailnet_node_take_down(&tn_err, tn_what, sizeof tn_what);

    pthread_mutex_lock(&g_mu);
    int before = g_pp.phase;
    /* A sign of rest before the clocks jumped apart: going down already, or the tailnet core closing
     * itself on this very poll (it reports that before the freeze). */
    int clk = pp_classify_clocks(real_elapsed_s, mono_elapsed_s, before == PP_GOING_DOWN || tn_down);
    int caught_up = pp_wall_catches_up(clk, real_elapsed_s, mono_elapsed_s, g_wall_owes_s, now - g_pp.wake_s);
    int jumped = pp_clk_is_wake(clk) && !caught_up;
    if (jumped) g_wall_owes_s = mono_elapsed_s > real_elapsed_s ? mono_elapsed_s - real_elapsed_s : 0;
    if (caught_up) g_wall_owes_s = 0;
    /* Before the wake: a core that closed itself and then froze reports both on this poll, in that
     * order. */
    int tn_changed = tn_down ? pp_on_tailnet_down(&g_pp, now) : 0;
    if (jumped) {
        pp_on_wake(&g_pp, now);
        atomic_store(&g_asked_s, 0);
        atomic_store(&g_wakes, g_pp.wakes);
        g_fail_logged_step = NULL;
        g_fail_count = 0;
        g_false_alarms = 0;
    }
    int changed = pp_on_probe(&g_pp, ok, err, now) | tn_changed;
    atomic_store(&g_phase, g_pp.phase);
    apply_writes_locked();
    /* Pause first: a slow fsync below must not delay taking the tailnet's sockets down. */
    apply_tailnet_locked();
    if (tn_down)
        pp_log(1, "tailnet closed its sockets by itself (errno %d): %s; %u in a row, hold %llds", tn_err, tn_what,
               (unsigned)g_pp.tn_downs, (long long)pp_tailnet_hold_s(&g_pp));

    if (!ok) {
        g_fail_count++;
        if (!g_fail_logged_step || err != g_fail_logged_err || strcmp(step, g_fail_logged_step) != 0 ||
            now - g_fail_logged_s >= 60) {
            pp_log(g_fail_logged_step == NULL, "loopback probe failed at %s: errno %d (0x%x)%s, %u in a row", step, err,
                   (unsigned)err, err == PP_ERRNO_SONY_REST ? " = the PS5's going-to-rest errno" : "",
                   (unsigned)g_fail_count);
            g_fail_logged_err = err;
            g_fail_logged_step = step;
            g_fail_logged_s = now;
        }
    } else if (g_fail_logged_step) {
        pp_log(0, "loopback probe healthy again after %u failures", (unsigned)g_fail_count);
        g_fail_logged_step = NULL;
        g_fail_count = 0;
    }

    if (jumped) {
        char what[160];
        snprintf(what, sizeof what, "woke from rest after %llds (%s)", (long long)pp_rest_s(real_elapsed_s, mono_elapsed_s),
                 clk == PP_CLK_REST ? "the process was frozen" : "unsure: no sign of rest first, or the clock was set forward");
        log_transition_locked(what, real_elapsed_s, mono_elapsed_s);
    } else if (changed || before != g_pp.phase) {
        log_transition_locked(g_pp.phase == PP_GOING_DOWN ? "going to rest?" : "settled", real_elapsed_s, mono_elapsed_s);
    }
    if (caught_up)
        pp_log(0, "wall clock caught up %llds with the rest just over: the same wake",
               (long long)(real_elapsed_s - mono_elapsed_s));
    if (clk == PP_CLK_WALL_SET)
        pp_log(0, "wall clock set back %llds against the monotonic clock: a clock change, not a rest",
               (long long)(mono_elapsed_s - real_elapsed_s));
    int phase = g_pp.phase;
    unsigned wakes = g_pp.wakes;
    pthread_mutex_unlock(&g_mu);

    /* The engine's console feed (console_events.h): outside g_mu, the journal has its own leaf lock. */
    if (jumped) {
        char data[96];
        snprintf(data, sizeof data, "\"rest_s\":%lld,\"sure\":%s,\"wakes\":%u",
                 (long long)pp_rest_s(real_elapsed_s, mono_elapsed_s), clk == PP_CLK_REST ? "true" : "false", wakes);
        cev_emit("power.woke", data);
    }

    /* #1298: a regular "still running" line, with the time, in power.log too (fsync'd, survives a
     * restart of the PS5). A helper that stops mid-upload then shows when it last ran, and which
     * locks it held. Only while the console is up: rest and wake have their own lines. */
    pthread_mutex_lock(&g_mu); /* a rest asked for meanwhile, or one that began inside this poll: neither */
    if (phase == PP_NORMAL && !atomic_load(&g_no_writes) && !gap_quiet()) {
        alive_line(now);
        log_size_guard();
    }
    pthread_mutex_unlock(&g_mu);
    return phase;
}

/* The clocks of the last poll, for power_phase_quiet() (pp_gap_holds), and the monotonic second it
 * first saw them apart since (0: not). */
static atomic_llong g_mark_real_s, g_mark_mono_s, g_gap_seen_s;
static atomic_int g_marked;

void power_phase_note_clocks(int64_t real, int64_t mono) {
    atomic_store(&g_mark_real_s, (long long)real);
    atomic_store(&g_mark_mono_s, (long long)mono);
    atomic_store(&g_gap_seen_s, 0);
    atomic_store(&g_marked, 1);
}

void power_phase_assume_wake(int on) {
    pthread_mutex_lock(&g_mu);
    if (on) pp_assume_wake(&g_pp, mono_s());
    else pp_init(&g_pp);
    atomic_store(&g_phase, g_pp.phase);
    apply_writes_locked();
    log_transition_locked(on ? "started beside a helper that is alive but deaf: taken for a wake from rest"
                             : "settle time dropped: no wake watchdog", 0, 0);
    pthread_mutex_unlock(&g_mu);
}

static int gap_quiet(void) {
    struct timespec real, mono;
    int64_t own_step = 0;
    if (!atomic_load(&g_marked)) return 0;
    if (sys_time_clocks_peek(&real, &mono, &own_step) != 0) return 0;
    int64_t re = (int64_t)real.tv_sec - (int64_t)atomic_load(&g_mark_real_s) - own_step;
    int64_t me = (int64_t)mono.tv_sec - (int64_t)atomic_load(&g_mark_mono_s);
    if (!pp_clocks_say_frozen(re, me)) return 0;
    long long now = (long long)mono.tv_sec, none = 0;
    if (atomic_compare_exchange_strong(&g_gap_seen_s, &none, now)) none = now;
    return pp_gap_holds(re, me, (int64_t)(now - none));
}

/* Never waits: whoever has the lock is a poll or a power request, and those decide it themselves. */
void power_phase_look(void) {
    if (pthread_mutex_trylock(&g_mu) != 0) return;
    look_at_flags_locked();
    if (!atomic_load(&g_no_writes) && gap_quiet()) hold_writes_locked();
    pthread_mutex_unlock(&g_mu);
}

void power_phase_connection_lost(void) {
    int err = 0;
    const char *step = "";
    power_phase_look();
    if (atomic_load(&g_no_writes) || net_probe(&err, &step) == 0 || !pp_errno_means_down(err)) return;
    if (pthread_mutex_trylock(&g_mu) != 0) return;
    hold_writes_locked();
    pthread_mutex_unlock(&g_mu);
}

int power_phase_quiet(void) {
    return atomic_load(&g_phase) != PP_NORMAL || atomic_load(&g_announced) || gap_quiet();
}

int power_phase_falling_asleep(void) {
    long long asked = atomic_load(&g_asked_s);
    if (asked == 0 || (long long)mono_s() + 1 - asked >= PP_FALLING_S) return 0;
    return !gap_quiet(); /* the clocks say it woke; the poll that will say so comes within seconds */
}

int power_phase_current(void) { return atomic_load(&g_phase); }

unsigned power_phase_wakes(void) { return atomic_load(&g_wakes); }
