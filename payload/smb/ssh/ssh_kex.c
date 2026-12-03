#include "ssh_kex.h"

#include <string.h>

#include "ssh_buf.h"
#include "ssh_crypto.h"

#define KEX_METHODS "curve25519-sha256,curve25519-sha256@libssh.org"
#define KEX_FIRST KEX_METHODS ",ext-info-c,kex-strict-c-v00@openssh.com"
#define HOSTKEYS "ssh-ed25519,ecdsa-sha2-nistp256,rsa-sha2-512,rsa-sha2-256"
#define CIPH_CHACHA "chacha20-poly1305@openssh.com"
#define CIPH_GCM "aes256-gcm@openssh.com"
/* Never used (both ciphers are AEAD); only so that no server sees an empty list. */
#define MACS "hmac-sha2-256-etm@openssh.com,hmac-sha2-256"

int ssh_kexinit_parse(const uint8_t *p, size_t n, ssh_kexinit_t *k) {
    sshr_t r;
    const uint8_t *cookie;
    int i;
    memset(k, 0, sizeof *k);
    if (n > SSH_KEXINIT_MAX) return -1;
    sshr_init(&r, p, n);
    if (sshr_u8(&r) != SSH_MSG_KEXINIT) return -1;
    if (sshr_bytes(&r, &cookie, 16) != 0) return -1;
    for (i = 0; i < 10; i++)
        if (sshr_str(&r, &k->list[i], &k->len[i]) != 0) return -1;
    k->first_follows = sshr_bool(&r);
    (void)sshr_u32(&r); /* reserved */
    /* trailing bytes are tolerated (RFC 4253: the payload may be padded by future extensions)
     * but the fields must all be there */
    return r.bad ? -1 : 0;
}

static int has(const ssh_kexinit_t *k, int i, const char *name) { return ssh_namelist_has(k->list[i], k->len[i], name); }

int ssh_kexinit_build(uint8_t *out, size_t cap, const ssh_kexinit_t *srv, int rekey, int strict, int aes_first,
                      const char **why) {
    sshw_t w;
    uint8_t cookie[16];
    const char *ciphers;
    int srv_strict = srv && has(srv, 0, "kex-strict-s-v00@openssh.com");
    int use_strict = rekey ? strict : srv_strict;
    *why = NULL;
    if (!use_strict) {
        /* No strict key exchange: AES-GCM only (not open to the prefix-truncation attack). */
        if (srv && !has(srv, 2, CIPH_GCM)) {
            *why = "the server offers neither strict key exchange nor AES-GCM (update its SSH server)";
            return -1;
        }
        ciphers = CIPH_GCM;
    } else {
        ciphers = aes_first ? CIPH_GCM "," CIPH_CHACHA : CIPH_CHACHA "," CIPH_GCM;
    }
    ssh_random(cookie, sizeof cookie);
    sshw_init(&w, out, cap);
    sshw_u8(&w, SSH_MSG_KEXINIT);
    sshw_bytes(&w, cookie, sizeof cookie);
    sshw_cstr(&w, rekey ? KEX_METHODS : KEX_FIRST);
    sshw_cstr(&w, HOSTKEYS);
    sshw_cstr(&w, ciphers);
    sshw_cstr(&w, ciphers);
    sshw_cstr(&w, MACS);
    sshw_cstr(&w, MACS);
    sshw_cstr(&w, "none");
    sshw_cstr(&w, "none");
    sshw_cstr(&w, "");
    sshw_cstr(&w, "");
    sshw_u8(&w, 0);
    sshw_u32(&w, 0);
    return w.bad ? -1 : (int)w.len;
}

static int pick(const ssh_kexinit_t *ours, int i, const ssh_kexinit_t *srv, char *out, size_t cap) {
    char mine[512];
    if (ours->len[i] >= sizeof mine) return -1;
    memcpy(mine, ours->list[i], ours->len[i]);
    mine[ours->len[i]] = '\0';
    return ssh_namelist_pick(mine, srv->list[i], srv->len[i], out, cap);
}

/* The first name of a list (its "guess"). */
static int first_is(const ssh_kexinit_t *k, int i, const char *name) {
    size_t n = strlen(name), j = 0;
    while (j < k->len[i] && k->list[i][j] != ',') j++;
    return j == n && memcmp(k->list[i], name, n) == 0;
}

