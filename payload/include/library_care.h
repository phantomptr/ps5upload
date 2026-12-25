/* Minion's library care (R3): the PS5Upload trash on the console's own drives, and Organize's
 * apply and undo. Routes: payload/src/webui_care.c. Host-tested: payload/tests/library_care_selftest.c.
 *
 * Everything goes through an lc_ops_t, so the same code runs on a console drive (lc_local_ops,
 * POSIX + cross_device.h) and on a network share (the SMB daemon, webui_care.c), and the tests can
 * inject a "crosses devices" answer or a change made between the preview and the apply.
 *
 * TRASH (console drives only; a share has no trash and its delete is final):
 *   <drive>/.ps5upload-trash/<id>/<name>       the item, moved there by ONE rename on the SAME drive
 *   <drive>/.ps5upload-trash/<id>/.info        "origin\t<path>\nwhen\t<unix s>\nby\t..\ntitle\t..\nsize\t..\n"
 *   <drive> is "/data", "/mnt/usbN" or "/mnt/extN" (lc_drive_of). The rename is only made when
 *   ops->same_dev says source and trash folder are on one device (cross_device.h: a rename across
 *   devices panics this kernel); otherwise the move is refused ("cross_device"), never copied.
 *   The scan skips dot folders, so trashed games leave the Library at once. Entries older than
 *   LC_TRASH_KEEP_S are removed by lc_trash_purge (the helper runs it at start and on every list),
 *   once it has also seen them there on LC_TRASH_KEEP_DAYS different days ("seen\t<days>\t<last day>"
 *   in .info): a console whose clock was wrong can make an entry look a year old in a moment, but
 *   each look adds one day at most. An entry dated in the future is kept.
 *   Restore puts the item back where it was, and refuses when something now lives there.
 *
 * ORGANIZE: the page plans the moves (the app's layout rules, client/src/console/library/organize.ts);
 *   preview (lc_org_preview) looks at every source and destination and records what it saw;
 *   apply (lc_org_apply) writes the undo journal BEFORE its first move, then for each item re-checks
 *   that the source is what the preview saw and the destination is still free (else the item is
 *   skipped as "changed" / "taken"), takes a change lease on both, checks its fencing number, makes
 *   the destination's folders and renames. Nothing is overwritten, nothing deleted, nothing copied;
 *   every move stays inside its scope (one drive, or one share).
 *   undo (lc_org_undo) puts every done move back, newest first, with the same checks, and removes
 *   the folders the apply made when they are empty again.
 *
 * Every destructive step takes a lease (leases.h) and checks its fencing number just before it
 * acts. */
#ifndef PS5UPLOAD_LIBRARY_CARE_H
#define PS5UPLOAD_LIBRARY_CARE_H

#include <stddef.h>
#include <stdint.h>

#define LC_PATH_MAX 1024u
#define LC_TRASH_DIR ".ps5upload-trash"
#define LC_TRASH_INFO ".info"
#define LC_TRASH_KEEP_S (7 * 24 * 3600)
#define LC_TRASH_KEEP_DAYS 7
#define LC_ORG_MAX 256u
#define LC_ORG_JOURNAL "/data/ps5upload/organize-last.txt"

typedef struct {
    int is_dir;
    uint64_t size;  /* a file's bytes; 0 for a folder */
    int64_t mtime;
} lc_stat_t;

typedef int (*lc_list_cb)(void *arg, const char *name, int is_dir);

typedef struct {
    void *ctx;
    /* 0 found, 1 not there, -1 could not be looked at */
    int (*stat)(void *ctx, const char *path, lc_stat_t *st);
    /* never over an existing entry; 0 done */
    int (*move_to)(void *ctx, const char *from, const char *to);
    /* 0 made or already a folder */
    int (*mkdir)(void *ctx, const char *path);
    /* an empty folder only; 0 removed */
    int (*rmdir)(void *ctx, const char *path);
    /* a file, or a folder and all inside it, never leaving its device; 0 done */
    int (*remove_tree)(void *ctx, const char *path);
    /* 1 when `from` and the folder `to_dir` are on one device (a rename is safe); 0 otherwise or unknown */
    int (*same_dev)(void *ctx, const char *from, const char *to_dir);
    /* the whole file, written beside and renamed into place; 0 done */
    int (*write_file)(void *ctx, const char *path, const char *data, size_t n);
    /* the file (NUL-terminated, malloc'd) or NULL */
    char *(*read_file)(void *ctx, const char *path, size_t max, size_t *n);
    /* every entry of a folder; 0 listed */
    int (*list)(void *ctx, const char *dir, lc_list_cb cb, void *arg);
} lc_ops_t;

