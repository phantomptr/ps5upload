/* See include/pkg_parts.h. */
#include "pkg_parts.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAGIC_CNT 0x7F434E54u
#define MAGIC_FIH 0x7F464948u
#define MAGIC_LIH 0x7F4C4948u
#define MAGIC_PS3 0x7F504B47u
/* How far past a missing number a later part is looked for. */
#define GAP_LOOK 8u

typedef enum { LAY_SUFFIX, LAY_NAMED, LAY_COUNTED } layout_t;

typedef struct {
    uint64_t size;
    int64_t mtime;
    uint8_t width; /* LAY_NAMED: how the number is spelled */
} part_t;

struct pkg_parts {
    char lead[PKG_PARTS_PATH_MAX];
    size_t base_len;  /* LAY_NAMED, LAY_COUNTED: lead's length up to and with the '_' or '.' */
    uint8_t width0;   /* digits of the first part's number, 0 when it is not named so */
    uint8_t first;    /* LAY_COUNTED: the first part's number, 0 or 1 */
    layout_t layout;
    unsigned sc;      /* LAY_NAMED: 1 when the last part is the "<base>_sc.pkg" */
    char sc_end[8];   /* "sc.pkg", in the case the file has it */
    unsigned n, cap;
    part_t *part;
    uint64_t total;
    int fd;           /* the part read last, or -1 */
    unsigned fd_part;
};

static const char *base_name(const char *p) {
    const char *s = strrchr(p, '/');
    return s ? s + 1 : p;
}

/* "<base>_0.pkg": the digits of its number, else 0. */
static unsigned part_zero_digits(const char *name) {
    size_t n = strlen(name), i, d = 0;
    if (n < 6 || strcasecmp(name + n - 4, ".pkg") != 0) return 0;
    for (i = n - 4; i > 0 && name[i - 1] == '0'; i--) d++;
    return i > 0 && name[i - 1] == '_' && d < 10 ? (unsigned)d : 0;
}

/* "<base>.pkg.001" or "<base>.pkg.000": the digits of its number, else 0. *first is the number. */
static unsigned counted_digits(const char *name, unsigned *first) {
    size_t n = strlen(name), d = 0;
    if (!n || (name[n - 1] != '0' && name[n - 1] != '1')) return 0;
    for (d = 1; d < n && name[n - 1 - d] == '0'; d++) {
    }
    if (d < 2 || d > 9 || n < d + 6 || name[n - 1 - d] != '.' || strncasecmp(name + n - 1 - d - 4, ".pkg", 4) != 0)
        return 0;
    *first = (unsigned)(name[n - 1] - '0');
    return (unsigned)d;
}

int pkg_parts_counted_first(const char *path) {
    unsigned first;
    return counted_digits(base_name(path), &first) != 0;
}

/* Part `i`'s number (i >= 1) in layout `lay`. */
static unsigned number_of(const pkg_parts_t *p, layout_t lay, unsigned i) {
    return lay == LAY_SUFFIX ? i - 1 : lay == LAY_NAMED ? i : i + p->first;
}

/* Number `k` in layout `lay` (LAY_NAMED, LAY_COUNTED spelled `width` wide). */
static int name_part(const pkg_parts_t *p, layout_t lay, unsigned k, unsigned width, char *out, size_t cap) {
    int w = lay == LAY_SUFFIX ? snprintf(out, cap, "%s.%u", p->lead, k)
                              : snprintf(out, cap, "%.*s%0*u%s", (int)p->base_len, p->lead, (int)width, k,
                                         lay == LAY_NAMED ? ".pkg" : "");
    return w > 0 && (size_t)w < cap ? 0 : -1;
}

/* LAY_NAMED: "<base>_sc.pkg", the package's container in a file of its own. */
static int sc_path(const pkg_parts_t *p, char *out, size_t cap) {
    int w = snprintf(out, cap, "%.*s%s", (int)p->base_len, p->lead, p->sc_end[0] ? p->sc_end : "sc.pkg");
    return w > 0 && (size_t)w < cap ? 0 : -1;
}

