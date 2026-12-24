/* The helper's own folders on /data, and the one retry when a damaged one is in the way
 * (data_root.h). */
#include "data_root.h"

#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "cross_device.h"
#include "start_trace.h"

static void pause_a_moment(void) { usleep(300 * 1000); }
void (*data_root_pause)(void) = pause_a_moment;

int data_root_damage_errno(int e) {
    return e == EINVAL || e == EBADF || e == EIO || e == ENOTDIR;
}

/* mkdir, where a folder that is there already counts and anything else that is there does not. */
static int make_dir(const char *path) {
    struct stat st;
    if (mkdir(path, 0777) == 0) return 0;
    if (errno != EEXIST) return -1;
    if (stat(path, &st) != 0) return -1;
    if (!S_ISDIR(st.st_mode)) {
        errno = ENOTDIR;
        return -1;
    }
    return 0;
}

/* The first path that could not be made (errno says why), or NULL when all are folders. */
static const char *make_all(const char *root, const char *const *subdirs, size_t count) {
    if (make_dir(root) != 0) return root;
    for (size_t i = 0; i < count; i++)
        if (make_dir(subdirs[i]) != 0) return subdirs[i];
    return NULL;
}

/* 0 when `path` is a folder that can be listed to the end, else the errno that stopped it. */
static int list_errno(const char *path) {
    DIR *d = opendir(path);
    int e = 0;
    if (!d) return errno ? errno : EIO;
    for (;;) {
        errno = 0;
        if (readdir(d) != NULL) continue;
        e = errno;
        break;
    }
    closedir(d);
    return e;
}

/* Whether `path` itself is broken: no folder, or one that cannot be looked at or listed. */
static int broken(const char *path) {
    struct stat st;
    int e;
    if (lstat(path, &st) != 0) e = errno;
    else if (!S_ISDIR(st.st_mode)) return 1;
    else e = list_errno(path);
    if (e == 0) return 0;
    start_tracef("DATA_ROOT_LIST_FAIL %s errno=%d", path, e);
    return data_root_damage_errno(e);
}

/* The same, seen twice: a single failed read must not move a healthy folder with the user's settings. */
static int stays_broken(const char *path) {
    if (!broken(path)) return 0;
    data_root_pause();
    return broken(path);
}

/* What to move aside after `failed` could not be made with errno `e`: the root, the failed folder,
 * or NULL for nothing (data_root.h says when). */
static const char *in_the_way(const char *root, const char *failed, int e) {
    struct stat st;
    if (lstat(root, &st) != 0 || S_ISLNK(st.st_mode)) return NULL;
    if (stays_broken(root)) return root;
    if (failed == root || !data_root_damage_errno(e)) return NULL;
    if (lstat(failed, &st) == 0 && S_ISLNK(st.st_mode)) return NULL;
    return stays_broken(failed) ? failed : NULL;
}

/* Renames `path` to <path>.broken-<unix time> beside it. 0, or -1 with errno: the lookup's when
 * `path` cannot be looked up, EXDEV when the rename would cross a mount. */
static int set_aside(const char *path) {
    char aside[512];
    int n = snprintf(aside, sizeof aside, "%s.broken-%lld", path, (long long)time(NULL));
    if (n < 0 || (size_t)n >= sizeof aside) {
        errno = ENAMETOOLONG;
        return -1;
    }
    /* `path` can be a mount point, and a rename across one panics this kernel (cross_device.h). */
    errno = 0;
    if (!xdev_rename_is_safe(xdev_rename_crosses_l(path, aside, xdev_lstat_dev, xdev_stat_dev))) {
        int e = errno ? errno : EXDEV;
        start_tracef("DATA_ROOT_SET_ASIDE_REFUSED %s errno=%d", path, e);
        errno = e;
        return -1;
    }
    if (rename(path, aside) != 0) {
        start_tracef("DATA_ROOT_SET_ASIDE_FAIL %s errno=%d", path, errno);
        return -1;
    }
    start_tracef("DATA_ROOT_SET_ASIDE %s -> %s", path, aside);
    return 0;
}

int data_root_ensure(const char *root, const char *const *subdirs, size_t count) {
    const char *failed, *victim;
    int e;

    failed = make_all(root, subdirs, count);
    if (!failed) return 0;
    e = errno;
    start_tracef("DATA_ROOT_MKDIR_FAIL %s errno=%d", failed, e);

    /* A read error that is gone a moment later is no damage: nothing is moved for it. */
    data_root_pause();
    failed = make_all(root, subdirs, count);
    if (!failed) return 0;
    e = errno;

    victim = in_the_way(root, failed, e);
    if (!victim) {
        /* Nothing is broken: the trouble may be over by now. */
        if (!make_all(root, subdirs, count)) return 0;
        errno = e;
        return -1;
    }
    if (set_aside(victim) != 0 &&
        (victim == root || !data_root_damage_errno(errno) || set_aside(root) != 0)) {
        errno = e;
        return -1;
    }

    failed = make_all(root, subdirs, count);
    if (!failed) return 0;
    e = errno;
    start_tracef("DATA_ROOT_MKDIR_FAIL %s errno=%d", failed, e);
    errno = e;
    return -1;
}
