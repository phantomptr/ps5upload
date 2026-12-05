/* Pure parts of the SFTP backend's SSH client (payload/smb/ssh): known-answer vectors for the
 * primitives, the fingerprint format, name-lists and negotiation (strict key exchange and the
 * AES-GCM-only fallback), both packet ciphers round trip and refuse a flipped bit, private keys
 * (generated here, never committed) parse and sign verifiably, and the SFTP parsers refuse lies.
 * Host only; the Makefile runs it plain and under ASan/UBSan. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "monocypher.h"
#include "sftp_wire.h"
#include "ssh_buf.h"
#include "ssh_crypto.h"
#include "ssh_kex.h"
#include "ssh_key.h"

static int failures;
#define CHECK(c, msg)                                                   \
    do {                                                                \
        if (!(c)) {                                                     \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, msg); \
            failures++;                                                 \
        }                                                               \
    } while (0)

static void unhex(const char *h, uint8_t *out) {
    size_t i;
    for (i = 0; h[2 * i]; i++) {
        unsigned v;
        sscanf(h + 2 * i, "%2x", &v);
        out[i] = (uint8_t)v;
    }
}

static void test_vectors(void) {
    /* RFC 8032 7.1 test 1 */
    uint8_t sk[64], pk[32], sig[64], want[64];
    unhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", sk);
    unhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", pk);
    memcpy(sk + 32, pk, 32);
    unhex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
          want);
    ssh_ed25519_sign(sig, sk, (const uint8_t *)"", 0);
    CHECK(memcmp(sig, want, 64) == 0, "Ed25519 RFC 8032 test 1 signature");
    CHECK(ssh_ed25519_verify(want, pk, (const uint8_t *)"", 0) == 0, "Ed25519 RFC 8032 test 1 verifies");
    want[5] ^= 1;
    CHECK(ssh_ed25519_verify(want, pk, (const uint8_t *)"", 0) != 0, "Ed25519 flipped bit refused");
    {
        /* RFC 7748 6.1 */
        uint8_t a[32], bp[32], k[32], kw[32];
        unhex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a", a);
        unhex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f", bp);
        unhex("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742", kw);
        CHECK(ssh_x25519(k, a, bp) == 0 && memcmp(k, kw, 32) == 0, "X25519 RFC 7748 6.1");
        memset(bp, 0, 32);
        CHECK(ssh_x25519(k, a, bp) != 0, "X25519 all-zero result refused");
    }
    {
        /* the fingerprint of a real key, as ssh-keygen -lf printed it */
        static const char line[] = "AAAAC3NzaC1lZDI1NTE5AAAAIKsXwhjYqINQS5L5clygiPUXbEiSn7Btsw8q61VMd+w4";
        uint8_t blob[64];
        char fp[64];
        long n = ssh_b64_dec(line, strlen(line), blob, sizeof blob);
        CHECK(n == 51, "public key blob decodes");
        ssh_fingerprint(blob, (size_t)n, fp);
        CHECK(strcmp(fp, "SHA256:AmnfRP8Bn/M0+9xuk13/6FyOjiBEKt7tVZNpd7a71CE") == 0, "fingerprint matches ssh-keygen");
    }
}

static void test_buf(void) {
    uint8_t b[64];
    char t[64];
    sshw_t w;
    sshr_t r;
    const uint8_t *p;
    size_t n;
    static const uint8_t hi[] = {0x80, 1}, lead[] = {0, 0, 5};
    sshw_init(&w, b, sizeof b);
    sshw_mpint(&w, hi, 2);
    sshw_mpint(&w, lead, 3);
    CHECK(w.len == 4 + 3 + 4 + 1 && b[3] == 3 && b[4] == 0 && b[11] == 5, "mpint encoding");
    sshr_init(&r, b, w.len);
    CHECK(sshr_mpint_pos(&r, &p, &n) == 0 && n == 2 && p[0] == 0x80, "mpint read");
    sshw_init(&w, b, 3);
    sshw_u32(&w, 1);
    CHECK(w.bad, "writer overflow flagged");
    sshr_init(&r, (const uint8_t *)"\0\0\0\x09" "abc", 7);
    CHECK(sshr_str(&r, &p, &n) != 0 && r.bad, "string longer than its buffer refused");
    CHECK(ssh_namelist_has((const uint8_t *)"a,bc,d", 6, "bc") && !ssh_namelist_has((const uint8_t *)"a,bcd", 5, "bc"),
          "name-list membership is whole names");
    CHECK(ssh_namelist_pick("x,y,z", (const uint8_t *)"z,y", 3, t, sizeof t) == 0 && strcmp(t, "y") == 0,
          "pick takes our order");
    CHECK(ssh_b64_enc((const uint8_t *)"hi", 2, t, sizeof t, 1) == 3 && strcmp(t, "aGk") == 0, "base64 no padding");
    CHECK(ssh_b64_dec("aGk=", 4, b, sizeof b) == 2 && memcmp(b, "hi", 2) == 0, "base64 decode");
    CHECK(ssh_b64_dec("a=Gk", 4, b, sizeof b) < 0, "base64 data after padding refused");
}

