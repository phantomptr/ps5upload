/* Minion's library care: trash and Organize. See include/library_care.h. */
#include "library_care.h"
#include "atomic_file.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

#include "cross_device.h"
#include "leases.h"
#include "path_policy.h"

#define LC_REMOVE_DEPTH 64

static void set_why(char *why, size_t cap, const char *tok) {
    if (why && cap) snprintf(why, cap, "%s", tok);
}

static int join(char *out, size_t cap, const char *a, const char *b) {
    int k = snprintf(out, cap, "%s/%s", a, b);
    return k < 0 || (size_t)k >= cap ? -1 : 0;
}

static void parent_of(const char *path, char *out, size_t cap) {
    xdev_parent_dir(path, out, cap);
}

static const char *base_of(const char *path) {
    const char *s = strrchr(path, '/');
    return s ? s + 1 : path;
}

/* A path the page may name: absolute, no "." or ".." part, no empty part, no tab or line break. */
static int clean_path(const char *p) {
    const char *s;
    if (!p || p[0] != '/' || strlen(p) >= LC_PATH_MAX) return 0;
    if (strpbrk(p, "\t\r\n")) return 0;
    for (s = p; *s;) {
        const char *e;
        size_t l;
        if (*s == '/') {
            s++;
            continue;
        }
        e = strchr(s, '/');
        l = e ? (size_t)(e - s) : strlen(s);
        if ((l == 1 && s[0] == '.') || (l == 2 && s[0] == '.' && s[1] == '.')) return 0;
        s += l;
    }
    return strstr(p, "//") == NULL;
}

/* ---- the console's own drives ---- */

static int l_stat(void *ctx, const char *path, lc_stat_t *st) {
    struct stat s;
    (void)ctx;
    if (lstat(path, &s) != 0) return errno == ENOENT || errno == ENOTDIR ? 1 : -1;
    if (S_ISLNK(s.st_mode)) return -1; /* never followed, never moved */
    st->is_dir = S_ISDIR(s.st_mode) ? 1 : 0;
    st->size = st->is_dir ? 0 : (uint64_t)s.st_size;
    st->mtime = (int64_t)s.st_mtime;
    return 0;
}

static int lstat_dev(const char *p, unsigned long long *out) {
    struct stat s;
    if (lstat(p, &s) != 0) return -1;
    *out = (unsigned long long)s.st_dev;
    return 0;
}

static int stat_dev(const char *p, unsigned long long *out) {
    struct stat s;
    if (stat(p, &s) != 0) return -1;
    *out = (unsigned long long)s.st_dev;
    return 0;
}

static int l_same_dev(void *ctx, const char *from, const char *to_dir) {
    char probe[LC_PATH_MAX + 8];
    (void)ctx;
    /* a name inside to_dir, so the guard compares the source with to_dir itself */
    if (join(probe, sizeof probe, to_dir, ".ps5u-probe") != 0) return 0;
    return xdev_rename_crosses_l(from, probe, lstat_dev, stat_dev) == XDEV_SAME;
}

static int l_rename(void *ctx, const char *from, const char *to) {
    char dir[LC_PATH_MAX];
    struct stat s;
    if (lstat(to, &s) == 0 || errno != ENOENT) return -1; /* never over anything */
    parent_of(to, dir, sizeof dir);
    if (!l_same_dev(ctx, from, dir)) return -1;           /* cross_device.h: checked again here */
    return rename(from, to) == 0 ? 0 : -1;
}

static int l_mkdir(void *ctx, const char *path) {
    struct stat s;
    (void)ctx;
    if (mkdir(path, 0777) == 0) return 0;
    return errno == EEXIST && lstat(path, &s) == 0 && S_ISDIR(s.st_mode) ? 0 : -1;
}

static int l_rmdir(void *ctx, const char *path) {
    (void)ctx;
    return rmdir(path) == 0 ? 0 : -1;
}

static int rm_tree(const char *path, dev_t dev, int depth) {
    struct stat s;
    DIR *d;
    struct dirent *e;
    char *child;
    int rc = 0;
    if (lstat(path, &s) != 0) return errno == ENOENT ? 0 : -1;
    if (s.st_dev != dev) return -1; /* another filesystem mounted inside: never followed */
    if (!S_ISDIR(s.st_mode)) return unlink(path) == 0 ? 0 : -1;
    if (depth > LC_REMOVE_DEPTH) return -1;
    d = opendir(path);
    if (!d) return -1;
    child = malloc(LC_PATH_MAX);
    if (!child) {
        closedir(d);
        return -1;
    }
    while ((e = readdir(d)) != NULL) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (join(child, LC_PATH_MAX, path, e->d_name) != 0 || rm_tree(child, dev, depth + 1) != 0) rc = -1;
    }
    closedir(d);
    free(child);
    if (rc == 0 && rmdir(path) != 0) rc = -1;
    return rc;
}

static int l_remove_tree(void *ctx, const char *path) {
    struct stat s;
    (void)ctx;
    if (lstat(path, &s) != 0) return errno == ENOENT ? 0 : -1;
    return rm_tree(path, s.st_dev, 0);
}

static int l_write_file(void *ctx, const char *path, const char *data, size_t n) {
    char tmp[LC_PATH_MAX + 16];
    int fd, ok;
    (void)ctx;
    if (snprintf(tmp, sizeof tmp, "%s.tmp", path) >= (int)sizeof tmp) return -1;
    fd = state_file_open_fd(tmp, O_WRONLY | O_TRUNC, STATE_FILE_MODE);
    if (fd < 0) return -1;
    ok = write(fd, data, n) == (ssize_t)n;
    if (fsync(fd) != 0) ok = 0;
    if (close(fd) != 0) ok = 0;
    /* same folder: a sibling rename (cross_device.h audit: "dir") */
    if (!ok || rename(tmp, path) != 0) {
        (void)unlink(tmp);
        return -1;
    }
    return 0;
}

