/* FTP and FTPS servers as an xfs_t (smbd_copy.h), opened through rfs_open (rfs.h).
 *
 * Sessions: the connection keeps up to FTP_SESS_MAX signed-in control sessions, fewer when the
 * server says it has too many connections from us (421 at sign-in shrinks the pool for good). A
 * positioned read is REST <offset> + RETR on a session of its own, left open where it stopped so the
 * next read from there needs no new transfer; a session whose transfer is parked elsewhere is taken
 * back by closing that data connection and reading the transfer's end reply, then a NOOP that must
 * answer in step, or the session is signed in again. Every step has a timeout.
 *
 * FTPS: explicit (AUTH TLS) on any port but 990, implicit TLS on 990; TLS 1.2, PROT P, and every
 * data connection resumes its control connection's TLS session (servers that require that refuse
 * one that does not). The certificate is pinned (rfs.h) on every handshake.
 *
 * Listings: MLSD when FEAT names MLST, else LIST in the folder (Unix and Windows forms,
 * ftp_parse.h). FEAT is asked once; a command a server may not have is never tried blind (an FTPS
 * server that does not know MLSD can leave the data connection hanging). */
#ifndef PS5UPLOAD_FTPFS_H
#define PS5UPLOAD_FTPFS_H

#include "rfs.h"

#define FTP_SESS_MAX 4
#define FTP_IMPLICIT_PORT 990

int ftpfs_open(xfs_t *fs, const rconn_t *c, char *detail, size_t detail_cap, rfs_cert_t *cert);
void ftpfs_close(xfs_t *fs);
const char *ftpfs_info(xfs_t *fs, char *buf, size_t cap);
int ftpfs_owns(const xfs_t *fs);

#endif
