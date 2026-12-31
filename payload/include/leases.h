/* The console's lease table: who is using what on this PS5, so the app, Minion, every engine and the
 * helper's own work never trip over each other (cross-surface sync, R2/R3).
 *
 * A lease says "this work uses these things, in this mode, until it ends". The helper is the only
 * place leases live; every surface asks it. A lease is never security: tools outside PS5Upload
 * ignore it, so every destructive step still re-checks what is on disk.
 *
 * ---- keys ----
 *
 *   slot:<name>        one per console: slot:install, slot:convert, slot:cleanup
 *   title:<TID>        a title id (PPSA01234, CUSA01234): installs, registers, mounts of one game
 *   path:<abs path>    a file or folder on the console
 *   share:<scheme>://<host>/<share>[/path]   a path on a network share the console uses
 *                      (scheme smb today, later ftp, webdav, sftp; host and share lower case)
 *   drive:<mount>      a whole drive (unmount, eject): /mnt/usb0, /mnt/ext1
 *
 * Two keys overlap when:
 *   - slot, title: they are equal (a title id compares case-insensitively);
 *   - path: one is the other or a folder above it, either way, after lease_canon_path (".." and
 *     "." refused, "//" and a trailing "/" folded, case folded on case-insensitive drives:
 *     /mnt/usbN, /mnt/extN). When both were taken with the device number of their drive
 *     (lease_req_t.dev) and those match, the parts below the drive root are compared too, so a USB
 *     drive that came back as /mnt/usb1 still meets a lease taken as /mnt/usb0;
 *   - share: the same share and overlapping paths (compared case-insensitively: shares are);
 *   - drive: a path or drive key under that mount.
 *
 * ---- modes ----
 *
 *   read       reads it (copy out, hash, install from a package, check the copy)
 *   write      creates or adds to it (upload, copy into, download to)
 *   change     moves, renames, deletes, overwrites, unregisters, unmounts it
 *   exclusive  the only holder (slots and titles are always exclusive, whatever mode is asked)
 *
 * When keys overlap and the holders differ:
 *
 *              read      write                         change
 *   read       ok        warn (still_arriving)         conflict
 *   write      warn      warn (also_writing); conflict conflict
 *                        when the keys are equal and
 *                        either is LEASE_F_FILE
 *   change     conflict  conflict                      conflict
 *
 * "Holders differ" means: not the same lease id and not the same owner (device + client). Work the
 * helper derives by itself (implicit leases) always counts, even against its own device, so a
 * delete of a folder your own upload is still writing is refused too.
 *
 * ---- owners and liveness ----
 *
 * owner = {surface, device, client, job}:
 *   surface  minion | app | engine_queue | api | mcp | helper
 *   device   the 64-hex AVA1 key of the device, or "console" for Minion and the helper's own work
 *   client   the window or engine instance (the mesh client id); "" when the caller does not say
 *   job      what the lease belongs to: an AVA1 job id, smb:<id>, queue:<n>, inst:<n>, ...
 *
 * An explicit lease (lease.take) lives LEASE_TTL_DEFAULT_S (90 s) and the holder renews it every
 * LEASE_RENEW_S (30 s). It also dies at once when its device has no live AVA1 session. Device
 * "console" is always live: Minion's leases are tied to its jobs, not to a session.
 *
 * Implicit leases are derived by the helper from work it already tracks (lease_implicit.c, never a
 * client call): AVA1 upload roots (write), the page's and the apps' fs jobs (their mode), the SMB
 * daemon's jobs (share keys), the installer daemon's running install (slot:install + title +
 * path read), convert and cleanup (their slots). They live exactly as long as that work, so an old
 * engine that never heard of leases is still covered.
 *
 * ---- fencing ----
 *
 * Every lease has an id that is also its fencing number: ids only rise (they start from the wall
 * clock at helper start, so an id from before a restart never matches a new lease). A destructive
 * apply planned under a lease passes that id; lease.fence (or leases_fence_ok) answers whether that
 * very lease is still held. A holder that paused past its TTL cannot apply a stale plan.
 *
 * ---- aliases ----
 *
 * The 8.0.0 mesh lock names keep working (mesh.c MESH_LOCK): "install" is slot:install, and
 * "write:<p>" is path:<p> in write mode. An older app's lock therefore joins this table, and a
 * Minion install answers an older app's "install" lock with got:false, by_name "This PS5".
 *
 * ---- lock order ----
 *
 * The table's mutex is a LEAF: nothing under it does I/O, calls Sony, takes another lock, calls a
 * hook or emits an event while holding it (events are queued and sent after unlocking). Device
 * liveness and implicit leases are gathered BEFORE the mutex is taken. So a lease call is safe
 * from anywhere, including with sony_api_lock or g_register_lock held, but never inside a
 * kernel_rw_lock window (nothing should be).
 *
 * ---- waiting ----
 *
 * lease.take may wait (wait_ms <= LEASE_WAIT_MAX_MS) for a conflicting lease to end. At most
 * LEASE_WAITERS_MAX calls wait at once; past that a take answers at once (err "busy_waiters"), so
 * waiting callers can never use up the page's or the RPC workers.
 *
 * ---- the management method (lease, AVA1 method 209, MgmtText JSON) ----
 *
 *   {"op":"take","keys":[{"key":"path:/data/x","mode":"write","file":false},...],
 *    "ttl":90,"label":"Uploading X","surface":"app","client":"<id>","job":"","wait_ms":0}
 *     -> {"ok":true,"got":true,"id":N,"until":<wall ms>,"warn":[W...]}
 *     -> {"ok":true,"got":false,"conflict":C}
 *   {"op":"renew","id":N,"ttl":90}         -> {"ok":true,"got":true,"until":...} | {"ok":true,"got":false,"err":"lease_unknown"}
 *   {"op":"release","id":N}                -> {"ok":true}
 *   {"op":"check","keys":[...],"client":"<id>"}  -> {"ok":true,"free":true,"warn":[W...]} | {"ok":true,"free":false,"conflict":C}
 *   {"op":"fence","id":N}                  -> {"ok":true,"held":true|false}
 *   {"op":"list"}                          -> {"ok":true,"rev":R,"leases":[L...]}
 *
 *   L = {"id","key","mode","surface","device","device_name","client","job","label","implicit":bool,
 *        "until":<wall ms, 0 for implicit>,"file":bool}
 *   C = {"token","key","mode","id","surface","device","device_name","label","message"}
 *   W = {"token","key","device_name","label","message"}
 *
 *   token (refusal):  install_busy title_busy path_writing path_reading path_changing slot_busy
 *                     drive_busy share_busy
 *   token (warning):  also_writing still_arriving
 *   message: the plain English text (section 2.4 of the design); apps show their own translation
 *   of the token with device_name and label filled in, and fall back to message.
 *   A caller's device and the "console" device are named by device_name ("This PS5" for console).
 *
 * The helper's own entry points (delete, rename, move, overwrite, unregister, unmount, install and
 * the page routes) check leases themselves (lease_guard.h) and refuse with AVA1 ERR_BUSY and the
 * cause "<token>: <message>", which every older app shows as it is.
 */
