/* Host tests for a package in parts read as one file (src/pkg_parts.c, #1317) and served as one to
 * Sony's installer (smb/smbd_partsfs.c + smbd_serve.c): the sets the engine recognises
 * (ps5upload-pkg parse_split_pkg) are recognised here, a set that is not whole is refused with the
 * part's name, reads cross the seams, a part that changes ends the session, and nothing is ever
 * written. The same cases run through both parsers: see tests/pkg-parts-cases.txt.
 * Build: see the root Makefile test-payload. */
#include <arpa/inet.h>
#include <dirent.h>
#include <netinet/in.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>
#include <utime.h>

#include "pkg_parts.h"
#include "smbd_json.h"
#include "smbd_log.h"
#include "smbd_partsfs.h"
#include "smbd_path.h"
#include "smbd_serve.h"

void smbd_log(const char *fmt, ...) { (void)fmt; }
void smbd_name_thread(void) {}

static int g_fail;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #c);         \
            g_fail++;                                                    \
        }                                                                \
    } while (0)

static char g_dir[256];

static void clean(void) {
    DIR *d = opendir(g_dir);
    struct dirent *e;
    char p[600];
    while (d && (e = readdir(d)) != NULL) {
        if (e->d_name[0] == '.') continue;
        snprintf(p, sizeof p, "%s/%s", g_dir, e->d_name);
        unlink(p);
    }
    if (d) closedir(d);
}

static void put(const char *name, const uint8_t *b, size_t n) {
    char p[600];
    FILE *f;
    snprintf(p, sizeof p, "%s/%s", g_dir, name);
    f = fopen(p, "wb");
    if (n) fwrite(b, 1, n, f);
    fclose(f);
}

static pkg_parts_t *find(const char *name) {
    char p[600];
    const char *cause = NULL;
    snprintf(p, sizeof p, "%s/%s", g_dir, name);
    return pkg_parts_find(p, &cause);
}

/* What pkg_parts_check says of the set at `name` ("" = whole), and how many parts it has. */
static const char *verdict(const char *name, unsigned *n) {
    static char why[PKG_PARTS_WHY_MAX];
    pkg_parts_t *s = find(name);
    snprintf(why, sizeof why, "not found");
    if (n) *n = 0;
    if (!s) return why;
    if (n) *n = pkg_parts_count(s);
    if (pkg_parts_check(s, why, sizeof why) == 0) why[0] = '\0';
    pkg_parts_free(s);
    return why;
}

static void be64(uint8_t *p, uint64_t v) {
    int i;
    for (i = 0; i < 8; i++) p[i] = (uint8_t)(v >> (56 - 8 * i));
}
static void le64(uint8_t *p, uint64_t v) {
    int i;
    for (i = 0; i < 8; i++) p[i] = (uint8_t)(v >> (8 * i));
}

#define SIZE 100000u
#define PART 30000u /* 30000 + 30000 + 30000 + 10000 */
static uint8_t g_pkg[SIZE];

/* A PS4 package that says it is `declared` long. */
static void make_ps4(uint64_t declared) {
    uint32_t i, x = 7;
    for (i = 0; i < SIZE; i++) {
        x = x * 1103515245u + 12345u;
        g_pkg[i] = (uint8_t)(x >> 16);
    }
    memset(g_pkg, 0, 0x500);
    memcpy(g_pkg, "\x7f" "CNT", 4);
    be64(g_pkg + 0x20, 0x2000);
    be64(g_pkg + 0x28, 0x1000);
    g_pkg[0x77] = 0x1A;
    g_pkg[0x403] = 1;
    be64(g_pkg + 0x410, 0x8000);
    be64(g_pkg + 0x418, 0x4000);
    be64(g_pkg + 0x430, declared);
}

#define SC_AT 90000u
/* A PS5 image, or a PS5 patch package, whose container is its last 10000 bytes (#1391). */
static void make_ps5_sc(int patch) {
    make_ps4(SIZE);
    memset(g_pkg, 0, 0x500);
    memcpy(g_pkg, patch ? "\x7f" "LIH" : "\x7f" "FIH", 4);
    if (patch) {
        le64(g_pkg + 0x18, SIZE);
        le64(g_pkg + 0x20, 0x10000); /* the patched package's own header */
        memcpy(g_pkg + 0x10000, "\x7f" "FIH", 4);
        le64(g_pkg + 0x30, SC_AT);
    } else {
        g_pkg[5] = 0x80;
        le64(g_pkg + 0x58, SC_AT);
    }
    memset(g_pkg + SC_AT, 0, 0xA0);
    memcpy(g_pkg + SC_AT, "\x7f" "CNT", 4);
    be64(g_pkg + SC_AT + 0x20, 0x1000);
    be64(g_pkg + SC_AT + 0x28, SIZE - SC_AT - 0x1000);
}

