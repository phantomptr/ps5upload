/* See include/install_cancel.h. No Sony call here: the calls come in through ic_ops_t. */
#include "install_cancel.h"

#include <stdio.h>
#include <string.h>

static int upper_alnum(char c) { return (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'); }

int ic_content_id_ok(const char *cid) {
    size_t i;
    if (!cid || strlen(cid) != 36) return 0;
    for (i = 0; i < 36; i++) {
        char c = cid[i];
        if (i == 6 || i == 19) {
            if (c != '-') return 0;
        } else if (i == 16) {
            if (c != '_') return 0;
        } else if (!upper_alnum(c)) {
            return 0;
        }
    }
    return 1;
}

int ic_subtypes_for_kind(const char *kind, int out[IC_SUBTYPES_MAX]) {
    int n = 0;
    if (!kind) return 0;
    if (!strcmp(kind, "game") || !strcmp(kind, "app")) out[n++] = IC_SUBTYPE_GAME;
    else if (!strcmp(kind, "patch")) out[n++] = IC_SUBTYPE_GAME_PATCH;
    else if (!strcmp(kind, "dlc")) out[n++] = IC_SUBTYPE_GAME_AC;
    else return 0;
    out[n++] = IC_SUBTYPE_PACKAGE;
    return n;
}

static int fail(ic_result_t *r, const char *cause, uint32_t rc) {
    r->cause = cause;
    r->rc = rc;
    return -1;
}

int ic_cancel(const ic_ops_t *ops, const char *content_id, const char *kind, ic_result_t *r) {
    int subs[IC_SUBTYPES_MAX], n, i, rc, tries;
    int32_t task = IC_INVALID_TASK;
    r->cause = "ok";
    r->task = IC_INVALID_TASK;
    r->subtype = 0;
    r->rc = 0;
    if (!ic_content_id_ok(content_id)) return fail(r, "bad_content_id", 0);
    n = ic_subtypes_for_kind(kind, subs);
    if (n == 0) return fail(r, "bad_kind", 0);
    if (!ops || !ops->find || !ops->stop || !ops->unregister || !ops->sleep_ms) return fail(r, "unsupported", 0);
    for (i = 0; i < n; i++) {
        int32_t t = IC_INVALID_TASK;
        rc = ops->find(ops->ctx, content_id, subs[i], &t);
        fprintf(stderr, "[install-cancel] find %s subtype %d: rc=0x%08X task=%d\n", content_id, subs[i], (unsigned)rc,
                (int)t);
        if (rc == 0 && t >= 0) {
            task = t;
            r->subtype = subs[i];
            break;
        }
    }
    if (task < 0) return fail(r, "no_task", 0);
    r->task = task;
    rc = ops->stop(ops->ctx, task);
    fprintf(stderr, "[install-cancel] stop task %d: rc=0x%08X\n", (int)task, (unsigned)rc);
    if (rc != 0) return fail(r, "stop_refused", (uint32_t)rc);
    rc = ops->unregister(ops->ctx, task);
    fprintf(stderr, "[install-cancel] unregister task %d: rc=0x%08X\n", (int)task, (unsigned)rc);
    if (rc != 0) return fail(r, "unregister_refused", (uint32_t)rc);
    /* Gone when the content id no longer finds that task (Sony may take a moment). */
    for (tries = 0; tries < IC_VERIFY_TRIES; tries++) {
        int32_t t = IC_INVALID_TASK;
        ops->sleep_ms(ops->ctx, IC_VERIFY_GAP_MS);
        rc = ops->find(ops->ctx, content_id, r->subtype, &t);
        if (rc != 0 || t < 0 || t != task) {
            fprintf(stderr, "[install-cancel] task %d gone (find rc=0x%08X)\n", (int)task, (unsigned)rc);
            return 0;
        }
    }
    fprintf(stderr, "[install-cancel] task %d still listed after the unregister\n", (int)task);
    return fail(r, "still_there", 0);
}

int ic_result_json(const ic_result_t *r, char *out, size_t cap) {
    int n;
    if (!strcmp(r->cause, "ok"))
        n = snprintf(out, cap, "{\"ok\":true,\"task\":%d}", (int)r->task);
    else
        n = snprintf(out, cap, "{\"ok\":false,\"error\":\"%s\",\"rc\":\"0x%08X\"}", r->cause, (unsigned)r->rc);
    return n < 0 || (size_t)n >= cap ? -1 : n;
}
