/* See smbd_library.h. Runs on a job thread (512 KiB stack): every path and listing is on the heap. */
#include "smbd_library.h"

#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "pkg_info.h"
#include "smbd_fs.h"
#include "smbd_image.h"
#include "smbd_json.h"
#include "smbd_log.h"
#include "smbd_path.h"

typedef struct {
    char *name;
    xkind_t kind;
    uint64_t size;
    uint64_t mtime;
} lent_t;

/* An image the last scan read (#963): its item as it was written, kept while its size and mtime
 * still match so a rescan of a big library reads only what is new or changed. */
typedef struct {
    char *path;
    uint64_t size, mtime;
    char *obj;
} cent_t;

typedef struct {
    xfs_t *fs;
    lib_limits_t lim;
    copy_progress_t *pr;
    const char *source;
    const char *out_dir;
    const char *skip;
    char stamp[24];
    sj_buf_t items;
    unsigned nitems;
    unsigned entries;
    unsigned deep;     /* folders passed over for being below depth_max */
    unsigned pkg_bad;  /* .pkg files left out: they did not open, or their header did not read */
    unsigned dir_bad;  /* folders passed over: they could not be listed (no access, gone, a bad name) */
    unsigned odd;      /* entries neither a file nor a folder (a link the server would not resolve) */
    unsigned saves;    /* folders passed over for holding save data (param.sfo CATEGORY "sd") */
    time_t deadline;
    uint64_t icon_bytes;
    uint64_t addon_icon_bytes; /* the part of icon_bytes add-on packages took (LIB_ICON_ADDON_SHARE) */
    unsigned icon_skipped;     /* covers not kept: over the budget or too big */
    unsigned root_base;        /* `entries` when the current root's walk began */
    int root_full;             /* the current root used its own entries_max; the next root still runs */
    /* #1096: each folder at the top of a root walks on its own share of the root's entries (walk_top) */
    int top;                   /* the walk is inside such a folder */
    unsigned top_base;         /* `entries` when that folder's walk began */
    unsigned top_share;        /* the entries it may use */
    int top_full;              /* it used its share with more left to read */
    int top_cut;               /* a folder inside it was over LIB_DIR_ENTRIES_MAX */
    const char *partial;       /* a root or one folder was not read whole; the walk went on */
    const char *stopped; /* why the walk ended early, or NULL */
    int fail;            /* a negative xerr_t: the walk was abandoned (the source went away), no result */
    cent_t *cache;       /* the last result's images (load_cache), ncache of them */
    size_t ncache;
    unsigned img_read, img_cached, img_unread;
} scan_t;

