/* The console web UI's TorBox routes (Minion): sign in with a code, list the account's downloads,
 * download one file to the PS5, and sign out.
 *
 *   POST /api/torbox/status          -> {"signed_in":bool}
 *   POST /api/torbox/signin/start    -> {"user_code","verify_url","expires_in","interval"}
 *   POST /api/torbox/signin/poll     -> {"status":"pending"|"slow_down"|"expired"|"denied"|"signed_in"}
 *   POST /api/torbox/signout         -> {"signed_in":false}
 *   POST /api/torbox/library {kind,offset} -> TorBox's own list answer ({"success","data":[...]})
 *   POST /api/torbox/download {kind,item_id,file_id,dir,name,overwrite} -> {"job":"<32 hex>"}
 *
 * The key stays on the PS5 (torbox_key.c seals it): no answer carries it, and the download job gets
 * only the CDN link TorBox returns for the file, never the key. Every request to TorBox goes
 * through torbox_api.c, which sends the key in the Authorization header. */
#include "webui_torbox.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "ava1_app_gen.h"
#include "ava1_glue.h"
#include "ava1_op.h"
#include "ava1_wire.h"
#include "console_tasks.h"
#include "monocypher.h"
#include "torbox_api.h"
#include "torbox_download.h"
#include "torbox_key.h"
#include "webui_codec.h"
#include "webui_server.h"

#define SIGNIN_PAGE "https://tor.box/link"
#define LIBRARY_PAGE 100
#define ARGS_MAX 8192
/* The reply ceiling of an AVA1 call, the same one webui_api.c uses for its replies. */
#define RPC_OUT_MAX (256u * 1024u)

/* The device code of the sign-in under way. It stays here: the page never sees it. */
static char g_device_code[256];
static int g_pending;

static void reply_json(int fd, int status, const char *json) {
    webui_send(fd, status, "application/json", json, strlen(json));
}

/* The messages are fixed text without quotes or backslashes, so they need no escaping. */
static void reply_error(int fd, int status, const char *message) {
    char json[256];
    snprintf(json, sizeof json, "{\"error\":\"%s\"}", message);
    reply_json(fd, status, json);
}

static void forget_signin(void) {
    crypto_wipe(g_device_code, sizeof g_device_code);
    g_pending = 0;
}

/* Loads the saved key into `key`. 1 found; otherwise the reply is sent here and 0 returned. */
static int need_key(int fd, char *key, size_t cap) {
    long len = torbox_key_load(key, cap);
    if (len > 0) return 1;
    crypto_wipe(key, cap);
    if (len < 0)
        reply_error(fd, 500, "The saved TorBox sign-in cannot be read. Sign in again.");
    else
        reply_error(fd, 401, "Sign in with TorBox first.");
    return 0;
}

static void reply_unreachable(int fd) {
    reply_error(fd, 502, "Could not reach TorBox. Check the PS5's internet connection.");
}

static int kind_ok(const char *kind) {
    return strcmp(kind, "torrents") == 0 || strcmp(kind, "webdl") == 0 || strcmp(kind, "usenet") == 0;
}

/* A sign-in code or device code: letters, digits, dashes and underscores only. */
static int plain_token(const char *s) {
    const char *p;
    if (!s[0]) return 0;
    for (p = s; *p; p++)
        if (!isalnum((unsigned char)*p) && *p != '-' && *p != '_') return 0;
    return 1;
}

/* The page may open only TorBox's own sign-in pages, and only with a plain URL (no quotes,
 * backslashes or control characters, which would break the JSON it is sent in). */
static int trusted_page(const char *url) {
    static const char *const ok[] = {"https://torbox.app/", "https://www.torbox.app/", "https://tor.box/"};
    const char *p;
    size_t i;
    for (p = url; *p; p++)
        if ((unsigned char)*p < 0x20 || *p == '"' || *p == '\\' || *p == 0x7f) return 0;
    for (i = 0; i < sizeof ok / sizeof ok[0]; i++)
        if (strncmp(url, ok[i], strlen(ok[i])) == 0) return 1;
    return 0;
}

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

