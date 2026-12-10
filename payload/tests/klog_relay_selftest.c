/* Host test for klog_relay.c: ANSI codes are stripped even when split between reads, the relay is
 * used only when our own /dev/klog read got nothing and a log server answers, and the relay
 * gathers a server's lines (stripped) for the next read to drain. */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "klog_relay.h"

static int fails;
#define CHECK(cond)                                                    \
    do {                                                               \
        if (!(cond)) {                                                 \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);    \
            fails++;                                                   \
        }                                                              \
    } while (0)

static void strip_whole_and_split(void) {
    klog_ansi_t st = {0};
    char a[] = "\x1b[32m[PASS]\x1b[0m booted\n";
    size_t n = klog_ansi_strip(&st, a, strlen(a));
    CHECK(n == strlen("[PASS] booted\n"));
    CHECK(memcmp(a, "[PASS] booted\n", n) == 0);

    /* A sequence cut in the middle of its parameters. */
    klog_ansi_t s2 = {0};
    char p1[] = "ok \x1b[1;3";
    char p2[] = "1mred\x1b";
    char p3[] = "[0m done";
    char out[64];
    size_t w = 0;
    size_t k = klog_ansi_strip(&s2, p1, strlen(p1));
    memcpy(out + w, p1, k), w += k;
    k = klog_ansi_strip(&s2, p2, strlen(p2));
    memcpy(out + w, p2, k), w += k;
    k = klog_ansi_strip(&s2, p3, strlen(p3));
    memcpy(out + w, p3, k), w += k;
    out[w] = 0;
    CHECK(strcmp(out, "ok red done") == 0);
}

static void decision(void) {
    CHECK(klog_use_relay(1, 0, 1) == 1);  /* held elsewhere, a server answers */
    CHECK(klog_use_relay(0, 0, 1) == 1);  /* opened, nothing read, a server answers */
    CHECK(klog_use_relay(0, 40, 1) == 0); /* our own read had lines */
    CHECK(klog_use_relay(1, 0, 0) == 0);  /* no server: the open error stands */
    CHECK(klog_use_relay(0, 0, 0) == 0);
}

/* A log server: accepts one client and sends coloured lines. */
static int g_listen;
static void *server(void *arg) {
    (void)arg;
    int c = accept(g_listen, NULL, NULL);
    if (c < 0) return NULL;
    const char *line = "\x1b[33m[WARN]\x1b[0m fan target set\n";
    (void)send(c, line, strlen(line), 0);
    /* Keep the connection until the client is done. */
    char b[8];
    (void)recv(c, b, sizeof(b), 0);
    close(c);
    return NULL;
}

static void relay_end_to_end(void) {
    g_listen = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    CHECK(bind(g_listen, (struct sockaddr *)&sa, sizeof(sa)) == 0);
    socklen_t sl = sizeof(sa);
    CHECK(getsockname(g_listen, (struct sockaddr *)&sa, &sl) == 0);
    CHECK(listen(g_listen, 4) == 0);
    klog_relay_set_port(ntohs(sa.sin_port));
    pthread_t t;
    pthread_create(&t, NULL, server, NULL);

    CHECK(klog_relay_available() == 1);
    char buf[256];
    size_t got = 0;
    /* Wait for the line, however slow the machine (no fixed sleep decides the result). */
    for (int i = 0; i < 300 && got < strlen("[WARN] fan target set\n"); i++) {
        got += klog_relay_drain(buf + got, sizeof(buf) - 1 - got, 100);
    }
    buf[got] = 0;
    CHECK(strcmp(buf, "[WARN] fan target set\n") == 0);
    /* Drained: nothing new. */
    CHECK(klog_relay_drain(buf, sizeof(buf), 0) == 0);
    close(g_listen);
}

int main(void) {
    strip_whole_and_split();
    decision();
    relay_end_to_end();
    if (fails) {
        printf("klog_relay selftest: %d failure(s)\n", fails);
        return 1;
    }
    printf("klog_relay selftest: ok\n");
    return 0;
}
