/* Console links and notices with a button: see include/launch_link.h. NOT TESTED ON A PS5 YET. */
#include "launch_link.h"

#include <dlfcn.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <ps5/kernel.h>

#include "kernel_rw_lock.h"
#include "notif.h"
#include "sony_api_lock.h"

int sceKernelLoadStartModule(const char *path, size_t args, const void *argp, uint32_t flags, const void *option,
                             int *result);
int sceUserServiceInitialize(void *param);
int sceUserServiceGetForegroundUser(int *user);

/* The library's path on the PS5 (it is not one the helper links). */
#define SHELLUI_UTIL_PATH "/system_ex/common_ex/lib/libSceShellUIUtil.sprx"
#define SHELLUI_UTIL_NAME "libSceShellUIUtil.sprx"
/* The symbols' NIDs, for a module whose names do not resolve (computed from the names the usual
 * way; sceMbusInit's comes out as vinput_mbus.c's measured one). */
#define NID_SHELLUI_INIT "-htpXyfaKlM"     /* sceShellUIUtilInitialize */
#define NID_SHELLUI_BY_URI "Ni6j+eh9Hlk"   /* sceShellUIUtilLaunchByUri */
/* sceNotificationSend's "local user id" for a system notice. */
#define NOTICE_USER_SYSTEM 0xFE

typedef struct {
    int size;
    int user_id;
} launch_uri_param_t;

typedef int (*shellui_init_fn)(void);
typedef int (*shellui_by_uri_fn)(const char *uri, launch_uri_param_t *param);
typedef int (*notice_send_fn)(int user, int logged, const char *json);

/* -1 not tried yet, 0 not on this firmware (or its initialise failed), 1 ready. Written once, under
 * g_uri_init_mu; read by anyone. g_by_uri is set before the state turns 1. */
static atomic_int g_uri_state = -1;
static shellui_by_uri_fn g_by_uri;
/* The one-time load and initialise. Its own lock, never sony_api_lock: a load or initialise that does
 * not come back then holds up only console links (later callers find the lock taken and answer
 * "unavailable"), not every other Sony call the helper makes. Taken before sony_api_lock, never
 * while holding it. */
static pthread_mutex_t g_uri_init_mu = PTHREAD_MUTEX_INITIALIZER;

/* kernel_dynlib_* read the kernel: inside the shared kernel-R/W lock (kernel_rw_lock.h). */
static intptr_t dynlib_dlsym(uint32_t handle, const char *name) {
    pthread_mutex_lock(&kernel_rw_lock);
    intptr_t p = kernel_dynlib_dlsym(getpid(), handle, name);
    pthread_mutex_unlock(&kernel_rw_lock);
    return p;
}

static intptr_t dynlib_resolve(uint32_t handle, const char *nid) {
    pthread_mutex_lock(&kernel_rw_lock);
    intptr_t p = kernel_dynlib_resolve(getpid(), handle, nid);
    pthread_mutex_unlock(&kernel_rw_lock);
    return p;
}

static int dynlib_handle(const char *name, uint32_t *out) {
    pthread_mutex_lock(&kernel_rw_lock);
    int rc = kernel_dynlib_handle(getpid(), name, out);
    pthread_mutex_unlock(&kernel_rw_lock);
    return rc;
}

static void *resolve(uint32_t handle, const char *name, const char *nid) {
    intptr_t p = dynlib_dlsym(handle, name);
    /* A failed lookup is 0 or a small number; calling it would end the process. */
    if (p <= 0x10000 || (uint64_t)p >= 0x0000800000000000ull) p = dynlib_resolve(handle, nid);
    if (p <= 0x10000 || (uint64_t)p >= 0x0000800000000000ull) {
        fprintf(stderr, "[link] %s did not resolve\n", name);
        return NULL;
    }
    return (void *)p;
}

/* Loads and initialises the library once (under g_uri_init_mu, NOT sony_api_lock). Logged once
 * either way. An initialise that answers anything but 0 leaves links unavailable: no known code
 * means "already initialised", and calling LaunchByUri on a library that failed its initialise is
 * not something to try on an owner's console. */
static void uri_init_once(void) {
    int start = 0, h, rc;
    shellui_init_fn init;
    shellui_by_uri_fn by_uri;
    if (atomic_load(&g_uri_state) >= 0) return;
    /* Another thread is loading it (or its load never came back): no link this time. */
    if (pthread_mutex_trylock(&g_uri_init_mu) != 0) return;
    if (atomic_load(&g_uri_state) >= 0) {
        pthread_mutex_unlock(&g_uri_init_mu);
        return;
    }
    h = sceKernelLoadStartModule(SHELLUI_UTIL_PATH, 0, NULL, 0, NULL, &start);
    if (h < 0) {
        uint32_t have = 0;
        if (dynlib_handle(SHELLUI_UTIL_NAME, &have) == 0) h = (int)have;
    }
    if (h <= 0) {
        fprintf(stderr, "[link] %s not loaded (0x%x): console links unavailable\n", SHELLUI_UTIL_PATH,
                (unsigned)h);
        atomic_store(&g_uri_state, 0);
        pthread_mutex_unlock(&g_uri_init_mu);
        return;
    }
    init = (shellui_init_fn)resolve((uint32_t)h, "sceShellUIUtilInitialize", NID_SHELLUI_INIT);
    by_uri = (shellui_by_uri_fn)resolve((uint32_t)h, "sceShellUIUtilLaunchByUri", NID_SHELLUI_BY_URI);
    if (!init || !by_uri) {
        fprintf(stderr, "[link] console links unavailable on this firmware\n");
        atomic_store(&g_uri_state, 0);
        pthread_mutex_unlock(&g_uri_init_mu);
        return;
    }
    (void)sceUserServiceInitialize(NULL);
    rc = init();
    if (rc != 0) {
        fprintf(stderr, "[link] sceShellUIUtilInitialize 0x%x: console links unavailable\n", (unsigned)rc);
        atomic_store(&g_uri_state, 0);
        pthread_mutex_unlock(&g_uri_init_mu);
        return;
    }
    fprintf(stderr, "[link] sceShellUIUtilInitialize ok\n");
    g_by_uri = by_uri;
    atomic_store(&g_uri_state, 1);
    pthread_mutex_unlock(&g_uri_init_mu);
}

