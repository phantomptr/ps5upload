#include "dav_url.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int lower_ascii(int c) {
    return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c;
}

static int eq_ci(const char *p, const char *lit, size_t n) {
    size_t i;
    for (i = 0; i < n; i++)
        if (lower_ascii((unsigned char)p[i]) != (unsigned char)lit[i]) return 0;
    return 1;
}

static int host_char(unsigned char c, int ipv6) {
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return 1;
    if (c == '-' || c == '_' || c == '.') return 1;
    if (ipv6 && (c == ':' || c == '%' || c == '~')) return 1;
    return c >= 0x80;
}

/* Normalize a host without a port.  Brackets, when present, must enclose the
 * entire host.  A bare IPv6 literal is allowed because rconn stores hosts
 * without the URL's brackets. */
static int normalize_host(const char *host, size_t len, char out[DAV_URL_HOST_MAX]) {
    size_t i, o = 0;
    int ipv6 = 0;

    if (len && host[0] == '[') {
        size_t colons = 0;
        if (len < 3 || host[len - 1] != ']') return DAV_URL_EINVAL;
        for (i = 1; i + 1 < len; i++) if (host[i] == ':') colons++;
        if (!colons) return DAV_URL_EINVAL; /* brackets are only for IPv6 literals */
        host++;
        len -= 2;
        ipv6 = 1;
    } else {
        for (i = 0; i < len; i++)
            if (host[i] == ':' ) ipv6 = 1;
        if (ipv6) {
            /* Multiple colons in a bare host are an IPv6 literal.  A single
             * colon here is not a port-bearing host; it is not a hostname. */
            size_t colons = 0;
            for (i = 0; i < len; i++) if (host[i] == ':') colons++;
            if (colons < 2) return DAV_URL_EINVAL;
        }
    }
    if (!len || len >= DAV_URL_HOST_MAX) return len >= DAV_URL_HOST_MAX ? DAV_URL_ETOOLONG : DAV_URL_EINVAL;
    for (i = 0; i < len; i++) {
        unsigned char c = (unsigned char)host[i];
        if (!host_char(c, ipv6)) return DAV_URL_EINVAL;
        out[o++] = (char)lower_ascii(c);
    }
    out[o] = '\0';
    return 0;
}

int dav_origin_init(dav_origin_t *out, int https, const char *host, uint16_t port) {
    int rc;
    if (!out || !host) return DAV_URL_EINVAL;
    https = !!https;
    if (!port) port = (uint16_t)(https ? 443 : 80);
    memset(out, 0, sizeof *out);
    rc = normalize_host(host, strlen(host), out->host);
    if (rc) return rc;
    out->https = https;
    out->port = port;
    return 0;
}

int dav_origin_same(const dav_origin_t *a, const dav_origin_t *b) {
    return a && b && a->https == b->https && a->port == b->port && !strcmp(a->host, b->host);
}

int dav_origin_host_header(const dav_origin_t *origin, char *out, size_t cap) {
    int n;
    if (!origin || !out || !cap || !origin->host[0]) return -1;
    if (strchr(origin->host, ':')) {
        if (origin->port == (uint16_t)(origin->https ? 443 : 80))
            n = snprintf(out, cap, "[%s]", origin->host);
        else
            n = snprintf(out, cap, "[%s]:%u", origin->host, (unsigned)origin->port);
    } else if (origin->port == (uint16_t)(origin->https ? 443 : 80)) {
        n = snprintf(out, cap, "%s", origin->host);
    } else {
        n = snprintf(out, cap, "%s:%u", origin->host, (unsigned)origin->port);
    }
    return n < 0 || (size_t)n >= cap ? -1 : 0;
}

static int valid_target(const char *target) {
    size_t i;
    if (!target || target[0] != '/') return DAV_URL_EINVAL;
    for (i = 0; i < DAV_URL_MAX; i++) {
        unsigned char c = (unsigned char)target[i];
        if (!c) return 0;
        if (c <= 0x20 || c == 0x7f || c == '#') return DAV_URL_EINVAL;
    }
    return DAV_URL_ETOOLONG;
}