static char *l_read_file(void *ctx, const char *path, size_t max, size_t *n) {
    FILE *f;
    char *buf;
    size_t got;
    (void)ctx;
    f = fopen(path, "rb");
    if (!f) return NULL;
    buf = malloc(max + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    got = fread(buf, 1, max, f);
    fclose(f);
    buf[got] = '\0';
    if (n) *n = got;
    return buf;
}

static int l_list(void *ctx, const char *dir, lc_list_cb cb, void *arg) {
    DIR *d;
    struct dirent *e;
    char *p;
    (void)ctx;
    d = opendir(dir);
    if (!d) return -1;
    p = malloc(LC_PATH_MAX);
    if (!p) {
        closedir(d);
        return -1;
    }
    while ((e = readdir(d)) != NULL) {
        struct stat s;
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (join(p, LC_PATH_MAX, dir, e->d_name) != 0 || lstat(p, &s) != 0) continue;
        if (cb(arg, e->d_name, S_ISDIR(s.st_mode) ? 1 : 0) != 0) break;
    }
    free(p);
    closedir(d);
    return 0;
}

const lc_ops_t lc_local_ops = { NULL, l_stat, l_rename, l_mkdir, l_rmdir, l_remove_tree,
                                l_same_dev, l_write_file, l_read_file, l_list };

/* ---- trash ---- */

int lc_drive_of(const char *path, char *out, size_t cap) {
    size_t l = 0;
    if (!path || !clean_path(path)) return -1;
    if (!strncmp(path, "/data/", 6)) l = 5;
    else if ((!strncmp(path, "/mnt/usb", 8) || !strncmp(path, "/mnt/ext", 8)) && path[8] >= '0' && path[8] <= '9') {
        l = 9;
        if (path[l] >= '0' && path[l] <= '9') l++;
        if (path[l] != '/') return -1;
    } else
        return -1;
    if (!path[l + 1] || l + 1 > cap) return -1; /* the drive itself */
    memcpy(out, path, l);
    out[l] = '\0';
    /* nothing inside the trash itself is trashed again */
    if (!strncmp(path + l + 1, LC_TRASH_DIR, sizeof LC_TRASH_DIR - 1) &&
        (path[l + sizeof LC_TRASH_DIR] == '/' || path[l + sizeof LC_TRASH_DIR] == '\0'))
        return -1;
    return 0;
}

static int id_ok(const char *id) {
    size_t i, n = id ? strlen(id) : 0;
    if (!n || n > 40) return 0;
    for (i = 0; i < n; i++)
        if (!((id[i] >= '0' && id[i] <= '9') || (id[i] >= 'a' && id[i] <= 'f') || id[i] == '-')) return 0;
    return 1;
}

static void rand_hex(char out[9]) {
    static const char hex[] = "0123456789abcdef";
    unsigned char b[4];
    size_t i;
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd < 0 || read(fd, b, sizeof b) != (ssize_t)sizeof b) {
        static unsigned n;
        unsigned v = (unsigned)getpid() * 2654435761u + ++n;
        memcpy(b, &v, sizeof b);
    }
    if (fd >= 0) close(fd);
    for (i = 0; i < 4; i++) {
        out[2 * i] = hex[b[i] >> 4];
        out[2 * i + 1] = hex[b[i] & 15];
    }
    out[8] = '\0';
}

static void clean_field(char *dst, size_t cap, const char *src) {
    size_t i = 0;
    for (; src && *src && i + 1 < cap; src++) dst[i++] = (*src == '\t' || *src == '\n' || *src == '\r') ? ' ' : *src;
    dst[i] = '\0';
}

static const lease_owner_t k_owner = { "minion", LEASE_DEVICE_CONSOLE, "", "library-care" };

/* One change lease over `a` (and `b` when given) on the console, for the page (owner "minion" on
 * device "console"). 1 got (*id), 0 refused (*hit), -1 failed. */
static int take_keys(const char *const *keys, int n, const char *label, uint64_t *id, lease_hit_t *hit) {
    lease_req_t r[2];
    int i;
    *id = 0;
    for (i = 0; i < n; i++)
        if (lease_req_fill(&r[i], keys[i], LEASE_CHANGE, 0) != 0) return -1;
    return leases_take(r, n, &k_owner, label, 0, 0, id, hit, NULL, 0, NULL);
}

static int take_change(const char *a, const char *b, const char *label, uint64_t *id, lease_hit_t *hit) {
    char ka[LEASE_KEY_MAX], kb[LEASE_KEY_MAX];
    const char *keys[2] = { ka, kb };
    if (snprintf(ka, sizeof ka, "path:%s", a) >= (int)sizeof ka) return -1;
    if (b && snprintf(kb, sizeof kb, "path:%s", b) >= (int)sizeof kb) return -1;
    return take_keys(keys, b ? 2 : 1, label, id, hit);
}

static void give_back(uint64_t *id) {
    if (*id) (void)leases_release(*id, &k_owner);
    *id = 0;
}

