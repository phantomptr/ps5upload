/*
 * Small, host-testable decision core for recovering a tracee after a remote
 * call timeout. The platform-specific operations stay in ptrace_remote.c;
 * this helper guarantees we report RESTORED only when stop, wait, and register
 * restoration all succeeded. Every other path attempts termination so a
 * tracee can never resume with injected registers.
 */
#ifndef PS5UPLOAD2_PTRACE_RECOVERY_H
#define PS5UPLOAD2_PTRACE_RECOVERY_H

#include <signal.h>
#include <stdint.h>

typedef int (*ptrace_recovery_op)(void *ctx);

typedef enum ptrace_recovery_result {
    PTRACE_RECOVERY_RESTORED = 0,
    PTRACE_RECOVERY_TERMINATED = 1,
    PTRACE_RECOVERY_FAILED = 2,
} ptrace_recovery_result_t;

typedef struct ptrace_recovery_ops {
    ptrace_recovery_op request_stop;
    ptrace_recovery_op wait_stopped;
    /* Optional when the caller has not modified registers yet. */
    ptrace_recovery_op restore_registers;
    ptrace_recovery_op terminate;
} ptrace_recovery_ops_t;

/* Keep "lost tracee" state scoped to the affected pid. A process-global
 * boolean would make a ShellUI timeout suppress detach for an unrelated game
 * process being patched by the cheats watcher. */
static inline int ptrace_lost_pid_matches(int lost_pid, int candidate_pid) {
    return candidate_pid > 0 && lost_pid == candidate_pid;
}

static inline ptrace_recovery_result_t
ptrace_recover_timed_out_tracee(const ptrace_recovery_ops_t *ops, void *ctx) {
    if (!ops) return PTRACE_RECOVERY_FAILED;

    /* Best case: stop the tracee, see the stop reported, put the registers
     * back. Then it can be detached and resumed safely. */
    int stopped = ops->request_stop && ops->wait_stopped
                  && ops->request_stop(ctx) == 0
                  && ops->wait_stopped(ctx) == 0;

    /* Restoring the registers is what actually makes the tracee safe, so
     * attempt it even when the stop failed or was never reported.
     *
     * This matters because terminating is not a cheap fallback here: the
     * tracee is normally SceShellUI, and killing it takes the console down
     * to a black screen. A ShellUI that is merely *slow* — a game has had
     * the CPU for hours — is indistinguishable at the stop/wait step from
     * one that is broken, and must not be killed on that evidence alone.
     *
     * The attempt is free: on a tracee that is still running, PT_SETREGS
     * fails and we fall through to termination exactly as before. */
    if (ops->restore_registers) {
        if (ops->restore_registers(ctx) == 0) {
            return PTRACE_RECOVERY_RESTORED;
        }
    } else if (stopped) {
        /* Nothing was injected, and the tracee is stopped as asked — there
         * is nothing to make safe. */
        return PTRACE_RECOVERY_RESTORED;
    }

    /* Either there were no registers to put back and we could not stop it,
     * or the restore genuinely failed. A tracee that would resume at an
     * injected instruction/stack must not be detached. */
    if (ops->terminate && ops->terminate(ctx) == 0) {
        return PTRACE_RECOVERY_TERMINATED;
    }
    return PTRACE_RECOVERY_FAILED;
}

/* Where the return slot of an injected call goes, for a thread stopped with stack pointer `rsp`.
 *
 * The 128 bytes below rsp belong to the function the thread was stopped in (the ABI's red zone), so
 * the slot goes below them. And a function is entered with rsp 8 past a multiple of 16: entered at any
 * other alignment, the first aligned SSE store in it faults. */
static inline uint64_t pt_call_ret_slot(uint64_t rsp) {
    return ((rsp - 128u) & ~(uint64_t)15) - 8u;
}

/* What a stop of the traced process during an injected call means. */
typedef enum pt_stop {
    PT_STOP_RETURNED = 0,  /* our thread returned to the slot: rax is the function's answer */
    PT_STOP_FAULTED = 1,   /* our thread faulted inside the function: there is no answer */
    PT_STOP_GO_ON = 2,     /* nothing to do with the call: continue, delivering *deliver */
} pt_stop_t;

/* How far past the slot the reported rip may be and still mean "returned". */
#define PT_RETURN_SLACK 16u

/* A traced process stops for every signal any of its threads gets, not only for our trap: a runtime
 * suspending its threads, a SIGSTOP left from the attach. Taking such a stop for the return put the
 * saved registers back in the middle of the call, with whatever locks the function held.
 *
 *   sig           the stop's signal
 *   same_thread   1: the stopped thread is the one running our call; 0: it is another one; -1: unknown
 *   rip, slot     where the stopped thread is, and where our call returns to (used unless another
 *                 thread is known to have stopped)
 *
 * SIGSTOP and SIGTRAP are the tracer's own and are never passed on. A fault of our own (or an unknown)
 * thread is not passed on either: the saved registers are put back instead. */
static inline pt_stop_t pt_call_stop(int sig, int same_thread, uint64_t rip, uint64_t slot, int *deliver) {
    int fault = sig == SIGSEGV || sig == SIGBUS || sig == SIGILL || sig == SIGFPE || sig == SIGTRAP;
    *deliver = 0;
    if (same_thread != 0) {
        if (fault && rip - slot < PT_RETURN_SLACK) return PT_STOP_RETURNED;
        if (fault) return PT_STOP_FAULTED;
    }
    if (sig != SIGSTOP && sig != SIGTRAP) *deliver = sig;
    return PT_STOP_GO_ON;
}

#endif /* PS5UPLOAD2_PTRACE_RECOVERY_H */
