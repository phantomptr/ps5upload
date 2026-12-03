/* See ssh.h. */
#include "ssh.h"

#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include "smbd_path.h"
#include "ssh_buf.h"
#include "ssh_crypto.h"
#include "ssh_kex.h"

#ifdef MSG_NOSIGNAL
#define SEND_FLAGS MSG_NOSIGNAL
#else
#define SEND_FLAGS 0
#endif

#define CLIENT_VERSION "SSH-2.0-PS5Upload_1.0"
#define IN_BUF 65536u
#define TX_DATA_MAX 32768u /* channel data per packet we send */
#define TX_CAP (TX_DATA_MAX + 1024u)
#define RX_CAP (SSH_RX_MAX + 64u)
#define CIN_HARD (SSH_CHAN_WINDOW + SSH_CHAN_MAXPKT + 64u)
#define BANNER_LINES_MAX 64
#define AUTH_ROUNDS_MAX 8
#define WAIT_SLICE_MS 250 /* how often a wait looks at the cancel flag */

struct ssh {
    int fd;
    int timeout_ms;
    const volatile int *cancel;
    /* socket input, buffered */
    uint8_t *in;
    size_t in_off, in_len;
    /* packets */
    uint8_t *rx, *tx;
    uint32_t seq_in, seq_out;
    ssh_cipher_t c_in, c_out;
    /* key exchange */
    char v_s[256];
    uint8_t sid[32];
    int have_sid;
    int strict;
    int initial_kex; /* the first exchange is running: strict rules apply */
    unsigned msgs_before_kexinit;
    ssh_algs_t algs;
    char fp[SSH_FP_LEN];
    char pin[SSH_FP_LEN];
    int rsa256_only; /* the server's server-sig-algs lists rsa-sha2-256 but not -512 */
    char info[128];
    /* the channel */
    uint32_t rid;       /* the server's channel number */
    uint64_t rwin;      /* bytes we may still send */
    uint32_t rmax;      /* the server's largest packet */
    uint64_t lwin;      /* bytes the server may still send */
    uint64_t unacked;   /* consumed but not yet granted back */
    int chan_open, chan_eof;
    uint8_t *cin;
    size_t cin_off, cin_len, cin_cap;
    char *detail;
    size_t detail_cap;
};

static int fail(ssh_t *s, int e, const char *why) {
    if (s->detail && s->detail_cap && why) snprintf(s->detail, s->detail_cap, "%s", why);
    return e;
}

/* ---- socket ---- */

static long long now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

/* Wait for the socket; the timeout covers the whole wait, and a cancel ends it within a slice. */
static int io_wait(ssh_t *s, short ev) {
    long long until = now_ms() + s->timeout_ms;
    for (;;) {
        struct pollfd p;
        long long left;
        int rc;
        if (s->cancel && *s->cancel) return XE_CANCELLED;
        left = until - now_ms();
        if (left <= 0) return XE_TIMEOUT;
        p.fd = s->fd;
        p.events = ev;
        p.revents = 0;
        rc = poll(&p, 1, left < WAIT_SLICE_MS ? (int)left : WAIT_SLICE_MS);
        if (rc > 0) return 0;
        if (rc < 0 && errno != EINTR) return XE_DISCONNECTED;
    }
}

static int io_fill(ssh_t *s) {
    ssize_t r;
    int rc;
    if (s->in_off > 0 && s->in_len > 0) memmove(s->in, s->in + s->in_off, s->in_len);
    s->in_off = 0;
    for (;;) {
        r = recv(s->fd, s->in + s->in_len, IN_BUF - s->in_len, 0);
        if (r > 0) {
            s->in_len += (size_t)r;
            return 0;
        }
        if (r == 0) return fail(s, XE_DISCONNECTED, "the server closed the connection");
        if (errno == EINTR) continue;
        if (errno != EAGAIN && errno != EWOULDBLOCK) return fail(s, XE_DISCONNECTED, "the connection broke");
        if ((rc = io_wait(s, POLLIN)) != 0)
            return fail(s, rc, rc == XE_TIMEOUT ? "the server stopped answering" : rc == XE_CANCELLED ? "cancelled" : NULL);
    }
}

static int io_read(ssh_t *s, uint8_t *dst, size_t n) {
    while (n > 0) {
        size_t t;
        int rc;
        if (s->in_len == 0 && (rc = io_fill(s)) != 0) return rc;
        t = s->in_len < n ? s->in_len : n;
        memcpy(dst, s->in + s->in_off, t);
        s->in_off += t;
        s->in_len -= t;
        dst += t;
        n -= t;
    }
    return 0;
}

static int io_write(ssh_t *s, const uint8_t *p, size_t n) {
    while (n > 0) {
        ssize_t w = send(s->fd, p, n, SEND_FLAGS);
        int rc;
        if (w > 0) {
            p += w;
            n -= (size_t)w;
            continue;
        }
        if (w < 0 && errno == EINTR) continue;
        if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            if ((rc = io_wait(s, POLLOUT)) != 0)
                return fail(s, rc, rc == XE_CANCELLED ? "cancelled" : "the server stopped taking data");
            continue;
        }
        return fail(s, XE_DISCONNECTED, "the connection broke");
    }
    return 0;
}

