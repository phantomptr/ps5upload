/* The last AVA1 connection ends (#986): why each session or lane the helper's AVA1 server served
 * came to an end (the library's on_end record, one line each, see ava1_end_format). The helper
 * keeps the newest AVA1_ENDS_KEEP in memory and writes them whole to a small file after each one,
 * so a bug report has them even after stderr.log has rotated them away. Best effort: a file that
 * cannot be written is skipped, it never slows or fails a connection. Thread-safe. */
#ifndef PS5UPLOAD_AVA1_ENDS_H
#define PS5UPLOAD_AVA1_ENDS_H

#include <stddef.h>

#define AVA1_ENDS_KEEP 50
#define AVA1_ENDS_LINE 400
/* Outside /data/ps5upload/ava: fs.read refuses the trust store's folder, and a bug report reads
 * this file with fs.read. */
#define AVA1_ENDS_PATH "/data/ps5upload/ava1_ends.log"

/* Where the file lives (NULL: memory only), and the lines it already holds (the newest
 * AVA1_ENDS_KEEP), so ends from before a restart of the helper stay in the next report. */
void ava1_ends_open(const char *path);
/* Adds "<UTC time> <line>" (a line is cut to fit, and anything after a newline dropped), then
 * writes the file whole. */
void ava1_ends_add(const char *line);
/* on = 1: lines are only kept in memory. 0: writes them if any came. Every connection ends as the
 * console goes to rest, which is when nothing may be written (power_phase.c, #1454). */
void ava1_ends_hold(int on);
/* The kept lines, oldest first, each ending in '\n'; returns the length (cut to cap - 1, always
 * terminated). */
size_t ava1_ends_text(char *out, size_t cap);

#endif
