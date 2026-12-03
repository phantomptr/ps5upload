/* Minion's library care routes (R3/R4): trash, final delete on a share, Organize, Check the copy and
 * unmount, every destructive step under a lease (leases.h) whose fencing number is checked just
 * before it acts. See include/webui_care.h for the routes, include/library_care.h for the rules.
 *
 * Routes run on the web server's worker threads: large buffers are on the heap. A destructive route
 * asked from another device (not the PS5's own browser) is refused unless Minion's LAN access is on
 * (webui_api_remote_refused); with it off the server only listens on 127.0.0.1 anyway, so this is
 * the second lock on the same door. */
#include "webui_care.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "ava1_data.h"
#include "ava1_op.h"
#include "copy_check.h"
#include "leases.h"
#include "library_care.h"
#include "path_policy.h"
#include "webui_api.h"
#include "webui_codec.h"
#include "webui_server.h"
#include "webui_smb.h"

#define CARE_REPLY_MAX (256u * 1024u)
#define CARE_PREVIEW_TTL_MS (15u * 60u * 1000u)
#define CARE_PURGE_EVERY_MS (10u * 60u * 1000u)
#define CARE_BIND_MAX (256u * 1024u)

static const lease_owner_t k_owner = { "minion", LEASE_DEVICE_CONSOLE, "", "library-care" };

static uint64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

/* ---- replies ---- */

static void reply_err(int fd, int status, const char *token, const char *message) {
    char buf[1024];
    size_t at = (size_t)snprintf(buf, sizeof buf, "{\"error\":\"%s\"", token);
    if (message && message[0] && at + 16 < sizeof buf) {
        at += (size_t)snprintf(buf + at, sizeof buf - at, ",\"message\":\"");
        at += webui_json_escape(buf + at, sizeof buf - at - 4, message, strlen(message));
        if (at > sizeof buf - 4) at = sizeof buf - 4;
        buf[at++] = '"';
    }
    buf[at++] = '}';
    webui_send(fd, status, "application/json", buf, at);
}

static int gate(int fd) {
    if (!webui_api_remote_refused()) return 0;
    reply_err(fd, 403, "remote_off", "Turn on access from other devices in Minion's settings to change files from here.");
    return -1;
}

/* A console path the page may name (path_policy) and act on. */
static int local_path_ok(const char *p) { return p[0] == '/' && !path_in_protected(p); }

/* ---- bound state: a registered folder, a mounted image ---- */

/* `target` overlaps (either way) a value of `key` in `json`: compared escaped, which keeps prefixes. */
static int json_values_overlap(const char *json, const char *key, const char *target) {
    char pat[48], esc[6 * LC_PATH_MAX];
    size_t el = webui_json_escape(esc, sizeof esc, target, strlen(target)), pl;
    const char *p = json;
    if (el >= sizeof esc) return 1; /* cannot tell: treat as bound */
    esc[el] = '\0';
    pl = (size_t)snprintf(pat, sizeof pat, "\"%s\":\"", key);
    while ((p = strstr(p, pat)) != NULL) {
        const char *v = p + pl, *e = v;
        size_t vl;
        while (*e && *e != '"') e += (*e == '\\' && e[1]) ? 2 : 1;
        vl = (size_t)(e - v);
        while (vl > 1 && v[vl - 1] == '/') vl--;
        if (vl) {
            size_t m = vl < el ? vl : el;
            if (!strncasecmp(v, esc, m) && ((vl == el) || (vl < el && esc[vl] == '/') || (el < vl && v[el] == '/'))) return 1;
        }
        p = e;
    }
    return 0;
}

/* "bound_registered", "bound_mounted", or NULL. A list that cannot be read counts as bound: never
 * trash or move a game's source on a guess. */
static const char *bound_of(const char *path) {
    char *r = malloc(CARE_BIND_MAX);
    const char *why = NULL;
    int st;
    if (!r) return "bound_registered";
    st = webui_api_call("/api/apps/registered", "{}", r, CARE_BIND_MAX);
    if (st != 200) why = "bound_registered";
    else if (json_values_overlap(r, "src", path)) why = "bound_registered";
    if (!why) {
        st = webui_api_call("/api/volumes", "{}", r, CARE_BIND_MAX);
        if (st != 200 || json_values_overlap(r, "source_image", path)) why = "bound_mounted";
    }
    free(r);
    return why;
}

static const char *bound_message(const char *why) {
    return !strcmp(why, "bound_mounted") ? "This image is mounted. Unmount it first."
                                         : "A game is registered from here. Remove it from the home screen first.";
}

/* ---- drives and the purge ---- */

