/*
 * cheats.c — cheat engine for applying byte-stream memory patches to
 * running PS5 games.
 *
 * Architecture:
 *   - Three file formats: JSON (native), SHN (XML trainer), MC4 (base64 over
 *     AES-256-CBC, decrypting to the same XML as SHN). All parsed into a
 *     common in-memory representation.
 *   - Memory reads/writes through the game's physical pages (page-table
 *     walk + kernel direct map), applied all-or-nothing per cheat. See
 *     "Game memory access" below for why not ptrace + kernel_mprotect.
 *   - A background watcher thread applies "patches" (always-on) + the
 *     switched-on cheats to the running game once it is ready for them,
 *     then keeps them applied (cheats_session.h, #627). It hears each game
 *     launch (a kqueue on SceSysCore) and tries every few ms in the game's
 *     first minute, so start-time patches land before the game reads them;
 *     otherwise it runs every 3 s ("Game launches" below).
 *   - Toggle state persisted to sidecar JSON files so it survives payload
 *     redeploy.
 *
 * Ported from elf-arsenal/src/cheats.c, adapted to ps5upload's
 * management protocol. elf-arsenal (https://git.etawen.dev/soniciso/elf-arsenal,
 * soniciso and contributors) is GPL-3.0-or-later per its README; this file is
 * part of ps5upload, GPL-3.0-or-later.
 */

#include "appinfo_version.h"
#include "atomic_file.h"
#include "cheats.h"
#include "cheats_list.h"
#include "cheats_json.h"
#include "cheats_jbuf.h"
#include "cheats_xml_attr.h"
#include "notif.h"

#include <ps5/kernel.h>

#include <ctype.h>
#include <stddef.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/event.h>
#include <sys/sysctl.h>
#include <time.h>
#include <unistd.h>

#include "notif.h"
#include "proc_list.h"
#include "aes.h" /* tiny-AES, vendored — MC4 cheat decryption */
#include "xml_encoding.h" /* UTF-16 → UTF-8 for SHN/MC4 trainer XML (#317) */
#include "cheats_plan.h"
#include "cheats_guard.h"
#include "cheats_session.h"
#include "cheats_remove.h"
#include "game_patch.h" /* PS-Game-Patch XML game patches (#527) */
#include "content_db.h"
#include "fw_spoof.h"
#include "kernel_rw_lock.h"
#include "power_phase.h"

#include <ps5/mdbg.h>

/* The SDK's kernel reads below share one kernel-R/W window with every other kernel access in the
 * payload, the dumper's pager swap included: each runs inside kernel_rw_lock (kernel_rw_lock.h). */
static intptr_t locked_mapbase(pid_t pid, uint32_t handle) {
    intptr_t v;
    pthread_mutex_lock(&kernel_rw_lock);
    v = kernel_dynlib_mapbase_addr(pid, handle);
    pthread_mutex_unlock(&kernel_rw_lock);
    return v;
}

static int locked_dynlib_handle(pid_t pid, const char *name, uint32_t *handle) {
    int rc;
    pthread_mutex_lock(&kernel_rw_lock);
    rc = kernel_dynlib_handle(pid, name, handle);
    pthread_mutex_unlock(&kernel_rw_lock);
    return rc;
}

/* Defined by the payload's own build of the SDK startup code (third_party/sdk-crt), which every
 * payload links: the kernel direct-map base and the process page-table walk. */
extern unsigned long KERNEL_ADDRESS_DMAP_BASE;
int kernel_proc_getpte(int pid, unsigned long vaddr, unsigned long *paddr, unsigned long *plen,
                       unsigned long *entry);

/* ── Constants ───────────────────────────────────────────────────── */

#define CHEATS_ROOT      "/data/ps5upload/cheats"
#define CHEATS_JSON_DIR  CHEATS_ROOT "/json"
#define CHEATS_SHN_DIR   CHEATS_ROOT "/shn"
#define CHEATS_MC4_DIR   CHEATS_ROOT "/mc4"
#define CHEATS_XML_DIR   CHEATS_ROOT "/xml"
#define PATCHES_ROOT     "/data/ps5upload/patches"
#define PATCHES_JSON_DIR PATCHES_ROOT "/json"
#define PATCHES_SHN_DIR  PATCHES_ROOT "/shn"
#define PATCHES_MC4_DIR  PATCHES_ROOT "/mc4"
#define CHEATS_STATE_DIR CHEATS_ROOT "/state"

/* XML game patches (#527): our own folder first, then the folders the other patch tools keep them
 * in, so patches a player already has for GoldHEN / CheatRunner / elf-arsenal show up too. Those
 * are read, never deleted. Files are named <TITLEID>.xml; the same name in two folders is listed
 * once (the first folder wins). */
static const char *const XML_DIRS[] = {
    CHEATS_XML_DIR,
    "/data/cheatrunner/patches/xml_prospero",
    "/data/cheatrunner/patches/xml",
    "/data/elf-arsenal/patches/xml",
    "/data/GoldHEN/patches/xml",
};
#define N_XML_DIRS ((int)(sizeof XML_DIRS / sizeof XML_DIRS[0]))

#define MAX_TITLE_ID        16
#define MAX_CHEAT_NAME      256
#define MAX_MODS_PER_FILE   64
/* Locations one cheat can hold. The list grows as the file is read: a "master code" writes to
 * hundreds of places, and a fixed 32 refused it (#811). */
#define MAX_MEM_ENTRIES     4096
/* Locations one file can hold in all: 64 cheats of 4096 each would be ~145 MB in the helper. */
#define MAX_FILE_MEM_ENTRIES 32768
#define MAX_JSON_BUF        (256 * 1024)
#define CHEAT_FILE_MAX      (4 * 1024 * 1024)

#define RG_CACHE_TTL_MS     2000

#define KINFO_STRUCT_MINSIZE 448

/* Canonical layout + title-id helpers. */
#include "app_info.h"

#include "proc_identity.h"
/* ── Engine state ────────────────────────────────────────────────── */

static atomic_int g_engine_enabled = 0;
static atomic_int g_code_allowed = 0; /* cheats_code_set (#1389); changed under g_apply_lock */
static atomic_int g_patches_last = 0;
static atomic_int g_patches_total = 0;
static atomic_int g_watcher_running = 0;

/* Running-game cache */
static pthread_mutex_t g_rg_lock = PTHREAD_MUTEX_INITIALIZER;
static struct {
    int      valid;
    pid_t    pid;
    char     title[MAX_TITLE_ID];
    intptr_t base;
    struct timespec ts;
} g_rg_cache;

/* ── JSON string extraction helpers (from runtime.c patterns) ────── */

/* Find a numeric field in JSON. Returns 0 if found, -1 if not. */
static int json_num(const char *json, const char *key, int64_t *out) {
    if (!json || !key || !out) return -1;
    size_t klen = strlen(key);
    const char *p = json;
    while ((p = strstr(p, key))) {
        const char *q = p + klen;
        if (p > json && p[-1] == '"' && q[0] == '"' &&
            (q[1] == ':' || q[1] == ' ' || q[1] == '\t')) {
            p = q + 1;
            while (*p && *p != ':') p++;
            if (*p != ':') return -1;
            p++;
            while (*p == ' ' || *p == '\t') p++;
            char *end;
            *out = (int64_t)strtoll(p, &end, 10);
            if (end != p) return 0;
            return -1;
        }
        p += klen;
    }
    return -1;
}

/* Find a boolean field in JSON. Returns 0 if found, -1 if not. */
static int json_bool(const char *json, const char *key, int *out) {
    if (!json || !key || !out) return -1;
    size_t klen = strlen(key);
    const char *p = json;
    while ((p = strstr(p, key))) {
        const char *q = p + klen;
        if (p > json && p[-1] == '"' && q[0] == '"' &&
            (q[1] == ':' || q[1] == ' ' || q[1] == '\t')) {
            p = q + 1;
            while (*p && *p != ':') p++;
            if (*p != ':') return -1;
            p++;
            while (*p == ' ' || *p == '\t') p++;
            if (strncmp(p, "true", 4) == 0) { *out = 1; return 0; }
            if (strncmp(p, "false", 5) == 0) { *out = 0; return 0; }
            return -1;
        }
        p += klen;
    }
    return -1;
}

/* ── JSON string buffer (for building output): include/cheats_jbuf.h ── */

/* ── Running-game detection ──────────────────────────────────────── */

static int module_info(pid_t pid, uint32_t handle, uint64_t *base, uint64_t *size, char *path,
                       size_t path_cap);
static int game_mem_read(pid_t pid, intptr_t addr, uint8_t *out, size_t len);

/* dynlib handle 0 of the game's process, as its module list has it. */
static void exe_seen(pid_t pid, cheat_exe_seen_t *h0) {
    memset(h0, 0, sizeof *h0);
    h0->found = module_info(pid, 0, &h0->base, &h0->size, h0->path, sizeof h0->path) == 0;
}

static int title_is_ps4(const char *title) { return title && strncmp(title, "CUSA", 4) == 0; }

static void log_game_modules(pid_t pid, const char *title, const cheat_exe_seen_t *h0,
                             intptr_t base, int how);

/* The load address cheat offsets are relative to: the game's executable (cheat_exe_base_pick).
 *
 * For a PS5 game that is dynlib handle 0. For a PS4 game it is handle 0 when that is its
 * eboot.bin at a usable address, else 0x400000 (#920, #946). `how` (may be NULL) says which. */
static intptr_t game_exe_base_how(pid_t pid, const char *title, int *how) {
    cheat_exe_seen_t h0, eboot;
    exe_seen(pid, &h0);
    int ps4 = title_is_ps4(title);
    memset(&eboot, 0, sizeof eboot);
    if (ps4 && !(h0.found && cheat_module_is_game(0, h0.path))) {
        /* Handle 0 is not the PS4 game's eboot.bin: the module of that name, if the list has it
         * under another handle. */
        uint32_t eh = 0;
        if (locked_dynlib_handle(pid, "eboot.bin", &eh) == 0 && eh != 0)
            eboot.found = module_info(pid, eh, &eboot.base, &eboot.size, eboot.path,
                                      sizeof eboot.path) == 0;
    }
    int picked = CHEAT_EXE_NONE;
    intptr_t b = (intptr_t)cheat_exe_base_pick(ps4, &h0, &eboot, &picked);
    if (how) *how = picked;
    /* A PS4 game whose base is not its handle 0: say what the list held. A PS5 game with no base
     * yet is the start-up window (the watcher asks every few ms), not worth a log. */
    if (picked == CHEAT_EXE_PS4_DEFAULT || picked == CHEAT_EXE_NAMED)
        log_game_modules(pid, title, &h0, b, picked);
    return b;
}

static intptr_t game_exe_base(pid_t pid, const char *title) {
    return game_exe_base_how(pid, title, NULL);
}

/* "the game's code is not loaded yet; try again", with what handle 0 is (#946). */
static void exe_not_loaded(pid_t pid, char *err, size_t err_cap) {
    if (!err || !err_cap) return;
    cheat_exe_seen_t h0;
    char h0_text[160];
    exe_seen(pid, &h0);
    cheat_exe_describe(&h0, h0_text, sizeof h0_text);
    snprintf(err, err_cap, "the game's code is not loaded yet; try again (its executable, module "
                           "handle 0, is %s)", h0_text);
}

/* Find the pid + base address of the running big app (game).
 * Walks sysctl(KERN_PROC_PROC) and uses sceKernelGetAppInfo to find
 * a non-NPXS app. Returns pid (>0) on success, 0 if no game running.
 * Stores title_id and eboot base in the out params. */
static pid_t find_running_game(char *title_out, size_t title_cap,
                               intptr_t *base_out) {
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0};
    size_t buf_size = 0;
    if (sysctl(mib, 4, NULL, &buf_size, NULL, 0) != 0) return 0;
    if (buf_size == 0) return 0;

    uint8_t *buf = (uint8_t *)malloc(buf_size);
    if (!buf) return 0;
    if (sysctl(mib, 4, buf, &buf_size, NULL, 0) != 0) {
        free(buf);
        return 0;
    }

    pid_t found = 0;
    for (uint8_t *ptr = buf; ptr < buf + buf_size && !found; ) {
        int ki_structsize = *(int *)ptr;
        if (ki_structsize < KINFO_STRUCT_MINSIZE ||
            (size_t)(ptr - buf) + (size_t)ki_structsize > buf_size) break;
        pid_t pid = *(pid_t *)&ptr[KINFO_PID_OFFSET];
        app_info_t info;
        memset(&info, 0, sizeof(info));
        char tid[10];
        if (sceKernelGetAppInfo(pid, &info) == 0 &&
            info.app_id != 0 &&
            app_info_title_id(&info, tid, sizeof(tid)) &&
            strncmp(tid, "NPXS", 4) != 0) {
            found = pid;
            if (title_out && title_cap > 0) {
                snprintf(title_out, title_cap, "%s", tid);
            }
            if (base_out) {
                *base_out = game_exe_base(pid, tid);
            }
        }
        ptr += ki_structsize;
    }
    free(buf);
    return found;
}

/* Cached running-game lookup. elf-arsenal caches for 2s because the
 * sysctl + GetAppInfo walk is expensive and called from multiple paths. */
static pid_t get_running_game_cached(char *title_out, size_t title_cap,
                                     intptr_t *base_out) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);

    pthread_mutex_lock(&g_rg_lock);
    int64_t age_ms = (int64_t)(now.tv_sec - g_rg_cache.ts.tv_sec) * 1000 +
                     (int64_t)(now.tv_nsec - g_rg_cache.ts.tv_nsec) / 1000000;
    if (g_rg_cache.valid && age_ms < RG_CACHE_TTL_MS) {
        pid_t pid = g_rg_cache.pid;
        if (title_out && title_cap > 0)
            snprintf(title_out, title_cap, "%s", g_rg_cache.title);
        if (base_out) *base_out = g_rg_cache.base;
        pthread_mutex_unlock(&g_rg_lock);
        return pid;
    }
    pthread_mutex_unlock(&g_rg_lock);

    /* Cache miss — do the expensive lookup */
    char title[MAX_TITLE_ID] = "";
    intptr_t base = 0;
    pid_t pid = find_running_game(title, sizeof(title), &base);

    pthread_mutex_lock(&g_rg_lock);
    g_rg_cache.valid = 1;
    g_rg_cache.pid = pid;
    snprintf(g_rg_cache.title, sizeof(g_rg_cache.title), "%s", title);
    g_rg_cache.base = base;
    g_rg_cache.ts = now;
    pthread_mutex_unlock(&g_rg_lock);

    if (title_out && title_cap > 0)
        snprintf(title_out, title_cap, "%s", title);
    if (base_out) *base_out = base;
    return pid;
}

/* Invalidate the cache (used after toggles / reloads). */
static void invalidate_rg_cache(void) {
    pthread_mutex_lock(&g_rg_lock);
    g_rg_cache.valid = 0;
    pthread_mutex_unlock(&g_rg_lock);
}

/* ── Game memory access ──────────────────────────────────────────── */

/* Read and write the game's memory through its physical pages: walk the process page tables
 * to the physical address and copy through the kernel's direct map. Nothing about the game
 * changes except the bytes: no ptrace stop, no page-protection change.
 *
 * The engine used to PT_ATTACH the game, flip the protection byte of the vm_map entry holding
 * the address to RWX with kernel_mprotect, write with PT_IO, and "restore" it to R-X. Measured
 * on FW 13.60 (Marvel's Wolverine, 2026-10-18): the game's .text is ONE 95 MiB vm_map entry
 * (0x400000-0x6324000) whose protection is execute-only (0x04). Every toggle therefore made the
 * whole executable writable and then left it R-X, a protection it never had, under a PT_IO
 * write that has to copy-on-write a page of Sony's executable mapping. kernel_mprotect edits
 * the entry byte directly (no pmap update, no entry split), and CheatRunner traced two real
 * kernel panics / console freezes to exactly that call before it moved to this physical-page
 * path, which works on the same consoles. The user report: every Wolverine cheat crashed the
 * console with ps5upload, while CheatRunner worked.
 *
 * Which path, by firmware (the same split CheatRunner uses):
 *   - FW <= 8.20: mdbg (the debugger syscall). It writes copy-on-write, so the change stays
 *     private to the game.
 *   - FW >  8.20: the physical page. mdbg's write fails there (measured on 13.60), so there is
 *     no fallback: a failed physical write is a failed write. A physical write changes the page
 *     for EVERY process that maps it, so it is only allowed inside the game's own code: its
 *     eboot (dynlib handle 0) or a module loaded from its /app0. A Section, module_name or
 *     absolute address that lands in a system library is refused. */

static int console_fw(void) {
    static int fw = 0;
    if (!fw) fw = (int)(fw_safe_kernel_version() >> 16);
    return fw;
}

static int use_mdbg(void) { return console_fw() <= 0x820; }

/* FW >= 14.00: a page of program code is neither read nor written (cheat_page_locked), unless the
 * user allowed it (cheats_code_set, #1389): then the accesses are those of every other firmware
 * above 8.20. g_code_locked is set when one was refused since the last apply began, g_code_pid is
 * the last process whose code was written; both under g_apply_lock, like every apply and check. */
static int g_code_locked;
static pid_t g_code_pid;
_Static_assert(sizeof(CHEAT_CODE_REFUSED_TEXT) <= CHEATS_SESSION_REASON_MAX, "the reason is shown whole");

static int code_refused(void) { return cheat_code_refused(console_fw(), atomic_load(&g_code_allowed)); }

/* Program code is about to be read or written on FW >= 14.00. For a cheat the helper applies by itself
 * the crash-guard marker is there from now on: the read alone can crash the PS5, and without it that
 * would come back at every start of the game. */
static void code_touch(void);

static int phys_copy(pid_t pid, intptr_t addr, void *buf, size_t len, int write) {
    if (!KERNEL_ADDRESS_DMAP_BASE) return -1;
    size_t done = 0;
    while (done < len) {
        unsigned long pa = 0, plen = 0, pte = 0;
        pthread_mutex_lock(&kernel_rw_lock);
        int rc = kernel_proc_getpte(pid, (unsigned long)(addr + (intptr_t)done), &pa, &plen, &pte);
        int code = rc == 0 && cheat_page_locked(console_fw(), pte);
        if (code && !code_refused()) {
            pthread_mutex_unlock(&kernel_rw_lock);
            code_touch();
            pthread_mutex_lock(&kernel_rw_lock);
            /* The game can have closed or moved the page meanwhile. */
            rc = kernel_proc_getpte(pid, (unsigned long)(addr + (intptr_t)done), &pa, &plen, &pte);
        }
        if (code && code_refused()) {
            g_code_locked = 1;
            rc = -1;
        } else if (rc == 0 && plen > 0) {
            size_t chunk = len - done;
            if (plen < chunk) chunk = (size_t)plen;
            rc = write ? kernel_copyin((uint8_t *)buf + done, KERNEL_ADDRESS_DMAP_BASE + pa, chunk)
                       : kernel_copyout(KERNEL_ADDRESS_DMAP_BASE + pa, (uint8_t *)buf + done, chunk);
            if (rc == 0) done += chunk;
            if (code && write) g_code_pid = pid;
        } else {
            rc = -1;
        }
        pthread_mutex_unlock(&kernel_rw_lock);
        if (rc != 0) return -1;
    }
    return 0;
}

static int mdbg_copy(pid_t pid, intptr_t addr, void *buf, size_t len, int write) {
    /* mdbg swaps this process's authid, so it runs inside the shared swap-window lock. */
    pthread_mutex_lock(&kernel_rw_lock);
    int rc = write ? mdbg_copyin(pid, buf, addr, len) : mdbg_copyout(pid, addr, buf, len);
    pthread_mutex_unlock(&kernel_rw_lock);
    return rc == 0 ? 0 : -1;
}

static int game_mem_read(pid_t pid, intptr_t addr, uint8_t *out, size_t len) {
    if (len == 0) return 0;
    if (!cheat_addr_ok(addr, (int)len)) return -1;
    if (use_mdbg()) return mdbg_copy(pid, addr, out, len, 0);
    if (phys_copy(pid, addr, out, len, 0) == 0) return 0;
    /* A read changes nothing, so the debugger call may try too; not while FW 14's code is off limits
     * (see phys_copy). */
    if (code_refused()) return -1;
    if (console_fw() >= 0x1400) code_touch(); /* it can be code: the page did not say */
    return mdbg_copy(pid, addr, out, len, 0);
}

/* The first fields of the kernel's dynlib object (third_party/sdk-crt/kernel.h dynlib_obj_t). */
typedef struct {
    uint64_t next;
    uint64_t path;
    uint64_t unknown0[2];
    uint32_t refcount;
    uint64_t handle;
    uint64_t mapbase;
    uint64_t mapsize;
} dynlib_head_t;
_Static_assert(offsetof(dynlib_head_t, handle) == 0x28, "dynlib_obj_t.handle");
_Static_assert(offsetof(dynlib_head_t, mapbase) == 0x30, "dynlib_obj_t.mapbase");

/* Where a physical write (FW > 8.20) may go.
 *
 * A physical write lands in the page every process mapping it shares, so a range inside a
 * loaded module must be inside one of the GAME's modules: its eboot (handle 0) or a module
 * whose path is under its /app0. A Section, module_name or absolute address that lands in a
 * system library (/system/..., /system_ex/...) is refused.
 *
 * A range in no module at all (heap, flexible/direct memory, the stack: what absolute and
 * data cheats point at) is written like CheatRunner writes it: the only gates are a canonical
 * user address (cheat_addr_ok) and a page that is present and readable through the same
 * page-table walk. CheatRunner does not inspect the vm_map entry for those either, on purpose:
 * walking vm_map entries (kernel_get_vmem_protection) panicked the kernel on PS4-BC games and on
 * PS5 games with special vmem entry types, so we do not either.
 *
 * Returns 1 when the write may go ahead; 0 with `why` set when it may not, and *transient set
 * (when given) when that is only because the module list could not be read just now. */