static int tcp_connect(ssh_t *s, const char *host, uint16_t port) {
    struct addrinfo hints, *res = NULL, *ai;
    char ps[8];
    int rc = XE_UNREACHABLE;
    memset(&hints, 0, sizeof hints);
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    snprintf(ps, sizeof ps, "%u", (unsigned)port);
    if (getaddrinfo(host, ps, &hints, &res) != 0 || !res) return fail(s, XE_UNREACHABLE, "the server name did not resolve");
    for (ai = res; ai; ai = ai->ai_next) {
        int fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol), one = 1, err = 0;
        socklen_t el = sizeof err;
        if (fd < 0) continue;
        (void)fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
        (void)setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
#ifdef SO_NOSIGPIPE
        (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
        if (connect(fd, ai->ai_addr, ai->ai_addrlen) == 0 ||
            (errno == EINPROGRESS && (s->fd = fd, io_wait(s, POLLOUT) == 0) &&
             getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &el) == 0 && err == 0)) {
            s->fd = fd;
            rc = 0;
            break;
        }
        close(fd);
        s->fd = -1;
        if (s->cancel && *s->cancel) {
            rc = XE_CANCELLED;
            break;
        }
    }
    freeaddrinfo(res);
    if (rc == XE_CANCELLED) return fail(s, rc, "cancelled");
    return rc == 0 ? 0 : fail(s, rc, "nothing answered on the server's SSH port");
}

/* ---- packets ---- */

static int pkt_send(ssh_t *s, size_t plen) {
    int alg = s->c_out.alg;
    size_t bs = ssh_cipher_block(alg), aad = ssh_cipher_aad(alg), tag = ssh_cipher_tag(alg);
    size_t body = 1 + plen + (aad ? 0 : 4), pad = bs - body % bs, len;
    int rc;
    if (pad < 4) pad += bs;
    len = 1 + plen + pad;
    if (4 + len + tag > TX_CAP) return fail(s, XE_IO, "packet too large");
    ssh_put_u32(s->tx, (uint32_t)len);
    s->tx[4] = (uint8_t)pad;
    if (alg == SSH_CIPH_NONE) ssh_random(s->tx + 5 + plen, pad);
    else memset(s->tx + 5 + plen, 0, pad);
    ssh_cipher_seal(&s->c_out, s->seq_out, s->tx, len);
    rc = io_write(s, s->tx, 4 + len + tag);
    s->seq_out++;
    return rc;
}

/* The payload area of the next packet to send. */
#define OUT(s) ((s)->tx + 5)
#define OUT_CAP (TX_CAP - 5u - 64u)

static int send_w(ssh_t *s, sshw_t *w) {
    if (w->bad) return fail(s, XE_IO, "message too large");
    return pkt_send(s, w->len);
}

/* One packet from the server: *p and *n are its payload (in s->rx). */
static int pkt_recv(ssh_t *s, uint8_t **p, size_t *n) {
    int alg = s->c_in.alg, rc;
    size_t bs = ssh_cipher_block(alg), aad = ssh_cipher_aad(alg), tag = ssh_cipher_tag(alg);
    uint32_t len;
    uint8_t pad;
    if ((rc = io_read(s, s->rx, 4)) != 0) return rc;
    len = ssh_cipher_peek_len(&s->c_in, s->seq_in, s->rx);
    if (len < 8 || len > RX_CAP - 4 - tag || (len + (aad ? 0 : 4)) % bs != 0)
        return fail(s, XE_IO, "the server sent a malformed packet (bad length)");
    if ((rc = io_read(s, s->rx + 4, len + tag)) != 0) return rc;
    if (ssh_cipher_open(&s->c_in, s->seq_in, s->rx, len) != 0)
        return fail(s, XE_IO, "a packet from the server failed its integrity check");
    pad = s->rx[4];
    if (pad < 4 || (size_t)pad + 2 > len) return fail(s, XE_IO, "the server sent a malformed packet (bad padding)");
    s->seq_in++;
    if (s->seq_in == 0 && s->initial_kex) return fail(s, XE_IO, "sequence number wrapped during key exchange");
    *p = s->rx + 5;
    *n = len - pad - 1;
    return 0;
}

/* ---- key exchange ---- */

/* The next packet during a key exchange: only key-exchange messages (strict, or after the
 * server's KEXINIT any connection message is a violation); IGNORE/DEBUG skipped when not strict. */
static int kex_recv(ssh_t *s, uint8_t want, uint8_t **p, size_t *n) {
    int rc;
    for (;;) {
        if ((rc = pkt_recv(s, p, n)) != 0) return rc;
        if ((*p)[0] == want) return 0;
        if ((*p)[0] == SSH_MSG_DISCONNECT) return fail(s, XE_DISCONNECTED, "the server ended the key exchange");
        if (!(s->strict && s->initial_kex) && ((*p)[0] == SSH_MSG_IGNORE || (*p)[0] == SSH_MSG_DEBUG)) continue;
        return fail(s, XE_IO, s->strict && s->initial_kex ? "strict key exchange violated by the server"
                                                           : "unexpected message during key exchange");
    }
}

int ssh_cipher_pref;