static int drives(char out[][16], int max) {
    int n = 0, i;
    struct stat s;
    if (max > 0) snprintf(out[n++], 16, "/data");
    for (i = 0; i < 8 && n < max; i++) {
        char p[16];
        snprintf(p, sizeof p, "/mnt/usb%d", i);
        if (stat(p, &s) == 0 && S_ISDIR(s.st_mode)) snprintf(out[n++], 16, "%s", p);
    }
    for (i = 0; i < 8 && n < max; i++) {
        char p[16];
        snprintf(p, sizeof p, "/mnt/ext%d", i);
        if (stat(p, &s) == 0 && S_ISDIR(s.st_mode)) snprintf(out[n++], 16, "%s", p);
    }
    return n;
}

static pthread_mutex_t g_purge_mu = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_purged_at;

static void purge_now(int force) {
    char d[17][16];
    int n, i;
    uint64_t now = mono_ms();
    pthread_mutex_lock(&g_purge_mu);
    if (!force && g_purged_at && now - g_purged_at < CARE_PURGE_EVERY_MS) {
        pthread_mutex_unlock(&g_purge_mu);
        return;
    }
    g_purged_at = now;
    pthread_mutex_unlock(&g_purge_mu);
    n = drives(d, 17);
    for (i = 0; i < n; i++) {
        int k = lc_trash_purge(&lc_local_ops, d[i], (int64_t)time(NULL));
        if (k > 0) fprintf(stderr, "care: removed %d item(s) older than 7 days from %s's trash\n", k, d[i]);
    }
}

/* STAND-IN, goes with lease_fallback.c: the helper's real table gets its runtime (devices online,
 * implicit leases from every job it tracks: lease_implicit.c) from the sync layer. Until then the
 * one implicit lease library care must never miss is a running upload's destination (AVA1 upload
 * roots: a write lease each), so a trash, organize or unmount over a folder a PC is still copying
 * into is refused with path_writing. */
#define CARE_UPLOAD_ROOTS 16
static int care_implicit(lease_implicit_t *out, int max) {
    char (*roots)[AVA1_MAX_PATH + 1] = calloc(CARE_UPLOAD_ROOTS, sizeof *roots);
    int n, i, k = 0;
    if (!roots) return -1;
    n = ava1_jobs_upload_roots(roots, CARE_UPLOAD_ROOTS);
    for (i = 0; i < n && k < max; i++) {
        char key[LEASE_KEY_MAX];
        if (snprintf(key, sizeof key, "path:%s", roots[i]) >= (int)sizeof key) continue;
        memset(&out[k], 0, sizeof out[k]);
        if (lease_req_fill(&out[k].req, key, LEASE_WRITE, 0) != 0) continue;
        snprintf(out[k].owner.surface, sizeof out[k].owner.surface, "app");
        snprintf(out[k].label, sizeof out[k].label, "Uploading");
        k++;
    }
    free(roots);
    return n < 0 ? -1 : k;
}

void webui_care_start(void) {
    lease_runtime_t rt;
    memset(&rt, 0, sizeof rt);
    rt.implicit = care_implicit;
    leases_set_runtime(&rt);
    purge_now(1);
}

/* ---- trash ---- */

static const char *trash_message(const char *why) {
    if (!strcmp(why, "cross_device")) return "This can't be moved to the trash: the trash is on another drive.";
    if (!strcmp(why, "not_on_drive")) return "Only items on the PS5's own drives can go to the trash.";
    if (!strcmp(why, "missing")) return "It is not there any more.";
    if (!strcmp(why, "origin_taken")) return "Something else is in its place now. Move that first.";
    if (!strcmp(why, "fence")) return "Things changed while this was being done. Try again.";
    return "";
}

void webui_care_trash(const char *b, size_t n, uint8_t *out, int fd) {
    char *path = malloc(LC_PATH_MAX), title[128], id[48], why[32], hw[32], msg[400], json[96];
    const char *bound;
    (void)out;
    if (!path) {
        reply_err(fd, 500, "out_of_memory", NULL);
        return;
    }
    if (gate(fd) != 0) goto done;
    if (webui_json_str(b, n, "path", path, LC_PATH_MAX) != 1 || !local_path_ok(path)) {
        reply_err(fd, 400, "bad_path", NULL);
        goto done;
    }
    if (webui_json_str(b, n, "title", title, sizeof title) != 1) title[0] = '\0';
    bound = bound_of(path);
    if (bound) {
        reply_err(fd, 409, bound, bound_message(bound));
        goto done;
    }
    purge_now(0);
    hw[0] = '\0';
    if (lc_trash_move(&lc_local_ops, path, "Minion", title, (int64_t)time(NULL), id, sizeof id, why, sizeof why, hw,
                      sizeof hw) != 0) {
        if (!strcmp(why, "in_use")) {
            lease_hit_t h;
            const char *name = strrchr(path, '/');
            memset(&h, 0, sizeof h);
            h.token = !strcmp(hw, "path_writing") ? "path_writing" : !strcmp(hw, "path_reading") ? "path_reading" : "path_changing";
            reply_err(fd, 409, h.token, lease_message(&h, name ? name + 1 : path, msg, sizeof msg));
        } else
            reply_err(fd, !strcmp(why, "missing") ? 404 : 409, why, trash_message(why));
        goto done;
    }
    snprintf(json, sizeof json, "{\"id\":\"%s\"}", id);
    webui_send_json(fd, 200, json);
done:
    free(path);
}