int launch_link_open(const char *uri, int *unavailable) {
    launch_uri_param_t param;
    int rc, user = -1;
    if (unavailable) *unavailable = 0;
    if (!uri || !uri[0]) return -1;
    uri_init_once(); /* outside sony_api_lock: see g_uri_init_mu */
    if (atomic_load(&g_uri_state) != 1) {
        if (unavailable) *unavailable = 1;
        return -1;
    }
    pthread_mutex_lock(&sony_api_lock);
    memset(&param, 0, sizeof param);
    param.size = (int)sizeof param;
    /* On failure the out-param is undefined: never pass it on (launch-needs-serialized-fg-user). */
    if (sceUserServiceGetForegroundUser(&user) != 0) user = -1;
    param.user_id = user;
    rc = g_by_uri(uri, &param);
    usleep(SONY_API_POST_SLEEP_US);
    pthread_mutex_unlock(&sony_api_lock);
    fprintf(stderr, "[link] open %s (user %d): 0x%x\n", uri, user, (unsigned)rc);
    return rc;
}

int launch_link_notice(const char *message, const char *button, const char *uri, const char *icon) {
    static notice_send_fn send_fn;
    static int logged_missing;
    launch_link_toast_t t;
    struct timespec now;
    char *json;
    int n, rc = -1;
    if (!message || !message[0]) return 0;
    if (!send_fn) send_fn = (notice_send_fn)dlsym(RTLD_DEFAULT, "sceNotificationSend");
    if (send_fn && (json = malloc(4096)) != NULL) {
        memset(&t, 0, sizeof t);
        clock_gettime(CLOCK_REALTIME, &now);
        t.message = message;
        t.sub = "PS5Upload";
        t.button = button;
        t.uri = uri;
        t.icon = icon;
        t.now_s = (int64_t)now.tv_sec;
        t.now_ms = (unsigned)(now.tv_nsec / 1000000);
        arc4random_buf(&t.id, sizeof t.id);
        t.id = 100000000u + t.id % 900000000u;
        n = launch_link_toast_json(json, 4096, &t);
        if (n > 0) {
            pthread_mutex_lock(&sony_api_lock);
            rc = send_fn(NOTICE_USER_SYSTEM, 1, json);
            usleep(SONY_API_POST_SLEEP_US);
            pthread_mutex_unlock(&sony_api_lock);
        }
        free(json);
        if (rc != 0) fprintf(stderr, "[link] notice with a button refused (0x%x): a plain one instead\n", (unsigned)rc);
    } else if (!send_fn && !logged_missing) {
        logged_missing = 1;
        fprintf(stderr, "[link] sceNotificationSend missing: plain notices only\n");
    }
    if (rc == 0) {
        notif_keep(message, NOTIF_LEVEL_INFO);
        return button && button[0] ? 1 : 0;
    }
    notif_send_serialised(message, NOTIF_LEVEL_INFO);
    return 0;
}

static int reply(size_t cap, int k) {
    return k < 0 || (size_t)k >= cap ? -1 : k;
}

int launch_link_call(const char *body, size_t n, char *out, size_t cap) {
    launch_link_req_t r;
    char icon[64];
    int rc, unavailable = 0;
    const char *err = launch_link_parse(body, n, &r);
    if (err) return reply(cap, snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\"}", err));
    if (r.has_notice == 1) {
        /* The game's own icon when the console has it. */
        snprintf(icon, sizeof icon, "/user/appmeta/%s/icon0.png", r.title_id);
        rc = launch_link_notice(r.notice, r.button[0] ? r.button : NULL, r.uri, access(icon, R_OK) == 0 ? icon : NULL);
        return reply(cap, snprintf(out, cap, "{\"ok\":true,\"button\":%s}", rc == 1 ? "true" : "false"));
    }
    rc = launch_link_open(r.uri, &unavailable);
    if (unavailable) return reply(cap, snprintf(out, cap, "{\"ok\":false,\"err\":\"unavailable\"}"));
    if (rc != 0)
        return reply(cap, snprintf(out, cap, "{\"ok\":false,\"err\":\"refused\",\"code\":%d}", rc));
    return reply(cap, snprintf(out, cap, "{\"ok\":true,\"code\":0}"));
}
