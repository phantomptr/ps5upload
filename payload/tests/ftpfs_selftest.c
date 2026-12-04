/* The FTP client (smb/ftpfs.c) against a fake server on 127.0.0.1: what it does with what a server
 * (or anyone on the path) sends. Host only; run under ASan/UBSan by the Makefile. */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "ftpfs.h"
#include "rfs.h"

static int failures;
#define CHECK(c, ...)                                            \
    do {                                                         \
        if (!(c)) {                                              \
            fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
            fprintf(stderr, __VA_ARGS__);                        \
            fprintf(stderr, "\n");                               \
            failures++;                                          \
        }                                                        \
    } while (0)

/* what ftpfs.c needs from the rest of the daemon */
void smbd_log(const char *fmt, ...) {
    (void)fmt;
}
void smbd_name_thread(void) {}
void rconn_clear(rconn_t *c) {
    memset(c->password, 0, sizeof c->password);
    memset(c->ssh_key, 0, sizeof c->ssh_key);
}

typedef struct {
    int lfd;
    int got_tls_hello; /* bytes after AUTH TLS that look like a TLS record (0x16) */
} srv_t;

static int rd_line(int fd, char *out, size_t cap) {
    size_t n = 0;
    for (;;) {
        char c;
        if (read(fd, &c, 1) != 1) return -1;
        if (c == '\n') break;
        if (n + 1 < cap) out[n++] = c;
    }
    out[n] = '\0';
    return 0;
}

/* 220, then "234" with an injected reply glued to it in the same write. */
static void *server(void *arg) {
    srv_t *s = arg;
    char line[256];
    int fd = accept(s->lfd, NULL, NULL);
    if (fd < 0) return NULL;
    (void)!write(fd, "220 hello\r\n", 11);
    if (rd_line(fd, line, sizeof line) == 0 && !strncmp(line, "AUTH TLS", 8)) {
        static const char r[] = "234 go ahead\r\n257 \"/injected\" is the home folder\r\n";
        unsigned char b;
        (void)!write(fd, r, sizeof r - 1);
        if (read(fd, &b, 1) == 1 && b == 0x16) s->got_tls_hello = 1;
    }
    close(fd);
    return NULL;
}

/* ---- a plain FTP server with no REST (#1073): a file read through to its end needs no restart ---- */

#define NR_SIZE (300u * 1024u + 77u)
static unsigned char nr_data[NR_SIZE];
static int nr_lfd;
static volatile int nr_rests; /* REST commands seen */

static void say(int fd, const char *fmt, ...) {
    char b[256];
    va_list ap;
    int n;
    va_start(ap, fmt);
    n = vsnprintf(b, sizeof b, fmt, ap);
    va_end(ap);
    if (n > 0) (void)!write(fd, b, (size_t)n);
}

static void *nr_session(void *arg) {
    int fd = (int)(intptr_t)arg, dl = -1;
    char line[512];
    say(fd, "220 no restart here\r\n");
    while (rd_line(fd, line, sizeof line) == 0) {
        size_t n = strlen(line);
        if (n && line[n - 1] == '\r') line[--n] = '\0';
        if (!strncmp(line, "USER", 4)) say(fd, "331 password\r\n");
        else if (!strncmp(line, "PASS", 4)) say(fd, "230 in\r\n");
        else if (!strncmp(line, "PWD", 3)) say(fd, "257 \"/\" home\r\n");
        else if (!strncmp(line, "SIZE /f.bin", 11)) say(fd, "213 %u\r\n", NR_SIZE);
        else if (!strncmp(line, "REST", 4)) {
            __sync_add_and_fetch(&nr_rests, 1);
            say(fd, "502 REST not implemented\r\n");
        } else if (!strncmp(line, "EPSV", 4)) {
            struct sockaddr_in a;
            socklen_t al = sizeof a;
            memset(&a, 0, sizeof a);
            a.sin_family = AF_INET;
            a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
            if (dl >= 0) close(dl);
            dl = socket(AF_INET, SOCK_STREAM, 0);
            if (dl < 0 || bind(dl, (struct sockaddr *)&a, sizeof a) != 0 || listen(dl, 1) != 0 ||
                getsockname(dl, (struct sockaddr *)&a, &al) != 0) {
                say(fd, "425 no\r\n");
                continue;
            }
            say(fd, "229 Entering Extended Passive Mode (|||%u|)\r\n", (unsigned)ntohs(a.sin_port));
        } else if (!strncmp(line, "RETR /f.bin", 11) && dl >= 0) {
            int d = accept(dl, NULL, NULL);
            say(fd, "150 here it comes\r\n");
            if (d >= 0) {
                (void)!write(d, nr_data, sizeof nr_data);
                close(d);
            }
            close(dl);
            dl = -1;
            say(fd, "226 sent\r\n");
        } else if (!strncmp(line, "QUIT", 4)) {
            say(fd, "221 bye\r\n");
            break;
        } else if (!strncmp(line, "TYPE", 4) || !strncmp(line, "OPTS", 4) || !strncmp(line, "NOOP", 4)) {
            say(fd, "200 ok\r\n");
        } else {
            say(fd, "502 not here\r\n");
        }
    }
    if (dl >= 0) close(dl);
    close(fd);
    return NULL;
}