void webui_care_trash_list(const char *b, size_t n, uint8_t *out, int fd) {
    char d[17][16];
    const char *ptrs[17];
    int nd, i, len;
    (void)b;
    (void)n;
    purge_now(0);
    nd = drives(d, 17);
    for (i = 0; i < nd; i++) ptrs[i] = d[i];
    len = lc_trash_list_json(&lc_local_ops, ptrs, (size_t)nd, (char *)out, CARE_REPLY_MAX);
    if (len < 0) reply_err(fd, 500, "too_big", NULL);
    else webui_send(fd, 200, "application/json", out, (size_t)len);
}

/* "/data", "/mnt/usbN" or "/mnt/extN" exactly. */
static int drive_ok(const char *drive) {
    if (!strcmp(drive, "/data")) return 1;
    return (!strncmp(drive, "/mnt/usb", 8) || !strncmp(drive, "/mnt/ext", 8)) && drive[8] >= '0' && drive[8] <= '9' &&
           (drive[9] == '\0' || (drive[9] >= '0' && drive[9] <= '9' && drive[10] == '\0'));
}

static int drive_arg(const char *b, size_t n, char *drive, size_t cap) {
    if (webui_json_str(b, n, "drive", drive, cap) != 1) return -1;
    return drive_ok(drive) ? 0 : -1;
}

void webui_care_trash_restore(const char *b, size_t n, uint8_t *out, int fd) {
    char drive[16], id[48], why[32];
    (void)out;
    if (gate(fd) != 0) return;
    if (drive_arg(b, n, drive, sizeof drive) != 0 || webui_json_str(b, n, "id", id, sizeof id) != 1) {
        reply_err(fd, 400, "bad_request", NULL);
        return;
    }
    if (lc_trash_restore(&lc_local_ops, drive, id, why, sizeof why) != 0) {
        reply_err(fd, !strcmp(why, "not_found") ? 404 : 409, why, trash_message(why));
        return;
    }
    webui_send_json(fd, 200, "{}");
}

void webui_care_trash_empty(const char *b, size_t n, uint8_t *out, int fd) {
    char drive[16], id[48], json[48];
    int k;
    (void)out;
    if (gate(fd) != 0) return;
    if (drive_arg(b, n, drive, sizeof drive) != 0) {
        reply_err(fd, 400, "bad_request", NULL);
        return;
    }
    if (webui_json_str(b, n, "id", id, sizeof id) != 1) id[0] = '\0';
    k = lc_trash_empty(&lc_local_ops, drive, id);
    if (k < 0) {
        reply_err(fd, 400, "bad_id", NULL);
        return;
    }
    snprintf(json, sizeof json, "{\"removed\":%d}", k);
    webui_send_json(fd, 200, json);
}

/* ---- a final delete on a share (no trash there) ---- */

void webui_care_delete(const char *b, size_t n, uint8_t *out, int fd) {
    char *path = malloc(LC_PATH_MAX + 16), *body = malloc(6 * LC_PATH_MAX + 32), key[LEASE_KEY_MAX], msg[400];
    lease_req_t r;
    lease_hit_t hit;
    uint64_t id = 0;
    size_t at;
    int rc, st;
    if (!path || !body) {
        reply_err(fd, 500, "out_of_memory", NULL);
        goto done;
    }
    if (gate(fd) != 0) goto done;
    if (webui_json_str(b, n, "path", path, LC_PATH_MAX + 16) != 1 || strncmp(path, "smb://", 6) != 0 ||
        webui_smb_lease_key(path, key, sizeof key) != 0 || lease_req_fill(&r, key, LEASE_CHANGE, 0) != 0) {
        reply_err(fd, 400, "bad_path", NULL);
        goto done;
    }
    rc = leases_take(&r, 1, &k_owner, "Deleting", 0, 0, &id, &hit, NULL, 0, NULL);
    if (rc != 1) {
        const char *name = strrchr(path, '/');
        if (rc == 0) reply_err(fd, 409, hit.token, lease_message(&hit, name ? name + 1 : path, msg, sizeof msg));
        else reply_err(fd, 503, "leases_full", NULL);
        goto done;
    }
    if (!leases_fence_ok(id)) {
        (void)leases_release(id, &k_owner);
        reply_err(fd, 409, "fence", trash_message("fence"));
        goto done;
    }
    at = (size_t)snprintf(body, 16, "{\"path\":\"");
    at += webui_json_escape(body + at, 6 * LC_PATH_MAX, path, strlen(path));
    memcpy(body + at, "\"}", 3);
    st = webui_api_call("/api/smb/delete", body, (char *)out, CARE_REPLY_MAX);
    /* the daemon's job runs on; its share key is the SMB job's implicit lease from here (leases.h) */
    (void)leases_release(id, &k_owner);
    if (st < 0) reply_err(fd, 500, "internal", NULL);
    else webui_send(fd, st, "application/json", out, strlen((char *)out));
done:
    free(path);
    free(body);
}

