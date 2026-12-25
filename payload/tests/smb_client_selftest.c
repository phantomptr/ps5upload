/* Host test for replacing an SMB daemon of another build (src/smb_client.c): while it still serves an
 * install that Sony reads it is left alone and the caller is told so; once the reading has stopped, or
 * nothing is served, it is asked to quit and this build's daemon is started, as before. Threads stand
 * in for the daemons and the ELF loader. Build: see the root Makefile test-payload. */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static int g_daemon_port, g_loader_port;
#define SMBD_PORT g_daemon_port
#define LOADER_PORT g_loader_port
#include "../src/smb_client.c"

unsigned char smbd_elf[4] = {0x7f, 'E', 'L', 'F'};
unsigned int smbd_elf_len = 4;

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

static int g_listen_loader;
static volatile int g_ours, g_quits, g_sent;
static const char *volatile g_jobs;

static int listen_on(int *port) {
    struct sockaddr_in a;
    socklen_t al = sizeof a;
    int one = 1, fd = socket(AF_INET, SOCK_STREAM, 0);
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons((uint16_t)*port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(fd, (struct sockaddr *)&a, sizeof a) != 0 || listen(fd, 8) != 0 ||
        getsockname(fd, (struct sockaddr *)&a, &al) != 0) {
        perror("listen");
        exit(1);
    }
    *port = ntohs(a.sin_port);
    return fd;
}

static void *daemon_main(void *arg) {
    int lfd = (int)(intptr_t)arg;
    for (;;) {
        char req[1024], rep[600];
        ssize_t n;
        int quit = 0, fd = accept(lfd, NULL, NULL);
        if (fd < 0) return NULL;
        n = recv(fd, req, sizeof req - 1, 0);
        req[n > 0 ? n : 0] = 0;
        if (strstr(req, "\"op\":\"ping\""))
            snprintf(rep, sizeof rep, "{\"ok\":true,\"elf\":\"%s\"}\n", g_ours ? smbc_elf_id() : "0123456789abcdef");
        else if (strstr(req, "\"op\":\"jobs\""))
            snprintf(rep, sizeof rep, "%s\n", g_jobs);
        else if ((quit = strstr(req, "\"op\":\"quit\"") != NULL))
            snprintf(rep, sizeof rep, "{\"ok\":true}\n");
        else
            snprintf(rep, sizeof rep, "{\"done\":\"%s\"}\n", g_ours ? "ours" : "theirs");
        if (quit) {
            g_quits++;
            close(lfd);
        }
        (void)!write(fd, rep, strlen(rep));
        close(fd);
        if (quit) return NULL;
    }
}

static void start_daemon(int ours) {
    pthread_t t;
    int fd = listen_on(&g_daemon_port);
    g_ours = ours;
    pthread_create(&t, NULL, daemon_main, (void *)(intptr_t)fd);
    pthread_detach(t);
}

static void *loader_main(void *arg) {
    (void)arg;
    for (;;) {
        char sink[64];
        int fd = accept(g_listen_loader, NULL, NULL);
        if (fd < 0) return NULL;
        while (read(fd, sink, sizeof sink) > 0) {}
        g_sent++;
        start_daemon(1);
        close(fd);
    }
}

/* One request from a helper that just started, meeting a daemon of another build that answers `jobs`. */
static int meet(const char *jobs, char *done, size_t cap, char *err, size_t err_cap) {
    char *r = NULL;
    int rc;
    g_jobs = jobs;
    g_checked = 0;
    g_quits = g_sent = 0;
    done[0] = 0;
    rc = smbc_request("\"op\":\"list\"", 11, 2000, 1, &r, err, err_cap);
    if (r) (void)sj_str(r, strlen(r), "done", done, cap);
    free(r);
    return rc;
}

#define SERVE(covered, requests, idle)                                                                       \
    "{\"jobs\":[{\"job\":\"ab\",\"state\":\"done\"},{\"id\":\"0011223344556677\",\"kind\":\"serve\","        \
    "\"state\":\"serving\",\"error\":\"\",\"name\":\"PPSA01234.pkg\",\"covered\":" covered ",\"total\":1000," \
    "\"requests\":" requests ",\"reconnects\":0,\"idle_s\":" idle ",\"waiting\":0,\"port\":5}]}"

int main(void) {
    char err[48], done[16];
    pthread_t t;
    g_listen_loader = listen_on(&g_loader_port);
    pthread_create(&t, NULL, loader_main, NULL);
    pthread_detach(t);
    start_daemon(0);

    CHECK(meet(SERVE("10", "4", "2"), done, sizeof done, err, sizeof err) == -1);
    CHECK(strcmp(err, "share_busy_installing") == 0);
    CHECK(g_quits == 0 && g_sent == 0);
    CHECK(meet(SERVE("999", "4", "299"), done, sizeof done, err, sizeof err) == -1);
    CHECK(g_quits == 0 && g_sent == 0);

    /* Sony stopped reading: replaced, and the request goes to this build's daemon. */
    CHECK(meet(SERVE("10", "4", "300"), done, sizeof done, err, sizeof err) == 0);
    CHECK(g_quits == 1 && g_sent == 1 && strcmp(done, "ours") == 0);

    /* Read to its end, never asked for, or nothing served: the same at once. */
    {
        static const char *const free_to_go[] = {SERVE("1000", "4", "1"), SERVE("0", "0", "1"), "{\"jobs\":[]}"};
        size_t i;
        for (i = 0; i < sizeof free_to_go / sizeof free_to_go[0]; i++) {
            char *r = NULL;
            CHECK(exchange("\"op\":\"quit\"", 11, 2000, &r) == 0);
            free(r);
            usleep(100 * 1000);
            start_daemon(0);
            CHECK(meet(free_to_go[i], done, sizeof done, err, sizeof err) == 0);
            CHECK(g_quits == 1 && g_sent == 1 && strcmp(done, "ours") == 0);
        }
    }
    (void)unlink(SMBD_KEY_PATH);
    (void)rmdir(SMBD_DIR);
    if (failures) {
        fprintf(stderr, "smb_client_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("smb_client_selftest: ok\n");
    return 0;
}