static void split(const char *const *names, unsigned n) {
    unsigned i;
    for (i = 0; i < n; i++) {
        size_t at = i * (size_t)PART, len = SIZE - at < PART ? SIZE - at : PART;
        put(names[i], g_pkg + at, len);
    }
}

static void http_get(uint16_t port, const char *target, const char *range, int *status, uint8_t *body, size_t *len) {
    struct sockaddr_in a;
    struct timeval tv = { 10, 0 };
    char req[400], head[2048] = "";
    size_t h = 0, cap = *len;
    int s = socket(AF_INET, SOCK_STREAM, 0);
    *status = 0;
    *len = 0;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    if (connect(s, (struct sockaddr *)&a, sizeof a) != 0) {
        close(s);
        return;
    }
    snprintf(req, sizeof req, "GET %s HTTP/1.1\r\nHost: x\r\n%s%s%sConnection: close\r\n\r\n", target,
             range ? "Range: " : "", range ? range : "", range ? "\r\n" : "");
    (void)send(s, req, strlen(req), 0);
    while (h < sizeof head - 1 && recv(s, head + h, 1, 0) == 1) {
        head[++h] = '\0';
        if (h >= 4 && !memcmp(head + h - 4, "\r\n\r\n", 4)) break;
    }
    sscanf(head, "HTTP/1.1 %d", status);
    while (*len < cap) {
        ssize_t k = recv(s, body + *len, cap - *len, 0);
        if (k <= 0) break;
        *len += (size_t)k;
    }
    close(s);
}

static unsigned quick(unsigned attempt) {
    (void)attempt;
    return 10;
}

static void test_served(void) {
    static const char *const names[] = { "Game_0.pkg", "Game_1.pkg", "Game_2.pkg", "Game_3.pkg" };
    uint8_t *got = malloc(SIZE + 1);
    char target[128], state[16] = "", err[32] = "", p[600];
    serve_opts_t o;
    serve_info_t si;
    sj_buf_t b;
    xfs_t fs;
    size_t len;
    int st;
    uint64_t covered = 0;
    clean();
    make_ps4(SIZE);
    split(names, 4);
    memset(&o, 0, sizeof o);
    o.block = 16384; /* no part ends on a block's edge */
    o.cache_bytes = 4 * 16384;
    o.readahead = 1;
    o.backoff_ms = quick;
    o.retry_s = 2;
    partsfs_init(&fs, find("Game_0.pkg"));
    CHECK(serve_start(&fs, partsfs_close, "set", "CUSA00001.pkg", "console-parts", &o, &si) == 0);
    CHECK(si.size == SIZE);
    snprintf(target, sizeof target, "/%s/CUSA00001.pkg", si.id);
    len = 20000;
    http_get(si.port, target, "bytes=-20000", &st, got, &len); /* the end first, as Sony does */
    CHECK(st == 206 && len == 20000 && !memcmp(got, g_pkg + SIZE - 20000, len));
    len = 2;
    http_get(si.port, target, "bytes=29999-30000", &st, got, &len); /* across a seam */
    CHECK(st == 206 && len == 2 && !memcmp(got, g_pkg + 29999, 2));
    len = SIZE + 1;
    http_get(si.port, target, NULL, &st, got, &len);
    CHECK(st == 200 && len == SIZE && !memcmp(got, g_pkg, SIZE));
    len = SIZE;
    http_get(si.port, "/etc/passwd", NULL, &st, got, &len);
    CHECK(st == 404); /* only this set */
    sj_init(&b, 0);
    CHECK(serve_status(si.id, &b) == 0 && sj_u64(b.buf, b.len, "covered", &covered) == 1 && covered == SIZE);
    sj_free(&b);
    CHECK(serve_stop(si.id) == 0);

    /* a part that goes away while Sony reads: the session fails at once, never other bytes */
    partsfs_init(&fs, find("Game_0.pkg"));
    CHECK(serve_start(&fs, partsfs_close, "set", "CUSA00001.pkg", "console-parts", &o, &si) == 0);
    snprintf(target, sizeof target, "/%s/CUSA00001.pkg", si.id);
    snprintf(p, sizeof p, "%s/Game_1.pkg", g_dir);
    unlink(p);
    len = SIZE + 1;
    http_get(si.port, target, NULL, &st, got, &len);
    CHECK(len < SIZE && !memcmp(got, g_pkg, len));
    sj_init(&b, 0);
    CHECK(serve_status(si.id, &b) == 0 && sj_str(b.buf, b.len, "state", state, sizeof state) == 1);
    (void)sj_str(b.buf, b.len, "error", err, sizeof err);
    CHECK(!strcmp(state, "failed") && err[0]);
    sj_free(&b);
    (void)serve_stop(si.id);
    free(got);
}