int lc_trash_move(const lc_ops_t *ops, const char *path, const char *by, const char *title, int64_t now,
                  char *id_out, size_t id_cap, char *why, size_t why_cap, char *holder_why, size_t hw_cap) {
    char drive[32], trash[LC_PATH_MAX], entry[LC_PATH_MAX], dest[LC_PATH_MAX], info_path[LC_PATH_MAX];
    char id[40], hex[9], f_by[64], f_title[128], *info = NULL;
    lc_stat_t st;
    uint64_t t = 0;
    lease_hit_t h;
    int rc, k;
    if (lc_drive_of(path, drive, sizeof drive) != 0) {
        set_why(why, why_cap, "not_on_drive");
        return -1;
    }
    rc = ops->stat(ops->ctx, path, &st);
    if (rc != 0) {
        set_why(why, why_cap, rc == 1 ? "missing" : "io");
        return -1;
    }
    rand_hex(hex);
    snprintf(id, sizeof id, "%lld-%s", (long long)now, hex);
    if (join(trash, sizeof trash, drive, LC_TRASH_DIR) != 0 || join(entry, sizeof entry, trash, id) != 0 ||
        join(dest, sizeof dest, entry, base_of(path)) != 0 || join(info_path, sizeof info_path, entry, LC_TRASH_INFO) != 0) {
        set_why(why, why_cap, "bad_path");
        return -1;
    }
    if (ops->mkdir(ops->ctx, trash) != 0 || ops->mkdir(ops->ctx, entry) != 0) {
        set_why(why, why_cap, "io");
        return -1;
    }
    /* never across devices (cross_device.h): the trash is on the item's own drive or nowhere */
    if (!ops->same_dev(ops->ctx, path, entry)) {
        (void)ops->rmdir(ops->ctx, entry);
        set_why(why, why_cap, "cross_device");
        return -1;
    }
    rc = take_change(path, NULL, "Moving to the trash", &t, &h);
    if (rc != 1) {
        (void)ops->rmdir(ops->ctx, entry);
        set_why(why, why_cap, rc == 0 ? "in_use" : "io");
        if (rc == 0 && holder_why && hw_cap) snprintf(holder_why, hw_cap, "%s", h.token ? h.token : "");
        return -1;
    }
    clean_field(f_by, sizeof f_by, by);
    clean_field(f_title, sizeof f_title, title);
    info = malloc(LC_PATH_MAX + 512);
    k = info ? snprintf(info, LC_PATH_MAX + 512, "origin\t%s\nwhen\t%lld\nby\t%s\ntitle\t%s\nsize\t%llu\ndir\t%d\n", path,
                        (long long)now, f_by, f_title, (unsigned long long)st.size, st.is_dir)
             : -1;
    if (k < 0 || ops->write_file(ops->ctx, info_path, info, (size_t)k) != 0) {
        free(info);
        give_back(&t);
        (void)ops->rmdir(ops->ctx, entry);
        set_why(why, why_cap, "io");
        return -1;
    }
    free(info);
    /* the fencing number, just before the rename */
    if (!leases_fence_ok(t)) {
        give_back(&t);
        (void)ops->remove_tree(ops->ctx, entry);
        set_why(why, why_cap, "fence");
        return -1;
    }
    rc = ops->move_to(ops->ctx, path, dest);
    give_back(&t);
    if (rc != 0) {
        (void)ops->remove_tree(ops->ctx, entry);
        set_why(why, why_cap, "io");
        return -1;
    }
    if (id_out && id_cap) snprintf(id_out, id_cap, "%s", id);
    return 0;
}

typedef struct {
    char origin[LC_PATH_MAX];
    char by[64], title[128];
    int64_t when;
    uint64_t size;
    int is_dir;
    int seen;         /* on how many days the purge found it here */
    int64_t seen_day; /* the last of them (days since 1970) */
} lc_info_t;

