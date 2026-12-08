/*
 * shellui_rpc — call Sony APIs *from inside SceShellUI's process*
 * via ptrace remote-call. This is the mechanism that lets us
 * launch games on FW 9.60 without our caller-pid
 * being rejected by Sony's per-API caller-context check.
 *
 * Why ShellUI specifically: Sony's launcher stub checks
 * `getpid() == SceShellUI.pid` (or a small allow-list of system
 * processes). Running the call via ptrace inside ShellUI satisfies
 * that check natively because the kernel sees ShellUI as the caller.
 *
 * Lifecycle:
 *   1. shellui_rpc_init() — find SceShellUI's pid, resolve the
 *      Sony API addresses inside ShellUI via kernel_dynlib_resolve.
 *      Cached for subsequent calls. Idempotent.
 *   2. shellui_rpc_launch_app(title_id, user_id) — the launcher.
 *   3. shellui_rpc_emergency_detach() — crash-time cleanup.
 *
 * Concurrency: every RPC call serialises on a single mutex because
 * a target process can only be ptrace-attached by one tracer at a
 * time. The ptrace attach/detach pair brackets the actual API call;
 * we don't hold ShellUI suspended across multiple RPCs.
 */

#ifndef PS5UPLOAD2_SHELLUI_RPC_H
#define PS5UPLOAD2_SHELLUI_RPC_H

#include <stdint.h>

/* Initialize the RPC layer — find SceShellUI, resolve symbols.
 * Returns 0 on success, -1 if SceShellUI couldn't be found, -2 if
 * symbol resolution failed. Safe to call multiple times — the
 * first successful call latches the pid + addresses; subsequent
 * calls become no-ops. */
int shellui_rpc_init(void);

/* True if init succeeded and the RPC surface is usable. */
int shellui_rpc_ready(void);

/* Launch a registered title via ShellUI's
 * `sceLncUtilLaunchApp(title_id, NULL, &param)` where param is a
 * 24-byte LncAppParam (size, user_id, app_opt, crash_report,
 * check_flag) with `user_id` populated from
 * `sceUserServiceGetForegroundUser` (also called remotely).
 *
 * Return codes:
 *    0  — Sony's launcher accepted the call. Game launched.
 *   >0  — (SHELLUI_LAUNCH_SONY_CODE) the function ran and returned
 *         something other than 0: a Sony error code (0x8094* family
 *         for various launcher errors). The code itself is written to
 *         `*sony_code_out` — it does NOT fit this return value: every
 *         Sony error has bit 31 set, so as an `int` it is negative,
 *         and returning it directly made a real refusal look like the
 *         -1 "never ran" case below.
 *   -1  — Pre-dispatch RPC machinery failure: couldn't attach to
 *         ShellUI, scratch mmap failed, symbol unresolved. The
 *         remote function never ran; caller may retry or fall back.
 *   -2  — Soft success: the call WAS dispatched into ShellUI
 *         (pt_continue returned cleanly) but post-call cleanup hit
 *         a race because the launcher signalled ShellUI in a way
 *         that broke our waitpid. The launch most likely
 *         succeeded — caller should treat as success and NOT fall
 *         back to in-process strategies (they would race the
 *         running launch and produce a misleading error). */
/* `user_id_hint`: foreground user id from
 * sceUserServiceGetForegroundUser in the caller's process. If the
 * caller has one already (e.g. `launch_title` eagerly fetches it
 * before either path), pass it here so the launch param block
 * uses a guaranteed-non-zero value. Pass <= 0 to fall back to
 * fetching it via a remote sceUserServiceGetForegroundUser RPC into
 * ShellUI — slightly slower and historically unreliable on the very
 * first launch after a fresh register.
 * `sony_code_out` (may be NULL): the function's own return value when
 * the result is SHELLUI_LAUNCH_SONY_CODE, 0 otherwise. */
int shellui_rpc_launch_app(const char *title_id, int user_id_hint,
                           uint32_t *sony_code_out);

#define SHELLUI_LAUNCH_SONY_CODE 1

/* Turn pt_call()'s result for sceLncUtilLaunchApp into the return codes
 * above. Pure, so the host tests can pin it (shellui_launch_selftest.c).
 *
 * `rax` is the remote function's whole return register, or -1 when
 * pt_call itself failed; `dispatched` / `timed_out` / `tracee_lost` are
 * pt_call_was_dispatched(), pt_call_timed_out() and pt_tracee_was_lost().
 *
 * The function returns an `int`, i.e. the low 32 bits. They are classified
 * HERE, as an unsigned value, before anything narrows them: the old
 * `return (int)rax` turned 0x80940005 into a negative number, which the
 * caller (launch_title, `rc > 0` = "Sony refused") could only read as "the
 * call never ran" — so it skipped the is-it-running check and the single
 * retry, fired three more launch requests in-process, and reported
 * launch_all_strategies_failed with the real code lost. */
static inline int shellui_launch_result(long rax, int dispatched,
                                        int timed_out, int tracee_lost,
                                        uint32_t *sony_code_out) {
    if (sony_code_out) *sony_code_out = 0;
    if (rax == -1) {
        /* pt_call failed. If the function was dispatched and nothing went
         * wrong with the tracee it most likely ran: soft success. */
        return (dispatched && !timed_out && !tracee_lost) ? -2 : -1;
    }
    uint32_t code = (uint32_t)((unsigned long)rax & 0xFFFFFFFFul);
    if (code == 0) return 0;
    if (sony_code_out) *sony_code_out = code;
    return SHELLUI_LAUNCH_SONY_CODE;
}

/* For a restart of the home screen (home_restart.c): hold the RPC surface so nothing attaches to
 * SceShellUI meanwhile. shellui_rpc_hold() returns 0 with the lock held, or -1 at once when a call
 * is attached or running (the restart is then refused). shellui_rpc_release(forget) gives it back;
 * with `forget` the cached pid and addresses are dropped, so the next use resolves the new process. */
int shellui_rpc_hold(void);
void shellui_rpc_release(int forget);
/* The exit's form of shellui_rpc_hold(): waits up to `max_ms` for a call in flight to finish (a
 * process that exits while it traces SceShellUI takes SceShellUI down), then holds the lock until
 * the process is gone. 0 held, -1 a call was still running at the end. */
int shellui_rpc_hold_wait(int max_ms);

/* Crash-time recovery: best-effort PT_DETACH any target we have an
 * active attach on. Called from main.c's fatal-signal handler so
 * that if our payload SIGSEGV's mid-RPC we don't leave SceShellUI
 * frozen (which would make the PS5 UI hang until reboot). Safe to
 * call from a signal handler — only does ptrace + a single mutex
 * trylock. If trylock fails (we crashed inside an RPC and we're
 * holding the lock from another thread), we skip the detach
 * because re-entering ptrace from a signal is unsafe; the kernel
 * will eventually clean up our process exit and detach the target
 * anyway, just with a longer "frozen UI" window. */
void shellui_rpc_emergency_detach(void);

#endif /* PS5UPLOAD2_SHELLUI_RPC_H */
