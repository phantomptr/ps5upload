/* Host self-test for the helper's folders on /data (data_root.h): they are made and kept; a file in
 * the place of the root or of a folder inside it is moved aside to <name>.broken-<time> with what it
 * held, and only that; a symbolic link, or a failure that renaming cannot cure, is left alone; every
 * failure and rename is a startup.log line. A folder the disk damaged (EINVAL on listing, as seen on
 * a PS5) cannot be made on the host: data_root_damage_errno is tested for it instead.
 *
 * start_tracef is stubbed here, so the lines can be read back and no BSD-only code is linked. */
#include <assert.h>
#include <dirent.h>
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "data_root.h"
#include "start_trace.h"

static char g_trace[8192];

/* Like the real one, it leaves errno as it found it. */
void start_tracef(const char *fmt, ...) {
    int saved = errno;
    size_t len = strlen(g_trace);
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(g_trace + len, sizeof g_trace - len, fmt, ap);
    va_end(ap);
    len = strlen(g_trace);
    if (len + 1 < sizeof g_trace) strcat(g_trace, "\n");
    errno = saved;
}

static char g_tmp[256], g_root[300], g_run[320], g_dbg[320];
static const char *g_subs[2];

static int is_dir(const char *p) {
    struct stat st;
    return stat(p, &st) == 0 && S_ISDIR(st.st_mode);
}

static void write_file(const char *path, const char *text) {
    FILE *f = fopen(path, "wb");
    assert(f);
    fputs(text, f);
    fclose(f);
}

static int file_is(const char *path, const char *text) {
    char buf[256];
    size_t n;
    FILE *f = fopen(path, "rb");
    if (!f) return 0;
    n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = '\0';
    return strcmp(buf, text) == 0;
}

/* How many entries of `dir` start with `prefix`; the last one's full path goes to `out`. */
static int count_prefixed(const char *dir, const char *prefix, char *out, size_t cap) {
    DIR *d = opendir(dir);
    struct dirent *e;
    int n = 0;
    assert(d);
    while ((e = readdir(d)) != NULL) {
        if (strncmp(e->d_name, prefix, strlen(prefix)) != 0) continue;
        n++;
        if (out) snprintf(out, cap, "%s/%s", dir, e->d_name);
    }
    closedir(d);
    return n;
}

static void rm_rf(const char *path) {
    char cmd[700];
    snprintf(cmd, sizeof cmd, "chmod -R u+rwx '%s' 2>/dev/null; rm -rf '%s'", path, path);
    assert(system(cmd) == 0);
}

static void reset(void) {
    rm_rf(g_tmp);
    assert(mkdir(g_tmp, 0700) == 0);
    g_trace[0] = '\0';
}

static int ensure(void) { return data_root_ensure(g_root, g_subs, 2); }

static void test_make_and_keep(void) {
    char kept[340];
    reset();
    assert(ensure() == 0);
    assert(is_dir(g_root) && is_dir(g_run) && is_dir(g_dbg));
    assert(g_trace[0] == '\0');
    snprintf(kept, sizeof kept, "%s/settings.json", g_root);
    write_file(kept, "{}");
    assert(ensure() == 0);
    assert(file_is(kept, "{}"));
    assert(count_prefixed(g_tmp, "ps5upload.broken-", NULL, 0) == 0);
    assert(g_trace[0] == '\0');
}

static void test_file_in_place_of_root(void) {
    char aside[400], want[340];
    reset();
    write_file(g_root, "not a folder");
    assert(ensure() == 0);
    assert(is_dir(g_root) && is_dir(g_run) && is_dir(g_dbg));
    assert(count_prefixed(g_tmp, "ps5upload.broken-", aside, sizeof aside) == 1);
    assert(file_is(aside, "not a folder"));
    snprintf(want, sizeof want, "DATA_ROOT_MKDIR_FAIL %s errno=%d\n", g_root, ENOTDIR);
    assert(strstr(g_trace, want));
    assert(strstr(g_trace, "DATA_ROOT_SET_ASIDE "));
}

/* What was in the way is gone when it is looked at again: nothing is moved, and the start goes on. */
static void gone_meanwhile(void) { (void)unlink(g_root); }

