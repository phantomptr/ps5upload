/* Host test for what the helper removes after an extraction that did not finish (src/archive_extract.c):
 * the real operation against a folder of this test's own, with a thread standing in for the ELF loader
 * and the extractor. A folder the extractor made goes; one that somebody else put there after the
 * operation looked stays, whatever ended the run. Build: see the root Makefile test-payload. */
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static int g_loader_port;
#define EXTRACT_LOADER_PORT g_loader_port
static unsigned long long g_boot;
#define EXTRACT_BOOT_TIME g_boot
#include "../src/archive_extract.c"

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

/* ---- what the helper gives archive_extract.c ---- */

struct ava1_op_ctx {
    volatile int cancelled;
    char message[256];
};
int ava1_op_cancelled(const ava1_op_ctx_t *c) { return c->cancelled; }
void ava1_op_set_total(ava1_op_ctx_t *c, uint64_t files, uint64_t bytes) { (void)c, (void)files, (void)bytes; }
void ava1_op_add(ava1_op_ctx_t *c, uint64_t files, uint64_t bytes) { (void)c, (void)files, (void)bytes; }
void ava1_op_message(ava1_op_ctx_t *c, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(c->message, sizeof c->message, fmt, ap);
    va_end(ap);
}
int ava1_op_set_result(ava1_op_ctx_t *c, const void *body, size_t len) { return (void)c, (void)body, (void)len, 0; }
int ava1_op_register(uint8_t op, ava1_op_fn fn, void *arg) { return (void)op, (void)fn, (void)arg, 0; }

int fsj_json_str(const char *json, const char *key, char *out, size_t cap) {
    return webui_json_str(json, strlen(json), key, out, cap) == 1;
}
int fsj_json_u64(const char *json, const char *key, uint64_t *out) {
    int b = 0;
    if (webui_json_u64(json, strlen(json), key, out) == 1) return 1;
    if (webui_json_bool(json, strlen(json), key, &b) != 1) return 0;
    *out = (uint64_t)b;
    return 1;
}
int fsj_json_present(const char *json, const char *key) { return (void)json, (void)key, 0; }
int fsj_normalize_path(char *path) { return path[0] == '/' && !strstr(path, "/..") ? 0 : -1; }
int fsj_path_is_root(const char *path) { return strcmp(path, "/") == 0; }
static char g_root[256];
int fsj_rm_rf(const char *path, int depth, const fsj_hooks_t *h) {
    char cmd[1200];
    (void)depth;
    (void)h;
    if (strncmp(path, g_root, strlen(g_root)) != 0) return -1;
    snprintf(cmd, sizeof cmd, "rm -r '%s'", path);
    return system(cmd) == 0 ? 0 : -1;
}
int is_path_allowed(const char *p) { return strncmp(p, g_root, strlen(g_root)) == 0; }
int path_tree_op_refused(const char *p) { return (void)p, 0; }
int console_convert_building(void) { return 0; }
static const char *g_proc_name = "SceShellUI";
int proc_name_by_pid(int pid, char *out, size_t cap) { return (void)pid, snprintf(out, cap, "%s", g_proc_name), 0; }
void crypto_wipe(void *p, size_t n) { memset(p, 0, n); }
unsigned char ps5upload_extractor_elf[4] = {0x7f, 'E', 'L', 'F'};
unsigned int ps5upload_extractor_elf_len = 4;

/* ---- the loader and the extractor ---- */

typedef enum {
    FAKE_THEIRS,      /* the folder appears with another job's file in it; refused as existing */
    FAKE_THEIRS_LIST, /* the same during a listing, which then fails */
    FAKE_OURS,        /* the extractor makes the folder, writes into it and fails */
    FAKE_OURS_DIES    /* it makes the folder, says so once and is gone */
} fake_t;
static fake_t g_fake;
static int g_listen;
static char g_dest[400], g_file[500];
static pid_t g_alive;

static void put_file(const char *path, const char *text) {
    FILE *f = fopen(path, "w");
    if (!f) return;
    fputs(text, f);
    fclose(f);
}

static void put_status(const char *id, long pid, const char *state, const char *message, int created) {
    char text[600];
    snprintf(text, sizeof text,
             "{\"id\":\"%s\",\"pid\":%ld,\"state\":\"%s\",\"files_done\":0,\"created_dest\":%s,\"current\":\"\","
             "\"message\":\"%s\"}\n", id, pid, state, created ? "true" : "false", message);
    put_file(EXTRACT_STATUS ".tmp", text);
    rename(EXTRACT_STATUS ".tmp", EXTRACT_STATUS);
}

static void *fake_main(void *arg) {
    char req[2048], id[64] = "", sink[64];
    int fd = accept(g_listen, NULL, NULL);
    (void)arg;
    while (read(fd, sink, sizeof sink) > 0) {}
    close(fd);
    if (read_small(EXTRACT_REQUEST, req, sizeof req) <= 0 || !fsj_json_str(req, "id", id, sizeof id)) return NULL;
    unlink(EXTRACT_REQUEST);
    mkdir(g_dest, 0777);
    put_file(g_file, "bytes");
    switch (g_fake) {
    case FAKE_THEIRS: put_status(id, (long)g_alive, "failed", "fs_extract_destination_exists", 0); break;
    case FAKE_THEIRS_LIST: put_status(id, (long)g_alive, "failed", "fs_extract_wrong_password", 0); break;
    case FAKE_OURS: put_status(id, (long)g_alive, "failed", "fs_extract_corrupt", 1); break;
    case FAKE_OURS_DIES: {
        pid_t p = fork();
        if (p == 0) _exit(0);
        waitpid(p, NULL, 0);
        put_status(id, (long)p, "running", "", 1);
        break;
    }
    }
    return NULL;
}

