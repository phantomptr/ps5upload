/* Lease checks at the helper's own entry points (leases.h, "enforcement"). Host-built by the
 * lease self-test and the engine+helper ctest: no console calls, only the AVA1 codecs and the
 * lease table. */
#include "leases.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "ava1_app_gen.h"
#include "ava1_gen.h"
#include "webui_codec.h"

static lease_job_note_fn g_note;
void lease_guard_set_job_note(lease_job_note_fn fn) { __atomic_store_n(&g_note, fn, __ATOMIC_RELEASE); }

/* The console page's identity (webui_api.c k_console_id): its calls are "This PS5". */
static const uint8_t k_page_id[32] = "ps5upload-console-webui";

static void to_hex(const uint8_t k[32], char out[65]) {
    static const char h[] = "0123456789abcdef";
    int i;
    for (i = 0; i < 32; i++) {
        out[2 * i] = h[k[i] >> 4];
        out[2 * i + 1] = h[k[i] & 15];
    }
    out[64] = 0;
}

static const char *last_name(const char *p, char *out, size_t cap) {
    size_t n = strlen(p);
    const char *s;
    while (n > 1 && p[n - 1] == '/') n--;
    s = p + n;
    while (s > p && s[-1] != '/') s--;
    snprintf(out, cap, "%.*s", (int)(p + n - s), s);
    return out;
}

static int add(lease_req_t *r, int *n, const char *kind, const char *v, int mode) {
    char key[LEASE_KEY_MAX];
    int is_path = !strcmp(kind, "path:") || !strcmp(kind, "drive:");
    if (!v || !*v || *n >= LEASE_KEYS_PER_TAKE) return 0;
    /* a share path comes as its whole key (share:smb://host/share/path) */
    if (!strncmp(v, "share:", 6)) kind = "";
    /* A path no lease can name (a share URL, a relative or too-long path) is left out on its own:
     * failing the whole build switched off the op's other keys too (an install's slot and title). */
    if (snprintf(key, sizeof key, "%s%s", kind, v) >= (int)sizeof key) return is_path ? 0 : -1;
    if (lease_req_fill(&r[*n], key, mode, 0) != 0) return is_path ? 0 : -1;
    (*n)++;
    return 0;
}

/* A path that is a drive's mount point is a drive key (unmount, eject). */
static int is_mount_root(const char *p) {
    const char *q;
    if (strncmp(p, "/mnt/", 5) != 0) return 0;
    q = p + 5;
    while (*q && *q != '/') q++;
    return q > p + 5 && (!*q || !strcmp(q, "/"));
}

static int build(lease_op_t op, const char *const *paths, int np, const char *title, lease_req_t *r, int *n) {
    int i, rc = 0;
    *n = 0;
    switch (op) {
    case LEASE_OP_DELETE:
    case LEASE_OP_TRASH:
    case LEASE_OP_OVERWRITE:
    case LEASE_OP_RENAME:
    case LEASE_OP_ORGANIZE:
        for (i = 0; i < np && !rc; i++) rc = add(r, n, "path:", paths[i], LEASE_CHANGE);
        break;
    case LEASE_OP_MOVE:
        if (np > 0) rc = add(r, n, "path:", paths[0], LEASE_CHANGE);
        if (np > 1 && !rc) rc = add(r, n, "path:", paths[1], LEASE_WRITE);
        break;
    case LEASE_OP_COPY:
        if (np > 0) rc = add(r, n, "path:", paths[0], LEASE_READ);
        if (np > 1 && !rc) rc = add(r, n, "path:", paths[1], LEASE_WRITE);
        break;
    case LEASE_OP_REGISTER:
    case LEASE_OP_UNREGISTER:
        for (i = 0; i < np && !rc; i++) rc = add(r, n, "path:", paths[i], LEASE_CHANGE);
        break;
    case LEASE_OP_UNMOUNT:
        for (i = 0; i < np && !rc; i++)
            rc = add(r, n, is_mount_root(paths[i]) ? "drive:" : "path:", paths[i], LEASE_CHANGE);
        break;
    case LEASE_OP_INSTALL:
        rc = add(r, n, "slot:", "install", LEASE_EXCLUSIVE);
        for (i = 0; i < np && !rc; i++) rc = add(r, n, "path:", paths[i], LEASE_READ);
        break;
    default:
        return -1;
    }
    if (!rc && title && *title && op != LEASE_OP_COPY && op != LEASE_OP_MOVE && op != LEASE_OP_RENAME)
        rc = add(r, n, "title:", title, LEASE_EXCLUSIVE);
    return rc;
}

