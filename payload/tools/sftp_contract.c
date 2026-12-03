/* Host contract tool for the SFTP backend (payload/smb/ssh): drives sftpfs through the daemon's
 * real copy code against a live server (an SFTP server in Docker on the Mac). Not part of the
 * payload and not a self-test (it needs that server): `make` does not build it; compile it with the
 * payload/smb sources and BearSSL the way the root Makefile builds the ssh self-tests.
 *
 * Environment: SFTP_HOST SFTP_PORT SFTP_USER SFTP_PASS SFTP_KEY (a key file) SFTP_PIN (an accepted
 * fingerprint) SFTP_BASE SFTP_FROM_ROOT=1 SFTP_NOWIN=1 (no read window).
 *   probe                 sign in; print fingerprint, algorithms, free space
 *   ls <path>             count a folder's entries
 *   get <path> <local>    copy down (smbd_copy.c)
 *   put <local> <path>    copy up
 *   range <path> <local> <n>  n random preads compared with a local copy of the file
 *   rm <path>             remove a file or tree
 *   mkdir <path> / mv <from> <to> / stat <path>
 * Exit 0 on success; 3 = host key unknown, 4 = host key changed. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

#include "sftpfs.h"
#include "smbd_fs.h"

static double now(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (double)tv.tv_sec + tv.tv_usec / 1e6;
}

static void nosleep(unsigned s) { (void)s; }

static char *read_file(const char *p, size_t *n) {
    FILE *f = fopen(p, "rb");
    char *b;
    long l;
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    l = ftell(f);
    fseek(f, 0, SEEK_SET);
    b = malloc((size_t)l + 1);
    if (b && fread(b, 1, (size_t)l, f) != (size_t)l) {
        free(b);
        b = NULL;
    }
    fclose(f);
    if (b) {
        b[l] = 0;
        *n = (size_t)l;
    }
    return b;
}

static const char *env(const char *k, const char *d) {
    const char *v = getenv(k);
    return v && v[0] ? v : d;
}

int main(int argc, char **argv) {
    sftp_conn_t c;
    xfs_t fs, local;
    char fp[SSH_FP_LEN], detail[256];
    char *key = NULL;
    size_t keylen = 0;
    int rc;
    double t0;
    if (argc < 2) {
        fprintf(stderr, "usage: see the file header\n");
        return 2;
    }
    memset(&c, 0, sizeof c);
    snprintf(c.host, sizeof c.host, "%s", env("SFTP_HOST", "127.0.0.1"));
    c.port = (uint16_t)atoi(env("SFTP_PORT", "22"));
    snprintf(c.user, sizeof c.user, "%s", env("SFTP_USER", ""));
    snprintf(c.password, sizeof c.password, "%s", env("SFTP_PASS", ""));
    snprintf(c.host_key, sizeof c.host_key, "%s", env("SFTP_PIN", ""));
    snprintf(c.base, sizeof c.base, "%s", env("SFTP_BASE", ""));
    c.from_root = atoi(env("SFTP_FROM_ROOT", "0"));
    c.timeout_s = atoi(env("SFTP_TIMEOUT", "15"));
    if (getenv("SFTP_KEY") && getenv("SFTP_KEY")[0]) {
        key = read_file(getenv("SFTP_KEY"), &keylen);
        if (!key) {
            fprintf(stderr, "cannot read key\n");
            return 2;
        }
        c.key_pem = key;
        c.key_len = keylen;
    }
    ssh_cipher_pref = atoi(env("SFTP_CIPHER", "0"));
    t0 = now();
    rc = sftpfs_open(&fs, &c, fp, detail, sizeof detail);
    if (fp[0]) printf("fingerprint %s\n", fp);
    if (rc != 0) {
        printf("open failed: %s (%s)\n", smbp_err_token(rc), detail);
        free(key);
        return rc == XE_HOST_KEY_UNKNOWN ? 3 : rc == XE_HOST_KEY_CHANGED ? 4 : 1;
    }
    printf("connected in %.3f s: %s\n", now() - t0, sftpfs_info(&fs));
    localfs_init(&local);
    rc = 0;
    if (strcmp(argv[1], "probe") == 0) {
        uint64_t fr = 0;
        xstat_t st;
        rc = fs.ops->stat(&fs, "", &st);
        printf("root kind %d\n", rc == 0 ? (int)st.kind : rc);
        if (fs.ops->free_space(&fs, "", &fr) == 0) printf("free %llu\n", (unsigned long long)fr);
    } else if (strcmp(argv[1], "ls") == 0 && argc > 2) {
        void *d;
        char name[SMBP_NAME_MAX];
        xstat_t st;
        unsigned long n = 0, bad = 0;
        t0 = now();
        rc = fs.ops->opendir(&fs, argv[2], &d);
        if (rc == 0) {
            int r;
            while ((r = fs.ops->readdir(&fs, d, name, sizeof name, &st)) > 0 || r == XE_BAD_NAME) {
                if (r == XE_BAD_NAME) bad++;
                else if (n++ < 3) printf("  %s kind=%d size=%llu mtime=%llu\n", name, (int)st.kind,
                                         (unsigned long long)st.size, (unsigned long long)st.mtime);
            }
            fs.ops->closedir(&fs, d);
            rc = r;
        }
        printf("entries %lu (bad names %lu) in %.3f s\n", n, bad, now() - t0);
    } else if ((strcmp(argv[1], "get") == 0 || strcmp(argv[1], "put") == 0) && argc > 3) {
        copy_opts_t o;
        copy_progress_t pr;
        char failed[256] = "";
        int down = argv[1][0] == 'g';
        memset(&o, 0, sizeof o);
        memset(&pr, 0, sizeof pr);
        o.overwrite = 1;
        o.sleep_s = getenv("SFTP_NOSLEEP") ? nosleep : NULL;
        o.no_window = getenv("SFTP_NOWIN") != NULL;
        t0 = now();
        rc = down ? copy_run(&fs, argv[2], &local, argv[3], &o, &pr, failed, sizeof failed)
                  : copy_run(&local, argv[2], &fs, argv[3], &o, &pr, failed, sizeof failed);
        {
            double dt = now() - t0;
            printf("%s %llu bytes, %u files in %.2f s (%.1f MiB/s), reconnects %u%s%s\n", argv[1],
                   (unsigned long long)pr.bytes_done, pr.files_done, dt, pr.bytes_done / 1048576.0 / (dt > 0 ? dt : 1),
                   pr.reconnects, failed[0] ? " failed at " : "", failed);
        }
    } else if (strcmp(argv[1], "range") == 0 && argc > 4) {
        void *fh;
        int lf = open(argv[3], O_RDONLY), i, n = atoi(argv[4]);
        struct stat sb;
        uint8_t *a = malloc(4u << 20), *b = malloc(4u << 20);
        if (lf < 0 || fstat(lf, &sb) != 0 || !a || !b) return 2;
        rc = fs.ops->open_read(&fs, argv[2], &fh);
        for (i = 0; rc == 0 && i < n; i++) {
            uint64_t off = sb.st_size ? ((uint64_t)arc4random() << 20 ^ arc4random()) % (uint64_t)sb.st_size : 0;
            size_t len = 1 + arc4random_uniform(4u << 20);
            long long got = fs.ops->pread(&fs, fh, a, len, off);
            ssize_t want = pread(lf, b, len, (off_t)off);
            if (got < 0) {
                rc = (int)got;
                break;
            }
            /* a short read is allowed; whatever came must match */
            if (got > want || memcmp(a, b, (size_t)got) != 0) {
                printf("MISMATCH at %llu len %zu got %lld want %zd\n", (unsigned long long)off, len, got, want);
                rc = XE_IO;
                break;
            }
        }
        if (rc == 0) fs.ops->close(&fs, fh);
        printf("range reads %d ok\n", rc == 0 ? n : i);
        close(lf);
        free(a);
        free(b);
    } else if (strcmp(argv[1], "rm") == 0 && argc > 2) {
        copy_progress_t pr;
        memset(&pr, 0, sizeof pr);
        rc = copy_remove_tree(&fs, argv[2], &pr);
    } else if (strcmp(argv[1], "mkdir") == 0 && argc > 2) {
        rc = fs.ops->mkdir(&fs, argv[2]);
    } else if (strcmp(argv[1], "mv") == 0 && argc > 3) {
        rc = fs.ops->rename(&fs, argv[2], argv[3], argc > 4);
    } else if (strcmp(argv[1], "stat") == 0 && argc > 2) {
        xstat_t st;
        rc = fs.ops->stat(&fs, argv[2], &st);
        if (rc == 0) printf("kind %d size %llu mtime %llu\n", (int)st.kind, (unsigned long long)st.size,
                            (unsigned long long)st.mtime);
    } else {
        fprintf(stderr, "bad command\n");
        rc = XE_BAD_REQUEST;
    }
    sftpfs_close(&fs);
    free(key);
    printf("result %s\n", rc == 0 ? "ok" : smbp_err_token(rc));
    return rc == 0 ? 0 : 1;
}