static int read_info(const lc_ops_t *ops, const char *entry, lc_info_t *inf) {
    char p[LC_PATH_MAX], *txt, *line, *save = NULL;
    size_t n;
    memset(inf, 0, sizeof *inf);
    if (join(p, sizeof p, entry, LC_TRASH_INFO) != 0) return -1;
    txt = ops->read_file(ops->ctx, p, 8192, &n);
    if (!txt) return -1;
    for (line = strtok_r(txt, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        char *tab = strchr(line, '\t');
        if (!tab) continue;
        *tab++ = '\0';
        if (!strcmp(line, "origin")) snprintf(inf->origin, sizeof inf->origin, "%s", tab);
        else if (!strcmp(line, "when")) inf->when = strtoll(tab, NULL, 10);
        else if (!strcmp(line, "by")) snprintf(inf->by, sizeof inf->by, "%s", tab);
        else if (!strcmp(line, "title")) snprintf(inf->title, sizeof inf->title, "%s", tab);
        else if (!strcmp(line, "size")) inf->size = strtoull(tab, NULL, 10);
        else if (!strcmp(line, "dir")) inf->is_dir = atoi(tab) != 0;
        else if (!strcmp(line, "seen")) {
            char *day = strchr(tab, '\t');
            inf->seen = atoi(tab);
            inf->seen_day = day ? strtoll(day + 1, NULL, 10) : 0;
        }
    }
    free(txt);
    return clean_path(inf->origin) ? 0 : -1;
}

/* Counts `day` for the entry, once, and keeps it in its .info. 0 when the count is on the drive. */
static int count_day(const lc_ops_t *ops, const char *entry, lc_info_t *inf, int64_t day) {
    char p[LC_PATH_MAX], *text;
    int k, rc = -1;
    if (inf->seen > 0 && inf->seen_day == day) return 0;
    if (join(p, sizeof p, entry, LC_TRASH_INFO) != 0 || !(text = malloc(LC_PATH_MAX + 512))) return -1;
    inf->seen = inf->seen > 0 ? inf->seen + 1 : 1;
    inf->seen_day = day;
    k = snprintf(text, LC_PATH_MAX + 512, "origin\t%s\nwhen\t%lld\nby\t%s\ntitle\t%s\nsize\t%llu\ndir\t%d\nseen\t%d\t%lld\n",
                 inf->origin, (long long)inf->when, inf->by, inf->title, (unsigned long long)inf->size, inf->is_dir,
                 inf->seen, (long long)inf->seen_day);
    if (k > 0 && k < (int)LC_PATH_MAX + 512) rc = ops->write_file(ops->ctx, p, text, (size_t)k);
    free(text);
    return rc;
}

/* The trash folder is a real folder on its drive (never a link: everything below it is listed and
 * removed); 1 when it is. */
static int trash_dir_ok(const lc_ops_t *ops, const char *trash) {
    lc_stat_t st;
    return ops->stat(ops->ctx, trash, &st) == 0 && st.is_dir;
}

typedef struct {
    char (*names)[256];
    size_t n, cap;
    int dirs_only;
} names_t;

static int collect(void *arg, const char *name, int is_dir) {
    names_t *c = arg;
    if (c->dirs_only && !is_dir) return 0;
    if (c->n >= c->cap || strlen(name) >= 256) return 0;
    snprintf(c->names[c->n++], 256, "%s", name);
    return 0;
}

/* The one item inside an entry (its name is not .info). */
static int entry_item(const lc_ops_t *ops, const char *entry, char *name, size_t cap) {
    char (*names)[256] = calloc(4, 256);
    names_t c = { names, 0, 4, 0 };
    size_t i;
    int rc = -1;
    if (!names) return -1;
    if (ops->list(ops->ctx, entry, collect, &c) == 0)
        for (i = 0; i < c.n && rc != 0; i++)
            if (strcmp(names[i], LC_TRASH_INFO) && strcmp(names[i], LC_TRASH_INFO ".tmp")) {
                snprintf(name, cap, "%s", names[i]);
                rc = 0;
            }
    free(names);
    return rc;
}

/* The bytes put_esc writes for s. */
static size_t esc_len(const char *s) {
    size_t n = 0;
    for (; *s; s++) {
        unsigned char c = (unsigned char)*s;
        n += (c == '"' || c == '\\') ? 2 : c < 0x20 ? 6 : 1;
    }
    return n;
}

static void put_esc(char *out, size_t cap, size_t *at, const char *s) {
    for (; *s && *at + 8 < cap; s++) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') {
            out[(*at)++] = '\\';
            out[(*at)++] = (char)c;
        } else if (c < 0x20)
            *at += (size_t)snprintf(out + *at, cap - *at, "\\u%04x", c);
        else
            out[(*at)++] = (char)c;
    }
}

#define LC_TRASH_LIST_MAX 512u

int lc_trash_list_json(const lc_ops_t *ops, const char *const *drives, size_t nd, char *out, size_t cap) {
    char trash[LC_PATH_MAX], entry[LC_PATH_MAX], item[256];
    char (*names)[256] = calloc(LC_TRASH_LIST_MAX, 256);
    lc_info_t *inf = malloc(sizeof *inf);
    size_t at, d, i;
    int first = 1;
    if (!names || !inf || cap < 32) {
        free(names);
        free(inf);
        return -1;
    }
    at = (size_t)snprintf(out, cap, "{\"items\":[");
    for (d = 0; d < nd; d++) {
        names_t c = { names, 0, LC_TRASH_LIST_MAX, 1 };
        if (join(trash, sizeof trash, drives[d], LC_TRASH_DIR) != 0 || !trash_dir_ok(ops, trash)) continue;
        if (ops->list(ops->ctx, trash, collect, &c) != 0) continue;
        for (i = 0; i < c.n; i++) {
            if (!id_ok(names[i]) || join(entry, sizeof entry, trash, names[i]) != 0) continue;
            if (read_info(ops, entry, inf) != 0 || entry_item(ops, entry, item, sizeof item) != 0) continue;
            /* the entry's exact size (a name of control characters escapes to 6 bytes each): a fixed
             * guess let a long escaped origin run past the end, and the next snprintf with
             * cap - at wrapped round wrote past the buffer */
            if (at + 256 + strlen(names[i]) + esc_len(drives[d]) + esc_len(item) + esc_len(inf->origin) + esc_len(inf->by) +
                    esc_len(inf->title) >=
                cap) {
                free(names);
                free(inf);
                return -1;
            }
            at += (size_t)snprintf(out + at, cap - at, "%s{\"id\":\"%s\",\"drive\":\"", first ? "" : ",", names[i]);
            put_esc(out, cap, &at, drives[d]);
            at += (size_t)snprintf(out + at, cap - at, "\",\"name\":\"");
            put_esc(out, cap, &at, item);
            at += (size_t)snprintf(out + at, cap - at, "\",\"origin\":\"");
            put_esc(out, cap, &at, inf->origin);
            at += (size_t)snprintf(out + at, cap - at, "\",\"when\":%lld,\"by\":\"", (long long)inf->when);
            put_esc(out, cap, &at, inf->by);
            at += (size_t)snprintf(out + at, cap - at, "\",\"title\":\"");
            put_esc(out, cap, &at, inf->title);
            at += (size_t)snprintf(out + at, cap - at, "\",\"size\":%llu,\"is_dir\":%s}", (unsigned long long)inf->size,
                                   inf->is_dir ? "true" : "false");
            first = 0;
        }
    }
    free(names);
    free(inf);
    if (at + 3 > cap) return -1;
    memcpy(out + at, "]}", 3);
    return (int)(at + 2);
}

