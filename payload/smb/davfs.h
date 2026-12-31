/* WebDAV (RFC 4918) over http or https as an xfs_t (smbd_copy.h), opened through rfs_open (rfs.h).
 *
 * PROPFIND (Depth 0 / 1) for stat and listings, GET with Range for reads (a 200 for a range is taken
 * only from offset 0), PUT for writes (no partial PUT exists: a write that broke restarts its file
 * from 0, open_write(resume=1) answers XE_NOT_SUPPORTED), MKCOL, MOVE (Overwrite F/T), DELETE.
 * Basic or Digest sign-in (Digest is used when the server offers it). Paths are under the
 * connection's `base`. At most ten redirects are followed. GET/HEAD/PROPFIND may go to another
 * origin; MKCOL/DELETE/MOVE stay on the configured origin so an unsafe request or its Destination
 * cannot be replayed elsewhere. Every redirected method and body is preserved on 301/302/307/308;
 * 303 is followed only for GET/HEAD, so PROPFIND never becomes GET. HTTPS is never downgraded to
 * HTTP. Credentials are sent only to the original scheme/host/port. That origin keeps the user's
 * pinned certificate; a different HTTPS origin uses the built-in CA trust store, hostname and
 * certificate dates (nio_tls_public).
 *
 * A redirect that leaves the saved server never leads to loopback, a link-local or a multicast
 * address, and leads to an address at home (this console's own included) only while every server
 * the request has been to was itself at home (net_scope.h; judged on the address connected to).
 * A folder's listing and the share's own folder are answered where they were asked: a redirect
 * that names another folder or server is not followed, and opening the share then says where it
 * led ("the server redirects to ...; use that address"). */
#ifndef PS5UPLOAD_DAVFS_H
#define PS5UPLOAD_DAVFS_H

#include "rfs.h"

#define DAVFS_CONNS_DEFAULT 4
#define DAVFS_MAX_CONNS 16

/* Supported concurrent WebDAV reads. Shared by request validation, davfs and its host test. */
static inline int davfs_conns_valid(uint64_t n) {
    return n == 4 || n == 6 || n == 8 || n == 12 || n == 14 || n == 16;
}

/* Normalize a stored/requested count for the session. Zero, negative and unsupported values keep
 * the default; the CLI/daemon/WebUI reject those values before they reach here. */
static inline int davfs_conns_effective(int n) {
    return n > 0 && davfs_conns_valid((uint64_t)n) ? n : DAVFS_CONNS_DEFAULT;
}

int davfs_open(xfs_t *fs, const rconn_t *c, char *detail, size_t detail_cap, rfs_cert_t *cert);
void davfs_close(xfs_t *fs);
const char *davfs_info(xfs_t *fs, char *buf, size_t cap);
int davfs_owns(const xfs_t *fs);

#endif
