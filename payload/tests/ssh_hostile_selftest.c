/* The SFTP backend's SSH client (payload/smb/ssh) against a hostile server: a fake server on a
 * socket pair, built from the same primitives, that misbehaves on cue. Every case checks the
 * client's verdict and that nothing about the user (a SERVICE_REQUEST, which comes before any
 * name or password) reached the server unless the host key was verified and pinned.
 * Host only; run under ASan/UBSan by the Makefile. */
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include "monocypher.h"
#include "smbd_path.h"
#include "ssh.h"
#include "ssh_buf.h"
#include "ssh_crypto.h"
#include "ssh_kex.h"

enum {
    M_GOOD = 0,
    M_BAD_LEN,
    M_BAD_PAD,
    M_MAC_FAIL,
    M_OLD_ALGS,
    M_SIG_NAME,
    M_NO_STRICT_CHACHA,
    M_STRICT_IGNORE_BEFORE,
    M_STRICT_IGNORE_DURING,
    M_BAD_SIG,
    M_NO_STRICT_GCM,
    M_LOW_ORDER_POINT,
    M_ZERO_LEN_STRING,
    M_STALL, /* says its version, then nothing: the client waits for a KEXINIT that never comes */
};

typedef struct {
    int fd;
    int mode;
    uint8_t host_sk[64], host_pk[32];
    uint32_t seq_in, seq_out;
    ssh_cipher_t c_in, c_out;
    int auth_seen; /* the client sent anything after NEWKEYS */
    char cipher[64];
} srv_t;

static int failures;
#define CHECK(c, ...)                                     \
    do {                                                  \
        if (!(c)) {                                       \
            fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
            fprintf(stderr, __VA_ARGS__);                 \
            fprintf(stderr, "\n");                        \
            failures++;                                   \
        }                                                 \
    } while (0)

static int rd(int fd, void *p, size_t n) {
    uint8_t *b = p;
    while (n) {
        ssize_t r = read(fd, b, n);
        if (r <= 0) return -1;
        b += r;
        n -= (size_t)r;
    }
    return 0;
}

static int wr(int fd, const void *p, size_t n) { return write(fd, p, n) == (ssize_t)n ? 0 : -1; }

static int send_pkt(srv_t *s, const uint8_t *pl, size_t n, int corrupt_tag) {
    uint8_t buf[70000];
    int alg = s->c_out.alg;
    size_t bs = ssh_cipher_block(alg), aad = ssh_cipher_aad(alg), tag = ssh_cipher_tag(alg);
    size_t body = 1 + n + (aad ? 0 : 4), pad = bs - body % bs, len;
    if (pad < 4) pad += bs;
    len = 1 + n + pad;
    ssh_put_u32(buf, (uint32_t)len);
    buf[4] = (uint8_t)pad;
    memcpy(buf + 5, pl, n);
    memset(buf + 5 + n, 0, pad);
    ssh_cipher_seal(&s->c_out, s->seq_out++, buf, len);
    if (corrupt_tag && tag) buf[4 + len] ^= 1;
    return wr(s->fd, buf, 4 + len + tag);
}

static int recv_pkt(srv_t *s, uint8_t *out, size_t cap, size_t *n) {
    uint8_t buf[70000];
    int alg = s->c_in.alg;
    size_t tag = ssh_cipher_tag(alg);
    uint32_t len;
    if (rd(s->fd, buf, 4) != 0) return -1;
    len = ssh_cipher_peek_len(&s->c_in, s->seq_in, buf);
    if (len > sizeof buf - 4 - tag || rd(s->fd, buf + 4, len + tag) != 0) return -1;
    if (ssh_cipher_open(&s->c_in, s->seq_in++, buf, len) != 0) return -1;
    *n = len - buf[4] - 1;
    if (*n > cap) return -1;
    memcpy(out, buf + 5, *n);
    return 0;
}