/* Makes every missing folder above `path` (not the path itself). 0 done. Records what it made in
 * made[] (up to max) when given. */
static int make_parents(const lc_ops_t *ops, const char *path, char (*made)[LC_PATH_MAX], size_t max, size_t *nmade) {
    char p[LC_PATH_MAX];
    size_t i, l;
    lc_stat_t st;
    parent_of(path, p, sizeof p);
    l = strlen(p);
    i = 1;
    if (!strncmp(p, "smb://", 6)) {
        /* a share's folders start below smb://<id>, which is the share itself */
        const char *s = strchr(p + 6, '/');
        if (!s) return 0;
        i = (size_t)(s - p) + 1;
    }
    for (; i <= l; i++) {
        if (p[i] != '/' && p[i] != '\0') continue;
        {
            char save = p[i];
            int rc;
            p[i] = '\0';
            rc = ops->stat(ops->ctx, p, &st);
            if (rc == 1) {
                if (ops->mkdir(ops->ctx, p) != 0) return -1;
                if (made && nmade && *nmade < max) snprintf(made[(*nmade)++], LC_PATH_MAX, "%s", p);
            } else if (rc != 0 || !st.is_dir) {
                return -1;
            }
            p[i] = save;
        }
    }
    return 0;
}

int lc_trash_restore(const lc_ops_t *ops, const char *drive, const char *id, char *why, size_t why_cap) {
    char trash[LC_PATH_MAX], entry[LC_PATH_MAX], item[256], src[LC_PATH_MAX], parent[LC_PATH_MAX], d2[32];
    lc_info_t *inf = malloc(sizeof *inf);
    lc_stat_t st;
    uint64_t t = 0;
    lease_hit_t h;
    int rc;
    if (!inf) {
        set_why(why, why_cap, "io");
        return -1;
    }
    if (!id_ok(id) || join(trash, sizeof trash, drive, LC_TRASH_DIR) != 0 || !trash_dir_ok(ops, trash) ||
        join(entry, sizeof entry, trash, id) != 0 ||
        read_info(ops, entry, inf) != 0 || entry_item(ops, entry, item, sizeof item) != 0 ||
        join(src, sizeof src, entry, item) != 0) {
        free(inf);
        set_why(why, why_cap, "not_found");
        return -1;
    }
    /* it goes back to the drive it came from, nowhere else; the .info file is only as trustworthy as
     * the folder it sits in (anyone who can write the drive can plant one), so the origin passes the
     * same rule a path from the page does: never a protected folder, never "..". */
    if (lc_drive_of(inf->origin, d2, sizeof d2) != 0 || strcmp(d2, drive) != 0 || !clean_path(inf->origin) ||
        !path_care_ok(inf->origin)) {
        free(inf);
        set_why(why, why_cap, "not_found");
        return -1;
    }
    rc = ops->stat(ops->ctx, inf->origin, &st);
    if (rc != 1) {
        free(inf);
        set_why(why, why_cap, rc == 0 ? "origin_taken" : "io");
        return -1;
    }
    if (make_parents(ops, inf->origin, NULL, 0, NULL) != 0) {
        free(inf);
        set_why(why, why_cap, "io");
        return -1;
    }
    parent_of(inf->origin, parent, sizeof parent);
    if (!ops->same_dev(ops->ctx, src, parent)) {
        free(inf);
        set_why(why, why_cap, "cross_device");
        return -1;
    }
    rc = take_change(inf->origin, src, "Putting back from the trash", &t, &h);
    if (rc != 1) {
        free(inf);
        set_why(why, why_cap, rc == 0 ? "in_use" : "io");
        return -1;
    }
    if (!leases_fence_ok(t)) {
        give_back(&t);
        free(inf);
        set_why(why, why_cap, "fence");
        return -1;
    }
    rc = ops->move_to(ops->ctx, src, inf->origin);
    give_back(&t);
    free(inf);
    if (rc != 0) {
        set_why(why, why_cap, "io");
        return -1;
    }
    (void)ops->remove_tree(ops->ctx, entry); /* only .info is left in it */
    return 0;
}

int lc_trash_empty(const lc_ops_t *ops, const char *drive, const char *id) {
    char trash[LC_PATH_MAX], entry[LC_PATH_MAX];
    char (*names)[256];
    names_t c;
    size_t i;
    int removed = 0;
    if (join(trash, sizeof trash, drive, LC_TRASH_DIR) != 0) return -1;
    if (!trash_dir_ok(ops, trash)) return 0;
    if (id && id[0]) {
        uint64_t t = 0;
        lease_hit_t h;
        if (!id_ok(id) || join(entry, sizeof entry, trash, id) != 0) return -1;
        if (take_change(entry, NULL, "Emptying the trash", &t, &h) != 1) return 0;
        if (leases_fence_ok(t) && ops->remove_tree(ops->ctx, entry) == 0) removed = 1;
        give_back(&t);
        return removed;
    }
    names = calloc(LC_TRASH_LIST_MAX, 256);
    if (!names) return 0;
    c.names = names;
    c.n = 0;
    c.cap = LC_TRASH_LIST_MAX;
    c.dirs_only = 1;
    if (ops->list(ops->ctx, trash, collect, &c) == 0)
        for (i = 0; i < c.n; i++) removed += lc_trash_empty(ops, drive, id_ok(names[i]) ? names[i] : "x") > 0;
    free(names);
    return removed;
}

