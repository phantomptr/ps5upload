/* STAND-IN for the helper's lease table (payload/src/leases.c on the sync-layer branch), implementing
 * only the part of include/leases.h that Minion's library care calls:
 *   lease_canon_key, lease_req_fill, lease_keys_overlap, lease_mode_verdict, leases_set_runtime,
 *   leases_reset, leases_take, leases_release, leases_fence_ok, leases_list_json, lease_path_in_use,
 *   lease_message.
 * Same contract (leaf mutex, fencing ids that only rise, implicit leases from the runtime hook gathered
 * before the mutex, fail closed when full), without owners' liveness, renew, waiting, events or the
 * management method. DELETE THIS FILE when leases.c is merged: the two define the same symbols, so
 * the link fails loudly instead of quietly running the stand-in. Host-tested through
 * payload/tests/library_care_selftest.c. */
#include "leases.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>

#define FB_IMPLICIT_MAX 32

typedef struct {
    uint64_t id, until_ms;
    lease_req_t req;
    lease_owner_t owner;
    char label[LEASE_LABEL_MAX];
} fb_slot_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static fb_slot_t g_slot[LEASES_MAX];
static uint64_t g_next_id = 1;
static lease_runtime_t g_rt;

static uint64_t real_mono(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static uint64_t mono(void) { return g_rt.mono_ms ? g_rt.mono_ms() : real_mono(); }

void leases_set_runtime(const lease_runtime_t *rt) {
    pthread_mutex_lock(&g_mu);
    if (rt) g_rt = *rt;
    else memset(&g_rt, 0, sizeof g_rt);
    pthread_mutex_unlock(&g_mu);
}

void leases_reset(uint64_t id_base) {
    pthread_mutex_lock(&g_mu);
    memset(g_slot, 0, sizeof g_slot);
    if (id_base >= g_next_id) g_next_id = id_base ? id_base : 1;
    pthread_mutex_unlock(&g_mu);
}

static int case_folded_drive(const char *p) {
    return (!strncmp(p, "/mnt/usb", 8) || !strncmp(p, "/mnt/ext", 8)) && p[8] >= '0' && p[8] <= '9';
}

/* "/data//x/" -> "/data/x"; ".." or "." parts refused. */
static int canon_path(const char *in, char *out, size_t cap) {
    size_t o = 0;
    const char *s = in;
    if (in[0] != '/') return -1;
    while (*s) {
        const char *e;
        size_t l;
        while (*s == '/') s++;
        if (!*s) break;
        e = strchr(s, '/');
        l = e ? (size_t)(e - s) : strlen(s);
        if ((l == 1 && s[0] == '.') || (l == 2 && s[0] == '.' && s[1] == '.')) return -1;
        if (o + l + 2 > cap) return -1;
        out[o++] = '/';
        memcpy(out + o, s, l);
        o += l;
        s += l;
    }
    if (!o) {
        if (cap < 2) return -1;
        out[o++] = '/';
    }
    out[o] = '\0';
    return 0;
}

int lease_canon_key(const char *in, char *out, size_t cap, int *mode_hint) {
    char tmp[LEASE_KEY_MAX];
    int k;
    if (!in || !out || cap < 8) return -1;
    if (!strcmp(in, "install")) {
        if (mode_hint) *mode_hint = LEASE_EXCLUSIVE;
        return snprintf(out, cap, "slot:install") < (int)cap ? 0 : -1;
    }
    if (!strncmp(in, "write:", 6)) {
        if (mode_hint) *mode_hint = LEASE_WRITE;
        if (canon_path(in + 6, tmp, sizeof tmp) != 0) return -1;
        k = snprintf(out, cap, "path:%s", tmp);
        return k < 0 || (size_t)k >= cap ? -1 : 0;
    }
    if (!strncmp(in, "path:", 5) || !strncmp(in, "drive:", 6)) {
        size_t pre = in[0] == 'p' ? 5 : 6;
        if (canon_path(in + pre, tmp, sizeof tmp) != 0) return -1;
        k = snprintf(out, cap, "%.*s%s", (int)pre, in, tmp);
        return k < 0 || (size_t)k >= cap ? -1 : 0;
    }
    if (!strncmp(in, "share:", 6)) {
        /* share:<scheme>://<host>/<share>[/path]: scheme, host and share lower case */
        const char *p = strstr(in + 6, "://"), *h, *sh, *rest;
        size_t i;
        if (!p || p == in + 6) return -1;
        h = p + 3;
        sh = strchr(h, '/');
        if (!sh || sh == h) return -1;
        rest = strchr(sh + 1, '/');
        if (sh[1] == '\0' || sh[1] == '/') return -1;
        if (rest && rest[1] && canon_path(rest, tmp, sizeof tmp) != 0) return -1;
        k = snprintf(out, cap, "share:%.*s", (int)((rest ? rest : sh + strlen(sh)) - (in + 6)), in + 6);
        if (k < 0 || (size_t)k >= cap) return -1;
        for (i = 6; out[i]; i++)
            if (out[i] >= 'A' && out[i] <= 'Z') out[i] = (char)(out[i] + 32);
        if (rest && rest[1]) {
            size_t l = strlen(out);
            if (l + strlen(tmp) + 1 > cap) return -1;
            memcpy(out + l, tmp, strlen(tmp) + 1);
        }
        return 0;
    }
    if (!strncmp(in, "slot:", 5) || !strncmp(in, "title:", 6)) {
        size_t i;
        if (!in[strcspn(in, ":") + 1]) return -1;
        k = snprintf(out, cap, "%s", in);
        if (k < 0 || (size_t)k >= cap) return -1;
        if (in[0] == 't')
            for (i = 6; out[i]; i++)
                if (out[i] >= 'a' && out[i] <= 'z') out[i] = (char)(out[i] - 32);
        return 0;
    }
    return -1;
}

int lease_req_fill(lease_req_t *r, const char *key, int mode, unsigned flags) {
    int hint = 0;
    memset(r, 0, sizeof *r);
    if (lease_canon_key(key, r->key, sizeof r->key, &hint) != 0) return -1;
    r->mode = hint ? hint : mode;
    r->flags = flags;
    return 0;
}

static int above_or_same(const char *a, const char *b, int fold) {
    size_t al = strlen(a);
    if (al == 1 && a[0] == '/') return 1;
    if ((fold ? strncasecmp(a, b, al) : strncmp(a, b, al)) != 0) return 0;
    return b[al] == '\0' || b[al] == '/';
}

static int paths_overlap(const char *a, const char *b, int fold) {
    return above_or_same(a, b, fold) || above_or_same(b, a, fold);
}

int lease_keys_overlap(const lease_req_t *a, const lease_req_t *b) {
    const char *x = a->key, *y = b->key;
    if (!strncmp(x, "path:", 5) && !strncmp(y, "path:", 5))
        return paths_overlap(x + 5, y + 5, case_folded_drive(x + 5) || case_folded_drive(y + 5));
    if (!strncmp(x, "share:", 6) && !strncmp(y, "share:", 6)) {
        /* the share part is "<scheme>://<host>/<share>"; the path follows its 4th '/' */
        const char *px = strstr(x, "://"), *py = strstr(y, "://");
        const char *ex, *ey;
        if (!px || !py) return 0;
        ex = strchr(strchr(px + 3, '/') + 1, '/');
        ey = strchr(strchr(py + 3, '/') + 1, '/');
        {
            size_t lx = ex ? (size_t)(ex - x) : strlen(x), ly = ey ? (size_t)(ey - y) : strlen(y);
            if (lx != ly || strncasecmp(x, y, lx) != 0) return 0;
        }
        if (!ex || !ey) return 1; /* the share's top is above everything on it */
        return paths_overlap(ex, ey, 1);
    }
    if (!strncmp(x, "drive:", 6) && !strncmp(y, "path:", 5)) return above_or_same(x + 6, y + 5, 1);
    if (!strncmp(y, "drive:", 6) && !strncmp(x, "path:", 5)) return above_or_same(y + 6, x + 5, 1);
    if (!strncmp(x, "drive:", 6) && !strncmp(y, "drive:", 6)) return !strcasecmp(x, y);
    if ((!strncmp(x, "slot:", 5) && !strncmp(y, "slot:", 5)) || (!strncmp(x, "title:", 6) && !strncmp(y, "title:", 6)))
        return !strcasecmp(x, y);
    return 0;
}

int lease_mode_verdict(const lease_req_t *held, const lease_req_t *want) {
    int h = held->mode, w = want->mode;
    if (!strncmp(held->key, "slot:", 5) || !strncmp(held->key, "title:", 6)) return LEASE_CONFLICT;
    if (h == LEASE_EXCLUSIVE || w == LEASE_EXCLUSIVE || h == LEASE_CHANGE || w == LEASE_CHANGE) return LEASE_CONFLICT;
    if (h == LEASE_READ && w == LEASE_READ) return LEASE_OK;
    if (h == LEASE_WRITE && w == LEASE_WRITE && !strcmp(held->key, want->key) &&
        ((held->flags | want->flags) & LEASE_F_FILE))
        return LEASE_CONFLICT;
    return LEASE_WARN;
}

static const char *token_for(const lease_req_t *held) {
    if (!strncmp(held->key, "slot:install", 12)) return "install_busy";
    if (!strncmp(held->key, "slot:", 5)) return "slot_busy";
    if (!strncmp(held->key, "title:", 6)) return "title_busy";
    if (!strncmp(held->key, "drive:", 6)) return "drive_busy";
    if (held->mode == LEASE_WRITE) return "path_writing";
    if (held->mode == LEASE_READ) return "path_reading";
    return "path_changing";
}

static void fill_hit(lease_hit_t *hit, const lease_req_t *req, const lease_owner_t *owner, const char *label,
                     uint64_t id, int implicit) {
    if (!hit) return;
    memset(hit, 0, sizeof *hit);
    hit->token = token_for(req);
    hit->id = id;
    hit->mode = req->mode;
    hit->implicit = implicit;
    snprintf(hit->key, sizeof hit->key, "%s", req->key);
    if (owner) hit->owner = *owner;
    snprintf(hit->device_name, sizeof hit->device_name, "%s",
             owner && !strcmp(owner->device, LEASE_DEVICE_CONSOLE) ? LEASE_CONSOLE_NAME : "Another device");
    snprintf(hit->label, sizeof hit->label, "%s", label ? label : "");
}

static int same_owner(const lease_owner_t *a, const lease_owner_t *b) {
    return a && b && a->device[0] && !strcmp(a->device, b->device) && !strcmp(a->client, b->client) &&
           !strcmp(a->job, b->job);
}

int leases_take(const lease_req_t *keys, int n, const lease_owner_t *owner, const char *label, uint32_t ttl_s,
                uint32_t wait_ms, uint64_t *id, lease_hit_t *hit, lease_hit_t *warn, int max_warn, int *nwarn) {
    lease_implicit_t *imp = NULL;
    int nimp = 0, i, j, free_needed = n, rc = 1;
    uint64_t now;
    int (*implicit)(struct lease_implicit_s *, int);
    (void)wait_ms;
    if (nwarn) *nwarn = 0;
    if (!keys || n <= 0 || n > LEASE_KEYS_PER_TAKE || !id) return -1;
    pthread_mutex_lock(&g_mu);
    implicit = g_rt.implicit;
    pthread_mutex_unlock(&g_mu);
    /* implicit leases are gathered before the mutex: it is a leaf */
    if (implicit) {
        imp = calloc(FB_IMPLICIT_MAX, sizeof *imp);
        if (!imp) return -1;
        nimp = implicit(imp, FB_IMPLICIT_MAX);
        if (nimp < 0) {
            free(imp);
            return -1; /* could not be read: fail closed */
        }
    }
    for (j = 0; j < nimp && rc == 1; j++)
        for (i = 0; i < n && rc == 1; i++)
            if (lease_keys_overlap(&imp[j].req, &keys[i])) {
                int v = lease_mode_verdict(&imp[j].req, &keys[i]);
                if (v == LEASE_CONFLICT) {
                    fill_hit(hit, &imp[j].req, &imp[j].owner, imp[j].label, 0, 1);
                    rc = 0;
                } else if (v == LEASE_WARN && warn && nwarn && *nwarn < max_warn)
                    fill_hit(&warn[(*nwarn)++], &imp[j].req, &imp[j].owner, imp[j].label, 0, 1);
            }
    free(imp);
    if (rc != 1) return rc;
    pthread_mutex_lock(&g_mu);
    now = mono();
    for (j = 0; j < LEASES_MAX; j++) {
        fb_slot_t *s = &g_slot[j];
        if (s->id && s->until_ms <= now) memset(s, 0, sizeof *s);
        if (!s->id) {
            free_needed--;
            continue;
        }
        if (same_owner(&s->owner, owner)) continue;
        for (i = 0; i < n && rc == 1; i++)
            if (lease_keys_overlap(&s->req, &keys[i]) && lease_mode_verdict(&s->req, &keys[i]) == LEASE_CONFLICT) {
                fill_hit(hit, &s->req, &s->owner, s->label, s->id, 0);
                rc = 0;
            }
        if (rc != 1) break;
    }
    if (rc == 1 && free_needed > 0) rc = -1; /* full: fail closed */
    if (rc == 1) {
        uint64_t nid = g_next_id++;
        for (j = 0, i = 0; j < LEASES_MAX && i < n; j++) {
            fb_slot_t *s = &g_slot[j];
            if (s->id) continue;
            s->id = nid;
            s->until_ms = now + 1000u * (ttl_s ? (ttl_s > LEASE_TTL_MAX_S ? LEASE_TTL_MAX_S : ttl_s) : LEASE_TTL_DEFAULT_S);
            s->req = keys[i++];
            if (owner) s->owner = *owner;
            snprintf(s->label, sizeof s->label, "%s", label ? label : "");
        }
        *id = nid;
    }
    pthread_mutex_unlock(&g_mu);
    return rc;
}

int leases_release(uint64_t id, const lease_owner_t *owner) {
    int j, hit = 0;
    if (!id) return 0;
    pthread_mutex_lock(&g_mu);
    for (j = 0; j < LEASES_MAX; j++)
        if (g_slot[j].id == id && (!owner || same_owner(&g_slot[j].owner, owner) || !g_slot[j].owner.device[0])) {
            memset(&g_slot[j], 0, sizeof g_slot[j]);
            hit = 1;
        }
    pthread_mutex_unlock(&g_mu);
    return hit;
}

int leases_renew(uint64_t id, const lease_owner_t *owner, uint32_t ttl_s) {
    int j, hit = 0;
    uint64_t now;
    if (!id) return 0;
    if (!ttl_s) ttl_s = LEASE_TTL_DEFAULT_S;
    if (ttl_s > LEASE_TTL_MAX_S) ttl_s = LEASE_TTL_MAX_S;
    pthread_mutex_lock(&g_mu);
    now = mono();
    for (j = 0; j < LEASES_MAX; j++)
        if (g_slot[j].id == id && g_slot[j].until_ms > now && (!owner || same_owner(&g_slot[j].owner, owner))) {
            g_slot[j].until_ms = now + 1000u * ttl_s;
            hit = 1;
        }
    pthread_mutex_unlock(&g_mu);
    return hit;
}

int leases_fence_ok(uint64_t id) {
    int j, ok = 0;
    uint64_t now;
    if (!id) return 0;
    pthread_mutex_lock(&g_mu);
    now = mono();
    for (j = 0; j < LEASES_MAX && !ok; j++) ok = g_slot[j].id == id && g_slot[j].until_ms > now;
    pthread_mutex_unlock(&g_mu);
    return ok;
}

int lease_path_in_use(const char *path, lease_hit_t *hit) {
    lease_req_t r;
    char key[LEASE_KEY_MAX];
    uint64_t id = 0;
    int rc;
    if (snprintf(key, sizeof key, "path:%s", path) >= (int)sizeof key || lease_req_fill(&r, key, LEASE_CHANGE, 0) != 0)
        return 1;
    rc = leases_take(&r, 1, NULL, "", 1, 0, &id, hit, NULL, 0, NULL);
    if (rc == 1) leases_release(id, NULL);
    return rc != 1;
}

const char *lease_message(const lease_hit_t *h, const char *name, char *out, size_t cap) {
    const char *who = h && h->device_name[0] ? h->device_name : "Another device";
    const char *what = name && name[0] ? name : "This item";
    if (!h || !h->token) snprintf(out, cap, "%s is in use.", what);
    else if (!strcmp(h->token, "path_writing"))
        snprintf(out, cap, "%s is still being copied to the PS5 from %s. Stop that copy first, or try again when it finishes.",
                 what, who);
    else if (!strcmp(h->token, "path_reading"))
        snprintf(out, cap, "%s is installing from %s. You can move or delete it after the install.", who, what);
    else
        snprintf(out, cap, "%s is moving or deleting %s right now.", who, what);
    return out;
}

int leases_list_json(char *out, size_t cap) {
    size_t at = 0;
    int j;
    uint64_t now;
    if (!out || cap < 2) return -1;
    out[0] = '\0';
    pthread_mutex_lock(&g_mu);
    now = mono();
    for (j = 0; j < LEASES_MAX; j++) {
        const fb_slot_t *s = &g_slot[j];
        int k;
        if (!s->id || s->until_ms <= now) continue;
        k = snprintf(out + at, cap - at, "%s{\"id\":%llu,\"mode\":%d,\"implicit\":false}", at ? "," : "",
                     (unsigned long long)s->id, s->req.mode);
        if (k < 0 || (size_t)k >= cap - at) {
            pthread_mutex_unlock(&g_mu);
            return -1;
        }
        at += (size_t)k;
    }
    pthread_mutex_unlock(&g_mu);
    return (int)at;
}