static int phys_write_allowed(pid_t pid, intptr_t addr, size_t len, char *why, size_t why_cap,
                              int *transient) {
    int verdict = 1; /* no module overlaps: allowed (see above) */
    int walked = 0;
    char path[256] = "";
    uint64_t a = (uint64_t)addr, e = a + len;
    pthread_mutex_lock(&kernel_rw_lock);
    unsigned long kproc = (unsigned long)kernel_get_proc(pid);
    unsigned long obj = 0;
    if (kproc && kernel_copyout(kproc + 0x3e8, &obj, sizeof(obj)) == 0) {
        walked = 1;
        /* The list head holds the first object's address; each object starts with `next`. */
        for (int guard = 0; guard < 1024; guard++) {
            if (kernel_copyout(obj, &obj, sizeof(obj)) != 0) { walked = 0; break; }
            if (!obj) break;
            dynlib_head_t h;
            if (kernel_copyout(obj, &h, sizeof(h)) != 0) { walked = 0; break; }
            uint64_t ms = h.mapbase, me = h.mapbase + h.mapsize;
            if (!(a < me && ms < e)) continue; /* no overlap with this module */
            path[0] = '\0';
            if (h.path) (void)kernel_copyout(h.path, path, sizeof(path) - 1);
            path[sizeof(path) - 1] = '\0';
            int game_module = cheat_module_is_game(h.handle, path);
            if (!game_module) {
                if (why) snprintf(why, why_cap, "inside %s", path[0] ? path : "a system module");
                verdict = 0;
            } else if (!(a >= ms && e <= me)) {
                if (why) snprintf(why, why_cap, "crosses the edge of %s",
                                  path[0] ? path : "the game's module");
                verdict = 0;
            }
            break;
        }
    }
    pthread_mutex_unlock(&kernel_rw_lock);
    if (!walked) {
        if (why) snprintf(why, why_cap, "the game's module list could not be read");
        if (transient) *transient = 1;
        return 0;
    }
    return verdict;
}

/* A loaded module of the process by dynlib handle: its load address, mapped size and path. The
 * same list walk as phys_write_allowed. 0, or -1 when the handle is not loaded. */
static int module_info(pid_t pid, uint32_t handle, uint64_t *base, uint64_t *size, char *path,
                       size_t path_cap) {
    int found = -1;
    if (path && path_cap) path[0] = '\0';
    pthread_mutex_lock(&kernel_rw_lock);
    unsigned long kproc = (unsigned long)kernel_get_proc(pid);
    unsigned long obj = 0;
    if (kproc && kernel_copyout(kproc + 0x3e8, &obj, sizeof(obj)) == 0) {
        for (int guard = 0; guard < 1024; guard++) {
            if (kernel_copyout(obj, &obj, sizeof(obj)) != 0 || !obj) break;
            dynlib_head_t h;
            if (kernel_copyout(obj, &h, sizeof(h)) != 0) break;
            if (h.handle != handle) continue;
            *base = h.mapbase;
            *size = h.mapsize;
            if (path && path_cap > 1 && h.path) {
                if (kernel_copyout(h.path, path, path_cap - 1) != 0) path[0] = '\0';
                path[path_cap - 1] = '\0';
            }
            found = 0;
            break;
        }
    }
    pthread_mutex_unlock(&kernel_rw_lock);
    return found;
}

/* The game process's module list, once per process, into the helper's log (stderr.log, which
 * the app's bug report collects): what the base was taken from when it was not handle 0, so a
 * report shows what the console had (#946). Handles, file names (never whole paths), load
 * addresses and sizes: nothing of the user's. */
#define EXE_LOG_MODULES_MAX 64
static void log_game_modules(pid_t pid, const char *title, const cheat_exe_seen_t *h0,
                             intptr_t base, int how) {
    static pid_t told;
    if (told == pid) return;
    told = pid;
    char h0_text[160];
    cheat_exe_describe(h0, h0_text, sizeof h0_text);
    fprintf(stderr, "[cheats] %s pid %d: cheat offsets from 0x%lx (%s); handle 0 is %s\n",
            title ? title : "?", (int)pid, (unsigned long)base,
            how == CHEAT_EXE_PS4_DEFAULT ? "the PS4 executable address"
            : how == CHEAT_EXE_NAMED     ? "the module named eboot.bin"
            : how == CHEAT_EXE_HANDLE0   ? "handle 0"
                                         : "none yet",
            h0_text);
    typedef struct {
        uint64_t handle, base, size;
        int app0;
        char leaf[64];
    } mod_row_t;
    /* On the heap: the watcher's thread stack is not the place for 6 KiB. */
    mod_row_t *m = (mod_row_t *)calloc(EXE_LOG_MODULES_MAX, sizeof *m);
    if (!m) return;
    int n = 0, more = 0, walked = 0;
    char path[256];
    pthread_mutex_lock(&kernel_rw_lock);
    unsigned long kproc = (unsigned long)kernel_get_proc(pid);
    unsigned long obj = 0;
    if (kproc && kernel_copyout(kproc + 0x3e8, &obj, sizeof(obj)) == 0) {
        walked = 1;
        for (int guard = 0; guard < 1024; guard++) {
            if (kernel_copyout(obj, &obj, sizeof(obj)) != 0 || !obj) break;
            dynlib_head_t h;
            if (kernel_copyout(obj, &h, sizeof(h)) != 0) break;
            if (n >= EXE_LOG_MODULES_MAX) {
                more++;
                continue;
            }
            path[0] = '\0';
            if (h.path && kernel_copyout(h.path, path, sizeof(path) - 1) != 0) path[0] = '\0';
            path[sizeof(path) - 1] = '\0';
            const char *leaf = strrchr(path, '/');
            leaf = leaf ? leaf + 1 : path;
            m[n].handle = h.handle;
            m[n].base = h.mapbase;
            m[n].size = h.mapsize;
            m[n].app0 = strstr(path, "/app0/") != NULL;
            snprintf(m[n].leaf, sizeof m[n].leaf, "%s", leaf[0] ? leaf : "(no path)");
            n++;
        }
    }
    pthread_mutex_unlock(&kernel_rw_lock);
    if (!walked) {
        fprintf(stderr, "[cheats] %s pid %d: its module list could not be read\n",
                title ? title : "?", (int)pid);
        free(m);
        return;
    }
    for (int i = 0; i < n; i++)
        fprintf(stderr, "[cheats]   handle %llu %s%s at 0x%llx, 0x%llx bytes\n",
                (unsigned long long)m[i].handle, m[i].leaf, m[i].app0 ? " (app0)" : "",
                (unsigned long long)m[i].base, (unsigned long long)m[i].size);
    if (more) fprintf(stderr, "[cheats]   and %d more\n", more);
    free(m);
}

typedef struct {
    pid_t pid;
} game_mem_ctx_t;

/* cheat_mem_ops_t.write: 0 when the bytes were written and read back equal. */
static int game_mem_write(void *opaque, intptr_t addr, const uint8_t *data, size_t len) {
    pid_t pid = ((game_mem_ctx_t *)opaque)->pid;
    if (len == 0) return 0;
    if (!cheat_addr_ok(addr, (int)len) || len > CHEAT_PLAN_MAX_BYTES) return -1;
    uint8_t back[CHEAT_PLAN_MAX_BYTES];
    if (use_mdbg()) {
        if (mdbg_copy(pid, addr, (void *)data, len, 1) != 0) return -1;
        if (mdbg_copy(pid, addr, back, len, 0) != 0) return -2;
    } else {
        if (phys_copy(pid, addr, (void *)data, len, 1) != 0) return -1;
        if (phys_copy(pid, addr, back, len, 0) != 0) return -2;
    }
    return memcmp(back, data, len) == 0 ? 0 : -3;
}

static int game_alive(void *opaque) {
    pid_t pid = ((game_mem_ctx_t *)opaque)->pid;
    return !(kill(pid, 0) != 0 && errno == ESRCH);
}

/* ── Module base resolution ──────────────────────────────────────── */

/* Resolve the base address of a named module in the target process.
 * NULL or empty → eboot base (handle 0). */
static intptr_t resolve_module_base(pid_t pid, const char *module_name) {
    if (!module_name || !module_name[0]) {
        return locked_mapbase(pid, 0);
    }
    uint32_t handle = 0;
    if (locked_dynlib_handle(pid, module_name, &handle) != 0 || !handle) {
        return 0;
    }
    return locked_mapbase(pid, handle);
}

/* ── In-memory mod representation ────────────────────────────────── */

typedef struct {
    char    offset_str[32];
    char    on_str[256];
    char    off_str[256];
    int     absolute;
    int     section;
} mem_entry_t;

typedef struct {
    char        name[MAX_CHEAT_NAME];
    char        hint[MAX_CHEAT_NAME];
    char        type[16];       /* "checkbox" or "button" */
    char        module_name[128];
    int         enabled;        /* persisted toggle state */
    int         incomplete;     /* the file had more than the parser could hold: never apply */
    /* An XML game patch entry (format 4): its file and <Metadata> index. Its lines are read
     * from the file when it is applied (there can be hundreds), not held in mem[]. */
    char        xml_path[MAX_CHEAT_FILEPATH];
    int         xml_entry;
    char        xml_ver[32];    /* the entry's AppVer */
    int         silent;         /* "_silent": no notice on the console when it is switched (#1175) */
    int         ver_lock;       /* its file's "_version_lock": only for the game version ... */
    char        lock_ver[32];   /* ... its file's "version" names (#1175) */
    mem_entry_t *mem;           /* heap, mem_cap long (cheat_mod_clear frees it) */
    int         mem_count;
    int         mem_cap;
} cheat_mod_t;

typedef struct {
    char        title_id[MAX_TITLE_ID];
    char        game_name[MAX_CHEAT_NAME];
    char        process[128];
    char        filepath[MAX_CHEAT_FILEPATH];
    int         format;         /* 1=json, 2=shn, 3=mc4, 4=xml game patch */
    cheat_mod_t mods[MAX_MODS_PER_FILE];
    int         mod_count;
    int         mem_total;      /* locations taken by all its cheats (MAX_FILE_MEM_ENTRIES) */
} cheat_file_t;

/* The next location of `m` (a cheat of `cf`), zeroed, past the counted ones (the caller counts it
 * once its offset is read). NULL when the cheat already holds MAX_MEM_ENTRIES, the file
 * MAX_FILE_MEM_ENTRIES, or memory runs out. */
static mem_entry_t *mem_next(cheat_file_t *cf, cheat_mod_t *m) {
    if (m->mem_count >= MAX_MEM_ENTRIES) return NULL;
    if (cf->mem_total >= MAX_FILE_MEM_ENTRIES) return NULL;
    cf->mem_total++;
    if (m->mem_count >= m->mem_cap) {
        int cap = m->mem_cap ? m->mem_cap * 2 : 16;
        if (cap > MAX_MEM_ENTRIES) cap = MAX_MEM_ENTRIES;
        mem_entry_t *p = (mem_entry_t *)realloc(m->mem, (size_t)cap * sizeof(mem_entry_t));
        if (!p) return NULL;
        m->mem = p;
        m->mem_cap = cap;
    }
    mem_entry_t *e = &m->mem[m->mem_count];
    memset(e, 0, sizeof(*e));
    return e;
}

static void cheat_mod_clear(cheat_mod_t *m) {
    free(m->mem);
    m->mem = NULL;
    m->mem_count = m->mem_cap = 0;
}

/* A copy of `m` that owns its own locations. 0, or -1 out of memory. */
static int cheat_mod_copy(cheat_mod_t *dst, const cheat_mod_t *m) {
    memcpy(dst, m, sizeof(*dst));
    dst->mem = NULL;
    dst->mem_cap = 0;
    if (m->mem_count > 0) {
        dst->mem = (mem_entry_t *)malloc((size_t)m->mem_count * sizeof(mem_entry_t));
        if (!dst->mem) {
            dst->mem_count = 0;
            return -1;
        }
        memcpy(dst->mem, m->mem, (size_t)m->mem_count * sizeof(mem_entry_t));
        dst->mem_cap = m->mem_count;
    }
    return 0;
}

/* Frees what the file's mods hold and empties it. */
static void cheat_file_clear(cheat_file_t *cf) {
    for (int i = 0; i < cf->mod_count && i < MAX_MODS_PER_FILE; i++) cheat_mod_clear(&cf->mods[i]);
    memset(cf, 0, sizeof(*cf));
}

static cheat_file_t *cheat_file_new(void) { return (cheat_file_t *)calloc(1, sizeof(cheat_file_t)); }

static void cheat_file_free(cheat_file_t *cf) {
    if (!cf) return;
    cheat_file_clear(cf);
    free(cf);
}

/* Room for the resolved locations of `mod` (at least one). Caller frees. */
static cheat_loc_t *locs_for(const cheat_mod_t *mod) {
    return (cheat_loc_t *)calloc(mod->mem_count > 0 ? (size_t)mod->mem_count : 1, sizeof(cheat_loc_t));
}

/* ── JSON parser (parses one cheat file from disk) ───────────────── */

/* Extract the mods array from a JSON cheat file. The JSON format is
 * the canonical internal representation:
 *   {"name":"...","id":"PPSA...","mods":[{"name":"...","type":"checkbox",
 *    "memory":[{"offset":"...","on":"...","off":"..."}], ...}], ...}
 * We parse it with string scanning, same approach as runtime.c. */
/* The '}' closing the object that opens at `p` ('{'), braces inside strings not counted (a
 * cheat named "Smiley :}" is one cheat); NULL when it never closes. */
static const char *json_obj_close(const char *p) {
    int depth = 0, in_str = 0;
    for (; *p; p++) {
        if (in_str) {
            if (*p == '\\' && p[1]) p++;
            else if (*p == '"') in_str = 0;
        } else if (*p == '"') {
            in_str = 1;
        } else if (*p == '{') {
            depth++;
        } else if (*p == '}' && --depth == 0) {
            return p;
        }
    }
    return NULL;
}

/* cheat_loc_split's callback: each piece of a long location as a location of its own. */
typedef struct {
    cheat_file_t *cf;
    cheat_mod_t  *m;
    int           section;
    int           absolute;
} split_ctx_t;

static int mem_add_piece(void *ctx, const char *offset, const char *on, const char *off) {
    split_ctx_t *sc = (split_ctx_t *)ctx;
    mem_entry_t *e = mem_next(sc->cf, sc->m);
    if (!e) { /* more than it can hold: never apply part of a cheat */
        sc->m->incomplete = 1;
        return -1;
    }
    snprintf(e->offset_str, sizeof e->offset_str, "%s", offset);
    snprintf(e->on_str, sizeof e->on_str, "%s", on);
    snprintf(e->off_str, sizeof e->off_str, "%s", off);
    e->section = sc->section;
    e->absolute = sc->absolute;
    sc->m->mem_count++;
    return 0;
}

static int parse_json_file(const char *json, size_t json_len,
                           cheat_file_t *cf) {
    (void)json_len;
    /* The file's own fields, wherever they sit: a cheat's "name" is not the game's. */
    cj_top_str(json, "id", cf->title_id, sizeof(cf->title_id));
    cj_top_str(json, "name", cf->game_name, sizeof(cf->game_name));
    cj_top_str(json, "process", cf->process, sizeof(cf->process));
    /* Optional (#1175): "_version_lock":true keeps the whole file to the game version its
     * "version" names. A file without it is as before. */
    char file_ver[32] = "";
    cj_top_str(json, "version", file_ver, sizeof file_ver);
    /* Present and anything but a literal false locks (a "true" string or a 1 must not quietly
     * leave the file unlocked: unknown means locked). */
    int ver_lock = cj_top_value(json, "_version_lock") != NULL && cj_top_bool(json, "_version_lock") != 0;

    /* Find "mods":[ */
    const char *p = strstr(json, "\"mods\"");
    if (!p) return 0;
    p = strchr(p, '[');
    if (!p) return 0;
    p++;

    int mod_idx = 0;
    while (*p && mod_idx < MAX_MODS_PER_FILE) {
        /* The next cheat, until the array ends: an object after it ("meta":{...}) is not one. */
        while (*p && *p != '{' && *p != ']') p++;
        if (!*p || *p == ']') break;

        const char *mod_start = p;
        p = json_obj_close(p);
        if (!p) break;
        const char *mod_end = p + 1;

        /* Extract this mod's substring (a master code's runs to tens of KiB: #811) */
        size_t mod_len = (size_t)(mod_end - mod_start);
        char *mod_buf = (char *)malloc(mod_len + 1);
        if (!mod_buf) break;
        memcpy(mod_buf, mod_start, mod_len);
        mod_buf[mod_len] = '\0';

        cheat_mod_t *m = &cf->mods[mod_idx];
        memset(m, 0, sizeof(*m));
        strcpy(m->type, "checkbox");

        cj_str(mod_buf, "name", m->name, sizeof(m->name));
        cj_str(mod_buf, "hint", m->hint, sizeof(m->hint));
        cj_str(mod_buf, "type", m->type, sizeof(m->type));
        cj_str(mod_buf, "module_name", m->module_name,
                 sizeof(m->module_name));
        if (cj_module_is_exe(m->module_name)) m->module_name[0] = '\0';

        int bval = 0;
        if (json_bool(mod_buf, "_sonic_enabled", &bval) == 0) {
            m->enabled = bval;
        }
        m->silent = cj_bool_before(mod_buf, NULL, "_silent") == 1;
        m->ver_lock = ver_lock;
        snprintf(m->lock_ver, sizeof m->lock_ver, "%s", file_ver);

        /* Parse memory array */
        const char *mp = strstr(mod_buf, "\"memory\"");
        if (mp) {
            mp = strchr(mp, '[');
            if (mp) {
                mp++;
                while (*mp) {
                    while (*mp && *mp != '{' && *mp != ']') mp++;
                    if (!*mp || *mp == ']') break;

                    const char *me_start = mp;
                    mp = json_obj_close(mp);
                    if (!mp) break;
                    const char *me_end = mp + 1;

                    /* Whole, however long: a location's values can be a long code cave. */
                    size_t me_len = (size_t)(me_end - me_start);
                    char *me_buf = (char *)malloc(me_len * 3 + 3);
                    if (!me_buf) {
                        m->incomplete = 1;
                        break;
                    }
                    char *on_buf = me_buf + me_len + 1, *off_buf = on_buf + me_len + 1;
                    memcpy(me_buf, me_start, me_len);
                    me_buf[me_len] = '\0';
                    int64_t sv = 0;
                    int bv = 0;
                    split_ctx_t sc = {cf, m, 0, 0};
                    if (json_num(me_buf, "section", &sv) == 0) sc.section = cj_loc_module(me_buf, (int)sv);
                    if (json_bool(me_buf, "absolute", &bv) == 0) sc.absolute = bv;
                    char offset[32] = "";
                    cj_str(me_buf, "offset", offset, sizeof offset);
                    cj_str(me_buf, "on", on_buf, me_len + 1);
                    cj_str(me_buf, "off", off_buf, me_len + 1);

                    /* Longer than one location holds: consecutive locations, each its own
                     * piece. Values that cannot be split stay whole and are refused when the
                     * cheat is applied, as before. */
                    int pieces = offset[0] ? cheat_loc_split(offset, on_buf, off_buf, mem_add_piece, &sc) : 0;
                    if (pieces <= 0) {
                        if (pieces < 0 && m->incomplete) {
                            free(me_buf);
                            break;
                        }
                        mem_entry_t *e = mem_next(cf, m);
                        if (!e) { /* more than it can hold: never apply part of a cheat */
                            m->incomplete = 1;
                            free(me_buf);
                            break;
                        }
                        snprintf(e->offset_str, sizeof e->offset_str, "%s", offset);
                        snprintf(e->on_str, sizeof e->on_str, "%s", on_buf);
                        snprintf(e->off_str, sizeof e->off_str, "%s", off_buf);
                        e->section = sc.section;
                        e->absolute = sc.absolute;
                        if (e->offset_str[0]) m->mem_count++;
                    }
                    free(me_buf);
                    mp = me_end;
                }
            }
        }
        free(mod_buf);

        mod_idx++;
        p = mod_end;
    }

    cf->mod_count = mod_idx;
    return mod_idx;
}

/* ── SHN (XML) parser ────────────────────────────────────────────── */

/* Tiny XML attribute extractor (include/cheats_xml_attr.h). Finds attr="value" in tag. */
static int xml_attr(const char *tag, const char *attr, char *out, size_t cap) {
    return cheats_xml_attr(tag, attr, out, cap);
}

/* The opening tag [start, end) alone, NUL-terminated, cut at `cap`. xml_attr is then searched
 * on this copy and not on the rest of the document, where a <Cheat> without a Description or
 * Text would otherwise take the NEXT cheat's attribute. */
static void xml_open_tag_copy(const char *start, const char *end, char *buf, size_t cap) {
    size_t n = (end > start) ? (size_t)(end - start) : 0;
    if (n >= cap) n = cap - 1;
    memcpy(buf, start, n);
    buf[n] = '\0';
}

/* Extract text between <tag>...</tag> (include/cheats_xml_attr.h): 1 when it did not fit. */
static int xml_text(const char *start, const char *tag_name, char *out, size_t cap) {
    return cheats_xml_text(start, tag_name, out, cap);
}

/* Find next occurrence of <TagName in xml text starting from cursor.
 * Returns pointer to the '<', or NULL. Updates *next_end to point past
 * the tag's '>' (self-closing or paired). */
static const char *xml_find_tag(const char *cursor, const char *tag_name,
                                const char **tag_start,
                                const char **tag_end) {
    char pattern[64];
    snprintf(pattern, sizeof(pattern), "<%s", tag_name);
    const char *p = strstr(cursor, pattern);
    if (!p) return NULL;
    *tag_start = p;
    const char *end = strchr(p, '>');
    if (!end) return NULL;
    *tag_end = end + 1;
    return p;
}

/* Parse SHN (XML trainer) format. The XML schema is:
 *   <Trainer Game="..." Version="...">
 *     <Cheat Text="Infinite Health" Description="...">
 *       <Cheatline>
 *         <Offset>01A4F800</Offset>
 *         <ValueOn>901F0000</ValueOn>
 *         <ValueOff>801F0000</ValueOff>
 *         <Absolute>false</Absolute>
 *         <Section>0</Section>
 *       </Cheatline>
 *     </Cheat>
 *   </Trainer> */
