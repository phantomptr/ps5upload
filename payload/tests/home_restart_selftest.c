/* Host self-test of the home screen restart (home_restart.c): which process is picked, when the
 * second signal may be sent, the refusals and the reply. The process table is a small simulated
 * console that hands out real sysctl-shaped snapshots, so the parser under test is the one the
 * helper runs; kill() only records what was asked.
 *
 *   cc -DHOME_RESTART_HOST_TEST -Ipayload/include payload/tests/home_restart_selftest.c \
 *      payload/src/home_restart.c
 */
#include "home_restart.h"

#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int failures;
#define CHECK(c)                                                              \
    do {                                                                      \
        if (!(c)) {                                                           \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);      \
            failures++;                                                       \
        }                                                                     \
    } while (0)

#define REC 1088u /* a kinfo_proc record's size on the console */
#define SELF 4242

/* ── a simulated console ── */
typedef struct {
    int32_t pid;
    int64_t sec, usec;
    char name[HOME_RESTART_KI_NAME_SIZE];
    int alive;
    int term_dies_after_ms; /* -1: ignores SIGTERM */
    int kill_dies_after_ms; /* -1: ignores SIGKILL */
    long dies_at;           /* -1: not dying */
    long born_at;           /* appears in the table from this time on */
} sim_proc_t;

typedef struct {
    sim_proc_t p[8];
    int n;
    long now_ms;
    int sig_pid[8], sig_no[8];
    long sig_at[8];
    int nsig;
    int term_errno;      /* SIGTERM is refused with this */
    int kill_errno;      /* SIGKILL is refused with this */
    int table_broken;    /* the whole table cannot be read */
    int same_broken_from; /* ops->same answers -1 from this many calls on (0: never) */
    int same_calls;
    int finds;
    /* when the first home screen dies: */
    int respawn_after_ms; /* -1: never; else a new one with a new pid appears that long after */
    int reuse_pid;        /* the new one (or the impostor) takes the old pid */
    const char *reuse_name; /* name of what takes the old pid at once (NULL: nothing) */
    int respawned;
} sim_t;

static sim_proc_t *sim_add(sim_t *s, int32_t pid, const char *name, int64_t sec, int64_t usec) {
    sim_proc_t *p = &s->p[s->n++];
    memset(p, 0, sizeof *p);
    p->pid = pid;
    p->sec = sec;
    p->usec = usec;
    snprintf(p->name, sizeof p->name, "%s", name);
    p->alive = 1;
    p->term_dies_after_ms = 200;
    p->kill_dies_after_ms = 100;
    p->dies_at = -1;
    return p;
}

static void sim_init(sim_t *s) {
    memset(s, 0, sizeof *s);
    s->respawn_after_ms = 1000;
    sim_add(s, 1, "init", 100, 0);
    sim_add(s, 60, "SceSysCore", 110, 5);
    sim_add(s, 77, HOME_RESTART_PROC_NAME, 120, 250000);
    sim_add(s, SELF, "ps5upload.elf", 500, 1);
}

static void sim_tick(sim_t *s) {
    int i;
    for (i = 0; i < s->n; i++) {
        sim_proc_t *p = &s->p[i];
        if (p->alive && p->dies_at >= 0 && s->now_ms >= p->dies_at) {
            int32_t old = p->pid;
            p->alive = 0;
            if (strcmp(p->name, HOME_RESTART_PROC_NAME) == 0 && !s->respawned) {
                s->respawned = 1;
                if (s->reuse_name) {
                    sim_proc_t *q = sim_add(s, old, s->reuse_name, 900, 7);
                    q->born_at = s->now_ms;
                }
                if (s->respawn_after_ms >= 0) {
                    sim_proc_t *q = sim_add(s, (s->reuse_pid && !s->reuse_name) ? old : 300, HOME_RESTART_PROC_NAME, 901, 9);
                    q->born_at = s->now_ms + s->respawn_after_ms;
                    q->term_dies_after_ms = -1;
                    q->kill_dies_after_ms = -1;
                }
            }
        }
    }
}

