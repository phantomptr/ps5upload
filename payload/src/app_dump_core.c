/* JOB_OP_APP_DUMP: the dump itself (see include/app_dump.h). Pure file work, built for the host
 * tests too (payload/tests/app_dump_selftest.c); the job glue is app_dump.c, the console-only SELF
 * decryption app_dump_self.c.
 *
 * Ported from ps5-app-dumper (https://github.com/EchoStretch/ps5-app-dumper): ps5_dumper.c,
 * ps4_dumper.c, decrypt.c, utils.c (copy_dir_recursive_tracked, read_npwr_id) and app_scan.c (the
 * DLC folders). Changes: progress, cancel and errors go to the AVA1 job instead of notifications
 * and a log; a copy that fails fails the dump; the free space is checked first; names that come
 * from a package or an image may not leave the dump folder.
 *
 * Copyright (C) 2025 EchoStretch, slopmaster33
 * Copyright (C) 2026 PhantomPtr (the port)
 *
 * This program is free software; you can redistribute it and/or modify it under the terms of the
 * GNU General Public License as published by the Free Software Foundation; either version 3, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
 * without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See
 * the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along with this program; see
 * the file LICENSE. If not, see <http://www.gnu.org/licenses/>. */
#include "app_dump.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include "statvfs_avail.h"
#include <time.h>
#include <unistd.h>

#include "app_dump_int.h"
#include "app_dump_gpu.h"
#include "webui_codec.h"

const char *app_dump_root = "";

#define AD_MAX_DEPTH 48
/* sce_sys extras (package entries, appmeta, trophies) on top of the counted trees. */
#define AD_SPACE_MARGIN (64ull * 1024 * 1024)
#define AD_PART ".ps5u-part"
#define INCOMPLETE "dump-incomplete.txt"
#define MISSING "dump-missing.txt"
#define INFO "dump-info.json"

/* ---- shared helpers (app_dump_int.h) ---- */

static uint8_t *g_buf;

uint8_t *ad_buf(void) {
    if (!g_buf) g_buf = malloc(AD_BUF_SIZE);
    return g_buf;
}

void ad_buf_release(void) {
    free(g_buf);
    g_buf = NULL;
}

void (*ad_sync)(void) = sync;

int ad_cancelled(const app_dump_hooks_t *h) { return h && h->cancelled && h->cancelled(h->arg); }

void ad_add(const app_dump_hooks_t *h, uint64_t files, uint64_t bytes) {
    if (h && h->add && (files || bytes)) h->add(h->arg, files, bytes);
}

static void note(const app_dump_hooks_t *h, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void note(const app_dump_hooks_t *h, const char *fmt, ...) {
    char msg[300];
    va_list ap;
    if (!h || !h->note) return;
    va_start(ap, fmt);
    vsnprintf(msg, sizeof msg, fmt, ap);
    va_end(ap);
    h->note(h->arg, msg);
}

static int is_dir(const char *p) {
    struct stat st;
    return stat(p, &st) == 0 && S_ISDIR(st.st_mode);
}

static int is_file(const char *p) {
    struct stat st;
    return stat(p, &st) == 0 && S_ISREG(st.st_mode);
}

int ad_mkdirs(const char *path) {
    char tmp[APP_DUMP_PATH_MAX + 128];
    size_t n = strlen(path);
    char *p;
    if (n == 0 || n >= sizeof tmp) {
        errno = ENAMETOOLONG;
        return -1;
    }
    memcpy(tmp, path, n + 1);
    for (p = tmp + 1;; p++) {
        if (*p == '/' || *p == '\0') {
            char c = *p;
            *p = '\0';
            /* An existing folder is never mkdir()ed: a read-only mount point answers EROFS. */
            if (!is_dir(tmp) && mkdir(tmp, 0777) != 0 && errno != EEXIST) return -1;
            *p = c;
            if (!c) break;
        }
    }
    return is_dir(tmp) ? 0 : -1;
}

int ad_mkparent(const char *file) {
    char dir[APP_DUMP_PATH_MAX + 128];
    const char *slash = strrchr(file, '/');
    if (!slash || slash == file) return 0;
    if ((size_t)(slash - file) >= sizeof dir) {
        errno = ENAMETOOLONG;
        return -1;
    }
    memcpy(dir, file, (size_t)(slash - file));
    dir[slash - file] = '\0';
    return ad_mkdirs(dir);
}

int ad_write_all(int fd, const void *buf, size_t n) {
    const uint8_t *p = buf;
    while (n) {
        ssize_t w = write(fd, p, n);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) {
            if (w == 0) errno = EIO;
            return -1;
        }
        p += w;
        n -= (size_t)w;
    }
    return 0;
}

int ad_pwrite_all(int fd, const void *buf, size_t n, off_t off) {
    const uint8_t *p = buf;
    while (n) {
        ssize_t w = pwrite(fd, p, n, off);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) {
            if (w == 0) errno = EIO;
            return -1;
        }
        p += w;
        n -= (size_t)w;
        off += w;
    }
    return 0;
}

ssize_t (*ad_pread)(int fd, void *buf, size_t n, off_t off) = pread;

int ad_pread_all(int fd, void *buf, size_t n, off_t off) {
    uint8_t *p = buf;
    while (n) {
        ssize_t r = ad_pread(fd, p, n, off);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) {
            if (r == 0) errno = EIO; /* the file ended early */
            return -1;
        }
        p += r;
        n -= (size_t)r;
        off += r;
    }
    return 0;
}

int ad_copy_range(int in_fd, uint64_t off, uint64_t size, const char *dst, const app_dump_hooks_t *h, int track) {
    uint8_t *buf = ad_buf();
    uint64_t done = 0;
    int out, rc = 0;
    if (!buf) {
        errno = ENOMEM;
        return -1;
    }
    out = open(dst, O_WRONLY | O_CREAT | O_TRUNC, 0666);
    if (out < 0) return -1;
    while (done < size) {
        size_t n = size - done > AD_BUF_SIZE ? AD_BUF_SIZE : (size_t)(size - done);
        /* A single file runs to tens of GB: a stop has to reach it here. */
        if (ad_cancelled(h)) {
            rc = -2;
            break;
        }
        if (ad_pread_all(in_fd, buf, n, (off_t)(off + done)) != 0 || ad_write_all(out, buf, n) != 0) {
            rc = -1;
            break;
        }
        done += n;
        if (track) ad_add(h, 0, n);
    }
    if (close(out) != 0 && rc == 0) rc = -1; /* a full drive can surface only here */
    return rc;
}

int ad_safe_relpath(const char *name) {
    const char *p = name;
    if (!name || !*name || *name == '/') return 0;
    while (*p) {
        const char *e = strchr(p, '/');
        size_t len = e ? (size_t)(e - p) : strlen(p);
        if (len == 0 || (len == 1 && p[0] == '.') || (len == 2 && p[0] == '.' && p[1] == '.')) return 0;
        if (!e) break;
        p = e + 1;
        if (!*p) return 0; /* a trailing slash */
    }
    return 1;
}

/* What reading a part of a package that is not installed fails with (Sony's ENOBLK; the SDK's
 * errno.h has no name for it). */
#define AD_ENOBLK 0x5f
/* A file can lie across several parts of a package: one byte is read this often, and the last one. */
#define AD_PROBE_STEP (64ull * 1024 * 1024)

static int absent_on_console(const char *path, uint64_t size) {
    uint64_t at = 0;
    int fd, gone = 0;
    if (size == 0) return 0;
    if ((fd = open(path, O_RDONLY)) < 0) return errno == AD_ENOBLK;
    for (;;) {
        char b;
        if (pread(fd, &b, 1, (off_t)at) < 0 && errno == AD_ENOBLK) {
            gone = 1;
            break;
        }
        if (at == size - 1) break;
        at = size - 1 - at > AD_PROBE_STEP ? at + AD_PROBE_STEP : size - 1;
    }
    close(fd);
    return gone;
}
int (*app_dump_absent)(const char *path, uint64_t size) = absent_on_console;

