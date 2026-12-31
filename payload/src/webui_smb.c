/* See include/webui_smb.h. Routes run on the web server's worker threads (256 KiB stacks): every
 * buffer larger than a path is on the heap, and a password is wiped from every buffer that held it. */
#include "webui_smb.h"

#include <dirent.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "ava1_data.h"
#include "monocypher.h"
#include "path_policy.h"
#include "smb_client.h"
#include "smb_shares.h"
#include "smbd_json.h"
#include "smbd_path.h"
#include "smbd_proto.h"
#include "webui_server.h"
#include "lease_runtime.h"
#include "leases.h"
#include "library_manifest.h"
#include "webui_settings.h"

/* A request that talks to a server waits this long for the daemon (its own SMB timeout is 8 s). */
#define SMB_WAIT_MS 12000
#define SMB_QUICK_MS 4000
/* Server requests in flight at once: the web server has four workers, and a server that does not
 * answer must not hold them all. */
#define SMB_INFLIGHT_MAX 2

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_inflight;

/* A removed share's library cache (smbd_library.h: <id>.json and icons/<id>-*.png) goes with it;
 * it used to stay behind forever. Best effort: a cache that was never written is nothing to do. */
static void drop_library_cache(const char *id) {
    char path[SMBP_PATH_MAX];
    char prefix[SMB_ID_LEN + 2];
    DIR *d;
    struct dirent *e;
    if (snprintf(path, sizeof path, "%s/%s.json", SMBD_LIB_DIR, id) < (int)sizeof path) unlink(path);
    snprintf(prefix, sizeof prefix, "%s-", id);
    snprintf(path, sizeof path, "%s/icons", SMBD_LIB_DIR);
    d = opendir(path);
    if (!d) return;
    while ((e = readdir(d)) != NULL) {
        if (strncmp(e->d_name, prefix, strlen(prefix)) != 0) continue;
        if (snprintf(path, sizeof path, "%s/icons/%s", SMBD_LIB_DIR, e->d_name) < (int)sizeof path) unlink(path);
    }
    closedir(d);
}

int webui_smb_http_status(const char *t) {
    if (!t) return 500;
    if (!strcmp(t, "bad_request") || !strcmp(t, "bad_name") || !strncmp(t, "bad_", 4) || !strcmp(t, "too_deep") ||
        !strcmp(t, "into_itself") || !strcmp(t, "not_a_pkg"))
        return 400;
    if (!strcmp(t, "smb_auth") || !strcmp(t, "access_denied") || !strcmp(t, "path_not_allowed")) return 403;
    if (!strcmp(t, "smb_no_share") || !strcmp(t, "not_found") || !strcmp(t, "unknown_share") ||
        !strcmp(t, "unknown_job"))
        return 404;
    if (!strcmp(t, "exists") || !strcmp(t, "not_dir") || !strcmp(t, "is_dir") || !strcmp(t, "cancelled") ||
        !strcmp(t, "smb_not_supported") || !strcmp(t, "share_busy_installing") || !strcmp(t, "host_key_unknown") ||
        !strcmp(t, "host_key_changed"))
        return 409;
    if (!strcmp(t, "no_space") || !strcmp(t, "shares_full")) return 507;
    if (!strcmp(t, "busy") || !strncmp(t, "smb_daemon_", 11) || !strcmp(t, "smb_loader_unavailable")) return 503;
    if (!strcmp(t, "smb_unreachable") || !strcmp(t, "smb_timeout") || !strcmp(t, "smb_disconnected") ||
        !strcmp(t, "tls_failed"))
        return 502;
    return 500;
}

/* ---- replies ---- */

static void reply(int fd, int status, sj_buf_t *b) {
    if (b->err || !b->buf) webui_send_json(fd, 500, "{\"error\":\"out_of_memory\"}");
    else webui_send(fd, status, "application/json", b->buf, b->len);
}

static void fail(int fd, const char *token, const char *detail) {
    sj_buf_t b;
    sj_init(&b, 2048);
    sj_raw(&b, "{");
    sj_kv_str(&b, 0, "error", token);
    if (detail && detail[0]) sj_kv_str(&b, 1, "detail", detail);
    sj_raw(&b, "}");
    reply(fd, webui_smb_http_status(token), &b);
    sj_free(&b);
}

/* A daemon reply as it is (200), or its {"error"} with the matching status. */
static void relay(int fd, const char *r) {
    char tok[64];
    size_t n = strlen(r);
    if (sj_str(r, n, "error", tok, sizeof tok) == 1) {
        if (!strcmp(tok, "key")) strcpy(tok, "smb_daemon_unavailable");
        webui_send(fd, webui_smb_http_status(tok), "application/json", r, n);
        return;
    }
    webui_send(fd, 200, "application/json", r, n);
}

static int enter(int fd) {
    int ok;
    pthread_mutex_lock(&g_mu);
    ok = g_inflight < SMB_INFLIGHT_MAX;
    if (ok) g_inflight++;
    pthread_mutex_unlock(&g_mu);
    if (!ok) fail(fd, "busy", NULL);
    return ok ? 0 : -1;
}

static void leave(void) {
    pthread_mutex_lock(&g_mu);
    g_inflight--;
    pthread_mutex_unlock(&g_mu);
}

/* Ask the daemon; answer the page with its reply (relay) or with why it could not be asked. The
 * request buffer is wiped (it carries the password). Returns the reply (heap) when keep is set. */
static char *ask(int fd, sj_buf_t *req, int timeout_ms, int keep) {
    char *r = NULL, err[48];
    int rc;
    if (req->err || !req->buf) {
        sj_free(req);
        fail(fd, "out_of_memory", NULL);
        return NULL;
    }
    rc = smbc_request(req->buf, req->len, timeout_ms, 1, &r, err, sizeof err);
    crypto_wipe(req->buf, req->cap);
    sj_free(req);
    if (rc != 0) {
        fail(fd, err[0] ? err : "smb_daemon_unavailable", NULL);
        return NULL;
    }
    if (keep) return r;
    relay(fd, r);
    free(r);
    return NULL;
}

/* The connection fields of a saved server (password included) for a daemon request. An SMB share's
 * request is exactly as before (no "proto": the daemon reads its absence as SMB). */
static void conn_fields(sj_buf_t *b, const smb_share_t *s) {
    if (!smb_share_is_smb(s)) sj_kv_str(b, 1, "proto", s->proto);
    sj_kv_str(b, 1, "host", s->host);
    sj_fmt(b, ",\"port\":%u", (unsigned)s->port);
    sj_kv_str(b, 1, "share", s->share);
    sj_kv_str(b, 1, "user", s->user);
    sj_kv_str(b, 1, "password", s->password);
    sj_kv_str(b, 1, "domain", s->domain);
    if (!smb_share_is_smb(s)) {
        sj_kv_str(b, 1, "base", s->base);
        sj_fmt(b, ",\"from_root\":%s", s->from_root ? "true" : "false");
        sj_kv_str(b, 1, "host_key", s->host_key);
        if (smbd_user_agent_emit(s->proto, s->user_agent)) sj_kv_str(b, 1, "user_agent", s->user_agent);
    }
    if (!strcmp(s->proto, "sftp") && s->ssh_key[0]) sj_kv_str(b, 1, "ssh_key", s->ssh_key);
}

