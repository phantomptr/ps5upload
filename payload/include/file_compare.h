#ifndef PS5UPLOAD_FILE_COMPARE_H
#define PS5UPLOAD_FILE_COMPARE_H

#include <stddef.h>
#include <sys/types.h>
#include <time.h>

/* Whether two files' contents differ: 1 they differ (or their sizes do), 0 the same bytes,
 * -1 one could not be read. Reads both in chunks from a heap buffer (no large stack frame). */
int file_contents_differ(const char *a, const char *b);

/* Whether an open save's copy may hold an edit, asked before it is deleted. `mtime` and `size` are the
 * copy's own from when it was made. 1: it may; 0: certainly not.
 *
 * A save image is a fixed size, and edits made through the mount do not always move the copy's mtime
 * (FW 9.60, #770: "Nothing changed" and the edit was lost). So when it looks untouched the bytes are
 * compared: the copy started as the image, so the same bytes mean no edit. Different bytes are an
 * edit, or the game saved to the image meanwhile; which of the two can't be told, so it may be an
 * edit then as well. (It was compared only when the image had not moved: an edit made while the game
 * saved was deleted, and the close said nothing.) A file that can't be read is no proof either. */
int save_copy_may_be_edited(const char *copy, const char *image, time_t mtime, off_t size);

/* Keeps an open save's edited copy that could not be written back: renames `path` to the first
 * of `<path>.unsaved`, `<path>.2.unsaved` .. `<path>.99.unsaved` that does not exist yet, so a
 * copy kept earlier (another game's save image of the same name, or the same save's) is never
 * replaced, which rename() alone does without a word. The same folder, so the rename never
 * crosses a device. 0 with the new name in `kept`; -1 when it stays where it is, `kept` then
 * naming `path`. */
int keep_aside(const char *path, char *kept, size_t kept_sz);

#endif
