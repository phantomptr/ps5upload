/* Host self-test for install_wait.h: the wait for the installer daemon's answer to an install
 * request. The daemon is the other end of a socket pair, and what it does is driven by the wait's
 * own ticks, so nothing here depends on how fast the machine is: an answer that comes only at the
 * third tick proves the wait kept ticking (the install lock is renewed there), and a Stop at the
 * second proves it ends the wait at once instead of after the whole of it.
 *
 * Before, the wait was one read as long as the setting (120 to 600 s): the lock ran out under it,
 * and a Stop was not seen until it was over. */
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "install_wait.h"

static int g_fail;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            g_fail++;                                                    \
        }                                                                \
    } while (0)

/* Long enough that a wait made in one piece is plainly not what happened; the cases that pass end
 * within a few slices. */
#define WAIT_MS 5000
#define SLICE_MS 10

typedef struct {
    int daemon;         /* the daemon's end of the pair */
    int ticks;          /* how often the wait ticked (each one renews the install lock) */
    int answer_at;      /* the daemon answers at this tick (0: never) */
    const char *answer; /* with this */
    int stop_at;        /* the job is stopped at this tick (0: never) */
    int close_at;       /* the daemon goes away at this tick (0: never) */
} wait_t;

static int tick(void *arg) {
    wait_t *w = arg;
    w->ticks++;
    if (w->answer_at && w->ticks == w->answer_at) (void)!write(w->daemon, w->answer, strlen(w->answer));
    if (w->close_at && w->ticks == w->close_at) {
        close(w->daemon);
        w->daemon = -1;
    }
    return w->stop_at && w->ticks >= w->stop_at;
}

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* One wait: the helper's end is sv[0], the daemon's sv[1]. */
static int run(wait_t *w, char *reply, size_t cap, long long wait_ms, long long *took) {
    int sv[2], rc;
    long long t0;
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) {
        CHECK(!"socketpair");
        return -99;
    }
    w->daemon = sv[1];
    t0 = now_ms();
    rc = install_wait_reply(sv[0], reply, cap, wait_ms, SLICE_MS, tick, w);
    if (took) *took = now_ms() - t0;
    close(sv[0]);
    if (w->daemon >= 0) close(w->daemon);
    return rc;
}

