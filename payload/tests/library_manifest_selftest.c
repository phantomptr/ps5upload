/* Host self-test of the shared library cache's manifest (payload/src/library_manifest.c, built as it
 * is, with the journal): rev rises with a new scan result and with our own writes (and says
 * library.changed), if_rev answers not_modified, a stale source starts one rescan and a second ask
 * joins it, revs survive a restart, and bad sources are refused. */
#include "console_events.h"
#include "library_manifest.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static int g_fail;
#define CHECK(c)                                                                                                        \
    do {                                                                                                                \
        if (!(c)) {                                                                                                     \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);                                                \
            g_fail = 1;                                                                                                 \
        }                                                                                                               \
    } while (0)

static char g_dir[256];
static int g_rescans;
static int fake_rescan(const char *source, const char *by) {
    (void)source;
    (void)by;
    g_rescans++;
    return 1;
}

static void write_result(const char *source, int items, long long mtime) {
    char path[400];
    FILE *f;
    int i;
    struct timespec ts[2];
    snprintf(path, sizeof path, "%s/%s.json", g_dir, source);
    f = fopen(path, "w");
    if (!f) {
        g_fail = 1;
        return;
    }
    fprintf(f, "{\"source\":\"%s\",\"complete\":true,\"items\":[", source);
    for (i = 0; i < items; i++) fprintf(f, "%s{\"kind\":\"pkg\",\"path\":\"/data/g%d.pkg\"}", i ? "," : "", i);
    fprintf(f, "]}");
    fclose(f);
    ts[0].tv_sec = ts[1].tv_sec = (time_t)mtime;
    ts[0].tv_nsec = ts[1].tv_nsec = 0;
    (void)utimensat(AT_FDCWD, path, ts, 0);
}

static uint64_t rev_in(const char *s) {
    const char *p = strstr(s, "\"rev\":");
    return p ? strtoull(p + 6, NULL, 10) : 0;
}

int main(void) {
    static char out[LIBMAN_REPLY_MAX];
    uint64_t r1, r2, s0;
    char body[160];
    snprintf(g_dir, sizeof g_dir, "/tmp/ps5u-libman-%d", (int)getpid());
    mkdir(g_dir, 0777);
    libman_set_dir(g_dir);
    libman_set_rescan(fake_rescan);
    cev_reset(1, 1);
    /* unknown and bad sources */
    CHECK(libman_call("Desktop", "{\"op\":\"get\",\"source\":\"console\"}", 32, out, sizeof out) > 0 &&
          strstr(out, "unknown_source"));
    CHECK(libman_call("Desktop", "{\"op\":\"get\",\"source\":\"../x\"}", 29, out, sizeof out) > 0 && strstr(out, "bad_source"));
    /* a fresh scan result */
    write_result("console", 3, (long long)time(NULL) - 10);
    CHECK(libman_call("Desktop", "{\"op\":\"get\",\"source\":\"console\"}", 32, out, sizeof out) > 0);
    r1 = rev_in(out);
    CHECK(r1 > 0 && strstr(out, "\"count\":3") && strstr(out, "\"stale\":false") && strstr(out, "console.json"));
    /* if_rev: not modified */
    snprintf(body, sizeof body, "{\"op\":\"get\",\"source\":\"console\",\"if_rev\":%llu}", (unsigned long long)r1);
    CHECK(libman_call("Desktop", body, strlen(body), out, sizeof out) > 0 && strstr(out, "\"not_modified\":true"));
    /* our own write under a console root: rev rises and the journal says so */
    s0 = cev_seq();
    libman_touched(NULL, "/data/games/X");
    r2 = libman_rev("console");
    CHECK(r2 == r1 + 1);
    CHECK(cev_since(s0, 1, 0, NULL, 0, out, sizeof out) > 0 && strstr(out, "library.changed") &&
          strstr(out, "/data/games/X"));
    libman_touched(NULL, "/data/ps5upload/x"); /* never walked: no change */
    CHECK(libman_rev("console") == r2);
    /* a new result file bumps it again */
    write_result("console", 5, (long long)time(NULL) - 5);
    CHECK(libman_rev("console") == r2 + 1);
    /* a stale share with refresh: one rescan; asking again while it runs joins it */
    write_result("abcdabcdabcdabcd", 2, (long long)time(NULL) - 7 * 3600);
    CHECK(libman_call("Phone", "{\"op\":\"get\",\"source\":\"abcdabcdabcdabcd\",\"refresh\":true}", 55, out, sizeof out) > 0 &&
          strstr(out, "\"stale\":true") && strstr(out, "\"scanning\":true"));
    CHECK(g_rescans == 1);
    CHECK(libman_call("Phone", "{\"op\":\"rescan\",\"source\":\"abcdabcdabcdabcd\"}", 44, out, sizeof out) > 0 &&
          strstr(out, "\"joined\":true"));
    CHECK(g_rescans == 1);
    /* list */
    CHECK(libman_call("Phone", "{\"op\":\"list\"}", 13, out, sizeof out) > 0 && strstr(out, "\"source\":\"console\"") &&
          strstr(out, "\"source\":\"abcdabcdabcdabcd\"") && strstr(out, "\"scanned_by\":\"Phone\""));
    /* revs survive a restart */
    libman_set_dir(g_dir);
    CHECK(libman_rev("console") == r2 + 1);
    {
        char cmd[400];
        snprintf(cmd, sizeof cmd, "rm -rf %s", g_dir);
        if (system(cmd) != 0) g_fail = 1;
    }
    if (g_fail) return 1;
    printf("library manifest selftest: ok\n");
    return 0;
}
