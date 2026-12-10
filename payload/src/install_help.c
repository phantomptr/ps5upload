/* "Install through <computer>": see include/install_help.h. Pure but for its one mutex; the clock is
 * the caller's. Host-tested by tests/install_help_selftest.c. */
#include "install_help.h"

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include "smb_shares.h"
#include "smbd_json.h"
#include "smbd_path.h"
#include "webui_codec.h"

#define ID_MAX 65
#define NAME_CAP 65
#define TEXT_MAX 128
#define TOKEN_MAX 48

typedef enum { RS_NONE = 0, RS_WAITING, RS_TAKEN, RS_RUNNING, RS_DONE, RS_FAILED } req_state_t;

typedef struct {
    uint32_t id;
    req_state_t state;
    long long at_ms; /* its last change or report */
    char share[SMB_ID_LEN + 1];
    char title[TEXT_MAX];
    int nfiles;
    char files[INSTALL_HELP_FILES][SMBP_PATH_MAX];
    int replace;
    char rename[TEXT_MAX]; /* Name on the PS5 for files[rename_at], "" none */
    int rename_at;
    int rename_all;
    int percent;
    uint64_t bytes_done; /* of the current package; 0 of 0 while not known */
    uint64_t bytes_total;
    long long began_ms; /* the first report that it runs; 0 before */
    int part;
    int cancel;
    char reason[TOKEN_MAX];
    char note[TOKEN_MAX];
} request_t;

typedef struct {
    char id[ID_MAX]; /* "" = a free slot */
    char name[NAME_CAP];
    long long seen_ms;
    int offering; /* its last word was a poll, not a bye */
    int nshares;
    char shares[SMB_SHARES_MAX][SMB_ID_LEN + 1];
    request_t r;
} slot_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static slot_t g_slot[INSTALL_HELP_ENGINES]; /* ~5 KiB each, static: never on a worker's stack */
static uint32_t g_next;

static int active(const request_t *r) {
    return r->state == RS_WAITING || r->state == RS_TAKEN || r->state == RS_RUNNING;
}

static const char *state_name(req_state_t s) {
    switch (s) {
    case RS_WAITING: return "waiting";
    case RS_TAKEN: return "taken";
    case RS_RUNNING: return "running";
    case RS_DONE: return "done";
    case RS_FAILED: return "failed";
    default: return "";
    }
}

static void end_failed(request_t *r, const char *reason, long long now) {
    r->state = RS_FAILED;
    r->at_ms = now;
    snprintf(r->reason, sizeof r->reason, "%s", reason);
}

static int offered(const slot_t *s, long long now) {
    return s->id[0] && s->offering && now - s->seen_ms < INSTALL_HELP_OFFER_MS;
}

/* The timeouts, applied before anything reads or changes the slots. Under g_mu. */
static void age(long long now) {
    int i;
    for (i = 0; i < INSTALL_HELP_ENGINES; i++) {
        slot_t *s = &g_slot[i];
        request_t *r = &s->r;
        if (!s->id[0]) continue;
        if (r->state == RS_WAITING && now - r->at_ms >= INSTALL_HELP_TAKE_MS) end_failed(r, "not_taken", now);
        else if ((r->state == RS_TAKEN || r->state == RS_RUNNING) && now - r->at_ms >= INSTALL_HELP_LOST_MS)
            end_failed(r, "lost", now);
        else if ((r->state == RS_DONE || r->state == RS_FAILED) && now - r->at_ms >= INSTALL_HELP_KEEP_MS)
            memset(r, 0, sizeof *r);
        if (!offered(s, now) && r->state == RS_NONE) memset(s, 0, sizeof *s);
    }
}

static slot_t *find(const char *id) {
    int i;
    for (i = 0; i < INSTALL_HELP_ENGINES; i++)
        if (g_slot[i].id[0] && strcmp(g_slot[i].id, id) == 0) return &g_slot[i];
    return NULL;
}