int dav_url_init(dav_url_t *out, const dav_origin_t *origin, const char *target) {
    int rc;
    if (!out || !origin || !origin->host[0] || !origin->port) return DAV_URL_EINVAL;
    rc = valid_target(target);
    if (rc) return rc;
    memset(out, 0, sizeof *out);
    out->origin = *origin;
    strcpy(out->target, target);
    return 0;
}

static int parse_port(const char *p, size_t len, uint16_t *out) {
    unsigned v = 0;
    size_t i;
    if (!len) return DAV_URL_EINVAL;
    for (i = 0; i < len; i++) {
        unsigned d;
        if (p[i] < '0' || p[i] > '9') return DAV_URL_EINVAL;
        d = (unsigned)(p[i] - '0');
        if (v > (65535u - d) / 10u) return DAV_URL_EINVAL;
        v = v * 10u + d;
    }
    if (!v) return DAV_URL_EINVAL;
    *out = (uint16_t)v;
    return 0;
}

/* Parse an authority from a Location.  URL IPv6 literals must be bracketed,
 * and userinfo is rejected before any credentials could enter SNI/Host. */
static int parse_authority(const char *a, size_t len, int https, dav_origin_t *out) {
    char host[DAV_URL_HOST_MAX];
    const char *port_start = NULL;
    size_t host_len, port_len = 0, close = 0, i;
    uint16_t port;

    if (!len || memchr(a, '@', len)) return DAV_URL_EINVAL;
    if (a[0] == '[') {
        for (i = 1; i < len && a[i] != ']'; i++) {}
        if (i >= len) return DAV_URL_EINVAL;
        close = i;
        if (close == 1) return DAV_URL_EINVAL;
        host_len = close - 1;
        if (close + 1 < len) {
            if (a[close + 1] != ':') return DAV_URL_EINVAL;
            port_start = a + close + 2;
            port_len = len - close - 2;
        }
    } else {
        const char *colon = memchr(a, ':', len);
        if (colon) {
            size_t at = (size_t)(colon - a);
            if (memchr(colon + 1, ':', len - at - 1)) return DAV_URL_EINVAL;
            host_len = at;
            port_start = colon + 1;
            port_len = len - at - 1;
        } else {
            host_len = len;
        }
    }
    if (!host_len || host_len >= sizeof host) return host_len >= sizeof host ? DAV_URL_ETOOLONG : DAV_URL_EINVAL;
    memmove(host, a + (a[0] == '[' ? 1 : 0), host_len);
    host[host_len] = '\0';
    if (a[0] == '[' && !memchr(host, ':', host_len)) return DAV_URL_EINVAL;
    port = (uint16_t)(https ? 443 : 80);
    if (port_start) {
        int rc = parse_port(port_start, port_len, &port);
        if (rc) return rc;
    }
    return dav_origin_init(out, https, host, port);
}

/* RFC 3986 remove_dot_segments, in place.  Slashes between empty segments
 * are otherwise preserved: they can be significant to a WebDAV server. */
static size_t pop_segment(char *path, size_t len) {
    while (len && path[len - 1] != '/') len--;
    if (len) len--;
    return len;
}

