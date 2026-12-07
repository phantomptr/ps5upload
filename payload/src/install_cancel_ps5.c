/* The console side of include/install_cancel.h: libSceBgft opened and its calls looked up at run
 * time (never linked), each call made under sony_api_lock with the installer's authid, logged
 * with its return code. NOT TESTED ON A PS5 YET (#1017): see install_cancel.h for the calls and
 * where their signatures come from. */
#include "install_cancel.h"

#include <dlfcn.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "authid.h"
#include "kernel_rw_lock.h"
#include "sony_api_lock.h"

/* OrbisBgftInitParams (OpenOrbis _types/bgft.h) */
typedef struct {
    void *heap;
    size_t heap_size;
} ic_bgft_init_params_t;

typedef int (*ic_init_fn)(ic_bgft_init_params_t *);
typedef int (*ic_find_fn)(const char *, int, int32_t *);
typedef int (*ic_task_fn)(int32_t);

/* flatz's installer gives BGFT 1 MiB */
#define IC_BGFT_HEAP (1u * 1024u * 1024u)
/* "already initialised" (the in-process installer of 2.x treated it as success: bgft.c) */
#define IC_BGFT_ALREADY_INIT 0x80990001u

static const char *const IC_LIB_PATHS[] = {
    "/system/common/lib/libSceBgft.sprx",
    "/system_ex/common/lib/libSceBgft.sprx",
    "/system/priv/lib/libSceBgft.sprx",
};

static pthread_once_t g_once = PTHREAD_ONCE_INIT;
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER; /* one cancel at a time; init once */
static ic_init_fn g_init;
static ic_find_fn g_find;
static ic_task_fn g_stop, g_unregister;
static int g_ok, g_inited;
static char g_why[160];
static void *g_heap;

static void *sym_any(void *lib, const char *const *names, size_t n, const char **found) {
    size_t i;
    for (i = 0; i < n; i++) {
        void *p = dlsym(lib, names[i]);
        if (p) {
            if (found) *found = names[i];
            return p;
        }
    }
    return NULL;
}

static void resolve(void) {
    static const char *const INIT[] = { "sceBgftServiceIntInit" };
    static const char *const FIND[] = { "sceBgftServiceIntDownloadFindActiveTask",
                                        "sceBgftServiceDownloadFindTaskByContentId" };
    static const char *const STOP[] = { "sceBgftServiceIntDownloadStopTask", "sceBgftServiceDownloadStopTask" };
    static const char *const UNREG[] = { "sceBgftServiceIntDownloadUnregisterTask" };
    const char *f = "", *s = "";
    void *lib = NULL;
    size_t i;
    for (i = 0; i < sizeof IC_LIB_PATHS / sizeof IC_LIB_PATHS[0] && !lib; i++)
        lib = dlopen(IC_LIB_PATHS[i], RTLD_NOW | RTLD_LOCAL);
    if (!lib) {
        snprintf(g_why, sizeof g_why, "libSceBgft did not open");
        fprintf(stderr, "[install-cancel] off: %s\n", g_why);
        return;
    }
    g_init = (ic_init_fn)sym_any(lib, INIT, 1, NULL);
    g_find = (ic_find_fn)sym_any(lib, FIND, 2, &f);
    g_stop = (ic_task_fn)sym_any(lib, STOP, 2, &s);
    g_unregister = (ic_task_fn)sym_any(lib, UNREG, 1, NULL);
    if (!g_init) snprintf(g_why, sizeof g_why, "sceBgftServiceIntInit missing");
    else if (!g_find) snprintf(g_why, sizeof g_why, "no find-task call");
    else if (!g_stop) snprintf(g_why, sizeof g_why, "no stop-task call");
    else if (!g_unregister) snprintf(g_why, sizeof g_why, "sceBgftServiceIntDownloadUnregisterTask missing");
    else g_ok = 1;
    if (g_ok) fprintf(stderr, "[install-cancel] available: find=%s stop=%s\n", f, s);
    else fprintf(stderr, "[install-cancel] off: %s\n", g_why);
}

/* Off until verified on a PS5 (#1017): the Sony download calls have never run on FW 13.60, and a
 * wrong call can power a console off. Turned on for a test by creating this file on the console. */
#define INSTALL_CANCEL_SWITCH "/data/ps5upload/install_cancel.on"

int install_cancel_available(char *why, size_t cap) {
    if (access(INSTALL_CANCEL_SWITCH, F_OK) != 0) {
        if (why && cap) snprintf(why, cap, "not switched on (test feature: create %s)", INSTALL_CANCEL_SWITCH);
        return 0;
    }
    (void)pthread_once(&g_once, resolve);
    if (why && cap) snprintf(why, cap, "%s", g_ok ? "" : g_why);
    return g_ok;
}