static void test_changed(void) {
    static const char *const names[] = { "Game.pkg", "Game.pkg.0", "Game.pkg.1", "Game.pkg.2" };
    struct utimbuf old = { 1000000000, 1000000000 };
    pkg_parts_t *s;
    char p[600];
    uint8_t b[64];
    clean();
    make_ps4(SIZE);
    split(names, 4);
    s = find("Game.pkg");
    CHECK(s && pkg_parts_total(s) == SIZE);
    CHECK(pkg_parts_read(s, PART - 10, b, 20) == 0 && !memcmp(b, g_pkg + PART - 10, 20));
    CHECK(pkg_parts_read(s, SIZE - 5, b, 6) == -1); /* past the end */
    /* the same size, other content written since */
    snprintf(p, sizeof p, "%s/Game.pkg.1", g_dir);
    CHECK(utime(p, &old) == 0);
    CHECK(pkg_parts_pread(s, b, 8, 2 * PART) == PKG_PARTS_CHANGED);
    CHECK(pkg_parts_pread(s, b, 8, 0) == 8);
    /* a link in place of a part is never followed */
    unlink(p);
    CHECK(symlink("/etc/passwd", p) == 0);
    CHECK(pkg_parts_pread(s, b, 8, 2 * PART) == PKG_PARTS_CHANGED);
    pkg_parts_free(s);
    CHECK(!strcmp(verdict("Game.pkg", NULL), "pkg_part_missing: Game.pkg.1"));
}

/* The _sc.pkg at the end (#1391) is read, named and watched like any other part. */
static void test_sc(void) {
    static uint8_t got[SIZE];
    struct utimbuf old = { 1000000000, 1000000000 };
    pkg_parts_t *s;
    char p[600], want[600], got_path[600];
    clean();
    make_ps5_sc(0);
    put("Game_0.pkg", g_pkg, 50000);
    put("Game_1.pkg", g_pkg + 50000, SC_AT - 50000);
    put("Game_sc.pkg", g_pkg + SC_AT, SIZE - SC_AT);
    s = find("Game_0.pkg");
    CHECK(s && pkg_parts_count(s) == 3 && pkg_parts_total(s) == SIZE);
    snprintf(want, sizeof want, "%s/Game_sc.pkg", g_dir);
    CHECK(pkg_parts_path(s, 2, p, sizeof p) == 0 && !strcmp(p, want));
    CHECK(pkg_parts_path(s, 3, p, sizeof p) == -1);
    CHECK(pkg_parts_read(s, 0, got, SIZE) == 0 && !memcmp(got, g_pkg, SIZE));
    CHECK(pkg_parts_read(s, SC_AT - 10, got, 20) == 0 && !memcmp(got, g_pkg + SC_AT - 10, 20));
    CHECK(pkg_parts_pread(s, got, 8, 0) == 8);
    CHECK(utime(want, &old) == 0);
    CHECK(pkg_parts_pread(s, got, 8, SC_AT) == PKG_PARTS_CHANGED);
    pkg_parts_free(s);
    /* spelled another way on a drive that tells them apart: found, read and named as it is */
    snprintf(p, sizeof p, "%s/Game_SC.Pkg", g_dir);
    CHECK(rename(want, p) == 0);
    s = find("Game_0.pkg");
    CHECK(s && pkg_parts_count(s) == 3 && pkg_parts_read(s, 0, got, SIZE) == 0 && !memcmp(got, g_pkg, SIZE));
    CHECK(pkg_parts_path(s, 2, got_path, sizeof got_path) == 0 && !strcmp(got_path, p));
    pkg_parts_free(s);
    CHECK(rename(p, want) == 0);
    /* a link is never taken as a part */
    snprintf(p, sizeof p, "%s/moved", g_dir);
    CHECK(rename(want, p) == 0 && symlink(p, want) == 0);
    CHECK(!strcmp(verdict("Game_0.pkg", NULL), "pkg_part_missing: Game_sc.pkg"));
}

