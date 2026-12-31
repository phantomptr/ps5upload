/*
 * App registration pipeline for ps5upload.
 *
 * Stages sce_sys into /user/app/<title_id>/, nullfs-binds the source
 * at /system_ex/app/<title_id>/, calls Sony's installer API, and
 * offers a launch capability via sceLncUtilLaunchApp.
 *
 * See include/register.h for the public contract. The rest of this
 * file is implementation detail.
 */

#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <time.h>
#include <ctype.h>
#include <errno.h>
#include <unistd.h>
#include <dlfcn.h>
#include <dirent.h>
#include <fcntl.h>
#include <pthread.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/param.h>
#include <sys/mount.h>
#include <sys/uio.h>
#include <sys/sysctl.h>

#include "json_escape.h"
#include "authid.h"
#include "config.h"
#include "register.h"
#include "register_running.h"
#include "plog.h"
#include "unregister_outcome.h"
#include "folder_rebind.h"
#include "install_guard.h"
#include "json_key.h"
#include "utf8_cut.h"
#include "start_trace.h"
#include "shell_builtin.h" /* mntinfo_snapshot */
#include "content_db.h"
#include "sony_api_lock.h"
#include "proc_list.h"
#include "shellui_rpc.h"
#include "launch_route.h"
#include "launch_link.h"
#include "kernel_rw_lock.h"

/* Serialization mutex `sony_api_lock` and the 200µs post-call grace
 * period `SONY_API_POST_SLEEP_US` are now declared in
 * sony_api_lock.h and shared with bgft.c. Pre-2.2.61 they lived as
 * `sony_api_lock` static here, which left bgft.c's in-process
 * AppInstUtil install/status paths racing with the calls in this
 * file (concurrent register from one mgmt thread + pkg-install
 * status poll from another could both hit Sony's installer kernel
 * stubs and deadlock per the FW 9.60 pattern). */

/* -- Mount / install layout ----------------------------------------------
 *
 * Paths match what Sony's installer expects -- deviating would mean
 * the installer would not find the metadata (which it looks up by well-known
 * path) and the XMB tile would be broken even on a successful install.
 */
#define REG_APP_BASE      "/user/app"
#define REG_APPMETA_BASE  "/user/appmeta"
#define REG_SYSTEM_EX_APP "/system_ex/app"
#define REG_APP_DB_PATH   "/system_data/priv/mms/app.db"

/* Sony library paths, resolved lazily via dlopen. Kept here (not in
 * register.h) because they are implementation detail. */
#define REG_LIB_APPINSTUTIL "/system/common/lib/libSceAppInstUtil.sprx"
#define REG_LIB_LNCSERVICE  "/system/common/lib/libSceLncService.sprx"
#define REG_LIB_SYSTEMSVC   "/system/common/lib/libSceSystemService.sprx"
#define REG_LIB_USERSVC     "/system/common/lib/libSceUserService.sprx"
#define REG_LIB_SQLITE3     "/system/common/lib/libSceSqlite.sprx"

#define REG_MAX_PATH 512

/* -- Cached function pointers resolved at module init ------------------
 *
 * Sony APIs are looked up lazily via dlopen + dlsym on the first
 * APP_* request (via pthread_once in register_module_init). We do
 * NOT link against -lSceAppInstUtil / -lSceSystemService / etc —
 * those cause the PS5 rtld to load those sprxes at payload-load
 * time, which on some firmware / loader combinations hangs, and
 * the payload never comes up.
 *
 * Loading lazily has three upsides:
 *   1. Payload boots reliably even if a sprx is slow to init
 *   2. Missing symbols degrade the affected command to an error
 *      frame, not a whole-payload crash
 *   3. Firmwares that have renamed / moved a symbol simply return
 *      NULL from dlsym — same graceful path as "not supported"
 */
typedef int (*app_install_title_dir_fn_t)(const char *, const char *, void *);
/* Registers every app staged under /user/app/ that the app database doesn't
 * know yet. FW 13.x no longer exports sceAppInstUtilAppInstallTitleDir, and
 * this is what itsPLK's WebKit Autoloader falls back to there (its
 * src/app_installer.c) to put its launcher on the home screen. */
typedef int (*app_install_all_fn_t)(void *);
/* Sony's uninstall export is spelled "UnInstall" (capital I), not
 * "Uninstall". Earlier code called the non-existent
 * "sceAppInstUtilAppUnInstallTitle" — that typo silently returned
 * NULL from dlsym and made uninstall a no-op. Correct export
 * takes 3 args (we pass NULL for the trailing two). */
typedef int (*app_uninstall_fn_t)(const char *, int *, int *);
/* sceAppInstUtilAppUnInstallPat(title_id): removes a title's installed update (/user/patch/<id>)
 * and puts the game back on its base version, like Settings > Storage does. Same installer
 * subsystem as AppUnInstall (PKG Manager's leftovers.c and Itemzflow call it this way). */
typedef int (*app_uninstall_pat_fn_t)(const char *);
/* sceAppInstUtilAppUnInstallAddcont(title_id, addcont_name): removes one installed add-on
 * (/user/addcont/<title_id>/<label>), like Settings > Storage > the game > Add-ons > Delete. In
 * the PS5's libSceAppInstUtil export list (FW 3.20 dumps); the signature is the PS4 one (flatz's
 * ps4_stub_lib_maker_v2 appinst_util.h). Tested on a PS5 Slim, firmware 12.60. */
typedef int (*app_uninstall_addcont_fn_t)(const char *, const char *);
typedef int (*app_inst_util_initialize_fn_t)(void);
/* PS5 layout: second param is `char *argv`, third is a caller-
 * owned LncAppParam block (first 4 bytes = struct size). */
typedef int (*launch_app_fn_t)(const char *, char *, void *);
typedef int (*launch_app_sys_fn_t)(const char *, const char **, void *);
typedef int (*lnc_util_initialize_fn_t)(void);
typedef int (*user_service_initialize_fn_t)(int *);
typedef int (*user_service_get_foreground_user_fn_t)(int *);

/* This file used to carry a dlsym'd SQLite subset for reading app.db.
 * It was never wired up -- the function pointers were declared and
 * never assigned, so every one of them was NULL for the lifetime of the
 * payload -- and list_registered_titles_json has scanned /user/app/
 * directly for a long time now. The declarations are gone rather than
 * left as decoration.
 *
 * The payload does have a real SQLite now, linked statically; it lives
 * behind content_db.h. The filesystem scan below stays the source for
 * registered titles anyway: it cannot be locked by the shell, and a
 * title's directory is the thing that actually has to exist. */

typedef struct {
    int   firmware_major;   /* e.g. 9 for 9.60; 0 if unknown */
    /* AppInstUtil -- registration */
    app_install_title_dir_fn_t    app_install_title_dir;
    app_install_all_fn_t          app_install_all;  /* FW 13.x fallback; may be NULL */
    app_uninstall_fn_t            app_uninstall;   /* may be NULL */
    app_uninstall_pat_fn_t        app_uninstall_pat; /* may be NULL (console clean-up) */
    app_uninstall_addcont_fn_t    app_uninstall_addcont; /* may be NULL (addon.uninstall) */
    app_inst_util_initialize_fn_t app_inst_util_initialize;  /* may be NULL */
    /* Lnc + SystemService -- launch (triple-strategy) */
    launch_app_fn_t          launch_app;
    launch_app_sys_fn_t      launch_app_sys;
    lnc_util_initialize_fn_t lnc_util_initialize;
    /* UserService -- foreground user for launch context */
    user_service_initialize_fn_t           user_service_initialize;
    user_service_get_foreground_user_fn_t  user_service_get_foreground_user;
} reg_module_t;

static reg_module_t g_reg = {0};
/* pthread_once guarantees the module init body runs exactly once even
 * when multiple mgmt threads call register_module_init concurrently.
 * Without it, the "check resolved, set to 1, do dlopens" pattern had
 * a TOCTOU window where thread B could see resolved==1 before thread
 * A finished resolving fn pointers -- leading to spurious "service
 * unavailable" errors mid-init. (pthread.h is already included near
 * the top of the file.) */
static pthread_once_t g_reg_once = PTHREAD_ONCE_INIT;

/* -- Firmware-major parse ---------------------------------------------- */

/* detect_firmware_major() is now provided by authid.h as
 * ps5_detect_firmware_major() (static inline). We keep the legacy
 * non-static symbol for any TU that extern-declares it (bgft.c's
 * pre-authid.h code path), delegating to the shared implementation.
 * parse_firmware_major_from_kern_version is similarly provided by
 * authid.h as ps5_parse_firmware_major(). */

int detect_firmware_major(void) {
    return ps5_detect_firmware_major();
}

/* -- dlopen / dlsym helpers --------------------------------------------
 *
 * Load a Sony .sprx into the process lazily so its symbols become
 * visible via RTLD_DEFAULT. We never dlclose — the lib stays loaded
 * for the payload's lifetime.
 */
static void reg_dlopen_sideload(const char *path) {
    dlerror();
    void *h = dlopen(path, RTLD_LAZY);
    if (!h) {
        const char *err = dlerror();
        fprintf(stderr, "[register] dlopen %s failed: %s\n",
                path, err ? err : "unknown");
    }
    /* Intentionally leak the handle — the sprx should stay loaded. */
}

static void *reg_dlsym_default(const char *sym) {
    dlerror();
    void *p = dlsym(RTLD_DEFAULT, sym);
    if (!p) (void)dlerror();
    return p;
}

/* Resolve a Sony symbol that may carry DIFFERENT NAMES across firmware
 * revisions. Sony has renamed install-API exports across major releases
 * (e.g. 12.x), so for the install/launch-critical entry points we try a
 * list of candidate names in priority order and take the first that
 * resolves.
 *
 * Unlike reg_dlsym_default(), this LOGS the outcome: which candidate
 * resolved, or — critically for FW-12 install bug reports — that ALL
 * candidates missed. A silent NULL was previously indistinguishable from
 * "symbol present but install rejected later"; the log line makes a
 * renamed/removed symbol immediately diagnosable from a user's payload log.
 *
 * `names` is a NULL-terminated array of candidate symbol names; `role` is a
 * short human label for the log line (e.g. "app-install-title-dir"). To add
 * support for a firmware that renamed a symbol, append the new name to that
 * symbol's candidate list below — no other change required. */
static void *reg_dlsym_first(const char *const *names, const char *role) {
    for (const char *const *n = names; n && *n; n++) {
        void *p = reg_dlsym_default(*n);
        if (p) {
            fprintf(stderr, "[register] %s resolved via '%s'\n", role, *n);
            return p;
        }
    }
    fprintf(stderr,
            "[register] WARN: %s unresolved — no candidate symbol exported on "
            "this firmware; install/launch via this API will fail cleanly\n",
            role);
    return NULL;
}

/* -- Public module init / shutdown -------------------------------------
 *
 * First-touch lazy init: pthread_once guarantees this runs exactly
 * once even if multiple mgmt threads hit an APP_* handler
 * concurrently. Previous approach was link-time imports (-lSce*)
 * which made the rtld load all sprxes at payload boot — that
 * caused some firmware/loader combinations to wedge before main().
 * Going back to runtime dlopen/dlsym keeps the payload-boot path
 * free of Sony-library initializers; the cost is a one-time
 * ~100ms latency hit on the first install/launch/uninstall call.
 */

static void register_module_init_impl(void) {
    g_reg.firmware_major = detect_firmware_major();

    /* AppInstUtil: explicit dlopen because its exports aren't
     * automatically in RTLD_DEFAULT's scope.
     *
     * We try the dlopen on every firmware and rely on graceful
     * symbol-NULL fallback further down rather than hard-gating on
     * firmware major. Reasons:
     *
     *   - Sony renamed some install-API symbols in 12.x. An old gate
     *     of `firmware_major < 12` meant "don't even try on 12+", but
     *     dlopen itself is cheap and `dlsym(NULL)` already does the
     *     right thing — an install call just fails cleanly with
     *     "service_unavailable" when symbols are absent. Hard-gating
     *     blocks the path where Sony brings a renamed API back, or
     *     where a patched kernel/sprx restores the old names.
     *
     * Net: this runs on every firmware the SDK supports (1.00–14.22 as of v0.50).
     * Install requests fail cleanly on any firmware where the API
     * isn't actually exported. */
    reg_dlopen_sideload(REG_LIB_APPINSTUTIL);
    /* Install/launch-critical symbols go through reg_dlsym_first so a
     * firmware that renamed one (Sony has done this across major releases,
     * incl. 12.x) can be supported by appending the new name to the
     * candidate list — and so an unresolved symbol is LOGGED rather than
     * silently NULL (key for diagnosing FW-12 "install won't launch" bug
     * reports). The canonical name is listed first; add FW-specific
     * alternates after it as they're identified. */
    {
        static const char *const title_dir_names[] = {
            "sceAppInstUtilAppInstallTitleDir",
            NULL,
        };
        g_reg.app_install_title_dir = (app_install_title_dir_fn_t)
            reg_dlsym_first(title_dir_names, "app-install-title-dir");
    }
    /* Correct name — capital I in UnInstall. The old code used
     * sceAppInstUtilAppUnInstallTitle (with "Title" suffix)
     * which doesn't exist → uninstall was silently a no-op. */
    {
        static const char *const uninstall_names[] = {
            "sceAppInstUtilAppUnInstall",
            NULL,
        };
        g_reg.app_uninstall = (app_uninstall_fn_t)
            reg_dlsym_first(uninstall_names, "app-uninstall");
    }
    {
        static const char *const uninstall_pat_names[] = {
            "sceAppInstUtilAppUnInstallPat",
            NULL,
        };
        g_reg.app_uninstall_pat = (app_uninstall_pat_fn_t)
            reg_dlsym_first(uninstall_pat_names, "app-uninstall-pat");
    }
    {
        static const char *const uninstall_addcont_names[] = {
            "sceAppInstUtilAppUnInstallAddcont",
            NULL,
        };
        g_reg.app_uninstall_addcont = (app_uninstall_addcont_fn_t)
            reg_dlsym_first(uninstall_addcont_names, "app-uninstall-addcont");
    }
    g_reg.app_inst_util_initialize = (app_inst_util_initialize_fn_t)
        reg_dlsym_default("sceAppInstUtilInitialize");
    {
        static const char *const install_all_names[] = {
            "sceAppInstUtilAppInstallAll",
            NULL,
        };
        g_reg.app_install_all = (app_install_all_fn_t)
            reg_dlsym_first(install_all_names, "app-install-all");
    }

    /* Lnc / SystemService / UserService: the SDK's kernel_web auto-
     * link brings these into RTLD_DEFAULT's scope without us having
     * to dlopen their specific sprxes. Dlopening them explicitly
     * was observed to hang the mgmt thread on some firmwares, so
     * we rely on the auto-linked versions only. */
    g_reg.launch_app = (launch_app_fn_t)
        reg_dlsym_default("sceLncUtilLaunchApp");
    g_reg.lnc_util_initialize = (lnc_util_initialize_fn_t)
        reg_dlsym_default("sceLncUtilInitialize");
    g_reg.launch_app_sys = (launch_app_sys_fn_t)
        reg_dlsym_default("sceSystemServiceLaunchApp");
    g_reg.user_service_initialize = (user_service_initialize_fn_t)
        reg_dlsym_default("sceUserServiceInitialize");
    g_reg.user_service_get_foreground_user = (user_service_get_foreground_user_fn_t)
        reg_dlsym_default("sceUserServiceGetForegroundUser");

}

void register_module_init(void) {
    pthread_once(&g_reg_once, register_module_init_impl);
}

/* -- Filesystem helpers ------------------------------------------------ */

static int path_exists(const char *path) {
    struct stat st;
    return (stat(path, &st) == 0) ? 1 : 0;
}

static int is_safe_component(const char *name) {
    if (!name || name[0] == '\0') return 0;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return 0;
    for (const char *p = name; *p; p++) {
        if (*p == '/') return 0;
    }
    return 1;
}

/* mkdir -p, tolerant of EEXIST. Creates 0755. Returns 0 on success. */
static int mkdir_p(const char *path) {
    char buf[REG_MAX_PATH];
    size_t n = strlen(path);
    if (n == 0 || n + 1 > sizeof(buf)) return -1;
    memcpy(buf, path, n + 1);
    for (size_t i = 1; i < n; i++) {
        if (buf[i] == '/') {
            buf[i] = '\0';
            if (mkdir(buf, 0755) != 0 && errno != EEXIST) return -1;
            buf[i] = '/';
        }
    }
    if (mkdir(buf, 0755) != 0 && errno != EEXIST) return -1;
    return 0;
}