/* The engine's slot, a free one, or one whose engine is gone and has nothing running. */
static slot_t *claim(const char *id, long long now) {
    slot_t *s = find(id);
    int i;
    if (s) return s;
    for (i = 0; i < INSTALL_HELP_ENGINES && !s; i++)
        if (!g_slot[i].id[0]) s = &g_slot[i];
    for (i = 0; i < INSTALL_HELP_ENGINES && !s; i++)
        if (!offered(&g_slot[i], now) && !active(&g_slot[i].r)) s = &g_slot[i];
    if (!s) return NULL;
    memset(s, 0, sizeof *s);
    snprintf(s->id, sizeof s->id, "%s", id);
    return s;
}

static int hex_only(const char *s, size_t min, size_t max) {
    size_t i, n = strlen(s);
    if (n < min || n > max) return 0;
    for (i = 0; i < n; i++)
        if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return 0;
    return 1;
}

static int token_ok(const char *s) {
    for (; *s; s++)
        if (!((*s >= 'a' && *s <= 'z') || (*s >= '0' && *s <= '9') || *s == '_')) return 0;
    return 1;
}

static int plain_text(const char *s) {
    for (; *s; s++)
        if ((unsigned char)*s < 0x20 || *s == 0x7f) return 0;
    return 1;
}

static int is_package(const char *path) {
    const char *dot = strrchr(path, '.');
    return dot && (strcasecmp(dot, ".pkg") == 0 || strcasecmp(dot, ".fpkg") == 0);
}

/* The builder's text into out: its length, or -1 (it failed or does not fit). Frees it. */
static int finish(sj_buf_t *b, char *out, size_t cap) {
    int k = -1;
    if (!b->err && b->buf && b->len + 1 <= cap) {
        memcpy(out, b->buf, b->len + 1);
        k = (int)b->len;
    }
    sj_free(b);
    return k;
}

static int refuse(char *out, size_t cap, const char *token) {
    int k = snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\"}", token);
    return k < 0 || (size_t)k >= cap ? -1 : k;
}

static int web_fail(char *out, size_t cap, int status, const char *token) {
    snprintf(out, cap, "{\"error\":\"%s\"}", token);
    return status;
}

/* ---- the management method ---- */

/* The engine's word on the request it works on. */
static void take_report(request_t *r, const char *state, int percent, int part, uint64_t done, uint64_t total,
                        const char *reason, const char *note, long long now) {
    int lost = r->state == RS_FAILED && strcmp(r->reason, "lost") == 0;
    if (!active(r) && !lost) return;
    if (percent >= 0) r->percent = percent;
    if (part >= 0 && part < r->nfiles) r->part = part;
    r->bytes_total = total; /* an engine older than these says neither: not known */
    r->bytes_done = done > total ? total : done;
    if (note[0]) snprintf(r->note, sizeof r->note, "%s", note);
    r->reason[0] = '\0';
    r->at_ms = now;
    if (strcmp(state, "taken") == 0) r->state = RS_TAKEN;
    else if (strcmp(state, "running") == 0) {
        r->state = RS_RUNNING;
        if (!r->began_ms) r->began_ms = now > 0 ? now : 1;
    } else if (strcmp(state, "done") == 0) {
        r->state = RS_DONE;
        r->percent = 100;
    } else end_failed(r, reason[0] ? reason : "failed", now);
}

static void put_request(sj_buf_t *b, const request_t *r) {
    int i;
    sj_fmt(b, ",\"request\":{\"id\":%u", (unsigned)r->id);
    sj_kv_str(b, 1, "share", r->share);
    sj_raw(b, ",\"paths\":[");
    for (i = 0; i < r->nfiles; i++) {
        if (i) sj_raw(b, ",");
        sj_strlit(b, r->files[i]);
    }
    sj_raw(b, "]");
    sj_kv_str(b, 1, "title", r->title);
    sj_fmt(b, ",\"replace\":%s", r->replace ? "true" : "false");
    if (r->rename[0]) {
        sj_kv_str(b, 1, "rename", r->rename);
        sj_fmt(b, ",\"rename_at\":%d,\"rename_all\":%s", r->rename_at, r->rename_all ? "true" : "false");
    }
    sj_raw(b, "}");
}

