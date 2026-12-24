#ifndef PS5UPLOAD2_DATA_ROOT_H
#define PS5UPLOAD2_DATA_ROOT_H

#include <stddef.h>

/*
 * The helper's own folders on /data: PS5UPLOAD2_RUNTIME_ROOT and the folders the start needs in it.
 *
 * Each one is made with mode 0777 (the process umask is 0 by then), and one that is there already
 * counts only when it is a folder: before, a file named like the folder passed as "already there",
 * and the start then failed on the first folder inside it.
 *
 * A folder the disk lost can also stop every start. On a PS5 whose /data/ps5upload was damaged,
 * stat() and chdir() on it still worked, but listing it or looking up any name in it failed with
 * EINVAL (EBADF for rmdir), so every start ended with "cannot create payload directories" until the
 * folder was renamed by hand. Now, when making the folders fails that way, the one in the way is
 * renamed to <name>.broken-<unix time> beside it, once, and the folders are made again. What was in
 * it stays there; nothing is deleted. A folder counts as damaged only when two looks, a moment apart,
 * both say so: a read error that passes moves nothing, and the start goes on. The root is moved when it is not a folder or cannot be listed;
 * else the folder of `subdirs` that could not be made, or the root after all if that one cannot be
 * renamed either (its name in the root is what is damaged). A symbolic link is never moved (it is
 * somebody's choice), and nor is anything for a failure that renaming cannot cure: no permission
 * (EACCES/EPERM: the helper is not elevated), a full or read-only disk (ENOSPC/EROFS), no memory or
 * descriptors. Nor is a folder that is a mount point, or anything whose device cannot be told: the
 * rename is checked with xdev_rename_crosses_l first (cross_device.h), as this kernel panics on a
 * rename across a mount.
 *
 * Every failure, and every rename, is a line in startup.log (start_trace.h) with the path and errno.
 *
 * Tests: payload/tests/data_root_selftest.c.
 */

/* The wait before anything is looked at a second time and moved (the host test swaps it). */
extern void (*data_root_pause)(void);

/* Makes `root`, then each of the `count` paths in `subdirs` (full paths, inside `root`). 0 when all
 * are folders; -1 with errno from the first one that is not, after the one retry described above. */
int data_root_ensure(const char *root, const char *const *subdirs, size_t count);

/* 1 when a failure with this errno means the folder itself is damaged or something else is in its
 * place (EINVAL, EBADF, EIO, ENOTDIR), so moving it aside can help; 0 for any other. */
int data_root_damage_errno(int e);

#endif