/* A console path under app_dump_root. 0, or -1 when it does not fit. */
static int cpath(char *out, size_t cap, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
static int cpath(char *out, size_t cap, const char *fmt, ...) {
    va_list ap;
    int n = snprintf(out, cap, "%s", app_dump_root);
    int m;
    if (n < 0 || (size_t)n >= cap) return -1;
    va_start(ap, fmt);
    m = vsnprintf(out + n, cap - (size_t)n, fmt, ap);
    va_end(ap);
    return m < 0 || (size_t)m >= cap - (size_t)n ? -1 : 0;
}

static int join(char *out, size_t cap, const char *a, const char *b) {
    int n = snprintf(out, cap, "%s/%s", a, b);
    if (n < 0 || (size_t)n >= cap) {
        errno = ENAMETOOLONG;
        return -1;
    }
    return 0;
}

/* ---- args, names, result ---- */

int app_dump_title_ok(const char *id) {
    int i;
    if (!id || strlen(id) != 9) return 0;
    for (i = 0; i < 4; i++)
        if (id[i] < 'A' || id[i] > 'Z') return 0;
    for (; i < 9; i++)
        if (id[i] < '0' || id[i] > '9') return 0;
    return 1;
}

int app_dump_is_ps4(const char *id) { return strncmp(id, "CUSA", 4) == 0; }

const char *app_dump_parse_args(const char *json, size_t n, app_dump_args_t *a) {
    int v;
    memset(a, 0, sizeof *a);
    if (webui_json_str(json, n, "title_id", a->title_id, sizeof a->title_id) != 1 || !app_dump_title_ok(a->title_id))
        return "dump_bad_title_id";
    if (webui_json_str(json, n, "dest", a->dest, sizeof a->dest) != 1 || a->dest[0] != '/') return "dump_bad_dest";
    if ((v = webui_json_bool(json, n, "decrypt", &a->decrypt)) < 0) return "dump_bad_args";
    if (v == 0) a->decrypt = 0;
    if ((v = webui_json_bool(json, n, "fself", &a->fself)) < 0) return "dump_bad_args";
    if (v == 0) a->fself = 0;
    if ((v = webui_json_bool(json, n, "dlc", &a->dlc)) < 0) return "dump_bad_args";
    if (v == 0) a->dlc = 1;
    if ((v = webui_json_bool(json, n, "lite", &a->lite)) < 0) return "dump_bad_args";
    if (v == 0) a->lite = 0;
    return NULL;
}

int app_dump_out_path(const app_dump_args_t *a, char *out, size_t cap) {
    size_t dl = strlen(a->dest);
    int n;
    while (dl > 1 && a->dest[dl - 1] == '/') dl--;
    n = snprintf(out, cap, "%.*s/%s%s", (int)dl, a->dest, a->title_id, app_dump_is_ps4(a->title_id) ? "" : "-app");
    return n < 0 || (size_t)n >= cap ? -1 : 0;
}

int app_dump_dlc_name_ok(const char *name, const char *title_id) {
    char mark[24];
    size_t len = strlen(name);
    if (len < 20 || len >= 96 || strchr(name, '/')) return 0;
    snprintf(mark, sizeof mark, "-%s_00-", title_id);
    if (!strstr(name, mark)) return 0;
    return strcmp(name + len - 3, "-ac") == 0;
}

static int put_str(char *out, size_t cap, size_t *at, const char *s) {
    size_t need;
    if (*at + 2 >= cap) return -1;
    out[(*at)++] = '"';
    need = webui_json_escape(out + *at, cap - *at, s, strlen(s));
    if (need + 2 >= cap - *at) return -1;
    *at += need;
    out[(*at)++] = '"';
    out[*at] = '\0';
    return 0;
}

static int put_raw(char *out, size_t cap, size_t *at, const char *fmt, ...) __attribute__((format(printf, 4, 5)));
static int put_raw(char *out, size_t cap, size_t *at, const char *fmt, ...) {
    va_list ap;
    int n;
    if (*at >= cap) return -1;
    va_start(ap, fmt);
    n = vsnprintf(out + *at, cap - *at, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)n >= cap - *at) return -1;
    *at += (size_t)n;
    return 0;
}

int app_dump_result_json(const app_dump_result_t *r, const char *title_id, long long finished, int info,
                         char *out, size_t cap) {
    size_t at = 0;
    unsigned i;
    if (put_raw(out, cap, &at, "{") != 0) return -1;
    if (info && (put_raw(out, cap, &at, "\"title_id\":") != 0 || put_str(out, cap, &at, title_id) != 0 ||
                 put_raw(out, cap, &at, ",") != 0))
        return -1;
    if (put_raw(out, cap, &at, "\"path\":") != 0 || put_str(out, cap, &at, r->path) != 0) return -1;
    if (put_raw(out, cap, &at, ",\"files\":%llu,\"bytes\":%llu,\"decrypted\":%llu,\"decrypt_failed\":%llu,\"decrypt_skipped\":",
                (unsigned long long)r->files, (unsigned long long)r->bytes, (unsigned long long)r->decrypted,
                (unsigned long long)r->decrypt_failed) != 0 ||
        put_str(out, cap, &at, r->decrypt_skipped) != 0 || put_raw(out, cap, &at, ",\"dlc\":[") != 0)
        return -1;
    for (i = 0; i < r->dlc_count && i < APP_DUMP_MAX_DLC; i++)
        if ((i && put_raw(out, cap, &at, ",") != 0) || put_str(out, cap, &at, r->dlc[i]) != 0) return -1;
    if (put_raw(out, cap, &at, "],\"fw\":") != 0 || put_str(out, cap, &at, r->fw) != 0) return -1;
    if (r->source_bytes && put_raw(out, cap, &at, ",\"source_bytes\":%llu", (unsigned long long)r->source_bytes) != 0)
        return -1;
    if (r->missing && put_raw(out, cap, &at, ",\"missing\":%llu,\"missing_bytes\":%llu", (unsigned long long)r->missing,
                              (unsigned long long)r->missing_bytes) != 0)
        return -1;
    if (info && put_raw(out, cap, &at, ",\"finished\":%lld", finished) != 0) return -1;
    if (put_raw(out, cap, &at, "}") != 0) return -1;
    return (int)at;
}

static int write_text(const char *path, const char *text, size_t n) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0666);
    int rc;
    if (fd < 0) return -1;
    rc = ad_write_all(fd, text, n);
    if (close(fd) != 0) rc = -1;
    return rc;
}

int app_dump_write_info(const app_dump_args_t *a, const app_dump_result_t *r, long long finished) {
    char path[APP_DUMP_PATH_MAX + 32];
    char *body = malloc(APP_DUMP_JSON_MAX);
    int n, rc = -1;
    if (!body) return -1;
    n = app_dump_result_json(r, a->title_id, finished, 1, body, APP_DUMP_JSON_MAX - 1);
    if (n >= 0 && join(path, sizeof path, r->path, INFO) == 0) {
        body[n++] = '\n';
        rc = write_text(path, body, (size_t)n);
    }
    free(body);
    return rc;
}

/* ---- trees ---- */

typedef struct {
    const app_dump_args_t *a;
    const app_dump_hooks_t *h;
    app_dump_result_t *r;
    int decrypt_on;     /* decrypt asked and the CPU self pager can do it on this firmware */
    int gpu_decrypt_on; /* decrypt asked and the 14.xx GPU companion can do it */
    int fself_on;
    const char *root_out; /* the folder decrypted/ goes under */
    const char *list_out; /* the folder of the title or DLC being copied: dump-missing.txt is in it */
} dump_t;

/* snprintf that may cut its output short on purpose (a message, a name already bounded). */
static void fmt_cut(char *dst, size_t cap, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
static void fmt_cut(char *dst, size_t cap, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(dst, cap, fmt, ap);
    va_end(ap);
}

static int fail_io(dump_t *d, const char *what, const char *path) {
    int e = errno;
    if (!d->r->cause[0]) fmt_cut(d->r->cause, sizeof d->r->cause, "dump_io_failed: %s %s: %s", what, path, strerror(e));
    errno = e;
    return -1;
}

int ad_is_self_name(const char *name) {
    const char *ext = strrchr(name, '.');
    return ext && (!strcasecmp(ext, ".elf") || !strcasecmp(ext, ".self") || !strcasecmp(ext, ".prx") ||
                   !strcasecmp(ext, ".sprx") || !strcasecmp(ext, ".bin"));
}

typedef struct {
    uint64_t files, bytes, self_files, self_bytes;
    uint64_t missing, missing_bytes; /* not in the numbers above */
    uint64_t fp;                     /* stands for every file's name, size and date */
} sizes_t;

static void sizes_add(sizes_t *to, const sizes_t *s) {
    to->files += s->files;
    to->bytes += s->bytes;
    to->self_files += s->self_files;
    to->self_bytes += s->self_bytes;
    to->missing += s->missing;
    to->missing_bytes += s->missing_bytes;
    to->fp = ad_hash(to->fp, &s->fp, sizeof s->fp);
}

/* One file in sizes_t.fp. Added up, so that the order the files are listed in does not matter. */
static uint64_t file_fp(const char *rel, const struct stat *st, int gone) {
    uint64_t v[3] = {(uint64_t)st->st_size, (uint64_t)st->st_mtime, (uint64_t)gone};
    uint64_t h = ad_hash(ad_hash(AD_HASH_START, rel, strlen(rel) + 1), v, sizeof v);
    h = (h ^ h >> 33) * 0xff51afd7ed558ccdull;
    return h ^ h >> 33;
}

/* Files and bytes under `dir` (and the SELF candidates among them). `root`: the length of the folder's
 * path the walk began at. 0, -1 too deep/unreadable entries are simply not counted, -2 cancelled. */
static int size_tree(const app_dump_hooks_t *h, const char *dir, size_t root, int depth, sizes_t *s) {
    char path[APP_DUMP_PATH_MAX];
    DIR *dp;
    struct dirent *e;
    struct stat st;
    int rc = 0;
    if (depth > AD_MAX_DEPTH || !(dp = opendir(dir))) return 0;
    while ((e = readdir(dp)) != NULL) {
        if (ad_cancelled(h)) {
            rc = -2;
            break;
        }
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (join(path, sizeof path, dir, e->d_name) != 0 || stat(path, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) {
            if ((rc = size_tree(h, path, root, depth + 1, s)) != 0) break;
        } else if (S_ISREG(st.st_mode)) {
            int gone = app_dump_absent(path, (uint64_t)st.st_size);
            s->fp += file_fp(path + root, &st, gone);
            if (gone) {
                s->missing++;
                s->missing_bytes += (uint64_t)st.st_size;
                continue;
            }
            s->files++;
            s->bytes += (uint64_t)st.st_size;
            if (ad_is_self_name(e->d_name)) {
                s->self_files++;
                s->self_bytes += (uint64_t)st.st_size;
            }
        }
    }
    closedir(dp);
    return rc;
}

/* Whether this file is left out. Asked only when the count found one at all. */
static int left_out(const dump_t *d, const char *path, const struct stat *st) {
    return d->r->missing && app_dump_absent(path, (uint64_t)st->st_size);
}

/* The left-out files under `dir`, `rel` its path in the title ("" for the root), a line each. */
static int list_missing(const app_dump_hooks_t *h, const char *dir, const char *rel, int depth, FILE *f, unsigned *n) {
    char path[APP_DUMP_PATH_MAX], sub[APP_DUMP_PATH_MAX];
    DIR *dp;
    struct dirent *e;
    struct stat st;
    int rc = 0;
    if (depth > AD_MAX_DEPTH || !(dp = opendir(dir))) return 0;
    while (rc == 0 && (e = readdir(dp)) != NULL) {
        if (ad_cancelled(h)) {
            rc = -2;
            break;
        }
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (join(path, sizeof path, dir, e->d_name) != 0 || stat(path, &st) != 0) continue;
        if (snprintf(sub, sizeof sub, "%s%s%s", rel, *rel ? "/" : "", e->d_name) >= (int)sizeof sub) continue;
        if (S_ISDIR(st.st_mode)) {
            rc = list_missing(h, path, sub, depth + 1, f, n);
        } else if (S_ISREG(st.st_mode) && app_dump_absent(path, (uint64_t)st.st_size)) {
            (*n)++;
            if (fprintf(f, "%s\n", sub) < 0) rc = -1;
        }
    }
    closedir(dp);
    return rc;
}

/* <out>/dump-missing.txt for the title or DLC mounted at `src`; none when nothing is missing. It is
 * added to: a PS4 game and its update go to one folder. The engine copies around the files it names,
 * so a list that cannot be written is an error. */
static int write_missing(dump_t *d, const char *src, const char *out) {
    char path[APP_DUMP_PATH_MAX];
    unsigned n = 0;
    struct stat st;
    FILE *f;
    int fd, rc, empty;
    d->list_out = out;
    if (!d->r->missing) return 0;
    if (join(path, sizeof path, out, MISSING) != 0) return fail_io(d, "path", out);
    if ((fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644)) < 0) return fail_io(d, "open", path);
    if (!(f = fdopen(fd, "a"))) {
        close(fd);
        return fail_io(d, "open", path);
    }
    rc = list_missing(d->h, src, "", 0, f, &n);
    empty = fflush(f) == 0 && fstat(fd, &st) == 0 && st.st_size == 0;
    if (fclose(f) != 0 && rc == 0) rc = -1;
    if (rc == -1) return fail_io(d, "write", path);
    if (rc == 0 && empty) (void)unlink(path);
    return rc;
}

/* A file whose copy met a part that is not on the PS5 (absent_on_console only looks every so often):
 * the piece goes, and it is listed with the others. 0, or -1 (cause set). */
static int left_out_late(dump_t *d, const char *src, const char *dst, uint64_t size) {
    char path[APP_DUMP_PATH_MAX];
    size_t n = strlen(d->list_out);
    FILE *f;
    int fd, bad;
    (void)unlink(dst);
    if (join(path, sizeof path, d->list_out, MISSING) != 0) return fail_io(d, "path", dst);
    if ((fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644)) < 0) return fail_io(d, "open", path);
    if (!(f = fdopen(fd, "a"))) {
        close(fd);
        return fail_io(d, "open", path);
    }
    bad = fprintf(f, "%s\n", dst + n + 1) < 0;
    if (fclose(f) != 0 || bad) return fail_io(d, "write", path);
    fprintf(stderr, "app_dump: %s: a part is not on this PS5; left out\n", src);
    d->r->missing++;
    d->r->missing_bytes += size;
    return 0;
}

