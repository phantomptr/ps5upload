/* libFuzzer harnesses for the SFTP backend's network parsers (payload/smb/ssh). Host only:
 *   FUZZ_TARGET=pre   the fuzzer is the server from its first byte: version line, packets before
 *                     encryption, KEXINIT, the ECDH reply (ssh.c pkt_recv, kex_run, ssh_kex.c)
 *   FUZZ_TARGET=post  the fuzzer is the server after the key exchange, unencrypted: transport
 *                     messages, a re-key, channel messages, SFTP replies to stat, list, read
 *                     (window too), write, rename and statvfs (ssh.c, sftpfs.c, sftp_wire.c)
 *   FUZZ_TARGET=parse each pure parser on its own: KEXINIT + negotiation, ECDH reply, host key
 *                     signatures, SFTP attrs/names/version/limits/statvfs, private keys, base64
 * Built by scripts/fuzz-sftp.sh (clang -fsanitize=fuzzer,address,undefined -DSSH_FUZZ). */
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "sftp_wire.h"
#include "sftpfs.h"
#include "smbd_copy.h"
#include "ssh.h"
#include "ssh_buf.h"
#include "ssh_crypto.h"
#include "ssh_kex.h"
#include "ssh_key.h"

ssh_t *ssh_fuzz_session(int fd);
int sftpfs_fuzz_open(xfs_t *fs, ssh_t *ssh);
void sftpfs_close(xfs_t *fs);

#ifndef FUZZ_TARGET_ID
#define FUZZ_TARGET_ID 0
#endif

/* A socket pair whose far end already holds the whole input, then end of file. */
static int feed(const uint8_t *d, size_t n) {
    int sv[2], big = 4 << 20;
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) return -1;
    setsockopt(sv[0], SOL_SOCKET, SO_SNDBUF, &big, sizeof big);
    setsockopt(sv[1], SOL_SOCKET, SO_RCVBUF, &big, sizeof big);
    setsockopt(sv[1], SOL_SOCKET, SO_SNDBUF, &big, sizeof big);
    setsockopt(sv[0], SOL_SOCKET, SO_RCVBUF, &big, sizeof big);
    if (n && write(sv[0], d, n) != (ssize_t)n) {
        close(sv[0]);
        close(sv[1]);
        return -1;
    }
    shutdown(sv[0], SHUT_WR);
    /* sv[0] stays open (and unread) so the client's writes never fail first */
    static int keep = -1;
    if (keep >= 0) close(keep);
    keep = sv[0];
    return sv[1];
}

static void run_pre(const uint8_t *d, size_t n) {
    ssh_opts_t o;
    ssh_t *s = NULL;
    char fp[SSH_FP_LEN], detail[128];
    int fd = feed(d, n);
    if (fd < 0) return;
    memset(&o, 0, sizeof o);
    o.host = "fuzz";
    o.user = "u";
    o.password = "p";
    o.host_key = n > 0 && (d[0] & 1) ? "" : "SHA256:x";
    o.timeout_s = 1;
    o.test_fd = fd + 1;
    if (ssh_open(&s, &o, fp, detail, sizeof detail) == 0) ssh_close(s);
}

static void run_post(const uint8_t *d, size_t n) {
    xfs_t fs;
    ssh_t *s;
    void *dir = NULL, *fh = NULL;
    char name[256];
    xstat_t st;
    uint8_t *buf;
    uint64_t fr;
    int fd = feed(d, n), i;
    if (fd < 0) return;
    s = ssh_fuzz_session(fd);
    if (!s) return;
    if (sftpfs_fuzz_open(&fs, s) != 0) return;
    buf = malloc(1u << 20);
    (void)fs.ops->stat(&fs, "a", &st);
    if (fs.ops->opendir(&fs, "d", &dir) == 0) {
        for (i = 0; i < 64; i++) {
            int r = fs.ops->readdir(&fs, dir, name, sizeof name, &st);
            if (r <= 0 && r != XE_BAD_NAME) break;
        }
        fs.ops->closedir(&fs, dir);
    }
    if (buf && fs.ops->open_read(&fs, "f", &fh) == 0) {
        xread_t r[3];
        (void)fs.ops->pread(&fs, fh, buf, 100000, 7);
        memset(r, 0, sizeof r);
        for (i = 0; i < 3; i++) {
            r[i].buf = buf + (size_t)i * 300000u;
            r[i].len = 300000;
            r[i].off = (uint64_t)i * 300000u;
            if (fs.ops->read_start(&fs, fh, &r[i]) != 0) break;
        }
        for (i = 0; i < 4; i++)
            if (fs.ops->read_wait(&fs) < 0) break;
        fs.ops->close_read(&fs, fh);
    }
    if (buf && fs.ops->open_write(&fs, "w", 0, &fh) == 0) {
        memset(buf, 7, 70000);
        (void)fs.ops->pwrite(&fs, fh, buf, 70000, 0);
        (void)fs.ops->close(&fs, fh);
    }
    (void)fs.ops->rename(&fs, "x", "y", 1);
    (void)fs.ops->mkdir(&fs, "m");
    (void)fs.ops->free_space(&fs, "", &fr);
    free(buf);
    sftpfs_close(&fs);
}

