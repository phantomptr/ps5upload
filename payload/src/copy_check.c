/* Check the copy on the console. See include/copy_check.h. */
#include "copy_check.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

#define CC_CHUNK (1024u * 1024u)
#define CC_DEPTH 48
#define CC_MAGIC_CNT 0x7F434E54u
#define CC_MAGIC_FIH 0x7F464948u

static uint64_t be64(const uint8_t *b) {
    uint64_t v = 0;
    int i;
    for (i = 0; i < 8; i++) v = (v << 8) | b[i];
    return v;
}

static uint64_t le64(const uint8_t *b) {
    uint64_t v = 0;
    int i;
    for (i = 7; i >= 0; i--) v = (v << 8) | b[i];
    return v;
}

static uint32_t be32(const uint8_t *b) { return (uint32_t)b[0] << 24 | (uint32_t)b[1] << 16 | (uint32_t)b[2] << 8 | b[3]; }

/* a + b, or 0 when it overflows (a header that says nothing usable, not a longer package) */
static uint64_t add_ok(uint64_t a, uint64_t b) { return a + b < a ? 0 : a + b; }

static int read_at(cc_read_fn rd, void *ctx, uint64_t size, uint64_t off, void *buf, size_t n) {
    if (off > size || n > size - off) return -1;
    return rd(ctx, off, buf, n);
}

/* ps5upload-pkg declared_size_from, line for line. */
uint64_t cc_pkg_declared_size(cc_read_fn rd, void *ctx, uint64_t size) {
    uint8_t head[0xA0], img[0x38], cnt[0xA0];
    uint64_t need = 0, v;
    uint32_t magic;
    if (read_at(rd, ctx, size, 0, head, sizeof head) != 0) return 0;
    magic = be32(head);
    if (magic == CC_MAGIC_CNT) {
        uint32_t ct = be32(head + 0x74);
        int ps5 = ct == 0x20 || ct == 0x21 || ct == 0x26;
        v = add_ok(be64(head + 0x20), be64(head + 0x28));
        if (v > need) need = v;
        if (!ps5 && read_at(rd, ctx, size, 0x400, img, sizeof img) == 0) {
            if (be32(img) >= 1) {
                v = add_ok(be64(img + 0x10), be64(img + 0x18));
                if (v > need) need = v;
            }
            v = be64(img + 0x30);
            if (v > need) need = v;
        }
    } else if (magic == CC_MAGIC_FIH) {
        uint64_t cnt_at = le64(head + 0x58);
        if (cnt_at != 0) {
            v = add_ok(cnt_at, 0xA0);
            if (v > need) need = v;
            if (read_at(rd, ctx, size, cnt_at, cnt, sizeof cnt) == 0 && be32(cnt) == CC_MAGIC_CNT) {
                v = add_ok(cnt_at, be64(cnt + 0x20));
                v = v ? add_ok(v, be64(cnt + 0x28)) : 0;
                if (v > need) need = v;
            }
        }
        if (head[0x05] == 0) { /* a debug image: its outer image sits where these two say */
            v = add_ok(le64(head + 0x10), le64(head + 0x18));
            if (v > need) need = v;
        }
    }
    return need;
}

static void problem(cc_state_t *st, const char *file, const char *what) {
    cc_problem_t *p;
    if (st->nproblems >= CC_PROBLEMS_MAX) return;
    p = &st->problems[st->nproblems];
    snprintf(p->file, sizeof p->file, "%s", file ? file : "");
    snprintf(p->what, sizeof p->what, "%s", what);
    st->nproblems++;
}

static int fd_read(void *ctx, uint64_t off, void *buf, size_t n) {
    int fd = *(int *)ctx;
    size_t got = 0;
    while (got < n) {
        ssize_t r = pread(fd, (char *)buf + got, n - got, (off_t)(off + got));
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return -1;
        got += (size_t)r;
    }
    return 0;
}

/* Every byte of one file, start to end. 0 read to its end, 1 cancelled, -1 a problem was noted. */
static int read_through(cc_state_t *st, const char *path, const char *name, uint64_t size, uint8_t *buf) {
    int fd = open(path, O_RDONLY);
    uint64_t done = 0;
    char what[160];
    if (fd < 0) {
        snprintf(what, sizeof what, "can't be opened: %s", strerror(errno));
        problem(st, name, what);
        return -1;
    }
    for (;;) {
        ssize_t r;
        if (st->cancel) {
            close(fd);
            return 1;
        }
        r = read(fd, buf, CC_CHUNK);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) {
            snprintf(what, sizeof what, "can't be read at byte %llu: %s", (unsigned long long)done, strerror(errno));
            problem(st, name, what);
            close(fd);
            return -1;
        }
        if (r == 0) break;
        done += (uint64_t)r;
        st->bytes_done += (uint64_t)r;
        if (st->tick) st->tick(st->tick_arg);
    }
    close(fd);
    if (done < size) {
        snprintf(what, sizeof what, "ends early: %llu of %llu bytes", (unsigned long long)done, (unsigned long long)size);
        problem(st, name, what);
        return -1;
    }
    return 0;
}