static int under(const char *path, const char *dir) {
    size_t n = strlen(dir);
    return !strncmp(path, dir, n) && path[n] == '/' && path[n + 1];
}

/* One file, unless it is there from an earlier try (track: the title's own files, the only ones that are
 * kept). 0, -1 (cause set), -2 cancelled. */
static int copy_file(dump_t *d, const char *src, const char *dst, int track) {
    struct stat st;
    int fd = open(src, O_RDONLY), rc, have;
    if (fd < 0) return fail_io(d, "open", src);
    if (fstat(fd, &st) != 0) {
        close(fd);
        return fail_io(d, "stat", src);
    }
    if (!S_ISREG(st.st_mode)) {
        close(fd);
        errno = EINVAL;
        return fail_io(d, "stat", src);
    }
    have = track ? ad_have(dst, fd, 0, (uint64_t)st.st_size) : AD_HAVE_NOT;
    rc = have ? 0 : ad_copy_range(fd, 0, (uint64_t)st.st_size, dst, d->h, track);
    if (rc == -1 && errno == AD_ENOBLK && track && d->list_out && under(dst, d->list_out)) {
        close(fd);
        ad_add(d->h, 1, 0);
        return left_out_late(d, src, dst, (uint64_t)st.st_size);
    }
    if (rc == 0 && track && !have) rc = ad_arrived(dst, fd, 0, (uint64_t)st.st_size);
    {
        int e = errno;
        close(fd);
        errno = e;
    }
    if (rc == -1) return fail_io(d, "copy", dst);
    if (rc == 0) {
        d->r->files++;
        d->r->bytes += (uint64_t)st.st_size;
        if (track && have != AD_HAVE_COUNTED) ad_add(d->h, 1, have ? (uint64_t)st.st_size : 0);
    }
    return rc;
}

/* `src` copied into `dst` (made). 0, -1 (cause set), -2 cancelled. */
static int copy_tree(dump_t *d, const char *src, const char *dst, int depth, int track) {
    char sp[APP_DUMP_PATH_MAX], dp_[APP_DUMP_PATH_MAX];
    DIR *dp;
    struct dirent *e;
    struct stat st;
    int rc = 0;
    if (depth > AD_MAX_DEPTH) {
        errno = ELOOP;
        return fail_io(d, "walk", src);
    }
    if (ad_mkdirs(dst) != 0) return fail_io(d, "mkdir", dst);
    if (!(dp = opendir(src))) return fail_io(d, "opendir", src);
    while ((e = readdir(dp)) != NULL) {
        if (ad_cancelled(d->h)) {
            rc = -2;
            break;
        }
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (join(sp, sizeof sp, src, e->d_name) != 0 || join(dp_, sizeof dp_, dst, e->d_name) != 0) {
            rc = fail_io(d, "path", src);
            break;
        }
        if (stat(sp, &st) != 0) {
            rc = fail_io(d, "stat", sp);
            break;
        }
        if (S_ISDIR(st.st_mode)) rc = copy_tree(d, sp, dp_, depth + 1, track);
        else if (S_ISREG(st.st_mode) && !left_out(d, sp, &st)) rc = copy_file(d, sp, dp_, track);
        if (rc != 0) break;
    }
    closedir(dp);
    return rc;
}

/* An extra that may be missing or unreadable: only a stop counts. */
static int extra(int rc) { return rc == -2 ? -2 : 0; }

static int extra_tree(dump_t *d, const char *src, const char *dst) {
    char keep[sizeof d->r->cause];
    int rc;
    if (!is_dir(src)) return 0;
    memcpy(keep, d->r->cause, sizeof keep);
    rc = copy_tree(d, src, dst, 0, 0);
    if (rc == -1) fprintf(stderr, "app_dump: %s (kept going)\n", d->r->cause);
    memcpy(d->r->cause, keep, sizeof keep);
    return extra(rc);
}

static int extra_file(dump_t *d, const char *src, const char *dst) {
    char keep[sizeof d->r->cause];
    int rc;
    if (!is_file(src)) return 0;
    memcpy(keep, d->r->cause, sizeof keep);
    rc = ad_mkparent(dst) == 0 ? copy_file(d, src, dst, 0) : -1;
    if (rc == -1) fprintf(stderr, "app_dump: %s -> %s failed (kept going)\n", src, dst);
    memcpy(d->r->cause, keep, sizeof keep);
    return extra(rc);
}

/* ---- SELF decryption (decrypt.c's process_file / decrypt_and_process_all) ---- */

static int cancel_tramp(void *arg) { return ad_cancelled((const app_dump_hooks_t *)arg); }

