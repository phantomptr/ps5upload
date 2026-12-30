/* Connection-local WebDAV User-Agent policy shared by the helper and its daemon.
 *
 * Only WebDAV/WebDAVS have a custom value. It is optional: empty means the built-in
 * "ps5upload". The value is trimmed of ASCII spaces, contains at most 256 printable
 * ASCII bytes (0x20..0x7E after trimming), and can never contribute another header
 * line. Non-WebDAV protocols ignore the field completely.
 */
#ifndef PS5UPLOAD_SMBD_USER_AGENT_H
#define PS5UPLOAD_SMBD_USER_AGENT_H

#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#include "smbd_json.h"
#include "smbd_proto.h"

#define SMBD_USER_AGENT_MAX 256u /* bytes of value, not counting NUL */
#define SMBD_USER_AGENT_DEFAULT "ps5upload"

static inline int smbd_user_agent_proto(const char *proto) {
    return proto && (!strcmp(proto, "webdav") || !strcmp(proto, "webdavs"));
}

/* Canonicalize `n` bytes at `raw` into `out` (capacity `cap`, including NUL).
 * Returns 0 and always NUL-terminates `out`; -1 for a control, DEL, non-ASCII byte,
 * an overlong nonblank value, or insufficient output capacity. A tab is a control,
 * including at either end: only the ASCII space is trimmed. */
static inline int smbd_user_agent_normalize(const char *raw, size_t n, char *out, size_t cap) {
    size_t a = 0, b, i;
    if (!out || !cap) return -1;
    out[0] = '\0';
    if (!raw) return n ? -1 : 0;
    /* Validate before trimming, as the PC engine does: no TAB/CR/LF/NUL/non-ASCII even at an end. */
    for (i = 0; i < n; i++) {
        unsigned char c = (unsigned char)raw[i];
        if (c < 0x20 || c > 0x7e) return -1;
    }
    while (a < n && raw[a] == ' ') a++;
    b = n;
    while (b > a && raw[b - 1] == ' ') b--;
    if (b - a > SMBD_USER_AGENT_MAX || b - a + 1 > cap) return -1;
    if (b > a) memmove(out, raw + a, b - a);
    out[b - a] = '\0';
    return 0;
}

/* Normalize a struct field (capacity SMBD_USER_AGENT_MAX + 1). Unlike normalize(), this checks
 * for the terminator only within the declared maximum: a full field with no NUL is not "256
 * bytes" and is refused, never read further or truncated. */
static inline int smbd_user_agent_normalize_field(const char *raw, char *out, size_t cap) {
    size_t n = 0;
    if (!raw) {
        if (out && cap) out[0] = '\0';
        return -1;
    }
    while (n <= SMBD_USER_AGENT_MAX && raw[n]) n++;
    if (n > SMBD_USER_AGENT_MAX) {
        if (out && cap) out[0] = '\0';
        return -1;
    }
    return smbd_user_agent_normalize(raw, n, out, cap);
}

/* The single source of truth for protocol scope on save/load: returns 0 for any other protocol
 * and always clears `out` there, without interpreting the incoming bytes at all. */
static inline int smbd_user_agent_for_proto(const char *proto, const char *raw, char *out, size_t cap) {
    if (!out || !cap) return -1;
    out[0] = '\0';
    if (!smbd_user_agent_proto(proto)) return 0;
    return smbd_user_agent_normalize_field(raw, out, cap);
}

/* The value that actually goes on the WebDAV wire. */
static inline const char *smbd_user_agent_value(const char *configured) {
    return configured && configured[0] ? configured : SMBD_USER_AGENT_DEFAULT;
}

/* The name Baidu's cloud storage wants for a file of more than about 20 MB. A WebDAV server that
 * shows such storage (OpenList, AList) redirects a read to Baidu's servers, which refuse every
 * other name. (The engine: PAN_USER_AGENT in remote/webdav_fs.rs.) */
#define SMBD_USER_AGENT_PAN "pan.baidu.com"

/* `host`: lower case, without the port. */
static inline int smbd_user_agent_pan_host(const char *host) {
    static const char *const names[] = { "baidupcs.com", "pcs.baidu.com" };
    size_t n = host ? strlen(host) : 0, i;
    for (i = 0; i < sizeof names / sizeof names[0]; i++) {
        size_t k = strlen(names[i]);
        if (n >= k && !strcmp(host + n - k, names[i]) && (n == k || host[n - k - 1] == '.')) return 1;
    }
    return 0;
}

/* The name for a request to `host`: the person's own, else the one that server wants. */
static inline const char *smbd_user_agent_for_host(const char *configured, const char *host) {
    if (configured && configured[0]) return configured;
    return smbd_user_agent_pan_host(host) ? SMBD_USER_AGENT_PAN : SMBD_USER_AGENT_DEFAULT;
}

/* Whether a stored value is emitted in JSONL / a daemon request. Empty means the default and is
 * omitted; a non-empty value on any other protocol is never emitted. */
static inline int smbd_user_agent_emit(const char *proto, const char *configured) {
    return smbd_user_agent_proto(proto) && configured && configured[0];
}

/* Read optional top-level JSON string `key` (absent is OK) without a fixed decoded-size
 * truncation: the staging allocation is bounded by the already-bounded JSON request/line.
 * Returns 1 present+valid, 0 absent, -1 wrong type/invalid/OOM. `out` is cleared first.
 * Call only for WebDAV: other protocols must ignore even malformed values. */
static inline int smbd_user_agent_from_json(const char *json, size_t json_len, const char *key, char *out, size_t cap) {
    char *raw;
    int rc;
    if (cap) out[0] = '\0';
    if (!json || !out || cap <= SMBD_USER_AGENT_MAX || json_len == (size_t)-1) return -1;
    raw = malloc(json_len + 1);
    if (!raw) return -1;
    rc = sj_str(json, json_len, key, raw, json_len + 1);
    if (rc == 1 && smbd_user_agent_normalize(raw, strlen(raw), out, cap) != 0) rc = -1;
    free(raw);
    return rc;
}

/* Resolve a WebDAV save/edit request (already known to be WebDAV or WebDAVS):
 *   1 = valid explicit value stored (including "" / spaces -> reset to default),
 *   0 = field omitted; preserve a valid saved value only when `old_webdav` is true,
 *  -1 = invalid value/type/encoding or invalid saved data.
 * The caller must not use this for another protocol: those ignore the request field and clear
 * the stored value. `out` is always canonical, or empty on error. The optional JSON string is
 * decoded into a temporary heap buffer; no fixed-size truncation is involved. */
static inline int smbd_user_agent_for_edit(const char *json, size_t json_len, int old_webdav, const char *old,
                                           char *out, size_t cap) {
    int rc;
    if (!out || cap <= SMBD_USER_AGENT_MAX) return -1;
    out[0] = '\0';
    rc = smbd_user_agent_from_json(json, json_len, "user_agent", out, cap);
    if (rc < 0) {
        out[0] = '\0';
        return -1;
    }
    if (rc == 1 || !old_webdav || !old) return rc;
    return smbd_user_agent_normalize_field(old, out, cap) == 0 ? 0 : -1;
}

#endif