static void share_json(sj_buf_t *b, const smb_share_t *s) {
    char path[1100];
    smb_path_make(s->id, s->start_path, path, sizeof path);
    sj_raw(b, "{");
    sj_kv_str(b, 0, "id", s->id);
    sj_kv_str(b, 1, "name", s->name);
    sj_kv_str(b, 1, "proto", smb_share_is_smb(s) ? "smb" : s->proto);
    sj_kv_str(b, 1, "host", s->host);
    sj_fmt(b, ",\"port\":%u", (unsigned)s->port);
    sj_kv_str(b, 1, "share", s->share);
    sj_kv_str(b, 1, "user", s->user);
    sj_kv_str(b, 1, "domain", s->domain);
    sj_kv_str(b, 1, "start_path", s->start_path);
    sj_kv_str(b, 1, "base", s->base);
    sj_fmt(b, ",\"from_root\":%s", s->from_root ? "true" : "false");
    sj_kv_str(b, 1, "host_key", s->host_key); /* not a secret: what the user accepted */
    sj_kv_str(b, 1, "user_agent", s->user_agent); /* "" = built-in default; ignored for other protocols */
    sj_fmt(b, ",\"has_password\":%s", s->password[0] ? "true" : "false");
    sj_fmt(b, ",\"has_key\":%s", s->ssh_key[0] ? "true" : "false"); /* the key itself never leaves */
    sj_kv_str(b, 1, "path", path);
    sj_raw(b, "}");
}

/* "path" of the request as a saved share (password included: wipe it) + the path in it. On
 * failure the page has been answered and -1 returned. */
static int share_path(int fd, const char *b, size_t n, const char *key, smb_share_t *s, char *rel, size_t cap) {
    char p[SMBP_PATH_MAX + 32], id[SMB_ID_LEN + 1];
    char tok[16];
    int rc;
    snprintf(tok, sizeof tok, "bad_%s", key);
    if (sj_str(b, n, key, p, sizeof p) != 1 || smb_path_parse(p, id, rel, cap) != 0) {
        fail(fd, tok, NULL);
        return -1;
    }
    rc = smb_shares_get(id, s);
    if (rc != 0) {
        fail(fd, rc == SMB_SHARES_E_NOT_FOUND ? "unknown_share" : "io_error", NULL);
        return -1;
    }
    return 0;
}

static void wipe_share(smb_share_t *s) {
    crypto_wipe(s->password, sizeof s->password);
    crypto_wipe(s->ssh_key, sizeof s->ssh_key);
}

/* ---- routes ---- */

void webui_smb_shares(const char *b, size_t n, uint8_t *out, int fd) {
    smb_share_t *v = calloc(SMB_SHARES_MAX, sizeof *v);
    sj_buf_t r;
    int cnt, i;
    (void)b;
    (void)n;
    (void)out;
    if (!v) {
        fail(fd, "out_of_memory", NULL);
        return;
    }
    cnt = smb_shares_load(v, SMB_SHARES_MAX);
    if (cnt < 0) {
        free(v);
        fail(fd, "io_error", NULL);
        return;
    }
    sj_init(&r, 0);
    sj_raw(&r, "{\"shares\":[");
    for (i = 0; i < cnt; i++) {
        if (i) sj_raw(&r, ",");
        share_json(&r, &v[i]);
    }
    /* what this helper can save: the page and the app offer only these (an older helper has none) */
    sj_raw(&r, "],\"protocols\":" SMB_PROTOS_JSON "}");
    crypto_wipe(v, SMB_SHARES_MAX * sizeof *v);
    free(v);
    reply(fd, 200, &r);
    sj_free(&r);
}

/* The "server" text the page sends, as a host and port (and a share / folder when it carried one).
 * NULL, or the refusal's token. */
static const char *server_of(const char *b, size_t n, smb_share_t *s) {
    char text[SMBP_PATH_MAX + SMBP_HOST_MAX], share[SMBP_SHARE_MAX], path[SMBP_PATH_MAX];
    if (!smb_share_is_smb(s)) {
        /* an FTP or WebDAV address; a path in it is the WebDAV root, or FTP's start folder */
        uint64_t port = 0;
        if (sj_str(b, n, "server", text, sizeof text) != 1 ||
            smb_parse_source_server(text, s->proto, s->host, sizeof s->host, &s->port, path, sizeof path) != 0)
            return "bad_host";
        if (sj_u64(b, n, "port", &port) < 0 || port > 65535) return "bad_port";
        if (port) s->port = (uint16_t)port;
        if (!strncmp(s->proto, "webdav", 6)) {
            if (!s->base[0] && path[0]) snprintf(s->base, sizeof s->base, "%s", path);
        } else if (!s->start_path[0] && path[0]) {
            snprintf(s->start_path, sizeof s->start_path, "%s", path);
        }
        return NULL;
    }
    if (sj_str(b, n, "server", text, sizeof text) != 1 ||
        smbp_parse_server(text, s->host, sizeof s->host, &s->port, share, sizeof share, path, sizeof path) != 0)
        return "bad_host";
    if (!s->share[0] && share[0]) snprintf(s->share, sizeof s->share, "%s", share);
    if (!s->start_path[0] && path[0]) snprintf(s->start_path, sizeof s->start_path, "%s", path);
    return NULL;
}

static const char *creds_of(const char *b, size_t n, smb_share_t *s, int *password_given) {
    int rc;
    if (sj_str(b, n, "user", s->user, sizeof s->user) < 0) return "bad_user";
    if (sj_str(b, n, "domain", s->domain, sizeof s->domain) < 0) return "bad_domain";
    rc = sj_str(b, n, "password", s->password, sizeof s->password);
    if (rc < 0) return "bad_password";
    if (password_given) *password_given = rc == 1;
    return NULL;
}

void webui_smb_discover(const char *b, size_t n, uint8_t *out, int fd) {
    smb_share_t *s = calloc(1, sizeof *s), *old = NULL;
    sj_buf_t req, r;
    char *rep, *arr;
    const char *why;
    size_t rl;
    int given = 0, rc;
    (void)out;
    if (!s) {
        fail(fd, "out_of_memory", NULL);
        return;
    }
    if (sj_str(b, n, "proto", s->proto, sizeof s->proto) < 0 || !smb_share_is_smb(s)) {
        fail(fd, "bad_proto", NULL); /* finding shares is SMB's */
        goto done;
    }
    if ((why = server_of(b, n, s)) != NULL || (why = creds_of(b, n, s, &given)) != NULL) {
        fail(fd, why, NULL);
        goto done;
    }
    /* editing a saved share ("id") without retyping its password looks with the saved one, for
     * the same server and user, as save_core does */
    if ((rc = sj_str(b, n, "id", s->id, sizeof s->id)) < 0) {
        fail(fd, "bad_id", NULL);
        goto done;
    }
    if (rc == 1 && !given) {
        if (!(old = calloc(1, sizeof *old))) {
            fail(fd, "out_of_memory", NULL);
            goto done;
        }
        if (smb_shares_get(s->id, old) != 0) {
            fail(fd, "unknown_share", NULL);
            goto done;
        }
        if (!strcmp(old->host, s->host) && !strcmp(old->user, s->user)) memcpy(s->password, old->password, sizeof s->password);
    }
    if (enter(fd) != 0) goto done;
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"shares\"");
    sj_kv_str(&req, 1, "host", s->host);
    sj_fmt(&req, ",\"port\":%u", (unsigned)s->port);
    sj_kv_str(&req, 1, "user", s->user);
    sj_kv_str(&req, 1, "password", s->password);
    sj_kv_str(&req, 1, "domain", s->domain);
    rep = ask(fd, &req, SMB_WAIT_MS, 1);
    leave();
    if (!rep) goto done;
    rl = strlen(rep);
    arr = strstr(rep, "\"shares\":");
    if (!arr || sj_str(rep, rl, "error", s->name, sizeof s->name) == 1) {
        relay(fd, rep);
        free(rep);
        goto done;
    }
    /* the daemon's {"shares":[...]} with the parsed address in front */
    sj_init(&r, 0);
    sj_raw(&r, "{");
    sj_kv_str(&r, 0, "host", s->host);
    sj_fmt(&r, ",\"port\":%u", (unsigned)s->port);
    sj_kv_str(&r, 1, "share", s->share);
    sj_kv_str(&r, 1, "path", s->start_path);
    sj_raw(&r, ",");
    sj_raw(&r, arr);
    free(rep);
    reply(fd, 200, &r);
    sj_free(&r);