int ssh_negotiate(const ssh_kexinit_t *ours, const ssh_kexinit_t *srv, int rekey, int strict_before,
                  ssh_algs_t *a, const char **why) {
    char kex[64], c2s[48], s2c[48];
    memset(a, 0, sizeof *a);
    *why = NULL;
    if (ssh_namelist_pick(KEX_METHODS, srv->list[0], srv->len[0], kex, sizeof kex) != 0) {
        *why = "no common key exchange (the server needs curve25519-sha256)";
        return -1;
    }
    if (pick(ours, 1, srv, a->hostkey_name, sizeof a->hostkey_name) != 0) {
        *why = "no common host key type (ed25519, ECDSA P-256 or RSA with SHA-2)";
        return -1;
    }
    if (pick(ours, 2, srv, c2s, sizeof c2s) != 0 || pick(ours, 3, srv, s2c, sizeof s2c) != 0) {
        *why = "no common cipher (chacha20-poly1305 or AES-256-GCM)";
        return -1;
    }
    if (!has(srv, 6, "none") || !has(srv, 7, "none")) {
        *why = "the server insists on compression";
        return -1;
    }
    a->strict = rekey ? strict_before : has(srv, 0, "kex-strict-s-v00@openssh.com");
    if (!a->strict && (strcmp(c2s, CIPH_GCM) != 0 || strcmp(s2c, CIPH_GCM) != 0)) {
        *why = "a cipher other than AES-GCM without strict key exchange";
        return -1;
    }
    a->ext_info = !rekey;
    if (strcmp(a->hostkey_name, "ssh-ed25519") == 0) a->hostkey = SSH_HK_ED25519;
    else if (strcmp(a->hostkey_name, "ecdsa-sha2-nistp256") == 0) a->hostkey = SSH_HK_P256;
    else if (strcmp(a->hostkey_name, "rsa-sha2-512") == 0) a->hostkey = SSH_HK_RSA512;
    else a->hostkey = SSH_HK_RSA256;
    a->c2s = ssh_cipher_by_name(c2s);
    a->s2c = ssh_cipher_by_name(s2c);
    if (a->c2s < 0 || a->s2c < 0) {
        *why = "no common cipher";
        return -1;
    }
    memcpy(a->cipher_name, c2s, strlen(c2s) + 1);
    if (srv->first_follows && (!first_is(srv, 0, kex) || !first_is(srv, 1, a->hostkey_name))) a->skip_guess = 1;
    return 0;
}

int ssh_ecdh_reply_parse(const uint8_t *p, size_t n, ssh_ecdh_reply_t *rep) {
    sshr_t r;
    size_t ql;
    memset(rep, 0, sizeof *rep);
    sshr_init(&r, p, n);
    if (sshr_u8(&r) != SSH_MSG_KEX_ECDH_REPLY) return -1;
    if (sshr_str(&r, &rep->hostkey, &rep->hostkey_len) != 0) return -1;
    if (sshr_str(&r, &rep->q_s, &ql) != 0 || ql != 32) return -1;
    if (sshr_str(&r, &rep->sig, &rep->sig_len) != 0) return -1;
    return sshr_done(&r) ? 0 : -1;
}

static int str_is(const uint8_t *p, size_t n, const char *s) { return n == strlen(s) && memcmp(p, s, n) == 0; }

