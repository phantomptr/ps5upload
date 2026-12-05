/* Host self-test for the record of "Download to PS5" files in flight (src/dl_inflight.c): a
 * .part left by a helper that stopped part way is removed at the next start, and nothing else. */
#include "dl_inflight.h"

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

static int failures;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            failures++;                                                  \
        }                                                                \
    } while (0)

static char root[] = "/tmp/ps5upload-dl-inflight-XXXXXX";
static char refused[512];

/* The write rule: everything under the test folder except one refused folder. */
static int may_write(const char *p) {
    return strncmp(p, root, strlen(root)) == 0 && strncmp(p, refused, strlen(refused)) != 0;
}

static void touch(const char *p, time_t mtime) {
    struct timeval tv[2];
    int fd = open(p, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd >= 0) {
        if (write(fd, "x", 1) != 1) failures++;
        close(fd);
    }
    tv[0].tv_sec = tv[1].tv_sec = mtime;
    tv[0].tv_usec = tv[1].tv_usec = 0;
    (void)utimes(p, tv);
}

static int g_keep_calls;
static char g_keep_path[512];
/* Keeps exactly one path: a download can continue it. */
static int keep_one(const char *part) {
    g_keep_calls++;
    return strcmp(part, g_keep_path) == 0;
}

static int exists(const char *p) {
    struct stat st;
    return lstat(p, &st) == 0;
}

static void path(char *out, const char *rel) { snprintf(out, 512, "%s/%s", root, rel); }

static int record_has(const char *state, const char *p) {
    char buf[8192], line[600];
    FILE *f = fopen(state, "r");
    size_t n;
    if (!f) return 0;
    n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = '\0';
    snprintf(line, sizeof line, "%s\n", p);
    return strstr(buf, line) != NULL;
}