void webui_torbox_status(const char *b, size_t n, uint8_t *out, int fd) {
    char key[TORBOX_KEY_MAX];
    long len;
    (void)b;
    (void)n;
    (void)out;
    len = torbox_key_load(key, sizeof key);
    crypto_wipe(key, sizeof key);
    if (len < 0)
        reply_error(fd, 500, "The saved TorBox sign-in cannot be read. Sign in again.");
    else
        reply_json(fd, 200, len > 0 ? "{\"signed_in\":true}" : "{\"signed_in\":false}");
}

void webui_torbox_signin_start(const char *b, size_t n, uint8_t *out, int fd) {
    torbox_reply r;
    const char *d = NULL;
    size_t dl = 0;
    uint64_t expires = 600, interval = 5;
    char dev[256], code[64], page[TORBOX_URL_MAX], json[TORBOX_URL_MAX + 160];
    int rc;
    (void)b;
    (void)n;
    (void)out;
    rc = torbox_get("user/auth/device/start?app=ps5upload", NULL, &r);
    if (rc != TORBOX_OK) {
        reply_unreachable(fd);
        return;
    }
    if (r.status != 200 || webui_json_object(r.body, r.len, "data", &d, &dl) != 1) {
        torbox_reply_free(&r);
        reply_error(fd, 502, "TorBox could not start the sign-in: try again");
        return;
    }
    if (webui_json_str(d, dl, "device_code", dev, sizeof dev) != 1 || !dev[0] ||
        webui_json_str(d, dl, "code", code, sizeof code) != 1 || !plain_token(code)) {
        torbox_reply_free(&r);
        reply_error(fd, 502, "TorBox could not start the sign-in: try again");
        return;
    }
    if (webui_json_str(d, dl, "verification_url_complete", page, sizeof page) != 1 || !page[0])
        (void)webui_json_str(d, dl, "verification_url", page, sizeof page);
    if (!trusted_page(page)) snprintf(page, sizeof page, "%s", SIGNIN_PAGE);
    if (webui_json_u64(d, dl, "expires_in", &expires) != 1) expires = 600;
    if (webui_json_u64(d, dl, "interval", &interval) != 1 || interval == 0) interval = 5;
    snprintf(g_device_code, sizeof g_device_code, "%s", dev);
    g_pending = 1;
    crypto_wipe(dev, sizeof dev);
    torbox_reply_free(&r);
    snprintf(json, sizeof json, "{\"user_code\":\"%s\",\"verify_url\":\"%s\",\"expires_in\":%llu,\"interval\":%llu}",
             code, page, (unsigned long long)expires, (unsigned long long)interval);
    reply_json(fd, 200, json);
}

/* The key in an approved sign-in's answer: `data` is the key, or an object holding it. */
static int key_from_answer(const char *body, size_t len, char *key, size_t cap) {
    static const char *const names[] = {"access_token", "token", "api_key", "apikey", "key"};
    const char *d = NULL;
    size_t dl = 0, i;
    if (webui_json_str(body, len, "data", key, cap) == 1 && key[0]) return 1;
    if (webui_json_object(body, len, "data", &d, &dl) != 1) return 0;
    for (i = 0; i < sizeof names / sizeof names[0]; i++)
        if (webui_json_str(d, dl, names[i], key, cap) == 1 && key[0]) return 1;
    return 0;
}

