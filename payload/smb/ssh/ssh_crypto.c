#include "ssh_crypto.h"

#include <stdlib.h>
#include <string.h>

#include "monocypher.h"
#include "ssh_buf.h"

int ssh_cipher_by_name(const char *name) {
    if (strcmp(name, "chacha20-poly1305@openssh.com") == 0) return SSH_CIPH_CHACHA;
    if (strcmp(name, "aes256-gcm@openssh.com") == 0) return SSH_CIPH_AESGCM;
    return -1;
}

size_t ssh_cipher_key_len(int alg) { return alg == SSH_CIPH_CHACHA ? 64 : alg == SSH_CIPH_AESGCM ? 32 : 0; }
size_t ssh_cipher_iv_len(int alg) { return alg == SSH_CIPH_AESGCM ? 12 : 0; }
size_t ssh_cipher_block(int alg) { return alg == SSH_CIPH_AESGCM ? 16 : 8; }
size_t ssh_cipher_aad(int alg) { return alg == SSH_CIPH_NONE ? 0 : 4; }
size_t ssh_cipher_tag(int alg) { return alg == SSH_CIPH_NONE ? 0 : SSH_TAG_LEN; }

void ssh_cipher_init(ssh_cipher_t *c, int alg, const uint8_t *key, const uint8_t *iv) {
    memset(c, 0, sizeof *c);
    c->alg = alg;
    if (alg == SSH_CIPH_CHACHA) {
        memcpy(c->k_main, key, 32);
        memcpy(c->k_hdr, key + 32, 32);
    } else if (alg == SSH_CIPH_AESGCM) {
        const br_block_ctr_class *vt = br_aes_x86ni_ctr_get_vtable();
        br_ghash gh = br_ghash_pclmul_get();
        if (!vt) vt = &br_aes_ct64_ctr_vtable;
        if (!gh) gh = br_ghash_ctmul64;
        vt->init(&c->aes.vtable, key, 32);
        br_gcm_init(&c->gcm, &c->aes.vtable, gh);
        memcpy(c->iv, iv, 12);
    }
}

void ssh_cipher_wipe(ssh_cipher_t *c) { ssh_wipe(c, sizeof *c); }

static void seq_nonce(uint32_t seq, uint8_t n[8]) {
    memset(n, 0, 4);
    ssh_put_u32(n + 4, seq);
}

static void gcm_next(ssh_cipher_t *c) {
    int i;
    for (i = 11; i >= 4; i--)
        if (++c->iv[i] != 0) break;
}

static void chacha_polykey(const ssh_cipher_t *c, const uint8_t nonce[8], uint8_t pk[32]) {
    memset(pk, 0, 32);
    crypto_chacha20_djb(pk, pk, 32, c->k_main, nonce, 0);
}

void ssh_cipher_seal(ssh_cipher_t *c, uint32_t seq, uint8_t *buf, size_t len) {
    if (c->alg == SSH_CIPH_CHACHA) {
        uint8_t nonce[8], pk[32];
        seq_nonce(seq, nonce);
        crypto_chacha20_djb(buf, buf, 4, c->k_hdr, nonce, 0);
        crypto_chacha20_djb(buf + 4, buf + 4, len, c->k_main, nonce, 1);
        chacha_polykey(c, nonce, pk);
        crypto_poly1305(buf + 4 + len, buf, 4 + len, pk);
        ssh_wipe(pk, sizeof pk);
    } else if (c->alg == SSH_CIPH_AESGCM) {
        br_gcm_reset(&c->gcm, c->iv, 12);
        br_gcm_aad_inject(&c->gcm, buf, 4);
        br_gcm_flip(&c->gcm);
        br_gcm_run(&c->gcm, 1, buf + 4, len);
        br_gcm_get_tag(&c->gcm, buf + 4 + len);
        gcm_next(c);
    }
    (void)seq;
}

