/* CPU usage from the idle threads' run times: see cpu_usage.h. */

#include "cpu_usage.h"

#include <pthread.h>
#include <string.h>

static pthread_mutex_t cpuu_lock = PTHREAD_MUTEX_INITIALIZER;
static int g_cpuu_off;     /* the first read failed: never call the getters again this session */
static int g_cpuu_ever_ok; /* one read has worked, so a failure now is only that read's */
static int g_cpuu_known;   /* the idle threads below were found */
static int g_cpuu_have[CPUU_CPUS];
static uint32_t g_cpuu_tid[CPUU_CPUS];
/* ~140 KiB: too big for a request thread's stack, and only one reader at a time uses it. */
static cpuu_thread_time_t g_cpuu_buf[CPUU_MAX_THREADS + CPUU_SLACK];

#define CPUU_IDLE_PREFIX "SceIdleCpu"
#define CPUU_MAX_SEC     1000000000ll /* ~31 years of run time: anything past it is garbage */

int cpuu_idle_cpu(const char *name) {
    const size_t plen = sizeof(CPUU_IDLE_PREFIX) - 1;
    if (!name || strncmp(name, CPUU_IDLE_PREFIX, plen) != 0) return -1;
    const char *d = name + plen;
    if (*d < '0' || *d > '9') return -1;
    int cpu = 0;
    for (; *d; d++) {
        if (*d < '0' || *d > '9') return -1;
        cpu = cpu * 10 + (*d - '0');
        if (cpu >= CPUU_CPUS) return -1;
    }
    return cpu;
}

static uint64_t cpuu_part_us(int64_t sec, int64_t usec) {
    uint64_t s = (sec >= 0 && sec <= CPUU_MAX_SEC) ? (uint64_t)sec : 0;
    uint64_t u = (usec >= 0 && usec < 1000000) ? (uint64_t)usec : 0;
    return s * 1000000ull + u;
}

uint64_t cpuu_thread_us(const cpuu_thread_time_t *t) {
    return cpuu_part_us(t->user_sec, t->user_usec) + cpuu_part_us(t->sys_sec, t->sys_usec);
}

int cpuu_busy_pct(uint64_t idle_before_us, uint64_t idle_after_us, uint64_t elapsed_us) {
    if (elapsed_us < CPUU_MIN_WINDOW_US || idle_after_us < idle_before_us) return -1;
    uint64_t idle = idle_after_us - idle_before_us;
    /* The idle thread cannot run longer than the window; a little over is the two snapshots not
     * being taken at the very same instant. Much over is not a measurement. */
    if (idle > elapsed_us + elapsed_us / 10) return -1;
    if (idle > elapsed_us) idle = elapsed_us;
    return (int)(((elapsed_us - idle) * 100ull + elapsed_us / 2) / elapsed_us);
}

/* Find each CPU's idle thread among the n threads of one snapshot. Returns -1 (and switches the
 * method off for the session) when a name call faulted, or CPUU_NAME_MAX_MISSES failed in a row
 * before any idle thread was found: the names cannot be read here, so asking thousands more is
 * only risk. */
static int cpuu_discover(const cpuu_ops_t *ops, int n) {
    memset(g_cpuu_have, 0, sizeof g_cpuu_have);
    g_cpuu_known = 0;
    int misses = 0;
    for (int i = 0; i < n; i++) {
        char name[CPUU_NAME_BYTES];
        memset(name, 0, sizeof name);
        int rc = ops->thread_name(ops->ctx, g_cpuu_buf[i].tid, name);
        if (rc == CPUU_NAME_FAULT) {
            g_cpuu_off = 1;
            g_cpuu_known = 0;
            return -1;
        }
        if (rc != 0) {
            if (++misses >= CPUU_NAME_MAX_MISSES && !g_cpuu_known) {
                g_cpuu_off = 1;
                return -1;
            }
            continue;
        }
        misses = 0;
        name[sizeof name - 1] = '\0';
        int cpu = cpuu_idle_cpu(name);
        if (cpu < 0 || g_cpuu_have[cpu]) continue;
        g_cpuu_have[cpu] = 1;
        g_cpuu_tid[cpu] = g_cpuu_buf[i].tid;
        g_cpuu_known = 1;
    }
    return 0;
}

