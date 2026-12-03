/* The shared library cache: one surface's library scan is everyone's (cross-surface sync, R2).
 *
 * The SMB daemon's scans already write SMBD_LIB_DIR/<source>.json and covers (smbd_library.h).
 * This keeps a manifest beside them, SMBD_LIB_DIR/manifest.json:
 *
 *   {"v":1,"sources":{"<source>":{"rev":N,"scanned_at":<unix s>,"scanned_by":"<device name>",
 *                                 "bytes":N,"count":N,"mtime":<unix s>}}}
 *
 * source: "console" (the console's own drives) or a saved share's id (smb_shares.h).
 *
 * rev rises when the scan result changes (its size or mtime moved), and when our own work changes
 * something under the source: a job that ends having written, moved or deleted there calls
 * libman_touched (helper-side jobs, uploads, NAS jobs), which bumps rev and emits library.changed
 * {source, paths, rev}. Outside changes (other NAS users, other tools) cannot be watched on a
 * share: a source whose scan is older than LIBMAN_STALE_S says "stale":true, and a get with
 * "refresh":true starts a rescan in the background (joining a scan of that source that already
 * runs). Destructive actions never trust the cache: they stat again when they apply.
 *
 * ---- the management method (library, AVA1 method 211, MgmtText JSON) ----
 *
 *   {"op":"list"}  -> {"ok":true,"sources":[S...]}
 *   {"op":"get","source":"console","if_rev":N,"refresh":false}
 *       -> {"ok":true,"not_modified":true,"rev":N}
 *       -> {"ok":true,"not_modified":false,"source":S}     read S.path with fs.read (paged)
 *   {"op":"rescan","source":"console"}  -> {"ok":true,"started":bool,"joined":bool}
 *
 *   S = {"source","rev","scanned_at","scanned_by","count","bytes","stale":bool,"scanning":bool,
 *        "path":"/data/ps5upload/library/<source>.json","icons":"/data/ps5upload/library/icons"}
 *
 * The result file's layout is smbd_library.h's; covers are files in icons/ (read by name).
 * Unknown source: {"ok":false,"err":"unknown_source"}. */
#ifndef PS5UPLOAD_LIBRARY_MANIFEST_H
#define PS5UPLOAD_LIBRARY_MANIFEST_H

#include <stddef.h>
#include <stdint.h>

#define LIBMAN_SOURCES_MAX 34        /* "console" + LIB_SOURCE_MAX shares, with room */
#define LIBMAN_STALE_S (6 * 3600)
#define LIBMAN_REPLY_MAX (24u * 1024u)

/* Where the cache lives (tests point it elsewhere before any call). */
void libman_set_dir(const char *dir);

/* Our own work changed `path` (absolute console path) or share `share_id` + share-relative
 * `path` (share_id NULL for a console path). Finds the source, bumps its rev, emits
 * library.changed. Cheap: no I/O but the manifest write, done off the caller's lock. */
void libman_touched(const char *share_id, const char *path);

/* A scan of `source` was asked for by `device_name` (shown as scanned_by once it lands). */
void libman_scan_started(const char *source, const char *device_name);

/* Starts a rescan of `source` through the SMB daemon, or joins one that runs. Hook set by the
 * helper (webui_smb.c); tests set a fake. Returns 1 started, 2 joined, 0 refused. */
void libman_set_rescan(int (*rescan)(const char *source, const char *device_name));

/* The management method. caller_name: the asking device's shown name. */
int libman_call(const char *caller_name, const char *body, size_t n, char *out, size_t cap);

/* The source's rev (0: unknown source or never scanned). */
uint64_t libman_rev(const char *source);

#endif