static void *server(void *arg) {
    srv_t *s = arg;
    uint8_t ki_s[2048], ki_c[4096], p[4096], blob[128], sig[128], rep[1024], h[32], k[32], sk[32], pk[32];
    size_t ki_c_len = 0, n;
    sshw_t w;
    char line[256];
    size_t li = 0;
    const char *v_s = "SSH-2.0-hostile";
    const char *kex = "curve25519-sha256,kex-strict-s-v00@openssh.com";
    const char *ciph = "chacha20-poly1305@openssh.com,aes256-gcm@openssh.com";
    const char *hk = "ssh-ed25519";
    int ki_s_len;
    ssh_kexinit_t ck;
    char chosen[64];

    if (s->mode == M_OLD_ALGS) {
        kex = "diffie-hellman-group1-sha1";
        hk = "ssh-rsa";
        ciph = "aes128-cbc";
    } else if (s->mode == M_NO_STRICT_CHACHA) {
        kex = "curve25519-sha256";
        ciph = "chacha20-poly1305@openssh.com";
    } else if (s->mode == M_NO_STRICT_GCM) {
        kex = "curve25519-sha256";
    }
    if (wr(s->fd, "SSH-2.0-hostile\r\n", 17) != 0) goto out;
    /* the client's version line */
    for (;;) {
        char c;
        if (rd(s->fd, &c, 1) != 0) goto out;
        if (c == '\n') break;
        if (li < sizeof line - 1) line[li++] = c;
    }
    if (li && line[li - 1] == '\r') li--;
    line[li] = '\0';

    if (s->mode == M_STALL) {
        char c;
        while (rd(s->fd, &c, 1) == 0) {
        }
        goto out;
    }
    if (s->mode == M_BAD_LEN) {
        uint8_t b[8] = {0x7f, 0xff, 0xff, 0xff, 4, 0, 0, 0};
        wr(s->fd, b, sizeof b);
        goto out;
    }
    if (s->mode == M_BAD_PAD) {
        uint8_t b[16] = {0, 0, 0, 12, 2, SSH_MSG_IGNORE};
        wr(s->fd, b, sizeof b);
        goto out;
    }
    if (s->mode == M_STRICT_IGNORE_BEFORE) {
        uint8_t ig[5] = {SSH_MSG_IGNORE, 0, 0, 0, 0};
        send_pkt(s, ig, sizeof ig, 0);
    }
    sshw_init(&w, ki_s, sizeof ki_s);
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
    sshw_u8(&w, 0);
    sshw_u32(&w, 0);
    ki_s_len = (int)w.len;
    if (send_pkt(s, ki_s, (size_t)ki_s_len, 0) != 0) goto out;
    if (recv_pkt(s, ki_c, sizeof ki_c, &ki_c_len) != 0 || ssh_kexinit_parse(ki_c, ki_c_len, &ck) != 0) goto out;
    {
        /* the cipher: the client's first that we offer */
        char cl[512];
        memcpy(cl, ck.list[2], ck.len[2] < sizeof cl - 1 ? ck.len[2] : sizeof cl - 1);
        cl[ck.len[2] < sizeof cl - 1 ? ck.len[2] : sizeof cl - 1] = '\0';
        if (ssh_namelist_pick(cl, (const uint8_t *)ciph, strlen(ciph), chosen, sizeof chosen) != 0) goto out;
        snprintf(s->cipher, sizeof s->cipher, "%s", chosen);
    }
    if (recv_pkt(s, p, sizeof p, &n) != 0 || p[0] != SSH_MSG_KEX_ECDH_INIT || n != 1 + 4 + 32) goto out;
    if (s->mode == M_STRICT_IGNORE_DURING) {
        uint8_t ig[5] = {SSH_MSG_IGNORE, 0, 0, 0, 0};
        send_pkt(s, ig, sizeof ig, 0);
    }
    ssh_x25519_keypair(sk, pk);
    if (s->mode == M_LOW_ORDER_POINT) memset(pk, 0, 32); /* a point whose product is zero */
    if (ssh_x25519(k, sk, p + 5) != 0) goto out;
    sshw_init(&w, blob, sizeof blob);
    sshw_cstr(&w, "ssh-ed25519");
    sshw_str(&w, s->host_pk, 32);
    {
        size_t blen = w.len;
        uint8_t sg[64];
        ssh_exchange_hash(line, v_s, ki_c, ki_c_len, ki_s, (size_t)ki_s_len, blob, blen, p + 5, pk, k, h);
        if (s->mode == M_BAD_SIG) {
            /* signed with another seed than the presented key's */
            uint8_t other_sk[64];
            ssh_random(other_sk, 32);
            memcpy(other_sk + 32, s->host_pk, 32);
            ssh_ed25519_sign(sg, other_sk, h, 32);
        } else {
            ssh_ed25519_sign(sg, s->host_sk, h, 32);
        }
        sshw_init(&w, sig, sizeof sig);
        sshw_cstr(&w, s->mode == M_SIG_NAME ? "ssh-rsa" : "ssh-ed25519");
        sshw_str(&w, sg, 64);
        {
            size_t slen = w.len;
            sshw_init(&w, rep, sizeof rep);
            sshw_u8(&w, SSH_MSG_KEX_ECDH_REPLY);
            sshw_str(&w, blob, blen);
            sshw_str(&w, pk, 32);
            sshw_str(&w, sig, slen);
        }
    }
    if (send_pkt(s, rep, w.len, 0) != 0) goto out;
    {
        uint8_t nk = SSH_MSG_NEWKEYS, keys[2][64], ivs[2][12];
        int c = ssh_cipher_by_name(chosen);
        int strict = strstr(kex, "kex-strict") != NULL;
        ssh_derive(k, h, 'A', h, ivs[0], ssh_cipher_iv_len(c));
        ssh_derive(k, h, 'B', h, ivs[1], ssh_cipher_iv_len(c));
        ssh_derive(k, h, 'C', h, keys[0], ssh_cipher_key_len(c));
        ssh_derive(k, h, 'D', h, keys[1], ssh_cipher_key_len(c));
        if (send_pkt(s, &nk, 1, 0) != 0) goto out;
        ssh_cipher_init(&s->c_out, c, keys[1], ivs[1]);
        if (strict) s->seq_out = 0;
        if (recv_pkt(s, p, sizeof p, &n) != 0 || p[0] != SSH_MSG_NEWKEYS) goto out;
        ssh_cipher_init(&s->c_in, c, keys[0], ivs[0]);
        if (strict) s->seq_in = 0;
    }
    if (s->mode == M_MAC_FAIL) {
        uint8_t ig[5] = {SSH_MSG_IGNORE, 0, 0, 0, 0};
        send_pkt(s, ig, sizeof ig, 1);
    }
    /* anything the client sends now is user data (SERVICE_REQUEST, then the sign-in) */
    if (recv_pkt(s, p, sizeof p, &n) == 0) {
        s->auth_seen = 1;
        if (p[0] == SSH_MSG_SERVICE_REQUEST) {
            uint8_t d[] = {SSH_MSG_DISCONNECT, 0, 0, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0};
            send_pkt(s, d, sizeof d, 0);
        }
    }
out:
    shutdown(s->fd, SHUT_RDWR);
    return NULL;
}

