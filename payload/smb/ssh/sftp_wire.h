/* SFTP version 3 (draft-ietf-secsh-filexfer-02, what OpenSSH and Dropbear's servers speak): the
 * message numbers and the pure parsers of what a server sends. No I/O: host-tested and fuzzed. */
#ifndef PS5UPLOAD_SFTP_WIRE_H
#define PS5UPLOAD_SFTP_WIRE_H

#include <stddef.h>
#include <stdint.h>

#include "ssh_buf.h"

#define SFTP_INIT 1
#define SFTP_VERSION 2
#define SFTP_OPEN 3
#define SFTP_CLOSE 4
#define SFTP_READ 5
#define SFTP_WRITE 6
#define SFTP_LSTAT 7
#define SFTP_OPENDIR 11
#define SFTP_READDIR 12
#define SFTP_REMOVE 13
#define SFTP_MKDIR 14
#define SFTP_RMDIR 15
#define SFTP_REALPATH 16
#define SFTP_STAT 17
#define SFTP_RENAME 18
#define SFTP_EXTENDED 200
#define SFTP_STATUS 101
#define SFTP_HANDLE 102
#define SFTP_DATA 103
#define SFTP_NAME 104
#define SFTP_ATTRS 105
#define SFTP_EXTENDED_REPLY 201

#define SFTP_FXF_READ 0x01
#define SFTP_FXF_WRITE 0x02
#define SFTP_FXF_CREAT 0x08
#define SFTP_FXF_TRUNC 0x10

#define SFTP_ATTR_SIZE 0x01
#define SFTP_ATTR_UIDGID 0x02
#define SFTP_ATTR_PERMISSIONS 0x04
#define SFTP_ATTR_ACMODTIME 0x08
#define SFTP_ATTR_EXTENDED 0x80000000u

#define SFTP_FX_OK 0
#define SFTP_FX_EOF 1

#define SFTP_MSG_MAX (1024u * 1024u) /* a larger message from the server is refused */
#define SFTP_HANDLE_MAX 256u

typedef struct {
    uint32_t flags;
    uint64_t size;
    uint32_t perm;
    uint32_t mtime;
} sftp_attrs_t;

enum { SFTP_K_FILE = 1, SFTP_K_DIR = 2, SFTP_K_LINK = 3, SFTP_K_OTHER = 4 };

/* ATTRS at the reader (RFC draft section 5). 0 or -1. */
int sftp_attrs_parse(sshr_t *r, sftp_attrs_t *a);
/* The kind its permission bits name (no permissions: SFTP_K_OTHER). */
int sftp_attrs_kind(const sftp_attrs_t *a);

/* The server's VERSION (body after the type byte): version and the extensions we use. */
typedef struct {
    uint32_t version;
    int posix_rename, statvfs, limits, fsync;
} sftp_version_t;
int sftp_version_parse(const uint8_t *p, size_t n, sftp_version_t *v);

/* A STATUS body (after type and id): the code; the message is not needed. 0 or -1. */
int sftp_status_parse(const uint8_t *p, size_t n, uint32_t *code);
/* The daemon's xerr_t for a status code (OK -> 0). */
int sftp_status_err(uint32_t code);

/* A HANDLE body: the handle (at most SFTP_HANDLE_MAX bytes). 0 or -1. */
int sftp_handle_parse(const uint8_t *p, size_t n, const uint8_t **h, size_t *hl);
/* A DATA body: the data. 0 or -1. */
int sftp_data_parse(const uint8_t *p, size_t n, const uint8_t **d, size_t *dl);

/* A NAME body, one entry at a time: start with sftp_name_begin (the count), then call
 * sftp_name_next count times. Names point into the body. 0 or -1. */
int sftp_name_begin(sshr_t *r, const uint8_t *p, size_t n, uint32_t *count);
int sftp_name_next(sshr_t *r, const uint8_t **name, size_t *nl, sftp_attrs_t *a);

/* limits@openssh.com reply body (after type and id). 0 or -1. */
int sftp_limits_parse(const uint8_t *p, size_t n, uint64_t *max_read, uint64_t *max_write);
/* statvfs@openssh.com reply body: the free bytes for an unprivileged user. 0 or -1. */
int sftp_statvfs_parse(const uint8_t *p, size_t n, uint64_t *free_bytes);

#endif