/* A long name keeps its end (the number) and whole characters, and fits the queue's 63 bytes. */
static void test_long_name(void) {
    char first[200], next[220];
    const char *v;
    int i;
    clean();
    make_ps4(SIZE);
    first[0] = '\0';
    for (i = 0; i < 30; i++) strcat(first, "\xE6\xB8\xB8");
    snprintf(next, sizeof next, "%s_1.pkg", first);
    strcat(first, "_0.pkg");
    put(first, g_pkg, PART);
    v = verdict(first, NULL);
    CHECK(strlen(v) < 64 && !strncmp(v, "pkg_part_missing: ...\xE6", 22));
    CHECK(!strcmp(v + strlen(v) - 6, "_1.pkg") && strstr(next, v + 21));
}

/* One line of the shared cases: "<first>|<expected>|<n>|<file>=<from>+<len>[!~] ...", see the file. */
static void test_case(char *line) {
    char *first = strtok(line, "|"), *want = strtok(NULL, "|"), *count = strtok(NULL, "|"), *files = strtok(NULL, "|");
    char *f, *save = NULL;
    unsigned n = 0;
    const char *got;
    clean();
    make_ps4(SIZE);
    if (*count == 'f') { /* a PS5 image: its header says less than its length */
        memset(g_pkg, 0, 0x500);
        memcpy(g_pkg, "\x7f" "FIH", 4);
        le64(g_pkg + 0x10, 0x100);
        le64(g_pkg + 0x18, 50000);
        le64(g_pkg + 0x58, 0x200);
        memcpy(g_pkg + 0x200, "\x7f" "CNT", 4);
        count++;
    } else if (*count == 's' || *count == 'l') {
        make_ps5_sc(*count == 'l');
        count++;
    }
    for (f = strtok_r(files, " \n", &save); f; f = strtok_r(NULL, " \n", &save)) {
        char name[128];
        unsigned from, len;
        CHECK(sscanf(f, "%127[^=]=%u+%u", name, &from, &len) == 3);
        if (f[strlen(f) - 1] == '!') { /* starts with a package header of its own */
            uint8_t *own = malloc(len);
            memcpy(own, g_pkg + from, len);
            memcpy(own, "\x7f" "CNT", 4);
            put(name, own, len);
            free(own);
        } else if (f[strlen(f) - 1] == '~') { /* nothing written in it yet */
            uint8_t *none = calloc(len ? len : 1, 1);
            put(name, none, len);
            free(none);
        } else {
            put(name, g_pkg + from, len);
        }
    }
    got = verdict(first, &n);
    if (strcmp(got, strcmp(want, "ok") ? want : "") != 0 || n != (unsigned)atoi(count)) {
        fprintf(stderr, "FAIL case %s: wanted \"%s\" with %s part(s), got \"%s\" with %u\n", first, want, count, got, n);
        g_fail++;
    }
}

int main(int argc, char **argv) {
    const char *tmp = getenv("TMPDIR");
    char line[1024];
    int cases = 0;
    FILE *f = argc > 1 ? fopen(argv[1], "r") : NULL;
    snprintf(g_dir, sizeof g_dir, "%s/ps5u-pkg-parts-%d", tmp && tmp[0] ? tmp : "/tmp", (int)getpid());
    if (!f || mkdir(g_dir, 0700) != 0) {
        fprintf(stderr, "usage: %s tests/pkg-parts-cases.txt\n", argv[0]);
        return 1;
    }
    while (fgets(line, sizeof line, f)) {
        if (line[0] == '#' || line[0] == '\n') continue;
        test_case(line);
        cases++;
    }
    fclose(f);
    CHECK(cases >= 10);
    test_changed();
    test_sc();
    test_long_name();
    test_served();
    clean();
    rmdir(g_dir);
    if (g_fail) {
        fprintf(stderr, "%d check(s) failed\n", g_fail);
        return 1;
    }
    printf("pkg parts selftest: ok (%d cases)\n", cases);
    return 0;
}