typedef struct {
    cc_state_t *st;
    uint8_t *buf;
    size_t root_len;
    int has_param, has_eboot, cancelled, walk_pass; /* pass 0 counts, pass 1 reads */
} walk_t;

static void walk(walk_t *w, const char *dir, int depth) {
    DIR *d;
    struct dirent *e;
    char *p;
    if (depth > CC_DEPTH || w->cancelled) return;
    d = opendir(dir);
    if (!d) {
        if (w->walk_pass == 1) problem(w->st, dir + w->root_len + (dir[w->root_len] == '/'), "can't be opened");
        return;
    }
    p = malloc(CC_PATH_MAX);
    while (p && (e = readdir(d)) != NULL && !w->cancelled) {
        struct stat s;
        const char *rel;
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (snprintf(p, CC_PATH_MAX, "%s/%s", dir, e->d_name) >= CC_PATH_MAX || lstat(p, &s) != 0) continue;
        rel = p + w->root_len + 1;
        if (S_ISDIR(s.st_mode)) {
            walk(w, p, depth + 1);
        } else if (S_ISREG(s.st_mode)) {
            if (w->walk_pass == 0) {
                w->st->files_total++;
                w->st->bytes_total += (uint64_t)s.st_size;
                if (!strcasecmp(rel, "sce_sys/param.json") || !strcasecmp(rel, "sce_sys/param.sfo")) w->has_param = 1;
                if (!strcasecmp(rel, "eboot.bin")) w->has_eboot = 1;
            } else {
                if (read_through(w->st, p, rel, (uint64_t)s.st_size, w->buf) == 1) w->cancelled = 1;
                w->st->files_done++;
            }
        }
    }
    free(p);
    closedir(d);
}

int cc_run(const char *path, const char *kind, cc_state_t *st, char *why, size_t why_cap) {
    struct stat s;
    uint8_t *buf;
    int rc = 0;
    if (lstat(path, &s) != 0) {
        snprintf(why, why_cap, "%s", strerror(errno));
        return -1;
    }
    buf = malloc(CC_CHUNK);
    if (!buf) {
        snprintf(why, why_cap, "out of memory");
        return -1;
    }
    if (!strcmp(kind, "folder")) {
        walk_t w;
        if (!S_ISDIR(s.st_mode)) {
            free(buf);
            snprintf(why, why_cap, "not a folder");
            return -1;
        }
        snprintf(st->method, sizeof st->method, "files");
        memset(&w, 0, sizeof w);
        w.st = st;
        w.buf = buf;
        w.root_len = strlen(path);
        walk(&w, path, 0);
        if (!w.has_param) problem(st, "sce_sys", "no param.json or param.sfo: the console can't read this game");
        if (!w.has_eboot) problem(st, "eboot.bin", "missing: the game can't start without it");
        w.walk_pass = 1;
        walk(&w, path, 0);
        rc = w.cancelled ? 1 : 0;
    } else {
        if (!S_ISREG(s.st_mode)) {
            free(buf);
            snprintf(why, why_cap, "not a file");
            return -1;
        }
        snprintf(st->method, sizeof st->method, "bytes");
        st->bytes_total = (uint64_t)s.st_size;
        st->files_total = 1;
        if (!strcmp(kind, "pkg")) {
            int fd = open(path, O_RDONLY);
            uint64_t need = fd >= 0 ? cc_pkg_declared_size(fd_read, &fd, (uint64_t)s.st_size) : 0;
            if (fd >= 0) close(fd);
            if (need > (uint64_t)s.st_size) {
                char what[160];
                snprintf(st->damage, sizeof st->damage, "truncated");
                st->have = (uint64_t)s.st_size;
                st->need = need;
                snprintf(what, sizeof what, "the file ends early: %llu bytes, at least %llu needed",
                         (unsigned long long)s.st_size, (unsigned long long)need);
                problem(st, "", what);
                /* then read through, as the app does (package_header, then bytes) */
            }
        }
        rc = read_through(st, path, "", (uint64_t)s.st_size, buf) == 1 ? 1 : 0;
        st->files_done = 1;
    }
    free(buf);
    return rc;
}
