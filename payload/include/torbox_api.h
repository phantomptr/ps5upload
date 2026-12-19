/* The TorBox API from the PS5 helper: one HTTPS request at a time, over the verified connection
 * (dl_net, Mozilla's roots) and the bounded HTTP reader (http1). Host-tested by
 * payload/tests/torbox_api_selftest.c, which swaps the connection for a scripted one.
 *
 * Rules (TorBox's docs, api-docs.torbox.app/docs/authentication):
 *   - the key goes in the Authorization header, "Bearer <key>", on every call but requestdl;
 *   - requestdl takes the key as the token query parameter. That URL carries the key, so it is
 *     built in a buffer the caller wipes, and it is never logged or saved. The answer is a CDN
 *     link without the key, which is the only link the download job receives;
 *   - the answer is JSON with "success", "error", "detail" and "data"; a body over TORBOX_BODY_MAX
 *     is refused, so a server cannot exhaust the helper's memory.
 *
 * The host is fixed to api.torbox.app: nothing here takes a host from a page or a request. */
#ifndef PS5UPLOAD_TORBOX_API_H
#define PS5UPLOAD_TORBOX_API_H

#include <stddef.h>

enum {
    TORBOX_BODY_MAX = 262144, /* a library page is far smaller; more than this is refused */
    TORBOX_KEY_MAX = 512,
    TORBOX_URL_MAX = 4096,
};

/* What a call ended with. TORBOX_OK means the HTTP answer arrived and was read; the TorBox
 * answer itself is in the body and is read by the caller (the parser is in apps/torbox). */
enum {
    TORBOX_OK = 0,
    TORBOX_E_NET = -1,      /* could not reach TorBox (DNS, connect, TLS or a broken connection) */
    TORBOX_E_HTTP = -2,     /* the answer was not HTTP we can read */
    TORBOX_E_BIG = -3,      /* the body is larger than TORBOX_BODY_MAX */
    TORBOX_E_CANCELLED = -4,
    TORBOX_E_ARGS = -5,     /* a bad argument (no key where one is needed, a path too long) */
};

/* A reply: its HTTP status and body (NUL-terminated, at most TORBOX_BODY_MAX bytes). The caller
 * owns the body buffer and frees it. */
typedef struct {
    int status;
    char *body;
    size_t len;
} torbox_reply;

/* Test seam: the connection the calls use (NULL restores the real one). */
typedef struct {
    int (*send_recv)(void *arg, const char *host, const char *request, size_t request_len, int *status,
                     char **body, size_t *body_len);
    void *arg;
} torbox_transport;
void torbox_api_set_transport(const torbox_transport *t);

/* GET path (for example "user/me") with the key in the Authorization header. key may be NULL for
 * the calls that take none (the device sign-in start). 0 or a TORBOX_E_*. */
int torbox_get(const char *path, const char *key, torbox_reply *out);

/* POST path with a JSON body (for example {"device_code":".."}) and the key header when given. */
int torbox_post(const char *path, const char *json_body, const char *key, torbox_reply *out);

/* The path of a direct-link request for one file (the answer's data is the link). The key is not in
 * it: send the request with torbox_get(path, key), as the desktop engine does. Returns 0 or a
 * TORBOX_E_*. */
int torbox_requestdl_path(char *path, size_t cap, const char *kind, long long item_id, long long file_id);

/* Frees a reply's body and wipes it (replies can hold a key or a link). */
void torbox_reply_free(torbox_reply *r);

#endif