/* One snapshot: each idle thread's run time, and when. 0 when at least one idle thread is in it. */
static int cpuu_take(const cpuu_ops_t *ops, uint64_t idle_us[CPUU_CPUS], int seen[CPUU_CPUS], int64_t *at_us) {
    memset(g_cpuu_buf, 0, sizeof g_cpuu_buf);
    memset(seen, 0, sizeof(int) * CPUU_CPUS);
    int n = CPUU_MAX_THREADS;
    if (ops->sample(ops->ctx, g_cpuu_buf, CPUU_MAX_THREADS, &n) != 0 || n <= 0) return -1;
    *at_us = ops->now_us(ops->ctx);
    if (n > CPUU_MAX_THREADS) n = CPUU_MAX_THREADS;
    if (!g_cpuu_known && cpuu_discover(ops, n) != 0) return -1;
    int any = 0;
    for (int i = 0; i < n; i++) {
        for (int cpu = 0; cpu < CPUU_CPUS; cpu++) {
            if (!g_cpuu_have[cpu] || g_cpuu_buf[i].tid != g_cpuu_tid[cpu]) continue;
            idle_us[cpu] = cpuu_thread_us(&g_cpuu_buf[i]);
            seen[cpu] = 1;
            any = 1;
        }
    }
    if (!any) g_cpuu_known = 0; /* look them up again next time */
    return any ? 0 : -1;
}

static int cpuu_measure(const cpuu_ops_t *ops, cpuu_result_t *out) {
    uint64_t a_us[CPUU_CPUS] = {0}, b_us[CPUU_CPUS] = {0};
    int a_seen[CPUU_CPUS], b_seen[CPUU_CPUS];
    int64_t a_at = 0, b_at = 0;
    if (cpuu_take(ops, a_us, a_seen, &a_at) != 0) return -1;
    ops->sleep_ms(ops->ctx, CPUU_WINDOW_MS);
    if (cpuu_take(ops, b_us, b_seen, &b_at) != 0) return -1;
    if (b_at <= a_at) return -1;
    uint64_t elapsed = (uint64_t)(b_at - a_at);
    int sum = 0;
    for (int cpu = 0; cpu < CPUU_CPUS; cpu++) {
        if (!a_seen[cpu] || !b_seen[cpu]) continue;
        int pct = cpuu_busy_pct(a_us[cpu], b_us[cpu], elapsed);
        if (pct < 0) continue;
        out->cpu_pct[cpu] = pct;
        sum += pct;
        out->cpus++;
    }
    if (out->cpus == 0) return -1;
    out->avg_pct = (sum + out->cpus / 2) / out->cpus;
    return 0;
}

int cpu_usage_read(const cpuu_ops_t *ops, cpuu_result_t *out) {
    memset(out, 0, sizeof *out);
    out->avg_pct = -1;
    for (int i = 0; i < CPUU_CPUS; i++) out->cpu_pct[i] = -1;
    if (pthread_mutex_trylock(&cpuu_lock) != 0) {
        out->state = CPUU_BUSY;
        return out->state;
    }
    if (g_cpuu_off) {
        out->state = CPUU_UNSUPPORTED;
    } else if (cpuu_measure(ops, out) == 0) {
        g_cpuu_ever_ok = 1;
        out->state = CPUU_OK;
    } else {
        out->avg_pct = -1;
        out->cpus = 0;
        for (int i = 0; i < CPUU_CPUS; i++) out->cpu_pct[i] = -1;
        if (!g_cpuu_ever_ok) g_cpuu_off = 1;
        out->state = g_cpuu_off ? CPUU_UNSUPPORTED : CPUU_FAILED;
    }
    pthread_mutex_unlock(&cpuu_lock);
    return out->state;
}

void cpu_usage_reset(void) {
    pthread_mutex_lock(&cpuu_lock);
    g_cpuu_off = 0;
    g_cpuu_ever_ok = 0;
    g_cpuu_known = 0;
    memset(g_cpuu_have, 0, sizeof g_cpuu_have);
    memset(g_cpuu_tid, 0, sizeof g_cpuu_tid);
    pthread_mutex_unlock(&cpuu_lock);
}