/* Simple byte-for-byte file copy. Modes are preserved via the fstat-
 * then-fchmod pattern. Returns 0 on success, -1 on any error. Used for
 * the sce_sys / appmeta staging step -- these files are small (~MiB
 * max per game metadata set).
 *
 * The I/O buffer is heap-allocated (64 KiB) rather than on the stack.
 * PS5 pthread default stacks are tight, and copy_file_bytes is called
 * from inside copy_dir_recursive (which ALREADY has two 512-byte path
 * buffers on its stack per level). A 64 KiB stack buffer on top would
 * blow the thread stack and crash the payload -- observed empirically
 * when register_title_from_path was first exercised. */
static int copy_file_bytes(const char *src, const char *dst) {
    int in_fd = open(src, O_RDONLY);
    if (in_fd < 0) return -1;
    struct stat st;
    if (fstat(in_fd, &st) != 0) { close(in_fd); return -1; }
    /* Into a sibling temp, renamed over `dst` only when every byte is written. Opened with O_TRUNC
     * in place, a copy that failed (a full drive) left `dst` empty: registering a title again
     * emptied the param.json / icons of a registration that worked. A sibling, so the rename
     * never leaves the directory (cross_device.h). */
    char tmp[REG_MAX_PATH + 8];
    int tn = snprintf(tmp, sizeof(tmp), "%s.tmp~", dst);
    if (tn < 0 || (size_t)tn >= sizeof(tmp)) { close(in_fd); return -1; }
    int out_fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, st.st_mode & 0777);
    if (out_fd < 0) { close(in_fd); return -1; }

    /* 64 KiB heap buffer -- large enough to amortize syscall overhead,
     * small enough to keep peak memory low when copying many files. */
    const size_t BUF_SZ = 64 * 1024;
    char *buf = (char *)malloc(BUF_SZ);
    if (!buf) { close(in_fd); close(out_fd); unlink(tmp); return -1; }
    ssize_t n;
    int ok = 0;
    while ((n = read(in_fd, buf, BUF_SZ)) > 0) {
        ssize_t off = 0;
        while (off < n) {
            ssize_t w = write(out_fd, buf + off, (size_t)(n - off));
            if (w < 0) { if (errno == EINTR) continue; ok = -1; goto done; }
            if (w == 0) { ok = -1; goto done; }  /* no progress -- bail */
            off += w;
        }
    }
    if (n < 0) ok = -1;
done:
    free(buf);
    close(in_fd);
    if (ok == 0 && fsync(out_fd) != 0) ok = -1;
    if (close(out_fd) != 0) ok = -1;
    if (ok == 0 && rename(tmp, dst) != 0) ok = -1;
    if (ok != 0) unlink(tmp);
    return ok;
}

/* Recursive directory copy. Used for sce_sys staging. Bounded by the
 * target folder's actual size -- a game's sce_sys rarely exceeds a few
 * hundred KiB. */
static int copy_dir_recursive(const char *src, const char *dst) {
    DIR *d = opendir(src);
    if (!d) return -1;
    if (mkdir_p(dst) != 0) { closedir(d); return -1; }

    struct dirent *e;
    int rc = 0;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
        char sp[REG_MAX_PATH], dp[REG_MAX_PATH];
        int n = snprintf(sp, sizeof(sp), "%s/%s", src, e->d_name);
        if (n < 0 || (size_t)n >= sizeof(sp)) { rc = -1; break; }
        n = snprintf(dp, sizeof(dp), "%s/%s", dst, e->d_name);
        if (n < 0 || (size_t)n >= sizeof(dp)) { rc = -1; break; }
        struct stat st;
        /* lstat, not stat: stat() follows a symlink and resolves it to
         * the link *target*'s mode, so a symlink to a regular file
         * (e.g. a hostile dump's sce_sys/leak -> /system_data/priv/mms/
         * app.db) would match S_ISREG and get its target copied into
         * user-accessible /user/app/<id>/sce_sys/, and a dangling
         * symlink would abort the whole sce_sys copy. lstat() lets
         * symlinks fall through to "skipped" as the comment below
         * already documents as the intent. */
        if (lstat(sp, &st) != 0) { rc = -1; break; }
        if (S_ISDIR(st.st_mode)) {
            if (copy_dir_recursive(sp, dp) != 0) { rc = -1; break; }
        } else if (S_ISREG(st.st_mode)) {
            if (copy_file_bytes(sp, dp) != 0) { rc = -1; break; }
        }
        /* Symlinks and devices are skipped -- sce_sys should not
         * contain them, and tolerating "unexpected node type" is
         * safer than trying to handle it. */
    }
    closedir(d);
    return rc;
}

/* Filter for which files from sce_sys get copied to
 * /user/appmeta/<title_id>. This keeps XMB metadata lean -- no
 * point duplicating the entire sce_sys tree. */
static int is_appmeta_file(const char *name) {
    if (!name) return 0;
    if (strcasecmp(name, "param.json") == 0) return 1;
    if (strcasecmp(name, "param.sfo") == 0)  return 1;
    const char *ext = strrchr(name, '.');
    if (!ext) return 0;
    if (strcasecmp(ext, ".png") == 0) return 1;
    if (strcasecmp(ext, ".dds") == 0) return 1;
    if (strcasecmp(ext, ".at9") == 0) return 1;
    return 0;
}

static int copy_sce_sys_to_appmeta(const char *src_sce_sys,
                                    const char *user_appmeta_dir) {
    DIR *d = opendir(src_sce_sys);
    if (!d) return -1;
    struct dirent *e;
    int rc = 0;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
        if (!is_appmeta_file(e->d_name)) continue;
        char sp[REG_MAX_PATH], dp[REG_MAX_PATH];
        int n = snprintf(sp, sizeof(sp), "%s/%s", src_sce_sys, e->d_name);
        if (n < 0 || (size_t)n >= sizeof(sp)) { rc = -1; break; }
        n = snprintf(dp, sizeof(dp), "%s/%s", user_appmeta_dir, e->d_name);
        if (n < 0 || (size_t)n >= sizeof(dp)) { rc = -1; break; }
        struct stat st;
        /* lstat, as in copy_dir_recursive above and for the same reason: a
         * dump's sce_sys/icon0.png that is a LINK to a system file would be
         * followed and its target copied into /user/appmeta/<id>/. Links are
         * skipped. */
        if (lstat(sp, &st) != 0 || !S_ISREG(st.st_mode)) continue;
        if (copy_file_bytes(sp, dp) != 0) { rc = -1; break; }
    }
    closedir(d);
    return rc;
}

static int write_link_file(const char *path, const char *value) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return -1;
    size_t len = strlen(value);
    ssize_t off = 0;
    while ((size_t)off < len) {
        ssize_t w = write(fd, value + off, len - (size_t)off);
        if (w < 0) { if (errno == EINTR) continue; close(fd); return -1; }
        if (w == 0) { close(fd); return -1; }  /* defensive: avoid infinite loop */
        off += w;
    }
    close(fd);
    return 0;
}

/* Normalise a source path into the shape we want in mount.lnk: no
 * trailing slash, no duplicate slashes. The Library scan emits paths
 * without trailing slashes, so normalising at write time keeps the
 * later "is this title registered from THIS path?" comparison honest.
 * Writes to `out` (which must be at least REG_MAX_PATH bytes). */
static void normalise_src_path(const char *in, char *out) {
    size_t n = strlen(in);
    if (n + 1 > REG_MAX_PATH) n = REG_MAX_PATH - 1;
    memcpy(out, in, n);
    out[n] = '\0';
    /* Strip trailing slashes, but keep the single "/" root as-is. */
    while (n > 1 && out[n - 1] == '/') {
        out[n - 1] = '\0';
        n--;
    }
}

/* -- param.json + param.sfo parsers ------------------------------------ */

/* Copy the value of a "key":"value" JSON string field into out.
 * Returns 0 on success, -1 on not found / malformed. Same semantics as
 * the extract_json_string_field already in runtime.c but kept local so
 * register.c can compile without a cross-file call. */
static int json_extract_string(const char *json, const char *key,
                                char *out, size_t out_cap) {
    if (!json || !key || !out || out_cap == 0) return -1;
    char needle[64];
    int n = snprintf(needle, sizeof(needle), "\"%s\":", key);
    if (n < 0 || (size_t)n >= sizeof(needle)) return -1;
    const char *p = strstr(json, needle);
    if (!p) return -1;
    p += strlen(needle);
    while (*p && isspace((unsigned char)*p)) p++;
    if (*p != '"') return -1;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < out_cap) {
        /* We do not attempt full JSON escape handling -- param.json
         * titles don't contain backslashes in any observed dataset. */
        out[i++] = *p++;
    }
    /* A value cut at out_cap is cut on a character (utf8_cut.h): half of one is invalid UTF-8,
     * and the registered list carrying it no longer parsed in the engine. */
    i = utf8_whole_prefix(out, i);
    out[i] = '\0';
    return (i > 0) ? 0 : -1;
}

/* DRM-type patcher. Reads `<src>/sce_sys/param.json`, finds
 * `"applicationDrmType":"<value>"`, and rewrites it to `"standard"`
 * if it isn't already. Some PSN-extracted dumps land with
 * `applicationDrmType` set to `"PSN"` or `"disc"`, and Sony's
 * launcher refuses to run them with a DRM error. Setting the
 * field to `"standard"` is the minimum-invasive adjustment that
 * makes the dump bootable.
 *
 * Returns:
 *   0   — file already had `"standard"` (no I/O), or patch applied.
 *   -1  — read/parse/write failure. *err_out is populated with a
 *         short reason string callers can forward.
 *
 * Bounds: rejects param.json larger than 1 MiB (no real game
 * exceeds this — observed largest is ~30 KiB). Operates on a
 * single in-memory buffer to keep the patch atomic-ish; the write
 * is a single fopen + fwrite + fclose cycle, so a crash mid-write
 * could truncate the file. We accept that risk because (a) this
 * is opt-in, (b) param.json is small and re-extracted from the
 * source dump, and (c) the alternative — temp file + rename —
 * doesn't work on most PS5 mounted-image filesystems where rename
 * across the mount boundary fails with EXDEV.
 *
 * The JSON edit is naive: find the key string, then the colon,
 * then the two surrounding quotes. No real JSON parser —
 * param.json's shape is stable enough that this works on every
 * dump we've seen. */
static int patch_drm_type_to_standard(const char *src_path,
                                       const char **err_out) {
    if (!src_path) {
        if (err_out) *err_out = "register_drm_patch_invalid_args";
        return -1;
    }
    char param_json_path[REG_MAX_PATH];
    int n = snprintf(param_json_path, sizeof(param_json_path),
                     "%s/sce_sys/param.json", src_path);
    if (n < 0 || (size_t)n >= sizeof(param_json_path)) {
        if (err_out) *err_out = "register_drm_patch_path_too_long";
        return -1;
    }
    FILE *f = fopen(param_json_path, "rb");
    if (!f) {
        /* Some dumps use param.sfo only (binary, not JSON). Treat
         * as a no-op rather than an error — if the launcher can
         * read sfo at all it doesn't need the json patch. */
        if (err_out) *err_out = NULL;
        return 0;
    }
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        if (err_out) *err_out = "register_drm_patch_seek_failed";
        return -1;
    }
    long len = ftell(f);
    if (len <= 0 || len > 1024 * 1024) {
        fclose(f);
        if (err_out) *err_out = "register_drm_patch_size_unreasonable";
        return -1;
    }
    rewind(f);
    char *buf = (char *)malloc((size_t)len + 1);
    if (!buf) {
        fclose(f);
        if (err_out) *err_out = "register_drm_patch_oom";
        return -1;
    }
    size_t got = fread(buf, 1, (size_t)len, f);
    fclose(f);
    if (got != (size_t)len) {
        free(buf);
        if (err_out) *err_out = "register_drm_patch_read_short";
        return -1;
    }
    buf[len] = '\0';

    /* Find the `"applicationDrmType"` key, but only if it appears as a
     * top-level JSON object key — not nested inside another value or
     * description field. We require the byte preceding the opening
     * quote to be either `{`, `,`, whitespace, or beginning-of-buffer
     * (i.e. the natural "after a `,` or after the `{`" separators in
     * minified or pretty JSON). This rejects matches inside string
     * values like `"description":"applicationDrmType field is...".
     *
     * Walk the buffer rather than using a single strstr so we can
     * skip false-positive matches and resume searching past them. */
    static const char KEY[] = "\"applicationDrmType\"";
    static const size_t KEY_LEN = sizeof(KEY) - 1;
    char *key_pos = NULL;
    {
        char *scan = buf;
        for (;;) {
            char *hit = strstr(scan, KEY);
            if (!hit) break;
            /* Check the byte immediately before the opening quote. */
            char prev = (hit == buf) ? '{' : *(hit - 1);
            if (prev == '{' || prev == ',' || prev == ' ' ||
                prev == '\t' || prev == '\n' || prev == '\r') {
                key_pos = hit;
                break;
            }
            /* False positive — keep scanning past this match. */
            scan = hit + KEY_LEN;
        }
    }
    if (!key_pos) {
        /* No applicationDrmType field at all — nothing to patch.
         * Some homebrew dumps omit it entirely; the launcher
         * defaults to "standard" in that case. */
        free(buf);
        if (err_out) *err_out = NULL;
        return 0;
    }
    char *colon = strchr(key_pos + KEY_LEN, ':');
    char *q1 = colon ? strchr(colon, '"') : NULL;
    char *q2 = q1 ? strchr(q1 + 1, '"') : NULL;
    if (!q1 || !q2) {
        free(buf);
        if (err_out) *err_out = "register_drm_patch_value_malformed";
        return -1;
    }
    /* Already "standard" — exit clean without writing. */
    static const char STANDARD[] = "standard";
    if ((size_t)(q2 - q1 - 1) == strlen(STANDARD) &&
        strncmp(q1 + 1, STANDARD, strlen(STANDARD)) == 0) {
        free(buf);
        if (err_out) *err_out = NULL;
        return 0;
    }
    /* Rewrite. Total new size = bytes-up-to-and-including-q1 +
     * "standard" + bytes-from-q2-onward (including the closing
     * quote and the trailing NUL). */
    size_t prefix_len = (size_t)(q1 - buf) + 1; /* through opening quote */
    size_t suffix_len = strlen(q2);             /* from closing quote inclusive */
    size_t new_len = prefix_len + strlen(STANDARD) + suffix_len;
    char *out = (char *)malloc(new_len + 1);
    if (!out) {
        free(buf);
        if (err_out) *err_out = "register_drm_patch_oom";
        return -1;
    }
    memcpy(out, buf, prefix_len);
    memcpy(out + prefix_len, STANDARD, strlen(STANDARD));
    memcpy(out + prefix_len + strlen(STANDARD), q2, suffix_len);
    out[new_len] = '\0';
    free(buf);

    /* Atomic rewrite: write to <param.json>.new, fsync, rename onto the
     * original path. The pre-2.2.28 path used fopen("wb") + fwrite +
     * fclose directly on the destination, which truncated the file
     * before the new bytes were durable. A power loss or panic mid-
     * write left the user with a zero-length param.json and no way
     * to recover. The atomic-rename pattern preserves the original on
     * any failure short of rename itself, and rename(2) on POSIX is
     * guaranteed to be atomic across a crash on the same filesystem. */
    char tmp_path[REG_MAX_PATH];
    int tn = snprintf(tmp_path, sizeof(tmp_path), "%s.new", param_json_path);
    if (tn < 0 || (size_t)tn >= sizeof(tmp_path)) {
        free(out);
        if (err_out) *err_out = "register_drm_patch_path_too_long";
        return -1;
    }
    /* Best-effort cleanup of any leftover .new from a prior crashed
     * attempt. unlink failure is non-fatal — the open below will
     * truncate it anyway. */
    (void)unlink(tmp_path);
    f = fopen(tmp_path, "wb");
    if (!f) {
        free(out);
        /* Likely a read-only mount (RO image, system partition).
         * Surface this distinctly so the UI can suggest remounting
         * RW or unsetting the patch flag. */
        if (err_out) *err_out = "register_drm_patch_write_open_failed";
        return -1;
    }
    /* Single-pass durability check: fwrite, fflush stdio buffers,
     * fsync to disk. `durable = 1` only if all three pass. fclose
     * runs unconditionally (we own the FILE*) and its result is
     * combined with the durable flag to gate the rename.
     *
     * The previous post-self-audit version used `written = 0` as a
     * sentinel to coerce the failure path, but a bug-bait corner —
     * an unreachable-on-stdio `fileno() < 0` — would skip the
     * coercion AND skip fsync, falling through to a rename of un-
     * fsynced bytes. The explicit boolean closes that hole. */
    int durable = 0;
    if (fwrite(out, 1, new_len, f) == new_len) {
        if (fflush(f) == 0) {
            int file_fd = fileno(f);
            if (file_fd >= 0 && fsync(file_fd) == 0) {
                durable = 1;
            } else if (file_fd >= 0) {
                /* fsync failure (most likely ENOSPC or EIO) — log
                 * for diagnostics; the !durable branch will unlink. */
                fprintf(stderr, "[register] fsync(%s) failed: %s\n",
                        tmp_path, strerror(errno));
            }
        }
    }
    int close_rc = fclose(f);
    free(out);
    if (!durable || close_rc != 0) {
        (void)unlink(tmp_path);
        if (err_out) *err_out = "register_drm_patch_write_failed";
        return -1;
    }
    if (rename(tmp_path, param_json_path) != 0) {
        fprintf(stderr, "[register] rename %s -> %s failed: %s\n",
                tmp_path, param_json_path, strerror(errno));
        (void)unlink(tmp_path);
        if (err_out) *err_out = "register_drm_patch_rename_failed";
        return -1;
    }
    if (err_out) *err_out = NULL;
    return 0;
}