static size_t sim_snapshot(sim_t *s, int32_t only_pid, uint8_t *buf, size_t cap) {
    size_t off = 0;
    int i;
    sim_tick(s);
    for (i = 0; i < s->n; i++) {
        sim_proc_t *p = &s->p[i];
        int32_t size = (int32_t)REC;
        if (!p->alive || s->now_ms < p->born_at) continue;
        if (only_pid && p->pid != only_pid) continue;
        if (off + REC > cap) abort();
        memset(buf + off, 0xAA, REC); /* whatever else a record holds is not read */
        memcpy(buf + off, &size, 4);
        memcpy(buf + off + HOME_RESTART_KI_PID, &p->pid, 4);
        memcpy(buf + off + HOME_RESTART_KI_START_SEC, &p->sec, 8);
        memcpy(buf + off + HOME_RESTART_KI_START_USEC, &p->usec, 8);
        memset(buf + off + HOME_RESTART_KI_NAME, 0, HOME_RESTART_KI_NAME_SIZE);
        memcpy(buf + off + HOME_RESTART_KI_NAME, p->name, strlen(p->name));
        off += REC;
    }
    return off;
}

static int op_find(void *ctx, home_ident_t *out) {
    sim_t *s = ctx;
    uint8_t buf[8 * REC];
    size_t n;
    s->finds++;
    if (s->table_broken) return -1;
    n = sim_snapshot(s, 0, buf, sizeof buf);
    return home_restart_select(buf, n, HOME_RESTART_PROC_NAME, SELF, out);
}

/* The helper's hr_same, with the simulated table in place of sysctl(KERN_PROC_PID). */
static int op_same(void *ctx, const home_ident_t *id) {
    sim_t *s = ctx;
    uint8_t buf[8 * REC];
    home_ident_t now;
    size_t n;
    int rc;
    s->same_calls++;
    if (s->table_broken) return -1;
    if (s->same_broken_from && s->same_calls >= s->same_broken_from) return -1;
    n = sim_snapshot(s, id->pid, buf, sizeof buf);
    if (n == 0) return 0;
    memset(&now, 0, sizeof now);
    rc = home_restart_select(buf, n, HOME_RESTART_PROC_NAME, SELF, &now);
    if (rc < 0) return -1;
    if (rc == 0) return 0;
    return (rc == 1 && home_ident_equal(&now, id)) ? 1 : 0;
}

static int op_signal(void *ctx, int32_t pid, int sig) {
    sim_t *s = ctx;
    int i;
    if (s->nsig < 8) {
        s->sig_pid[s->nsig] = pid;
        s->sig_no[s->nsig] = sig;
        s->sig_at[s->nsig] = s->now_ms;
        s->nsig++;
    }
    if (sig == SIGTERM && s->term_errno) return s->term_errno;
    if (sig == SIGKILL && s->kill_errno) return s->kill_errno;
    for (i = 0; i < s->n; i++) {
        sim_proc_t *p = &s->p[i];
        int after;
        if (!p->alive || p->pid != pid || s->now_ms < p->born_at) continue;
        after = sig == SIGKILL ? p->kill_dies_after_ms : p->term_dies_after_ms;
        if (after >= 0 && (p->dies_at < 0 || s->now_ms + after < p->dies_at)) p->dies_at = s->now_ms + after;
    }
    return 0;
}

static void op_sleep(void *ctx, unsigned ms) {
    sim_t *s = ctx;
    s->now_ms += ms;
}

static home_restart_ops_t ops_of(sim_t *s) {
    home_restart_ops_t o = {op_find, op_same, op_signal, op_sleep, s};
    return o;
}

/* ── the selection ── */
static size_t put(uint8_t *buf, size_t off, int32_t size, int32_t pid, const char *name, int64_t sec, int64_t usec) {
    memset(buf + off, 0, REC);
    memcpy(buf + off, &size, 4);
    memcpy(buf + off + HOME_RESTART_KI_PID, &pid, 4);
    memcpy(buf + off + HOME_RESTART_KI_START_SEC, &sec, 8);
    memcpy(buf + off + HOME_RESTART_KI_START_USEC, &usec, 8);
    memcpy(buf + off + HOME_RESTART_KI_NAME, name, strlen(name) < HOME_RESTART_KI_NAME_SIZE ? strlen(name) : HOME_RESTART_KI_NAME_SIZE);
    return off + REC;
}

