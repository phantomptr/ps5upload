/* Host test for the end of an unpack (src/ffpfsc_unpack.c), on an image stored without compression (no
 * mount needed): the image comes out byte for byte, a drive that fails the last flush leaves neither a
 * file nor an open descriptor (its space would stay taken), and a file that arrived under the image's
 * name meanwhile is kept. Build: see the root Makefile test-payload. */
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#include "statvfs_avail.h"

static int test_fsync(int fd);
#define fsync test_fsync
#define statvfs_avail_bytes(sv) ((void)(sv), 1ull << 40)
#include "../src/ffpfsc_unpack.c"
#undef fsync

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

static char g_root[256], g_dst[400];
static int g_flush_fails, g_arrives;

static int test_fsync(int fd) {
    if (g_arrives) {
        int f = open(g_dst, O_WRONLY | O_CREAT | O_EXCL, 0644);
        if (f >= 0) {
            CHECK(write(f, "theirs", 6) == 6);
            close(f);
        }
    }
    if (g_flush_fails) {
        errno = EIO;
        return -1;
    }
    return fsync(fd);
}

struct ava1_op_ctx {
    char message[256];
};
int ava1_op_cancelled(const ava1_op_ctx_t *c) { return (void)c, 0; }
void ava1_op_set_total(ava1_op_ctx_t *c, uint64_t files, uint64_t bytes) { (void)c, (void)files, (void)bytes; }
void ava1_op_add(ava1_op_ctx_t *c, uint64_t files, uint64_t bytes) { (void)c, (void)files, (void)bytes; }
void ava1_op_message(ava1_op_ctx_t *c, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(c->message, sizeof c->message, fmt, ap);
    va_end(ap);
}
int ava1_op_set_result(ava1_op_ctx_t *c, const void *body, size_t len) { return (void)c, (void)body, (void)len, 0; }

static int allow(const char *p) { return strncmp(p, g_root, strlen(g_root)) == 0; }
const ava1_data_cfg_t *ava1_data_cfg(void) {
    static ava1_data_cfg_t cfg;
    cfg.may_write = allow;
    return &cfg;
}
int path_tree_op_refused(const char *p) { return (void)p, 0; }
int fsj_normalize_path(char *path) { return path[0] == '/' ? 0 : -1; }
int fsj_json_present(const char *json, const char *key) { return (void)json, (void)key, 0; }
int fsj_json_str(const char *json, const char *key, char *out, size_t cap) {
    if (strcmp(key, "path") != 0) return 0;
    snprintf(out, cap, "%s", json);
    return 1;
}
int webui_unpack_name_ok(const char *name) { return name[0] != 0; }
int fs_pfsc_mount_ro(const char *image, const char *tag, const char *note, char *mp, size_t mp_cap, int *unit_out,
                     char *err, size_t err_cap) {
    (void)image, (void)tag, (void)note, (void)mp, (void)mp_cap, (void)unit_out, (void)err, (void)err_cap;
    return -1;
}
void fs_pfsc_release(const char *mp, int unit) { (void)mp, (void)unit; }

static void put32(uint8_t *b, uint32_t v) {
    int i;
    for (i = 0; i < 4; i++) b[i] = (uint8_t)(v >> (8 * i));
}
static void put64(uint8_t *b, uint64_t v) {
    put32(b, (uint32_t)v);
    put32(b + 4, (uint32_t)(v >> 32));
}
static void entry(uint8_t *b, const char *name) {
    put32(b + 8, (uint32_t)strlen(name));
    put32(b + 12, 32);
    memcpy(b + 16, name, strlen(name));
}

#define INNER_LEN 100000u

static void make_image(const char *path) {
    size_t len = (size_t)(UNP_HEAD_BLOCKS * UNP_BLOCK) + INNER_LEN, i;
    uint8_t *img = calloc(1, len), *node = img + UNP_BLOCK + 3 * UNP_INODE_LEN;
    FILE *f = fopen(path, "wb");
    put64(img, UNP_PFS_VERSION);
    put64(img + 8, UNP_PFS_MAGIC);
    put64(node + 8, INNER_LEN);
    put32(node + 0x64, (uint32_t)UNP_HEAD_BLOCKS);
    entry(img + 5 * UNP_BLOCK, ".");
    entry(img + 5 * UNP_BLOCK + 32, "..");
    entry(img + 5 * UNP_BLOCK + 64, "game.ffpfs");
    for (i = 0; i < INNER_LEN; i++) img[UNP_HEAD_BLOCKS * UNP_BLOCK + i] = (uint8_t)(i * 7 + 3);
    CHECK(f && fwrite(img, 1, len, f) == len);
    if (f) fclose(f);
    free(img);
}

static int open_fds(void) {
    int fd, n = 0;
    for (fd = 0; fd < 64; fd++) n += fcntl(fd, F_GETFD) != -1;
    return n;
}

int main(void) {
    char tmpl[] = "/tmp/ps5u-unpack-XXXXXX", src[400], part[420], got[16] = "";
    struct ava1_op_ctx c;
    struct stat st;
    int before, fd;
    if (!mkdtemp(tmpl)) {
        perror("mkdtemp");
        return 1;
    }
    snprintf(g_root, sizeof g_root, "%s", tmpl);
    snprintf(src, sizeof src, "%s/game.ffpfsc", g_root);
    snprintf(g_dst, sizeof g_dst, "%s/game.ffpfs", g_root);
    snprintf(part, sizeof part, "%s.part", g_dst);
    make_image(src);

    CHECK(fsj_op_ffpfsc_unpack(NULL, &c, (const uint8_t *)src, strlen(src)) == AVA1_STATUS_OK);
    CHECK(stat(g_dst, &st) == 0 && st.st_size == INNER_LEN);
    fd = open(g_dst, O_RDONLY);
    CHECK(pread(fd, got, 1, 99999) == 1 && (uint8_t)got[0] == (uint8_t)(99999u * 7 + 3));
    close(fd);
    unlink(g_dst);

    g_flush_fails = 1;
    before = open_fds();
    CHECK(fsj_op_ffpfsc_unpack(NULL, &c, (const uint8_t *)src, strlen(src)) == AVA1_ERR_IO);
    CHECK(strcmp(c.message, "fs_unpack_write_failed") == 0);
    CHECK(open_fds() == before);
    CHECK(access(g_dst, F_OK) != 0 && access(part, F_OK) != 0);
    g_flush_fails = 0;

    g_arrives = 1;
    CHECK(fsj_op_ffpfsc_unpack(NULL, &c, (const uint8_t *)src, strlen(src)) == AVA1_ERR_PATH);
    CHECK(strcmp(c.message, "fs_unpack_destination_exists") == 0);
    CHECK(stat(g_dst, &st) == 0 && st.st_size == 6 && access(part, F_OK) != 0);

    unlink(g_dst);
    unlink(part);
    unlink(src);
    rmdir(g_root);
    if (failures) {
        fprintf(stderr, "ffpfsc_unpack_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("ffpfsc_unpack_selftest: ok\n");
    return 0;
}
