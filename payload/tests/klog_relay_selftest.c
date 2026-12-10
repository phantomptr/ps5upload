/* Host test for klog_relay.c: ANSI codes are stripped even when split between reads, the relay is
 * used only when our own /dev/klog read got nothing and a log server answers (the server is not
 * even asked when our read had bytes), the relay gathers a server's lines (stripped) for the next
 * read to drain, a working /dev/klog read throws the relay's gathered lines away, and after a wake
 * from rest the old connection is not trusted and the reader connects again. */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <stdatomic.h>
#include <sys/socket.h>
#include <unistd.h>

#include "klog_relay.h"

/* power_phase.c's wake count, moved by the test. */
static atomic_uint g_fake_wakes;
unsigned power_phase_wakes(void) { return atomic_load(&g_fake_wakes); }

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

static int g_up_calls;
static int up_yes(void) {
    g_up_calls++;
    return 1;
}
static int up_no(void) {
    g_up_calls++;
    return 0;
}

static void decision(void) {
    CHECK(klog_use_relay(1, 0, up_yes) == 1);  /* held elsewhere, a server answers */
    CHECK(klog_use_relay(0, 0, up_yes) == 1);  /* opened, nothing read, a server answers */
    CHECK(klog_use_relay(1, 0, up_no) == 0);   /* no server: the open error stands */
    CHECK(klog_use_relay(0, 0, up_no) == 0);
    CHECK(g_up_calls == 4);
    /* Our own read had lines: the server is never asked (no connect, no reader started). */
    g_up_calls = 0;
    CHECK(klog_use_relay(0, 40, up_yes) == 0);
    CHECK(klog_use_relay(0, 1, up_no) == 0);
    CHECK(g_up_calls == 0);
    CHECK(klog_use_relay(0, 0, NULL) == 0);
}

/* A log server: two connections in turn (the second after the client let the first go), one
 * coloured line on each. */
static int g_listen;
static atomic_int g_accepted;
static void *server(void *arg) {
    (void)arg;
    const char *lines[2] = {"\x1b[33m[WARN]\x1b[0m fan target set\n", "\x1b[32m[INFO]\x1b[0m woke\n"};
    for (int i = 0; i < 2; i++) {
        int c = accept(g_listen, NULL, NULL);
        if (c < 0) return NULL;
        atomic_fetch_add(&g_accepted, 1);
        (void)send(c, lines[i], strlen(lines[i]), 0);
        /* Keep the connection until the client lets it go. */
        char b[8];
        while (recv(c, b, sizeof(b), 0) > 0) {
        }
        close(c);
    }
    return NULL;
}

/* Drain until `want` arrived, however slow the machine (no fixed sleep decides the result). */
static int drain_until(const char *want) {
    char buf[256];
    size_t got = 0;
    for (int i = 0; i < 600 && got < strlen(want); i++) {
        got += klog_relay_drain(buf + got, sizeof(buf) - 1 - got, 100);
    }
    buf[got] = 0;
    return strcmp(buf, want) == 0;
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

    /* A working /dev/klog read: ours, nothing connected or started. */
    char mine[16] = "kernel line\n";
    CHECK(klog_read_result(0, 12, mine, sizeof(mine)) == 12);
    CHECK(atomic_load(&g_accepted) == 0);

    CHECK(klog_relay_available() == 1);
    CHECK(drain_until("[WARN] fan target set\n"));
    /* Drained: nothing new. */
    char buf[256];
    CHECK(klog_relay_drain(buf, sizeof(buf), 0) == 0);

    /* The console woke: the connection from before is not trusted (unless the reader already
     * made a new one), and the reader connects again and reads the new line. */
    atomic_store(&g_fake_wakes, 1);
    CHECK(klog_relay_available() == 0 || atomic_load(&g_accepted) >= 2);
    for (int i = 0; i < 600 && klog_relay_pending() < strlen("[INFO] woke\n"); i++) usleep(50 * 1000);
    CHECK(atomic_load(&g_accepted) == 2);
    CHECK(klog_relay_available() == 1);
    CHECK(klog_relay_pending() == strlen("[INFO] woke\n"));

    /* Our own read worked again: the relay's lines are thrown away, never served later. */
    CHECK(klog_read_result(0, 12, mine, sizeof(mine)) == 12);
    CHECK(klog_relay_pending() == 0);
    CHECK(klog_relay_drain(buf, sizeof(buf), 0) == 0);

    /* Our read had nothing: the relay answers (nothing new yet). */
    CHECK(klog_read_result(0, 0, buf, sizeof(buf)) == 0);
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