void webui_torbox_signin_poll(const char *b, size_t n, uint8_t *out, int fd) {
    torbox_reply r;
    char body[320], key[TORBOX_KEY_MAX], err[64], *p;
    int rc, approved = 0;
    (void)b;
    (void)n;
    (void)out;
    if (!g_pending) {
        reply_error(fd, 409, "Start the sign-in first.");
        return;
    }
    snprintf(body, sizeof body, "{\"device_code\":\"%s\"}", g_device_code);
    rc = torbox_post("user/auth/device/token", body, NULL, &r);
    crypto_wipe(body, sizeof body);
    if (rc != TORBOX_OK) {
        reply_unreachable(fd);
        return;
    }
    if (r.status == 429) {
        torbox_reply_free(&r);
        reply_json(fd, 200, "{\"status\":\"slow_down\"}");
        return;
    }
    if (r.status >= 500) {
        torbox_reply_free(&r);
        reply_error(fd, 502, "TorBox is busy: try again");
        return;
    }
    if (webui_json_str(r.body, r.len, "error", err, sizeof err) != 1) err[0] = '\0';
    for (p = err; *p; p++) *p = (char)tolower((unsigned char)*p);
    {
        int ok = 0;
        approved = r.status == 200 && webui_json_bool(r.body, r.len, "success", &ok) == 1 && ok && !err[0];
    }
    if (approved) {
        int saved;
        if (!key_from_answer(r.body, r.len, key, sizeof key)) {
            torbox_reply_free(&r);
            forget_signin();
            reply_error(fd, 502, "TorBox approved the sign-in, but its answer holds no key");
            return;
        }
        torbox_reply_free(&r);
        saved = torbox_key_save(key);
        crypto_wipe(key, sizeof key);
        forget_signin();
        if (saved != 0) {
            reply_error(fd, 500, "Could not save the TorBox sign-in on the PS5");
            return;
        }
        reply_json(fd, 200, "{\"status\":\"signed_in\"}");
        return;
    }
    torbox_reply_free(&r);
    if (strcmp(err, "device_code_not_used") == 0) {
        reply_json(fd, 200, "{\"status\":\"pending\"}");
    } else if (strcmp(err, "access_denied") == 0) {
        forget_signin();
        reply_json(fd, 200, "{\"status\":\"denied\"}");
    } else if (strcmp(err, "device_code_used") == 0) {
        forget_signin();
        reply_error(fd, 502, "This code was already used: start the sign-in again");
    } else if (r.status == 404 || strcmp(err, "item_not_found") == 0) {
        forget_signin();
        reply_json(fd, 200, "{\"status\":\"expired\"}");
    } else {
        forget_signin();
        reply_error(fd, 502, "TorBox stopped the sign-in: try again");
    }
}

void webui_torbox_signout(const char *b, size_t n, uint8_t *out, int fd) {
    (void)b;
    (void)n;
    (void)out;
    forget_signin();
    if (torbox_key_forget() != 0) {
        reply_error(fd, 500, "Could not forget the TorBox sign-in");
        return;
    }
    reply_json(fd, 200, "{\"signed_in\":false}");
}

void webui_torbox_library(const char *b, size_t n, uint8_t *out, int fd) {
    char kind[16], key[TORBOX_KEY_MAX], path[160];
    long long offset = 0;
    torbox_reply r;
    int rc;
    (void)out;
    if (webui_json_str(b, n, "kind", kind, sizeof kind) != 1 || !kind_ok(kind)) {
        reply_error(fd, 400, "Pick torrents, web downloads or usenet");
        return;
    }
    if (webui_json_i64(b, n, "offset", &offset) < 0 || offset < 0) {
        reply_error(fd, 400, "The offset must be a number of 0 or more");
        return;
    }
    if (!need_key(fd, key, sizeof key)) return;
    snprintf(path, sizeof path, "%s/mylist?limit=%d&offset=%lld", kind, LIBRARY_PAGE, offset);
    rc = torbox_get(path, key, &r);
    crypto_wipe(key, sizeof key);
    if (rc != TORBOX_OK) {
        reply_unreachable(fd);
        return;
    }
    if (r.status == 401 || r.status == 403) {
        torbox_reply_free(&r);
        reply_error(fd, 401, "TorBox refused the sign-in. Sign in again.");
        return;
    }
    if (r.status != 200) {
        torbox_reply_free(&r);
        reply_error(fd, 502, "TorBox could not list the library. Try again.");
        return;
    }
    webui_send(fd, 200, "application/json", r.body, r.len);
    torbox_reply_free(&r);
}