static void test_select(void) {
    uint8_t buf[6 * REC];
    home_ident_t id;
    size_t n;
    const char *N = HOME_RESTART_PROC_NAME;

    /* exactly one */
    n = put(buf, 0, REC, 1, "init", 5, 0);
    n = put(buf, n, REC, 77, N, 120, 250000);
    n = put(buf, n, REC, 90, "SceShellCore", 121, 0);
    memset(&id, 0, sizeof id);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == 1);
    CHECK(id.pid == 77 && id.start_sec == 120 && id.start_usec == 250000);

    /* none, and an empty table */
    n = put(buf, 0, REC, 90, "SceShellCore", 121, 0);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == 0);
    CHECK(home_restart_select(buf, 0, N, SELF, &id) == 0);
    CHECK(home_restart_select(NULL, 0, N, SELF, &id) == 0);

    /* two of them: counted, never picked between */
    n = put(buf, 0, REC, 77, N, 120, 1);
    n = put(buf, n, REC, 78, N, 130, 2);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == 2);

    /* the name is compared whole: nothing that only looks like it */
    n = put(buf, 0, REC, 81, "SceShellUIx", 120, 1);
    n = put(buf, n, REC, 82, "SceShell", 120, 1);
    n = put(buf, n, REC, 83, "sceshellui", 120, 1);
    n = put(buf, n, REC, 84, "SceShellUI.elf", 120, 1);
    n = put(buf, n, REC, 85, "xSceShellUI", 120, 1);
    n = put(buf, n, REC, 86, "SceShellUI ", 120, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == 0);

    /* a match that must never be signalled: init, the kernel, the helper itself */
    n = put(buf, 0, REC, 1, N, 120, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, REC, 0, N, 120, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, REC, -5, N, 120, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, REC, SELF, N, 120, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);

    /* a start time that is not a time: the pid alone is not an identity */
    n = put(buf, 0, REC, 77, N, 0, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, REC, 77, N, -3, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, REC, 77, N, 120, 1000000);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, REC, 77, N, 120, -1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);

    /* a malformed table is refused whole, even when the match came first */
    n = put(buf, 0, REC, 77, N, 120, 1);
    n = put(buf, n, 0, 90, "x", 1, 1); /* size 0 */
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, REC, 77, N, 120, 1);
    n = put(buf, n, -8, 90, "x", 1, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, REC, 77, N, 120, 1);
    n = put(buf, n, (int32_t)(2 * REC), 90, "x", 1, 1); /* runs past the end */
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    n = put(buf, 0, 400, 77, N, 120, 1); /* too short to hold the name */
    CHECK(home_restart_select(buf, 400, N, SELF, &id) == -1);
    n = put(buf, 0, REC, 77, N, 120, 1);
    CHECK(home_restart_select(buf, n - 1, N, SELF, &id) == -1); /* cut short */
    CHECK(home_restart_select(buf, 3, N, SELF, &id) == -1);
    /* a name field with no end */
    n = put(buf, 0, REC, 77, "AAAAAAAAAAAAAAAAAAAAAAAA", 120, 1);
    CHECK(home_restart_select(buf, n, N, SELF, &id) == -1);
    CHECK(home_restart_select(buf, n, NULL, SELF, &id) == -1);
}

/* ── the sequence ── */
static int count_sig(const sim_t *s, int sig) {
    int i, c = 0;
    for (i = 0; i < s->nsig; i++)
        if (s->sig_no[i] == sig) c++;
    return c;
}

static void test_quits_when_asked(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == 0);
    CHECK(r.err == NULL && strcmp(r.outcome, "quit") == 0);
    CHECK(s.nsig == 1 && s.sig_no[0] == SIGTERM && s.sig_pid[0] == 77);
    CHECK(r.kill_sent == 0 && r.old.pid == 77);
    CHECK(r.gone_after_ms == 200);
    CHECK(r.new_pid == 300 && r.new_after_ms == 1000);
}

static void test_forced_only_after_the_wait(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    s.p[2].term_dies_after_ms = -1;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == 0);
    CHECK(strcmp(r.outcome, "forced") == 0 && r.kill_sent == 1);
    CHECK(s.nsig == 2 && s.sig_no[0] == SIGTERM && s.sig_no[1] == SIGKILL);
    CHECK(s.sig_pid[0] == 77 && s.sig_pid[1] == 77);
    CHECK(s.sig_at[1] - s.sig_at[0] >= (long)HOME_RESTART_TERM_WAIT_MS);
    CHECK(r.new_pid == 300);
}

/* The process quits and its pid goes to another process before the wait ends: no second signal. */
static void test_pid_reuse_same_name(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    s.p[2].term_dies_after_ms = 400;
    s.respawn_after_ms = 0; /* the new home screen is there at once... */
    s.reuse_pid = 1;        /* ...under the old pid, with its own start time */
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == 0);
    CHECK(strcmp(r.outcome, "quit") == 0);
    CHECK(s.nsig == 1 && count_sig(&s, SIGKILL) == 0);
    CHECK(r.new_pid == 77 && r.kill_sent == 0);
}

