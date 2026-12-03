/* See rfs.h. */
#include "rfs.h"

#include <stdio.h>
#include <string.h>

#include "davfs.h"
#include "ftpfs.h"
#include "smbd_fs.h"

rproto_t rfs_proto_of(const char *name) {
    if (!name || !strcmp(name, "smb")) return RP_SMB;
    if (!strcmp(name, "ftp")) return RP_FTP;
    if (!strcmp(name, "ftps")) return RP_FTPS;
    if (!strcmp(name, "webdav")) return RP_WEBDAV;
    if (!strcmp(name, "webdavs")) return RP_WEBDAVS;
    return (rproto_t)0;
}

const char *rfs_proto_name(rproto_t p) {
    switch (p) {
    case RP_FTP: return "ftp";
    case RP_FTPS: return "ftps";
    case RP_WEBDAV: return "webdav";
    case RP_WEBDAVS: return "webdavs";
    default: return "smb";
    }
}

uint16_t rfs_default_port(rproto_t p) {
    switch (p) {
    case RP_FTP:
    case RP_FTPS: return 21;
    case RP_WEBDAV: return 80;
    case RP_WEBDAVS: return 443;
    default: return 445;
    }
}

void rconn_clear(rconn_t *c) {
    volatile char *p = c->password;
    size_t i;
    for (i = 0; i < sizeof c->password; i++) p[i] = 0;
}

#ifndef SMBD_NO_SMB
static void smb_of(const rconn_t *c, smbconn_t *s) {
    memset(s, 0, sizeof *s);
    memcpy(s->host, c->host, sizeof s->host);
    s->port = c->port;
    memcpy(s->share, c->share, sizeof s->share);
    memcpy(s->user, c->user, sizeof s->user);
    memcpy(s->password, c->password, sizeof s->password);
    memcpy(s->domain, c->domain, sizeof s->domain);
    s->timeout_s = c->timeout_s;
}
#endif

int rfs_open(xfs_t *fs, const rconn_t *c, char *detail, size_t detail_cap, rfs_cert_t *cert) {
    if (detail_cap) detail[0] = '\0';
    if (cert) memset(cert, 0, sizeof *cert);
    memset(fs, 0, sizeof *fs);
    switch (c->proto) {
    case RP_SMB: {
#ifdef SMBD_NO_SMB /* a host test build of the daemon has no libsmb2 */
        return XE_NOT_SUPPORTED;
#else
        smbconn_t s;
        int rc;
        smb_of(c, &s);
        rc = smbfs_open(fs, &s, detail, detail_cap);
        smbconn_clear(&s);
        return rc;
#endif
    }
    case RP_FTP:
    case RP_FTPS: return ftpfs_open(fs, c, detail, detail_cap, cert);
    case RP_WEBDAV:
    case RP_WEBDAVS: return davfs_open(fs, c, detail, detail_cap, cert);
    default: return XE_BAD_REQUEST;
    }
}

void rfs_close(xfs_t *fs) {
    if (!fs->ops) return;
    if (ftpfs_owns(fs)) ftpfs_close(fs);
    else if (davfs_owns(fs)) davfs_close(fs);
#ifndef SMBD_NO_SMB
    else smbfs_close(fs);
#endif
    memset(fs, 0, sizeof *fs);
}

const char *rfs_info(xfs_t *fs, char *buf, size_t cap) {
    if (cap) buf[0] = '\0';
    if (!fs->ops) return buf;
    if (ftpfs_owns(fs)) return ftpfs_info(fs, buf, cap);
    if (davfs_owns(fs)) return davfs_info(fs, buf, cap);
#ifndef SMBD_NO_SMB
    {
        unsigned d = smbfs_dialect(fs);
        snprintf(buf, cap, "SMB %x.%x.%x", (d >> 8) & 0xf, (d >> 4) & 0xf, d & 0xf);
    }
#endif
    return buf;
}

unsigned rfs_dialect(xfs_t *fs) {
    if (!fs->ops || ftpfs_owns(fs) || davfs_owns(fs)) return 0;
#ifdef SMBD_NO_SMB
    return 0;
#else
    return smbfs_dialect(fs);
#endif
}
