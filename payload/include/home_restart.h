/* ps5upload: restart the PS5's home screen (13.0.7).
 *
 * For a home screen that is frozen or drawn wrong while the helper still answers. The home screen
 * is one system process; the system starts it again when it ends. The helper asks that process to
 * quit, and ends it only when it is still the very same process a moment later:
 *
 *   1. find it in the process table by its exact name; there must be exactly one;
 *   2. keep its pid and start time;
 *   3. SIGTERM, then wait up to HOME_RESTART_TERM_WAIT_MS for it to go;
 *   4. only when pid, start time and name still match: SIGKILL;
 *   5. watch for the new process, to say what happened.
 *
 * No ptrace, no kernel memory, no call into the process. Nothing is ever chosen by a loose name
 * match, and a pid that now belongs to another process is never signalled a second time.
 *
 * Runs only when asked (home.restart), never on a timer or after a failure of something else.
 * NOT YET RUN ON A CONSOLE: the logic below is host-tested (payload/tests/home_restart_selftest.c);
 * what the system does when its home screen ends has not been measured on any system version.
 *
 * The selection, the signal sequence, the refusals and the reply are free of console calls so the
 * host self-test runs them; the process table, kill() and the locks are in the half of
 * home_restart.c that HOME_RESTART_HOST_TEST leaves out.
 */
#ifndef PS5UPLOAD_HOME_RESTART_H
#define PS5UPLOAD_HOME_RESTART_H

#include <stddef.h>
#include <stdint.h>

/* The home screen's process name, compared whole (strcmp), never as a prefix or a pattern. */
#define HOME_RESTART_PROC_NAME "SceShellUI"

/* kinfo_proc as sysctl(KERN_PROC) hands it out (FreeBSD amd64; the pid and name offsets are the ones
 * proc_list.h and shellui_rpc.c use on every supported system version, the start time is
 * proc_list.h's KINFO_START_OFFSET). home_restart.c checks them against the SDK's struct. */
#define HOME_RESTART_KI_PID 72u
#define HOME_RESTART_KI_START_SEC 336u
#define HOME_RESTART_KI_START_USEC 344u
#define HOME_RESTART_KI_NAME 447u
#define HOME_RESTART_KI_NAME_SIZE 20u

#define HOME_RESTART_POLL_MS 50u
#define HOME_RESTART_TERM_WAIT_MS 1500u /* after SIGTERM, before SIGKILL is considered */
#define HOME_RESTART_KILL_WAIT_MS 2000u /* after SIGKILL, for the process to leave the table */
#define HOME_RESTART_NEW_POLL_MS 250u
#define HOME_RESTART_NEW_WAIT_MS 8000u  /* how long the new home screen is watched for */
#define HOME_RESTART_COOLDOWN_MS 30000  /* between two restarts */

/* One process: the pid alone is not an identity (pids are reused), the pid with its start time is. */
typedef struct {
    int32_t pid;
    int64_t start_sec;
    int64_t start_usec;
} home_ident_t;

static inline int home_ident_equal(const home_ident_t *a, const home_ident_t *b) {
    return a->pid == b->pid && a->start_sec == b->start_sec && a->start_usec == b->start_usec;
}

/* Reads a whole sysctl(KERN_PROC_PROC) or (KERN_PROC_PID) snapshot and counts the processes named
 * exactly `name`. Returns that count, with *out set to the match when it is 1 (to the last one read
 * when more); -1 when the snapshot is malformed or a match cannot be told apart safely (pid <= 1,
 * the helper's own pid, or a start time that is not a time): nothing may be signalled then. */
int home_restart_select(const uint8_t *buf, size_t len, const char *name, int32_t self_pid, home_ident_t *out);