static int regular(const char *path, struct stat *st) { return lstat(path, st) == 0 && S_ISREG(st->st_mode); }

/* 1 when the "<base>_sc.pkg" is there, in any case ("_SC.PKG"): a drive can tell them apart. Its path
 * in `path`, or the usual one when it is not. */
static int find_sc(pkg_parts_t *p, char *path, size_t cap, struct stat *st) {
    size_t dir_len = (size_t)(base_name(p->lead) - p->lead), stem = p->base_len - dir_len;
    struct dirent *e;
    DIR *d;
    int found = 0;
    p->sc_end[0] = '\0';
    if (sc_path(p, path, cap) != 0) return 0;
    if (regular(path, st)) return 1;
    if (snprintf(path, cap, "%.*s", (int)(dir_len ? dir_len : 1), dir_len ? p->lead : ".") >= (int)cap) return 0;
    d = opendir(path);
    while (d && !found && (e = readdir(d)) != NULL) {
        if (strncmp(e->d_name, p->lead + dir_len, stem) != 0 || strcasecmp(e->d_name + stem, "sc.pkg") != 0) continue;
        snprintf(p->sc_end, sizeof p->sc_end, "%s", e->d_name + stem);
        found = sc_path(p, path, cap) == 0 && regular(path, st);
        if (!found) p->sc_end[0] = '\0';
    }
    if (d) closedir(d);
    if (!found) (void)sc_path(p, path, cap);
    return found;
}

/* The file that is number `k`; its spelling in *width. 1 when it is there. */
static int find_number(const pkg_parts_t *p, layout_t lay, unsigned k, char *path, size_t cap, struct stat *st,
                       unsigned *width) {
    unsigned widths[4] = { p->width0, 1, 2, 3 }, i;
    if (lay != LAY_NAMED) {
        *width = lay == LAY_COUNTED ? p->width0 : 0;
        return name_part(p, lay, k, *width, path, cap) == 0 && regular(path, st);
    }
    for (i = 0; i < 4; i++) {
        if (name_part(p, lay, k, widths[i], path, cap) != 0 || !regular(path, st)) continue;
        *width = widths[i];
        return 1;
    }
    return 0;
}

static uint32_t be32(const uint8_t *b) {
    return (uint32_t)b[0] << 24 | (uint32_t)b[1] << 16 | (uint32_t)b[2] << 8 | b[3];
}

static uint64_t be64(const uint8_t *b) { return (uint64_t)be32(b) << 32 | be32(b + 4); }

static uint64_t le64(const uint8_t *b) {
    uint64_t v = 0;
    int i;
    for (i = 7; i >= 0; i--) v = v << 8 | b[i];
    return v;
}

static int open_part(const char *path) {
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK), fl;
    if (fd < 0) return -1;
    fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) (void)fcntl(fd, F_SETFL, fl & ~O_NONBLOCK);
    return fd;
}

/* The file's first four bytes, 0 when they can't be read. */
static uint32_t magic_of(const char *path) {
    uint8_t h[4];
    int fd = open_part(path), ok;
    if (fd < 0) return 0;
    ok = pread(fd, h, sizeof h, 0) == (ssize_t)sizeof h;
    close(fd);
    return ok ? be32(h) : 0;
}

/* The file starts with a package header: a package of its own, not a part. */
static int has_package_head(const char *path) {
    uint32_t m = magic_of(path);
    return m == MAGIC_CNT || m == MAGIC_FIH || m == MAGIC_PS3;
}

/* The package's header puts its container right where the parts found so far end. */
static int container_is_next(pkg_parts_t *p) {
    uint8_t h[0x60];
    uint32_t m = 0;
    if (p->total >= sizeof h && pkg_parts_read(p, 0, h, sizeof h) == 0) m = be32(h);
    if (p->fd >= 0) close(p->fd); /* the next read looks at the part again */
    p->fd = -1;
    return (m == MAGIC_FIH && le64(h + 0x58) == p->total) || (m == MAGIC_LIH && le64(h + 0x30) == p->total);
}

