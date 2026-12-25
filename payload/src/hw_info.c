/*
 * Hardware monitoring for ps5upload.
 *
 * Uses Sony kernel APIs:
 *   sceKernelGetHwModelName, sceKernelGetHwSerialNumber
 *   sceKernelGetCpuTemperature, sceKernelGetSocSensorTemperature
 *   sceKernelGetCpuFrequency, sceKernelGetDirectMemorySize
 *   sceKernelGetSocPowerConsumption (throttled to 5s between reads)
 *
 * All resolved via dlopen(libkernel_web.sprx) lazily; on a firmware
 * where any symbol is missing, the affected field reads as 0 and
 * the rest of the output is still valid.
 */

#include <stdio.h>
#include "proc_identity.h"
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <pthread.h>
#include <stdatomic.h>
#include <time.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#include <sys/param.h>
#include <sys/cpuset.h>
#include <dlfcn.h>
#include <setjmp.h>
#include <signal.h>
#include <string.h>

#include <ps5/kernel.h>

#include "kernel_rw_lock.h"
#include "hw_info.h"
#include "atomic_file.h"
#include "statvfs_avail.h"
#include "hw_guard.h"
#include "hw_temps_flight.h"
#include "hw_bg_read.h"
#include "fan_servo.h"
#include "mp1_clock.h"
#include "power_phase.h"
#include "cpu_measure.h"
#include "cpu_usage.h"
#include "config.h"

/* ── Fault guard for Sony hardware getters ────────────────────────
 *
 * See hw_guard.h for the why. Per-thread state: the mgmt model runs one
 * thread per connection, and several can read hardware concurrently, so the
 * jump buffer + armed flag must be thread-local (a shared buffer would let
 * one thread's siglongjmp resume another thread's stack = instant corruption).
 */
static __thread sigjmp_buf            g_hwg_jmp;
static __thread volatile sig_atomic_t g_hwg_armed = 0;
static __thread const char           *g_hwg_call = "";
static __thread size_t                g_hwg_call_len = 0;

int hw_guard_try_recover(int sig) {
    if (!g_hwg_armed) return 0;
    /* Only recover from genuine memory-fault signals; let everything else
     * (SIGTERM/SIGHUP/SIGABRT) take the normal fatal path. */
    if (sig != SIGSEGV && sig != SIGBUS && sig != SIGILL) return 0;
    g_hwg_armed = 0;
    /* Async-signal-safe breadcrumb only — fprintf is NOT safe in a signal
     * handler (stdio lock). write(2) with a pre-stored length is. This line
     * lands in the payload's captured stderr / PS5 log so the faulting getter
     * is named even when no debugger is attached. */
    static const char pfx[] = "[hw_info] FAULT in Sony getter: ";
    static const char sfx[] = " (skipped, reported unavailable)\n";
    (void)write(2, pfx, sizeof(pfx) - 1);
    if (g_hwg_call && g_hwg_call_len) (void)write(2, g_hwg_call, g_hwg_call_len);
    (void)write(2, sfx, sizeof(sfx) - 1);
    siglongjmp(g_hwg_jmp, sig);
    return 1; /* unreachable — siglongjmp does not return */
}

void hw_guard_write_last_call(int fd) {
    static const char pfx[] = "[fatal] last Sony getter on this thread: ";
    if (!g_hwg_call || !g_hwg_call_len) return;
    (void)write(fd, pfx, sizeof(pfx) - 1);
    (void)write(fd, g_hwg_call, g_hwg_call_len);
    (void)write(fd, "\n", 1);
}

/* Run `stmt` (a Sony hw getter call) under the fault guard. `label` MUST be a
 * string literal (used for both the breadcrumb and sizeof-length). Arms the
 * per-thread jump and keeps the name where the fatal path can read it; nothing
 * is written before the call. A line per call was about 3 MB of log a day of
 * uptime, and fflush on a request thread each time, to name the getter in a hang;
 * the stale answers name a stuck one instead (hw_temps_flight.h). On a
 * fault inside `stmt`, control resumes at the sigsetjmp with a non-zero
 * return and `stmt`'s effects are skipped — callers must have a safe default
 * already in place and should read results through a `volatile` so the value
 * is well-defined on the longjmp path. */
#define HW_GUARD(label, stmt)                                              \
    do {                                                                   \
        g_hwg_call = (label);                                              \
        g_hwg_call_len = sizeof(label) - 1;                                \
        if (sigsetjmp(g_hwg_jmp, 1) == 0) {                                \
            g_hwg_armed = 1;                                               \
            stmt;                                                          \
            g_hwg_armed = 0;                                               \
        } else {                                                           \
            g_hwg_armed = 0;                                               \
        }                                                                  \
    } while (0)

int hw_guard_call_out(const char *label, int (*fn)(void *), void *out) {
    volatile int rc = -1;
    g_hwg_call = label;
    g_hwg_call_len = strlen(label);
    if (sigsetjmp(g_hwg_jmp, 1) == 0) {
        g_hwg_armed = 1;
        rc = fn(out);
        g_hwg_armed = 0;
    } else {
        g_hwg_armed = 0;
        rc = -1;
    }
    return rc;
}

/* ── Fan control (/dev/icc_fan) ──────────────────────────────────
 *
 * The /dev/icc_fan ioctl 0xC01C8F07 is the canonical fan-threshold
 * setter used across the PS5 homebrew ecosystem. The magic code
 * encodes:
 *   0xC01C8F07 = _IOC(IOC_INOUT, 'Å', 0x07, 28)   // 'Å' (0x8F) = ICC group
 * The trailing 28 is IOCPARM_LEN: because the direction is IOC_INOUT,
 * FreeBSD's generic ioctl path copies 28 bytes IN from the userspace
 * buffer and 28 bytes back OUT into it — so the command buffer MUST be
 * 28 bytes even though only the threshold at offset 5 matters. A smaller
 * buffer (we shipped 10) takes an 18-byte stack overflow on the copyout.
 *
 * The 28 bytes are the controller's whole runtime profile, and SET passes
 * bytes 2..27 on to it: every write is GET, change byte 5, SET, GET again
 * (fan_servo.c), never a zero-filled buffer with only the target in it.
 *
 * Why the O_RDONLY open flag with a WRITE ioctl: FreeBSD's ioctl
 * permission check allows RDONLY fds for IOC_INOUT commands. Both
 * reference implementations open RDONLY — keeping the same flag
 * here means if Sony ever tightens the check (e.g., requires RDWR
 * on future firmware), our behavior will fail the same way theirs
 * does, and we can match their eventual fix. */
#define ICC_FAN_DEVICE_NODE         "/dev/icc_fan"

/* PS5 firmware puts its own fan target back whenever it switches fan
 * pattern: every app/game launch and exit (home <-> game), and on
 * suspend/resume. Without a guard the user's "70 °C" silently reverts
 * the moment they boot a game — exactly the workload where it matters.
 *
 * The guard reads the target (one GET) every tick and writes only when
 * it differs, so a short tick costs one cheap ioctl and puts the target
 * back within about 2 s of a launch (drakmor/fan_target polls the same
 * way). It used to re-write blindly every 15 s, which also re-sent the
 * zeroed profile each time.
 *
 * The tick is user-configurable via hw_fan_set_reapply_interval()
 * (persisted to fan_reapply.conf as "v3 <s>"); a file from the 15 s days
 * moves to the 2 s default once. Clamped to [1, 300] so a misconfigured
 * value can't spin the thread (0) or leave a launch reset in place for
 * minutes. */
#define FAN_REAPPLY_DEFAULT_SEC  2
/* Physical bounds for the SoC power rails. A single rail drawing over 200 W,
 * or a total over 500 W, is not a real reading on this hardware — report 0
 * ("unavailable") rather than a fabricated number. */
#define HW_POWER_RAIL_MAX_MW   200000u
#define HW_POWER_TOTAL_MAX_MW  500000u

#define FAN_REAPPLY_MIN_SEC       1
#define FAN_REAPPLY_MAX_SEC     300

/* ── Sony kernel function pointers ───────────────────────────────
 *
 * Resolved via `dlsym(RTLD_DEFAULT, ...)` rather than dlopen of a
 * specific .sprx. RTLD_DEFAULT searches every library already loaded
 * into the process. This matters because Sony's kernel-APIs aren't
 * all in libkernel.sprx -- hw_info (ModelName, Serial, DirectMem) is
 * in libkernel, but temp/freq/power APIs live in libSceSystemService
 * or libkernel_sys, which prospero-clang auto-links. A single
 * RTLD_DEFAULT call picks up whichever library actually exports each
 * symbol, while `dlopen("/system/common/lib/libkernel.sprx")` was
 * only finding a subset AND returning garbage addresses for the ones
 * it didn't export -- calling those crashed the payload.
 *
 * An alternative approach would use extern declarations + let
 * prospero-clang's -lkernel_web do the resolution. Our RTLD_DEFAULT
 * path is slightly more expensive per call (first call
 * does the cross-library search) but preserves the "graceful degrade
 * on missing symbol" behavior we need for firmware compat. */

typedef int     (*sceKernelGetHwModelName_fn)(char *name);
typedef int     (*sceKernelGetHwSerialNumber_fn)(char *serial);
typedef int     (*sceKernelGetCpuTemperature_fn)(int *temperature);
typedef int     (*sceKernelGetSocSensorTemperature_fn)(int sensor_id, int *temperature);
typedef long    (*sceKernelGetCpuFrequency_fn)(void);
typedef size_t  (*sceKernelGetDirectMemorySize_fn)(void);
/* ABI: int sceKernelGetSocPowerConsumption(void *out_raw) — ONE argument,
 * and it writes a 0x70-byte (112) sample block. Cross-checked against
 * drakmor/ps5-hwinfo, which reads it successfully and decodes the layout.
 *
 * This was declared wrong twice, each time a stack overflow on the caller:
 *   (uint32_t *)                 -> kernel writes 112 bytes into 4   (-108)
 *   (uint64_t *, double)         -> kernel writes 112 bytes into 8   (-104)
 * The second was committed as "the corrected ABI"; it was not. It moved the
 * overflow from 108 bytes to 104 and kept a trailing `double` the function
 * does not take. Smashing ~100 bytes of the stack frame on the management
 * request thread is the "hang/disconnect on FW 9.60 Pro" we kept blaming on
 * the API — undefined behaviour lands on different things per build and per
 * firmware, which is exactly why it looked firmware-specific and why some
 * consoles survived it.
 *
 * The destination MUST be at least sizeof(soc_power_sample_t). Never pass a
 * scalar. */
typedef int     (*sceKernelGetSocPowerConsumption_fn)(void *out_raw);

/* The 0x70-byte block the call fills: 8 power rails of
 * {power_mW, voltage_mV, current_mA} as uint32, then auxiliary data from
 * index 24 on. Values are ALREADY in milli-units — there is nothing to
 * guess or normalise. Rail order (per the reference): GPU Core, GPU IO,
 * CPU + SoC, CPU IO, GDDR6 Ch 0-1, Ch 2-3, Ch 4-5, Ch 6-7. */