static int parse_shn_file(const char *xml, size_t xml_len,
                          cheat_file_t *cf) {
    (void)xml_len;
    cf->process[0] = '\0';

    /* Extract game name from <Trainer Game="..."> */
    char open_tag[1024]; /* one opening tag at a time (the frame stays within the stack budget) */
    const char *trainer = strstr(xml, "<Trainer");
    if (trainer) {
        const char *tend = strchr(trainer, '>');
        xml_open_tag_copy(trainer, tend ? tend + 1 : trainer + strlen(trainer), open_tag, sizeof(open_tag));
        xml_attr(open_tag, "Game", cf->game_name, sizeof(cf->game_name));
        if (!cf->game_name[0])
            xml_attr(open_tag, "GameName", cf->game_name,
                     sizeof(cf->game_name));
    }

    /* Iterate over <Cheat> tags */
    int mod_idx = 0;
    const char *cursor = xml;
    while (mod_idx < MAX_MODS_PER_FILE) {
        const char *cheat_start, *cheat_end;
        if (!xml_find_tag(cursor, "Cheat", &cheat_start, &cheat_end)) break;

        /* Extract the full Cheat tag content (to its matching </Cheat>; none for <Cheat .../>) */
        const char *close_cheat;
        const char *cheat_after = cheats_xml_element_end(cheat_start, cheat_end, "</Cheat>",
                                                         &close_cheat);
        if (!cheat_after) break;

        size_t cheat_len = (size_t)(close_cheat - cheat_end);
        char *cheat_buf = (char *)malloc(cheat_len + 1); /* a master code's runs long (#811) */
        if (!cheat_buf) break;
        memcpy(cheat_buf, cheat_end, cheat_len);
        cheat_buf[cheat_len] = '\0';

        cheat_mod_t *m = &cf->mods[mod_idx];
        memset(m, 0, sizeof(*m));
        strcpy(m->type, "checkbox");

        /* Attributes come from this cheat's opening tag only (xml_open_tag_copy). */
        xml_open_tag_copy(cheat_start, cheat_end, open_tag, sizeof(open_tag));
        xml_attr(open_tag, "Text", m->name, sizeof(m->name));
        if (!m->name[0])
            xml_attr(open_tag, "CheatName", m->name, sizeof(m->name));
        if (!m->name[0])
            xml_attr(open_tag, "Name", m->name, sizeof(m->name));

        char desc[256];
        if (xml_attr(open_tag, "Description", desc, sizeof(desc)) == 0) {
            snprintf(m->hint, sizeof(m->hint), "%s", desc);
        }

        /* Iterate over <Cheatline> tags within this Cheat */
        const char *cl_cursor = cheat_buf;
        for (;;) {
            const char *cl_start, *cl_end;
            if (!xml_find_tag(cl_cursor, "Cheatline", &cl_start, &cl_end))
                break;

            /* Self-closing (<Cheatline ... />) by its own tag; an open tag with no close anywhere
             * after it is read for its attributes alone, as before. */
            const char *cl_close;
            const char *cl_real_end =
                cheats_xml_element_end(cl_start, cl_end, "</Cheatline>", &cl_close);
            if (!cl_real_end) {
                cl_real_end = cl_end;
                cl_close = cl_end;
            }

            size_t cl_len;
            if (cl_close && cl_close > cl_end) {
                cl_len = (size_t)(cl_close - cl_end);
            } else {
                cl_len = 0;
            }

            char cl_buf[2048];
            if (cl_len >= sizeof(cl_buf)) { cl_len = sizeof(cl_buf) - 1; m->incomplete = 1; }
            memcpy(cl_buf, cl_end, cl_len);
            cl_buf[cl_len] = '\0';

            mem_entry_t *e = mem_next(cf, m);
            if (!e) { /* more than it can hold: never apply part of a cheat */
                m->incomplete = 1;
                break;
            }

            /* For self-closing tags, extract attributes directly */
            char cl_full[2048];
            size_t full_len = (size_t)(cl_real_end - cl_start);
            if (full_len >= sizeof(cl_full)) { full_len = sizeof(cl_full) - 1; m->incomplete = 1; }
            memcpy(cl_full, cl_start, full_len);
            cl_full[full_len] = '\0';

            /* Try attributes first (self-closing form) */
            xml_attr(cl_full, "Offset", e->offset_str, sizeof(e->offset_str));
            xml_attr(cl_full, "ValueOn", e->on_str, sizeof(e->on_str));
            xml_attr(cl_full, "ValueOff", e->off_str, sizeof(e->off_str));

            char abs_str[8] = "";
            xml_attr(cl_full, "Absolute", abs_str, sizeof(abs_str));
            if (abs_str[0] == 't' || abs_str[0] == 'T' || abs_str[0] == '1')
                e->absolute = 1;

            char sec_str[8] = "";
            xml_attr(cl_full, "Section", sec_str, sizeof(sec_str));
            if (sec_str[0]) e->section = atoi(sec_str);

            /* Try child tags (paired form) */
            /* An offset too long to hold is not cut into another address: it becomes one that does
             * not parse, so the cheat is refused (resolve_mod_locs). */
            if (!e->offset_str[0] &&
                xml_text(cl_full, "Offset", e->offset_str, sizeof(e->offset_str)) == 1)
                snprintf(e->offset_str, sizeof(e->offset_str), "too long");
            if (!e->on_str[0])
                xml_text(cl_full, "ValueOn", e->on_str, sizeof(e->on_str));
            if (!e->off_str[0])
                xml_text(cl_full, "ValueOff", e->off_str, sizeof(e->off_str));

            if (!e->absolute) {
                char tmp[8] = "";
                xml_text(cl_full, "Absolute", tmp, sizeof(tmp));
                if (tmp[0] == 't' || tmp[0] == 'T' || tmp[0] == '1')
                    e->absolute = 1;
            }
            if (!e->section) {
                char tmp[8] = "";
                xml_text(cl_full, "Section", tmp, sizeof(tmp));
                if (tmp[0]) e->section = atoi(tmp);
            }

            if (e->offset_str[0]) m->mem_count++;
            cl_cursor = cl_real_end;
        }
        free(cheat_buf);

        if (m->name[0] || m->mem_count > 0) mod_idx++;
        else cheat_mod_clear(m); /* not kept: the next cheat reuses its place */
        cursor = cheat_after;
    }

    cf->mod_count = mod_idx;
    return mod_idx;
}

/* ── File discovery ──────────────────────────────────────────────── */

/* Check if filename starts with <title_id> followed by . or _ */
static int filename_matches_title(const char *filename, const char *title_id) {
    size_t tlen = strlen(title_id);
    if (strncasecmp(filename, title_id, tlen) != 0) return 0;
    char next = filename[tlen];
    return (next == '.' || next == '_');
}

/* Scan all cheat directories for files matching the title_id.
 * Returns count found (0 to N). */
static int find_cheat_files(const char *title_id,
                            found_file_t *out, int max_out,
                            int is_patches) {
    const char *json_dir = is_patches ? PATCHES_JSON_DIR : CHEATS_JSON_DIR;
    const char *shn_dir = is_patches ? PATCHES_SHN_DIR : CHEATS_SHN_DIR;
    const char *mc4_dir = is_patches ? PATCHES_MC4_DIR : CHEATS_MC4_DIR;
    const char *dirs[] = {json_dir, shn_dir, mc4_dir};
    int formats[] = {1, 2, 3};
    int count = 0;

    for (int d = 0; d < 3 && count < max_out; d++) {
        DIR *dir = opendir(dirs[d]);
        if (!dir) continue;
        struct dirent *de;
        while ((de = readdir(dir)) && count < max_out) {
            if (de->d_name[0] == '.') continue;
            const char *ext = strrchr(de->d_name, '.');
            if (!ext) continue;

            int fmt = 0;
            if (formats[d] == 1 && strcasecmp(ext, ".json") == 0) fmt = 1;
            else if (formats[d] == 2 && strcasecmp(ext, ".shn") == 0) fmt = 2;
            else if (formats[d] == 3 && strcasecmp(ext, ".mc4") == 0) fmt = 3;
            if (!fmt) continue;

            if (!filename_matches_title(de->d_name, title_id)) continue;

            snprintf(out[count].path, sizeof(out[count].path),
                     "%s/%s", dirs[d], de->d_name);
            out[count].format = fmt;
            out[count].ours = 1;
            count++;
        }
        closedir(dir);
    }
    /* XML game patches are toggled like cheats (a file often holds alternatives, such as a 30 and
     * a 60 fps cap), so they are never auto-applied from the patches folder. Appended after the
     * other formats so the flat numbering of existing cheats does not move. */
    for (int d = 0; !is_patches && d < N_XML_DIRS && count < max_out; d++) {
        DIR *dir = opendir(XML_DIRS[d]);
        if (!dir) continue;
        struct dirent *de;
        while ((de = readdir(dir)) && count < max_out) {
            if (de->d_name[0] == '.') continue;
            const char *ext = strrchr(de->d_name, '.');
            if (!ext || strcasecmp(ext, ".xml") != 0) continue;
            if (!filename_matches_title(de->d_name, title_id)) continue;
            int dup = 0;
            for (int k = 0; k < count && !dup; k++) {
                const char *b = strrchr(out[k].path, '/');
                dup = out[k].format == 4 && b && strcasecmp(b + 1, de->d_name) == 0;
            }
            if (dup) continue;
            snprintf(out[count].path, sizeof(out[count].path), "%s/%s", XML_DIRS[d], de->d_name);
            out[count].format = 4;
            out[count].ours = (d == 0);
            count++;
        }
        closedir(dir);
    }
    return count;
}

/* ── MC4 (encrypted XML) ─────────────────────────────────────────────
 *
 * An MC4 file is base64 text of an AES-256-CBC ciphertext; decrypted it is
 * the same <Trainer>/<Cheat>/<Cheatline> XML as SHN, so it is handed to the
 * SHN parser once decrypted. The key and IV are fixed constants baked into
 * the format (public, not console-derived), so no device secrets are needed.
 * Recovered from OnionHEN's mc4_cheat_parser and verified against its fixture.
 */
/* The 32-byte key and 16-byte IV are the ASCII bytes of these literals; the
 * arrays are auto-sized (a trailing NUL rides along, which AES never reads). */
static const uint8_t MC4_AES_KEY[] = "304c6528f659c766110239a51cl5dd9c";
static const uint8_t MC4_AES_IV[] = "u@}kzW2u[u(8DWar";

/* Standard base64 decode. Ignores whitespace; returns bytes written, or -1
 * on a malformed character. `out` must hold at least `3*(in_len/4)` bytes. */
static int mc4_base64_decode(const char *in, size_t in_len, uint8_t *out, size_t out_cap) {
    static const int8_t T[256] = {
        ['A']=0,['B']=1,['C']=2,['D']=3,['E']=4,['F']=5,['G']=6,['H']=7,['I']=8,
        ['J']=9,['K']=10,['L']=11,['M']=12,['N']=13,['O']=14,['P']=15,['Q']=16,
        ['R']=17,['S']=18,['T']=19,['U']=20,['V']=21,['W']=22,['X']=23,['Y']=24,
        ['Z']=25,['a']=26,['b']=27,['c']=28,['d']=29,['e']=30,['f']=31,['g']=32,
        ['h']=33,['i']=34,['j']=35,['k']=36,['l']=37,['m']=38,['n']=39,['o']=40,
        ['p']=41,['q']=42,['r']=43,['s']=44,['t']=45,['u']=46,['v']=47,['w']=48,
        ['x']=49,['y']=50,['z']=51,['0']=52,['1']=53,['2']=54,['3']=55,['4']=56,
        ['5']=57,['6']=58,['7']=59,['8']=60,['9']=61,['+']=62,['/']=63,
    };
    size_t o = 0;
    uint32_t acc = 0;
    int bits = 0;
    for (size_t i = 0; i < in_len; i++) {
        unsigned char c = (unsigned char)in[i];
        if (c == '=' ) break;
        if (c == '\r' || c == '\n' || c == ' ' || c == '\t') continue;
        /* T[] is zero for every unlisted byte, so membership is checked
         * against the alphabet; otherwise garbage decoded as 'A'. */
        /* strchr matches the terminator, so a NUL byte must be refused explicitly. */
        if (c == 0 || !strchr("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", c))
            return -1;
        int8_t v = T[c];
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (o >= out_cap) return -1;
            out[o++] = (uint8_t)((acc >> bits) & 0xFF);
        }
    }
    return (int)o;
}

/* Decrypt an MC4 file in place-ish and parse it as SHN XML. */
static int parse_mc4_file(const char *encoded, size_t enc_len, cheat_file_t *cf) {
    /* base64 → binary */
    size_t cap = (enc_len / 4 + 1) * 3 + 16;
    uint8_t *bin = (uint8_t *)malloc(cap);
    if (!bin) return -1;
    int bin_len = mc4_base64_decode(encoded, enc_len, bin, cap);
    /* AES-256-CBC works on whole 16-byte blocks. */
    if (bin_len <= 0 || (bin_len % 16) != 0) {
        free(bin);
        return -1;
    }

    struct AES_ctx ctx;
    AES_init_ctx_iv(&ctx, MC4_AES_KEY, MC4_AES_IV);
    AES_CBC_decrypt_buffer(&ctx, bin, (size_t)bin_len);

    /* The plaintext is NUL-terminated XML; PKCS pad bytes at the tail are
     * harmless — the SHN parser stops at the closing tags. */
    char *xml = (char *)realloc(bin, (size_t)bin_len + 1);
    if (!xml) { free(bin); return -1; }
    xml[bin_len] = '\0';

    /* The decrypted XML can itself be UTF-16 (same trainer tools) — normalise
     * it before handing off to the ASCII-oriented SHN parser. */
    size_t clen = 0;
    char *conv = xml_to_utf8(xml, (size_t)bin_len, &clen);
    /* Real MC4 plaintext is entity/backslash-escaped XML ("&lt;Trainer
     * Game=\&quot;..."). Without unescaping it the parser sees no tags and
     * every MC4 file lists zero cheats (R16, #373). */
    if (conv) clen = xml_unescape_entities(conv, clen);
    else      bin_len = (int)xml_unescape_entities(xml, (size_t)bin_len);
    int rc = conv ? parse_shn_file(conv, clen, cf)
                  : parse_shn_file(xml, (size_t)bin_len, cf);
    free(conv);
    free(xml);
    return rc;
}

/* An XML game patch file (#527): one switchable mod per <Metadata> entry. The lines stay in the
 * file and are read again when the entry is applied. `xml` is modified (comments blanked). */
static int parse_xml_file(char *xml, cheat_file_t *cf) {
    gp_strip_comments(xml);
    int n = gp_count(xml);
    if (n <= 0) return -1;
    const char *base = strrchr(cf->filepath, '/');
    base = base ? base + 1 : cf->filepath;
    size_t tl = strcspn(base, "._");
    if (tl >= sizeof(cf->title_id)) tl = sizeof(cf->title_id) - 1;
    memcpy(cf->title_id, base, tl);
    cf->title_id[tl] = '\0';
    for (int i = 0; i < n && cf->mod_count < MAX_MODS_PER_FILE; i++) {
        gp_meta_t m;
        if (gp_meta(xml, i, &m) != 0) continue;
        cheat_mod_t *mod = &cf->mods[cf->mod_count++];
        if (!cf->game_name[0]) snprintf(cf->game_name, sizeof(cf->game_name), "%s", m.title);
        const char *nm = m.name[0] ? m.name : "Patch";
        if (m.app_ver[0] && !gp_version_ok(m.app_ver, "", ""))
            snprintf(mod->name, sizeof(mod->name), "%s (%s)", nm, m.app_ver);
        else
            snprintf(mod->name, sizeof(mod->name), "%s", nm);
        if (m.note[0] && m.author[0])
            snprintf(mod->hint, sizeof(mod->hint), "%s - by %s", m.note, m.author);
        else if (m.author[0])
            snprintf(mod->hint, sizeof(mod->hint), "by %s", m.author);
        else
            snprintf(mod->hint, sizeof(mod->hint), "%s", m.note);
        snprintf(mod->type, sizeof(mod->type), "checkbox");
        snprintf(mod->xml_path, sizeof(mod->xml_path), "%s", cf->filepath);
        mod->xml_entry = i;
        snprintf(mod->xml_ver, sizeof(mod->xml_ver), "%s", m.app_ver);
    }
    return cf->mod_count > 0 ? 0 : -1;
}

/* Load and parse a cheat file from disk. Returns 0 on success. */
static int load_cheat_file(const char *path, int format, cheat_file_t *cf) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) != 0 || st.st_size > CHEAT_FILE_MAX) {
        close(fd);
        return -1;
    }
    size_t fsize = (size_t)st.st_size;
    char *buf = (char *)malloc(fsize + 1);
    if (!buf) { close(fd); return -1; }
    ssize_t rd = read(fd, buf, fsize);
    close(fd);
    if (rd < 0) { free(buf); return -1; }
    buf[rd] = '\0';

    cheat_file_clear(cf); /* frees the file loaded into it before (cf from cheat_file_new) */
    snprintf(cf->filepath, sizeof(cf->filepath), "%s", path);
    cf->format = format;

    int rc = -1;
    if (format == 1) {
        rc = parse_json_file(buf, (size_t)rd, cf);
    } else if (format == 2) {
        /* SHN trainer XML is sometimes saved UTF-16; the ASCII tag scan in
         * parse_shn_file can't see tags there, so down-convert first. */
        size_t clen = 0;
        char *conv = xml_to_utf8(buf, (size_t)rd, &clen);
        if (conv) {
            rc = parse_shn_file(conv, clen, cf);
            free(conv);
        } else {
            rc = parse_shn_file(buf, (size_t)rd, cf);
        }
    } else if (format == 3) {
        /* MC4 = base64 + AES-256-CBC over SHN-shaped XML. */
        rc = parse_mc4_file(buf, (size_t)rd, cf);
    } else if (format == 4) {
        size_t clen = 0;
        char *conv = xml_to_utf8(buf, (size_t)rd, &clen);
        rc = parse_xml_file(conv ? conv : buf, cf);
        free(conv);
    }

    free(buf);
    if (rc < 0) cheat_file_clear(cf);
    return (rc >= 0) ? 0 : -1;
}

/* ── State persistence (sidecar JSON) ────────────────────────────── */

/* Named by the title id in upper case, whatever the spelling asked with: the watcher reads it by
 * the running game's own id (upper case), while a cheat file named in lower case listed its title
 * that way and a toggle saved under it, so on a case-sensitive /data that game's saved switches
 * were never applied at launch. */
static void state_path(const char *title_id, char *out, size_t cap) {
    char upper[64];
    size_t i = 0;
    for (; title_id[i] && i + 1 < sizeof upper; i++)
        upper[i] = (char)toupper((unsigned char)title_id[i]);
    upper[i] = '\0';
    snprintf(out, cap, "%s/%s.json", CHEATS_STATE_DIR, upper);
}

/* The sidecar is {"<flat index>":true,...}: one flat index across every cheat file of the
 * title, in find_cheat_files() order — the same numbering the mod list and toggles use.
 * Every key fits: 1024 mods at most (64 per file x 16 files), about 11 KiB. */
#define STATE_FILE_MAX CHEATS_STATE_FILE_MAX

/* The whole sidecar as a NUL-terminated heap string ("" when there is none), or NULL when it
 * exists but cannot be read in full. Caller frees. */
static char *state_read(const char *title_id) {
    char path[MAX_CHEAT_FILEPATH];
    state_path(title_id, path, sizeof(path));
    int fd = open(path, O_RDONLY);
    if (fd < 0) return errno == ENOENT ? strdup("") : NULL;
    struct stat st;
    if (fstat(fd, &st) != 0 || st.st_size < 0 || st.st_size > STATE_FILE_MAX) {
        close(fd);
        return NULL;
    }
    size_t size = (size_t)st.st_size;
    char *buf = (char *)malloc(size + 1);
    if (!buf) { close(fd); return NULL; }
    size_t got = 0;
    while (got < size) {
        ssize_t rd = read(fd, buf + got, size - got);
        if (rd <= 0) break;
        got += (size_t)rd;
    }
    close(fd);
    if (got < size) { /* a short read: never hand back a state with keys missing */
        free(buf);
        return NULL;
    }
    buf[got] = '\0';
    return buf;
}

/* Switches turned off by hand whose off could not be saved (cheats_session.h cheats_offs_t): the
 * watcher must not put them back on while that game runs. A leaf lock: taken under g_apply_lock
 * or g_pass_lock, never the other way round. */
static pthread_mutex_t g_offs_lock = PTHREAD_MUTEX_INITIALIZER;
static cheats_offs_t g_offs;

/* Bumped whenever a saved switch (or an unsaved off) changes, so the watcher's start-up window
 * need not read the sidecar on every try (still_on_pass). */
static atomic_uint g_switch_gen;

static int offs_has(const char *title_id, int flat) {
    pthread_mutex_lock(&g_offs_lock);
    int r = cheats_offs_has(&g_offs, title_id, flat);
    pthread_mutex_unlock(&g_offs_lock);
    return r;
}

/* Load enabled state from sidecar into one file's mods, whose first mod has flat index
 * `flat_base`. A saved switch wins over the file's own flag, either way: a cheat its file
 * switches on that the player turned off stays off (#627). */
static void cheats_load_state(const char *title_id, cheat_file_t *cf, int flat_base) {
    char *buf = state_read(title_id);
    /* unreadable: the file's flags (as "" reads), never every cheat on */
    for (int i = 0; i < cf->mod_count; i++)
        cf->mods[i].enabled = cheats_effective_on(buf ? buf : "", flat_base + i,
                                                  cf->mods[i].enabled,
                                                  offs_has(title_id, flat_base + i));
    free(buf);
}

/* Record one mod's state (CHEATS_SW_*), keeping every other mod's. (This used to rewrite the
 * file from the one cheat file being toggled with per-file indices, so a toggle in a title's
 * second file marked the first file's mods instead, and the watcher re-applied those on the next
 * launch.) Call with g_apply_lock held. Returns 0 on success; a sidecar it cannot read is left
 * alone rather than rewritten without its other keys. */
static int state_set(const char *title_id, int flat, int value) {
    char *buf = state_read(title_id);
    if (!buf) return -1;
    size_t cap = STATE_FILE_MAX;
    char *out = (char *)malloc(cap);
    int len = out ? cheats_state_build(buf, flat, value, MAX_MODS_PER_FILE * 16, out, cap) : -1;
    free(buf);
    if (len < 0) {
        free(out);
        return -1;
    }

    char path[MAX_CHEAT_FILEPATH];
    state_path(title_id, path, sizeof(path));
    char tmp[MAX_CHEAT_FILEPATH + 8];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE *f = state_file_fopen(tmp, "w", STATE_FILE_MODE);
    if (!f) { free(out); return -1; }
    size_t wr = fwrite(out, 1, (size_t)len, f);
    free(out);
    if (fclose(f) != 0 || wr != (size_t)len) {
        unlink(tmp);
        return -1;
    }
    int rc = rename(tmp, path) == 0 ? 0 : -1;
    atomic_fetch_add(&g_switch_gen, 1);
    return rc;
}

/* ── Core: apply a single mod ────────────────────────────────────── */

/* Parse a mod's locations and work out their addresses (no memory access). Returns the number
 * of locations, or -1 with err set; -2 when that is only because the game's code or the module is
 * not loaded yet (the watcher tries again). */
