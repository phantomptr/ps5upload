#include "protocol.h"

#include <string.h>
#include <stdio.h>
#include <stdarg.h>
#include <inttypes.h>

/* ── minimal flat-object JSON string-field reader ─────────────────────── */

/* Decode a JSON string starting at *p (which must point at the opening
 * quote). Writes the decoded bytes into out (cap), NUL-terminates, and
 * advances *p past the closing quote. Returns 0 on success, -1 on
 * malformed input or overflow. Handles \" \\ \/ \n \t \r \b \f and passes
 * other bytes through; \uXXXX is rejected (never sent by our clients). */
static int json_decode_string(const char **p, const char *end,
                              char *out, size_t cap) {
    const char *s = *p;
    if (s >= end || *s != '"') return -1;
    s++;
    size_t o = 0;
    while (s < end && *s != '"') {
        char c = *s++;
        if (c == '\\') {
            if (s >= end) return -1;
            char e = *s++;
            switch (e) {
                case '"':  c = '"';  break;
                case '\\': c = '\\'; break;
                case '/':  c = '/';  break;
                case 'n':  c = '\n'; break;
                case 't':  c = '\t'; break;
                case 'r':  c = '\r'; break;
                case 'b':  c = '\b'; break;
                case 'f':  c = '\f'; break;
                default:   return -1;
            }
        }
        if (o + 1 >= cap) return -1;
        out[o++] = c;
    }
    if (s >= end || *s != '"') return -1;
    out[o] = '\0';
    *p = s + 1;
    return 0;
}