static int aes_first(void) {
    if (ssh_cipher_pref == 1) return 1;
    if (ssh_cipher_pref == 2) return 0;
    return br_aes_x86ni_ctr_get_vtable() != NULL;
}

static int kex_run(ssh_t *s, const uint8_t *srv_p, size_t srv_n) {
    uint8_t *i_s = NULL, *i_c = NULL, sk[32], pk[32], k[32], h[32], *p;
    uint8_t keys[2][64], ivs[2][12];
    size_t n;
    int i_c_len, rc;
    ssh_kexinit_t srv, ours;
    ssh_ecdh_reply_t rep;
    const char *why = NULL;
    sshw_t w;
    char fp[SSH_FP_LEN];
    int rekey = s->have_sid;

    i_s = malloc(srv_n);
    i_c = malloc(2048);
    if (!i_s || !i_c) {
        rc = fail(s, XE_NOMEM, NULL);
        goto out;
    }
    memcpy(i_s, srv_p, srv_n);
    if (ssh_kexinit_parse(i_s, srv_n, &srv) != 0) {
        rc = fail(s, XE_IO, "the server sent a malformed KEXINIT");
        goto out;
    }
    i_c_len = ssh_kexinit_build(i_c, 2048, &srv, rekey, s->strict, aes_first(), &why);
    if (i_c_len < 0) {
        rc = fail(s, XE_NOT_SUPPORTED, why ? why : "key exchange setup failed");
        goto out;
    }
    (void)ssh_kexinit_parse(i_c, (size_t)i_c_len, &ours);
    if (ssh_negotiate(&ours, &srv, rekey, s->strict, &s->algs, &why) != 0) {
        rc = fail(s, XE_NOT_SUPPORTED, why);
        goto out;
    }
    if (!rekey) {
        s->strict = s->algs.strict;
        /* Strict: the server's KEXINIT must have been its very first packet (an injected IGNORE
         * before it is exactly the prefix-truncation attack). */
        if (s->strict && s->msgs_before_kexinit > 0) {
            rc = fail(s, XE_IO, "strict key exchange violated (messages before KEXINIT)");
            goto out;
        }
    }
    memcpy(OUT(s), i_c, (size_t)i_c_len);
    if ((rc = pkt_send(s, (size_t)i_c_len)) != 0) goto out;
    if (s->algs.skip_guess && (rc = pkt_recv(s, &p, &n)) != 0) goto out;

    ssh_x25519_keypair(sk, pk);
    sshw_init(&w, OUT(s), OUT_CAP);
    sshw_u8(&w, SSH_MSG_KEX_ECDH_INIT);
    sshw_str(&w, pk, 32);
    if ((rc = send_w(s, &w)) != 0) goto out;

    if ((rc = kex_recv(s, SSH_MSG_KEX_ECDH_REPLY, &p, &n)) != 0) goto out;
    if (ssh_ecdh_reply_parse(p, n, &rep) != 0) {
        rc = fail(s, XE_IO, "the server sent a malformed key exchange reply");
        goto out;
    }
    if (ssh_x25519(k, sk, rep.q_s) != 0) {
        rc = fail(s, XE_IO, "the server sent an invalid key share");
        goto out;
    }
    ssh_exchange_hash(CLIENT_VERSION, s->v_s, i_c, (size_t)i_c_len, i_s, srv_n, rep.hostkey, rep.hostkey_len, pk,
                      rep.q_s, k, h);
    if (ssh_hostkey_verify(s->algs.hostkey, rep.hostkey, rep.hostkey_len, rep.sig, rep.sig_len, h, 32) != 0) {
        rc = fail(s, XE_IO, "the server's host key signature is not valid");
        goto out;
    }
    ssh_fingerprint(rep.hostkey, rep.hostkey_len, fp);
    if (rekey) {
        if (strcmp(fp, s->fp) != 0) {
            rc = fail(s, XE_HOST_KEY_CHANGED, "the server changed its host key during a re-key");
            goto out;
        }
    } else {
        memcpy(s->fp, fp, sizeof fp);
        /* The pin, before anything about the user leaves this console. */
        if (!s->pin[0]) {
            rc = fail(s, XE_HOST_KEY_UNKNOWN, "confirm the server's fingerprint");
            goto out;
        }
        if (strcmp(s->pin, fp) != 0) {
            rc = fail(s, XE_HOST_KEY_CHANGED, "the server's host key changed");
            goto out;
        }
        memcpy(s->sid, h, 32);
        s->have_sid = 1;
    }
    {
        size_t kl_out = ssh_cipher_key_len(s->algs.c2s), kl_in = ssh_cipher_key_len(s->algs.s2c);
        ssh_derive(k, h, 'A', s->sid, ivs[0], ssh_cipher_iv_len(s->algs.c2s));
        ssh_derive(k, h, 'B', s->sid, ivs[1], ssh_cipher_iv_len(s->algs.s2c));
        ssh_derive(k, h, 'C', s->sid, keys[0], kl_out);
        ssh_derive(k, h, 'D', s->sid, keys[1], kl_in);
    }
    OUT(s)[0] = SSH_MSG_NEWKEYS;
    if ((rc = pkt_send(s, 1)) != 0) goto out;
    ssh_cipher_wipe(&s->c_out);
    ssh_cipher_init(&s->c_out, s->algs.c2s, keys[0], ivs[0]);
    if (s->strict) s->seq_out = 0;
    if ((rc = kex_recv(s, SSH_MSG_NEWKEYS, &p, &n)) != 0) goto out;
    if (n != 1) {
        rc = fail(s, XE_IO, "malformed NEWKEYS");
        goto out;
    }
    ssh_cipher_wipe(&s->c_in);
    ssh_cipher_init(&s->c_in, s->algs.s2c, keys[1], ivs[1]);
    if (s->strict) s->seq_in = 0;
    s->initial_kex = 0;
    rc = 0;
out:
    ssh_wipe(sk, sizeof sk);
    ssh_wipe(k, sizeof k);
    ssh_wipe(keys, sizeof keys);
    ssh_wipe(ivs, sizeof ivs);
    free(i_s);
    free(i_c);
    return rc;
}

