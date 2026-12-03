/* Cross-surface sync on the test data server (tests/leases.rs): the REAL lease table
 * (payload/src/leases.c), RPC gate (lease_guard.c) and journal (console_events.c) wired the way
 * ps5upload's ava1_glue.c and lease_runtime.c wire them, around the test server's real data plane:
 *   - every method goes through lease_guard_rpc first (job.run delete, job.copy move, fs.rename,
 *     app.unregister, ...);
 *   - the lease and events management methods (209, 210) answer MgmtText like the helper;
 *   - the data layer's may_write asks the table (no new write where a change holds);
 *   - implicit leases: the data layer's running upload roots, as the helper derives them;
 *   - device liveness: the server's online sessions; "console" is always live.
 * What the console page (Minion) does is driven from the test through the FFI below. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ava1_app_gen.h"
#include "ava1_data.h"
#include "ava1_gen.h"
#include "ava1_server.h"
#include "ava1_wire.h"
#include "console_events.h"
#include "leases.h"
#include "test_shim.h"

static void hex_of(const uint8_t *k, char out[65]) {
    static const char h[] = "0123456789abcdef";
    int i;
    for (i = 0; i < 32; i++) {
        out[2 * i] = h[k[i] >> 4];
        out[2 * i + 1] = h[k[i] & 15];
    }
    out[64] = 0;
}

static int t_online(char (*out)[65], int max) {
    ava1_online_t on[16];
    int n = ava1_server_online(on, max < 16 ? max : 16), i;
    for (i = 0; i < n; i++) hex_of(on[i].key, out[i]);
    return n;
}

static int t_implicit(lease_implicit_t *out, int max) {
    char roots[8][AVA1_MAX_PATH + 1];
    int n = ava1_data_upload_roots(roots, 8), i, k = 0;
    for (i = 0; i < n && k < max; i++) {
        char key[LEASE_KEY_MAX];
        snprintf(key, sizeof key, "path:%s", roots[i]);
        if (lease_req_fill(&out[k].req, key, LEASE_WRITE, 0) != 0) continue;
        memset(&out[k].owner, 0, sizeof out[k].owner);
        snprintf(out[k].owner.device, sizeof out[k].owner.device, "unknown");
        snprintf(out[k].owner.surface, sizeof out[k].owner.surface, "app");
        snprintf(out[k].label, sizeof out[k].label, "Uploading");
        k++;
    }
    return k;
}

static int t_name(const char *hex, char *out, size_t cap) {
    if (!strcmp(hex, "unknown")) return 0;
    return snprintf(out, cap, "Device %.4s", hex);
}

static void t_event(const char *kind, const char *fields) { cev_emit(kind, fields); }

/* A MgmtText reply. */
static int text_reply(const char *json, int n, uint8_t *out, size_t cap, size_t *out_len) {
    ava1_mgmt_text_t m;
    ava1_w_t w;
    memset(&m, 0, sizeof m);
    m.body = (const uint8_t *)json;
    m.body_len = (uint32_t)n;
    ava1_w_init(&w, out, cap);
    if (ava1_mgmt_text_encode(&m, &w) != 0) return AVA1_ERR_INTERNAL;
    *out_len = w.len;
    return AVA1_STATUS_OK;
}

static int pre_rpc(uint16_t method, const uint8_t *body, uint32_t len, uint8_t *out, size_t cap, size_t *out_len) {
    int g = lease_guard_rpc(method, body, len, ava1_server_rpc_peer(), out, cap, out_len);
    if (g >= 0) return g;
    if (method == AVA1_METHOD_LEASE || method == AVA1_METHOD_EVENTS) {
        ava1_mgmt_text_t q;
        char *reply, hex[65];
        int n, st;
        if (ava1_mgmt_text_decode(body, len, &q) != 0) return AVA1_ERR_PROTOCOL;
        reply = malloc(CEV_REPLY_MAX);
        if (!reply) return AVA1_ERR_INTERNAL;
        hex_of(ava1_server_rpc_peer(), hex);
        n = method == AVA1_METHOD_LEASE ? leases_call(hex, (const char *)q.body, q.body_len, reply, LEASE_REPLY_MAX)
                                        : cev_call((const char *)q.body, q.body_len, reply, CEV_REPLY_MAX);
        st = n < 0 ? (int)AVA1_ERR_INTERNAL : text_reply(reply, n, out, cap, out_len);
        free(reply);
        return st;
    }
    return -1;
}

static int may_write(const char *p) {
    lease_req_t r;
    lease_hit_t h;
    char key[LEASE_KEY_MAX];
    if (snprintf(key, sizeof key, "path:%s", p) >= (int)sizeof key || lease_req_fill(&r, key, LEASE_WRITE, 0) != 0) return 1;
    (void)h;
    return leases_check_quick(&r, 1) != LEASE_CONFLICT; /* no hook: AVA1 holds its job locks here */
}

/* ---- FFI ---- */

void ava1_test_leases_on(int on) {
    if (on) {
        lease_runtime_t rt;
        memset(&rt, 0, sizeof rt);
        rt.online = t_online;
        rt.implicit = t_implicit;
        rt.name = t_name;
        leases_set_runtime(&rt);
        leases_reset(1000);
        leases_set_event_hook(t_event);
        cev_reset(5000, 4242);
        ava1_test_hooks.pre_rpc = pre_rpc;
        ava1_test_hooks.may_write = may_write;
    } else {
        ava1_test_hooks.pre_rpc = NULL;
        ava1_test_hooks.may_write = NULL;
        leases_set_event_hook(NULL);
        leases_set_runtime(NULL);
        leases_reset(1000);
    }
}

/* What Minion does when its queue installs: a console-held lease on the install slot, the title
 * and the package (read). The id, or 0 with the holder's token in `token` (cap >= 32). */
uint64_t ava1_test_console_install(const char *title, const char *pkg, char *token, size_t cap) {
    lease_req_t r[3];
    lease_owner_t o;
    lease_hit_t hit;
    uint64_t id = 0;
    char key[LEASE_KEY_MAX];
    int n = 0;
    if (lease_req_fill(&r[n++], "slot:install", LEASE_EXCLUSIVE, 0) != 0) return 0;
    snprintf(key, sizeof key, "title:%s", title);
    if (lease_req_fill(&r[n++], key, LEASE_EXCLUSIVE, 0) != 0) return 0;
    snprintf(key, sizeof key, "path:%s", pkg);
    if (lease_req_fill(&r[n++], key, LEASE_READ, LEASE_F_FILE) != 0) return 0;
    memset(&o, 0, sizeof o);
    snprintf(o.device, sizeof o.device, "console");
    snprintf(o.surface, sizeof o.surface, "minion");
    snprintf(o.client, sizeof o.client, "queue:1");
    if (token && cap) token[0] = 0;
    if (leases_take(r, n, &o, "Installing Game", 90, 0, &id, &hit, NULL, 0, NULL) != 1) {
        if (token && cap && hit.token) snprintf(token, cap, "%s", hit.token);
        return 0;
    }
    return id;
}

void ava1_test_lease_release(uint64_t id) { (void)leases_release(id, NULL); }

/* Minion's own delete button, through the page's guard: 1 refused (cause filled), 0 allowed. */
int ava1_test_console_delete_refused(const char *path, char *cause, size_t cap) {
    const char *p[1] = { path };
    return lease_guard_check(LEASE_OP_DELETE, p, 1, NULL, "console", "page", NULL, cause, cap, NULL, 0);
}
