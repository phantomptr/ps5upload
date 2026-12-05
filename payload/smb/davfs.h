/* WebDAV (RFC 4918) over http or https as an xfs_t (smbd_copy.h), opened through rfs_open (rfs.h).
 *
 * PROPFIND (Depth 0 / 1) for stat and listings, GET with Range for reads (a 200 for a range is taken
 * only from offset 0), PUT for writes (no partial PUT exists: a write that broke restarts its file
 * from 0, open_write(resume=1) answers XE_NOT_SUPPORTED), MKCOL, MOVE (Overwrite F/T), DELETE.
 * Basic or Digest sign-in (Digest is used when the server offers it). Paths are under the
 * connection's `base`. Over https the certificate is pinned (rfs.h) and no redirect is followed. */
#ifndef PS5UPLOAD_DAVFS_H
#define PS5UPLOAD_DAVFS_H

#include "rfs.h"

int davfs_open(xfs_t *fs, const rconn_t *c, char *detail, size_t detail_cap, rfs_cert_t *cert);
void davfs_close(xfs_t *fs);
const char *davfs_info(xfs_t *fs, char *buf, size_t cap);
int davfs_owns(const xfs_t *fs);

#endif
