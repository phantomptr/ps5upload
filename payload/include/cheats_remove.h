/* Removing one of a game's cheat files (#1453), apart from cheats.c so the host can test it on real
 * files (payload/tests/cheats_remove_selftest.c).
 *
 * The saved switches count positions across all of a game's cheat files, so taking one file out
 * moves every cheat after it: left alone, the next launch would switch on cheats nobody chose. They
 * are moved along with their files here, by path, and when that fails they are dropped (off), never
 * kept on the wrong cheats. */
#ifndef PS5UPLOAD_CHEATS_REMOVE_H
#define PS5UPLOAD_CHEATS_REMOVE_H

#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "atomic_file.h"
#include "cheats_session.h"

#define MAX_CHEAT_FILEPATH 300
#define CHEATS_FILES_MAX   16

typedef struct {
    char path[MAX_CHEAT_FILEPATH];
    int  format;  /* 1=json, 2=shn, 3=mc4, 4=xml */
    int  ours;    /* in a ps5upload folder (another tool's patch folder is never deleted from) */
    int  mods;    /* how many cheats it lists (filled in by who needs it) */
} found_file_t;

/* The file named `name` among those the helper found itself, or -1. Only a whole file name of the
 * list matches: what the caller sent is compared, never opened or removed. */
static inline int cheats_found_pick(const found_file_t *f, int n, const char *name) {
    if (!name || !name[0]) return -1;
    for (int i = 0; i < n; i++) {
        const char *b = strrchr(f[i].path, '/');
        if (strcmp(b ? b + 1 : f[i].path, name) == 0) return i;
    }
    return -1;
}

/* Where each cheat went: map[old position] = its position in `now`, or -1 when its file is gone.
 * Returns how many positions `old` had (at most `max`). */
static inline int cheats_found_remap(const found_file_t *old, int n_old, const found_file_t *now, int n_now,
                                     int *map, int max) {
    int flat = 0;
    for (int i = 0; i < n_old; i++) {
        int base = 0, k = 0;
        while (k < n_now && strcmp(now[k].path, old[i].path) != 0) base += now[k++].mods;
        for (int m = 0; m < old[i].mods && flat < max; m++) map[flat++] = k < n_now ? base + m : -1;
    }
    return flat;
}

/* Remove files[target] and move the saved switches (`state`: the text of the sidecar at
 * `state_path`, "" for none) to where the other files' cheats are now. `relist` lists the game's
 * files again, with their cheat counts. `map` (`max` entries) and *n_map are cheats_found_remap's.
 * `out` (`cap` bytes) is scratch for the new sidecar.
 * 0 done; 1 done, but the switches could not be written and are all off now; -1 nothing changed
 * (errno set). */
static inline int cheats_remove_one(const char *state_path, const char *state, const found_file_t *files, int n,
                                    int target, int (*relist)(void *ctx, found_file_t *out, int max), void *ctx,
                                    found_file_t *now, int *map, int max, int *n_map, char *out, size_t cap) {
    char aside[MAX_CHEAT_FILEPATH + 8], tmp[MAX_CHEAT_FILEPATH + 8];
    int moved, n_now, len, lost = 0;
    snprintf(aside, sizeof aside, "%s.old", state_path);
    snprintf(tmp, sizeof tmp, "%s.tmp", state_path);
    /* Aside while the positions are moving: stopped halfway, the switches are off, not wrong. */
    moved = rename(state_path, aside) == 0;
    if (!moved && errno != ENOENT) return -1;
    if (unlink(files[target].path) != 0) {
        int e = errno;
        if (moved) (void)rename(aside, state_path);
        errno = e;
        return -1;
    }
    n_now = relist(ctx, now, CHEATS_FILES_MAX);
    *n_map = cheats_found_remap(files, n, now, n_now, map, max);
    len = cheats_state_remap(state, map, *n_map, out, cap);
    if (len < 0) {
        lost = 1;
    } else if (len > 2) { /* "{}": nothing is switched, no file */
        FILE *f = state_file_fopen(tmp, "w", STATE_FILE_MODE);
        size_t wr = f ? fwrite(out, 1, (size_t)len, f) : 0;
        if (!f || atomic_file_close_stream(f) != 0 || wr != (size_t)len || rename(tmp, state_path) != 0) {
            if (f) (void)unlink(tmp);
            lost = 1;
        }
    }
    if (moved) (void)unlink(aside);
    return lost;
}

#endif /* PS5UPLOAD_CHEATS_REMOVE_H */