static int build_kexinit(uint8_t *out, size_t cap, const char *kex, const char *hk, const char *ciph, int follows) {
    sshw_t w;
    sshw_init(&w, out, cap);
    sshw_u8(&w, SSH_MSG_KEXINIT);
    sshw_bytes(&w, "0123456789abcdef", 16);
    sshw_cstr(&w, kex);
    sshw_cstr(&w, hk);
    sshw_cstr(&w, ciph);
    sshw_cstr(&w, ciph);
    sshw_cstr(&w, "hmac-sha2-256");
    sshw_cstr(&w, "hmac-sha2-256");
    sshw_cstr(&w, "none");
    sshw_cstr(&w, "none");
    sshw_cstr(&w, "");
    sshw_cstr(&w, "");
    sshw_u8(&w, (uint8_t)follows);
    sshw_u32(&w, 0);
    return (int)w.len;
}

static int negotiate(const char *kex, const char *hk, const char *ciph, int follows, ssh_algs_t *a, const char **why) {
    uint8_t s[1024], c[2048];
    ssh_kexinit_t sk, ck;
    int sl = build_kexinit(s, sizeof s, kex, hk, ciph, follows), cl;
    if (ssh_kexinit_parse(s, (size_t)sl, &sk) != 0) return -2;
    cl = ssh_kexinit_build(c, sizeof c, &sk, 0, 0, 0, why);
    if (cl < 0) return -3;
    if (ssh_kexinit_parse(c, (size_t)cl, &ck) != 0) return -2;
    return ssh_negotiate(&ck, &sk, 0, 0, a, why);
}

static void test_kex(void) {
    ssh_algs_t a;
    const char *why;
    CHECK(negotiate("curve25519-sha256,kex-strict-s-v00@openssh.com", "rsa-sha2-256,ssh-ed25519",
                    "aes256-gcm@openssh.com,chacha20-poly1305@openssh.com", 0, &a, &why) == 0 &&
              a.strict && a.c2s == SSH_CIPH_CHACHA && a.hostkey == SSH_HK_ED25519,
          "strict server: our order (ChaCha, ed25519)");
    CHECK(negotiate("curve25519-sha256", "ssh-ed25519", "chacha20-poly1305@openssh.com,aes256-gcm@openssh.com", 0, &a,
                    &why) == 0 &&
              !a.strict && a.c2s == SSH_CIPH_AESGCM,
          "no strict kex: AES-GCM only");
    CHECK(negotiate("curve25519-sha256", "ssh-ed25519", "chacha20-poly1305@openssh.com", 0, &a, &why) == -3,
          "no strict kex and no AES-GCM: refused");
    CHECK(negotiate("diffie-hellman-group14-sha1,ecdh-sha2-nistp256,kex-strict-s-v00@openssh.com", "ssh-ed25519",
                    "chacha20-poly1305@openssh.com", 0, &a, &why) < 0,
          "no curve25519: refused");
    CHECK(negotiate("curve25519-sha256,kex-strict-s-v00@openssh.com", "ssh-rsa,ssh-dss",
                    "chacha20-poly1305@openssh.com", 0, &a, &why) < 0,
          "SHA-1 host keys only: refused");
    CHECK(negotiate("curve25519-sha256,kex-strict-s-v00@openssh.com", "ssh-ed25519",
                    "aes128-cbc,3des-cbc,aes128-ctr", 0, &a, &why) < 0,
          "CBC/CTR only: refused");
    CHECK(negotiate("ecdh-sha2-nistp256,curve25519-sha256,kex-strict-s-v00@openssh.com", "ssh-ed25519",
                    "chacha20-poly1305@openssh.com", 1, &a, &why) == 0 &&
              a.skip_guess,
          "a wrong first-kex guess is dropped");
    CHECK(negotiate("curve25519-sha256,kex-strict-s-v00@openssh.com", "ssh-ed25519", "chacha20-poly1305@openssh.com", 1,
                    &a, &why) == 0 &&
              !a.skip_guess,
          "a right guess is kept");
    {
        uint8_t k[300];
        ssh_kexinit_t ki;
        int l = build_kexinit(k, sizeof k, "a", "b", "c", 0);
        CHECK(ssh_kexinit_parse(k, (size_t)l - 3, &ki) != 0, "truncated KEXINIT refused");
    }
}