/* fopen(path, "rb") that never waits on a FIFO or a device at the name: the caller checks the open
 * file with fstat (and refuses anything but a regular file) before reading it. */
static FILE *open_regular_rb(const char *path) {
    int fd = open(path, O_RDONLY | O_NONBLOCK);
    FILE *f;
    if (fd < 0) return NULL;
    f = fdopen(fd, "rb");
    if (!f) close(fd);
    return f;
}

static int parse_title_from_param_json(const char *path,
                                        char *out_id, size_t id_cap,
                                        char *out_name, size_t name_cap) {
    struct stat st;
    FILE *f = open_regular_rb(path);
    if (!f) return -1;
    /* Judged on the open file: the one read below. */
    if (fstat(fileno(f), &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 || st.st_size > 1024 * 1024) {
        fclose(f);
        return -1;
    }
    size_t len = (size_t)st.st_size;
    char *buf = (char *)malloc(len + 1);
    if (!buf) { fclose(f); return -1; }
    int ok = (fread(buf, 1, len, f) == len) ? 0 : -1;
    fclose(f);
    if (ok != 0) { free(buf); return -1; }
    buf[len] = '\0';

    /* title_id / titleId -- accept both field names. */
    if (json_extract_string(buf, "titleId", out_id, id_cap) != 0 &&
        json_extract_string(buf, "title_id", out_id, id_cap) != 0) {
        free(buf);
        return -1;
    }

    /* Title -- prefer the en-US block if present, else top-level. The block's key, not
     * "defaultLanguage": "en-US" (json_key.h). */
    out_name[0] = '\0';
    const char *en = json_find_key(buf, "\"en-US\"");
    if (en) {
        (void)json_extract_string(en, "titleName", out_name, name_cap);
    }
    if (out_name[0] == '\0') {
        (void)json_extract_string(buf, "titleName", out_name, name_cap);
    }
    if (out_name[0] == '\0') {
        /* Fall back to title_id so the XMB tile has a label. */
        size_t idlen = strlen(out_id);
        if (idlen + 1 <= name_cap) memcpy(out_name, out_id, idlen + 1);
    }
    free(buf);
    return 0;
}

/* PSF (param.sfo) binary layout -- fixed at PS4 launch and unchanged
 * since. 20-byte header, then a key-index table, then a string table
 * for keys, and a data table for values. See psdevwiki "param.sfo".
 *
 * We only look up TITLE_ID and TITLE, both of which have param_fmt =
 * 0x0204 (UTF-8) in every real-world game. If we ever need to handle
 * the integer-valued fields (ATTRIBUTE, APP_VER, etc.) we would also
 * need to honour the param_fmt switch. */
static int parse_title_from_param_sfo(const char *path,
                                       char *out_id, size_t id_cap,
                                       char *out_name, size_t name_cap) {
    struct stat st;
    FILE *f = open_regular_rb(path);
    if (!f) return -1;
    /* Judged on the open file: the one read below. */
    if (fstat(fileno(f), &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < 20 || st.st_size > 1024 * 1024) {
        fclose(f);
        return -1;
    }
    unsigned char *buf = (unsigned char *)malloc((size_t)st.st_size);
    if (!buf) { fclose(f); return -1; }
    size_t got = fread(buf, 1, (size_t)st.st_size, f);
    fclose(f);
    if (got != (size_t)st.st_size) { free(buf); return -1; }

    if (buf[0] != 0x00 || buf[1] != 'P' || buf[2] != 'S' || buf[3] != 'F') {
        free(buf);
        return -1;
    }
    uint32_t key_tbl = (uint32_t)buf[ 8] | ((uint32_t)buf[ 9] << 8)
                     | ((uint32_t)buf[10] << 16) | ((uint32_t)buf[11] << 24);
    uint32_t data_tbl = (uint32_t)buf[12] | ((uint32_t)buf[13] << 8)
                      | ((uint32_t)buf[14] << 16) | ((uint32_t)buf[15] << 24);
    uint32_t entries  = (uint32_t)buf[16] | ((uint32_t)buf[17] << 8)
                      | ((uint32_t)buf[18] << 16) | ((uint32_t)buf[19] << 24);
    if (key_tbl  >= (uint32_t)st.st_size ||
        data_tbl >= (uint32_t)st.st_size ||
        entries == 0 || entries > 1000) {
        free(buf);
        return -1;
    }

    out_id[0] = '\0';
    out_name[0] = '\0';

    for (uint32_t i = 0; i < entries; i++) {
        uint32_t eoff = 20 + i * 16;
        if (eoff + 16 > (uint32_t)st.st_size) break;
        uint16_t key_off  = (uint16_t)(buf[eoff] | (buf[eoff + 1] << 8));
        uint32_t param_len = (uint32_t)buf[eoff + 4]
                           | ((uint32_t)buf[eoff + 5] << 8)
                           | ((uint32_t)buf[eoff + 6] << 16)
                           | ((uint32_t)buf[eoff + 7] << 24);
        uint32_t data_off = (uint32_t)buf[eoff + 12]
                          | ((uint32_t)buf[eoff + 13] << 8)
                          | ((uint32_t)buf[eoff + 14] << 16)
                          | ((uint32_t)buf[eoff + 15] << 24);

        if (key_tbl + key_off >= (uint32_t)st.st_size) continue;
        const char *key = (const char *)(buf + key_tbl + key_off);
        /* Bound the key read by the size of the key table. */
        size_t keymax = (size_t)st.st_size - (size_t)(key_tbl + key_off);
        size_t klen = strnlen(key, keymax);
        if (klen == keymax) continue; /* unterminated */

        /* 64-bit sum: data_off and param_len are full untrusted uint32s
         * from the file, so `data_tbl + data_off + param_len` in uint32
         * arithmetic can WRAP past 2^32 to a small value that slips under
         * st.st_size — then `val = buf + data_tbl + data_off` points way
         * out of bounds and the memcpy below reads off the heap (crash on
         * a crafted/corrupt param.sfo). Widening to u64 can't wrap for
         * these ≤4 GiB inputs, so a bogus offset correctly fails here. */
        if ((uint64_t)data_tbl + (uint64_t)data_off + (uint64_t)param_len
            > (uint64_t)st.st_size)
            continue;
        const char *val = (const char *)(buf + data_tbl + data_off);

        if (strcmp(key, "TITLE_ID") == 0 && out_id[0] == '\0') {
            size_t copy = param_len;
            if (copy >= id_cap) copy = id_cap - 1;
            memcpy(out_id, val, copy);
            out_id[copy] = '\0';
            /* Strip trailing NULs that PSF pads values with. */
            while (copy > 0 && out_id[copy - 1] == '\0') copy--;
            out_id[copy] = '\0';
        } else if (strcmp(key, "TITLE") == 0 && out_name[0] == '\0') {
            size_t copy = param_len;
            if (copy >= name_cap) copy = name_cap - 1;
            memcpy(out_name, val, copy);
            out_name[copy] = '\0';
            while (copy > 0 && out_name[copy - 1] == '\0') copy--;
            out_name[copy] = '\0';
        }
    }
    free(buf);
    if (out_id[0] == '\0') return -1;
    if (out_name[0] == '\0') {
        size_t idlen = strlen(out_id);
        if (idlen + 1 <= name_cap) memcpy(out_name, out_id, idlen + 1);
    }
    return 0;
}

/* Look for param.json first, then param.sfo. Native-game folders
 * dropped into /data/homebrew may use either. */
static int read_title_metadata(const char *src_path,
                                char *out_id, size_t id_cap,
                                char *out_name, size_t name_cap) {
    char p[REG_MAX_PATH];
    int n = snprintf(p, sizeof(p), "%s/sce_sys/param.json", src_path);
    if (n > 0 && (size_t)n < sizeof(p) &&
        parse_title_from_param_json(p, out_id, id_cap, out_name, name_cap) == 0) {
        return 0;
    }
    n = snprintf(p, sizeof(p), "%s/sce_sys/param.sfo", src_path);
    if (n > 0 && (size_t)n < sizeof(p) &&
        parse_title_from_param_sfo(p, out_id, id_cap, out_name, name_cap) == 0) {
        return 0;
    }
    return -1;
}

/* -- nullfs bind-mount pipeline ----------------------------------------- */

/* nmount iovec helper — each entry must be a NUL-terminated cstring;
 * the kernel copies `iov_len` bytes including the NUL. */
#define IOV_STR(s) { .iov_base = (void *)(s), .iov_len = strlen(s) + 1 }

/* Flip an already-mounted filesystem to read-write in place (nmount
 * MNT_UPDATE with its own fstype + device, the way the `mtrw` shell verb
 * does). FW 13.x mounts /system_ex read-only, so creating the title's
 * mountpoint under /system_ex/app failed with EROFS and every folder-game
 * register on 13.60 stopped at register_mkdir_target_failed (#344).
 * ShadowMount2 remounts /system_ex before its mkdir for the same reason.
 * Measured on a 13.60 Pro: after this remount the register completed. */
static int remount_rw(const char *mnt) {
    struct statfs sfs;
    if (statfs(mnt, &sfs) != 0) return -1;
    if (strcmp(sfs.f_mntonname, mnt) != 0) return -1; /* not a mount root */
    struct iovec iov[] = {
        IOV_STR("fstype"), IOV_STR(sfs.f_fstypename),
        IOV_STR("fspath"), IOV_STR(mnt),
        IOV_STR("from"),   IOV_STR(sfs.f_mntfromname),
    };
    /* A crash with /system_ex just made writable is the "Repairing Console Storage" case (#903):
     * the trace shows whether one happened here. */
    start_tracef("REMOUNT_RW_BEGIN %s fstype=%s from=%s", mnt, sfs.f_fstypename, sfs.f_mntfromname);
    int rc = nmount(iov, sizeof(iov) / sizeof(iov[0]), MNT_UPDATE);
    start_tracef("REMOUNT_RW_END %s rc=%d errno=%d", mnt, rc, rc != 0 ? errno : 0);
    return rc;
}

/* Bind-mount `src_path` at `/system_ex/app/<title_id>/` via nullfs.
 * If something is already mounted at the target, we force-unmount it
 * first ("reset the stack" behaviour) so the new bind sees a
 * clean mountpoint. `keep_existing` (the folder re-bind pass, #1184): never take a mount off;
 * one found at the target fails with register_target_attached instead. */
static int mount_title_nullfs(const char *title_id, const char *src_path, int keep_existing,
                              const char **err_out) {
    char dst[REG_MAX_PATH];
    int n = snprintf(dst, sizeof(dst), "%s/%s", REG_SYSTEM_EX_APP, title_id);
    if (n < 0 || (size_t)n >= sizeof(dst)) {
        if (err_out) *err_out = "register_nullfs_dst_overflow";
        return -1;
    }
    struct stat st;
    if (stat(src_path, &st) != 0 || !S_ISDIR(st.st_mode)) {
        if (err_out) *err_out = "register_src_not_directory";
        return -1;
    }
    /* Sanity check: the source should have an eboot.bin. Registering a
     * folder without one results in a tile that crashes on launch. */
    char src_eboot[REG_MAX_PATH];
    if (snprintf(src_eboot, sizeof(src_eboot), "%s/eboot.bin", src_path) > 0
        && !path_exists(src_eboot)) {
        if (err_out) *err_out = "register_source_missing_eboot";
        return -1;
    }

    /* Create the mountpoint. mkdir_p so we can create /system_ex/app
     * itself on the (unusual) case where it does not exist yet. */
    if (mkdir_p(REG_SYSTEM_EX_APP) != 0 && errno != EEXIST) {
        if (err_out) *err_out = "register_mkdir_system_ex_failed";
        return -1;
    }
    int mk = mkdir(dst, 0755);
    if (mk != 0 && errno == EROFS) {
        if (remount_rw("/system_ex") == 0) {
            fprintf(stderr, "[register] /system_ex was read-only; remounted rw\n");
        } else {
            fprintf(stderr, "[register] /system_ex is read-only and remount failed: %s\n",
                    strerror(errno));
        }
        mk = mkdir(dst, 0755);
    }
    if (mk != 0 && errno != EEXIST) {
        fprintf(stderr, "[register] mkdir %s: %s\n", dst, strerror(errno));
        if (err_out) *err_out = "register_mkdir_target_failed";
        return -1;
    }

    /* Force-clear any pre-existing mount at dst. Tolerant of ENOENT/EINVAL
     * (nothing mounted), but we do not force MNT_FORCE a second time --
     * if the system truly cannot unmount, fail fast so we do not layer
     * ourselves on top of stale state. */
    struct statfs dst_stat;
    if (keep_existing && statfs(dst, &dst_stat) == 0 && strcmp(dst_stat.f_mntonname, dst) == 0) {
        if (err_out) *err_out = "register_target_attached";
        return -1;
    }
    if (statfs(dst, &dst_stat) == 0 &&
        strcmp(dst_stat.f_mntonname, dst) == 0) {
        if (start_trace_unmount(dst, 0, "register_preclean") != 0 && errno != EINVAL && errno != ENOENT) {
            /* Forced only for a nullfs: an earlier registration (ours, ShadowMount+'s). Anything
             * else mounted here and busy is Sony's own mount of an installed copy of this title,
             * in use; forcing that off takes live content out from under the console
             * (unregister_title has the same rule). */
            if (strcmp(dst_stat.f_fstypename, "nullfs") != 0 ||
                (start_trace_unmount(dst, MNT_FORCE, "register_preclean") != 0 && errno != EINVAL &&
                 errno != ENOENT)) {
                if (err_out) *err_out = "register_preclean_unmount_failed";
                return -1;
            }
        }
    }

    char fstype[]  = "nullfs";
    char kfrom[]   = "from";
    char kfspath[] = "fspath";
    char kfstype[] = "fstype";
    struct iovec iov[6];
    iov[0].iov_base = kfstype;  iov[0].iov_len = sizeof(kfstype);
    iov[1].iov_base = fstype;   iov[1].iov_len = sizeof(fstype);
    iov[2].iov_base = kfrom;    iov[2].iov_len = sizeof(kfrom);
    iov[3].iov_base = (void *)src_path; iov[3].iov_len = strlen(src_path) + 1;
    iov[4].iov_base = kfspath;  iov[4].iov_len = sizeof(kfspath);
    iov[5].iov_base = dst;      iov[5].iov_len = strlen(dst) + 1;

    start_tracef("NULLFS_BIND_BEGIN %s", dst);
    int bind_rc = nmount(iov, 6, 0);
    start_tracef("NULLFS_BIND_END %s rc=%d errno=%d", dst, bind_rc, bind_rc != 0 ? errno : 0);
    if (bind_rc != 0) {
        if (err_out) *err_out = "register_nullfs_nmount_failed";
        return -1;
    }

    char dst_eboot[REG_MAX_PATH];
    if (snprintf(dst_eboot, sizeof(dst_eboot), "%s/eboot.bin", dst) > 0
        && !path_exists(dst_eboot)) {
        /* Roll back -- the mount succeeded structurally but the bind
         * did not surface our eboot.bin. Leaving the mount in place
         * would cause later launch failures with no clear cause. With
         * keep_existing only when the top mount is still the one we just
         * made (a mount payload may have stacked its own on it). */
        struct statfs top;
        if (!keep_existing ||
            (statfs(dst, &top) == 0 && strcmp(top.f_mntonname, dst) == 0 &&
             strcmp(top.f_mntfromname, src_path) == 0))
            (void)start_trace_unmount(dst, MNT_FORCE, "register_rollback");
        if (err_out) *err_out = "register_nullfs_post_no_eboot";
        return -1;
    }
    return 0;
}

static int unmount_title_nullfs(const char *title_id) {
    char dst[REG_MAX_PATH];
    int n = snprintf(dst, sizeof(dst), "%s/%s", REG_SYSTEM_EX_APP, title_id);
    if (n < 0 || (size_t)n >= sizeof(dst)) return -1;

    /* Only a nullfs mounted at exactly this path (#879). Nothing mounted here is the end state
     * already; anything else here (Sony's own mount of an installed copy) is not ours to take
     * off, and the old blind unmount + MNT_FORCE would have. */
    struct statfs on;
    if (statfs(dst, &on) != 0) return (errno == ENOENT) ? 0 : -1;
    if (strcmp(on.f_mntonname, dst) != 0) return 0;
    if (!unregister_bind_unmountable(dst, on.f_mntonname, on.f_fstypename)) {
        fprintf(stderr, "[register] %s holds a %s mount, not a bind: left alone\n", dst,
                on.f_fstypename);
        return 0;
    }

    /* unmount then MNT_FORCE. Either rc=0 OR errno in (EINVAL, ENOENT)
     * is acceptable -- both mean "nothing mounted here" which is our
     * desired end state. */
    int rc = start_trace_unmount(dst, 0, "unregister");
    if (rc == 0) return 0;
    if (errno == EINVAL || errno == ENOENT) return 0;
    rc = start_trace_unmount(dst, MNT_FORCE, "unregister");
    if (rc == 0) return 0;
    if (errno == EINVAL || errno == ENOENT) return 0;
    return -1;
}

static int remount_nullfs_checked(const char *title_id, const char *src_path, int keep_existing,
                                  const char **err_reason_out) {
    if (!title_id || !src_path || !is_safe_component(title_id)) {
        if (err_reason_out) *err_reason_out = "register_args_invalid";
        return -1;
    }
    /* Not over one of the console's own apps, nor for an id that is no title id (install_guard.h). */
    {
        const char *refused = install_guard_register_id_refusal(title_id);
        if (refused) {
            if (err_reason_out) *err_reason_out = refused;
            return -1;
        }
    }
    /* A bind over /system_ex/app/<id> of a title the console installed would hide its own (#884). */
    {
        install_guard_hit_t hit;
        if (register_title_installed_by_console(title_id, &hit)) {
            if (err_reason_out) *err_reason_out = install_guard_register_reason(hit.where);
            return -1;
        }
    }
    return mount_title_nullfs(title_id, src_path, keep_existing, err_reason_out);
}

int register_remount_nullfs(const char *title_id, const char *src_path,
                           const char **err_reason_out) {
    return remount_nullfs_checked(title_id, src_path, 0, err_reason_out);
}

/* -- sqlite-backed snd0info patch + list_registered -------------------- */

/* Check whether a name looks like a PS5 title-id (9 chars, PPSA / CUSA /
 * NPXS / similar prefix). Strict enough to filter out non-title
 * directories under /user/app/ without over-filtering. */
static int looks_like_title_id(const char *name) {
    if (!name) return 0;
    size_t n = strlen(name);
    if (n != 9) return 0;
    /* 4 uppercase letters */
    for (int i = 0; i < 4; i++) {
        char c = name[i];
        if (c < 'A' || c > 'Z') return 0;
    }
    /* 5 digits */
    for (int i = 4; i < 9; i++) {
        char c = name[i];
        if (c < '0' || c > '9') return 0;
    }
    return 1;
}

/* List registered titles by scanning /user/app/ directly. This used to
 * open Sony's app.db via sqlite3, which required dlopen'ing
 * libSceSqlite.sprx -- and that dlopen hung indefinitely on firmware
 * where the library has been moved or renamed (empirically observed on
 * a 9.60 / CFI-1215A console). The filesystem scan is functionally
 * equivalent for our needs: any title we installed leaves a
 * /user/app/<id>/mount.lnk tracker, and any title Sony's XMB knows
 * about has a /user/app/<id>/ directory. So readdir + stat is enough,
 * no library init needed, no hang path. */
int list_registered_titles_json(char *out_json,
                                size_t out_cap,
                                size_t *out_written,
                                const char **err_reason_out) {
    if (!out_json || out_cap < 32) {
        if (err_reason_out) *err_reason_out = "list_buffer_too_small";
        return -1;
    }

    DIR *dir = opendir(REG_APP_BASE);
    if (!dir) {
        /* No /user/app/ means no registered titles -- return empty list
         * rather than error. Matches the sqlite behaviour where an
         * empty app.db returns 0 rows. */
        int n = snprintf(out_json, out_cap, "{\"apps\":[]}");
        if (n < 0) return -1;
        if (out_written) *out_written = (size_t)n;
        return 0;
    }

    size_t off = 0;
    int first = 1;
    int n = snprintf(out_json + off, out_cap - off, "{\"apps\":[");
    if (n < 0 || (size_t)n >= out_cap - off) {
        closedir(dir);
        if (err_reason_out) *err_reason_out = "list_json_overflow";
        return -1;
    }
    off += (size_t)n;

    struct dirent *entry;
    while ((entry = readdir(dir)) != NULL) {
        const char *tid = entry->d_name;
        if (!looks_like_title_id(tid)) continue;
        /* The helper's own home-screen tile (webui_tile.c) is not a game: the PC app's library must
         * not list it (or offer to uninstall it as one). */
        if (strcmp(tid, WEBUI_TILE_TITLE_ID) == 0) continue;

        char lnk[REG_MAX_PATH];
        char lnk_img[REG_MAX_PATH];
        char src[REG_MAX_PATH] = {0};
        int image_backed = 0;
        snprintf(lnk,     sizeof(lnk),     "%s/%s/mount.lnk",     REG_APP_BASE, tid);
        snprintf(lnk_img, sizeof(lnk_img), "%s/%s/mount_img.lnk", REG_APP_BASE, tid);
        FILE *lf = fopen(lnk, "r");
        if (lf) {
            if (fgets(src, sizeof(src), lf)) {
                size_t slen = strlen(src);
                if (slen > 0 && src[slen - 1] == '\n') src[slen - 1] = '\0';
            }
            fclose(lf);
            if (path_exists(lnk_img)) image_backed = 1;
        }

        /* Minimal JSON escape for src (paths can contain spaces, not
         * much else -- but backslash/quote protection is cheap). */
        char src_esc[REG_MAX_PATH * 2 + 2];
        /* The shared escape: it also replaces bytes that aren't UTF-8 (one such byte in a path
         * made the app refuse the whole list). */
        json_escape_into(src, src_esc, sizeof(src_esc));

        /* Resolve the human-readable title name from the game's
         * param.json/param.sfo (mount.lnk gave us its source path). Without
         * this the row's title_name was emitted as the title_id, so the
         * Library showed nine-character IDs instead of game names. Falls back
         * to the title_id when metadata can't be read (e.g. the source lives
         * inside an image that isn't mounted right now). */
        char title_name[256] = {0};
        char meta_id[64] = {0};
        if (src[0] == '\0' ||
            read_title_metadata(src, meta_id, sizeof(meta_id),
                                title_name, sizeof(title_name)) != 0) {
            title_name[0] = '\0';
        }
        const char *name_src = title_name[0] ? title_name : tid;

        /* Same minimal JSON escape as src — game titles can contain quotes
         * or backslashes (e.g. "Marvel's Spider-Man"). */
        char name_esc[sizeof(title_name) * 2 + 2];
        json_escape_into(name_src, name_esc, sizeof(name_esc));

        n = snprintf(out_json + off, out_cap - off,
                     "%s{\"title_id\":\"%s\",\"title_name\":\"%s\","
                     "\"src\":\"%s\",\"image_backed\":%s}",
                     first ? "" : ",",
                     tid, name_esc, src_esc,
                     image_backed ? "true" : "false");
        if (n < 0 || (size_t)n >= out_cap - off) {
            closedir(dir);
            if (err_reason_out) *err_reason_out = "list_json_overflow";
            return -1;
        }
        off += (size_t)n;
        first = 0;
    }
    closedir(dir);

    n = snprintf(out_json + off, out_cap - off, "]}");
    if (n < 0 || (size_t)n >= out_cap - off) {
        if (err_reason_out) *err_reason_out = "list_json_overflow";
        return -1;
    }
    off += (size_t)n;
    if (out_written) *out_written = off;
    return 0;
}

/* -- Titles the console's installer owns (#884) ------------------------- */

#define REG_GUARD_MAX_VOLUMES 16

/* Whether `title_id` is installed by the console's own installer on any storage (see
 * install_guard.h): an app.pkg on the internal drive, on M.2, on USB extended storage or on any
 * other /mnt/ext<N> the mount table shows, or appinfo.db recording a package location for it
 * while it has no tracker of ours. Read-only: stat() and one read-only SQLite query. Logged, so a
 * bug report shows why a register was refused. */
int register_title_installed_by_console(const char *title_id, install_guard_hit_t *hit) {
    install_guard_hit_t local;
    if (!hit) hit = &local;
    char vols[REG_GUARD_MAX_VOLUMES][32]; /* /mnt/ext<N>: short; kept small for the mgmt threads' stacks */
    const char *extra[REG_GUARD_MAX_VOLUMES];
    int nextra = 0;
    struct statfs *mnts = NULL;
    int n = mntinfo_snapshot(&mnts);
    for (int i = 0; i < n && nextra < REG_GUARD_MAX_VOLUMES; i++) {
        if (!install_guard_is_ext_volume(mnts[i].f_mntonname) ||
            strlen(mnts[i].f_mntonname) >= sizeof vols[0])
            continue;
        snprintf(vols[nextra], sizeof vols[nextra], "%s", mnts[i].f_mntonname);
        extra[nextra] = vols[nextra];
        nextra++;
    }
    free(mnts);
    char org[512];
    int have_org = install_guard_valid_id(title_id) &&
                   content_db_appinfo_get(title_id, "_org_path", org, sizeof org) == 1;
    int found = install_guard_check("", title_id, extra, nextra, have_org ? org : NULL, hit);
    if (found)
        fprintf(stderr, "[register] %s is installed by the console (%s: %s): left alone\n", title_id,
                install_guard_word(hit->where), hit->path);
    return found;
}

/* -- Public register / unregister / launch ----------------------------- */

/* How many register / unregister / launch calls run now, start to finish: their sleeps between
 * Sony calls too, which sony_api_lock does not cover. A restart of the home screen is refused
 * while this is not 0 (home_restart.c). */
static int g_ops_in_flight;

/* Held by the folder re-bind pass (register_rebind_folder_title) for one title, and by
 * unregister_title_ex while it takes our bind and trackers off: the pass never binds again a title
 * an uninstall is taking away (#1084). Never held across a Sony call. */
static pthread_mutex_t g_folder_bind_mu = PTHREAD_MUTEX_INITIALIZER;

int register_ops_in_flight(void) { return __atomic_load_n(&g_ops_in_flight, __ATOMIC_SEQ_CST); }

static void ops_leave(int *counted) {
    (void)counted;
    (void)__atomic_sub_fetch(&g_ops_in_flight, 1, __ATOMIC_SEQ_CST);
}

/* First statement of a counted function: counts it now, and uncounts it on every way out (the
 * compiler runs ops_leave when the variable leaves scope, so no return path can forget it). */
#define OPS_IN_FLIGHT_SCOPE()                                                                \
    int ops_in_flight_scope_ __attribute__((cleanup(ops_leave), unused)) =                  \
        (int)__atomic_add_fetch(&g_ops_in_flight, 1, __ATOMIC_SEQ_CST)

static int read_link_text(const char *path, char *out, size_t cap);

/* What title `title_id` running now means for registering `src` (register_running.h). */
static register_run_t running_verdict(const char *title_id, const char *src, int writes_source) {
    char dst[REG_MAX_PATH], lnk[REG_MAX_PATH], tracked[REG_MAX_PATH] = "";
    struct statfs on;
    int n = snprintf(dst, sizeof dst, "%s/%s", REG_SYSTEM_EX_APP, title_id);
    if (n < 0 || (size_t)n >= sizeof dst || statfs(dst, &on) != 0 || strcmp(on.f_mntonname, dst) != 0)
        return REGISTER_RUN_GO;
    snprintf(lnk, sizeof lnk, "%s/%s/mount.lnk", REG_APP_BASE, title_id);
    if (!read_link_text(lnk, tracked, sizeof tracked)) tracked[0] = '\0';
    return register_running_verdict(proc_find_pid_by_title_id(title_id) > 0, on.f_mntfromname, tracked, src,
                                    writes_source);
}

int register_title_from_path(const char *src_path,
                             int patch_drm_type,
                             char *out_title_id,
                             char *out_title_name,
                             int *out_used_nullfs,
                             const char **err_reason_out) {
    OPS_IN_FLIGHT_SCOPE();
    register_module_init();
    if (!src_path || !out_title_id || !out_title_name) {
        if (err_reason_out) *err_reason_out = "register_args_invalid";
        return -1;
    }
    out_title_id[0] = '\0';
    out_title_name[0] = '\0';
    if (out_used_nullfs) *out_used_nullfs = 0;
    PLOG(PLOG_DEBUG, PLOG_INSTALL, "[register] register from %s (drm patch %d)", src_path, patch_drm_type);

    /* 0 -- resolve metadata so we have a title_id. */
    char title_id[REGISTER_MAX_TITLE_ID];
    char title_name[REGISTER_MAX_TITLE_NAME];
    if (read_title_metadata(src_path, title_id, sizeof(title_id),
                                      title_name, sizeof(title_name)) != 0) {
        if (err_reason_out) *err_reason_out = "register_metadata_missing";
        return -1;
    }
    if (!is_safe_component(title_id)) {
        if (err_reason_out) *err_reason_out = "register_title_id_unsafe";
        return -1;
    }
    /* The id is whatever the folder's own param.json says. Only a title id goes on, and never one
     * of the console's own apps (NPXS...): install_guard.h says what each did. Before ANY write. */
    {
        const char *refused = install_guard_register_id_refusal(title_id);
        if (refused) {
            fprintf(stderr, "[register] %s: title id refused (%s)\n", src_path, refused);
            if (err_reason_out) *err_reason_out = refused;
            return -1;
        }
    }

    /* 0a -- never over an install of the console's own (#884). Staging /user/app/<id> and asking
     * Sony's installer to install it rewrote the record of a game installed on M.2: the console
     * then listed it under Console Storage, with no package there, and could not start it. Checked
     * before ANY write, the DRM patch of the source included, so an older app asking gets the
     * same refusal. */
    {
        install_guard_hit_t hit;
        if (register_title_installed_by_console(title_id, &hit)) {
            if (err_reason_out) *err_reason_out = install_guard_register_reason(hit.where);
            return -1;
        }
    }

    /* 0a' -- never from under a running game: step 4 forces its bind off, and the game loses its files.
     * Before ANY write. Running from this same folder is registered already (Play registers first). */
    switch (running_verdict(title_id, src_path, patch_drm_type != 0)) {
    case REGISTER_RUN_GO: break;
    case REGISTER_RUN_ALREADY:
        fprintf(stderr, "[register] %s runs from %s: already registered, left as it is\n", title_id, src_path);
        memcpy(out_title_id, title_id, strlen(title_id) + 1);
        memcpy(out_title_name, title_name, strlen(title_name) + 1);
        if (out_used_nullfs) *out_used_nullfs = 1;
        return 0;
    case REGISTER_RUN_REFUSE:
        fprintf(stderr, "[register] %s refused: it is running from another folder\n", title_id);
        if (err_reason_out) *err_reason_out = "game_running";
        return -1;
    }

    /* 0b -- pre-validate the source has what Sony's launcher needs.
     * Doing this BEFORE the copies avoids leaving orphan state under
     * /user/app/<id>/ when the source folder is incomplete (e.g., a
     * half-extracted archive with sce_sys/ but no eboot.bin). Any of
     * these would cause mount_title_nullfs or the launcher to fail
     * later anyway -- failing early keeps the filesystem clean. */
    {
        struct stat st_probe;
        char probe[REG_MAX_PATH];
        if (stat(src_path, &st_probe) != 0 || !S_ISDIR(st_probe.st_mode)) {
            if (err_reason_out) *err_reason_out = "register_src_not_directory";
            return -1;
        }
        snprintf(probe, sizeof(probe), "%s/sce_sys", src_path);
        if (stat(probe, &st_probe) != 0 || !S_ISDIR(st_probe.st_mode)) {
            if (err_reason_out) *err_reason_out = "register_src_missing_sce_sys";
            return -1;
        }
        snprintf(probe, sizeof(probe), "%s/eboot.bin", src_path);
        if (!path_exists(probe)) {
            if (err_reason_out) *err_reason_out = "register_src_missing_eboot";
            return -1;
        }
    }

    /* 0c -- optional DRM-type patch. Runs AFTER pre-validation (so
     * we don't write to a half-extracted source) but BEFORE the
     * staging copies (so the COPY of param.json that lands in
     * /user/app/<id>/sce_sys/ is the patched one). The launcher
     * reads from the nullfs-bound source via /system_ex, so the
     * source's param.json is what actually matters at launch time
     * — but keeping the staged copy in sync prevents confusion if
     * a future codepath reads from /user/app instead. */
    if (patch_drm_type) {
        const char *drm_err = NULL;
        if (patch_drm_type_to_standard(src_path, &drm_err) != 0) {
            if (err_reason_out) {
                *err_reason_out = drm_err ? drm_err : "register_drm_patch_failed";
            }
            return -1;
        }
    }

    /* 1 -- copy sce_sys to /user/app/<title_id>/sce_sys */
    char user_app[REG_MAX_PATH];
    char user_sce_sys[REG_MAX_PATH];
    char user_appmeta[REG_MAX_PATH];
    char src_sce_sys[REG_MAX_PATH];
    snprintf(user_app,     sizeof(user_app),     "%s/%s", REG_APP_BASE, title_id);
    snprintf(user_sce_sys, sizeof(user_sce_sys), "%s/sce_sys", user_app);
    snprintf(user_appmeta, sizeof(user_appmeta), "%s/%s", REG_APPMETA_BASE, title_id);
    snprintf(src_sce_sys,  sizeof(src_sce_sys),  "%s/sce_sys", src_path);

    if (mkdir_p(user_app) != 0) {
        if (err_reason_out) *err_reason_out = "register_mkdir_user_app_failed";
        return -1;
    }
    if (copy_dir_recursive(src_sce_sys, user_sce_sys) != 0) {
        if (err_reason_out) *err_reason_out = "register_copy_sce_sys_failed";
        return -1;
    }

    /* 2 -- top-level icon0.png as a sibling of sce_sys */
    char icon_src[REG_MAX_PATH];
    char icon_dst[REG_MAX_PATH];
    snprintf(icon_src, sizeof(icon_src), "%s/icon0.png", src_sce_sys);
    snprintf(icon_dst, sizeof(icon_dst), "%s/icon0.png", user_app);
    if (path_exists(icon_src)) {
        (void)copy_file_bytes(icon_src, icon_dst);
    }

    /* 3 -- appmeta */
    if (mkdir_p(user_appmeta) != 0) {
        if (err_reason_out) *err_reason_out = "register_mkdir_appmeta_failed";
        return -1;
    }
    if (copy_sce_sys_to_appmeta(src_sce_sys, user_appmeta) != 0) {
        if (err_reason_out) *err_reason_out = "register_copy_appmeta_failed";
        return -1;
    }

    /* 4 -- nullfs bind */
    const char *mnt_err = NULL;
    if (mount_title_nullfs(title_id, src_path, 0, &mnt_err) != 0) {
        if (err_reason_out) *err_reason_out = mnt_err ? mnt_err : "register_nullfs_failed";
        return -1;
    }

    /* 5 -- tracking files. Normalise src first so the path we write
     * matches what the Library scan produces; otherwise an input like
     * "/data/homebrew/foo/" would fail the registered-by-src lookup
     * for the scan-emitted "/data/homebrew/foo".
     *
     * Failure to write mount.lnk used to be silently ignored (via
     * (void) cast). That made the Library show the title as "not
     * registered by us" even when register succeeded -- because the
     * registered-vs-external check is "does /user/app/<id>/mount.lnk
     * exist?". Roll back the nullfs bind + report the error so the
     * user knows to check filesystem permissions. */
    char src_norm[REG_MAX_PATH];
    normalise_src_path(src_path, src_norm);
    char lnk[REG_MAX_PATH];
    snprintf(lnk, sizeof(lnk), "%s/mount.lnk", user_app);
    if (write_link_file(lnk, src_norm) != 0) {
        (void)unmount_title_nullfs(title_id);
        if (err_reason_out) *err_reason_out = "register_tracking_file_write_failed";
        return -1;
    }
    /* If the source is under /mnt/ps5upload/, write mount_img.lnk too.
     * This lets the Library expose image-backed titles distinctly so
     * we can warn before unmounting the image. Best-effort: if this
     * specific write fails we continue (main mount.lnk is sufficient
     * for the Library to track us); the image_backed flag just won't
     * get set. */
    if (strncmp(src_norm, "/mnt/ps5upload/", 15) == 0) {
        char lnk_img[REG_MAX_PATH];
        snprintf(lnk_img, sizeof(lnk_img), "%s/mount_img.lnk", user_app);
        (void)write_link_file(lnk_img, src_norm);
    }

    /* 6 -- Sony installer API. The per-title call where it exists; on FW 13.x,
     * where Sony dropped that export, the install-everything-staged call
     * registers the /user/app/<id> we just staged (plus anything else left
     * staged there, which is what a user would want registered anyway). */
    if (!g_reg.app_install_title_dir && !g_reg.app_install_all) {
        if (err_reason_out) *err_reason_out = "register_install_api_unavailable";
        /* We leave the nullfs in place so the nominal tile works if
         * the user later loads it into the XMB by other means. Do
         * not roll back the staged metadata either -- it is safe to
         * re-use. */
        return -1;
    }
    /* Serialize across threads + call installer + post-call grace.
     * The mutex prevents two HTTP handlers from calling Sony's
     * installer concurrently (kernel stub deadlock on 9.60); the
     * post-sleep gives Sony's stub time to release internal locks
     * before the next caller. */
    pthread_mutex_lock(&sony_api_lock);
    /* Lazy init of Sony's installer service — there is no eager init at
     * startup (it has been observed to hang on some firmware/loader
     * combinations), so the first `sceAppInstUtilInitialize` call lives here. Sony's init is
     * idempotent so on subsequent registers this is a near no-op. */
    if (g_reg.app_inst_util_initialize) {
        (void)g_reg.app_inst_util_initialize();
    }
    start_tracef("APP_INSTALL_BEGIN %s via=%s", title_id,
                 g_reg.app_install_title_dir ? "AppInstallTitleDir" : "AppInstallAll");
    int res = g_reg.app_install_title_dir
        ? g_reg.app_install_title_dir(title_id, REG_APP_BASE "/", 0)
        : g_reg.app_install_all(NULL);
    start_tracef("APP_INSTALL_END %s rc=0x%08x", title_id, (unsigned)res);
    fprintf(stderr, "[register] %s %s rc=0x%08x\n",
            g_reg.app_install_title_dir ? "AppInstallTitleDir" : "AppInstallAll",
            title_id, (unsigned)res);
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);
    /* 0 = new install, 0x80990002 = restored (idempotent), both are success. */
    if (res != 0 && (uint32_t)res != 0x80990002u) {
        /* Roll back the nullfs bind so we don't leak a kernel resource
         * for a title the XMB can't launch (no app.db row). Staged
         * metadata under /user/app/<id>/ is intentionally kept -- a
         * retry from the same src_path will succeed idempotently and
         * those files are ready to go. */
        (void)unmount_title_nullfs(title_id);
        if (err_reason_out) *err_reason_out = "register_install_api_error";
        return -1;
    }

    /* 7 -- snd0info patch (best effort) */
    /* Populate outputs only on full success. */
    size_t tlen  = strlen(title_id);
    size_t nlen  = strlen(title_name);
    if (tlen + 1 > REGISTER_MAX_TITLE_ID || nlen + 1 > REGISTER_MAX_TITLE_NAME) {
        if (err_reason_out) *err_reason_out = "register_name_overflow";
        return -1;
    }
    memcpy(out_title_id, title_id, tlen + 1);
    memcpy(out_title_name, title_name, nlen + 1);
    if (out_used_nullfs) *out_used_nullfs = 1;
    return 0;
}

/* ShellCore authid + kernel ucred helpers — the constant, extern
 * declarations, and swap/restore logic all come from authid.h.
 * sceAppInstUtilAppUninstall is gated on the same ShellCore-authid check
 * as the install APIs (same installer subsystem), so an uninstall called
 * under the default debugger authid would be rejected on FW 9.60+ exactly
 * like InstallByPackage is. Swap for the call window, then restore. */

/* Remove the /user/appmeta/<title_id> folder register_title_from_path filled
 * (copy_sce_sys_to_appmeta), including subfolders such as changeinfo/ (#476:
 * a flat-only removal left the folder, and the app listed the game again). */
static void remove_our_appmeta(const char *title_id) {
    char dir[REG_MAX_PATH];
    int n = snprintf(dir, sizeof(dir), "%s/%s", REG_APPMETA_BASE, title_id);
    if (n <= 0 || (size_t)n >= sizeof(dir)) return;
    unregister_remove_tree(dir, 3);
}

/* Whether app.db has a row for `title_id`: 1 / 0, or -1 when app.db could not be read. */
int register_appdb_has_title(const char *title_id) {
    return content_db_has_title(title_id);
}

/* How many entries `dir` holds, "." and ".." apart (counted to 4096 at most); -1 when it cannot
 * be read. */
static long dir_entry_count(const char *dir) {
    DIR *d = opendir(dir);
    long n = 0;
    if (!d) return -1;
    for (struct dirent *e; n < 4096 && (e = readdir(d)) != NULL;) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
        n++;
    }
    closedir(d);
    return n;
}