/* 0 go on, 1 stop decrypting (the firmware turned out unsupported), -2 cancelled. */
static int decrypt_file(dump_t *d, const char *in_path, const char *out_path) {
    char part[APP_DUMP_PATH_MAX + 16], dec[APP_DUMP_PATH_MAX], fpart[APP_DUMP_PATH_MAX + 16];
    const char *rel = out_path + strlen(d->root_out);
    struct stat st;
    int in, out, rc, ret = 0;
    while (*rel == '/') rel++;
    note(d->h, "decrypting %s", rel);
    in = open(in_path, O_RDONLY);
    if (in < 0 || fstat(in, &st) != 0) {
        if (in >= 0) close(in);
        d->r->decrypt_failed++;
        return 0;
    }
    if (d->fself_on) {
        /* The plain ELF is kept under decrypted/, the dump gets the fake-signed SELF. */
        if (snprintf(dec, sizeof dec, "%s/decrypted/%s", d->root_out, rel) >= (int)sizeof dec) goto failed_in;
    } else {
        snprintf(dec, sizeof dec, "%s", out_path);
    }
    snprintf(part, sizeof part, "%s" AD_PART, dec);
    if (ad_mkparent(part) != 0) goto failed_in;
    out = open(part, O_RDWR | O_CREAT | O_TRUNC, 0666);
    if (out < 0) goto failed_in;
    rc = app_dump_platform.decrypt_self ? app_dump_platform.decrypt_self(in, out, cancel_tramp, (void *)d->h)
                                        : APP_DUMP_SELF_UNSUPPORTED;
    close(in);
    if (close(out) != 0 && rc == APP_DUMP_SELF_OK) rc = APP_DUMP_SELF_FAILED;
    /* rename() only within one folder: never across mounts. */
    if (rc == APP_DUMP_SELF_OK && rename(part, dec) != 0) rc = APP_DUMP_SELF_FAILED;
    if (rc != APP_DUMP_SELF_OK) {
        (void)unlink(part);
        /* An earlier try can have been cut off a step further. */
        if (d->fself_on) {
            snprintf(fpart, sizeof fpart, "%s" AD_PART, out_path);
            (void)unlink(fpart);
        }
    }
    switch (rc) {
    case APP_DUMP_SELF_OK:
        d->r->decrypted++;
        if (d->fself_on) {
            snprintf(fpart, sizeof fpart, "%s" AD_PART, out_path);
            if (app_dump_elf2fself(dec, fpart) == 0 && rename(fpart, out_path) == 0) break;
            (void)unlink(fpart);
            /* As ps5-app-dumper does: no fself, the dump keeps the decrypted ELF. */
            fprintf(stderr, "app_dump: elf2fself %s failed; the dump keeps the decrypted ELF\n", dec);
            {
                /* Beside the encrypted copy already there and then over it, so a full drive leaves
                 * that one whole instead of a cut file; and then this file was not decrypted. */
                char keep[sizeof d->r->cause];
                memcpy(keep, d->r->cause, sizeof keep);
                rc = copy_file(d, dec, fpart, 0);
                memcpy(d->r->cause, keep, sizeof keep);
                if (rc == 0 && rename(fpart, out_path) != 0) rc = -1;
                if (rc != 0) (void)unlink(fpart);
                if (rc == -2) ret = -2;
                else if (rc != 0) {
                    fprintf(stderr, "app_dump: %s left encrypted: its copy could not be written\n", out_path);
                    d->r->decrypted--;
                    d->r->decrypt_failed++;
                }
            }
        }
        break;
    case APP_DUMP_SELF_NOT_SELF: break;
    case APP_DUMP_SELF_CANCELLED: ret = -2; break;
    case APP_DUMP_SELF_UNSUPPORTED:
        snprintf(d->r->decrypt_skipped, sizeof d->r->decrypt_skipped, "dump_decrypt_unsupported_fw");
        ret = 1;
        break;
    case APP_DUMP_SELF_TOO_BIG:
        fprintf(stderr, "app_dump: dump_decrypt_too_big: %s left encrypted\n", in_path);
        d->r->decrypt_failed++;
        break;
    default:
        fprintf(stderr, "app_dump: decrypting %s failed; left encrypted\n", in_path);
        d->r->decrypt_failed++;
        break;
    }
    ad_add(d->h, 1, (uint64_t)st.st_size);
    return ret;
failed_in:
    close(in);
    d->r->decrypt_failed++;
    ad_add(d->h, 1, (uint64_t)st.st_size);
    return 0;
}

