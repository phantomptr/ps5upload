/* The console journal (console_events.h). Pure C: the host self-test builds it as it is. */
#include "console_events.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "webui_codec.h"

typedef struct {
    uint64_t seq, at;
    char kind[CEV_KIND_MAX];
    char data[CEV_DATA_MAX];
    char task_id[48]; /* task.progress: which task (coalescing) */
} ev_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cv = PTHREAD_COND_INITIALIZER;
static ev_t g_ring[CEV_RING];
static uint64_t g_seq;   /* newest seq */
static uint64_t g_base;  /* first seq of this boot is g_base + 1 */
static uint64_t g_boot;
static uint64_t g_titles_rev;
static int g_waiters;
static void (*g_tick)(void);

static uint64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static uint64_t wall_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

void cev_reset(uint64_t seq_base, uint64_t boot) {
    pthread_mutex_lock(&g_mu);
    memset(g_ring, 0, sizeof g_ring);
    g_base = seq_base;
    g_seq = seq_base;
    g_boot = boot;
    g_titles_rev = seq_base;
    pthread_cond_broadcast(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

void cev_set_tick(void (*tick)(void)) {
    pthread_mutex_lock(&g_mu);
    g_tick = tick;
    pthread_mutex_unlock(&g_mu);
}

uint64_t cev_seq(void) {
    uint64_t s;
    pthread_mutex_lock(&g_mu);
    s = g_seq;
    pthread_mutex_unlock(&g_mu);
    return s;
}

uint64_t cev_boot(void) {
    uint64_t b;
    pthread_mutex_lock(&g_mu);
    b = g_boot;
    pthread_mutex_unlock(&g_mu);
    return b;
}

/* The "id" of a progress event's data, for coalescing. */
static void progress_id(const char *data, char *out, size_t cap) {
    char body[CEV_DATA_MAX + 2];
    int n = snprintf(body, sizeof body, "{%s}", data ? data : "");
    out[0] = 0;
    if (n > 0 && (size_t)n < sizeof body) (void)webui_json_str(body, (size_t)n, "id", out, cap);
}

void cev_emit(const char *kind, const char *data) {
    ev_t *e;
    char tid[48] = "";
    if (!kind || !*kind) return;
    if (!data) data = "";
    if (strlen(data) >= CEV_DATA_MAX) data = ""; /* never a cut (invalid) object */
    if (!strcmp(kind, "task.progress")) progress_id(data, tid, sizeof tid);
    pthread_mutex_lock(&g_mu);
    if (tid[0]) {
        /* The newest progress of a task replaces its older one still in the ring: move it to the
         * head by dropping the old (its seq is simply skipped, which is not a gap). */
        uint64_t s, lo = g_seq > CEV_RING ? g_seq - CEV_RING + 1 : g_base + 1;
        for (s = lo; s <= g_seq; s++) {
            ev_t *o = &g_ring[s % CEV_RING];
            if (o->seq == s && !strcmp(o->kind, "task.progress") && !strcmp(o->task_id, tid)) o->kind[0] = 0;
        }
    }
    g_seq++;
    e = &g_ring[g_seq % CEV_RING];
    e->seq = g_seq;
    e->at = wall_ms();
    snprintf(e->kind, sizeof e->kind, "%s", kind);
    snprintf(e->data, sizeof e->data, "%s", data);
    snprintf(e->task_id, sizeof e->task_id, "%s", tid);
    pthread_cond_broadcast(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

uint64_t cev_titles_rev(void) {
    uint64_t r;
    pthread_mutex_lock(&g_mu);
    r = g_titles_rev;
    pthread_mutex_unlock(&g_mu);
    return r;
}

static void (*g_titles_hook)(void);

void cev_set_titles_hook(void (*fn)(void)) { g_titles_hook = fn; }

void cev_titles_changed(const char *title_id, const char *what) {
    char data[160], t[40], w[40];
    uint64_t rev;
    if (g_titles_hook) g_titles_hook();
    (void)webui_json_escape(t, sizeof t, title_id ? title_id : "", strlen(title_id ? title_id : ""));
    (void)webui_json_escape(w, sizeof w, what ? what : "", strlen(what ? what : ""));
    pthread_mutex_lock(&g_mu);
    rev = ++g_titles_rev;
    pthread_mutex_unlock(&g_mu);
    snprintf(data, sizeof data, "\"title_id\":\"%s\",\"what\":\"%s\",\"rev\":%llu", t, w, (unsigned long long)rev);
    cev_emit("titles.changed", data);
}

static int kind_match(const char *kind, const char *const *kinds, int kn) {
    int i;
    if (!kind[0]) return 0; /* a coalesced-away progress */
    if (kn <= 0) return 1;
    for (i = 0; i < kn; i++)
        if (kinds[i] && !strncmp(kind, kinds[i], strlen(kinds[i]))) return 1;
    return 0;
}

/* Under g_mu: whether anything after `since` matches. */
static int have_locked(uint64_t since, const char *const *kinds, int kn) {
    uint64_t s, lo = g_seq > CEV_RING ? g_seq - CEV_RING + 1 : g_base + 1;
    if (since < lo) since = lo - 1;
    for (s = since + 1; s <= g_seq; s++) {
        const ev_t *e = &g_ring[s % CEV_RING];
        if (e->seq == s && kind_match(e->kind, kinds, kn)) return 1;
    }
    return 0;
}

int cev_since(uint64_t since, uint64_t boot, uint32_t wait_ms, const char *const *kinds, int kn, char *out,
              size_t cap) {
    size_t len = 0, room;
    uint64_t s, lo, seq, deadline, bootv;
    int gap = 0, first = 1, waiting = 0, k;
    char head[160], *body;
    if (!out || cap < 256) return -1;
    if (wait_ms > CEV_WAIT_MAX_MS) wait_ms = CEV_WAIT_MAX_MS;
    deadline = mono_ms() + wait_ms;
    pthread_mutex_lock(&g_mu);
    /* another boot, a seq from the future, or the start: no wait, answer where to begin */
    if ((boot && boot != g_boot) || since > g_seq || since == 0) wait_ms = 0;
    while (wait_ms && !have_locked(since, kinds, kn) && mono_ms() < deadline) {
        struct timespec ts;
        uint64_t left = deadline - mono_ms();
        void (*tick)(void) = g_tick;
        if (!waiting) {
            if (g_waiters >= CEV_WAITERS_MAX) break; /* answer now: never pile up workers */
            g_waiters++;
            waiting = 1;
        }
        if (left > 1000) left = 1000;
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_sec += (time_t)(left / 1000);
        ts.tv_nsec += (long)(left % 1000) * 1000000L;
        if (ts.tv_nsec >= 1000000000L) {
            ts.tv_sec++;
            ts.tv_nsec -= 1000000000L;
        }
        (void)pthread_cond_timedwait(&g_cv, &g_mu, &ts);
        if (tick && !have_locked(since, kinds, kn)) {
            pthread_mutex_unlock(&g_mu);
            tick(); /* refreshes leases and jobs, which may emit */
            pthread_mutex_lock(&g_mu);
        }
    }
    if (waiting) g_waiters--;
    seq = g_seq;
    bootv = g_boot;
    lo = g_seq > CEV_RING ? g_seq - CEV_RING + 1 : g_base + 1;
    if (boot && boot != g_boot) gap = 1;
    else if (since > g_seq) gap = 1;            /* a seq this boot never gave */
    else if (since && since + 1 < lo) gap = 1;  /* the ring moved past it */
    /* events first (into the tail of out), the head once the last seq sent is known */
    body = out + 160;
    room = cap > 160 + 4 ? cap - 160 - 4 : 0;
    if (since && !gap && room) {
        for (s = since + 1; s <= seq; s++) {
            const ev_t *e = &g_ring[s % CEV_RING];
            if (e->seq != s || !kind_match(e->kind, kinds, kn)) continue;
            k = snprintf(body + len, room - len, "%s{\"seq\":%llu,\"at\":%llu,\"kind\":\"%s\",\"data\":{%s}}",
                         first ? "" : ",", (unsigned long long)e->seq, (unsigned long long)e->at, e->kind, e->data);
            if (k < 0 || (size_t)k >= room - len) {
                body[len] = 0;
                seq = s - 1; /* the rest comes with the next call */
                break;
            }
            len += (size_t)k;
            first = 0;
        }
    }
    pthread_mutex_unlock(&g_mu);
    k = snprintf(head, sizeof head, "{\"ok\":true,\"boot\":%llu,\"seq\":%llu,\"gap\":%s,\"events\":[",
                 (unsigned long long)bootv, (unsigned long long)seq, gap ? "true" : "false");
    if (k < 0 || (size_t)k >= sizeof head || (size_t)k + len + 3 > cap) return -1;
    memmove(out + k, body, len);
    memcpy(out, head, (size_t)k);
    memcpy(out + k + len, "]}", 3);
    return k + (int)len + 2;
}

int cev_call(const char *body, size_t n, char *out, size_t cap) {
    uint64_t since = 0, boot = 0, wait = 0;
    const char *arr;
    size_t al, pos = 0;
    char kbuf[8][CEV_KIND_MAX];
    const char *kinds[8];
    int kn = 0;
    if (body && n) {
        (void)webui_json_u64(body, n, "since", &since);
        (void)webui_json_u64(body, n, "boot", &boot);
        (void)webui_json_u64(body, n, "wait_ms", &wait);
        if (webui_json_array(body, n, "kinds", &arr, &al) == 1) {
            while (kn < 8 && webui_json_array_str(arr, al, &pos, kbuf[kn], sizeof kbuf[kn]) == 1) {
                kinds[kn] = kbuf[kn];
                kn++;
            }
        }
    }
    return cev_since(since, boot, (uint32_t)(wait > CEV_WAIT_MAX_MS ? CEV_WAIT_MAX_MS : wait), kinds, kn, out, cap);
}
