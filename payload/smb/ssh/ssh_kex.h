/* The pure parts of the SSH key exchange (RFC 4253 section 7, RFC 8731 curve25519-sha256): our
 * KEXINIT, the server's KEXINIT, choosing algorithms, the server's ECDH reply, the exchange hash,
 * the host key's signature over it, and key derivation. No I/O: host-tested and fuzzed.
 *
 * What we offer and nothing else:
 *   kex        curve25519-sha256, curve25519-sha256@libssh.org (+ ext-info-c and
 *              kex-strict-c-v00@openssh.com, which are markers, not methods)
 *   host keys  ssh-ed25519, ecdsa-sha2-nistp256, rsa-sha2-512, rsa-sha2-256
 *   ciphers    chacha20-poly1305@openssh.com, aes256-gcm@openssh.com (both AEAD: no MAC is ever
 *              used; the MAC list carries one name only because some servers refuse an empty one)
 *   no compression.
 *
 * Terrapin (CVE-2023-48795): with a server that offers strict key exchange
 * (kex-strict-s-v00@openssh.com) both sides reset sequence numbers at NEWKEYS and the first
 * exchange takes nothing but key-exchange messages. A server that does not offer it is offered
 * aes256-gcm@openssh.com only (the attack needs ChaCha20-Poly1305 or an encrypt-then-MAC mode),
 * and one that has neither is refused. */
#ifndef PS5UPLOAD_SSH_KEX_H
#define PS5UPLOAD_SSH_KEX_H

#include <stddef.h>
#include <stdint.h>

#define SSH_MSG_DISCONNECT 1
#define SSH_MSG_IGNORE 2
#define SSH_MSG_UNIMPLEMENTED 3
#define SSH_MSG_DEBUG 4
#define SSH_MSG_SERVICE_REQUEST 5
#define SSH_MSG_SERVICE_ACCEPT 6
#define SSH_MSG_EXT_INFO 7
#define SSH_MSG_KEXINIT 20
#define SSH_MSG_NEWKEYS 21
#define SSH_MSG_KEX_ECDH_INIT 30
#define SSH_MSG_KEX_ECDH_REPLY 31
#define SSH_MSG_USERAUTH_REQUEST 50
#define SSH_MSG_USERAUTH_FAILURE 51
#define SSH_MSG_USERAUTH_SUCCESS 52
#define SSH_MSG_USERAUTH_BANNER 53
#define SSH_MSG_USERAUTH_INFO_REQUEST 60
#define SSH_MSG_USERAUTH_INFO_RESPONSE 61
#define SSH_MSG_GLOBAL_REQUEST 80
#define SSH_MSG_REQUEST_SUCCESS 81
#define SSH_MSG_REQUEST_FAILURE 82
#define SSH_MSG_CHANNEL_OPEN 90
#define SSH_MSG_CHANNEL_OPEN_CONFIRMATION 91
#define SSH_MSG_CHANNEL_OPEN_FAILURE 92
#define SSH_MSG_CHANNEL_WINDOW_ADJUST 93
#define SSH_MSG_CHANNEL_DATA 94
#define SSH_MSG_CHANNEL_EXTENDED_DATA 95
#define SSH_MSG_CHANNEL_EOF 96
#define SSH_MSG_CHANNEL_CLOSE 97
#define SSH_MSG_CHANNEL_REQUEST 98
#define SSH_MSG_CHANNEL_SUCCESS 99
#define SSH_MSG_CHANNEL_FAILURE 100

#define SSH_KEXINIT_MAX 16384u /* a server KEXINIT larger than this is refused */

typedef enum { SSH_HK_ED25519 = 1, SSH_HK_P256, SSH_HK_RSA512, SSH_HK_RSA256 } ssh_hk_t;

/* The server's KEXINIT, pointers into its payload. */
typedef struct {
    const uint8_t *list[10]; /* kex, hostkey, enc c2s, enc s2c, mac c2s, mac s2c, comp c2s, comp s2c,
                                lang c2s, lang s2c */
    size_t len[10];
    int first_follows;
} ssh_kexinit_t;

/* 0, or -1 when the payload (from its message byte) is not a well-formed KEXINIT. */
int ssh_kexinit_parse(const uint8_t *p, size_t n, ssh_kexinit_t *k);

typedef struct {
    int strict;      /* both sides do strict key exchange */
    int ext_info;    /* the server may send EXT_INFO (we asked with ext-info-c) */
    ssh_hk_t hostkey;
    char hostkey_name[32];
    int c2s, s2c;    /* SSH_CIPH_* */
    char cipher_name[48]; /* c2s, for the log */
    int skip_guess;  /* the server sent a guessed first kex packet that is wrong: drop it */
} ssh_algs_t;

/* Our KEXINIT payload for a server whose KEXINIT is `srv` (NULL: the full offer; for a rekey,
 * strict: the state of the first exchange). Returns the length, or -1 when it does not fit; *why
 * is set when the server cannot be served at all. aes_first: put AES-GCM before ChaCha20. */
int ssh_kexinit_build(uint8_t *out, size_t cap, const ssh_kexinit_t *srv, int rekey, int strict, int aes_first,
                      const char **why);
/* Pick from our offer (`ours`, the KEXINIT we built) and the server's. 0, or -1 with *why. */
int ssh_negotiate(const ssh_kexinit_t *ours, const ssh_kexinit_t *srv, int rekey, int strict_before,
                  ssh_algs_t *a, const char **why);

/* The server's KEX_ECDH_REPLY (payload from its message byte). */
typedef struct {
    const uint8_t *hostkey;
    size_t hostkey_len;
    const uint8_t *q_s; /* 32 bytes */
    const uint8_t *sig;
    size_t sig_len;
} ssh_ecdh_reply_t;
int ssh_ecdh_reply_parse(const uint8_t *p, size_t n, ssh_ecdh_reply_t *r);

/* A host key blob of the negotiated type (ssh-rsa for both rsa-sha2-*) and its signature over the
 * exchange hash, the signature's algorithm name exactly the negotiated one (no downgrade to
 * ssh-rsa / SHA-1). 0 = valid. */
int ssh_hostkey_verify(ssh_hk_t alg, const uint8_t *blob, size_t blen, const uint8_t *sig, size_t slen,
                       const uint8_t *h, size_t hlen);

/* H = SHA-256(V_C, V_S, I_C, I_S, K_S, Q_C, Q_S, K); K is the X25519 result as an mpint. */
void ssh_exchange_hash(const char *v_c, const char *v_s, const uint8_t *i_c, size_t i_c_len, const uint8_t *i_s,
                       size_t i_s_len, const uint8_t *k_s, size_t k_s_len, const uint8_t q_c[32],
                       const uint8_t q_s[32], const uint8_t k[32], uint8_t h[32]);
/* RFC 4253 7.2: HASH(K || H || letter || session_id), extended to `len` bytes. */
void ssh_derive(const uint8_t k[32], const uint8_t h[32], char letter, const uint8_t sid[32], uint8_t *out,
                size_t len);

#endif