/* ---- messages after the key exchange ---- */

static void ext_info(ssh_t *s, const uint8_t *p, size_t n) {
    sshr_t r;
    uint32_t cnt, i;
    sshr_init(&r, p + 1, n - 1);
    cnt = sshr_u32(&r);
    for (i = 0; i < cnt && !r.bad && i < 64; i++) {
        const uint8_t *k, *v;
        size_t kl, vl;
        if (sshr_str(&r, &k, &kl) != 0 || sshr_str(&r, &v, &vl) != 0) break;
        if (kl == 15 && memcmp(k, "server-sig-algs", 15) == 0)
            s->rsa256_only = ssh_namelist_has(v, vl, "rsa-sha2-256") && !ssh_namelist_has(v, vl, "rsa-sha2-512");
    }
}

/* The next message for the layers above, transport messages handled here (a server's re-key runs
 * inline). */
static int recv_msg(ssh_t *s, uint8_t **p, size_t *n) {
    int rc;
    for (;;) {
        if ((rc = pkt_recv(s, p, n)) != 0) return rc;
        switch ((*p)[0]) {
        case SSH_MSG_DISCONNECT: return fail(s, XE_DISCONNECTED, "the server ended the session");
        case SSH_MSG_IGNORE:
        case SSH_MSG_DEBUG:
        case SSH_MSG_UNIMPLEMENTED: continue;
        case SSH_MSG_KEXINIT:
            if ((rc = kex_run(s, *p, *n)) != 0) return rc;
            continue;
        case SSH_MSG_EXT_INFO: ext_info(s, *p, *n); continue;
        case SSH_MSG_GLOBAL_REQUEST: {
            sshr_t r;
            const uint8_t *name;
            size_t nl;
            int want;
            sshr_init(&r, *p + 1, *n - 1);
            if (sshr_str(&r, &name, &nl) != 0) return fail(s, XE_IO, "malformed global request");
            want = sshr_bool(&r);
            if (want) {
                OUT(s)[0] = SSH_MSG_REQUEST_FAILURE;
                if ((rc = pkt_send(s, 1)) != 0) return rc;
            }
            continue;
        }
        default:
            if ((*p)[0] >= SSH_MSG_KEXINIT && (*p)[0] < SSH_MSG_USERAUTH_REQUEST)
                return fail(s, XE_IO, "unexpected key exchange message");
            return 0;
        }
    }
}

/* ---- sign-in ---- */

static int auth_send_pubkey(ssh_t *s, const char *user, const ssh_userkey_t *key) {
    uint8_t *data, sig[1100];
    sshw_t w;
    int sl, rc;
    const char *alg = ssh_userkey_alg(key, s->rsa256_only);
    data = malloc(4096);
    if (!data) return fail(s, XE_NOMEM, NULL);
    sshw_init(&w, data, 4096);
    sshw_str(&w, s->sid, 32);
    sshw_u8(&w, SSH_MSG_USERAUTH_REQUEST);
    sshw_cstr(&w, user);
    sshw_cstr(&w, "ssh-connection");
    sshw_cstr(&w, "publickey");
    sshw_u8(&w, 1);
    sshw_cstr(&w, alg);
    sshw_str(&w, key->pub, key->pub_len);
    sl = w.bad ? -1 : ssh_userkey_sign(key, s->rsa256_only, data, w.len, sig, sizeof sig);
    if (sl < 0) {
        free(data);
        return fail(s, XE_AUTH, "the key could not sign");
    }
    /* the request is the signed data without the session id, plus the signature */
    sshw_init(&w, OUT(s), OUT_CAP);
    sshw_u8(&w, SSH_MSG_USERAUTH_REQUEST);
    sshw_cstr(&w, user);
    sshw_cstr(&w, "ssh-connection");
    sshw_cstr(&w, "publickey");
    sshw_u8(&w, 1);
    sshw_cstr(&w, alg);
    sshw_str(&w, key->pub, key->pub_len);
    sshw_str(&w, sig, (size_t)sl);
    free(data);
    ssh_wipe(sig, sizeof sig);
    rc = send_w(s, &w);
    return rc;
}