int install_help_call(const char *body, size_t n, long long now_ms, char *out, size_t cap) {
    char op[8], id[ID_MAX], name[NAME_CAP] = "", state[12] = "", reason[TOKEN_MAX] = "", note[TOKEN_MAX] = "";
    char shares[SMB_SHARES_MAX][SMB_ID_LEN + 1];
    const char *arr = NULL;
    size_t alen = 0, pos = 0;
    uint64_t req = 0, done = 0, total = 0, v;
    int nshares = 0, percent = -1, part = -1, has_req, k, i;
    slot_t *s;
    sj_buf_t b;

    if (n > INSTALL_HELP_REQ_MAX) return refuse(out, cap, "too_large");
    if (webui_json_str(body, n, "op", op, sizeof op) != 1) return refuse(out, cap, "bad_op");
    if (webui_json_str(body, n, "id", id, sizeof id) != 1 || !hex_only(id, 16, ID_MAX - 1)) return refuse(out, cap, "bad_id");
    if (strcmp(op, "bye") == 0) {
        pthread_mutex_lock(&g_mu);
        age(now_ms);
        s = find(id);
        if (s) s->offering = 0;
        pthread_mutex_unlock(&g_mu);
        k = snprintf(out, cap, "{\"ok\":true}");
        return k < 0 || (size_t)k >= cap ? -1 : k;
    }
    if (strcmp(op, "poll") != 0) return refuse(out, cap, "bad_op");
    if (webui_json_str(body, n, "name", name, sizeof name) != 1 || !name[0] || !plain_text(name))
        return refuse(out, cap, "bad_name");
    if (webui_json_array(body, n, "shares", &arr, &alen) != 1) return refuse(out, cap, "bad_shares");
    for (;;) {
        char one[SMB_ID_LEN + 2];
        int got = webui_json_array_str(arr, alen, &pos, one, sizeof one);
        if (got == 0) break;
        if (got < 0 || nshares == SMB_SHARES_MAX || !hex_only(one, SMB_ID_LEN, SMB_ID_LEN))
            return refuse(out, cap, "bad_shares");
        snprintf(shares[nshares++], sizeof shares[0], "%.*s", SMB_ID_LEN, one);
    }
    has_req = webui_json_u64(body, n, "req", &req) == 1 && req <= UINT32_MAX;
    if (has_req) {
        if (webui_json_str(body, n, "state", state, sizeof state) != 1 ||
            (strcmp(state, "taken") != 0 && strcmp(state, "running") != 0 && strcmp(state, "done") != 0 &&
             strcmp(state, "failed") != 0))
            return refuse(out, cap, "bad_state");
        if (webui_json_u64(body, n, "percent", &v) == 1) percent = v > 100 ? 100 : (int)v;
        if (webui_json_u64(body, n, "part", &v) == 1 && v < INSTALL_HELP_FILES) part = (int)v;
        if (webui_json_u64(body, n, "bytes_total", &total) != 1 || webui_json_u64(body, n, "bytes_done", &done) != 1)
            done = total = 0;
        if (webui_json_str(body, n, "reason", reason, sizeof reason) < 0 || !token_ok(reason)) reason[0] = '\0';
        if (webui_json_str(body, n, "note", note, sizeof note) < 0 || !token_ok(note)) note[0] = '\0';
    }

    sj_init(&b, cap);
    sj_raw(&b, "{\"ok\":true");
    pthread_mutex_lock(&g_mu);
    age(now_ms);
    s = claim(id, now_ms);
    if (!s) {
        pthread_mutex_unlock(&g_mu);
        sj_free(&b);
        return refuse(out, cap, "full");
    }
    s->seen_ms = now_ms;
    s->offering = 1;
    memcpy(s->name, name, sizeof s->name);
    s->nshares = nshares;
    for (i = 0; i < nshares; i++) memcpy(s->shares[i], shares[i], sizeof s->shares[i]);
    if (has_req && s->r.state != RS_NONE && s->r.id == (uint32_t)req) {
        take_report(&s->r, state, percent, part, done, total, reason, note, now_ms);
        /* stopped on the page, or given up on before the engine said it took it */
        if (active(&s->r) ? s->r.cancel : s->r.state == RS_FAILED && strcmp(state, "failed") != 0)
            sj_fmt(&b, ",\"cancel\":%u", (unsigned)s->r.id);
    }
    if (s->r.state == RS_WAITING) put_request(&b, &s->r);
    pthread_mutex_unlock(&g_mu);
    sj_raw(&b, "}");
    k = finish(&b, out, cap);
    return k < 0 ? refuse(out, cap, "internal") : k;
}