/* ---- unmount, under a lease on the image and its mount ---- */

void webui_care_unmount(const char *b, size_t n, uint8_t *out, int fd) {
    char *mp = malloc(LC_PATH_MAX), *img = malloc(LC_PATH_MAX), *body = malloc(6 * LC_PATH_MAX + 32);
    char k1[LEASE_KEY_MAX], k2[LEASE_KEY_MAX], msg[400];
    lease_req_t r[2];
    lease_hit_t hit;
    uint64_t id = 0;
    int nk = 1, rc, st;
    size_t at;
    if (!mp || !img || !body) {
        reply_err(fd, 500, "out_of_memory", NULL);
        goto done;
    }
    if (gate(fd) != 0) goto done;
    if (webui_json_str(b, n, "path", mp, LC_PATH_MAX) != 1 || !local_path_ok(mp)) {
        reply_err(fd, 400, "bad_path", NULL);
        goto done;
    }
    if (webui_json_str(b, n, "image", img, LC_PATH_MAX) != 1 || !local_path_ok(img)) img[0] = '\0';
    snprintf(k1, sizeof k1, "path:%s", mp);
    if (lease_req_fill(&r[0], k1, LEASE_CHANGE, 0) != 0) {
        reply_err(fd, 400, "bad_path", NULL);
        goto done;
    }
    if (img[0]) {
        snprintf(k2, sizeof k2, "path:%s", img);
        if (lease_req_fill(&r[1], k2, LEASE_CHANGE, 0) == 0) nk = 2;
    }
    rc = leases_take(r, nk, &k_owner, "Unmounting", 0, 0, &id, &hit, NULL, 0, NULL);
    if (rc != 1) {
        if (rc == 0) reply_err(fd, 409, hit.token, lease_message(&hit, NULL, msg, sizeof msg));
        else reply_err(fd, 503, "leases_full", NULL);
        goto done;
    }
    if (!leases_fence_ok(id)) {
        (void)leases_release(id, &k_owner);
        reply_err(fd, 409, "fence", trash_message("fence"));
        goto done;
    }
    at = (size_t)snprintf(body, 16, "{\"path\":\"");
    at += webui_json_escape(body + at, 6 * LC_PATH_MAX, mp, strlen(mp));
    memcpy(body + at, "\"}", 3);
    /* the route's own guards stay: no unmount while a game runs, never a system volume */
    st = webui_api_call("/api/volumes/unmount", body, (char *)out, CARE_REPLY_MAX);
    (void)leases_release(id, &k_owner);
    if (st < 0) reply_err(fd, 500, "internal", NULL);
    else webui_send(fd, st, "application/json", out, strlen((char *)out));
done:
    free(mp);
    free(img);
    free(body);
}

/* ---- organize ---- */

static int share_scope(const char *scope) { return !strncmp(scope, "smb://", 6); }

static int s_stat(void *ctx, const char *path, lc_stat_t *st) {
    char err[48], kind[16];
    char *r = webui_smb_care_op("stat", path, NULL, err, sizeof err);
    uint64_t v = 0;
    int rc;
    (void)ctx;
    if (!r) return -1;
    if (webui_json_str(r, strlen(r), "error", err, sizeof err) == 1) {
        free(r);
        return !strcmp(err, "not_found") ? 1 : -1;
    }
    memset(st, 0, sizeof *st);
    rc = webui_json_str(r, strlen(r), "kind", kind, sizeof kind) == 1 ? 0 : -1;
    st->is_dir = !strcmp(kind, "dir");
    if (!st->is_dir && webui_json_u64(r, strlen(r), "size", &v) == 1) st->size = v;
    if (webui_json_u64(r, strlen(r), "mtime", &v) == 1) st->mtime = (int64_t)v;
    free(r);
    return rc;
}

static int s_ok(const char *op, const char *a, const char *b) {
    char err[48];
    char *r = webui_smb_care_op(op, a, b, err, sizeof err);
    int ok;
    if (!r) return -1;
    ok = strstr(r, "\"ok\":true") != NULL;
    free(r);
    return ok ? 0 : -1;
}

static int s_move(void *ctx, const char *from, const char *to) {
    (void)ctx;
    return s_ok("move", from, to);
}
static int s_mkdir(void *ctx, const char *p) {
    lc_stat_t st;
    if (s_ok("mkdir", p, NULL) == 0) return 0;
    return s_stat(ctx, p, &st) == 0 && st.is_dir ? 0 : -1;
}
static int s_rmdir(void *ctx, const char *p) {
    (void)ctx;
    return s_ok("rmdir", p, NULL);
}
static int s_remove(void *ctx, const char *p) {
    (void)ctx;
    (void)p;
    return -1; /* never: a share's deletes go through /api/care/delete */
}
static int s_same(void *ctx, const char *a, const char *b) {
    (void)ctx;
    (void)a;
    (void)b;
    return 1; /* one share is one place: the daemon refuses a move to another */
}

