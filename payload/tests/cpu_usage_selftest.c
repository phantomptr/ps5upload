/* Host test for cpu_usage.c with a fake kernel: the idle threads are found by name once, each CPU's
 * busy share is 1 - (idle run time / window), the getter is never told the array holds more than
 * it does, a first read that finds no idle thread switches the method off for good (no more
 * getter calls), a later failure costs only that read, and a second reader is turned away. */
#include <stdio.h>
#include <string.h>
#include "../src/cpu_usage.c"

static int fails;
#define CHECK(cond)                                                    \
    do {                                                               \
        if (!(cond)) {                                                 \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);    \
            fails++;                                                   \
        }                                                              \
    } while (0)

#define FAKE_THREADS 40

typedef struct {
    int64_t now_us;
    int samples, names, sleeps;
    int sample_rc;          /* what sample() answers */
    int bad_cap;            /* sample() was told a capacity other than CPUU_MAX_THREADS */
    int report_count;       /* if > 0, the count sample() claims (may exceed the cap) */
    int idle_cpus;          /* how many of the threads are idle threads (CPUs 0..idle_cpus-1) */
    int busy_pct[CPUU_CPUS]; /* how busy each CPU is during a sleep */
    uint64_t idle_us[CPUU_CPUS];
    uint32_t tid_base;
    int name_rc;            /* if nonzero, what every thread_name() answers (CPUU_NAME_FAULT: it faulted) */
} fake_t;

static uint32_t fake_idle_tid(const fake_t *f, int cpu) { return f->tid_base + 100u + (uint32_t)cpu; }

static int fake_sample(void *ctx, cpuu_thread_time_t *out, int cap, int *count) {
    fake_t *f = ctx;
    f->samples++;
    if (cap != CPUU_MAX_THREADS) f->bad_cap = 1;
    if (f->sample_rc) return f->sample_rc;
    int n = 0;
    for (int i = 0; i < FAKE_THREADS - CPUU_CPUS; i++, n++) {
        out[n].tid = 5000u + (uint32_t)i; /* ordinary threads */
        out[n].user_sec = 12;
        out[n].user_usec = 345;
    }
    for (int cpu = 0; cpu < f->idle_cpus; cpu++, n++) {
        out[n].tid = fake_idle_tid(f, cpu);
        uint64_t us = f->idle_us[cpu];
        /* split across user and system to check both are counted */
        out[n].sys_sec = (int64_t)(us / 2 / 1000000u);
        out[n].sys_usec = (int64_t)(us / 2 % 1000000u);
        uint64_t rest = us - us / 2;
        out[n].user_sec = (int64_t)(rest / 1000000u);
        out[n].user_usec = (int64_t)(rest % 1000000u);
    }
    *count = f->report_count > 0 ? f->report_count : n;
    return 0;
}

static int fake_name(void *ctx, uint32_t tid, char *name) {
    fake_t *f = ctx;
    f->names++;
    if (f->name_rc) return f->name_rc;
    for (int cpu = 0; cpu < f->idle_cpus; cpu++) {
        if (tid == fake_idle_tid(f, cpu)) {
            snprintf(name, CPUU_NAME_BYTES, "SceIdleCpu%d", cpu);
            return 0;
        }
    }
    if (tid == 5000u) return -1; /* a thread whose name cannot be read */
    snprintf(name, CPUU_NAME_BYTES, "SceWorker%u", (unsigned)tid);
    return 0;
}

static int64_t fake_now(void *ctx) { return ((fake_t *)ctx)->now_us; }

static void fake_sleep(void *ctx, int ms) {
    fake_t *f = ctx;
    f->sleeps++;
    uint64_t win = (uint64_t)ms * 1000u;
    f->now_us += (int64_t)win;
    for (int cpu = 0; cpu < CPUU_CPUS; cpu++)
        f->idle_us[cpu] += win * (uint64_t)(100 - f->busy_pct[cpu]) / 100u;
}

static cpuu_ops_t ops_for(fake_t *f) {
    cpuu_ops_t o = {fake_sample, fake_name, fake_now, fake_sleep, f};
    return o;
}

static void fake_init(fake_t *f, int idle_cpus) {
    memset(f, 0, sizeof *f);
    f->now_us = 1000000;
    f->idle_cpus = idle_cpus;
    for (int cpu = 0; cpu < CPUU_CPUS; cpu++) f->idle_us[cpu] = 7000000u + (uint64_t)cpu * 1000u;
}

