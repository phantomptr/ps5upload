/* The console's lease table (leases.h). Pure C, no console calls: the host self-test builds it as
 * it is (payload/tests/lease_selftest.c). The mutex is a leaf: hooks, events and stat() all run
 * with it released. */
#include "leases.h"

#include <ctype.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>

#include "webui_codec.h"

#define ONLINE_MAX 64
#define IMPLICIT_MAX 64
#define PENDING_MAX 64

typedef struct {
    int used;
    int implicit;
    uint64_t id;
    uint64_t until_mono; /* explicit only */
    lease_req_t req;
    lease_owner_t owner;
    char label[LEASE_LABEL_MAX];
} entry_t;

typedef struct {
    char kind[16];
    char fields[LEASE_KEY_MAX * 2 + 400];
} pending_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cv = PTHREAD_COND_INITIALIZER;
static entry_t g_e[LEASES_MAX];
static uint64_t g_next_id = 1;
static uint64_t g_rev;
static int g_waiters;
static lease_runtime_t g_rt;
static lease_event_fn g_ev;
/* Events made under the mutex, sent after it is released. */
static pending_t g_pend[PENDING_MAX];
static unsigned g_pend_head, g_pend_n;
static pthread_mutex_t g_flush_mu = PTHREAD_MUTEX_INITIALIZER;

/* ---- clocks and hooks ---- */

