#include "sftp_wire.h"

#include <string.h>

#include "smbd_path.h"

int sftp_attrs_parse(sshr_t *r, sftp_attrs_t *a) {
    memset(a, 0, sizeof *a);
    a->flags = sshr_u32(r);
    if (a->flags & SFTP_ATTR_SIZE) a->size = sshr_u64(r);
    if (a->flags & SFTP_ATTR_UIDGID) {
        (void)sshr_u32(r);
        (void)sshr_u32(r);
    }
    if (a->flags & SFTP_ATTR_PERMISSIONS) a->perm = sshr_u32(r);
    if (a->flags & SFTP_ATTR_ACMODTIME) {
        (void)sshr_u32(r);
        a->mtime = sshr_u32(r);
    }
    if (a->flags & SFTP_ATTR_EXTENDED) {
        uint32_t cnt = sshr_u32(r), i;
        for (i = 0; i < cnt && !r->bad; i++) {
            const uint8_t *x;
            size_t xl;
            if (sshr_str(r, &x, &xl) != 0 || sshr_str(r, &x, &xl) != 0) break;
        }
    }
    return r->bad ? -1 : 0;
}

int sftp_attrs_kind(const sftp_attrs_t *a) {
    if (!(a->flags & SFTP_ATTR_PERMISSIONS)) return SFTP_K_OTHER;
    switch (a->perm & 0170000u) {
    case 0040000u: return SFTP_K_DIR;
    case 0100000u: return SFTP_K_FILE;
    case 0120000u: return SFTP_K_LINK;
    default: return SFTP_K_OTHER;
    }
}

static int str_is(const uint8_t *p, size_t n, const char *s) { return n == strlen(s) && memcmp(p, s, n) == 0; }

int sftp_version_parse(const uint8_t *p, size_t n, sftp_version_t *v) {
    sshr_t r;
    unsigned i;
    memset(v, 0, sizeof *v);
    sshr_init(&r, p, n);
    v->version = sshr_u32(&r);
    if (r.bad) return -1;
    for (i = 0; r.n > 0 && i < 256; i++) {
        const uint8_t *name, *data;
        size_t nl, dl;
        if (sshr_str(&r, &name, &nl) != 0 || sshr_str(&r, &data, &dl) != 0) return -1;
        if (str_is(name, nl, "posix-rename@openssh.com")) v->posix_rename = 1;
        else if (str_is(name, nl, "statvfs@openssh.com")) v->statvfs = 1;
        else if (str_is(name, nl, "limits@openssh.com")) v->limits = 1;
        else if (str_is(name, nl, "fsync@openssh.com")) v->fsync = 1;
    }
    return 0;
}

int sftp_status_parse(const uint8_t *p, size_t n, uint32_t *code) {
    sshr_t r;
    sshr_init(&r, p, n);
    *code = sshr_u32(&r);
    /* message and language follow; some servers leave them out */
    return r.bad ? -1 : 0;
}

int sftp_status_err(uint32_t code) {
    switch (code) {
    case 0: return 0;
    case 2:  /* NO_SUCH_FILE */
    case 10: /* NO_SUCH_PATH */ return XE_NOT_FOUND;
    case 3:  /* PERMISSION_DENIED */
    case 12: /* WRITE_PROTECT */ return XE_ACCESS;
    case 6:  /* NO_CONNECTION */
    case 7:  /* CONNECTION_LOST */ return XE_DISCONNECTED;
    case 8:  /* OP_UNSUPPORTED */ return XE_NOT_SUPPORTED;
    case 11: /* FILE_ALREADY_EXISTS */
    case 18: /* DIR_NOT_EMPTY */ return XE_EXISTS;
    case 14: /* NO_SPACE_ON_FILESYSTEM */
    case 15: /* QUOTA_EXCEEDED */ return XE_NO_SPACE;
    case 19: /* NOT_A_DIRECTORY */ return XE_NOT_DIR;
    case 24: /* FILE_IS_A_DIRECTORY */ return XE_IS_DIR;
    case 20: /* INVALID_FILENAME */ return XE_BAD_NAME;
    default: return XE_IO;
    }
}

int sftp_handle_parse(const uint8_t *p, size_t n, const uint8_t **h, size_t *hl) {
    sshr_t r;
    sshr_init(&r, p, n);
    if (sshr_str(&r, h, hl) != 0 || *hl == 0 || *hl > SFTP_HANDLE_MAX) return -1;
    return 0;
}

int sftp_data_parse(const uint8_t *p, size_t n, const uint8_t **d, size_t *dl) {
    sshr_t r;
    sshr_init(&r, p, n);
    return sshr_str(&r, d, dl);
}

int sftp_name_begin(sshr_t *r, const uint8_t *p, size_t n, uint32_t *count) {
    sshr_init(r, p, n);
    *count = sshr_u32(r);
    /* every entry takes at least 12 bytes: a count past what the body can hold is a lie */
    if (r->bad || *count > r->n / 12u) return -1;
    return 0;
}

int sftp_name_next(sshr_t *r, const uint8_t **name, size_t *nl, sftp_attrs_t *a) {
    const uint8_t *ln;
    size_t lnl;
    if (sshr_str(r, name, nl) != 0 || sshr_str(r, &ln, &lnl) != 0) return -1;
    return sftp_attrs_parse(r, a);
}

int sftp_limits_parse(const uint8_t *p, size_t n, uint64_t *max_read, uint64_t *max_write) {
    sshr_t r;
    sshr_init(&r, p, n);
    (void)sshr_u64(&r); /* max packet */
    *max_read = sshr_u64(&r);
    *max_write = sshr_u64(&r);
    (void)sshr_u64(&r); /* open handles */
    return r.bad ? -1 : 0;
}

int sftp_statvfs_parse(const uint8_t *p, size_t n, uint64_t *free_bytes) {
    sshr_t r;
    uint64_t bsize, frsize, bavail;
    sshr_init(&r, p, n);
    bsize = sshr_u64(&r);
    frsize = sshr_u64(&r);
    (void)sshr_u64(&r); /* blocks */
    (void)sshr_u64(&r); /* bfree */
    bavail = sshr_u64(&r);
    if (r.bad) return -1;
    if (!frsize) frsize = bsize;
    if (frsize && bavail > UINT64_MAX / frsize) return -1;
    *free_bytes = bavail * frsize;
    return 0;
}