done:
    if (old) {
        wipe_share(old);
        free(old);
    }
    wipe_share(s);
    free(s);
}

/* Save (add, or replace by id) a share after signing in to it and opening its start folder: 200
 * with *res = {"share":share,"dialect"}; else the HTTP status with `tok` set, and *res the daemon's
 * own {"error","detail"} when it answered one (empty otherwise). *res is always set up: free it.
 * The page's /api/smb/save and the PC's smb.shares_save both come here. */
static int save_core(const char *b, size_t n, sj_buf_t *res, char *tok, size_t tok_cap) {
    smb_share_t *s = calloc(1, sizeof *s), *old = calloc(1, sizeof *old);
    sj_buf_t req;
    char *rep = NULL, dialect[16] = "", info[64] = "", err[48] = "";
    const char *why = NULL;
    int given = 0, rc, st = 500;
    sj_init(res, 0);
    tok[0] = '\0';
    if (!s || !old) {
        why = "out_of_memory";
        goto done;
    }
    if (sj_str(b, n, "id", s->id, sizeof s->id) < 0) {
        why = "bad_id";
        goto done;
    }
    if (s->id[0] && smb_shares_get(s->id, old) != 0) {
        why = "unknown_share";
        goto done;
    }
    if (sj_str(b, n, "name", s->name, sizeof s->name) < 0 || sj_str(b, n, "share", s->share, sizeof s->share) < 0 ||
        sj_str(b, n, "start_path", s->start_path, sizeof s->start_path) < 0 ||
        sj_str(b, n, "proto", s->proto, sizeof s->proto) < 0 || sj_str(b, n, "base", s->base, sizeof s->base) < 0 ||
        (rc = sj_bool(b, n, "from_root", &s->from_root)) < 0) {
        why = "bad_request";
        goto done;
    }
    if (rc == 0 && s->id[0]) s->from_root = old->from_root; /* not sent: as saved */
    if (!smb_proto_port(s->proto)) {
        why = "bad_proto";
        goto done;
    }
    if (smb_share_is_smb(s)) snprintf(s->proto, sizeof s->proto, "smb");
    /* WebDAV-only, connection-local. An omitted field on an edit keeps the saved value while the
     * resulting connection is WebDAV; explicit "" (or spaces) clears it back to the default. */
    if (smbd_user_agent_proto(s->proto)) {
        if (smbd_user_agent_for_edit(b, n, s->id[0] && smbd_user_agent_proto(old->proto), old->user_agent,
                                     s->user_agent, sizeof s->user_agent) < 0) {
            why = "bad_user_agent";
            goto done;
        }
    }
    {
        int hk = sj_str(b, n, "host_key", s->host_key, sizeof s->host_key);
        if (hk < 0) {
            why = "bad_host_key";
            goto done;
        }
        if ((why = server_of(b, n, s)) != NULL || (why = creds_of(b, n, s, &given)) != NULL) goto done;
        /* editing without a fingerprint keeps the accepted one, for the same server */
        if (hk == 0 && s->id[0] && !strcmp(old->proto, s->proto) && !strcmp(old->host, s->host) &&
            old->port == (s->port ? s->port : smb_proto_port(s->proto)))
            memcpy(s->host_key, old->host_key, sizeof s->host_key);
    }
    /* editing without retyping the password keeps the saved one (for the same server and user; the
     * same port too: another port of that host could be anything listening there) */
    if (s->id[0] && !given && !strcmp(old->host, s->host) && !strcmp(old->user, s->user) &&
        smb_share_is_smb(old) == smb_share_is_smb(s) && !strcmp(old->proto, s->proto) &&
        (old->port ? old->port : smb_proto_port(old->proto)) == (s->port ? s->port : smb_proto_port(s->proto)))
        memcpy(s->password, old->password, sizeof s->password);
    if (!strcmp(s->proto, "sftp")) {
        /* a private key (its text; it is sealed like the password and never sent back), or none */
        int kr = sj_str(b, n, "ssh_key", s->ssh_key, sizeof s->ssh_key), drop = 0;
        if (kr < 0 || sj_bool(b, n, "drop_key", &drop) < 0) {
            why = "bad_key";
            goto done;
        }
        /* editing without a new key keeps the saved one (for the same server and user) */
        if (kr == 0 && !drop && s->id[0] && !strcmp(old->proto, "sftp") && !strcmp(old->host, s->host) &&
            !strcmp(old->user, s->user))
            memcpy(s->ssh_key, old->ssh_key, sizeof s->ssh_key);
        if (!s->ssh_key[0] && !s->password[0]) {
            why = "bad_password"; /* SFTP has no guest sign-in */
            goto done;
        }
    }
    if (smb_share_check(s, &why) != 0) goto done;
    pthread_mutex_lock(&g_mu);
    rc = g_inflight < SMB_INFLIGHT_MAX;
    if (rc) g_inflight++;
    pthread_mutex_unlock(&g_mu);
    if (!rc) {
        why = "busy";
        goto done;
    }
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"probe\"");
    conn_fields(&req, s);
    sj_kv_str(&req, 1, "path", s->start_path);
    rc = req.err || !req.buf ? -1 : smbc_request(req.buf, req.len, SMB_WAIT_MS, 1, &rep, err, sizeof err);
    if (req.buf) crypto_wipe(req.buf, req.cap);
    sj_free(&req);
    leave();
    if (rc != 0) {
        snprintf(tok, tok_cap, "%s", err[0] ? err : "smb_daemon_unavailable");
        st = webui_smb_http_status(tok);
        goto done;
    }
    if (sj_str(rep, strlen(rep), "error", tok, tok_cap) == 1) {
        if (!strcmp(tok, "key")) snprintf(tok, tok_cap, "smb_daemon_unavailable");
        else sj_raw(res, rep);
        st = webui_smb_http_status(tok);
        goto done;
    }
    (void)sj_str(rep, strlen(rep), "dialect", dialect, sizeof dialect);
    (void)sj_str(rep, strlen(rep), "info", info, sizeof info);
    rc = smb_shares_put(s);
    if (rc != 0) {
        why = rc == SMB_SHARES_E_FULL ? "shares_full" : "io_error";
        goto done;
    }
    sj_raw(res, "{\"share\":");
    share_json(res, s);
    sj_kv_str(res, 1, "dialect", dialect);
    sj_kv_str(res, 1, "info", info);
    sj_raw(res, "}");
    st = 200;
done:
    if (why) {
        snprintf(tok, tok_cap, "%s", why);
        st = webui_smb_http_status(tok);
    }
    free(rep);
    if (s) wipe_share(s);
    if (old) wipe_share(old);
    free(s);
    free(old);
    return st;
}