#ifndef PS5UPLOAD_LEASES_H
#define PS5UPLOAD_LEASES_H

#include <stddef.h>
#include <stdint.h>

#define LEASES_MAX 128           /* keys held at once, explicit and implicit together */
/* Slots only implicit leases (running work: uploads, installs, deletes) may use: a device that fills
 * the table with its own takes must not make running work invisible to every check. */
#define LEASES_IMPLICIT_RESERVE 32
#define LEASE_KEYS_PER_TAKE 16   /* keys one take may hold */
#define LEASE_KEY_MAX 1040       /* "share:" + scheme/host/share + AVA1_MAX_PATH */
#define LEASE_LABEL_MAX 112      /* "Installing Astro Bot": already in the user's language */
#define LEASE_TTL_DEFAULT_S 90u
#define LEASE_TTL_MAX_S 600u
#define LEASE_RENEW_S 30u
#define LEASE_WAIT_MAX_MS 20000u
#define LEASE_WAITERS_MAX 4
#define LEASE_DEVICE_CONSOLE "console"
#define LEASE_CONSOLE_NAME "This PS5"
#define LEASE_REPLY_MAX (96u * 1024u)

typedef enum {
    LEASE_READ = 1,
    LEASE_WRITE = 2,
    LEASE_CHANGE = 3,
    LEASE_EXCLUSIVE = 4,
} lease_mode_t;

