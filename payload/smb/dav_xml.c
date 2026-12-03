/* See dav_xml.h. */
#include "dav_xml.h"

#include <stdio.h>
#include <string.h>

const char DAV_PROPFIND_BODY[] =
    "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
    "<D:propfind xmlns:D=\"DAV:\"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/>"
    "</D:prop></D:propfind>\n";

/* Asked for alone, of one folder: some servers work it out per entry (a statvfs each), which made a
 * 5,000-file listing take 10 s instead of 0.4 s. */
const char DAV_PROPFIND_QUOTA_BODY[] =
    "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
    "<D:propfind xmlns:D=\"DAV:\"><D:prop><D:resourcetype/><D:quota-available-bytes/></D:prop></D:propfind>\n";

enum {
    E_OTHER = 0,
    E_MULTISTATUS,
    E_RESPONSE,
    E_HREF,
    E_PROPSTAT,
    E_PROP,
    E_STATUS,
    E_RESOURCETYPE,
    E_COLLECTION,
    E_LENGTH,
    E_MODIFIED,
    E_QUOTA,
    E_SKIP /* another namespace */
};

static int lower(int c) { return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c; }

static int eq_ci(const char *a, size_t an, const char *b) {
    size_t i;
    if (an != strlen(b)) return 0;
    for (i = 0; i < an; i++)
        if (lower((unsigned char)a[i]) != lower((unsigned char)b[i])) return 0;
    return 1;
}

void dav_xml_init(dav_xml_t *p, dav_item_fn fn, void *arg) {
    memset(p, 0, sizeof *p);
    yxml_init(&p->x, p->stack, sizeof p->stack);
    p->fn = fn;
    p->arg = arg;
}

static unsigned char parent_id(const dav_xml_t *p, unsigned up) {
    /* the element `up` levels above the current one (0 = the current) */
    if (p->depth < up + 1 || p->depth - up - 1 >= DAV_DEPTH_MAX) return E_OTHER;
    return p->fr[p->depth - up - 1].id;
}

/* The namespace class of `prefix` in scope: 1 DAV:, 0 another, 2 none declared. */
static int ns_of(const dav_xml_t *p, const char *prefix, size_t n) {
    unsigned i = p->nns;
    while (i--) {
        if (p->ns[i].prefix_len == n && memcmp(p->ns[i].prefix, prefix, n) == 0) return p->ns[i].dav;
    }
    /* undeclared: no prefix is the null namespace (read); an undeclared prefix is broken XML, read
     * tolerantly like the desktop app does */
    return 2;
}

static void begin_text(dav_xml_t *p) {
    p->capture = 1;
    p->text_len = 0;
    p->text_long = 0;
    p->text[0] = '\0';
}

/* The element start is complete (all its attributes read): name it and act on it. */
static void resolve(dav_xml_t *p) {
    const char *q = p->qname, *colon = strchr(q, ':');
    const char *local = colon ? colon + 1 : q;
    size_t ln = strlen(local);
    int ns = colon ? ns_of(p, q, (size_t)(colon - q)) : ns_of(p, "", 0);
    unsigned char id = E_OTHER, up = parent_id(p, 1);
    p->pending = 0;
    if (ns == 0) id = E_SKIP;
    else if (eq_ci(local, ln, "multistatus")) id = E_MULTISTATUS;
    else if (eq_ci(local, ln, "response")) id = up == E_MULTISTATUS ? E_RESPONSE : E_OTHER;
    else if (eq_ci(local, ln, "href")) id = up == E_RESPONSE ? E_HREF : E_OTHER;
    else if (eq_ci(local, ln, "propstat")) id = up == E_RESPONSE ? E_PROPSTAT : E_OTHER;
    else if (eq_ci(local, ln, "status")) id = up == E_PROPSTAT ? E_STATUS : E_OTHER;
    else if (eq_ci(local, ln, "prop")) id = up == E_PROPSTAT ? E_PROP : E_OTHER;
    else if (eq_ci(local, ln, "resourcetype")) id = up == E_PROP ? E_RESOURCETYPE : E_OTHER;
    else if (eq_ci(local, ln, "collection")) id = up == E_RESOURCETYPE ? E_COLLECTION : E_OTHER;
    else if (eq_ci(local, ln, "getcontentlength")) id = up == E_PROP ? E_LENGTH : E_OTHER;
    else if (eq_ci(local, ln, "getlastmodified")) id = up == E_PROP ? E_MODIFIED : E_OTHER;
    else if (eq_ci(local, ln, "quota-available-bytes")) id = up == E_PROP ? E_QUOTA : E_OTHER;
    if (p->depth - 1 < DAV_DEPTH_MAX) p->fr[p->depth - 1].id = id;
    switch (id) {
    case E_RESPONSE:
        memset(&p->item, 0, sizeof p->item);
        p->have_href = 0;
        p->href_dir = 0;
        break;
    case E_PROPSTAT:
        p->ps_status = 0;
        p->ps_dir = p->ps_has_size = p->ps_has_quota = 0;
        p->ps_size = p->ps_quota = 0;
        p->ps_mtime = 0;
        break;
    case E_COLLECTION: p->ps_dir = 1; break;
    case E_HREF:
    case E_STATUS:
    case E_LENGTH:
    case E_MODIFIED:
    case E_QUOTA: begin_text(p); break;
    default: break;
    }
}