#define SOC_POWER_SAMPLE_BYTES  0x70
#define SOC_POWER_RAILS         8
#define SOC_POWER_FIELDS        3   /* power_mW, voltage_mV, current_mA */
typedef union {
    uint8_t  bytes[SOC_POWER_SAMPLE_BYTES];
    uint32_t u32[SOC_POWER_SAMPLE_BYTES / sizeof(uint32_t)];
    uint64_t u64[SOC_POWER_SAMPLE_BYTES / sizeof(uint64_t)];
} soc_power_sample_t;
/* Extra telemetry getters, ABI per the Elf Arsenal reference impl. All
 * three are resolved lazily and called ONLY from the on-demand HW_TEMPS
 * path (never the always-on HW_INFO poll), so a wedge on an untested SKU
 * stays a recoverable, user-triggered event rather than dropping the
 * helper on tab-open. The real widths of their out-parameters are undocumented:
 * each is handed HW_EXT_OUT_BYTES zeroed bytes and the low bytes are read back
 * (little-endian, so that is the value whatever its width), under the guard. A
 * getter writing more than declared would otherwise smash this frame and fault
 * later, outside any guard (#417). */
typedef int     (*sceKernelGetBasicProductShape_fn)(void *out);
typedef int     (*sceKernelGetCpuUsageAll_fn)(int *per_core_pct, void *count_out);
typedef int     (*sceKernelGetCurrentFanDuty_fn)(void *out_duty, void *scratch);
/* Per-thread run times and thread names, for CPU usage from the idle threads (cpu_usage.h). The
 * array and count are ours (sized with slack); the name buffer is a zeroed CPUU_NAME_BYTES. */
typedef int     (*sceKernelGetCpuUsage_fn)(cpuu_thread_time_t *out, int *count);
typedef int     (*sceKernelGetThreadName_fn)(uint32_t tid, char *name);

#define HW_EXT_OUT_BYTES 256
_Static_assert(sizeof(soc_power_sample_t) <= HW_EXT_OUT_BYTES, "the sample block fits the guarded buffer");

typedef struct {
    int   resolved;
    sceKernelGetHwModelName_fn           model_name;
    sceKernelGetHwSerialNumber_fn        serial;
    sceKernelGetCpuTemperature_fn        cpu_temp;
    sceKernelGetSocSensorTemperature_fn  soc_temp;
    sceKernelGetCpuFrequency_fn          cpu_freq;
    sceKernelGetDirectMemorySize_fn      direct_mem;
    sceKernelGetSocPowerConsumption_fn   soc_power;
    sceKernelGetBasicProductShape_fn     product_shape;
    sceKernelGetCpuUsageAll_fn           cpu_usage;
    sceKernelGetCurrentFanDuty_fn        fan_duty;
    sceKernelGetCpuUsage_fn              thread_times;
    sceKernelGetThreadName_fn            thread_name;
} hw_syms_t;

static hw_syms_t g_hw = {0};
static pthread_once_t g_hw_once = PTHREAD_ONCE_INIT;

static void hw_resolve_impl(void) {
    /* RTLD_DEFAULT searches every already-loaded library in the
     * process. Any symbol not exported anywhere stays NULL and the
     * affected field reads as 0 in the output -- handlers all guard
     * the call site with `if (g_hw.fn)`. */
    dlerror();
    g_hw.model_name  = (sceKernelGetHwModelName_fn)          dlsym(RTLD_DEFAULT, "sceKernelGetHwModelName");
    g_hw.serial      = (sceKernelGetHwSerialNumber_fn)       dlsym(RTLD_DEFAULT, "sceKernelGetHwSerialNumber");
    g_hw.cpu_temp    = (sceKernelGetCpuTemperature_fn)       dlsym(RTLD_DEFAULT, "sceKernelGetCpuTemperature");
    g_hw.soc_temp    = (sceKernelGetSocSensorTemperature_fn) dlsym(RTLD_DEFAULT, "sceKernelGetSocSensorTemperature");
    g_hw.cpu_freq    = (sceKernelGetCpuFrequency_fn)         dlsym(RTLD_DEFAULT, "sceKernelGetCpuFrequency");
    g_hw.direct_mem  = (sceKernelGetDirectMemorySize_fn)     dlsym(RTLD_DEFAULT, "sceKernelGetDirectMemorySize");
    g_hw.soc_power   = (sceKernelGetSocPowerConsumption_fn)  dlsym(RTLD_DEFAULT, "sceKernelGetSocPowerConsumption");
    g_hw.product_shape = (sceKernelGetBasicProductShape_fn)  dlsym(RTLD_DEFAULT, "sceKernelGetBasicProductShape");
    g_hw.cpu_usage   = (sceKernelGetCpuUsageAll_fn)          dlsym(RTLD_DEFAULT, "sceKernelGetCpuUsageAll");
    g_hw.fan_duty    = (sceKernelGetCurrentFanDuty_fn)       dlsym(RTLD_DEFAULT, "sceKernelGetCurrentFanDuty");
    g_hw.thread_times = (sceKernelGetCpuUsage_fn)            dlsym(RTLD_DEFAULT, "sceKernelGetCpuUsage");
    g_hw.thread_name = (sceKernelGetThreadName_fn)           dlsym(RTLD_DEFAULT, "sceKernelGetThreadName");
    (void)dlerror();
    g_hw.resolved = 1;
}

static void hw_resolve_once(void) {
    pthread_once(&g_hw_once, hw_resolve_impl);
}

/* ── sysctl helpers (no Sony APIs required) ──────────────────────── */

static int sysctl_string(const char *name, char *out, size_t out_cap) {
    size_t sz = out_cap;
    if (sysctlbyname(name, out, &sz, NULL, 0) != 0) {
        out[0] = '\0';
        return -1;
    }
    if (sz < out_cap) out[sz] = '\0';
    else out[out_cap - 1] = '\0';
    return 0;
}

static int sysctl_int(const char *name, int *out) {
    size_t sz = sizeof(*out);
    if (sysctlbyname(name, out, &sz, NULL, 0) != 0) {
        *out = 0;
        return -1;
    }
    return 0;
}

static int sysctl_uint64(const char *name, uint64_t *out) {
    size_t sz = sizeof(*out);
    if (sysctlbyname(name, out, &sz, NULL, 0) != 0) {
        *out = 0;
        return -1;
    }
    return 0;
}

/* ── HW_INFO: static info, read once and cached forever ──────────── */

static pthread_mutex_t g_hwinfo_lock = PTHREAD_MUTEX_INITIALIZER;
static char            g_hwinfo_buf[2048];
static size_t          g_hwinfo_len = 0;
static int             g_hwinfo_valid = 0;

int hw_info_get_text(char *out, size_t out_cap, size_t *out_written,
                     const char **err_reason_out) {
    if (!out || out_cap < 256) {
        if (err_reason_out) *err_reason_out = "hw_info_buffer_too_small";
        return -1;
    }
    hw_resolve_once();
    pthread_mutex_lock(&g_hwinfo_lock);
    if (!g_hwinfo_valid) {
        char model_name[1024] = {0};
        char serial[1024]     = {0};
        char hw_machine[256]  = {0};
        char ostype[64]       = {0};
        char osrelease[64]    = {0};
        int  ncpu             = 0;

        /* model + serial come from dlsym'd Sony getters that can FAULT in
         * some loader/host-process contexts (see hw_guard.h) — guard each so
         * a fault degrades the field to a default instead of dropping the
         * helper. `volatile` so the result is well-defined on the longjmp
         * (fault) path; the default is already set, so a fault → fallback. */
        volatile int model_ok = 0;
        if (g_hw.model_name) {
            HW_GUARD("sceKernelGetHwModelName",
                     model_ok = (g_hw.model_name(model_name) == 0));
        }
        if (!model_ok || model_name[0] == '\0') {
            snprintf(model_name, sizeof(model_name), "%s", "PlayStation 5");
        }
        volatile int serial_ok = 0;
        if (g_hw.serial) {
            HW_GUARD("sceKernelGetHwSerialNumber",
                     serial_ok = (g_hw.serial(serial) == 0));
        }
        if (!serial_ok || serial[0] == '\0') {
            snprintf(serial, sizeof(serial), "%s", "N/A");
        }
        sysctl_string("hw.machine",     hw_machine, sizeof(hw_machine));
        sysctl_string("kern.ostype",    ostype,     sizeof(ostype));
        sysctl_string("kern.osrelease", osrelease,  sizeof(osrelease));
        sysctl_int("hw.ncpu", &ncpu);

        /* Physical RAM. Detection chain ordered to avoid kernel log noise:
         *   1. sceKernelGetDirectMemorySize — PS5-specific, most accurate.
         *   2. page-count math (vm.stats.vm.v_page_count × hw.pagesize) —
         *      APPROVED sysctls on PS5; the product is exact.
         *   3. 16 GiB default (every PS5 has this).
         * Deliberately does NOT query hw.physmem / hw.realmem / hw.usermem:
         * those are FreeBSD-generic but UNAPPROVED on PS5, and each call spams
         * the kernel log with "[SYSCTL] Error : hw.physmem is not approved.
         * Please report to PPRBUG-6864." They bought nothing the page-count
         * product doesn't already give, so they're gone. */
        uint64_t physmem = 0;
        if (g_hw.direct_mem) {
            /* volatile temp so the value is well-defined on the fault path. */
            volatile uint64_t dm = 0;
            HW_GUARD("sceKernelGetDirectMemorySize",
                     dm = (uint64_t)g_hw.direct_mem());
            physmem = dm;
        }
        if (physmem == 0) {
            int pagesize = 0;
            uint64_t page_count = 0;
            sysctl_int("hw.pagesize", &pagesize);
            if (sysctl_uint64("vm.stats.vm.v_page_count", &page_count) == 0 &&
                pagesize > 0 && page_count > 0) {
                physmem = page_count * (uint64_t)pagesize;
            }
        }
        if (physmem == 0) physmem = 16ULL * 1024 * 1024 * 1024;

        /* Precise firmware word via the SDK's kernel-R/W helper
         * (kernel_get_fw_version → KERNEL_ADDRESS_DATA_BASE + a FW-specific
         * offset). This is the ONLY kernel-memory read on the Hardware-tab
         * path, and a read at a wrong/unmapped offset faults hard and kills
         * the helper — unlike a Sony-API miss, which just returns an error.
         *
         * Symptom when it goes wrong: on PS5 Slim (CFI-2000) the Hardware
         * tab dropped the payload the instant it loaded. The disconnect fix
         * was validated on Pro 9.60 + phat 5.10, but the Slim is a different
         * SKU/FW the SDK's data-base offset isn't proven against.
         *
         * 2.27.x — re-enabled as an explicit, GUARDED opt-in:
         *   - DEFAULT: kfw stays 0, identical to the previously-disabled
         *     behaviour. The desktop derives the FW family from the
         *     kern.version string when this word is 0 (its documented
         *     fallback), so nothing regresses.
         *   - Set PS5UPLOAD_PRECISE_FW=1 in the payload's environment to
         *     attempt the precise read. hw_info is built once and cached
         *     forever, so even when enabled the kernel read runs AT MOST
         *     ONCE per payload lifetime — never on a repeated/auto poll.
         *
         * Enable ONLY on a SKU/FW whose SDK offset you've validated — on an
         * unproven target it can still crash the helper. Intended for
         * FW-12.xx point-release triage (e.g. telling 12.00 from 12.40 while
         * diagnosing the install-launch bug), not for general use. */
        uint32_t kfw = 0;
        {
            const char *precise = getenv("PS5UPLOAD_PRECISE_FW");
            if (precise != NULL && precise[0] == '1' && precise[1] == '\0') {
                /* Guarded: a kernel read at a wrong/unmapped offset faults —
                 * the original Slim crash. With the guard a fault degrades to
                 * kfw=0 (string-parse fallback) instead of dropping the
                 * helper. volatile temp for the longjmp path. */
                volatile uint32_t fw = 0;
                /* Inside the shared kernel-R/W lock (kernel_rw_lock.h); HW_GUARD returns on a fault. */
                pthread_mutex_lock(&kernel_rw_lock);
                HW_GUARD("kernel_get_fw_version", fw = kernel_get_fw_version());
                pthread_mutex_unlock(&kernel_rw_lock);
                kfw = fw;
                fprintf(stderr,
                        "[hw_info] PS5UPLOAD_PRECISE_FW=1 — "
                        "kernel_get_fw_version()=0x%08X\n",
                        (unsigned)kfw);
            }
        }

        int n = snprintf(g_hwinfo_buf, sizeof(g_hwinfo_buf),
            "model=%s\n"
            "serial=%s\n"
            "has_wlan_bt=1\n"
            "has_optical_out=0\n"
            "hw_model=%s\n"
            "hw_machine=%s\n"
            "os=%s %s\n"
            "ncpu=%d\n"
            "physmem=%llu\n"
            "kernel_fw_version=%u\n",
            model_name, serial, model_name, hw_machine,
            ostype, osrelease, ncpu, (unsigned long long)physmem,
            (unsigned)kfw);
        if (n < 0) n = 0;
        if ((size_t)n >= sizeof(g_hwinfo_buf)) n = sizeof(g_hwinfo_buf) - 1;
        g_hwinfo_len = (size_t)n;
        g_hwinfo_valid = 1;
    }

    size_t n = g_hwinfo_len;
    if (n > out_cap) n = out_cap;
    memcpy(out, g_hwinfo_buf, n);
    pthread_mutex_unlock(&g_hwinfo_lock);
    if (out_written) *out_written = n;
    return 0;
}

