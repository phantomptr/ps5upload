/* See smbd_partsfs.h. */
#include <string.h>

#include "smbd_partsfs.h"
#include "smbd_path.h"

static int p_stat(xfs_t *fs, const char *path, xstat_t *st) {
    (void)path;
    memset(st, 0, sizeof *st);
    st->kind = XK_FILE;
    st->size = pkg_parts_total(fs->impl);
    return 0;
}

static int p_open_read(xfs_t *fs, const char *path, void **fh) {
    (void)path;
    *fh = fs->impl;
    return 0;
}

static long long p_pread(xfs_t *fs, void *fh, void *buf, size_t n, uint64_t off) {
    long long r = pkg_parts_pread(fs->impl, buf, n, off);
    (void)fh;
    return r == PKG_PARTS_CHANGED ? XE_NOT_SUPPORTED : r < 0 ? XE_IO : r;
}

/* The set stays open until partsfs_close: a handle is only the set itself. */
static int p_close(xfs_t *fs, void *fh) {
    (void)fs;
    (void)fh;
    return 0;
}

static const xfs_ops_t k_parts_ops = {
    .stat = p_stat,
    .open_read = p_open_read,
    .pread = p_pread,
    .close = p_close,
};

void partsfs_init(xfs_t *fs, pkg_parts_t *set) {
    fs->ops = &k_parts_ops;
    fs->impl = set;
}

void partsfs_close(xfs_t *fs) {
    pkg_parts_free(fs->impl);
    fs->impl = NULL;
}