uint32_t ssh_cipher_peek_len(ssh_cipher_t *c, uint32_t seq, const uint8_t enc4[4]) {
    if (c->alg == SSH_CIPH_CHACHA) {
        uint8_t nonce[8], l[4];
        seq_nonce(seq, nonce);
        crypto_chacha20_djb(l, enc4, 4, c->k_hdr, nonce, 0);
        return ssh_get_u32(l);
    }
    return ssh_get_u32(enc4);
}

int ssh_cipher_open(ssh_cipher_t *c, uint32_t seq, uint8_t *buf, size_t len) {
    if (c->alg == SSH_CIPH_CHACHA) {
        uint8_t nonce[8], pk[32], tag[16];
        int bad;
        seq_nonce(seq, nonce);
        chacha_polykey(c, nonce, pk);
        crypto_poly1305(tag, buf, 4 + len, pk);
        ssh_wipe(pk, sizeof pk);
        bad = ssh_ct_neq(tag, buf + 4 + len, 16);
        if (bad) return -1;
        crypto_chacha20_djb(buf + 4, buf + 4, len, c->k_main, nonce, 1);
        return 0;
    }
    if (c->alg == SSH_CIPH_AESGCM) {
        uint32_t ok;
        br_gcm_reset(&c->gcm, c->iv, 12);
        br_gcm_aad_inject(&c->gcm, buf, 4);
        br_gcm_flip(&c->gcm);
        br_gcm_run(&c->gcm, 0, buf + 4, len);
        ok = br_gcm_check_tag(&c->gcm, buf + 4 + len);
        gcm_next(c);
        return ok ? 0 : -1;
    }
    (void)seq;
    return 0;
}

void ssh_sha256(const void *p, size_t n, uint8_t out[32]) {
    br_sha256_context h;
    br_sha256_init(&h);
    br_sha256_update(&h, p, n);
    br_sha256_out(&h, out);
}

void ssh_sha512(const void *p, size_t n, uint8_t out[64]) {
    br_sha512_context h;
    br_sha512_init(&h);
    br_sha512_update(&h, p, n);
    br_sha512_out(&h, out);
}

void ssh_fingerprint(const uint8_t *blob, size_t n, char out[64]) {
    uint8_t h[32];
    ssh_sha256(blob, n, h);
    memcpy(out, "SHA256:", 7);
    (void)ssh_b64_enc(h, 32, out + 7, 64 - 7, 1);
}

void ssh_random(void *p, size_t n) { arc4random_buf(p, n); }

int ssh_ct_neq(const void *a, const void *b, size_t n) {
    const volatile uint8_t *x = a, *y = b;
    uint8_t d = 0;
    size_t i;
    for (i = 0; i < n; i++) d |= (uint8_t)(x[i] ^ y[i]);
    return d != 0;
}

void ssh_wipe(void *p, size_t n) {
    if (p) crypto_wipe(p, n);
}

void ssh_x25519_keypair(uint8_t sk[32], uint8_t pk[32]) {
    ssh_random(sk, 32);
    crypto_x25519_public_key(pk, sk);
}

int ssh_x25519(uint8_t out[32], const uint8_t sk[32], const uint8_t peer[32]) {
    static const uint8_t zero[32];
    crypto_x25519(out, sk, peer);
    return ssh_ct_neq(out, zero, 32) ? 0 : -1;
}

/* h = SHA-512(a || b || c) mod L */
static void hash_reduce3(uint8_t h[32], const uint8_t *a, size_t an, const uint8_t *b, size_t bn, const uint8_t *c,
                         size_t cn) {
    br_sha512_context s;
    uint8_t wide[64];
    br_sha512_init(&s);
    br_sha512_update(&s, a, an);
    br_sha512_update(&s, b, bn);
    br_sha512_update(&s, c, cn);
    br_sha512_out(&s, wide);
    crypto_eddsa_reduce(h, wide);
    ssh_wipe(wide, sizeof wide);
}