static void test_ciphers(void) {
    int alg;
    for (alg = SSH_CIPH_CHACHA; alg <= SSH_CIPH_AESGCM; alg++) {
        uint8_t key[64], iv[12], buf[4 + 48 + 16], orig[4 + 48];
        ssh_cipher_t a, b;
        size_t len = 48;
        int i;
        for (i = 0; i < 64; i++) key[i] = (uint8_t)i;
        memset(iv, 7, sizeof iv);
        ssh_cipher_init(&a, alg, key, iv);
        ssh_cipher_init(&b, alg, key, iv);
        ssh_put_u32(buf, (uint32_t)len);
        for (i = 0; i < 48; i++) buf[4 + i] = (uint8_t)(i * 3);
        memcpy(orig, buf, sizeof orig);
        for (i = 0; i < 3; i++) { /* the nonce advances per packet */
            uint8_t c[sizeof buf];
            memcpy(buf, orig, sizeof orig);
            ssh_cipher_seal(&a, (uint32_t)i, buf, len);
            memcpy(c, buf, sizeof buf);
            CHECK(ssh_cipher_peek_len(&b, (uint32_t)i, buf) == len, "length recovered");
            CHECK(ssh_cipher_open(&b, (uint32_t)i, buf, len) == 0 && memcmp(buf + 4, orig + 4, 48) == 0,
                  "packet round trip");
            if (i == 2) {
                ssh_cipher_t x;
                ssh_cipher_init(&x, alg, key, iv);
                c[10] ^= 1;
                /* a fresh receiver at packet 0 also fails: wrong nonce and flipped bit */
                CHECK(ssh_cipher_open(&x, 0, c, len) != 0, "flipped ciphertext bit refused");
            }
        }
    }
}

/* ---- keys ---- */

static int pem(const char *label, const uint8_t *der, size_t n, char *out, size_t cap) {
    char b64[8192];
    int l = ssh_b64_enc(der, n, b64, sizeof b64, 0);
    if (l < 0) return -1;
    return snprintf(out, cap, "-----BEGIN %s-----\n%s\n-----END %s-----\n", label, b64, label);
}

static int sign_and_verify(const ssh_userkey_t *k, int rsa256) {
    uint8_t sig[1100], msg[] = "the exchange";
    int sl = ssh_userkey_sign(k, rsa256, msg, sizeof msg, sig, sizeof sig);
    sshr_t r, kr;
    const uint8_t *alg, *s, *kt, *e, *n, *pk;
    size_t al, sl2, ktl, el, nl, pkl;
    if (sl < 0) return -1;
    sshr_init(&r, sig, (size_t)sl);
    if (sshr_str(&r, &alg, &al) != 0 || sshr_str(&r, &s, &sl2) != 0) return -1;
    sshr_init(&kr, k->pub, k->pub_len);
    if (sshr_str(&kr, &kt, &ktl) != 0) return -1;
    if (k->type == SSH_UK_ED25519) {
        if (sshr_str(&kr, &pk, &pkl) != 0 || pkl != 32) return -1;
        return ssh_ed25519_verify(s, pk, msg, sizeof msg);
    }
    if (sshr_mpint_pos(&kr, &e, &el) != 0 || sshr_mpint_pos(&kr, &n, &nl) != 0) return -1;
    return ssh_rsa_verify(n, nl, e, el, s, sl2, !rsa256, msg, sizeof msg);
}