static int dummy_list(void *ctx, const char *d, lc_list_cb cb, void *arg) {
    (void)ctx;
    (void)d;
    (void)cb;
    (void)arg;
    return -1;
}
static int dummy_write(void *ctx, const char *p, const char *d, size_t n) {
    (void)ctx;
    (void)p;
    (void)d;
    (void)n;
    return -1;
}
static char *dummy_read(void *ctx, const char *p, size_t m, size_t *n) {
    (void)ctx;
    (void)p;
    (void)m;
    (void)n;
    return NULL;
}

static const lc_ops_t k_share_ops = { NULL, s_stat, s_move, s_mkdir, s_rmdir, s_remove, s_same, dummy_write, dummy_read, dummy_list };

static int share_key(const char *scope, const char *path, char *out, size_t cap) {
    (void)scope;
    return webui_smb_lease_key(path, out, cap);
}

static const lc_ops_t *ops_for(const char *scope) { return share_scope(scope) ? &k_share_ops : &lc_local_ops; }
static lc_key_fn key_for(const char *scope) { return share_scope(scope) ? share_key : lc_org_key_local; }

static pthread_mutex_t g_org_mu = PTHREAD_MUTEX_INITIALIZER;
static lc_org_t *g_pending;           /* the last preview, waiting for its apply */
static char g_token[20];
static uint64_t g_pending_at;
static lc_org_t *g_running;           /* the apply or undo running now */
static int g_running_undo;
static char *g_last_json;             /* how the last apply or undo ended */

static void rand_token(char out[17]) {
    static const char hex[] = "0123456789abcdef";
    unsigned char r[8];
    int i;
    arc4random_buf(r, sizeof r);
    for (i = 0; i < 8; i++) {
        out[2 * i] = hex[r[i] >> 4];
        out[2 * i + 1] = hex[r[i] & 15];
    }
    out[16] = '\0';
}

void webui_care_organize_preview(const char *b, size_t n, uint8_t *out, int fd) {
    lc_org_t *o = calloc(1, sizeof *o);
    char *line = malloc(2 * LC_PATH_MAX + 4);
    const char *arr;
    size_t alen, pos = 0, i;
    int rc, len;
    if (!o || !line) {
        reply_err(fd, 500, "out_of_memory", NULL);
        goto fail;
    }
    if (webui_json_str(b, n, "scope", o->scope, sizeof o->scope) != 1 ||
        !(share_scope(o->scope) ? strchr(o->scope + 6, '/') == NULL && o->scope[6] : drive_ok(o->scope)) ||
        webui_json_array(b, n, "moves", &arr, &alen) != 1) {
        reply_err(fd, 400, "bad_request", NULL);
        goto fail;
    }
    while ((rc = webui_json_array_str(arr, alen, &pos, line, 2 * LC_PATH_MAX + 4)) == 1) {
        char *tab = strchr(line, '\t');
        lc_move_t *m;
        if (o->n >= LC_ORG_MAX) {
            reply_err(fd, 413, "too_many", NULL);
            goto fail;
        }
        m = &o->m[o->n++];
        if (!tab) {
            m->state = 'S';
            continue;
        }
        *tab = '\0';
        snprintf(m->from, sizeof m->from, "%s", line);
        snprintf(m->to, sizeof m->to, "%s", tab + 1);
    }
    if (rc < 0 || o->n == 0) {
        reply_err(fd, 400, "bad_moves", NULL);
        goto fail;
    }
    if (!share_scope(o->scope))
        for (i = 0; i < o->n; i++)
            if (!local_path_ok(o->m[i].from) || !local_path_ok(o->m[i].to)) snprintf(o->m[i].from, 8, "/..");
    (void)lc_org_preview(ops_for(o->scope), o);
    /* a game registered from a folder, or a mounted image, is left where it is */
    if (!share_scope(o->scope))
        for (i = 0; i < o->n; i++)
            if (o->m[i].state == 'P' && bound_of(o->m[i].from)) {
                o->m[i].state = 'S';
                snprintf(o->m[i].why, sizeof o->m[i].why, "bound");
            }
    o->when = (int64_t)time(NULL);
    /* {"token":"<16 hex>", then the plan's own fields} */
    len = lc_org_json(o, LC_ORG_MAX, (char *)out + 27, CARE_REPLY_MAX - 64);
    if (len < 2) {
        reply_err(fd, 500, "too_big", NULL);
        goto fail;
    }
    pthread_mutex_lock(&g_org_mu);
    free(g_pending);
    g_pending = o;
    g_pending_at = mono_ms();
    rand_token(g_token);
    memcpy(out, "{\"token\":\"", 10);
    memcpy(out + 10, g_token, 16);
    pthread_mutex_unlock(&g_org_mu);
    out[26] = '"';
    out[27] = ','; /* over the plan's own '{' */
    free(line);
    webui_send(fd, 200, "application/json", out, (size_t)len + 27);
    return;
fail:
    free(o);
    free(line);
}