int ssh_ed25519_verify(const uint8_t sig[64], const uint8_t pk[32], const uint8_t *msg, size_t n) {
    uint8_t h[32];
    hash_reduce3(h, sig, 32, pk, 32, msg, n);
    return crypto_eddsa_check_equation(sig, pk, h) == 0 ? 0 : -1;
}

void ssh_ed25519_sign(uint8_t sig[64], const uint8_t sk[64], const uint8_t *msg, size_t n) {
    uint8_t a[64], r[32], h[32], R[32];
    ssh_sha512(sk, 32, a);
    crypto_eddsa_trim_scalar(a, a);
    hash_reduce3(r, a + 32, 32, msg, n, NULL, 0);
    crypto_eddsa_scalarbase(R, r);
    hash_reduce3(h, R, 32, sk + 32, 32, msg, n);
    memcpy(sig, R, 32);
    crypto_eddsa_mul_add(sig + 32, h, a, r);
    ssh_wipe(a, sizeof a);
    ssh_wipe(r, sizeof r);
}

static unsigned bitlen(const uint8_t *p, size_t n) {
    unsigned b = 0;
    uint8_t t;
    while (n > 0 && p[0] == 0) {
        p++;
        n--;
    }
    if (!n) return 0;
    for (t = p[0]; t; t >>= 1) b++;
    return (unsigned)(n - 1) * 8 + b;
}

int ssh_rsa_verify(const uint8_t *n, size_t nlen, const uint8_t *e, size_t elen, const uint8_t *sig, size_t slen,
                   int sha512, const uint8_t *msg, size_t mlen) {
    uint8_t padded[512], want[64], got[64];
    br_rsa_public_key pk;
    size_t hl = sha512 ? 64 : 32;
    unsigned bits;
    while (nlen > 0 && n[0] == 0) {
        n++;
        nlen--;
    }
    while (slen > 0 && sig[0] == 0 && slen > nlen) {
        sig++;
        slen--;
    }
    bits = bitlen(n, nlen);
    /* 2048 bits and up (and BearSSL's 4096 ceiling); a small public exponent only */
    if (bits < 2048 || nlen > sizeof padded || elen == 0 || elen > 4 || slen > nlen) return -1;
    memset(padded, 0, nlen - slen);
    memcpy(padded + (nlen - slen), sig, slen);
    pk.n = (unsigned char *)n;
    pk.nlen = nlen;
    pk.e = (unsigned char *)e;
    pk.elen = elen;
    if (sha512) ssh_sha512(msg, mlen, want);
    else ssh_sha256(msg, mlen, want);
    if (!br_rsa_pkcs1_vrfy_get_default()(padded, nlen, sha512 ? BR_HASH_OID_SHA512 : BR_HASH_OID_SHA256, hl, &pk,
                                         got))
        return -1;
    return ssh_ct_neq(want, got, hl) ? -1 : 0;
}

int ssh_p256_verify(const uint8_t *q, size_t qlen, const uint8_t *r, size_t rlen, const uint8_t *s, size_t slen,
                    const uint8_t *msg, size_t mlen) {
    uint8_t raw[64], h[32];
    br_ec_public_key pk;
    while (rlen > 0 && r[0] == 0) {
        r++;
        rlen--;
    }
    while (slen > 0 && s[0] == 0) {
        s++;
        slen--;
    }
    if (qlen != 65 || q[0] != 0x04 || rlen == 0 || slen == 0 || rlen > 32 || slen > 32) return -1;
    memset(raw, 0, sizeof raw);
    memcpy(raw + 32 - rlen, r, rlen);
    memcpy(raw + 64 - slen, s, slen);
    pk.curve = BR_EC_secp256r1;
    pk.q = (unsigned char *)q;
    pk.qlen = qlen;
    ssh_sha256(msg, mlen, h);
    return br_ecdsa_vrfy_raw_get_default()(br_ec_get_default(), h, sizeof h, &pk, raw, sizeof raw) ? 0 : -1;
}