static int remove_dot_segments(char *path) {
    size_t r = 0, w = 0, n = strlen(path);
    while (r < n) {
        if (path[r] == '/') {
            if (r + 2 <= n && path[r + 1] == '.') {
                if (r + 2 == n) {
                    path[w++] = '/';
                    r = n;
                    break;
                }
                if (path[r + 2] == '/') {
                    r += 2;
                    continue;
                }
                if (r + 3 <= n && path[r + 2] == '.') {
                    if (r + 3 == n) {
                        w = pop_segment(path, w);
                        path[w++] = '/';
                        r = n;
                        break;
                    }
                    if (path[r + 3] == '/') {
                        w = pop_segment(path, w);
                        r += 3;
                        continue;
                    }
                }
            }
        } else if (path[r] == '.') {
            if (r + 2 <= n && path[r + 1] == '/') {
                r += 2;
                continue;
            }
            if (r + 3 <= n && path[r + 1] == '.' && path[r + 2] == '/') {
                r += 3;
                continue;
            }
            if ((r + 1 == n) || (r + 2 == n && path[r + 1] == '.')) {
                r = n;
                break;
            }
        }
        if (path[r] == '/') {
            path[w++] = path[r++];
            while (r < n && path[r] != '/') path[w++] = path[r++];
        } else {
            while (r < n && path[r] != '/') path[w++] = path[r++];
        }
    }
    path[w] = '\0';
    return w ? 0 : DAV_URL_EINVAL;
}

/* The URL of `origin` with the path `pre` + `path` (dot segments removed) and `query` into *out.
 * Written straight into *out, which holds none of the inputs: a target is 8 KiB, and nothing of
 * that size goes on a stack here (a stream install's reader thread resolves redirects). On an
 * error *out is left half written. */
static int build_into(dav_url_t *out, const dav_origin_t *origin, const char *pre, size_t pre_len,
                      const char *path, size_t path_len, const char *query, size_t query_len) {
    size_t final_len;
    if (!pre_len && !path_len) {
        path = "/";
        path_len = 1;
    }
    if (pre_len >= DAV_URL_MAX || path_len >= DAV_URL_MAX || pre_len + path_len >= DAV_URL_MAX ||
        query_len >= DAV_URL_MAX)
        return DAV_URL_ETOOLONG;
    if (query_len && (!query || query[0] != '?')) return DAV_URL_EINVAL;
    if ((pre_len ? pre[0] : path[0]) != '/') return DAV_URL_EINVAL;
    memset(out, 0, sizeof *out);
    out->origin = *origin;
    if (pre_len) memcpy(out->target, pre, pre_len);
    if (path_len) memcpy(out->target + pre_len, path, path_len);
    out->target[pre_len + path_len] = '\0';
    if (remove_dot_segments(out->target)) return DAV_URL_EINVAL;
    final_len = strlen(out->target);
    if (final_len > DAV_URL_MAX - 1u - query_len) return DAV_URL_ETOOLONG;
    if (query_len) memcpy(out->target + final_len, query, query_len);
    out->target[final_len + query_len] = '\0';
    return 0;
}

