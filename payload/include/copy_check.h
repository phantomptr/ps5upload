/* "Check the copy" on the console (Minion, R3): the same checks and verdicts as the app's copy check
 * (engine/crates/ps5upload-engine/src/collection_check_api.rs), for a copy on the console's own drives:
 *
 *   pkg     the package's own header against the file's length (cut short: "truncated", have/need,
 *           ps5upload-pkg declared_size_from, ported), then every byte read start to end ("bytes")
 *   folder  sce_sys/param.json or param.sfo and eboot.bin looked for, then every file read back
 *           ("files")
 *   image, archive, anything else: every byte read start to end ("bytes")
 *
 * Not done here (the app does it on the computer): a PS5 debug package's data blocks against its
 * digests (that needs its decryption), reading an image's files through its filesystem, and an
 * archive's checksums. The verdict says which method was used, as the app's does.
 *
 * Host-tested in payload/tests/copy_check_selftest.c. */
#ifndef PS5UPLOAD_COPY_CHECK_H
#define PS5UPLOAD_COPY_CHECK_H

#include <stddef.h>
#include <stdint.h>

#define CC_PROBLEMS_MAX 16
#define CC_PATH_MAX 1024

typedef struct {
    char file[256];   /* the file it is about, relative to a folder; "" for the copy itself */
    char what[160];
} cc_problem_t;

typedef struct {
    /* written by the check, read by the status route (under the caller's lock) */
    char method[8];         /* pkg reads as "bytes" (header + bytes), folder "files" */
    uint64_t bytes_done, bytes_total, files_done, files_total;
    int nproblems;
    cc_problem_t problems[CC_PROBLEMS_MAX];
    /* the worst damage: "" none, "truncated" (have, need) */
    char damage[16];
    uint64_t have, need;
    volatile int cancel;
    /* called after every chunk read (may be NULL): the caller renews its read lease there */
    void (*tick)(void *arg);
    void *tick_arg;
} cc_state_t;

/* The length a package must have by its own header, 0 when it declares none or is no package.
 * `rd` reads `n` bytes at `off` into buf: 0 on success. `size` is the file's length. */
typedef int (*cc_read_fn)(void *ctx, uint64_t off, void *buf, size_t n);
uint64_t cc_pkg_declared_size(cc_read_fn rd, void *ctx, uint64_t size);

/* Runs the check of `path` ("pkg", "folder", or anything else for bytes) on this machine's files.
 * 0 checked (problems, if any, in st), 1 cancelled, -1 could not be checked at all (why). */
int cc_run(const char *path, const char *kind, cc_state_t *st, char *why, size_t why_cap);

#endif