static void *org_thread(void *arg) {
    lc_org_t *o = arg;
    int undo;
    char *json = malloc(CARE_REPLY_MAX);
    pthread_mutex_lock(&g_org_mu);
    undo = g_running_undo;
    pthread_mutex_unlock(&g_org_mu);
    if (undo) (void)lc_org_undo(ops_for(o->scope), o, key_for(o->scope), LC_ORG_JOURNAL);
    else if (lc_org_apply(ops_for(o->scope), o, key_for(o->scope), LC_ORG_JOURNAL) < 0) {
        size_t i;
        for (i = 0; i < o->n; i++)
            if (o->m[i].state == 'P') {
                o->m[i].state = 'S';
                snprintf(o->m[i].why, sizeof o->m[i].why, "journal");
            }
    }
    if (json && lc_org_json(o, LC_ORG_MAX, json, CARE_REPLY_MAX) < 0) {
        free(json);
        json = NULL;
    }
    pthread_mutex_lock(&g_org_mu);
    free(g_last_json);
    g_last_json = json;
    g_running = NULL;
    pthread_mutex_unlock(&g_org_mu);
    free(o);
    return NULL;
}

static int start_org(lc_org_t *o, int undo) {
    pthread_t t;
    pthread_attr_t a;
    int rc;
    g_running = o;
    g_running_undo = undo;
    pthread_attr_init(&a);
    pthread_attr_setstacksize(&a, 256 * 1024);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    rc = pthread_create(&t, &a, org_thread, o);
    pthread_attr_destroy(&a);
    if (rc != 0) g_running = NULL;
    return rc;
}

void webui_care_organize_apply(const char *b, size_t n, uint8_t *out, int fd) {
    char token[20];
    lc_org_t *o;
    (void)out;
    if (gate(fd) != 0) return;
    if (webui_json_str(b, n, "token", token, sizeof token) != 1) {
        reply_err(fd, 400, "bad_request", NULL);
        return;
    }
    pthread_mutex_lock(&g_org_mu);
    if (g_running) {
        pthread_mutex_unlock(&g_org_mu);
        reply_err(fd, 409, "organize_running", NULL);
        return;
    }
    if (!g_pending || strcmp(token, g_token) != 0 || mono_ms() - g_pending_at > CARE_PREVIEW_TTL_MS) {
        pthread_mutex_unlock(&g_org_mu);
        reply_err(fd, 409, "preview_stale", "Things changed since the preview. Look at it again.");
        return;
    }
    o = g_pending;
    g_pending = NULL;
    g_token[0] = '\0';
    if (start_org(o, 0) != 0) {
        pthread_mutex_unlock(&g_org_mu);
        free(o);
        reply_err(fd, 500, "thread", NULL);
        return;
    }
    pthread_mutex_unlock(&g_org_mu);
    webui_send_json(fd, 200, "{\"started\":true}");
}

void webui_care_organize_undo(const char *b, size_t n, uint8_t *out, int fd) {
    lc_org_t *o;
    char *text;
    size_t len = 0;
    (void)b;
    (void)n;
    (void)out;
    if (gate(fd) != 0) return;
    o = calloc(1, sizeof *o);
    text = lc_local_ops.read_file(NULL, LC_ORG_JOURNAL, 4u << 20, &len);
    if (!o || !text || lc_org_parse(text, len, o) != 0) {
        free(o);
        free(text);
        reply_err(fd, 404, "nothing_to_undo", NULL);
        return;
    }
    free(text);
    pthread_mutex_lock(&g_org_mu);
    if (g_running) {
        pthread_mutex_unlock(&g_org_mu);
        free(o);
        reply_err(fd, 409, "organize_running", NULL);
        return;
    }
    if (start_org(o, 1) != 0) {
        pthread_mutex_unlock(&g_org_mu);
        free(o);
        reply_err(fd, 500, "thread", NULL);
        return;
    }
    pthread_mutex_unlock(&g_org_mu);
    webui_send_json(fd, 200, "{\"started\":true}");
}

/* {"running":bool,"undo":bool,"result":<the last apply or undo, or null>} */
void webui_care_organize_status(const char *b, size_t n, uint8_t *out, int fd) {
    char *j = (char *)out;
    size_t at;
    (void)b;
    (void)n;
    pthread_mutex_lock(&g_org_mu);
    at = (size_t)snprintf(j, CARE_REPLY_MAX, "{\"running\":%s,\"undo\":%s,\"result\":", g_running ? "true" : "false",
                          g_running_undo ? "true" : "false");
    if (g_last_json && at + strlen(g_last_json) + 4 < CARE_REPLY_MAX) at += (size_t)snprintf(j + at, CARE_REPLY_MAX - at, "%s", g_last_json);
    else at += (size_t)snprintf(j + at, CARE_REPLY_MAX - at, "null");
    pthread_mutex_unlock(&g_org_mu);
    j[at++] = '}';
    webui_send(fd, 200, "application/json", j, at);
}