/* ── HW_TEMPS: live sensors with a 1s read cache ────────────────── */

/* Physical sanity bounds. Every sensor value is validated against these
 * before it's reported, regardless of source. Background (FW 5.10 phat,
 * CFI-1115A, hardware-confirmed): the Sony direct sensor APIs return
 * nothing usable on some firmware, and the non-Sony fallbacks we reach
 * for then (sysctl thermal zones, machdep.tsc_freq) DO exist on the
 * underlying FreeBSD but return values that are not real PS5 sensor
 * readings — e.g. dev.cpu.0.temperature came back as ~270202, which the
 * tenths-of-kelvin conversion turned into "26747 °C". An out-of-range
 * value is worse than no value (the UI happily renders "26747 °C"), so
 * anything outside these bounds is dropped and the field reports 0 =
 * "unavailable". A PS5 (incl. Pro, Zen 2 @ up to 3.85 GHz) never
 * legitimately exceeds these. */
#define HW_TEMP_MIN_C        1      /* >0; 0 already means "no reading" */
#define HW_TEMP_MAX_C        150    /* CPUs thermal-throttle ~100 °C */
#define HW_CPU_FREQ_MAX_MHZ  6000   /* generous ceiling over any console CPU */

/* /dev/mp1 for mp1_clock.c: the real calls. The fd is opened read-only and closed after each
 * read; mp1_clock.c holds its own lock around all of it and only ever passes its two GET
 * requests through `get`. */
static int mp1_real_open(void *ctx) {
    (void)ctx;
    return open("/dev/mp1", O_RDONLY);
}
static int mp1_real_get(void *ctx, int fd, unsigned long req, void *buf) {
    (void)ctx;
    return ioctl(fd, req, buf);
}
static void mp1_real_close(void *ctx, int fd) {
    (void)ctx;
    close(fd);
}
static int64_t mp1_real_now_ms(void *ctx) {
    (void)ctx;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}
static const mp1_ops_t k_mp1_ops = {
    mp1_real_open, mp1_real_get, mp1_real_close, mp1_real_now_ms, NULL,
};

/* The measured CPU clock (cpu_measure.c): the real calls. Plain user-mode instructions only (an
 * add chain, CPUID for the core), on a worker thread so the caller keeps its affinity. */
typedef struct {
    void (*fn)(void *);
    void *arg;
} cpum_thread_arg_t;
static void *cpum_thread_main(void *p) {
    proc_name_set_self(PS5UPLOAD2_PROC_NAME); /* unnamed, the process can list as payload.elf */
    cpum_thread_arg_t *a = p;
    a->fn(a->arg);
    return NULL;
}
static int cpum_real_run(void *ctx, void (*fn)(void *), void *arg) {
    (void)ctx;
    cpum_thread_arg_t a = {fn, arg};
    pthread_t th;
    if (pthread_create(&th, NULL, cpum_thread_main, &a) != 0) return -1;
    pthread_join(th, NULL);
    return 0;
}
/* The SDK's cpuset_t is larger than the console kernel's (FW 13.60 takes 16 bytes and refuses
 * 32 with ERANGE): the first size that works is kept. */
static int cpum_real_pin(void *ctx, int cpu) {
    (void)ctx;
    static _Atomic size_t size_ok;
    static const size_t sizes[] = {16, sizeof(cpuset_t), 8};
    cpuset_t set;
    CPU_ZERO(&set);
    CPU_SET(cpu, &set);
    size_t known = atomic_load(&size_ok);
    if (known) return cpuset_setaffinity(CPU_LEVEL_WHICH, CPU_WHICH_TID, -1, known, &set) ? -1 : 0;
    for (size_t i = 0; i < sizeof sizes / sizeof sizes[0]; i++) {
        if (sizes[i] > sizeof(cpuset_t)) continue;
        if (cpuset_setaffinity(CPU_LEVEL_WHICH, CPU_WHICH_TID, -1, sizes[i], &set) == 0) {
            atomic_store(&size_ok, sizes[i]);
            return 0;
        }
        if (errno != ERANGE && errno != EINVAL) return -1; /* the size was fine, the CPU is not ours */
    }
    return -1;
}
static int cpum_real_core_now(void *ctx) {
    (void)ctx;
    uint32_t a, b, c, d;
    __asm__ volatile("cpuid" : "=a"(a), "=b"(b), "=c"(c), "=d"(d) : "a"(1u), "c"(0u));
    return (int)((b >> 24) >> 1);
}
static uint64_t cpum_real_chain_ns(void *ctx) {
    (void)ctx;
    struct timespec t0, t1;
    uint64_t x = 0, n = CPUM_ADDS / 100ull;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    /* 100 adds per pass, each needing the one before: one cycle apiece. The whole loop is
     * assembly so it stays in registers at any optimisation level (this file is built at -O0,
     * where a C loop would store and reload the sum every pass and read ~7% slow). */
    __asm__ volatile("1:\n\t"
                     ".rept 100\n\taddq $1, %0\n\t.endr\n\t"
                     "decq %1\n\t"
                     "jnz 1b"
                     : "+r"(x), "+r"(n)
                     :
                     : "cc");
    clock_gettime(CLOCK_MONOTONIC, &t1);
    int64_t ns = (int64_t)(t1.tv_sec - t0.tv_sec) * 1000000000ll + (t1.tv_nsec - t0.tv_nsec);
    return ns > 0 ? (uint64_t)ns : 0;
}
static const cpum_ops_t k_cpum_ops = {
    cpum_real_run, cpum_real_pin, cpum_real_core_now, cpum_real_chain_ns, mp1_real_now_ms, NULL,
};

/* CPU usage from the idle threads (cpu_usage.c): the real calls, each under the fault guard, on
 * the request's thread (the Sony getters are only called from there; see the history note above
 * temps_read_basic). A fault reads as a failure, and cpu_usage.c switches itself off after a
 * first read that fails. */
static int cpuu_real_sample(void *ctx, cpuu_thread_time_t *out, int cap, int *count) {
    (void)ctx;
    volatile int rc = -1;
    *count = cap;
    HW_GUARD("sceKernelGetCpuUsage", rc = g_hw.thread_times(out, count));
    return rc;
}
static int cpuu_real_thread_name(void *ctx, uint32_t tid, char *name) {
    (void)ctx;
    volatile int rc = -1;
    volatile int faulted = 1;
    /* A fault jumps out before `faulted` is cleared: cpu_usage.c then stops the look-up at once. */
    HW_GUARD("sceKernelGetThreadName", (rc = g_hw.thread_name(tid, name), faulted = 0));
    if (faulted) return CPUU_NAME_FAULT;
    return rc == CPUU_NAME_FAULT ? -1 : rc;
}
static int64_t cpuu_real_now_us(void *ctx) {
    (void)ctx;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}
static void cpuu_real_sleep_ms(void *ctx, int ms) {
    (void)ctx;
    usleep((useconds_t)ms * 1000u);
}
static const cpuu_ops_t k_cpuu_ops = {
    cpuu_real_sample, cpuu_real_thread_name, cpuu_real_now_us, cpuu_real_sleep_ms, NULL,
};

/* The clocks, off the request's thread: see hw_bg_read.h. Each has its own thread, so one that does
 * not come back still leaves the other's answer. Idle they take about 90 ms together. */
#define HW_CLOCKS_WAIT_MS 2000

typedef struct {
    int rc;
    mp1_clocks_t c;
} mp1_bg_t;
static void mp1_bg_read(void *out) {
    mp1_bg_t *m = out;
    memset(&m->c, 0, sizeof m->c);
    m->rc = mp1_clocks_read(&k_mp1_ops, &m->c);
}
static void cpum_bg_read(void *out) {
    (void)cpu_measure_read(&k_cpum_ops, out);
}
static mp1_bg_t g_mp1_bg_buf;
static cpum_clocks_t g_cpum_bg_buf;
static hw_bg_read_t g_mp1_bg = HW_BG_READ_INIT(mp1_bg_read, g_mp1_bg_buf);
static hw_bg_read_t g_cpum_bg = HW_BG_READ_INIT(cpum_bg_read, g_cpum_bg_buf);

static void *hw_bg_thread_main(void *p) {
    cpum_thread_arg_t a = *(cpum_thread_arg_t *)p;
    free(p);
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);
    a.fn(a.arg);
    return NULL;
}
static int hw_bg_spawn(void (*fn)(void *), void *arg) {
    cpum_thread_arg_t *a = malloc(sizeof *a);
    if (!a) return -1;
    a->fn = fn;
    a->arg = arg;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_t th;
    int rc = pthread_create(&th, &attr, hw_bg_thread_main, a);
    pthread_attr_destroy(&attr);
    if (rc != 0) free(a);
    return rc;
}

/* Holds ONLY the basic, auto-poll-safe sensors (CPU/SoC temp + CPU clock). The
 * extended telemetry (power, CPU usage, fan duty, product shape) is deliberately NOT
 * kept: it's read fresh on the explicit "Read sensors" request and must never be
 * served to (or populated by) the Dashboard's 5 s basic poll. See hw_temps_get_text_ex. */
