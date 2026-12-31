/* The console page's package preview and install, and its payload loading (webui_pkg.c).
 *
 * Preview: POST /api/pkg/info {"path"} reads the package's header on the console (pkg_info.c) and
 * answers its title, ids, version, kind, platform, size and required firmware; POST /api/pkg/icon
 * {"path"} answers its icon0.png.
 *
 * Install: POST /api/pkg/install {"path"[,"replace":true]} runs AVA1_JOB_OP_PKG_INSTALL, one at a
 * time, the way the PC app installs a package already on the console (engine install/mod.rs,
 * client pkgLibrary _execConsolePath / _execExternal):
 *   - a package on a USB drive or extended storage (/mnt/usbN, /mnt/extN) is first copied to
 *     WEBUI_PKG_STAGE_DIR as <ContentID>.pkg (Sony's installer treats a /mnt/usb path as a slow
 *     download task), and the copy is removed once Sony has read all of it;
 *   - the PS5Upload installer daemon (127.0.0.1:9115, embedded in the helper: webui_installer.h) is
 *     brought up through the ELF loader on 127.0.0.1:9021 when it is not answering, or is older;
 *   - the daemon serves the package to Sony's installer over loopback; the job follows its bytes,
 *     then (a game) waits for the title's app.pkg to appear. A full game that is already installed
 *     is refused unless "replace" (Sony removes the installed copy first, and a failure leaves
 *     neither); a title running from a disk image is refused.
 * Progress: bytes (the staging copy, then the bytes Sony read); the message is the phase
 * ("pkg_install_staging", "_starting", "_installing", "_finishing") or, on a failure, the cause.
 * Result: {"title_id","content_id","kind","verdict":"installed"|"delivered"}.
 *
 * Payloads: POST /api/payload/load {"path"} sends a .elf/.bin (an ELF, at most WEBUI_PAYLOAD_MAX)
 * to the loader on 127.0.0.1:9021, never while an install runs, never a ps5upload helper (that
 * would replace the helper serving this page), and serialized with the install's daemon send. */
#ifndef PS5UPLOAD_WEBUI_PKG_H
#define PS5UPLOAD_WEBUI_PKG_H

#include <stddef.h>
#include <stdint.h>

#include "install_cancel.h"

#define WEBUI_PKG_STAGE_DIR "/user/data/ps5upload/pkg_temp"
#define WEBUI_LOADER_PORT 9021
#define WEBUI_INSTALLER_PORT 9115
#define WEBUI_PAYLOAD_MAX (64u * 1024u * 1024u)
/* Free space the staging copy leaves on internal storage. */
#define WEBUI_PKG_STAGE_MARGIN (1024ull * 1024ull * 1024ull)

/* /api/pkg/info's JSON into out. 200, or an HTTP status with *cause set (a token). */
int webui_pkg_info_json(const char *path, char *out, size_t cap, const char **cause);

/* The package's icon0.png, malloc'd into *png. 200, or an HTTP status with *cause set. */
int webui_pkg_icon(const char *path, uint8_t **png, size_t *len, const char **cause);

/* Whether an install of `path` may start now (the checks the job repeats): 200, or 400/403/404/409
 * with *cause ("pkg_install_busy", "pkg_install_already_installed", "pkg_install_image_mounted",
 * "pkg_not_pkg", ...). `path` may be a package on a saved share ("smb://<id>/<path>.pkg"): the job
 * streams it from there (#1073). Another device holding the console's install lock (an app's queue)
 * is 409 "pkg_install_busy_by" with its name in `who`, or "title_busy" when it installs this title. */
int webui_pkg_install_check(const char *path, int replace, const char **cause, char *who, size_t who_cap);

/* Name on the PS5 (#1140, pkg_name.h): POST /api/pkg/name {"path"} answers the names a package on
 * the console holds and whether they can be changed (pkg_name_names_json plus "writable": the file
 * can be written where it is). 200, or a status with *cause ("pkg_name_share": a package on a share,
 * which is not a file here; "pkg_name_unreadable" with the reason in detail; "pkg_name_journal": an
 * earlier cut-off rename could not be put back) and the reason in detail (may be ""). */
#include "pkg_name.h"
int webui_pkg_name_json(const char *path, char *out, size_t cap, const char **cause, char *detail, size_t dcap);

/* POST /api/pkg/rename: changes the names in place (pkg_name_apply) unless someone reads or changes
 * the file (an install served from it, a copy, an upload: 409 "pkg_name_busy" with the holder in
 * detail) or it can't be written ("pkg_name_read_only", 409). A rule that refuses is 400
 * "pkg_name_refused" with the reason in detail; on any failure the file is as it was. */
int webui_pkg_rename(const char *path, const pkg_name_change_t *chg, char *out, size_t cap, const char **cause,
                     char *detail, size_t dcap);

/* The app's way to both (management method pkg.name, #1230): {"op":"read","path"} ->
 * {"ok":true,"names":{..}}, {"op":"rename","path","name"[,"all_languages":true]} ->
 * {"ok":true,"renamed":{..}}, or {"ok":false,"err":"<cause>","detail":"<reason>"}. Returns the
 * length written into out, or -1 when it does not fit. */
#define WEBUI_PKG_NAME_CALL_MAX (128u * 1024u)
int webui_pkg_name_call(const char *body, size_t n, char *out, size_t cap);

/* Registers AVA1_JOB_OP_PKG_INSTALL with ava1_op.c. */
void webui_pkg_register_ops(void);

/* installer.ensure (leases.h): brings the bundled installer daemon up, or keeps the one that serves.
 * asker_hex: the device that asks. {"ok":true,"listening","sent","version","state","reason","error",
 * "bundled"} into out. */
int webui_pkg_installer_ensure_json(const char *asker_hex, char *out, size_t cap);

/* 1 while a package install runs. */
int webui_pkg_installing(void);

/* Cancel on the console an install Sony's installer has taken (#1017; install_cancel.h): the
 * console's download task for `content_id` (a package of `kind`: game, app, patch, dlc) is stopped
 * and unregistered, and the PS5 deletes what it installed so far. With `content_id` NULL or "", or
 * the same as this helper's own running install, that install is the one cancelled, and its job
 * ends as cancelled. 0 done; -1 refused with r->cause ("no_install" when no content id was given
 * and none of ours runs). Off (r->cause "unsupported") unless install_cancel_available. */
int webui_pkg_console_cancel(const char *content_id, const char *kind, ic_result_t *r);

/* "game"/"app"/"patch"/"dlc" of the install Sony has taken from this helper, and its content id
 * (cap 40), when one runs: 1, else 0. */
int webui_pkg_taken(char *content_id, size_t cap, char *kind, size_t kind_cap);

/* Sends the payload at `path` to the loader. 200 with *sent, or an HTTP status with *cause
 * ("payload_not_elf", "payload_too_large", "payload_is_helper", "pkg_install_busy",
 * "loader_unreachable", "loader_send_failed", ...). */
int webui_payload_load(const char *path, uint64_t *sent, const char **cause);

#endif
