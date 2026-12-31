#include <stdio.h>
#include <string.h>
#include <signal.h>
#include <ucontext.h>
#include <time.h>
#include <unistd.h>
#include <errno.h>
#include <sys/syscall.h>
#include <sys/stat.h>   /* umask(), stat() */
#include <fcntl.h>      /* open() for stderr capture */
#include <pthread.h>
#include <dlfcn.h>
#include <ps5/kernel.h>
#include "console_download.h"
#include "helper_uninstall.h"
#include "app_dump.h"
#include "activity.h"
#include "instance_verdict.h"
#include "config.h"
#include "runtime.h"
#include "register.h"
#include "shellui_rpc.h"
#include "hw_guard.h"
#include "fw_spoof.h"
#include "rp_banner.h"
#include "power_phase.h"
#include "kernel_rw_lock.h"
#include "proc_list.h"
#include "hw_info.h"
#include "sigpipe_guard.h"
#include "wake_watchdog.h"
#include "tailnet_node.h"
#include "stream_relay.h"
#include "usbnet.h"
#include "app_api.h"
#include "icon_keeper.h"
#include "fakelib_overlay.h"
#include "vinput.h"
#include "vpad.h"
#include "ava1_glue.h"
#include "archive_extract.h"
#include "console_convert.h"
#include "life_port.h"
#include "takeover_flag.h"
#include "start_dedupe.h"
#include "ava1_stop.h"
#include "ava1_data.h"
#include "ava1_app_gen.h"
#include "sony_api_lock.h"
#include "rest_log.h"
#include "start_trace.h"

#include "proc_identity.h"
#include "webui_api.h"
#include "webui_queue.h"
#include "webui_server.h"
#include "webui_settings.h"
#include "webui_tile.h"
#include "folder_rebind.h"
/* Sony "debugger" / system-process authid. Setting our process's
 * ucred authid to this value grants the credentials Sony's kernel
 * stubs check before allowing sensor reads / launches / installs
 * from a userland payload. The elevation requires kernel R/W
 * primitives, which the SDK's `kernel_copyin/copyout` provide once
 * a kstuff-style loader has exposed kernel access — kstuff (or an
 * equivalent kernel-RW loader) must run before our payload. */
#define PS5_SYSTEM_PROCESS_AUTHID  0x4800000000000006ull
/* The ShellCore authid (0x3800000000000010) is intentionally NOT
 * defined as a constant here. A 2.2.54-era diagnostic kept the
 * process permanently elevated to ShellCore authid; that turned
 * out to forge a (pid, authid) pair the kernel later cross-checks,
 * causing PS5 black-screen + auto-restart mid-install. We default
 * back to debugger authid (above) and only swap to ShellCore for
 * the install/status window inside bgft.c::appinst_install_*.
 * The full reasoning is in `runtime_apply_ucred_jailbreak` below. */

/*
 * PS5 toast notification — pops the message in the top-right corner
 * of the PS5 UI. The SDK doesn't expose a header for
 * sceKernelSendNotificationRequest, so we forward-declare it and
 * provide the structure layout (45-byte reserved header + 3075-byte
 * message body) that the kernel ABI expects.
 *
 * `pop_notification` is exported (declared in runtime.h) so handlers
 * in runtime.c can fire toasts on user-visible state changes (mount,
 * unmount, register, launch). The toast gives the user feedback on
 * the PS5 screen even when the desktop client is closed.
 */
typedef struct ps5_notify_req {
    char _reserved[45];
    char message[3075];
} ps5_notify_req_t;
typedef int (*sce_send_notification_fn)(int, ps5_notify_req_t *, size_t, int);

/* Resolved at first toast — the SDK stub for libkernel_web exports
 * sceKernelSendNotificationRequest, but the actual on-PS5 SPRX may
 * not, and a missing symbol with compile-time linkage kills the
 * binary at rtld lib_init time (binary never reaches main, no port
 * bind, silent failure). dlsym pattern lets us tolerate the absence
 * gracefully — a pop_notification call just becomes a no-op. */
void pop_notification(const char *message) {
    if (!message || !*message) return;
    static sce_send_notification_fn p_send = NULL;
    static int resolved = 0;
    if (!resolved) {
        resolved = 1;
        p_send = (sce_send_notification_fn)
            dlsym(RTLD_DEFAULT, "sceKernelSendNotificationRequest");
    }
    if (!p_send) return;
    ps5_notify_req_t req;
    memset(&req, 0, sizeof(req));
    strncpy(req.message, message, sizeof(req.message) - 1);
    /* A Sony request: one at a time with every other Sony call (final review: console). No caller holds
     * the lock (the mutex is not recursive); the AVA1 pairing prompt runs on the server thread. */
    pthread_mutex_lock(&sony_api_lock);
    (void)p_send(0, &req, sizeof(req), 0);
    pthread_mutex_unlock(&sony_api_lock);
}

/*
 * Global pointer to the runtime state so the signal handler can remove the ownership record
 * of a crashed instance.
 */
static runtime_state_t *g_state = NULL;

/* A predecessor that handed over cleanly may still be finishing its exit (flushing upload
 * journals, up to its 60 s watchdog ceiling); it must not be killed mid-flush. Past that, every
 * other process of ours is a stray copy: sweep it. */
#define LATE_SWEEP_DELAY_S 65

/* Longest a helper's start may hold the start lock before the next one takes it for stuck: the takeover
 * waits (10 s each, up to three), the reap and sweep, and the 15 s transfer-port gate, with room. */
#define START_LOCK_MAX_AGE_MS 120000

static void *late_sweep_main(void *arg) {
    (void)arg;
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);
    sleep(LATE_SWEEP_DELAY_S);
    /* Asked to exit meanwhile (a newer helper took over): that one is the instance to keep. */
    if (g_state && *(volatile int *)&g_state->shutdown_requested) return NULL;
    int n = runtime_sweep_our_instances();
    if (n > 0) fprintf(stderr, "[payload2] late sweep: ended %d stray instance(s) of ours\n", n);
    if (n > 0) start_tracef("LATE_SWEEP killed=%d", n);
    archive_extract_sweep_request(); /* one that was too young to judge at the start */
    return NULL;
}

static void start_late_sweep(void) {
    pthread_t t;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&t, &attr, late_sweep_main, NULL) != 0)
        fprintf(stderr, "[payload2] late sweep: thread did not start\n");
    pthread_attr_destroy(&attr);
}

/* Called from the takeover flag poll thread when a newer instance asked us to exit. */
static void on_takeover_flag(void) {
    fprintf(stderr, "[payload2] a newer instance asked us to exit (takeover flag)\n");
    if (g_state) runtime_request_shutdown(g_state, "takeover_flag");
}

/*
 * Return code from the kernel_set_ucred_authid() elevation in main().
 * 0 = elevation succeeded (kstuff was loaded → kernel R/W available).
 * < 0 = elevation failed (no kernel R/W; Sony APIs that need
 * elevation will reject calls). Exposed via STATUS_ACK so clients
 * can warn the user "load kstuff first" without probing Sony APIs.
 *
 * `volatile` so the read in runtime.c's STATUS_ACK / PKG_INSTALL_ACK
 * builders can't be hoisted into a register and cached across an
 * intervening `runtime_apply_ucred_jailbreak()` call on the same
 * frame-dispatch thread. Multiple connection threads
 * (mgmt + transfer + concurrent mgmt clients) read this concurrently
 * and the dispatcher writes it on every frame. On x86-64 the int
 * read/write is naturally atomic at the hardware level but the C
 * abstract machine doesn't guarantee that without `volatile` (or
 * `_Atomic`); the qualifier preserves the int-vs-int extern type
 * shape callers already use.
 */
