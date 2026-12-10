/* A save opened only to be read: closed by deleting the helper's copy (save_readonly.h). */
#include "save_readonly.h"

#include <errno.h>
#include <string.h>
#include <unistd.h>

int save_ro_after_open(int same_open, int cur_read_only, int want_read_only) {
    if (same_open) return cur_read_only && want_read_only;
    return want_read_only ? 1 : 0;
}

/* `path` is `dir`/<name>, the name with no further '/' and not "." or "..". */
static int directly_in(const char *dir, const char *path) {
    size_t dl = strlen(dir);
    if (dl == 0 || strncmp(path, dir, dl) != 0 || path[dl] != '/') return 0;
    const char *name = path + dl + 1;
    return name[0] != 0 && strchr(name, '/') == NULL && strcmp(name, ".") != 0 &&
           strcmp(name, "..") != 0;
}

static int discard_one(const char *dir, const char *path) {
    if (!path || !path[0]) return 0;
    if (!directly_in(dir, path)) return -1;
    if (unlink(path) != 0 && errno != ENOENT) return -1;
    return 0;
}

int save_ro_discard(const char *copy_dir, const char *copy, const char *copy_key) {
    if (!copy_dir) return -1;
    int a = discard_one(copy_dir, copy);
    int b = discard_one(copy_dir, copy_key);
    return (a == 0 && b == 0) ? 0 : -1;
}