static int auth_send_password(ssh_t *s, const char *user, const char *password) {
    sshw_t w;
    int rc;
    sshw_init(&w, OUT(s), OUT_CAP);
    sshw_u8(&w, SSH_MSG_USERAUTH_REQUEST);
    sshw_cstr(&w, user);
    sshw_cstr(&w, "ssh-connection");
    sshw_cstr(&w, "password");
    sshw_u8(&w, 0);
    sshw_cstr(&w, password);
    rc = send_w(s, &w);
    ssh_wipe(OUT(s), w.len);
    return rc;
}

static int auth_send_kbd(ssh_t *s, const char *user) {
    sshw_t w;
    sshw_init(&w, OUT(s), OUT_CAP);
    sshw_u8(&w, SSH_MSG_USERAUTH_REQUEST);
    sshw_cstr(&w, user);
    sshw_cstr(&w, "ssh-connection");
    sshw_cstr(&w, "keyboard-interactive");
    sshw_cstr(&w, "");
    sshw_cstr(&w, "");
    return send_w(s, &w);
}

/* Answer a keyboard-interactive round: every prompt (at most one is expected) gets the password. */
static int auth_kbd_answer(ssh_t *s, const uint8_t *p, size_t n, const char *password) {
    sshr_t r;
    const uint8_t *x;
    size_t xl;
    uint32_t np, i;
    sshw_t w;
    int rc;
    sshr_init(&r, p + 1, n - 1);
    (void)sshr_str(&r, &x, &xl); /* name */
    (void)sshr_str(&r, &x, &xl); /* instruction */
    (void)sshr_str(&r, &x, &xl); /* language */
    np = sshr_u32(&r);
    if (r.bad || np > 4) return fail(s, XE_AUTH, "the server asked questions this app cannot answer");
    for (i = 0; i < np; i++) {
        (void)sshr_str(&r, &x, &xl);
        (void)sshr_bool(&r);
    }
    if (r.bad) return fail(s, XE_IO, "malformed sign-in prompt");
    sshw_init(&w, OUT(s), OUT_CAP);
    sshw_u8(&w, SSH_MSG_USERAUTH_INFO_RESPONSE);
    sshw_u32(&w, np);
    for (i = 0; i < np; i++) sshw_cstr(&w, password);
    rc = send_w(s, &w);
    ssh_wipe(OUT(s), w.len);
    return rc;
}

static int auth(ssh_t *s, const ssh_opts_t *o) {
    uint8_t *p;
    size_t n;
    sshw_t w;
    int rc, rounds = 0, tried_key = 0, tried_pw = 0, tried_kbd = 0, in_kbd = 0;
    int have_pw = o->password && o->password[0];
    sshw_init(&w, OUT(s), OUT_CAP);
    sshw_u8(&w, SSH_MSG_SERVICE_REQUEST);
    sshw_cstr(&w, "ssh-userauth");
    if ((rc = send_w(s, &w)) != 0) return rc;
    if ((rc = recv_msg(s, &p, &n)) != 0) return rc;
    if (p[0] != SSH_MSG_SERVICE_ACCEPT) return fail(s, XE_IO, "the server refused the sign-in service");
    if (!o->key && !have_pw) return fail(s, XE_AUTH, "no password or key");
    if (o->key) {
        tried_key = 1;
        rc = auth_send_pubkey(s, o->user, o->key);
    } else {
        tried_pw = 1;
        rc = auth_send_password(s, o->user, o->password);
    }
    if (rc != 0) return rc;
    for (;;) {
        if ((rc = recv_msg(s, &p, &n)) != 0) return rc;
        if (p[0] == SSH_MSG_USERAUTH_SUCCESS) return 0;
        if (p[0] == SSH_MSG_USERAUTH_BANNER) continue;
        if (p[0] == SSH_MSG_USERAUTH_INFO_REQUEST && in_kbd) { /* 60: keyboard-interactive prompt */
            if ((rc = auth_kbd_answer(s, p, n, o->password)) != 0) return rc;
            continue;
        }
        if (p[0] == SSH_MSG_USERAUTH_INFO_REQUEST) /* 60 after "password": PASSWD_CHANGEREQ */
            return fail(s, XE_AUTH, "the server wants the password changed first");
        if (p[0] != SSH_MSG_USERAUTH_FAILURE) return fail(s, XE_IO, "unexpected sign-in answer");
        if (++rounds > AUTH_ROUNDS_MAX) return fail(s, XE_AUTH, "sign-in refused");
        {
            sshr_t r;
            const uint8_t *m;
            size_t ml;
            sshr_init(&r, p + 1, n - 1);
            if (sshr_str(&r, &m, &ml) != 0) return fail(s, XE_IO, "malformed sign-in answer");
            in_kbd = 0;
            if (have_pw && !tried_pw && ssh_namelist_has(m, ml, "password")) {
                tried_pw = 1;
                rc = auth_send_password(s, o->user, o->password);
            } else if (have_pw && !tried_kbd && ssh_namelist_has(m, ml, "keyboard-interactive")) {
                tried_kbd = 1;
                in_kbd = 1;
                rc = auth_send_kbd(s, o->user);
            } else {
                return fail(s, XE_AUTH, tried_key && !have_pw ? "the server did not accept the key"
                                                              : "the server did not accept the user name or password");
            }
            if (rc != 0) return rc;
        }
    }
}

/* ---- the channel ---- */