static void test_parsers(void) {
    CHECK(cpuu_idle_cpu("SceIdleCpu0") == 0);
    CHECK(cpuu_idle_cpu("SceIdleCpu15") == 15);
    CHECK(cpuu_idle_cpu("SceIdleCpu16") == -1);
    CHECK(cpuu_idle_cpu("SceIdleCpu") == -1);
    CHECK(cpuu_idle_cpu("SceIdleCpu3x") == -1);
    CHECK(cpuu_idle_cpu("SceIdleCpuX") == -1);
    CHECK(cpuu_idle_cpu("SceIdle") == -1);
    CHECK(cpuu_idle_cpu("") == -1);
    CHECK(cpuu_idle_cpu(NULL) == -1);
    CHECK(cpuu_idle_cpu("SceIdleCpu999999999999") == -1);

    cpuu_thread_time_t t = {0, 1, 2, 500000, 1, 250000};
    CHECK(cpuu_thread_us(&t) == 3750000u);
    cpuu_thread_time_t bad = {0, 1, -5, 2000000, 1, 0}; /* negative seconds, usec past a second */
    CHECK(cpuu_thread_us(&bad) == 1000000u);

    CHECK(cpuu_busy_pct(0, 300000, 300000) == 0);      /* idle the whole window */
    CHECK(cpuu_busy_pct(0, 0, 300000) == 100);         /* never idle */
    CHECK(cpuu_busy_pct(1000, 151000, 300000) == 50);
    CHECK(cpuu_busy_pct(0, 310000, 300000) == 0);      /* a little over: clamped */
    CHECK(cpuu_busy_pct(0, 400000, 300000) == -1);     /* far over: not a measurement */
    CHECK(cpuu_busy_pct(500, 400, 300000) == -1);      /* went backwards */
    CHECK(cpuu_busy_pct(0, 0, 50000) == -1);           /* window too short */
}

static void test_read_ok(void) {
    cpu_usage_reset();
    fake_t f;
    fake_init(&f, CPUU_CPUS);
    for (int cpu = 0; cpu < CPUU_CPUS; cpu++) f.busy_pct[cpu] = cpu * 5; /* 0..75, mean 37.5 */
    cpuu_ops_t o = ops_for(&f);
    cpuu_result_t r;
    CHECK(cpu_usage_read(&o, &r) == CPUU_OK);
    CHECK(r.state == CPUU_OK);
    CHECK(r.cpus == CPUU_CPUS);
    CHECK(r.avg_pct == 38);
    for (int cpu = 0; cpu < CPUU_CPUS; cpu++) CHECK(r.cpu_pct[cpu] == cpu * 5);
    CHECK(f.samples == 2 && f.sleeps == 1);
    CHECK(!f.bad_cap);
    int names_after_first = f.names;
    CHECK(names_after_first == FAKE_THREADS); /* every thread named once, on the first snapshot */

    /* Second read: the idle threads are remembered, no name lookups. */
    for (int cpu = 0; cpu < CPUU_CPUS; cpu++) f.busy_pct[cpu] = 20;
    CHECK(cpu_usage_read(&o, &r) == CPUU_OK);
    CHECK(r.avg_pct == 20);
    CHECK(f.names == names_after_first);
}

static void test_some_cpus(void) {
    cpu_usage_reset();
    fake_t f;
    fake_init(&f, 4); /* only four idle threads visible */
    f.busy_pct[0] = 10;
    f.busy_pct[1] = 20;
    f.busy_pct[2] = 30;
    f.busy_pct[3] = 40;
    cpuu_ops_t o = ops_for(&f);
    cpuu_result_t r;
    CHECK(cpu_usage_read(&o, &r) == CPUU_OK);
    CHECK(r.cpus == 4);
    CHECK(r.avg_pct == 25);
    CHECK(r.cpu_pct[4] == -1 && r.cpu_pct[15] == -1);
}

static void test_count_past_cap(void) {
    cpu_usage_reset();
    fake_t f;
    fake_init(&f, CPUU_CPUS);
    f.report_count = CPUU_MAX_THREADS + 100000; /* the getter claims more than it was given */
    cpuu_ops_t o = ops_for(&f);
    cpuu_result_t r;
    CHECK(cpu_usage_read(&o, &r) == CPUU_OK); /* clamped, and the real entries still read */
    CHECK(r.avg_pct == 0);
}

