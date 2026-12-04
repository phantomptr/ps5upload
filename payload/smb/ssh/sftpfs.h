/* xfs_t over SFTP (ssh.h + sftp_wire.h): a saved SFTP source as one side of a copy, a listing, a
 * library scan or an image read, exactly like a share (smbd_copy.h).
 *
 * Paths are relative to the source's root: `base` when it is absolute, else the user's home
 * folder (the server's answer to REALPATH ".") joined with `base`; from_root = 1 makes the root
 * "/". Links are followed (a link to a folder lists as a folder, as a share's server does).
 *
 * Reads go out as several SFTP READs at once: pread splits a chunk into pieces and waits for all;
 * read_window/read_start/read_wait keep a copy's blocks in flight on the one channel. Writes are
 * pipelined the same way and every piece's answer is in before pwrite returns. */
#ifndef PS5UPLOAD_SFTPFS_H
#define PS5UPLOAD_SFTPFS_H

#include <stddef.h>
#include <stdint.h>

#include "smbd_copy.h"
#include "smbd_path.h"
#include "ssh.h"

typedef struct {
    char host[SMBP_HOST_MAX];
    uint16_t port;              /* 0 = 22 */
    char user[256];
    char password[256];         /* "" = none */
    char host_key[SSH_FP_LEN];  /* accepted fingerprint; "" = none yet */
    const char *key_pem;        /* private key text, or NULL; copied by sftpfs_open */
    size_t key_len;
    char base[SMBP_PATH_MAX];
    int from_root;
    int timeout_s;
    const volatile int *cancel; /* a job's cancel: ends every network wait early (ssh_opts_t) */
} sftp_conn_t;

/* Connect and fill `fs`. 0 or a negative xerr_t; `fp` gets the server's fingerprint when the key
 * exchange got that far (XE_HOST_KEY_UNKNOWN / _CHANGED carry it), `detail` a plain reason. */
int sftpfs_open(xfs_t *fs, const sftp_conn_t *c, char fp[SSH_FP_LEN], char *detail, size_t cap);
void sftpfs_close(xfs_t *fs);
/* "SFTP chacha20-poly1305@openssh.com ssh-ed25519" */
const char *sftpfs_info(xfs_t *fs);
/* 1 when `fs` is an SFTP connection (rfs.c picks the close and info calls by it). */
int sftpfs_owns(const xfs_t *fs);
/* Wipes the password (the key text is not owned). */
void sftp_conn_clear(sftp_conn_t *c);

#endif
