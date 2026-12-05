/* The "Download to PS5" files in flight (console_download.c). A download writes into a hidden
 * `<folder>/.ps5upload-dl-<16 hex>.part` and deletes it on failure or cancel, but a helper that
 * stops part way (a crash, a restart, the console losing power) never gets to. So each .part is
 * recorded, by its full path, in a small file under /data/ps5upload before it is created, and
 * dropped from it when the download ends. The paths a previous run left there are its leftovers:
 * they are removed at the next start, and again before each new download, once the file has not
 * changed for DL_INFLIGHT_MIN_AGE seconds.
 *
 * Nothing else is ever deleted: only a recorded path whose name is exactly the .part pattern,
 * that is a plain file (never a link or a folder), that the caller's write rule allows, and that
 * no download of this run owns. A recorded path that is gone is forgotten; one whose folder is
 * missing (a drive not mounted yet) is kept for a later sweep, and so is one a download can still
 * continue (dl_inflight_set_keep, dl_resume.h). Best effort and thread-safe: a
 * record that cannot be written never stops a download. */
#ifndef PS5UPLOAD_DL_INFLIGHT_H
#define PS5UPLOAD_DL_INFLIGHT_H

#include <stddef.h>
#include <time.h>

#define DL_INFLIGHT_PATH "/data/ps5upload/downloads_inflight.txt"
#define DL_INFLIGHT_MIN_AGE (10 * 60)
#define DL_INFLIGHT_KEEP 32
#define DL_INFLIGHT_PATH_MAX 1024

/* 1 when the last component of `path` is exactly ".ps5upload-dl-" + 16 lowercase hex + ".part"
 * and `path` is absolute with no "." or ".." component. */
int dl_inflight_name_ok(const char *path);

/* Where the record lives (NULL: off), and the write rule a leftover must pass before it is
 * deleted (NULL: none is deleted). Loads what a previous run recorded and sweeps it at `now`. */
void dl_inflight_open(const char *state_path, int (*may_write)(const char *), time_t now);

/* Removes the previous run's leftovers that are old enough at `now`; returns how many. */
int dl_inflight_sweep(time_t now);

/* Records a .part of this run before it is created. 0 recorded, -1 not (a bad name, or full:
 * the download goes on, its .part is only not cleaned after a crash). */
int dl_inflight_add(const char *part);

/* The download that made `part` ended (finished, failed or cancelled). */
void dl_inflight_remove(const char *part);

/* The download that made `part` stopped but keeps it to continue later: it stays recorded as a
 * leftover, which the sweep removes unless `keep` says otherwise. */
void dl_inflight_release(const char *part);

/* `keep(part)` 1: a leftover the sweep must not remove yet (a download can continue it). Called
 * with the record's lock held: it must not call back into this module. NULL: none is kept. */
void dl_inflight_set_keep(int (*keep)(const char *part));

/* Tests: how many paths the record holds (this run's and the previous run's). */
size_t dl_inflight_count(void);

#endif