/* lease_req_t.flags */
#define LEASE_F_FILE 1u /* the key names one file (write/write on it conflicts instead of warning) */

/* What a conflict or warning answers (C and W above). */
typedef enum {
    LEASE_OK = 0,
    LEASE_WARN = 1,
    LEASE_CONFLICT = 2,
} lease_verdict_t;

typedef struct {
    char surface[16];  /* minion | app | engine_queue | api | mcp | helper */
    char device[65];   /* 64 hex, or "console" */
    char client[48];
    char job[48];
} lease_owner_t;

typedef struct {
    char key[LEASE_KEY_MAX]; /* canonical (lease_canon_key) */
    int mode;                /* lease_mode_t */
    unsigned flags;          /* LEASE_F_* */
    uint64_t dev;            /* st_dev of the path's drive, 0 when unknown (path keys only) */
    uint16_t rel;            /* where the part below the drive root starts in key (0: unknown) */
} lease_req_t;

typedef struct {
    const char *token;      /* static: install_busy, path_writing, also_writing, ... */
    uint64_t id;            /* the holder's lease */
    int mode;               /* the holder's mode */
    int implicit;
    char key[LEASE_KEY_MAX];
    lease_owner_t owner;
    char device_name[64];   /* "This PS5", a device's nickname/name, or "Another device" */
    char label[LEASE_LABEL_MAX];
} lease_hit_t;

/* One implicit lease, from work the helper tracks (lease_implicit.c). */
typedef struct lease_implicit_s {
    lease_req_t req;
    lease_owner_t owner;
    char label[LEASE_LABEL_MAX];
} lease_implicit_t;

/* What the table needs from the outside world. Every hook is called with the table's mutex
 * RELEASED (before it is taken, or after it is let go): the leaf rule. NULL hooks: no devices
 * online, no implicit leases, names "Another device", CLOCK_MONOTONIC / CLOCK_REALTIME. */
typedef struct {
    int (*online)(char (*out)[65], int max);              /* devices with a live AVA1 session */
    int (*implicit)(lease_implicit_t *out, int max);     /* lease_implicit.c */
    int (*name)(const char *device_hex, char *out, size_t cap); /* nickname, else its own name */
    uint64_t (*mono_ms)(void);
    uint64_t (*wall_ms)(void);
} lease_runtime_t;

/* ---- the table (leases.c; host-tested in payload/tests/lease_selftest.c) ---- */

/* Installs the hooks (the helper at start; tests with fakes). The struct is copied. */
void leases_set_runtime(const lease_runtime_t *rt);

/* Clears the table (start, tests). `id_base`: the first id (the helper passes wall ms). */
void leases_reset(uint64_t id_base);

/* Canonical form of a key as given by a caller ("path:/data//x/", "title:ppsa01234", "install",
 * "write:/data/x"). Mesh lock names are mapped here (aliases above). 0, or -1 when it is not a
 * valid key ("..", relative path, unknown kind, too long). *mode_hint is set for an alias
 * (LEASE_EXCLUSIVE for "install", LEASE_WRITE for "write:"), else left alone. Pure string work:
 * no I/O. lease_req_fill adds the drive identity (a stat, so never under any lease call). */
int lease_canon_key(const char *in, char *out, size_t cap, int *mode_hint);
/* A request for `key` in `mode` (canonicalised; for a path key on an existing drive, dev and rel
 * from stat). 0, or -1 for a key lease_canon_key refuses. */
int lease_req_fill(lease_req_t *r, const char *key, int mode, unsigned flags);
/* Pure: whether two canonical requests overlap (the rules above). Tests and the guard use it. */
int lease_keys_overlap(const lease_req_t *a, const lease_req_t *b);
/* Pure: the verdict for a new request `want` against a held one (`held`, its mode), when they
 * overlap: LEASE_OK, LEASE_WARN or LEASE_CONFLICT (the mode table above). */
int lease_mode_verdict(const lease_req_t *held, const lease_req_t *want);

/* Takes every key or none. 1 got (*id set), 0 a conflict (*hit filled), -1 bad request or the
 * table is full (fail closed: err "leases_full"). Warnings (not conflicts) go to
 * warn[0..*nwarn). wait_ms > 0: waits up to that long (capped at LEASE_WAIT_MAX_MS) for the
 * conflict to end; -2 when LEASE_WAITERS_MAX calls already wait. */