static int parse_u64(const char *s, uint64_t *out) {
    uint64_t v = 0;
    int any = 0;
    while (*s == ' ' || *s == '\t' || *s == '\r' || *s == '\n') s++;
    while (*s >= '0' && *s <= '9') {
        unsigned d = (unsigned)(*s - '0');
        if (v > (UINT64_MAX - d) / 10) return -1;
        v = v * 10 + d;
        s++;
        any = 1;
    }
    while (*s == ' ' || *s == '\t' || *s == '\r' || *s == '\n') s++;
    if (!any || *s) return -1;
    *out = v;
    return 0;
}

static void trim(char *s) {
    size_t n = strlen(s), i = 0;
    while (n && (s[n - 1] == ' ' || s[n - 1] == '\t' || s[n - 1] == '\r' || s[n - 1] == '\n')) s[--n] = '\0';
    while (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n') i++;
    if (i) memmove(s, s + i, n - i + 1);
}

/* The element at the top ends. */
static void finish(dav_xml_t *p) {
    unsigned char id = p->depth - 1 < DAV_DEPTH_MAX ? p->fr[p->depth - 1].id : E_OTHER;
    if (p->capture && id != E_OTHER && id != E_SKIP) trim(p->text);
    switch (id) {
    case E_HREF:
        p->capture = 0;
        if (!p->text_long &&
            dav_href_path(p->text, p->text_len, p->item.path, sizeof p->item.path, &p->href_dir) == 0)
            p->have_href = 1;
        break;
    case E_STATUS: {
        /* "HTTP/1.1 200 OK" */
        const char *sp = strchr(p->text, ' ');
        p->capture = 0;
        p->ps_status = 999;
        if (sp && sp[1] >= '1' && sp[1] <= '5' && sp[2] >= '0' && sp[2] <= '9' && sp[3] >= '0' && sp[3] <= '9')
            p->ps_status = (sp[1] - '0') * 100 + (sp[2] - '0') * 10 + (sp[3] - '0');
        break;
    }
    case E_LENGTH:
        p->capture = 0;
        if (!p->text_long && parse_u64(p->text, &p->ps_size) == 0) p->ps_has_size = 1;
        break;
    case E_QUOTA:
        p->capture = 0;
        if (!p->text_long && parse_u64(p->text, &p->ps_quota) == 0) p->ps_has_quota = 1;
        break;
    case E_MODIFIED: {
        int64_t t;
        p->capture = 0;
        if (!p->text_long && dav_http_date(p->text, &t) == 0) p->ps_mtime = t;
        break;
    }
    case E_PROPSTAT:
        if (p->ps_status == 0 || (p->ps_status >= 200 && p->ps_status < 300)) {
            if (p->ps_dir) p->item.is_dir = 1;
            if (p->ps_has_size) {
                p->item.has_size = 1;
                p->item.size = p->ps_size;
            }
            if (p->ps_mtime) p->item.mtime = p->ps_mtime;
            if (p->ps_has_quota) {
                p->item.has_quota = 1;
                p->item.quota_avail = p->ps_quota;
            }
        }
        break;
    case E_RESPONSE:
        if (p->have_href) {
            if (p->href_dir) p->item.is_dir = 1;
            if (p->item.is_dir) p->item.size = 0;
            p->items_seen++;
            if (p->fn && p->fn(p->arg, &p->item) != 0) p->stopped = 1;
        }
        break;
    default: break;
    }
    /* namespace declarations of this element go out of scope */
    while (p->nns && p->ns[p->nns - 1].depth >= p->depth) p->nns--;
    p->depth--;
}

static void text_add(dav_xml_t *p, const char *d) {
    size_t n = strlen(d);
    if (!p->capture || p->text_long) return;
    if (p->text_len + n + 1 > sizeof p->text) {
        p->text_long = 1;
        return;
    }
    memcpy(p->text + p->text_len, d, n + 1);
    p->text_len += n;
}

int dav_xml_feed(dav_xml_t *p, const void *buf, size_t n) {
    const unsigned char *b = buf;
    size_t i;
    if (p->err) return -1;
    if (p->stopped) return 1;
    for (i = 0; i < n; i++) {
        yxml_ret_t r;
        if (b[i] == 0) { /* yxml would read it as the end of a string */
            p->err = -1;
            return -1;
        }
        r = yxml_parse(&p->x, b[i]);
        if (r < 0) {
            p->err = -1;
            return -1;
        }
        if (p->pending && r != YXML_OK && r != YXML_ATTRSTART && r != YXML_ATTRVAL && r != YXML_ATTREND) resolve(p);
        switch (r) {
        case YXML_ELEMSTART: {
            size_t ln = strlen(p->x.elem);
            p->depth++;
            if (p->depth == 1 && p->depth - 1 < DAV_DEPTH_MAX) p->fr[0].id = E_OTHER;
            if (ln >= sizeof p->qname) ln = sizeof p->qname - 1;
            memcpy(p->qname, p->x.elem, ln);
            p->qname[ln] = '\0';
            p->pending = 1;
            /* text of an enclosing captured element does not include child elements' tags: keep
             * capturing (an href with a child element is not an href this reads anyway) */
            break;
        }
        case YXML_ATTRSTART: {
            const char *a = p->x.attr;
            p->attr_ns = 0;
            p->attr_len = 0;
            p->attr_long = 0;
            p->attr_val[0] = '\0';
            if (!strcmp(a, "xmlns")) {
                p->attr_ns = 1;
                p->attr_prefix[0] = '\0';
            } else if (!strncmp(a, "xmlns:", 6) && strlen(a + 6) < sizeof p->attr_prefix) {
                p->attr_ns = 1;
                memcpy(p->attr_prefix, a + 6, strlen(a + 6) + 1);
            }
            break;
        }
        case YXML_ATTRVAL:
            if (p->attr_ns && !p->attr_long) {
                size_t dn = strlen(p->x.data);
                if (p->attr_len + dn + 1 > sizeof p->attr_val) p->attr_long = 1;
                else {
                    memcpy(p->attr_val + p->attr_len, p->x.data, dn + 1);
                    p->attr_len += dn;
                }
            }
            break;
        case YXML_ATTREND:
            if (p->attr_ns) {
                if (p->nns >= DAV_NS_MAX) {
                    p->ns_overflow = 1;
                } else {
                    unsigned k = p->nns++;
                    size_t pl = strlen(p->attr_prefix);
                    p->ns[k].depth = p->depth;
                    p->ns[k].prefix_len = (unsigned char)pl;
                    memcpy(p->ns[k].prefix, p->attr_prefix, pl + 1);
                    /* xmlns="" undeclares the default namespace: the null namespace, read */
                    p->ns[k].dav = p->attr_long ? 0 : !strcmp(p->attr_val, "DAV:") ? 1 : p->attr_len == 0 ? 2 : 0;
                }
                p->attr_ns = 0;
            }
            break;
        case YXML_CONTENT: text_add(p, p->x.data); break;
        case YXML_ELEMEND:
            if (p->depth == 0) {
                p->err = -1;
                return -1;
            }
            finish(p);
            if (p->stopped) return 1;
            break;
        default: break;
        }
        if (p->ns_overflow) {
            p->err = -1;
            return -1;
        }
    }
    return 0;
}

int dav_xml_end(dav_xml_t *p) {
    if (p->err) return -1;
    if (p->stopped) return 0;
    return yxml_eof(&p->x) == YXML_OK ? 0 : -1;
}

/* ---- paths ---- */

int dav_encode_path(const char *path, char *out, size_t cap) {
    static const char hex[] = "0123456789ABCDEF";
    size_t o = 0;
    const unsigned char *s = (const unsigned char *)path;
    if (cap < 2) return -1;
    if (*s != '/') out[o++] = '/';
    for (; *s; s++) {
        unsigned char c = *s;
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' ||
            c == '.' || c == '~' || c == '/') {
            if (o + 2 > cap) return -1;
            out[o++] = (char)c;
        } else {
            if (o + 4 > cap) return -1;
            out[o++] = '%';
            out[o++] = hex[c >> 4];
            out[o++] = hex[c & 15];
        }
    }
    out[o] = '\0';
    return (int)o;
}

