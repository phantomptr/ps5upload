#include "ssh_key.h"

#include <stdlib.h>
#include <string.h>

#include "inner.h" /* BearSSL's big-integer helpers: dp/dq of an OpenSSH-format RSA key */
#include "ssh_buf.h"
#include "ssh_crypto.h"

#define RSA_MAX_BYTES 512u /* 4096 bits */
#define I31_WORDS (4096u / 31u + 3u)

static const char *find(const char *s, size_t n, const char *needle) {
    size_t k = strlen(needle), i;
    if (k > n) return NULL;
    for (i = 0; i + k <= n; i++)
        if (memcmp(s + i, needle, k) == 0) return s + i;
    return NULL;
}

/* The base64 body between "-----BEGIN <label>-----" and "-----END <label>-----", decoded.
 * Returns the length or -1; *label gets the label. Header lines ("Proc-Type: ...") mean an
 * encrypted traditional PEM key: -2. */
static long pem_body(const char *t, size_t n, char *label, size_t lcap, uint8_t *out, size_t cap) {
    const char *b = find(t, n, "-----BEGIN "), *e, *body, *end;
    size_t ll;
    if (!b) return -1;
    b += 11;
    e = find(b, n - (size_t)(b - t), "-----");
    if (!e) return -1;
    ll = (size_t)(e - b);
    if (ll == 0 || ll >= lcap) return -1;
    memcpy(label, b, ll);
    label[ll] = '\0';
    body = e + 5;
    end = find(body, n - (size_t)(body - t), "-----END ");
    if (!end) return -1;
    if (find(body, (size_t)(end - body), ":")) return -2;
    return ssh_b64_dec(body, (size_t)(end - body), out, cap);
}

static int str_is(const uint8_t *p, size_t n, const char *s) { return n == strlen(s) && memcmp(p, s, n) == 0; }

static size_t bitlen_be(const uint8_t *p, size_t n) {
    size_t b = 0;
    uint8_t t;
    while (n > 0 && p[0] == 0) {
        p++;
        n--;
    }
    if (!n) return 0;
    for (t = p[0]; t; t >>= 1) b++;
    return (n - 1) * 8 + b;
}

static int rsa_pub_blob(ssh_userkey_t *k, const uint8_t *n, size_t nl, const uint8_t *e, size_t el) {
    sshw_t w;
    sshw_init(&w, k->pub, sizeof k->pub);
    sshw_cstr(&w, "ssh-rsa");
    sshw_mpint(&w, e, el);
    sshw_mpint(&w, n, nl);
    if (w.bad) return -1;
    k->pub_len = w.len;
    return 0;
}

/* Copy the five CRT values into one heap block that `k->rsa` points into. */
static int rsa_store(ssh_userkey_t *k, unsigned nbits, const uint8_t *p, size_t pl, const uint8_t *q, size_t ql,
                     const uint8_t *dp, size_t dpl, const uint8_t *dq, size_t dql, const uint8_t *iq, size_t iql) {
    size_t total = pl + ql + dpl + dql + iql;
    uint8_t *m = malloc(total ? total : 1), *c = m;
    if (!m) return -1;
    k->mem = m;
    k->mem_len = total;
    memcpy(c, p, pl);
    k->rsa.p = c;
    k->rsa.plen = pl;
    c += pl;
    memcpy(c, q, ql);
    k->rsa.q = c;
    k->rsa.qlen = ql;
    c += ql;
    memcpy(c, dp, dpl);
    k->rsa.dp = c;
    k->rsa.dplen = dpl;
    c += dpl;
    memcpy(c, dq, dql);
    k->rsa.dq = c;
    k->rsa.dqlen = dql;
    c += dql;
    memcpy(c, iq, iql);
    k->rsa.iq = c;
    k->rsa.iqlen = iql;
    k->rsa.n_bitlen = nbits;
    k->type = SSH_UK_RSA;
    return 0;
}

/* d mod (prime - 1), big-endian into out (plen bytes). */
static int d_mod(const uint8_t *d, size_t dl, const uint8_t *prime, size_t pl, uint8_t *out) {
    uint32_t m[I31_WORDS], x[I31_WORDS];
    if (pl == 0 || pl > RSA_MAX_BYTES / 2 + 1 || !(prime[pl - 1] & 1)) return -1;
    br_i31_decode(m, prime, pl);
    m[1] -= 1; /* prime is odd: no borrow */
    br_i31_decode_reduce(x, d, dl, m);
    br_i31_encode(out, pl, x);
    ssh_wipe(x, sizeof x);
    return 0;
}