int lc_trash_purge(const lc_ops_t *ops, const char *drive, int64_t now) {
    char trash[LC_PATH_MAX], entry[LC_PATH_MAX];
    char (*names)[256] = calloc(LC_TRASH_LIST_MAX, 256);
    lc_info_t *inf = malloc(sizeof *inf);
    names_t c;
    size_t i;
    int removed = 0;
    if (!names || !inf || join(trash, sizeof trash, drive, LC_TRASH_DIR) != 0 || !trash_dir_ok(ops, trash)) {
        free(names);
        free(inf);
        return 0;
    }
    c.names = names;
    c.n = 0;
    c.cap = LC_TRASH_LIST_MAX;
    c.dirs_only = 1;
    if (ops->list(ops->ctx, trash, collect, &c) == 0) {
        for (i = 0; i < c.n; i++) {
            int64_t when;
            if (!id_ok(names[i]) || join(entry, sizeof entry, trash, names[i]) != 0) continue;
            /* the id starts with the time it was trashed: a lost .info still ages out */
            if (read_info(ops, entry, inf) != 0) inf->when = strtoll(names[i], NULL, 10);
            when = inf->when;
            if (when <= 0 || when > now) continue; /* dated in the future: the clock was wrong; kept */
            /* the clock alone never empties the trash: one that was wrong and is set right makes all
             * of it look old at once */
            if (count_day(ops, entry, inf, now / 86400) != 0 || inf->seen < LC_TRASH_KEEP_DAYS) continue;
            if (now - when < LC_TRASH_KEEP_S) continue;
            removed += lc_trash_empty(ops, drive, names[i]) > 0;
        }
    }
    free(names);
    free(inf);
    return removed;
}

/* ---- organize ---- */

int lc_org_key_local(const char *scope, const char *path, char *out, size_t cap) {
    int k;
    (void)scope;
    k = snprintf(out, cap, "path:%s", path);
    return k < 0 || (size_t)k >= cap ? -1 : 0;
}

/* `p` is inside the scope: a drive's path below it, or a share path ("smb://<id>/...") of that share. */
static int in_scope(const char *scope, const char *p) {
    size_t l = strlen(scope);
    if (!strncmp(scope, "smb://", 6)) {
        const char *rest;
        if (strncmp(p, scope, l) != 0 || p[l] != '/' || !p[l + 1]) return 0;
        rest = p + l;
        return clean_path(rest);
    }
    return clean_path(p) && !strncmp(p, scope, l) && p[l] == '/' && p[l + 1];
}

static int local_scope(const char *scope) { return scope[0] == '/'; }

/* The nearest folder above `p` that is there (for the device check of a destination whose folders
 * do not exist yet). */
static int nearest_dir(const lc_ops_t *ops, const char *p, char *out, size_t cap) {
    lc_stat_t st;
    parent_of(p, out, cap);
    while (strlen(out) > 1) {
        int rc = ops->stat(ops->ctx, out, &st);
        if (rc == 0) return st.is_dir ? 0 : -1;
        if (rc < 0) return -1;
        {
            char up[LC_PATH_MAX];
            parent_of(out, up, sizeof up);
            snprintf(out, cap, "%s", up);
        }
    }
    return 0;
}

static void skip(lc_move_t *m, const char *why) {
    m->state = 'S';
    snprintf(m->why, sizeof m->why, "%s", why);
}

size_t lc_org_preview(const lc_ops_t *ops, lc_org_t *o) {
    size_t i, j, ok = 0;
    char dir[LC_PATH_MAX];
    for (i = 0; i < o->n; i++) {
        lc_move_t *m = &o->m[i];
        lc_stat_t st;
        int rc;
        m->state = 'P';
        m->why[0] = '\0';
        memset(&m->seen, 0, sizeof m->seen);
        if (!in_scope(o->scope, m->from) || !in_scope(o->scope, m->to) || !strcmp(m->from, m->to)) {
            skip(m, "bad_path");
            continue;
        }
        /* a console path the page may not act on (a protected folder, the helper's own): skipped with
         * both paths kept, so the preview names the item it refused */
        if (local_scope(o->scope) && (!path_care_ok(m->from) || !path_care_ok(m->to))) {
            skip(m, "bad_path");
            continue;
        }
        /* never into itself */
        {
            size_t fl = strlen(m->from);
            if (!strncmp(m->to, m->from, fl) && m->to[fl] == '/') {
                skip(m, "bad_path");
                continue;
            }
        }
        for (j = 0; j < i; j++)
            if (o->m[j].state == 'P' && !strcasecmp(o->m[j].to, m->to)) break;
        if (j < i) {
            skip(m, "taken");
            continue;
        }
        rc = ops->stat(ops->ctx, m->from, &st);
        if (rc != 0) {
            skip(m, rc == 1 ? "missing" : "io");
            continue;
        }
        m->seen = st;
        rc = ops->stat(ops->ctx, m->to, &st);
        if (rc != 1) {
            skip(m, rc == 0 ? "taken" : "io");
            continue;
        }
        if (local_scope(o->scope)) {
            if (nearest_dir(ops, m->to, dir, sizeof dir) != 0 || !ops->same_dev(ops->ctx, m->from, dir)) {
                skip(m, "cross_device");
                continue;
            }
        }
        ok++;
    }
    return ok;
}

