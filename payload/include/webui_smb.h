/* The console page's network-share routes (webui_api.c's table lists them). Saved shares live in
 * the helper (smb_shares.h); everything that talks to a server goes to the SMB daemon
 * (smb_client.h), started on first use.
 *
 *   /api/smb/shares                        -> {"shares":[share...]}   (no password, ever: has_password)
 *   /api/smb/discover {server,user,password,domain}
 *                                          -> {"host","port","share","path","shares":[{"name","remark"}]}
 *   /api/smb/save {id?,name,proto?,server,share,user,password?,domain,start_path,base?,from_root?,
 *                  host_key?,user_agent?,ssh_key?,drop_key?}
 *       signs in and opens start_path first; a missing "password" with an id keeps the saved one
 *                                          -> {"share":share,"dialect"}
 *       WebDAV/WebDAVS only: user_agent is optional printable ASCII (max 256 bytes after space
 *       trimming; empty uses "ps5upload"). On an edit, omitting it keeps the saved value only
 *       while the connection remains WebDAV; explicit "" resets it. Other protocols ignore it.
 *   /api/smb/remove {id}                   -> {}
 *   /api/smb/list {path,offset,limit}      -> {"entries":[{"name","kind","size","mtime"}],"more","next"}
 *   /api/smb/stat {path,missing_ok}        -> {"kind","size","mtime"} | {"missing":true}
 *   /api/smb/mkdir {path}                  -> {}
 *   /api/smb/copy {src,dest,overwrite}     -> {"job"}  one side "smb://<id>/<path>", the other a
 *       console path (checked against the helper's own read / write policy)
 *   /api/smb/delete {path}                 -> {"job"}  a file or folder tree on a share
 *   /api/smb/rename {from,to}              -> {}  inside one folder, never over something (a Replace's swap)
 *   /api/smb/job {job} | /api/smb/cancel {job} | /api/smb/jobs
 * share = {"id","name","proto","host","port","share","user","domain","start_path","base","from_root",
 *          "host_key","user_agent","has_password","has_key","path"}. user_agent is always a string
 *          in replies ("" = default or not applicable) and never a secret.
 * Errors: {"error":token}; a server that refused the sign-in is 403 smb_auth (never 401: the page
 * reads 401 as "reload, the helper restarted"). */
#ifndef PS5UPLOAD_WEBUI_SMB_H
#define PS5UPLOAD_WEBUI_SMB_H

#include <stddef.h>
#include <stdint.h>

void webui_smb_shares(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_discover(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_save(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_remove(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_list(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_stat(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_mkdir(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_copy(const char *b, size_t n, uint8_t *out, int fd);
/* Settings -> "Faster copy from network shares" (#1017, on by default): every copy from a share started
 * after this asks the daemon to read ahead, several reads at once (smb/smbd_copy.h); off, one at a time. */
void webui_smb_set_read_ahead(int on);
int webui_smb_read_ahead(void);
/* Concurrent ranged GETs for WebDAV downloads: 4, 6, 8, 12, 14 or 16, default 4. The getter
 * normalizes an unsupported value to the default; each new copy snapshots it into its request. */
void webui_smb_set_webdav_conns(int n);
int webui_smb_webdav_conns(void);
void webui_smb_delete(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_rename(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_job(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_cancel(const char *b, size_t n, uint8_t *out, int fd);
void webui_smb_jobs(const char *b, size_t n, uint8_t *out, int fd);

/* The game library (#498): POST /api/library/scan {source} starts the daemon's scan of a saved share
 * (source = its id; the share's start_path is walked) or of the console's drives (source "console")
 * -> {"job"}, read and cancelled like a copy (/api/smb/job, /api/smb/cancel). The result is
 * SMBD_LIB_DIR/<source>.json and its covers (smb/smbd_library.h), read by the page with /api/fs/read. */
void webui_library_scan(const char *b, size_t n, uint8_t *out, int fd);
/* The same scan without a page (library_manifest.h rescan): 1 started, 0 refused. */
int webui_library_rescan(const char *source, const char *by);

/* The PC app's side of the same saved shares (mgmt smb.shares_list / _save / _remove): the reply
 * JSON into out, its length. {"ok":true,"shares":[share...],"max"} | {"ok":true,"share":share,
 * "dialect"} (after the same sign-in check as /api/smb/save) | {"ok":true}; a refusal is
 * {"ok":false,"err":token[,"detail"]}. Never a password. */
int webui_smb_pc_list(char *out, size_t cap);
int webui_smb_pc_save(const char *b, size_t n, char *out, size_t cap);
int webui_smb_pc_remove(const char *b, size_t n, char *out, size_t cap);

/* The same for console.tasks and console.task_cancel: the daemon's job list as JSON text (malloc'd,
 * the caller frees it; NULL when there is no daemon or it does not answer soon; never starts one),
 * and stopping job `id` (32 lowercase hex). 0, or -1 with a token in err. */
char *webui_smb_pc_jobs(void);
int webui_smb_pc_cancel(const char *id, char *err, size_t err_cap);

/* The HTTP status for a daemon / route error token (pure, host-tested). */
int webui_smb_http_status(const char *token);

/* Stream install (#1073, smb/smbd_serve.h): the SMB daemon serves the package at `smb_path`
 * ("smb://<share id>/<path>") to Sony's installer on the console's loopback. The daemon's reply
 * {"session","port","size","name","title_id","content_id","title","version","category","kind"} (heap;
 * free it), or NULL with `err` set (a daemon or share token, "unknown_share", "bad_path").
 * `rename_name` (NULL or "": none): Name on the PS5 (#1140), the package served renamed (the file on
 * the share is not changed); the reply then has "renamed" (the name served) or "rename_error" (why
 * it is served under its own name). A daemon that has neither does not know renames. */
char *webui_smb_serve_start(const char *smb_path, const char *rename_name, int rename_all, char *err, size_t err_cap);
/* The same for a package in parts on the PS5 (#1317, include/pkg_parts.h): `first` is the first
 * part's path, already allowed and checked by the caller. The reply also has "parts". `err` is then
 * the daemon's token or pkg_parts_check's sentence token ("pkg_part_missing: <name>"): give it
 * PKG_PARTS_WHY_MAX. */
char *webui_smb_serve_parts(const char *first, char *err, size_t err_cap);
/* The names a package on a share holds (#1140): pkg_name_names_json's object from the daemon (heap;
 * free it; it may be {"error":..,"detail"}), or NULL with a token in err. */
char *webui_smb_pkg_names(const char *smb_path, char *err, size_t err_cap);
/* The session's status (heap), or NULL with `err` ("unknown_job" once the daemon is gone). */
char *webui_smb_serve_status(const char *session, char *err, size_t err_cap);
void webui_smb_serve_stop(const char *session);
/* Minion's library care (webui_care.c). The lease key of a share path "smb://<id>/<rel>"
 * (leases.h: share:<scheme>://<host>/<root>[/rel], as the daemon names its jobs): 0, or -1 for an
 * unknown share. And one daemon op (stat, mkdir, rmdir, move with `to` on the same share) on a
 * saved share: the reply
 * (malloc'd: the caller frees it; it may hold {"error":..}), or NULL with a token in err. */
int webui_smb_lease_key(const char *smb_path, char *out, size_t cap);
char *webui_smb_care_op(const char *op, const char *smb_path, const char *to_smb_path, char *err, size_t err_cap);

#endif