static int strip(const uint8_t **p, size_t *n) {
    while (*n > 0 && (*p)[0] == 0) {
        (*p)++;
        (*n)--;
    }
    return *n ? 0 : -1;
}

static int parse_openssh(const uint8_t *b, size_t n, ssh_userkey_t *k, const char **why) {
    static const char magic[] = "openssh-key-v1";
    sshr_t r, pr;
    const uint8_t *cipher, *kdf, *kdfo, *pub, *priv, *type;
    size_t cl, kl, kol, publ, privl, tl;
    uint32_t nkeys, c1, c2;
    if (n < sizeof magic || memcmp(b, magic, sizeof magic) != 0) return -1;
    sshr_init(&r, b + sizeof magic, n - sizeof magic);
    if (sshr_str(&r, &cipher, &cl) != 0 || sshr_str(&r, &kdf, &kl) != 0 || sshr_str(&r, &kdfo, &kol) != 0) return -1;
    if (!str_is(cipher, cl, "none")) {
        *why = "key_passphrase";
        return -1;
    }
    nkeys = sshr_u32(&r);
    if (r.bad || nkeys != 1) return -1;
    if (sshr_str(&r, &pub, &publ) != 0 || sshr_str(&r, &priv, &privl) != 0) return -1;
    sshr_init(&pr, priv, privl);
    c1 = sshr_u32(&pr);
    c2 = sshr_u32(&pr);
    if (pr.bad || c1 != c2) return -1;
    if (sshr_str(&pr, &type, &tl) != 0) return -1;
    if (str_is(type, tl, "ssh-ed25519")) {
        const uint8_t *pk, *sk;
        size_t pkl, skl;
        sshw_t w;
        if (sshr_str(&pr, &pk, &pkl) != 0 || pkl != 32 || sshr_str(&pr, &sk, &skl) != 0 || skl != 64) return -1;
        if (memcmp(sk + 32, pk, 32) != 0) return -1;
        memcpy(k->ed_sk, sk, 64);
        sshw_init(&w, k->pub, sizeof k->pub);
        sshw_cstr(&w, "ssh-ed25519");
        sshw_str(&w, pk, 32);
        k->pub_len = w.len;
        k->type = SSH_UK_ED25519;
        return 0;
    }
    if (str_is(type, tl, "ssh-rsa")) {
        const uint8_t *rn, *re, *rd, *riq, *rp, *rq;
        size_t nl, el, dl, iql, pl, ql, nbits;
        uint8_t dp[RSA_MAX_BYTES / 2 + 1], dq[RSA_MAX_BYTES / 2 + 1];
        int rc;
        if (sshr_mpint_pos(&pr, &rn, &nl) != 0 || sshr_mpint_pos(&pr, &re, &el) != 0 ||
            sshr_mpint_pos(&pr, &rd, &dl) != 0 || sshr_mpint_pos(&pr, &riq, &iql) != 0 ||
            sshr_mpint_pos(&pr, &rp, &pl) != 0 || sshr_mpint_pos(&pr, &rq, &ql) != 0)
            return -1;
        if (strip(&rn, &nl) || strip(&re, &el) || strip(&rp, &pl) || strip(&rq, &ql) || strip(&riq, &iql)) return -1;
        nbits = bitlen_be(rn, nl);
        if (nbits < 2048 || nbits > 4096) {
            *why = "key_rsa_size";
            return -1;
        }
        if (el > 4 || dl > RSA_MAX_BYTES || pl > RSA_MAX_BYTES / 2 + 1 || ql > RSA_MAX_BYTES / 2 + 1) return -1;
        if (d_mod(rd, dl, rp, pl, dp) != 0 || d_mod(rd, dl, rq, ql, dq) != 0) return -1;
        rc = rsa_store(k, (unsigned)nbits, rp, pl, rq, ql, dp, pl, dq, ql, riq, iql);
        ssh_wipe(dp, sizeof dp);
        ssh_wipe(dq, sizeof dq);
        if (rc != 0 || rsa_pub_blob(k, rn, nl, re, el) != 0) return -1;
        return 0;
    }
    *why = "key_type";
    return -1;
}