int leases_take(const lease_req_t *keys, int n, const lease_owner_t *owner, const char *label,
                uint32_t ttl_s, uint32_t wait_ms, uint64_t *id, lease_hit_t *hit, lease_hit_t *warn,
                int max_warn, int *nwarn);

/* 1 renewed, 0 unknown, expired or not that owner's (lease_unknown: take it again). */
int leases_renew(uint64_t id, const lease_owner_t *owner, uint32_t ttl_s);

/* Releases a lease. 1 released, 0 unknown. owner NULL: any owner (the helper ending its own work). */
int leases_release(uint64_t id, const lease_owner_t *owner);

/* Whether `keys` could be taken by `caller` now: LEASE_OK, LEASE_WARN (warn filled), or
 * LEASE_CONFLICT (*hit filled). Nothing is taken. caller NULL: nobody (every lease counts). */
int leases_check(const lease_req_t *keys, int n, const lease_owner_t *caller, lease_hit_t *hit,
                 lease_hit_t *warn, int max_warn, int *nwarn);

/* After `caller` was refused by `hit`: was that the caller's device's own running job (an implicit
 * lease with a job id), and nothing else? 1: every lease in the way of `keys` belongs to that one
 * job of the caller's device. 0: someone else is in the way too (or `hit` is not such a job), and
 * *other names who (hit itself when it is not the caller's own job). Lets the console's page pass
 * its own install's lease without letting a second holder through. */
int leases_only_own_job(const lease_req_t *keys, int n, const lease_owner_t *caller, const lease_hit_t *hit,
                        lease_hit_t *other);

/* leases_check against the table as it stands, calling NO hook (no implicit refresh, no liveness,
 * no names): for callers that hold a lock a hook would take again, such as the data layer's
 * may_write, which AVA1 calls with its own job-table locks held (the implicit hook reads that
 * table: a self-deadlock). LEASE_OK, LEASE_WARN or LEASE_CONFLICT. */
int leases_check_quick(const lease_req_t *keys, int n);
/* The same quick check for a running operation about its own folder: `self` (device and job) names the
 * operation, whose own lease is not in its way. Anyone else's still is. */
int leases_check_quick_self(const lease_req_t *keys, int n, const lease_owner_t *self);

/* Whether a job the guard let start still holds its implicit lease (#1101): while the job table
 * shows it running; or, for `grace_ms` after it was noted, while the table has not shown it at all
 * yet. A job the table already shows finished holds nothing, grace or not: a save copy deletes a
 * file, uploads, deletes the next and uploads again, and the first, finished delete's lease
 * (synced into the table by the second delete's check) refused the second upload. */
int leases_note_live(uint64_t age_ms, uint64_t grace_ms, int running, int finished);

/* Drops the implicit leases of job `job` (hex id) at once (#1101): a job that has finished must not
 * hold its folder until the next refresh, since the quick check an upload makes when it opens reads
 * the table as it is. Takes only the table's own lock, so any thread may call it. How many went. */
int leases_drop_job(const char *job);

/* 1 when lease `id` is still held (fencing), else 0. */
int leases_fence_ok(uint64_t id);

/* Re-reads the implicit leases now (the runtime hook) and reports what started or ended. Every
 * take, check, list and fence does it first; the event feed's tick calls it too. */
void leases_refresh(void);

/* Every live lease as L objects (no brackets) into out; the length, or -1 when it does not fit. */
int leases_list_json(char *out, size_t cap);

/* The table's revision: rises on every take, release, expiry and implicit change. */
uint64_t leases_rev(void);

/* How many keys are live now (tests, diagnostics). */
int leases_count(void);

/* The plain English text for a hit (section 2.4 of the design), e.g. "Desktop is installing Astro
 * Bot on this PS5." `name` is the thing acted on (last part of the path; NULL: from the key). */
const char *lease_message(const lease_hit_t *h, const char *name, char *out, size_t cap);

/* Events: called with the mutex released, once per change, kind "lease.taken", "lease.released"
 * or "lease.expired", fields a JSON object body without braces. NULL: none. */