void webui_smb_save(const char *b, size_t n, uint8_t *out, int fd) {
    sj_buf_t r;
    char tok[64];
    int st = save_core(b, n, &r, tok, sizeof tok);
    (void)out;
    if (st == 200 || (r.buf && r.len && !r.err)) reply(fd, st, &r);
    else fail(fd, tok[0] ? tok : "internal", NULL);
    sj_free(&r);
}

void webui_smb_remove(const char *b, size_t n, uint8_t *out, int fd) {
    char id[SMB_ID_LEN + 2];
    int rc;
    (void)out;
    if (sj_str(b, n, "id", id, sizeof id) != 1 || strlen(id) != SMB_ID_LEN) {
        fail(fd, "bad_id", NULL);
        return;
    }
    rc = smb_shares_remove(id);
    if (rc == SMB_SHARES_E_NOT_FOUND) fail(fd, "unknown_share", NULL);
    else if (rc != 0) fail(fd, "io_error", NULL);
    else {
        drop_library_cache(id);
        webui_send_json(fd, 200, "{}");
    }
}

/* list / stat / mkdir: one saved share, one path, one daemon call. */
static void path_op(const char *op, const char *b, size_t n, int fd) {
    smb_share_t *s = calloc(1, sizeof *s);
    char *rel = malloc(SMBP_PATH_MAX), *rep;
    sj_buf_t req;
    uint64_t offset = 0, limit = SMBD_LIST_MAX;
    int missing_ok = 0;
    if (!s || !rel) {
        fail(fd, "out_of_memory", NULL);
        goto done;
    }
    if (share_path(fd, b, n, "path", s, rel, SMBP_PATH_MAX) != 0) goto done;
    if (!strcmp(op, "list") && (sj_u64(b, n, "offset", &offset) < 0 || sj_u64(b, n, "limit", &limit) < 0)) {
        fail(fd, "bad_request", NULL);
        goto done;
    }
    if (!strcmp(op, "mkdir") && !rel[0]) {
        fail(fd, "bad_path", NULL);
        goto done;
    }
    if (sj_bool(b, n, "missing_ok", &missing_ok) < 0) missing_ok = 0;
    if (enter(fd) != 0) goto done;
    sj_init(&req, 0);
    sj_fmt(&req, "\"op\":\"%s\"", op);
    conn_fields(&req, s);
    sj_kv_str(&req, 1, "path", rel);
    if (!strcmp(op, "list")) sj_fmt(&req, ",\"offset\":%llu,\"limit\":%llu", (unsigned long long)offset, (unsigned long long)limit);
    rep = ask(fd, &req, SMB_WAIT_MS, 1);
    leave();
    if (rep) {
        char tok[32];
        if (missing_ok && sj_str(rep, strlen(rep), "error", tok, sizeof tok) == 1 && !strcmp(tok, "not_found"))
            webui_send_json(fd, 200, "{\"missing\":true}");
        else relay(fd, rep);
        free(rep);
    }
done:
    if (s) wipe_share(s);
    free(s);
    free(rel);
}

void webui_smb_list(const char *b, size_t n, uint8_t *out, int fd) {
    (void)out;
    path_op("list", b, n, fd);
}

void webui_smb_stat(const char *b, size_t n, uint8_t *out, int fd) {
    (void)out;
    path_op("stat", b, n, fd);
}

void webui_smb_mkdir(const char *b, size_t n, uint8_t *out, int fd) {
    (void)out;
    path_op("mkdir", b, n, fd);
}

/* Settings -> "Faster copy from network shares" (webui_settings.h smb_read_ahead): set at start
 * and on every change, read by each copy as it starts. */
static volatile int g_read_ahead = 1; /* the setting's default until the settings are read */

void webui_smb_set_read_ahead(int on) { __atomic_store_n(&g_read_ahead, on ? 1 : 0, __ATOMIC_RELAXED); }

int webui_smb_read_ahead(void) { return __atomic_load_n(&g_read_ahead, __ATOMIC_RELAXED); }

/* Concurrent ranged GETs for WebDAV downloads. Set at start and on every change; each copy takes
 * a snapshot for its request. */
static volatile int g_webdav_conns = WEBUI_SETTINGS_WEBDAV_CONNS_DEFAULT;

void webui_smb_set_webdav_conns(int n) {
    __atomic_store_n(&g_webdav_conns,
                     webui_settings_webdav_conns_ok(n) ? n : WEBUI_SETTINGS_WEBDAV_CONNS_DEFAULT,
                     __ATOMIC_RELAXED);
}

int webui_smb_webdav_conns(void) {
    int n = __atomic_load_n(&g_webdav_conns, __ATOMIC_RELAXED);
    return webui_settings_webdav_conns_ok(n) ? n : WEBUI_SETTINGS_WEBDAV_CONNS_DEFAULT;
}

/* The helper's own policy for a console path: what its file routes may read / write. */
static int local_allowed(const char *p, int write) {
    const ava1_data_cfg_t *cfg = ava1_data_cfg();
    if (!smbp_local_ok(p) || path_in_protected(p) || path_tree_op_refused(p) || !cfg) return 0;
    return write ? cfg->may_write && cfg->may_write(p) : cfg->may_read && cfg->may_read(p, 0);
}

/* ---- leases (leases.h): a share path's key, the check before a job, the job's note ---- */

/* share:<scheme>://<host>/<root>[/<rel>], the same key the daemon gives its jobs (smbd_jobs.c
 * jobs_lease_key): the root is the share (SMB), the DAV root (WebDAV), "~" (FTP, SFTP: the folder
 * it signs in to) or nothing (from the server's "/"). lease_canon_key folds the case of host and
 * root, so the daemon's lower-case ones are the same key. */
static void share_key(const smb_share_t *s, const char *rel, char *out, size_t cap) {
    const char *scheme = smb_share_is_smb(s) ? "smb" : s->proto;
    const char *root = smb_share_is_smb(s)                                       ? s->share
                       : !strcmp(s->proto, "webdav") || !strcmp(s->proto, "webdavs") ? s->base
                       : s->from_root                                            ? ""
                                                                                 : "~";
    size_t at;
    int k;
    while (*root == '/') root++;
    k = snprintf(out, cap, "share:%s://%s/%s", scheme, s->host, root);
    if (k < 0 || (size_t)k >= cap) {
        if (cap) out[0] = '\0';
        return;
    }
    at = (size_t)k;
    while (at > 6 && out[at - 1] == '/') out[--at] = '\0';
    while (*rel == '/') rel++;
    if (*rel) snprintf(out + at, cap - at, "/%s", rel);
}

/* 0 go on; 1 refused (answered to the page with the holder's token and plain text). */
static int lease_refused(int fd, lease_op_t op, const char *a, const char *b2) {
    const char *paths[2] = { a, b2 };
    char cause[512];
    lease_hit_t hit;
    if (!lease_guard_check(op, paths, b2 ? 2 : 1, NULL, LEASE_DEVICE_CONSOLE, "page", &hit, cause, sizeof cause, NULL, 0))
        return 0;
    {
        const char *msg = strstr(cause, ": ");
        fail(fd, hit.token ? hit.token : "in_use", msg ? msg + 2 : cause);
    }
    return 1;
}

/* Relays a job's start reply and notes the job, so it holds its leases while it runs. */
static void relay_noted(int fd, char *rep, const char *rk, const char *wk, const char *ck, const char *label) {
    char job[48];
    if (!rep) return;
    if (sj_str(rep, strlen(rep), "job", job, sizeof job) == 1 && job[0]) lease_runtime_smb_note(job, rk, wk, ck, label);
    relay(fd, rep);
    free(rep);
}