void webui_torbox_download(const char *b, size_t n, uint8_t *out, int fd) {
    char kind[16], key[TORBOX_KEY_MAX], path[192], link[TORBOX_URL_MAX], dir[1024], name[256];
    long long item_id = 0, file_id = 0;
    int overwrite = 0, rc;
    torbox_reply r;
    char *args;
    ava1_job_run_t q;
    ava1_w_t w;
    uint8_t *req;
    size_t req_cap, ol = 0;
    int st;

    if (webui_json_str(b, n, "kind", kind, sizeof kind) != 1 || !kind_ok(kind) ||
        webui_json_i64(b, n, "item_id", &item_id) != 1 || webui_json_i64(b, n, "file_id", &file_id) != 1 ||
        webui_json_str(b, n, "dir", dir, sizeof dir) != 1 || webui_json_str(b, n, "name", name, sizeof name) != 1) {
        reply_error(fd, 400, "The download needs a kind, an item, a file, a folder and a name");
        return;
    }
    if (webui_json_bool(b, n, "overwrite", &overwrite) < 0) {
        reply_error(fd, 400, "overwrite must be true or false");
        return;
    }
    if (torbox_requestdl_path(path, sizeof path, kind, item_id, file_id) != TORBOX_OK) {
        reply_error(fd, 400, "That file is not in the TorBox library");
        return;
    }
    if (!need_key(fd, key, sizeof key)) return;
    rc = torbox_get(path, key, &r);
    crypto_wipe(key, sizeof key);
    if (rc != TORBOX_OK) {
        reply_unreachable(fd);
        return;
    }
    if (r.status == 401 || r.status == 403) {
        torbox_reply_free(&r);
        reply_error(fd, 401, "TorBox refused the sign-in. Sign in again.");
        return;
    }
    if (r.status != 200 || webui_json_str(r.body, r.len, "data", link, sizeof link) != 1 || !link[0]) {
        torbox_reply_free(&r);
        reply_error(fd, 502, "TorBox did not return a download link for this file");
        return;
    }
    torbox_reply_free(&r);

    args = malloc(ARGS_MAX);
    if (!args) {
        crypto_wipe(link, sizeof link);
        reply_error(fd, 500, "The PS5 is out of memory");
        return;
    }
    rc = torbox_download_args(args, ARGS_MAX, link, dir, name, overwrite);
    crypto_wipe(link, sizeof link);
    if (rc < 0) {
        free(args);
        reply_error(fd, 400, "That file cannot be downloaded to this folder");
        return;
    }

    req_cap = strlen(args) + 128;
    req = malloc(req_cap);
    if (!req) {
        free(args);
        reply_error(fd, 500, "The PS5 is out of memory");
        return;
    }
    memset(&q, 0, sizeof q);
    arc4random_buf(q.job_id, sizeof q.job_id);
    q.op = AVA1_JOB_OP_CONSOLE_DOWNLOAD;
    q.args = (const uint8_t *)args;
    q.args_len = (uint32_t)strlen(args);
    ava1_w_init(&w, req, req_cap);
    st = ava1_job_run_encode(&q, &w) == 0
             ? (int)ava1_payload_rpc(AVA1_METHOD_JOB_RUN, req, (uint32_t)w.len, out, RPC_OUT_MAX, &ol)
             : -1;
    free(args);
    crypto_wipe(req, req_cap);
    free(req);
    if (st != AVA1_STATUS_OK) {
        reply_error(fd, 502, "The PS5 could not start the download");
        return;
    }
    {
        char hex[33], json[64];
        ctasks_started(q.job_id, "download", name, now_ms());
        webui_hex16(q.job_id, hex);
        snprintf(json, sizeof json, "{\"job\":\"%s\"}", hex);
        reply_json(fd, 200, json);
    }
}