volatile int g_ucred_elevation_rc = -1;

/* Append an unsigned decimal to `buf` at `*pos`. Async-signal-safe. */
static void fatal_put_uint(char *buf, size_t cap, size_t *pos, unsigned int v) {
    char tmp[12];
    size_t n = 0;
    do {
        tmp[n++] = (char)('0' + (v % 10));
        v /= 10;
    } while (v && n < sizeof(tmp));
    while (n && *pos < cap) buf[(*pos)++] = tmp[--n];
}

static void fatal_put_str(char *buf, size_t cap, size_t *pos, const char *s) {
    while (*s && *pos < cap) buf[(*pos)++] = *s++;
}

/* "[fatal] signal 11 while serving frame 68\n", or "... outside any request"
 * for a background thread (watchdog, fan reapply, activity tracker). The
 * frame number maps to MGMT_FRAME_* in runtime.c. */
static void write_fatal_breadcrumb(int sig, unsigned int frame) {
    char buf[96];
    size_t pos = 0;
    fatal_put_str(buf, sizeof(buf), &pos, "[fatal] signal ");
    fatal_put_uint(buf, sizeof(buf), &pos, (unsigned int)sig);
    if (frame) {
        fatal_put_str(buf, sizeof(buf), &pos, " while serving frame ");
        fatal_put_uint(buf, sizeof(buf), &pos, frame);
    } else {
        fatal_put_str(buf, sizeof(buf), &pos, " outside any request");
    }
    fatal_put_str(buf, sizeof(buf), &pos, "\n");
    (void)write(STDERR_FILENO, buf, pos);
}

/* Append `v` as 0x-prefixed hex. Async-signal-safe. */
static void fatal_put_hex(char *buf, size_t cap, size_t *pos, uint64_t v) {
    static const char digits[] = "0123456789abcdef";
    char tmp[16];
    size_t n = 0;
    do {
        tmp[n++] = digits[v & 0xf];
        v >>= 4;
    } while (v && n < sizeof(tmp));
    fatal_put_str(buf, cap, pos, "0x");
    while (n && *pos < cap) buf[(*pos)++] = tmp[--n];
}

static void handle_fatal(int sig);
int main(void);

/* Where it faulted: the bad address, the instruction, and where `main` sits (so the
 * instruction can be found in the ELF despite the load address). */
static void handle_fatal_info(int sig, siginfo_t *si, void *ucv) {
    char buf[160];
    size_t pos = 0;
    fatal_put_str(buf, sizeof(buf), &pos, "[fatal] detail: addr=");
    fatal_put_hex(buf, sizeof(buf), &pos, si ? (uint64_t)(uintptr_t)si->si_addr : 0);
    fatal_put_str(buf, sizeof(buf), &pos, " code=");
    fatal_put_uint(buf, sizeof(buf), &pos, si ? (unsigned int)si->si_code : 0);
    fatal_put_str(buf, sizeof(buf), &pos, " rip=");
    fatal_put_hex(buf, sizeof(buf), &pos,
                  ucv ? (uint64_t)((ucontext_t *)ucv)->uc_mcontext.mc_rip : 0);
    fatal_put_str(buf, sizeof(buf), &pos, " main=");
    fatal_put_hex(buf, sizeof(buf), &pos, (uint64_t)(uintptr_t)&main);
    fatal_put_str(buf, sizeof(buf), &pos, "\n");
    /* A faulting Sony getter inside the hw guard is recovered (siglongjmp, no return). */
    if (hw_guard_try_recover(sig)) return;
    if (fw_spoof_try_recover(sig)) return;
    rest_log_crash();
    (void)write(STDERR_FILENO, buf, pos);
    handle_fatal(sig);
}

static void handle_fatal(int sig) {
    /* First: if this thread faulted INSIDE a guarded Sony hardware getter,
     * recover instead of dying — hw_guard_try_recover() siglongjmp's back to
     * the guard (does not return) for SIGSEGV/SIGBUS/SIGILL while armed, so a
     * getter that faults under a given loader context degrades that one field
     * to "unavailable" rather than dropping the whole helper. Returns 0 (and
     * we fall through to normal fatal handling) for any non-guarded crash. */
    if (hw_guard_try_recover(sig)) return; /* unreachable when it recovers */
    if (fw_spoof_try_recover(sig)) return; /* the firmware-version read, the same way */

    /* Name what we died doing, before anything else can fail. Only write(2)
     * and hand-rolled formatting: snprintf and stderr stdio are not
     * async-signal-safe, and a handler that deadlocks on the stdio lock
     * loses the one line that matters. stderr is the persisted
     * /data/ps5upload/stderr.log (redirect_stdio_to_file), unbuffered, so
     * this survives the process and lands in the next bug report. */
    rest_log_crash(); /* a log held in memory (rest_log.h) would die with us */
    write_fatal_breadcrumb(sig, g_inflight_frame_type);
    hw_guard_write_last_call(STDERR_FILENO);

    /* If we crashed mid-RPC, we may be holding a ptrace attach to
     * SceShellUI. Without a detach the kernel keeps ShellUI in
     * SIGSTOP until our process is fully reaped, which freezes the
     * PS5 UI for the duration. Best-effort detach first; the call
     * is signal-safe (no mutex; just a kernel ioctl path). */
    shellui_rpc_emergency_detach();
    /* Only async-signal-safe work here: this is a signal handler. Nothing is torn down: the kernel closes
     * our sockets when the process dies, which frees the AVA1 port for the next instance.
     *
     * Cooperative exits (node.shutdown, the takeover flag) run ava1_payload_stop first and leave durable
     * jobs resumable. On a fatal we rely on:
     *   - the 8-second runtime_shutdown_watchdog (armed on clean paths)
     *   - startup reconciliation (sweep of stale pkg_temp, ownership record)
     *   - the AVA1 job journals, which resume a durable job after any exit
     *   - explicit takeover from a fresh payload (which forces the previous instance out)
     *   - desktop "replace payload" + re-send flow.
     *
     * This is the fundamental contract: the payload is a best-effort helper; anything left behind must be
     * tolerable after a PS5 reboot or a fresh send of a newer payload. */
    if (g_state) {
        /* Unlink the ownership record directly (not via
         * runtime_clear_ownership, whose failure path calls fprintf — not
         * async-signal-safe). unlink() itself is async-signal-safe. Without
         * this, a SIGSEGV/SIGABRT/etc. leaves the record behind and the
         * next instance's classifier reads "record present, from this boot,
         * pid dead" — the exact signature of killed_externally — and blames
         * an external kill for what was actually our own crash. */
        unlink(g_state->ownership_path);
    }
    /* A dump decrypting right now may have the kernel's vnode pager swapped: put it back, or
     * every file mmap on the console keeps going through the self pager after we are gone. */
    app_dump_pager_emergency_restore(0);
    /* Exit, don't re-raise. Re-raising with SIG_DFL hands the process to the
     * console's core dump, and on FW 13.60 that left it wedged for good (#417,
     * reproduced on a CFI-7019): ~125 MB resident, SIGKILL ignored, AVA1 port 9120
     * still accepting and resetting, so no new helper could take over until a
     * reboot. _exit is async-signal-safe and closes our sockets now. */
    _exit(128 + sig);
}