/* One Sony call in the installer's window: sony_api_lock, then kernel_rw_lock around a ShellCore
 * authid swap (register.c uninstall_patch's window), the verified restore and the post-call grace. */
#define IC_CALL(expr, out)                                                       \
    do {                                                                         \
        pid_t pid_ = getpid();                                                   \
        uint64_t saved_;                                                         \
        pthread_mutex_lock(&sony_api_lock);                                      \
        pthread_mutex_lock(&kernel_rw_lock);                                     \
        saved_ = kernel_get_ucred_authid(pid_);                                  \
        if (saved_ != 0) (void)kernel_set_ucred_authid(pid_, PS5_SHELLCORE_AUTHID); \
        (out) = (expr);                                                          \
        if (saved_ != 0) {                                                       \
            int a_;                                                              \
            for (a_ = 0; a_ < 3; a_++) {                                         \
                (void)kernel_set_ucred_authid(pid_, saved_);                     \
                if (kernel_get_ucred_authid(pid_) == saved_) break;              \
            }                                                                    \
        }                                                                        \
        pthread_mutex_unlock(&kernel_rw_lock);                                   \
        usleep(SONY_API_POST_SLEEP_US);                                          \
        pthread_mutex_unlock(&sony_api_lock);                                    \
    } while (0)

static int op_find(void *ctx, const char *cid, int subtype, int32_t *task) {
    int rc;
    (void)ctx;
    *task = IC_INVALID_TASK;
    fprintf(stderr, "[install-cancel] -> find(%s, %d)\n", cid, subtype);
    IC_CALL(g_find(cid, subtype, task), rc);
    return rc;
}

static int op_stop(void *ctx, int32_t task) {
    int rc;
    (void)ctx;
    fprintf(stderr, "[install-cancel] -> stop(%d)\n", (int)task);
    IC_CALL(g_stop(task), rc);
    return rc;
}

static int op_unregister(void *ctx, int32_t task) {
    int rc;
    (void)ctx;
    fprintf(stderr, "[install-cancel] -> unregister(%d)\n", (int)task);
    IC_CALL(g_unregister(task), rc);
    return rc;
}

static void op_sleep(void *ctx, unsigned ms) {
    struct timespec ts = { (time_t)(ms / 1000u), (long)(ms % 1000u) * 1000000L };
    (void)ctx;
    while (nanosleep(&ts, &ts) != 0) {
    }
}

/* BGFT's own init in this process, once. Under g_mu. */
static int init_locked(uint32_t *rc_out) {
    ic_bgft_init_params_t p;
    int rc;
    if (g_inited) return 0;
    if (!g_heap) g_heap = calloc(1, IC_BGFT_HEAP);
    if (!g_heap) return -1;
    p.heap = g_heap;
    p.heap_size = IC_BGFT_HEAP;
    fprintf(stderr, "[install-cancel] -> sceBgftServiceIntInit(heap %u)\n", IC_BGFT_HEAP);
    IC_CALL(g_init(&p), rc);
    fprintf(stderr, "[install-cancel] sceBgftServiceIntInit rc=0x%08X\n", (unsigned)rc);
    *rc_out = (uint32_t)rc;
    if (rc != 0 && (uint32_t)rc != IC_BGFT_ALREADY_INIT) return -1;
    g_inited = 1;
    return 0;
}

int install_cancel_run(const char *content_id, const char *kind, ic_result_t *r) {
    ic_ops_t ops = { NULL, op_find, op_stop, op_unregister, op_sleep };
    uint32_t rc = 0;
    int out;
    r->cause = "unsupported";
    r->task = IC_INVALID_TASK;
    r->subtype = 0;
    r->rc = 0;
    if (!install_cancel_available(NULL, 0)) return -1;
    /* the arguments first: nothing of Sony's runs for a request that would be refused anyway */
    if (!ic_content_id_ok(content_id)) {
        r->cause = "bad_content_id";
        return -1;
    }
    {
        int subs[IC_SUBTYPES_MAX];
        if (ic_subtypes_for_kind(kind, subs) == 0) {
            r->cause = "bad_kind";
            return -1;
        }
    }
    pthread_mutex_lock(&g_mu);
    if (init_locked(&rc) != 0) {
        pthread_mutex_unlock(&g_mu);
        r->cause = "init_refused";
        r->rc = rc;
        return -1;
    }
    fprintf(stderr, "[install-cancel] cancelling %s (%s)\n", content_id, kind);
    out = ic_cancel(&ops, content_id, kind, r);
    pthread_mutex_unlock(&g_mu);
    fprintf(stderr, "[install-cancel] %s: %s (task %d, rc 0x%08X)\n", content_id, r->cause, (int)r->task,
            (unsigned)r->rc);
    return out;
}
