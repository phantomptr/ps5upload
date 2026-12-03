/* A minimal SSH-2 client for the share daemon's SFTP backend (RFC 4251-4254): one TCP connection,
 * one session channel running the "sftp" subsystem. Algorithms: ssh_kex.h. Blocking I/O with a
 * per-wait timeout; one thread at a time per connection.
 *
 * Order of trust: the server's host key signature over the exchange hash is checked, and its
 * fingerprint compared with the one the user accepted, before anything about the user (name,
 * password, key) is sent. No accepted fingerprint -> XE_HOST_KEY_UNKNOWN; a different one ->
 * XE_HOST_KEY_CHANGED; both hand back the fingerprint the server presented. A server-started
 * re-key must present the same host key.
 *
 * Every length the server sends is checked against a bounded buffer (packets: SSH_RX_MAX; the
 * channel's unread data never exceeds the window we granted). Secrets are wiped when the
 * connection is closed. */
#ifndef PS5UPLOAD_SSH_H
#define PS5UPLOAD_SSH_H

#include <stddef.h>
#include <stdint.h>

#include "ssh_key.h"

#define SSH_RX_MAX (64u * 1024u)          /* largest packet taken from the server */
#define SSH_CHAN_WINDOW (8u * 1024u * 1024u)
#define SSH_CHAN_MAXPKT 32768u            /* largest channel data packet we take */
#define SSH_FP_LEN 64

typedef struct {
    const char *host;
    uint16_t port;
    const char *user;
    const char *password;     /* "" = none */
    const ssh_userkey_t *key; /* NULL = none */
    const char *host_key;     /* the accepted "SHA256:..." fingerprint; "" = none yet */
    int timeout_s;            /* per wait; 0 = 15 */
    int test_fd;              /* tests only: a connected socket + 1 (0 = connect to host:port) */
    /* Set by anyone to end every wait early with XE_CANCELLED (a job's cancel); may be NULL. Checked
     * at least four times a second while the connection waits on the network. */
    const volatile int *cancel;
} ssh_opts_t;

typedef struct ssh ssh_t;

/* Connect, exchange keys, check the host key, sign in and start the sftp subsystem. 0 with *out
 * set, or a negative xerr_t (smbd_path.h). `fp` gets the server's fingerprint whenever the key
 * exchange got that far ("" otherwise); `detail` a plain reason (never a secret). */
int ssh_open(ssh_t **out, const ssh_opts_t *o, char fp[SSH_FP_LEN], char *detail, size_t cap);
void ssh_close(ssh_t *s);
/* "SFTP chacha20-poly1305@openssh.com ssh-ed25519" for the log and probe. */
const char *ssh_info(const ssh_t *s);

/* The channel as a byte stream. write: all of it (waits for the server's window). 0 or xerr. */
int ssh_chan_write(ssh_t *s, const void *p, size_t n);
/* Wait until at least `need` unread bytes are buffered; *p points at them. 0 or xerr. */
int ssh_chan_need(ssh_t *s, size_t need, const uint8_t **p);
/* Mark n buffered bytes read (the server's window is topped up as they are). */
int ssh_chan_consume(ssh_t *s, size_t n);
/* Unread bytes buffered now (no waiting). */
size_t ssh_chan_avail(const ssh_t *s);
/* Test hook: 1 puts AES-GCM first, 2 ChaCha20 first, 0 (default) AES-GCM first only when the CPU
 * has AES-NI. */
extern int ssh_cipher_pref;
/* Change the per-wait timeout. */
void ssh_set_timeout(ssh_t *s, int seconds);

#endif