static hw_temps_flight_t g_temps = HW_TEMPS_FLIGHT_INIT;

/* ── Live-sensor read: DIRECT Sony APIs only, on the request thread ──
 *
 * History (all hardware-confirmed) that shaped this:
 *
 *  1. The old ptrace-via-SceShellUI fallback (reached when a direct call
 *     returned 0) HUNG on FW 5.10 (phat, CFI-1115A). Combined with the
 *     desktop's old 5-second sensor auto-poll, every open of the Hardware
 *     tab fired a read that hung the mgmt connection and ultimately
 *     dropped the payload — the reported "the helper disconnects every
 *     time I open Hardware". That fallback is GONE; sensors are read only
 *     via the direct sceKernel* exports below.
 *
 *  2. The non-Sony fallbacks the old code then reached for returned
 *     GARBAGE on PS5: sysctl dev.cpu.0.temperature read ~270202 →
 *     "26747 °C", and the direct cpu-freq read (guarded only by hz>0)
 *     surfaced a ~5.2e13 MHz clock. Every value is now range-checked
 *     against the HW_* physical bounds; anything out of range reports 0 =
 *     "unavailable", which is honest rather than fabricated. The sysctl
 *     thermal-zone temperature fallback is removed entirely.
 *
 *  3. These reads are intentionally INLINE on the mgmt request thread.
 *     An earlier attempt moved them onto a detached helper thread (to add
 *     a watchdog around a possibly-hanging call); on this platform the
 *     Sony sensor APIs SIGSEGV the whole process when invoked from a
 *     freshly-spawned pthread (even with a matched 512 KiB stack), so the
 *     helper thread was strictly worse — it crashed the payload on the
 *     first read of every console. Inline on the mgmt worker (which the
 *     Sony runtime set up) is the only path that reads cleanly. The
 *     desktop app reads live sensors only on an explicit "Read sensors"
 *     click. The console page (PS5Upload Minion) is the one unattended
 *     reader: its status polls HW_TEMPS every 10 s, inline on a web
 *     worker thread (webui_server.c, 512 KiB stack). That worker is also
 *     a pthread we spawned, and it read cleanly for whole sessions on
 *     FW 13.60 hardware, so the fresh-thread crash above did not
 *     reproduce there; keep these reads inline on the request thread.
 *
 * One reader at a time and nobody waits for it, with a 1-second cache so a
 * double-click / rapid re-read coalesces into one round of syscalls: see
 * hw_temps_flight.h. */

/* What a getter's call came to, for the cpu_temp_rc / soc_temp_rc lines. */
static void temps_rc_text(char *out, size_t cap, int called, int rc, int in_range) {
    if (!called) snprintf(out, cap, "fault");
    else if (rc != 0) snprintf(out, cap, "0x%08x", (unsigned)rc);
    else if (!in_range) snprintf(out, cap, "range");
    else snprintf(out, cap, "0x%08x", 0u);
}

/* Reads the basic sensors into *s, with no lock held: the getters can stall. All three direct
 * sensor getters are dlsym'd Sony calls — fault-guarded (see hw_guard.h) so a getter that faults
 * under some loader context degrades to "unavailable" instead of dropping the helper. The results
 * cross the guard through volatiles, so they are well-defined on the longjmp path; the out-param is
 * only read when the call returned (so it need not be volatile). */
static void temps_read_basic(hw_temps_sample_t *s) {
    if (g_hw.cpu_temp) {
        int t = 0;
        volatile int called = 0, rc = -1;
        hw_temps_flight_in_call(&g_temps, "sceKernelGetCpuTemperature");
        HW_GUARD("sceKernelGetCpuTemperature", {
            rc = g_hw.cpu_temp(&t);
            called = 1;
        });
        int ok = called && rc == 0 && t >= HW_TEMP_MIN_C && t <= HW_TEMP_MAX_C;
        if (ok) s->cpu_temp = t;
        temps_rc_text(s->cpu_temp_rc, sizeof s->cpu_temp_rc, called, rc, ok);
    } else {
        snprintf(s->cpu_temp_rc, sizeof s->cpu_temp_rc, "missing");
    }
    /* SoC thermal sensors — channels 0 and 2 ONLY.
     *
     * Channel 0 is the SoC junction sensor (hardware-confirmed on the
     * phat + Pro; it is the only channel drakmor/ps5-hwinfo and onionHEN
     * ever read). Channel 2 is the M.2 slot sensor per elf-arsenal's
     * sensors.c; an empty slot reads 0, so require >= 20 for "populated".
     *
     * This used to sweep channels 0-7 in case a Slim or another SoC
     * revision surfaced its reading elsewhere. No reference implementation
     * reads 1, 3, 4, 5, 6 or 7, and this runs on the ALWAYS-ON poll of
     * the screen the app lands on — seconds after connecting, with no
     * click. Probing channels nobody else probes, on firmware we have
     * never tested, is exactly the kind of call that can fault or wedge a
     * helper on one console and not another. A missing reading on an
     * unusual SKU is a far better failure than a dropped connection.
     *
     * One HW_GUARD per call, and every value that crosses the guard is
     * volatile: a value assigned between sigsetjmp and a fault-driven
     * siglongjmp is indeterminate unless it is volatile, so the old
     * sweep's plain `soc_temp`/`m2_temp` could come back as garbage after
     * a recovered fault. */
    if (g_hw.soc_temp) {
        static const int k_soc_channels[] = { 0, 2 };
        for (size_t i = 0; i < sizeof(k_soc_channels) / sizeof(k_soc_channels[0]); i++) {
            const int ch = k_soc_channels[i];
            int st = 0;
            volatile int called = 0, rc = -1;
            hw_temps_flight_in_call(&g_temps, "sceKernelGetSocSensorTemperature");
            HW_GUARD("sceKernelGetSocSensorTemperature", {
                rc = g_hw.soc_temp(ch, &st);
                called = 1;
            });
            int ok = called && rc == 0 && st >= HW_TEMP_MIN_C && st <= HW_TEMP_MAX_C;
            if (ch == 0) temps_rc_text(s->soc_temp_rc, sizeof s->soc_temp_rc, called, rc, ok);
            if (!ok) continue;
            if (ch == 0) s->soc_temp = st;
            if (ch == 2 && st >= 20) s->m2_temp = st;
        }
    } else {
        snprintf(s->soc_temp_rc, sizeof s->soc_temp_rc, "missing");
    }
    /* cpu_freq_mhz is a REFERENCE clock, not what the cores run at:
     * sceKernelGetCpuFrequency() returns a fixed rate (800 MHz on every
     * console measured, FW 5.10 to 13.60; the TSC-style counter rate), and
     * machdep.tsc_freq is the same kind of figure. The cores' own clocks
     * come from the SMU on request (HW_EXT_CLOCKS, mp1_clock.c). */
    if (g_hw.cpu_freq) {
        volatile long hz = 0;
        volatile int  got = 0;
        hw_temps_flight_in_call(&g_temps, "sceKernelGetCpuFrequency");
        HW_GUARD("sceKernelGetCpuFrequency", { hz = g_hw.cpu_freq(); got = 1; });
        if (got) {
            long mhz = (hz > 0) ? hz / (1000L * 1000L) : 0;
            /* Upper-bound the result: on FW where the direct call returns
             * a garbage value (FW 5.10 phat returned ~5.2e13 MHz) an
             * `hz > 0`-only guard would let it straight through. */
            if (mhz > 0 && mhz <= HW_CPU_FREQ_MAX_MHZ) s->cpu_freq_mhz = mhz;
        }
    }
    /* CPU frequency via kernel TSC — fallback when the direct call
     * gave nothing sane. Pure sysctl, bounded the same way. */
    if (s->cpu_freq_mhz <= 0) {
        uint64_t tsc = 0;
        hw_temps_flight_in_call(&g_temps, "machdep.tsc_freq");
        if (sysctl_uint64("machdep.tsc_freq", &tsc) == 0 && tsc > 0) {
            long mhz = (long)(tsc / 1000000ULL);
            if (mhz > 0 && mhz <= HW_CPU_FREQ_MAX_MHZ) s->cpu_freq_mhz = mhz;
        }
    }
}

/* One line when something is off, and only when it changes (or, for a slow read, once a minute): a
 * bug report must tell "the getter refused" from "the getter stalled" without the log filling up on
 * every poll. Only the reader runs this, one at a time. */
static void temps_log_abnormal(const hw_temps_sample_t *s, int64_t now_ms) {
    static char said_cpu[HW_TEMPS_RC_MAX] = "0x00000000";
    static char said_soc[HW_TEMPS_RC_MAX] = "0x00000000";
    static int64_t said_slow_ms;
    if (strcmp(said_cpu, s->cpu_temp_rc) != 0) {
        fprintf(stderr, "[hw_info] sceKernelGetCpuTemperature: %s (was %s)\n", s->cpu_temp_rc, said_cpu);
        snprintf(said_cpu, sizeof said_cpu, "%s", s->cpu_temp_rc);
    }
    if (strcmp(said_soc, s->soc_temp_rc) != 0) {
        fprintf(stderr, "[hw_info] sceKernelGetSocSensorTemperature: %s (was %s)\n", s->soc_temp_rc, said_soc);
        snprintf(said_soc, sizeof said_soc, "%s", s->soc_temp_rc);
    }
    if (s->read_ms >= HW_TEMPS_SLOW_MS && (said_slow_ms == 0 || now_ms - said_slow_ms >= 60000)) {
        fprintf(stderr, "[hw_info] reading the basic sensors took %u ms\n", (unsigned)s->read_ms);
        said_slow_ms = now_ms;
    }
}

/* hw_fan_status_text's two /dev/icc_fan ioctls can stall like any device call. Everyone gets a fresh
 * answer unless another caller is inside them; then the last answer, so a stuck ioctl holds one
 * request and not one per poll. */
static pthread_mutex_t g_fan_text_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_fan_text_busy;
static char g_fan_text[512];
static size_t g_fan_text_len;

static int hw_fan_status_text_shared(char *out, size_t cap) {
    char fresh[sizeof g_fan_text];
    int n, busy;
    size_t len;
    pthread_mutex_lock(&g_fan_text_mu);
    busy = g_fan_text_busy;
    if (!busy) g_fan_text_busy = 1;
    pthread_mutex_unlock(&g_fan_text_mu);
    n = busy ? -1 : hw_fan_status_text(fresh, sizeof fresh);
    pthread_mutex_lock(&g_fan_text_mu);
    if (!busy) {
        g_fan_text_busy = 0;
        if (n > 0 && (size_t)n < sizeof fresh) {
            memcpy(g_fan_text, fresh, (size_t)n);
            g_fan_text_len = (size_t)n;
        }
    }
    len = g_fan_text_len;
    if (len < cap) memcpy(out, g_fan_text, len);
    pthread_mutex_unlock(&g_fan_text_mu);
    if (len >= cap) return -1;
    out[len] = '\0';
    return (int)len;
}