/* The console, as the sequence sees it. Every call takes `ctx`. */
typedef struct {
    /* How many processes carry the home screen's name; *out is the one when the answer is 1.
     * -1: the process table could not be read. */
    int (*find)(void *ctx, home_ident_t *out);
    /* 1: `id` is still that process (pid, start time and name). 0: it is gone, or the pid is
     * another process now. -1: could not tell. */
    int (*same)(void *ctx, const home_ident_t *id);
    /* 0: the signal was sent. Otherwise the errno. */
    int (*signal)(void *ctx, int32_t pid, int sig);
    void (*sleep_ms)(void *ctx, unsigned ms);
    void *ctx;
} home_restart_ops_t;

typedef struct {
    /* NULL: a signal was sent and `outcome` says what followed. Otherwise the refusal, and nothing
     * was signalled:
     *   process_table_unreadable  the table (or a start time in it) could not be read
     *   home_screen_not_found     no process has the name
     *   home_screen_ambiguous     more than one has it (`matches`)
     *   home_screen_changed       it was replaced between the lookup and the signal
     *   signal_failed             the system refused SIGTERM (`sig_errno`) */
    const char *err;
    int matches;
    int sig_errno;
    home_ident_t old;
    /* quit         it left after SIGTERM
     * forced       it was still the same process after the wait, SIGKILL, and it left
     * still_there  it is still the same process (SIGKILL sent or refused: `kill_sent`)
     * unknown      whether it is still the same process could not be read, so no SIGKILL */
    const char *outcome;
    int kill_sent;
    unsigned gone_after_ms; /* from SIGTERM to the process leaving the table */
    int32_t new_pid;        /* the home screen seen afterwards (another pid or start time); 0: none yet */
    unsigned new_after_ms;  /* from the old one leaving to the new one seen */
} home_restart_result_t;

/* The whole sequence. Returns 0 when a signal was sent (r->err NULL), -1 on a refusal. */
int home_restart_run(const home_restart_ops_t *ops, home_restart_result_t *r);

/* What the helper knows before it starts; the first one that applies refuses. */
typedef struct {
    int running;         /* another home.restart is in its sequence now */
    int64_t cooldown_ms; /* > 0: that long until the next restart is allowed */
    int installing;      /* the console page's package install runs */
    int launching;       /* a game launch, registration or removal through the helper runs */
    int sony_busy;       /* a Sony call of the helper's did not end in time */
    int shell_call;      /* the helper's own call into the home screen process is attached or running */
} home_restart_gate_t;

/* The refusal token (restart_running, restart_too_soon, install_running, launch_running,
 * console_busy, shell_call_running), or NULL when nothing stands in the way. */
const char *home_restart_refusal(const home_restart_gate_t *g);

/* Milliseconds until a restart is allowed again: 0 when `last_ms` < 0 (none yet) or the cooldown
 * has passed. A clock that went backwards counts as the full cooldown. */
int64_t home_restart_cooldown_left(int64_t now_ms, int64_t last_ms);

/* The reply body for a run or a refusal of the sequence (r->err):
 *   {"ok":true,"outcome":"quit|forced|still_there|unknown","old_pid":N,"forced":bool,
 *    "kill_sent":bool,"gone_after_ms":N,"new_pid":N,"new_after_ms":N}
 *   {"ok":false,"err":"<token>","matches":N,"errno":N}
 * The keys are the ones engine/crates/ps5upload-core/src/home_restart.rs reads.
 * Returns the length, or -1 when it did not fit. */
int home_restart_json(const home_restart_result_t *r, char *out, size_t cap);

/* The reply body for a refusal before the sequence: {"ok":false,"err":"<token>","wait_s":N}
 * (`wait_s` is the cooldown left, rounded up; 0 for the other refusals). */
int home_restart_refusal_json(const char *token, int64_t wait_ms, char *out, size_t cap);

#ifndef HOME_RESTART_HOST_TEST
/* home.restart on the console: the refusals, the locks, the sequence, the reply. Writes the body to
 * `out` and returns its length (always a body, never an empty reply). */
int home_restart_now(char *out, size_t cap);
#endif

#endif /* PS5UPLOAD_HOME_RESTART_H */