static void cause_of(const lease_hit_t *h, const char *name, char *out, size_t cap) {
    char msg[480];
    if (!out || !cap) return;
    snprintf(out, cap, "%s: %s", h->token ? h->token : "in_use", lease_message(h, name, msg, sizeof msg));
}

int lease_guard_check(lease_op_t op, const char *const *paths, int n, const char *title_id, const char *caller_hex,
                      const char *client, lease_hit_t *hit, char *cause, size_t cap, char *warn_cause,
                      size_t warn_cap) {
    lease_req_t *r = calloc(LEASE_KEYS_PER_TAKE, sizeof *r);
    lease_hit_t *h = calloc(1, sizeof *h), *w = calloc(2, sizeof *w);
    lease_owner_t me;
    int k = 0, v, nw = 0, refused = 0;
    char name[256];
    if (cause && cap) cause[0] = 0;
    if (warn_cause && warn_cap) warn_cause[0] = 0;
    if (!r || !h || !w || build(op, paths, n, title_id, r, &k) != 0 || k == 0) {
        free(r);
        free(h);
        free(w);
        return 0; /* nothing a lease names (or a path no lease could hold) */
    }
    memset(&me, 0, sizeof me);
    snprintf(me.device, sizeof me.device, "%s", caller_hex && *caller_hex ? caller_hex : LEASE_DEVICE_CONSOLE);
    snprintf(me.client, sizeof me.client, "%s", client ? client : "");
    v = leases_check(r, k, &me, h, w, 2, &nw);
    if (v == LEASE_CONFLICT) {
        const char *acted = n > 0 && paths[0] ? paths[0] : h->key;
        /* name what the holder works on when it is inside what we act on */
        if (strlen(h->key) > 5 && !strncmp(h->key, "path:", 5) && strlen(h->key + 5) > strlen(acted)) acted = h->key + 5;
        cause_of(h, last_name(acted, name, sizeof name), cause, cap);
        if (hit) *hit = *h;
        refused = 1;
    } else if (v == LEASE_WARN && nw > 0 && warn_cause) {
        cause_of(&w[0], last_name(n > 0 && paths[0] ? paths[0] : w[0].key, name, sizeof name), warn_cause, warn_cap);
    }
    free(r);
    free(h);
    free(w);
    return refused;
}

int lease_install_by_other(const char *asker_hex) {
    lease_hit_t hit;
    char client[sizeof hit.owner.client];
    memset(&hit, 0, sizeof hit);
    if (!lease_guard_check(LEASE_OP_INSTALL, NULL, 0, "", LEASE_DEVICE_CONSOLE, "installer.ensure", &hit, NULL, 0, NULL, 0))
        return 0;
    if (!asker_hex || !*asker_hex || strcasecmp(hit.owner.device, asker_hex) != 0) return 1;
    /* The asker's own: whoever else holds the slot is found by asking as that owner. */
    snprintf(client, sizeof client, "%s", hit.owner.client);
    return lease_guard_check(LEASE_OP_INSTALL, NULL, 0, "", asker_hex, client, &hit, NULL, 0, NULL, 0);
}