int lib_source_ok(const char *s) {
    size_t i;
    if (!s || !s[0] || strlen(s) >= LIB_SOURCE_MAX) return 0;
    for (i = 0; s[i]; i++) {
        char c = s[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-')) return 0;
    }
    return 1;
}

static int is_upper(char c) { return c >= 'A' && c <= 'Z'; }
static int is_digit(char c) { return c >= '0' && c <= '9'; }
static int is_alnum(char c) { return is_upper(c) || is_digit(c) || (c >= 'a' && c <= 'z'); }

/* docs/library-rules.md: four letters (any case) and five digits with no letter or digit right
 * before or after ("_" and "-" part words, as in a content id), upper-cased; the PC app's
 * collection::game_id_in. */
int lib_title_id_in(const char *name, char out[10]) {
    size_t n = strlen(name), i, k;
    for (i = 0; i + 9 <= n; i++) {
        if (i > 0 && is_alnum(name[i - 1])) continue;
        for (k = 0; k < 4 && (is_upper(name[i + k]) || (name[i + k] >= 'a' && name[i + k] <= 'z')); k++) {
        }
        if (k < 4) continue;
        for (; k < 9 && is_digit(name[i + k]); k++) {
        }
        if (k < 9 || (i + 9 < n && is_alnum(name[i + 9]))) continue;
        for (k = 0; k < 9; k++) out[k] = (char)(name[i + k] >= 'a' && name[i + k] <= 'z' ? name[i + k] - 32 : name[i + k]);
        out[9] = '\0';
        return 1;
    }
    out[0] = '\0';
    return 0;
}

static int ends_with_ci(const char *s, const char *suffix) {
    size_t n = strlen(s), m = strlen(suffix), i;
    if (n <= m) return 0;
    for (i = 0; i < m; i++) {
        char c = s[n - m + i];
        if (c >= 'A' && c <= 'Z') c = (char)(c + 32);
        if (c != suffix[i]) return 0;
    }
    return 1;
}

static int is_image(const char *name) {
    return ends_with_ci(name, ".exfat") || ends_with_ci(name, ".ffpkg") || ends_with_ci(name, ".ffpfs") ||
           ends_with_ci(name, ".ffpfsc");
}

/* An archive a game may be packed in (R4: browse, copy and extract from the Library): a .zip, a .7z or a
 * .rar, and of a set split in volumes its first one only (name.part1.rar / name.part01.rar, name.7z.001,
 * name.zip.001); the other volumes (.partN.rar, .r00, .z01, .7z.002...) are not listed. */
int smbd_lib_is_archive(const char *name) {
    size_t n = strlen(name);
    const char *dot;
    if (ends_with_ci(name, ".7z.001") || ends_with_ci(name, ".zip.001")) return 1;
    if (ends_with_ci(name, ".zip") || ends_with_ci(name, ".7z")) return 1;
    if (!ends_with_ci(name, ".rar")) return 0;
    /* name.partN.rar: only the first */
    if (n < 4) return 0;
    dot = name + n - 4;
    {
        const char *p = dot;
        while (p > name && p[-1] >= '0' && p[-1] <= '9') p--;
        if (p < dot && p - name >= 5 && !strncasecmp(p - 5, ".part", 5)) {
            while (p < dot && *p == '0') p++;
            return dot - p == 1 && *p == '1';
        }
    }
    return 1;
}

/* 1 when `name` is a later volume of the split archive whose first volume is `lead` in the same
 * folder: lead "x.7z.001" / "x.zip.001" takes "x.7z.NNN"; "x.part1.rar" takes "x.partN.rar"; "x.rar"
 * takes "x.r00".."x.z99". Case is not looked at. */
static int volume_of(const char *lead, const char *name) {
    size_t ll = strlen(lead), nl = strlen(name), stem, i;
    if (!strcasecmp(lead, name)) return 0;
    if (ends_with_ci(lead, ".001")) {
        stem = ll - 3;
        if (nl != ll || strncasecmp(lead, name, stem) != 0) return 0;
        for (i = stem; i < nl; i++)
            if (!is_digit(name[i])) return 0;
        return 1;
    }
    if (!ends_with_ci(lead, ".rar")) return 0;
    stem = ll - 4;
    {
        /* "x.part01.rar": the stem is "x.part" */
        size_t p = stem;
        while (p > 0 && is_digit(lead[p - 1])) p--;
        if (p < stem && p >= 5 && !strncasecmp(lead + p - 5, ".part", 5)) {
            if (nl <= p + 4 || strncasecmp(lead, name, p) != 0 || !ends_with_ci(name, ".rar")) return 0;
            for (i = p; i < nl - 4; i++)
                if (!is_digit(name[i])) return 0;
            return 1;
        }
    }
    /* "x.rar" and "x.r00", "x.s01", ... */
    if (nl != stem + 4 || strncasecmp(lead, name, stem + 1) != 0) return 0;
    {
        char c = name[stem + 1];
        if (c >= 'A' && c <= 'Z') c = (char)(c + 32);
        return c >= 'r' && c <= 'z' && is_digit(name[stem + 2]) && is_digit(name[stem + 3]);
    }
}

/* Folders a NAS, Windows or macOS keeps for itself. */
static int skip_folder(const char *name) {
    static const char *const k[] = { "$RECYCLE.BIN", "System Volume Information", "@eaDir", "#recycle", "#snapshot",
                                     "lost+found", "Thumbs", NULL };
    int i;
    if (name[0] == '.' || name[0] == '$') return 1;
    for (i = 0; k[i]; i++)
        if (strcmp(name, k[i]) == 0) return 1;
    return 0;
}

/* An archive's size: its own, and for the first volume of a split set every volume's beside it
 * (docs/library-rules.md: a set is one archive, as large as all its volumes). */
static uint64_t archive_size(const lent_t *v, size_t n, size_t at) {
    uint64_t sum = v[at].size;
    size_t i;
    for (i = 0; i < n; i++)
        if (i != at && v[i].kind == XK_FILE && volume_of(v[at].name, v[i].name)) sum += v[i].size;
    return sum;
}

/* The most one item adds to the result: its path and name, escaped, and its other fields. */
#define LIB_ITEM_ROOM (16u * 1024u)

/* 1 when the whole walk ends now: a limit of the scan (time, items, the result's size), a cancel or
 * a lost source. The entries budgets end only part of it (over). */
static int stop_now(scan_t *s) {
    if (s->stopped || s->fail) return 1;
    if (s->pr->cancel) return 1;
    if (time(NULL) > s->deadline) s->stopped = "time";
    else if (s->nitems >= s->lim.items_max) s->stopped = "items";
    /* #1096: a full result failed the whole scan (nothing written); it ends the walk instead, with
     * room left for one more item of the longest kind */
    else if (s->items.len + LIB_ITEM_ROOM > LIB_RESULT_MAX) s->stopped = "items";
    return s->stopped != NULL;
}

/* stop_now, or the current root or top folder used its entries with more left to read (read_dir
 * says so: #1096, entries are counted per root, so a busy /data never leaves the PS5's other drives
 * unscanned, and per top folder, so one huge folder never leaves the rest of its root unscanned). */
static int over(scan_t *s) {
    return stop_now(s) || s->root_full || s->top_full;
}

/* ---- reading ---- */

typedef struct {
    xfs_t *fs;
    void *fh;
    size_t chunk;
    int err; /* the source's own error on a read (0: none, or the file just ended early) */
} rd_t;

/* The source went away under a file (the share dropped, timed out, lost its session): the scan
 * is abandoned as it is when a folder cannot be listed for that reason, and the last result kept.
 * It was not: every package after the drop failed to open, was passed over as "not a package",
 * and the scan was written as complete with those games gone. One file that cannot be read on a
 * source that still answers (no access, a bad block) is passed over as before. */
static void note_lost(scan_t *s, int rc) {
    if (s->fail) return;
    if (rc == XE_DISCONNECTED || rc == XE_TIMEOUT || rc == XE_UNREACHABLE || rc == XE_AUTH) s->fail = rc;
}

static int rd_exact(void *ctx, uint64_t off, void *buf, size_t len) {
    rd_t *r = ctx;
    size_t got = 0;
    while (got < len) {
        size_t want = len - got;
        long long k;
        if (want > r->chunk) want = r->chunk;
        k = r->fs->ops->pread(r->fs, r->fh, (uint8_t *)buf + got, want, off + got);
        if (k < 0) r->err = (int)k;
        if (k <= 0) return -1;
        got += (size_t)k;
    }
    return 0;
}

static size_t chunk_of(xfs_t *fs) {
    size_t c = fs->ops->chunk ? fs->ops->chunk(fs) : 0;
    return c ? c : COPY_CHUNK_MAX;
}

/* The whole of a small file (at most `max` bytes) into a heap buffer. `*err` (may be NULL) gets
 * the source's error when that is why there is none. */
static uint8_t *read_small(xfs_t *fs, const char *path, size_t max, size_t *len, int *err) {
    xstat_t st;
    rd_t r;
    uint8_t *b;
    int rc;
    if (err) *err = 0;
    if ((rc = fs->ops->stat(fs, path, &st)) != 0) {
        if (err) *err = rc;
        return NULL;
    }
    if (st.kind != XK_FILE || st.size == 0 || st.size > max) return NULL;
    b = malloc((size_t)st.size + 1);
    if (!b) return NULL;
    r.fs = fs;
    r.chunk = chunk_of(fs);
    r.err = 0;
    if ((rc = fs->ops->open_read(fs, path, &r.fh)) != 0) {
        if (err) *err = rc;
        free(b);
        return NULL;
    }
    if (rd_exact(&r, 0, b, (size_t)st.size) != 0) {
        if (err) *err = r.err;
        fs->ops->close(fs, r.fh);
        free(b);
        return NULL;
    }
    fs->ops->close(fs, r.fh);
    b[st.size] = 0;
    *len = (size_t)st.size;
    return b;
}

/* ---- covers ---- */

static int write_file(const char *path, const uint8_t *b, size_t n) {
    char tmp[SMBP_PATH_MAX + 16];
    int fd;
    size_t off = 0;
    if (snprintf(tmp, sizeof tmp, "%s.tmp", path) >= (int)sizeof tmp) return -1;
    fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0666);
    if (fd < 0) return -1;
    while (off < n) {
        ssize_t w = write(fd, b + off, n - off);
        if (w <= 0) {
            close(fd);
            unlink(tmp);
            return -1;
        }
        off += (size_t)w;
    }
    if (close(fd) != 0 || rename(tmp, path) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

/* Saves a PNG as this scan's next cover; its file name into `name` ("" when it was not kept). */
static void keep_icon(scan_t *s, const uint8_t *png, size_t n, char *name, size_t cap) {
    static const uint8_t sig[8] = { 0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n' };
    char path[SMBP_PATH_MAX];
    name[0] = '\0';
    if (n < 8 || memcmp(png, sig, 8) != 0) return;
    if (n > LIB_ICON_MAX || s->icon_bytes + n > s->lim.icon_budget) {
        s->icon_skipped++;
        return;
    }
    snprintf(name, cap, "%s-%s-%u.png", s->source, s->stamp, s->nitems);
    if (snprintf(path, sizeof path, "%s/icons/%s", s->out_dir, name) >= (int)sizeof path || write_file(path, png, n) != 0) {
        name[0] = '\0';
        return;
    }
    s->icon_bytes += n;
}

/* ---- items ---- */

/* `meta` (images only, else NULL): "read" when the image's own param file named it, else why not
 * (smbd_image.h: "img_compressed", ...); `mtime` goes with it, the cache's key with the size. */
static void put_item(scan_t *s, const char *kind, const char *path, const char *name, const pkg_info_t *p,
                     uint64_t size, const char *icon, int backport, const char *meta, uint64_t mtime) {
    sj_buf_t *b = &s->items;
    if (s->nitems) sj_raw(b, ",");
    sj_raw(b, "{");
    sj_kv_str(b, 0, "kind", kind);
    sj_kv_str(b, 1, "path", path);
    sj_kv_str(b, 1, "name", name);
    sj_kv_str(b, 1, "title", p->title);
    sj_kv_str(b, 1, "title_id", p->title_id);
    sj_kv_str(b, 1, "content_id", p->content_id);
    sj_kv_str(b, 1, "version", p->app_ver);
    sj_kv_str(b, 1, "category", p->category);
    sj_kv_str(b, 1, "type", p->category[0] ? pkg_info_kind(p) : "game");
    sj_kv_str(b, 1, "platform", p->platform);
    sj_kv_str(b, 1, "fw", p->fw);
    sj_kv_str(b, 1, "sdk", p->sdk);
    sj_fmt(b, ",\"backport\":%s,\"fake\":%s,\"size\":%llu", backport ? "true" : "false", p->fake ? "true" : "false",
           (unsigned long long)size);
    sj_kv_str(b, 1, "icon", icon);
    if (meta) {
        sj_kv_str(b, 1, "meta", meta);
        sj_fmt(b, ",\"mtime\":%llu,\"reader\":%u", (unsigned long long)mtime, (unsigned)IMG_READER_VERSION);
    }
    sj_raw(b, "}");
    s->nitems++;
    s->pr->files_total = s->nitems;
}

static void add_pkg(scan_t *s, const char *path, const char *name, uint64_t size) {
    pkg_info_t *p = calloc(1, sizeof *p);
    rd_t r;
    char icon[96] = "";
    const char *why;
    int rc;
    if (!p) return;
    r.fs = s->fs;
    r.chunk = chunk_of(s->fs);
    r.err = 0;
    if ((rc = s->fs->ops->open_read(s->fs, path, &r.fh)) != 0) {
        note_lost(s, rc);
        /* #1096: a package the share lists but will not open (no access, held by another program)
         * was left out without a word; the log now says which and why. */
        if (!s->fail && s->pkg_bad++ < 20) smbd_log("library: %s: not listed (open: %s)", path, smbp_err_token(rc));
        free(p);
        return;
    }
    why = pkg_info_read(rd_exact, &r, size, p);
    note_lost(s, r.err);
    if (s->fail) {
        s->fs->ops->close(s->fs, r.fh); /* the source is gone: nothing is said about this file */
    } else if (why == NULL) {
        /* #1096: one game's 246 add-on packs, each with its own cover, used the whole budget and
         * the games after them had none; add-ons get a share of it, the rest stays for games */
        int addon = strcmp(pkg_info_kind(p), "dlc") == 0;
        uint64_t addon_cap = s->lim.icon_budget / LIB_ICON_ADDON_SHARE;
        if (p->icon_len && addon && s->addon_icon_bytes + p->icon_len > addon_cap) {
            s->icon_skipped++;
        } else if (p->icon_len && p->icon_len <= LIB_ICON_MAX && s->icon_bytes + p->icon_len <= s->lim.icon_budget) {
            uint8_t *png = malloc(p->icon_len);
            if (png && rd_exact(&r, p->icon_off, png, p->icon_len) == 0) keep_icon(s, png, p->icon_len, icon, sizeof icon);
            if (addon && icon[0]) s->addon_icon_bytes += p->icon_len;
            free(png);
        } else if (p->icon_len) {
            s->icon_skipped++;
        }
        note_lost(s, r.err); /* gone while the cover was read: the scan ends at the next look */
        s->fs->ops->close(s->fs, r.fh);
        put_item(s, "pkg", path, name, p, size, icon, 0, NULL, 0);
    } else {
        /* #1096: an unknown start is logged by its first bytes, so a report shows what the file is */
        uint8_t head[8];
        char hex[sizeof head * 2 + 1] = "";
        if (s->pkg_bad < 20 && strcmp(why, "pkg_not_pkg") == 0 && size >= sizeof head && rd_exact(&r, 0, head, sizeof head) == 0) {
            size_t k;
            for (k = 0; k < sizeof head; k++) snprintf(hex + k * 2, 3, "%02x", head[k]);
        }
        note_lost(s, r.err); /* gone while those were read: with this file the last one, nothing else would say so */
        s->fs->ops->close(s->fs, r.fh); /* not a package (a split part, something else named .pkg) */
        /* said in the log (the first few: a folder of split parts is not worth a line each) */
        if (s->pkg_bad++ < 20) {
            if (hex[0]) smbd_log("library: %s: not listed (%s, starts %s)", path, why, hex);
            else smbd_log("library: %s: not listed (%s, %llu bytes)", path, why, (unsigned long long)size);
        }
    }
    free(p);
}

/* ---- the image cache (#963) ---- */

/* The end of the JSON object or array starting at s[i], strings and their escapes skipped; n when
 * it does not end. */
static size_t value_end(const char *s, size_t n, size_t i) {
    int depth = 0, in_str = 0;
    for (; i < n; i++) {
        char c = s[i];
        if (in_str) {
            if (c == '\\') i++;
            else if (c == '"') in_str = 0;
            continue;
        }
        if (c == '"') {
            in_str = 1;
        } else if (c == '{' || c == '[') {
            depth++;
        } else if (c == '}' || c == ']') {
            if (--depth == 0) return i + 1;
        }
    }
    return n;
}

static void free_cache(scan_t *s) {
    size_t i;
    for (i = 0; i < s->ncache; i++) {
        free(s->cache[i].path);
        free(s->cache[i].obj);
    }
    free(s->cache);
    s->cache = NULL;
    s->ncache = 0;
}

/* 1 when a cached item names a cover. A read image without one is read again: its cover may
 * have been left out for a reason that passes (a read that failed, the scan's cover budget used
 * up, the old scan's file gone), and kept from the cache it would stay without one for good. */
static int cached_icon(const char *o, size_t len) {
    char icon[96];
    return sj_str(o, len, "icon", icon, sizeof icon) == 1 && icon[0];
}

/* 1 when a cached refusal came from this image reader (IMG_READER_VERSION). A newer reader may
 * read what an older one refused (a layout it now takes): such an image is read once more, and the
 * answer is kept under the new version. A read image is kept whatever reader read it. */
static int cached_by_this_reader(const char *o, size_t len) {
    uint64_t v = 0;
    return sj_u64(o, len, "reader", &v) == 1 && v == IMG_READER_VERSION;
}

/* The images of this source's last result a rescan may take as they are: read ("read") with
 * its cover, or refused for good (any cause but a failed read or memory) by this reader, with a
 * size and an mtime. */
static void load_cache(scan_t *s) {
    char *path = malloc(SMBP_PATH_MAX + 64), *buf = NULL, *ipath = NULL, *tok = NULL;
    FILE *f = NULL;
    size_t n = 0, cap = 0, i;
    const char *items;
    if (!path) return;
    snprintf(path, SMBP_PATH_MAX + 64, "%s/%s.json", s->out_dir, s->source);
    f = fopen(path, "rb");
    if (!f) goto out;
    buf = malloc(LIB_RESULT_MAX + 4096 + 1);
    ipath = malloc(SMBP_PATH_MAX);
    tok = malloc(64);
    if (!buf || !ipath || !tok) goto out;
    n = fread(buf, 1, LIB_RESULT_MAX + 4096, f);
    buf[n] = '\0';
    items = strstr(buf, "\"items\":[");
    if (!items) goto out;
    for (i = (size_t)(items - buf) + 9; i < n && buf[i] != ']';) {
        size_t end, len;
        uint64_t size = 0, mtime = 0;
        const char *o = buf + i;
        if (buf[i] != '{') {
            i++;
            continue;
        }
        end = value_end(buf, n, i);
        if (end >= n) break;
        len = end - i;
        if (sj_str(o, len, "kind", tok, 64) == 1 && !strcmp(tok, "image") && sj_str(o, len, "path", ipath, SMBP_PATH_MAX) == 1 &&
            sj_u64(o, len, "size", &size) == 1 && sj_u64(o, len, "mtime", &mtime) == 1 && mtime &&
            sj_str(o, len, "meta", tok, 64) == 1 && strcmp(tok, "img_read") != 0 && strcmp(tok, "img_no_memory") != 0 &&
            (strcmp(tok, "read") == 0 ? cached_icon(o, len) : cached_by_this_reader(o, len))) {
            cent_t *c;
            if (s->ncache == cap) {
                size_t nc = cap ? cap * 2 : 64;
                cent_t *nv = realloc(s->cache, nc * sizeof *nv);
                if (!nv) break;
                s->cache = nv;
                cap = nc;
            }
            c = &s->cache[s->ncache];
            c->path = strdup(ipath);
            c->obj = malloc(len + 1);
            if (!c->path || !c->obj) {
                free(c->path);
                free(c->obj);
                break;
            }
            memcpy(c->obj, o, len);
            c->obj[len] = '\0';
            c->size = size;
            c->mtime = mtime;
            s->ncache++;
        }
        i = end;
    }
out:
    if (f) fclose(f);
    free(buf);
    free(ipath);
    free(tok);
    free(path);
}

static const cent_t *cache_find(const scan_t *s, const char *path, uint64_t size, uint64_t mtime) {
    size_t i;
    if (!mtime) return NULL;
    for (i = 0; i < s->ncache; i++)
        if (s->cache[i].size == size && s->cache[i].mtime == mtime && !strcmp(s->cache[i].path, path)) return &s->cache[i];
    return NULL;
}

/* A cached item back into p, its cover copied under this scan's name (the old scan's covers go
 * once the new result is written); its "meta" into meta. */
/* 0, or -1 (p zeroed) when a text does not come back into its field: put_item writes each byte
 * that is not UTF-8 as � (three bytes back), so a long Latin-1 title or such a category
 * no longer fits, and from the cache it would come back empty. That image is read again. */
static int from_cache(scan_t *s, const cent_t *c, pkg_info_t *p, char *icon, size_t icon_cap, char *meta, size_t meta_cap) {
    size_t n = strlen(c->obj), il = 0;
    char old[96];
    int fake = 0, bad = 0;
    bad |= sj_str(c->obj, n, "title", p->title, sizeof p->title) < 0;
    bad |= sj_str(c->obj, n, "title_id", p->title_id, sizeof p->title_id) < 0;
    bad |= sj_str(c->obj, n, "content_id", p->content_id, sizeof p->content_id) < 0;
    bad |= sj_str(c->obj, n, "version", p->app_ver, sizeof p->app_ver) < 0;
    bad |= sj_str(c->obj, n, "category", p->category, sizeof p->category) < 0;
    bad |= sj_str(c->obj, n, "platform", p->platform, sizeof p->platform) < 0;
    bad |= sj_str(c->obj, n, "fw", p->fw, sizeof p->fw) < 0;
    bad |= sj_str(c->obj, n, "sdk", p->sdk, sizeof p->sdk) < 0;
    if (bad) {
        memset(p, 0, sizeof *p);
        return -1;
    }
    if (sj_bool(c->obj, n, "fake", &fake) == 1) p->fake = fake;
    if (sj_str(c->obj, n, "meta", meta, meta_cap) != 1) snprintf(meta, meta_cap, "img_unknown");
    icon[0] = '\0';
    if (sj_str(c->obj, n, "icon", old, sizeof old) == 1 && old[0] && !strchr(old, '/') && s->icon_bytes < s->lim.icon_budget) {
        char *ip = malloc(SMBP_PATH_MAX);
        uint8_t *png = NULL;
        xfs_t lfs;
        if (ip && snprintf(ip, SMBP_PATH_MAX, "%s/icons/%s", s->out_dir, old) < (int)SMBP_PATH_MAX) {
            localfs_init(&lfs);
            png = read_small(&lfs, ip, LIB_ICON_MAX, &il, NULL);
        }
        if (png) keep_icon(s, png, il, icon, icon_cap);
        free(png);
        free(ip);
    }
    return 0;
}

/* A disk image: named by its own sce_sys/param.json (smbd_image.h), from the last scan while its
 * size and mtime have not changed; one that cannot be read keeps the title id in its file name,
 * and says why ("meta") here and in the daemon's log. */
/* An archive: listed by its name and size (what is inside is read when it is opened). */
static void add_archive(scan_t *s, const char *path, const char *name, uint64_t size) {
    pkg_info_t *p = calloc(1, sizeof *p);
    if (!p) return;
    put_item(s, "archive", path, name, p, size, "", 0, NULL, 0);
    free(p);
}

static void add_image(scan_t *s, const char *path, const char *name, uint64_t size, uint64_t mtime) {
    pkg_info_t *p = calloc(1, sizeof *p);
    char icon[96] = "", meta[32] = "read";
    const cent_t *c = cache_find(s, path, size, mtime);
    if (!p) return;
    if (c && from_cache(s, c, p, icon, sizeof icon, meta, sizeof meta) == 0) {
        s->img_cached++;
    } else {
        img_meta_t *m = calloc(1, sizeof *m);
        const char *why = "img_no_memory";
        rd_t r;
        int rc = 0;
        r.fs = s->fs;
        r.chunk = chunk_of(s->fs);
        r.err = 0;
        if (m && (rc = s->fs->ops->open_read(s->fs, path, &r.fh)) == 0) {
            uint64_t left = s->lim.icon_budget > s->icon_bytes ? s->lim.icon_budget - s->icon_bytes : 0;
            why = img_meta_read(rd_exact, &r, size, left < LIB_ICON_MAX ? (size_t)left : LIB_ICON_MAX, m);
            s->fs->ops->close(s->fs, r.fh);
            note_lost(s, r.err);
        } else if (m) {
            why = "img_read";
            note_lost(s, rc);
        }
        if (!why) {
            *p = m->info;
            if (m->icon) keep_icon(s, m->icon, m->icon_len, icon, sizeof icon);
            s->img_read++;
        } else {
            snprintf(meta, sizeof meta, "%s", why);
            s->img_unread++;
            smbd_log("library: %s: title not read (%s)", path, why);
        }
        if (m) img_meta_free(m);
        free(m);
    }
    /* What the image did not say: the title id in its name, the platform from that. */
    if (!p->title_id[0]) lib_title_id_in(name, p->title_id);
    if (!p->platform[0]) {
        if (strncmp(p->title_id, "PPSA", 4) == 0) memcpy(p->platform, "ps5", 4);
        else if (strncmp(p->title_id, "CUSA", 4) == 0) memcpy(p->platform, "ps4", 4);
    }
    put_item(s, "image", path, name, p, size, icon, 0, meta, mtime);
    free(p);
}

/* 1 when the param file says save data: PARAM.SFO CATEGORY "sd" (a save, and a save tool's export
 * of one, keeps sce_sys/param.sfo and icon0.png like a PS4 dump). */
static int is_save_data(const pkg_info_t *p) {
    return (p->category[0] == 's' || p->category[0] == 'S') && (p->category[1] == 'd' || p->category[1] == 'D') &&
           !p->category[2];
}

/* `path` is a folder dump when it holds sce_sys/param.json or param.sfo: listed, 1. 0 when not;
 * 2 when its param file says save data (#1096: not a game, not listed, not walked into).
 * `backport`: it also holds a fakelib/ folder (a backported copy). */
static int try_dump(scan_t *s, const char *path, int backport) {
    char *f = malloc(SMBP_PATH_MAX), *meta_path = malloc(SMBP_PATH_MAX);
    pkg_info_t *p = calloc(1, sizeof *p);
    uint8_t *meta = NULL;
    size_t n = 0;
    int is_json = 1, found = 0, err = 0;
    if (!f || !p || !meta_path) goto out;
    if (smbp_join(path, "sce_sys/param.json", meta_path, SMBP_PATH_MAX) != 0) goto out;
    meta = read_small(s->fs, meta_path, PKG_INFO_MAX_META, &n, &err);
    note_lost(s, err);
    if (!meta && !s->fail) {
        is_json = 0;
        if (smbp_join(path, "sce_sys/param.sfo", meta_path, SMBP_PATH_MAX) != 0) goto out;
        meta = read_small(s->fs, meta_path, PKG_INFO_MAX_META, &n, &err);
        note_lost(s, err);
    }
    if (!meta) goto out;
    pkg_info_from_meta(meta, n, is_json, p);
    free(meta);
    meta = NULL;
    if (is_save_data(p)) {
        if (s->saves++ < 20) smbd_log("library: %s: save data, not a game; not listed", path);
        found = 2;
        goto out;
    }
    /* #1096: a dump whose param file named no title id (an extractor's "app/CUSA16746") still is
     * that game by its folder's name, as an image is by its file name: without it, it was a card
     * of its own beside the same game's packages instead of one game with them. */
    if (!p->title_id[0] && path[0] && lib_title_id_in(smbp_base(path), p->title_id) && !p->platform[0]) {
        if (strncmp(p->title_id, "PPSA", 4) == 0) memcpy(p->platform, "ps5", 4);
        else if (strncmp(p->title_id, "CUSA", 4) == 0) memcpy(p->platform, "ps4", 4);
    }
    {
        char icon[96] = "";
        size_t il = 0;
        uint8_t *png = NULL;
        if (smbp_join(path, "sce_sys/icon0.png", f, SMBP_PATH_MAX) == 0 && s->icon_bytes < s->lim.icon_budget)
            png = read_small(s->fs, f, LIB_ICON_MAX, &il, &err);
        note_lost(s, err);
        if (png) keep_icon(s, png, il, icon, sizeof icon);
        free(png);
        put_item(s, "folder", path, path[0] ? smbp_base(path) : "", p, 0, icon, backport, NULL, 0);
    }
    found = 1;
out:
    free(meta);
    free(f);
    free(meta_path);
    free(p);
    return found;
}

/* ---- the walk ---- */

static void free_ents(lent_t *v, size_t n) {
    size_t i;
    for (i = 0; i < n; i++) free(v[i].name);
    free(v);
}

static int read_dir(scan_t *s, const char *path, lent_t **out, size_t *count) {
    void *d = NULL;
    lent_t *v = NULL;
    size_t n = 0, cap = 0;
    char *name = malloc(SMBP_NAME_MAX);
    xstat_t st;
    int rc;
    if (!name) return XE_NOMEM;
    rc = s->fs->ops->opendir(s->fs, path, &d);
    if (rc != 0) {
        free(name);
        return rc;
    }
    while ((rc = s->fs->ops->readdir(s->fs, d, name, SMBP_NAME_MAX, &st)) > 0 || rc == XE_BAD_NAME) {
        if (rc == XE_BAD_NAME) continue; /* a name too long to hold is no game folder the scan can use */
        if (n >= LIB_DIR_ENTRIES_MAX) {
            /* One folder holds more than a scan reads: the result is partial, and says so. The
             * walk goes on (#1096: a folder of tens of thousands of files ended the whole scan).
             * Inside a top folder, that folder's walk decides (walk_top: no game in it, no gap). */
            if (s->top) s->top_cut = 1;
            else if (!s->partial) s->partial = "entries";
            smbd_log("library: %s: over %u entries; the rest of this folder is not looked into", path,
                     (unsigned)LIB_DIR_ENTRIES_MAX);
            break;
        }
        /* an entry past a budget: what is left of this folder is not read, and the walk says so */
        if (s->top && s->entries - s->top_base >= s->top_share) {
            s->top_full = 1;
            break;
        }
        if (s->entries - s->root_base >= s->lim.entries_max) {
            s->root_full = 1;
            break;
        }
        if (s->pr->cancel) break;
        s->entries++;
        s->pr->files_done = s->entries;
        if (n == cap) {
            size_t nc = cap ? cap * 2 : 64;
            lent_t *nv = realloc(v, nc * sizeof *nv);
            if (!nv) {
                rc = XE_NOMEM;
                break;
            }
            v = nv;
            cap = nc;
        }
        v[n].name = strdup(name);
        if (!v[n].name) {
            rc = XE_NOMEM;
            break;
        }
        v[n].kind = st.kind;
        v[n].size = st.size;
        v[n].mtime = st.mtime;
        n++;
    }
    s->fs->ops->closedir(s->fs, d);
    free(name);
    if (rc < 0) {
        free_ents(v, n);
        return rc;
    }
    *out = v;
    *count = n;
    return 0;
}

/* 1 when `full` is one of the '\n'-separated folders of `skip` (exactly: a folder below one is never
 * reached). #1096: a list, so the console scan also passes over <ext drive>/user, where the console
 * keeps its installed games (an installed game's app.pkg was listed as a second copy). */
static int skipped(const char *skip, const char *full) {
    size_t fl = strlen(full);
    const char *at = skip;
    while (at && *at) {
        const char *nl = strchr(at, '\n');
        size_t l = nl ? (size_t)(nl - at) : strlen(at);
        if (l == fl && strncmp(at, full, l) == 0) return 1;
        if (!nl) break;
        at = nl + 1;
    }
    return 0;
}

/* 1 when the walk goes into folder `e` (its path `full`) of a folder `depth` down. */
static int walked_into(const scan_t *s, const lent_t *e, const char *full, unsigned depth) {
    if (e->kind != XK_DIR || e->name[0] == '.' || skip_folder(e->name) || strcmp(e->name, "sce_sys") == 0) return 0;
    if (skipped(s->skip, full)) return 0;
    return depth + 1 <= s->lim.depth_max;
}

static void walk(scan_t *s, const char *path, unsigned depth);

/* #1096: a folder at the top of a root (`left` of them still to walk, this one too) walks on its
 * own share of what the root has left: an even part, and what an earlier folder did not use goes
 * to the later ones. A console's /data held emulator and add-on folders of tens of thousands of
 * files, which used the whole root and left "some games may be missing" on every scan. A folder
 * that runs out of its share having held no game (no package, dump, image or archive) is passed
 * over with a line in the log, and the result stays complete; one that held a game is part read,
 * the result "entries", as before. */
static void walk_top(scan_t *s, const char *path, unsigned left) {
    unsigned used = s->entries - s->root_base, items = s->nitems;
    unsigned room = s->lim.entries_max > used ? s->lim.entries_max - used : 0;
    unsigned share = room / (left ? left : 1);
    if (!share) {
        s->root_full = 1; /* nothing left for it: the root is part read */
        return;
    }
    s->top = 1;
    s->top_base = s->entries;
    s->top_share = share;
    s->top_full = s->top_cut = 0;
    walk(s, path, 1);
    s->top = 0;
    if ((s->top_full || s->top_cut) && !s->fail && !s->pr->cancel) {
        if (s->nitems > items) {
            if (!s->partial) s->partial = "entries";
            smbd_log("library: %s: stopped at its limit (entries): %u entries; the rest of it not looked into", path,
                     s->entries - s->top_base);
        } else {
            smbd_log("library: %s: no games in its first %u entries; the rest of it passed over", path,
                     s->entries - s->top_base);
        }
    }
    s->top_full = s->top_cut = 0;
}

static void walk(scan_t *s, const char *path, unsigned depth) {
    lent_t *v = NULL;
    size_t n = 0, i;
    char *full;
    unsigned left = 0;
    int rc, dump = 0;
    if (over(s)) return;
    snprintf(s->pr->current, sizeof s->pr->current, "%s", path);
    rc = read_dir(s, path, &v, &n);
    if (rc != 0) {
        /* The source itself went away (the share dropped, timed out, lost its session) or the
         * root cannot be read at all: the scan is abandoned and the last result kept, rather
         * than a partial listing written as complete. A folder that cannot be read inside an
         * otherwise fine source is passed over. */
        if (rc == XE_DISCONNECTED || rc == XE_TIMEOUT || rc == XE_IO || rc == XE_AUTH || rc == XE_NOMEM ||
            rc == XE_UNREACHABLE || (depth == 0 && (rc == XE_ACCESS || rc == XE_NOT_FOUND)))
            s->fail = rc;
        /* #1096: said in the log, so a game folder the share will not list is not just missing */
        else if (s->dir_bad++ < 20)
            smbd_log("library: %s: not looked into (%s)", path, smbp_err_token(rc));
        return;
    }
    for (i = 0; i < n; i++)
        if (v[i].kind == XK_DIR && strcmp(v[i].name, "sce_sys") == 0) break;
    if (i < n) {
        size_t j;
        int fakelib = 0;
        for (j = 0; j < n && !fakelib; j++) fakelib = v[j].kind == XK_DIR && strcmp(v[j].name, "fakelib") == 0;
        dump = try_dump(s, path, fakelib);
    }
    if (dump == 2) {
        /* save data (#1096): its folders are the save's too, nothing in it is listed */
        free_ents(v, n);
        return;
    }
    full = malloc(SMBP_PATH_MAX);
    /* The files first: they are listed already, and a folder before them that used the rest of a
     * budget would leave them out (#1096). A dump's own folders are its game data and are not
     * walked, but a package or an image kept beside its sce_sys/ is listed (#1001): a backport
     * folder holds the files laid over the game (sce_sys/, fakelib/) and, often, the backported
     * update package next to them. */
    for (i = 0; full && i < n && !stop_now(s); i++) {
        const lent_t *e = &v[i];
        if (e->name[0] == '.' || e->kind == XK_DIR) continue; /* hidden, and macOS "._x" metadata */
        if (smbp_join(path, e->name, full, SMBP_PATH_MAX) != 0) continue;
        if (e->kind == XK_FILE) {
            if (ends_with_ci(e->name, ".pkg")) add_pkg(s, full, e->name, e->size);
            else if (is_image(e->name)) add_image(s, full, e->name, e->size, e->mtime);
            else if (smbd_lib_is_archive(e->name)) add_archive(s, full, e->name, archive_size(v, n, i));
        } else if (!dump && s->odd++ < 20) {
            /* a link the server reports as one instead of resolving it: not followed */
            smbd_log("library: %s: not looked into (a link or special file)", full);
        }
    }
    if (dump) {
        free(full);
        free_ents(v, n);
        return;
    }
    if (depth == 0)
        for (i = 0; full && i < n; i++)
            if (smbp_join(path, v[i].name, full, SMBP_PATH_MAX) == 0 && walked_into(s, &v[i], full, depth)) left++;
    for (i = 0; full && i < n && !over(s); i++) {
        const lent_t *e = &v[i];
        if (e->kind != XK_DIR || e->name[0] == '.') continue;
        if (smbp_join(path, e->name, full, SMBP_PATH_MAX) != 0) continue;
        if (!walked_into(s, e, full, depth)) {
            /* passed over for its depth alone: said once */
            if (!skip_folder(e->name) && strcmp(e->name, "sce_sys") != 0 && !skipped(s->skip, full) &&
                !s->deep++)
                smbd_log("library: %s: too deep, not looked into (and any other this deep)", full);
            continue;
        }
        if (depth == 0) walk_top(s, full, left--);
        else walk(s, full, depth + 1);
    }
    free(full);
    free_ents(v, n);
}

/* ---- the result ---- */

/* Removes this source's covers: those of other scans (ours = 0: the new result does not name them),
 * or this scan's own (ours = 1: nothing was written). */
static void drop_icons(const char *out_dir, const char *source, const char *stamp, int ours) {
    char dir[SMBP_PATH_MAX], keep[64], mine[48], *p;
    DIR *d;
    struct dirent *e;
    snprintf(dir, sizeof dir, "%s/icons", out_dir);
    snprintf(mine, sizeof mine, "%s-", source);
    snprintf(keep, sizeof keep, "%s-%s-", source, stamp);
    d = opendir(dir);
    if (!d) return;
    p = malloc(SMBP_PATH_MAX);
    while (p && (e = readdir(d)) != NULL) {
        if (strncmp(e->d_name, mine, strlen(mine)) != 0 || (strncmp(e->d_name, keep, strlen(keep)) == 0) != ours) continue;
        /* "<source>-<stamp>-<n>.png": another source whose id starts with ours has a different shape */
        if (!strchr(e->d_name + strlen(mine), '-')) continue;
        if (snprintf(p, SMBP_PATH_MAX, "%s/%s", dir, e->d_name) < (int)SMBP_PATH_MAX) unlink(p);
    }
    free(p);
    closedir(d);
}

int lib_scan(xfs_t *fs, const char *source, const char *roots, const char *skip_prefix, const char *out_dir,
             const lib_limits_t *lim, copy_progress_t *pr) {
    scan_t *s;
    char *root, *path;
    const char *at;
    sj_buf_t out;
    static unsigned counter;
    int rc = 0;
    if (!lib_source_ok(source) || !roots || !out_dir) return XE_BAD_REQUEST;
    s = calloc(1, sizeof *s);
    root = malloc(SMBP_PATH_MAX);
    path = malloc(SMBP_PATH_MAX + 64);
    if (!s || !root || !path) {
        free(s);
        free(root);
        free(path);
        return XE_NOMEM;
    }
    s->fs = fs;
    s->pr = pr;
    s->source = source;
    s->out_dir = out_dir;
    s->skip = skip_prefix;
    s->lim.depth_max = lim && lim->depth_max ? lim->depth_max : LIB_DEPTH_MAX;
    s->lim.entries_max = lim && lim->entries_max ? lim->entries_max : LIB_ENTRIES_MAX;
    s->lim.items_max = lim && lim->items_max ? lim->items_max : LIB_ITEMS_MAX;
    s->lim.time_max_s = lim && lim->time_max_s ? lim->time_max_s : LIB_TIME_MAX_S;
    s->lim.icon_budget = lim && lim->icon_budget ? lim->icon_budget : LIB_ICON_BUDGET;
    s->deadline = time(NULL) + s->lim.time_max_s;
    snprintf(s->stamp, sizeof s->stamp, "%lx%x", (unsigned long)time(NULL), ++counter & 0xfff);
    sj_init(&s->items, LIB_RESULT_MAX);
    (void)mkdir(out_dir, 0777);
    snprintf(path, SMBP_PATH_MAX + 64, "%s/icons", out_dir);
    (void)mkdir(path, 0777);
    load_cache(s);
    pr->scanning = 1;
    /* Every root once, the first always: "" alone (a share saved without a start folder) is the
     * share's top and must be walked too, which a `while (*at)` loop never did. */
    for (at = roots;;) {
        const char *nl = strchr(at, '\n');
        size_t l = nl ? (size_t)(nl - at) : strlen(at);
        xstat_t st;
        if (l < SMBP_PATH_MAX) {
            memcpy(root, at, l);
            root[l] = '\0';
            /* "" is a share's top; a console root must be there and be a folder */
            if (!root[0] || (fs->ops->stat(fs, root, &st) == 0 && st.kind == XK_DIR)) {
                s->root_base = s->entries;
                walk(s, root, 0);
                if (s->root_full) {
                    s->root_full = 0;
                    if (!s->partial) s->partial = "entries";
                    smbd_log("library: %s: %s: stopped at its limit (entries): %u entries; its later folders not looked into",
                             source, root[0] ? root : "/", s->entries - s->root_base);
                }
                s->root_base = s->entries; /* the next root starts with its own budget */
            }
        }
        at += l;
        if (*at != '\n' || at[1] == '\0' || over(s)) break;
        at++;
    }
    pr->scanning = 0;
    free_cache(s);
    /* Folders left unread for their depth: the walk went on, but the result is not whole. */
    if (s->deep && !s->stopped) s->stopped = "depth";
    if (s->deep || s->pkg_bad)
        smbd_log("library: %s: %u folders too deep, %u packages not read", source, s->deep, s->pkg_bad);
    if (s->saves) smbd_log("library: %s: %u save data folders passed over", source, s->saves);
    /* #1096: a walk ended by a limit said nothing, so the games after it were just missing */
    if (s->stopped && strcmp(s->stopped, "depth") != 0)
        smbd_log("library: %s: stopped at its limit (%s): %u items, %u entries; later folders not looked into", source,
                 s->stopped, s->nitems, s->entries);
    if (s->dir_bad || s->odd)
        smbd_log("library: %s: %u folders could not be listed, %u links or special files passed over", source, s->dir_bad,
                 s->odd);
    if (s->icon_skipped) smbd_log("library: %s: %u covers not kept (over the scan's budget or too big)", source, s->icon_skipped);
    /* part of a root or a folder was not read: the result says it is not whole */
    if (!s->stopped && s->partial) s->stopped = s->partial;
    if (s->img_read + s->img_cached + s->img_unread)
        smbd_log("library: %s: %u images, %u read, %u from the last scan, %u not read", source,
                 s->img_read + s->img_cached + s->img_unread, s->img_read, s->img_cached, s->img_unread);
    if (pr->cancel) {
        rc = XE_CANCELLED;
        goto done;
    }
    if (s->fail) {
        rc = s->fail; /* abandoned: nothing written, the old result and its covers stay */
        goto done;
    }
    sj_init(&out, LIB_RESULT_MAX + 4096);
    sj_raw(&out, "{");
    sj_kv_str(&out, 0, "source", source);
    sj_fmt(&out, ",\"scanned\":%lld,\"complete\":%s", (long long)time(NULL), s->stopped ? "false" : "true");
    if (s->stopped) sj_kv_str(&out, 1, "stopped", s->stopped);
    else sj_raw(&out, ",\"stopped\":null");
    sj_fmt(&out, ",\"entries\":%u,\"items\":[", s->entries);
    if (s->items.buf) sj_raw(&out, s->items.buf);
    sj_raw(&out, "]}");
    if (out.err || s->items.err || !out.buf) {
        rc = XE_NOMEM;
    } else {
        snprintf(path, SMBP_PATH_MAX + 64, "%s/%s.json", out_dir, source);
        rc = write_file(path, (const uint8_t *)out.buf, out.len) == 0 ? 0 : XE_IO;
    }
    sj_free(&out);
done:
    drop_icons(out_dir, source, s->stamp, rc != 0);
    sj_free(&s->items);
    free(s);
    free(root);
    free(path);
    return rc;
}