static int save_journal(const lc_ops_t *ops, const lc_org_t *o, const char *journal) {
    size_t cap = (size_t)(2 * LC_PATH_MAX + 96) * (o->n + o->ndirs + 4);
    char *buf;
    int k, rc;
    if (!journal) return 0;
    buf = malloc(cap);
    if (!buf) return -1;
    k = lc_org_serialize(o, buf, cap);
    rc = k < 0 ? -1 : lc_local_ops.write_file(NULL, journal, buf, (size_t)k);
    free(buf);
    (void)ops;
    return rc;
}

static int same_seen(const lc_stat_t *a, const lc_stat_t *b) {
    if (a->is_dir != b->is_dir) return 0;
    if (a->is_dir) return 1; /* a folder: still a folder (its own time moves as anything inside is touched) */
    return a->size == b->size && a->mtime == b->mtime;
}

/* One move with every check: source unchanged, destination free, lease, fence, folders, rename. */
static int move_one(const lc_ops_t *ops, lc_org_t *o, const char *from, const char *to, const lc_stat_t *want,
                    lc_key_fn key, const char *label, char *why, size_t why_cap, int record_dirs) {
    lc_stat_t st;
    char kf[LEASE_KEY_MAX], kt[LEASE_KEY_MAX], dir[LC_PATH_MAX];
    const char *keys[2] = { kf, kt };
    uint64_t t = 0;
    lease_hit_t h;
    int rc;
    rc = ops->stat(ops->ctx, from, &st);
    if (rc != 0 || !same_seen(want, &st)) {
        set_why(why, why_cap, rc == 0 ? "changed" : rc == 1 ? "missing" : "io");
        return -1;
    }
    rc = ops->stat(ops->ctx, to, &st);
    if (rc != 1) {
        set_why(why, why_cap, rc == 0 ? "taken" : "io");
        return -1;
    }
    if (key(o->scope, from, kf, sizeof kf) != 0 || key(o->scope, to, kt, sizeof kt) != 0) {
        set_why(why, why_cap, "bad_path");
        return -1;
    }
    rc = take_keys(keys, 2, label, &t, &h);
    if (rc != 1) {
        set_why(why, why_cap, rc == 0 ? "in_use" : "io");
        return -1;
    }
    if (make_parents(ops, to, record_dirs ? o->dirs : NULL, LC_ORG_MAX, record_dirs ? &o->ndirs : NULL) != 0) {
        give_back(&t);
        set_why(why, why_cap, "io");
        return -1;
    }
    if (local_scope(o->scope)) {
        parent_of(to, dir, sizeof dir);
        if (!ops->same_dev(ops->ctx, from, dir)) {
            give_back(&t);
            set_why(why, why_cap, "cross_device");
            return -1;
        }
    }
    if (!leases_fence_ok(t)) {
        give_back(&t);
        set_why(why, why_cap, "fence");
        return -1;
    }
    rc = ops->move_to(ops->ctx, from, to);
    give_back(&t);
    if (rc != 0) {
        set_why(why, why_cap, "io");
        return -1;
    }
    return 0;
}

int lc_org_apply(const lc_ops_t *ops, lc_org_t *o, lc_key_fn key, const char *journal) {
    size_t i;
    int done = 0;
    o->ndirs = 0;
    /* the undo journal is there before the first move, or nothing moves */
    if (save_journal(ops, o, journal) != 0) return -1;
    for (i = 0; i < o->n; i++) {
        lc_move_t *m = &o->m[i];
        if (m->state != 'P') continue;
        if (move_one(ops, o, m->from, m->to, &m->seen, key, "Organizing", m->why, sizeof m->why, 1) != 0) m->state = 'S';
        else {
            m->state = 'D';
            m->why[0] = '\0';
            done++;
        }
        (void)save_journal(ops, o, journal);
    }
    return done;
}

int lc_org_undo(const lc_ops_t *ops, lc_org_t *o, lc_key_fn key, const char *journal) {
    size_t i;
    int back = 0;
    for (i = o->n; i-- > 0;) {
        lc_move_t *m = &o->m[i];
        if (m->state != 'D') continue;
        if (move_one(ops, o, m->to, m->from, &m->seen, key, "Undoing an organize", m->why, sizeof m->why, 0) == 0) {
            m->state = 'U';
            m->why[0] = '\0';
            back++;
        }
        (void)save_journal(ops, o, journal);
    }
    /* the folders the apply made, deepest (last made) first; one that is not empty stays */
    for (i = o->ndirs; i-- > 0;) (void)ops->rmdir(ops->ctx, o->dirs[i]);
    return back;
}

int lc_org_serialize(const lc_org_t *o, char *out, size_t cap) {
    size_t at = 0, i;
    int k = snprintf(out, cap, "PS5UORG\t1\nscope\t%s\nwhen\t%lld\n", o->scope, (long long)o->when);
    if (k < 0 || (size_t)k >= cap) return -1;
    at = (size_t)k;
    for (i = 0; i < o->ndirs; i++) {
        k = snprintf(out + at, cap - at, "dir\t%s\n", o->dirs[i]);
        if (k < 0 || (size_t)k >= cap - at) return -1;
        at += (size_t)k;
    }
    for (i = 0; i < o->n; i++) {
        const lc_move_t *m = &o->m[i];
        k = snprintf(out + at, cap - at, "move\t%c\t%s\t%s\t%s\t%d\t%llu\t%lld\n", m->state, m->why[0] ? m->why : "-",
                     m->from, m->to, m->seen.is_dir, (unsigned long long)m->seen.size, (long long)m->seen.mtime);
        if (k < 0 || (size_t)k >= cap - at) return -1;
        at += (size_t)k;
    }
    return (int)at;
}