static int guard_job(lease_op_t op, const char *const *paths, int n, const char *title, const char *hex,
                     const char *client, const char *job_hex, char *cause, size_t cap) {
    lease_req_t *r = calloc(LEASE_KEYS_PER_TAKE, sizeof *r);
    lease_hit_t *h = calloc(1, sizeof *h);
    lease_owner_t me;
    int k = 0, refused = 0;
    char name[256];
    if (!r || !h || build(op, paths, n, title, r, &k) != 0 || k == 0) {
        free(r);
        free(h);
        return 0;
    }
    memset(&me, 0, sizeof me);
    snprintf(me.device, sizeof me.device, "%s", hex);
    snprintf(me.client, sizeof me.client, "%s", client);
    snprintf(me.job, sizeof me.job, "%s", job_hex ? job_hex : "");
    if (leases_check(r, k, &me, h, NULL, 0, NULL) == LEASE_CONFLICT) {
        const char *acted = n > 0 && paths[0] ? paths[0] : h->key;
        if (strlen(h->key) > 5 && !strncmp(h->key, "path:", 5) && strlen(h->key + 5) > strlen(acted)) acted = h->key + 5;
        cause_of(h, last_name(acted, name, sizeof name), cause, cap);
        refused = 1;
    }
    free(r);
    free(h);
    return refused;
}

const char *lease_install_cause(const lease_hit_t *hit, char *who, size_t who_cap) {
    if (who && who_cap) who[0] = '\0';
    if (!hit) return "pkg_install_busy";
    if (hit->token && !strcmp(hit->token, "title_busy")) return "title_busy";
    if (!strcmp(hit->owner.device, LEASE_DEVICE_CONSOLE) || !hit->device_name[0] || !who || !who_cap)
        return "pkg_install_busy";
    snprintf(who, who_cap, "%s", hit->device_name);
    return "pkg_install_busy_by";
}

int lease_path_in_use(const char *path, lease_hit_t *hit) {
    lease_req_t r;
    lease_hit_t h;
    char key[LEASE_KEY_MAX];
    if (!path || snprintf(key, sizeof key, "path:%s", path) >= (int)sizeof key) return 0;
    if (lease_req_fill(&r, key, LEASE_CHANGE, 0) != 0) return 0;
    if (leases_check(&r, 1, NULL, &h, NULL, 0, NULL) != LEASE_CONFLICT) return 0;
    if (hit) *hit = h;
    return 1;
}

static int refuse(char *cause, uint8_t *out, size_t cap, size_t *out_len) {
    size_t n = strlen(cause);
    if (n > 200) n = 200; /* a cause travels in one error frame (API_CAUSE_MAX) */
    if (n > cap) n = cap;
    memcpy(out, cause, n);
    *out_len = n;
    return (int)AVA1_ERR_BUSY;
}

/* Copies a length-prefixed field into a NUL-terminated buffer; -1 when it does not fit. */
static int field(const uint8_t *p, size_t n, char *out, size_t cap) {
    if (n >= cap || memchr(p, 0, n)) return -1;
    memcpy(out, p, n);
    out[n] = 0;
    return 0;
}