/* POSIX on the console's own drives (lstat, rename after xdev_rename_crosses_l, ...). */
extern const lc_ops_t lc_local_ops;

/* ---- trash ---- */

/* The drive `path` is on ("/data", "/mnt/usb0", "/mnt/ext1"), copied to out: 0; -1 when it is not on
 * one of them (a mounted image, a system folder) or is the drive itself. */
int lc_drive_of(const char *path, char *out, size_t cap);

/* Moves `path` into its drive's trash. `by` and `title` are kept for the list. The new entry's id
 * into id_out. 0 done; else a token into why: "not_on_drive", "missing", "cross_device", "in_use"
 * (lease refused: holder into holder_why when given), "fence", "io". */
int lc_trash_move(const lc_ops_t *ops, const char *path, const char *by, const char *title, int64_t now,
                  char *id_out, size_t id_cap, char *why, size_t why_cap, char *holder_why, size_t hw_cap);

/* Every entry in the trash of each drive in `drives` (n of them) as JSON:
 * {"items":[{"id","drive","name","origin","when","by","title","size","is_dir"}]}. Length, -1 when it does not fit. */
int lc_trash_list_json(const lc_ops_t *ops, const char *const *drives, size_t n, char *out, size_t cap);

/* Puts entry `id` of `drive`'s trash back. 0 done; else why: "not_found", "origin_taken",
 * "cross_device", "in_use", "fence", "io". */
int lc_trash_restore(const lc_ops_t *ops, const char *drive, const char *id, char *why, size_t why_cap);

/* Removes entry `id` (or every entry when id is NULL or "") of `drive`'s trash; how many, -1 bad id. */
int lc_trash_empty(const lc_ops_t *ops, const char *drive, const char *id);

/* Counts today for every entry of `drive`'s trash, and removes those trashed LC_TRASH_KEEP_S or more
 * before `now` and seen on LC_TRASH_KEEP_DAYS days; how many went. */
int lc_trash_purge(const lc_ops_t *ops, const char *drive, int64_t now);

/* ---- organize ---- */

typedef struct {
    char from[LC_PATH_MAX];
    char to[LC_PATH_MAX];
    lc_stat_t seen;   /* the source as the preview saw it */
    char state;       /* 'P' planned, 'D' done, 'U' undone, 'S' skipped */
    char why[24];     /* a skip's cause: changed, taken, in_use, fence, cross_device, io, bad_path */
} lc_move_t;

typedef struct {
    char scope[LC_PATH_MAX]; /* a drive ("/data") or a share ("smb://<id>") */
    int64_t when;
    size_t n;
    lc_move_t m[LC_ORG_MAX];
    size_t ndirs;
    char dirs[LC_ORG_MAX][LC_PATH_MAX]; /* folders the apply made, in the order made */
} lc_org_t;

/* Lease key for a path of this scope (path: or share:). Implemented by the caller's context:
 * the local default (lc_org_key_local) makes "path:<p>". */
typedef int (*lc_key_fn)(const char *scope, const char *path, char *out, size_t cap);
int lc_org_key_local(const char *scope, const char *path, char *out, size_t cap);

/* Fills o->m[i].seen and marks a move that cannot be made ('S' with why): a source that is not there
 * ("missing"), a destination that is taken ("taken"), a path outside the scope or with a tab or a
 * line break or a ".." part ("bad_path"), two moves to one destination ("taken"), a move across
 * devices ("cross_device", local scopes: the destination's nearest existing folder is compared). How
 * many can be made. */
size_t lc_org_preview(const lc_ops_t *ops, lc_org_t *o);

/* Applies every planned move ('P'); see the header comment. `journal` is written first and after every
 * move (NULL: none). How many were done; the rest are 'S' with why. -1 when the journal could not be
 * written (nothing was moved). */
int lc_org_apply(const lc_ops_t *ops, lc_org_t *o, lc_key_fn key, const char *journal);

/* Puts the done moves of `o` back (newest first) and removes the folders it made when empty. Each
 * is checked: the item is where the apply put it with the size it had, and its old place is free.
 * How many were put back; the others stay 'D' with why. */
int lc_org_undo(const lc_ops_t *ops, lc_org_t *o, lc_key_fn key, const char *journal);

/* The journal as text and back. */
int lc_org_serialize(const lc_org_t *o, char *out, size_t cap);
int lc_org_parse(const char *text, size_t n, lc_org_t *o);

/* {"scope","when","done","undone","skipped","moves":[{"from","to","state","why"}]} (at most `max_moves` listed). */
int lc_org_json(const lc_org_t *o, size_t max_moves, char *out, size_t cap);

#endif