/* ---- the page ---- */

int install_help_list(long long now_ms, char *out, size_t cap) {
    sj_buf_t b;
    int i, j, first = 1;
    sj_init(&b, cap);
    sj_raw(&b, "{\"offers\":[");
    pthread_mutex_lock(&g_mu);
    age(now_ms);
    for (i = 0; i < INSTALL_HELP_ENGINES; i++) {
        const slot_t *s = &g_slot[i];
        if (!offered(s, now_ms) || !s->nshares) continue;
        sj_raw(&b, first ? "{" : ",{");
        first = 0;
        sj_kv_str(&b, 0, "engine", s->id);
        sj_kv_str(&b, 1, "name", s->name);
        sj_raw(&b, ",\"shares\":[");
        for (j = 0; j < s->nshares; j++) {
            if (j) sj_raw(&b, ",");
            sj_strlit(&b, s->shares[j]);
        }
        sj_raw(&b, "]}");
    }
    sj_raw(&b, "],\"requests\":[");
    first = 1;
    for (i = 0; i < INSTALL_HELP_ENGINES; i++) {
        const slot_t *s = &g_slot[i];
        if (!s->id[0] || s->r.state == RS_NONE) continue;
        sj_raw(&b, first ? "{" : ",{");
        first = 0;
        sj_fmt(&b, "\"id\":%u", (unsigned)s->r.id);
        sj_kv_str(&b, 1, "engine", s->id);
        sj_kv_str(&b, 1, "name", s->name);
        sj_kv_str(&b, 1, "title", s->r.title);
        sj_kv_str(&b, 1, "state", state_name(s->r.state));
        sj_fmt(&b, ",\"percent\":%d,\"part\":%d,\"parts\":%d", s->r.percent, s->r.part, s->r.nfiles);
        if (s->r.state == RS_RUNNING) {
            if (s->r.bytes_total)
                sj_fmt(&b, ",\"bytes_done\":%llu,\"bytes_total\":%llu", (unsigned long long)s->r.bytes_done,
                       (unsigned long long)s->r.bytes_total);
            sj_fmt(&b, ",\"elapsed_s\":%lld", now_ms > s->r.began_ms ? (now_ms - s->r.began_ms) / 1000 : 0LL);
        }
        sj_kv_str(&b, 1, "reason", s->r.reason);
        sj_kv_str(&b, 1, "note", s->r.note);
        sj_fmt(&b, ",\"stopping\":%s}", s->r.cancel && active(&s->r) ? "true" : "false");
    }
    pthread_mutex_unlock(&g_mu);
    sj_raw(&b, "]}");
    if (finish(&b, out, cap) < 0) return web_fail(out, cap, 500, "internal");
    return 200;
}

