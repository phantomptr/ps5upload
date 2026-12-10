/* "Install through <computer>" (#1170): a package on a saved network share, installed by a
 * PS5Upload engine instead of by the console itself. The console page only asks: an engine that has
 * the same share saved offers to do it, polls for a request, and runs its own install.
 *
 * Why: a USB Ethernet adapter the helper drives (payload/usbnet) only takes connections from the
 * network, so an install the console reads from a share itself goes over the built-in port. An
 * install an engine runs dials the console, and so can use the adapter.
 *
 * Memory only. Each engine that polls (management method install.help) has one slot: what it offers
 * (its name, the saved shares it can open; gone INSTALL_HELP_OFFER_MS after its last poll) and at
 * most one request from the page. One request at a time on the whole console.
 *
 *   waiting -> taken -> running -> done | failed
 *     waiting for INSTALL_HELP_TAKE_MS          -> failed "not_taken"
 *     taken / running, no report for INSTALL_HELP_LOST_MS -> failed "lost" (a later report of the
 *       same request takes it up again: the install goes on without the console hearing of it)
 *     stopped on the page: a waiting one fails as "cancelled" at once; a taken one is marked, the
 *       engine's next poll is told, and it ends when the engine says so
 *   An ended request is kept INSTALL_HELP_KEEP_MS for the page to read.
 *
 * Nothing here holds, logs or sends a password: the engine signs in to the share with its own. */
#ifndef PS5UPLOAD_INSTALL_HELP_H
#define PS5UPLOAD_INSTALL_HELP_H

#include <stddef.h>

#define INSTALL_HELP_ENGINES 4
#define INSTALL_HELP_FILES 4 /* packages in one request: a game, then its update ... */
#define INSTALL_HELP_OFFER_MS 30000LL
#define INSTALL_HELP_TAKE_MS 20000LL
#define INSTALL_HELP_LOST_MS 60000LL
#define INSTALL_HELP_KEEP_MS 600000LL
#define INSTALL_HELP_REQ_MAX 16384u
#define INSTALL_HELP_OUT_MAX 49152u

/* The management method. Body
 *   {"op":"poll","id":"<16..64 hex>","name":"NAS","shares":["3fa2c1d0",...]
 *    [,"req":N,"state":"taken|running|done|failed","percent":0..100,"part":0..,"bytes_done":N,
 *      "bytes_total":N,"reason":"token","note":"token"]}   (the bytes of that package, when known)
 *   {"op":"bye","id":".."}  (the offer is withdrawn)
 * Answer {"ok":true[,"request":{"id","share","paths":[..],"title","replace","rename","rename_at",
 * "rename_all"}][,"cancel":N]}: `request` is given on every poll until the engine reports it taken;
 * `cancel` names the request the engine must stop. A refusal is {"ok":false,"err":"<token>"}.
 * Its length, or -1 when cap cannot hold it. */
int install_help_call(const char *body, size_t n, long long now_ms, char *out, size_t cap);

/* The page's routes: each writes a JSON answer into out (NUL-terminated) and returns the HTTP
 * status; a refusal is {"error":"<token>"}.
 *   list    -> {"offers":[{"engine","name","shares":[..]}],
 *               "requests":[{"id","engine","name","title","state","percent","part","parts","reason",
 *                            "note","stopping"[,"bytes_done","bytes_total"][,"elapsed_s"]}]}
 *              (the last three while it runs)
 *   request {"engine","paths":["smb://<share>/<path>",..],"name","replace"?,"rename"?,"rename_at"?,
 *            "rename_all"?} -> {"id":N}
 *   cancel  {"id":N} -> {} */
int install_help_list(long long now_ms, char *out, size_t cap);
int install_help_request(const char *body, size_t n, long long now_ms, char *out, size_t cap);
int install_help_cancel(const char *body, size_t n, long long now_ms, char *out, size_t cap);

/* Forgets everything (tests). */
void install_help_reset(void);

#endif