void webui_smb_copy(const char *b, size_t n, uint8_t *out, int fd) {
    smb_share_t *s = calloc(1, sizeof *s);
    char *src = malloc(SMBP_PATH_MAX + 32), *dst = malloc(SMBP_PATH_MAX + 32), *rel = malloc(SMBP_PATH_MAX);
    sj_buf_t req;
    int overwrite = 0, down, read_ahead, dav_conns;
    char skey[LEASE_KEY_MAX], lkey[LEASE_KEY_MAX], label[LEASE_LABEL_MAX];
    (void)out;
    if (!s || !src || !dst || !rel) {
        fail(fd, "out_of_memory", NULL);
        goto done;
    }
    if (sj_str(b, n, "src", src, SMBP_PATH_MAX + 32) != 1 || sj_str(b, n, "dest", dst, SMBP_PATH_MAX + 32) != 1) {
        fail(fd, "bad_request", NULL);
        goto done;
    }
    if (sj_bool(b, n, "overwrite", &overwrite) < 0) {
        fail(fd, "bad_overwrite", NULL);
        goto done;
    }
    down = !strncmp(src, SMB_PATH_PREFIX, sizeof SMB_PATH_PREFIX - 1);
    if (down == !strncmp(dst, SMB_PATH_PREFIX, sizeof SMB_PATH_PREFIX - 1)) {
        fail(fd, "bad_request", NULL); /* exactly one side is a share */
        goto done;
    }
    if (share_path(fd, b, n, down ? "src" : "dest", s, rel, SMBP_PATH_MAX) != 0) goto done;
    if (!rel[0]) {
        fail(fd, down ? "bad_src" : "bad_dest", NULL); /* never the whole share as one item */
        goto done;
    }
    if (!local_allowed(down ? dst : src, down)) {
        fail(fd, "path_not_allowed", NULL);
        goto done;
    }
    share_key(s, rel, skey, sizeof skey);
    if (lease_refused(fd, LEASE_OP_COPY, down ? skey : src, down ? dst : skey)) goto done;
    if (overwrite && lease_refused(fd, LEASE_OP_OVERWRITE, down ? dst : skey, NULL)) goto done;
    snprintf(lkey, sizeof lkey, "path:%s", down ? dst : src);
    snprintf(label, sizeof label, "Copying %s", rel);
    /* Counted like every other daemon call (enter/leave): the first request after a start waits
     * for the daemon to come up, and uncounted ones parked every web worker behind it, the page's
     * own files with them. Over the limit the page is told "busy" at once. */
    if (enter(fd) != 0) goto done;
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"copy\"");
    conn_fields(&req, s);
    sj_kv_str(&req, 1, "dir", down ? "down" : "up");
    sj_kv_str(&req, 1, "src", down ? rel : src);
    sj_kv_str(&req, 1, "dest", down ? dst : rel);
    sj_fmt(&req, ",\"overwrite\":%s", overwrite ? "true" : "false");
    /* A copy from a share reads ahead unless Settings turned it off (#1017); off, the request is
     * exactly as before 13.0.9 (no key: the daemon copies one read at a time). */
    read_ahead = down && webui_smb_read_ahead();
    if (read_ahead) sj_raw(&req, ",\"read_ahead\":true");
    /* Sent for every download so the daemon has one request shape; it only affects WebDAV with
     * read-ahead on. Other protocols ignore it. */
    dav_conns = down ? webui_smb_webdav_conns() : WEBUI_SETTINGS_WEBDAV_CONNS_DEFAULT;
    if (down) sj_fmt(&req, ",\"dav_conns\":%d", dav_conns);
    if (down)
        fprintf(stderr, "[smb] copy from %s %s %s (read-ahead %s, WebDAV connections %d)\n",
                smb_share_is_smb(s) ? "smb" : s->proto, s->host, s->share, read_ahead ? "on" : "off", dav_conns);
    else
        fprintf(stderr, "[smb] copy to %s %s %s\n", smb_share_is_smb(s) ? "smb" : s->proto, s->host, s->share);
    relay_noted(fd, ask(fd, &req, SMB_QUICK_MS, 1), down ? skey : lkey, down ? lkey : skey, "", label);
    leave();
done:
    if (s) wipe_share(s);
    free(s);
    free(src);
    free(dst);
    free(rel);
}

void webui_smb_delete(const char *b, size_t n, uint8_t *out, int fd) {
    smb_share_t *s = calloc(1, sizeof *s);
    char *rel = malloc(SMBP_PATH_MAX);
    char skey[LEASE_KEY_MAX], label[LEASE_LABEL_MAX];
    sj_buf_t req;
    (void)out;
    if (!s || !rel) {
        fail(fd, "out_of_memory", NULL);
        goto done;
    }
    if (share_path(fd, b, n, "path", s, rel, SMBP_PATH_MAX) != 0) goto done;
    if (!rel[0]) {
        fail(fd, "bad_path", NULL);
        goto done;
    }
    share_key(s, rel, skey, sizeof skey);
    if (lease_refused(fd, LEASE_OP_DELETE, skey, NULL)) goto done;
    if (enter(fd) != 0) goto done; /* counted, as in webui_smb_copy */
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"remove\"");
    conn_fields(&req, s);
    sj_kv_str(&req, 1, "path", rel);
    snprintf(label, sizeof label, "Deleting %s", rel);
    relay_noted(fd, ask(fd, &req, SMB_QUICK_MS, 1), "", "", skey, label);
    leave();
done:
    if (s) wipe_share(s);
    free(s);
    free(rel);
}

/* A rename inside one folder of a share: the swap of a Replace (the page's files/replace.ts). The daemon
 * refuses anything else as well; a target that is taken is the server's own "exists". */
void webui_smb_rename(const char *b, size_t n, uint8_t *out, int fd) {
    smb_share_t *s = calloc(1, sizeof *s);
    char *from = malloc(SMBP_PATH_MAX), *to = malloc(SMBP_PATH_MAX), *pf = malloc(SMBP_PATH_MAX), *pt = malloc(SMBP_PATH_MAX);
    char *raw = malloc(SMBP_PATH_MAX + 32), *rep;
    char id[SMB_ID_LEN + 1];
    sj_buf_t req;
    (void)out;
    if (!s || !from || !to || !pf || !pt || !raw) {
        fail(fd, "out_of_memory", NULL);
        goto done;
    }
    if (share_path(fd, b, n, "from", s, from, SMBP_PATH_MAX) != 0) goto done;
    if (sj_str(b, n, "to", raw, SMBP_PATH_MAX + 32) != 1 || smb_path_parse(raw, id, to, SMBP_PATH_MAX) != 0 || strcmp(id, s->id) != 0) {
        fail(fd, "bad_to", NULL);
        goto done;
    }
    smbp_parent(from, pf, SMBP_PATH_MAX);
    smbp_parent(to, pt, SMBP_PATH_MAX);
    if (!from[0] || !to[0] || strcmp(pf, pt) != 0) {
        fail(fd, "bad_path", NULL);
        goto done;
    }
    {
        char ka[LEASE_KEY_MAX], kb[LEASE_KEY_MAX];
        share_key(s, from, ka, sizeof ka);
        share_key(s, to, kb, sizeof kb);
        if (lease_refused(fd, LEASE_OP_RENAME, ka, kb)) goto done;
    }
    if (enter(fd) != 0) goto done;
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"rename\"");
    conn_fields(&req, s);
    sj_kv_str(&req, 1, "path", from);
    sj_kv_str(&req, 1, "to", to);
    rep = ask(fd, &req, SMB_WAIT_MS, 1);
    leave();
    if (rep) {
        relay(fd, rep);
        free(rep);
    }