static int resolve_mod_locs(pid_t pid, intptr_t base, const cheat_mod_t *mod, cheat_loc_t *locs,
                            char *err, size_t err_cap) {
    if (mod->incomplete) {
        if (err) snprintf(err, err_cap,
                          "cheat has more locations than the engine can hold; not applied");
        return -1;
    }
    if (mod->mem_count == 0) {
        if (err) snprintf(err, err_cap, "mod has no memory entries");
        return -1;
    }
    /* No base yet means the module is not mapped: a relative offset would be used as an
     * absolute address. */
    if (base <= 0) {
        exe_not_loaded(pid, err, err_cap);
        return -2;
    }
    int n = mod->mem_count;
    for (int i = 0; i < n; i++) {
        const mem_entry_t *e = &mod->mem[i];
        cheat_loc_t *l = &locs[i];
        uint64_t off = 0;
        if (cheat_parse_offset(e->offset_str, &off) != 0) {
            if (err) snprintf(err, err_cap, "location %d: bad offset \"%s\"", i + 1, e->offset_str);
            return -1;
        }
        if (strlen(e->on_str) + 1 >= sizeof(e->on_str) ||
            strlen(e->off_str) + 1 >= sizeof(e->off_str)) {
            if (err) snprintf(err, err_cap,
                              "location %d: its bytes are longer than one location takes "
                              "(255 characters); split it into several locations", i + 1);
            return -1;
        }
        int on_len = cheat_parse_hex(e->on_str, l->on, CHEAT_PLAN_MAX_BYTES);
        int off_len = cheat_parse_hex(e->off_str, l->off, CHEAT_PLAN_MAX_BYTES);
        if (on_len <= 0 || off_len <= 0) {
            if (err) snprintf(err, err_cap,
                              "location %d: needs both its cheat and original bytes", i + 1);
            return -1;
        }
        if (on_len != off_len) {
            if (err) snprintf(err, err_cap,
                              "location %d: cheat and original bytes differ in length (%d vs %d)",
                              i + 1, on_len, off_len);
            return -1;
        }
        l->len = on_len;
        if (e->absolute) {
            l->addr = (intptr_t)off;
        } else if (e->section > 0) {
            intptr_t sec_base = locked_mapbase(pid, (uint32_t)e->section);
            if (sec_base <= 0) {
                if (err) snprintf(err, err_cap, "location %d: module %d is not loaded",
                                  i + 1, e->section);
                return -2;
            }
            l->addr = (intptr_t)((uint64_t)sec_base + off);
        } else {
            l->addr = (intptr_t)((uint64_t)base + off);
        }
        if (!cheat_addr_ok(l->addr, l->len)) {
            if (err) snprintf(err, err_cap, "location %d: address 0x%lx is not a game address",
                              i + 1, (unsigned long)l->addr);
            return -1;
        }
    }
    return n;
}

/* ── XML game patches (#527) ─────────────────────────────────────── */

/* The game's version as the console reports it: appinfo.db's CONTENT_VERSION ("01.004.000") and
 * a PS4 game's version ("01.32": the higher of VERSION and APP_VER, see appinfo_version.h), else
 * the installed param.json's contentVersion. */
typedef struct {
    char content[32];
    char app[32];     /* the PS4 version picked from VERSION and APP_VER */
    char version[32]; /* VERSION as read, for that pick */
} game_ver_t;

static int game_ver_row(void *ctx, int ncol, const char *const *vals) {
    game_ver_t *v = (game_ver_t *)ctx;
    if (ncol < 2 || !vals[0] || !vals[1]) return 0;
    if (strcmp(vals[0], "CONTENT_VERSION") == 0) snprintf(v->content, sizeof v->content, "%s", vals[1]);
    else if (strcmp(vals[0], "VERSION") == 0) snprintf(v->version, sizeof v->version, "%s", vals[1]);
    else if (strcmp(vals[0], "APP_VER") == 0) snprintf(v->app, sizeof v->app, "%s", vals[1]);
    return 0;
}

static void game_versions(const char *title, game_ver_t *v) {
    memset(v, 0, sizeof *v);
    size_t n = title ? strlen(title) : 0;
    if (n < 4 || n > 12) return;
    for (size_t i = 0; i < n; i++)
        if (!((title[i] >= 'A' && title[i] <= 'Z') || (title[i] >= '0' && title[i] <= '9'))) return;
    char sql[200];
    snprintf(sql, sizeof sql,
             "SELECT key, val FROM tbl_appinfo WHERE titleId='%s' AND key IN (" APPINFO_VERSION_SQL_KEYS ")",
             title);
    (void)content_db_select_text(CONTENT_DB_APPINFO, sql, 8, v, game_ver_row);
    {
        /* A PS4 update raises VERSION and leaves APP_VER at the base game's "01.00" (#934). */
        char app[sizeof v->app];
        snprintf(app, sizeof app, "%s", appinfo_version_pick(NULL, v->version, v->app));
        memcpy(v->app, app, sizeof app);
    }
    if (v->content[0] || v->app[0]) return;
    char path[128];
    snprintf(path, sizeof path, "/system_ex/app/%s/sce_sys/param.json", title);
    int fd = open(path, O_RDONLY);
    if (fd < 0) return;
    char buf[8192];
    ssize_t rd = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (rd <= 0) return;
    buf[rd] = '\0';
    cj_str(buf, "contentVersion", v->content, sizeof v->content);
}

/* game_versions for a running game process: its version does not change while it runs, and the
 * watcher's start-up window would otherwise query appinfo.db every few ms. Under g_apply_lock. */
static struct {
    pid_t      pid;
    char       title[MAX_TITLE_ID];
    game_ver_t v;
} g_gv_cache;

static void game_versions_of(pid_t pid, const char *title, game_ver_t *v) {
    if (pid > 0 && g_gv_cache.pid == pid && strcmp(g_gv_cache.title, title) == 0) {
        *v = g_gv_cache.v;
        return;
    }
    game_versions(title, v);
    if (pid <= 0 || (!v->content[0] && !v->app[0])) return; /* not read: ask again next time */
    g_gv_cache.pid = pid;
    snprintf(g_gv_cache.title, sizeof g_gv_cache.title, "%s", title);
    g_gv_cache.v = *v;
}

/* The version shown for the game: a PS5 game's content version, else a PS4 game's. */
static const char *gv_shown(const game_ver_t *v) { return v->content[0] ? v->content : v->app; }

/* A cheat of a version-locked file that is not for this game version (#1175): 1, and nothing of
 * it may be written. */
static int mod_locked_out(const cheat_mod_t *m, const game_ver_t *v) {
    return m->ver_lock && !cj_version_lock_ok(1, m->lock_ver, v->content, v->app);
}

/* Why a locked-out cheat cannot go on, for the apps. */
static void locked_out_err(const cheat_mod_t *m, const game_ver_t *v, char *err, size_t err_cap) {
    if (!err) return;
    if (!m->lock_ver[0])
        snprintf(err, err_cap, "this cheat file is locked to its game version but does not name one");
    else if (gv_shown(v)[0])
        snprintf(err, err_cap, "this cheat file is made for game version %s; the game is %s",
                 m->lock_ver, gv_shown(v));
    else
        snprintf(err, err_cap, "this cheat file is made for game version %s; the game's version "
                 "cannot be read", m->lock_ver);
}

/* What an applied entry wrote, so it can be put back: an entry's pattern lines cannot be found
 * again once their bytes are patched. Kept per game session (pid); under g_apply_lock. Turning an
 * entry off that is not here means it was never applied to this session, so there is nothing to
 * undo. */
typedef struct {
    intptr_t addr;
    int      len;
    size_t   at; /* into data: len bytes written, then len original bytes */
} xml_rec_t;

typedef struct {
    pid_t      pid;
    char       path[MAX_CHEAT_FILEPATH];
    int        entry;
    int        n;
    xml_rec_t *rec;
    uint8_t   *data;
    uint32_t   handle; /* the module the locations were found in, as it was then */
    cheats_module_t mod;
} xml_applied_t;

#define XML_APPLIED_MAX 64
static xml_applied_t g_xml_applied[XML_APPLIED_MAX];

static void xml_applied_free(xml_applied_t *a) {
    free(a->rec);
    free(a->data);
    memset(a, 0, sizeof *a);
}

static xml_applied_t *xml_applied_find(pid_t pid, const char *path, int entry) {
    for (int i = 0; i < XML_APPLIED_MAX; i++) {
        xml_applied_t *a = &g_xml_applied[i];
        if (a->rec && a->pid != pid) xml_applied_free(a); /* an earlier game session */
    }
    for (int i = 0; i < XML_APPLIED_MAX; i++) {
        xml_applied_t *a = &g_xml_applied[i];
        if (a->rec && a->entry == entry && strcmp(a->path, path) == 0) return a;
    }
    return NULL;
}

/* A process that exec'd again: what was applied to its old code is gone with it. */
static void xml_applied_forget(pid_t pid) {
    for (int i = 0; i < XML_APPLIED_MAX; i++)
        if (g_xml_applied[i].rec && g_xml_applied[i].pid == pid) xml_applied_free(&g_xml_applied[i]);
}

/* 1 when one more entry applied to `pid` can be recorded (an earlier game session's records are
 * let go first, as xml_applied_find does). */
static int xml_applied_room(pid_t pid) {
    int room = 0;
    for (int i = 0; i < XML_APPLIED_MAX; i++) {
        xml_applied_t *a = &g_xml_applied[i];
        if (a->rec && a->pid != pid) xml_applied_free(a);
        if (!a->rec) room = 1;
    }
    return room;
}

static int xml_applied_add(pid_t pid, const char *path, int entry, const cheat_loc_t *locs, int n,
                           uint32_t handle, uint64_t mbase, uint64_t msize) {
    xml_applied_t *a = NULL;
    for (int i = 0; i < XML_APPLIED_MAX && !a; i++)
        if (!g_xml_applied[i].rec) a = &g_xml_applied[i];
    if (!a) return -1;
    size_t total = 0;
    for (int i = 0; i < n; i++) total += 2 * (size_t)locs[i].len;
    a->rec = (xml_rec_t *)malloc((size_t)n * sizeof *a->rec);
    a->data = (uint8_t *)malloc(total ? total : 1);
    if (!a->rec || !a->data) {
        xml_applied_free(a);
        return -1;
    }
    size_t at = 0;
    for (int i = 0; i < n; i++) {
        a->rec[i].addr = locs[i].addr;
        a->rec[i].len = locs[i].len;
        a->rec[i].at = at;
        memcpy(a->data + at, locs[i].on, (size_t)locs[i].len);
        memcpy(a->data + at + (size_t)locs[i].len, locs[i].off, (size_t)locs[i].len);
        at += 2 * (size_t)locs[i].len;
    }
    a->pid = pid;
    snprintf(a->path, sizeof a->path, "%s", path);
    a->entry = entry;
    a->n = n;
    a->handle = handle;
    a->mod.base = mbase;
    a->mod.size = msize;
    return 0;
}

#define XML_SCAN_CHUNK (1024 * 1024)
#define XML_SCAN_PAGE  0x4000

/* One pass over the module [start, start + size): the first match of every pattern the lines
 * need (site[i] for a line's own pattern, tgt[i] for a jump32 cave), or -1. The scan never leaves
 * the module's mapping, and a chunk that cannot be read whole is read page by page, searching
 * only the pages that could be read. *partial is set when some page could not be read (early in
 * a launch: a pattern not found may just not be loaded yet). */
static void xml_scan(pid_t pid, uint64_t start, uint64_t size, const gp_line_t *l, int n,
                     int64_t *site, int64_t *tgt, int *partial) {
    int pending = 0, maxlen = 1;
    *partial = 0;
    for (int i = 0; i < n; i++) {
        site[i] = tgt[i] = -1;
        if (l[i].by_pattern) {
            pending++;
            if (l[i].pat_len > maxlen) maxlen = l[i].pat_len;
        }
        if (l[i].kind == GP_JUMP32) {
            pending++;
            if (l[i].tpat_len > maxlen) maxlen = l[i].tpat_len;
        }
    }
    if (!pending || !size) return;
    uint8_t *buf = (uint8_t *)malloc(XML_SCAN_CHUNK + (size_t)maxlen);
    if (!buf) return;
    for (uint64_t pos = 0; pos < size && pending > 0; pos += XML_SCAN_CHUNK) {
        size_t want = XML_SCAN_CHUNK + (size_t)maxlen - 1;
        if (pos + want > size) want = (size_t)(size - pos);
        /* readable runs of this chunk: [rs[k], re[k]) */
        size_t rs[XML_SCAN_CHUNK / XML_SCAN_PAGE + 2], re[XML_SCAN_CHUNK / XML_SCAN_PAGE + 2];
        int runs = 0;
        if (game_mem_read(pid, (intptr_t)(start + pos), buf, want) == 0) {
            rs[0] = 0;
            re[0] = want;
            runs = 1;
        } else {
            for (size_t p = 0; p < want; p += XML_SCAN_PAGE) {
                size_t len = want - p < XML_SCAN_PAGE ? want - p : XML_SCAN_PAGE;
                if (game_mem_read(pid, (intptr_t)(start + pos + p), buf + p, len) != 0) {
                    *partial = 1;
                    continue;
                }
                if (runs > 0 && re[runs - 1] == p) {
                    re[runs - 1] = p + len;
                } else if (runs < (int)(sizeof rs / sizeof rs[0])) {
                    rs[runs] = p;
                    re[runs] = p + len;
                    runs++;
                }
            }
        }
        for (int k = 0; k < runs; k++) {
            for (int i = 0; i < n; i++) {
                if (l[i].by_pattern && site[i] < 0) {
                    long at = gp_find(buf + rs[k], re[k] - rs[k], l[i].pat, l[i].wild, l[i].pat_len);
                    if (at >= 0) {
                        site[i] = (int64_t)(start + pos + rs[k] + (size_t)at);
                        pending--;
                    }
                }
                if (l[i].kind == GP_JUMP32 && tgt[i] < 0) {
                    long at = gp_find(buf + rs[k], re[k] - rs[k], l[i].tpat, l[i].twild, l[i].tpat_len);
                    if (at >= 0) {
                        tgt[i] = (int64_t)(start + pos + rs[k] + (size_t)at);
                        pending--;
                    }
                }
            }
        }
    }
    free(buf);
}

/* Add bytes at addr as one or more locations (each at most CHEAT_PLAN_MAX_BYTES). */
static int xml_push(cheat_loc_t **locs, int *n, int *cap, intptr_t addr, const uint8_t *b, int len) {
    for (int done = 0; done < len;) {
        int part = len - done < CHEAT_PLAN_MAX_BYTES ? len - done : CHEAT_PLAN_MAX_BYTES;
        if (*n >= CHEAT_PLAN_MAX_APPLY) return -1;
        if (*n == *cap) {
            int nc = *cap ? *cap * 2 : 64;
            cheat_loc_t *g = (cheat_loc_t *)realloc(*locs, (size_t)nc * sizeof *g);
            if (!g) return -1;
            *locs = g;
            *cap = nc;
        }
        cheat_loc_t *l = &(*locs)[(*n)++];
        memset(l, 0, sizeof *l);
        l->addr = addr + done;
        l->len = part;
        memcpy(l->on, b + done, (size_t)part);
        done += part;
    }
    return 0;
}

/* The whole file as a NUL-terminated UTF-8 string with comments blanked, or NULL. */
static char *xml_load_text(const char *path) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st) != 0 || st.st_size <= 0 || st.st_size > CHEAT_FILE_MAX) {
        close(fd);
        return NULL;
    }
    char *buf = (char *)malloc((size_t)st.st_size + 1);
    ssize_t rd = buf ? read(fd, buf, (size_t)st.st_size) : -1;
    close(fd);
    if (rd <= 0) {
        free(buf);
        return NULL;
    }
    buf[rd] = '\0';
    size_t clen = 0;
    char *conv = xml_to_utf8(buf, (size_t)rd, &clen);
    if (conv) {
        free(buf);
        buf = conv;
    }
    gp_strip_comments(buf);
    return buf;
}

/* What the watcher's automatic apply (#627) needs from an apply: `wait` is set when it failed
 * only because the game is not ready yet (code or module not loaded, a page not readable), so
 * it is tried again rather than given up; before_write runs right before the first write (the
 * crash-guard marker). A switch flipped by hand passes NULL and behaves as before. */
typedef struct xml_prep xml_prep_t;

typedef struct {
    cheats_session_t *s;
    int               wait;
    int               scan; /* waiting: a pattern not in the readable part of its module */
    const char       *title; /* the game the watcher is applying to (no running-game lookup) */
    xml_prep_t       *prep;  /* an XML entry's parsed file, kept by the watcher (xml_prep_t) */
} apply_hook_t;

/* An XML patch entry as its file has it: parsed once per watcher session instead of on every try
 * (the start-up window tries every few ms). Freed with the session's cheat list. */
struct xml_prep {
    int        state;  /* 0 not loaded, 1 loaded, -1 the file or entry cannot be read */
    gp_meta_t  m;
    gp_line_t *lines;
    int        nl;     /* <= 0: lines_err says why */
    char       lines_err[160];
};

static void xml_prep_free(xml_prep_t *p) {
    if (!p) return;
    free(p->lines);
    memset(p, 0, sizeof *p);
}

static void xml_prep_load(const cheat_mod_t *mod, xml_prep_t *p) {
    memset(p, 0, sizeof *p);
    char *x = xml_load_text(mod->xml_path);
    if (!x || gp_meta(x, mod->xml_entry, &p->m) != 0) {
        free(x);
        p->state = -1;
        return;
    }
    p->nl = gp_lines(x, mod->xml_entry, &p->lines, p->lines_err, sizeof p->lines_err);
    free(x);
    p->state = 1;
}

/* After a failed apply: a page refused on FW 14 is the reason, whatever the step that met it says,
 * and trying again changes nothing. */
static void code_locked_reason(apply_hook_t *hk, char *err, size_t err_cap) {
    if (!g_code_locked) return;
    if (hk) hk->wait = hk->scan = 0;
    if (err) snprintf(err, err_cap, "%s", CHEAT_CODE_REFUSED_TEXT);
}

static void hook_wait(apply_hook_t *hk) {
    if (hk) hk->wait = 1;
}

static void hook_before_write(apply_hook_t *hk) {
    if (hk && hk->s) cheats_session_before_write(hk->s);
}

/* An applied entry's locations from its record, with `cur` read from the game now. NULL with err
 * set (and the hook told to wait when a location cannot be read). */
static cheat_loc_t *xml_record_locs(pid_t pid, const xml_applied_t *a, apply_hook_t *hk, char *err,
                                    size_t err_cap) {
    cheat_loc_t *locs = (cheat_loc_t *)calloc((size_t)a->n, sizeof *locs);
    if (!locs) {
        if (err) snprintf(err, err_cap, "out of memory");
        return NULL;
    }
    for (int i = 0; i < a->n; i++) {
        locs[i].addr = a->rec[i].addr;
        locs[i].len = a->rec[i].len;
        memcpy(locs[i].on, a->data + a->rec[i].at, (size_t)a->rec[i].len);
        memcpy(locs[i].off, a->data + a->rec[i].at + (size_t)a->rec[i].len, (size_t)a->rec[i].len);
        if (game_mem_read(pid, locs[i].addr, locs[i].cur, (size_t)locs[i].len) != 0) {
            if (err) snprintf(err, err_cap, "location 0x%lx cannot be read", (unsigned long)locs[i].addr);
            hook_wait(hk);
            free(locs);
            return NULL;
        }
    }
    return locs;
}

/* 1 when an applied entry's recorded locations still belong to the module they were found in:
 * it is loaded at the same base and size, and every location is inside it. Otherwise the memory
 * there may be something else now, and nothing is written to it. */
static int xml_record_current(pid_t pid, const xml_applied_t *a) {
    cheats_module_t now = { 0, 0 };
    int loaded = module_info(pid, a->handle, &now.base, &now.size, NULL, 0) == 0;
    for (int i = 0; i < a->n; i++)
        if (!cheats_loc_still_ours(&a->mod, loaded ? &now : NULL, (uint64_t)a->rec[i].addr,
                                   a->rec[i].len))
            return 0;
    return 1;
}

/* 1 when every byte is zero: a code page read before the game has loaded it. */
static int all_zero(const uint8_t *b, int len) {
    for (int i = 0; i < len; i++)
        if (b[i]) return 0;
    return 1;
}

static int xml_apply_on(pid_t pid, const char *title, cheat_mod_t *mod, const xml_prep_t *p,
                        apply_hook_t *hk, char *err, size_t err_cap);

/* Turn an XML game patch entry on or off: every line or none (cheat_plan_apply), only for the
 * game version and executable it names, only inside its module. Call with g_apply_lock held. */
static int xml_apply_locked(pid_t pid, cheat_mod_t *mod, int turn_on, const cheat_range_t *keep,
                            int n_keep, apply_hook_t *hk, char *err, size_t err_cap) {
    if (err && err_cap) err[0] = '\0';
    game_mem_ctx_t ctx = { .pid = pid };
    cheat_mem_ops_t ops = { .ctx = &ctx, .write = game_mem_write, .alive = game_alive };
    xml_applied_t *a = xml_applied_find(pid, mod->xml_path, mod->xml_entry);

    if (!turn_on || a) {
        if (turn_on || !a) return 0; /* already on / never applied to this game session */
        if (!xml_record_current(pid, a)) {
            /* its module moved or went: what was patched is gone with it */
            xml_applied_free(a);
            return 0;
        }
        cheat_loc_t *locs = xml_record_locs(pid, a, NULL, err, err_cap);
        if (!locs) return -1;
        int rc = cheat_plan_apply(locs, a->n, 0, keep, n_keep, &ops, err, err_cap);
        if (rc == 0) xml_applied_free(a);
        free(locs);
        return rc;
    }

    char title[MAX_TITLE_ID] = "";
    if (hk && hk->title && hk->title[0]) {
        /* The watcher knows the game it is applying to (a launch is seen before the 2 s
         * running-game cache would list it). */
        snprintf(title, sizeof title, "%s", hk->title);
    } else {
        intptr_t b0 = 0;
        if (get_running_game_cached(title, sizeof title, &b0) != pid) {
            if (err) snprintf(err, err_cap, "no game is currently running");
            hook_wait(hk); /* gone, or not seen yet: the next pass knows */
            return -1;
        }
    }
    xml_prep_t *own = NULL;
    const xml_prep_t *pp = hk ? hk->prep : NULL;
    if (pp && !pp->state) xml_prep_load(mod, hk->prep);
    if (!pp) {
        own = (xml_prep_t *)malloc(sizeof *own);
        if (!own) {
            if (err) snprintf(err, err_cap, "out of memory");
            return -1;
        }
        xml_prep_load(mod, own);
        pp = own;
    }
    int rc = xml_apply_on(pid, title, mod, pp, hk, err, err_cap);
    xml_prep_free(own);
    free(own);
    return rc;
}