/* Every SELF candidate under `src` (the mounted title) decrypted over its copy under `dst`. */
static int decrypt_tree(dump_t *d, const char *src, const char *dst, int depth) {
    char sp[APP_DUMP_PATH_MAX], dp_[APP_DUMP_PATH_MAX];
    DIR *dp;
    struct dirent *e;
    struct stat st;
    int rc = 0;
    if (!d->decrypt_on || depth > AD_MAX_DEPTH || !(dp = opendir(src))) return 0;
    while ((e = readdir(dp)) != NULL && d->decrypt_on) {
        if (ad_cancelled(d->h)) {
            rc = -2;
            break;
        }
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (join(sp, sizeof sp, src, e->d_name) != 0 || join(dp_, sizeof dp_, dst, e->d_name) != 0) continue;
        if (stat(sp, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) {
            rc = decrypt_tree(d, sp, dp_, depth + 1);
        } else if (S_ISREG(st.st_mode) && ad_is_self_name(e->d_name) && !left_out(d, sp, &st)) {
            rc = decrypt_file(d, sp, dp_);
            if (rc == 1) {
                d->decrypt_on = 0;
                rc = 0;
            }
        }
        if (rc != 0) break;
    }
    closedir(dp);
    return rc;
}

/* 14.xx: the companion decrypts after the title and its add-ons were copied: it closes the game, and the
 * mounted files go with it. Its output is already checked against
 * the digest in each SELF, so a placed file counts as decrypted; anything unplaced or read back
 * wrong makes the dump incomplete rather than silently claiming success. */
static int gpu_decrypt(dump_t *d, const char *app_dir, const char *dump, const char *patch_dir,
                       const char *patch_dump) {
    gpudec_result_t g;
    app_dump_hooks_t quiet = *d->h;
    char why[160] = "";
    int rc, undone;
    /* What it counts are the encrypted ones; the total has every file named like one (gpu_title's caller
     * adds those at the end). */
    quiet.add = NULL;
    if (ad_cancelled(d->h)) return -2;
    note(d->h, "decrypting with the GPU - keep the game open");
    rc = gpudec_run(&quiet, app_dir, dump, patch_dir ? patch_dir : "", patch_dump ? patch_dump : "",
                    d->a->fself, &g, why, sizeof why);
    undone = g.encrypted > g.misplaced ? g.encrypted : g.misplaced;
    d->r->decrypted += (uint64_t)gpudec_placed(&g);
    d->r->decrypt_failed += (uint64_t)(undone > 0 ? undone : 0);
    fprintf(stderr,
            "app_dump: GPU decryption: %d of %d placed (%d good, %d cannot be checked, %d unverified), "
            "%d misplaced, %d still encrypted%s%s\n",
            gpudec_placed(&g), g.files, g.good, g.uncheckable, g.unverified, g.misplaced, g.encrypted,
            rc ? ", stopped: " : "", rc ? why : "");
    if (rc == -2) return -2;
    if (rc != 0) {
        if (!d->r->cause[0])
            fmt_cut(d->r->cause, sizeof d->r->cause, "dump_decrypt_failed: %s", why[0] ? why : "GPU helper failed");
        return -1;
    }
    if (undone) {
        fmt_cut(d->r->cause, sizeof d->r->cause,
                "dump_decrypt_incomplete: %d executable(s) still encrypted or damaged", undone);
        return -1;
    }
    return 0;
}

/* ---- package entries, appmeta, trophies ---- */

static const char *const k_app_pkgs[] = {"/user/app/%s/app.pkg", "/mnt/ext1/user/app/%s/app.pkg",
                                         "/mnt/ext0/user/app/%s/app.pkg", NULL};
static const char *const k_patch_pkgs[] = {"/user/patch/%s/patch.pkg", "/mnt/ext1/user/patch/%s/patch.pkg",
                                           "/mnt/ext0/user/patch/%s/patch.pkg", NULL};

/* The first package of `tmpls` (formatted with id) that exists. 1 found. */
static int find_pkg(char *out, size_t cap, const char *const *tmpls, const char *id, int want_ps4) {
    int i;
    for (i = 0; tmpls[i]; i++) {
        if (cpath(out, cap, tmpls[i], id) != 0 || !is_file(out)) continue;
        if (want_ps4 && !app_dump_is_ps4_pkg(out)) continue;
        return 1;
    }
    return 0;
}

int app_dump_read_npwr(const char *npbind, char *out, size_t cap) {
    unsigned char buf[4096];
    ssize_t n;
    size_t i, j;
    int fd = open(npbind, O_RDONLY);
    if (!out || cap < 2 || fd < 0) {
        if (fd >= 0) close(fd);
        return -1;
    }
    n = read(fd, buf, sizeof buf);
    close(fd);
    if (n < 9) return -1;
    for (i = 0; i + 9 <= (size_t)n; i++) {
        if (memcmp(buf + i, "NPWR", 4) != 0) continue;
        for (j = 0; j < cap - 1 && i + j < (size_t)n && isprint(buf[i + j]) && buf[i + j] != '/'; j++)
            out[j] = (char)buf[i + j];
        out[j] = '\0';
        return 0;
    }
    return -1;
}

/* ps5_dumper.c steps 7-9: appmeta (user, then system) into sce_sys, then the trophy and UDS files
 * that npbind.dat names. */
static int ps5_extras(dump_t *d, const char *out) {
    char src[APP_DUMP_PATH_MAX], dst[APP_DUMP_PATH_MAX], npbind[APP_DUMP_PATH_MAX], npwr[32];
    const char *id = d->a->title_id;
    if (join(dst, sizeof dst, out, "sce_sys") != 0) return 0;
    if (cpath(src, sizeof src, "/user/appmeta/%s", id) == 0 && extra_tree(d, src, dst) == -2) return -2;
    if (cpath(src, sizeof src, "/system_data/priv/appmeta/%s", id) == 0 && extra_tree(d, src, dst) == -2) return -2;
    if (join(dst, sizeof dst, out, "sce_sys/trophy2") == 0) (void)ad_mkdirs(dst);
    if (join(dst, sizeof dst, out, "sce_sys/uds") == 0) (void)ad_mkdirs(dst);
    if (cpath(npbind, sizeof npbind, "/system_data/priv/appmeta/%s/trophy2/npbind.dat", id) != 0) return 0;
    if (!is_file(npbind) && cpath(npbind, sizeof npbind, "/system_data/priv/appmeta/%s/uds/npbind.dat", id) != 0)
        return 0;
    if (app_dump_read_npwr(npbind, npwr, sizeof npwr) != 0 || !npwr[0]) return 0;
    if (cpath(src, sizeof src, "/user/trophy2/nobackup/conf/%s/TROPHY.UCP", npwr) == 0 &&
        join(dst, sizeof dst, out, "sce_sys/trophy2/trophy00.ucp") == 0 && extra_file(d, src, dst) == -2)
        return -2;
    if (cpath(src, sizeof src, "/user/np_uds/nobackup/conf/%s/uds.ucp", npwr) == 0 &&
        join(dst, sizeof dst, out, "sce_sys/uds/uds00.ucp") == 0 && extra_file(d, src, dst) == -2)
        return -2;
    return 0;
}

/* lite: removes each file under `staged` that `mounted` has at the same place. The mounted copy is
 * the one a full dump keeps (copied over the package's sce_sys entries), and the engine copies it
 * itself. Empty folders left behind are removed too. Never fatal. */
static void prune_shadowed(const char *staged, const char *mounted, int depth) {
    char sp[APP_DUMP_PATH_MAX], mp[APP_DUMP_PATH_MAX];
    DIR *dp;
    struct dirent *e;
    struct stat st;
    if (depth > AD_MAX_DEPTH || !is_dir(mounted) || !(dp = opendir(staged))) return;
    while ((e = readdir(dp)) != NULL) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (join(sp, sizeof sp, staged, e->d_name) != 0 || join(mp, sizeof mp, mounted, e->d_name) != 0) continue;
        if (lstat(sp, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) {
            prune_shadowed(sp, mp, depth + 1);
            (void)rmdir(sp); /* only when empty */
        } else if (stat(mp, &st) == 0 && S_ISREG(st.st_mode) && !app_dump_absent(mp, (uint64_t)st.st_size)) {
            (void)unlink(sp);
        }
    }
    closedir(dp);
}

static int ps5_dump(dump_t *d, const char *out) {
    char pkg[APP_DUMP_PATH_MAX], src[APP_DUMP_PATH_MAX];
    const char *id = d->a->title_id;
    int rc;
    if (find_pkg(pkg, sizeof pkg, k_app_pkgs, id, 0)) {
        note(d->h, "extracting the package's sce_sys");
        if (app_dump_unpkg_ps5(pkg, out, d->h) == -2) return -2;
    }
    if (cpath(src, sizeof src, "/mnt/sandbox/pfsmnt/%s-app0", id) != 0) return fail_io(d, "path", id);
    if ((rc = write_missing(d, src, out)) != 0) return rc;
    if (d->a->lite) {
        /* The engine copies the mounted title; what it has wins over the package's entries. */
        prune_shadowed(out, src, 0);
    } else {
        note(d->h, "copying");
        if ((rc = copy_tree(d, src, out, 0, 1)) != 0) return rc;
    }
    note(d->h, "copying appmeta and trophies");
    if ((rc = ps5_extras(d, out)) != 0) return rc;
    return d->decrypt_on ? decrypt_tree(d, src, out, 0) : 0;
}

static int ps4_meta(dump_t *d, const char *out) {
    static const char *const names[] = {"nptitle.dat", "npbind.dat"};
    char src[APP_DUMP_PATH_MAX], dst[APP_DUMP_PATH_MAX];
    unsigned i;
    for (i = 0; i < 2; i++) {
        if (cpath(src, sizeof src, "/system_data/priv/appmeta/%s/%s", d->a->title_id, names[i]) != 0 ||
            snprintf(dst, sizeof dst, "%s/sce_sys/%s", out, names[i]) >= (int)sizeof dst)
            continue;
        if (extra_file(d, src, dst) == -2) return -2;
    }
    return 0;
}

static uint32_t le32_at(const uint8_t *p) {
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

int ad_sfo_swap_category(const char *path, const char *from, const char *to) {
    enum { SFO_MAX = 64 * 1024 }; /* a param.sfo is a few KiB */
    uint8_t *sfo;
    size_t len = strlen(from), n;
    uint32_t keys, data, count, i;
    ssize_t got;
    int fd, rc = 0;
    if (len == 0 || len != strlen(to)) return -1;
    if ((fd = open(path, O_RDWR)) < 0) return -1;
    if (!(sfo = malloc(SFO_MAX))) {
        close(fd);
        return -1;
    }
    got = read(fd, sfo, SFO_MAX);
    if (got < 0x14 || memcmp(sfo, "\0PSF", 4) != 0) {
        free(sfo);
        close(fd);
        return -1;
    }
    n = (size_t)got;
    keys = le32_at(sfo + 8);
    data = le32_at(sfo + 12);
    count = le32_at(sfo + 16);
    if (count > 256) count = 256;
    for (i = 0; i < count; i++) {
        size_t row = 0x14 + (size_t)i * 16, key_at, max, at;
        uint16_t fmt;
        if (row + 16 > n) {
            rc = -1;
            break;
        }
        key_at = (size_t)keys + (size_t)(sfo[row] | sfo[row + 1] << 8);
        fmt = (uint16_t)(sfo[row + 2] | sfo[row + 3] << 8);
        max = le32_at(sfo + row + 8);
        at = (size_t)data + le32_at(sfo + row + 12);
        if (key_at >= n || n - key_at < sizeof "CATEGORY" || memcmp(sfo + key_at, "CATEGORY", sizeof "CATEGORY") != 0)
            continue;
        /* utf-8 text, NUL-terminated within its slot; anything else is left alone */
        if (fmt != 0x0204 || max < len + 1 || at > n || max > n - at) {
            rc = -1;
            break;
        }
        if (memcmp(sfo + at, from, len) != 0 || sfo[at + len] != '\0') break;
        rc = ad_pwrite_all(fd, to, len, (off_t)at) == 0 ? 1 : -1;
        break;
    }
    free(sfo);
    if (close(fd) != 0 && rc == 1) rc = -1;
    return rc;
}

/* One block of ps4_dumper.c: the package's sce_sys, nptitle/npbind, the nested image (or, with
 * none, the mounted tree; ps5-app-dumper copies nothing then), then its SELFs decrypted. *found:
 * whether the block had anything to copy (a package, an image or a mount). */
static int ps4_block(dump_t *d, const char *out, const char *const *pkgs, const char *suffix, int *found) {
    char pkg[APP_DUMP_PATH_MAX], img[APP_DUMP_PATH_MAX], mnt[APP_DUMP_PATH_MAX], sce[APP_DUMP_PATH_MAX];
    const char *id = d->a->title_id;
    int rc;
    *found = 0;
    if (find_pkg(pkg, sizeof pkg, pkgs, id, 1)) {
        *found = 1;
        note(d->h, "extracting the %s package's sce_sys", suffix);
        if (app_dump_unpkg_ps4(pkg, out, d->h) == -2) return -2;
    }
    if (join(sce, sizeof sce, out, "sce_sys") != 0 || ad_mkdirs(sce) != 0) return fail_io(d, "mkdir", sce);
    if ((rc = ps4_meta(d, out)) != 0) return rc;
    if (cpath(img, sizeof img, "/mnt/sandbox/pfsmnt/%s-%s-nest/pfs_image.dat", id, suffix) != 0 ||
        cpath(mnt, sizeof mnt, "/mnt/sandbox/pfsmnt/%s-%s", id, suffix) != 0)
        return fail_io(d, "path", id);
    note(d->h, "copying %s", suffix);
    if (is_file(img) || is_dir(mnt)) *found = 1;
    if (is_file(img)) {
        uint64_t f = 0, b = 0;
        rc = app_dump_unpfs(img, out, 0, d->h, &f, &b);
        if (rc == -1) return fail_io(d, "unpfs", img);
        if (rc == -2) return -2;
        d->r->files += f;
        d->r->bytes += b;
    } else if (is_dir(mnt)) {
        if ((rc = write_missing(d, mnt, out)) != 0) return rc;
        if ((rc = copy_tree(d, mnt, out, 0, 1)) != 0) return rc;
    }
    if (d->decrypt_on && is_dir(mnt)) return decrypt_tree(d, mnt, out, 0);
    return 0;
}

static int ps4_dump(dump_t *d, const char *out) {
    char npbind[APP_DUMP_PATH_MAX], npwr[32], src[APP_DUMP_PATH_MAX], dst[APP_DUMP_PATH_MAX];
    int rc, found, patched;
    if ((rc = ps4_block(d, out, k_app_pkgs, "app0", &found)) != 0) return rc;
    if (ad_jn_flush() != 0) return fail_io(d, "copy", out);
    ad_jn_section(1);
    if ((rc = ps4_block(d, out, k_patch_pkgs, "patch0", &patched)) != 0) return rc;
    /* The update's files went over the game's, its sce_sys too: the param.sfo now says "gp" (an
     * update) though the folder is the whole game. It says "gd" again; APP_VER stays the update's. */
    if (patched && join(src, sizeof src, out, "sce_sys/param.sfo") == 0) {
        int sw = ad_sfo_swap_category(src, "gp", "gd");
        if (sw == 1) note(d->h, "the dump holds the game with its update: param.sfo CATEGORY gp -> gd");
        else if (sw < 0) fprintf(stderr, "app_dump: could not read %s to set CATEGORY gd\n", src);
    }
    if (join(npbind, sizeof npbind, out, "sce_sys/npbind.dat") == 0 &&
        app_dump_read_npwr(npbind, npwr, sizeof npwr) == 0 && npwr[0] &&
        cpath(src, sizeof src, "/user/trophy/conf/%s/TROPHY.TRP", npwr) == 0 &&
        join(dst, sizeof dst, out, "sce_sys/trophy/trophy00.trp") == 0)
        return extra_file(d, src, dst);
    return 0;
}

/* ps5_dumper.c's dump_dlc_folder + dump_dlc_metadata: the mounted DLC, then its ac.pkg's sce_sys
 * and its appmeta. */
static int dlc_dump(dump_t *d, const char *name, const char *out) {
    static const char *const pkgs[] = {"/user/addcont/%s/%.*s/ac.pkg", "/mnt/ext1/user/addcont/%s/%.*s/ac.pkg",
                                       "/mnt/ext0/user/addcont/%s/%.*s/ac.pkg", NULL};
    char src[APP_DUMP_PATH_MAX], pkg[APP_DUMP_PATH_MAX], sce[APP_DUMP_PATH_MAX];
    const char *id = d->a->title_id, *label = strstr(name, "_00-");
    int label_len, i, rc;
    if (cpath(src, sizeof src, "/mnt/sandbox/pfsmnt/%s", name) != 0) return fail_io(d, "path", name);
    if (ad_mkdirs(out) != 0) return fail_io(d, "mkdir", out);
    if ((rc = write_missing(d, src, out)) != 0) return rc;
    if (!d->a->lite) {
        note(d->h, "copying DLC %s", name);
        if ((rc = copy_tree(d, src, out, 0, 1)) != 0) return rc;
    }
    /* The label between _00- and -ac is what the content is called. */
    label = label ? label + 4 : name;
    label_len = (int)strlen(label) - 3;
    if (label_len <= 0) return 0;
    for (i = 0; pkgs[i]; i++) {
        if (cpath(pkg, sizeof pkg, pkgs[i], id, label_len, label) != 0 || !is_file(pkg)) continue;
        rc = app_dump_is_ps4_pkg(pkg) ? app_dump_unpkg_ps4(pkg, out, d->h) : app_dump_unpkg_ps5(pkg, out, d->h);
        if (rc == -2) return -2;
        break;
    }
    if (d->a->lite) prune_shadowed(out, src, 0);
    if (cpath(src, sizeof src, "/user/appmeta/addcont/%s/%.*s", id, label_len, label) == 0 &&
        join(sce, sizeof sce, out, "sce_sys") == 0)
        return extra_tree(d, src, sce);
    return 0;
}

/* ---- the run ---- */

/* The title's own mounts, and for a PS4 game its update's, both in `out`. */
static int gpu_title(dump_t *d, const char *out, int ps4) {
    char app[32], patch[32], full[APP_DUMP_PATH_MAX];
    snprintf(app, sizeof app, "%s-app0", d->a->title_id);
    snprintf(patch, sizeof patch, "%s-patch0", d->a->title_id);
    if (!ps4 || cpath(full, sizeof full, "/mnt/sandbox/pfsmnt/%s", patch) != 0 || !is_dir(full)) patch[0] = '\0';
    return gpu_decrypt(d, app, out, patch, patch[0] ? out : "");
}

static void mark_incomplete(const char *out, const char *why) {
    char path[APP_DUMP_PATH_MAX + 32], text[400];
    int n, fd;
    if (!is_dir(out) || join(path, sizeof path, out, INCOMPLETE) != 0) return;
    n = snprintf(text, sizeof text,
                 "This dump did not finish (%s). Files may be missing or cut short: dump the title again.\n", why);
    if (n > 0 && (size_t)n < sizeof text && write_text(path, text, (size_t)n) != 0) {
        fprintf(stderr, "app_dump: could not write %s\n", path);
        return;
    }
    /* On the drive now: the one written at the start is for a console that goes off. */
    if ((fd = open(path, O_RDONLY)) >= 0) {
        (void)ad_fsync(fd);
        close(fd);
    }
}

/* Written before the first file and taken away after the last one, so a dump cut off by a console
 * that switches off is not taken for a whole one (#1380). */
static void mark_begun(const char *out) {
    mark_incomplete(out, "it was cut off, for example because the PS5 switched off");
}

/* 0 when the mark is gone. */
static int mark_done(const char *out) {
    char path[APP_DUMP_PATH_MAX + 32];
    if (join(path, sizeof path, out, INCOMPLETE) != 0) return -1;
    if (unlink(path) == 0 || errno == ENOENT) return 0;
    fprintf(stderr, "app_dump: could not remove %s: %s\n", path, strerror(errno));
    return -1;
}

/* A folder of an earlier try that did not finish: a real folder with the mark in it. */
static int unfinished(const char *out) {
    char path[APP_DUMP_PATH_MAX + 32];
    struct stat st;
    return lstat(out, &st) == 0 && S_ISDIR(st.st_mode) && join(path, sizeof path, out, INCOMPLETE) == 0 &&
           lstat(path, &st) == 0 && S_ISREG(st.st_mode);
}

/* What was copied goes to the drive before the mark goes, and the journal goes after it: a dump with
 * neither is a finished one, and one with the mark alone starts over. */
static void finish_folder(const dump_t *d, const char *out) {
    char path[APP_DUMP_PATH_MAX + 64];
    int fd;
    if (!d->a->lite) ad_sync();
    /* With the mark still there the journal stays too: the next try finds everything whole and
     * finishes, where the mark alone would have it start over. */
    if (mark_done(out) != 0) return;
    if (d->a->lite || join(path, sizeof path, out, AD_JOURNAL) != 0) return;
    if ((fd = open(out, O_RDONLY)) >= 0) {
        (void)ad_fsync(fd);
        close(fd);
    }
    if (unlink(path) != 0 && errno != ENOENT) fprintf(stderr, "app_dump: could not remove %s\n", path);
}

/* A finished folder whose journal stayed because the end of finish_folder was cut off. */
static void drop_journal(const char *out) {
    char path[APP_DUMP_PATH_MAX + 64];
    if (join(path, sizeof path, out, AD_JOURNAL) == 0) (void)unlink(path);
    if (join(path, sizeof path, out, AD_JOURNAL_NEW) == 0) (void)unlink(path);
}

/* Empties `dir` but for `keep` (a name, or NULL). 0, -1 (cause set), -2 cancelled. */
static int clear_dir(dump_t *d, const char *dir, const char *keep, int depth) {
    char path[APP_DUMP_PATH_MAX];
    struct stat st, top;
    int left = 1;
    if (depth > AD_MAX_DEPTH) {
        errno = ELOOP;
        return fail_io(d, "remove", dir);
    }
    if (lstat(dir, &top) != 0) return errno == ENOENT ? 0 : fail_io(d, "remove", dir);
    if (!S_ISDIR(top.st_mode)) { /* a link would lead out of the dump */
        errno = ENOTDIR;
        return fail_io(d, "remove", dir);
    }
    while (left) { /* again until nothing is listed: names can be passed over while others go */
        DIR *dp = opendir(dir);
        struct dirent *e;
        int rc = 0;
        if (!dp) return fail_io(d, "remove", dir);
        left = 0;
        while (rc == 0 && (e = readdir(dp)) != NULL) {
            if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..") || (keep && !strcmp(e->d_name, keep))) continue;
            left = 1;
            if (ad_cancelled(d->h)) {
                rc = -2;
            } else if (join(path, sizeof path, dir, e->d_name) != 0 || lstat(path, &st) != 0) {
                rc = fail_io(d, "remove", path);
            } else if (!S_ISDIR(st.st_mode)) {
                if (unlink(path) != 0) rc = fail_io(d, "remove", path);
            } else if (st.st_dev != top.st_dev) { /* something is mounted there: not ours */
                errno = EXDEV;
                rc = fail_io(d, "remove", path);
            } else if ((rc = clear_dir(d, path, NULL, depth + 1)) == 0 && rmdir(path) != 0) {
                rc = fail_io(d, "remove", path);
            }
        }
        closedir(dp);
        if (rc != 0) return rc;
    }
    return 0;
}

/* The bytes of the files under `dir`: what a try that goes on, or starts over, does not need anew. */
static uint64_t tree_bytes(const char *dir, int depth) {
    char path[APP_DUMP_PATH_MAX];
    DIR *dp;
    struct dirent *e;
    struct stat st;
    uint64_t n = 0;
    if (depth > AD_MAX_DEPTH || !(dp = opendir(dir))) return 0;
    while ((e = readdir(dp)) != NULL) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (join(path, sizeof path, dir, e->d_name) != 0 || lstat(path, &st) != 0) continue;
        if (S_ISDIR(st.st_mode)) n += tree_bytes(path, depth + 1);
        else if (S_ISREG(st.st_mode)) n += (uint64_t)st.st_size;
    }
    closedir(dp);
    return n;
}

/* A folder of this dump. */
enum {
    F_NEW = 0,
    F_REDO, /* an unfinished one that does not go with this dump: emptied first */
    F_GO,   /* an unfinished one of this very dump */
    F_DONE, /* finished by the try that goes on now */
    F_LEFT, /* there already, by another dump: left alone */
};

typedef struct {
    char name[96];
    int st;
    sizes_t sz;
} dlc_t;

/* `out` made ready for its files: marked as unfinished, with its journal open. 0, -1, -2. */
static int begin_folder(dump_t *d, const char *out, int st, uint64_t job, uint64_t fp, const ad_base_t *base) {
    static const char *const made_again[] = {INFO, MISSING};
    char path[APP_DUMP_PATH_MAX + 64];
    uint64_t files, bytes;
    unsigned i;
    int rc;
    if (ad_mkdirs(out) != 0) return fail_io(d, "mkdir", out);
    mark_begun(out);
    if (d->a->lite) return 0;
    if (st == F_REDO) {
        note(d->h, "removing an unfinished dump that this one cannot go on with");
        fprintf(stderr, "app_dump: %s: not the same dump, or nothing says what arrived: from the start\n", out);
        drop_journal(out);
        if ((rc = clear_dir(d, out, INCOMPLETE, 0)) != 0) return rc;
    } else if (st == F_GO) {
        note(d->h, "going on where the dump stopped");
        for (i = 0; i < 2; i++)
            if (join(path, sizeof path, out, made_again[i]) == 0) (void)unlink(path);
        /* Several sources go here one over the other, and the decrypted copies are made from the
         * start: neither is kept. */
        if (join(path, sizeof path, out, "sce_sys") == 0 && (rc = clear_dir(d, path, NULL, 0)) != 0) return rc;
        if (d->fself_on && join(path, sizeof path, out, "decrypted") == 0 && (rc = clear_dir(d, path, NULL, 0)) != 0)
            return rc;
    }
    /* Only the title is decrypted, not its add-ons. */
    ad_jn_open(out, job, fp, base, st == F_GO, (d->decrypt_on || d->gpu_decrypt_on) && out == d->root_out, &files, &bytes);
    if (st == F_GO && !files)
        fprintf(stderr, "app_dump: %s: going on; no file in it had arrived whole\n", out);
    else if (st == F_GO)
        fprintf(stderr, "app_dump: %s: going on; %llu files (%llu MiB) have arrived\n", out, (unsigned long long)files,
                (unsigned long long)(bytes >> 20));
    ad_add(d->h, files, bytes);
    return 0;
}

/* The game info of the title mounted at `mnt`, in a fingerprint: the version is in it. */
static uint64_t hash_params(uint64_t h, const char *mnt) {
    static const char *const names[] = {"sce_sys/param.json", "sce_sys/param.sfo"};
    static char buf[4096]; /* one dump runs at a time */
    char path[APP_DUMP_PATH_MAX];
    unsigned i;
    for (i = 0; i < 2; i++) {
        ssize_t n;
        int fd;
        if (join(path, sizeof path, mnt, names[i]) != 0 || (fd = open(path, O_RDONLY)) < 0) continue;
        while ((n = read(fd, buf, sizeof buf)) > 0) h = ad_hash(h, buf, (size_t)n);
        close(fd);
    }
    return h;
}

/* The title is finished, and an add-on after it was cut off: whether that is this very dump. The add-ons
 * finished before it become F_DONE, the one that was cut off F_GO, *base what they came to. */
static int goes_on_with_dlc(const app_dump_args_t *a, dlc_t *dlcs, unsigned ndlc, uint64_t job, ad_base_t *base) {
    ad_base_t *b = malloc(sizeof *b);
    unsigned i, k, n, at = ndlc;
    for (i = 0; b && i < ndlc; i++) {
        char od[APP_DUMP_PATH_MAX];
        if (dlcs[i].st != F_REDO || join(od, sizeof od, a->dest, dlcs[i].name) != 0 ||
            !ad_jn_is(od, job, dlcs[i].sz.fp, b))
            continue;
        for (k = 0; k < b->ndone; k++) {
            for (n = 0; n < ndlc; n++)
                if (!strcmp(dlcs[n].name, b->done[k])) break;
            if (n == ndlc || dlcs[n].st != F_LEFT || dlcs[n].sz.fp != b->done_fp[k]) break;
        }
        /* Two are open when it was cut off between them: the earlier one has fewer behind it. */
        if (k < b->ndone || (at < ndlc && base->ndone <= b->ndone)) continue;
        at = i;
        *base = *b;
    }
    free(b);
    if (at == ndlc) return 0;
    dlcs[at].st = F_GO;
    for (k = 0; k < base->ndone; k++)
        for (n = 0; n < ndlc; n++)
            if (!strcmp(dlcs[n].name, base->done[k])) dlcs[n].st = F_DONE;
    return 1;
}

/* What the run came to so far, for the journal of the next add-on's folder. */
static void base_now(const app_dump_result_t *r, const sizes_t *sz, ad_base_t *b) {
    b->files = r->files;
    b->bytes = r->bytes;
    b->decrypted = r->decrypted;
    b->decrypt_failed = r->decrypt_failed;
    b->late = r->missing - sz->missing;
    b->late_bytes = r->missing_bytes - sz->missing_bytes;
    b->skipped = r->decrypt_skipped[0] != 0;
}

static int exists_already(app_dump_result_t *r) {
    snprintf(r->cause, sizeof r->cause, "dump_exists");
    return APP_DUMP_E_EXISTS;
}

/* dlcs (APP_DUMP_MAX_DLC of them) and base come zeroed. */
static int dump_run(const app_dump_args_t *a, const app_dump_hooks_t *h, app_dump_result_t *r, dlc_t *dlcs,
               ad_base_t *base) {
    char sand[APP_DUMP_PATH_MAX], path[APP_DUMP_PATH_MAX], last[APP_DUMP_PATH_MAX];
    unsigned ndlc = 0, todo = 0, i;
    int ps4 = app_dump_is_ps4(a->title_id), rc = 0, status, main_done = 0, main_st = F_NEW, begun = 0, gpu_last;
    uint32_t fw;
    uint64_t job, there = 0, need;
    sizes_t sz, all;
    struct stat mst;
    struct statvfs sv;
    dump_t d;

    memset(r, 0, sizeof *r);
    memset(&sz, 0, sizeof sz);
    memset(&d, 0, sizeof d);
    d.a = a;
    d.h = h;
    d.r = r;
    fw = app_dump_platform.fw_version ? app_dump_platform.fw_version() : 0;
    if (fw) snprintf(r->fw, sizeof r->fw, "0x%08X", (unsigned)fw);

    if (!app_dump_title_ok(a->title_id)) {
        snprintf(r->cause, sizeof r->cause, "dump_bad_title_id");
        return APP_DUMP_E_IO;
    }
    if (a->lite && ps4) {
        /* A PS4 title is read out of its package image here: the computer cannot copy it itself. */
        snprintf(r->cause, sizeof r->cause, "dump_lite_ps5_only");
        return APP_DUMP_E_IO;
    }
    if (cpath(sand, sizeof sand, "/mnt/sandbox/pfsmnt/%s-app0", a->title_id) != 0 || !is_dir(sand)) {
        snprintf(r->cause, sizeof r->cause, "dump_not_running");
        return APP_DUMP_E_NOT_RUNNING;
    }
    if (app_dump_out_path(a, r->path, sizeof r->path) != 0) {
        snprintf(r->cause, sizeof r->cause, "dump_io_failed: the destination path is too long");
        return APP_DUMP_E_IO;
    }
    /* The game that runs is itself a dump that did not finish (added to the home screen as a folder):
     * it can be the very folder this would write to or empty, and files are missing from it. */
    if (unfinished(sand)) {
        snprintf(r->cause, sizeof r->cause, "dump_io_failed: this game is a dump that did not finish");
        return APP_DUMP_E_IO;
    }

    /* A finished dump is never touched. (It may still have an add-on to go on with, below.) */
    if (lstat(r->path, &mst) == 0) {
        if (a->lite || !S_ISDIR(mst.st_mode)) return exists_already(r);
        main_done = !unfinished(r->path);
        if (main_done) drop_journal(r->path);
        else main_st = F_REDO;
    }

    if (a->decrypt) {
        if (app_dump_platform.decrypt_supported && app_dump_platform.decrypt_supported()) d.decrypt_on = 1;
        else if (!a->lite && gpudec_available()) d.gpu_decrypt_on = 1; /* lite: the engine still needs the game open */
        else snprintf(r->decrypt_skipped, sizeof r->decrypt_skipped, "dump_decrypt_unsupported_fw");
    }
    d.fself_on = d.decrypt_on && a->fself;
    d.root_out = r->path;

    /* The DLC mounted with the title (app_scan.c's app_find_dlc, by the folder listing). One whose
     * folder exists in dest already is left alone, unless its dump did not finish. */
    if (a->dlc && cpath(path, sizeof path, "/mnt/sandbox/pfsmnt") == 0) {
        DIR *dp = opendir(path);
        struct dirent *e;
        while (dp && (e = readdir(dp)) != NULL) {
            char od[APP_DUMP_PATH_MAX];
            struct stat st;
            unsigned k;
            int dup = 0, s = F_NEW;
            if (!app_dump_dlc_name_ok(e->d_name, a->title_id)) continue;
            for (k = 0; k < ndlc; k++) dup |= strcmp(dlcs[k].name, e->d_name) == 0;
            if (dup || snprintf(od, sizeof od, "%s/%s", a->dest, e->d_name) >= (int)sizeof od) continue;
            if (ndlc == APP_DUMP_MAX_DLC) {
                /* Never a dump that says done with add-ons missing. */
                closedir(dp);
                snprintf(r->cause, sizeof r->cause, "dump_io_failed: this game has more than %d add-ons",
                         APP_DUMP_MAX_DLC);
                return APP_DUMP_E_IO;
            }
            if (lstat(od, &st) == 0) s = !a->lite && unfinished(od) ? F_REDO : F_LEFT;
            if (s == F_REDO) todo++;
            if (s == F_LEFT && !a->lite) drop_journal(od);
            if (s == F_LEFT && !main_done) {
                fprintf(stderr, "app_dump: %s exists; that DLC is not dumped again\n", od);
                continue;
            }
            dlcs[ndlc].st = s;
            fmt_cut(dlcs[ndlc++].name, sizeof dlcs[0].name, "%s", e->d_name); /* app_dump_dlc_name_ok: < 96 */
        }
        if (dp) closedir(dp);
    }
    if (main_done && !todo) return exists_already(r);

    /* What it takes, before anything is written. */
    note(h, "counting");
    if (ps4) {
        static const char *const sfx[] = {"app0", "patch0"};
        for (i = 0; i < 2 && rc == 0; i++) {
            char img[APP_DUMP_PATH_MAX], mnt[APP_DUMP_PATH_MAX];
            struct stat st;
            sizes_t ss;
            memset(&ss, 0, sizeof ss);
            if (cpath(img, sizeof img, "/mnt/sandbox/pfsmnt/%s-%s-nest/pfs_image.dat", a->title_id, sfx[i]) != 0 ||
                cpath(mnt, sizeof mnt, "/mnt/sandbox/pfsmnt/%s-%s", a->title_id, sfx[i]) != 0)
                continue;
            if (stat(img, &st) == 0 && S_ISREG(st.st_mode)) {
                sizes_t dec;
                memset(&dec, 0, sizeof dec);
                rc = app_dump_unpfs(img, NULL, 1, h, &ss.files, &ss.bytes);
                if (rc == -1) rc = 0; /* an unreadable image fails at the copy, with its cause */
                if (rc == 0 && (d.decrypt_on || d.gpu_decrypt_on)) rc = size_tree(h, mnt, strlen(mnt), 0, &dec);
                ss.self_files = dec.self_files;
                ss.self_bytes = dec.self_bytes;
                ss.fp = dec.fp + file_fp("pfs_image.dat", &st, 0);
            } else {
                rc = size_tree(h, mnt, strlen(mnt), 0, &ss);
            }
            sizes_add(&sz, &ss);
        }
    } else {
        rc = size_tree(h, sand, strlen(sand), 0, &sz);
    }
    for (i = 0; i < ndlc && rc == 0; i++)
        if (cpath(path, sizeof path, "/mnt/sandbox/pfsmnt/%s", dlcs[i].name) == 0) {
            rc = size_tree(h, path, strlen(path), 0, &dlcs[i].sz);
            dlcs[i].sz.self_files = dlcs[i].sz.self_bytes = 0; /* never decrypted */
        }
    if (rc == -2) {
        snprintf(r->cause, sizeof r->cause, "dump_cancelled");
        return APP_DUMP_E_CANCELLED;
    }
    if (!d.decrypt_on && !d.gpu_decrypt_on) sz.self_files = sz.self_bytes = 0;

    /* The very same dump as the one that was cut off: the title, its version, the options, and every
     * file's name, size and date. Anything else starts over. */
    {
        uint64_t v[] = {sz.fp,
                        sz.files,
                        sz.bytes,
                        sz.missing,
                        sz.missing_bytes,
                        (uint64_t)((a->decrypt ? 1 : 0) | (d.decrypt_on ? 2 : 0) | (d.fself_on ? 4 : 0) | (a->dlc ? 8 : 0) |
                                   (d.gpu_decrypt_on ? 16 : 0) | (d.gpu_decrypt_on && a->fself ? 32 : 0))};
        job = ad_hash(ad_hash(AD_HASH_START, a->title_id, strlen(a->title_id)), v, sizeof v);
        job = hash_params(job, sand);
        if (ps4 && cpath(path, sizeof path, "/mnt/sandbox/pfsmnt/%s-patch0", a->title_id) == 0)
            job = hash_params(job, path);
    }
    if (main_st == F_REDO && ad_jn_is(r->path, job, sz.fp, NULL)) main_st = F_GO;
    if (main_done && !goes_on_with_dlc(a, dlcs, ndlc, job, base)) return exists_already(r);

    all = sz;
    for (i = 0; i < ndlc; i++)
        if (dlcs[i].st != F_LEFT) sizes_add(&all, &dlcs[i].sz);
    r->missing = all.missing + base->late;
    r->missing_bytes = all.missing_bytes + base->late_bytes;
    if (r->missing)
        fprintf(stderr, "app_dump: %s: %llu files (%llu MiB) are not on this console and are left out\n", a->title_id,
                (unsigned long long)r->missing, (unsigned long long)(r->missing_bytes >> 20));
    if (a->lite) {
        /* Only what is made here is written here: the decrypted executables (twice with fself), and
         * the package entries and appmeta within the margin. */
        r->source_bytes = all.bytes;
        all.files = all.bytes = 0;
    }

    if (ad_mkdirs(a->dest) != 0) {
        fail_io(&d, "mkdir", a->dest);
        return APP_DUMP_E_IO;
    }
    /* Room for what is still to come: a finished folder is not written again, and what an unfinished
     * one holds is kept, or goes before its place is needed. With lite, the decrypted executables are
     * new files here, not written over copies. */
    need = all.bytes + (a->lite ? sz.self_bytes : 0) + (d.fself_on ? sz.self_bytes : 0);
    if (main_done) there += sz.bytes + (d.fself_on ? sz.self_bytes : 0);
    else if (main_st != F_NEW) there += tree_bytes(r->path, 0);
    for (i = 0; i < ndlc; i++) {
        if (dlcs[i].st == F_DONE) there += dlcs[i].sz.bytes;
        else if ((dlcs[i].st == F_GO || dlcs[i].st == F_REDO) && join(path, sizeof path, a->dest, dlcs[i].name) == 0)
            there += tree_bytes(path, 0);
    }
    need = (need > there ? need - there : 0) + AD_SPACE_MARGIN;
    if (statvfs(a->dest, &sv) == 0) {
        uint64_t avail = statvfs_avail_bytes(&sv);
        if (need > avail) {
            fprintf(stderr, "app_dump: %s needs %llu MiB, %s has %llu MiB free\n", a->title_id,
                    (unsigned long long)(need >> 20), a->dest, (unsigned long long)(avail >> 20));
            snprintf(r->cause, sizeof r->cause, "dump_no_space");
            return APP_DUMP_E_NO_SPACE;
        }
    }
    if (h && h->set_total) h->set_total(h->arg, all.files + sz.self_files, all.bytes + sz.self_bytes);

    gpu_last = d.gpu_decrypt_on && !main_done;
    if (main_done) {
        /* The title and its first add-ons are finished: their numbers, and on to the rest. */
        r->files = base->files;
        r->bytes = base->bytes;
        r->decrypted = base->decrypted;
        r->decrypt_failed = base->decrypt_failed;
        if (base->skipped) snprintf(r->decrypt_skipped, sizeof r->decrypt_skipped, "dump_decrypt_unsupported_fw");
        for (i = 0; i < base->ndone; i++) fmt_cut(r->dlc[r->dlc_count++], sizeof r->dlc[0], "%s", base->done[i]);
        ad_add(h, sz.files + sz.self_files, sz.bytes + sz.self_bytes);
        for (i = 0; i < ndlc; i++)
            if (dlcs[i].st == F_DONE) ad_add(h, dlcs[i].sz.files, dlcs[i].sz.bytes);
        last[0] = '\0';
    } else {
        rc = begin_folder(&d, r->path, main_st, job, sz.fp, base);
        if (rc == 0) rc = ps4 ? ps4_dump(&d, r->path) : ps5_dump(&d, r->path);
        if (ad_jn_close() != 0 && rc == 0) rc = fail_io(&d, "copy", r->path);
        /* The title is complete before its DLC start: a later stop or failure leaves it described. */
        if (rc == 0 && app_dump_write_info(a, r, (long long)time(NULL)) != 0)
            fprintf(stderr, "app_dump: could not write %s/%s\n", r->path, INFO);
        main_done = rc == 0;
        fmt_cut(last, sizeof last, "%s", r->path);
    }
    for (i = 0; i < ndlc && rc == 0; i++) {
        char od[APP_DUMP_PATH_MAX];
        if (dlcs[i].st == F_DONE || dlcs[i].st == F_LEFT || join(od, sizeof od, a->dest, dlcs[i].name) != 0) continue;
        begun = 1;
        base_now(r, &all, base);
        rc = begin_folder(&d, od, dlcs[i].st, job, dlcs[i].sz.fp, base);
        /* Only now, so that at every moment one unfinished folder says how far the dump is. */
        if (last[0] && !(gpu_last && strcmp(last, r->path) == 0)) finish_folder(&d, last);
        last[0] = '\0';
        if (rc == 0) rc = dlc_dump(&d, dlcs[i].name, od);
        if (ad_jn_close() != 0 && rc == 0) rc = fail_io(&d, "copy", od);
        if (rc == 0) {
            fmt_cut(r->dlc[r->dlc_count++], sizeof r->dlc[0], "%s", dlcs[i].name);
            base->done_fp[base->ndone] = dlcs[i].sz.fp;
            fmt_cut(base->done[base->ndone++], sizeof base->done[0], "%s", dlcs[i].name);
            fmt_cut(last, sizeof last, "%s", od);
        } else {
            mark_incomplete(od, rc == -2 ? "stopped" : r->cause);
        }
    }
    if (rc == 0 && gpu_last) {
        /* Last of all, because it closes the game. Until it is through the title stays unfinished, with
         * its journal: what was copied is kept if the console goes off now. */
        if (last[0] && strcmp(last, r->path) != 0) finish_folder(&d, last);
        fmt_cut(last, sizeof last, "%s", r->path);
        main_done = 0;
        rc = gpu_title(&d, r->path, ps4);
        if (rc == 0) {
            ad_add(h, sz.self_files, sz.self_bytes);
            main_done = begun = 1;
        }
    }
    /* What the title and its add-ons came to, before the last of them is finished. */
    if (rc == 0 && begun && app_dump_write_info(a, r, (long long)time(NULL)) != 0)
        fprintf(stderr, "app_dump: could not write %s/%s\n", r->path, INFO);
    if (rc == 0 && last[0]) finish_folder(&d, last);

    if (rc == -2) {
        snprintf(r->cause, sizeof r->cause, "dump_cancelled");
        if (!main_done) mark_incomplete(r->path, "stopped");
        status = APP_DUMP_E_CANCELLED;
    } else if (rc != 0) {
        if (!r->cause[0]) snprintf(r->cause, sizeof r->cause, "dump_io_failed");
        if (!main_done) mark_incomplete(r->path, r->cause);
        status = APP_DUMP_E_IO;
    } else {
        status = APP_DUMP_OK;
    }
    return status;
}

int app_dump_run(const app_dump_args_t *a, const app_dump_hooks_t *h, app_dump_result_t *r) {
    dlc_t *dlcs = calloc(APP_DUMP_MAX_DLC, sizeof *dlcs);
    ad_base_t *base = calloc(1, sizeof *base);
    int status = APP_DUMP_E_IO;
    if (dlcs && base) {
        status = dump_run(a, h, r, dlcs, base);
    } else {
        memset(r, 0, sizeof *r);
        snprintf(r->cause, sizeof r->cause, "dump_io_failed: out of memory");
    }
    ad_buf_release();
    free(dlcs);
    free(base);
    return status;
}