/* `extended` selects which sensors are read:
 *   0 = BASIC: CPU temp, SoC temp, CPU clock only. These are the calls
 *       proven safe on every console, and the only ones the Dashboard's
 *       5 s auto-poll is allowed to fire. Cached for 1 s.
 *   1 = EXTENDED: additionally read SoC power, CPU usage, fan duty and
 *       product shape. These are the newer / historically-risky Sony
 *       getters; they run ONLY here, behind the explicit "Read sensors"
 *       click, never on the auto-poll — so a wedge on an untested SKU is
 *       a recoverable, user-triggered event, not a tab-open disconnect.
 *       Read fresh every time (not cached). */
int hw_temps_get_text_ex(int flags, char *out, size_t out_cap,
                         size_t *out_written, const char **err_reason_out) {
    if (!out || out_cap < 256) {
        if (err_reason_out) *err_reason_out = "hw_temps_buffer_too_small";
        return -1;
    }
    hw_resolve_once();

    uint32_t power_mw = 0;
    int cpu_usage_pct = -1, fan_duty_pct = -1, product_shape = -1;
    const char *cpu_usage_src = NULL; /* the cpu_usage_src line: only when usage was asked for */
    /* The GPU (GFX) clock, reported as soc_clock_mhz; 0 = not read / unknown. */
    uint32_t gpu_clock_mhz = 0;
    mp1_clocks_t mp1;
    memset(&mp1, 0, sizeof mp1);
    cpum_clocks_t cpum;
    memset(&cpum, 0, sizeof cpum);
    cpum.state = CPUM_UNSUPPORTED;
    int clocks_busy = 0; /* 1: mp1's read has not come back; 2: the measuring one */

    /* ── Basic sensors (1 s cache; auto-poll-safe; no lock across the calls) ── */
    hw_temps_sample_t temps;
    int temps_from = hw_temps_flight_begin(&g_temps, mp1_real_now_ms(NULL), &temps);
    if (temps_from == HW_TEMPS_READ_NOW) {
        temps_read_basic(&temps);
        int64_t done_ms = mp1_real_now_ms(NULL);
        hw_temps_flight_end(&g_temps, done_ms, &temps);
        temps_log_abnormal(&temps, done_ms);
    } else if (temps_from == HW_TEMPS_STALE) {
        const char *stuck = hw_temps_flight_stall_once(&g_temps, mp1_real_now_ms(NULL));
        if (stuck) fprintf(stderr, "[hw_info] a sensor read has been inside %s for %u ms\n", stuck, (unsigned)temps.read_ms);
    }

    /* ── Extended sensors (on-demand only, read fresh, NEVER cached) ──
     * Reached only for an explicit "Read sensors" request (flags != 0);
     * the Dashboard auto-poll calls with flags=0 and never trips these.
     * Each getter is gated on its own HW_EXT_* bit so a firmware that
     * misbehaves on ONE can be served the rest by excluding just that bit.
     *
     * The long-standing "FW 9.60 Pro hangs on SoC power" was never the
     * firmware: we were handing the kernel a stack slot ~100 bytes too
     * small and it wrote over the caller's frame. See the ABI note by the
     * typedef. The gate stays because it is useful, not because this call
     * is known-bad. */
    if (flags) {
        /* SoC power draw: sum of the 8 rails, already in milliwatts. No
         * unit guessing — the old "is it W or mW?" heuristic existed only
         * because we were reading a rail's power packed against its voltage
         * and treating the pair as one scalar. */
        if ((flags & HW_EXT_POWER) && g_hw.soc_power) {
            _Alignas(16) unsigned char raw[HW_EXT_OUT_BYTES];
            memset(raw, 0, sizeof raw);
            if (hw_guard_call_out("sceKernelGetSocPowerConsumption", g_hw.soc_power, raw) == 0) {
                soc_power_sample_t soc_pw;
                memcpy(&soc_pw, raw, sizeof soc_pw);
                /* Total SoC draw is the sum of the rails. Each rail's triplet is
                 * zero when that rail reports nothing, so summing skips them for
                 * free. Range-check per rail so one implausible entry cannot
                 * inflate the total. */
                uint64_t total_mw = 0;
                for (int rail = 0; rail < SOC_POWER_RAILS; ++rail) {
                    uint32_t rail_mw = soc_pw.u32[rail * SOC_POWER_FIELDS];
                    if (rail_mw <= HW_POWER_RAIL_MAX_MW) {
                        total_mw += rail_mw;
                    }
                }
                if (total_mw > 0 && total_mw <= HW_POWER_TOTAL_MAX_MW) {
                    power_mw = (uint32_t)total_mw;
                }                                   /* else implausible -> 0 */
            }
        }

        /* CPU usage — average across the reported cores (0..100 %). The API
         * fills a per-core array and writes the core count; the array is far
         * larger than the 8 cores it should need, and we average only the
         * cores it says it filled. Each per-core value is range-checked so a
         * stray entry can't skew the mean. */
        if ((flags & HW_EXT_USAGE) && g_hw.cpu_usage) {
            int per_core[256];
            _Alignas(16) unsigned char count_out[HW_EXT_OUT_BYTES];
            int core_count = 0;
            volatile int rc = -1;
            memset(per_core, 0, sizeof per_core);
            memset(count_out, 0, sizeof count_out);
            HW_GUARD("sceKernelGetCpuUsageAll", rc = g_hw.cpu_usage(per_core, count_out));
            memcpy(&core_count, count_out, sizeof core_count);
            if (rc == 0 && core_count > 0 && core_count <= 16) {
                long sum = 0;
                int counted = 0;
                for (int i = 0; i < core_count; i++) {
                    if (per_core[i] >= 0 && per_core[i] <= 100) {
                        sum += per_core[i];
                        counted++;
                    }
                }
                if (counted > 0) cpu_usage_pct = (int)(sum / counted);
            }
            cpu_usage_src = cpu_usage_pct >= 0 ? "all" : "none";
        }

        /* CPU usage from the idle threads' run times, when the call above gave nothing (it never
         * has on a console we measured). Two snapshots CPUU_WINDOW_MS apart; switched off for the
         * session after a first read that fails: see cpu_usage.h. */
        if ((flags & HW_EXT_IDLE) && cpu_usage_pct < 0) {
            static _Atomic int said_state = 1; /* the last state logged; 1 = nothing logged yet */
            cpuu_result_t cu;
            if (g_hw.thread_times && g_hw.thread_name) {
                cpu_usage_read(&k_cpuu_ops, &cu);
            } else {
                memset(&cu, 0, sizeof cu);
                cu.state = CPUU_UNSUPPORTED;
                cu.avg_pct = -1;
            }
            if (cu.state == CPUU_OK && cu.avg_pct >= 0 && cu.avg_pct <= 100) {
                cpu_usage_pct = cu.avg_pct;
                cpu_usage_src = "idle";
            } else {
                cpu_usage_src = cu.state == CPUU_UNSUPPORTED ? "unsupported" : "none";
            }
            if (cu.state != CPUU_BUSY && atomic_exchange(&said_state, cu.state) != cu.state) {
                if (cu.state == CPUU_OK)
                    fprintf(stderr, "[hw_info] CPU usage from %d idle threads: %d%%\n", cu.cpus, cu.avg_pct);
                else
                    fprintf(stderr, "[hw_info] CPU usage from idle threads: %s%s\n",
                            cu.state == CPUU_UNSUPPORTED ? "off for this session" : "no answer this time",
                            g_hw.thread_times && g_hw.thread_name ? "" : " (getters not exported)");
            }
        }

        /* Current fan duty as a percentage. The controller reports it as
         * Q10 PWM (1024 = 100 %), not RPM: read it straight from
         * /dev/icc_fan (0xC0148F02, the ioctl sceKernelGetCurrentFanDuty
         * itself makes), and only when that fails from the Sony getter,
         * whose second argument is chassis info (`scratch`, generously
         * sized). The scale was once taken for 0..100 or 0..255, which
         * showed a 19 % fan as 76 %. */
        if (flags & HW_EXT_FAN) {
            int q10 = hw_fan_read_duty_q10();
            if (q10 < 0 && g_hw.fan_duty) {
                _Alignas(16) unsigned char duty_out[HW_EXT_OUT_BYTES];
                _Alignas(16) unsigned char scratch[HW_EXT_OUT_BYTES];
                uint16_t duty = 0;
                volatile int rc = -1;
                memset(duty_out, 0, sizeof duty_out);
                memset(scratch, 0, sizeof scratch);
                HW_GUARD("sceKernelGetCurrentFanDuty", rc = g_hw.fan_duty(duty_out, scratch));
                memcpy(&duty, duty_out, sizeof duty);
                if (rc == 0 && duty <= 1024u) q10 = duty;
            }
            if (q10 >= 0) fan_duty_pct = fan_duty_q10_pct((unsigned)q10);
        }

        /* GPU clock and the eight cores' clocks from the SMU (/dev/mp1).
         * Read-only, own lock, 2 s cache, and it stops for good after the
         * first refusal: see mp1_clock.h. Only for an explicit 'c'. */
        if (flags & HW_EXT_CLOCKS) {
            int mp1_began = hw_bg_read_begin(&g_mp1_bg, hw_bg_spawn);
            /* And the clock the system's cores really run at (cpu_measure.h). */
            int cpum_began = hw_bg_read_begin(&g_cpum_bg, hw_bg_spawn);
            int spent = mp1_began == 1 ? hw_bg_read_wait(&g_mp1_bg, HW_CLOCKS_WAIT_MS) : 0;
            if (cpum_began == 1) (void)hw_bg_read_wait(&g_cpum_bg, HW_CLOCKS_WAIT_MS - spent);
            mp1_bg_t m;
            if (hw_bg_read_take(&g_mp1_bg, &m)) {
                mp1 = m.c;
                if (m.rc == MP1_OK) gpu_clock_mhz = mp1.gpu_mhz;
            } else {
                clocks_busy |= 1;
                mp1.state = MP1_UNSUPPORTED;
            }
            if (!hw_bg_read_take(&g_cpum_bg, &cpum)) clocks_busy |= 2;
        }

        /* Basic product shape — a raw Sony enum that distinguishes hardware
         * families (standard / slim / Pro / devkit …). Reported raw; the
         * desktop maps the known codes to a label and otherwise shows the
         * number. The model string (sceKernelGetHwModelName, CFI-xxxx) is
         * still the primary identifier; this is a cross-check. */
        if ((flags & HW_EXT_SHAPE) && g_hw.product_shape) {
            _Alignas(16) unsigned char raw[HW_EXT_OUT_BYTES];
            memset(raw, 0, sizeof raw);
            if (hw_guard_call_out("sceKernelGetBasicProductShape", g_hw.product_shape, raw) == 0)
                memcpy(&product_shape, raw, sizeof product_shape);
        }
    }

    int n = snprintf(out, out_cap,
        "cpu_temp=%d\n"
        "soc_temp=%d\n"
        "m2_temp=%d\n"
        "cpu_freq_mhz=%ld\n"
        "soc_clock_mhz=%u\n"
        "soc_power_mw=%u\n"
        "cpu_usage_pct=%d\n"
        "fan_duty_pct=%d\n"
        "product_shape=%d\n"
        "cpu_temp_rc=%s\n"
        "soc_temp_rc=%s\n"
        "read_ms=%u\n"
        "stale=%d\n"
        "%s%s%s",
        temps.cpu_temp, temps.soc_temp, temps.m2_temp, temps.cpu_freq_mhz, (unsigned)gpu_clock_mhz, power_mw,
        cpu_usage_pct, fan_duty_pct, product_shape,
        temps.cpu_temp_rc, temps.soc_temp_rc, (unsigned)temps.read_ms, temps_from == HW_TEMPS_STALE ? 1 : 0,
        cpu_usage_src ? "cpu_usage_src=" : "", cpu_usage_src ? cpu_usage_src : "", cpu_usage_src ? "\n" : "");
    if (n < 0 || (size_t)n >= out_cap) {
        if (err_reason_out) *err_reason_out = "hw_temps_format_failed";
        return -1;
    }
    /* The clock lines, only when they were asked for (an older desktop never sees them). */
    if (flags & HW_EXT_CLOCKS) {
        int c = mp1_clocks_format(&mp1, (flags & HW_EXT_DEBUG) != 0, out + n, out_cap - (size_t)n);
        if (c < 0 || (size_t)c >= out_cap - (size_t)n) {
            if (err_reason_out) *err_reason_out = "hw_temps_format_failed";
            return -1;
        }
        n += c;
        c = cpu_measure_format(&cpum, out + n, out_cap - (size_t)n);
        if (c < 0 || (size_t)c >= out_cap - (size_t)n) {
            if (err_reason_out) *err_reason_out = "hw_temps_format_failed";
            return -1;
        }
        n += c;
        c = snprintf(out + n, out_cap - (size_t)n, "mp1_busy=%d\nmeasure_busy=%d\n",
                     (clocks_busy & 1) != 0, (clocks_busy & 2) != 0);
        if (c < 0 || (size_t)c >= out_cap - (size_t)n) {
            if (err_reason_out) *err_reason_out = "hw_temps_format_failed";
            return -1;
        }
        n += c;
    }
    /* The fan's state: the target held now, the console's own, the guard, the 28-byte profile. */
    int f = hw_fan_status_text_shared(out + n, out_cap - (size_t)n);
    if (f < 0 || (size_t)f >= out_cap - (size_t)n) {
        if (err_reason_out) *err_reason_out = "hw_temps_format_failed";
        return -1;
    }
    n += f;
    if (out_written) *out_written = (size_t)n;
    return 0;
}

