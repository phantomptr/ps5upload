#ifndef PS5UPLOAD_DAV_URL_H
#define PS5UPLOAD_DAV_URL_H

#include <stddef.h>
#include <stdint.h>

/* Request targets are kept as raw bytes.  In particular, signed queries are
 * never decoded or re-encoded when a relative Location is resolved. */
#define DAV_URL_MAX 8192u
#define DAV_URL_HOST_MAX 256u
#define DAV_URL_EINVAL (-1)
#define DAV_URL_ETOOLONG (-2)
#define DAV_URL_ENOMEM (-3)

typedef struct {
    int https;
    uint16_t port; /* normalized: 443 for https, 80 for http */
    char host[DAV_URL_HOST_MAX]; /* lower-case ASCII, without IPv6 brackets */
} dav_origin_t;

typedef struct {
    dav_origin_t origin;
    char target[DAV_URL_MAX]; /* origin-form path plus optional raw query */
} dav_url_t;

enum {
    DAV_URL_NOT_REDIRECT = 0,
    DAV_URL_FOLLOW = 1,
    DAV_URL_REDIRECT_BAD = -1,
    DAV_URL_REDIRECT_TOO_LONG = -2,
    DAV_URL_REDIRECT_DOWNGRADE = -3,
    DAV_URL_REDIRECT_NOMEM = -4
};

#define DAV_URL_MAX_REDIRECTS 10u

/* Normalize a host and effective port.  A zero port means the scheme default;
 * bracketed and bare IPv6 literals are accepted here. */
int dav_origin_init(dav_origin_t *out, int https, const char *host, uint16_t port);
int dav_origin_same(const dav_origin_t *a, const dav_origin_t *b);

/* Render the authority for an HTTP Host header (default ports are omitted). */
int dav_origin_host_header(const dav_origin_t *origin, char *out, size_t cap);

/* Make a URL from an already-normalized origin and an origin-form target. */
int dav_url_init(dav_url_t *out, const dav_origin_t *origin, const char *target);

/* A dav_url_t is 8 KiB: keep it off small stacks (a thread's default stack on the PS5 is 64 KiB).
 * The two functions below work in a heap copy of that size, freed before they return;
 * DAV_URL_ENOMEM / DAV_URL_REDIRECT_NOMEM when there is no memory for it. */

/* Resolve an HTTP Location reference against a URL (RFC 3986 section 5).
 * Supported references are absolute http/https URLs, scheme-relative URLs,
 * absolute paths, relative paths and query/fragment references.  Userinfo is
 * rejected.  A fragment is removed; path dot segments are normalized; all
 * other path/query bytes are copied verbatim.  out may alias base, and is left
 * as it was on an error. */
int dav_url_resolve(const dav_url_t *base, const char *location, dav_url_t *out);

/* Decide whether an HTTP status is a followable redirect (301, 302, 303,
 * 307 or 308).  Resolve Location without changing signed query bytes.
 * Moving from HTTPS to any HTTP URL is refused.  DAV_URL_FOLLOW means `out`
 * is the next request URL; DAV_URL_NOT_REDIRECT means leave the status for
 * the caller to handle. */
int dav_url_redirect(const dav_url_t *from, int status, const char *location, dav_url_t *out);

/* Redirect policy for the request method. Read-like methods may reach another
 * origin without credentials; unsafe methods and extension methods stay here.
 * A 303 is followed only for methods that already use GET or HEAD semantics. */
int dav_url_method_may_cross_origin(const char *method);
int dav_url_method_may_303(const char *method);

#endif
