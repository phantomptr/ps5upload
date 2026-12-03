/* Minion's library care routes (src/webui_care.c), all POST with a JSON body:
 *
 *   /api/care/trash {path, title}          -> {"id"}   into its drive's PS5Upload trash (library_care.h)
 *   /api/care/trash/list {}                -> {"items":[{"id","drive","name","origin","when","by","title","size","is_dir"}]}
 *   /api/care/trash/restore {drive, id}    -> {}       back where it was
 *   /api/care/trash/empty {drive, id?}     -> {"removed":N}  one entry, or the drive's whole trash
 *   /api/care/delete {path: "smb://<id>/<p>"} -> {"job"}  a share has no trash: deleted for good
 *   /api/care/organize/preview {scope, moves:["<from>\t<to>",...]}
 *                                          -> {"token", "scope","when","total","done","undone","skipped",
 *                                              "moves":[{"from","to","state":"P|S","why","size","is_dir"}]}
 *   /api/care/organize/apply {token}       -> {"started":true}   then /api/care/organize/status
 *   /api/care/organize/undo {}             -> {"started":true}   the last apply, from its journal
 *   /api/care/organize/status {}           -> {"running","undo","result":<plan JSON>|null}
 *   /api/care/organize/last {}             -> the last apply's plan JSON (its journal), or {"none":true}
 *   /api/care/check/start {path, kind}     -> {"started":true}   kind: pkg | folder | image | archive
 *   /api/care/check/status {}  /api/care/check/cancel {}
 *   /api/care/unmount {path, image?}       -> /api/volumes/unmount's answer, under a change lease
 *   /api/care/leases {}                    -> {"leases":[...]}  diagnostics
 *
 * Errors: {"error":token,"message"?}. A lease refusal is 409 with the leases.h token (path_writing,
 * path_reading, path_changing, ...) and its plain message; a registered or mounted source is 409
 * bound_registered / bound_mounted; a destructive route asked from another device while LAN access
 * is off is 403 remote_off. */
#ifndef PS5UPLOAD_WEBUI_CARE_H
#define PS5UPLOAD_WEBUI_CARE_H

#include <stddef.h>
#include <stdint.h>

/* At helper start: removes what has been in a trash 7 days. */
void webui_care_start(void);

void webui_care_trash(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_trash_list(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_trash_restore(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_trash_empty(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_delete(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_organize_preview(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_organize_apply(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_organize_undo(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_organize_status(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_organize_last(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_check_start(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_check_status(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_check_cancel(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_unmount(const char *b, size_t n, uint8_t *out, int fd);
void webui_care_leases(const char *b, size_t n, uint8_t *out, int fd);

#endif