static int parse_der_rsa(const uint8_t *der, size_t n, ssh_userkey_t *k, const char **why) {
    br_skey_decoder_context dc;
    const br_rsa_private_key *sk;
    uint8_t nbuf[RSA_MAX_BYTES], ebuf[4];
    size_t nl;
    uint32_t e;
    int rc = -1;
    br_skey_decoder_init(&dc);
    br_skey_decoder_push(&dc, der, n);
    if (br_skey_decoder_last_error(&dc) != 0) goto out;
    if (br_skey_decoder_key_type(&dc) != BR_KEYTYPE_RSA) {
        *why = "key_type";
        goto out;
    }
    sk = br_skey_decoder_get_rsa(&dc);
    if (!sk || sk->n_bitlen < 2048 || sk->n_bitlen > 4096) {
        *why = "key_rsa_size";
        goto out;
    }
    nl = br_rsa_compute_modulus_get_default()(NULL, sk);
    if (nl == 0 || nl > sizeof nbuf || br_rsa_compute_modulus_get_default()(nbuf, sk) != nl) goto out;
    e = br_rsa_compute_pubexp_get_default()(sk);
    if (e == 0) goto out;
    ssh_put_u32(ebuf, e);
    if (rsa_store(k, sk->n_bitlen, sk->p, sk->plen, sk->q, sk->qlen, sk->dp, sk->dplen, sk->dq, sk->dqlen, sk->iq,
                  sk->iqlen) != 0)
        goto out;
    rc = rsa_pub_blob(k, nbuf, nl, ebuf, 4);
out:
    ssh_wipe(&dc, sizeof dc); /* the decoder holds the private key: wiped on every way out */
    return rc;
}

int ssh_userkey_parse(const char *text, size_t len, ssh_userkey_t *k, const char **why) {
    char label[48];
    uint8_t *der;
    long n;
    int rc = -1;
    memset(k, 0, sizeof *k);
    *why = "key_format";
    if (len > SSH_KEY_TEXT_MAX) return -1;
    der = malloc(SSH_KEY_TEXT_MAX);
    if (!der) return -1;
    n = pem_body(text, len, label, sizeof label, der, SSH_KEY_TEXT_MAX);
    if (n == -2) {
        *why = "key_passphrase";
    } else if (n > 0) {
        const char *w = "key_format";
        if (strcmp(label, "OPENSSH PRIVATE KEY") == 0) rc = parse_openssh(der, (size_t)n, k, &w);
        else if (strcmp(label, "RSA PRIVATE KEY") == 0 || strcmp(label, "PRIVATE KEY") == 0)
            rc = parse_der_rsa(der, (size_t)n, k, &w);
        else if (strcmp(label, "ENCRYPTED PRIVATE KEY") == 0) w = "key_passphrase";
        else w = "key_type";
        *why = w;
    }
    ssh_wipe(der, SSH_KEY_TEXT_MAX);
    free(der);
    if (rc != 0) {
        ssh_userkey_free(k);
        return -1;
    }
    *why = NULL;
    return 0;
}

const char *ssh_userkey_alg(const ssh_userkey_t *k, int rsa256) {
    if (k->type == SSH_UK_ED25519) return "ssh-ed25519";
    return rsa256 ? "rsa-sha2-256" : "rsa-sha2-512";
}

int ssh_userkey_sign(const ssh_userkey_t *k, int rsa256, const uint8_t *data, size_t n, uint8_t *out, size_t cap) {
    sshw_t w;
    sshw_init(&w, out, cap);
    if (k->type == SSH_UK_ED25519) {
        uint8_t sig[64];
        ssh_ed25519_sign(sig, k->ed_sk, data, n);
        sshw_cstr(&w, "ssh-ed25519");
        sshw_str(&w, sig, 64);
    } else if (k->type == SSH_UK_RSA) {
        uint8_t h[64], sig[RSA_MAX_BYTES];
        size_t hl = rsa256 ? 32 : 64, sl = (k->rsa.n_bitlen + 7) / 8;
        if (rsa256) ssh_sha256(data, n, h);
        else ssh_sha512(data, n, h);
        if (sl > sizeof sig ||
            !br_rsa_pkcs1_sign_get_default()(rsa256 ? BR_HASH_OID_SHA256 : BR_HASH_OID_SHA512, h, hl, &k->rsa, sig))
            return -1;
        sshw_cstr(&w, ssh_userkey_alg(k, rsa256));
        sshw_str(&w, sig, sl);
    } else {
        return -1;
    }
    return w.bad ? -1 : (int)w.len;
}

void ssh_userkey_free(ssh_userkey_t *k) {
    if (k->mem) {
        ssh_wipe(k->mem, k->mem_len);
        free(k->mem);
    }
    ssh_wipe(k, sizeof *k);
}