static void *nr_accept(void *arg) {
    (void)arg;
    for (;;) {
        pthread_t t;
        int fd = accept(nr_lfd, NULL, NULL);
        if (fd < 0) return NULL;
        if (pthread_create(&t, NULL, nr_session, (void *)(intptr_t)fd) == 0) pthread_detach(t);
        else close(fd);
    }
}

static void no_rest_read_to_end(void) {
    struct sockaddr_in a;
    socklen_t al = sizeof a;
    pthread_t th;
    rconn_t c;
    xfs_t fs;
    char detail[200];
    rfs_cert_t cert;
    void *fh = NULL;
    static unsigned char got[NR_SIZE + 4096];
    uint64_t off = 0;
    unsigned i;
    int rc;
    for (i = 0; i < NR_SIZE; i++) nr_data[i] = (unsigned char)(i * 131u + (i >> 9));
    nr_lfd = socket(AF_INET, SOCK_STREAM, 0);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (nr_lfd < 0 || bind(nr_lfd, (struct sockaddr *)&a, sizeof a) != 0 || listen(nr_lfd, 8) != 0 ||
        getsockname(nr_lfd, (struct sockaddr *)&a, &al) != 0) {
        CHECK(0, "no listening socket for the no-REST server");
        return;
    }
    pthread_create(&th, NULL, nr_accept, NULL);
    pthread_detach(th);
    memset(&c, 0, sizeof c);
    c.proto = RP_FTP;
    snprintf(c.host, sizeof c.host, "127.0.0.1");
    c.port = ntohs(a.sin_port);
    snprintf(c.user, sizeof c.user, "alice");
    snprintf(c.password, sizeof c.password, "secret");
    c.timeout_s = 5;
    memset(&fs, 0, sizeof fs);
    rc = ftpfs_open(&fs, &c, detail, sizeof detail, &cert);
    CHECK(rc == 0, "the no-REST server opens (rc %d: %s)", rc, detail);
    if (rc != 0) return;
    rc = fs.ops->open_read(&fs, "/f.bin", &fh);
    CHECK(rc == 0 && fh, "the file opens (rc %d)", rc);
    /* a copy's reads: one after another, until one finds the end (answers 0) */
    for (;;) {
        long long k = rc == 0 ? fs.ops->pread(&fs, fh, got + off, 64 * 1024, off) : -1;
        if (k <= 0) {
            CHECK(k == 0, "the read at the end answers 0, not an error (%lld at %llu)", k, (unsigned long long)off);
            break;
        }
        off += (uint64_t)k;
        if (off > NR_SIZE) break;
    }
    CHECK(off == NR_SIZE && !memcmp(got, nr_data, NR_SIZE), "the whole file came through (%llu bytes)",
          (unsigned long long)off);
    CHECK(nr_rests == 0, "no REST was sent for reads in order (%d)", nr_rests);
    /* a read from the middle still needs REST, and this server's refusal is still said */
    if (fh) CHECK(fs.ops->pread(&fs, fh, got, 1000, 5000) == XE_NOT_SUPPORTED, "a read from the middle is refused");
    if (fh) fs.ops->close(&fs, fh);
    ftpfs_close(&fs);
    close(nr_lfd);
}

int main(void) {
    srv_t s;
    struct sockaddr_in a;
    socklen_t al = sizeof a;
    pthread_t th;
    rconn_t c;
    xfs_t fs;
    char detail[200];
    rfs_cert_t cert;
    int rc;
    signal(SIGPIPE, SIG_IGN);
    memset(&s, 0, sizeof s);
    s.lfd = socket(AF_INET, SOCK_STREAM, 0);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (s.lfd < 0 || bind(s.lfd, (struct sockaddr *)&a, sizeof a) != 0 || listen(s.lfd, 1) != 0 ||
        getsockname(s.lfd, (struct sockaddr *)&a, &al) != 0) {
        fprintf(stderr, "ftpfs_selftest: no listening socket\n");
        return 1;
    }
    pthread_create(&th, NULL, server, &s);
    memset(&c, 0, sizeof c);
    c.proto = RP_FTPS;
    snprintf(c.host, sizeof c.host, "127.0.0.1");
    c.port = ntohs(a.sin_port);
    snprintf(c.user, sizeof c.user, "alice");
    snprintf(c.password, sizeof c.password, "secret");
    snprintf(c.host_key, sizeof c.host_key, "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    c.timeout_s = 3;
    memset(&fs, 0, sizeof fs);
    rc = ftpfs_open(&fs, &c, detail, sizeof detail, &cert);
    if (rc == 0) ftpfs_close(&fs);
    pthread_join(th, NULL);
    close(s.lfd);
    CHECK(rc == XE_TLS && strstr(detail, "AUTH TLS"), "plaintext after 234 refused before TLS (rc %d: %s)", rc, detail);
    CHECK(!s.got_tls_hello, "no TLS handshake was started over the injected bytes");
    no_rest_read_to_end();
    if (failures) {
        fprintf(stderr, "ftpfs_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("ftpfs_selftest: explicit FTPS refuses plaintext glued to the 234 reply; a server with no REST reads to the end\n");
    return 0;
}