static int run(int mode, const char *pin_mode, int *auth_seen, char *cipher, size_t ccap, char *detail, size_t dcap) {
    int sv[2], rc;
    srv_t s;
    pthread_t th;
    ssh_opts_t o;
    ssh_t *c = NULL;
    char fp[SSH_FP_LEN], pin[SSH_FP_LEN];
    uint8_t blob[64];
    sshw_t w;
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) return -999;
    memset(&s, 0, sizeof s);
    s.fd = sv[1];
    s.mode = mode;
    /* a fixed host key, so the pin is known */
    memset(s.host_sk, 0x42, 32);
    {
        /* the seed's Ed25519 public key (RFC 8032: the clamped SHA-512 of the seed times B) */
        uint8_t h[64];
        ssh_sha512(s.host_sk, 32, h);
        crypto_eddsa_trim_scalar(h, h);
        crypto_eddsa_scalarbase(s.host_pk, h);
        memcpy(s.host_sk + 32, s.host_pk, 32);
    }
    sshw_init(&w, blob, sizeof blob);
    sshw_cstr(&w, "ssh-ed25519");
    sshw_str(&w, s.host_pk, 32);
    ssh_fingerprint(blob, w.len, pin);
    if (strcmp(pin_mode, "none") == 0) pin[0] = '\0';
    else if (strcmp(pin_mode, "other") == 0) snprintf(pin, sizeof pin, "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    pthread_create(&th, NULL, server, &s);
    memset(&o, 0, sizeof o);
    o.host = "hostile";
    o.user = "alice";
    o.password = "secret";
    o.host_key = pin;
    o.timeout_s = 3;
    o.test_fd = sv[0] + 1;
    rc = ssh_open(&c, &o, fp, detail, dcap);
    if (rc == 0) ssh_close(c); /* closes sv[0] */
    pthread_join(th, NULL);
    close(sv[1]);
    *auth_seen = s.auth_seen;
    snprintf(cipher, ccap, "%s", s.cipher);
    return rc;
}

/* A job's cancel while the client waits on a silent server: the wait ends at once (well inside the
 * 30 s timeout) with XE_CANCELLED, not after the timeout. */
static volatile int g_cancel;

