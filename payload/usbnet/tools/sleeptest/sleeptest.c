/* SPDX-License-Identifier: GPL-3.0-or-later
 * Diagnostic payload: how long the console's short sleeps really take (#986). Times 2000 calls each
 * of usleep, nanosleep, sched_yield and poll on an idle pipe, on the main thread and on a thread made
 * the way the USB adapter's receive thread is (vendor.c: default attributes, 1 MiB stack), and writes
 * the results to /data/usbnet-sleep-test.txt. It touches nothing else. Build: make (needs the SDK). */
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define RUNS 2000
#define OUT_PATH "/data/usbnet-sleep-test.txt"

enum { T_US50, T_US1, T_US0, T_US200, T_US1000, T_NS50, T_YIELD, T_POLL0, T_POLL1, T_COUNT };
static const char *const g_names[T_COUNT] = {"usleep(50)", "usleep(1)", "usleep(0)", "usleep(200)", "usleep(1000)",
    "nanosleep(50us)", "sched_yield()", "poll(pipe, 0ms)", "poll(pipe, 1ms)"};

static int64_t g_samples[RUNS];
static int g_pipe[2];
static FILE *g_out;

static int64_t now_ns(void)
{
    struct timespec ts;

    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

static void call(int kind)
{
    struct timespec ns = {0, 50000};
    struct pollfd pfd = {g_pipe[0], POLLIN, 0};

    switch (kind) {
    case T_US50: usleep(50); break;
    case T_US1: usleep(1); break;
    case T_US0: usleep(0); break;
    case T_US200: usleep(200); break;
    case T_US1000: usleep(1000); break;
    case T_NS50: nanosleep(&ns, NULL); break;
    case T_YIELD: sched_yield(); break;
    case T_POLL0: poll(&pfd, 1, 0); break;
    case T_POLL1: poll(&pfd, 1, 1); break;
    }
}

static int cmp(const void *a, const void *b)
{
    int64_t x = *(const int64_t *)a, y = *(const int64_t *)b;

    return x < y ? -1 : x > y;
}

static void measure(const char *where)
{
    int kind, i;

    fprintf(g_out, "== %s ==\n%-18s %10s %10s %10s %10s %10s\n", where, "call", "min_us", "median_us", "p90_us", "max_us",
        "total_ms");
    for (kind = 0; kind < T_COUNT; kind++) {
        int64_t start = now_ns();

        for (i = 0; i < RUNS; i++) {
            int64_t t0 = now_ns();

            call(kind);
            g_samples[i] = now_ns() - t0;
        }
        start = now_ns() - start;
        qsort(g_samples, RUNS, sizeof g_samples[0], cmp);
        fprintf(g_out, "%-18s %10.1f %10.1f %10.1f %10.1f %10.1f\n", g_names[kind], g_samples[0] / 1000.0,
            g_samples[RUNS / 2] / 1000.0, g_samples[RUNS * 9 / 10] / 1000.0, g_samples[RUNS - 1] / 1000.0, start / 1e6);
        fflush(g_out);
    }
}

static void *thread_main(void *unused)
{
    (void)unused;
    measure("thread like the receive thread (default attrs, 1 MiB stack)");
    return NULL;
}

int main(void)
{
    pthread_attr_t attr;
    pthread_t th;
    struct timespec res;

    g_out = fopen(OUT_PATH, "w");
    if (!g_out) return 1;
    if (pipe(g_pipe) != 0) {
        fprintf(g_out, "pipe failed\n");
        fclose(g_out);
        return 1;
    }
    if (clock_getres(CLOCK_MONOTONIC, &res) == 0) fprintf(g_out, "CLOCK_MONOTONIC resolution: %ld ns\n", (long)res.tv_nsec);
    fprintf(g_out, "runs per call: %d\n", RUNS);
    measure("main thread");
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 1024 * 1024);
    if (pthread_create(&th, &attr, thread_main, NULL) == 0) pthread_join(th, NULL);
    else fprintf(g_out, "pthread_create failed\n");
    pthread_attr_destroy(&attr);
    fprintf(g_out, "done\n");
    close(g_pipe[0]);
    close(g_pipe[1]);
    fclose(g_out);
    return 0;
}
