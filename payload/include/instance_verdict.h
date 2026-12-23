#ifndef PS5UPLOAD2_INSTANCE_VERDICT_H
#define PS5UPLOAD2_INSTANCE_VERDICT_H

#include <stdint.h>

/*
 * How did the PREVIOUS payload instance end?
 *
 * The ownership record (runtime_write_ownership / runtime_clear_ownership)
 * is already an exit marker: written at startup, unlinked on a graceful
 * exit. What was missing was reading it as a verdict.
 *
 * This matters because SIGKILL cannot be caught. An instance killed by
 * another payload's "replace my predecessor" sweep, or by the OOM killer,
 * leaves no log line of its own — the ONLY evidence is an ownership record
 * it never got to unlink, plus a pid that is no longer alive.
 */
typedef enum {
    PS5UPLOAD2_PRIOR_CLEAN = 0,
    PS5UPLOAD2_PRIOR_KILLED_EXTERNALLY = 1,
    PS5UPLOAD2_PRIOR_WEDGED = 2,
    PS5UPLOAD2_PRIOR_STALE = 3,
    /* Alive when this instance started, then handed over cooperatively. The
     * normal relaunch-over-a-running-helper case. */
    PS5UPLOAD2_PRIOR_REPLACED = 4,
} ps5upload2_prior_verdict_t;

/*
 * `record_present`    — an ownership record existed at startup.
 * `prior_started_at`  — its started_at_unix field, 0 when absent/unreadable.
 * `boottime`          — kern.boottime in the same clock domain, 0 when the
 *                       sysctl is unavailable.
 * `prior_pid_alive`   — kill(pid, 0) succeeded for its recorded pid.
 *
 * Fails safe: any unknowable input yields STALE rather than a confident
 * claim. The ownership file lives on persistent /data and survives reboots,
 * so a record that predates this boot says nothing about this session.
 */
static inline ps5upload2_prior_verdict_t
instance_verdict_classify(int record_present,
                          uint64_t prior_started_at,
                          uint64_t boottime,
                          int prior_pid_alive) {
    if (!record_present) return PS5UPLOAD2_PRIOR_CLEAN;
    if (boottime == 0 || prior_started_at == 0 || prior_started_at < boottime) {
        return PS5UPLOAD2_PRIOR_STALE;
    }
    if (prior_pid_alive) return PS5UPLOAD2_PRIOR_WEDGED;
    return PS5UPLOAD2_PRIOR_KILLED_EXTERNALLY;
}

/*
 * Refine the startup verdict once the takeover's outcome is known.
 *
 * The classifier has to run BEFORE the takeover (afterwards the ownership
 * record belongs to this instance), and at that point a perfectly healthy
 * predecessor is alive — so every ordinary relaunch over a running helper was
 * reported as "wedged". Measured: five relaunches in a row on a FW 5.10
 * console, every one "wedged", every predecessor handing over cleanly. That
 * label then sent a crash investigation after a stuck process that did not
 * exist. "Wedged" now means what it says: alive, and it would NOT hand over.
 */
static inline ps5upload2_prior_verdict_t
instance_verdict_after_takeover(ps5upload2_prior_verdict_t at_startup,
                                int cooperative_takeover_ok) {
    if (at_startup == PS5UPLOAD2_PRIOR_WEDGED && cooperative_takeover_ok) {
        return PS5UPLOAD2_PRIOR_REPLACED;
    }
    return at_startup;
}

/*
 * May the prior pid be killed? (final review: console, outage 2026-10-03)
 *
 * The ownership record's started_at_unix used to be the only proof that the pid belongs to this
 * boot, so a record that read 0 (an instrumented build) left a live helper running beside the new
 * instance. The kernel's own process start time (kinfo_proc ki_start, the same clock domain as
 * kern.boottime) is evidence that needs no record: a live process that started at or after the
 * boot is of this boot, and with the "ps5upload" name it is a helper of ours. The record only
 * backs it up when the kernel time cannot be read or reads implausibly (an offset that does not
 * hold on some firmware must not be trusted).
 */
typedef enum {
    PS5UPLOAD2_REAP_YES = 0,
    PS5UPLOAD2_REAP_NOT_OURS = 1,      /* the process name is not a helper's */
    PS5UPLOAD2_REAP_UNVERIFIABLE = 2,  /* cannot show the pid is of this boot: leave it */
} ps5upload2_reap_t;

/* A start time inside [boottime, now + 60 s]: the sysctl layout offset held and the value is sane. */
static inline int instance_proc_start_plausible(uint64_t start, uint64_t boottime, uint64_t now) {
    return boottime != 0 && start != 0 && start >= boottime && start <= now + 60u;
}