static void *canceller(void *arg) {
    (void)arg;
    usleep(300 * 1000);
    g_cancel = 1;
    return NULL;
}

static long long ms_now(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

static int run_cancel(long long *took_ms) {
    int sv[2], rc;
    srv_t s;
    pthread_t th, ct;
    ssh_opts_t o;
    ssh_t *c = NULL;
    char fp[SSH_FP_LEN], d[160];
    long long t0;
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) return -999;
    memset(&s, 0, sizeof s);
    s.fd = sv[1];
    s.mode = M_STALL;
    pthread_create(&th, NULL, server, &s);
    memset(&o, 0, sizeof o);
    o.host = "silent";
    o.user = "alice";
    o.password = "secret";
    o.host_key = "";
    o.timeout_s = 30;
    o.test_fd = sv[0] + 1;
    o.cancel = &g_cancel;
    g_cancel = 0;
    pthread_create(&ct, NULL, canceller, NULL);
    t0 = ms_now();
    rc = ssh_open(&c, &o, fp, d, sizeof d); /* closes sv[0] on failure: the server sees EOF */
    *took_ms = ms_now() - t0;
    if (rc == 0) ssh_close(c);
    pthread_join(ct, NULL);
    pthread_join(th, NULL);
    close(sv[1]);
    return rc;
}

int main(void) {
    int seen, rc;
    char ciph[64], d[160];
    signal(SIGPIPE, SIG_IGN); /* as the daemon does */

    rc = run(M_GOOD, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(seen == 1, "good server: the client went on to sign in (rc %d %s)", rc, d);
    CHECK(rc == XE_DISCONNECTED, "good server: ended by the server's disconnect (rc %d %s)", rc, d);

    rc = run(M_GOOD, "none", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_HOST_KEY_UNKNOWN && !seen, "no pin: host_key_unknown, nothing sent (rc %d seen %d)", rc, seen);

    rc = run(M_GOOD, "other", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_HOST_KEY_CHANGED && !seen, "other pin: host_key_changed, nothing sent (rc %d seen %d)", rc, seen);

    rc = run(M_BAD_LEN, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_IO && !seen && strstr(d, "length"), "huge packet length refused (rc %d %s)", rc, d);

    rc = run(M_BAD_PAD, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_IO && !seen && strstr(d, "padding"), "short padding refused (rc %d %s)", rc, d);

    rc = run(M_MAC_FAIL, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_IO && strstr(d, "integrity"), "a bad tag after NEWKEYS refused (rc %d %s)", rc, d);

    rc = run(M_OLD_ALGS, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_NOT_SUPPORTED && !seen, "group1/ssh-rsa/CBC server refused (rc %d %s)", rc, d);

    rc = run(M_SIG_NAME, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_IO && !seen && strstr(d, "signature"), "signature under another algorithm name refused (rc %d %s)",
          rc, d);

    rc = run(M_NO_STRICT_CHACHA, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_NOT_SUPPORTED && !seen, "no strict kex + ChaCha only (Terrapin-prone) refused (rc %d %s)", rc, d);

    rc = run(M_STRICT_IGNORE_BEFORE, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_IO && !seen && strstr(d, "strict"), "strict: IGNORE before KEXINIT refused (rc %d %s)", rc, d);

    rc = run(M_STRICT_IGNORE_DURING, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_IO && !seen && strstr(d, "strict"), "strict: IGNORE inside the exchange refused (rc %d %s)", rc, d);

    rc = run(M_BAD_SIG, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_IO && !seen && strstr(d, "signature"), "a signature by another key refused (rc %d %s)", rc, d);

    rc = run(M_NO_STRICT_GCM, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(seen == 1 && strcmp(ciph, "aes256-gcm@openssh.com") == 0,
          "no strict kex: AES-GCM chosen and the session works (cipher %s rc %d %s)", ciph, rc, d);

    rc = run(M_LOW_ORDER_POINT, "pinned", &seen, ciph, sizeof ciph, d, sizeof d);
    CHECK(rc == XE_IO && !seen, "an all-zero key share refused (rc %d %s)", rc, d);

    {
        long long took = 0;
        rc = run_cancel(&took);
        CHECK(rc == XE_CANCELLED && took < 5000, "a cancel ends a wait on a silent server at once (rc %d, %lld ms)", rc,
              took);
    }

    if (failures) {
        fprintf(stderr, "ssh_hostile_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("ssh_hostile_selftest: all cases passed\n");
    return 0;
}