static int nib(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    c = lower(c);
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

int dav_href_path(const char *href, size_t n, char *out, size_t cap, int *dir) {
    const char *p = href, *end = href + n;
    size_t o = 0, i;
    *dir = 0;
    if (cap < 2) return -1;
    /* "scheme://authority/path" -> "/path" */
    for (i = 0; i + 2 < n; i++) {
        if (href[i] == '/' || href[i] == '?') break;
        if (href[i] == ':' && href[i + 1] == '/' && href[i + 2] == '/') {
            const char *a = href + i + 3;
            while (a < end && *a != '/') a++;
            p = a;
            break;
        }
    }
    /* a query or a fragment is not part of the path */
    {
        const char *q = p;
        while (q < end && *q != '?' && *q != '#') q++;
        end = q;
    }
    out[o++] = '/';
    while (p < end && *p == '/') p++;
    while (p < end) {
        int c = (unsigned char)*p;
        if (c == '%' && end - p >= 3 && nib((unsigned char)p[1]) >= 0 && nib((unsigned char)p[2]) >= 0) {
            c = nib((unsigned char)p[1]) << 4 | nib((unsigned char)p[2]);
            p += 3;
            if (c == 0) return -1;
        } else {
            p++;
        }
        /* collapse repeated slashes */
        if (c == '/' && o && out[o - 1] == '/') continue;
        if (o + 1 >= cap) return -1;
        out[o++] = (char)c;
    }
    if (o > 1 && out[o - 1] == '/') {
        *dir = 1;
        o--;
    }
    if (o == 1) { /* the root */
        *dir = 1;
        o = 0;
    }
    out[o] = '\0';
    return 0;
}

static int64_t days_from_civil(int64_t y, unsigned m, unsigned d) {
    int64_t era;
    unsigned yoe, doy, doe;
    y -= m <= 2;
    era = (y >= 0 ? y : y - 399) / 400;
    yoe = (unsigned)(y - era * 400);
    doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + (int64_t)doe - 719468;
}

int dav_http_date(const char *s, int64_t *out) {
    static const char *mon[12] = {"jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"};
    char wd[16], m[16], tz[16];
    int d, y, h, mi, sec, mo = -1, i, k;
    tz[0] = '\0';
    k = sscanf(s, "%15s %d %15s %d %d:%d:%d %15s", wd, &d, m, &y, &h, &mi, &sec, tz);
    if (k < 7) return -1;
    for (i = 0; i < 12; i++)
        if (eq_ci(m, strlen(m), mon[i])) mo = i + 1;
    if (mo < 1 || d < 1 || d > 31 || y < 1970 || y > 9999 || h < 0 || h > 23 || mi < 0 || mi > 59 || sec < 0 ||
        sec > 60)
        return -1;
    *out = days_from_civil(y, (unsigned)mo, (unsigned)d) * 86400 + h * 3600 + mi * 60 + sec;
    return 0;
}