int ssh_hostkey_verify(ssh_hk_t alg, const uint8_t *blob, size_t blen, const uint8_t *sig, size_t slen,
                       const uint8_t *h, size_t hlen) {
    sshr_t kb, sb;
    const uint8_t *ktype, *stype, *sv;
    size_t ktl, stl, svl;
    sshr_init(&kb, blob, blen);
    sshr_init(&sb, sig, slen);
    if (sshr_str(&kb, &ktype, &ktl) != 0 || sshr_str(&sb, &stype, &stl) != 0) return -1;
    if (sshr_str(&sb, &sv, &svl) != 0 || !sshr_done(&sb)) return -1;
    switch (alg) {
    case SSH_HK_ED25519: {
        const uint8_t *pk;
        size_t pkl;
        if (!str_is(ktype, ktl, "ssh-ed25519") || !str_is(stype, stl, "ssh-ed25519")) return -1;
        if (sshr_str(&kb, &pk, &pkl) != 0 || pkl != 32 || !sshr_done(&kb) || svl != 64) return -1;
        return ssh_ed25519_verify(sv, pk, h, hlen);
    }
    case SSH_HK_P256: {
        const uint8_t *curve, *q, *rr, *ss;
        size_t cl, ql, rl, sl;
        sshr_t in;
        if (!str_is(ktype, ktl, "ecdsa-sha2-nistp256") || !str_is(stype, stl, "ecdsa-sha2-nistp256")) return -1;
        if (sshr_str(&kb, &curve, &cl) != 0 || !str_is(curve, cl, "nistp256")) return -1;
        if (sshr_str(&kb, &q, &ql) != 0 || !sshr_done(&kb)) return -1;
        sshr_init(&in, sv, svl);
        if (sshr_mpint_pos(&in, &rr, &rl) != 0 || sshr_mpint_pos(&in, &ss, &sl) != 0 || !sshr_done(&in)) return -1;
        return ssh_p256_verify(q, ql, rr, rl, ss, sl, h, hlen);
    }
    case SSH_HK_RSA512:
    case SSH_HK_RSA256: {
        const uint8_t *e, *n;
        size_t el, nl;
        const char *want = alg == SSH_HK_RSA512 ? "rsa-sha2-512" : "rsa-sha2-256";
        if (!str_is(ktype, ktl, "ssh-rsa") || !str_is(stype, stl, want)) return -1;
        if (sshr_mpint_pos(&kb, &e, &el) != 0 || sshr_mpint_pos(&kb, &n, &nl) != 0 || !sshr_done(&kb)) return -1;
        return ssh_rsa_verify(n, nl, e, el, sv, svl, alg == SSH_HK_RSA512, h, hlen);
    }
    }
    return -1;
}

static void h_str(br_sha256_context *c, const void *p, size_t n) {
    uint8_t l[4];
    ssh_put_u32(l, (uint32_t)n);
    br_sha256_update(c, l, 4);
    br_sha256_update(c, p, n);
}

/* K as an mpint: the 32 bytes read as a big-endian number (RFC 8731 section 3.1). */
static void h_mpint(br_sha256_context *c, const uint8_t k[32]) {
    uint8_t buf[4 + 33];
    sshw_t w;
    sshw_init(&w, buf, sizeof buf);
    sshw_mpint(&w, k, 32);
    br_sha256_update(c, buf, w.len);
    ssh_wipe(buf, sizeof buf);
}

void ssh_exchange_hash(const char *v_c, const char *v_s, const uint8_t *i_c, size_t i_c_len, const uint8_t *i_s,
                       size_t i_s_len, const uint8_t *k_s, size_t k_s_len, const uint8_t q_c[32],
                       const uint8_t q_s[32], const uint8_t k[32], uint8_t h[32]) {
    br_sha256_context c;
    br_sha256_init(&c);
    h_str(&c, v_c, strlen(v_c));
    h_str(&c, v_s, strlen(v_s));
    h_str(&c, i_c, i_c_len);
    h_str(&c, i_s, i_s_len);
    h_str(&c, k_s, k_s_len);
    h_str(&c, q_c, 32);
    h_str(&c, q_s, 32);
    h_mpint(&c, k);
    br_sha256_out(&c, h);
    ssh_wipe(&c, sizeof c);
}

void ssh_derive(const uint8_t k[32], const uint8_t h[32], char letter, const uint8_t sid[32], uint8_t *out,
                size_t len) {
    uint8_t blk[32];
    size_t have = 0;
    br_sha256_context c;
    uint8_t l = (uint8_t)letter;
    br_sha256_init(&c);
    h_mpint(&c, k);
    br_sha256_update(&c, h, 32);
    br_sha256_update(&c, &l, 1);
    br_sha256_update(&c, sid, 32);
    br_sha256_out(&c, blk);
    while (have < len) {
        size_t t = len - have < 32 ? len - have : 32;
        memcpy(out + have, blk, t);
        have += t;
        if (have < len) {
            /* K_n = HASH(K || H || K_1 || ... || K_(n-1)) */
            br_sha256_init(&c);
            h_mpint(&c, k);
            br_sha256_update(&c, h, 32);
            br_sha256_update(&c, out, have);
            br_sha256_out(&c, blk);
        }
    }
    ssh_wipe(blk, sizeof blk);
    ssh_wipe(&c, sizeof c);
}