/* Turning an XML entry on (xml_apply_locked): from its parsed file `p`. */
static int xml_apply_on(pid_t pid, const char *title, cheat_mod_t *mod, const xml_prep_t *p,
                        apply_hook_t *hk, char *err, size_t err_cap) {
    game_mem_ctx_t ctx = { .pid = pid };
    cheat_mem_ops_t ops = { .ctx = &ctx, .write = game_mem_write, .alive = game_alive };
    if (p->state != 1) {
        if (err) snprintf(err, err_cap, "the patch file cannot be read");
        return -1;
    }
    const gp_meta_t m = p->m;
    game_ver_t gv;
    game_versions_of(pid, title, &gv);
    if (!gp_version_ok(m.app_ver, gv.content, gv.app)) {
        if (err) {
            if (gv.content[0] || gv.app[0])
                snprintf(err, err_cap, "this patch is for game version %s; the game is %s",
                         m.app_ver[0] ? m.app_ver : "(none)", gv.content[0] ? gv.content : gv.app);
            else
                snprintf(err, err_cap, "the game's version cannot be read; this patch is for %s",
                         m.app_ver[0] ? m.app_ver : "(none)");
        }
        return -1;
    }
    char exe[256] = "", base_path[256] = "", why[320] = "";
    uint64_t mbase = 0, msize = 0;
    (void)module_info(pid, 0, &mbase, &msize, exe, sizeof exe);
    /* The patch's base must be one of the game's own modules, as for every other cheat write
     * (phys_write_allowed). In a PS4 game's process handle 0 is another module (#920): a patch
     * with no AppElf took it as the game's code and, with no original bytes to compare, wrote into
     * it. Said before the AppElf check, whose "the game runs <that module>" would mislead. */
    if (!gp_elf_is_module(m.app_elf) && !cheat_patch_base_ok(0, exe, why, sizeof why)) {
        if (err) snprintf(err, err_cap, "%s", why);
        return -1;
    }
    if (!gp_elf_is_module(m.app_elf) && !gp_elf_ok(m.app_elf, exe)) {
        const char *b = strrchr(exe, '/');
        if (err) snprintf(err, err_cap, "this patch is for %s; the game runs %s", m.app_elf, b ? b + 1 : exe);
        return -1;
    }
    uint32_t handle = 0;
    if (gp_elf_is_module(m.app_elf) && (locked_dynlib_handle(pid, m.app_elf, &handle) != 0 || !handle)) {
        if (err) snprintf(err, err_cap, "%s is not loaded by the game", m.app_elf);
        hook_wait(hk);
        return -1;
    }
    if (module_info(pid, handle, &mbase, &msize, base_path, sizeof base_path) != 0 || !mbase || !msize) {
        if (handle == 0) {
            exe_not_loaded(pid, err, err_cap);
        } else if (err) {
            cheat_exe_seen_t mod_seen = { .found = 1, .base = mbase, .size = msize };
            char mod_text[160];
            snprintf(mod_seen.path, sizeof mod_seen.path, "%s", m.app_elf);
            cheat_exe_describe(&mod_seen, mod_text, sizeof mod_text);
            snprintf(err, err_cap, "the game's code is not loaded yet; try again (%s)", mod_text);
        }
        hook_wait(hk);
        return -1;
    }
    /* Again on the module the lines are placed in (a .prx AppElf, or handle 0 read just now). */
    if (!cheat_patch_base_ok(handle, base_path, why, sizeof why)) {
        if (err) snprintf(err, err_cap, "%s", why);
        return -1;
    }

    const gp_line_t *lines = p->lines;
    int nl = p->nl;
    if (nl <= 0) {
        if (err) snprintf(err, err_cap, "%s", p->lines_err[0] ? p->lines_err : "patch has no lines");
        return -1;
    }
    int64_t *site = (int64_t *)malloc((size_t)nl * sizeof(int64_t));
    int64_t *tgt = (int64_t *)malloc((size_t)nl * sizeof(int64_t));
    cheat_loc_t *locs = NULL;
    int n = 0, cap = 0, rc = 0, partial = 0;
    if (!site || !tgt) {
        if (err) snprintf(err, err_cap, "out of memory");
        rc = -1;
    } else {
        xml_scan(pid, mbase, msize, lines, nl, site, tgt, &partial);
    }
    uint8_t *site_b = (uint8_t *)malloc(GP_PATTERN_MAX), *cave_b = (uint8_t *)malloc(GP_VALUE_MAX + 5);
    if (rc == 0 && (!site_b || !cave_b)) {
        if (err) snprintf(err, err_cap, "out of memory");
        rc = -1;
    }
    for (int i = 0; i < nl && rc == 0; i++) {
        const gp_line_t *l = &lines[i];
        if (l->by_pattern && site[i] < 0) {
            if (partial) {
                /* part of the module could not be read: it may not be loaded yet (the watcher
                 * waits for that only so long, cheats_session.h CHEATS_SESSION_SCAN_WAITS) */
                if (err) snprintf(err, err_cap, "line %d: its pattern is not in the readable part of the game yet; nothing was written", i + 1);
                hook_wait(hk);
                if (hk) hk->scan = 1;
            } else if (err) {
                snprintf(err, err_cap, "line %d: its pattern is not in the game (another game version?); nothing was written", i + 1);
            }
            rc = -1;
            break;
        }
        intptr_t addr = l->by_pattern ? (intptr_t)(site[i] + l->match_offset) : (intptr_t)(mbase + l->offset);
        if (l->kind == GP_WRITE || l->kind == GP_MASK) {
            rc = xml_push(&locs, &n, &cap, addr, l->value, l->value_len);
        } else if (l->kind == GP_CALL) {
            uint8_t call[5];
            if (game_mem_read(pid, addr, call, 5) != 0) {
                if (err) snprintf(err, err_cap, "line %d: 0x%lx cannot be read yet; nothing was written", i + 1, (unsigned long)addr);
                hook_wait(hk);
                rc = -1;
                break;
            }
            if (call[0] != 0xE8 && call[0] != 0xE9) {
                if (err) snprintf(err, err_cap, "line %d: no call at 0x%lx; nothing was written", i + 1, (unsigned long)addr);
                rc = -1;
                break;
            }
            int32_t rel;
            memcpy(&rel, call + 1, 4);
            rc = xml_push(&locs, &n, &cap, addr + 5 + rel, l->value, l->value_len);
        } else if (l->kind == GP_JUMP32) {
            if (tgt[i] < 0 || gp_jump32((uint64_t)addr, (uint64_t)tgt[i], l->jump_size, l->value, l->value_len, site_b, cave_b) != 0) {
                if (err) snprintf(err, err_cap, "line %d: its code cave is not in the game; nothing was written", i + 1);
                rc = -1;
                break;
            }
            /* the cave first: the planner keeps file order, so nothing jumps there before it is filled */
            rc = xml_push(&locs, &n, &cap, (intptr_t)tgt[i], cave_b, l->value_len + 5);
            if (rc == 0) rc = xml_push(&locs, &n, &cap, addr, site_b, l->jump_size);
        }
        if (rc != 0 && err && !err[0]) snprintf(err, err_cap, "patch is too large for the engine");
    }
    free(site_b);
    free(cave_b);
    free(site);
    free(tgt);

    for (int i = 0; i < n && rc == 0; i++) {
        cheat_loc_t *l = &locs[i];
        uint64_t a0 = (uint64_t)l->addr;
        if (!cheat_addr_ok(l->addr, l->len) || a0 < mbase || a0 + (uint64_t)l->len > mbase + msize) {
            if (err) snprintf(err, err_cap, "a line writes outside %s (0x%lx); nothing was written",
                              m.app_elf[0] ? m.app_elf : "the game's code", (unsigned long)l->addr);
            rc = -1;
            break;
        }
        if (!use_mdbg()) {
            char why[160] = "";
            int transient = 0;
            if (!phys_write_allowed(pid, l->addr, (size_t)l->len, why, sizeof why, &transient)) {
                if (err) snprintf(err, err_cap, "0x%lx is not the game's own memory (%s); nothing was written",
                                  (unsigned long)l->addr, why);
                if (transient) hook_wait(hk);
                rc = -1;
                break;
            }
        }
        if (game_mem_read(pid, l->addr, l->cur, (size_t)l->len) != 0) {
            if (err) snprintf(err, err_cap, "0x%lx cannot be read; nothing was written", (unsigned long)l->addr);
            hook_wait(hk);
            rc = -1;
            break;
        }
        memcpy(l->off, l->cur, (size_t)l->len); /* the original is whatever is there now */
    }
    if (rc == 0 && hk && n > 0) {
        /* Every location reads zero where the patch writes code: a page the game has not loaded
         * yet. Written now, the load would overwrite it (an XML patch names no original bytes to
         * check, so this is the only sign). The watcher tries again. */
        int zero = 1, value = 0;
        for (int i = 0; i < n && zero; i++) {
            if (!all_zero(locs[i].cur, locs[i].len)) zero = 0;
            if (!all_zero(locs[i].on, locs[i].len)) value = 1;
        }
        if (zero && value) {
            if (err) snprintf(err, err_cap, "the game's code is not loaded yet; try again");
            hook_wait(hk);
            rc = -1;
        }
    }
    if (rc == 0 && n == 0) {
        if (err) snprintf(err, err_cap, "patch has no lines");
        rc = -1;
    }
    /* Only what can be recorded is written: without its record, turning it off finds nothing to
     * put back, says it is off and leaves the bytes in the game. */
    if (rc == 0 && !xml_applied_room(pid)) {
        if (err) snprintf(err, err_cap, "%d game patches are on already; turn one off first; nothing was written",
                          XML_APPLIED_MAX);
        rc = -1;
    }
    if (rc == 0) {
        hook_before_write(hk);
        rc = cheat_plan_apply(locs, n, 1, NULL, 0, &ops, err, err_cap);
    }
    if (rc == 0 && xml_applied_add(pid, mod->xml_path, mod->xml_entry, locs, n, handle, mbase, msize) != 0) {
        /* Out of memory for the record: take the patch out again (what is there now is its bytes). */
        for (int i = 0; i < n; i++) memcpy(locs[i].cur, locs[i].on, (size_t)locs[i].len);
        char undo_err[160] = "";
        int undo = cheat_plan_apply(locs, n, 0, NULL, 0, &ops, undo_err, sizeof undo_err);
        fprintf(stderr, "[cheats] %s #%d applied but not recorded; %s\n", mod->xml_path, mod->xml_entry,
                undo == 0 ? "taken out again" : "restart the game to remove it");
        if (err) snprintf(err, err_cap, "out of memory; %s", undo == 0 ? "nothing was left written" : undo_err);
        rc = -1;
    }
    free(locs);
    return rc;
}

/* Put an applied XML entry back after the game undid it (#627): its recorded bytes, at its
 * recorded addresses (its patterns cannot be found again once patched). Without a record it is
 * applied afresh. Call with g_apply_lock held. */
static int xml_reapply_locked(pid_t pid, cheat_mod_t *mod, apply_hook_t *hk, char *err,
                              size_t err_cap) {
    if (err && err_cap) err[0] = '\0';
    xml_applied_t *a = xml_applied_find(pid, mod->xml_path, mod->xml_entry);
    if (!a) return xml_apply_locked(pid, mod, 1, NULL, 0, hk, err, err_cap);
    if (!xml_record_current(pid, a)) {
        /* The module moved or was unloaded: its recorded addresses may be other memory now.
         * Write nothing; the next try applies it afresh (finds its patterns again). */
        xml_applied_free(a);
        if (err) snprintf(err, err_cap, "the game's code moved; it will be applied again");
        hook_wait(hk);
        return -1;
    }
    cheat_loc_t *locs = xml_record_locs(pid, a, hk, err, err_cap);
    if (!locs) return -1;
    int rc = 0;
    for (int i = 0; i < a->n && rc == 0 && !use_mdbg(); i++) {
        char why[160] = "";
        int transient = 0;
        if (!phys_write_allowed(pid, locs[i].addr, (size_t)locs[i].len, why, sizeof why, &transient)) {
            if (err) snprintf(err, err_cap, "0x%lx is not the game's own memory (%s); nothing was written",
                              (unsigned long)locs[i].addr, why);
            if (transient) hook_wait(hk);
            rc = -1;
        }
    }
    if (rc == 0) {
        game_mem_ctx_t ctx = { .pid = pid };
        cheat_mem_ops_t ops = { .ctx = &ctx, .write = game_mem_write, .alive = game_alive };
        hook_before_write(hk);
        rc = cheat_plan_apply(locs, a->n, 1, NULL, 0, &ops, err, err_cap);
    }
    free(locs);
    return rc;
}

/* Apply or remove one cheat, all of its locations or none of them (cheat_plan_apply does the
 * checking, ordering and rollback). `keep` lists the locations of the title's other enabled
 * cheats, so turning this one off leaves a code cave they share alone.
 *
 * The game keeps running while the writes land, as with CheatRunner: stopping it (ptrace, or
 * SIGSTOP, which also tells SceSysCore through SIGCHLD) froze games. What keeps a thread from
 * running half a cheat is the write order: caves before the jumps into them when turning on,
 * the jumps restored before their caves when turning off.
 *
 * Returns 0 when the cheat is in the asked-for state (including "it already was"). With a hook
 * (the watcher), a location holding all zeros where the cheat expects code waits for the game to
 * load it instead of failing as another game version. */
static int apply_mod_locked(pid_t pid, intptr_t base, cheat_mod_t *mod, int turn_on,
                            const cheat_range_t *keep, int n_keep, apply_hook_t *hk, char *err,
                            size_t err_cap) {
    if (mod->xml_path[0]) return xml_apply_locked(pid, mod, turn_on, keep, n_keep, hk, err, err_cap);
    /* "button" type always writes "on" regardless of turn_on */
    int write_on = (strcmp(mod->type, "button") == 0) ? 1 : turn_on;

    cheat_loc_t *locs = locs_for(mod);
    if (!locs) {
        if (err) snprintf(err, err_cap, "out of memory");
        return -1;
    }
    int n = resolve_mod_locs(pid, base, mod, locs, err, err_cap);
    int rc = n > 0 ? 0 : -1;
    if (n == -2) hook_wait(hk);

    /* The watcher: is the game's code there yet? Only reads, before the module-list walk each
     * location's write check costs (phys_write_allowed): the start-up window asks every few ms. */
    for (int i = 0; i < n && rc == 0 && hk && write_on; i++) {
        cheat_loc_t *l = &locs[i];
        if (game_mem_read(pid, l->addr, l->cur, (size_t)l->len) != 0) {
            if (err) snprintf(err, err_cap, "location %d (0x%lx) cannot be read",
                              i + 1, (unsigned long)l->addr);
            hook_wait(hk);
            rc = -1;
        } else if (cheat_loc_state(l) == CHEAT_LOC_MISMATCH && all_zero(l->cur, l->len) &&
                   !all_zero(l->off, l->len)) {
            if (err) snprintf(err, err_cap, "the game's code is not loaded yet; try again");
            hook_wait(hk);
            rc = -1;
        }
    }

    for (int i = 0; i < n && rc == 0; i++) {
        cheat_loc_t *l = &locs[i];
        if (!use_mdbg()) {
            char why[160] = "";
            int transient = 0;
            if (!phys_write_allowed(pid, l->addr, (size_t)l->len, why, sizeof(why), &transient)) {
                if (!write_on && !transient) { /* never written there: nothing to put back */
                    free(locs);
                    return 0;
                }
                if (err) snprintf(err, err_cap,
                                  "location %d (0x%lx) is not the game's own memory (%s); "
                                  "nothing was written",
                                  i + 1, (unsigned long)l->addr, why);
                if (transient) hook_wait(hk);
                rc = -1;
                break;
            }
        }
        if (game_mem_read(pid, l->addr, l->cur, (size_t)l->len) != 0) {
            if (err) snprintf(err, err_cap, "location %d (0x%lx) cannot be read",
                              i + 1, (unsigned long)l->addr);
            hook_wait(hk);
            rc = -1;
        }
    }
    for (int i = 0; i < n && rc == 0 && hk && write_on; i++) {
        const cheat_loc_t *l = &locs[i];
        if (cheat_loc_state(l) != CHEAT_LOC_MISMATCH) continue;
        if (all_zero(l->cur, l->len) && !all_zero(l->off, l->len)) {
            if (err) snprintf(err, err_cap, "the game's code is not loaded yet; try again");
            hook_wait(hk);
        } else if (err) {
            snprintf(err, err_cap, "doesn't match this game version (location %d holds other bytes)",
                     i + 1);
        }
        rc = -1;
    }

    if (rc == 0 && (write_on || !cheat_absent(locs, n))) {
        game_mem_ctx_t ctx = { .pid = pid };
        cheat_mem_ops_t ops = { .ctx = &ctx, .write = game_mem_write, .alive = game_alive };
        hook_before_write(hk);
        rc = cheat_plan_apply(locs, n, write_on, keep, n_keep, &ops, err, err_cap);
    }

    free(locs);
    return rc;
}

/* One apply at a time: the PC app, the console page and the watcher can all ask at once, and
 * two applies of overlapping cheats must not interleave their reads and writes. The toggle
 * state file is written under the same lock. */
static pthread_mutex_t g_apply_lock = PTHREAD_MUTEX_INITIALIZER;

/* ── Background watcher thread ───────────────────────────────────── */

/* Is this cheat file's "name" actually a game's name?
 *
 * Measured against the published repos: plenty of cheat files carry a title id
 * ("PPSA21564") or a content id ("PPSA23226_00-GAME000000000000") in the name
 * field. Announcing "1 cheat applied to PPSA23226_00-GAME000000000000" on the
 * player's TV is worse than announcing the title id, because it reads as
 * corruption rather than as a missing name. The client applies the same test
 * to what it displays. */
static int is_usable_game_name(const char *name, const char *title_id) {
    if (!name || !name[0]) return 0;
    /* A bare title id tells the player nothing they do not have already. */
    if (title_id && title_id[0] && strcasecmp(name, title_id) == 0) return 0;
    /* Content ids embed the title id followed by '_' or '-'. */
    if (title_id && title_id[0]) {
        size_t n = strlen(title_id);
        if (strncasecmp(name, title_id, n) == 0 &&
            (name[n] == '_' || name[n] == '-')) return 0;
    }
    return 1;
}

static uint64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

/* One watcher pass of the crash guard: a game that keeps closing right after its saved cheats
 * were applied is paused (cheats_guard.h). */
static void guard_step(cheats_guard_t *g, pid_t pid) {
    int r = cheats_guard_tick(g, (int)pid, mono_ms());
    if (r == CHEATS_GUARD_NONE) return;
    cheats_marker_clear(CHEATS_ROOT);
    if (r != CHEATS_GUARD_HOLD) return;
    char msg[224];
    if (cheats_hold(CHEATS_STATE_DIR, g->strike_title) != 0)
        fprintf(stderr, "[cheats] could not pause %s\n", g->strike_title);
    snprintf(msg, sizeof(msg),
             "%s closed right after its cheats were applied, twice. Its cheats are paused; "
             "switch one in PS5Upload to resume.",
             g->strike_title);
    notif_send_serialised(msg, NOTIF_LEVEL_WARN);
}

/* ── Automatic apply: one session per game process (#627) ─────────────
 *
 * The watcher used to try a game's saved cheats once, when it first saw the process; early in a
 * launch the code is often not loaded yet, the apply failed and nothing tried again, so a switch
 * read On with nothing applied. cheats_session.c now keeps a status per switched-on cheat for as
 * long as the game runs (waiting / applied / failed / changed), tries the waiting ones again,
 * re-reads the applied ones and puts back what the game undid. This is its glue: the cheats it
 * lists, the memory work it calls back, and the status the mod list shows. */

/* A stable key for a cheat: its file and its place in it. */
static uint64_t mod_key(const char *path, int mi, int is_patch) {
    uint64_t h = 1469598103934665603ull;
    for (const char *p = path; *p; p++) {
        h ^= (uint8_t)*p;
        h *= 1099511628211ull;
    }
    h ^= (uint64_t)(unsigned)mi + (is_patch ? 0x9e3779b97f4a7c15ull : 0);
    h *= 1099511628211ull;
    return h;
}

typedef struct {
    cheat_mod_t *mod;       /* a copy, as loaded */
    uint64_t     key;
    int          flat;      /* index in the mod list; -1 for an always-on patch */
    int          from_file; /* switched on by the cheat file itself (_sonic_enabled) */
    xml_prep_t  *prep;      /* an XML entry, parsed at its first try */
    unsigned     on_gen;    /* still_on() was read at this g_switch_gen ... */
    int          on_known;  /* ... (1) and said on */
} sess_slot_t;

/* The running game's switched-on cheats, loaded again only when a cheat file or the saved
 * switches change. Everything from here to the snapshot is touched only under g_pass_lock. */
static pthread_mutex_t g_pass_lock = PTHREAD_MUTEX_INITIALIZER;
static sess_slot_t g_slots[CHEATS_SESSION_MAX_ITEMS];
static int g_nslots;
static uint64_t g_slots_sig;
static char g_slots_game[CHEATS_SESSION_NAME_MAX];
static cheats_session_t g_sess;
static cheats_guard_t g_guard;

typedef struct {
    pid_t    pid;
    intptr_t base;
    char     title[MAX_TITLE_ID];
    int      force;
    int      fast;  /* a start-up window pass: the switches are read again only when they change */
    int      touched; /* program code was reached on FW >= 14.00 (code_touch) */
} pass_ctx_t;

/* The automatic apply running now; under g_apply_lock. NULL for a switch flipped by hand. */
static cheats_session_t *g_touch_sess;
static pass_ctx_t *g_touch_pass;
/* Under g_pass_lock: the marker stays from one fast pass to the next while a cheat waits for code
 * that can crash the PS5 (they are milliseconds apart); the next full pass takes it away. */
static int g_marker_held;
static int g_marker_synced;

static void code_touch(void) {
    if (!g_touch_sess || !g_touch_sess->arming) return;
    cheats_session_before_touch(g_touch_sess);
    g_touch_pass->touched = 1;
    if (!g_marker_synced) cheats_marker_sync(CHEATS_ROOT);
    g_marker_synced = 1;
}

static void sig_mix(uint64_t *h, const void *p, size_t n) {
    const uint8_t *b = (const uint8_t *)p;
    for (size_t i = 0; i < n; i++) {
        *h ^= b[i];
        *h *= 1099511628211ull;
    }
}

static void sig_stat(uint64_t *h, const char *path) {
    struct stat st;
    if (stat(path, &st) != 0) return;
    sig_mix(h, &st.st_mtim.tv_sec, sizeof st.st_mtim.tv_sec);
    sig_mix(h, &st.st_mtim.tv_nsec, sizeof st.st_mtim.tv_nsec);
    sig_mix(h, &st.st_size, sizeof st.st_size);
}