static int run_op(fake_t fake, const char *extra, ava1_op_ctx_t *c) {
    char args[1200];
    pthread_t t;
    int st;
    memset(c, 0, sizeof *c);
    g_fake = fake;
    snprintf(args, sizeof args, "{\"path\":\"%s/Game.zip\",\"dest\":\"%s\"%s}", g_root, g_dest, extra);
    if (pthread_create(&t, NULL, fake_main, NULL) != 0) return -1;
    st = archive_extract_op(NULL, c, (const uint8_t *)args, strlen(args));
    pthread_join(t, NULL);
    return st;
}

/* An operation refused before anything is started. */
static int run_op_busy(ava1_op_ctx_t *c) {
    char args[1200];
    memset(c, 0, sizeof *c);
    snprintf(args, sizeof args, "{\"path\":\"%s/Game.zip\",\"dest\":\"%s/Other\"}", g_root, g_root);
    return archive_extract_op(NULL, c, (const uint8_t *)args, strlen(args));
}

int main(void) {
    char tmpl[] = "/tmp/ps5u-extract-XXXXXX", p[400];
    struct sockaddr_in a;
    socklen_t al = sizeof a;
    ava1_op_ctx_t c;
    if (!mkdtemp(tmpl)) {
        perror("mkdtemp");
        return 1;
    }
    snprintf(g_root, sizeof g_root, "%s", tmpl);
    snprintf(g_dest, sizeof g_dest, "%s/Game", g_root);
    snprintf(g_file, sizeof g_file, "%s/file", g_dest);
    snprintf(p, sizeof p, "%s/Game.zip", g_root);
    put_file(p, "PK");
    g_listen = socket(AF_INET, SOCK_STREAM, 0);
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(g_listen, (struct sockaddr *)&a, sizeof a) != 0 || listen(g_listen, 4) != 0 ||
        getsockname(g_listen, (struct sockaddr *)&a, &al) != 0) {
        perror("listen");
        return 1;
    }
    g_loader_port = ntohs(a.sin_port);
    g_alive = fork(); /* a live pid that is not this process, for a status to name */
    if (g_alive == 0)
        for (;;) pause();

    CHECK(run_op(FAKE_THEIRS, "", &c) == AVA1_ERR_IO);
    CHECK(strcmp(c.message, "fs_extract_destination_exists") == 0);
    CHECK(access(g_file, F_OK) == 0);
    (void)fsj_rm_rf(g_dest, 0, NULL);

    CHECK(run_op(FAKE_THEIRS_LIST, ",\"list\":true", &c) == AVA1_ERR_IO);
    CHECK(access(g_file, F_OK) == 0);
    (void)fsj_rm_rf(g_dest, 0, NULL);

    CHECK(run_op(FAKE_OURS, "", &c) == AVA1_ERR_IO);
    CHECK(access(g_dest, F_OK) != 0);

    CHECK(run_op(FAKE_OURS_DIES, "", &c) == AVA1_ERR_IO);
    CHECK(strcmp(c.message, "fs_extract_died") == 0);
    CHECK(access(g_dest, F_OK) != 0);

    /* A power cut left "running" and a record, and another process has the extractor's pid now. */
    {
        char rec[700];
        (void)mkdir(EXTRACT_DIR, 0700);
        mkdir(g_dest, 0777);
        put_file(g_file, "half");
        put_status("aa", (long)g_alive, "running", "", 1);
        snprintf(rec, sizeof rec, "%ld %ld 1 0\n%s\n", (long)g_alive, (long)g_alive, g_dest);
        put_file(EXTRACT_RECORD, rec);
        /* this boot: it runs, whatever its name */
        CHECK(run_op_busy(&c) == AVA1_ERR_BUSY && strcmp(c.message, "fs_extract_busy") == 0);
        CHECK(access(g_file, F_OK) == 0);
        /* an earlier boot by the clock, but the process is named as our extractor: it runs */
        g_boot = (unsigned long long)time(NULL) + 3600;
        g_proc_name = EXTRACT_PROC_NAME;
        CHECK(run_op_busy(&c) == AVA1_ERR_BUSY && access(g_file, F_OK) == 0);
        /* an earlier boot and somebody else's process: the half-made folder goes, extracting works */
        g_proc_name = "SceShellUI";
        archive_extract_sweep(); /* as the helper's start does */
        CHECK(access(g_dest, F_OK) != 0);
        CHECK(run_op(FAKE_OURS, "", &c) == AVA1_ERR_IO);
        CHECK(strcmp(c.message, "fs_extract_busy") != 0);
        CHECK(access(g_dest, F_OK) != 0);
        g_boot = 0;
    }

    kill(g_alive, SIGKILL);
    waitpid(g_alive, NULL, 0);
    snprintf(p, sizeof p, "rm -rf '%s' '" EXTRACT_DIR "'", g_root);
    CHECK(system(p) == 0);
    if (failures) {
        fprintf(stderr, "archive_extract_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("archive_extract_selftest: ok\n");
    return 0;
}
