/* Host self-test for the console's copy check (src/copy_check.c): a package cut short by its own
 * header (PS4 CNT and PS5 FIH layouts), a whole one, a folder game missing eboot.bin, a folder read
 * back, and a cancel. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "copy_check.h"

static int g_fail;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            g_fail = 1;                                                  \
        }                                                                \
    } while (0)

static void be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}
static void be64(uint8_t *p, uint64_t v) {
    be32(p, (uint32_t)(v >> 32));
    be32(p + 4, (uint32_t)v);
}
static void le64(uint8_t *p, uint64_t v) {
    int i;
    for (i = 0; i < 8; i++) p[i] = (uint8_t)(v >> (8 * i));
}

static void write_file(const char *path, const uint8_t *b, size_t n) {
    FILE *f = fopen(path, "wb");
    CHECK(f != NULL);
    if (!f) return;
    CHECK(fwrite(b, 1, n, f) == n);
    fclose(f);
}

int main(void) {
    char tmpl[] = "/tmp/ps5u-cc-XXXXXX", *base = mkdtemp(tmpl), p[512], why[128], cmd[600];
    uint8_t *b = calloc(1, 0x2000);
    cc_state_t *st = calloc(1, sizeof *st);
    if (!base || !b || !st) return 1;

    /* a PS4 package whose body says it ends at 0x1800: 0x1000 bytes are there -> truncated */
    be32(b, 0x7F434E54u);
    be64(b + 0x20, 0x1000);
    be64(b + 0x28, 0x800);
    be32(b + 0x74, 0x1A);
    snprintf(p, sizeof p, "%s/short.pkg", base);
    write_file(p, b, 0x1000);
    CHECK(cc_run(p, "pkg", st, why, sizeof why) == 0);
    CHECK(!strcmp(st->damage, "truncated") && st->have == 0x1000 && st->need == 0x1800 && st->nproblems == 1);
    CHECK(!strcmp(st->method, "bytes") && st->bytes_done == 0x1000);

    /* the same package whole: no problem */
    memset(st, 0, sizeof *st);
    snprintf(p, sizeof p, "%s/whole.pkg", base);
    write_file(p, b, 0x1800);
    CHECK(cc_run(p, "pkg", st, why, sizeof why) == 0 && st->nproblems == 0 && !st->damage[0]);

    /* a PS5 package (FIH) whose CNT sits past the end: truncated at the CNT's own end */
    memset(b, 0, 0x2000);
    be32(b, 0x7F464948u);
    b[5] = 1; /* not a debug image */
    le64(b + 0x58, 0x1000);
    snprintf(p, sizeof p, "%s/fih.pkg", base);
    write_file(p, b, 0x800);
    memset(st, 0, sizeof *st);
    CHECK(cc_run(p, "pkg", st, why, sizeof why) == 0 && !strcmp(st->damage, "truncated") && st->need == 0x10A0);
    /* not a package at all: no declared size */
    memset(st, 0, sizeof *st);
    snprintf(p, sizeof p, "%s/other.bin", base);
    write_file(p, (const uint8_t *)"hello", 5);
    CHECK(cc_run(p, "pkg", st, why, sizeof why) == 0 && st->nproblems == 0);

    /* a folder game without eboot.bin: named; its files read back */
    snprintf(p, sizeof p, "%s/Game", base);
    mkdir(p, 0777);
    snprintf(p, sizeof p, "%s/Game/sce_sys", base);
    mkdir(p, 0777);
    snprintf(p, sizeof p, "%s/Game/sce_sys/param.json", base);
    write_file(p, (const uint8_t *)"{}", 2);
    snprintf(p, sizeof p, "%s/Game/data.bin", base);
    write_file(p, b, 0x2000);
    snprintf(p, sizeof p, "%s/Game", base);
    memset(st, 0, sizeof *st);
    CHECK(cc_run(p, "folder", st, why, sizeof why) == 0);
    CHECK(!strcmp(st->method, "files") && st->files_total == 2 && st->files_done == 2 && st->bytes_done == 0x2002);
    CHECK(st->nproblems == 1 && !strcmp(st->problems[0].file, "eboot.bin"));

    /* a cancel */
    memset(st, 0, sizeof *st);
    st->cancel = 1;
    CHECK(cc_run(p, "folder", st, why, sizeof why) == 1);
    /* not there */
    memset(st, 0, sizeof *st);
    snprintf(p, sizeof p, "%s/missing", base);
    CHECK(cc_run(p, "pkg", st, why, sizeof why) == -1);

    snprintf(cmd, sizeof cmd, "rm -rf '%s'", base);
    if (system(cmd) != 0) fprintf(stderr, "could not remove %s\n", base);
    free(b);
    free(st);
    if (g_fail) return 1;
    printf("copy check: truncated packages (PS4, PS5), folder games, cancel OK\n");
    return 0;
}
