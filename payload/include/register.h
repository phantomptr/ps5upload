#ifndef PS5UPLOAD2_REGISTER_H
#define PS5UPLOAD2_REGISTER_H

#include "install_guard.h"
#include "unregister_outcome.h"
#include "folder_rebind.h"
#include <stddef.h>
#include <stdint.h>

/*
 * App registration pipeline -- takes a game folder on PS5 (either a
 * real directory under /data/homebrew/ or /mnt/extN/, OR content
 * inside a mounted .exfat at /mnt/ps5upload/<name>/) and registers
 * it in the XMB so it can be launched.
 *
 * Pipeline per register_title_from_path():
 *   1. Read sce_sys/param.json or sce_sys/param.sfo to derive
 *      title_id and title_name.
 *   2. Copy sce_sys/ into /user/app/<title_id>/sce_sys/
 *   3. Copy icon0.png into /user/app/<title_id>/icon0.png (top-level)
 *   4. Copy param.* + .png + .dds + .at9 into /user/appmeta/<title_id>/
 *   5. nmount nullfs { from = src_path, fspath = /system_ex/app/<title_id> }
 *      so Sony's launcher sees the game content at its expected path
 *      without physically copying gigabytes of data.
 *   6. Write tracking links /user/app/<title_id>/mount.lnk (= src_path)
 *      so we can unmount later even after a payload reload.
 *   7. dlopen libSceAppInstUtil.sprx and call
 *      sceAppInstUtilAppInstallTitleDir(title_id, "/user/app/", 0).
 *      Sony handles the app.db row itself; we never touch the schema.
 *   8. If param.json or param.sfo supplied an snd0.at9, patch snd0info
 *      on the newly-registered row via a single SQL UPDATE (the ONLY
 *      direct app.db write we do).
 *
 * unregister_title() reverses steps 5 and 6. It does NOT try to remove
 * the app.db row — the tile stays in XMB but points at nothing, which
 * is safer than risking a malformed DELETE that could lock the XMB.
 *
 * launch_title() dlopens libSceLncService.sprx and calls
 * sceLncUtilLaunchApp(title_id, NULL, NULL) so the user can Run from
 * the app instead of switching to XMB.
 *
 * Firmware compatibility: sceAppInstUtilAppInstallTitleDir is not
 * exported on firmware 12.x (Sony moved to a queue-based installer).
 * register_title_from_path() returns -1 with reason
 * "register_install_api_unavailable" on 12+ ; document as a known
 * limitation. A queue-based batch installer path could address this
 * in the future.
 */

/* Maximum title-id and title-name lengths. */
#define REGISTER_MAX_TITLE_ID    16   /* "CUSA00xxx" or "PPSA00xxx" fits in 10 */
#define REGISTER_MAX_TITLE_NAME  128

/* All four public APIs return 0 on success, -1 on failure.
 * On -1 they set *err_reason_out (if non-NULL) to a pointer to a
 * static, NUL-terminated short error string suitable for sending back
 * over the ERROR frame. Callers must NOT free the string. */

/* Register a title from a source folder (any path the payload's
 * is_path_allowed accepts, including /mnt/ps5upload/<name>/<game>/).
 * On success, *out_title_id and *out_title_name are populated and
 * *out_used_nullfs is set to 1 (always 1 today; reserved for future
 * alternate pipelines).
 *
 * `patch_drm_type` (added in 2.2.26) optionally rewrites the
 * source's `sce_sys/param.json` so `applicationDrmType` is set to
 * `"standard"`. Some PSN-extracted dumps ship with the field set to
 * `"PSN"` or `"disc"`, which Sony's launcher rejects on a userland
 * dump. INVASIVE — modifies the user's source file in place — so
 * it's opt-in. Pass 0 to leave `param.json` alone, 1 to patch when
 * needed. The patch only writes when the existing value differs
 * from `"standard"`; if the param.json is already correct, no I/O
 * is done. Mounted images must be RW; on a read-only mount the
 * write fails and the function returns the
 * `register_drm_patch_failed` error, leaving the rest of the
 * registration aborted before any state is created.
 *
 * Idempotent: calling twice with the same src_path is safe. Sony's
 * installer returns 0x80990002 ("restored") which we normalise to
 * success. */
int register_title_from_path(const char *src_path,
                             int patch_drm_type,
                             char *out_title_id,
                             char *out_title_name,
                             int *out_used_nullfs,
                             const char **err_reason_out);

/* Reverse of register_title_from_path, and the uninstall of a package
 * install. Unmounts our nullfs at /system_ex/app/<title_id> when we put one
 * there, removes the tracking files, and calls sceAppInstUtilAppUninstall.
 * Returns 0 when our own teardown succeeded; -1 with *err_reason_out set
 * otherwise.
 *
 * `out` (may be NULL) says what the uninstall achieved: Sony's return code,
 * and whether the title's folders were still on the console after a bounded
 * wait. Sony's code alone proves nothing (it is 0 for a title id that was
 * never installed), and treating a refusal as success put an "Unregistered"
 * toast on the console while the game stayed listed (#476). The caller
 * decides the reply with unregister_verdict(). */
int unregister_title(const char *title_id,
                     const char **err_reason_out,
                     unregister_outcome_t *out);

/* How many register_title_from_path / unregister_title(_ex) / launch_title calls run now, from
 * entry to return. 0 = none. Read-only; home_restart.c refuses a restart of the home screen
 * while one runs. */
