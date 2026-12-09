/* A save opened only to be read (save.mount {"read_only":"1"}, #1186).
 *
 * The helper mounts a copy of the save image kept in its own folder, never the real one. A save
 * opened read-only is closed by deleting that copy: nothing is written back, so the console's
 * save folder is left exactly as it was (same files, same times). No console calls here, so the
 * rules are tested on a computer (payload/tests/save_readonly_selftest.c). */
#ifndef PS5UPLOAD_SAVE_READONLY_H
#define PS5UPLOAD_SAVE_READONLY_H

/* Whether the save is read-only after an open asking `want_read_only`. `same_open`: that save is
 * already open (the open answers with it as it is), `cur_read_only` how it was opened. An open
 * for writing always wins: a read-only open never takes write-back away from a save someone opened
 * to edit, and an open to edit of a save opened read-only gets its write-back. */
int save_ro_after_open(int same_open, int cur_read_only, int want_read_only);

/* Closes a read-only save's copy: deletes `copy` and `copy_key` ("" when none), each only when it
 * is a file directly inside `copy_dir`. Anything else (a real save path, by any mistake) is left
 * alone. 0 when both are gone (or were not there), -1 when one could not be deleted or was
 * refused. */
int save_ro_discard(const char *copy_dir, const char *copy, const char *copy_key);

#endif