/* Whether `title_id`'s package is on the internal drive or an extended one (any /mnt/ext<n>, as the
 * engine looks: base_package_on_disk). What this look saw of it (its size, what it takes on the
 * drive, the entries of its folder) goes into `watch`: unregister_watch_look. Reads only. */
static int package_on_a_drive(const char *title_id, unregister_watch_t *watch) {
    char dir[REG_MAX_PATH];
    char path[REG_MAX_PATH];
    for (int i = -1; i < 10; i++) {
        struct stat st;
        int n = i < 0 ? snprintf(dir, sizeof(dir), "/user/app/%s", title_id)
                      : snprintf(dir, sizeof(dir), "/mnt/ext%d/user/app/%s", i, title_id);
        if (n <= 0 || (size_t)n >= sizeof(dir)) continue;
        n = snprintf(path, sizeof(path), "%s/app.pkg", dir);
        if (n <= 0 || (size_t)n >= sizeof(path)) continue;
        if (stat(path, &st) != 0) continue;
        unregister_watch_look(watch, st.st_size > 0 ? (uint64_t)st.st_size : 0,
                              st.st_blocks > 0 ? (uint64_t)st.st_blocks : 0, dir_entry_count(dir));
        return 1;
    }
    return 0;
}

/* Whether the PC app's installed list would still show `title_id`, or the home screen still
 * draws it (see unregister_presence_t). `*unverified` is set when app.db could not be read and
 * nothing else showed the title: then it cannot be called gone. With `check_package`, a package
 * left on a drive counts too. `*seen` is what this look found, and `watch` what the looks have
 * seen of the package so far. */