/* Full ucred jailbreak — Sony's caller-context check rejects
 * userland payloads with "wrong credentials" even when authid
 * alone is set. The kernel checks several ucred fields, so we
 * elevate all of them:
 *
 *   uid + ruid + svuid = 0      (root)
 *   rgid + svgid = 0
 *   sceCaps[0..15] = 0xFF       (every Sony capability bit set)
 *   sceAttr = 0x80000000        (system-process attribute byte)
 *   sceAuthID = 0x4800000000000006   (debugger authid)
 *
 * Plus a sandbox escape: re-root the process at the kernel's root
 * vnode + jaildir.
 *
 * Idempotent + cheap when already elevated: the early-out short-
 * circuits the entire body. Safe to call from any hot path;
 * runtime.c's frame dispatcher invokes it on every incoming
 * frame so users who load kstuff *after* our payload was already
 * running pick up kernel R/W on the next request — Launch,
 * Register, sensors, all of them — without needing to reboot the
 * PS5 or re-send the payload.
 *
 * Each kernel write is best-effort; if any returns non-zero we
 * record it but keep going — partial elevation is better than
 * none. Result aggregated in `g_ucred_elevation_rc`
 * (0 = full success). */
/* The frame dispatcher calls this on EVERY incoming frame from EVERY
 * connection thread (transfer HELLO, mgmt STATUS, …); before elevation
 * succeeds, two concurrent threads would otherwise run the full sequence of
 * kernel R/W writes at the same time. The ps5sdk kernel-RW primitives share a
 * global RW window and are not documented thread-safe — concurrent use can
 * corrupt that window, and because this is kernel R/W the worst case is a
 * kernel panic / black-screen restart, not just a helper crash.
 *
 * This serializes on the SHARED `kernel_rw_lock` (not a dedicated mutex) so the
 * elevation sequence is mutually exclusive not only with another elevation but
 * also with the authid swaps in bgft.c / register.c / shellui_rpc.c /
 * ptrace_remote.c — all of which drive the same global kernel-RW window. The
 * cheap volatile early-out (below) keeps this lock OFF the steady-state hot
 * path — it's only taken in the pre-elevation window (payload loaded before
 * kstuff). */
void runtime_apply_ucred_jailbreak(void) {
    /* Already elevated — nothing to do. This is the steady-state
     * branch once kernel R/W is available, so it has to be cheap.
     * Lock-free volatile read keeps the hot path off the mutex. */
    if (g_ucred_elevation_rc == 0) return;

    /* Pre-elevation window: serialize the kernel R/W sequence so concurrent
     * connection threads (and concurrent authid swaps) don't drive the shared
     * RW window simultaneously. */
    pthread_mutex_lock(&kernel_rw_lock);
    /* Re-check under the lock — another thread may have just elevated us
     * while we waited, in which case there's nothing left to do. */
    if (g_ucred_elevation_rc == 0) {
        pthread_mutex_unlock(&kernel_rw_lock);
        return;
    }

    int rc = 0;
    rc |= kernel_set_ucred_uid(-1, 0);
    rc |= kernel_set_ucred_ruid(-1, 0);
    rc |= kernel_set_ucred_svuid(-1, 0);
    rc |= kernel_set_ucred_rgid(-1, 0);
    rc |= kernel_set_ucred_svgid(-1, 0);
    /* Sce caps — 16 bytes of 0xFF == every capability bit. */
    static const uint8_t k_full_caps[16] = {
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    };
    rc |= kernel_set_ucred_caps(-1, k_full_caps);
    /* sceAttr: byte 3 = 0x80 of the 8-byte attrs field (now a 32-byte
     * array in SDK v0.41+; zero the rest). Byte 3, not byte 0 — the
     * SDK's own jailbreak sets it that way and names the bit:
     * ps5-payload-dev/sdk crt/patch.c does `attrs[3] |= 0x80; // ptrace`.
     * kernel_set_ucred_attrs is a straight 32-byte copy to cr_sceAttr,
     * so the array index IS the byte offset in the kernel field. */
    static const uint8_t k_attrs[32] = { 0x00, 0x00, 0x00, 0x80 };
    rc |= kernel_set_ucred_attrs(-1, k_attrs);
    /* sceAuthID — last so if earlier writes fail we at least
     * leave authid in a known state. */
    /* 2.2.54-fix-round-12: REVERTED permanent ShellCore authid.
     * Reason: PS5 was black-screening + auto-restarting mid-install
     * during user testing. Theory: Sony's kernel validates pid+authid
     * pairs internally on some IPC paths. Setting our process's
     * authid to ShellCore (0x3800...) while we're NOT actually
     * SceShellCore (pid 58) creates a forge that's accepted at the
     * authid gate but later mismatch checks corrupt kernel state ->
     * watchdog or panic -> auto-restart.
     *
     * Payloads injected directly into SceShellCore's process can keep
     * permanent ShellCore authid (because authid AND pid both match
     * Sony's expectations). We're a separate :9021-loaded ELF; per-call
     * swap (in bgft.c::appinst_install_start; the status side no longer
     * swaps at all — it never calls Sony's status API)
     * is the safe pattern. Default back to debugger authid for kernel
     * R/W and ptrace; swap to ShellCore only for the install/status
     * window then restore. */
    rc |= kernel_set_ucred_authid(-1, PS5_SYSTEM_PROCESS_AUTHID);

    intptr_t root_vnode = kernel_get_root_vnode();
    if (root_vnode != 0) {
        rc |= kernel_set_proc_rootdir(-1, root_vnode);
        rc |= kernel_set_proc_jaildir(-1, root_vnode);
    } else {
        /* No root vnode means kernel R/W isn't available at all. */
        rc |= -1;
    }
    g_ucred_elevation_rc = rc;
    /* What the ucred looks like now is what the wake watchdog compares with later. */
    if (rc == 0) wake_watchdog_note_elevated();
    /* Release the kernel-RW lock. This unlock was MISSING when the gate was a
     * dedicated mutex: on a partial-elevation attempt (rc != 0 — e.g. pre-
     * kstuff where root_vnode == 0) the function returned still holding the
     * lock, so the next frame's retry would block forever. On the shared
     * kernel_rw_lock that would wedge bgft/register/shellui too. Always unlock. */
    pthread_mutex_unlock(&kernel_rw_lock);
}

/* File-based startup trace (start_trace.h): /data/ps5upload/startup.log, one line per stage with
 * this process's pid and version, each written and fsynced before the step goes on, so a stuck
 * start, or a console that went down while a helper started or stopped (#903), shows the last
 * stage reached. Falls back to /data/ps5upload_startup.log before the runtime root exists.
 *
 * (The path was once "/data/ps5upload2/..." by mistake and the trace was silently never written,
 * hiding a separate startup crash for weeks: keep it on PS5UPLOAD2_RUNTIME_ROOT.) */
static void startup_trace(const char *stage) { start_trace(stage); }

/* Detach the payload's stdio from whoever launched it.
 *
 * elfldr dup2s the SENDER's TCP socket onto stdin, stdout AND stderr
 * (elfldr.c:471-483) and keeps it there for the payload's whole life.
 * ps5-payload-manager closes its end the instant the ELF is streamed
 * (ps5_launcher.c:78), so from then on our stdio points at a socket whose
 * peer is gone. We must not depend on it.
 *
 * stderr already went to a file; stdout did not, and stdin was left as the
 * socket. Now all three are ours: stdout and stderr to the log, stdin to
 * /dev/null. The startup printf() output that used to vanish into the
 * launcher's socket now lands in stderr.log, which the bug bundle collects.
 *
 * Uses dup2 (async-safe, robust): if an open fails the corresponding
 * descriptor is left untouched. Unbuffered so a crash can't lose the tail.
 * One .old generation is kept so it can't grow without bound.
 *
 * Returns 0, or the open's errno when stderr is still the launcher's: then nothing this helper
 * prints reaches the file, and startup.log says so (#1027: a start whose startup.log stages
 * stopped early had no stderr.log section at all, and nothing told a failed open from a lost
 * file). */
