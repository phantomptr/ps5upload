/* The console page's queue (#982): game copies and installs added on the PS5 itself, run one
 * after another by the helper, so they finish with the page closed.
 *
 * This is the queue's state and nothing else: what is in it, in which order, how each item ended,
 * kept on disk so a helper restart does not lose it. Starting and watching the jobs is
 * webui_queue.c's; the state never calls out, so it is tested on the host as it is.
 *
 * Items:
 * - copy: `src` (a network share's smb:// path, or a console path) to the console path `dest`.
 * - extract (R4): the archive at `src` (a console path, or a share's: copied first, step 0, to
 *   "<dest's folder>/.ps5u-extract-<id>-<name>", then unpacked with "free" so that copy goes as it
 *   is unpacked) into the console folder `dest`, step 1.
 * - install: the package at `src`; one on a share is first copied into the install staging
 *   folder (`step` 0, then 1 while the console installs it). `replace`: a full game that is
 *   installed already is replaced (Sony removes the installed copy first; a failed install leaves
 *   neither), the same on every way it installs (stream, copy, from the console). The console installs one package at a
 *   time, whoever asked: an install refused as busy waits and is tried again (cq_wait), it does not
 *   fail.
 *
 * Order: strict. The first pending item runs when nothing does and the queue is not paused; one
 * that waits holds the rest. Move to top puts a pending item first. A failed item never stops the
 * queue: the next one starts, and the failure stays listed with its cause until cleared.
 *
 * After a restart (cq_load), an item that was running is marked failed ("interrupted"). When it
 * was an install the queue pauses ("interrupted_install": the console may still be installing it,
 * and nobody knows how that ends), and the page says so and offers Resume; an interrupted copy
 * lets the rest go on.
 *
 * JSON (cq_json): {"paused":bool,"reason":"..","items":[{"id":N,"kind":"copy","state":"pending",
 * "replace":bool,"src":"..","dest":"..","name":"..","key":"..","job":"..","error":"..","wait":"..","step":0,
 * "rename":"..","rename_all":bool,"note":"..",
 * "added":T,"started":T,"ended":T,"elapsed_s":N,"bytes_done":N,"bytes_total":N}]} in run order:
 * finished first (oldest first), then the running one, then the pending ones. Times are unix
 * seconds on the console's clock. "rev":N names this state of the queue: a reader that sends it
 * back gets "same":true and the running item only, as long as nothing but its progress changed
 * (cq_json_since). A page reads this every second, and 512 items are some 300 KB. */
#ifndef PS5UPLOAD_CONSOLE_QUEUE_H
#define PS5UPLOAD_CONSOLE_QUEUE_H

#include <stddef.h>
#include <stdint.h>

/* One press can add every add-on of a game (#1388: 246 of them). About 2 MB of static items. */
#define CQ_MAX 512u
#define CQ_PATH_MAX 1024u
#define CQ_NAME_MAX 160u
#define CQ_KEY_MAX 1024u
#define CQ_JOB_MAX 48u
#define CQ_ERR_MAX 64u
#define CQ_NOTE_MAX 320u
#define CQ_FILE "/data/ps5upload/console-queue.json"

enum { CQ_COPY = 1, CQ_INSTALL = 2, CQ_EXTRACT = 3 };
enum { CQ_FREE = 0, CQ_PENDING, CQ_RUNNING, CQ_DONE, CQ_FAILED, CQ_CANCELLED };