static int chan_msg(ssh_t *s, const uint8_t *p, size_t n) {
    sshr_t r;
    uint32_t id;
    sshr_init(&r, p + 1, n - 1);
    id = sshr_u32(&r);
    if (r.bad || id != 0) return fail(s, XE_IO, "a message for an unknown channel");
    switch (p[0]) {
    case SSH_MSG_CHANNEL_WINDOW_ADJUST: {
        uint32_t add = sshr_u32(&r);
        if (r.bad) return fail(s, XE_IO, "malformed window adjust");
        s->rwin += add;
        if (s->rwin > 0xffffffffu) s->rwin = 0xffffffffu;
        return 0;
    }
    case SSH_MSG_CHANNEL_DATA:
    case SSH_MSG_CHANNEL_EXTENDED_DATA: {
        const uint8_t *d;
        size_t dl;
        if (p[0] == SSH_MSG_CHANNEL_EXTENDED_DATA) (void)sshr_u32(&r);
        if (sshr_str(&r, &d, &dl) != 0 || !sshr_done(&r)) return fail(s, XE_IO, "malformed channel data");
        if (dl > s->lwin || dl > SSH_CHAN_MAXPKT) return fail(s, XE_IO, "the server overran the channel window");
        s->lwin -= dl;
        if (p[0] == SSH_MSG_CHANNEL_EXTENDED_DATA) { /* stderr: dropped, its window given back */
            s->unacked += dl;
            return 0;
        }
        if (s->cin_off + s->cin_len + dl > s->cin_cap) {
            if (s->cin_off) {
                memmove(s->cin, s->cin + s->cin_off, s->cin_len);
                s->cin_off = 0;
            }
            if (s->cin_len + dl > s->cin_cap) {
                size_t nc = s->cin_cap * 2;
                uint8_t *nb;
                while (nc < s->cin_len + dl) nc *= 2;
                if (nc > CIN_HARD) nc = CIN_HARD;
                if (nc < s->cin_len + dl) return fail(s, XE_IO, "channel buffer overrun");
                nb = realloc(s->cin, nc);
                if (!nb) return fail(s, XE_NOMEM, NULL);
                s->cin = nb;
                s->cin_cap = nc;
            }
        }
        memcpy(s->cin + s->cin_off + s->cin_len, d, dl);
        s->cin_len += dl;
        return 0;
    }
    case SSH_MSG_CHANNEL_EOF: s->chan_eof = 1; return 0;
    case SSH_MSG_CHANNEL_CLOSE:
        s->chan_eof = 1;
        s->chan_open = 0;
        return 0;
    case SSH_MSG_CHANNEL_REQUEST: {
        const uint8_t *name;
        size_t nl;
        if (sshr_str(&r, &name, &nl) != 0) return fail(s, XE_IO, "malformed channel request");
        if (sshr_bool(&r)) {
            sshw_t w;
            sshw_init(&w, OUT(s), OUT_CAP);
            sshw_u8(&w, SSH_MSG_CHANNEL_FAILURE);
            sshw_u32(&w, s->rid);
            return send_w(s, &w);
        }
        return 0;
    }
    default: return 0;
    }
}

/* One message, handled; *type says what it was. */
static int pump(ssh_t *s, uint8_t *type, const uint8_t **pp, size_t *pn) {
    uint8_t *p;
    size_t n;
    int rc;
    if ((rc = recv_msg(s, &p, &n)) != 0) return rc;
    *type = p[0];
    if (pp) {
        *pp = p;
        *pn = n;
    }
    if (p[0] >= SSH_MSG_CHANNEL_WINDOW_ADJUST && p[0] <= SSH_MSG_CHANNEL_FAILURE &&
        p[0] != SSH_MSG_CHANNEL_SUCCESS && p[0] != SSH_MSG_CHANNEL_FAILURE)
        return chan_msg(s, p, n);
    if (p[0] == SSH_MSG_REQUEST_SUCCESS || p[0] == SSH_MSG_REQUEST_FAILURE) return 0;
    if (p[0] >= SSH_MSG_CHANNEL_OPEN && p[0] <= SSH_MSG_CHANNEL_OPEN_FAILURE) return 0;
    if (p[0] == SSH_MSG_CHANNEL_SUCCESS || p[0] == SSH_MSG_CHANNEL_FAILURE) return 0;
    return fail(s, XE_IO, "unexpected message from the server");
}