static int redirect_stdio_to_file(void) {
    const char *path = PS5UPLOAD2_RUNTIME_ROOT "/stderr.log";
    struct stat st;
    if (stat(path, &st) == 0 && st.st_size > 512 * 1024) {
        rename(path, PS5UPLOAD2_RUNTIME_ROOT "/stderr.log.old");
    }

    /* stdin first: a closed socket on fd 0 is a descriptor we do not
     * control, and /dev/null is always safe to read EOF from. */
    int devnull = open("/dev/null", O_RDONLY);
    if (devnull >= 0) {
        dup2(devnull, STDIN_FILENO);
        if (devnull != STDIN_FILENO) close(devnull);
    }

    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) return errno ? errno : -1;
    dup2(fd, STDOUT_FILENO);
    dup2(fd, STDERR_FILENO);
    if (fd != STDOUT_FILENO && fd != STDERR_FILENO) close(fd);
    /* Unbuffered, as every build up to 5.31.4 shipped.
     *
     * 5.32.0 made these line buffered to stop concurrent log lines shredding,
     * and was reverted when users reported "connects for a few seconds, then
     * disconnects" on every build after 5.31.4. Hardware testing then showed
     * the drops were NOT caused by buffering: the accept loops gave up on an
     * unrecognised errno (163) and stopped serving — see
     * recover_from_accept_error in runtime.c. A line-buffered build survived
     * the same load that later killed an unbuffered one.
     *
     * Kept unbuffered anyway because it is the long-proven configuration and
     * whether the console's stdio locks between threads depends on the host
     * process (FreeBSD stdio only locks when __isthreaded is set). The cost is
     * that two writers can interleave characters — seen both between two
     * instances during a takeover and between two threads of one instance.
     * To fix that, format each line locally and hand it to one write(2). */
    setvbuf(stdout, NULL, _IONBF, 0);
    setvbuf(stderr, NULL, _IONBF, 0);

    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) {
        ts.tv_sec = time(NULL);
    }
    if (rest_log_init() != 0) /* power_phase.h: the log is kept in memory around a rest (#1454) */
        fprintf(stderr, "[power] no pipe for the log (errno %d): it is written to the drive around a rest too\n", errno);
    fprintf(stderr, "=== ps5upload payload v%s stdio — session start %lld ===\n",
            PS5UPLOAD2_VERSION, (long long)ts.tv_sec);
    return 0;
}

/* This helper's version where the app finds it in the ELF (12.6.15): the app and the engine read
 * the helper they carry by it, a release build checks it equals the app's version, and a helper
 * of another version than the app is never sent unattended. The ';' ends it. Written to
 * startup.log at every start, which also keeps it in the image. */
__attribute__((used)) const char ps5upload_helper_version_marker[] =
    "PS5UPLOAD_HELPER_VERSION=" PS5UPLOAD2_VERSION ";";

/* Two helpers sent together (start_dedupe.h): this one waited for the start lock, and the helper
 * now serving is of the same or a newer version, began serving moments ago and answers on
 * loopback. Then a second restart would only drop every connection again: 1, leave the start to
 * it. Anything unsure (no record, older, long-running, not answering): 0, take over as always. */
static int start_should_stand_down(void) {
    serving_rec_t rec;
    int complete = serving_record_read(PS5UPLOAD2_RUNTIME_DIR, &rec);
    int alive = complete && rec.pid > 0 && (kill(rec.pid, 0) == 0 || errno == EPERM);
    if (!start_dedupe_should_stand_down(&rec, complete, PS5UPLOAD2_VERSION, start_dedupe_mono_ms(),
                                        (int)getpid(), alive))
        return 0;
    if (!start_dedupe_probe_serves((int)AVA1_DEFAULT_PORT, 3000)) {
        fprintf(stderr,
                "[payload2] start: helper pid %d (v%s) began serving moments ago but did not answer on loopback; "
                "taking over\n",
                rec.pid, rec.version);
        return 0;
    }
    fprintf(stderr,
            "[payload2] start: helper pid %d (v%s) began serving moments ago and answers; this one (v%s) was "
            "sent at the same time and leaves the start to it\n",
            rec.pid, rec.version, PS5UPLOAD2_VERSION);
    return 1;
}

/* Starts the AVA1 side; only ever reached through takeover_gate_start (no other helper holds the port). */
static int g_ava1_start_rc = 0;

static void start_ava1_cb(void *ctx) {
    (void)ctx;
    /* Read the opt-in before AVA1 can accept P2. Minion's later settings load is too late.
     * Missing/garbled settings default to off. Saving a setting never makes a live edit.
     */
    webui_settings_t banner_settings;
    webui_settings_load(WEBUI_SETTINGS_PATH, &banner_settings);
    if (banner_settings.hide_rp_connection_status && webui_settings_rp_status_supported(fw_safe_kernel_version())) {
        int rc = rp_banner_apply();
        fprintf(stderr, "[payload2] Remote Play connection status: %s (%d)\n", rp_banner_result(rc), rc);
        /* "STOP, do not retry": the setting goes off, or every start would write there again. */
        if (rc == RP_BANNER_WRITE_UNCERTAIN || rc == RP_BANNER_VERIFY_FAILED) {
            banner_settings.hide_rp_connection_status = 0;
            fprintf(stderr, "[payload2] Remote Play connection status: the setting is turned off (%s)\n",
                    webui_settings_save(WEBUI_SETTINGS_PATH, &banner_settings) == 0 ? "saved" : "not saved");
        }
    }
    int ava1_rc = ava1_payload_start();
    if (ava1_rc != 0) fprintf(stderr, "ava1: server did not start (%d)\n", ava1_rc);
    g_ava1_start_rc = ava1_rc;
}

/* Puts the user's saved fan threshold back. */
static void restore_fan(void) {
    int reapply_sec = hw_fan_load_reapply_interval();
    int persisted = hw_fan_load_persisted();
    if (persisted >= HW_FAN_THRESHOLD_MIN && persisted <= HW_FAN_THRESHOLD_MAX) {
        const char *err = NULL;
        start_tracef("FAN_RESTORE_BEGIN threshold=%d", persisted); /* an ioctl */
        if (hw_fan_set_threshold((uint8_t)persisted, &err) == 0) {
            startup_trace("FAN_RESTORED");
            printf("fan: restored persisted threshold %d°C (reapply=%ds)\n",
                   persisted, reapply_sec);
        } else {
            startup_trace("FAN_RESTORE_FAILED");
            /* Non-fatal — the watcher is still armed via the pin,
             * and the next desktop fan-set will retry the ioctl. */
        }
    }
}

/* Every start with the tile on: the tile thread registers PSUP00001 again whenever app.db does not
 * list it, and logs "webui tile: ensure ok/FAILED"; a failure reaches the page and the PC as
 * tile_failed + tile_error. */
static void start_tile_add(void) {
    fprintf(stderr, "webui: tile on: checking that %s is on the home screen\n", WEBUI_TILE_TITLE_ID);
    webui_tile_request(1, WEBUI_PORT);
}