static void test_trouble_that_passes(void) {
    void (*before)(void) = data_root_pause;
    reset();
    write_file(g_root, "gone in a moment");
    data_root_pause = gone_meanwhile;
    assert(ensure() == 0);
    data_root_pause = before;
    assert(is_dir(g_root) && is_dir(g_run) && is_dir(g_dbg));
    assert(count_prefixed(g_tmp, "ps5upload.broken-", NULL, 0) == 0);
    assert(!strstr(g_trace, "DATA_ROOT_SET_ASIDE"));
}

static void test_file_in_place_of_subdir(void) {
    char kept[340], aside[400];
    reset();
    assert(mkdir(g_root, 0777) == 0);
    snprintf(kept, sizeof kept, "%s/settings.json", g_root);
    write_file(kept, "{}");
    write_file(g_run, "stray");
    assert(ensure() == 0);
    assert(is_dir(g_run) && is_dir(g_dbg));
    assert(file_is(kept, "{}")); /* the root stayed where it was */
    assert(count_prefixed(g_tmp, "ps5upload.broken-", NULL, 0) == 0);
    assert(count_prefixed(g_root, "runtime.broken-", aside, sizeof aside) == 1);
    assert(file_is(aside, "stray"));
}

static void test_link_left_alone(void) {
    char target[320];
    struct stat st;
    reset();
    snprintf(target, sizeof target, "%s/elsewhere", g_tmp);
    assert(symlink(target, g_root) == 0); /* points at nothing yet, e.g. a drive not mounted */
    errno = 0;
    assert(ensure() == -1);
    assert(errno != 0);
    assert(lstat(g_root, &st) == 0 && S_ISLNK(st.st_mode));
    assert(count_prefixed(g_tmp, "ps5upload.broken-", NULL, 0) == 0);
    assert(strstr(g_trace, "DATA_ROOT_MKDIR_FAIL "));
    assert(!strstr(g_trace, "SET_ASIDE"));
}

static void test_no_permission_left_alone(void) {
    if (geteuid() == 0) {
        printf("  (no-permission cases skipped: running as root)\n");
        return;
    }
    reset();
    assert(mkdir(g_root, 0555) == 0);
    errno = 0;
    assert(ensure() == -1);
    assert(errno == EACCES);
    assert(is_dir(g_root) && !is_dir(g_run));
    assert(count_prefixed(g_tmp, "ps5upload.broken-", NULL, 0) == 0);
    assert(!strstr(g_trace, "SET_ASIDE"));

    /* A file in the way that cannot be renamed for lack of permission: the root is not moved
     * instead, as EACCES says nothing about damage. */
    reset();
    assert(mkdir(g_root, 0777) == 0);
    write_file(g_run, "stray");
    assert(chmod(g_root, 0555) == 0);
    errno = 0;
    assert(ensure() == -1);
    assert(errno == ENOTDIR);
    assert(file_is(g_run, "stray"));
    assert(count_prefixed(g_tmp, "ps5upload.broken-", NULL, 0) == 0);
    assert(strstr(g_trace, "DATA_ROOT_SET_ASIDE_FAIL "));
}

static void test_damage_errno(void) {
    assert(data_root_damage_errno(EINVAL));
    assert(data_root_damage_errno(EBADF));
    assert(data_root_damage_errno(EIO));
    assert(data_root_damage_errno(ENOTDIR));
    assert(!data_root_damage_errno(0));
    assert(!data_root_damage_errno(EACCES));
    assert(!data_root_damage_errno(EPERM));
    assert(!data_root_damage_errno(ENOSPC));
    assert(!data_root_damage_errno(EROFS));
    assert(!data_root_damage_errno(ENOENT));
    assert(!data_root_damage_errno(ENOMEM));
    assert(!data_root_damage_errno(EMFILE));
}

int main(void) {
    const char *base = getenv("TMPDIR");
    snprintf(g_tmp, sizeof g_tmp, "%s/ps5upload-data-root-%d", base && *base ? base : "/tmp", (int)getpid());
    snprintf(g_root, sizeof g_root, "%s/ps5upload", g_tmp);
    snprintf(g_run, sizeof g_run, "%s/runtime", g_root);
    snprintf(g_dbg, sizeof g_dbg, "%s/debug", g_root);
    g_subs[0] = g_run;
    g_subs[1] = g_dbg;
    test_damage_errno();
    test_make_and_keep();
    test_file_in_place_of_root();
    test_trouble_that_passes();
    test_file_in_place_of_subdir();
    test_link_left_alone();
    test_no_permission_left_alone();
    rm_rf(g_tmp);
    printf("data_root selftest: OK\n");
    return 0;
}