static int title_still_present(const char *title_id, int check_package, unregister_presence_t *seen,
                               unregister_watch_t *watch, int *unverified) {
    unregister_presence_t p = {0};
    char path[REG_MAX_PATH];
    *unverified = 0;
    snprintf(path, sizeof(path), "%s/%s", UNREGISTER_APPMETA_ROOT, title_id);
    p.appmeta_dir = path_exists(path);
    for (size_t i = 0; i < sizeof UNREGISTER_APP_ROOTS / sizeof UNREGISTER_APP_ROOTS[0]; i++) {
        snprintf(path, sizeof(path), "%s/%s", UNREGISTER_APP_ROOTS[i], title_id);
        if (path_exists(path)) p.app_dir = 1;
    }
    if (check_package) p.package = package_on_a_drive(title_id, watch);
    if (!p.appmeta_dir) {
        /* Read whatever folders are left: the home screen draws app.db alone (#879). */
        content_db_presence_t db;
        if (content_db_title_presence(title_id, &db) == 0) {
            p.appdb_known = 1;
            p.appdb_row = db.any;
            p.appdb_icon_visible = db.icons_visible > 0;
            if (db.any)
                fprintf(stderr, "[register] %s still in app.db: %s\n", title_id, db.where);
        }
    }
    *seen = p;
    *unverified = unregister_presence_unverified(&p);
    return unregister_still_present(&p) || *unverified;
}

/* The text of a small link file (mount.lnk / mount_img.lnk), trailing newline cut. 1 when the
 * file exists (`out` may then be empty), 0 when it does not. */
static int read_link_text(const char *path, char *out, size_t cap) {
    out[0] = '\0';
    int fd = open(path, O_RDONLY);
    if (fd < 0) return 0;
    ssize_t n = read(fd, out, cap - 1);
    close(fd);
    if (n < 0) n = 0;
    out[n] = '\0';
    out[strcspn(out, "\r\n")] = '\0';
    return 1;
}

/* One title of the folder re-bind pass (folder_rebind.h, #1084): reads its trackers, decides, and
 * binds its folder again when that is what folder_rebind_decide says. `failures` is how many binds
 * of it failed since the helper started. Never calls Sony: the title is still registered, only its
 * bind is gone. The bind goes through register_remount_nullfs, so the console's own installs and
 * ids that are no title id are refused as for the tile. */
folder_rebind_action_t register_rebind_folder_title(const char *title_id, int mounter_running, int failures,
                                                    char *src_out, size_t src_cap, const char **err_out) {
    if (src_out && src_cap) src_out[0] = '\0';
    if (err_out) *err_out = NULL;
    if (!title_id || !looks_like_title_id(title_id)) return FOLDER_REBIND_NOT_OURS;

    char lnk[REG_MAX_PATH];
    char lnk_img[REG_MAX_PATH];
    char lnk_raw[REG_MAX_PATH];
    char img_text[REG_MAX_PATH];
    char src[REG_MAX_PATH];
    char dst[REG_MAX_PATH];
    snprintf(lnk, sizeof lnk, "%s/%s/mount.lnk", REG_APP_BASE, title_id);
    snprintf(lnk_img, sizeof lnk_img, "%s/%s/mount_img.lnk", REG_APP_BASE, title_id);
    snprintf(dst, sizeof dst, "%s/%s", REG_SYSTEM_EX_APP, title_id);

    pthread_mutex_lock(&g_folder_bind_mu);
    /* A register or an uninstall running now decides this title's bind itself. */
    if (register_ops_in_flight() != 0) {
        pthread_mutex_unlock(&g_folder_bind_mu);
        return FOLDER_REBIND_BUSY;
    }
    int has_lnk = read_link_text(lnk, lnk_raw, sizeof lnk_raw);
    int has_img = read_link_text(lnk_img, img_text, sizeof img_text);
    int lnk_ok = has_lnk && folder_rebind_lnk_path(lnk_raw, strlen(lnk_raw), src, sizeof src);
    if (src_out && src_cap) snprintf(src_out, src_cap, "%s", lnk_ok ? src : (has_lnk ? lnk_raw : ""));

    folder_rebind_facts_t f;
    memset(&f, 0, sizeof f);
    f.title_id = title_id;
    f.lnk = lnk_ok ? src : NULL;
    f.img = has_img ? img_text : NULL;
    f.tile_id = WEBUI_TILE_TITLE_ID;
    f.mounter_running = mounter_running;
    f.failures = failures;
    if (lnk_ok) {
        struct statfs on;
        f.attached = statfs(dst, &on) == 0 && strcmp(on.f_mntonname, dst) == 0;
        struct stat st;
        char eboot[REG_MAX_PATH];
        int en = snprintf(eboot, sizeof eboot, "%s/eboot.bin", src);
        f.source_ready = stat(src, &st) == 0 && S_ISDIR(st.st_mode) && en > 0 &&
                         (size_t)en < sizeof eboot && path_exists(eboot);
    }
    folder_rebind_action_t a = folder_rebind_decide(&f);
    if (a == FOLDER_REBIND_DO) {
        start_tracef("FOLDER_REBIND_BEGIN %s", title_id);
        const char *err = NULL;
        /* Never over a mount that appeared since the check (a mount payload's): #1184. */
        a = remount_nullfs_checked(title_id, src, 1, &err) == 0 ? FOLDER_REBIND_DONE : FOLDER_REBIND_FAILED;
        start_tracef("FOLDER_REBIND_END %s %s%s%s", title_id, folder_rebind_action_name(a),
                     err ? " " : "", err ? err : "");
        if (err_out) *err_out = err;
    }
    pthread_mutex_unlock(&g_folder_bind_mu);
    return a;
}