/* Which cheat and patch files the title has, as they are now, and its saved switches. */
static uint64_t files_sig(const char *title) {
    uint64_t h = 1469598103934665603ull;
    sig_mix(&h, title, strlen(title));
    found_file_t files[16];
    for (int pt = 0; pt < 2; pt++) {
        int n = find_cheat_files(title, files, 16, pt);
        sig_mix(&h, &n, sizeof n);
        for (int i = 0; i < n; i++) {
            sig_mix(&h, files[i].path, strlen(files[i].path));
            sig_stat(&h, files[i].path);
        }
    }
    char sp[MAX_CHEAT_FILEPATH];
    state_path(title, sp, sizeof sp);
    sig_stat(&h, sp);
    return h | 1; /* never 0: 0 means "load again" */
}

static void slots_free(void) {
    for (int i = 0; i < g_nslots; i++) {
        if (g_slots[i].mod) cheat_mod_clear(g_slots[i].mod);
        free(g_slots[i].mod);
        xml_prep_free(g_slots[i].prep);
        free(g_slots[i].prep);
    }
    memset(g_slots, 0, sizeof g_slots);
    g_nslots = 0;
}

/* Load the title's always-on patches and switched-on cheats. 0, or -1 (out of memory). */
static int slots_load(const char *title) {
    slots_free();
    g_slots_game[0] = '\0';
    cheat_file_t *cf = cheat_file_new();
    if (!cf) return -1;
    for (int pt = 1; pt >= 0; pt--) {
        found_file_t files[16];
        int n = find_cheat_files(title, files, 16, pt);
        if (pt) atomic_store(&g_patches_last, n);
        int flat = 0;
        for (int fi = 0; fi < n; fi++) {
            /* A file that fails to load lists no mods, so it adds nothing to the flat numbering
             * (cheats_list_mods skips it the same way). */
            if (load_cheat_file(files[fi].path, files[fi].format, cf) != 0) continue;
            int from_file[MAX_MODS_PER_FILE];
            for (int mi = 0; mi < cf->mod_count; mi++) from_file[mi] = cf->mods[mi].enabled;
            if (!pt) cheats_load_state(title, cf, flat);
            for (int mi = 0; mi < cf->mod_count && g_nslots < CHEATS_SESSION_MAX_ITEMS; mi++) {
                cheat_mod_t *m = &cf->mods[mi];
                /* Patches are always on. A cheat's button is one press, never a saved switch. */
                if (!pt && (!m->enabled || strcmp(m->type, "button") == 0)) continue;
                sess_slot_t *sl = &g_slots[g_nslots];
                sl->mod = (cheat_mod_t *)malloc(sizeof(cheat_mod_t));
                if (!sl->mod || cheat_mod_copy(sl->mod, m) != 0) {
                    free(sl->mod);
                    sl->mod = NULL;
                    cheat_file_free(cf);
                    slots_free();
                    return -1;
                }
                sl->key = mod_key(files[fi].path, mi, pt);
                sl->flat = pt ? -1 : flat + mi;
                sl->from_file = pt ? 1 : from_file[mi];
                g_nslots++;
                if (!g_slots_game[0] && is_usable_game_name(cf->game_name, title))
                    snprintf(g_slots_game, sizeof g_slots_game, "%s", cf->game_name);
            }
            if (!pt) flat += cf->mod_count;
        }
    }
    cheat_file_free(cf);
    return 0;
}

static sess_slot_t *slot_of(const cheats_item_t *it) {
    if (it->slot < 0 || it->slot >= g_nslots || g_slots[it->slot].key != it->key) return NULL;
    return &g_slots[it->slot];
}

static int sess_engine_on(void *ctx) {
    (void)ctx;
    return atomic_load(&g_engine_enabled);
}

static int sess_held(void *ctx, const char *title) {
    (void)ctx;
    return cheats_held(CHEATS_STATE_DIR, title);
}

static int sess_list(void *ctx, const char *title, cheats_item_t *items, int max, char *game,
                     size_t game_cap) {
    (void)ctx;
    uint64_t sig = files_sig(title);
    if (sig != g_slots_sig) {
        if (slots_load(title) != 0) {
            g_slots_sig = 0;
            return -1;
        }
        g_slots_sig = sig;
    }
    int k = 0;
    for (int i = 0; i < g_nslots && k < max; i++, k++) {
        memset(&items[k], 0, sizeof items[k]);
        items[k].key = g_slots[i].key;
        items[k].flat = g_slots[i].flat;
        items[k].slot = i;
        items[k].silent = g_slots[i].mod->silent;
        snprintf(items[k].name, sizeof items[k].name, "%s",
                 g_slots[i].mod->name[0] ? g_slots[i].mod->name : "Cheat");
    }
    snprintf(game, game_cap, "%s", g_slots_game);
    return k;
}

/* Still switched on: the toggle writes the state (or, when that fails, its pending off) under
 * g_apply_lock, so a switch turned off while this pass was running is not put back on. A cheat
 * its file switches on is on only until the player turns it off (#627). Call with g_apply_lock
 * held. */
static int still_on(const char *title, const sess_slot_t *sl) {
    if (sl->flat < 0) return 1;
    char *st = state_read(title);
    int on = cheats_effective_on(st, sl->flat, sl->from_file, offs_has(title, sl->flat));
    free(st);
    return on;
}

/* still_on for the start-up window's passes: the switches are read again only after a toggle
 * changed them (g_switch_gen); a full pass always reads them. Call with g_apply_lock held. */
static int still_on_pass(const pass_ctx_t *c, sess_slot_t *sl) {
    unsigned gen = atomic_load(&g_switch_gen);
    if (c->fast && sl->on_known && sl->on_gen == gen) return 1;
    int on = still_on(c->title, sl);
    sl->on_known = on;
    sl->on_gen = gen;
    return on;
}

static int sess_apply(void *vctx, cheats_session_t *s, const cheats_item_t *it, int reapply,
                      char *why, size_t why_cap) {
    pass_ctx_t *c = (pass_ctx_t *)vctx;
    sess_slot_t *sl = slot_of(it);
    if (!sl) return CHEATS_OUT_GONE;
    cheat_mod_t *mod = sl->mod;
    apply_hook_t hk = { .s = s, .wait = 0, .title = c->title };
    if (mod->xml_path[0] && !sl->prep) sl->prep = (xml_prep_t *)calloc(1, sizeof *sl->prep);
    hk.prep = sl->prep; /* NULL (out of memory): parsed on each try, as a toggle does */
    int rc;
    pthread_mutex_lock(&g_apply_lock);
    if ((!c->force && !atomic_load(&g_engine_enabled)) || !still_on_pass(c, sl)) {
        pthread_mutex_unlock(&g_apply_lock);
        return CHEATS_OUT_GONE;
    }
    /* Its file is locked to another game version (#1175): left out without a word, every
     * launch; the apps show why. Checked here, against this process, not when the files were
     * read: the game can be updated while they stay the same. */
    if (mod->ver_lock) {
        game_ver_t gv;
        game_versions_of(c->pid, c->title, &gv);
        if (mod_locked_out(mod, &gv)) {
            pthread_mutex_unlock(&g_apply_lock);
            return CHEATS_OUT_GONE;
        }
    }
    g_code_locked = 0;
    g_touch_pass = c;
    g_touch_sess = s;
    if (mod->xml_path[0]) {
        rc = reapply ? xml_reapply_locked(c->pid, mod, &hk, why, why_cap)
                     : xml_apply_locked(c->pid, mod, 1, NULL, 0, &hk, why, why_cap);
    } else {
        intptr_t mb = c->base;
        if (mod->module_name[0]) mb = resolve_module_base(c->pid, mod->module_name);
        if (mb <= 0) {
            if (mod->module_name[0])
                snprintf(why, why_cap, "module %s is not loaded yet", mod->module_name);
            else
                exe_not_loaded(c->pid, why, why_cap);
            hk.wait = 1;
            rc = -1;
        } else {
            rc = apply_mod_locked(c->pid, mb, mod, 1, NULL, 0, &hk, why, why_cap);
        }
    }
    if (rc != 0) code_locked_reason(&hk, why, why_cap);
    g_touch_sess = NULL;
    g_touch_pass = NULL;
    pthread_mutex_unlock(&g_apply_lock);
    if (rc == 0) {
        if (sl->flat < 0) atomic_fetch_add(&g_patches_total, 1);
        return CHEATS_OUT_APPLIED;
    }
    if (hk.scan) return CHEATS_OUT_WAITING_SCAN;
    /* The game closed under the apply: not a failure, the next pass starts over. */
    if (hk.wait || (kill(c->pid, 0) != 0 && errno == ESRCH)) return CHEATS_OUT_WAITING;
    return CHEATS_OUT_FAILED;
}

/* What the locations hold now (cur filled in). */
static int classify_locs(const cheat_loc_t *l, int n) {
    int off = 0;
    for (int i = 0; i < n; i++) {
        int st = cheat_loc_state(&l[i]);
        if (st == CHEAT_LOC_MISMATCH) {
            if (all_zero(l[i].cur, l[i].len) && !all_zero(l[i].off, l[i].len))
                return CHEATS_VERIFY_UNKNOWN; /* a page not loaded again yet */
            return CHEATS_VERIFY_CHANGED;
        }
        if (st == CHEAT_LOC_OFF) off++;
    }
    return off ? CHEATS_VERIFY_REVERTED : CHEATS_VERIFY_ON;
}

static int sess_verify(void *vctx, const cheats_item_t *it) {
    pass_ctx_t *c = (pass_ctx_t *)vctx;
    sess_slot_t *sl = slot_of(it);
    if (!sl) return CHEATS_VERIFY_UNKNOWN;
    cheat_mod_t *mod = sl->mod;
    if (strcmp(mod->type, "button") == 0) return CHEATS_VERIFY_ON; /* one press, nothing to keep */
    int v = CHEATS_VERIFY_UNKNOWN;
    pthread_mutex_lock(&g_apply_lock);
    if (mod->xml_path[0]) {
        xml_applied_t *a = xml_applied_find(c->pid, mod->xml_path, mod->xml_entry);
        if (a && !xml_record_current(c->pid, a)) {
            v = CHEATS_VERIFY_REVERTED; /* its module moved: the re-apply finds it again */
        } else {
            cheat_loc_t *locs = a ? xml_record_locs(c->pid, a, NULL, NULL, 0) : NULL;
            if (locs) v = classify_locs(locs, a->n);
            free(locs);
        }
    } else {
        intptr_t mb = mod->module_name[0] ? resolve_module_base(c->pid, mod->module_name) : c->base;
        cheat_loc_t *locs = locs_for(mod);
        int n = (locs && mb > 0) ? resolve_mod_locs(c->pid, mb, mod, locs, NULL, 0) : -1;
        int ok = n > 0;
        for (int i = 0; i < n && ok; i++)
            if (game_mem_read(c->pid, locs[i].addr, locs[i].cur, (size_t)locs[i].len) != 0) ok = 0;
        if (ok) v = classify_locs(locs, n);
        free(locs);
    }
    pthread_mutex_unlock(&g_apply_lock);
    return v;
}

static void sess_marker_set(void *ctx, const char *title) {
    (void)ctx;
    if (g_marker_held) return; /* still there from the pass before */
    cheats_marker_set(CHEATS_ROOT, title);
    g_marker_synced = 0;
}

static void sess_marker_clear(void *ctx) {
    const pass_ctx_t *c = (const pass_ctx_t *)ctx;
    if (c->fast && c->touched) {
        g_marker_held = 1;
        return;
    }
    g_marker_held = 0;
    cheats_marker_clear(CHEATS_ROOT);
}

static void sess_guard_applied(void *ctx, const char *title, int pid, uint64_t now_ms) {
    (void)ctx;
    g_marker_held = 0; /* the guard's window has it now */
    cheats_guard_applied(&g_guard, title, pid, now_ms);
}

/* A guard window is running for this game (guard_step and the pass both run under g_pass_lock,
 * so this is what the guard will act on). */
static int sess_guard_watching(void *ctx, const char *title, int pid) {
    (void)ctx;
    return g_guard.title[0] && g_guard.pid == pid && strcmp(g_guard.title, title) == 0;
}

static void sess_notify(void *ctx, const char *msg, int warn) {
    (void)ctx;
    notif_send_serialised(msg, warn ? NOTIF_LEVEL_WARN : NOTIF_LEVEL_INFO);
}

static void sess_log(void *ctx, const char *msg) {
    (void)ctx;
    fprintf(stderr, "[cheats] %s\n", msg);
}

/* What the mod list shows: the session's statuses, copied after each pass. Switches flipped by
 * hand reach the session through the mailbox (the toggle must not wait for a pass). */
typedef struct {
    int     flat;
    int     status;
    char    reason[CHEATS_SESSION_REASON_MAX];
    int     timed;    /* applied automatically: how long after the game started */
    int64_t after_ms; /* -1: the start was not seen */
    int     late;
} snap_ent_t;

#define SESS_MAIL_MAX 64
static pthread_mutex_t g_sess_lock = PTHREAD_MUTEX_INITIALIZER;
static struct {
    pid_t      pid;
    char       title[MAX_TITLE_ID];
    int        n;
    snap_ent_t e[CHEATS_SESSION_MAX_ITEMS];
} g_snap;
static struct {
    uint64_t key;
    int      on;
} g_mail[SESS_MAIL_MAX];
static int g_nmail;

/* Whether the watcher's last published status has the cheat at `flat` written into this game
 * process (applied, or applied and since changed by the game). */
static int sess_in_game(pid_t pid, int flat) {
    int in = 0;
    pthread_mutex_lock(&g_sess_lock);
    for (int i = 0; g_snap.pid == pid && i < g_snap.n; i++) {
        if (g_snap.e[i].flat != flat) continue;
        in = g_snap.e[i].status == CHEATS_ST_APPLIED || g_snap.e[i].status == CHEATS_ST_CHANGED;
        break;
    }
    pthread_mutex_unlock(&g_sess_lock);
    return in;
}

static void publish_snapshot(void) {
    pthread_mutex_lock(&g_sess_lock);
    g_snap.pid = g_sess.pid;
    snprintf(g_snap.title, sizeof g_snap.title, "%s", g_sess.title);
    g_snap.n = 0;
    for (int i = 0; i < g_sess.n; i++) {
        const cheats_entry_t *e = &g_sess.e[i];
        if (e->item.flat < 0) continue;
        snap_ent_t *d = &g_snap.e[g_snap.n++];
        d->flat = e->item.flat;
        d->status = e->status;
        snprintf(d->reason, sizeof d->reason, "%s", e->reason);
        d->after_ms = -1;
        d->late = 0;
        d->timed = cheats_session_timing(&g_sess, e->item.flat, &d->after_ms, &d->late);
    }
    pthread_mutex_unlock(&g_sess_lock);
}

/* A switch flipped by hand that applied: tell the next pass, and show it at once. */
static void sess_manual(pid_t pid, uint64_t key, int flat, int on) {
    pthread_mutex_lock(&g_sess_lock);
    if (g_nmail < SESS_MAIL_MAX) {
        g_mail[g_nmail].key = key;
        g_mail[g_nmail].on = on;
        g_nmail++;
    }
    if (g_snap.pid == pid) {
        int i = 0;
        while (i < g_snap.n && g_snap.e[i].flat != flat) i++;
        if (!on && i < g_snap.n) {
            g_snap.e[i] = g_snap.e[--g_snap.n];
        } else if (on && (i < g_snap.n || g_snap.n < CHEATS_SESSION_MAX_ITEMS)) {
            if (i == g_snap.n) g_snap.n++;
            g_snap.e[i].flat = flat;
            g_snap.e[i].status = CHEATS_ST_APPLIED;
            g_snap.e[i].reason[0] = '\0';
            g_snap.e[i].timed = 0; /* by hand: the player chose when */
        }
    }
    pthread_mutex_unlock(&g_sess_lock);
}

static uint64_t sess_now(void *ctx) {
    (void)ctx;
    return mono_ms();
}

/* One pass for the game running now. Call with g_pass_lock held. `fast` is a start-up window pass
 * (cheats_session_fast_pass): only the cheats still waiting are tried; a switch flipped by hand
 * since the last pass makes it a full one. */
static void run_pass_locked(pid_t pid, intptr_t base, const char *title, int force, int fast) {
    struct {
        uint64_t key;
        int      on;
    } mail[SESS_MAIL_MAX];
    pthread_mutex_lock(&g_sess_lock);
    int nm = g_nmail;
    memcpy(mail, g_mail, (size_t)nm * sizeof mail[0]);
    g_nmail = 0;
    pthread_mutex_unlock(&g_sess_lock);

    if (nm) fast = 0;
    if (!fast && g_marker_held) {
        g_marker_held = 0;
        cheats_marker_clear(CHEATS_ROOT);
    }
    if (pid > 0) {
        cheats_session_begin(&g_sess, (int)pid, title);
        if (nm) g_slots_sig = 0; /* the saved switches changed: list them again */
        for (int i = 0; i < nm; i++) cheats_session_manual(&g_sess, mail[i].key, mail[i].on);
    }
    pass_ctx_t c;
    memset(&c, 0, sizeof c);
    c.pid = pid;
    c.base = base;
    c.force = force;
    c.fast = fast;
    snprintf(c.title, sizeof c.title, "%s", title ? title : "");
    const cheats_session_ops_t ops = {
        .ctx = &c,
        .engine_on = sess_engine_on,
        .held = sess_held,
        .list = sess_list,
        .apply = sess_apply,
        .verify = sess_verify,
        .marker_set = sess_marker_set,
        .marker_clear = sess_marker_clear,
        .guard_applied = sess_guard_applied,
        .notify = sess_notify,
        .log = sess_log,
        .guard_watching = sess_guard_watching,
        .now_ms = sess_now,
    };
    if (fast)
        (void)cheats_session_fast_pass(&g_sess, mono_ms(), &ops);
    else
        (void)cheats_session_pass(&g_sess, (int)pid, c.title, mono_ms(), force, &ops);
    if (g_sess.pid <= 0) {
        slots_free();
        g_slots_sig = 0;
    }
    publish_snapshot();
}

/* ── Game launches (#627 follow-up) ──────────────────────────────────
 *
 * Some games read a setting once in their first seconds (Red Dead Redemption 2 reads its
 * frame-rate mode once), so a patch for it has to be written before that code runs. The watcher
 * used to look every 3 s through a 2 s cached game lookup, so it landed 3-9 s in: read back as
 * applied, and no effect.
 *
 * Now it hears each launch. SceSysCore starts every app; a kqueue tracking it
 * (EVFILT_PROC NOTE_FORK|NOTE_EXEC|NOTE_TRACK, as fakelib_overlay.c does) reports a game's exec
 * the moment it happens and wakes the watcher, which opens the session's start-up window
 * (cheats_session.h): the cheats still waiting for the game's code are tried every few ms. This is
 * the watcher's own kqueue, not the fakelib overlay's thread: that thread runs for every launch
 * too (fakelibs or not), but it spends up to 3 s per exec looking for a fakelib folder
 * (resolve_paths), so a second exec of the same launch reaches it seconds late, and it keeps
 * only the last child it saw. Without the kqueue (or for an exec it missed) a new game is still
 * found by the look the watcher makes every 500 ms while the engine is on and no game runs. */

/* A look found the game within this long of a look that found none: its start counts as seen,
 * at the earlier look (the time from launch is then an upper bound). */
#define LAUNCH_LOOK_MS     1500u
/* After a launch, how long to wait for the game's own executable (dynlib handle 0, eboot.bin)
 * before applying to whatever is loaded. */
#define LAUNCH_EXE_WAIT_MS 5000u

static int launch_watch_open(pid_t *syscore) {
    *syscore = proc_find_pid_by_name("SceSysCore.elf");
    if (*syscore <= 0) return -1;
    int kq = kqueue();
    if (kq < 0) return -1;
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)*syscore, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_CLEAR,
           NOTE_FORK | NOTE_EXEC | NOTE_TRACK, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) != 0) {
        close(kq);
        return -1;
    }
    return kq;
}

/* 1 with its title id when the process runs a game (an app that is not a system app, the same
 * test as find_running_game). */
static int game_title_of(pid_t pid, char *title, size_t cap) {
    app_info_t info;
    char tid[10];
    memset(&info, 0, sizeof info);
    if (sceKernelGetAppInfo(pid, &info) != 0 || info.app_id == 0 ||
        !app_info_title_id(&info, tid, sizeof tid) || strncmp(tid, "NPXS", 4) == 0)
        return 0;
    snprintf(title, cap, "%s", tid);
    return 1;
}

typedef struct {
    pid_t    pid; /* a game exec'd (0: none) */
    char     title[MAX_TITLE_ID];
    uint64_t at;
    int      exited; /* the watched game exited */
} launch_ev_t;

/* Wait up to `wait_ms` for a launch (or the watched game's exit). */
static void launch_wait(int *kq, pid_t syscore, uint64_t wait_ms, pid_t watched, launch_ev_t *ev) {
    memset(ev, 0, sizeof *ev);
    struct timespec ts = { (time_t)(wait_ms / 1000u), (long)(wait_ms % 1000u) * 1000000L };
    if (*kq < 0) {
        nanosleep(&ts, NULL);
        return;
    }
    struct kevent evs[8];
    int n = kevent(*kq, NULL, 0, evs, 8, &ts);
    uint64_t at = mono_ms();
    if (n < 0) {
        if (errno == EINTR) return;
        fprintf(stderr, "[cheats] the launch watch failed (errno %d); looking for new games every %u ms\n",
                errno, CHEATS_SESSION_IDLE_EVERY_MS);
        close(*kq);
        *kq = -1;
        nanosleep(&ts, NULL);
        return;
    }
    for (int i = 0; i < n; i++) {
        const struct kevent *e = &evs[i];
        if ((e->flags & EV_ERROR) || e->ident == (uintptr_t)syscore) continue;
        pid_t pid = (pid_t)e->ident;
        if ((e->fflags & NOTE_EXIT) || (e->flags & EV_EOF)) {
            if (pid == watched) ev->exited = 1;
            continue;
        }
        char t[MAX_TITLE_ID];
        if (!(e->fflags & NOTE_EXEC) || !game_title_of(pid, t, sizeof t)) continue;
        ev->pid = pid;
        snprintf(ev->title, sizeof ev->title, "%s", t);
        ev->at = at;
    }
}

static int title_has_cheats(const char *title) {
    found_file_t files[16];
    return find_cheat_files(title, files, 16, 0) > 0 || find_cheat_files(title, files, 16, 1) > 0;
}

static void rg_cache_store(pid_t pid, const char *title, intptr_t base) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    pthread_mutex_lock(&g_rg_lock);
    g_rg_cache.valid = 1;
    g_rg_cache.pid = pid;
    snprintf(g_rg_cache.title, sizeof g_rg_cache.title, "%s", pid > 0 ? title : "");
    g_rg_cache.base = base;
    g_rg_cache.ts = now;
    pthread_mutex_unlock(&g_rg_lock);
}