int register_ops_in_flight(void);

/* unregister_title, but when `registration_only` is set it refuses, before anything is touched,
 * a title the console's own installer has installed on any storage
 * ("unregister_title_installed:<where>", #884): a folder or image row removing its registration
 * must never uninstall the real game of the same title id. */
int unregister_title_ex(const char *title_id, int registration_only,
                        const char **err_reason_out, unregister_outcome_t *out);

/* Whether `title_id` is installed by the console's own installer on any storage: an app.pkg
 * under /user/app, /mnt/ext0, /mnt/ext1 or any other mounted /mnt/ext<N>, or appinfo.db
 * recording a package location for it while it has no tracker of ours (install_guard.h). 1 with
 * `hit` filled, 0 not. Read-only. register_title_from_path and register_remount_nullfs refuse
 * such a title before writing anything ("register_title_installed:<where>", #884). */
int register_title_installed_by_console(const char *title_id, install_guard_hit_t *hit);

/* Whether app.db (what the home screen draws) still has a row for `title_id`: 1, 0, or -1 when
 * app.db could not be read. Read-only. */
int register_appdb_has_title(const char *title_id);

/* Console clean-up: whether this firmware exports sceAppInstUtilAppUnInstallPat, and the call
 * itself (serialized on sony_api_lock, ShellCore authid for the call). 0 = Sony accepted (the
 * removal then runs asynchronously), -1 bad title id, -2 not exported, -3 Sony refused (*rc_out). */
int uninstall_patch_available(void);
int uninstall_patch(const char *title_id, uint32_t *rc_out);

/* addon.uninstall: whether this firmware exports sceAppInstUtilAppUnInstallAddcont, and the call
 * for one add-on (`label`: its folder under /user/addcont/<title_id>). Same window and returns as
 * uninstall_patch: 0 accepted (asynchronous), -1 bad title id or label, -2 not exported, -3 Sony
 * refused (*rc_out), and -4 when Sony did not answer within 20 s (the call goes on, on its own
 * thread). */
int uninstall_addcont_available(void);
int uninstall_addcont(const char *title_id, const char *label, uint32_t *rc_out);

/* Re-establish only the nullfs bind /system_ex/app/<title_id> -> src_path
 * (step 4 of register_title_from_path, with its /system_ex rw remount and
 * eboot.bin checks) for a title that is still registered with Sony but whose
 * bind did not survive a reboot. No Sony call, no copies, no app.db write.
 * 0, or -1 with *err_reason_out set. */
int register_remount_nullfs(const char *title_id, const char *src_path,
                           const char **err_reason_out);

/* One title of the folder re-bind pass (folder_rebind.h, #1084): binds the folder its mount.lnk
 * names at /system_ex/app/<title_id> again when the title is ours, not attached, its folder is there
 * and no mount payload runs (`mounter_running`). `failures`: its failed binds since the helper
 * started. The source path read goes to `src_out` (may be NULL); a failed bind's reason to
 * *err_out. Never calls Sony. Serialised with unregister_title_ex. */
folder_rebind_action_t register_rebind_folder_title(const char *title_id, int mounter_running, int failures,
                                                    char *src_out, size_t src_cap, const char **err_out);

/* Launch an already-registered title via sceLncUtilLaunchApp. The title
 * must already be in app.db; this does not register. On firmware where
 * the service is unavailable, returns -1 with reason
 * "launch_service_unavailable".
 *
 * `reason_buf`/`reason_cap` (optional; pass NULL/0 to opt out): caller-
 * owned scratch the formatted failure reasons are written into. The
 * mgmt server runs one thread per client connection, so the previous
 * function-local `static` reason buffers were a data race when two
 * clients issued APP_LAUNCH concurrently (and `__thread` is off the
 * table — the SDK's emutls breaks rtld lib_init on PS5). On failure,
 * *err_reason_out points either at a string literal or at reason_buf. */
int launch_title(const char *title_id,
                 const char **err_reason_out,
                 char *reason_buf, size_t reason_cap);

/* Fill out_json (pre-allocated, at least out_cap bytes) with a JSON
 * object shaped like:
 *   {"apps":[{"title_id":"PPSA00123","title_name":"Foo",
 *             "src":"/mnt/ps5upload/foo","image_backed":true}, ...]}
 * where src is the path written into /user/app/<title_id>/mount.lnk
 * (empty if we did not manage the registration) and image_backed is
 * true if a mount_img.lnk is present alongside (meaning the source
 * lives inside a mounted disk image that must stay mounted for the
 * title to stay launchable).
 *
 * Sets *out_written to the JSON byte count on success. Returns -1 on
 * any failure (sqlite unavailable, app.db read error, buffer too
 * small). */
int list_registered_titles_json(char *out_json,
                                size_t out_cap,
                                size_t *out_written,
                                const char **err_reason_out);

/* Open the PS5's built-in web browser via sceSystemServiceLaunchApp
 * on the NPXS20001 title_id. Returns 0 on success, -1 if the launch
 * service isn't available on this firmware. */
int register_browser_launch(void);







/* Called once at payload init. Resolves dlopen handles and function
 * pointers for libSceAppInstUtil, libSceLncService, and libsqlite3.
 * Missing libraries are tolerated; individual APIs will fail with
 * a specific err_reason when invoked, not at init. */
void register_module_init(void);

#endif /* PS5UPLOAD2_REGISTER_H */