static void test_first_failure_switches_off(void) {
    cpu_usage_reset();
    fake_t f;
    fake_init(&f, 0); /* the payload sees no idle thread (only its own threads, say) */
    cpuu_ops_t o = ops_for(&f);
    cpuu_result_t r;
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
    CHECK(r.avg_pct == -1 && r.cpus == 0);
    int samples = f.samples, names = f.names;
    f.idle_cpus = CPUU_CPUS; /* even if they would show up now */
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
    CHECK(f.samples == samples && f.names == names); /* the getters are not called again */

    cpu_usage_reset();
    fake_init(&f, CPUU_CPUS);
    f.sample_rc = -1; /* the getter refuses (or faulted under the guard) */
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
    f.sample_rc = 0;
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
}

/* Names that cannot be read: the look-up stops at the first fault, or after CPUU_NAME_MAX_MISSES
 * failures in a row with no idle thread found, and the method is off for the session. */
static void test_name_lookup_stops_early(void) {
    cpu_usage_reset();
    fake_t f;
    fake_init(&f, CPUU_CPUS);
    f.name_rc = CPUU_NAME_FAULT;
    f.report_count = CPUU_MAX_THREADS; /* thousands of threads reported */
    cpuu_ops_t o = ops_for(&f);
    cpuu_result_t r;
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
    CHECK(f.names == 1);
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
    CHECK(f.names == 1 && f.samples == 1);

    cpu_usage_reset();
    fake_init(&f, CPUU_CPUS);
    f.name_rc = -1;
    f.report_count = CPUU_MAX_THREADS;
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
    CHECK(f.names == CPUU_NAME_MAX_MISSES);
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
    CHECK(f.names == CPUU_NAME_MAX_MISSES);

    /* A fault after a good read still switches it off: the call is not safe here. */
    cpu_usage_reset();
    fake_init(&f, CPUU_CPUS);
    CHECK(cpu_usage_read(&o, &r) == CPUU_OK);
    f.tid_base = 9000; /* the idle threads moved: this read fails, the next looks them up again */
    CHECK(cpu_usage_read(&o, &r) == CPUU_FAILED);
    f.name_rc = CPUU_NAME_FAULT;
    int names = f.names;
    CHECK(cpu_usage_read(&o, &r) == CPUU_UNSUPPORTED);
    CHECK(f.names == names + 1);
}

static void test_later_failure_is_one_read(void) {
    cpu_usage_reset();
    fake_t f;
    fake_init(&f, CPUU_CPUS);
    cpuu_ops_t o = ops_for(&f);
    cpuu_result_t r;
    CHECK(cpu_usage_read(&o, &r) == CPUU_OK);
    f.sample_rc = -1;
    CHECK(cpu_usage_read(&o, &r) == CPUU_FAILED);
    CHECK(r.avg_pct == -1 && r.cpus == 0 && r.cpu_pct[0] == -1);
    f.sample_rc = 0;
    CHECK(cpu_usage_read(&o, &r) == CPUU_OK);

    /* The idle threads come back with new ids: that read fails, the next finds them again. */
    f.tid_base = 9000;
    CHECK(cpu_usage_read(&o, &r) == CPUU_FAILED);
    CHECK(cpu_usage_read(&o, &r) == CPUU_OK);
}

static void test_busy(void) {
    cpu_usage_reset();
    fake_t f;
    fake_init(&f, CPUU_CPUS);
    cpuu_ops_t o = ops_for(&f);
    cpuu_result_t r;
    pthread_mutex_lock(&cpuu_lock); /* another reader */
    CHECK(cpu_usage_read(&o, &r) == CPUU_BUSY);
    CHECK(r.avg_pct == -1);
    CHECK(f.samples == 0);
    pthread_mutex_unlock(&cpuu_lock);
}

int main(void) {
    test_parsers();
    test_read_ok();
    test_some_cpus();
    test_count_past_cap();
    test_first_failure_switches_off();
    test_name_lookup_stops_early();
    test_later_failure_is_one_read();
    test_busy();
    if (fails) {
        printf("%d failure(s)\n", fails);
        return 1;
    }
    printf("cpu_usage selftest: ok\n");
    return 0;
}