/* A start right after a wake (prior_deaf): the fan ioctl and the tile, once the console has settled. */
static void *after_settle_main(void *arg) {
    webui_settings_t ws;
    webui_startup_t plan;
    (void)arg;
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);
    while (power_phase_quiet()) {
        if (g_state && *(volatile int *)&g_state->shutdown_requested) return NULL;
        sleep(1);
    }
    if (g_state && *(volatile int *)&g_state->shutdown_requested) return NULL;
    startup_trace("SETTLED");
    /* Not over a threshold the user set meanwhile. */
    if (hw_fan_pinned_threshold() == 0) restore_fan();
    /* The settings as they are now: the tile may have been turned on or off in this minute. */
    (void)webui_settings_load(WEBUI_SETTINGS_PATH, &ws);
    plan = webui_startup_plan(&ws);
    if (plan.tile_sweep) webui_tile_sweep_request();
    if (plan.tile_add) start_tile_add();
    return NULL;
}

static int start_after_settle(void) {
    pthread_t t;
    pthread_attr_t attr;
    int rc;
    if (pthread_attr_init(&attr) != 0) return -1;
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attr, 256u * 1024u);
    rc = pthread_create(&t, &attr, after_settle_main, NULL);
    pthread_attr_destroy(&attr);
    return rc == 0 ? 0 : -1;
}