static uint64_t mono_ms(void) {
    struct timespec ts;
    if (g_rt.mono_ms) return g_rt.mono_ms();
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

/* Waiting is real time, whatever clock the table runs on (tests fake that one). */
static uint64_t real_mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static uint64_t wall_ms(void) {
    struct timespec ts;
    if (g_rt.wall_ms) return g_rt.wall_ms();
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

int leases_note_live(uint64_t age_ms, uint64_t grace_ms, int running, int finished) {
    if (running) return 1;
    return !finished && age_ms < grace_ms;
}

void leases_set_runtime(const lease_runtime_t *rt) {
    pthread_mutex_lock(&g_mu);
    if (rt) g_rt = *rt;
    else memset(&g_rt, 0, sizeof g_rt);
    pthread_mutex_unlock(&g_mu);
}

void leases_set_event_hook(lease_event_fn fn) {
    pthread_mutex_lock(&g_mu);
    g_ev = fn;
    pthread_mutex_unlock(&g_mu);
}

void leases_reset(uint64_t id_base) {
    pthread_mutex_lock(&g_mu);
    memset(g_e, 0, sizeof g_e);
    g_next_id = id_base ? id_base : 1;
    g_rev++;
    g_pend_n = 0;
    g_pend_head = 0;
    pthread_cond_broadcast(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

/* What a call gathers before it takes the mutex. */
typedef struct {
    char (*online)[65];
    int nonline; /* -1: no hook, every device counts as live */
    lease_implicit_t *impl;
    int nimpl;   /* -1: no hook, leave the implicit set alone */
} gather_t;

static void gather(gather_t *g, int want_implicit) {
    lease_runtime_t rt;
    memset(g, 0, sizeof *g);
    pthread_mutex_lock(&g_mu);
    rt = g_rt;
    pthread_mutex_unlock(&g_mu);
    g->nonline = -1;
    g->nimpl = -1;
    if (rt.online && (g->online = calloc(ONLINE_MAX, sizeof *g->online)) != NULL) {
        g->nonline = rt.online(g->online, ONLINE_MAX);
        if (g->nonline < 0) g->nonline = 0;
    }
    if (want_implicit && rt.implicit && (g->impl = calloc(IMPLICIT_MAX, sizeof *g->impl)) != NULL) {
        g->nimpl = rt.implicit(g->impl, IMPLICIT_MAX);
        if (g->nimpl < 0) g->nimpl = -1;
        if (g->nimpl > IMPLICIT_MAX) g->nimpl = IMPLICIT_MAX;
    }
}

static void gather_free(gather_t *g) {
    free(g->online);
    free(g->impl);
    memset(g, 0, sizeof *g);
}

/* ---- events (queued under the mutex, sent after it) ---- */

static const char *mode_name(int m) {
    switch (m) {
    case LEASE_READ: return "read";
    case LEASE_WRITE: return "write";
    case LEASE_CHANGE: return "change";
    case LEASE_EXCLUSIVE: return "exclusive";
    default: return "";
    }
}

static int mode_of(const char *s) {
    if (!strcmp(s, "read")) return LEASE_READ;
    if (!strcmp(s, "write")) return LEASE_WRITE;
    if (!strcmp(s, "change")) return LEASE_CHANGE;
    if (!strcmp(s, "exclusive")) return LEASE_EXCLUSIVE;
    return 0;
}

static size_t esc(char *out, size_t cap, const char *s) {
    size_t n = webui_json_escape(out, cap, s, strlen(s));
    return n < cap ? n : (cap ? cap - 1 : 0);
}

/* Under g_mu. */
static void queue_event(const char *kind, const entry_t *e) {
    pending_t *p;
    char k[LEASE_KEY_MAX * 2], l[LEASE_LABEL_MAX * 2], dev[80], sur[40], job[100];
    if (!g_ev) return;
    if (g_pend_n == PENDING_MAX) { /* oldest goes: a reader that missed it re-reads the list */
        g_pend_head = (g_pend_head + 1) % PENDING_MAX;
        g_pend_n--;
    }
    p = &g_pend[(g_pend_head + g_pend_n) % PENDING_MAX];
    g_pend_n++;
    snprintf(p->kind, sizeof p->kind, "%s", kind);
    esc(k, sizeof k, e->req.key);
    if (!strcmp(kind, "lease.taken")) {
        esc(l, sizeof l, e->label);
        esc(dev, sizeof dev, e->owner.device);
        esc(sur, sizeof sur, e->owner.surface);
        esc(job, sizeof job, e->owner.job);
        int w = snprintf(p->fields, sizeof p->fields,
                         "\"id\":%llu,\"key\":\"%s\",\"mode\":\"%s\",\"surface\":\"%s\",\"device\":\"%s\","
                         "\"job\":\"%s\",\"label\":\"%s\",\"implicit\":%s",
                         (unsigned long long)e->id, k, mode_name(e->req.mode), sur, dev, job, l,
                         e->implicit ? "true" : "false");
        /* Too long for the event (a very long key and label): the id and key, still valid JSON. */
        if (w < 0 || (size_t)w >= sizeof p->fields)
            snprintf(p->fields, sizeof p->fields, "\"id\":%llu,\"key\":\"%s\"", (unsigned long long)e->id, k);
    } else {
        snprintf(p->fields, sizeof p->fields, "\"id\":%llu,\"key\":\"%s\"", (unsigned long long)e->id, k);
    }
}

/* With g_mu released: sends what was queued, in order. */
static void flush_events(void) {
    pending_t *one = malloc(sizeof *one);
    lease_event_fn fn;
    if (!one) return;
    pthread_mutex_lock(&g_flush_mu); /* one sender at a time keeps the order */
    for (;;) {
        pthread_mutex_lock(&g_mu);
        fn = g_ev;
        if (!g_pend_n || !fn) {
            pthread_mutex_unlock(&g_mu);
            break;
        }
        *one = g_pend[g_pend_head];
        g_pend_head = (g_pend_head + 1) % PENDING_MAX;
        g_pend_n--;
        pthread_mutex_unlock(&g_mu);
        fn(one->kind, one->fields);
    }
    pthread_mutex_unlock(&g_flush_mu);
    free(one);
}

/* ---- keys ---- */

static int kind_of(const char *key) {
    if (!strncmp(key, "slot:", 5)) return 's';
    if (!strncmp(key, "title:", 6)) return 't';
    if (!strncmp(key, "path:", 5)) return 'p';
    if (!strncmp(key, "share:", 6)) return 'h';
    if (!strncmp(key, "drive:", 6)) return 'd';
    return 0;
}

/* "/a//b/./c/" -> "/a/b/c"; refuses "..", relative, empty. 0 or -1. */
static int canon_abs(const char *in, char *out, size_t cap) {
    size_t o = 0;
    const char *p = in;
    if (!in || in[0] != '/' || cap < 2) return -1;
    while (*p) {
        const char *s;
        size_t n;
        while (*p == '/') p++;
        if (!*p) break;
        s = p;
        while (*p && *p != '/') p++;
        n = (size_t)(p - s);
        if (n == 1 && s[0] == '.') continue;
        if (n == 2 && s[0] == '.' && s[1] == '.') return -1;
        if (o + 1 + n + 1 > cap) return -1;
        out[o++] = '/';
        memcpy(out + o, s, n);
        o += n;
    }
    if (o == 0) out[o++] = '/';
    out[o] = 0;
    return 0;
}

int lease_canon_key(const char *in, char *out, size_t cap, int *mode_hint) {
    char tmp[LEASE_KEY_MAX];
    int k;
    size_t i;
    if (!in || !out || cap < 8) return -1;
    /* The 8.0.0 mesh lock names. */
    if (!strcmp(in, "install")) {
        if (mode_hint) *mode_hint = LEASE_EXCLUSIVE;
        snprintf(out, cap, "slot:install");
        return 0;
    }
    if (!strncmp(in, "write:", 6)) {
        if (mode_hint) *mode_hint = LEASE_WRITE;
        if (canon_abs(in + 6, tmp, sizeof tmp) != 0) return -1;
        return snprintf(out, cap, "path:%s", tmp) < (int)cap ? 0 : -1;
    }
    k = kind_of(in);
    switch (k) {
    case 's':
    case 't': {
        const char *v = in + (k == 's' ? 5 : 6);
        size_t n = strlen(v);
        if (!n || n > 64) return -1;
        for (i = 0; i < n; i++)
            if (!isalnum((unsigned char)v[i]) && v[i] != '_' && v[i] != '-' && v[i] != '.') return -1;
        if (snprintf(out, cap, "%s", k == 's' ? "slot:" : "title:") >= (int)cap) return -1;
        {
            size_t o = strlen(out);
            if (o + n + 1 > cap) return -1;
            for (i = 0; i < n; i++)
                out[o + i] = k == 't' ? (char)toupper((unsigned char)v[i]) : (char)tolower((unsigned char)v[i]);
            out[o + n] = 0;
        }
        return 0;
    }
    case 'p':
    case 'd':
        if (canon_abs(in + 5 + (k == 'd'), tmp, sizeof tmp) != 0) return -1;
        return snprintf(out, cap, "%s%s", k == 'p' ? "path:" : "drive:", tmp) < (int)cap ? 0 : -1;
    case 'h': {
        /* share:<scheme>://<host>/<share>[/path]: scheme, host and share lower case. */
        const char *v = in + 6, *sep = strstr(v, "://"), *rest;
        char scheme[16], host[256], share[256];
        size_t sl, hl, shl;
        if (!sep || (sl = (size_t)(sep - v)) == 0 || sl >= sizeof scheme) return -1;
        for (i = 0; i < sl; i++) scheme[i] = (char)tolower((unsigned char)v[i]);
        scheme[sl] = 0;
        v = sep + 3;
        rest = strchr(v, '/');
        if (!rest || (hl = (size_t)(rest - v)) == 0 || hl >= sizeof host) return -1;
        for (i = 0; i < hl; i++) host[i] = (char)tolower((unsigned char)v[i]);
        host[hl] = 0;
        v = rest + 1;
        rest = strchr(v, '/');
        shl = rest ? (size_t)(rest - v) : strlen(v);
        if (!shl || shl >= sizeof share) return -1;
        for (i = 0; i < shl; i++) share[i] = (char)tolower((unsigned char)v[i]);
        share[shl] = 0;
        if (!rest || !rest[1]) return snprintf(out, cap, "share:%s://%s/%s", scheme, host, share) < (int)cap ? 0 : -1;
        if (canon_abs(rest, tmp, sizeof tmp) != 0) return -1;
        if (!strcmp(tmp, "/")) tmp[0] = 0;
        return snprintf(out, cap, "share:%s://%s/%s%s", scheme, host, share, tmp) < (int)cap ? 0 : -1;
    }
    default:
        return -1;
    }
}

/* The mount a console path sits on: /mnt/<x><N> (its length), else 0. */
static size_t drive_root_len(const char *p) {
    const char *q;
    if (strncmp(p, "/mnt/", 5) != 0) return 0;
    q = p + 5;
    while (*q && *q != '/') q++;
    return q > p + 5 ? (size_t)(q - p) : 0;
}

/* Case-insensitive drives: USB and extended storage (exFAT), which fold case. */
static int folds_case(const char *path) {
    return !strncmp(path, "/mnt/usb", 8) || !strncmp(path, "/mnt/ext", 8);
}

int lease_req_fill(lease_req_t *r, const char *key, int mode, unsigned flags) {
    int hint = 0;
    memset(r, 0, sizeof *r);
    if (lease_canon_key(key, r->key, sizeof r->key, &hint) != 0) return -1;
    r->mode = mode ? mode : (hint ? hint : LEASE_CHANGE);
    if (kind_of(r->key) == 's' || kind_of(r->key) == 't') r->mode = LEASE_EXCLUSIVE;
    r->flags = flags;
    if (kind_of(r->key) == 'p') {
        const char *path = r->key + 5;
        size_t root = drive_root_len(path);
        struct stat st;
        if (root) {
            char mnt[64];
            if (root < sizeof mnt) {
                memcpy(mnt, path, root);
                mnt[root] = 0;
                if (stat(mnt, &st) == 0) {
                    r->dev = (uint64_t)st.st_dev;
                    r->rel = (uint16_t)(5 + root);
                }
            }
        }
    }
    return 0;
}

/* a and b overlap as paths: one equals the other or is a folder above it. */
static int prefix_overlap(const char *a, const char *b, int ci) {
    size_t la = strlen(a), lb = strlen(b), n = la < lb ? la : lb;
    const char *lng = la < lb ? b : a;
    int eq = ci ? strncasecmp(a, b, n) == 0 : strncmp(a, b, n) == 0;
    if (!eq) return 0;
    if (la == lb) return 1;
    if (n == 1 && (la < lb ? a : b)[0] == '/') return 1; /* "/" holds everything */
    return lng[n] == '/';
}

int lease_keys_overlap(const lease_req_t *a, const lease_req_t *b) {
    int ka = kind_of(a->key), kb = kind_of(b->key);
    if ((ka == 's' || ka == 't') || (kb == 's' || kb == 't'))
        return ka == kb && (ka == 't' ? strcasecmp(a->key, b->key) == 0 : strcmp(a->key, b->key) == 0);
    if (ka == 'h' || kb == 'h') return ka == kb && prefix_overlap(a->key + 6, b->key + 6, 1);
    /* path and drive keys: the part after "path:" / "drive:" */
    {
        const char *pa = a->key + (ka == 'p' ? 5 : 6), *pb = b->key + (kb == 'p' ? 5 : 6);
        int ci = folds_case(pa) && folds_case(pb);
        if (prefix_overlap(pa, pb, ci)) return 1;
        /* the same drive under another name (a USB drive that came back as /mnt/usb1) */
        if (ka == 'p' && kb == 'p' && a->dev && a->dev == b->dev && a->rel && b->rel &&
            a->rel <= strlen(a->key) && b->rel <= strlen(b->key)) {
            const char *ra = a->key + a->rel, *rb = b->key + b->rel;
            if (!*ra || !*rb) return 1; /* one is the drive root */
            return prefix_overlap(ra, rb, 1);
        }
        return 0;
    }
}

int lease_mode_verdict(const lease_req_t *held, const lease_req_t *want) {
    int kh = kind_of(held->key), kw = kind_of(want->key);
    int h = held->mode, w = want->mode;
    if (kh == 's' || kh == 't' || kw == 's' || kw == 't') return LEASE_CONFLICT;
    if (h == LEASE_EXCLUSIVE) h = LEASE_CHANGE;
    if (w == LEASE_EXCLUSIVE) w = LEASE_CHANGE;
    if (h == LEASE_CHANGE || w == LEASE_CHANGE) return LEASE_CONFLICT;
    if (h == LEASE_READ && w == LEASE_READ) return LEASE_OK;
    if (h == LEASE_WRITE && w == LEASE_WRITE) {
        if (((held->flags | want->flags) & LEASE_F_FILE) && strcmp(held->key, want->key) == 0)
            return LEASE_CONFLICT;
        return LEASE_WARN;
    }
    return LEASE_WARN; /* read and write */
}

/* The token a hit on `held` (by a request `want`) answers. */
static const char *hit_token(const entry_t *held, const lease_req_t *want, int verdict) {
    int k = kind_of(held->req.key);
    if (verdict == LEASE_WARN)
        return held->req.mode == LEASE_WRITE && want->mode == LEASE_WRITE ? "also_writing" : "still_arriving";
    if (k == 's') return !strcmp(held->req.key, "slot:install") ? "install_busy" : "slot_busy";
    if (k == 't') return "title_busy";
    if (k == 'd') return "drive_busy";
    if (k == 'h' && held->req.mode == LEASE_EXCLUSIVE) return "share_busy";
    switch (held->req.mode) {
    case LEASE_READ: return "path_reading";
    case LEASE_WRITE: return "path_writing";
    default: return "path_changing";
    }
}

/* ---- the table (all under g_mu) ---- */

static int is_online(const gather_t *g, const char *dev) {
    int i;
    if (!strcmp(dev, LEASE_DEVICE_CONSOLE)) return 1;
    if (g->nonline < 0) return 1;
    for (i = 0; i < g->nonline; i++)
        if (!strcasecmp(g->online[i], dev)) return 1;
    return 0;
}

static void drop(entry_t *e, const char *why) {
    queue_event(why, e);
    e->used = 0;
    g_rev++;
}

/* Explicit leases that ran out or whose device left: one event per lease (its first key). */
static void expire_locked(const gather_t *g, uint64_t now) {
    unsigned char dead[LEASES_MAX];
    int i, j, any = 0;
    for (i = 0; i < LEASES_MAX; i++) {
        const entry_t *e = &g_e[i];
        dead[i] = e->used && !e->implicit && (e->until_mono <= now || !is_online(g, e->owner.device));
        any |= dead[i];
    }
    if (!any) return;
    for (i = 0; i < LEASES_MAX; i++) {
        int first = 1;
        if (!dead[i]) continue;
        for (j = 0; j < i && first; j++) first = !(dead[j] && g_e[j].id == g_e[i].id);
        if (first) queue_event("lease.expired", &g_e[i]);
    }
    for (i = 0; i < LEASES_MAX; i++)
        if (dead[i]) g_e[i].used = 0;
    g_rev++;
    pthread_cond_broadcast(&g_cv);
}

static int same_impl(const entry_t *e, const lease_implicit_t *s) {
    return e->req.mode == s->req.mode && !strcmp(e->req.key, s->req.key) && !strcmp(e->owner.job, s->owner.job) &&
           !strcmp(e->owner.device, s->owner.device);
}

static int free_slots(void) {
    int i, n = 0;
    for (i = 0; i < LEASES_MAX; i++) n += !g_e[i].used;
    return n;
}

/* Slots an explicit take may still use: the table less the implicit reserve. */
static int explicit_room(void) {
    int i, used = 0;
    for (i = 0; i < LEASES_MAX; i++) used += g_e[i].used && !g_e[i].implicit;
    used = LEASES_MAX - LEASES_IMPLICIT_RESERVE - used;
    return used < free_slots() ? used : free_slots();
}

static entry_t *slot(void) {
    int i;
    for (i = 0; i < LEASES_MAX; i++)
        if (!g_e[i].used) return &g_e[i];
    return NULL;
}

/* Replaces the implicit set with g's (when the hook gave one). */
static void sync_implicit_locked(const gather_t *g) {
    int i, j, changed = 0;
    if (g->nimpl < 0) return;
    for (i = 0; i < LEASES_MAX; i++) {
        entry_t *e = &g_e[i];
        int keep = 0;
        if (!e->used || !e->implicit) continue;
        for (j = 0; j < g->nimpl && !keep; j++) keep = same_impl(e, &g->impl[j]);
        if (!keep) {
            drop(e, "lease.released");
            changed = 1;
        }
    }
    for (j = 0; j < g->nimpl; j++) {
        entry_t *e;
        int have = 0;
        for (i = 0; i < LEASES_MAX && !have; i++) have = g_e[i].used && g_e[i].implicit && same_impl(&g_e[i], &g->impl[j]);
        if (have || !(e = slot())) continue;
        memset(e, 0, sizeof *e);
        e->used = 1;
        e->implicit = 1;
        e->id = g_next_id++;
        e->req = g->impl[j].req;
        e->owner = g->impl[j].owner;
        snprintf(e->label, sizeof e->label, "%s", g->impl[j].label);
        g_rev++;
        queue_event("lease.taken", e);
    }
    if (changed) pthread_cond_broadcast(&g_cv);
}

/* The caller's own work does not stand in its way:
 *   - the same job (a job.copy sent again resumes; its own implicit lease must not refuse it);
 *   - an explicit lease of the same device and client; client "*" (an RPC from a device, which
 *     names no window) is any client of that device, but never of the console, whose own work
 *     (Minion's queue, the page's installs) must stop the page's buttons. */
static int is_self(const entry_t *e, const lease_owner_t *caller) {
    if (!caller) return 0;
    if (caller->job[0] && e->owner.job[0] && !strcmp(caller->job, e->owner.job) &&
        !strcasecmp(e->owner.device, caller->device))
        return 1;
    if (e->implicit || !caller->client[0] || strcasecmp(e->owner.device, caller->device) != 0) return 0;
    if (!strcmp(caller->client, "*")) return strcmp(caller->device, LEASE_DEVICE_CONSOLE) != 0;
    return !strcmp(e->owner.client, caller->client);
}

static void fill_hit(lease_hit_t *h, const entry_t *e, const char *token) {
    memset(h, 0, sizeof *h);
    h->token = token;
    h->id = e->id;
    h->mode = e->req.mode;
    h->implicit = e->implicit;
    snprintf(h->key, sizeof h->key, "%s", e->req.key);
    h->owner = e->owner;
    snprintf(h->label, sizeof h->label, "%s", e->label);
}

/* The first conflict of keys against the table, or LEASE_OK / LEASE_WARN. */
static int check_locked(const lease_req_t *keys, int n, const lease_owner_t *caller, lease_hit_t *hit,
                        lease_hit_t *warn, int max_warn, int *nwarn) {
    int i, k, verdict = LEASE_OK;
    if (nwarn) *nwarn = 0;
    for (k = 0; k < n; k++) {
        for (i = 0; i < LEASES_MAX; i++) {
            const entry_t *e = &g_e[i];
            int v;
            if (!e->used || is_self(e, caller) || !lease_keys_overlap(&e->req, &keys[k])) continue;
            v = lease_mode_verdict(&e->req, &keys[k]);
            if (v == LEASE_CONFLICT) {
                if (hit) fill_hit(hit, e, hit_token(e, &keys[k], v));
                return LEASE_CONFLICT;
            }
            if (v == LEASE_WARN) {
                verdict = LEASE_WARN;
                if (warn && nwarn && *nwarn < max_warn) fill_hit(&warn[(*nwarn)++], e, hit_token(e, &keys[k], v));
            }
        }
    }
    return verdict;
}

/* Names the holders in hits, with the mutex released. */
static void name_hit(lease_hit_t *h) {
    lease_runtime_t rt;
    if (!h) return;
    if (!strcmp(h->owner.device, LEASE_DEVICE_CONSOLE)) {
        snprintf(h->device_name, sizeof h->device_name, "%s", LEASE_CONSOLE_NAME);
        return;
    }
    pthread_mutex_lock(&g_mu);
    rt = g_rt;
    pthread_mutex_unlock(&g_mu);
    if (!rt.name || rt.name(h->owner.device, h->device_name, sizeof h->device_name) <= 0 || !h->device_name[0])
        snprintf(h->device_name, sizeof h->device_name, "Another device");
}

/* ---- the API ---- */

static int valid_keys(const lease_req_t *keys, int n) {
    int i;
    if (!keys || n <= 0 || n > LEASE_KEYS_PER_TAKE) return 0;
    for (i = 0; i < n; i++)
        if (!kind_of(keys[i].key) || keys[i].mode < LEASE_READ || keys[i].mode > LEASE_EXCLUSIVE) return 0;
    return 1;
}

int leases_take(const lease_req_t *keys, int n, const lease_owner_t *owner, const char *label, uint32_t ttl_s,
                uint32_t wait_ms, uint64_t *id, lease_hit_t *hit, lease_hit_t *warn, int max_warn, int *nwarn) {
    uint64_t deadline;
    int waiting = 0, r = 0, i;
    if (nwarn) *nwarn = 0;
    if (!valid_keys(keys, n) || !owner || !owner->device[0]) return -1;
    if (ttl_s == 0) ttl_s = LEASE_TTL_DEFAULT_S;
    if (ttl_s > LEASE_TTL_MAX_S) ttl_s = LEASE_TTL_MAX_S;
    if (wait_ms > LEASE_WAIT_MAX_MS) wait_ms = LEASE_WAIT_MAX_MS;
    deadline = real_mono_ms() + wait_ms;
    for (;;) {
        gather_t g;
        int v;
        gather(&g, 1);
        pthread_mutex_lock(&g_mu);
        sync_implicit_locked(&g);
        expire_locked(&g, mono_ms());
        v = check_locked(keys, n, owner, hit, warn, max_warn, nwarn);
        if (v != LEASE_CONFLICT) {
            if (explicit_room() < n) {
                r = -1;
            } else {
                uint64_t lid = g_next_id++;
                for (i = 0; i < n; i++) {
                    entry_t *e = slot();
                    memset(e, 0, sizeof *e);
                    e->used = 1;
                    e->id = lid;
                    e->until_mono = mono_ms() + (uint64_t)ttl_s * 1000u;
                    e->req = keys[i];
                    e->owner = *owner;
                    snprintf(e->label, sizeof e->label, "%s", label ? label : "");
                    if (i == 0) queue_event("lease.taken", e);
                }
                g_rev++;
                if (id) *id = lid;
                r = 1;
            }
        } else if (wait_ms && real_mono_ms() < deadline) {
            if (!waiting) {
                if (g_waiters >= LEASE_WAITERS_MAX) {
                    r = -2;
                } else {
                    g_waiters++;
                    waiting = 1;
                }
            }
            if (waiting) {
                struct timespec ts;
                uint64_t left = deadline - real_mono_ms();
                if (left > 1000) left = 1000;
                clock_gettime(CLOCK_REALTIME, &ts);
                ts.tv_sec += (time_t)(left / 1000);
                ts.tv_nsec += (long)(left % 1000) * 1000000L;
                if (ts.tv_nsec >= 1000000000L) {
                    ts.tv_sec++;
                    ts.tv_nsec -= 1000000000L;
                }
                (void)pthread_cond_timedwait(&g_cv, &g_mu, &ts);
                pthread_mutex_unlock(&g_mu);
                gather_free(&g);
                flush_events();
                continue;
            }
        } else {
            r = 0;
        }
        if (waiting) g_waiters--;
        pthread_mutex_unlock(&g_mu);
        gather_free(&g);
        flush_events();
        break;
    }
    if (r == 0) name_hit(hit);
    if (nwarn)
        for (i = 0; i < *nwarn; i++) name_hit(&warn[i]);
    return r;
}

int leases_renew(uint64_t id, const lease_owner_t *owner, uint32_t ttl_s) {
    gather_t g;
    int i, got = 0;
    if (ttl_s == 0) ttl_s = LEASE_TTL_DEFAULT_S;
    if (ttl_s > LEASE_TTL_MAX_S) ttl_s = LEASE_TTL_MAX_S;
    gather(&g, 0);
    pthread_mutex_lock(&g_mu);
    expire_locked(&g, mono_ms());
    for (i = 0; i < LEASES_MAX; i++) {
        entry_t *e = &g_e[i];
        if (!e->used || e->implicit || e->id != id) continue;
        if (owner && (strcasecmp(e->owner.device, owner->device) != 0)) continue;
        e->until_mono = mono_ms() + (uint64_t)ttl_s * 1000u;
        got = 1;
    }
    pthread_mutex_unlock(&g_mu);
    gather_free(&g);
    flush_events();
    return got;
}

int leases_release(uint64_t id, const lease_owner_t *owner) {
    int i, got = 0;
    pthread_mutex_lock(&g_mu);
    for (i = 0; i < LEASES_MAX; i++) {
        entry_t *e = &g_e[i];
        if (!e->used || e->implicit || e->id != id) continue;
        if (owner && strcasecmp(e->owner.device, owner->device) != 0) continue;
        if (!got) queue_event("lease.released", e);
        e->used = 0;
        got = 1;
    }
    if (got) {
        g_rev++;
        pthread_cond_broadcast(&g_cv);
    }
    pthread_mutex_unlock(&g_mu);
    flush_events();
    return got;
}

int leases_check(const lease_req_t *keys, int n, const lease_owner_t *caller, lease_hit_t *hit, lease_hit_t *warn,
                 int max_warn, int *nwarn) {
    gather_t g;
    int v, i;
    if (nwarn) *nwarn = 0;
    if (!valid_keys(keys, n)) return LEASE_OK;
    gather(&g, 1);
    pthread_mutex_lock(&g_mu);
    sync_implicit_locked(&g);
    expire_locked(&g, mono_ms());
    v = check_locked(keys, n, caller, hit, warn, max_warn, nwarn);
    pthread_mutex_unlock(&g_mu);
    gather_free(&g);
    flush_events();
    if (v == LEASE_CONFLICT) name_hit(hit);
    if (nwarn)
        for (i = 0; i < *nwarn; i++) name_hit(&warn[i]);
    return v;
}

int leases_only_own_job(const lease_req_t *keys, int n, const lease_owner_t *caller, const lease_hit_t *hit,
                        lease_hit_t *other) {
    lease_owner_t self;
    if (!caller || !hit || !hit->implicit || !hit->owner.job[0] || strcasecmp(hit->owner.device, caller->device) != 0) {
        if (other && hit) *other = *hit;
        return 0;
    }
    self = *caller;
    snprintf(self.job, sizeof self.job, "%s", hit->owner.job);
    /* is_self skips exactly that job's leases on the caller's device; anything left is someone else */
    return leases_check(keys, n, &self, other, NULL, 0, NULL) != LEASE_CONFLICT;
}

int leases_check_quick(const lease_req_t *keys, int n) { return leases_check_quick_self(keys, n, NULL); }

int leases_check_quick_self(const lease_req_t *keys, int n, const lease_owner_t *self) {
    gather_t g;
    int v;
    if (!valid_keys(keys, n)) return LEASE_OK;
    memset(&g, 0, sizeof g);
    g.nonline = -1; /* no hook: only time runs a lease out here */
    g.nimpl = -1;
    pthread_mutex_lock(&g_mu);
    expire_locked(&g, mono_ms());
    v = check_locked(keys, n, self, NULL, NULL, 0, NULL);
    pthread_mutex_unlock(&g_mu);
    flush_events();
    return v;
}

int leases_drop_job(const char *job) {
    int i, n = 0;
    if (!job || !job[0]) return 0;
    pthread_mutex_lock(&g_mu);
    for (i = 0; i < LEASES_MAX; i++) {
        entry_t *e = &g_e[i];
        if (!e->used || !e->implicit || strcmp(e->owner.job, job) != 0) continue;
        drop(e, "lease.released");
        n++;
    }
    if (n) pthread_cond_broadcast(&g_cv);
    pthread_mutex_unlock(&g_mu);
    flush_events();
    return n;
}

int leases_fence_ok(uint64_t id) {
    gather_t g;
    int i, held = 0;
    gather(&g, 0);
    pthread_mutex_lock(&g_mu);
    expire_locked(&g, mono_ms());
    for (i = 0; i < LEASES_MAX && !held; i++) held = g_e[i].used && g_e[i].id == id;
    pthread_mutex_unlock(&g_mu);
    gather_free(&g);
    flush_events();
    return id != 0 && held;
}

void leases_refresh(void) {
    gather_t g;
    gather(&g, 1);
    pthread_mutex_lock(&g_mu);
    sync_implicit_locked(&g);
    expire_locked(&g, mono_ms());
    pthread_mutex_unlock(&g_mu);
    gather_free(&g);
    flush_events();
}

uint64_t leases_rev(void) {
    uint64_t r;
    pthread_mutex_lock(&g_mu);
    r = g_rev;
    pthread_mutex_unlock(&g_mu);
    return r;
}

int leases_count(void) {
    int i, n = 0;
    pthread_mutex_lock(&g_mu);
    for (i = 0; i < LEASES_MAX; i++) n += g_e[i].used;
    pthread_mutex_unlock(&g_mu);
    return n;
}

/* ---- JSON ---- */

typedef struct {
    char *p;
    size_t len, cap;
    int err;
} jb_t;

static void jb_put(jb_t *b, const char *fmt, ...) {
    va_list ap;
    int k;
    if (b->err) return;
    va_start(ap, fmt);
    k = vsnprintf(b->p + b->len, b->cap - b->len, fmt, ap);
    va_end(ap);
    if (k < 0 || (size_t)k >= b->cap - b->len) b->err = 1;
    else b->len += (size_t)k;
}

static void jb_str(jb_t *b, const char *s) {
    size_t n;
    if (b->err) return;
    if (b->len + 2 >= b->cap) {
        b->err = 1;
        return;
    }
    b->p[b->len++] = '"';
    n = webui_json_escape(b->p + b->len, b->cap - b->len, s, strlen(s));
    if (n + 2 > b->cap - b->len) {
        b->err = 1;
        return;
    }
    b->len += n;
    b->p[b->len++] = '"';
    b->p[b->len] = 0;
}

int leases_list_json(char *out, size_t cap) {
    entry_t *copy = malloc(sizeof g_e);
    gather_t g;
    jb_t b = { out, 0, cap, 0 };
    int i, n = 0, first = 1;
    uint64_t now_m, now_w;
    if (!copy || !cap) {
        free(copy);
        return -1;
    }
    out[0] = 0;
    gather(&g, 1);
    pthread_mutex_lock(&g_mu);
    sync_implicit_locked(&g);
    expire_locked(&g, mono_ms());
    for (i = 0; i < LEASES_MAX; i++)
        if (g_e[i].used) copy[n++] = g_e[i];
    pthread_mutex_unlock(&g_mu);
    gather_free(&g);
    flush_events();
    now_m = mono_ms();
    now_w = wall_ms();
    for (i = 0; i < n; i++) {
        const entry_t *e = &copy[i];
        lease_hit_t h;
        memset(&h, 0, sizeof h);
        h.owner = e->owner;
        name_hit(&h);
        jb_put(&b, "%s{\"id\":%llu,\"key\":", first ? "" : ",", (unsigned long long)e->id);
        jb_str(&b, e->req.key);
        jb_put(&b, ",\"mode\":\"%s\",\"surface\":", mode_name(e->req.mode));
        jb_str(&b, e->owner.surface);
        jb_put(&b, ",\"device\":");
        jb_str(&b, e->owner.device);
        jb_put(&b, ",\"device_name\":");
        jb_str(&b, h.device_name);
        jb_put(&b, ",\"client\":");
        jb_str(&b, e->owner.client);
        jb_put(&b, ",\"job\":");
        jb_str(&b, e->owner.job);
        jb_put(&b, ",\"label\":");
        jb_str(&b, e->label);
        jb_put(&b, ",\"implicit\":%s,\"until\":%llu,\"file\":%s}", e->implicit ? "true" : "false",
               (unsigned long long)(e->implicit ? 0 : (e->until_mono > now_m ? now_w + (e->until_mono - now_m) : now_w)),
               (e->req.flags & LEASE_F_FILE) ? "true" : "false");
        first = 0;
    }
    free(copy);
    return b.err ? -1 : (int)b.len;
}

/* The last part of a key's path, for messages. */
static const char *key_name(const char *key, char *out, size_t cap) {
    const char *v = strchr(key, ':'), *s;
    size_t n;
    v = v ? v + 1 : key;
    n = strlen(v);
    while (n > 1 && v[n - 1] == '/') n--;
    s = v + n;
    while (s > v && s[-1] != '/') s--;
    snprintf(out, cap, "%.*s", (int)(v + n - s), s);
    return out;
}

const char *lease_message(const lease_hit_t *h, const char *name, char *out, size_t cap) {
    char nm[256];
    const char *who = h->device_name[0] ? h->device_name : "Another device";
    const char *what = h->label[0] ? h->label : "";
    const char *t = h->token ? h->token : "";
    if (!name || !*name) name = key_name(h->key, nm, sizeof nm);
    if (!strcmp(t, "install_busy"))
        snprintf(out, cap, "%s is installing on this PS5%s%s%s. Try again when it's done.", who, what[0] ? " (" : "", what, what[0] ? ")" : "");
    else if (!strcmp(t, "title_busy"))
        snprintf(out, cap, "This game is already being installed or changed (by %s%s%s).", who, what[0] ? ": " : "", what);
    else if (!strcmp(t, "path_writing"))
        snprintf(out, cap,
                 "%s is still being copied to the PS5 from %s. Stop that copy first, or try again when it finishes.",
                 name, who);
    else if (!strcmp(t, "path_reading"))
        snprintf(out, cap, "%s is using %s right now%s%s. You can move or delete it after that.", who, name,
                 what[0] ? ": " : "", what);
    else if (!strcmp(t, "path_changing"))
        snprintf(out, cap, "%s is moving or deleting %s right now.", who, name);
    else if (!strcmp(t, "drive_busy"))
        snprintf(out, cap, "%s is using this drive right now%s%s.", who, what[0] ? ": " : "", what);
    else if (!strcmp(t, "also_writing"))
        snprintf(out, cap, "%s is also copying into this folder.", who);
    else if (!strcmp(t, "still_arriving"))
        snprintf(out, cap, "%s is still arriving. The copy may be incomplete.", name);
    else
        snprintf(out, cap, "%s is using this right now%s%s.", who, what[0] ? ": " : "", what);
    return out;
}

static void hit_json(jb_t *b, const lease_hit_t *h) {
    char msg[512];
    jb_put(b, "{\"token\":");
    jb_str(b, h->token ? h->token : "");
    jb_put(b, ",\"key\":");
    jb_str(b, h->key);
    jb_put(b, ",\"mode\":\"%s\",\"id\":%llu,\"implicit\":%s,\"surface\":", mode_name(h->mode), (unsigned long long)h->id,
           h->implicit ? "true" : "false");
    jb_str(b, h->owner.surface);
    jb_put(b, ",\"device\":");
    jb_str(b, h->owner.device);
    jb_put(b, ",\"device_name\":");
    jb_str(b, h->device_name);
    jb_put(b, ",\"label\":");
    jb_str(b, h->label);
    jb_put(b, ",\"message\":");
    jb_str(b, lease_message(h, NULL, msg, sizeof msg));
    jb_put(b, "}");
}

/* The next object of an array span: *obj at '{', *olen through '}'. 1, 0 at the end, -1 malformed. */
static int next_obj(const char *arr, size_t len, size_t *pos, const char **obj, size_t *olen) {
    size_t i = *pos ? *pos : 1, start;
    int depth = 0, instr = 0;
    while (i < len && (arr[i] == ' ' || arr[i] == ',' || arr[i] == '\n' || arr[i] == '\t' || arr[i] == '\r')) i++;
    if (i >= len || arr[i] == ']') return 0;
    if (arr[i] != '{') return -1;
    start = i;
    for (; i < len; i++) {
        char c = arr[i];
        if (instr) {
            if (c == '\\') i++;
            else if (c == '"') instr = 0;
            continue;
        }
        if (c == '"') instr = 1;
        else if (c == '{') depth++;
        else if (c == '}' && --depth == 0) {
            *obj = arr + start;
            *olen = i - start + 1;
            *pos = i + 1;
            return 1;
        }
    }
    return -1;
}

/* keys:[{key,mode,file}] -> reqs. Count, or -1. */
static int parse_keys(const char *body, size_t n, lease_req_t *reqs, int max) {
    const char *arr, *o;
    size_t al, ol, pos = 0;
    int k = 0, r;
    if (webui_json_array(body, n, "keys", &arr, &al) != 1) return -1;
    while ((r = next_obj(arr, al, &pos, &o, &ol)) == 1) {
        char key[LEASE_KEY_MAX], mode[16];
        int file = 0, m = 0;
        if (k == max) return -1;
        if (webui_json_str(o, ol, "key", key, sizeof key) != 1) return -1;
        if (webui_json_str(o, ol, "mode", mode, sizeof mode) == 1 && !(m = mode_of(mode))) return -1;
        (void)webui_json_bool(o, ol, "file", &file);
        if (lease_req_fill(&reqs[k], key, m, file ? LEASE_F_FILE : 0) != 0) return -1;
        k++;
    }
    return r < 0 || k == 0 ? -1 : k;
}

static int err_reply(char *out, size_t cap, const char *tok) {
    int k = snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\"}", tok);
    return k < 0 || (size_t)k >= cap ? -1 : k;
}

int leases_call(const char *caller_hex, const char *body, size_t n, char *out, size_t cap) {
    char op[16];
    lease_owner_t owner;
    jb_t b = { out, 0, cap, 0 };
    uint64_t id = 0, ttl = LEASE_TTL_DEFAULT_S, wait = 0;
    if (!out || cap < 64) return -1;
    out[0] = 0;
    if (!body || webui_json_str(body, n, "op", op, sizeof op) != 1) return err_reply(out, cap, "bad_request");
    memset(&owner, 0, sizeof owner);
    snprintf(owner.device, sizeof owner.device, "%s", caller_hex && caller_hex[0] ? caller_hex : LEASE_DEVICE_CONSOLE);
    if (webui_json_str(body, n, "surface", owner.surface, sizeof owner.surface) != 1) snprintf(owner.surface, sizeof owner.surface, "app");
    if (webui_json_str(body, n, "client", owner.client, sizeof owner.client) != 1) owner.client[0] = 0;
    if (webui_json_str(body, n, "job", owner.job, sizeof owner.job) != 1) owner.job[0] = 0;
    (void)webui_json_u64(body, n, "id", &id);
    (void)webui_json_u64(body, n, "ttl", &ttl);
    (void)webui_json_u64(body, n, "wait_ms", &wait);
    if (ttl == 0) ttl = LEASE_TTL_DEFAULT_S; /* as leases_take applies it: the reply's "until" says so too */
    if (ttl > LEASE_TTL_MAX_S) ttl = LEASE_TTL_MAX_S;
    if (!strcmp(op, "take") || !strcmp(op, "check")) {
        lease_req_t *reqs = calloc(LEASE_KEYS_PER_TAKE, sizeof *reqs);
        lease_hit_t *hit = calloc(1, sizeof *hit), *warn = calloc(4, sizeof *warn);
        char label[LEASE_LABEL_MAX];
        int k, r, nw = 0, i;
        if (!reqs || !hit || !warn) {
            free(reqs);
            free(hit);
            free(warn);
            return err_reply(out, cap, "out_of_memory");
        }
        k = parse_keys(body, n, reqs, LEASE_KEYS_PER_TAKE);
        if (k < 0) {
            free(reqs);
            free(hit);
            free(warn);
            return err_reply(out, cap, "bad_keys");
        }
        if (!strcmp(op, "take")) {
            if (webui_json_str(body, n, "label", label, sizeof label) != 1) label[0] = 0;
            r = leases_take(reqs, k, &owner, label, (uint32_t)ttl, (uint32_t)wait, &id, hit, warn, 4, &nw);
            if (r == -1) jb_put(&b, "{\"ok\":false,\"err\":\"leases_full\"}");
            else if (r == -2) jb_put(&b, "{\"ok\":false,\"err\":\"busy_waiters\"}");
            else if (r == 0) {
                jb_put(&b, "{\"ok\":true,\"got\":false,\"conflict\":");
                hit_json(&b, hit);
                jb_put(&b, "}");
            } else {
                jb_put(&b, "{\"ok\":true,\"got\":true,\"id\":%llu,\"until\":%llu,\"warn\":[", (unsigned long long)id,
                       (unsigned long long)(wall_ms() + ttl * 1000u));
                for (i = 0; i < nw; i++) {
                    if (i) jb_put(&b, ",");
                    hit_json(&b, &warn[i]);
                }
                jb_put(&b, "]}");
            }
        } else {
            r = leases_check(reqs, k, &owner, hit, warn, 4, &nw);
            if (r == LEASE_CONFLICT) {
                jb_put(&b, "{\"ok\":true,\"free\":false,\"conflict\":");
                hit_json(&b, hit);
                jb_put(&b, "}");
            } else {
                jb_put(&b, "{\"ok\":true,\"free\":true,\"warn\":[");
                for (i = 0; i < nw; i++) {
                    if (i) jb_put(&b, ",");
                    hit_json(&b, &warn[i]);
                }
                jb_put(&b, "]}");
            }
        }
        free(reqs);
        free(hit);
        free(warn);
    } else if (!strcmp(op, "renew")) {
        if (leases_renew(id, &owner, (uint32_t)ttl))
            jb_put(&b, "{\"ok\":true,\"got\":true,\"until\":%llu}", (unsigned long long)(wall_ms() + ttl * 1000u));
        else
            jb_put(&b, "{\"ok\":true,\"got\":false,\"err\":\"lease_unknown\"}");
    } else if (!strcmp(op, "release")) {
        (void)leases_release(id, &owner);
        jb_put(&b, "{\"ok\":true}");
    } else if (!strcmp(op, "fence")) {
        jb_put(&b, "{\"ok\":true,\"held\":%s}", leases_fence_ok(id) ? "true" : "false");
    } else if (!strcmp(op, "list")) {
        int k;
        jb_put(&b, "{\"ok\":true,\"rev\":%llu,\"leases\":[", (unsigned long long)leases_rev());
        if (!b.err) {
            k = leases_list_json(out + b.len, cap - b.len);
            if (k < 0) b.err = 1;
            else b.len += (size_t)k;
        }
        jb_put(&b, "]}");
    } else {
        return err_reply(out, cap, "bad_op");
    }
    return b.err ? err_reply(out, cap, "reply_too_large") : (int)b.len;
}