done:
    if (s) wipe_share(s);
    free(s);
    free(from);
    free(to);
    free(pf);
    free(pt);
    free(raw);
}

static void job_op(const char *op, const char *b, size_t n, int fd) {
    char job[40];
    size_t i;
    sj_buf_t req;
    if (sj_str(b, n, "job", job, sizeof job) != 1 || strlen(job) != 32) {
        fail(fd, "bad_job", NULL);
        return;
    }
    for (i = 0; i < 32; i++)
        if (!((job[i] >= '0' && job[i] <= '9') || (job[i] >= 'a' && job[i] <= 'f'))) {
            fail(fd, "bad_job", NULL);
            return;
        }
    sj_init(&req, 0);
    sj_fmt(&req, "\"op\":\"%s\"", op);
    sj_kv_str(&req, 1, "job", job);
    {
        char *r = NULL, err[48], tok[32];
        int rc = smbc_request(req.buf ? req.buf : "", req.len, SMB_QUICK_MS, 0, &r, err, sizeof err);
        sj_free(&req);
        if (rc != 0) {
            /* no daemon: it ended (rest mode, idle) and its jobs with it */
            fail(fd, !strcmp(err, "smb_daemon_not_running") ? "unknown_job" : err, NULL);
            return;
        }
        {
            size_t rn = strlen(r);
            char st[16];
            /* A job's status carries its state and, once failed or cancelled, "error":"<why>":
             * that is the job's outcome, answered 200 as it is, never the daemon's refusal of the
             * request (which relay() would turn into 507/409/502 and the page into "disconnected",
             * leaving its failed / cancelled branches unreachable). */
            if (sj_str(r, rn, "state", st, sizeof st) == 1) webui_send(fd, 200, "application/json", r, rn);
            else if (sj_str(r, rn, "error", tok, sizeof tok) == 1 && !strcmp(tok, "not_found")) fail(fd, "unknown_job", NULL);
            else relay(fd, r);
        }
        free(r);
    }
}

void webui_smb_job(const char *b, size_t n, uint8_t *out, int fd) {
    (void)out;
    job_op("job", b, n, fd);
}

void webui_smb_cancel(const char *b, size_t n, uint8_t *out, int fd) {
    (void)out;
    job_op("cancel", b, n, fd);
}

void webui_smb_jobs(const char *b, size_t n, uint8_t *out, int fd) {
    char *r = NULL, err[48];
    (void)b;
    (void)n;
    (void)out;
    /* never starts the daemon just to list: no daemon, no jobs */
    if (smbc_request("\"op\":\"jobs\"", 11, SMB_QUICK_MS, 0, &r, err, sizeof err) != 0) {
        if (!strcmp(err, "smb_daemon_not_running")) webui_send_json(fd, 200, "{\"jobs\":[]}");
        else fail(fd, err, NULL);
        return;
    }
    relay(fd, r);
    free(r);
}

/* A listing for a poll: a daemon that is slow to answer costs one empty list, not a worker's seconds. */
#define SMB_PC_JOBS_MS 1500

char *webui_smb_pc_jobs(void) {
    char *r = NULL, err[48];
    if (smbc_request("\"op\":\"jobs\"", 11, SMB_PC_JOBS_MS, 0, &r, err, sizeof err) != 0) return NULL;
    return r;
}

int webui_smb_pc_cancel(const char *id, char *err, size_t err_cap) {
    sj_buf_t req;
    char *r = NULL, tok[32], daemon_err[48];
    int rc, i;
    if (strlen(id) != 32) {
        snprintf(err, err_cap, "bad_job");
        return -1;
    }
    for (i = 0; i < 32; i++)
        if (!((id[i] >= '0' && id[i] <= '9') || (id[i] >= 'a' && id[i] <= 'f'))) {
            snprintf(err, err_cap, "bad_job");
            return -1;
        }
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"cancel\"");
    sj_kv_str(&req, 1, "job", id);
    rc = smbc_request(req.buf ? req.buf : "", req.len, SMB_QUICK_MS, 0, &r, daemon_err, sizeof daemon_err);
    sj_free(&req);
    if (rc != 0) {
        snprintf(err, err_cap, "%s", !strcmp(daemon_err, "smb_daemon_not_running") ? "unknown_job" : daemon_err);
        return -1;
    }
    rc = 0;
    if (sj_str(r, strlen(r), "error", tok, sizeof tok) == 1 && strcmp(tok, "cancelled") != 0) {
        snprintf(err, err_cap, "%s", !strcmp(tok, "not_found") ? "unknown_job" : tok);
        rc = -1;
    }
    free(r);
    return rc;
}

/* ---- the game library (#498) ---- */

void webui_library_scan(const char *b, size_t n, uint8_t *out, int fd) {
    smb_share_t *s = NULL;
    char source[SMB_ID_LEN + 8];
    sj_buf_t req;
    (void)out;
    if (sj_str(b, n, "source", source, sizeof source) != 1) {
        fail(fd, "bad_source", NULL);
        return;
    }
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"scan\"");
    sj_kv_str(&req, 1, "source", source);
    if (!strcmp(source, "console")) {
        sj_raw(&req, ",\"local\":true");
    } else {
        int rc;
        s = calloc(1, sizeof *s);
        if (!s) {
            sj_free(&req);
            fail(fd, "out_of_memory", NULL);
            return;
        }
        rc = strlen(source) == SMB_ID_LEN ? smb_shares_get(source, s) : SMB_SHARES_E_NOT_FOUND;
        if (rc != 0) {
            sj_free(&req);
            free(s);
            fail(fd, rc == SMB_SHARES_E_NOT_FOUND ? "unknown_share" : "io_error", NULL);
            return;
        }
        conn_fields(&req, s);
        sj_kv_str(&req, 1, "path", s->start_path);
        fprintf(stderr, "[smb] library scan of %s %s %s\n", smb_share_is_smb(s) ? "smb" : s->proto, s->host, s->share);
    }
    /* Counted, as in webui_smb_copy. Refused: the request (it carries the password) is wiped here,
     * as ask() would have. */
    if (enter(fd) != 0) {
        if (req.buf) crypto_wipe(req.buf, req.cap);
        sj_free(&req);
    } else {
        libman_scan_started(source, LEASE_CONSOLE_NAME); /* the shared cache: who asked (library_manifest.h) */
        (void)ask(fd, &req, SMB_QUICK_MS, 0);
        leave();
    }
    if (s) wipe_share(s);
    free(s);
}

/* ---- stream install (#1073) ---- */

static int session_ok(const char *s) {
    size_t i;
    if (strlen(s) != 16) return 0;
    for (i = 0; i < 16; i++)
        if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return 0;
    return 1;
}