static void run_parse(const uint8_t *d, size_t n) {
    uint8_t sel;
    if (n < 1) return;
    sel = d[0] % 8;
    d++;
    n--;
    switch (sel) {
    case 0: {
        ssh_kexinit_t srv, ours;
        ssh_algs_t a;
        uint8_t mine[2048];
        const char *why;
        int ml;
        if (ssh_kexinit_parse(d, n, &srv) != 0) return;
        ml = ssh_kexinit_build(mine, sizeof mine, &srv, 0, 0, 0, &why);
        if (ml > 0 && ssh_kexinit_parse(mine, (size_t)ml, &ours) == 0) (void)ssh_negotiate(&ours, &srv, 0, 0, &a, &why);
        break;
    }
    case 1: {
        ssh_ecdh_reply_t r;
        uint8_t h[32] = {1};
        int hk;
        if (ssh_ecdh_reply_parse(d, n, &r) != 0) return;
        for (hk = SSH_HK_ED25519; hk <= SSH_HK_RSA256; hk++)
            (void)ssh_hostkey_verify((ssh_hk_t)hk, r.hostkey, r.hostkey_len, r.sig, r.sig_len, h, 32);
        break;
    }
    case 2: {
        sshr_t r;
        sftp_attrs_t a;
        sshr_init(&r, d, n);
        while (r.n > 0 && sftp_attrs_parse(&r, &a) == 0) (void)sftp_attrs_kind(&a);
        break;
    }
    case 3: {
        sshr_t r;
        uint32_t cnt, i;
        const uint8_t *nm;
        size_t nl;
        sftp_attrs_t a;
        if (sftp_name_begin(&r, d, n, &cnt) != 0) return;
        for (i = 0; i < cnt; i++)
            if (sftp_name_next(&r, &nm, &nl, &a) != 0) break;
        break;
    }
    case 4: {
        sftp_version_t v;
        uint64_t a, b;
        (void)sftp_version_parse(d, n, &v);
        (void)sftp_limits_parse(d, n, &a, &b);
        (void)sftp_statvfs_parse(d, n, &a);
        break;
    }
    case 5: {
        ssh_userkey_t k;
        const char *why;
        if (ssh_userkey_parse((const char *)d, n, &k, &why) == 0) {
            uint8_t sig[1100];
            (void)ssh_userkey_sign(&k, 0, d, n, sig, sizeof sig);
            ssh_userkey_free(&k);
        }
        break;
    }
    case 6: {
        uint8_t out[4096];
        (void)ssh_b64_dec((const char *)d, n, out, sizeof out);
        break;
    }
    default: {
        /* a KEXINIT wrapped as a host key blob + signature directly */
        sshr_t r;
        const uint8_t *a, *b;
        size_t al, bl;
        uint8_t h[32] = {2};
        int hk;
        sshr_init(&r, d, n);
        if (sshr_str(&r, &a, &al) != 0 || sshr_str(&r, &b, &bl) != 0) return;
        for (hk = SSH_HK_ED25519; hk <= SSH_HK_RSA256; hk++) (void)ssh_hostkey_verify((ssh_hk_t)hk, a, al, b, bl, h, 32);
        break;
    }
    }
}

int LLVMFuzzerTestOneInput(const uint8_t *d, size_t n) {
    if (n > (1u << 18)) return 0;
#if FUZZ_TARGET_ID == 0
    run_pre(d, n);
#elif FUZZ_TARGET_ID == 1
    run_post(d, n);
#else
    run_parse(d, n);
#endif
    return 0;
}