int install_help_request(const char *body, size_t n, long long now_ms, char *out, size_t cap) {
    static request_t fresh; /* ~4.5 KiB: under g_mu, not on a worker's stack */
    char engine[ID_MAX], raw[SMBP_PATH_MAX + 32], id[SMB_ID_LEN + 1];
    const char *arr = NULL;
    size_t alen = 0, pos = 0;
    uint64_t v;
    const char *bad = NULL;
    slot_t *s;
    int i, has = 0;

    if (n > INSTALL_HELP_REQ_MAX) return web_fail(out, cap, 413, "too_large");
    if (webui_json_str(body, n, "engine", engine, sizeof engine) != 1 || !hex_only(engine, 16, ID_MAX - 1))
        return web_fail(out, cap, 400, "bad_engine");
    if (webui_json_array(body, n, "paths", &arr, &alen) != 1) return web_fail(out, cap, 400, "bad_paths");

    pthread_mutex_lock(&g_mu);
    age(now_ms);
    memset(&fresh, 0, sizeof fresh);
    for (;;) {
        int got = webui_json_array_str(arr, alen, &pos, raw, sizeof raw);
        if (got == 0) break;
        if (got < 0 || fresh.nfiles == INSTALL_HELP_FILES ||
            smb_path_parse(raw, id, fresh.files[fresh.nfiles], SMBP_PATH_MAX) != 0 ||
            !is_package(fresh.files[fresh.nfiles]) || (fresh.nfiles && strcmp(id, fresh.share) != 0)) {
            bad = "bad_paths";
            break;
        }
        memcpy(fresh.share, id, sizeof fresh.share);
        fresh.nfiles++;
    }
    if (!bad && !fresh.nfiles) bad = "bad_paths";
    if (!bad && (webui_json_str(body, n, "name", fresh.title, sizeof fresh.title) != 1 || !fresh.title[0] ||
                 !plain_text(fresh.title)))
        bad = "bad_name";
    if (!bad && (webui_json_bool(body, n, "replace", &fresh.replace) < 0 ||
                 webui_json_bool(body, n, "rename_all", &fresh.rename_all) < 0))
        bad = "bad_request";
    if (!bad && (webui_json_str(body, n, "rename", fresh.rename, sizeof fresh.rename) < 0 || !plain_text(fresh.rename)))
        bad = "bad_rename";
    if (!bad && (i = webui_json_u64(body, n, "rename_at", &v)) != 0) {
        if (i < 0 || v >= (uint64_t)fresh.nfiles) bad = "bad_rename";
        else fresh.rename_at = (int)v;
    }
    if (bad) {
        pthread_mutex_unlock(&g_mu);
        return web_fail(out, cap, 400, bad);
    }
    for (i = 0; i < INSTALL_HELP_ENGINES; i++)
        if (g_slot[i].id[0] && active(&g_slot[i].r)) {
            pthread_mutex_unlock(&g_mu);
            return web_fail(out, cap, 409, "busy");
        }
    s = find(engine);
    if (s && offered(s, now_ms))
        for (i = 0; i < s->nshares; i++)
            if (strcmp(s->shares[i], fresh.share) == 0) has = 1;
    if (!has) {
        pthread_mutex_unlock(&g_mu);
        return web_fail(out, cap, 409, "not_offered");
    }
    /* seeded by the clock: a restarted helper does not give out an id an engine still works on */
    if (!g_next) g_next = (uint32_t)((uint64_t)(now_ms > 0 ? now_ms : 0) / 1000u % 1000000000u);
    fresh.id = ++g_next;
    fresh.state = RS_WAITING;
    fresh.at_ms = now_ms;
    s->r = fresh;
    snprintf(out, cap, "{\"id\":%u}", (unsigned)fresh.id);
    pthread_mutex_unlock(&g_mu);
    return 200;
}

int install_help_cancel(const char *body, size_t n, long long now_ms, char *out, size_t cap) {
    uint64_t id;
    int i;
    if (webui_json_u64(body, n, "id", &id) != 1 || id > UINT32_MAX) return web_fail(out, cap, 400, "bad_id");
    pthread_mutex_lock(&g_mu);
    age(now_ms);
    for (i = 0; i < INSTALL_HELP_ENGINES; i++) {
        request_t *r = &g_slot[i].r;
        if (!g_slot[i].id[0] || r->id != (uint32_t)id || !active(r)) continue;
        if (r->state == RS_WAITING) end_failed(r, "cancelled", now_ms);
        else r->cancel = 1;
        pthread_mutex_unlock(&g_mu);
        snprintf(out, cap, "{}");
        return 200;
    }
    pthread_mutex_unlock(&g_mu);
    return web_fail(out, cap, 404, "not_found");
}

void install_help_reset(void) {
    pthread_mutex_lock(&g_mu);
    memset(g_slot, 0, sizeof g_slot);
    g_next = 0;
    pthread_mutex_unlock(&g_mu);
}
