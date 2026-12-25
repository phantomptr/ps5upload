/* What registering a folder does when its title is running now (register_title_from_path).
 *
 * Registering again takes the title's bind off and makes a new one, by force when it is busy: a game
 * running from it lost its files. Pure, so the host test can run it. */
#ifndef REGISTER_RUNNING_H
#define REGISTER_RUNNING_H

#include <string.h>

typedef enum {
    REGISTER_RUN_GO,      /* not running from a bind: register as always */
    REGISTER_RUN_ALREADY, /* running from this very folder: registered already, nothing to change */
    REGISTER_RUN_REFUSE   /* running from somewhere else, or its own files would be written to */
} register_run_t;

/* `a` and `b` name one folder: the same path, slashes at the end aside. */
static inline int register_same_folder(const char *a, const char *b) {
    size_t la = a ? strlen(a) : 0, lb = b ? strlen(b) : 0;
    while (la > 1 && a[la - 1] == '/') la--;
    while (lb > 1 && b[lb - 1] == '/') lb--;
    return la > 0 && la == lb && memcmp(a, b, la) == 0;
}

/* `running`: the title has a process, suspended or not (Play on a suspended game registers first, and
 * must go on to resume it). `mounted_from`: what is mounted at its /system_ex/app folder, NULL when
 * nothing is. `tracked`: what its mount.lnk names ("" when it has none): the mount table cuts a long
 * path short. `writes_source`: the request also patches the source's param.json. */
static inline register_run_t register_running_verdict(int running, const char *mounted_from, const char *tracked,
                                                      const char *src, int writes_source) {
    if (!running || !mounted_from) return REGISTER_RUN_GO;
    if (!writes_source && (register_same_folder(mounted_from, src) || register_same_folder(tracked, src)))
        return REGISTER_RUN_ALREADY;
    return REGISTER_RUN_REFUSE;
}

#endif