static int add(pkg_parts_t *p, const struct stat *st, unsigned width) {
    if (p->n == p->cap) {
        unsigned cap = p->cap ? p->cap * 2 : 16;
        part_t *q = realloc(p->part, cap * sizeof *q);
        if (!q) return -1;
        p->part = q;
        p->cap = cap;
    }
    p->part[p->n].size = (uint64_t)st->st_size;
    p->part[p->n].mtime = (int64_t)st->st_mtime;
    p->part[p->n].width = (uint8_t)width;
    p->total += (uint64_t)st->st_size;
    p->n++;
    return 0;
}

pkg_parts_t *pkg_parts_find(const char *lead, const char **cause) {
    pkg_parts_t *p = calloc(1, sizeof *p);
    char *path = malloc(PKG_PARTS_PATH_MAX);
    struct stat st;
    unsigned k, width = 0, first = 0;
    const char *why = "pkg_no_memory";
    if (!p || !path) goto fail;
    p->fd = -1;
    if (snprintf(p->lead, sizeof p->lead, "%s", lead) >= (int)sizeof p->lead) {
        why = "not_found";
        goto fail;
    }
    if (lstat(lead, &st) != 0) {
        why = errno == ENOENT ? "not_found" : "read_failed";
        goto fail;
    }
    if (!S_ISREG(st.st_mode)) {
        why = "not_a_file";
        goto fail;
    }
    if (add(p, &st, 0) != 0) goto fail;
    p->width0 = (uint8_t)counted_digits(base_name(lead), &first);
    p->layout = LAY_SUFFIX;
    if (p->width0) {
        p->layout = LAY_COUNTED;
        p->first = (uint8_t)first;
        p->base_len = strlen(lead) - p->width0;
        for (k = first + 1; k <= PKG_PARTS_MAX && find_number(p, LAY_COUNTED, k, path, PKG_PARTS_PATH_MAX, &st, &width); k++)
            if (add(p, &st, width) != 0) goto fail;
        free(path);
        return p;
    }
    p->width0 = (uint8_t)part_zero_digits(base_name(lead));
    if (p->width0) {
        p->base_len = strlen(lead) - 4 - p->width0;
        for (k = 1; k <= PKG_PARTS_MAX && find_number(p, LAY_NAMED, k, path, PKG_PARTS_PATH_MAX, &st, &width); k++) {
            if (has_package_head(path)) break;
            if (add(p, &st, width) != 0) goto fail;
        }
        if (p->n > 1) p->layout = LAY_NAMED;
        if (p->n <= PKG_PARTS_MAX && container_is_next(p) && find_sc(p, path, PKG_PARTS_PATH_MAX, &st)) {
            if (add(p, &st, 0) != 0) goto fail;
            p->sc = 1;
            p->layout = LAY_NAMED;
        }
    }
    if (p->n == 1) {
        for (k = 0; k <= PKG_PARTS_MAX && find_number(p, LAY_SUFFIX, k, path, PKG_PARTS_PATH_MAX, &st, &width); k++)
            if (add(p, &st, 0) != 0) goto fail;
        /* a first part by name with nothing after it: what is missing is a _1.pkg */
        if (p->n == 1 && p->width0) p->layout = LAY_NAMED;
    }
    free(path);
    return p;
fail:
    free(path);
    pkg_parts_free(p);
    if (cause) *cause = why;
    return NULL;
}

void pkg_parts_free(pkg_parts_t *p) {
    if (!p) return;
    if (p->n && p->fd >= 0) close(p->fd);
    free(p->part);
    free(p);
}

unsigned pkg_parts_count(const pkg_parts_t *p) { return p->n; }
uint64_t pkg_parts_total(const pkg_parts_t *p) { return p->total; }

int pkg_parts_path(const pkg_parts_t *p, unsigned i, char *out, size_t cap) {
    if (i >= p->n) return -1;
    if (i == 0) return snprintf(out, cap, "%s", p->lead) < (int)cap ? 0 : -1;
    if (p->sc && i == p->n - 1) return sc_path(p, out, cap);
    return name_part(p, p->layout, number_of(p, p->layout, i), p->part[i].width, out, cap);
}