int unregister_title(const char *title_id, const char **err_reason_out,
                     unregister_outcome_t *out) {
    return unregister_title_ex(title_id, 0, err_reason_out, out);
}

/* sceAppInstUtilAppUnInstall in its window (the locks and the ShellCore authid); Sony's code. With
 * `repeat`, again while Sony reports removing something. */
static int sony_uninstall(const char *title_id, int repeat) {
    pid_t mypid = getpid();
    pthread_mutex_lock(&sony_api_lock);
    /* 2.x kernel-RW-unify fix: the authid swap was previously done OUTSIDE
     * sony_api_lock (save+swap before the lock, restore after the unlock),
     * so it raced bgft.c's under-lock swaps and shellui/ptrace sensor-read
     * swaps on the shared global kernel-RW window + process-global authid —
     * a kernel-panic / stuck-authid hazard. Move the whole swap window
     * inside sony_api_lock and hold kernel_rw_lock across it (innermost,
     * taken after sony_api_lock) so it is mutually exclusive with every
     * other kernel-RW swap. */
    pthread_mutex_lock(&kernel_rw_lock);
    uint64_t saved = kernel_get_ucred_authid(mypid);
    if (saved != 0) {
        (void)kernel_set_ucred_authid(mypid, PS5_SHELLCORE_AUTHID);
    }
    int unrc = g_reg.app_uninstall(title_id, NULL, NULL);
    /* FW 13.x: a register through sceAppInstUtilAppInstallAll leaves two
     * install records (measured on a 13.60 Pro: install times 2.2 s
     * apart), and one uninstall removes one of them — the title leaves
     * the list but its app.db rows stay behind. Repeat while Sony still
     * reports removing something; the extra call on a gone title just
     * fails. Only where AppInstallAll is the register path. */
    if (unrc == 0 && repeat) {
        for (int again = 0; again < 2; again++) {
            usleep(SONY_API_POST_SLEEP_US);
            if (g_reg.app_uninstall(title_id, NULL, NULL) != 0) break;
        }
    }
    /* Restore the prior authid with retry-and-verify (3 attempts),
     * matching authid.h's ps5_authid_release(). A single unverified
     * set could silently fail and leave this pid holding the ShellCore
     * authid — and a non-ShellCore pid carrying ShellCore authid is the
     * exact kernel-watchdog hazard documented in main.c. The loop is
     * inlined here (not calling ps5_authid_release) because the swap
     * window must stay inside kernel_rw_lock. */
    if (saved != 0) {
        for (int attempt = 0; attempt < 3; attempt++) {
            (void)kernel_set_ucred_authid(mypid, saved);
            if (kernel_get_ucred_authid(mypid) == saved) break;
        }
    }
    pthread_mutex_unlock(&kernel_rw_lock);
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);
    return unrc;
}

int unregister_title_ex(const char *title_id, int registration_only, const char **err_reason_out,
                        unregister_outcome_t *out) {
    OPS_IN_FLIGHT_SCOPE();
    register_module_init();
    unregister_outcome_t local = {0};
    if (!out) out = &local;
    memset(out, 0, sizeof(*out));
    PLOG(PLOG_DEBUG, PLOG_INSTALL, "[register] unregister %s%s", title_id ? title_id : "(none)",
         registration_only ? " (registration only)" : "");
    if (!title_id || !is_safe_component(title_id)) {
        if (err_reason_out) *err_reason_out = "unregister_title_id_invalid";
        return -1;
    }
    /* #884: a folder or image row taking "its" registration off must not uninstall the console's
     * own install of the same title id (Sony's uninstall removes the real game, M.2 copies
     * included). Asked by the app's folder and image rows; the game page's Uninstall of a package
     * install does not ask, and older apps do not either. */
    if (registration_only) {
        install_guard_hit_t hit;
        if (register_title_installed_by_console(title_id, &hit)) {
            if (err_reason_out) *err_reason_out = install_guard_unregister_reason(hit.where);
            return -1;
        }
    }
    /* Distinguish OUR nullfs registrations from Sony-managed installs.
     * A title we registered via register_title_from_path() has a
     * /user/app/<id>/mount.lnk tracking file and a nullfs bound at
     * /system_ex/app/<id>/. A title installed through Sony's installer
     * (sceAppInstUtilAppInstallPkg / InstallByPackage — e.g. a staged
     * fakepkg, including NPXS system pkgs) has NEITHER: Sony owns the
     * mount and the app.db row.
     *
     * 2.20.2-fix: only force-unmount /system_ex/app/<id>/ when WE put a
     * nullfs there. Blindly unmount()ing that path for a Sony-managed
     * install would, in the worst case, MNT_FORCE rip out live system
     * content the console is still using (the path is a real Sony mount,
     * not our nullfs). For Sony-managed installs we skip straight to
     * sceAppInstUtilAppUninstall below, which is exactly what Settings →
     * Uninstall does and lets Sony tear down its own mount + app.db row. */
    char lnk[REG_MAX_PATH];
    char lnk_img[REG_MAX_PATH];
    snprintf(lnk,     sizeof(lnk),     "%s/%s/mount.lnk",     REG_APP_BASE, title_id);
    snprintf(lnk_img, sizeof(lnk_img), "%s/%s/mount_img.lnk", REG_APP_BASE, title_id);
    /* #879: ShadowMount+ writes the same mount.lnk. Its image titles are its own: their bind is
     * the top of a mount stack it manages, and taking it and the links away behind its back
     * only makes it register the title again on its next scan. Those are left to it. */
    char lnk_text[REG_MAX_PATH];
    char img_text[REG_MAX_PATH];
    int has_lnk = read_link_text(lnk, lnk_text, sizeof lnk_text);
    int has_img = read_link_text(lnk_img, img_text, sizeof img_text);
    unregister_tracker_t owner =
        unregister_tracker_owner(has_lnk ? lnk_text : NULL, has_img ? img_text : NULL);
    int ours = owner == UNREGISTER_TRACKER_OURS;
    out->ours = ours;
    if (owner == UNREGISTER_TRACKER_SMP) {
        out->smp = 1;
        snprintf(out->smp_image, sizeof out->smp_image, "%s", has_img ? img_text : "");
        fprintf(stderr, "[register] unregister %s: ShadowMount+ title (%s), its mounts left to it\n",
                title_id, has_img && img_text[0] ? img_text : lnk_text);
    }

    if (ours) {
        pthread_mutex_lock(&g_folder_bind_mu);
        /* Nullfs unmount first. This is the teardown that matters most --
         * leaving a stale nullfs bound to /system_ex/app/<id>/ points
         * the XMB launcher at a frozen snapshot whose underlying file
         * may have been deleted. */
        if (unmount_title_nullfs(title_id) != 0) {
            pthread_mutex_unlock(&g_folder_bind_mu);
            if (err_reason_out) *err_reason_out = "unregister_unmount_failed";
            return -1;
        }
        /* Best-effort: remove the tracking link files. The staged
         * metadata under /user/app/<title_id>/ stays -- Sony's installer
         * may still need it, and removing it is what Uninstall from
         * Settings does. */
        (void)unlink(lnk);
        (void)unlink(lnk_img);
        pthread_mutex_unlock(&g_folder_bind_mu);
    }

    /* If Sony's AppUninstall is available, clear the XMB tile too.
     * Failure here is NOT fatal -- the nullfs is already gone, so the
     * user gets a dead tile rather than a launchable broken one.
     *
     * Same serialization + grace period as install. Sony's uninstall
     * stub shares implementation internals with install (they touch
     * the same app.db row), so the same kernel-lock concerns apply. */
    if (g_reg.app_uninstall) {
        /* Signature is (title_id, p1, p2). The trailing out-params
         * accept NULL — the call only needs the title_id and
         * returns successfully when the title exists.
         *
         * 2.20.2-fix: swap to ShellCore authid for the call (same gate
         * as install — see PS5_SHELLCORE_AUTHID in authid.h). Without it, uninstall
         * of a Sony-managed install is rejected on FW 9.60+ and the tile
         * lingers. Best-effort restore; failure to restore is non-fatal
         * (the next Sony call re-swaps as needed). */
        int unrc = sony_uninstall(title_id, !g_reg.app_install_title_dir);
        out->api_called = 1;
        out->sony_rc = (uint32_t)unrc;
        if (unrc != 0) {
            /* The title can survive in Settings -> Storage: `out` carries the
             * code so the caller reports a refusal instead of success (#476). */
            fprintf(stderr,
                    "[register] sceAppInstUtilAppUninstall(%s) rc=0x%08X (refused)\n",
                    title_id, (unsigned)unrc);
        }
    }
    /* Our registration copied sce_sys into /user/appmeta/<id>; Sony's
     * uninstall does not know about that copy, and the app lists every
     * appmeta folder as installed -- so an uninstalled folder game kept
     * showing up. Our teardown is done whatever Sony said, so the copy
     * goes too (#476 review). */
    if (ours) remove_our_appmeta(title_id);
    /* Judge by what the PC app would still list; Sony's code alone proves nothing. */
    {
        /* Sony's uninstall removed every title on the Phat (FW 13.60) before it returned, but a
         * large game took minutes on FW 9.60 (BGFT DeleteTask), so give it a bounded while (how
         * long: unregister_wait_on). No lock is held meanwhile: Sony's and the bind lock were given
         * back above. */
        const int check_package = unregister_checks_package(out);
        /* Registering goes through AppInstallAll on this firmware: the per-title call is not
         * exported, and this one is. Only there is Sony asked a second time (unregister_ask_again). */
        const int install_all = !g_reg.app_install_title_dir && g_reg.app_install_all != NULL;
        unregister_presence_t seen = {0};
        unregister_watch_t watch = {0};
        struct timespec t0, now;
        clock_gettime(CLOCK_MONOTONIC, &t0);
        out->still_present = title_still_present(title_id, check_package, &seen, &watch, &out->unverified);
        int looks = 0, asked = 1;
        long long waited = 0;
        unregister_ask_t why = UNREGISTER_ASK_NOT_WATCHED;
        for (;; looks++) {
            clock_gettime(CLOCK_MONOTONIC, &now);
            waited = (long long)(now.tv_sec - t0.tv_sec) * 1000 + (now.tv_nsec - t0.tv_nsec) / 1000000;
            /* the rule's answer at every look, for the log; it is acted on from the sixth */
            why = unregister_ask_why(out, seen.package, asked, install_all, seen.appdb_known && seen.appdb_row, &watch);
            if (looks >= UNREGISTER_ASK_AGAIN_LOOKS && why == UNREGISTER_ASK_YES) {
                asked++;
                /* before the call, so the log has it whatever the call does */
                fprintf(stderr, "[register] uninstall %s: its package is still there, asking once more\n", title_id);
                (void)sony_uninstall(title_id, 0);
            }
            if (!unregister_wait_on(out, seen.package, looks, waited)) break;
            usleep(UNREGISTER_SETTLE_STEP_MS * 1000u);
            out->still_present = title_still_present(title_id, check_package, &seen, &watch, &out->unverified);
        }
        /* One line for a bug report: whether Sony was asked twice and why not, and what was seen.
         * For a title of ours that Sony was asked about; no other is ever asked twice. */
        if (out->ours && out->api_called) {
            char line[400];
            unregister_ask_line(line, sizeof line, title_id, asked, why, &seen, check_package, looks + 1, waited);
            fprintf(stderr, "%s\n", line);
        }
        /* ... and for a ShadowMount+ title: what is reported of it, its package included. */
        if (out->smp)
            fprintf(stderr, "[register] uninstall %s: a ShadowMount+ title, reported %s (package %s, app.db row %s); "
                            "its mounts and links were left to it\n",
                    title_id, out->still_present ? "still on the console" : "gone",
                    seen.package ? "still on a drive" : "not on a drive",
                    !seen.appdb_known ? "not read" : seen.appdb_row ? "there" : "gone");
        if (out->still_present) {
            fprintf(stderr, "[register] uninstall %s: %s after rc=0x%08X%s\n", title_id,
                    seen.package ? "its package is still on a drive" : "still listed", (unsigned)out->sony_rc,
                    seen.package && watch.going ? " (it was getting smaller: Sony is still removing it)" : "");
        }
    }
    return 0;
}

int uninstall_patch_available(void) {
    register_module_init();
    return g_reg.app_uninstall_pat != NULL;
}

/* Removes the installed update of `title_id` through Sony (console clean-up). Same window as the
 * uninstall in unregister_title: sony_api_lock, then kernel_rw_lock around a ShellCore authid swap
 * (the installer's gate), the call, the verified restore and the post-call grace. Sony's removal is
 * asynchronous like every install: rc 0 means accepted, and the caller watches /user/patch/<id>. */
int uninstall_patch(const char *title_id, uint32_t *rc_out) {
    register_module_init();
    if (rc_out) *rc_out = 0;
    if (!title_id || !is_safe_component(title_id)) return -1;
    if (!g_reg.app_uninstall_pat) return -2;
    pid_t mypid = getpid();
    pthread_mutex_lock(&sony_api_lock);
    if (g_reg.app_inst_util_initialize) (void)g_reg.app_inst_util_initialize();
    pthread_mutex_lock(&kernel_rw_lock);
    uint64_t saved = kernel_get_ucred_authid(mypid);
    if (saved != 0) (void)kernel_set_ucred_authid(mypid, PS5_SHELLCORE_AUTHID);
    fprintf(stderr, "[register] -> sceAppInstUtilAppUnInstallPat(%s)\n", title_id);
    int rc = g_reg.app_uninstall_pat(title_id);
    if (saved != 0) {
        for (int attempt = 0; attempt < 3; attempt++) {
            (void)kernel_set_ucred_authid(mypid, saved);
            if (kernel_get_ucred_authid(mypid) == saved) break;
        }
    }
    pthread_mutex_unlock(&kernel_rw_lock);
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);
    fprintf(stderr, "[register] sceAppInstUtilAppUnInstallPat(%s) rc=0x%08X\n", title_id, (unsigned)rc);
    if (rc_out) *rc_out = (uint32_t)rc;
    return rc == 0 ? 0 : -3;
}

int uninstall_addcont_available(void) {
    register_module_init();
    return g_reg.app_uninstall_addcont != NULL;
}

/* One add-on removal, shared by the caller and the worker that makes the Sony call. Whoever lets
 * go of it last frees it: the caller stops waiting after UNINSTALL_ADDCONT_WAIT_SEC, and a call
 * that never returns must not leave the caller's mgmt thread stuck with it. */
#define UNINSTALL_ADDCONT_WAIT_SEC 20
typedef struct {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int refs;
    int done;
    int rc;
    char title_id[16];
    char label[40];
} addcont_call_t;

static void addcont_call_release(addcont_call_t *c) {
    pthread_mutex_lock(&c->mu);
    int last = --c->refs == 0;
    pthread_mutex_unlock(&c->mu);
    if (last) {
        pthread_cond_destroy(&c->cv);
        pthread_mutex_destroy(&c->mu);
        free(c);
    }
}

/* The same window as uninstall_patch: sony_api_lock, then kernel_rw_lock around a ShellCore authid
 * swap (the installer's gate), the call, the verified restore and the post-call grace. */
