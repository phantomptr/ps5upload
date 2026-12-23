/* One side of a serve session (smbd_serve.h) over a package in parts on the PS5 (#1317): reads the
 * set (include/pkg_parts.h) as one file. Nothing else works on it: it cannot list or write. */
#ifndef PS5UPLOAD_SMBD_PARTSFS_H
#define PS5UPLOAD_SMBD_PARTSFS_H

#include "pkg_parts.h"
#include "smbd_copy.h"

/* `fs` takes the set over; partsfs_close (serve_start's fs_close) frees it. The path the calls get is
 * not looked at. A part that is gone or is no longer the file that was found answers
 * XE_NOT_SUPPORTED, which ends a session at once: no other try would bring those bytes back. */
void partsfs_init(xfs_t *fs, pkg_parts_t *set);
void partsfs_close(xfs_t *fs);

#endif