static int chan_open(ssh_t *s) {
    sshw_t w;
    uint8_t t;
    const uint8_t *p;
    size_t n;
    int rc;
    sshw_init(&w, OUT(s), OUT_CAP);
    sshw_u8(&w, SSH_MSG_CHANNEL_OPEN);
    sshw_cstr(&w, "session");
    sshw_u32(&w, 0);
    sshw_u32(&w, SSH_CHAN_WINDOW);
    sshw_u32(&w, SSH_CHAN_MAXPKT);
    if ((rc = send_w(s, &w)) != 0) return rc;
    s->lwin = SSH_CHAN_WINDOW;
    for (;;) {
        if ((rc = pump(s, &t, &p, &n)) != 0) return rc;
        if (t == SSH_MSG_CHANNEL_OPEN_FAILURE) return fail(s, XE_ACCESS, "the server refused a session");
        if (t == SSH_MSG_CHANNEL_OPEN_CONFIRMATION) {
            sshr_t r;
            uint32_t mine;
            sshr_init(&r, p + 1, n - 1);
            mine = sshr_u32(&r);
            s->rid = sshr_u32(&r);
            s->rwin = sshr_u32(&r);
            s->rmax = sshr_u32(&r);
            if (r.bad || mine != 0) return fail(s, XE_IO, "malformed channel confirmation");
            if (s->rmax == 0) return fail(s, XE_IO, "the server takes no channel data");
            s->chan_open = 1;
            break;
        }
    }
    sshw_init(&w, OUT(s), OUT_CAP);
    sshw_u8(&w, SSH_MSG_CHANNEL_REQUEST);
    sshw_u32(&w, s->rid);
    sshw_cstr(&w, "subsystem");
    sshw_u8(&w, 1);
    sshw_cstr(&w, "sftp");
    if ((rc = send_w(s, &w)) != 0) return rc;
    for (;;) {
        if ((rc = pump(s, &t, NULL, NULL)) != 0) return rc;
        if (t == SSH_MSG_CHANNEL_SUCCESS) return 0;
        if (t == SSH_MSG_CHANNEL_FAILURE) return fail(s, XE_NOT_SUPPORTED, "SFTP is turned off on the server");
        if (!s->chan_open) return fail(s, XE_DISCONNECTED, "the server closed the session");
    }
}

int ssh_chan_write(ssh_t *s, const void *data, size_t n) {
    const uint8_t *d = data;
    int rc;
    while (n > 0) {
        size_t t = n;
        uint8_t ty;
        sshw_t w;
        if (!s->chan_open || s->chan_eof) return fail(s, XE_DISCONNECTED, "the server closed the session");
        while (s->rwin == 0) {
            if ((rc = pump(s, &ty, NULL, NULL)) != 0) return rc;
            if (!s->chan_open) return fail(s, XE_DISCONNECTED, "the server closed the session");
        }
        if (t > s->rwin) t = (size_t)s->rwin;
        if (t > s->rmax) t = s->rmax;
        if (t > TX_DATA_MAX) t = TX_DATA_MAX;
        sshw_init(&w, OUT(s), OUT_CAP);
        sshw_u8(&w, SSH_MSG_CHANNEL_DATA);
        sshw_u32(&w, s->rid);
        sshw_str(&w, d, t);
        if ((rc = send_w(s, &w)) != 0) return rc;
        s->rwin -= t;
        d += t;
        n -= t;
    }
    return 0;
}

int ssh_chan_need(ssh_t *s, size_t need, const uint8_t **p) {
    int rc;
    if (need > SSH_CHAN_WINDOW) return fail(s, XE_IO, "a reply larger than the channel window");
    while (s->cin_len < need) {
        uint8_t t;
        if (s->chan_eof || !s->chan_open) return fail(s, XE_DISCONNECTED, "the server closed the session");
        if ((rc = pump(s, &t, NULL, NULL)) != 0) return rc;
    }
    *p = s->cin + s->cin_off;
    return 0;
}

int ssh_chan_consume(ssh_t *s, size_t n) {
    if (n > s->cin_len) n = s->cin_len;
    s->cin_off += n;
    s->cin_len -= n;
    if (s->cin_len == 0) s->cin_off = 0;
    s->unacked += n;
    if (s->unacked >= SSH_CHAN_WINDOW / 4 && s->chan_open) {
        sshw_t w;
        sshw_init(&w, OUT(s), OUT_CAP);
        sshw_u8(&w, SSH_MSG_CHANNEL_WINDOW_ADJUST);
        sshw_u32(&w, s->rid);
        sshw_u32(&w, (uint32_t)s->unacked);
        s->lwin += s->unacked;
        s->unacked = 0;
        return send_w(s, &w);
    }
    return 0;
}

size_t ssh_chan_avail(const ssh_t *s) { return s->cin_len; }

void ssh_set_timeout(ssh_t *s, int seconds) { s->timeout_ms = (seconds > 0 ? seconds : 15) * 1000; }

const char *ssh_info(const ssh_t *s) { return s->info; }

/* ---- open / close ---- */

static int version_exchange(ssh_t *s) {
    static const char mine[] = CLIENT_VERSION "\r\n";
    int rc, lines;
    if ((rc = io_write(s, (const uint8_t *)mine, sizeof mine - 1)) != 0) return rc;
    for (lines = 0; lines < BANNER_LINES_MAX; lines++) {
        char line[256];
        size_t n = 0;
        for (;;) {
            uint8_t c;
            if ((rc = io_read(s, &c, 1)) != 0) return rc;
            if (c == '\n') break;
            if (n >= sizeof line - 1) return fail(s, XE_IO, "the server's greeting is too long");
            line[n++] = (char)c;
        }
        if (n > 0 && line[n - 1] == '\r') n--;
        line[n] = '\0';
        if (strncmp(line, "SSH-", 4) != 0) continue; /* a banner line before the version */
        if (strncmp(line, "SSH-2.0-", 8) != 0 && strncmp(line, "SSH-1.99-", 9) != 0)
            return fail(s, XE_NOT_SUPPORTED, "the server speaks an old SSH version");
        memcpy(s->v_s, line, n + 1);
        return 0;
    }
    return fail(s, XE_IO, "this is not an SSH server");
}