/* A journal read back from the drive is only as trustworthy as the drive (anyone who can write
 * /data can plant one), so before an undo acts on it: the scope is a drive's root or one share, every
 * move that may be acted on and every folder to remove lies inside it, and a console path passes
 * the page's own rule (never a protected folder). A `why` is a plain token. */
static int org_plan_ok(lc_org_t *o) {
    int local = local_scope(o->scope);
    size_t i;
    if (local) {
        /* a drive's root, as the page's preview requires (lc_drive_of of a path just below it) */
        char below[LC_PATH_MAX + 2], d[LC_PATH_MAX];
        if (!clean_path(o->scope) || snprintf(below, sizeof below, "%s/x", o->scope) >= (int)sizeof below ||
            lc_drive_of(below, d, sizeof d) != 0 || strcmp(d, o->scope) != 0)
            return 0;
    } else if (strncmp(o->scope, "smb://", 6) != 0 || !o->scope[6] || strchr(o->scope + 6, '/')) {
        return 0;
    }
    for (i = 0; i < o->n; i++) {
        lc_move_t *m = &o->m[i];
        char *w;
        for (w = m->why; *w; w++)
            if (!((*w >= 'a' && *w <= 'z') || *w == '_')) {
                m->why[0] = '\0';
                break;
            }
        if (m->state == 'S') continue; /* never acted on */
        if (m->state != 'P' && m->state != 'D' && m->state != 'U') return 0;
        if (!in_scope(o->scope, m->from) || !in_scope(o->scope, m->to)) return 0;
        if (local && (!path_care_ok(m->from) || !path_care_ok(m->to))) return 0;
    }
    for (i = 0; i < o->ndirs; i++)
        if (!in_scope(o->scope, o->dirs[i]) || (local && !path_care_ok(o->dirs[i]))) return 0;
    return 1;
}

int lc_org_parse(const char *text, size_t n, lc_org_t *o) {
    char *buf = malloc(n + 1), *line, *save = NULL;
    int seen_head = 0;
    if (!buf) return -1;
    memcpy(buf, text, n);
    buf[n] = '\0';
    memset(o, 0, sizeof *o);
    for (line = strtok_r(buf, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        char *f[8];
        size_t nf = 0;
        char *p = line, *s2 = NULL, *tok;
        for (tok = strtok_r(p, "\t", &s2); tok && nf < 8; tok = strtok_r(NULL, "\t", &s2)) f[nf++] = tok;
        if (!nf) continue;
        if (!strcmp(f[0], "PS5UORG") && nf == 2) seen_head = 1;
        else if (!strcmp(f[0], "scope") && nf == 2) snprintf(o->scope, sizeof o->scope, "%s", f[1]);
        else if (!strcmp(f[0], "when") && nf == 2) o->when = strtoll(f[1], NULL, 10);
        else if (!strcmp(f[0], "dir") && nf == 2 && o->ndirs < LC_ORG_MAX)
            snprintf(o->dirs[o->ndirs++], LC_PATH_MAX, "%s", f[1]);
        else if (!strcmp(f[0], "move") && nf == 8 && o->n < LC_ORG_MAX) {
            lc_move_t *m = &o->m[o->n++];
            m->state = f[1][0];
            snprintf(m->why, sizeof m->why, "%s", strcmp(f[2], "-") ? f[2] : "");
            snprintf(m->from, sizeof m->from, "%s", f[3]);
            snprintf(m->to, sizeof m->to, "%s", f[4]);
            m->seen.is_dir = atoi(f[5]) != 0;
            m->seen.size = strtoull(f[6], NULL, 10);
            m->seen.mtime = strtoll(f[7], NULL, 10);
        }
    }
    free(buf);
    if (!seen_head || !o->scope[0]) return -1;
    return org_plan_ok(o) ? 0 : -1;
}

int lc_org_json(const lc_org_t *o, size_t max_moves, char *out, size_t cap) {
    size_t at, i, listed = 0, done = 0, undone = 0, skipped = 0;
    for (i = 0; i < o->n; i++) {
        done += o->m[i].state == 'D';
        undone += o->m[i].state == 'U';
        skipped += o->m[i].state == 'S';
    }
    if (cap < 128) return -1;
    at = (size_t)snprintf(out, cap, "{\"scope\":\"");
    put_esc(out, cap, &at, o->scope);
    at += (size_t)snprintf(out + at, cap - at, "\",\"when\":%lld,\"total\":%zu,\"done\":%zu,\"undone\":%zu,\"skipped\":%zu,\"moves\":[",
                           (long long)o->when, o->n, done, undone, skipped);
    for (i = 0; i < o->n && listed < max_moves; i++, listed++) {
        const lc_move_t *m = &o->m[i];
        if (at + 6 * 2 * LC_PATH_MAX + 96 >= cap) break;
        at += (size_t)snprintf(out + at, cap - at, "%s{\"from\":\"", listed ? "," : "");
        put_esc(out, cap, &at, m->from);
        at += (size_t)snprintf(out + at, cap - at, "\",\"to\":\"");
        put_esc(out, cap, &at, m->to);
        at += (size_t)snprintf(out + at, cap - at, "\",\"state\":\"%c\",\"why\":\"%s\",\"size\":%llu,\"is_dir\":%s}", m->state,
                               m->why, (unsigned long long)m->seen.size, m->seen.is_dir ? "true" : "false");
    }
    if (at + 3 > cap) return -1;
    memcpy(out + at, "]}", 3);
    return (int)(at + 2);
}
