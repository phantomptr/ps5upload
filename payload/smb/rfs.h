/* A saved network server of any protocol, and the one call that opens it as an xfs_t (smbd_copy.h).
 *
 * The daemon's ops (smbd_main.c) and jobs (smbd_jobs.c) only ever see this: SMB (smbd_smbfs.c, through
 * a copy of the SMB fields), FTP / FTPS (ftpfs.c) and WebDAV over http / https (davfs.c). Copy, the
 * library scan and image reads work on xfs_t alone, so every protocol gets them.
 *
 * TLS servers (FTPS, WebDAV over https) are trusted on first use: no certificate authority is
 * consulted. The leaf certificate's fingerprint, "SHA256:" + unpadded base64 of SHA-256 over its DER
 * (the desktop app's format, so a fingerprint it accepted can be pushed and matches), must equal
 * `host_key`. With none saved the open fails XE_HOST_KEY_UNKNOWN, with another one
 * XE_HOST_KEY_CHANGED; either way `cert` (when given) says what the server showed. Every TLS
 * handshake is checked, an FTPS data connection's too. */
#ifndef PS5UPLOAD_RFS_H
#define PS5UPLOAD_RFS_H

#include <stddef.h>
#include <stdint.h>

#include "smbd_copy.h"
#include "smbd_path.h"
#include "smbd_user_agent.h"

typedef enum { RP_SMB = 1, RP_FTP, RP_FTPS, RP_WEBDAV, RP_WEBDAVS, RP_SFTP } rproto_t;

#define RFS_FP_MAX 64u /* "SHA256:" + 43 base64 characters + NUL */
#define RFS_KEY_MAX 8192u /* an SFTP private key's text (RSA 4096 is about 3.4 KB) */

typedef struct {
    rproto_t proto;
    char host[SMBP_HOST_MAX];
    uint16_t port;
    char share[SMBP_SHARE_MAX]; /* SMB only */
    char base[SMBP_PATH_MAX];   /* WebDAV: the DAV root on the server ("remote.php/dav/files/me", "" = "/") */
    int from_root;              /* FTP: paths from the server's "/", not from the folder it signs in to */
    char user[256];             /* "" = guest (SMB) / anonymous (FTP) / no sign-in (WebDAV) */
    char password[256];
    char domain[256];           /* SMB only */
    char host_key[RFS_FP_MAX];  /* the accepted certificate (SFTP: host key) fingerprint; "" = none yet */
    char ssh_key[RFS_KEY_MAX];  /* SFTP: a private key's text for public-key sign-in; "" = none */
    char user_agent[SMBD_USER_AGENT_MAX + 1]; /* WebDAV(S): custom header value; "" = default "ps5upload" */
    int timeout_s;              /* per network step; 0 = 10 */
    int dav_conns;              /* WebDAV downloads: concurrent ranged GETs; 0 = default 4 */
    /* Set by anyone to make the connection's waits end early (a job's cancel); may be NULL. */
    const volatile int *cancel;
} rconn_t;

/* What a TLS server showed: filled on XE_HOST_KEY_UNKNOWN / _CHANGED (and best-effort on other
 * TLS failures, `fingerprint` "" when no certificate was seen). */
typedef struct {
    char fingerprint[RFS_FP_MAX];
    char subject[128]; /* the certificate's subject common name (or "") */
    char issuer[128];  /* its issuer's common name (or "") */
    int64_t not_after; /* the end of its validity, Unix seconds (0 = unknown) */
} rfs_cert_t;

/* "smb", "ftp", "ftps", "webdav", "webdavs" <-> rproto_t (0 for an unknown name). */
rproto_t rfs_proto_of(const char *name);
const char *rfs_proto_name(rproto_t p);
/* The protocol's usual port (445, 21, 21, 80, 443). */
uint16_t rfs_default_port(rproto_t p);

/* Wipes the password, the private key and the optional custom User-Agent. */
void rconn_clear(rconn_t *c);

/* Connect, sign in and fill `fs`. 0 or a negative xerr_t; `detail` gets a message for the user
 * (never a password). `cert` (may be NULL) as above. The connection keeps a copy of `c`. */
int rfs_open(xfs_t *fs, const rconn_t *c, char *detail, size_t detail_cap, rfs_cert_t *cert);
void rfs_close(xfs_t *fs);
/* What the connection is, for a probe and a job's log line: "SMB 3.1.1", "FTPS TLS1.2 MLSD",
 * "WebDAV https". */
const char *rfs_info(xfs_t *fs, char *buf, size_t cap);
/* The SMB dialect (0x0202 ... 0x0311) of an SMB connection, else 0. */
unsigned rfs_dialect(xfs_t *fs);

#endif