int main(void) {
    char reply[64];
    long long took = 0;

    /* The answer is there already: taken, with no tick at all. */
    {
        wait_t w = {0};
        int sv[2];
        CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
        CHECK(write(sv[1], "{\"ok\":true,\"job\":\"7-1\"}\n", 24) == 24);
        CHECK(install_wait_reply(sv[0], reply, sizeof reply, WAIT_MS, SLICE_MS, tick, &w) == INSTALL_WAIT_ANSWER);
        CHECK(!strcmp(reply, "{\"ok\":true,\"job\":\"7-1\"}") && w.ticks == 0);
        close(sv[0]);
        close(sv[1]);
    }

    /* Sony takes its time: the wait ticks while it lasts (the lock is renewed at each), and the
     * answer that comes at the third tick is the wait's. */
    {
        wait_t w = {.answer_at = 3, .answer = "{\"ok\":true,\"job\":\"7-2\"}\n"};
        CHECK(run(&w, reply, sizeof reply, WAIT_MS, &took) == INSTALL_WAIT_ANSWER);
        CHECK(!strcmp(reply, "{\"ok\":true,\"job\":\"7-2\"}"));
        CHECK(w.ticks == 3);
    }

    /* A Stop ends the wait at its next tick, not when the whole wait is over. */
    {
        wait_t w = {.stop_at = 2};
        memset(reply, 'x', sizeof reply);
        CHECK(run(&w, reply, sizeof reply, WAIT_MS, &took) == INSTALL_WAIT_STOPPED);
        CHECK(w.ticks == 2 && reply[0] == '\0');
        if (took >= WAIT_MS) fprintf(stderr, "  the stopped wait took %lld ms of %d\n", took, WAIT_MS);
        CHECK(took < WAIT_MS);
    }
    /* ... also when the daemon had answered half a line by then. */
    {
        wait_t w = {.answer_at = 1, .answer = "{\"ok\":tr", .stop_at = 3};
        CHECK(run(&w, reply, sizeof reply, WAIT_MS, &took) == INSTALL_WAIT_STOPPED);
        CHECK(w.ticks == 3 && reply[0] == '\0');
    }

    /* The daemon goes away with no answer: known at once, not at the end of the wait. */
    {
        wait_t w = {.close_at = 2};
        CHECK(run(&w, reply, sizeof reply, WAIT_MS, &took) == INSTALL_WAIT_NONE);
        CHECK(w.ticks == 2 && reply[0] == '\0' && took < WAIT_MS);
    }

    /* No answer in the whole wait: the wait is still only as long as it was asked to be, and it is
     * told apart from a daemon that went away. */
    {
        wait_t w = {0};
        CHECK(run(&w, reply, sizeof reply, 6 * SLICE_MS, &took) == INSTALL_WAIT_TIME_UP);
        CHECK(w.ticks >= 1 && reply[0] == '\0');
        CHECK(took >= 6 * SLICE_MS - 1);
    }

    /* A line in two pieces is one answer; what follows its newline is not part of it. */
    {
        wait_t w = {.answer_at = 2, .answer = "\"code\":2158166020}\nmore"};
        int sv[2];
        CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
        CHECK(write(sv[1], "{\"ok\":false,", 12) == 12);
        w.daemon = sv[1];
        CHECK(install_wait_reply(sv[0], reply, sizeof reply, WAIT_MS, SLICE_MS, tick, &w) == INSTALL_WAIT_ANSWER);
        CHECK(!strcmp(reply, "{\"ok\":false,\"code\":2158166020}") && w.ticks == 2);
        close(sv[0]);
        close(sv[1]);
    }

    /* An answer longer than the buffer is cut to it, terminated, never written past it. */
    {
        char small[9];
        wait_t w = {.answer_at = 1, .answer = "0123456789abcdef\n"};
        CHECK(run(&w, small, sizeof small, WAIT_MS, &took) == INSTALL_WAIT_ANSWER);
        CHECK(!strcmp(small, "01234567"));
        CHECK(install_wait_reply(-1, small, 1, WAIT_MS, SLICE_MS, tick, &w) == INSTALL_WAIT_NONE);
        CHECK(install_wait_reply(-1, NULL, 9, WAIT_MS, SLICE_MS, tick, &w) == INSTALL_WAIT_NONE);
    }

    /* No tick given: the wait is still made in slices and still ends when its time is up. */
    CHECK(run(&(wait_t){0}, reply, sizeof reply, 3 * SLICE_MS, &took) == INSTALL_WAIT_TIME_UP);
    {
        int sv[2];
        CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
        CHECK(install_wait_reply(sv[0], reply, sizeof reply, 3 * SLICE_MS, SLICE_MS, NULL, NULL) ==
              INSTALL_WAIT_TIME_UP);
        close(sv[0]);
        close(sv[1]);
    }

    /* The helper's log line about the wait: how it ended and after how long, each way of ending
     * in its own words, bounded. */
    {
        char line[200], small[24];
        static const int ends[] = {INSTALL_WAIT_ANSWER, INSTALL_WAIT_STOPPED, INSTALL_WAIT_TIME_UP, INSTALL_WAIT_NONE};
        size_t i, j;
        for (i = 0; i < sizeof ends / sizeof ends[0]; i++) {
            for (j = 0; j < i; j++) CHECK(strcmp(install_wait_text(ends[i]), install_wait_text(ends[j])) != 0);
            install_wait_line(line, sizeof line, ends[i], 4321, 300);
            CHECK(strstr(line, install_wait_text(ends[i])) && strstr(line, "after 4.3 s of 300 s"));
            CHECK(strlen(line) < sizeof line - 1);
        }
        install_wait_line(line, sizeof line, INSTALL_WAIT_TIME_UP, 600000, 600);
        CHECK(!strcmp(line, "[pkg] the wait for the installer's answer to an install: no answer, the wait is over, "
                            "after 600.0 s of 600 s"));
        install_wait_line(line, sizeof line, INSTALL_WAIT_STOPPED, -5, 120);
        CHECK(strstr(line, "stopped by the job's Stop, after 0.0 s of 120 s"));
        memset(small, 'x', sizeof small);
        install_wait_line(small, sizeof small, INSTALL_WAIT_ANSWER, 1000, 120);
        CHECK(strlen(small) == sizeof small - 1); /* cut to its buffer, terminated */
        install_wait_line(NULL, 9, INSTALL_WAIT_ANSWER, 0, 0);
    }

    if (g_fail) {
        fprintf(stderr, "install wait self-test: %d check(s) FAILED\n", g_fail);
        return 1;
    }
    puts("install wait self-test passed");
    return 0;
}
