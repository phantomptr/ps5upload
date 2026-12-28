/* The lease table, the console journal and the library cache wired to the running helper
 * (lease_runtime.c, console only): device liveness and names from AVA1 and the mesh, implicit leases
 * from the work the helper tracks, job events, the mesh lock aliases, and what the page and the
 * management methods call. The pure parts are leases.c, lease_guard.c, console_events.c and
 * library_manifest.c (host-tested). */
#ifndef PS5UPLOAD_LEASE_RUNTIME_H
#define PS5UPLOAD_LEASE_RUNTIME_H

#include <stddef.h>
#include <stdint.h>

#include "leases.h"

/* Once at start, before the AVA1 server takes calls. */
void lease_runtime_start(void);

/* STATUS_ACK's "caps" object, including whether this helper carries the 14.xx GPU decryption
 * companion (omitted by older helpers). */
const char *lease_runtime_caps_json(void);

/* The AVA1 data layer's may_write: 0 when a change (a delete, a move, an install's exclusive
 * hold) covers `path`, so no new upload or copy starts writing there. */
int lease_runtime_may_write(const char *path);
/* The same for a delete that is starting: `path` is the folder, `asked` the path as its request named
 * it. Its own lease does not count: the table may already hold it, and the delete then refused itself
 * (#1101). Another operation's still refuses it. */
int lease_runtime_may_delete(const char *path, const char *asked);

/* An SMB daemon job the page started (webui_smb.c): its daemon id and what it touches, as lease
 * keys ("share:smb://host/share/x" or "path:/data/x"; "" for none). It holds implicit leases
 * while the daemon says it runs. */
void lease_runtime_smb_note(const char *job_id, const char *read_key, const char *write_key,
                            const char *change_key, const char *label);

/* The mesh lock aliases (mesh.c, MESH_LOCK): called before the mesh's own lock. Returns the reply
 * length when the lease table answers (the lock is someone else's here: got:false), or -1 to let
 * the mesh go on. After the mesh answered got:true, lease_runtime_mesh_after keeps the lease;
 * after got:false or a release it lets it go. */
int lease_runtime_mesh_before(const uint8_t caller[32], const char *body, size_t n, char *out, size_t cap);
void lease_runtime_mesh_after(const uint8_t caller[32], const char *body, size_t n, const char *reply);

/* A console-held lease for the helper's own work (the page's install): keys as in leases.h, taken
 * at once or not at all. The id, or 0 with *hit filled when someone else holds one. */
uint64_t lease_runtime_console_take(const char *const *keys, const int *modes, int n, const char *client,
                                    const char *label, lease_hit_t *hit);
/* Keeps a console lease alive while its work runs (call at least every LEASE_RENEW_S). */
void lease_runtime_console_renew(uint64_t id);
void lease_runtime_console_release(uint64_t id);

/* The page's install of `path` (a job the guard noted) is for title_id, named `name`: its implicit
 * lease gets the title too, and the label "Installing <name>". */
void lease_runtime_install_info(const char *path, const char *title_id, const char *name);

/* The other files that install reads (#1317, a package in parts): their paths, one per line, NULL
 * when there are more than LEASE_PARTS_MAX. Each is held for reading; NULL holds their folder. */
#define LEASE_PARTS_MAX 12
void lease_runtime_install_parts(const char *path, const char *paths);

/* The page's routes: /api/leases, /api/leases/check {keys, client}, /api/events {since, boot,
 * wait_ms}: their JSON replies. */
int lease_runtime_list_json(char *out, size_t cap);

/* The journal's tick: observes the job table and the SMB daemon's jobs (task.* events, library
 * changes when a job that wrote ends) and refreshes the implicit leases. At most once a second,
 * one caller at a time. */
void lease_runtime_tick(void);
/* Something started (a job, an SMB copy): the next tick runs at once instead of waiting its second. */
void lease_runtime_tick_soon(void);

#endif