/* ── HW_POWER: uptime via kern.boottime (no Sony APIs) ──────────── */

int hw_power_get_text(char *out, size_t out_cap, size_t *out_written,
                      const char **err_reason_out) {
    if (!out || out_cap < 128) {
        if (err_reason_out) *err_reason_out = "hw_power_buffer_too_small";
        return -1;
    }
    struct timeval boottime;
    size_t bt_len = sizeof(boottime);
    uint64_t uptime_sec = 0;
    uint64_t boot_time_sec = 0;
    if (sysctlbyname("kern.boottime", &boottime, &bt_len, NULL, 0) == 0 &&
        boottime.tv_sec > 0) {
        /* When the console booted, on its own clock: compared with file times on the console
         * (a file older than the boot is left over from an earlier one). */
        boot_time_sec = (uint64_t)boottime.tv_sec;
        struct timeval nowtv;
        gettimeofday(&nowtv, NULL);
        if (nowtv.tv_sec > boottime.tv_sec) {
            uptime_sec = (uint64_t)(nowtv.tv_sec - boottime.tv_sec);
        }
    }
    uint64_t hours   = uptime_sec / 3600;
    uint64_t minutes = (uptime_sec % 3600) / 60;

    /* System load average (1, 5, 15 min) via getloadavg — added to
     * the SDK's libc in the 2026-05 ps5-payload-dev/sdk update. Same
     * shape as BSD/Linux: 0.00 = idle, 1.00 per logical core = fully
     * loaded. Returns -1 on failure; we report `-1.00` so the
     * desktop can distinguish "unavailable" from "0.00 idle".
     *
     * We scale to centi-units (× 100) in the wire format because the
     * key=value parser on the engine side is integer-only — the
     * existing field family (operating_time_*, boot_count) is all
     * %llu. Engine divides by 100 for display. */
    double la[3] = { -1.0, -1.0, -1.0 };
    int la_count = getloadavg(la, 3);
    long la_1m  = la_count > 0 ? (long)(la[0] * 100.0) : -100;
    long la_5m  = la_count > 1 ? (long)(la[1] * 100.0) : -100;
    long la_15m = la_count > 2 ? (long)(la[2] * 100.0) : -100;

    int n = snprintf(out, out_cap,
        "operating_time_sec=%llu\n"
        "operating_time_hours=%llu\n"
        "operating_time_minutes=%llu\n"
        "boot_time_sec=%llu\n"
        "boot_count=0\n"
        "power_consumption_mw=0\n"
        "load_avg_1m_centi=%ld\n"
        "load_avg_5m_centi=%ld\n"
        "load_avg_15m_centi=%ld\n"
        "power_phase=%d\n"
        "wakes=%u\n",
        (unsigned long long)uptime_sec,
        (unsigned long long)hours,
        (unsigned long long)minutes,
        (unsigned long long)boot_time_sec,
        la_1m, la_5m, la_15m,
        /* Where the console is in a rest/wake cycle (power_phase.h: 0 normal, 1 going down, 2 the
         * minute after a wake): the engine holds work that kills or starts processes (the elfldr
         * swap) until it is 0. */
        power_phase_current(),
        /* wakes from rest this helper has lived through */
        power_phase_wakes());
    if (n < 0 || (size_t)n >= out_cap) {
        if (err_reason_out) *err_reason_out = "hw_power_format_failed";
        return -1;
    }
    if (out_written) *out_written = (size_t)n;
    return 0;
}

/* ── HW_STORAGE: the internal drive as its filesystem counts it ──
 *
 *   Total = /user total + /system_data total + /system_ex total
 *   Free  = /user bavail + /system_data bavail + /system_ex bavail
 *   Used  = Total - Free
 *
 * `bavail` is what the kernel offers a writer; `bfree` is the raw free count. The difference
 * (reported as reserved) is space the filesystem holds back: it is part of `used`, and is never
 * taken off `free` a second time.
 *
 * These are statfs counters and nothing else. They are NOT the figures of the PS5's own
 * Settings > Storage screen (#944): on a 2 TB Pro this reported /user 1.995 TB with 175.5 GB
 * free while that screen showed 71.35 GB free of 1.89 TB. How Sony counts is not known here.
 * An earlier note in this place said the two matched to a few GB; they do not.
 *
 * Each statfs failure is non-fatal — the missing partition just
 * contributes zero. /system_ex may not be mounted on some firmware
 * variants and that's fine; the user still gets a /user-only
 * total which is the bulk of the storage anyway. */
#include <sys/mount.h>

static void storage_read_part(const char *path,
                               uint64_t *total_out, uint64_t *bfree_out,
                               uint64_t *bavail_out) {
    *total_out = *bfree_out = *bavail_out = 0;
    struct statfs sf;
    if (statfs(path, &sf) != 0) return;
    uint64_t bs = (uint64_t)sf.f_bsize;
    *total_out  = (uint64_t)sf.f_blocks * bs;
    *bfree_out  = (uint64_t)sf.f_bfree  * bs;
    /* f_bavail goes to zero and below once the filesystem is written
     * into its reserve (FreeBSD reports it as a signed 64; bfree -
     * bavail = reserved). That is no room left (statvfs_avail.h). It
     * used to read as bfree here, which showed the whole reserve as
     * free space and the reserve itself as 0. */
    *bavail_out = statvfs_avail_blocks_to_bytes((uint64_t)sf.f_bavail, bs);
}

int hw_storage_get_text(char *out, size_t out_cap, size_t *out_written,
                         const char **err_reason_out) {
    if (!out || out_cap < 256) {
        if (err_reason_out) *err_reason_out = "hw_storage_buffer_too_small";
        return -1;
    }

    uint64_t u_total = 0, u_bfree = 0, u_bavail = 0;
    storage_read_part("/user", &u_total, &u_bfree, &u_bavail);
    /* Reserved = bfree - bavail (what the filesystem holds back). Kept
     * for the reserved_bytes fields below; it is NOT shaved off total:
     * used_bytes = total - bavail already counts it as used (see the
     * header comment). */
    uint64_t u_reserved = (u_bfree > u_bavail) ? (u_bfree - u_bavail) : 0;

    uint64_t sd_total = 0, sd_bfree = 0, sd_bavail = 0;
    storage_read_part("/system_data", &sd_total, &sd_bfree, &sd_bavail);

    uint64_t sx_total = 0, sx_bfree = 0, sx_bavail = 0;
    storage_read_part("/system_ex", &sx_total, &sx_bfree, &sx_bavail);

    uint64_t total_bytes = u_total + sd_total + sx_total;
    uint64_t free_bytes  = u_bavail + sd_bavail + sx_bavail;
    uint64_t used_bytes  = (total_bytes > free_bytes) ? (total_bytes - free_bytes) : 0;

    int n = snprintf(out, out_cap,
        "total_bytes=%llu\n"
        "free_bytes=%llu\n"
        "used_bytes=%llu\n"
        "reserved_bytes=%llu\n"
        "user_total_bytes=%llu\n"
        "user_free_bytes=%llu\n"
        "user_reserved_bytes=%llu\n"
        "system_data_total_bytes=%llu\n"
        "system_data_free_bytes=%llu\n"
        "system_ex_total_bytes=%llu\n"
        "system_ex_free_bytes=%llu\n",
        (unsigned long long)total_bytes,
        (unsigned long long)free_bytes,
        (unsigned long long)used_bytes,
        (unsigned long long)u_reserved,
        (unsigned long long)u_total,
        (unsigned long long)u_bavail,
        (unsigned long long)u_reserved,
        (unsigned long long)sd_total,
        (unsigned long long)sd_bavail,
        (unsigned long long)sx_total,
        (unsigned long long)sx_bavail);
    if (n < 0 || (size_t)n >= out_cap) {
        if (err_reason_out) *err_reason_out = "hw_storage_format_failed";
        return -1;
    }
    if (out_written) *out_written = (size_t)n;
    return 0;
}

/* ── Fan guard (keeps a pinned target in place) ───────────────────
 *
 * State:
 *   g_pinned_threshold_c — the target to keep. 0 means "nothing
 *     pinned"; the watcher then does no ioctl at all, so a payload
 *     that never sets the fan stays at zero cost.
 *   g_fan_guard — restores counted, consecutive failed writes, and
 *     whether it gave up (fan_servo.h). Guarded by g_fan_set_mtx.
 *   g_fan_watcher_started — guard for one-shot lazy launch. We use
 *     atomic_exchange so the second concurrent caller sees the prior
 *     "1" return value and bails before pthread_create runs again.
 *
 * Why lazy-start instead of starting from runtime_init: most ps5upload
 * sessions never touch the fan (the user only sent files), so paying
 * for an idle pthread on every payload boot would be wasted work. First
 * successful fan set wakes the watcher; once armed it stays for the
 * payload's lifetime (detached, no join). */