/* The journal of the last organize (for "Undo last organize"): the plan JSON, or {"none":true}. */
void webui_care_organize_last(const char *b, size_t n, uint8_t *out, int fd) {
    lc_org_t *o = calloc(1, sizeof *o);
    char *text;
    size_t len = 0;
    int k;
    (void)b;
    (void)n;
    text = lc_local_ops.read_file(NULL, LC_ORG_JOURNAL, 4u << 20, &len);
    if (!o || !text || lc_org_parse(text, len, o) != 0) {
        free(o);
        free(text);
        webui_send_json(fd, 200, "{\"none\":true}");
        return;
    }
    free(text);
    k = lc_org_json(o, 64, (char *)out, CARE_REPLY_MAX);
    free(o);
    if (k < 0) reply_err(fd, 500, "too_big", NULL);
    else webui_send(fd, 200, "application/json", out, (size_t)k);
}

/* ---- check the copy ---- */

static pthread_mutex_t g_cc_mu = PTHREAD_MUTEX_INITIALIZER;
static cc_state_t *g_cc;          /* the current or last check */
static char g_cc_path[LC_PATH_MAX], g_cc_kind[16], g_cc_error[128];
static int g_cc_state;            /* 0 none, 1 running, 2 done, 3 failed, 4 cancelled */
static uint64_t g_cc_lease, g_cc_renewed;

static void cc_tick(void *arg) {
    uint64_t now = mono_ms();
    (void)arg;
    if (now - g_cc_renewed >= LEASE_RENEW_S * 1000u) {
        g_cc_renewed = now;
        (void)leases_renew(g_cc_lease, &k_owner, LEASE_TTL_DEFAULT_S);
    }
}

static void *cc_thread(void *arg) {
    char why[128];
    int rc;
    (void)arg;
    why[0] = '\0';
    rc = cc_run(g_cc_path, g_cc_kind, g_cc, why, sizeof why);
    (void)leases_release(g_cc_lease, &k_owner);
    pthread_mutex_lock(&g_cc_mu);
    g_cc_lease = 0;
    g_cc_state = rc == 0 ? 2 : rc == 1 ? 4 : 3;
    snprintf(g_cc_error, sizeof g_cc_error, "%s", why);
    pthread_mutex_unlock(&g_cc_mu);
    return NULL;
}

void webui_care_check_start(const char *b, size_t n, uint8_t *out, int fd) {
    char *path = malloc(LC_PATH_MAX), kind[16], key[LEASE_KEY_MAX], msg[400];
    lease_req_t r;
    lease_hit_t hit;
    uint64_t id = 0;
    pthread_t t;
    pthread_attr_t a;
    int rc;
    (void)out;
    if (!path) {
        reply_err(fd, 500, "out_of_memory", NULL);
        return;
    }
    if (webui_json_str(b, n, "path", path, LC_PATH_MAX) != 1 || !local_path_ok(path)) {
        free(path);
        reply_err(fd, 400, "bad_path", NULL);
        return;
    }
    if (webui_json_str(b, n, "kind", kind, sizeof kind) != 1) snprintf(kind, sizeof kind, "file");
    pthread_mutex_lock(&g_cc_mu);
    if (g_cc_state == 1) {
        pthread_mutex_unlock(&g_cc_mu);
        free(path);
        reply_err(fd, 409, "check_running", NULL);
        return;
    }
    /* a read lease: nobody moves or deletes what is being read */
    snprintf(key, sizeof key, "path:%s", path);
    if (lease_req_fill(&r, key, LEASE_READ, 0) != 0) {
        pthread_mutex_unlock(&g_cc_mu);
        free(path);
        reply_err(fd, 400, "bad_path", NULL);
        return;
    }
    rc = leases_take(&r, 1, &k_owner, "Checking a copy", 0, 0, &id, &hit, NULL, 0, NULL);
    if (rc != 1) {
        pthread_mutex_unlock(&g_cc_mu);
        if (rc == 0) reply_err(fd, 409, hit.token, lease_message(&hit, NULL, msg, sizeof msg));
        else reply_err(fd, 503, "leases_full", NULL);
        free(path);
        return;
    }
    if (!g_cc) g_cc = malloc(sizeof *g_cc);
    if (!g_cc) {
        pthread_mutex_unlock(&g_cc_mu);
        (void)leases_release(id, &k_owner);
        free(path);
        reply_err(fd, 500, "out_of_memory", NULL);
        return;
    }
    memset(g_cc, 0, sizeof *g_cc);
    g_cc->tick = cc_tick;
    snprintf(g_cc_path, sizeof g_cc_path, "%s", path);
    snprintf(g_cc_kind, sizeof g_cc_kind, "%s", kind);
    g_cc_error[0] = '\0';
    g_cc_lease = id;
    g_cc_renewed = mono_ms();
    g_cc_state = 1;
    pthread_attr_init(&a);
    pthread_attr_setstacksize(&a, 256 * 1024);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    rc = pthread_create(&t, &a, cc_thread, NULL);
    pthread_attr_destroy(&a);
    if (rc != 0) {
        g_cc_state = 3;
        snprintf(g_cc_error, sizeof g_cc_error, "thread");
        (void)leases_release(id, &k_owner);
    }
    pthread_mutex_unlock(&g_cc_mu);
    free(path);
    webui_send_json(fd, rc == 0 ? 200 : 500, rc == 0 ? "{\"started\":true}" : "{\"error\":\"thread\"}");
}