static void test_keys(void) {
    br_hmac_drbg_context rng;
    br_rsa_private_key sk;
    br_rsa_public_key pk;
    static uint8_t kpriv[BR_RSA_KBUF_PRIV_SIZE(2048)], kpub[BR_RSA_KBUF_PUB_SIZE(2048)], d[256], der[4096];
    static char text[16384];
    ssh_userkey_t k;
    const char *why;
    size_t dl, derl;
    br_hmac_drbg_init(&rng, &br_sha256_vtable, "ssh selftest seed", 17);
    CHECK(br_rsa_keygen_get_default()(&rng.vtable, &sk, kpriv, &pk, kpub, 2048, 65537) == 1, "RSA keygen");
    dl = br_rsa_compute_privexp_get_default()(d, &sk, 65537);
    CHECK(dl > 0, "private exponent");
    /* PEM (PKCS#1) */
    derl = br_encode_rsa_raw_der(der, &sk, &pk, d, dl);
    pem("RSA PRIVATE KEY", der, derl, text, sizeof text);
    CHECK(ssh_userkey_parse(text, strlen(text), &k, &why) == 0 && k.type == SSH_UK_RSA, "PEM RSA parses");
    CHECK(sign_and_verify(&k, 0) == 0 && sign_and_verify(&k, 1) == 0, "PEM RSA signs (rsa-sha2-512/256) verifiably");
    ssh_userkey_free(&k);
    /* OpenSSH format (n e d iqmp p q): dp and dq are computed by the parser */
    {
        sshw_t w, pr;
        static uint8_t priv[4096], body[8192];
        int i;
        sshw_init(&pr, priv, sizeof priv);
        sshw_u32(&pr, 0x11223344);
        sshw_u32(&pr, 0x11223344);
        sshw_cstr(&pr, "ssh-rsa");
        sshw_mpint(&pr, pk.n, pk.nlen);
        sshw_mpint(&pr, pk.e, pk.elen);
        sshw_mpint(&pr, d, dl);
        sshw_mpint(&pr, sk.iq, sk.iqlen);
        sshw_mpint(&pr, sk.p, sk.plen);
        sshw_mpint(&pr, sk.q, sk.qlen);
        sshw_cstr(&pr, "comment");
        for (i = 1; pr.len % 8; i++) sshw_u8(&pr, (uint8_t)i);
        sshw_init(&w, body, sizeof body);
        sshw_bytes(&w, "openssh-key-v1", 15);
        sshw_cstr(&w, "none");
        sshw_cstr(&w, "none");
        sshw_cstr(&w, "");
        sshw_u32(&w, 1);
        sshw_str(&w, "pub", 3);
        sshw_str(&w, priv, pr.len);
        pem("OPENSSH PRIVATE KEY", body, w.len, text, sizeof text);
        CHECK(ssh_userkey_parse(text, strlen(text), &k, &why) == 0 && k.type == SSH_UK_RSA, "OpenSSH RSA parses");
        CHECK(sign_and_verify(&k, 0) == 0, "OpenSSH RSA signs verifiably (dp/dq derived right)");
        ssh_userkey_free(&k);
        /* the same with a passphrase marker */
        sshw_init(&w, body, sizeof body);
        sshw_bytes(&w, "openssh-key-v1", 15);
        sshw_cstr(&w, "aes256-ctr");
        sshw_cstr(&w, "bcrypt");
        sshw_cstr(&w, "x");
        pem("OPENSSH PRIVATE KEY", body, w.len, text, sizeof text);
        CHECK(ssh_userkey_parse(text, strlen(text), &k, &why) != 0 && why && strcmp(why, "key_passphrase") == 0,
              "a key with a passphrase is refused by name");
    }
    /* OpenSSH ed25519 */
    {
        sshw_t w, pr;
        uint8_t seed[32], h[64], epk[32], es[64];
        static uint8_t priv[512], body[1024];
        int i;
        memset(seed, 9, 32);
        ssh_sha512(seed, 32, h);
        crypto_eddsa_trim_scalar(h, h);
        crypto_eddsa_scalarbase(epk, h);
        memcpy(es, seed, 32);
        memcpy(es + 32, epk, 32);
        sshw_init(&pr, priv, sizeof priv);
        sshw_u32(&pr, 1);
        sshw_u32(&pr, 1);
        sshw_cstr(&pr, "ssh-ed25519");
        sshw_str(&pr, epk, 32);
        sshw_str(&pr, es, 64);
        sshw_cstr(&pr, "c");
        for (i = 1; pr.len % 8; i++) sshw_u8(&pr, (uint8_t)i);
        sshw_init(&w, body, sizeof body);
        sshw_bytes(&w, "openssh-key-v1", 15);
        sshw_cstr(&w, "none");
        sshw_cstr(&w, "none");
        sshw_cstr(&w, "");
        sshw_u32(&w, 1);
        sshw_str(&w, "pub", 3);
        sshw_str(&w, priv, pr.len);
        pem("OPENSSH PRIVATE KEY", body, w.len, text, sizeof text);
        CHECK(ssh_userkey_parse(text, strlen(text), &k, &why) == 0 && k.type == SSH_UK_ED25519, "OpenSSH ed25519 parses");
        CHECK(sign_and_verify(&k, 0) == 0, "ed25519 signs verifiably");
        ssh_userkey_free(&k);
    }
    CHECK(ssh_userkey_parse("hello", 5, &k, &why) != 0, "not a key refused");
    CHECK(ssh_userkey_parse("-----BEGIN DSA PRIVATE KEY-----\nAAAA\n-----END DSA PRIVATE KEY-----\n", 66, &k, &why) != 0 &&
              strcmp(why, "key_type") == 0,
          "DSA refused by name");
}