static void test_pid_reuse_other_name(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    s.p[2].term_dies_after_ms = 1450; /* just before the wait ends */
    s.reuse_name = "SceRedisServer";  /* a bystander takes pid 77 */
    s.respawn_after_ms = 500;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == 0);
    CHECK(strcmp(r.outcome, "quit") == 0);
    CHECK(s.nsig == 1 && count_sig(&s, SIGKILL) == 0);
    CHECK(r.new_pid == 300);
}

/* Whether it is still the same process cannot be read: no second signal, and it says so. */
static void test_unreadable_identity_stops_before_kill(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    s.p[2].term_dies_after_ms = -1;
    s.same_broken_from = 5;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == 0);
    CHECK(strcmp(r.outcome, "unknown") == 0);
    CHECK(s.nsig == 1 && count_sig(&s, SIGKILL) == 0 && r.kill_sent == 0);
    CHECK(r.new_pid == 0);
}

static void test_refusals_send_nothing(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;

    sim_init(&s); /* none */
    s.p[2].alive = 0;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == -1);
    CHECK(strcmp(r.err, "home_screen_not_found") == 0 && s.nsig == 0 && r.matches == 0);

    sim_init(&s); /* two */
    sim_add(&s, 78, HOME_RESTART_PROC_NAME, 130, 3);
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == -1);
    CHECK(strcmp(r.err, "home_screen_ambiguous") == 0 && s.nsig == 0 && r.matches == 2);

    sim_init(&s); /* the table cannot be read */
    s.table_broken = 1;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == -1);
    CHECK(strcmp(r.err, "process_table_unreadable") == 0 && s.nsig == 0);

    sim_init(&s); /* a match without a usable start time */
    s.p[2].sec = 0;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == -1);
    CHECK(strcmp(r.err, "process_table_unreadable") == 0 && s.nsig == 0);

    sim_init(&s); /* the identity cannot be confirmed right before the first signal */
    s.same_broken_from = 1;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == -1);
    CHECK(strcmp(r.err, "process_table_unreadable") == 0 && s.nsig == 0);
}

/* Replaced between the lookup and the first signal. */
static int g_swap_done;
static int op_find_then_swap(void *ctx, home_ident_t *out) {
    sim_t *s = ctx;
    int rc = op_find(ctx, out);
    if (!g_swap_done) {
        g_swap_done = 1;
        s->p[2].sec += 50; /* same pid, another process */
    }
    return rc;
}

static void test_changed_before_first_signal(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    o = ops_of(&s);
    o.find = op_find_then_swap;
    g_swap_done = 0;
    CHECK(home_restart_run(&o, &r) == -1);
    CHECK(strcmp(r.err, "home_screen_changed") == 0 && s.nsig == 0);
}

static void test_term_refused(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    s.term_errno = EPERM;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == -1);
    CHECK(strcmp(r.err, "signal_failed") == 0 && r.sig_errno == EPERM);
    CHECK(s.nsig == 1 && count_sig(&s, SIGKILL) == 0);
}

static void test_still_there(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    s.p[2].term_dies_after_ms = -1;
    s.p[2].kill_dies_after_ms = -1;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == 0);
    CHECK(strcmp(r.outcome, "still_there") == 0 && r.kill_sent == 1 && r.new_pid == 0);
    CHECK(s.nsig == 2 && count_sig(&s, SIGTERM) == 1 && count_sig(&s, SIGKILL) == 1);
    CHECK(s.now_ms <= (long)(HOME_RESTART_TERM_WAIT_MS + HOME_RESTART_KILL_WAIT_MS));

    /* the system refuses SIGKILL: said as still there, one attempt only */
    sim_init(&s);
    s.p[2].term_dies_after_ms = -1;
    s.kill_errno = EPERM;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == 0);
    CHECK(strcmp(r.outcome, "still_there") == 0 && r.kill_sent == 0 && r.sig_errno == EPERM);
    CHECK(count_sig(&s, SIGKILL) == 1);
}

static void test_no_new_home_screen_seen(void) {
    sim_t s;
    home_restart_ops_t o;
    home_restart_result_t r;
    sim_init(&s);
    s.respawn_after_ms = -1;
    o = ops_of(&s);
    CHECK(home_restart_run(&o, &r) == 0);
    CHECK(strcmp(r.outcome, "quit") == 0 && r.new_pid == 0 && r.new_after_ms == 0);
    CHECK(s.nsig == 1);
    CHECK(s.now_ms <= (long)(HOME_RESTART_TERM_WAIT_MS + HOME_RESTART_NEW_WAIT_MS));
}

