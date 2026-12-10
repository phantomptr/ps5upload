/* Host test for life_port.h's decisions: a port that cannot be taken is logged at most once per
 * LIFE_PORT_LOG_EVERY_MS while it is tried again, and an accept that finds no connection after poll
 * said one waits a little (never spins) without counting as a failing listener. */
#include <stdio.h>

#include "life_port.h"

static int fails;
#define CHECK(cond)                                                    \
    do {                                                               \
        if (!(cond)) {                                                 \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);    \
            fails++;                                                   \
        }                                                              \
    } while (0)

static void log_rate(void) {
    long long last = 0;
    CHECK(life_port_log_due(1000, &last) == 1); /* the first failure is logged */
    CHECK(last == 1000);
    int lines = 0;
    /* An hour of retries every LIFE_PORT_RETRY_MS. */
    for (long long t = 1000 + LIFE_PORT_RETRY_MS; t <= 1000 + 3600 * 1000; t += LIFE_PORT_RETRY_MS)
        lines += life_port_log_due(t, &last);
    CHECK(lines == 3600 * 1000 / LIFE_PORT_LOG_EVERY_MS);
    /* A clock at 0 still counts as "logged once". */
    long long z = 0;
    CHECK(life_port_log_due(0, &z) == 1 && z != 0);
    CHECK(life_port_log_due(LIFE_PORT_LOG_EVERY_MS - 1, &z) == 0);
}

static void accept_backoff(void) {
    int failing = -1;
    CHECK(life_port_accept_backoff_ms(EAGAIN, &failing) == LIFE_PORT_EMPTY_ACCEPT_MS && failing == 0);
    CHECK(life_port_accept_backoff_ms(EWOULDBLOCK, &failing) > 0 && failing == 0);
    CHECK(life_port_accept_backoff_ms(ECONNABORTED, &failing) > 0 && failing == 0);
    CHECK(life_port_accept_backoff_ms(EINTR, &failing) == 0 && failing == 0);
    CHECK(life_port_accept_backoff_ms(EMFILE, &failing) > 0 && failing == 1);
    CHECK(life_port_accept_backoff_ms(EBADF, &failing) > 0 && failing == 1);
}

int main(void) {
    log_rate();
    accept_backoff();
    if (fails) {
        printf("life_port selftest: %d failure(s)\n", fails);
        return 1;
    }
    printf("life_port selftest: ok\n");
    return 0;
}