/* dav_url_resolve into an *out that is not `base` (and holds nothing of `location`). */
static int resolve_into(const dav_url_t *base, const char *location, dav_url_t *out) {
    const char *s = location, *q = NULL;
    const char *base_path, *base_query;
    size_t len = 0, base_path_len;
    size_t pos = 0, path_len, query_len = 0, i;
    int authority = 0, rc;
    dav_origin_t origin;

    while (s[len] && s[len] != '#') len++;
    for (i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c <= 0x20 || c == 0x7f) return DAV_URL_EINVAL;
    }
    /* A fragment-only (or empty) reference names the current resource.  The
     * request path and query stay byte-for-byte unchanged. */
    if (!len) {
        *out = *base;
        return base->target[0] == '/' ? 0 : DAV_URL_EINVAL;
    }

    base_path = base->target;
    base_query = strchr(base->target, '?');
    base_path_len = base_query ? (size_t)(base_query - base_path) : strlen(base_path);
    origin = base->origin;

    if (len >= 2 && s[0] == '/' && s[1] == '/') {
        authority = 1;
        pos = 2;
    } else {
        size_t j = 0;
        while (j < len && s[j] != '/' && s[j] != '?' && s[j] != ':') j++;
        if (j < len && s[j] == ':') {
            if (j == 4 && eq_ci(s, "http", 4)) origin.https = 0;
            else if (j == 5 && eq_ci(s, "https", 5)) origin.https = 1;
            else return DAV_URL_EINVAL;
            if (len < j + 3 || s[j + 1] != '/' || s[j + 2] != '/') return DAV_URL_EINVAL;
            pos = j + 3;
            authority = 1;
        }
    }

    if (authority) {
        size_t end = pos;
        while (end < len && s[end] != '/' && s[end] != '?') end++;
        rc = parse_authority(s + pos, end - pos, origin.https, &origin);
        if (rc) return rc;
        if (end == len) return build_into(out, &origin, NULL, 0, "/", 1, NULL, 0);
        if (s[end] == '?') return build_into(out, &origin, NULL, 0, "/", 1, s + end, len - end);
        q = memchr(s + end, '?', len - end);
        path_len = q ? (size_t)(q - (s + end)) : len - end;
        query_len = q ? len - (size_t)(q - s) : 0;
        return build_into(out, &origin, NULL, 0, s + end, path_len, q, query_len);
    }

    if (s[0] == '?') return build_into(out, &origin, NULL, 0, base_path, base_path_len, s, len);
    if (s[0] == '/') {
        q = memchr(s, '?', len);
        path_len = q ? (size_t)(q - s) : len;
        query_len = q ? len - (size_t)(q - s) : 0;
        return build_into(out, &origin, NULL, 0, s, path_len, q, query_len);
    }

    /* Non-empty relative path: merge with the base's directory. */
    q = memchr(s, '?', len);
    path_len = q ? (size_t)(q - s) : len;
    if (!path_len) return DAV_URL_EINVAL;
    {
        size_t prefix_len = 0;
        for (i = 0; i < base_path_len; i++) if (base_path[i] == '/') prefix_len = i + 1;
        query_len = q ? len - (size_t)(q - s) : 0;
        /* a base path with no slash in it (never one this module made): "/" stands for its folder */
        if (!prefix_len) return build_into(out, &origin, "/", 1, s, path_len, q, query_len);
        return build_into(out, &origin, base_path, prefix_len, s, path_len, q, query_len);
    }
}

int dav_url_resolve(const dav_url_t *base, const char *location, dav_url_t *out) {
    dav_url_t *next;
    int rc;
    if (!base || !location || !out) return DAV_URL_EINVAL;
    /* `out` may be `base`, and stays as it was on an error: resolved beside them, then copied. */
    next = malloc(sizeof *next);
    if (!next) return DAV_URL_ENOMEM;
    rc = resolve_into(base, location, next);
    if (rc == 0) *out = *next;
    free(next);
    return rc;
}

int dav_url_redirect(const dav_url_t *from, int status, const char *location, dav_url_t *out) {
    dav_url_t *next;
    int rc;
    if (status != 301 && status != 302 && status != 303 && status != 307 && status != 308)
        return DAV_URL_NOT_REDIRECT;
    if (!from || !location || !location[0] || !out) return DAV_URL_REDIRECT_BAD;
    next = malloc(sizeof *next);
    if (!next) return DAV_URL_REDIRECT_NOMEM;
    rc = resolve_into(from, location, next);
    if (rc == DAV_URL_ETOOLONG) rc = DAV_URL_REDIRECT_TOO_LONG;
    else if (rc) rc = DAV_URL_REDIRECT_BAD;
    else if (from->origin.https && !next->origin.https) rc = DAV_URL_REDIRECT_DOWNGRADE;
    else {
        *out = *next;
        rc = DAV_URL_FOLLOW;
    }
    free(next);
    return rc;
}

int dav_url_method_may_cross_origin(const char *method) {
    return method && (!strcmp(method, "GET") || !strcmp(method, "HEAD") || !strcmp(method, "PROPFIND"));
}

int dav_url_method_may_303(const char *method) {
    return method && (!strcmp(method, "GET") || !strcmp(method, "HEAD"));
}