static void *addcont_call_worker(void *arg) {
    addcont_call_t *c = arg;
    pid_t mypid = getpid();
    pthread_mutex_lock(&sony_api_lock);
    if (g_reg.app_inst_util_initialize) (void)g_reg.app_inst_util_initialize();
    pthread_mutex_lock(&kernel_rw_lock);
    uint64_t saved = kernel_get_ucred_authid(mypid);
    if (saved != 0) (void)kernel_set_ucred_authid(mypid, PS5_SHELLCORE_AUTHID);
    fprintf(stderr, "[register] -> sceAppInstUtilAppUnInstallAddcont(%s, %s)\n", c->title_id, c->label);
    int rc = g_reg.app_uninstall_addcont(c->title_id, c->label);
    if (saved != 0) {
        for (int attempt = 0; attempt < 3; attempt++) {
            (void)kernel_set_ucred_authid(mypid, saved);
            if (kernel_get_ucred_authid(mypid) == saved) break;
        }
    }
    pthread_mutex_unlock(&kernel_rw_lock);
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);
    fprintf(stderr, "[register] sceAppInstUtilAppUnInstallAddcont(%s, %s) rc=0x%08X\n", c->title_id,
            c->label, (unsigned)rc);
    pthread_mutex_lock(&c->mu);
    c->rc = rc;
    c->done = 1;
    pthread_cond_signal(&c->cv);
    pthread_mutex_unlock(&c->mu);
    addcont_call_release(c);
    return NULL;
}

/* Removes one installed add-on of `title_id` (`label`: the folder under /user/addcont/<title_id>,
 * the end of its content id) through Sony, on a worker thread: the call can hang, so the caller
 * waits at most UNINSTALL_ADDCONT_WAIT_SEC (-4; the worker finishes, and lets go of the locks, on
 * its own). rc 0 means accepted; the caller watches the folder go. */
int uninstall_addcont(const char *title_id, const char *label, uint32_t *rc_out) {
    register_module_init();
    if (rc_out) *rc_out = 0;
    if (!title_id || !is_safe_component(title_id) || !label || !is_safe_component(label)) return -1;
    if (strlen(title_id) >= sizeof(((addcont_call_t *)0)->title_id) ||
        strlen(label) >= sizeof(((addcont_call_t *)0)->label))
        return -1;
    if (!g_reg.app_uninstall_addcont) return -2;
    addcont_call_t *c = calloc(1, sizeof *c);
    if (!c) return -3;
    pthread_mutex_init(&c->mu, NULL);
    pthread_cond_init(&c->cv, NULL);
    c->refs = 2;
    snprintf(c->title_id, sizeof c->title_id, "%s", title_id);
    snprintf(c->label, sizeof c->label, "%s", label);
    pthread_t th;
    if (pthread_create(&th, NULL, addcont_call_worker, c) != 0) {
        c->refs = 1;
        addcont_call_release(c);
        return -3;
    }
    pthread_detach(th);
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec += UNINSTALL_ADDCONT_WAIT_SEC;
    pthread_mutex_lock(&c->mu);
    while (!c->done) {
        if (pthread_cond_timedwait(&c->cv, &c->mu, &until) != 0 && !c->done) break;
    }
    int done = c->done, rc = c->rc;
    pthread_mutex_unlock(&c->mu);
    addcont_call_release(c);
    if (!done) {
        fprintf(stderr, "[register] sceAppInstUtilAppUnInstallAddcont(%s, %s): no answer in %d s\n",
                title_id, label, UNINSTALL_ADDCONT_WAIT_SEC);
        return -4;
    }
    if (rc_out) *rc_out = (uint32_t)rc;
    return rc == 0 ? 0 : -3;
}

/* Opens the PS5's built-in web browser (NPXS20001) via
 * sceSystemServiceLaunchApp. Exposed for the APP_LAUNCH_BROWSER frame.
 *
 * Holds the same serialization mutex + post-call grace period as the
 * other Sony-API entry points. The file-level comment on
 * `sony_api_lock` covers the rationale: `sceSystemServiceLaunchApp`
 * shares kernel-stub internals with `sceLncUtilLaunchApp` (which is
 * why `launch_title` uses it as a fallback strategy), so a browser
 * launch concurrent with a register/launch/uninstall on another
 * thread can deadlock the same way. Pre-2.2.61 this entry point
 * skipped the mutex entirely. */
/* The SetAppFocus / SetControllerFocus layer that used to live here is gone.
 * Both calls returned 0 and changed nothing — from our process and from
 * ShellUI's stack alike — while each one cost a ptrace attach to SceShellUI,
 * the process that owns the whole UI. What actually raises a title is a launch
 * request against it once it has settled, which the already-running branch of
 * launch_title does on the caller's own thread when someone presses Play. */


/* Did the launch we just asked for actually start the title?
 *
 * Sony's launch entry points do not reliably report success: a call can
 * return non-zero while the app is already being brought up. The fallback
 * ladder below took that at face value and fired the NEXT strategy at a title
 * that was already starting — and the shell reacts to a second launch request
 * for a starting app by pushing it to the background. That is the reported
 * "game opens then immediately minimises, and I have to open it again on the
 * PS5" behaviour.
 *
 * So between strategies we ask the system instead of trusting the return
 * code. The app takes a moment to appear in the process table, hence the
 * bounded poll rather than a single check.
 *
 * Deliberately conservative: on any doubt this returns 0 and the ladder
 * proceeds, which is the pre-existing behaviour. It only ever SUPPRESSES a
 * redundant second launch, never suppresses a real one. */
#define LAUNCH_CONFIRM_TOTAL_US   3000000u
#define LAUNCH_CONFIRM_INTERVAL_US 250000u

static int launch_took_effect(const char *title_id) {
    if (!title_id || !title_id[0]) return 0;
    unsigned waited = 0;
    while (waited < LAUNCH_CONFIRM_TOTAL_US) {
        if (proc_find_pid_by_title_id(title_id) > 0) return 1;
        usleep(LAUNCH_CONFIRM_INTERVAL_US);
        waited += LAUNCH_CONFIRM_INTERVAL_US;
    }
    return 0;
}

int register_browser_launch(void) {
    register_module_init();
    if (!g_reg.launch_app_sys) return -1;
    pthread_mutex_lock(&sony_api_lock);
    int rc = g_reg.launch_app_sys("NPXS20001", NULL, NULL);
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);
    /* >= 0 is success: sceSystemServiceLaunchApp returns the new APP ID, not
     * zero. This site had the same `rc == 0` mistake that made game launches
     * report failure for a launch that had in fact succeeded — here it meant
     * a browser that opened fine was reported as "couldn't launch". Negative
     * is the only failure. See launch_sys_ok. */
    return (rc >= 0) ? 0 : -1;
}

/* Forward declaration of the SceShellUI RPC layer. Defined in
 * shellui_rpc.c; uses the ptrace remote-call mechanism in
 * ptrace_remote.c. We call into ShellUI for launch because
 * Sony's launcher does a caller-pid check that only ShellUI
 * satisfies. */
/* shellui_rpc API — declarations come from shellui_rpc.h. */

/* Sony's launch context for sceSystemServiceLaunchApp.
 *
 * NOT packed, and check_flag is 32-bit — this is the layout the launcher
 * actually expects (sizeof == 32 with the padding after app_opt). The
 * ptrace path's `lnc_app_param` below is packed with a 64-bit check_flag
 * (sizeof == 28) and therefore does NOT match; do not unify the two by
 * copying that one, and do not "tidy" this into a packed struct. Getting a
 * Sony struct layout subtly wrong is a mistake this codebase has already
 * made once by trusting an SDK sample. Layout cross-checked against
 * elf-arsenal src/ps5/sys.c, which launches titles this way in production. */
typedef struct app_launch_ctx {
    uint32_t structsize;
    uint32_t user_id;
    uint32_t app_opt;
    uint64_t crash_report;
    uint32_t check_flag;
} app_launch_ctx_t;

/* Launch a title IN-PROCESS via sceSystemServiceLaunchApp — no ptrace.
 *
 * This is the primary launch path, and the reason is measured, not
 * theoretical. The ptrace route runs sceLncUtilLaunchApp on SceShellUI's
 * hijacked stack; on FW 9.60 that made ShellUI restart ~20 seconds later,
 * and the fresh instance takes the screen — so a game would come up, run
 * for ~20s, and drop back to the dashboard on its own. Control runs
 * isolated it precisely:
 *
 *   no ptrace at all (60s)                        -> ShellUI stable
 *   ptrace attach + SENSOR call + detach (75s)    -> ShellUI stable
 *   ptrace attach + LAUNCH call + detach          -> ShellUI restarts ~20s
 *   launched from the console UI (100s+)          -> never dropped
 *
 * i.e. the ptrace machinery is fine; invoking Sony's launcher through it is
 * what breaks ShellUI. Re-raising afterwards does not help — it just runs
 * the same call again and restarts ShellUI again.
 *
 * Returns the launcher's rc (0 == accepted), or -1 if the symbol is absent
 * so the caller can fall back to the ptrace path on a firmware that needs
 * it. */
static int launch_via_system_service(const char *title_id, int fg_user) {
    app_launch_ctx_t ctx;
    const char *argv[1];
    int have_ctx = 0;
    int rc;

    if (!g_reg.launch_app_sys) return -1;

    memset(&ctx, 0, sizeof ctx);
    /* A ctx is only valid with a real foreground user; 0/-1 mean "nobody
     * signed in", and passing that is worse than passing no ctx at all. */
    if (fg_user > 0 && (uint32_t)fg_user != 0xFFFFFFFFu) {
        ctx.structsize = (uint32_t)sizeof(ctx);
        ctx.user_id = (uint32_t)fg_user;
        have_ctx = 1;
    }
    argv[0] = NULL;

    /* Serialized like every other Sony API call here: concurrent
     * sceUserService/launcher calls take the host process down. */
    pthread_mutex_lock(&sony_api_lock);
    rc = g_reg.launch_app_sys(title_id, argv, have_ctx ? (void *)&ctx : NULL);
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);

    fprintf(stderr,
            "[payload2] launch %s: sceSystemServiceLaunchApp rc=0x%x "
            "(ctx=%s user=%d)\n",
            title_id, (unsigned)rc, have_ctx ? "yes" : "no", fg_user);
    return rc;
}

/* sceSystemServiceLaunchApp returns the new APP ID on success, not 0.
 *
 * This matters far more than a normal return-code detail, because the caller
 * runs a fallback ladder: reading a successful launch as a failure does not
 * just log the wrong thing, it fires a SECOND launch through the ptrace path
 * — and that second launch is what restarts SceShellUI and drops the game to
 * the dashboard ~20s later. Observed directly: rc came back 0xe018 and the
 * game was live with app id 57368 (== 0xe018).
 *
 * Negative is the only failure. Matches elf-arsenal src/ps5/sys.c, which
 * treats `err < 0` as the sole error case. */
static inline int launch_sys_ok(int rc) { return rc >= 0; }

/* A foreground user id we can launch for. 0 and -1 (0xFFFFFFFF) both mean
 * "nobody signed in" to Sony's user service. */
static inline int fg_user_is_real(int u) {
    return u > 0 && (uint32_t)u != 0xFFFFFFFFu;
}

/* One serialized sceUserServiceGetForegroundUser read; -1 on failure (on a
 * non-zero return the out-param is undefined, so it is never trusted). */
static int launch_read_fg_user(void) {
    int fg_user = -1;
    if (!g_reg.user_service_get_foreground_user) return -1;
    pthread_mutex_lock(&sony_api_lock);
    int probe = -1;
    if (g_reg.user_service_get_foreground_user(&probe) == 0) fg_user = probe;
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);
    return fg_user;
}

/* Right after boot (and for a moment after sign-in) the user service reports
 * no foreground user even though one is about to exist. Before concluding
 * "nobody is signed in", ask again a few times. Each read takes and releases
 * sony_api_lock on its own; the sleeps happen with the lock released so other
 * Sony callers are not starved. Bounded: ~4 s worst case, only on the
 * no-user path. */
#define LAUNCH_FG_USER_POLLS    8
#define LAUNCH_FG_USER_POLL_US  500000u

static int launch_wait_for_fg_user(const char *title_id) {
    int fg_user = -1;
    for (int i = 0; i < LAUNCH_FG_USER_POLLS; i++) {
        usleep(LAUNCH_FG_USER_POLL_US);
        fg_user = launch_read_fg_user();
        if (fg_user_is_real(fg_user)) {
            fprintf(stderr,
                    "[payload2] launch %s: foreground user=%d after %d re-ask(s)\n",
                    title_id, fg_user, i + 1);
            return fg_user;
        }
    }
    fprintf(stderr,
            "[payload2] launch %s: still no foreground user after %d re-asks "
            "(last=%d)\n", title_id, LAUNCH_FG_USER_POLLS, fg_user);
    return fg_user;
}