/* The watcher's view of the session's process; under g_pass_lock. */
static pid_t g_gate_pid;     /* its executable is loaded (or the wait for it is over) */
static int g_gate_told;      /* "waiting for eboot.bin" was logged */
static pid_t g_base_pid;
static intptr_t g_base;      /* its eboot's load address (0: not yet) */
static int g_base_how;       /* CHEAT_EXE_*: where g_base came from */
static uint64_t g_base_at;   /* when g_base was looked up (mono_ms) */

/* Applies to a launch wait for the game's own executable: a game execs more than once per launch
 * (fakelib_overlay.c), and code read before its eboot.bin is there is someone else's. */
static int exe_gate_locked(uint64_t now) {
    pid_t pid = g_sess.pid;
    if (pid <= 0) return 0;
    if (g_gate_pid == pid) return 1;
    if (!g_sess.launch_seen) {
        g_gate_pid = pid;
        return 1;
    }
    uint64_t mb = 0, ms = 0;
    char path[256] = "";
    int loaded = module_info(pid, 0, &mb, &ms, path, sizeof path) == 0 && mb && ms;
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;
    unsigned long long in = now >= g_sess.launch_ms ? (unsigned long long)(now - g_sess.launch_ms) : 0;
    if (loaded && (!base[0] || strcasecmp(base, "eboot.bin") == 0)) {
        fprintf(stderr, "[cheats] %s: %s loaded %llu ms after launch\n", g_sess.title,
                base[0] ? base : "its executable", in);
    } else if (in >= LAUNCH_EXE_WAIT_MS) {
        fprintf(stderr, "[cheats] %s: no eboot.bin %llu ms after launch (%s); applying anyway\n",
                g_sess.title, in, loaded ? path : "nothing loaded");
    } else {
        if (loaded && !g_gate_told) {
            fprintf(stderr, "[cheats] %s: runs %s %llu ms after launch; waiting for eboot.bin\n",
                    g_sess.title, path, in);
            g_gate_told = 1;
        }
        return 0;
    }
    g_gate_pid = pid;
    return 1;
}

static intptr_t pass_base(pid_t pid) {
    /* A PS4 game on the 0x400000 default is looked at again (at most once a second) until its
     * handle 0 gives the address (game_exe_base_how). */
    uint64_t now = mono_ms();
    int ps4_default = (g_base_how == CHEAT_EXE_PS4_DEFAULT || g_base_how == CHEAT_EXE_NAMED) &&
                      now - g_base_at >= 1000;
    if (g_base_pid != pid || g_base <= 0 || ps4_default) {
        g_base = game_exe_base_how(pid, g_sess.title, &g_base_how);
        g_base_pid = pid;
        g_base_at = now;
    }
    return g_base > 0 ? g_base : 0;
}

/* A new session for `pid` (an exec event, or a look that found a game the session is not
 * for). Call with g_pass_lock held. */
static void launch_locked(pid_t pid, const char *title, uint64_t at, int seen, const char *how) {
    uint64_t now = mono_ms();
    int again = g_sess.pid == (int)pid && strcmp(g_sess.title, title) == 0;
    int has = seen && title_has_cheats(title);
    cheats_session_launch(&g_sess, (int)pid, title, at, seen, has, now);
    g_gate_pid = 0;
    g_gate_told = 0;
    g_base_pid = 0;
    g_base = 0;
    if (seen)
        fprintf(stderr, "[cheats] %s started (pid %d, %s%s, %llu ms ago): %s\n", title, (int)pid, how,
                again ? ", again" : "", (unsigned long long)(now >= at ? now - at : 0),
                has ? "start-up watch on (fast tries for up to 60 s)" : "no cheat or patch files");
    else
        fprintf(stderr, "[cheats] %s is running (pid %d); its start was not seen (the helper or the "
                        "cheat engine started mid-game): what applies now is late\n",
                title, (int)pid);
}

/* An exec event: a game started. Call with g_pass_lock held. */
static void on_launch_locked(const launch_ev_t *ev, cheats_sched_t *k) {
    /* A second exec of the same process: what was applied went with its old code. Only for an exec:
     * a look that finds a game already running must keep the record of a patch switched on by hand
     * before it (that switch also turned the engine on), or off finds nothing to put back. */
    pthread_mutex_lock(&g_apply_lock);
    xml_applied_forget(ev->pid);
    if (g_code_pid == ev->pid) g_code_pid = 0;
    pthread_mutex_unlock(&g_apply_lock);
    if (!atomic_load(&g_engine_enabled)) {
        fprintf(stderr, "[cheats] %s started (pid %d); the cheat engine is off\n", ev->title,
                (int)ev->pid);
        return;
    }
    invalidate_rg_cache();
    launch_locked(ev->pid, ev->title, ev->at, 1, "exec event");
    k->last_full_ms = 0; /* a full pass now (once its eboot.bin is there) */
    k->last_fast_ms = 0;
}

/* A full pass: the game running now (the session's game while it runs, else a look for one),
 * the crash guard, and the session's full pass. Call with g_pass_lock held. */
static void full_pass_locked(uint64_t *none_ms) {
    uint64_t now = mono_ms();
    if (!atomic_load(&g_engine_enabled)) {
        if (g_guard.title[0]) { /* turned off mid-window: nothing is being watched any more */
            g_guard.title[0] = '\0';
            cheats_marker_clear(CHEATS_ROOT);
        }
        if (g_sess.pid) run_pass_locked(0, 0, "", 0, 0); /* forget the session */
        *none_ms = 0; /* a game found once it is on was not seen starting */
        return;
    }

    char title[MAX_TITLE_ID] = "";
    pid_t pid = 0;
    if (g_sess.pid > 0 && game_title_of(g_sess.pid, title, sizeof title) &&
        strcmp(title, g_sess.title) == 0) {
        pid = g_sess.pid; /* still running: no process walk */
    } else {
        title[0] = '\0';
        pid = find_running_game(title, sizeof title, NULL);
    }
    intptr_t base = pid > 0 ? pass_base(pid) : 0;
    rg_cache_store(pid, title, base);
    if (pid > 0 && (g_sess.pid != (int)pid || strcmp(g_sess.title, title) != 0)) {
        int seen = *none_ms && now - *none_ms <= LAUNCH_LOOK_MS;
        launch_locked(pid, title, *none_ms, seen, "found by a look; no exec event");
        base = pass_base(pid);
    }
    *none_ms = pid > 0 ? 0 : now;

    guard_step(&g_guard, pid);
    /* Offs not saved hold for the run they were made in (not across an engine off/on). */
    pthread_mutex_lock(&g_offs_lock);
    cheats_offs_session(&g_offs, (int)pid, title);
    pthread_mutex_unlock(&g_offs_lock);

    /* Not before the game's own executable is there (a launch execs more than once). */
    if (pid > 0 && !exe_gate_locked(now)) return;

    /* Each pass, for as long as the game runs: apply what is switched on once the game is
     * ready for it, re-read what was applied and put back what the game undid, and tell the
     * player once (cheats_session.h). One notification when the session's cheats applied,
     * one per cheat that could not be applied or that the game changed. */
    run_pass_locked(pid, base, title, 0, 0);
}

/* A start-up window pass. 1 when the game is gone (a full pass is due). Under g_pass_lock. */
static int fast_pass_locked(void) {
    uint64_t now = mono_ms();
    pid_t pid = g_sess.pid;
    if (pid <= 0) return 1;
    if (kill(pid, 0) != 0 && errno == ESRCH) return 1;
    if (!exe_gate_locked(now)) return 0;
    char title[MAX_TITLE_ID];
    snprintf(title, sizeof title, "%s", g_sess.title);
    /* Its cheats not listed yet (the eboot.bin just arrived): a full session pass lists them. */
    run_pass_locked(pid, pass_base(pid), title, 0, g_sess.listed);
    return 0;
}

/* The start-up window closed: say how it went, once. Under g_pass_lock. */
static void fast_over_locked(void) {
    uint64_t now = mono_ms();
    if (g_sess.pid <= 0 || !g_sess.fast_until || g_sess.fast_over || !g_sess.listed ||
        cheats_session_fast(&g_sess, now))
        return;
    g_sess.fast_over = 1;
    int st[5] = { 0, 0, 0, 0, 0 };
    for (int i = 0; i < g_sess.n; i++)
        if (g_sess.e[i].status >= 0 && g_sess.e[i].status < 5) st[g_sess.e[i].status]++;
    fprintf(stderr,
            "[cheats] %s: start-up watch over %llu ms after launch (%d fast passes): %d applied, "
            "%d waiting, %d failed, %d changed by the game\n",
            g_sess.title, (unsigned long long)(now - g_sess.launch_ms), g_sess.fast_passes,
            st[CHEATS_ST_APPLIED], st[CHEATS_ST_WAITING], st[CHEATS_ST_FAILED], st[CHEATS_ST_CHANGED]);
}

static void *watcher_thread(void *arg) {
    /* Name this thread: the process listing shows a representative
     * thread that is not reliably main, so an unnamed worker makes the
     * whole process read as "payload.elf". See proc_identity.h. */
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);
    (void)arg;

    pid_t syscore = 0;
    int kq = launch_watch_open(&syscore);
    if (kq >= 0)
        fprintf(stderr, "[cheats] watching game launches (SceSysCore pid %d)\n", (int)syscore);
    else
        fprintf(stderr, "[cheats] cannot watch game launches; looking for a new game every %u ms\n",
                CHEATS_SESSION_IDLE_EVERY_MS);

    cheats_sched_t k = { 0, 0, 0 };
    uint64_t none_ms = 0; /* when the last look found no game (0: it found one) */
    launch_ev_t ev;
    memset(&ev, 0, sizeof ev);
    int held = 0;
    while (1) {
        uint64_t wait = CHEATS_SESSION_FULL_EVERY_MS;
        /* No pass while the console goes to rest or settles after a wake (power_phase.h): a pass
         * reads and writes the game's memory, and the game is being suspended or resumed then.
         * Launch events wait in the kqueue; the first pass after it settles puts back what is on. */
        if (power_phase_quiet()) {
            if (!held && atomic_load(&g_engine_enabled))
                fprintf(stderr, "[cheats] passes held while the console goes to rest or settles after a wake\n");
            held = 1;
            sleep(1);
            continue;
        }
        held = 0;
        pthread_mutex_lock(&g_pass_lock);
        if (ev.pid > 0) on_launch_locked(&ev, &k);
        if (ev.exited) k.last_full_ms = 0; /* the game closed: end its session now */
        memset(&ev, 0, sizeof ev);
        k.watching = kq >= 0;
        int next = cheats_sched_next(&k, &g_sess, atomic_load(&g_engine_enabled), mono_ms(), &wait);
        if (next == CHEATS_NEXT_FULL) {
            full_pass_locked(&none_ms);
            k.last_full_ms = mono_ms();
        } else if (next == CHEATS_NEXT_FAST) {
            if (fast_pass_locked()) k.last_full_ms = 0;
            k.last_fast_ms = mono_ms(); /* the gap counts from the end: other work gets its turn */
        }
        fast_over_locked();
        pid_t watched = g_sess.pid;
        pthread_mutex_unlock(&g_pass_lock);
        if (next == CHEATS_NEXT_WAIT) launch_wait(&kq, syscore, wait, watched, &ev);
    }
    return NULL;
}

/* ── Initialization ──────────────────────────────────────────────── */

static void ensure_dir(const char *path) {
    mkdir(path, 0777);
}

void cheats_init(void) {
    ensure_dir(CHEATS_ROOT);
    ensure_dir(CHEATS_JSON_DIR);
    ensure_dir(CHEATS_SHN_DIR);
    ensure_dir(CHEATS_MC4_DIR);
    ensure_dir(CHEATS_XML_DIR);
    ensure_dir(PATCHES_ROOT);
    ensure_dir(PATCHES_JSON_DIR);
    ensure_dir(PATCHES_SHN_DIR);
    ensure_dir(PATCHES_MC4_DIR);
    ensure_dir(CHEATS_STATE_DIR);

    /* The engine switch as the user last left it (#550). A marker left behind means the last
     * helper died while a game's cheats were fresh: pause that game rather than apply them
     * again (cheats_guard.h). */
    atomic_store(&g_engine_enabled, cheats_engine_load(CHEATS_ROOT));
    atomic_store(&g_code_allowed, cheats_code_load(CHEATS_ROOT));
    char left[CHEATS_GUARD_TITLE_MAX];
    if (cheats_marker_take(CHEATS_ROOT, left, sizeof(left))) {
        if (cheats_hold(CHEATS_STATE_DIR, left) != 0)
            fprintf(stderr, "[cheats] could not pause %s\n", left);
        char msg[224];
        snprintf(msg, sizeof(msg),
                 "The console or helper stopped right after cheats were applied to %s. Its cheats "
                 "are paused; switch one in PS5Upload to resume.",
                 left);
        notif_send_serialised(msg, NOTIF_LEVEL_WARN);
    }

    /* Start watcher thread if not already running */
    int expected = 0;
    if (atomic_compare_exchange_strong(&g_watcher_running, &expected, 1)) {
        pthread_t thr;
        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        /* Its deepest path stacks some 30 KiB of parse buffers, and reaches sqlite through game_versions. */
        pthread_attr_setstacksize(&attr, 512u * 1024u);
        if (pthread_create(&thr, &attr, watcher_thread, NULL) == 0) {
            /* Thread started */
        } else {
            atomic_store(&g_watcher_running, 0);
        }
        pthread_attr_destroy(&attr);
    }
}

/* ── Engine flag ─────────────────────────────────────────────────── */

/* Set and remember the engine switch: it holds across helper starts and reboots (#550). */
void cheats_engine_set_enabled(int on) {
    atomic_store(&g_engine_enabled, on ? 1 : 0);
    if (cheats_engine_save(CHEATS_ROOT, on) != 0)
        fprintf(stderr, "[cheats] could not remember the engine as %s\n", on ? "on" : "off");
}

int cheats_engine_enabled(void) { return atomic_load(&g_engine_enabled); }

/* Off holds even when it can't be saved; on only once it is. Under g_apply_lock: a cheat half
 * written when it goes off could not be put back. */
int cheats_code_set(int on, char *err, size_t err_cap) {
    if (console_fw() < 0x1400) {
        if (err) snprintf(err, err_cap, "only firmware 14.00 and later has this setting");
        return -1;
    }
    pthread_mutex_lock(&g_pass_lock);
    pthread_mutex_lock(&g_apply_lock);
    int saved = cheats_code_save(CHEATS_ROOT, on) == 0;
    atomic_store(&g_code_allowed, on && saved);
    pthread_mutex_unlock(&g_apply_lock);
    /* The running game's switched-on cheats that were refused for it: the next pass tries them. */
    if (on && saved) {
        cheats_session_retry(&g_sess, CHEAT_CODE_REFUSED_TEXT);
        publish_snapshot(); /* they read as waiting from now on */
    }
    pthread_mutex_unlock(&g_pass_lock);
    fprintf(stderr, "[cheats] cheats that change program code: %s%s\n", on && saved ? "allowed" : "refused",
            saved ? "" : " (could not be saved)");
    if (!saved && err) snprintf(err, err_cap, "the setting could not be saved on the PS5");
    return saved ? 0 : -1;
}

/* ── Public API implementations ──────────────────────────────────── */

/* List all titles that have cheat files. */
/* The list's per-file reader: the game's own name and the number of mods. The caches in
 * cheats_list.c call this only when a file's mtime or size changed. */
static int list_load_file(const char *path, int format, char *name, size_t name_cap,
                          int *mod_count) {
    cheat_file_t *cf = cheat_file_new();
    if (!cf) return -1;
    int rc = load_cheat_file(path, format, cf);
    if (rc == 0) {
        snprintf(name, name_cap, "%s", cf->game_name);
        *mod_count = cf->mod_count;
    }
    cheat_file_free(cf);
    return rc;
}

int cheats_list_titles(char *buf, size_t cap, size_t *written) {
    if (!buf || cap == 0) return -1;
    /* Running game info (resolve once so we can mark the active title) */
    char rg_title[MAX_TITLE_ID] = "";
    intptr_t rg_base = 0;
    pid_t rg_pid = get_running_game_cached(rg_title, sizeof(rg_title), &rg_base);

    cheats_list_cfg_t cfg;
    memset(&cfg, 0, sizeof cfg);
    cfg.dirs[0] = CHEATS_JSON_DIR;
    cfg.dirs[1] = CHEATS_SHN_DIR;
    cfg.dirs[2] = CHEATS_MC4_DIR;
    for (int d = 0; d < N_XML_DIRS && d < CHEATS_LIST_XML_DIRS; d++) cfg.xml_dirs[d] = XML_DIRS[d];
    cfg.state_dir = CHEATS_STATE_DIR;
    cfg.load = list_load_file;
    cfg.usable_name = is_usable_game_name;
    cfg.running_title = rg_title;
    cfg.running = rg_pid > 0;
    return cheats_list_build(&cfg, buf, cap, written);
}

/* List all mods for a title. */
int cheats_list_mods(const char *title_id, char *buf, size_t cap,
                     size_t *written) {
    if (!title_id || !buf || cap == 0) return -1;

    found_file_t files[16];
    int n = find_cheat_files(title_id, files, 16, 0);
    if (n == 0) {
        const char *resp = "{\"mods\":[],\"error\":\"no cheat files found\"}";
        size_t len = strlen(resp);
        if (len >= cap) len = cap - 1;
        memcpy(buf, resp, len);
        buf[len] = '\0';
        if (written) *written = len;
        return 0;
    }

    /* Room kept for the tail, so a list that outgrows the buffer still ends as valid JSON: a
     * mod that does not fit whole is taken back out and the reply says "truncated":true. It
     * used to be cut where the buffer ended, which the engine could not parse at all. */
    if (cap < 256 + CHEATS_MODS_TAIL_ROOM) return -1;
    int truncated = 0;
    /* The files the cheats come from, in list order, each with how many of them are its own (0: it
     * could not be read): added at the end, so its room is kept back too. */
    size_t files_cap = cap >= 4 * CHEATS_FILES_ROOM ? CHEATS_FILES_ROOM : 0;
    char *files_buf = files_cap ? (char *)malloc(files_cap) : NULL;
    if (!files_buf) files_cap = 0;
    jbuf_t fj;
    if (files_buf) jb_init(&fj, files_buf, files_cap);
    jbuf_t jb;
    jb_init(&jb, buf, cap - CHEATS_MODS_TAIL_ROOM - files_cap);
    jb_raw(&jb, "{\"title_id\":\"");
    jb_str(&jb, title_id);
    jb_raw(&jb, "\",\"mods\":[");

    int flat = 0;
    int first = 1;
    game_ver_t gv;
    int have_gv = 0;

    /* The running game's statuses (#627): what actually happened to each switched-on cheat,
     * not only the saved switch. Only for the game running now. */
    snap_ent_t *snap = NULL;
    int n_snap = 0;
    char rg_title[MAX_TITLE_ID] = "";
    pid_t rg_pid = get_running_game_cached(rg_title, sizeof rg_title, NULL);
    if (rg_pid > 0 && strcasecmp(rg_title, title_id) == 0) {
        snap = (snap_ent_t *)malloc(sizeof g_snap.e);
        pthread_mutex_lock(&g_sess_lock);
        if (snap && g_snap.pid == rg_pid && strcasecmp(g_snap.title, title_id) == 0) {
            n_snap = g_snap.n;
            memcpy(snap, g_snap.e, (size_t)n_snap * sizeof snap[0]);
        }
        pthread_mutex_unlock(&g_sess_lock);
    }

    for (int fi = 0; fi < n; fi++) {
        cheat_file_t *cf = cheat_file_new();
        int loaded = cf && load_cheat_file(files[fi].path, files[fi].format, cf) == 0;
        if (files_buf) cheats_file_entry(&fj, files[fi].path, loaded ? cf->mod_count : 0, files[fi].ours);
        if (!loaded || truncated) { /* cut before this file: only its entry above */
            cheat_file_free(cf);
            continue;
        }
        cheats_load_state(title_id, cf, flat);

        for (int mi = 0; mi < cf->mod_count; mi++) {
            cheat_mod_t *m = &cf->mods[mi];
            size_t mark = jb.off;
            if (!first) jb_raw(&jb, ",");

            JB_PRINTF(&jb, "{\"index\":%d,\"name\":\"", flat);
            jb_str(&jb, m->name);
            JB_PRINTF(&jb, "\",\"desc\":\"");
            jb_str(&jb, m->hint);
            /* An XML game patch entry made for another version than the installed one: the
             * apps mark it, and turning it on is refused (xml_apply_locked). */
            int other = 0;
            if (m->xml_path[0] && m->xml_ver[0]) {
                if (!have_gv) {
                    game_versions(title_id, &gv);
                    have_gv = 1;
                }
                other = (gv.content[0] || gv.app[0]) && !gp_version_ok(m->xml_ver, gv.content, gv.app);
            }
            /* Its file is locked to another game version (#1175): the apps say which and keep
             * the switch off. */
            int locked = 0;
            if (m->ver_lock) {
                if (!have_gv) {
                    game_versions(title_id, &gv);
                    have_gv = 1;
                }
                locked = mod_locked_out(m, &gv);
            }
            /* The type is the file's own text too: escaped like the name. */
            jb_raw(&jb, "\",\"type\":\"");
            jb_str(&jb, m->type);
            JB_PRINTF(&jb, "\",\"on\":%s%s%s",
                      m->enabled ? "true" : "false",
                      m->xml_path[0] ? ",\"format\":\"xml\"" : "",
                      other ? ",\"other_version\":true" : "");
            if (locked) {
                jb_raw(&jb, ",\"version_locked\":true,\"made_for\":\"");
                jb_str(&jb, m->lock_ver);
                jb_raw(&jb, "\",\"game_version\":\"");
                jb_str(&jb, gv_shown(&gv));
                jb_raw(&jb, "\"");
            }
            const char *stn = NULL;
            for (int k = 0; m->enabled && k < n_snap && !stn; k++) {
                if (snap[k].flat != flat) continue;
                stn = cheats_status_name(snap[k].status);
                if (!stn) break;
                JB_PRINTF(&jb, ",\"applied\":\"%s\"", stn);
                if (snap[k].reason[0]) {
                    jb_raw(&jb, ",\"applied_reason\":\"");
                    jb_str(&jb, snap[k].reason);
                    jb_raw(&jb, "\"");
                }
                /* When an automatic apply landed (start-time patches, #627): after the game
                 * started, in ms (absent when the start was not seen), and late when it may have
                 * come too late to take effect. */
                if (snap[k].timed && snap[k].after_ms >= 0)
                    JB_PRINTF(&jb, ",\"applied_after_ms\":%lld", (long long)snap[k].after_ms);
                if (snap[k].timed && snap[k].late) jb_raw(&jb, ",\"applied_late\":true");
            }
            jb_raw(&jb, "}");
            if (jb.over) {
                jb_rollback(&jb, mark);
                truncated = 1;
                break;
            }
            first = 0;
            flat++;
        }
        cheat_file_free(cf);
    }

    jb.cap = cap; /* the tail's room */
    jb_raw(&jb, "]");
    if (files_buf) {
        jb_raw(&jb, ",\"files\":[");
        jb_raw(&jb, files_buf);
        jb_raw(&jb, "]");
    }
    jb_raw(&jb, truncated ? ",\"truncated\":true}" : "}");
    free(files_buf);
    free(snap);

    if (written) *written = jb.off;
    return 0;
}