/* ── the refusals before the sequence, the cooldown, the reply ── */
static void test_gate_and_cooldown(void) {
    home_restart_gate_t g;
    memset(&g, 0, sizeof g);
    CHECK(home_restart_refusal(&g) == NULL);
    CHECK(home_restart_refusal(NULL) == NULL);
    g.shell_call = 1;
    CHECK(strcmp(home_restart_refusal(&g), "shell_call_running") == 0);
    g.sony_busy = 1;
    CHECK(strcmp(home_restart_refusal(&g), "console_busy") == 0);
    g.launching = 1;
    CHECK(strcmp(home_restart_refusal(&g), "launch_running") == 0);
    g.installing = 1;
    CHECK(strcmp(home_restart_refusal(&g), "install_running") == 0);
    g.cooldown_ms = 1;
    CHECK(strcmp(home_restart_refusal(&g), "restart_too_soon") == 0);
    g.running = 1;
    CHECK(strcmp(home_restart_refusal(&g), "restart_running") == 0);

    CHECK(home_restart_cooldown_left(5000, -1) == 0); /* never restarted */
    CHECK(home_restart_cooldown_left(1000, 1000) == HOME_RESTART_COOLDOWN_MS);
    CHECK(home_restart_cooldown_left(1000 + 12000, 1000) == HOME_RESTART_COOLDOWN_MS - 12000);
    CHECK(home_restart_cooldown_left(1000 + HOME_RESTART_COOLDOWN_MS - 1, 1000) == 1);
    CHECK(home_restart_cooldown_left(1000 + HOME_RESTART_COOLDOWN_MS, 1000) == 0);
    CHECK(home_restart_cooldown_left(900000, 1000) == 0);
    CHECK(home_restart_cooldown_left(500, 1000) == HOME_RESTART_COOLDOWN_MS); /* the clock went back */
    CHECK(HOME_RESTART_COOLDOWN_MS >= 30000);
    CHECK(HOME_RESTART_TERM_WAIT_MS == 1500u);
}

static void test_json(void) {
    char out[512];
    char tiny[8];
    home_restart_result_t r;
    sim_t s;
    home_restart_ops_t o;

    sim_init(&s);
    s.p[2].term_dies_after_ms = -1;
    o = ops_of(&s);
    home_restart_run(&o, &r);
    CHECK(home_restart_json(&r, out, sizeof out) > 0);
    CHECK(strcmp(out, "{\"ok\":true,\"outcome\":\"forced\",\"old_pid\":77,\"forced\":true,\"kill_sent\":true,"
                      "\"gone_after_ms\":1600,\"new_pid\":300,\"new_after_ms\":1000}") == 0);
    CHECK(home_restart_json(&r, tiny, sizeof tiny) == -1);

    sim_init(&s);
    sim_add(&s, 78, HOME_RESTART_PROC_NAME, 130, 3);
    o = ops_of(&s);
    home_restart_run(&o, &r);
    CHECK(home_restart_json(&r, out, sizeof out) > 0);
    CHECK(strcmp(out, "{\"ok\":false,\"err\":\"home_screen_ambiguous\",\"matches\":2,\"errno\":0}") == 0);

    CHECK(home_restart_refusal_json("restart_too_soon", 12001, out, sizeof out) > 0);
    CHECK(strcmp(out, "{\"ok\":false,\"err\":\"restart_too_soon\",\"wait_s\":13}") == 0);
    CHECK(home_restart_refusal_json("install_running", 0, out, sizeof out) > 0);
    CHECK(strcmp(out, "{\"ok\":false,\"err\":\"install_running\",\"wait_s\":0}") == 0);
    CHECK(home_restart_refusal_json("restart_too_soon", 1, out, sizeof out) > 0);
    CHECK(strstr(out, "\"wait_s\":1}") != NULL);
    CHECK(home_restart_refusal_json("x", 0, tiny, sizeof tiny) == -1);
}

int main(void) {
    test_select();
    test_quits_when_asked();
    test_forced_only_after_the_wait();
    test_pid_reuse_same_name();
    test_pid_reuse_other_name();
    test_unreadable_identity_stops_before_kill();
    test_refusals_send_nothing();
    test_changed_before_first_signal();
    test_term_refused();
    test_still_there();
    test_no_new_home_screen_seen();
    test_gate_and_cooldown();
    test_json();
    if (failures) {
        fprintf(stderr, "home_restart_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("home_restart_selftest: ok\n");
    return 0;
}