long long pkg_parts_pread(pkg_parts_t *p, void *buf, size_t n, uint64_t off) {
    unsigned i = 0;
    ssize_t r;
    if (off >= p->total || !n) return 0;
    while (off >= p->part[i].size) off -= p->part[i++].size;
    if (n > p->part[i].size - off) n = (size_t)(p->part[i].size - off);
    if (p->fd < 0 || p->fd_part != i) {
        char *path = malloc(PKG_PARTS_PATH_MAX);
        struct stat st;
        int fd, e;
        if (!path) return PKG_PARTS_IO;
        fd = pkg_parts_path(p, i, path, PKG_PARTS_PATH_MAX) == 0 ? open_part(path) : -1;
        e = errno;
        free(path);
        if (fd < 0) return e == ENOENT || e == ELOOP ? PKG_PARTS_CHANGED : PKG_PARTS_IO;
        if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || (uint64_t)st.st_size != p->part[i].size ||
            (int64_t)st.st_mtime != p->part[i].mtime) {
            close(fd);
            return PKG_PARTS_CHANGED;
        }
        if (p->fd >= 0) close(p->fd);
        p->fd = fd;
        p->fd_part = i;
    }
    do r = pread(p->fd, buf, n, (off_t)off);
    while (r < 0 && errno == EINTR);
    if (r > 0) return r;
    /* An open file that ends before its size was cut; an error may pass (the next read opens again). */
    close(p->fd);
    p->fd = -1;
    return r == 0 ? PKG_PARTS_CHANGED : PKG_PARTS_IO;
}

int pkg_parts_read(void *ctx, uint64_t off, void *buf, size_t len) {
    size_t got = 0;
    while (got < len) {
        long long r = pkg_parts_pread(ctx, (char *)buf + got, len - got, off + got);
        if (r <= 0) return -1;
        got += (size_t)r;
    }
    return 0;
}

static int bytes_at(pkg_read_fn rd, void *ctx, uint64_t size, uint64_t off, uint8_t *b, size_t n) {
    return off <= size && n <= size - off && rd(ctx, off, b, n) == 0;
}

/* need = max(need, a + b); a sum that overflows says nothing usable. */
static void at_least(uint64_t *need, uint64_t a, uint64_t b) {
    if (a <= UINT64_MAX - b && a + b > *need) *need = a + b;
}

uint64_t pkg_declared_size(pkg_read_fn rd, void *ctx, uint64_t size) {
    uint8_t h[0xA0], c[0xA0];
    uint64_t need = 0;
    uint32_t magic;
    if (!bytes_at(rd, ctx, size, 0, h, sizeof h)) return 0;
    magic = be32(h);
    if (magic == MAGIC_CNT) {
        uint32_t type = be32(h + 0x74);
        at_least(&need, be64(h + 0x20), be64(h + 0x28));
        /* a PS5 container has no PS4 image fields */
        if (type != 0x20 && type != 0x21 && type != 0x26 && bytes_at(rd, ctx, size, 0x400, c, 0x38)) {
            if (be32(c) >= 1) at_least(&need, be64(c + 0x10), be64(c + 0x18));
            at_least(&need, be64(c + 0x30), 0);
        }
    } else if (magic == MAGIC_FIH) {
        uint64_t cnt = le64(h + 0x58);
        if (cnt) {
            at_least(&need, cnt, 0xA0);
            if (bytes_at(rd, ctx, size, cnt, c, sizeof c) && be32(c) == MAGIC_CNT) {
                uint64_t body = be64(c + 0x20);
                if (cnt <= UINT64_MAX - body) at_least(&need, cnt + body, be64(c + 0x28));
            }
        }
        /* 0 marks a debug image, whose outer image sits where these two say */
        if (h[5] == 0) at_least(&need, le64(h + 0x10), le64(h + 0x18));
    } else if (magic == MAGIC_LIH) {
        at_least(&need, le64(h + 0x18), 0);
    }
    return need;
}