#define KEEP_RANGES_MAX 8192 /* XML game patches can have hundreds of locations */

/* Every location of the title's enabled cheats other than `skip_flat`, as byte ranges.
 * Returns the count, or -1 when the list could not be made complete (out of memory, the state
 * that cannot be read, more ranges than fit): the caller then refuses, because a missing range
 * could be a shared cave that would be wiped under another cheat's jump. Call with g_apply_lock
 * held.
 *
 * A cheat that is switched on but cannot be worked out (a bad offset, bytes missing, its module
 * not loaded, a file that no longer loads) has no ranges: apply_mod_locked works it out the same
 * way before it writes anything, so nothing of it is in the game. It used to make this -1, and
 * then no other cheat of the title could be turned off for as long as it stayed on. Only one the
 * watcher has as applied to this process (worked out then, not now) still makes it -1. */
static int collect_enabled_ranges(pid_t pid, intptr_t base, const char *title_id, int skip_flat,
                                  cheat_range_t *out, int max) {
    found_file_t files[16];
    int n = find_cheat_files(title_id, files, 16, 0);
    char *state = state_read(title_id);
    cheat_file_t *cf = cheat_file_new();
    int count = -1;
    if (state && cf) {
        count = 0;
        int flat = 0;
        for (int fi = 0; fi < n && count >= 0; fi++) {
            /* A file that does not load lists no mods and takes no flat numbers (slots_load and
             * cheats_toggle skip it the same way). What its game patch entries wrote this session
             * is still on record (xml_applied, by file): those ranges are kept all the same. A
             * cheat file of another format keeps no such record (its locations are worked out
             * from the file each time), so nothing of it can be kept once it stops loading. */
            if (load_cheat_file(files[fi].path, files[fi].format, cf) != 0) {
                for (int i = 0; i < XML_APPLIED_MAX && count >= 0; i++) {
                    xml_applied_t *a = &g_xml_applied[i];
                    if (!a->rec || a->pid != pid || strcmp(a->path, files[fi].path) != 0) continue;
                    for (int k = 0; k < a->n && count >= 0; k++) {
                        if (count >= max) { count = -1; break; }
                        out[count].addr = a->rec[k].addr;
                        out[count].len = a->rec[k].len;
                        count++;
                    }
                }
                continue;
            }
            for (int mi = 0; mi < cf->mod_count && count >= 0; mi++, flat++) {
                /* on as the watcher sees it: saved on, or switched on by its file and not turned
                 * off (#627). A button is one press, never kept on (slots_load skips it too). */
                if (flat == skip_flat || strcmp(cf->mods[mi].type, "button") == 0 ||
                    !cheats_effective_on(state, flat, cf->mods[mi].enabled, offs_has(title_id, flat)))
                    continue;
                if (cf->mods[mi].xml_path[0]) {
                    /* what it wrote this session, if anything (it cannot be resolved again) */
                    xml_applied_t *a = xml_applied_find(pid, cf->mods[mi].xml_path, cf->mods[mi].xml_entry);
                    for (int k = 0; a && k < a->n && count >= 0; k++) {
                        if (count >= max) { count = -1; break; }
                        out[count].addr = a->rec[k].addr;
                        out[count].len = a->rec[k].len;
                        count++;
                    }
                    continue;
                }
                intptr_t mb = base;
                if (cf->mods[mi].module_name[0])
                    mb = resolve_module_base(pid, cf->mods[mi].module_name);
                cheat_loc_t *locs = locs_for(&cf->mods[mi]);
                if (!locs) {
                    count = -1;
                    break;
                }
                int nl = resolve_mod_locs(pid, mb, &cf->mods[mi], locs, NULL, 0);
                if (nl <= 0) {
                    free(locs);
                    if (sess_in_game(pid, flat)) { /* written earlier, and where is not known now */
                        count = -1;
                        break;
                    }
                    continue; /* never written: nothing of it to keep */
                }
                if (count + nl > max) {
                    free(locs);
                    count = -1;
                    break;
                }
                for (int k = 0; k < nl; k++) {
                    out[count].addr = locs[k].addr;
                    out[count].len = locs[k].len;
                    count++;
                }
                free(locs);
            }
        }
    }
    cheat_file_free(cf);
    free(state);
    return count;
}

/* Toggle a mod by flat index. */
int cheats_toggle(const char *title_id, int mod_index, int turn_on,
                  char *err, size_t err_cap) {
    if (!title_id) {
        if (err) snprintf(err, err_cap, "missing title_id");
        return -1;
    }

    found_file_t files[16];
    int n = find_cheat_files(title_id, files, 16, 0);
    if (n == 0) {
        if (err) snprintf(err, err_cap,
                          "no cheat file for %s. Drop a .json/.shn/.mc4 or game patch .xml into "
                          CHEATS_ROOT,
                          title_id);
        return -1;
    }

    /* Find the running game */
    char rg_title[MAX_TITLE_ID] = "";
    intptr_t base = 0;
    pid_t pid = get_running_game_cached(rg_title, sizeof(rg_title), &base);
    if (pid <= 0) {
        if (err) snprintf(err, err_cap, "no game is currently running");
        return -1;
    }
    if (strcasecmp(rg_title, title_id) != 0) {
        if (err) snprintf(err, err_cap,
                          "running game (%s) does not match cheat target (%s)",
                          rg_title, title_id);
        return -1;
    }
    /* From here the running game's own id, as the watcher spells it: an off that could not be
     * saved, and the crash guard's hold, are looked up by it. Asked with another case, the hold
     * a switch is to lift stayed, and the game the guard paused could not be resumed. */
    title_id = rg_title;

    /* Auto-enable the engine when a cheat of the running game is turned on. Only here, after the
     * checks above: done first, a request that was then refused (no game, another game, no cheat
     * file) still switched the engine on and saved that, and the next launch applied every saved
     * cheat with the engine the player had left off. */
    if (turn_on && !atomic_load(&g_engine_enabled)) {
        cheats_engine_set_enabled(1);
    }

    /* Resolve flat index to file + mod */
    int flat = 0;
    int target_fi = -1, target_mi = -1;
    /* The file holding the cheat is kept as loaded, not copied: its mods own their locations
     * (heap, since #811), so a copy would point at what freeing the original releases (#824). */
    cheat_file_t *target_cf = NULL;
    for (int fi = 0; fi < n && target_fi < 0; fi++) {
        cheat_file_t *cf = cheat_file_new();
        if (!cf) continue;
        if (load_cheat_file(files[fi].path, files[fi].format, cf) != 0) {
            cheat_file_free(cf);
            continue;
        }
        for (int mi = 0; mi < cf->mod_count; mi++) {
            if (flat == mod_index) {
                target_fi = fi;
                target_mi = mi;
                break;
            }
            flat++;
        }
        if (target_fi == fi)
            target_cf = cf;
        else
            cheat_file_free(cf);
    }

    if (!target_cf) {
        if (err) snprintf(err, err_cap, "cheat index out of range");
        return -1;
    }

    cheat_mod_t *mod = &target_cf->mods[target_mi];

    /* Resolve module base */
    intptr_t mod_base = base;
    int absent = 0; /* off, and its module is not in the game: only the switch is saved */
    if (mod->module_name[0]) {
        mod_base = resolve_module_base(pid, mod->module_name);
        if (!mod_base && !turn_on && strcmp(mod->type, "button") != 0) {
            absent = 1;
        } else if (!mod_base) {
            if (err) snprintf(err, err_cap,
                              "module \"%s\" is not loaded in the target process",
                              mod->module_name);
            cheat_file_free(target_cf);
            return -1;
        }
    }

    /* The game may have exited a moment ago (the 2 s running-game cache still had its pid): say
     * so with the same text as no game at all (webui_codec.c webui_cheats_toggle_error matches
     * it), and drop the cache so the next status read sees it gone. */
    if (kill(pid, 0) != 0 && errno == ESRCH) {
        cheat_file_free(target_cf);
        invalidate_rg_cache();
        if (err) snprintf(err, err_cap, "no game is currently running");
        return -1;
    }

    /* Turning off: the title's other enabled cheats may share a code cave with this one, and
     * restoring the cave's padding would leave their jumps running into int3. */
    cheat_range_t *keep = NULL;
    int n_keep = 0;
    int rc = 0;
    int is_button = strcmp(mod->type, "button") == 0;
    pthread_mutex_lock(&g_apply_lock);
    /* Its file is locked to another game version (#1175): nothing of it is written. On is
     * refused; off only saves the switch (it was never applied to this version). */
    int locked_out = 0;
    if (mod->ver_lock) {
        game_ver_t gv;
        game_versions_of(pid, title_id, &gv);
        locked_out = mod_locked_out(mod, &gv);
        if (locked_out && (turn_on || is_button)) {
            locked_out_err(mod, &gv, err, err_cap);
            rc = -1;
        }
    }
    if (rc == 0 && !turn_on && !locked_out && !absent) {
        keep = (cheat_range_t *)calloc(KEEP_RANGES_MAX, sizeof(cheat_range_t));
        n_keep = keep ? collect_enabled_ranges(pid, base, title_id, mod_index, keep,
                                               KEEP_RANGES_MAX)
                      : -1;
        if (n_keep < 0) {
            if (err) snprintf(err, err_cap,
                              "could not check this title's other enabled cheats for shared "
                              "code; nothing was written");
            rc = -1;
        }
    }
    int stays = 0; /* off, but what it wrote to the game's code can't be taken out now */
    if (rc == 0 && !locked_out && !absent) {
        g_code_locked = 0;
        rc = apply_mod_locked(pid, mod_base, mod, turn_on, keep, n_keep, NULL, err, err_cap);
        if (rc != 0 && g_code_locked && !turn_on && !is_button) {
            /* Left on from before firmware 14: it can't have been written, so off only saves the
             * switch. Refused, it would be tried again at every start of the game. It can have been
             * when code was written in this process before the setting went off (#1389): said below. */
            rc = 0;
            stays = g_code_pid == pid;
            if (err && err_cap) err[0] = '\0';
        } else if (rc != 0) {
            code_locked_reason(NULL, err, err_cap);
        }
    }
    int save_failed = 0;
    if (rc == 0 && strcmp(mod->type, "button") != 0) {
        /* Update persisted state (only for checkbox type). Off is saved as an explicit false
         * when the cheat file switches it on itself ("_sonic_enabled"), so the player's choice
         * wins over the file's (#627); otherwise its key goes. `mod` is as the file has it. */
        int value = turn_on ? CHEATS_SW_ON : (mod->enabled ? CHEATS_SW_OFF : CHEATS_SW_UNSET);
        mod->enabled = turn_on;
        save_failed = state_set(title_id, mod_index, value) != 0;
        pthread_mutex_lock(&g_offs_lock);
        if (!turn_on && save_failed) /* off for the rest of this run, at least */
            cheats_offs_add(&g_offs, (int)pid, title_id, mod_index);
        else
            cheats_offs_del(&g_offs, title_id, mod_index);
        pthread_mutex_unlock(&g_offs_lock);
        atomic_fetch_add(&g_switch_gen, 1);
        if (save_failed)
            fprintf(stderr, "[cheats] could not record %s #%d as %s\n", title_id, mod_index,
                    turn_on ? "on" : "off");
    }
    pthread_mutex_unlock(&g_apply_lock);
    /* What a report needs to tell "it was refused" from "it was written and did nothing" (#1401). */
    fprintf(stderr, "[cheats] %s #%d \"%.80s\" %s by hand (pid %d, base 0x%lx, %d places%s%s): %s\n", title_id, mod_index,
            mod->name, is_button ? "pressed" : turn_on ? "on" : "off", (int)pid, (long)mod_base, mod->mem_count,
            mod->module_name[0] ? ", module " : "", mod->module_name,
            rc != 0 ? (err && err[0] ? err : "refused") : locked_out || absent || stays ? "only the switch saved" : "written");
    /* Off/On by hand starts this cheat's status over (#627): on is applied now, off is not
     * tracked; the watcher keeps it from here. */
    if (rc == 0 && strcmp(mod->type, "button") != 0)
        sess_manual(pid, mod_key(files[target_fi].path, target_mi, 0), mod_index, turn_on);
    free(keep);

    if (rc == 0) {
        /* Switching one of its cheats is the explicit go-ahead a paused game waits for. */
        cheats_unhold(CHEATS_STATE_DIR, title_id);

        /* Confirm on the console.
         *
         * This is the moment issue #315 actually describes — "you load a
         * cheat, it works in-game, but there is no notification". Toggling
         * requires a running game and applies the patch live, so it is the
         * one place the player is looking at the TV rather than the app.
         * Naming the cheat matters more than naming the game here: the
         * player already knows what they are playing, and what they need
         * confirmed is WHICH cheat took. A cheat its file marks "_silent" (#1175) is switched
         * without it, and so is a locked-out one only saved as off. */
        char msg[256];
        const char *label = mod->name[0] ? mod->name : "Cheat";
        if (strcmp(mod->type, "button") == 0) {
            snprintf(msg, sizeof(msg), "%s applied", label);
        } else {
            snprintf(msg, sizeof(msg), "%s %s", label, turn_on ? "on" : "off");
        }
        if (!mod->silent && !locked_out && !stays) notif_send_serialised(msg, NOTIF_LEVEL_INFO);
    }
    /* Turned off in the game, but not saved: say so (the app shows it). It stays off while the
     * game runs; the next launch would apply it again. */
    if (rc == 0 && save_failed && !turn_on) {
        if (err) snprintf(err, err_cap,
                          "turned off, but the change could not be saved; it will be applied "
                          "again the next time the game starts");
        rc = -1;
    }
    /* On in the game, but not saved: the next pass reads the saved switches and would drop it from
     * what it keeps on, so the list would show off a cheat that is still applied. */
    if (rc == 0 && save_failed && turn_on) {
        if (err) snprintf(err, err_cap,
                          "turned on, but the change could not be saved; switch it again if it "
                          "shows as off");
        rc = -1;
    }
    if (rc == 0 && stays) {
        if (err) snprintf(err, err_cap, "%s", CHEAT_CODE_STAYS_TEXT);
        rc = -1;
    }

    cheat_file_free(target_cf);
    invalidate_rg_cache();
    return rc;
}

/* Delete all cheat files for a title. */
int cheats_delete(const char *title_id, char *err, size_t err_cap) {
    if (!title_id) {
        if (err) snprintf(err, err_cap, "missing title_id");
        return -1;
    }

    found_file_t files[16];
    int n = find_cheat_files(title_id, files, 16, 0);
    if (n == 0) {
        if (err) snprintf(err, err_cap, "no cheat files found for %s", title_id);
        return -1;
    }

    for (int i = 0; i < n; i++) {
        if (files[i].ours) unlink(files[i].path); /* never another tool's patch folder */
    }

    /* Also delete sidecar state */
    char path[MAX_CHEAT_FILEPATH];
    state_path(title_id, path, sizeof(path));
    unlink(path);
    atomic_fetch_add(&g_switch_gen, 1);

    return 0;
}

/* The game's cheat files with how many cheats each lists. A file listed in `ctx` before keeps the
 * count it had: only one not seen then is read. */
typedef struct {
    const char         *title;
    const found_file_t *old;
    int                 n_old;
    cheat_file_t       *cf;
} relist_ctx_t;

static int relist_counted(void *vctx, found_file_t *out, int max) {
    relist_ctx_t *c = (relist_ctx_t *)vctx;
    int n = find_cheat_files(c->title, out, max, 0);
    for (int i = 0; i < n; i++) {
        int k = 0;
        while (k < c->n_old && strcmp(c->old[k].path, out[i].path) != 0) k++;
        if (k < c->n_old) out[i].mods = c->old[k].mods;
        else out[i].mods = load_cheat_file(out[i].path, out[i].format, c->cf) == 0 ? c->cf->mod_count : 0;
    }
    return n;
}

typedef struct {
    found_file_t files[CHEATS_FILES_MAX], now[CHEATS_FILES_MAX];
    int          map[MAX_MODS_PER_FILE * CHEATS_FILES_MAX];
    char         out[STATE_FILE_MAX];
} remove_buf_t;

/* cheats_delete_file with g_pass_lock and g_apply_lock held. */
static const char *delete_file_locked(const char *title_id, const char *name, int running, remove_buf_t *b,
                                      cheat_file_t *cf, char *state, int *switches_cleared) {
    relist_ctx_t none = { title_id, NULL, 0, cf };
    int n = relist_counted(&none, b->files, CHEATS_FILES_MAX);
    int t = cheats_found_pick(b->files, n, name);
    if (t < 0) return "no_such_file";
    if (!b->files[t].ours) return "not_ours";
    /* On in the running game: what it wrote can only be taken out with this file, and another cheat
     * switched off later could not see that they share code. So it is switched off first. */
    if (running && b->files[t].mods > 0) {
        int flat = 0;
        for (int i = 0; i < t; i++) flat += b->files[i].mods;
        if (load_cheat_file(b->files[t].path, b->files[t].format, cf) != 0) return "io_error";
        for (int m = 0; m < cf->mod_count; m++)
            if (strcmp(cf->mods[m].type, "button") != 0 &&
                cheats_effective_on(state, flat + m, cf->mods[m].enabled, offs_has(title_id, flat + m)))
                return "cheats_on";
    }
    char sp[MAX_CHEAT_FILEPATH];
    state_path(title_id, sp, sizeof(sp));
    relist_ctx_t seen = { title_id, b->files, n, cf };
    int n_map = 0;
    int rc = cheats_remove_one(sp, state, b->files, n, t, relist_counted, &seen, b->now, b->map,
                               (int)(sizeof b->map / sizeof b->map[0]), &n_map, b->out, sizeof b->out);
    if (rc < 0) {
        fprintf(stderr, "[cheats] could not remove %s: %s\n", b->files[t].path, strerror(errno));
        return "io_error";
    }
    pthread_mutex_lock(&g_offs_lock);
    cheats_offs_remap(&g_offs, title_id, b->map, n_map);
    pthread_mutex_unlock(&g_offs_lock);
    atomic_fetch_add(&g_switch_gen, 1);
    fprintf(stderr, "[cheats] removed %s%s\n", b->files[t].path,
            rc ? "; the saved switches of the other files could not be kept and are off" : "");
    *switches_cleared = rc;
    return NULL;
}

/* Delete one of a title's cheat files (#1453); the other files' switches stay as they are. */
const char *cheats_delete_file(const char *title_id, const char *name, int *switches_cleared) {
    *switches_cleared = 0;
    if (!title_id || !title_id[0] || !name || !name[0]) return "bad_request";

    invalidate_rg_cache(); /* a game started a moment ago counts */
    char rg_title[MAX_TITLE_ID] = "";
    pid_t pid = get_running_game_cached(rg_title, sizeof rg_title, NULL);
    int running = pid > 0 && strcasecmp(rg_title, title_id) == 0;

    remove_buf_t *b = (remove_buf_t *)calloc(1, sizeof *b);
    cheat_file_t *cf = cheat_file_new();
    const char *why = "io_error";
    if (b && cf) {
        /* The watcher works by the same positions: it waits, then lists the files again. */
        pthread_mutex_lock(&g_pass_lock);
        pthread_mutex_lock(&g_apply_lock);
        char *state = state_read(title_id);
        if (state) why = delete_file_locked(title_id, name, running, b, cf, state, switches_cleared);
        free(state);
        pthread_mutex_unlock(&g_apply_lock);
        if (!why && g_sess.pid > 0 && strcasecmp(g_sess.title, title_id) == 0) {
            uint64_t none_ms = 0;
            g_slots_sig = 0;
            full_pass_locked(&none_ms);
        }
        pthread_mutex_unlock(&g_pass_lock);
    }
    cheat_file_free(cf);
    free(b);
    return why;
}

/* Force re-apply: an explicit request from the app. A fresh session for the running game, run
 * now: applied at once (even with the engine off or the game paused, as before), announced on the
 * console, and from then on kept by the watcher like any session. */
int cheats_reload(char *err, size_t err_cap) {
    invalidate_rg_cache();

    char title[MAX_TITLE_ID] = "";
    intptr_t base = 0;
    pid_t pid = get_running_game_cached(title, sizeof(title), &base);
    if (pid <= 0) {
        if (err) snprintf(err, err_cap, "no game is currently running");
        return -1;
    }

    pthread_mutex_lock(&g_pass_lock);
    g_slots_sig = 0; /* read the cheat files again */
    run_pass_locked(pid, base, title, 1, 0);
    pthread_mutex_unlock(&g_pass_lock);
    return 0;
}

/* Engine status JSON. */
int cheats_status_json(char *buf, size_t cap, size_t *written) {
    if (!buf || cap == 0) return -1;

    char rg_title[MAX_TITLE_ID] = "";
    intptr_t rg_base = 0;
    pid_t rg_pid = get_running_game_cached(rg_title, sizeof(rg_title), &rg_base);

    int held = rg_pid > 0 && cheats_held(CHEATS_STATE_DIR, rg_title);
    const char *code = console_fw() < 0x1400           ? ""
                       : atomic_load(&g_code_allowed) ? ",\"code_cheats\":true"
                                                      : ",\"code_cheats\":false";
    int n = snprintf(buf, cap,
        "{\"enabled\":%s,\"patches_last\":%d,\"patches_total\":%d,"
        "\"game_running\":%s,\"game_title_id\":\"%s\",\"game_pid\":%d,\"held\":%s%s}",
        atomic_load(&g_engine_enabled) ? "true" : "false",
        atomic_load(&g_patches_last),
        atomic_load(&g_patches_total),
        rg_pid > 0 ? "true" : "false",
        rg_title,
        (int)rg_pid,
        held ? "true" : "false", code);

    if (written) *written = (size_t)(n > 0 ? n : 0);
    return n > 0 ? 0 : -1;
}