int main(void) {
    char state[512], dl[512], gone_dir[512], refused_part[512];
    char old_part[512], young_part[512], other[512], unlisted[512], link[512], folder[512];
    char gone[512], unmounted[512], wrong_name[512], cut[512], live[512];
    const time_t now = time(NULL), old = now - 3600;
    FILE *f;

    if (!mkdtemp(root)) {
        perror("mkdtemp");
        return 1;
    }

    /* the name check: exactly the pattern console_download.c makes */
    CHECK(dl_inflight_name_ok("/data/x/.ps5upload-dl-0123456789abcdef.part"));
    CHECK(!dl_inflight_name_ok("data/x/.ps5upload-dl-0123456789abcdef.part"));
    CHECK(!dl_inflight_name_ok("/data/x/.ps5upload-dl-0123456789ABCDEF.part"));
    CHECK(!dl_inflight_name_ok("/data/x/.ps5upload-dl-0123456789abcde.part"));
    CHECK(!dl_inflight_name_ok("/data/x/.ps5upload-dl-0123456789abcdef0.part"));
    CHECK(!dl_inflight_name_ok("/data/x/.ps5upload-dl-0123456789abcdef.part.bak"));
    CHECK(!dl_inflight_name_ok("/data/x/ps5upload-dl-0123456789abcdef.part"));
    CHECK(!dl_inflight_name_ok("/data/x/game.pkg"));
    CHECK(!dl_inflight_name_ok("/data/../etc/.ps5upload-dl-0123456789abcdef.part"));
    CHECK(!dl_inflight_name_ok("/data/./x/.ps5upload-dl-0123456789abcdef.part"));
    CHECK(!dl_inflight_name_ok("/data//x/.ps5upload-dl-0123456789abcdef.part"));
    CHECK(!dl_inflight_name_ok("/.ps5upload-dl-0123456789abcdef.part"));
    CHECK(!dl_inflight_name_ok(NULL));

    path(state, "downloads_inflight.txt");
    path(dl, "dl");
    path(refused, "refused");
    path(gone_dir, "gone");
    mkdir(dl, 0755);
    mkdir(refused, 0755);
    path(old_part, "dl/.ps5upload-dl-00000000000000a1.part");
    path(young_part, "dl/.ps5upload-dl-00000000000000a2.part");
    path(other, "dl/game.pkg");
    path(unlisted, "dl/.ps5upload-dl-00000000000000a3.part");
    path(link, "dl/.ps5upload-dl-00000000000000a4.part");
    path(folder, "dl/.ps5upload-dl-00000000000000a5.part");
    path(gone, "dl/.ps5upload-dl-00000000000000a6.part");
    path(unmounted, "gone/.ps5upload-dl-00000000000000a7.part");
    path(refused_part, "refused/.ps5upload-dl-00000000000000a8.part");
    path(wrong_name, "dl/game.pkg.part");
    path(cut, "dl/.ps5upload-dl-00000000000000a9.part");
    path(live, "dl/.ps5upload-dl-00000000000000b0.part");

    touch(old_part, old);
    touch(young_part, now - 30);
    touch(other, old);
    touch(unlisted, old);
    touch(wrong_name, old);
    touch(refused_part, old);
    touch(cut, old);
    CHECK(symlink(other, link) == 0); /* a link with the right name: neither it nor its target goes */
    mkdir(folder, 0755);              /* a folder with the right name stays */

    /* What a run that stopped part way left in the record; its last line was cut mid-write. */
    f = fopen(state, "w");
    if (!f) return 1;
    fprintf(f, "%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n/relative/../x\n%s", old_part, young_part, other,
            link, folder, gone, unmounted, refused_part, wrong_name, old_part, cut);
    fclose(f);

    /* the start: only the old recorded .part goes */
    dl_inflight_open(state, may_write, now);
    CHECK(!exists(old_part));
    CHECK(exists(young_part));
    CHECK(exists(other));
    CHECK(exists(unlisted));
    CHECK(exists(link) && exists(other));
    CHECK(exists(folder));
    CHECK(exists(refused_part));
    CHECK(exists(wrong_name));
    CHECK(exists(cut));
    /* kept for a later sweep: the young one, and the one whose drive is not there */
    CHECK(dl_inflight_count() == 2);
    CHECK(record_has(state, young_part));
    CHECK(record_has(state, unmounted));
    CHECK(!record_has(state, old_part));

    /* this run's download is never swept, however old its file looks */
    CHECK(dl_inflight_add(live) == 0);
    touch(live, old);
    CHECK(record_has(state, live));
    CHECK(dl_inflight_sweep(now + 2 * DL_INFLIGHT_MIN_AGE) == 1); /* the young one, now old */
    CHECK(!exists(young_part));
    CHECK(exists(live));
    CHECK(record_has(state, live) && record_has(state, unmounted));

    /* a bad name is never recorded */
    CHECK(dl_inflight_add(other) == -1);
    CHECK(dl_inflight_add("/x/../.ps5upload-dl-00000000000000b1.part") == -1);

    /* the helper restarts while `live` is in flight: the next start removes it */
    dl_inflight_open(state, may_write, now);
    CHECK(!exists(live));
    CHECK(dl_inflight_count() == 1); /* only the unmounted drive's */

    /* a download that ended takes itself out of the record */
    {
        char done[512];
        path(done, "dl/.ps5upload-dl-00000000000000c1.part");
        CHECK(dl_inflight_add(done) == 0);
        CHECK(record_has(state, done));
        dl_inflight_remove(done);
        CHECK(!record_has(state, done));
    }

    /* the drive comes back with the file: it is removed at the sweep after that */
    mkdir(gone_dir, 0755);
    touch(unmounted, old);
    CHECK(dl_inflight_sweep(now) == 1);
    CHECK(!exists(unmounted));
    CHECK(dl_inflight_count() == 0);
    CHECK(!exists(state)); /* an empty record leaves no file */

    /* no write rule: nothing is ever deleted */
    {
        char p[512];
        path(p, "dl/.ps5upload-dl-00000000000000d1.part");
        touch(p, old);
        f = fopen(state, "w");
        if (f) {
            fprintf(f, "%s\n", p);
            fclose(f);
        }
        dl_inflight_open(state, NULL, now);
        CHECK(exists(p));
        unlink(p);
    }
    /* Kept leftovers: a download stopped with its pieces kept (release) is not removed while
     * keep() says a download can continue it, and is removed once it no longer says so. */
    {
        char a[512], b[512];
        path(a, "dl/.ps5upload-dl-00000000000000e1.part");
        path(b, "dl/.ps5upload-dl-00000000000000e2.part");
        unlink(state);
        dl_inflight_set_keep(keep_one);
        dl_inflight_open(state, may_write, now);
        CHECK(dl_inflight_add(a) == 0 && dl_inflight_add(b) == 0);
        touch(a, old);
        touch(b, old);
        dl_inflight_release(a); /* kept to continue */
        dl_inflight_release(b);
        snprintf(g_keep_path, sizeof g_keep_path, "%s", a);
        g_keep_calls = 0;
        CHECK(dl_inflight_sweep(now) == 1);
        CHECK(exists(a) && !exists(b) && g_keep_calls >= 1);
        CHECK(record_has(state, a) && !record_has(state, b));
        /* A new helper run: still kept, from the record. */
        dl_inflight_open(state, may_write, now);
        CHECK(exists(a) && record_has(state, a));
        /* Continued: the download owns it again, and the sweep leaves it alone whatever keep says. */
        CHECK(dl_inflight_add(a) == 0);
        g_keep_path[0] = '\0';
        CHECK(dl_inflight_sweep(now) == 0 && exists(a));
        /* Stopped again, and now too old to continue (keep says no): removed. */
        dl_inflight_release(a);
        CHECK(dl_inflight_sweep(now) == 1 && !exists(a) && !record_has(state, a));
        /* A released path that is still being written (recent) is not removed either way. */
        touch(b, now);
        CHECK(dl_inflight_add(b) == 0);
        dl_inflight_release(b);
        CHECK(dl_inflight_sweep(now) == 0 && exists(b));
        unlink(b);
        dl_inflight_set_keep(NULL);
    }
    dl_inflight_open(NULL, NULL, now);

    {
        char cmd[600];
        snprintf(cmd, sizeof cmd, "rm -rf '%s'", root);
        if (system(cmd) != 0) fprintf(stderr, "could not remove %s\n", root);
    }
    if (failures) {
        fprintf(stderr, "dl_inflight: %d failure(s)\n", failures);
        return 1;
    }
    printf("dl_inflight: ok\n");
    return 0;
}