int launch_title(const char *title_id, const char **err_reason_out,
                 char *reason_buf, size_t reason_cap) {
    OPS_IN_FLIGHT_SCOPE();
    register_module_init();
    if (!title_id || !is_safe_component(title_id)) {
        if (err_reason_out) *err_reason_out = "launch_title_id_invalid";
        return -1;
    }

    /* Eager service init + foreground-user fetch BEFORE either path.
     *
     * Pre-2.2.32 these calls only ran in the in-process fallback —
     * which meant the first launch attempt after a fresh register
     * went through the ShellUI RPC path with possibly-uninitialized
     * UserService/LncUtil state on our side, and the launch param
     * block was built with a transient `user_id=0` returned by
     * remote_get_foreground_user. Sony's launcher rejected with
     * 0x8094000F ("no foreground user set") and the user had to
     * click Launch a second time, by which point either:
     *   (a) Sony's launcher internal state had finished settling
     *       after the register-driven app.db update, or
     *   (b) the in-process fallback had since run init explicitly.
     * That's the "first time fails, second time works" pattern that
     * users reported on FW 9.60.
     *
     * Moving the init + fg_user fetch up here ensures:
     *   - sceUserServiceInitialize + sceLncUtilInitialize are warm
     *     before the first ShellUI RPC fires, regardless of which
     *     path we end up taking.
     *   - We have a known-good fg_user to pass to the ShellUI RPC,
     *     bypassing the unreliable remote query on first launch.
     *
     * Init functions are documented as idempotent — calling them on
     * every launch is a few microseconds of overhead. */
    /* SERIALIZED under sony_api_lock, like every other Sony call here.
     *
     * These three ran unlocked, and a raced sceUserServiceGetForegroundUser
     * returns -1 ("no user") even when a user IS signed in. That -1 then
     * cascades: launch_via_system_service refuses to build a ctx without a
     * real user, Sony's launcher rejects the ctx-less call with 0x80940005,
     * and the fallback ladder starts the title in a state the shell will not
     * put on screen. Observed exactly that on FW 9.60 — the process ran with
     * ~75s of CPU while the dashboard stayed up, and /api/ps5/users/list
     * (which DOES serialize) reported the user correctly at the same moment.
     *
     * Unserialized sceUserService calls are also a documented way to take the
     * host process down, so the lock is required regardless of the -1.
     *
     * Scoped tight: launch_via_system_service and the fallback ladder take
     * this same non-recursive lock themselves, so it must be released here. */
    int fg_user = -1;
    pthread_mutex_lock(&sony_api_lock);
    if (g_reg.user_service_initialize) {
        (void)g_reg.user_service_initialize(NULL);
    }
    if (g_reg.lnc_util_initialize) {
        (void)g_reg.lnc_util_initialize();
    }
    if (g_reg.user_service_get_foreground_user) {
        int probe = -1;
        /* Honour the return code: on failure the out-param is undefined, and
         * treating whatever it holds as a user id is how a bogus id reaches
         * Sony's launcher. */
        if (g_reg.user_service_get_foreground_user(&probe) == 0) {
            fg_user = probe;
        }
    }
    pthread_mutex_unlock(&sony_api_lock);
    fprintf(stderr, "[payload2] launch %s: foreground user=%d\n",
            title_id, fg_user);
    /* fg_user may still be 0/-1 if nobody is signed in, or right after
     * boot before the user service settles. The no-user gate below (after
     * the already-running branch) re-asks briefly and then refuses to use
     * the ShellUI route, returning launch_no_user instead. */

    /* Primary path: route the call through SceShellUI via ptrace.
     * Sony's launcher accepts the call when getpid() inside the
     * stub matches ShellUI, which our ptrace remote-call provides
     * by running the call on ShellUI's stack. Init is idempotent:
     * the first call latches the resolved addresses, subsequent
     * calls become no-ops.
     *
     * shellui_rpc_launch_app returns:
     *   0   — Sony's launcher accepted the call (success).
     *   >0  — Sony's launcher returned a real error code (title
     *         not registered, no foreground user, etc.). We
     *         report it directly rather than falling through to
     *         the in-process call which would just produce a
     *         less informative error.
     *   -2  — soft-success: the call was DISPATCHED into ShellUI
     *         (pt_continue returned cleanly, the function ran)
     *         but the post-call cleanup hit a race because the
     *         launcher's behaviour signalled ShellUI in a way
     *         that broke our waitpid. The game most likely
     *         launched. Treat as success — falling through to
     *         in-process strategies would race a running launch
     *         and produce a misleading "all strategies failed"
     *         error to the user even though the game is on screen.
     *   -1  — pre-dispatch machinery failure (couldn't attach to
     *         ShellUI, mmap scratch failed). Function never ran.
     *         Fall through to the in-process direct calls — those
     *         won't work on firmwares enforcing the caller-pid
     *         check, but they're the only fallback we have.
     *
     * Auto-retry on rc>0: certain Sony error codes are transient
     * (the launcher's title cache hasn't picked up our register
     * yet, or the foreground user state was momentarily stale). One
     * 250ms-delay retry catches those without the user having to
     * click Launch a second time. We retry on any positive code,
     * not a specific one, because Sony's launcher reuses error
     * code values across firmware revisions and a tighter filter
     * would silently break on next FW. */
    /* Already running? Then this is "bring it to the front", not "start it".
     * Exactly ONE launch request is the right action; the retry ladder below
     * would send a second, and a second request against a live title is what
     * makes the shell background it. Users hit this by pressing Play on a
     * game that was already up (or that a previous Play had started without
     * the UI noticing) and then having to re-open it on the console. */
    if (proc_find_pid_by_title_id(title_id) > 0) {
        fprintf(stderr,
                "[payload2] launch %s: already running — foregrounding "
                "instead of re-launching\n",
                title_id);
        /* In-process first — the ptrace route restarts ShellUI, which then
         * grabs the screen and backgrounds the very game we were asked to
         * raise. See launch_via_system_service. */
        int rc_fg = launch_via_system_service(title_id, fg_user);
        if (launch_sys_ok(rc_fg)) return 0;

        /* NO ptrace fallback on this branch. Read this before adding one.
         *
         * Raising an already-running title through the ShellUI ptrace route
         * restarts SceShellUI ~20s later, and the fresh instance takes the
         * screen — so the "bring it to the front" request ends up doing the
         * exact opposite of what was asked. Measured: a verified re-raise
         * returned not_raised after 10s AND bumped ShellUI's app id again.
         *
         * Both remaining attempts are in-process (dlsym, direct call), never
         * ptrace. If they cannot raise it, that is fine: the title IS
         * running, the caller's real goal is satisfied, and the UI reports
         * honestly that the console kept the screen where it was. Breaking
         * the system UI to win a focus change is never the right trade. */
        if (rc_fg != 0 && g_reg.launch_app) {
            pthread_mutex_lock(&sony_api_lock);
            rc_fg = g_reg.launch_app(title_id, NULL, NULL);
            usleep(SONY_API_POST_SLEEP_US);
            pthread_mutex_unlock(&sony_api_lock);
        }
        /* Either way the title IS running, which is what the caller asked
         * for. Focus is best-effort — reporting failure here would be wrong
         * and would tempt the UI into another launch. */
        return 0;
    }

    /* No signed-in user known? Re-ask briefly first (boot settles), and if
     * there is still nobody, NEVER take the ShellUI ptrace route below.
     *
     * Measured on FW 13.60 (Pro, twice in one week): "foreground user=-1",
     * the in-process launcher refused with 0x80940005, the ladder fell
     * through to shellui_rpc_launch_app, and SceShellUI crashed/restarted.
     * With nobody signed in there is nothing a launch can succeed for anyway,
     * so the only safe thing is one in-process attempt (no ptrace) and, if
     * the console refuses it, a clear "sign in first" error. */
    /* Without the user-service symbol we cannot tell "nobody signed in" from
     * "can't ask": keep the old ladder rather than refusing every launch. */
    const int can_ask = g_reg.user_service_get_foreground_user != NULL;
    if (can_ask && !fg_user_is_real(fg_user)) {
        fg_user = launch_wait_for_fg_user(title_id);
    }
    if (can_ask && !fg_user_is_real(fg_user)) {
        int rc_nu = launch_via_system_service(title_id, fg_user);
        if (launch_sys_ok(rc_nu)) return 0;
        /* A non-zero rc does not always mean the launch failed (see
         * launch_took_effect); check before calling it a failure. */
        if (rc_nu != -1 && launch_took_effect(title_id)) return 0;
        fprintf(stderr,
                "[payload2] launch %s: no signed-in user (fg=%d), in-process "
                "launch rc=0x%x — not using the ShellUI route; asking the user "
                "to sign in\n",
                title_id, fg_user, (unsigned)rc_nu);
        if (reason_buf && reason_cap > 0) {
            snprintf(reason_buf, reason_cap, "launch_no_user: rc=0x%08x",
                     (unsigned int)rc_nu);
            if (err_reason_out) *err_reason_out = reason_buf;
        } else if (err_reason_out) {
            *err_reason_out = "launch_no_user";
        }
        return -1;
    }

    /* PRIMARY: in-process sceSystemServiceLaunchApp, no ptrace. Only fall
     * through to the ShellUI ptrace route if this firmware lacks the symbol
     * or the launcher rejects the call outright. */
    int rc_ss = launch_via_system_service(title_id, fg_user);
    if (launch_sys_ok(rc_ss)) return 0;

    /* #961: a title app.db has no row for cannot be started by any route, and the routes below
     * for a refused launch are the ShellUI ptrace call (twice) and three more launcher calls. For
     * a game whose record Rebuild Database dropped (its package still on the drive), that ladder
     * left the console unsettled: the system UI restarted back to the home screen and homebrew
     * running inside it stopped (the #961 report). So when app.db, read successfully, does not
     * know the title, and still does not after a short wait (a register that just ran may not be
     * written yet), the launch ends here with launch_not_in_database: the app then offers to put
     * the game back on the home screen instead. An unreadable app.db (-1) keeps the old ladder. */
    if (register_appdb_has_title(title_id) == 0) {
        int known = 0;
        for (int i = 0; i < 6 && !known; i++) {
            usleep(500 * 1000);
            /* A refused-looking call that started the title after all (launch_took_effect). */
            if (proc_find_pid_by_title_id(title_id) > 0) return 0;
            known = register_appdb_has_title(title_id) != 0;
        }
        if (!known) {
            fprintf(stderr,
                    "[payload2] launch %s: not in app.db (launcher rc=0x%x): not trying the other "
                    "routes\n",
                    title_id, (unsigned)rc_ss);
            if (reason_buf && reason_cap > 0) {
                snprintf(reason_buf, reason_cap, "launch_not_in_database: rc=0x%08x", (unsigned int)rc_ss);
                if (err_reason_out) *err_reason_out = reason_buf;
            } else if (err_reason_out) {
                *err_reason_out = "launch_not_in_database";
            }
            return -1;
        }
    }

    /* A refusal no other route can change (launch_route.h): report it and stop. The ShellUI
     * route below runs the launcher on SceShellUI's stack, and for a title the console itself
     * will not start that only restarts the system UI and the homebrew inside it (a fake
     * package refused with 0x80020016 on FW 13.60, 2026-11-27). A non-zero return can still
     * be a launch that is proceeding, so look first. */
    if (launch_refusal_is_final(rc_ss)) {
        if (launch_took_effect(title_id)) return 0;
        fprintf(stderr,
                "[payload2] launch %s: launcher refused (0x%08x), a refusal the other routes "
                "cannot change: not trying them\n",
                title_id, (unsigned int)rc_ss);
        if (reason_buf && reason_cap > 0) {
            snprintf(reason_buf, reason_cap, "launch_sony_error_0x%08x", (unsigned int)rc_ss);
            if (err_reason_out) *err_reason_out = reason_buf;
        } else if (err_reason_out) {
            *err_reason_out = "launch_sony_error";
        }
        return -1;
    }

    (void)shellui_rpc_init();
    if (shellui_rpc_ready()) {
        /* rc > 0 means "Sony's function ran and refused"; the code it gave is
         * in sony_code (an error code has bit 31 set and does not survive as a
         * positive int — see shellui_launch_result). */
        uint32_t sony_code = 0;
        int rc = shellui_rpc_launch_app(title_id, fg_user, &sony_code);
        if (rc == 0 || rc == -2) {
            /* 0 / -2 mean the ShellUI request was dispatched, not that the
             * title started. When the launcher above had already REFUSED it
             * (a negative rc; 0x80940033, measured here for a homebrew app on FW
             * 13.60, now stops above), check before claiming success:
             * otherwise the UI says "launched" and nothing happens (measured
             * on the Pro, 2026-09-29). ~6 s covers a slow start; a normal
             * launch through the primary path never reaches here. -2 is
             * still not re-fired: that would race a launch in progress. */
            if (rc_ss < 0 && rc_ss != -1 && !launch_took_effect(title_id) &&
                !launch_took_effect(title_id)) {
                fprintf(stderr,
                        "[payload2] launch %s: launcher refused (0x%x) and the "
                        "title never started — reporting failure\n",
                        title_id, (unsigned)rc_ss);
                if (reason_buf && reason_cap > 0) {
                    snprintf(reason_buf, reason_cap, "launch_sony_error_0x%08x",
                             (unsigned int)rc_ss);
                    if (err_reason_out) *err_reason_out = reason_buf;
                }
                return -1;
            }
            return 0;
        }
        if (rc > 0) {
            /* One auto-retry after a brief delay — heals the
             * transient "title not yet indexed" / "fg user not yet
             * settled" races that produce the first-launch-fails
             * pattern. The user-visible delay is ~250ms; if the
             * second attempt also returns rc>0 it's a real error
             * and we surface it.
             *
             * But only if the first call did NOT actually start the game.
             * Sony's launcher can return a non-zero code for a launch that
             * is already proceeding, and a second launch request aimed at a
             * starting title makes the shell drop it to the background —
             * the "it opens then instantly minimises" report. Confirm
             * against the process table before re-firing. */
            if (launch_took_effect(title_id)) {
                /* Diagnostic: this is the branch that used to double-launch.
                 * A user reporting "it started then minimised" wants to know
                 * whether the suppression fired, and the symptom is hard to
                 * reproduce on demand. */
                fprintf(stderr,
                        "[payload2] launch %s: shellui rc=0x%08x but the title is "
                        "running — suppressing the retry\n",
                        title_id, (unsigned int)sony_code);
                        return 0;
            }
            fprintf(stderr,
                    "[payload2] launch %s: shellui rc=0x%08x and the title is "
                    "not running — one retry\n",
                    title_id, (unsigned int)sony_code);
            usleep(250000);
            uint32_t sony_code2 = 0;
            int rc2 = shellui_rpc_launch_app(title_id, fg_user, &sony_code2);
            if (rc2 == 0 || rc2 == -2) {
                        return 0;
            }
            if (rc2 > 0) {
                /* Format into the CALLER's scratch buffer (see the
                 * header note). The mgmt server runs one thread per
                 * client connection, so the previous function-local
                 * `static` buffer was a data race between concurrent
                 * APP_LAUNCH requests — and `__thread` is unusable
                 * here (the SDK's emutls breaks rtld lib_init on
                 * PS5, before main even runs). */
                if (reason_buf && reason_cap > 0) {
                    snprintf(reason_buf, reason_cap,
                             "launch_sony_error_0x%08x", (unsigned int)sony_code2);
                    if (err_reason_out) *err_reason_out = reason_buf;
                } else if (err_reason_out) {
                    *err_reason_out = "launch_sony_error";
                }
                return -1;
            }
            /* rc2 == -1: pre-dispatch failure on retry. Fall through
             * to the in-process path. */
        }
        /* rc == -1: pre-dispatch machinery failure; fall through. */
    }

    if (!g_reg.launch_app && !g_reg.launch_app_sys) {
        if (err_reason_out) *err_reason_out = "launch_service_unavailable";
        return -1;
    }

    /* In-process fallback: services + fg_user already fetched at the
     * top of the function. The triple-strategy chain below uses them
     * directly. */
    /* fg_user is used by the launchApp param block below.
     * LncAppParam.user_id needs to be the active console user, not
     * 0. */

    int rc = -1;
    int tried_param = 0, tried_null = 0, tried_sys = 0;
    int launched = 0;

    /* Serialize. Only one Sony launch API call at a time — the
     * kernel stubs share locks and concurrent callers deadlock. */
    pthread_mutex_lock(&sony_api_lock);

    /* Triple-strategy launch chain. The "param" attempt uses the
     * canonical 24-byte LncAppParam (size, user_id, app_opt,
     * crash_report, check_flag), with user_id populated from the
     * foreground user. Sony's launcher rejects user_id=0 with
     * "no foreground user".
     *
     *   1. sceLncUtilLaunchApp(title_id, NULL, &param)
     *      — populated 24-byte struct.
     *   2. sceLncUtilLaunchApp(title_id, NULL, NULL)
     *      — NULL-param fallback for firmwares where the
     *        launcher rejects any param block.
     *   3. sceSystemServiceLaunchApp(title_id, NULL, NULL)
     *      — different internal path; works on some firmwares
     *        where Lnc returns SCE_LNC_UTIL_ERROR_NOT_FOUND. */
    if (!launched && g_reg.launch_app) {
        tried_param = 1;
        struct lnc_app_param {
            uint32_t sz;
            int32_t  user_id;
            uint32_t app_opt;
            uint64_t crash_report;
            uint64_t check_flag;
        } __attribute__((packed)) param;
        memset(&param, 0, sizeof(param));
        param.sz = (uint32_t)sizeof(param);
        param.user_id = fg_user;
        rc = g_reg.launch_app(title_id, NULL, (void *)&param);
        usleep(SONY_API_POST_SLEEP_US);
        if (rc == 0 || launch_took_effect(title_id)) launched = 1;
    }
    if (!launched && g_reg.launch_app) {
        tried_null = 1;
        rc = g_reg.launch_app(title_id, NULL, NULL);
        usleep(SONY_API_POST_SLEEP_US);
        if (rc == 0 || launch_took_effect(title_id)) launched = 1;
    }
    if (!launched && g_reg.launch_app_sys) {
        tried_sys = 1;
        rc = g_reg.launch_app_sys(title_id, NULL, NULL);
        usleep(SONY_API_POST_SLEEP_US);
        /* >= 0, not == 0: this returns the new APP ID on success. The
         * launch_took_effect() poll below masks the mistake, but only
         * after burning up to 3s confirming something we were already
         * told. Same contract as launch_sys_ok. */
        if (rc >= 0 || launch_took_effect(title_id)) launched = 1;
    }

    pthread_mutex_unlock(&sony_api_lock);

    if (launched) {
        fprintf(stderr,
                "[payload2] launch %s: in-process ladder succeeded "
                "(param=%d null=%d sys=%d, last rc=%d)\n",
                title_id, tried_param, tried_null, tried_sys, rc);
        return 0;
    }

    /* Last: the home screen's own Play, by its link (psgm:play?id=..., launch_link.h), in our own
     * process (no ptrace). Only here, after every route above refused and the title still is not
     * running, and only for a signed-in user: one request, never repeated. A firmware without
     * libSceShellUIUtil answers "unavailable" and the launch fails as before. NOT TESTED ON A PS5 YET. */
    if (fg_user_is_real(fg_user)) {
        char uri[64];
        int unavailable = 0;
        if (launch_link_uri(uri, sizeof uri, title_id, LAUNCH_LINK_PLAY) > 0) {
            int rc_uri = launch_link_open(uri, &unavailable);
            if (!unavailable) {
                fprintf(stderr, "[payload2] launch %s: by link after the ladder: 0x%x\n", title_id,
                        (unsigned)rc_uri);
                /* Accepted: the system UI starts it (or says on the TV why not). */
                if (rc_uri == 0 || launch_took_effect(title_id)) return 0;
            }
        }
    }

    /* All strategies failed. Surface a diagnostic so the engine error
     * includes which paths we tried.
     *
     * Formatted into the caller's scratch buffer (see header note):
     * the mgmt server runs one thread per client connection, so the
     * previous function-local `static` raced concurrent APP_LAUNCH
     * requests — and `__thread` is unusable (the SDK's emutls breaks
     * rtld lib_init on PS5, before main even runs). */
    if (reason_buf && reason_cap > 0) {
        snprintf(reason_buf, reason_cap,
                 "launch_all_strategies_failed: param=%d null=%d sys=%d",
                 tried_param, tried_null, tried_sys);
        if (err_reason_out) *err_reason_out = reason_buf;
    } else if (err_reason_out) {
        *err_reason_out = "launch_all_strategies_failed";
    }
    return -1;
}
