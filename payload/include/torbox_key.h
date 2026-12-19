/* The TorBox key on the PS5: sealed on disk under a 32-byte key file, the way the saved SMB
 * passwords are (smb_shares.c). Pure apart from the two files; host-tested by
 * payload/tests/torbox_key_selftest.c with the paths set to a temporary folder.
 *
 * The key never leaves the helper: nothing here returns it to a page, a log or a URL, and
 * callers wipe the buffer they got it in. A key file that exists but is damaged is an error and
 * is left untouched: making a new one would silently lose the saved key (the engine does the same
 * for its saved passwords, remote/store.rs). */
#ifndef PS5UPLOAD_TORBOX_KEY_H
#define PS5UPLOAD_TORBOX_KEY_H

#include <stddef.h>

/* Where the sealed key and its key file live on the PS5. */
#define TORBOX_KEY_PATH "/data/ps5upload/torbox/key.json"
#define TORBOX_KEYFILE_PATH "/data/ps5upload/torbox/key.bin"

/* Test seam: the two paths to use (NULL restores the defaults). */
void torbox_key_set_paths(const char *file, const char *key_file);

/* Seals `key` and saves it, replacing any saved key. 0, or -1 when a file cannot be written. */
int torbox_key_save(const char *key);

/* The saved key into out (cap bytes, NUL-terminated). Returns the key's length, 0 when there is no
 * saved key, or -1 when the saved key cannot be opened (damaged, or the key file is). */
long torbox_key_load(char *out, size_t cap);

/* Forgets the saved key. 0, or -1 when the file cannot be removed. Missing is not an error. */
int torbox_key_forget(void);

#endif