static int json_blank(char c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

/* The request as one JSON object: what is between its braces, as [*in, *in_end). 0, or -1 when
 * the line is not an object from its first byte to its last (blanks around it apart).
 *
 * The port answers the whole network and has no key, so it is sent more than requests: another
 * program's protocol can be aimed at it. A WebDAV server can answer a read with a redirect to this
 * port, and the HTTP request line that follows carries whatever path the server chose, quotes
 * included. Looking for the keys anywhere in the line took such a line for an install or a stop. */
static int json_object_body(const char *buf, size_t len, const char **in, const char **in_end) {
    const char *p = buf;
    const char *end = buf + len;
    while (p < end && json_blank(*p)) p++;
    while (end > p && json_blank(end[-1])) end--;
    if (end - p < 2 || *p != '{' || end[-1] != '}') return -1;
    *in = p + 1;
    *in_end = end - 1;
    return 0;
}

/* The value of the request's own member `key` in the object body [p, end): its first byte, or NULL
 * when there is no such member.
 *
 * Whole tokens are walked. A string is skipped to its closing quote (an escaped quote does not end
 * it), so a value's bytes can never look like a key; a token is the key only when its text matches
 * exactly and the next byte that is not a space is ':'. What is nested in another object or an
 * array is not the request's (depth), and nothing counts after the object closed early. */
static const char *json_value_of(const char *p, const char *end, const char *key) {
    size_t klen = strlen(key);
    unsigned depth = 0;
    while (p < end) {
        if (*p == '{' || *p == '[') { depth++; p++; continue; }
        if (*p == '}' || *p == ']') {
            if (depth == 0) return NULL;
            depth--;
            p++;
            continue;
        }
        if (*p != '"') { p++; continue; }
        const char *tok = p + 1;
        while (tok < end && *tok != '"') {
            if (*tok == '\\' && tok + 1 < end) tok++;
            tok++;
        }
        if (depth == 0 && (size_t)(tok - (p + 1)) == klen && memcmp(p + 1, key, klen) == 0) {
            const char *v = (tok < end) ? tok + 1 : end;
            while (v < end && (*v == ' ' || *v == '\t')) v++;
            if (v < end && *v == ':') {
                v++;
                while (v < end && (*v == ' ' || *v == '\t')) v++;
                return v;
            }
        }
        p = (tok < end) ? tok + 1 : end;
    }
    return NULL;
}

/* A literal or a number ends here: at the end of the object, a comma or a blank. */
static int json_value_ends(const char *v, const char *end) {
    return v >= end || *v == ',' || json_blank(*v);
}

/* The member `key` when its value is a string, decoded into out. Returns 1 found, 0 absent (or
 * not a string), -1 malformed/overflow. */
static int json_get_string(const char *p, const char *end, const char *key,
                           char *out, size_t cap) {
    const char *v = json_value_of(p, end, key);
    if (v == NULL || v >= end || *v != '"') return 0;
    return json_decode_string(&v, end, out, cap) == 0 ? 1 : -1;
}

/* 1 if the member `key` has the literal value true. */
static int json_get_true(const char *p, const char *end, const char *key) {
    const char *v = json_value_of(p, end, key);
    if (v == NULL || (size_t)(end - v) < 4 || memcmp(v, "true", 4) != 0) return 0;
    return json_value_ends(v + 4, end);
}

/* The member `key` with a plain decimal value (no sign, no fraction): stored in *out, clamped to
 * UINT32_MAX. Returns 1 found, 0 absent or not such a number. */
static int json_get_u32(const char *p, const char *end, const char *key, uint32_t *out) {
    const char *v = json_value_of(p, end, key);
    if (v == NULL || v >= end || *v < '0' || *v > '9') return 0;
    uint64_t n = 0;
    while (v < end && *v >= '0' && *v <= '9') {
        if (n < UINT32_MAX) n = n * 10u + (uint64_t)(*v - '0');
        v++;
    }
    if (!json_value_ends(v, end)) return 0;
    *out = n > UINT32_MAX ? UINT32_MAX : (uint32_t)n;
    return 1;
}

int inst_icon_url_ok(const char *u) {
    if (u == NULL || strncmp(u, "http://", 7) != 0 || u[7] == '\0') return 0;
    for (const unsigned char *c = (const unsigned char *)u; *c; c++)
        if (*c <= 0x20 || *c >= 0x7f) return 0;
    return 1;
}

const char *inst_card_name(const inst_request_t *req) {
    return req->card_name[0] ? req->card_name : req->name_hint;
}

int inst_card_retry_plain(uint32_t code, const inst_request_t *req) {
    return code == INST_SONY_ERROR_PARAM && (req->card_name[0] || req->icon_url[0]);
}

void inst_parse_request(const char *buf, size_t len, inst_request_t *req) {
    memset(req, 0, sizeof(*req));
    req->op = INST_OP_UNKNOWN;
    req->src = INST_SRC_NONE;

    if (buf == NULL || len == 0 || len > INST_REQ_MAX) {
        req->error = "bad_request";
        return;
    }

    /* Only a line that is one JSON object is a request (json_object_body). */
    const char *in;
    const char *end;
    if (json_object_body(buf, len, &in, &end) != 0) {
        req->error = "bad_request";
        req->not_object = 1;
        return;
    }

    char op[32];
    int got_op = json_get_string(in, end, "op", op, sizeof(op));
    if (got_op != 1) { req->error = "bad_request"; return; }

    if (strcmp(op, "hello") == 0) {
        req->op = INST_OP_HELLO;
        req->error = NULL;
        return;
    }
    if (strcmp(op, "stop") == 0) {
        req->op = INST_OP_STOP;
        req->force = json_get_true(in, end, "force");
        req->error = NULL;
        return;
    }
    if (strcmp(op, "job") == 0) {
        req->op = INST_OP_JOB;
        if (json_get_string(in, end, "job", req->job, sizeof(req->job)) != 1) {
            req->error = "bad_request";
            return;
        }
        req->error = NULL;
        return;
    }
    if (strcmp(op, "install") == 0) {
        req->op = INST_OP_INSTALL;
        int have_url  = json_get_string(in, end, "url",  req->url,  sizeof(req->url));
        int have_path = json_get_string(in, end, "path", req->path, sizeof(req->path));
        if (json_get_string(in, end, "name_hint", req->name_hint,
                            sizeof(req->name_hint)) != 1)
            req->name_hint[0] = '\0';
        if (json_get_string(in, end, "card_name", req->card_name,
                            sizeof(req->card_name)) != 1)
            req->card_name[0] = '\0';
        if (json_get_string(in, end, "icon_url", req->icon_url,
                            sizeof(req->icon_url)) != 1
            || !inst_icon_url_ok(req->icon_url))
            req->icon_url[0] = '\0';
        if (json_get_u32(in, end, "wait_s", &req->wait_s) != 1) req->wait_s = 0;
        if (have_url < 0 || have_path < 0) { req->error = "bad_request"; return; }
        if (have_url == 1 && have_path == 1) { req->error = "bad_request"; return; }
        if (have_url == 0 && have_path == 0) { req->error = "bad_request"; return; }
        req->src = (have_url == 1) ? INST_SRC_URL : INST_SRC_PATH;
        /* `route` is optional. Anything but "path" is an error rather than
         * ignored, so a typo cannot silently mean "serve it over loopback";
         * and it only has a meaning for a path. */
        char route[16];
        int have_route = json_get_string(in, end, "route", route, sizeof(route));
        if (have_route < 0) { req->error = "bad_request"; return; }
        if (have_route == 1) {
            if (strcmp(route, "path") != 0 || req->src != INST_SRC_PATH) {
                req->error = "bad_request";
                return;
            }
            req->bare_path = 1;
        }
        req->error = NULL;
        return;
    }

    req->error = "bad_request"; /* unknown op */
}

/* ── reply builders ───────────────────────────────────────────────────── */

/* snprintf wrapper: returns n on success, -1 if truncated or error. */
static int emit(char *out, size_t cap, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(out, cap, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)n >= cap) return -1;
    return n;
}