char *webui_smb_serve_start(const char *smb_path, const char *rename_name, int rename_all, char *err, size_t err_cap) {
    smb_share_t *s = calloc(1, sizeof *s);
    char *rel = malloc(SMBP_PATH_MAX), *r = NULL, id[SMB_ID_LEN + 1], tok[48] = "";
    sj_buf_t req;
    int rc;
    err[0] = '\0';
    if (!s || !rel) {
        snprintf(err, err_cap, "out_of_memory");
        goto done;
    }
    if (smb_path_parse(smb_path, id, rel, SMBP_PATH_MAX) != 0 || !rel[0]) {
        snprintf(err, err_cap, "bad_path");
        goto done;
    }
    rc = smb_shares_get(id, s);
    if (rc != 0) {
        snprintf(err, err_cap, "%s", rc == SMB_SHARES_E_NOT_FOUND ? "unknown_share" : "io_error");
        goto done;
    }
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"serve\"");
    conn_fields(&req, s);
    sj_kv_str(&req, 1, "path", rel);
    /* "Faster copy from network shares" reads a streamed package with several reads in flight too
     * (#1017); off, the request is as before (one read at a time) */
    if (webui_smb_read_ahead()) sj_raw(&req, ",\"read_ahead\":true");
    /* Streamed WebDAV reads follow the same configured connection count as a copy when read-ahead is
     * on. Sent for every protocol (like a copy) so the daemon has one request shape; other protocols
     * ignore it. */
    sj_fmt(&req, ",\"dav_conns\":%d", webui_smb_webdav_conns());
    /* Name on the PS5 (#1140): served renamed. The daemon reads the package's container twice for it
     * (to plan and to check), so the answer may take longer on a slow share. */
    if (rename_name && rename_name[0]) {
        sj_kv_str(&req, 1, "rename_name", rename_name);
        if (rename_all) sj_raw(&req, ",\"rename_all\":true");
    }
    rc = req.err || !req.buf ? -1
                             : smbc_request(req.buf, req.len, rename_name && rename_name[0] ? 120000 : 45000, 1, &r, tok,
                                            sizeof tok);
    if (req.buf) crypto_wipe(req.buf, req.cap);
    sj_free(&req);
    if (rc != 0) {
        snprintf(err, err_cap, "%s", tok[0] && rc ? tok : "smb_daemon_unavailable");
        r = NULL;
        goto done;
    }
    if (sj_str(r, strlen(r), "error", tok, sizeof tok) == 1) {
        snprintf(err, err_cap, "%s", !strcmp(tok, "key") ? "smb_daemon_unavailable" : tok);
        free(r);
        r = NULL;
    }
    if (r) {
        /* The session reads the package on the share while Sony installs: a share: read lease for as
         * long as the daemon lists it (leases.h), so a delete or move of it there waits. */
        char sid[24], skey[LEASE_KEY_MAX], label[LEASE_LABEL_MAX], name[48] = "";
        if (sj_str(r, strlen(r), "session", sid, sizeof sid) == 1 && sid[0]) {
            (void)sj_str(r, strlen(r), "name", name, sizeof name);
            share_key(s, rel, skey, sizeof skey);
            snprintf(label, sizeof label, "Installing %s", name[0] ? name : "a package");
            lease_runtime_smb_note(sid, skey, "", "", label);
        }
    }
    fprintf(stderr, "[smb] serve from %s share %s: %s\n", s->host, s->share, r ? "serving" : err);
done:
    if (s) wipe_share(s);
    free(s);
    free(rel);
    return r;
}

char *webui_smb_serve_parts(const char *first, char *err, size_t err_cap) {
    sj_buf_t req;
    char *r = NULL, tok[48] = "";
    int rc;
    err[0] = '\0';
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"serve_parts\"");
    sj_kv_str(&req, 1, "path", first);
    rc = req.err || !req.buf ? -1 : smbc_request(req.buf, req.len, 45000, 1, &r, tok, sizeof tok);
    sj_free(&req);
    if (rc != 0) {
        snprintf(err, err_cap, "%s", tok[0] ? tok : "smb_daemon_unavailable");
        return NULL;
    }
    if (sj_str(r, strlen(r), "error", err, err_cap) == 1) {
        if (!strcmp(err, "key")) snprintf(err, err_cap, "smb_daemon_unavailable");
        free(r);
        r = NULL;
    }
    fprintf(stderr, "[pkg] serve parts of %s: %s\n", first, r ? "serving" : err);
    return r;
}

char *webui_smb_serve_status(const char *session, char *err, size_t err_cap) {
    char fields[96], *r = NULL, tok[48];
    err[0] = '\0';
    if (!session_ok(session)) {
        snprintf(err, err_cap, "bad_job");
        return NULL;
    }
    snprintf(fields, sizeof fields, "\"op\":\"serve_status\",\"session\":\"%s\"", session);
    if (smbc_request(fields, strlen(fields), SMB_QUICK_MS, 0, &r, tok, sizeof tok) != 0) {
        snprintf(err, err_cap, "%s", !strcmp(tok, "smb_daemon_not_running") ? "unknown_job" : tok);
        return NULL;
    }
    /* a session's status carries "error":"" while it is fine: only a word is a refusal */
    if (sj_str(r, strlen(r), "error", tok, sizeof tok) == 1 && tok[0]) {
        snprintf(err, err_cap, "%s", !strcmp(tok, "not_found") ? "unknown_job" : tok);
        free(r);
        return NULL;
    }
    return r;
}

void webui_smb_serve_stop(const char *session) {
    char fields[96], *r = NULL, tok[48];
    if (!session_ok(session)) return;
    snprintf(fields, sizeof fields, "\"op\":\"serve_stop\",\"session\":\"%s\"", session);
    if (smbc_request(fields, strlen(fields), SMB_QUICK_MS, 0, &r, tok, sizeof tok) == 0) free(r);
}

/* library.rescan / a stale get (library_manifest.h): the same scan, asked without a page. 1 started,
 * 0 refused (an unknown share, the daemon not answering). */
int webui_library_rescan(const char *source, const char *by) {
    smb_share_t *s = NULL;
    sj_buf_t req;
    char *r = NULL, err[48];
    int rc;
    (void)by;
    sj_init(&req, 0);
    sj_raw(&req, "\"op\":\"scan\"");
    sj_kv_str(&req, 1, "source", source);
    if (!strcmp(source, "console")) {
        sj_raw(&req, ",\"local\":true");
    } else {
        s = calloc(1, sizeof *s);
        if (!s || strlen(source) != SMB_ID_LEN || smb_shares_get(source, s) != 0) {
            sj_free(&req);
            free(s);
            return 0;
        }
        conn_fields(&req, s);
        sj_kv_str(&req, 1, "path", s->start_path);
    }
    rc = req.err || !req.buf ? -1 : smbc_request(req.buf, req.len, SMB_QUICK_MS, 1, &r, err, sizeof err);
    if (req.buf) crypto_wipe(req.buf, req.cap);
    sj_free(&req);
    if (s) wipe_share(s);
    free(s);
    free(r);
    return rc == 0 ? 1 : 0;
}

/* ---- the PC app (mgmt smb.shares_*) ---- */

/* `json` into out as the method's reply. */
static int pc_out(char *out, size_t cap, const char *json, size_t len) {
    if (len + 1 > cap) return snprintf(out, cap, "{\"ok\":false,\"err\":\"too_large\"}");
    memcpy(out, json, len);
    out[len] = '\0';
    return (int)len;
}

/* A refusal: {"ok":false,"err":token[,"detail"]}. */
static int pc_err(char *out, size_t cap, const char *tok, const char *detail) {
    sj_buf_t b;
    int k;
    sj_init(&b, 4096);
    sj_raw(&b, "{\"ok\":false");
    sj_kv_str(&b, 1, "err", tok);
    if (detail && detail[0]) sj_kv_str(&b, 1, "detail", detail);
    sj_raw(&b, "}");
    k = b.buf && !b.err ? pc_out(out, cap, b.buf, b.len) : snprintf(out, cap, "{\"ok\":false,\"err\":\"out_of_memory\"}");
    sj_free(&b);
    return k;
}