/* A job's message and the PS5 page's queue hold little (console_queue.h CQ_ERR_MAX): a long name
 * keeps its end, which has the part's number. */
#define NAME_SHOWN 44u

static int say(char *why, size_t cap, const char *token, const char *path) {
    const char *name = base_name(path);
    size_t n = strlen(name);
    int cut = n > NAME_SHOWN;
    if (cut) {
        name += n - (NAME_SHOWN - 3);
        while (((unsigned char)*name & 0xC0) == 0x80) name++; /* a whole character first */
    }
    snprintf(why, cap, "%s: %s%s", token, cut ? "..." : "", name);
    return -1;
}

int pkg_parts_check(pkg_parts_t *p, char *why, size_t cap) {
    uint64_t declared, ref = 0;
    unsigned next = number_of(p, p->layout, p->n), width = 0, i;
    char *path;
    struct stat st;
    int rc = 0, gap = 0, is_set;
    if (why && cap) why[0] = '\0';
    path = malloc(PKG_PARTS_PATH_MAX);
    if (!path) {
        snprintf(why, cap, "pkg_no_memory");
        return -1;
    }
    /* a later part beyond the number that is not there */
    for (i = 1; i <= GAP_LOOK && !gap && !p->sc; i++)
        gap = find_number(p, p->layout, next + i, path, PKG_PARTS_PATH_MAX, &st, &width) &&
              (p->layout != LAY_NAMED || !has_package_head(path));
    is_set = p->n > 1 || gap || p->layout != LAY_SUFFIX;
    if (!is_set) goto out;
    {
        uint8_t b;
        if (!p->total || pkg_parts_read(p, 0, &b, 1) != 0) {
            snprintf(why, cap, "read_failed");
            rc = -1;
            goto out;
        }
    }
    declared = pkg_declared_size(pkg_parts_read, p, p->total);
    if (p->layout == LAY_NAMED && !p->sc && container_is_next(p) && !find_sc(p, path, PKG_PARTS_PATH_MAX, &st)) {
        rc = say(why, cap, "pkg_part_missing", path);
        goto out;
    }
    /* A splitter cuts every part but the last to one size. Parts that together are exactly the length
     * the package gives are whole however they were cut; in any other set an uneven part was cut off
     * (a PS5 package's header gives only a lower bound, so its total alone would not show it). With the
     * _sc.pkg the header has said already that the numbered ones are whole. */
    if (p->n > 1 && !p->sc && p->total != declared) {
        for (i = 0; i < p->n; i++)
            if (p->part[i].size > ref) ref = p->part[i].size;
        for (i = 0; i + 1 < p->n; i++) {
            if (p->part[i].size == ref) continue;
            rc = pkg_parts_path(p, i, path, PKG_PARTS_PATH_MAX) == 0 ? say(why, cap, "pkg_part_size", path) : -1;
            goto out;
        }
    }
    if (p->sc) {
        /* cut off, or nothing written at its start yet: it is still being copied */
        if (sc_path(p, path, PKG_PARTS_PATH_MAX) == 0 && (p->total < declared || magic_of(path) != MAGIC_CNT))
            rc = say(why, cap, "pkg_part_size", path);
    } else if (gap || (declared && p->total < declared)) {
        if (p->layout == LAY_NAMED && find_number(p, LAY_NAMED, next, path, PKG_PARTS_PATH_MAX, &st, &width)) {
            rc = say(why, cap, "pkg_part_foreign", path);
        } else if (!gap && p->n > 1 && p->part[p->n - 1].size < ref) {
            /* nothing after it, and shorter than the others: the last part is the one cut off */
            rc = pkg_parts_path(p, p->n - 1, path, PKG_PARTS_PATH_MAX) == 0 ? say(why, cap, "pkg_part_size", path) : -1;
        } else {
            rc = name_part(p, p->layout, next, p->width0, path, PKG_PARTS_PATH_MAX) == 0
                     ? say(why, cap, "pkg_part_missing", path)
                     : -1;
        }
    }
out:
    free(path);
    return rc;
}