typedef void (*lease_event_fn)(const char *kind, const char *json_fields);
void leases_set_event_hook(lease_event_fn fn);

/* The management method (lease.take/renew/release/check/fence/list above) for `caller` (64 hex,
 * or "console"). The reply JSON into out; its length, or -1. */
int leases_call(const char *caller_hex, const char *body, size_t n, char *out, size_t cap);

/* ---- enforcement at the helper's own entry points (lease_guard.c) ----
 *
 * Checks happen when an operation starts (and when a job creates its destination), never per
 * chunk. How a conflict resolves depends on the caller, not the operation:
 *   - queues (Minion's queue, the engine queue, the app queue) WAIT: they ask lease_guard_check and
 *     keep the item queued with waiting_for = {token, device_name, label};
 *   - buttons and API calls are REFUSED: the cause "<token>: <message>"; the apps offer "Do it when
 *     this finishes", which queues the action;
 *   - sweeps (cleanup, organize apply, duplicates delete) SKIP the item as "in_use" and go on. */
typedef enum {
    LEASE_OP_DELETE = 1,  /* path: change */
    LEASE_OP_RENAME,      /* from and to: change */
    LEASE_OP_MOVE,        /* src: change, dest: write */
    LEASE_OP_COPY,        /* src: read, dest: write */
    LEASE_OP_OVERWRITE,   /* dest: change */
    LEASE_OP_UNREGISTER,  /* title + folder: change */
    LEASE_OP_REGISTER,    /* title + folder: change */
    LEASE_OP_UNMOUNT,     /* drive or image: change */
    LEASE_OP_INSTALL,     /* slot:install + title + package: read */
    LEASE_OP_ORGANIZE,    /* every source and destination: change (R3) */
    LEASE_OP_TRASH,       /* path: change (R3) */
} lease_op_t;

/* Checks `op` on paths[0..n) (and title_id, "" when none) for caller (64 hex or "console"; client
 * may be ""). 0 allowed (warnings, if any, into warn_cause, may be NULL); 1 refused, with
 * "<token>: <message>" in cause and the holder in *hit (may be NULL). */
int lease_guard_check(lease_op_t op, const char *const *paths, int n, const char *title_id,
                      const char *caller_hex, const char *client, lease_hit_t *hit, char *cause,
                      size_t cap, char *warn_cause, size_t warn_cap);

/* Whether someone other than the device asker_hex ("" or NULL: anyone) holds the install slot. An
 * engine takes the slot and then asks for the installer: its own lease must not keep an older
 * daemon in place. One that serves an install says "busy" itself when it is told to stop. */
int lease_install_by_other(const char *asker_hex);

/* The RPC gate (ava1_glue.c rpc(), before any dispatch): decodes the body of a guarded method
 * (fs.rename, job.run delete, job.copy with move or overwrite, app.unregister, app.register,
 * fs.unmount) and checks it for `caller`. -1: not guarded, or allowed; else an AVA1 status
 * (ERR_BUSY) with the cause written into out (*out_len set). */
int lease_guard_rpc(uint16_t method, const uint8_t *body, uint32_t n, const uint8_t caller[32],
                    uint8_t *out, size_t cap, size_t *out_len);

/* Called by lease_guard_rpc when it lets a job start (job.copy, job.run delete or install), with
 * the job's id: the helper notes it, so the job holds implicit leases while it runs
 * (lease_implicit.c). src/dest may be "". */
typedef void (*lease_job_note_fn)(const uint8_t job_id[16], lease_op_t op, const char *src, const char *dest,
                                  const char *device_hex);
void lease_guard_set_job_note(lease_job_note_fn fn);

/* How a page install names a refusal from lease_guard_check(LEASE_OP_INSTALL): "title_busy" (the
 * same title), "pkg_install_busy_by" with the holder's name in `who` when another device holds the
 * install slot (Minion's queue then says "Waiting: <device> is installing"), else "pkg_install_busy"
 * (the console's own work). `who` is always set ("" when not named). */
const char *lease_install_cause(const lease_hit_t *hit, char *who, size_t who_cap);

/* For sweeps: 1 when a change of `path` would be refused now (*hit filled when not NULL). */
int lease_path_in_use(const char *path, lease_hit_t *hit);

#endif