static inline ps5upload2_reap_t instance_reap_decision(int name_is_ours, uint64_t record_started,
                                                       uint64_t boottime, uint64_t proc_start,
                                                       int proc_start_known, uint64_t now) {
    if (!name_is_ours) return PS5UPLOAD2_REAP_NOT_OURS;
    if (boottime == 0) return PS5UPLOAD2_REAP_UNVERIFIABLE;
    if (proc_start_known && instance_proc_start_plausible(proc_start, boottime, now)) return PS5UPLOAD2_REAP_YES;
    if (record_started != 0 && record_started >= boottime) return PS5UPLOAD2_REAP_YES;
    return PS5UPLOAD2_REAP_UNVERIFIABLE;
}

/*
 * Is the recorded prior pid the very process that wrote the record, though it does not carry our
 * name? An older helper could list under elfldr's generic "payload.elf" (a representative thread
 * that never named itself), and the name check alone then left it running beside the new one
 * (#593). The record's started_at_unix is stamped seconds after that process started, and the
 * kernel's start time of the pid (ki_start) is the same clock, so the two agree within
 * PS5UPLOAD2_RECORD_MATCH_S only for that process: a recycled pid started at another time. Only
 * the generic loader name gets this second chance; any other name is someone else's payload.
 * A clock set in between (the app syncs the console's clock) makes them disagree: the answer is
 * then "no", which only keeps the old rule.
 */
#define PS5UPLOAD2_RECORD_MATCH_S 120u
#define PS5UPLOAD2_GENERIC_PAYLOAD_NAME "payload.elf"

static inline int instance_record_is_proc(uint64_t record_started, uint64_t proc_start, int proc_start_known) {
    uint64_t d;
    if (!proc_start_known || record_started == 0 || proc_start == 0) return 0;
    d = record_started >= proc_start ? record_started - proc_start : proc_start - record_started;
    return d <= PS5UPLOAD2_RECORD_MATCH_S;
}

/* Did process (their_start, their_pid) start before (my_start, my_pid)? Kernel start times are in
 * seconds; within one second the lower pid is the older (pids count up). The sweeps only ever kill
 * older copies: a helper sent after this one is the one to keep. */
static inline int instance_sweep_is_older(uint64_t their_start, int their_pid, uint64_t my_start, int my_pid) {
    if (their_start == 0 || my_start == 0) return 0;
    if (their_start != my_start) return their_start < my_start;
    return their_pid < my_pid;
}

/*
 * The "waiting out a Sony call" note (<runtime dir>/exit_sony_wait): an exiting helper that is still
 * inside a Sony call, or inside a call into SceShellUI, leaves its pid there, once. Killing it then
 * wedges the console or takes SceShellUI down with it, so whoever would kill it waits instead.
 *
 * Only a note whose process is gone may be removed. The next helper used to remove the note at every
 * start, before its reap looked for it: the helper it was to protect was then killed mid-call after
 * the ordinary grace.
 */
static inline int instance_sony_note_stale(int note_pid, int my_pid, int note_pid_alive) {
    return note_pid <= 1 || note_pid == my_pid || !note_pid_alive;
}

/* Wait on for `pid` instead of killing it: the note names it, and the time all waits on this account
 * have taken so far is under the ceiling. */
static inline int instance_sony_wait_on(int note_pid, int pid, long long waited_ms, long long ceiling_ms) {
    return pid > 1 && note_pid == pid && waited_ms < ceiling_ms;
}

/* The recorded prior is a helper of ours from this boot, alive, that serves nothing, and it did not
 * say it is leaving (its exiting note): a helper left deaf by a rest of the console. Then the console
 * has most likely just woken, and this helper's hardware and kernel work waits for it to settle
 * (power_phase.h). One that is stopping because the app asked it to has closed its port as well: its
 * note tells the two apart. */
static inline int instance_prior_is_deaf(int alive_this_boot, int name_is_ours, int prior_pid, int exiting_note_pid) {
    return alive_this_boot && name_is_ours && prior_pid > 1 && exiting_note_pid != prior_pid;
}

/* For the log, before the prior instance was asked to hand over. A helper that is running looks
 * "wedged" until then (instance_verdict_after_takeover), and on a normal swap it is not. */
static inline const char *
instance_verdict_first_look(ps5upload2_prior_verdict_t v, const char *name) {
    return v == PS5UPLOAD2_PRIOR_WEDGED ? "still running, asking it to hand over" : name;
}

/* Wire name. snake_case: this value crosses the STATUS_ACK JSON boundary
 * into serde on the engine side. */
static inline const char *
instance_verdict_name(ps5upload2_prior_verdict_t v) {
    switch (v) {
        case PS5UPLOAD2_PRIOR_CLEAN:              return "clean";
        case PS5UPLOAD2_PRIOR_KILLED_EXTERNALLY:  return "killed_externally";
        case PS5UPLOAD2_PRIOR_WEDGED:             return "wedged";
        case PS5UPLOAD2_PRIOR_STALE:              return "stale";
        case PS5UPLOAD2_PRIOR_REPLACED:           return "replaced";
    }
    return "unknown";
}

#endif /* PS5UPLOAD2_INSTANCE_VERDICT_H */