typedef struct {
    uint32_t id;
    uint8_t kind, state, step, cancel;
    /* An install that replaces the installed copy of its game (header comment). */
    uint8_t replace;
    int64_t order;
    char src[CQ_PATH_MAX];
    char dest[CQ_PATH_MAX];
    char name[CQ_NAME_MAX];
    /* The page's own name for what it came from (a library entry), so a game's page shows its
     * own items and nobody else's. */
    char key[CQ_KEY_MAX];
    /* The job running it now ("smb:<id>" or 32 hex), "" between steps. */
    char job[CQ_JOB_MAX];
    /* How it failed (a cause token), or why it waits. */
    char error[CQ_ERR_MAX];
    char wait[CQ_ERR_MAX];
    int64_t added, started, ended;
    uint64_t bytes_done, bytes_total;
    /* Waiting (pending): not tried again before this (monotonic ms). */
    uint64_t retry_at_ms;
    /* Name on the PS5 (#1140) for an install from a share: the name it installs with ("" none),
     * changed in what the console reads (or in the staged copy), never in the file on the share. */
    char rename[CQ_NAME_MAX];
    uint8_t rename_all;
    /* What the page shows beside a finished item: why its name could not be changed ("" none). */
    char note[CQ_NOTE_MAX];
} cq_item_t;

/* Add an item; its id (> 0). The same kind and src already pending or running: that one's id (a
 * pending install asked again with `replace` takes it on). 0 when the queue is full of unfinished
 * items (the oldest finished one makes room otherwise), -1 for a bad request (kind, src, a copy
 * without dest). `replace` counts for an install only. */
long cq_add(int kind, const char *src, const char *dest, const char *name, const char *key, int replace, int64_t now);

/* Name on the PS5 for pending install `id` from a share (#1140): `name` ("" none) in every language
 * when `all`. The last ask counts. 1 set, 0 not a pending install from a share. */
int cq_set_rename(uint32_t id, const char *name, int all);

/* Item `id`'s note (the page shows it beside the item; "" none). */
void cq_set_note(uint32_t id, const char *note);

/* Cancel item `id`: 1 a pending one was cancelled; 2 the running one is asked to stop (its job,
 * when it has one, copied to `job`: the caller cancels it); 0 not found; -1 it had ended; -2 it is
 * an install the console's installer has taken (cq_unstoppable): nothing changes. */
int cq_cancel(uint32_t id, char job[CQ_JOB_MAX]);

/* 1 when running item `it` is an install Sony's installer has taken (#1017): the console installs
 * it (step 1, or CQ_STEP_STREAM from a share) with a job of its own, so a plain Stop is refused
 * ("install_unstoppable"). While its package is still copied in (step 0), or between steps (no job
 * yet), it can be stopped. A taken install is stopped only by a cancel on the console
 * (install_cancel.h), when this helper can make one (cq_console_stop) and the user confirmed it. */
int cq_unstoppable(const cq_item_t *it);

/* Whether a taken install can be cancelled on the console (install_cancel_available); the queue's
 * JSON says it ("console_stop") so the page offers Stop for one. Off until set. */
void cq_set_console_stop(int on);
int cq_console_stop(void);

/* After the console cancelled taken install `id` (install_cancel.h): it is marked stopping, and
 * ends as cancelled when its job does. 1 marked, 0 not a taken install. */
int cq_cancel_taken(uint32_t id);

/* Put pending item `id` first. 1 moved, 0 not pending. */
int cq_top(uint32_t id);

/* Remove every finished, failed and cancelled item; how many. */
int cq_clear_finished(void);
/* Remove one finished, failed or cancelled item (#1096: an old failure dismissed on its card): 1
 * removed, 0 not found, -1 it has not ended. */
int cq_dismiss(uint32_t id);

/* Pause (with a reason token, "" for the user's own) or resume. A pause never stops what runs. */
void cq_set_paused(int paused, const char *reason);
int cq_paused(void);

/* The runner: when nothing runs and the queue is not paused, the first pending item that is not
 * waiting becomes running (started = now) and is copied to `out`: 1. 0 otherwise. */
int cq_take_next(cq_item_t *out, int64_t now, uint64_t now_ms);

/* The running item, copied to `out` (1), or 0. */
int cq_running(cq_item_t *out);

/* An install from a share streams first (#1073): the helper serves the package from the share to
 * Sony's installer (step CQ_STEP_STREAM). When that cannot start (an older SMB daemon, Sony
 * refusing the loopback URL, no daemon: cause pkg_install_stream_unavailable, before Sony took the
 * package) the item goes on the old way: copied into the staging folder (step 0, `dest` set), then
 * installed (step 1). */