static void test_sftp(void) {
    uint8_t b[256];
    sshw_t w;
    sshr_t r;
    uint32_t cnt;
    sftp_attrs_t a;
    sftp_version_t v;
    uint64_t fr;
    sshw_init(&w, b, sizeof b);
    sshw_u32(&w, 0xffffffffu); /* a count the body cannot hold */
    CHECK(sftp_name_begin(&r, b, w.len, &cnt) != 0, "NAME count larger than the body refused");
    sshw_init(&w, b, sizeof b);
    sshw_u32(&w, SFTP_ATTR_SIZE | SFTP_ATTR_PERMISSIONS);
    sshw_u64(&w, 123);
    sshw_u32(&w, 0040755);
    sshr_init(&r, b, w.len);
    CHECK(sftp_attrs_parse(&r, &a) == 0 && a.size == 123 && sftp_attrs_kind(&a) == SFTP_K_DIR, "attrs: a folder");
    sshr_init(&r, b, w.len - 1);
    CHECK(sftp_attrs_parse(&r, &a) != 0, "attrs: truncated refused");
    sshw_init(&w, b, sizeof b);
    sshw_u32(&w, 3);
    sshw_cstr(&w, "posix-rename@openssh.com");
    sshw_cstr(&w, "1");
    sshw_cstr(&w, "statvfs@openssh.com");
    CHECK(sftp_version_parse(b, w.len, &v) != 0, "VERSION with a half extension refused");
    sshw_cstr(&w, "2");
    CHECK(sftp_version_parse(b, w.len, &v) == 0 && v.posix_rename && v.statvfs && !v.limits, "VERSION extensions");
    sshw_init(&w, b, sizeof b);
    sshw_u64(&w, 4096);
    sshw_u64(&w, 0);
    sshw_u64(&w, 0);
    sshw_u64(&w, 0);
    sshw_u64(&w, 0xffffffffffffull);
    CHECK(sftp_statvfs_parse(b, w.len, &fr) == 0 && fr == 4096ull * 0xffffffffffffull, "statvfs free bytes");
    sshw_init(&w, b, sizeof b);
    sshw_u64(&w, 1ull << 40);
    sshw_u64(&w, 0);
    sshw_u64(&w, 0);
    sshw_u64(&w, 0);
    sshw_u64(&w, 1ull << 40);
    CHECK(sftp_statvfs_parse(b, w.len, &fr) != 0, "statvfs overflow refused");
    CHECK(sftp_status_err(2) < 0 && sftp_status_err(0) == 0 && sftp_status_err(99) < 0, "status mapping");
}

int main(void) {
    test_vectors();
    test_buf();
    test_kex();
    test_ciphers();
    test_keys();
    test_sftp();
    if (failures) {
        fprintf(stderr, "ssh_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("ssh_selftest: all cases passed\n");
    return 0;
}
