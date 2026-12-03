/* The WebDAV PROPFIND answer (a 207 multistatus) read as it streams in, on yxml
 * (payload/third_party/yxml), plus the URL path rules davfs.c needs. Pure; host-tested and fuzzed in
 * payload/tests/dav_xml_selftest.c.
 *
 * Elements are matched by namespace and local name through a namespace map (xmlns and xmlns:p
 * declarations, scoped per element): an element is read when its namespace is "DAV:" or it has none
 * (some servers declare nothing), and its local name is compared without regard to case (the test
 * answers the desktop app reads). Elements of other namespaces (Nextcloud's oc:, sabre's s:) are
 * skipped. Text comes with its entities and CDATA decoded. A property counts only from a propstat
 * whose status is 2xx (or that has none): Nextcloud lists a 404 getcontentlength for folders.
 *
 * Nothing is kept beyond one response at a time: each <response> is handed to the caller when it
 * ends. Hrefs are absolute paths or absolute URLs; they come out percent-decoded with one leading
 * slash and no trailing slash (a trailing slash marks a collection). */
#ifndef PS5UPLOAD_DAV_XML_H
#define PS5UPLOAD_DAV_XML_H

#include <stddef.h>
#include <stdint.h>

#include "yxml.h"

#define DAV_PATH_MAX 2048u /* a decoded href path, NUL included */
#define DAV_DEPTH_MAX 32u  /* elements tracked; deeper ones are skipped */
#define DAV_NS_MAX 64u     /* namespace declarations in scope at once */

typedef struct {
    char path[DAV_PATH_MAX];
    int is_dir;
    int has_size;
    uint64_t size;
    int64_t mtime; /* 0 = unknown */
    int has_quota;
    uint64_t quota_avail;
} dav_item_t;

/* One response; return 0 to go on, else the parse stops (dav_xml_feed answers 1). */
typedef int (*dav_item_fn)(void *arg, const dav_item_t *it);

typedef struct {
    yxml_t x;
    unsigned char stack[4096];
    dav_item_fn fn;
    void *arg;
    int err;     /* -1 once the XML is broken */
    int stopped; /* the callback asked to stop */
    unsigned depth;
    int pending; /* an element start whose attributes are still being read */
    char qname[128];
    struct {
        unsigned char id;
    } fr[DAV_DEPTH_MAX];
    struct {
        unsigned depth;
        unsigned char prefix_len;
        char prefix[31];
        unsigned char dav; /* 1 = "DAV:", 0 = another namespace, 2 = undeclared ("") */
    } ns[DAV_NS_MAX];
    unsigned nns;
    int ns_overflow;
    /* the attribute being read */
    int attr_ns;      /* 1 = an xmlns declaration */
    char attr_prefix[31];
    char attr_val[64];
    size_t attr_len;
    int attr_long;
    /* text of the element being captured */
    int capture;
    char text[DAV_PATH_MAX * 3];
    size_t text_len;
    int text_long;
    /* the response being read */
    dav_item_t item;
    int have_href, href_dir;
    /* the propstat being read */
    int ps_status; /* 0 = none seen, else the code */
    int ps_dir, ps_has_size, ps_has_quota;
    uint64_t ps_size, ps_quota;
    int64_t ps_mtime;
    int items_seen;
} dav_xml_t;

void dav_xml_init(dav_xml_t *p, dav_item_fn fn, void *arg);
/* Feed bytes. 0 = go on, 1 = the callback stopped it, -1 = not XML / not a multistatus. */
int dav_xml_feed(dav_xml_t *p, const void *buf, size_t n);
/* After the last byte: 0 when the document ended well, else -1. */
int dav_xml_end(dav_xml_t *p);

/* The PROPFIND request bodies this parser expects answers to: the listing / stat one (kind, size,
 * date), and the free-space one (quota-available-bytes, RFC 4331), asked separately. */
extern const char DAV_PROPFIND_BODY[];
extern const char DAV_PROPFIND_QUOTA_BODY[];

/* `path` ("/a b/c") as a URL path: every byte but A-Z a-z 0-9 - _ . ~ / percent-encoded; a leading
 * slash added when missing. The length, or -1 when it does not fit. */
int dav_encode_path(const char *path, char *out, size_t cap);
/* An href (an absolute path or an absolute URL) as a decoded path: one leading slash, no trailing
 * slash ("" for the root), *dir = 1 when it ended in a slash. %00, an invalid escape is kept as
 * text; a decoded NUL refuses the href. 0 or -1. */
int dav_href_path(const char *href, size_t n, char *out, size_t cap, int *dir);
/* "Sat, 11 Oct 2026 09:00:00 GMT" (RFC 1123) -> Unix seconds. 0 or -1. */
int dav_http_date(const char *s, int64_t *out);

#endif