static atomic_int g_pinned_threshold_c   = 0;
static atomic_int g_fan_watcher_started  = 0;
/* Watcher tick in seconds (user-configurable, persisted). Loaded
 * from fan_reapply.conf at boot, defaults to FAN_REAPPLY_DEFAULT_SEC.
 * The watcher thread reads this every cycle so a runtime change takes
 * effect on the next tick without restarting the thread. */
static atomic_int g_fan_reapply_sec = FAN_REAPPLY_DEFAULT_SEC;
static fan_guard_t g_fan_guard = FAN_GUARD_INIT;
/* The first write whose read-back differed outside byte 5 is logged; later ones are not. */
static int g_fan_mismatch_logged = 0;
/* Serializes every write to the controller (user set, restore, the
 * watcher's put-back) with the pin and the guard state.
 *
 * Two concurrent callers setting different thresholds could
 * otherwise interleave: A writes 50 → kernel state = 50;
 * B writes 70 → kernel state = 70; B pins 70 → atomic = 70;
 * A pins 50 → atomic = 50. Now the watcher drives the kernel back
 * to 50 even though B was the most-recent caller. And a watcher
 * tick that read the pin just before a restore could write our
 * value back over the console's own. Holding this mutex across the
 * whole sequence forces last-writer-wins consistency. */
static pthread_mutex_t g_fan_set_mtx = PTHREAD_MUTEX_INITIALIZER;

int hw_fan_pinned_threshold(void) {
    return atomic_load(&g_pinned_threshold_c);
}

void hw_fan_pin_threshold(uint8_t threshold_c) {
    if (threshold_c < HW_FAN_THRESHOLD_MIN) threshold_c = HW_FAN_THRESHOLD_MIN;
    if (threshold_c > HW_FAN_THRESHOLD_MAX) threshold_c = HW_FAN_THRESHOLD_MAX;
    atomic_store(&g_pinned_threshold_c, (int)threshold_c);
}

/* ── Persistence ──────────────────────────────────────────────────
 *
 * The pinned threshold is saved to a one-line file at
 * /data/ps5upload/fan_threshold.conf so it survives payload redeploy
 * and console reboot. Loaded once at boot from `hw_fan_load_persisted`
 * (called by main after runtime_ensure_directories). Saved on every
 * successful set inside `hw_fan_set_threshold`.
 *
 * File format is "v2 " and a decimal integer (the °C threshold). We
 * intentionally use a trivial format — no JSON, no key=value — so
 * the file is easy to inspect/edit via FTP and can't be corrupted
 * by a half-written JSON parser. */

#define FAN_PERSIST_PATH PS5UPLOAD2_RUNTIME_ROOT "/fan_threshold.conf"
#define FAN_REAPPLY_PERSIST_PATH PS5UPLOAD2_RUNTIME_ROOT "/fan_reapply.conf"

/* Returns the persisted threshold, or 0 if no valid file exists.
 * The caller (main) treats 0 as "nothing to restore". */
int hw_fan_load_persisted(void) {
    FILE *fp = fopen(FAN_PERSIST_PATH, "r");
    if (!fp) return 0;

    /* "v2 <C>" since #354. A file without the tag was written by a build that pinned a fan
     * curve's FIRST point as the turbo threshold (fans at 100 % from ~50 C); it cannot be told
     * apart from a deliberate threshold, so it is ignored once and the console runs stock until
     * the user sets a threshold or a curve again. */
    int val = 0;
    int matched = fscanf(fp, "v2 %d", &val);
    fclose(fp);

    if (matched != 1 || val < HW_FAN_THRESHOLD_MIN || val > HW_FAN_THRESHOLD_MAX) {
        /* Stale/corrupt file — treat as unset. Don't delete it here
         * (avoids a surprising side-effect from a read-only API);
         * the next successful set will overwrite it cleanly. */
        return 0;
    }
    return val;
}

/* Saves the threshold to the persist file. Best-effort: a write
 * failure (e.g., /data/ps5upload doesn't exist yet on a brand-new
 * console) is silently ignored — the in-memory pin still works for
 * this session, and the next successful set will retry the write. */
static void hw_fan_save_persisted(uint8_t threshold_c) {
    /* Through a sibling temp and a rename: fopen("w") emptied the file first, so on a full drive
     * the saved threshold was lost and the fan setting did not come back after a restart. */
    char text[32];
    int n = snprintf(text, sizeof text, "v2 %u\n", (unsigned)threshold_c);
    if (n > 0) (void)atomic_file_write(FAN_PERSIST_PATH, FAN_PERSIST_PATH ".tmp", text, (size_t)n, 0644);
}

/* ── Watcher tick persistence ──────────────────────────────────────
 *
 * Same trivial one-line-file format as the threshold, tagged "v3". Loaded
 * once at boot from hw_fan_load_reapply_interval (called by main
 * alongside hw_fan_load_persisted, which then saves it back through
 * hw_fan_set_reapply_interval, so an old file is rewritten as v3 once).
 * The 15 s builds wrote a bare number their own loader never accepted;
 * fan_reapply_parse moves that 15 to the 2 s default. */

int hw_fan_load_reapply_interval(void) {
    char text[32] = {0};
    FILE *fp = fopen(FAN_REAPPLY_PERSIST_PATH, "r");
    if (!fp) return FAN_REAPPLY_DEFAULT_SEC;
    size_t n = fread(text, 1, sizeof text - 1, fp);
    fclose(fp);
    text[n] = '\0';
    return fan_reapply_parse(text, FAN_REAPPLY_DEFAULT_SEC, FAN_REAPPLY_MIN_SEC, FAN_REAPPLY_MAX_SEC);
}

static void hw_fan_save_reapply_interval(int seconds) {
    char text[32];
    int n = snprintf(text, sizeof text, "v3 %d\n", seconds);
    if (n > 0)
        (void)atomic_file_write(FAN_REAPPLY_PERSIST_PATH, FAN_REAPPLY_PERSIST_PATH ".tmp", text, (size_t)n, 0644);
}

int hw_fan_reapply_interval(void) {
    return atomic_load(&g_fan_reapply_sec);
}

void hw_fan_set_reapply_interval(int seconds) {
    if (seconds < FAN_REAPPLY_MIN_SEC) seconds = FAN_REAPPLY_MIN_SEC;
    if (seconds > FAN_REAPPLY_MAX_SEC) seconds = FAN_REAPPLY_MAX_SEC;
    atomic_store(&g_fan_reapply_sec, seconds);
    hw_fan_save_reapply_interval(seconds);
}

/* ── The controller: read and write the whole 28-byte profile ──── */

static int hw_fan_ioctl(void *ctx, unsigned long req, uint8_t *buf) {
    return ioctl(*(int *)ctx, req, buf);
}

/* The 28-byte profile (selector 0) into obj: 0, or -1. */
static int hw_fan_read_servo(uint8_t obj[FAN_SERVO_LEN]) {
    int fd = open(ICC_FAN_DEVICE_NODE, O_RDONLY);
    if (fd < 0) return -1;
    int rc = fan_servo_get(hw_fan_ioctl, &fd, obj);
    close(fd);
    return rc;
}

static int64_t hw_fan_mono_s(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec;
}

/* Write target `c` the safe way (fan_servo_set_target). Caller holds g_fan_set_mtx. 0, or -1
 * with *why (may be NULL): "icc_fan_open_failed", "icc_fan_read_failed" (nothing written),
 * "icc_fan_ioctl_failed", "icc_fan_verify_failed", "icc_fan_not_applied". */
static int hw_fan_write_locked(uint8_t c, const char **why) {
    uint8_t before[FAN_SERVO_LEN], after[FAN_SERVO_LEN];
    int others = 0;
    int fd = open(ICC_FAN_DEVICE_NODE, O_RDONLY);
    if (fd < 0) {
        if (why) *why = "icc_fan_open_failed";
        return -1;
    }
    int rc = fan_servo_set_target(hw_fan_ioctl, &fd, c, before, after, &others);
    close(fd);
    if (others && !g_fan_mismatch_logged) {
        /* Not a failure (the controller owns those bytes), but worth one line: it is the evidence
         * for whether anything besides the target moves. */
        char a[2 * FAN_SERVO_LEN + 1], b[2 * FAN_SERVO_LEN + 1];
        g_fan_mismatch_logged = 1;
        fan_servo_hex(before, b);
        fan_servo_hex(after, a);
        fprintf(stderr, "fan: profile changed beyond the target (set %u C): before %s after %s\n", (unsigned)c, b, a);
    }
    switch (rc) {
    case FAN_SERVO_OK: return 0;
    case FAN_SERVO_E_GET: if (why) *why = "icc_fan_read_failed"; break;
    case FAN_SERVO_E_SET: if (why) *why = "icc_fan_ioctl_failed"; break;
    case FAN_SERVO_E_VERIFY: if (why) *why = "icc_fan_verify_failed"; break;
    default: if (why) *why = "icc_fan_not_applied"; break;
    }
    return -1;
}

/* ── What the console is using, and what it used before us ─────────
 *
 * The controller can be read back. That gives two things the feature never had: proof that a
 * write took, and the firmware's own value, so "restore" can mean the console's default and
 * not another number of ours. The default is NOT 60 C as this code long assumed: it read 91 C
 * on both FW 13.60 consoles measured (another board's table is known to use 69), so every
 * threshold and curve we applied (capped at 60 to 80) ran the fans harder than stock with no
 * way back (#400). */

#define FAN_STOCK_PERSIST_PATH PS5UPLOAD2_RUNTIME_ROOT "/fan_stock.conf"

static atomic_int g_fan_stock_c = 0;

int hw_fan_read_target(void) {
    uint8_t st[FAN_SERVO_LEN];
    if (hw_fan_read_servo(st) != 0) return -1;
    return (int)st[FAN_SERVO_TARGET];
}

static int hw_fan_stock_file(int *ours) {
    char text[32];
    FILE *fp = fopen(FAN_STOCK_PERSIST_PATH, "r");
    size_t n = fp ? fread(text, 1, sizeof text - 1, fp) : 0;
    if (fp) fclose(fp);
    text[n] = 0;
    return fan_stock_parse(text, ours);
}

/* The value of ours the controller may hold: the pin, the one saved, or one given up without a
 * restart since (hw_fan_restore_stock). 0 = none. */
static int hw_fan_ours(void) {
    int ours = atomic_load(&g_pinned_threshold_c);
    if (!ours) ours = hw_fan_load_persisted();
    if (!ours) (void)hw_fan_stock_file(&ours);
    return ours;
}

int hw_fan_stock_target(void) {
    int v = atomic_load(&g_fan_stock_c), ours;
    if (v) return v;
    v = hw_fan_stock_file(&ours);
    if (v) atomic_store(&g_fan_stock_c, v);
    return v;
}

int hw_fan_is_stock_reading(int current_c, int ours_c) {
    return current_c >= FAN_TARGET_SANE_MIN && current_c <= FAN_TARGET_SANE_MAX &&
           (ours_c <= 0 || current_c != ours_c);
}

/* Remember the console's own value the first time it is seen: whatever the controller holds
 * that we did not put there. `ours_c` is the value this helper last applied or has on file
 * (0 = none); a reading equal to it is ours and says nothing about the firmware. */