int main(void) {
    /* Name ourselves BEFORE anything else can observe us.
     *
     * elfldr names every raw-streamed payload "payload.elf" (elfldr.c:704 ->
     * uri_get_filename falls back to the literal when the ELF arrives as raw
     * bytes rather than a URI). That is the same generic name pldmgr, pkgmgr
     * and elfldr itself sweep for with the scene's standard
     * "kill my predecessor by name" idiom, so wearing it puts us in the blast
     * radius of any payload that runs that idiom.
     *
     * It also breaks our OWN reap: runtime_reap_prior_instance compares our
     * name against the predecessor's, and ours is read before any worker
     * thread starts while the predecessor's is read after — see #289. */
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);

    /* Before any thread exists, so each one inherits it (sigpipe_guard.h). */
    sigpipe_block_this_thread();

    int rc = 0;
    runtime_state_t state = {0};
    g_state = &state;
    startup_trace("ENTER_MAIN");

    /* umask(0) so subsequent open(..., 0777) and mkdir(0777) calls land at
     * the literal mode bits instead of being masked back to 0755/0644 by
     * an inherited Sony process umask. PS5's app loader needs the world-
     * executable bit on game folder files / dirs (otherwise launch crashes
     * with CE-107750-0 "can't start game or app" — confirmed on PPSA17221
     * 2.16.1 hardware test). Paired with `open(..., 0777)` + `fchmod(fd,
     * 0777)` at every user-facing write site so files land world-rwx
     * regardless of whether they're freshly created or re-opened over an
     * older 0644 file from a pre-2.16.1 payload run. */
    umask(0);
    startup_trace("UMASK_ZEROED");

    /* Run the elevation once at startup. May fail silently if
     * kernel R/W isn't yet available (kstuff not loaded);
     * shellui_rpc_init() applies it again before a ShellUI launch. */
    runtime_apply_ucred_jailbreak();
    startup_trace("UCRED_JAILBREAK_DONE");

    /* Release port on crash or external kill. */
    {
        /* Faults get the address and instruction logged (handle_fatal_info). */
        struct sigaction sa;
        memset(&sa, 0, sizeof sa);
        sa.sa_sigaction = handle_fatal_info;
        sa.sa_flags = SA_SIGINFO;
        sigemptyset(&sa.sa_mask);
        sigaction(SIGSEGV, &sa, NULL);
        sigaction(SIGBUS, &sa, NULL);
        sigaction(SIGILL, &sa, NULL); /* hw_guard recovers faulting Sony getters */
    }
    signal(SIGABRT, handle_fatal);
    signal(SIGTERM, handle_fatal);
    signal(SIGHUP,  handle_fatal);
    /* CRITICAL: ignore SIGPIPE. Without this, every client disconnect
     * mid-write (TCP RST during a SHARD, control client closing while
     * we're sending an ACK, browser tab reload mid-FS_LIST_DIR
     * response) delivers SIGPIPE whose default disposition is
     * terminate. The payload would then die mid-transfer, leaving
     * the user wondering why "the payload crashes during uploads."
     * With this ignore in place, write() returns -1/EPIPE, and the
     * handler closes the socket and the next iteration of the accept
     * loop continues normally. */
    signal(SIGPIPE, SIG_IGN);

    /* NOTE on toasts: sceKernelSendNotificationRequest is only called
     * AFTER runtime_init completes below. An earlier attempt to fire a
     * "loading..." toast at the top of main seemed to prevent the
     * payload from coming up on some setups -- matching the exact
     * ordering of the last-known-working 2.1.0 build is safer than
     * adding diagnostics that could themselves regress startup. */

    startup_trace("BEFORE_ENSURE_DIRECTORIES");
    if (runtime_ensure_directories() != 0) {
        startup_trace("ENSURE_DIRECTORIES_FAILED");
        fprintf(stderr, "runtime_ensure_directories failed\n");
        pop_notification("PS5Upload failed: cannot create payload directories");
        return 1;
    }
    startup_trace("ENSURE_DIRECTORIES_DONE");

    /* One helper starts at a time (takeover_flag.h). Taken before anything that touches shared state
     * (the log file, the staging sweeps, the ownership record, the takeover flag, the ports): a helper
     * sent while another is still starting waits, touching none of it, so the one starting is not
     * asked to exit, reaped or stripped of its record. It never leaves: if the one starting dies or
     * gives up before it serves, this one starts instead (12.6.13 left at once, and then nothing
     * served). Held until the transfer port serves; a helper sent after that, or one that waited,
     * takes over as always. */
    int start_lock = -1;
    takeover_start_info_t start_info;
    startup_trace("START_LOCK_ASK");
    start_lock = takeover_start_lock_wait(PS5UPLOAD2_RUNTIME_DIR, START_LOCK_MAX_AGE_MS, 200, &start_info);
    startup_trace(start_lock >= 0 ? (start_info.waited ? "START_LOCK_HELD_AFTER_WAIT" : "START_LOCK_HELD")
                                  : "START_LOCK_NONE");
    if (start_info.waited || start_lock < 0)
        start_tracef("START_LOCK outcome=%d holder_pid=%d holder_age_ms=%lld waited_ms=%lld errno=%d",
                     start_info.outcome, start_info.holder_pid, start_info.holder_age_ms, start_info.waited_ms,
                     start_info.flock_errno);

    /* Now that the runtime root exists, capture stdout+stderr to a fetchable
     * file and detach stdin so the helper's own error diagnostics survive for
     * bug reports. */
    int stdio_err = redirect_stdio_to_file();
    if (stdio_err == 0)
        startup_trace("STDIO_REDIRECTED");
    else
        start_tracef("STDIO_REDIRECT_FAILED errno=%d", stdio_err);
    /* Logged here, not at the lock: before the redirect stderr is the sender's socket, gone by now. */
    if (start_info.waited)
        fprintf(stderr, "[payload2] start lock: helper pid %d was starting; waited %lld ms for it\n",
                start_info.holder_pid, start_info.waited_ms);
    switch (start_info.outcome) {
    case TAKEOVER_START_NO_FILE:
        fprintf(stderr, "[payload2] start lock: %s/start.lock cannot be opened (errno=%d); starting without it\n",
                PS5UPLOAD2_RUNTIME_DIR, start_info.flock_errno);
        break;
    case TAKEOVER_START_NO_FLOCK:
        fprintf(stderr, "[payload2] start lock: flock failed (errno=%d), no locks here; starting without it\n",
                start_info.flock_errno);
        break;
    case TAKEOVER_START_STUCK:
        fprintf(stderr,
                "[payload2] start lock: helper pid %d has been starting for %lld ms, longer than any start "
                "takes; taking it for stuck and starting without the lock\n",
                start_info.holder_pid,
                start_info.holder_age_ms >= 0 ? start_info.holder_age_ms : start_info.waited_ms);
        break;
    default:
        break;
    }
    startup_trace(ps5upload_helper_version_marker);

    /* Sent at the same moment as the helper that just started (it held the lock while this one
     * waited): leave the start to it when it is as new and really serves, instead of a second
     * restart right behind the first. Nothing shared has been touched yet. Only after a wait, and
     * only with the lock held, so this never leaves a console with nobody serving. */
    if (start_info.waited && start_lock >= 0 && start_should_stand_down()) {
        startup_trace("START_STOOD_DOWN");
        takeover_start_unlock(start_lock);
        return 0;
    }

    /* Sweep orphan Tier-1 staging files. Crash-recovery only;
     * the desktop-side post-install delete handles steady-state. */
    startup_trace("SWEEP_PKG_TEMP");
    runtime_sweep_stale_pkg_temp();
    startup_trace("SWEEP_PFSC"); /* may unmount and detach an LVD unit a dead helper left */
    fs_pfsc_sweep();
    startup_trace("SWEEP_EXTRACT");
    archive_extract_sweep();
    startup_trace("SWEEP_CONVERT");
    console_convert_sweep();
    startup_trace("SWEEP_DONE");

    if (runtime_init(&state) != 0) {
        startup_trace("RUNTIME_INIT_FAILED");
        fprintf(stderr, "runtime_init failed\n");
        pop_notification("PS5Upload failed: runtime_init (port bind?)");
        return 1;
    }
    startup_trace("RUNTIME_INIT_DONE");

    /* Before the takeover and reap touch the ownership record, and long
     * before runtime_write_ownership overwrites it, read it as evidence of
     * how the last instance ended. */
    runtime_classify_prior_instance(&state);
    startup_trace("PRIOR_VERDICT_DONE");

    proc_log_homebrew_neighbours();
    startup_trace("NEIGHBOUR_CENSUS_DONE");

    /* No eager Sony-service init at startup. Both `register_module_init`
     * (dlopen + dlsym for libSceAppInstUtil/Lnc/UserService) and an eager
     * sceUserServiceInitialize + sceAppInstUtilInitialize +
     * sceLncUtilInitialize have been observed to hang on some firmware/loader combinations,
     * preventing the payload from ever reaching
     * `runtime_try_takeover` and starting the AVA1 server. With the
     * payload listener never up, the desktop times out waiting for
     * the payload to boot.
     *
     * The Sony service inits run lazily inside the relevant entry
     * points in register.c — `register_title_from_path` calls
     * `sceAppInstUtilInitialize` before invoking the installer, and
     * `launch_title` calls `sceUserServiceInitialize` +
     * `sceLncUtilInitialize` before launching. The serialization
     * mutex `g_sony_api_mtx` covers the kernel-lock concern the eager
     * init was originally added to address. */

    startup_trace("BEFORE_TAKEOVER");
    if (runtime_try_takeover(&state) != 0) {
        /* Cooperative shutdown didn't free the ports within the window: the
         * prior instance is wedged or unresponsive (kernel-deadlocked Sony
         * APIs are a documented failure mode). Before surrendering to a
         * "restart the PS5" — which is what forced users to open Payload
         * Manager and kill payload.elf by hand — escalate to the bigger
         * hammer we already have: SIGKILL the recorded prior pid, then
         * re-probe. The reap reads the pid from the ownership file, which
         * runtime_write_ownership hasn't overwritten yet. */
        startup_trace("TAKEOVER_FAILED_ESCALATING");
        fprintf(stderr,
                "takeover failed — escalating to SIGKILL of the prior instance\n");
        runtime_reap_prior_instance(&state);
        if (runtime_try_takeover(&state) != 0) {
            /* The handshake AND the pid-based reap have both failed. Before
             * telling the user to restart the console — which is what they
             * had to do until now — sweep for anything wearing our own
             * process-name prefix and SIGKILL it. This catches a predecessor
             * whose ownership record was lost or overwritten, which the
             * pid-based reap cannot see. Only our own prefix is ever matched,
             * never the generic payload.elf. */
            startup_trace("TAKEOVER_FAILED_SWEEPING");
            fprintf(stderr,
                    "takeover and reap both failed — sweeping our own instances\n");
            if (runtime_sweep_our_instances() > 0 &&
                runtime_try_takeover(&state) == 0) {
                startup_trace("TAKEOVER_DONE_AFTER_SWEEP");
            } else {
                /* Ports STILL held after a SIGKILL means the old process is
                 * kernel-wedged (un-killable) — only a reboot clears that. */
                startup_trace("TAKEOVER_FAILED");
                fprintf(stderr,
                        "takeover failed even after sweeping — ports still held\n");
                pop_notification(
                    "PS5Upload: a previous instance is stuck and can't be cleared — please restart the PS5");
                return 1;
            }
        }
        startup_trace("TAKEOVER_DONE_AFTER_REAP");
    } else {
        startup_trace("TAKEOVER_DONE");
        /* The predecessor handed over when asked, so it was not wedged — it
         * was simply running. See instance_verdict_after_takeover. */
        {
            ps5upload2_prior_verdict_t refined = instance_verdict_after_takeover(
                (ps5upload2_prior_verdict_t)state.prior_verdict, 1);
            if ((int)refined != state.prior_verdict) {
                state.prior_verdict = (int)refined;
                fprintf(stderr, "[payload2] prior instance: %s (handed over cleanly)\n",
                        instance_verdict_name(refined));
            }
        }
        /* Healthy cooperative takeover. Still reap in case a SEPARATE crashed
         * instance lingered with a stale pid record (the "duplicate
         * payload.elf" case) — harmless no-op when the pid is already gone. */
        runtime_reap_prior_instance(&state);
        /* And once the predecessor has had its full exit window, any copy of ours still
         * running is a stray (one with no ownership record, or one that kept no port): a new
         * helper leaves exactly one running. */
        start_late_sweep();
    }
    startup_trace("REAP_PRIOR_DONE");

    if (runtime_write_ownership(&state) != 0) {
        /* Not a reason to stay away: with a full drive the helper is what makes room again. The next
         * instance then finds this one through its port and by its process name instead. */
        int e = errno;
        start_tracef("WRITE_OWNERSHIP_FAILED errno=%d", e);
        pop_notification(e == ENOSPC || e == EDQUOT
                             ? "PS5Upload: the internal drive is full. The helper starts, but free some space soon"
                             : "PS5Upload: a file in /data/ps5upload/runtime can't be written. The helper starts anyway");
    } else {
        startup_trace("WRITE_OWNERSHIP_DONE");
    }
    /* The helper before this one was alive but deaf: the console has most likely just woken from rest,
     * and this process cannot see that by its own clocks. Everything that asks power_phase_quiet()
     * (fan, cheats, icons, folder binds, the tile) then waits the settle minute, as it would in a
     * helper that lived through the wake. Any other start works at once, as always. */
    if (state.prior_deaf) {
        power_phase_assume_wake(1);
        startup_trace("PRIOR_DEAF_SETTLE_FIRST");
    }
    /* Open until this process is gone; the app waits for it before sending a new helper (#903). */
    life_port_start();
    runtime_start_watchers();
    startup_trace("WATCHERS_STARTED");

    /* Restore persisted fan threshold. The runtime root now exists
     * (created by runtime_ensure_directories above), so the persist
     * file is readable if a previous session wrote one. A non-zero
     * return arms the in-memory pin + starts the fan watcher,
     * so a redeploy/reboot seamlessly continues holding the user's
     * last-set threshold without the desktop needing to resend it.
     *
     * Deliberately placed AFTER ownership is written so a fan-ioctl
     * failure can never block the payload from coming up — worst case
     * the threshold stays at firmware default and the desktop's next
     * fan-set command re-pins it. */
    /* Restore persisted reapply interval before the watcher starts
     * so it uses the user's saved value from the first tick. */
    hw_fan_set_reapply_interval(hw_fan_load_reapply_interval());
    const int settle_first = state.prior_deaf;
    if (!settle_first) restore_fan();
    else startup_trace("FAN_RESTORE_WAITS_FOR_SETTLE"); /* start_after_settle, below */

    /* Start the rest-mode wake watchdog. After a clock jump it reads the
     * ucred back and, only if it really changed, re-applies the elevation
     * and the fan threshold. Placed AFTER the fan restore so the watchdog's
     * re-apply path has a valid pin to work with on its first wake detection.
     *
     * The thread is detached and self-contained — runs for the payload
     * lifetime with negligible overhead (one sleep(5) per cycle). */
    if (start_wake_watchdog() != 0) {
        if (state.prior_deaf) power_phase_assume_wake(0); /* nothing would end the settle time */
        power_phase_exiting(); /* nor give back a log held in memory: so none is held */
    }
    startup_trace("WAKE_WATCHDOG_STARTED");
    /* Icons hidden through ps5upload stay hidden when the system shows them on launch (#450). */
    icon_keeper_start();
    startup_trace("ICON_KEEPER_STARTED");
    /* A newer instance that finds this one serving AVA1 asks it to exit through a flag file
     * (takeover.c); poll it once a second. Failure only costs the graceful takeover: the new
     * instance escalates to the reap. */
    if (state.takeover_nonce == 0) (void)takeover_nonce_new(&state.takeover_nonce);
    if (takeover_flag_poll_start(PS5UPLOAD2_RUNTIME_DIR, state.takeover_nonce, 1000,
                                 on_takeover_flag) != 0)
        fprintf(stderr, "takeover flag poll did not start\n");
    (void)fakelib_overlay_start();
    startup_trace("FAKELIB_OVERLAY_STARTED");

    /* Probe the real descriptor ceiling before the server threads exist: the probe opens descriptors
     * until the kernel refuses, and a thread that opens or accepts meanwhile fails. */
    ava1_fd_limits_probe();
    startup_trace("FD_PROBE_DONE");
    if (runtime_mgmt_install(&state) != 0) fprintf(stderr, "ava1: management table not installed\n");
    startup_trace("AVA1_GATE_ASK");
    /* Never two helpers with AVA1 at once (the 2026-10-03 Pro outage: the prior instance was
     * not reaped and its AVA1 server and data layer ran beside the new one; the console hung).
     * The takeover has asked the prior instance to leave; give it a bounded time to release
     * :9120, and if something still answers there start neither the server nor the data layer. */
    int ava1_up = takeover_gate_start((int)AVA1_DEFAULT_PORT, 15000, 100, start_ava1_cb, NULL);
    if (!ava1_up) {
        startup_trace("AVA1_GATE_REFUSED");
        fprintf(stderr,
                "ava1: REFUSING TO START: port %d is still answered by another process 15 s after the takeover; "
                "not starting the server or the data layer beside it. This helper exits: send the payload again "
                "or restart the console.\n",
                (int)AVA1_DEFAULT_PORT);
        pop_notification("PS5Upload: another helper still holds the transfer port. Send the payload again or restart the PS5");
    } else if (g_ava1_start_rc != 0) {
        ava1_up = 0;
        pop_notification("PS5Upload failed: cannot start the transfer server. Send the payload again or restart the PS5");
    }
    if (!ava1_up) {
        /* Nothing is serving: a helper that idles with no port is worse than none (the app would wait on it).
         * Leave the way a helper that served leaves: the cheats, fan, icon, wake and overlay threads run
         * already, and the exit must not cut one in a Sony call or a kernel write. The exit watchdog
         * bounds it. No exiting note: that file may hold the one of the helper that keeps the port.
         * Our ownership record goes last, so until then the next instance finds this process; the start
         * lock is still held here, so the record is this helper's own, never a newer starter's. */
        runtime_arm_shutdown_watchdog(&state, 1);
        power_phase_exiting(); /* a log still held in memory is written */
        fakelib_overlay_stop();
        runtime_exit_barrier();
        (void)runtime_clear_ownership(&state);
        startup_trace("EXIT_NOT_SERVING");
        return 1;
    }
    /* Serving: say so for a helper sent at the same moment (start_dedupe.h), before it may go. */
    {
        serving_rec_t me;
        memset(&me, 0, sizeof me);
        me.pid = (int)getpid();
        snprintf(me.version, sizeof me.version, "%s", PS5UPLOAD2_VERSION);
        me.mono_ms = start_dedupe_mono_ms();
        if (serving_record_write(PS5UPLOAD2_RUNTIME_DIR, &me) != 0)
            fprintf(stderr, "[payload2] start: the serving record could not be written\n");
    }
    /* Serving: the start is over, and a helper sent from now on takes over from this one. */
    takeover_start_unlock(start_lock);
    start_lock = -1;
    startup_trace("AVA1_STARTED");
    printf("ps5upload2 payload ready on port %d (instance=%llu)\n", (int)AVA1_DEFAULT_PORT,
           (unsigned long long)state.instance_id);
    /* One-shot toast on startup: makes the user see on the TV/monitor that the ELF actually loaded and is
     * listening, without needing to pull out a laptop to probe the port. Includes version + author so
     * the console screen is enough to identify *which* build is running (useful when debugging across
     * revisions). */
    {
        char banner[192];
        snprintf(banner, sizeof(banner),
                 "PS5Upload v%s by %s\nready on %d",
                 PS5UPLOAD2_VERSION, PS5UPLOAD2_AUTHOR, (int)AVA1_DEFAULT_PORT);
        pop_notification(banner);
    }
    startup_trace("TOAST_DONE");

    /* Console web UI, after AVA1 is up. A bind failure is not fatal: the server's accept thread
     * retries every 5 s (a takeover's old instance may still hold the port for a moment). The
     * settings file decides LAN access and whether PS5Upload Minion is on at all (a missing or
     * garbled file: loopback only, tile on, Minion on). The home-screen tile is registered on its
     * own short-lived thread (Sony calls take seconds); a failure there is logged, never fatal.
     * Minion off (#480): no server on :9180, and the tile is swept away on every start. */
    {
        webui_settings_t ws;
        webui_startup_t plan;
        int saved = webui_settings_load(WEBUI_SETTINGS_PATH, &ws) == 0;
        if (!saved) fprintf(stderr, "webui: %s missing or unreadable; using defaults\n", WEBUI_SETTINGS_PATH);
        webui_api_settings_init(&ws, saved);
        plan = webui_startup_plan(&ws);
        /* A tile the user deleted on the PS5 itself stays deleted (#480): the setting follows, before
         * the page can be asked for it. */
        if (plan.tile_add && webui_tile_respect_outside_removal()) {
            webui_api_tile_forget();
            ws.tile = 0;
            plan = webui_startup_plan(&ws);
        }
        /* Right after a wake the fan and the tile wait for the console to settle (after_settle_main). */
        int later = settle_first && start_after_settle() == 0;
        if (settle_first && !later) restore_fan(); /* no thread to do it later */
        if (later) startup_trace("TILE_WAITS_FOR_SETTLE");
        /* Tile not wanted: whatever is left of it goes, and a greyed-out icon the console kept (#480)
         * is uninstalled again or hidden; this also fixes a console already showing one. */
        if (plan.tile_sweep && !later) webui_tile_sweep_request();
        if (plan.serve) (void)webui_api_server_start();
        else fprintf(stderr, "webui: PS5Upload Minion is off (%s enabled:false); the page is not served\n",
                     WEBUI_SETTINGS_PATH);
        /* The page's queue (#982) goes on whether or not the page is served. */
        webui_queue_start();
        startup_trace("WEBUI_STARTED");
        if (plan.tile_add && !later) start_tile_add();
    }
    /* Registered folder games: their binds at /system_ex/app/<id> are gone after a restart of the
     * PS5, and nothing else puts them back unless a mount payload runs (#1084, folder_rebind.h).
     * Its own thread, after AVA1 is up; failure is logged, never fatal. */
    folder_rebind_start();
    startup_trace("FOLDER_REBIND_STARTED");

    /* "Put this PS5 on Tailscale": join the tailnet if the user turned it on (tailnet_node.h).
     * After AVA1 is up, since the tailnet serves its port. Failure is logged, never fatal. */
    if (tailnet_node_boot() != 0) fprintf(stderr, "[tailnet] not started\n");
    startup_trace("TAILNET_STARTED");

    /* A USB Ethernet adapter, experimental (usbnet.h): the watcher runs whether or not one is plugged
     * in, and starts the adapter daemon only while one is and the setting is on. After AVA1 and the
     * page, whose ports the daemon serves on the adapter. Failure is logged, never fatal. */
    if (usbnet_boot() != 0) fprintf(stderr, "[usbnet] not started\n");
    startup_trace("USBNET_STARTED");

    /* PS5Upload Play's loopback API (app_api.h): 127.0.0.1:9181, on whatever the Minion switch says.
     * After AVA1 (its requests run inside the local-RPC gate). A bind failure is retried by its own
     * thread (an old helper may still hold the port for a moment); a start failure is logged. */
    if (app_api_start() != 0) fprintf(stderr, "[appapi] not started\n");
    startup_trace("APPAPI_STARTED");

    /* The AVA1 server runs on its own threads; this thread has nothing left to serve. It waits for
     * node.shutdown or the takeover flag (runtime_request_shutdown), then tears down. */
    runtime_wait_for_shutdown(&state);
    startup_trace("SHUTDOWN_REQUESTED");
    /* Before the AVA1 server stops (which cancels running operations): a download stopped by
     * this keeps its pieces to be continued by the next helper. */
    console_download_stopping();
    /* Arm a watchdog so that, however we shut down from here, the process cannot hang forever (e.g. on
     * an uninterruptible Sony API). A lingering process is exactly what the next resend would duplicate.
     * Healthy shutdown exits via the return below long before this fires. Armed FIRST: everything
     * after it (a file write, a thread join) can hang too. */
    runtime_arm_shutdown_watchdog(&state, rc == 0 ? 0 : 1);
    power_phase_exiting(); /* a log still held in memory is written */
    /* Say who is leaving before the rest of the stop: the record of this instance goes away at the end
     * of it, and a helper started meanwhile (the app stops this one first, then sends the new one) must
     * still find this process and wait for it to be gone (runtime_reap_prior_instance). A file write
     * with an fsync, so after the watchdog. */
    runtime_note_exiting(&state);
    startup_trace("STOP_WATCHDOG_ARMED");
    /* Leave the tailnet first: the next instance wants the same UDP port (41641). */
    tailnet_node_shutdown();
    startup_trace("STOP_TAILNET_DONE");
    /* The adapter daemon stops cleanly (its MAC stopped, the adapter put back) and is waited for. */
    stream_relay_shutdown();
    usbnet_shutdown();
    startup_trace("STOP_USBNET_DONE");

    /* Persist tracked play time before we go. The watcher only saves every
     * 60s, so a payload swap in between would otherwise drop the current
     * session — which is most of what a short session IS. */
    activity_flush();
    startup_trace("STOP_ACTIVITY_DONE");
    /* Leaves a running game's overlay mounted for the next helper to adopt. */
    fakelib_overlay_stop();
    startup_trace("STOP_FAKELIB_DONE");
    /* Lets go of every key and button the PC held on the console and removes its virtual devices. */
    vinput_stop();
    startup_trace("STOP_VINPUT_DONE");
    /* Puts Play Together's virtual controllers at rest and removes them (a takeover's new helper
     * makes them again when the engine re-opens its slots). */
    vpad_stop();
    startup_trace("STOP_VPAD_DONE");

    /* The AVA1 half: stop accepting, wait for the sessions (2 s) and for any in-flight Sony call
     * (this does NOT return while one runs: only the exit watchdog armed above (8 s, or up to 60 s while a Sony call runs) can end the
     * process then), then stop the data layer so journals are closed and durable jobs resume. */
    webui_stop(); /* bounded: joins its workers within 2 s, detaches a stuck one */
    app_api_stop(); /* never waits: its thread closes the listener within a slice */
    startup_trace("STOP_WEBUI_DONE");

    {
        int sr = ava1_payload_stop(2000, 3000);
        if (sr) fprintf(stderr, "ava1: stop was slow (0x%x): sessions or a Sony call outlived the soft wait\n", sr);
        start_tracef("STOP_AVA1_DONE rc=0x%x", (unsigned)sr);
    }

    /* The exit barrier (#903). ava1_payload_stop saw the Sony lock free once, which proves nothing
     * about the next moment: the threads this stop does not end (the tile, the icon keeper, the
     * watchers) may start a Sony call right after, and the exit would cut it. Taken here and never
     * given back: a thread that asks for it from now on waits, and dies waiting, outside any Sony
     * call. A call still running is waited for (the exit watchdog armed above bounds that, and its
     * note makes the next helper wait instead of killing this one). Then the kernel R/W lock, for a
     * moment at most, so no multi-step kernel write is half done when the process goes. */
    runtime_exit_barrier();
#ifdef PS5UPLOAD_REAP_TRACE
    startup_trace("EXIT_BARRIER_DONE");
#endif

    (void)runtime_clear_ownership(&state);
    /* Only ours: a newer helper's record stays. */
    serving_record_clear(PS5UPLOAD2_RUNTIME_DIR, (int)getpid());
#ifdef PS5UPLOAD_REAP_TRACE
    startup_trace("OWNERSHIP_CLEARED");
#endif
    /* A dump stopped mid-decrypt may have left the kernel's vnode pager swapped: put it back. */
    app_dump_pager_emergency_restore(1);
#ifdef PS5UPLOAD_REAP_TRACE
    startup_trace("PAGER_RESTORE_DONE");
#endif
    /* The last line: the record of the exit this helper made itself. (After the wipe below nothing
     * may be written: it would make the folders again.) */
    startup_trace(hu_requested() ? "EXIT_UNINSTALL" : "EXIT");
    /* "Remove PS5Upload from this PS5" (node.uninstall): every service has stopped writing; the
     * helper's folders go last. Nothing is logged from here on: stderr lives in them. */
    if (hu_requested()) hu_wipe();
    return rc == 0 ? 0 : 1;
}
