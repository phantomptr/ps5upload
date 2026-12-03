/* The SSH client's cryptography, all from code already in the tree: Monocypher (X25519,
 * ChaCha20, Poly1305, the Ed25519 group arithmetic) and BearSSL (SHA-2, AES-GCM with AES-NI and
 * PCLMUL when the CPU has them, RSA PKCS#1 v1.5, ECDSA P-256). Only modern algorithms exist here:
 * no CBC, no SHA-1, no non-AEAD MACs.
 *
 * Packet protection (the two ciphers are both AEAD, so there is never a separate MAC):
 *   chacha20-poly1305@openssh.com: a 64-byte key; the second half encrypts the 4-byte length, the
 *     first half the rest; the Poly1305 key is the first 32 bytes of ChaCha20 block 0; the nonce
 *     is the packet's sequence number. The tag covers the encrypted length and payload.
 *   aes256-gcm@openssh.com (RFC 5647): the length is clear and is the AAD; a 12-byte nonce whose
 *     last 8 bytes count packets. */
#ifndef PS5UPLOAD_SSH_CRYPTO_H
#define PS5UPLOAD_SSH_CRYPTO_H

#include <stddef.h>
#include <stdint.h>

#include <bearssl.h>

#define SSH_TAG_LEN 16

enum { SSH_CIPH_NONE = 0, SSH_CIPH_CHACHA = 1, SSH_CIPH_AESGCM = 2 };

typedef struct {
    int alg;
    uint8_t k_main[32]; /* chacha: payload key */
    uint8_t k_hdr[32];  /* chacha: length key */
    uint8_t iv[12];     /* gcm: fixed 4 bytes + an 8-byte counter */
    br_aes_gen_ctr_keys aes;
    br_gcm_context gcm;
} ssh_cipher_t;

/* The cipher's name -> SSH_CIPH_*, or -1. Key and IV lengths it needs. */
int ssh_cipher_by_name(const char *name);
size_t ssh_cipher_key_len(int alg);
size_t ssh_cipher_iv_len(int alg);
/* The block size that padding rounds to (8 for none and chacha, 16 for GCM). */
size_t ssh_cipher_block(int alg);
/* 4 when the length field is outside the padded block (both AEADs), 0 for none. */
size_t ssh_cipher_aad(int alg);
size_t ssh_cipher_tag(int alg);
void ssh_cipher_init(ssh_cipher_t *c, int alg, const uint8_t *key, const uint8_t *iv);
void ssh_cipher_wipe(ssh_cipher_t *c);

/* Seal a whole packet in place: buf holds 4 + len bytes (the length field and the padded body);
 * the tag is written at buf + 4 + len (ssh_cipher_tag bytes of room needed). */
void ssh_cipher_seal(ssh_cipher_t *c, uint32_t seq, uint8_t *buf, size_t len);
/* The packet length from its first 4 bytes (decrypted for chacha; the bytes are not changed). */
uint32_t ssh_cipher_peek_len(ssh_cipher_t *c, uint32_t seq, const uint8_t enc4[4]);
/* Check the tag of buf (4 + len bytes, tag after them) and decrypt the body in place (the length
 * field is left as it came). 0, or -1 when the tag does not match (nothing is usable then). */
int ssh_cipher_open(ssh_cipher_t *c, uint32_t seq, uint8_t *buf, size_t len);

/* Hashes. */
void ssh_sha256(const void *p, size_t n, uint8_t out[32]);
void ssh_sha512(const void *p, size_t n, uint8_t out[64]);

/* "SHA256:" + base64 without padding of SHA-256(blob): what OpenSSH shows (ssh-keygen -lf). */
void ssh_fingerprint(const uint8_t *blob, size_t n, char out[64]);

/* Random bytes from the system. */
void ssh_random(void *p, size_t n);
/* Constant-time compare: 0 when equal. */
int ssh_ct_neq(const void *a, const void *b, size_t n);
void ssh_wipe(void *p, size_t n);

/* X25519. */
void ssh_x25519_keypair(uint8_t sk[32], uint8_t pk[32]);
/* 0, or -1 when the result is all zero (a low-order point). */
int ssh_x25519(uint8_t out[32], const uint8_t sk[32], const uint8_t peer[32]);

/* Ed25519 (RFC 8032, SHA-512). */
int ssh_ed25519_verify(const uint8_t sig[64], const uint8_t pk[32], const uint8_t *msg, size_t n);
/* sk: the 32-byte seed followed by the 32-byte public key (OpenSSH's layout). */
void ssh_ed25519_sign(uint8_t sig[64], const uint8_t sk[64], const uint8_t *msg, size_t n);

/* RSA PKCS#1 v1.5 over SHA-256 (sha512 = 0) or SHA-512 (sha512 = 1). The modulus and exponent are
 * big-endian magnitudes; a signature shorter than the modulus is left-padded. 0 = valid. */
int ssh_rsa_verify(const uint8_t *n, size_t nlen, const uint8_t *e, size_t elen, const uint8_t *sig, size_t slen,
                   int sha512, const uint8_t *msg, size_t mlen);
/* ECDSA P-256 over SHA-256; q is the 65-byte uncompressed point, r and s big-endian magnitudes.
 * 0 = valid. */
int ssh_p256_verify(const uint8_t *q, size_t qlen, const uint8_t *r, size_t rlen, const uint8_t *s, size_t slen,
                    const uint8_t *msg, size_t mlen);

#endif