void webui_care_check_cancel(const char *b, size_t n, uint8_t *out, int fd) {
    (void)b;
    (void)n;
    (void)out;
    pthread_mutex_lock(&g_cc_mu);
    if (g_cc && g_cc_state == 1) g_cc->cancel = 1;
    pthread_mutex_unlock(&g_cc_mu);
    webui_send_json(fd, 200, "{}");
}

/* {"state":"none|running|done|failed|cancelled","path","kind","method","bytes_done","bytes_total",
 *  "files_done","files_total","damage":{"kind","have","need"}|null,"problems":[{"file","what"}],"error"} */
void webui_care_check_status(const char *b, size_t n, uint8_t *out, int fd) {
    static const char *names[] = { "none", "running", "done", "failed", "cancelled" };
    char *j = (char *)out;
    size_t at, cap = CARE_REPLY_MAX;
    int i;
    (void)b;
    (void)n;
    pthread_mutex_lock(&g_cc_mu);
    at = (size_t)snprintf(j, cap, "{\"state\":\"%s\",\"path\":\"", names[g_cc_state]);
    at += webui_json_escape(j + at, cap - at, g_cc_path, strlen(g_cc_path));
    at += (size_t)snprintf(j + at, cap - at, "\",\"kind\":\"%s\"", g_cc_kind);
    if (g_cc) {
        at += (size_t)snprintf(j + at, cap - at,
                               ",\"method\":\"%s\",\"bytes_done\":%llu,\"bytes_total\":%llu,\"files_done\":%llu,"
                               "\"files_total\":%llu,\"damage\":",
                               g_cc->method, (unsigned long long)g_cc->bytes_done, (unsigned long long)g_cc->bytes_total,
                               (unsigned long long)g_cc->files_done, (unsigned long long)g_cc->files_total);
        if (g_cc->damage[0])
            at += (size_t)snprintf(j + at, cap - at, "{\"kind\":\"%s\",\"have\":%llu,\"need\":%llu}", g_cc->damage,
                                   (unsigned long long)g_cc->have, (unsigned long long)g_cc->need);
        else
            at += (size_t)snprintf(j + at, cap - at, "null");
        at += (size_t)snprintf(j + at, cap - at, ",\"problems\":[");
        for (i = 0; i < g_cc->nproblems && i < CC_PROBLEMS_MAX; i++) {
            at += (size_t)snprintf(j + at, cap - at, "%s{\"file\":\"", i ? "," : "");
            at += webui_json_escape(j + at, cap - at, g_cc->problems[i].file, strlen(g_cc->problems[i].file));
            at += (size_t)snprintf(j + at, cap - at, "\",\"what\":\"");
            at += webui_json_escape(j + at, cap - at, g_cc->problems[i].what, strlen(g_cc->problems[i].what));
            at += (size_t)snprintf(j + at, cap - at, "\"}");
        }
        at += (size_t)snprintf(j + at, cap - at, "]");
    }
    at += (size_t)snprintf(j + at, cap - at, ",\"error\":\"");
    at += webui_json_escape(j + at, cap - at, g_cc_error, strlen(g_cc_error));
    at += (size_t)snprintf(j + at, cap - at, "\"}");
    pthread_mutex_unlock(&g_cc_mu);
    webui_send(fd, 200, "application/json", j, at);
}

/* Every live lease (diagnostics): {"leases":[L...]}. */
void webui_care_leases(const char *b, size_t n, uint8_t *out, int fd) {
    int k;
    (void)b;
    (void)n;
    memcpy(out, "{\"leases\":[", 11);
    k = leases_list_json((char *)out + 11, CARE_REPLY_MAX - 16);
    if (k < 0) {
        reply_err(fd, 500, "too_big", NULL);
        return;
    }
    memcpy(out + 11 + k, "]}", 2);
    webui_send(fd, 200, "application/json", out, (size_t)k + 13);
}