int lease_guard_rpc(uint16_t method, const uint8_t *body, uint32_t n, const uint8_t caller[32], uint8_t *out,
                    size_t cap, size_t *out_len) {
    char hex[65], a[1100], b[1100], cause[512], title[32];
    const char *paths[2];
    const char *client = "*";
    lease_op_t op;
    int np = 0, has_job = 0;
    uint8_t job[16];
    char job_hex[33];
    lease_job_note_fn note;
    title[0] = 0;
    job_hex[0] = 0;
    if (!caller) return -1;
    if (!memcmp(caller, k_page_id, 32)) {
        snprintf(hex, sizeof hex, "%s", LEASE_DEVICE_CONSOLE);
        client = "page";
    } else {
        to_hex(caller, hex);
    }
    switch (method) {
    case AVA1_METHOD_FS_RENAME: {
        ava1_fs_rename_t q;
        if (ava1_fs_rename_decode(body, n, &q) != 0 || field(q.from, q.from_len, a, sizeof a) ||
            field(q.to, q.to_len, b, sizeof b))
            return -1;
        op = LEASE_OP_RENAME;
        paths[0] = a;
        paths[1] = b;
        np = 2;
        break;
    }
    case AVA1_METHOD_JOB_COPY: {
        ava1_job_copy_t q;
        if (ava1_job_copy_decode(body, n, &q) != 0 || field(q.src, q.src_len, a, sizeof a) ||
            field(q.dest, q.dest_len, b, sizeof b))
            return -1;
        op = (q.flags & AVA1_JF_MOVE) ? LEASE_OP_MOVE : LEASE_OP_COPY;
        memcpy(job, q.job_id, 16);
        has_job = 1;
        paths[0] = a;
        paths[1] = b;
        np = 2;
        if (op == LEASE_OP_COPY && (q.flags & AVA1_JF_OVERWRITE)) {
            /* replacing a file: the destination changes (an install reading it must not see that) */
            char d[1100];
            const char *one[1];
            snprintf(d, sizeof d, "%s", b);
            one[0] = d;
            if (lease_guard_check(LEASE_OP_OVERWRITE, one, 1, NULL, hex, client, NULL, cause, sizeof cause, NULL, 0))
                return refuse(cause, out, cap, out_len);
        }
        break;
    }
    case AVA1_METHOD_JOB_RUN: {
        ava1_job_run_t q;
        if (ava1_job_run_decode(body, n, &q) != 0) return -1;
        if (q.op != AVA1_JOB_OP_DELETE && q.op != AVA1_JOB_OP_PKG_INSTALL) return -1;
        /* "parts_of": the first part of a package in parts (#1317), named before "path" as the op does */
        if ((q.op != AVA1_JOB_OP_PKG_INSTALL ||
             webui_json_str((const char *)q.args, q.args_len, "parts_of", a, sizeof a) != 1) &&
            webui_json_str((const char *)q.args, q.args_len, "path", a, sizeof a) != 1)
            return -1;
        op = q.op == AVA1_JOB_OP_DELETE ? LEASE_OP_DELETE : LEASE_OP_INSTALL;
        memcpy(job, q.job_id, 16);
        has_job = 1;
        paths[0] = a;
        np = 1;
        break;
    }
    case AVA1_METHOD_APP_UNREGISTER:
    case AVA1_METHOD_APP_REGISTER:
    case AVA1_METHOD_USB_EJECT:
    case AVA1_METHOD_FS_UNMOUNT: {
        ava1_mgmt_text_t q;
        const char *j;
        size_t jl;
        if (ava1_mgmt_text_decode(body, n, &q) != 0) return -1;
        j = (const char *)q.body;
        jl = q.body_len;
        if (method == AVA1_METHOD_APP_UNREGISTER) {
            if (webui_json_str(j, jl, "title_id", title, sizeof title) != 1) return -1;
            op = LEASE_OP_UNREGISTER;
        } else if (method == AVA1_METHOD_APP_REGISTER) {
            if (webui_json_str(j, jl, "src_path", a, sizeof a) != 1) return -1;
            (void)webui_json_str(j, jl, "title_id", title, sizeof title);
            op = LEASE_OP_REGISTER;
            paths[0] = a;
            np = 1;
        } else {
            if (webui_json_str(j, jl, "mount_point", a, sizeof a) != 1) return -1;
            op = LEASE_OP_UNMOUNT;
            paths[0] = a;
            np = 1;
        }
        break;
    }
    default:
        return -1;
    }
    if (has_job) {
        int i;
        for (i = 0; i < 16; i++) snprintf(job_hex + 2 * i, 3, "%02x", job[i]);
    }
    if (guard_job(op, paths, np, title, hex, client, job_hex, cause, sizeof cause))
        return refuse(cause, out, cap, out_len);
    note = __atomic_load_n(&g_note, __ATOMIC_ACQUIRE);
    if (has_job && note) note(job, op, np > 0 ? paths[0] : "", np > 1 ? paths[1] : "", hex);
    return -1;
}