int inst_reply_hello(char *out, size_t cap, const char *version,
                     const char *fw, const char *state,
                     uint32_t init_rc, int escalated) {
    return emit(out, cap,
        "{\"ok\":true,\"version\":\"%s\",\"fw\":\"%s\",\"state\":\"%s\","
        "\"init_rc\":%" PRIu32 ",\"escalated\":%s}",
        version, fw, state, init_rc, escalated ? "true" : "false");
}

int inst_reply_install_ok(char *out, size_t cap, const char *job,
                          const char *via) {
    return emit(out, cap, "{\"ok\":true,\"job\":\"%s\",\"via\":\"%s\"}", job, via);
}

int inst_reply_job(char *out, size_t cap, const char *phase,
                   uint64_t bytes_served, uint64_t total, uint32_t code) {
    return emit(out, cap,
        "{\"ok\":true,\"phase\":\"%s\",\"bytes_served\":%" PRIu64
        ",\"total\":%" PRIu64 ",\"code\":%" PRIu32 "}",
        phase, bytes_served, total, code);
}

int inst_reply_ok(char *out, size_t cap) {
    return emit(out, cap, "{\"ok\":true}");
}

int inst_reply_err_busy(char *out, size_t cap, const char *job) {
    return emit(out, cap, "{\"ok\":false,\"error\":\"busy\",\"job\":\"%s\"}", job);
}

int inst_reply_err_not_ready(char *out, size_t cap, uint32_t init_rc) {
    return emit(out, cap,
        "{\"ok\":false,\"error\":\"not_ready\",\"init_rc\":%" PRIu32 "}", init_rc);
}

int inst_reply_err_str(char *out, size_t cap, const char *error) {
    return emit(out, cap, "{\"ok\":false,\"error\":\"%s\"}", error);
}

int inst_reply_err_sony(char *out, size_t cap, uint32_t code, const char *hint) {
    if (hint && hint[0] != '\0')
        return emit(out, cap,
            "{\"ok\":false,\"code\":%" PRIu32 ",\"hint\":\"%s\"}", code, hint);
    return emit(out, cap, "{\"ok\":false,\"code\":%" PRIu32 "}", code);
}

int inst_should_boot_wait(double uptime_seconds) {
    return uptime_seconds <= 120.0 ? 1 : 0;
}
