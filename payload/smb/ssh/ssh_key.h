/* A user's private key for public-key sign-in: parsed from its text and used to sign.
 *
 * Accepted: OpenSSH's own format ("-----BEGIN OPENSSH PRIVATE KEY-----", what ssh-keygen writes)
 * holding an ed25519 or RSA key, and PEM RSA keys ("RSA PRIVATE KEY", PKCS#8 "PRIVATE KEY").
 * Refused with a plain reason: a key with a passphrase (remove it with ssh-keygen -p, or use a
 * password), DSA, ECDSA user keys, RSA under 2048 or over 4096 bits. RSA keys sign with
 * rsa-sha2-512 or rsa-sha2-256, never SHA-1. Pure; host-tested and fuzzed. */
#ifndef PS5UPLOAD_SSH_KEY_H
#define PS5UPLOAD_SSH_KEY_H

#include <stddef.h>
#include <stdint.h>

#include <bearssl.h>

#define SSH_KEY_TEXT_MAX 16384u
#define SSH_PUBBLOB_MAX 1100u

enum { SSH_UK_NONE = 0, SSH_UK_ED25519 = 1, SSH_UK_RSA = 2 };

typedef struct {
    int type;
    uint8_t ed_sk[64];             /* ed25519: seed || public key */
    br_rsa_private_key rsa;        /* RSA: points into mem */
    uint8_t *mem;                  /* RSA: p q dp dq iq, heap, wiped on free */
    size_t mem_len;
    uint8_t pub[SSH_PUBBLOB_MAX];  /* the public key blob (what the server is offered) */
    size_t pub_len;
} ssh_userkey_t;

/* 0, or -1 with *why set (no secret in it). */
int ssh_userkey_parse(const char *text, size_t len, ssh_userkey_t *k, const char **why);
/* The algorithm name the key signs as: "ssh-ed25519", "rsa-sha2-512" or "rsa-sha2-256"
 * (rsa256 = 1: the server listed only rsa-sha2-256). */
const char *ssh_userkey_alg(const ssh_userkey_t *k, int rsa256);
/* The SSH signature blob (string alg, string sig) over data. Returns its length, or -1. */
int ssh_userkey_sign(const ssh_userkey_t *k, int rsa256, const uint8_t *data, size_t n, uint8_t *out, size_t cap);
void ssh_userkey_free(ssh_userkey_t *k);

#endif