int webui_smb_pc_list(char *out, size_t cap) {
    smb_share_t *v = calloc(SMB_SHARES_MAX, sizeof *v);
    sj_buf_t r;
    int cnt, i, k;
    if (!v) return pc_err(out, cap, "out_of_memory", NULL);
    cnt = smb_shares_load(v, SMB_SHARES_MAX);
    if (cnt < 0) {
        free(v);
        return pc_err(out, cap, "io_error", NULL);
    }
    sj_init(&r, 0);
    sj_raw(&r, "{\"ok\":true,\"shares\":[");
    for (i = 0; i < cnt; i++) {
        if (i) sj_raw(&r, ",");
        share_json(&r, &v[i]);
    }
    sj_fmt(&r, "],\"max\":%d,\"protocols\":%s}", SMB_SHARES_PER_FILE, SMB_PROTOS_JSON);
    crypto_wipe(v, SMB_SHARES_MAX * sizeof *v);
    free(v);
    k = r.buf && !r.err ? pc_out(out, cap, r.buf, r.len) : pc_err(out, cap, "out_of_memory", NULL);
    sj_free(&r);
    return k;
}

int webui_smb_pc_save(const char *b, size_t n, char *out, size_t cap) {
    sj_buf_t r;
    char tok[64], detail[160] = "";
    int k, st = save_core(b, n, &r, tok, sizeof tok);
    if (st == 200 && r.buf && r.len > 1) {
        /* {"share":..} -> {"ok":true,"share":..} */
        sj_buf_t o;
        sj_init(&o, 0);
        sj_raw(&o, "{\"ok\":true,");
        sj_raw(&o, r.buf + 1);
        k = o.buf && !o.err ? pc_out(out, cap, o.buf, o.len) : pc_err(out, cap, "out_of_memory", NULL);
        sj_free(&o);
    } else {
        char fp[SMB_HOST_KEY_MAX] = "";
        if (r.buf && r.len) (void)sj_str(r.buf, r.len, "detail", detail, sizeof detail);
        if (r.buf && r.len && sj_str(r.buf, r.len, "fingerprint", fp, sizeof fp) == 1) {
            /* a TLS server's certificate to trust: what the page's 409 carries, for the app's prompt */
            char subj[160] = "", iss[160] = "";
            uint64_t na = 0;
            sj_buf_t o;
            (void)sj_str(r.buf, r.len, "subject", subj, sizeof subj);
            (void)sj_str(r.buf, r.len, "issuer", iss, sizeof iss);
            (void)sj_u64(r.buf, r.len, "not_after", &na);
            sj_init(&o, 4096);
            sj_raw(&o, "{\"ok\":false");
            sj_kv_str(&o, 1, "err", tok);
            if (detail[0]) sj_kv_str(&o, 1, "detail", detail);
            sj_kv_str(&o, 1, "fingerprint", fp);
            sj_kv_str(&o, 1, "subject", subj);
            sj_kv_str(&o, 1, "issuer", iss);
            sj_fmt(&o, ",\"not_after\":%llu}", (unsigned long long)na);
            k = o.buf && !o.err ? pc_out(out, cap, o.buf, o.len) : pc_err(out, cap, tok, detail);
            sj_free(&o);
        } else {
            k = pc_err(out, cap, tok[0] ? tok : "internal", detail);
        }
    }
    sj_free(&r);
    return k;
}

int webui_smb_pc_remove(const char *b, size_t n, char *out, size_t cap) {
    char id[SMB_ID_LEN + 2];
    int rc;
    if (sj_str(b, n, "id", id, sizeof id) != 1 || strlen(id) != SMB_ID_LEN) return pc_err(out, cap, "bad_id", NULL);
    rc = smb_shares_remove(id);
    if (rc == SMB_SHARES_E_NOT_FOUND) return pc_err(out, cap, "unknown_share", NULL);
    if (rc != 0) return pc_err(out, cap, "io_error", NULL);
    drop_library_cache(id);
    return snprintf(out, cap, "{\"ok\":true}");
}

/* ---- Minion's library care (webui_care.c) ---- */

int webui_smb_lease_key(const char *smb_path, char *out, size_t cap) {
    smb_share_t *s = calloc(1, sizeof *s);
    char id[SMB_ID_LEN + 1], *rel = malloc(SMBP_PATH_MAX);
    int rc = -1;
    if (!s || !rel || !cap) goto done;
    if (smb_path_parse(smb_path, id, rel, SMBP_PATH_MAX) != 0 || smb_shares_get(id, s) != 0) goto done;
    /* leases.h: share:<scheme>://<host>/<root>[/path], every kind of server (share_key) */
    share_key(s, rel, out, cap);
    rc = out[0] ? 0 : -1;
done:
    if (s) wipe_share(s);
    free(s);
    free(rel);
    return rc;
}

static char *daemon_path_op(const char *op, const char *smb_path, const char *to_smb_path, int wait_ms, char *err,
                     size_t err_cap);

char *webui_smb_care_op(const char *op, const char *smb_path, const char *to_smb_path, char *err, size_t err_cap) {
    return daemon_path_op(op, smb_path, to_smb_path, SMB_WAIT_MS, err, err_cap);
}

char *webui_smb_pkg_names(const char *smb_path, char *err, size_t err_cap) {
    /* the daemon reads the package's container to check its digests: longer than a stat */
    return daemon_path_op("pkg_name", smb_path, NULL, 90000, err, err_cap);
}

static char *daemon_path_op(const char *op, const char *smb_path, const char *to_smb_path, int wait_ms, char *err,
                     size_t err_cap) {
    smb_share_t *s = calloc(1, sizeof *s);
    char id[SMB_ID_LEN + 1], id2[SMB_ID_LEN + 1], *rel = malloc(SMBP_PATH_MAX), *rel2 = malloc(SMBP_PATH_MAX), *r = NULL;
    sj_buf_t req;
    int rc;
    if (err_cap) err[0] = '\0';
    if (!s || !rel || !rel2) {
        snprintf(err, err_cap, "out_of_memory");
        goto done;
    }
    if (smb_path_parse(smb_path, id, rel, SMBP_PATH_MAX) != 0 ||
        (to_smb_path && (smb_path_parse(to_smb_path, id2, rel2, SMBP_PATH_MAX) != 0 || strcmp(id, id2) != 0))) {
        snprintf(err, err_cap, "bad_path");
        goto done;
    }
    if (smb_shares_get(id, s) != 0) {
        snprintf(err, err_cap, "unknown_share");
        goto done;
    }
    pthread_mutex_lock(&g_mu);
    rc = g_inflight < SMB_INFLIGHT_MAX;
    if (rc) g_inflight++;
    pthread_mutex_unlock(&g_mu);
    if (!rc) {
        snprintf(err, err_cap, "busy");
        goto done;
    }
    sj_init(&req, 0);
    sj_fmt(&req, "\"op\":\"%s\"", op);
    conn_fields(&req, s);
    sj_kv_str(&req, 1, "path", rel);
    if (to_smb_path) sj_kv_str(&req, 1, "to", rel2);
    if (req.err || !req.buf) {
        sj_free(&req);
        snprintf(err, err_cap, "out_of_memory");
    } else {
        rc = smbc_request(req.buf, req.len, wait_ms, 1, &r, err, err_cap);
        crypto_wipe(req.buf, req.cap);
        sj_free(&req);
        if (rc != 0) {
            if (!err[0]) snprintf(err, err_cap, "smb_daemon_unavailable");
            r = NULL;
        }
    }
    leave();
done:
    if (s) wipe_share(s);
    free(s);
    free(rel);
    free(rel2);
    return r;
}
