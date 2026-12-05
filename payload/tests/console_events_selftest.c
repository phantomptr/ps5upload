/* Host self-test of the console journal (payload/src/console_events.c, built as it is): "since N"
 * resume, the gap signal (ring overrun, another boot, a seq from the future), kind filters,
 * progress coalescing, waiting and its cap, a reply that does not hold everything, and the JSON the
 * engine reads (fixtures with CEV_FIXTURE_DIR, like lease_selftest.c). */
#include "console_events.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static int g_fail;
#define CHECK(c)                                                                                                        \
    do {                                                                                                                \
        if (!(c)) {                                                                                                     \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);                                                \
            g_fail = 1;                                                                                                 \
        }                                                                                                               \
    } while (0)

static char g_out[CEV_REPLY_MAX];

static int count(const char *s, const char *what) {
    int n = 0;
    while ((s = strstr(s, what)) != NULL) {
        n++;
        s += strlen(what);
    }
    return n;
}

static uint64_t seq_of(const char *s) {
    const char *p = strstr(s, "\"seq\":");
    return p ? strtoull(p + 6, NULL, 10) : 0;
}

static void fixture(const char *name, const char *json) {
    const char *dir = getenv("CEV_FIXTURE_DIR");
    char path[512];
    FILE *f;
    if (!dir) return;
    snprintf(path, sizeof path, "%s/%s.json", dir, name);
    if (!(f = fopen(path, "w"))) {
        g_fail = 1;
        return;
    }
    fputs(json, f);
    fclose(f);
}

static void test_resume_and_gap(void) {
    uint64_t start;
    int i;
    cev_reset(1000, 77);
    /* since 0: where to begin, no events */
    CHECK(cev_since(0, 0, 0, NULL, 0, g_out, sizeof g_out) > 0);
    start = seq_of(g_out);
    CHECK(start == 1000 && strstr(g_out, "\"gap\":false") && strstr(g_out, "\"boot\":77"));
    cev_emit("task.started", "\"id\":\"ab\",\"kind\":\"copy\",\"name\":\"x\",\"surface\":\"minion\",\"device\":\"console\"");
    cev_emit("lease.taken", "\"id\":5,\"key\":\"path:/data/x\"");
    cev_emit("task.ended", "\"id\":\"ab\",\"state\":\"done\"");
    CHECK(cev_since(start, 77, 0, NULL, 0, g_out, sizeof g_out) > 0);
    CHECK(count(g_out, "\"at\":") == 3 && seq_of(g_out) == 1003 && strstr(g_out, "\"gap\":false"));
    fixture("events_resume", g_out);
    /* resume from the middle */
    CHECK(cev_since(1001, 77, 0, NULL, 0, g_out, sizeof g_out) > 0 && count(g_out, "\"at\":") == 2);
    /* a filter */
    {
        const char *k[] = { "lease." };
        CHECK(cev_since(start, 77, 0, k, 1, g_out, sizeof g_out) > 0 && count(g_out, "\"at\":") == 1 &&
              strstr(g_out, "lease.taken"));
    }
    /* another boot: gap */
    CHECK(cev_since(1001, 76, 0, NULL, 0, g_out, sizeof g_out) > 0 && strstr(g_out, "\"gap\":true") &&
          count(g_out, "\"at\":") == 0);
    fixture("events_gap", g_out);
    /* a seq from the future: gap */
    CHECK(cev_since(5000, 77, 0, NULL, 0, g_out, sizeof g_out) > 0 && strstr(g_out, "\"gap\":true"));
    /* the ring moved past it */
    for (i = 0; i < CEV_RING + 10; i++) cev_emit("queue.changed", "");
    CHECK(cev_since(1001, 77, 0, NULL, 0, g_out, sizeof g_out) > 0 && strstr(g_out, "\"gap\":true"));
    /* the oldest still held is not a gap */
    {
        uint64_t s = cev_seq() - CEV_RING;
        CHECK(cev_since(s, 77, 0, NULL, 0, g_out, sizeof g_out) > 0 && strstr(g_out, "\"gap\":false") &&
              count(g_out, "\"at\":") == CEV_RING);
    }
}

static void test_coalesce(void) {
    uint64_t s;
    int i;
    cev_reset(1, 9);
    s = cev_seq();
    for (i = 0; i < 50; i++) {
        char d[96];
        snprintf(d, sizeof d, "\"id\":\"job1\",\"bytes_done\":%d,\"bytes_total\":100", i);
        cev_emit("task.progress", d);
    }
    cev_emit("task.progress", "\"id\":\"job2\",\"bytes_done\":1");
    CHECK(cev_since(s, 9, 0, NULL, 0, g_out, sizeof g_out) > 0);
    CHECK(count(g_out, "task.progress") == 2 && strstr(g_out, "\"bytes_done\":49") && !strstr(g_out, "\"bytes_done\":48,"));
    CHECK(strstr(g_out, "\"gap\":false"));
}

