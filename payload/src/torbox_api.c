/* The TorBox API from the PS5 helper: see include/torbox_api.h. */
#include "torbox_api.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "dl_net.h"
#include "http1.h"
#include "monocypher.h"

#define TORBOX_HOST "api.torbox.app"
#define TORBOX_BASE "/v1/api/"

enum { REQUEST_MAX = TORBOX_URL_MAX + TORBOX_KEY_MAX + 512 };

static torbox_transport g_transport;
static int g_has_transport;

void torbox_api_set_transport(const torbox_transport *t) {
    if (t) {
        g_transport = *t;
        g_has_transport = 1;
    } else {
        g_has_transport = 0;
    }
}

/* ---- the real connection: dl_net over TLS, read with http1 ---- */

typedef struct {
    dl_conn *conn;
    int cancelled;
} net_io;

static long net_read(void *arg, void *buf, size_t len) {
    net_io *io = arg;
    int r = dl_net_read(io->conn, buf, len);
    return r;
}

static int net_cancelled(void *arg) { return ((net_io *)arg)->cancelled; }

/* Sends one request and reads the whole answer: status and body, body capped at TORBOX_BODY_MAX. */
static int real_send_recv(void *arg, const char *host, const char *request, size_t request_len, int *status,
                          char **body, size_t *body_len) {
    net_io io = {NULL, 0};
    http1_rd rd;
    http1_head head;
    http1_body bodyst;
    unsigned char *out = NULL;
    size_t got = 0;
    int rc;
    (void)arg;

    rc = dl_net_open(&io.conn, host, 443, DL_NET_TLS_ON | DL_NET_DNS_FALLBACK, net_cancelled, &io);
    if (rc != 0) return TORBOX_E_NET;
    if (dl_net_write(io.conn, request, request_len) != 0) {
        dl_net_close(io.conn);
        return TORBOX_E_NET;
    }
    http1_init(&rd, net_read, &io, net_cancelled);
    rc = http1_read_head(&rd, &head, NULL, NULL);
    if (rc != 0) {
        dl_net_close(io.conn);
        return rc == HTTP1_E_NET ? TORBOX_E_NET : TORBOX_E_HTTP;
    }
    if (http1_body_init(&bodyst, &head, 0, 1) != 0) {
        dl_net_close(io.conn);
        return TORBOX_E_HTTP;
    }
    out = malloc(TORBOX_BODY_MAX + 1);
    if (!out) {
        dl_net_close(io.conn);
        return TORBOX_E_BIG;
    }
    for (;;) {
        const unsigned char *p = NULL;
        size_t n = 0;
        int pr = http1_body_peek(&rd, &bodyst, &p, &n);
        if (pr == 1) break;
        if (pr != 0) {
            free(out);
            dl_net_close(io.conn);
            return pr == HTTP1_E_NET ? TORBOX_E_NET : TORBOX_E_HTTP;
        }
        if (got + n > TORBOX_BODY_MAX) {
            crypto_wipe(out, got);
            free(out);
            dl_net_close(io.conn);
            return TORBOX_E_BIG;
        }
        memcpy(out + got, p, n);
        got += n;
        http1_body_consume(&rd, &bodyst, n);
    }
    dl_net_close(io.conn);
    out[got] = '\0';
    *status = head.code;
    *body = (char *)out;
    *body_len = got;
    return TORBOX_OK;
}

/* ---- requests ---- */

static int send_recv(const char *host, const char *request, size_t request_len, int *status, char **body,
                     size_t *body_len) {
    if (g_has_transport)
        return g_transport.send_recv(g_transport.arg, host, request, request_len, status, body, body_len);
    return real_send_recv(NULL, host, request, request_len, status, body, body_len);
}

static int build_request(char *out, size_t cap, const char *method, const char *target, const char *key,
                         const char *json_body) {
    int n;
    size_t body_len = json_body ? strlen(json_body) : 0;
    if (key && key[0]) {
        n = snprintf(out, cap,
                     "%s %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: ps5upload\r\nAccept: application/json\r\n"
                     "Authorization: Bearer %s\r\n%s"
                     "Content-Length: %zu\r\nConnection: close\r\n\r\n%s",
                     method, target, TORBOX_HOST, key, json_body ? "Content-Type: application/json\r\n" : "",
                     body_len, json_body ? json_body : "");
    } else {
        n = snprintf(out, cap,
                     "%s %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: ps5upload\r\nAccept: application/json\r\n"
                     "%s"
                     "Content-Length: %zu\r\nConnection: close\r\n\r\n%s",
                     method, target, TORBOX_HOST, json_body ? "Content-Type: application/json\r\n" : "",
                     body_len, json_body ? json_body : "");
    }
    return n < 0 || (size_t)n >= cap ? -1 : n;
}

static int call(const char *method, const char *path, const char *key, const char *json_body,
                torbox_reply *out) {
    char target[TORBOX_URL_MAX];
    char *request;
    int n, rc, status = 0;
    char *body = NULL;
    size_t body_len = 0;

    if (!path || !out) return TORBOX_E_ARGS;
    out->status = 0;
    out->body = NULL;
    out->len = 0;
    if (snprintf(target, sizeof target, "%s%s", TORBOX_BASE, path) >= (int)sizeof target) return TORBOX_E_ARGS;

    request = malloc(REQUEST_MAX);
    if (!request) return TORBOX_E_ARGS;
    n = build_request(request, REQUEST_MAX, method, target, key, json_body);
    if (n < 0) {
        free(request);
        return TORBOX_E_ARGS;
    }
    rc = send_recv(TORBOX_HOST, request, (size_t)n, &status, &body, &body_len);
    crypto_wipe(request, (size_t)n);
    free(request);
    if (rc != TORBOX_OK) return rc;
    out->status = status;
    out->body = body;
    out->len = body_len;
    return TORBOX_OK;
}

int torbox_get(const char *path, const char *key, torbox_reply *out) { return call("GET", path, key, NULL, out); }

int torbox_post(const char *path, const char *json_body, const char *key, torbox_reply *out) {
    return call("POST", path, key, json_body ? json_body : "{}", out);
}

int torbox_requestdl_path(char *path, size_t cap, const char *kind, long long item_id, long long file_id) {
    const char *id_name;
    int n;
    if (!path || cap == 0 || !kind) return TORBOX_E_ARGS;
    path[0] = '\0';
    if (strcmp(kind, "torrents") == 0)
        id_name = "torrent_id";
    else if (strcmp(kind, "webdl") == 0)
        id_name = "web_id";
    else if (strcmp(kind, "usenet") == 0)
        id_name = "usenet_id";
    else
        return TORBOX_E_ARGS;
    if (item_id <= 0 || file_id < 0) return TORBOX_E_ARGS;
    n = snprintf(path, cap, "%s/requestdl?%s=%lld&file_id=%lld&redirect=false&zip_link=false", kind, id_name,
                 item_id, file_id);
    if (n < 0 || (size_t)n >= cap) {
        path[0] = '\0';
        return TORBOX_E_ARGS;
    }
    return TORBOX_OK;
}

void torbox_reply_free(torbox_reply *r) {
    if (!r) return;
    if (r->body) crypto_wipe(r->body, r->len);
    free(r->body);
    r->body = NULL;
    r->len = 0;
    r->status = 0;
}