#define CQ_STEP_STREAM 2

/* "stream" while an install streams from its share, "copy" once it went the copy way, "" else. */
const char *cq_via(const cq_item_t *it);

/* 1 when an install refused with `err` waits and is tried again instead of failing: the console
 * installs something else now, whoever started it (this page, a conversion, an app through the
 * installer daemon, the install lock or a lease on the install slot). The same game from another
 * device (title_busy) is refused, not waited on. */
int cq_install_waits(const char *err);

/* The body of the install call (POST /api/pkg/install) for install item `it`: its package on the
 * share (`stream`), its staged copy (removed once installed), or where it is; with "replace":true
 * when the item replaces, and its rename ("rename_name", "rename_all") when it is from a share. Its length, or -1 when it does not fit. */
int cq_install_body(const cq_item_t *it, int stream, char *out, size_t cap);

/* 1 when an install's failure cause means "streaming could not start: copy it instead". */
int cq_stream_falls_back(const char *err);

/* Item `id`'s job for its step. */
void cq_set_job(uint32_t id, const char *job, int step);

/* Where running item `id` puts its package while it is copied in from a share (an install). */
void cq_set_dest(uint32_t id, const char *dest);

/* Item `id`'s bytes so far. */
void cq_progress(uint32_t id, uint64_t done, uint64_t total);

/* Item `id` ended: CQ_DONE, CQ_FAILED (with a cause) or CQ_CANCELLED. A running item asked to
 * stop that ends failed is cancelled. */
void cq_finish(uint32_t id, int state, const char *error, int64_t now);

/* Item `id` could not start yet (another install runs on the console): back to pending, first in
 * line, not tried before `at_ms`; `why` is shown meanwhile. A cancel asked meanwhile wins: 1 then
 * (the item is cancelled, and what it had staged is the caller's to remove), else 0. */
int cq_wait(uint32_t id, const char *why, uint64_t at_ms);

/* Item `id` as it is now, copied to `out`: 1, or 0 when there is none. */
int cq_get(uint32_t id, cq_item_t *out);

/* Whether anything changed since the last cq_saved() (the caller writes the file then). */
int cq_dirty(void);
void cq_saved(void);
/* The write after cq_saved() failed: there is still something to save. */
void cq_unsaved(void);

/* The queue as JSON (header comment); its length, or -1 when it does not fit. */
int cq_json(char *out, size_t cap, int64_t now);
/* The same for the apps, which show what waits: the running item and the pending ones, in order, as
 * many whole items as fit in `cap`. -1 only when not even an empty list does. */
int cq_json_apps(char *out, size_t cap, int64_t now);
/* The same for a reader that has state `rev`: only what changes without a new state when it is still
 * the current one (header comment). 0: everything. */
int cq_json_since(char *out, size_t cap, int64_t now, uint64_t rev);

/* The queue as the file keeps it (one JSON object per line); its length, or -1. */
int cq_serialize(char *out, size_t cap);

/* Read what cq_serialize wrote, replacing the queue; an item that was running is interrupted
 * (header comment). How many items were read, -1 when the text is not a queue file. */
int cq_deserialize(const char *text, size_t n, int64_t now);

/* `path` is the queue's own staged copy: `prefix` (a folder and a name start, "/dir/queue-")
 * followed by the rest of ONE name (no '/', so no "..": a dest from the page or a tampered queue
 * file cannot point the clean-up's unlink anywhere else). 1 yes, 0 no. */
int cq_own_stage(const char *path, const char *prefix);

/* An item still to run or running (pending, running) reads or writes `path`: its src or dest is
 * `path` itself or lies inside the folder `path`. "/user/data/.." and "/data/.." are one place, and
 * names compare without case (the extended and USB drives do not keep it apart; a path kept that
 * need not have been costs nothing). Console clean-up asks before it lists or removes a package or
 * a leftover folder: the queue's waiting install must still find its package. 1 yes, 0 no. */
int cq_needs_path(const char *path);

/* Tests only. */
void cq_reset(void);

#endif