static void hw_fan_note_stock(int ours_c) {
    if (hw_fan_stock_target()) return;
    int cur = hw_fan_read_target();
    if (!hw_fan_is_stock_reading(cur, ours_c)) return;
    atomic_store(&g_fan_stock_c, cur);
    FILE *fp = state_file_fopen(FAN_STOCK_PERSIST_PATH, "w", STATE_FILE_MODE);
    if (!fp) return;
    fprintf(fp, "v1 %d\n", cur);
    fclose(fp);
}

/* One watcher tick: GET, and SET only when the system put another target in. */
static void hw_fan_watch_tick(void) {
    /* No fan ioctl while the console goes to rest or in the minute after a wake (power_phase.h): the
     * fan controller is being powered down or brought back then, and after a wake the console sets
     * its own target first. The pin stays; the first settled tick puts it back. */
    static int held_logged;
    if (power_phase_quiet()) {
        if (!held_logged && atomic_load(&g_pinned_threshold_c) > 0)
            fprintf(stderr, "fan: re-apply held while the console goes to rest or settles after a wake\n");
        held_logged = 1;
        return;
    }
    held_logged = 0;
    pthread_mutex_lock(&g_fan_set_mtx);
    int pinned = atomic_load(&g_pinned_threshold_c);
    if (pinned < HW_FAN_THRESHOLD_MIN || pinned > HW_FAN_THRESHOLD_MAX || g_fan_guard.failing) {
        /* No pin (or a sentinel), or the guard gave up: no ioctl at all. */
        pthread_mutex_unlock(&g_fan_set_mtx);
        return;
    }
    /* A failed read skips the tick (the device is briefly busy around launch transitions); it
     * never turns into a blind write. */
    int cur = hw_fan_read_target();
    if (fan_watch_decide(&g_fan_guard, pinned, cur) == FAN_WATCH_RESTORE) {
        const char *why = NULL;
        int ok = hw_fan_write_locked((uint8_t)pinned, &why) == 0;
        fan_guard_note(&g_fan_guard, ok, hw_fan_mono_s());
        if (ok) {
            printf("fan: target %d C put back (the system had set %d C)\n", pinned, cur);
        } else if (g_fan_guard.failing) {
            fprintf(stderr, "fan: %d writes in a row failed (%s); leaving the console's own control in charge\n",
                    FAN_GUARD_MAX_FAILS, why ? why : "unknown");
        }
    }
    pthread_mutex_unlock(&g_fan_set_mtx);
}

static void *hw_fan_watcher_thread_fn(void *arg) {
    (void)arg;
    /* Best-effort thread name for ps/top output; ignored if the
     * syscall isn't available. SYS_thr_set_name is FreeBSD-specific. */
    proc_name_set_self("ps5upload-fan");

    for (;;) {
        /* Sleep in 1 s chunks rather than one long sleep so a future
         * shutdown signal could break out cheaply if we ever add one.
         * Read the interval each iteration so a runtime change via
         * hw_fan_set_reapply_interval() takes effect on the next cycle. */
        int interval = atomic_load(&g_fan_reapply_sec);
        if (interval < FAN_REAPPLY_MIN_SEC) interval = FAN_REAPPLY_MIN_SEC;
        if (interval > FAN_REAPPLY_MAX_SEC) interval = FAN_REAPPLY_MAX_SEC;
        for (int i = 0; i < interval; i++) sleep(1);
        hw_fan_watch_tick();
    }
    return NULL;
}

/* Lazy idempotent start. atomic_exchange returns the prior value, so
 * the first caller sees 0 (and launches), every subsequent caller
 * sees 1 (and returns without touching pthread). */
static void hw_fan_watcher_start_once(void) {
    if (atomic_exchange(&g_fan_watcher_started, 1)) return;

    pthread_t thread;
    pthread_attr_t attr;
    if (pthread_attr_init(&attr) != 0) {
        /* Roll the "started" flag back so a future call can retry. */
        atomic_store(&g_fan_watcher_started, 0);
        return;
    }
    /* Detached — we never join. Avoids leaking a joinable thread
     * handle on shutdown paths that don't pthread_join. */
    (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&thread, &attr, hw_fan_watcher_thread_fn, NULL) != 0) {
        /* Same rollback as the attr_init failure above so we can retry. */
        atomic_store(&g_fan_watcher_started, 0);
    }
    pthread_attr_destroy(&attr);
}

int hw_fan_set_threshold(uint8_t threshold_c, const char **err_reason_out) {
    /* Clamp. Intentionally silent — the client UI also clamps, but
     * we enforce here so a malicious/buggy caller can't bypass it by
     * talking to the payload directly. Out-of-range values get pulled to the
     * nearest safe bound rather than rejected, so the user still gets
     * a working outcome. */
    if (threshold_c < HW_FAN_THRESHOLD_MIN) threshold_c = HW_FAN_THRESHOLD_MIN;
    if (threshold_c > HW_FAN_THRESHOLD_MAX) threshold_c = HW_FAN_THRESHOLD_MAX;

    /* Serialize so two concurrent callers can't end up with the
     * kernel-state and the pin-atomic carrying different values
     * (which would cause the watcher to drive the kernel back to
     * whichever caller pinned last regardless of which write
     * landed last). See g_fan_set_mtx comment for the race. */
    pthread_mutex_lock(&g_fan_set_mtx);

    /* Before the first write of this helper's life: what is in the controller now is the
     * console's own value unless it is the one we have on file from an earlier run. */
    hw_fan_note_stock(hw_fan_ours());
    /* Never quieter than the console's own setting (a board whose own target is 69 must not get
     * 85 from us). */
    const char *refusal = fan_target_refusal(threshold_c, hw_fan_stock_target());
    if (refusal) {
        pthread_mutex_unlock(&g_fan_set_mtx);
        if (err_reason_out) *err_reason_out = refusal;
        return -1;
    }

    /* GET, change the target, SET, GET again: a write the controller accepted but did not
     * take is a failure, and a failed first GET writes nothing. */
    const char *why = NULL;
    if (hw_fan_write_locked(threshold_c, &why) != 0) {
        pthread_mutex_unlock(&g_fan_set_mtx);
        if (err_reason_out) *err_reason_out = why;
        return -1;
    }

    /* On success, pin the value and arm the watcher. Order matters:
     * pin first, then start. If we started first and the thread
     * happened to tick before atomic_store landed, it would see the
     * still-zero pin and skip a cycle. A set the user asked for also
     * lets a guard that gave up write again.
     *
     * Persist to disk after pinning so a payload redeploy or console
     * reboot restores the same threshold automatically (matches
     * elf-arsenal's config_save() call after a successful fan set). */
    hw_fan_pin_threshold(threshold_c);
    hw_fan_save_persisted(threshold_c);
    fan_guard_clear(&g_fan_guard);
    pthread_mutex_unlock(&g_fan_set_mtx);
    hw_fan_watcher_start_once();
    return 0;
}

int hw_fan_restore_stock(const char **err_reason_out) {
    pthread_mutex_lock(&g_fan_set_mtx);
    fan_guard_clear(&g_fan_guard);
    int stock = hw_fan_stock_target();
    if (!stock) {
        /* Nothing of ours is in force and nothing was ever recorded: the controller already
         * holds the console's own value. */
        int ours = hw_fan_ours();
        if (!ours) {
            pthread_mutex_unlock(&g_fan_set_mtx);
            return 0;
        }
        /* Ours is in force but the console's value was never seen (set by a build that did
         * not record it, and no restart since). Stop overriding it: the console goes back to
         * its own value the next time it restarts or switches fan pattern (a game starting or
         * closing), which is the honest answer. */
        atomic_store(&g_pinned_threshold_c, 0);
        (void)unlink(FAN_PERSIST_PATH);
        FILE *fp = state_file_fopen(FAN_STOCK_PERSIST_PATH, "w", STATE_FILE_MODE);
        if (fp) {
            fprintf(fp, "ours %d\n", ours);
            fclose(fp);
        }
        pthread_mutex_unlock(&g_fan_set_mtx);
        if (err_reason_out) *err_reason_out = "fan_restore_needs_restart";
        return -1;
    }
    /* Stop re-applying first; the watcher takes this mutex, so it cannot put our value back
     * behind the restore either way. */
    atomic_store(&g_pinned_threshold_c, 0);
    (void)unlink(FAN_PERSIST_PATH);
    const char *why = NULL;
    int rc = hw_fan_write_locked((uint8_t)stock, &why);
    pthread_mutex_unlock(&g_fan_set_mtx);
    if (rc != 0) {
        if (err_reason_out) *err_reason_out = why;
        return -1;
    }
    return 0;
}

/* ── Fan readouts for HW_TEMPS ─────────────────────────────────── */

int hw_fan_read_duty_q10(void) {
    uint8_t b[FAN_DUTY_LEN] = {0};
    uint16_t duty;
    int fd = open(ICC_FAN_DEVICE_NODE, O_RDONLY);
    if (fd < 0) return -1;
    int rc = ioctl(fd, FAN_DUTY_IOCTL_GET, b);
    close(fd);
    if (rc != 0) return -1;
    memcpy(&duty, b + 2, sizeof duty);
    return duty <= 1024u ? (int)duty : -1;
}

/* 8F09's filtered temperature in tenths of a C, -1 when unreadable or out of 20..110. */
static int hw_fan_read_filtered_tenths(void) {
    uint8_t b[FAN_EXT_LEN] = {0};
    int fd = open(ICC_FAN_DEVICE_NODE, O_RDONLY);
    if (fd < 0) return -1;
    int rc = ioctl(fd, FAN_EXT_IOCTL_GET, b);
    close(fd);
    return rc == 0 ? fan_ext_filtered_tenths(b) : -1;
}

int hw_fan_status_text(char *out, size_t cap) {
    uint8_t servo[FAN_SERVO_LEN];
    char hex[2 * FAN_SERVO_LEN + 1] = "";
    char filtered[16];
    int target = -1;
    if (hw_fan_read_servo(servo) == 0) {
        target = servo[FAN_SERVO_TARGET];
        fan_servo_hex(servo, hex);
    }
    int tenths = hw_fan_read_filtered_tenths();
    if (tenths >= 0) snprintf(filtered, sizeof filtered, "%d.%d", tenths / 10, tenths % 10);
    else snprintf(filtered, sizeof filtered, "-1");

    pthread_mutex_lock(&g_fan_set_mtx);
    int pinned = atomic_load(&g_pinned_threshold_c);
    unsigned restores = (unsigned)g_fan_guard.restores;
    long ago = fan_guard_last_ago(&g_fan_guard, hw_fan_mono_s());
    const char *guard = fan_guard_name(&g_fan_guard, pinned);
    pthread_mutex_unlock(&g_fan_set_mtx);

    return snprintf(out, cap,
        "fan_pinned_c=%d\n"
        "fan_target_c=%d\n"
        "fan_stock_c=%d\n"
        "fan_min_c=%d\n"
        "fan_max_c=%d\n"
        "fan_restores=%u\n"
        "fan_last_restore_s=%ld\n"
        "fan_guard=%s\n"
        "fan_filtered_c=%s\n"
        "fan_servo=%s\n",
        pinned, target, hw_fan_stock_target(), HW_FAN_THRESHOLD_MIN, HW_FAN_THRESHOLD_MAX,
        restores, ago, guard, filtered, hex);
}
