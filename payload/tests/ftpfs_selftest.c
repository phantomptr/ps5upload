/* The FTP client (smb/ftpfs.c) against a fake server on 127.0.0.1: what it does with what a server
 * (or anyone on the path) sends. Host only; run under ASan/UBSan by the Makefile. */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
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
    if (failures) {
        fprintf(stderr, "ftpfs_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("ftpfs_selftest: explicit FTPS refuses plaintext glued to the 234 reply\n");
    return 0;
}
