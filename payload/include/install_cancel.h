#ifndef PS5UPLOAD_INSTALL_CANCEL_H
#define PS5UPLOAD_INSTALL_CANCEL_H

/* Cancel an install the PS5's installer has taken (#1017), the way its Downloads list's
 * "Cancel and delete" does: find the console's download task for the package's content id, stop
 * it, unregister it (the console removes what it installed so far), then check the task is gone.
 *
 * NOT TESTED ON A PS5 YET. The Sony side lives in libSceBgft.sprx and is resolved at run time
 * (install_cancel_ps5.c; nothing is linked). The calls and their assumed signatures, all taking
 * and returning plain ints (task ids are int32):
 *
 *   sceBgftServiceIntInit(struct { void *heap; size_t heapSize; } *)            -> 0
 *   sceBgftServiceIntDownloadFindActiveTask(const char *cid, int subType, int32_t *taskId)
 *     (fallback sceBgftServiceDownloadFindTaskByContentId, same arguments)
 *   sceBgftServiceIntDownloadStopTask(int32_t taskId)
 *     (fallback sceBgftServiceDownloadStopTask)
 *   sceBgftServiceIntDownloadUnregisterTask(int32_t taskId)
 *
 * Sources: OpenOrbis-PS4-Toolchain include/orbis/Bgft.h and _types/bgft.h (from flatz's
 * ps4_stub_lib_maker_v2 bgft.h), flatz's ps4_remote_pkg_installer installer.c (find by content
 * id, stop, unregister), and the PS5 3.20 libSceBgft export list (every name above is exported).
 * Sub-types are the PS4-era SceBgftTaskSubType values; whether a PS5 package's task carries the
 * same ones is one of the things a console test must show.
 *
 * This file is the order of the calls and what each answer means, with the calls behind
 * ic_ops_t so it runs on a host with them stubbed (payload/tests/install_cancel_selftest.c). */

#include <stddef.h>
#include <stdint.h>

/* SceBgftTaskSubType (OpenOrbis _types/bgft.h) */
#define IC_SUBTYPE_GAME 6
#define IC_SUBTYPE_GAME_AC 7
#define IC_SUBTYPE_GAME_PATCH 8
#define IC_SUBTYPE_PACKAGE 12

#define IC_INVALID_TASK (-1)
#define IC_SUBTYPES_MAX 4
/* After the unregister: the task looked for again this many times, this far apart. */
#define IC_VERIFY_TRIES 10
#define IC_VERIFY_GAP_MS 500u

typedef struct {
    void *ctx;
    /* 0 and *task set when found; anything else is "not found" (Sony's code, logged). */
    int (*find)(void *ctx, const char *content_id, int subtype, int32_t *task);
    int (*stop)(void *ctx, int32_t task);
    int (*unregister)(void *ctx, int32_t task);
    void (*sleep_ms)(void *ctx, unsigned ms);
} ic_ops_t;

typedef struct {
    /* "ok", or why not: bad_content_id, bad_kind, unsupported, no_task, stop_refused,
     * unregister_refused, still_there; install_cancel_run adds init_refused */
    const char *cause;
    int32_t task;
    int subtype;
    uint32_t rc;   /* the refusing call's return code */
} ic_result_t;

/* 1 when `cid` looks like a content id ("UP0000-PPSA01234_00-ABCDEFGHIJKLMNOP"). */
int ic_content_id_ok(const char *cid);

/* The task sub-types to look in for a package of `kind` (pkg_info_kind: game, app, patch, dlc),
 * most likely first. 0 for a kind that is not cancelled (an unknown kind is never guessed at: a
 * patch shares its game's content id). */
int ic_subtypes_for_kind(const char *kind, int out[IC_SUBTYPES_MAX]);

/* Runs the cancel. 0 when the task was stopped, unregistered and is gone; -1 otherwise, with
 * r->cause saying why. Stops at the first refusal: nothing is unregistered that did not stop. */
int ic_cancel(const ic_ops_t *ops, const char *content_id, const char *kind, ic_result_t *r);

/* {"ok":true,"task":N} or {"ok":false,"error":"<cause>","rc":"0x..."}: bytes written, or -1. */
int ic_result_json(const ic_result_t *r, char *out, size_t cap);

/* ---- the console side (install_cancel_ps5.c) ---- */

/* 1 when libSceBgft opened and every call above resolved (looked up once; nothing is called).
 * The feature is off on a console where this is 0. `why` (may be NULL) gets the missing piece. */
int install_cancel_available(char *why, size_t cap);

/* The cancel on this console, each Sony call under sony_api_lock with the installer's authid and
 * logged with its return code. Refused (cause "unsupported") when install_cancel_available is 0. */
int install_cancel_run(const char *content_id, const char *kind, ic_result_t *r);

#endif /* PS5UPLOAD_INSTALL_CANCEL_H */