static void test_titles(void) {
    uint64_t r0, s;
    cev_reset(100, 1);
    r0 = cev_titles_rev();
    s = cev_seq();
    cev_titles_changed("PPSA01234", "installed");
    CHECK(cev_titles_rev() == r0 + 1);
    CHECK(cev_since(s, 1, 0, NULL, 0, g_out, sizeof g_out) > 0 && strstr(g_out, "\"title_id\":\"PPSA01234\"") &&
          strstr(g_out, "\"what\":\"installed\""));
    fixture("events_titles", g_out);
}

/* Minion's titles_rev (console_tasks.c) moves with every titles.changed (13.1.0 integration). */
static int g_titles_hooked;
static void titles_hook(void) { g_titles_hooked++; }

static void test_titles_hook(void) {
    cev_set_titles_hook(titles_hook);
    cev_titles_changed("PPSA01234", "unregistered");
    cev_titles_changed("", "registered");
    CHECK(g_titles_hooked == 2);
    cev_set_titles_hook(NULL);
    cev_titles_changed("PPSA01234", "installed");
    CHECK(g_titles_hooked == 2);
}

static void *later(void *arg) {
    (void)arg;
    usleep(300000);
    cev_emit("install.started", "\"title_id\":\"PPSA1\"");
    return NULL;
}

static int g_ticks;
static void tick(void) { __atomic_add_fetch(&g_ticks, 1, __ATOMIC_SEQ_CST); }

static void *idle_waiter(void *arg) {
    static char out[4096];
    (void)arg;
    (void)cev_since(cev_seq(), cev_boot(), 1500, NULL, 0, out, sizeof out);
    return NULL;
}

static void test_wait(void) {
    pthread_t t, w[CEV_WAITERS_MAX];
    struct timespec a, b;
    long ms;
    int i;
    cev_reset(10, 2);
    cev_set_tick(tick);
    pthread_create(&t, NULL, later, NULL);
    clock_gettime(CLOCK_MONOTONIC, &a);
    CHECK(cev_since(10, 2, 5000, NULL, 0, g_out, sizeof g_out) > 0);
    clock_gettime(CLOCK_MONOTONIC, &b);
    pthread_join(t, NULL);
    ms = (b.tv_sec - a.tv_sec) * 1000 + (b.tv_nsec - a.tv_nsec) / 1000000;
    CHECK(strstr(g_out, "install.started") && ms >= 250 && ms < 3000);
    /* nothing comes: it answers after the wait, empty, and ticked meanwhile */
    g_ticks = 0;
    CHECK(cev_since(cev_seq(), 2, 1200, NULL, 0, g_out, sizeof g_out) > 0 && count(g_out, "\"at\":") == 0);
    CHECK(g_ticks >= 1);
    /* the cap: with CEV_WAITERS_MAX waiting, one more answers at once */
    for (i = 0; i < CEV_WAITERS_MAX; i++) pthread_create(&w[i], NULL, idle_waiter, NULL);
    usleep(200000);
    clock_gettime(CLOCK_MONOTONIC, &a);
    CHECK(cev_since(cev_seq(), 2, 5000, NULL, 0, g_out, sizeof g_out) > 0);
    clock_gettime(CLOCK_MONOTONIC, &b);
    ms = (b.tv_sec - a.tv_sec) * 1000 + (b.tv_nsec - a.tv_nsec) / 1000000;
    CHECK(ms < 200);
    for (i = 0; i < CEV_WAITERS_MAX; i++) pthread_join(w[i], NULL);
    cev_set_tick(NULL);
}

static void test_small_reply(void) {
    char small[700];
    uint64_t s, next;
    int i;
    cev_reset(1, 3);
    s = cev_seq();
    for (i = 0; i < 20; i++) cev_emit("lease.taken", "\"id\":1,\"key\":\"path:/data/some/long/folder/name\"");
    CHECK(cev_since(s, 3, 0, NULL, 0, small, sizeof small) > 0);
    next = seq_of(small);
    CHECK(next > s && next < cev_seq() && strstr(small, "\"gap\":false"));
    /* the rest comes with the next call, no gap */
    CHECK(cev_since(next, 3, 0, NULL, 0, g_out, sizeof g_out) > 0 && strstr(g_out, "\"gap\":false") &&
          (uint64_t)count(g_out, "\"at\":") == cev_seq() - next);
    /* the method's JSON body */
    CHECK(cev_call("{\"since\":2,\"boot\":3,\"kinds\":[\"lease.\"]}", 39, g_out, sizeof g_out) > 0 &&
          count(g_out, "\"at\":") == 19);
}

int main(void) {
    test_resume_and_gap();
    test_coalesce();
    test_titles();
    test_titles_hook();
    test_wait();
    test_small_reply();
    if (g_fail) return 1;
    printf("console events selftest: ok\n");
    return 0;
}