int ssh_open(ssh_t **out, const ssh_opts_t *o, char fp[SSH_FP_LEN], char *detail, size_t cap) {
    ssh_t *s = calloc(1, sizeof *s);
    uint8_t *p;
    size_t n;
    int rc;
    *out = NULL;
    if (fp) fp[0] = '\0';
    if (detail && cap) detail[0] = '\0';
    if (!s) return XE_NOMEM;
    s->fd = -1;
    s->detail = detail;
    s->detail_cap = cap;
    ssh_set_timeout(s, o->timeout_s);
    s->cancel = o->cancel;
    snprintf(s->pin, sizeof s->pin, "%s", o->host_key ? o->host_key : "");
    s->in = malloc(IN_BUF);
    s->rx = malloc(RX_CAP);
    s->tx = malloc(TX_CAP);
    s->cin_cap = 256u * 1024u;
    s->cin = malloc(s->cin_cap);
    if (!s->in || !s->rx || !s->tx || !s->cin) {
        ssh_close(s);
        return XE_NOMEM;
    }
    s->initial_kex = 1;
    if (o->test_fd > 0) {
        s->fd = o->test_fd - 1;
        (void)fcntl(s->fd, F_SETFL, fcntl(s->fd, F_GETFL, 0) | O_NONBLOCK);
    } else if ((rc = tcp_connect(s, o->host, o->port)) != 0) {
        goto bad;
    }
    if ((rc = version_exchange(s)) != 0) goto bad;
    /* the server's KEXINIT first: ours depends on what it offers (ssh_kex.h) */
    for (;;) {
        if ((rc = pkt_recv(s, &p, &n)) != 0) goto bad;
        if (p[0] == SSH_MSG_KEXINIT) break;
        if (p[0] == SSH_MSG_DISCONNECT) {
            rc = fail(s, XE_DISCONNECTED, "the server refused the connection");
            goto bad;
        }
        if (p[0] != SSH_MSG_IGNORE && p[0] != SSH_MSG_DEBUG) {
            rc = fail(s, XE_IO, "unexpected message before key exchange");
            goto bad;
        }
        if (++s->msgs_before_kexinit > 16) {
            rc = fail(s, XE_IO, "too many messages before key exchange");
            goto bad;
        }
    }
    rc = kex_run(s, p, n);
    if (s->fp[0] && fp) memcpy(fp, s->fp, SSH_FP_LEN);
    if (rc != 0) goto bad;
    if ((rc = auth(s, o)) != 0 || (rc = chan_open(s)) != 0) goto bad;
    snprintf(s->info, sizeof s->info, "SFTP %s %s", s->algs.cipher_name, s->algs.hostkey_name);
    s->detail = NULL;
    s->detail_cap = 0;
    *out = s;
    return 0;
bad:
    s->detail = NULL;
    ssh_close(s);
    return rc;
}

void ssh_close(ssh_t *s) {
    if (!s) return;
    if (s->fd >= 0) {
        if (s->have_sid && s->c_out.alg != SSH_CIPH_NONE && s->tx) {
            sshw_t w;
            int saved = s->timeout_ms;
            s->timeout_ms = 1000;
            sshw_init(&w, OUT(s), OUT_CAP);
            sshw_u8(&w, SSH_MSG_DISCONNECT);
            sshw_u32(&w, 11); /* by application */
            sshw_cstr(&w, "");
            sshw_cstr(&w, "");
            (void)send_w(s, &w);
            s->timeout_ms = saved;
        }
        close(s->fd);
    }
    ssh_cipher_wipe(&s->c_in);
    ssh_cipher_wipe(&s->c_out);
    if (s->tx) ssh_wipe(s->tx, TX_CAP);
    if (s->rx) ssh_wipe(s->rx, RX_CAP);
    free(s->in);
    free(s->rx);
    free(s->tx);
    free(s->cin);
    ssh_wipe(s, sizeof *s);
    free(s);
}

#ifdef SSH_FUZZ
/* Fuzzing: a session as if the key exchange and sign-in were done, with no encryption and the
 * channel open, so the fuzzer can play a server past the key exchange (a re-key, channel
 * messages, SFTP replies). */
ssh_t *ssh_fuzz_session(int fd) {
    ssh_t *s = calloc(1, sizeof *s);
    if (!s) return NULL;
    s->fd = fd;
    (void)fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
    s->timeout_ms = 20;
    s->in = malloc(IN_BUF);
    s->rx = malloc(RX_CAP);
    s->tx = malloc(TX_CAP);
    s->cin_cap = 4096;
    s->cin = malloc(s->cin_cap);
    if (!s->in || !s->rx || !s->tx || !s->cin) {
        ssh_close(s);
        return NULL;
    }
    snprintf(s->v_s, sizeof s->v_s, "SSH-2.0-fuzz");
    memset(s->sid, 0x5a, sizeof s->sid);
    s->have_sid = 1;
    s->strict = 1;
    snprintf(s->fp, sizeof s->fp, "SHA256:fuzz");
    s->chan_open = 1;
    s->rwin = 1u << 20;
    s->rmax = 32768;
    s->lwin = SSH_CHAN_WINDOW;
    return s;
}
#endif
