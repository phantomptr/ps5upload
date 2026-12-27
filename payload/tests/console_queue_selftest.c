/* console_queue (#982): order, cancel, move to top, failures that do not stop the rest, waiting
 * for the console's one install, and what a helper restart leaves. Host build. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "console_queue.h"

static int failures;
#define CHECK(expr)                                                         \
    do {                                                                    \
        if (!(expr)) {                                                      \
            fprintf(stderr, "%s:%d: CHECK(%s)\n", __FILE__, __LINE__, #expr); \
            failures++;                                                     \
        }                                                                   \
    } while (0)

static char json[256 * 1024];
static char file[256 * 1024];

static uint32_t next_id(void) {
    cq_item_t it;
    if (!cq_take_next(&it, 100, 0)) return 0;
    return it.id;
}

static void test_order_and_failures_go_on(void) {
    long a, b, c;
    cq_reset();
    a = cq_add(CQ_COPY, "smb://nas/Games/A", "/data/games/A", "A", "k:A", 0, 10);
    b = cq_add(CQ_INSTALL, "/data/pkg/B.pkg", NULL, "B", "k:B", 0, 11);
    c = cq_add(CQ_COPY, "smb://nas/Games/C", "/data/games/C", "C", "k:C", 0, 12);
    CHECK(a > 0 && b > a && c > b);
    /* the same item twice is one item */
    CHECK(cq_add(CQ_COPY, "smb://nas/Games/A", "/data/games/A", "A", "k:A", 0, 13) == a);
    /* the same source to another folder is another */
    CHECK(cq_add(CQ_COPY, "smb://nas/Games/A", "/mnt/ext0/A", "A", "k:A", 0, 13) > c);
    CHECK(cq_add(CQ_COPY, "smb://nas/x", NULL, "x", "", 0, 1) == -1);
    CHECK(cq_add(9, "smb://nas/x", "/d", "x", "", 0, 1) == -1);
    CHECK((long)next_id() == a);
    /* one at a time */
    CHECK(next_id() == 0);
    cq_finish((uint32_t)a, CQ_FAILED, "smb_no_space", 20);
    /* a failure does not stop the queue */
    CHECK((long)next_id() == b);
    cq_finish((uint32_t)b, CQ_DONE, NULL, 30);
    CHECK((long)next_id() == c);
    CHECK(cq_json(json, sizeof json, 40) > 0);
    CHECK(strstr(json, "\"error\":\"smb_no_space\"") != NULL);
    /* finished first, then the running one, then the pending ones */
    {
        const char *pa = strstr(json, "\"name\":\"A\""), *pb = strstr(json, "\"name\":\"B\""), *pc = strstr(json, "\"name\":\"C\"");
        CHECK(pa && pb && pc && pa < pb && pb < pc);
    }
    CHECK(strstr(json, "\"state\":\"running\",\"step\":0") != NULL);
    CHECK(cq_clear_finished() == 2);
    CHECK(cq_json(json, sizeof json, 40) > 0);
    CHECK(strstr(json, "\"name\":\"B\"") == NULL);
}

/* #1096: one ended item is removed on its own (an old failure dismissed on its card); a pending or
 * running one is not, and the others stay */
static void test_dismiss(void) {
    long a, b, c;
    cq_reset();
    a = cq_add(CQ_INSTALL, "/data/pkg/A.pkg", NULL, "A", "k:A", 0, 1);
    b = cq_add(CQ_INSTALL, "/data/pkg/B.pkg", NULL, "B", "k:B", 0, 2);
    c = cq_add(CQ_INSTALL, "/data/pkg/C.pkg", NULL, "C", "k:C", 0, 3);
    CHECK((long)next_id() == a);
    cq_finish((uint32_t)a, CQ_FAILED, "pkg_stalled", 10);
    CHECK((long)next_id() == b);
    cq_finish((uint32_t)b, CQ_DONE, NULL, 20);
    CHECK((long)next_id() == c);
    CHECK(cq_dismiss((uint32_t)c) == -1); /* running */
    CHECK(cq_dismiss(999) == 0);
    cq_saved();
    CHECK(cq_dismiss((uint32_t)a) == 1);
    CHECK(cq_dirty());
    CHECK(cq_dismiss((uint32_t)a) == 0);
    CHECK(cq_json(json, sizeof json, 30) > 0);
    CHECK(strstr(json, "\"name\":\"A\"") == NULL && strstr(json, "pkg_stalled") == NULL);
    CHECK(strstr(json, "\"name\":\"B\"") != NULL && strstr(json, "\"name\":\"C\"") != NULL);
}

static void test_cancel_and_top(void) {
    long a, b, c;
    char job[CQ_JOB_MAX];
    cq_reset();
    a = cq_add(CQ_COPY, "smb://s/a", "/data/a", "a", "", 0, 1);
    b = cq_add(CQ_COPY, "smb://s/b", "/data/b", "b", "", 0, 2);
    c = cq_add(CQ_COPY, "smb://s/c", "/data/c", "c", "", 0, 3);
    CHECK(cq_top((uint32_t)c) == 1);
    CHECK((long)next_id() == c);
    CHECK(cq_top((uint32_t)c) == 0); /* running: not pending */
    cq_set_job((uint32_t)c, "smb:42", 0);
    /* cancel the pending one: gone from the line */
    CHECK(cq_cancel((uint32_t)a, job) == 1);
    /* cancel the running one: the caller is told which job to stop */
    CHECK(cq_cancel((uint32_t)c, job) == 2);
    CHECK(strcmp(job, "smb:42") == 0);
    /* its job ends with an error after the stop: that is a cancel, not a failure */
    cq_finish((uint32_t)c, CQ_FAILED, "io_error", 9);
    CHECK(cq_cancel((uint32_t)c, job) == -1);
    CHECK(cq_cancel(999, job) == 0);
    CHECK((long)next_id() == b);
    CHECK(cq_json(json, sizeof json, 10) > 0);
    CHECK(strstr(json, "\"name\":\"c\",\"key\":\"\",\"job\":\"\",\"error\":\"\"") != NULL);
    CHECK(strstr(json, "\"state\":\"cancelled\"") != NULL);
}

static void test_waits_for_the_console(void) {
    long a, b;
    cq_reset();
    a = cq_add(CQ_INSTALL, "/data/pkg/A.pkg", NULL, "A", "", 0, 1);
    b = cq_add(CQ_INSTALL, "/data/pkg/B.pkg", NULL, "B", "", 0, 2);
    CHECK((long)next_id() == a);
    /* the PC app is installing something: A waits, first in line, and holds B */
    CHECK(cq_wait((uint32_t)a, "pkg_install_busy", 5000) == 0);
    {
        /* what the caller needs to clean up after a stop while it waits: the item as it is */
        cq_item_t it;
        CHECK(cq_get((uint32_t)a, &it) == 1 && it.state == CQ_PENDING && (long)it.id == a && !strcmp(it.src, "/data/pkg/A.pkg"));
        CHECK(cq_get(9999, &it) == 0);
    }
    {
        cq_item_t it;
        CHECK(cq_take_next(&it, 100, 4999) == 0);
        CHECK(cq_take_next(&it, 100, 5000) == 1 && (long)it.id == a);
    }
    CHECK(cq_json(json, sizeof json, 10) > 0);
    CHECK(strstr(json, "\"wait\":\"\"") != NULL);
    cq_finish((uint32_t)a, CQ_DONE, NULL, 50);
    CHECK((long)next_id() == b);
    /* a stop asked while it waited wins */
    {
        char job[CQ_JOB_MAX];
        CHECK(cq_cancel((uint32_t)b, job) == 2);
        /* ...and says so, for the caller to remove what the item had staged */
        CHECK(cq_wait((uint32_t)b, "pkg_install_busy", 1) == 1);
        CHECK(next_id() == 0);
    }
}

/* #1017: an install the console's installer has taken cannot be stopped: Stop is refused (the page
 * hides it), never "Stopping..." that ends "Done". Copying its package in, or between steps, it can. */
static void test_install_unstoppable(void) {
    long a, b, c;
    char job[CQ_JOB_MAX];
    cq_item_t it;
    cq_reset();
    a = cq_add(CQ_INSTALL, "smb://s/A.pkg", NULL, "A", "", 0, 1);
    b = cq_add(CQ_INSTALL, "smb://s/B.pkg", NULL, "B", "", 0, 2);
    c = cq_add(CQ_INSTALL, "/data/pkg/C.pkg", NULL, "C", "", 0, 3);
    /* streaming from the share: Sony has it */
    CHECK((long)next_id() == a);
    CHECK(cq_get((uint32_t)a, &it) == 1 && !cq_unstoppable(&it)); /* no job yet: between steps */
    cq_set_job((uint32_t)a, "0123456789abcdef0123456789abcdef", CQ_STEP_STREAM);
    CHECK(cq_get((uint32_t)a, &it) == 1 && cq_unstoppable(&it));
    CHECK(cq_cancel((uint32_t)a, job) == -2);
    CHECK(cq_get((uint32_t)a, &it) == 1 && it.state == CQ_RUNNING && !it.cancel);
    cq_finish((uint32_t)a, CQ_DONE, NULL, 5);
    /* copied in first (step 0): that copy stops */
    CHECK((long)next_id() == b);
    cq_set_job((uint32_t)b, "smb:7", 0);
    CHECK(cq_get((uint32_t)b, &it) == 1 && !cq_unstoppable(&it));
    /* ...then the console installs the copy (step 1): Sony's */
    cq_set_job((uint32_t)b, "fedcba9876543210fedcba9876543210", 1);
    CHECK(cq_cancel((uint32_t)b, job) == -2);
    cq_finish((uint32_t)b, CQ_DONE, NULL, 6);
    /* a package on the console: its install is Sony's from its job on */
    CHECK((long)next_id() == c);
    cq_set_job((uint32_t)c, "00000000000000000000000000000001", 1);
    CHECK(cq_cancel((uint32_t)c, job) == -2);
    /* a copy is never refused */
    {
        long d;
        cq_finish((uint32_t)c, CQ_DONE, NULL, 7);
        d = cq_add(CQ_COPY, "smb://s/d", "/data/d", "d", "", 0, 8);
        CHECK((long)next_id() == d);
        cq_set_job((uint32_t)d, "smb:9", 1);
        CHECK(cq_get((uint32_t)d, &it) == 1 && !cq_unstoppable(&it));
        CHECK(cq_cancel((uint32_t)d, job) == 2);
        /* a copy is not a taken install: never marked by a console cancel */
        CHECK(cq_cancel_taken((uint32_t)d) == 0);
    }
}

/* #1017: a taken install is stopped by a cancel on the console, only when the helper can make one
 * (console_stop, in the queue's JSON) and after it succeeded (cq_cancel_taken). */
static void test_console_stop(void) {
    long a, b;
    cq_item_t it;
    cq_reset();
    cq_set_console_stop(0);
    CHECK(cq_json(json, sizeof json, 1) > 0 && strstr(json, "\"console_stop\":false") != NULL);
    cq_set_console_stop(1);
    CHECK(cq_json(json, sizeof json, 1) > 0 && strstr(json, "\"console_stop\":true") != NULL);
    a = cq_add(CQ_INSTALL, "/data/pkg/A.pkg", NULL, "A", "", 0, 1);
    b = cq_add(CQ_INSTALL, "/data/pkg/B.pkg", NULL, "B", "", 0, 2);
    /* pending, or running between steps: not a taken install */
    CHECK(cq_cancel_taken((uint32_t)b) == 0);
    CHECK((long)next_id() == a);
    CHECK(cq_cancel_taken((uint32_t)a) == 0);
    CHECK(cq_get((uint32_t)a, &it) == 1 && !it.cancel);
    cq_set_job((uint32_t)a, "00000000000000000000000000000001", 1);
    CHECK(cq_cancel_taken((uint32_t)a) == 1);
    CHECK(cq_get((uint32_t)a, &it) == 1 && it.cancel && it.state == CQ_RUNNING);
    /* it ends with its job, as cancelled */
    cq_finish((uint32_t)a, CQ_CANCELLED, "pkg_install_cancelled", 5);
    CHECK(cq_get((uint32_t)a, &it) == 1 && it.state == CQ_CANCELLED);
    CHECK(cq_cancel_taken((uint32_t)a) == 0);
    cq_set_console_stop(0);
}

static void test_pause(void) {
    cq_reset();
    (void)cq_add(CQ_COPY, "smb://s/a", "/data/a", "a", "", 0, 1);
    cq_set_paused(1, "");
    CHECK(next_id() == 0);
    cq_set_paused(0, NULL);
    CHECK(next_id() != 0);
}

static void test_restart(void) {
    long a, b, c;
    int n;
    cq_reset();
    a = cq_add(CQ_COPY, "smb://s/\"quoted\" game", "/data/a", "Ünïcode \"A\"", "lib|smb://s/a", 0, 1);
    b = cq_add(CQ_COPY, "smb://s/b", "/data/b", "b", "", 0, 2);
    c = cq_add(CQ_COPY, "smb://s/c", "/data/c", "c", "", 0, 3);
    CHECK(cq_top((uint32_t)c) == 1);
    CHECK((long)next_id() == c);
    CHECK(cq_dirty());
    n = cq_serialize(file, sizeof file);
    CHECK(n > 0);
    cq_saved();
    CHECK(!cq_dirty());
    /* the helper restarts with c running: a copy, so the rest goes on */
    cq_reset();
    CHECK(cq_deserialize(file, (size_t)n, 500) == 3);
    CHECK(!cq_paused());
    CHECK(cq_json(json, sizeof json, 600) > 0);
    CHECK(strstr(json, "\"error\":\"interrupted\"") != NULL);
    CHECK(strstr(json, "\"name\":\"\\u00dcn\\u00efcode \\\"A\\\"\"") != NULL || strstr(json, "\"name\":\"Ünïcode \\\"A\\\"\"") != NULL);
    CHECK(strstr(json, "\"src\":\"smb://s/\\\"quoted\\\" game\"") != NULL);
    /* the order survived: a, then b */
    CHECK((long)next_id() == a);
    cq_finish((uint32_t)a, CQ_DONE, NULL, 600);
    CHECK((long)next_id() == b);
    /* new ids never reuse an old one */
    CHECK(cq_add(CQ_COPY, "smb://s/d", "/data/d", "d", "", 0, 700) > c);

    /* an install interrupted: the queue pauses and says why */
    cq_reset();
    a = cq_add(CQ_INSTALL, "smb://s/a.pkg", NULL, "a", "", 0, 1);
    b = cq_add(CQ_COPY, "smb://s/b", "/data/b", "b", "", 0, 2);
    CHECK((long)next_id() == a);
    cq_set_job((uint32_t)a, "0123456789abcdef0123456789abcdef", 1);
    n = cq_serialize(file, sizeof file);
    cq_reset();
    CHECK(cq_deserialize(file, (size_t)n, 900) == 2);
    CHECK(cq_paused());
    CHECK(cq_json(json, sizeof json, 900) > 0);
    CHECK(strstr(json, "\"paused\":true,\"reason\":\"interrupted_install\"") != NULL);
    CHECK(next_id() == 0);
    cq_set_paused(0, NULL);
    CHECK((long)next_id() == b);

    /* not a queue file */
    CHECK(cq_deserialize("garbage", 7, 1) == -1);
    CHECK(cq_deserialize("{\"v\":1}\n{broken\n", 16, 1) == 0);
}

static void test_full(void) {
    unsigned i;
    char src[64];
    cq_reset();
    for (i = 0; i < CQ_MAX; i++) {
        snprintf(src, sizeof src, "smb://s/%u", i);
        CHECK(cq_add(CQ_COPY, src, "/data/x", "x", "", 0, i) > 0);
    }
    CHECK(cq_add(CQ_COPY, "smb://s/more", "/data/x", "x", "", 0, 99) == 0);
    /* one finished makes room */
    {
        uint32_t id = next_id();
        cq_finish(id, CQ_DONE, NULL, 100);
    }
    CHECK(cq_add(CQ_COPY, "smb://s/more", "/data/x", "x", "", 0, 101) > 0);
    CHECK(cq_json(json, sizeof json, 1) > 0);
    CHECK(cq_json(json, 64, 1) == -1);
    CHECK(cq_serialize(file, sizeof file) > 0);
}

/* The apps get what waits and runs, never a cut-off item, and a long queue is not left out (#1388). */
static void test_for_the_apps(void) {
    static char small[4096];
    char src[64];
    uint32_t a;
    unsigned i, shown = 0;
    int n;
    const char *p;
    cq_reset();
    CHECK(cq_json_apps(small, sizeof small, 1) > 0 && strstr(small, "\"items\":[]"));
    for (i = 0; i < 100; i++) {
        snprintf(src, sizeof src, "smb://s/add-on %03u.pkg", i);
        CHECK(cq_add(CQ_INSTALL, src, NULL, "x", "", 0, 1) > 0);
    }
    cq_finish(next_id(), CQ_DONE, NULL, 2);
    a = next_id();
    CHECK(a > 0);
    CHECK(cq_json_apps(json, sizeof json, 3) > 0);
    CHECK(!strstr(json, "add-on 000") && strstr(json, "add-on 001") && strstr(json, "add-on 099"));
    n = cq_json_apps(small, sizeof small, 3);
    CHECK(n > 0 && (size_t)n < sizeof small && (size_t)n == strlen(small) && !strcmp(small + n - 3, "}]}"));
    for (p = small; (p = strstr(p, "\"src\":")) != NULL; p++) shown++;
    CHECK(shown > 2 && shown < 99 && strstr(small, "add-on 001"));
    CHECK(cq_json(small, sizeof small, 3) == -1);
    CHECK(cq_json_apps(small, 16, 3) == -1);
}

static uint64_t rev_of(const char *j) {
    const char *p = strstr(j, "\"rev\":");
    return p ? strtoull(p + 6, NULL, 10) : 0;
}

/* A reader that has this state gets the running item's progress only, and everything after any
 * other change; the number survives in JavaScript and is new after a restart. */
static void test_same_state(void) {
    uint64_t rev, now_rev;
    uint32_t a;
    int n;
    cq_reset();
    CHECK(cq_add(CQ_INSTALL, "/data/a.pkg", NULL, "A", "k:A", 0, 1) > 0);
    CHECK(cq_add(CQ_INSTALL, "/data/b.pkg", NULL, "B", "k:B", 0, 2) > 0);
    a = next_id();
    CHECK(cq_json(json, sizeof json, 5) > 0 && !strstr(json, "\"same\"") && strstr(json, "k:B"));
    rev = rev_of(json);
    CHECK(rev > 0 && rev < (1ull << 53));
    cq_progress(a, 7, 9);
    CHECK(cq_json_since(json, sizeof json, 6, rev) > 0 && strstr(json, "\"same\":true") && strstr(json, "\"bytes_done\":7") &&
          strstr(json, "k:A") && !strstr(json, "k:B"));
    CHECK(cq_json_since(json, sizeof json, 6, rev - 1) > 0 && !strstr(json, "\"same\"") && strstr(json, "k:B"));
    CHECK(cq_json_since(json, sizeof json, 6, 0) > 0 && !strstr(json, "\"same\""));
    cq_set_note(a, "why");
    CHECK(cq_json_since(json, sizeof json, 6, rev) > 0 && !strstr(json, "\"same\""));
    rev = rev_of(json);
    cq_finish(a, CQ_DONE, NULL, 9);
    CHECK(cq_json_since(json, sizeof json, 9, rev) > 0 && !strstr(json, "\"same\""));
    /* nothing runs: an empty list, still the same */
    rev = rev_of(json);
    CHECK(cq_json_since(json, sizeof json, 9, rev) > 0 && strstr(json, "\"items\":[]"));
    /* a failed save changes nothing a reader sees */
    cq_unsaved();
    CHECK(cq_json_since(json, sizeof json, 9, rev) > 0 && strstr(json, "\"same\":true"));
    n = cq_serialize(file, sizeof file);
    CHECK(n > 0 && cq_deserialize(file, (size_t)n, 30) == 2);
    CHECK(cq_json_since(json, sizeof json, 9, rev) > 0 && !strstr(json, "\"same\""));
    now_rev = rev_of(json);
    CHECK(now_rev > rev);
}

/* A full queue of the longest paths still fits the buffer it is saved and sent in (4 MiB). */
static void test_full_of_long_paths(void) {
    static char big[4u * 1024u * 1024u];
    char src[CQ_PATH_MAX], key[CQ_KEY_MAX], name[CQ_NAME_MAX];
    unsigned i;
    int n;
    cq_reset();
    memset(src, 'p', sizeof src);
    memset(key, 'k', sizeof key);
    memset(name, 'n', sizeof name);
    src[0] = '/';
    src[sizeof src - 1] = key[sizeof key - 1] = name[sizeof name - 1] = '\0';
    for (i = 0; i < CQ_MAX; i++) {
        char num[8];
        snprintf(num, sizeof num, "%04u", i);
        memcpy(src + 1, num, 4);
        CHECK(cq_add(CQ_COPY, src, src, name, key, 0, i) > 0);
    }
    CHECK(cq_json(big, sizeof big, 1) > 0);
    n = cq_serialize(big, sizeof big);
    CHECK(n > 0 && cq_deserialize(big, (size_t)n, 5) == (int)CQ_MAX);
}

/* #1073: an install the console cannot start now waits, whoever holds the console (before, the
 * daemon's "busy" while an app installed failed a queued page install: pkg_install_daemon_busy was
 * not one of the waits); a stream that cannot start goes the copy way; the page is told which. */
static void test_stream_and_waits(void) {
    cq_item_t it;
    long a;
    int n;
    CHECK(cq_install_waits("pkg_install_busy") && cq_install_waits("convert_busy"));
    CHECK(cq_install_waits("pkg_install_daemon_busy"));
    CHECK(!cq_install_waits("title_busy")); /* the same game twice is refused (leases.h) */
    CHECK(cq_install_waits("pkg_install_busy_by: Mac"));
    CHECK(cq_install_waits("install_busy") && cq_install_waits("install_busy: Mac is installing") &&
          cq_install_waits("slot_busy"));
    CHECK(!cq_install_waits("pkg_install_refused") && !cq_install_waits("pkg_install_already_installed") &&
          !cq_install_waits("") && !cq_install_waits(NULL));
    CHECK(cq_stream_falls_back("pkg_install_stream_unavailable"));
    CHECK(!cq_stream_falls_back("pkg_install_stream_failed") && !cq_stream_falls_back("pkg_install_stalled") &&
          !cq_stream_falls_back(NULL));
    cq_reset();
    a = cq_add(CQ_INSTALL, "smb://abcdefgh/Games/A.pkg", NULL, "A", "k:A", 0, 10);
    CHECK((long)next_id() == a);
    CHECK(cq_get((uint32_t)a, &it) && !strcmp(cq_via(&it), ""));
    cq_set_job((uint32_t)a, "0123456789abcdef0123456789abcdef", CQ_STEP_STREAM);
    CHECK(cq_get((uint32_t)a, &it) && !strcmp(cq_via(&it), "stream"));
    CHECK(cq_json(json, sizeof json, 20) > 0 && strstr(json, "\"step\":2,\"via\":\"stream\""));
    /* a pending stream (waiting for the console) keeps its step over a restart */
    CHECK(cq_wait((uint32_t)a, "pkg_install_busy_by: Mac", 0) == 0);
    CHECK(cq_json(json, sizeof json, 20) > 0 && strstr(json, "\"wait\":\"pkg_install_busy_by: Mac\""));
    n = cq_serialize(file, sizeof file);
    CHECK(n > 0 && cq_deserialize(file, (size_t)n, 30) == 1);
    CHECK(cq_get((uint32_t)a, &it) && it.step == CQ_STEP_STREAM);
    /* the copy way: a staging copy */
    CHECK((long)next_id() == a);
    cq_set_job((uint32_t)a, "", 0);
    cq_set_dest((uint32_t)a, "/user/data/ps5upload/pkg_temp/queue-1.pkg");
    CHECK(cq_get((uint32_t)a, &it) && !strcmp(cq_via(&it), "copy"));
    a = cq_add(CQ_INSTALL, "/data/pkg/B.pkg", NULL, "B", "k:B", 0, 11);
    CHECK(cq_get((uint32_t)a, &it) && !strcmp(cq_via(&it), ""));
}

/* A newer full copy over the installed game (#1073): the item's "replace" is kept on disk, through
 * a wait, and reaches the install call on every way it goes (stream, staged copy, console path). */
static void test_replace(void) {
    cq_item_t it;
    long a, b, c;
    int n;
    char body[4096];
    cq_reset();
    a = cq_add(CQ_INSTALL, "smb://nas/Games/A-v2.pkg", NULL, "A", "k:A", 1, 10);
    b = cq_add(CQ_INSTALL, "/data/pkg/B.pkg", NULL, "B", "k:B", 0, 11);
    c = cq_add(CQ_COPY, "smb://nas/Games/C", "/data/games/C", "C", "k:C", 1, 12);
    CHECK(a > 0 && b > 0 && c > 0);
    CHECK(cq_get((uint32_t)a, &it) && it.replace == 1);
    CHECK(cq_get((uint32_t)b, &it) && it.replace == 0);
    /* a copy never replaces */
    CHECK(cq_get((uint32_t)c, &it) && it.replace == 0);
    /* asked again with replace: the pending one takes it on */
    CHECK(cq_add(CQ_INSTALL, "/data/pkg/B.pkg", NULL, "B", "k:B", 1, 13) == b);
    CHECK(cq_get((uint32_t)b, &it) && it.replace == 1);
    CHECK(cq_json(json, sizeof json, 20) > 0 && strstr(json, "\"replace\":true") && strstr(json, "\"replace\":false"));
    /* kept over a restart */
    n = cq_serialize(file, sizeof file);
    CHECK(n > 0 && strstr(file, "\"replace\":true"));
    CHECK(n > 0 && cq_deserialize(file, (size_t)n, 30) == 3);
    CHECK(cq_get((uint32_t)a, &it) && it.replace == 1);
    CHECK(cq_get((uint32_t)c, &it) && it.replace == 0);
    /* a file from before replace existed reads as no replace */
    {
        const char *old = "{\"v\":1,\"next_id\":5,\"paused\":0}\n"
                          "{\"id\":4,\"kind\":\"install\",\"state\":\"pending\",\"src\":\"/data/pkg/D.pkg\",\"order\":1}\n";
        CHECK(cq_deserialize(old, strlen(old), 40) == 1);
        CHECK(cq_get(4, &it) && it.replace == 0);
        CHECK(cq_install_body(&it, 0, body, sizeof body) > 0 && !strstr(body, "replace"));
    }
    CHECK(cq_deserialize(file, (size_t)n, 30) == 3);
    /* running, then waiting for the console: still replaces */
    CHECK((long)next_id() == a);
    CHECK(cq_wait((uint32_t)a, "pkg_install_busy", 0) == 0);
    CHECK(cq_get((uint32_t)a, &it) && it.state == CQ_PENDING && it.replace == 1);
    CHECK(cq_take_next(&it, 50, 1) && (long)it.id == a && it.replace == 1);
    /* the stream: the share's path, replace */
    n = cq_install_body(&it, 1, body, sizeof body);
    CHECK(n > 0 && !strcmp(body, "{\"path\":\"smb://nas/Games/A-v2.pkg\",\"replace\":true}"));
    /* the copy way: the staged copy, removed after, replace */
    cq_set_dest((uint32_t)a, "/user/data/ps5upload/pkg_temp/queue-1.pkg");
    CHECK(cq_get((uint32_t)a, &it));
    n = cq_install_body(&it, 0, body, sizeof body);
    CHECK(n > 0 && !strcmp(body, "{\"path\":\"/user/data/ps5upload/pkg_temp/queue-1.pkg\",\"remove_after\":true,\"replace\":true}"));
    /* a package on the console: where it is */
    CHECK(cq_get((uint32_t)b, &it));
    n = cq_install_body(&it, 0, body, sizeof body);
    CHECK(n > 0 && !strcmp(body, "{\"path\":\"/data/pkg/B.pkg\",\"replace\":true}"));
    /* without replace: no flag */
    it.replace = 0;
    n = cq_install_body(&it, 0, body, sizeof body);
    CHECK(n > 0 && !strcmp(body, "{\"path\":\"/data/pkg/B.pkg\"}"));
    CHECK(cq_install_body(&it, 0, body, 8) == -1);
}

/* #1140: Name on the PS5 for an install from a share rides with the item, over a restart, into the
 * install call (stream and copy way); a package on the console never gets one (the page renamed it) */
static void test_rename(void) {
    cq_item_t it;
    long a, b, c;
    int n;
    char body[4096];
    cq_reset();
    a = cq_add(CQ_INSTALL, "smb://nas/Games/A.pkg", NULL, "A", "k:A", 0, 10);
    b = cq_add(CQ_INSTALL, "/data/pkg/B.pkg", NULL, "B", "k:B", 0, 11);
    c = cq_add(CQ_COPY, "smb://nas/Games/C", "/data/games/C", "C", "k:C", 0, 12);
    CHECK(a > 0 && b > 0 && c > 0);
    CHECK(cq_set_rename((uint32_t)a, "Astro \"Bot\" ✓", 1) == 1);
    CHECK(cq_set_rename((uint32_t)b, "B2", 0) == 0); /* on the console: not here */
    CHECK(cq_set_rename((uint32_t)c, "C2", 0) == 0); /* not an install */
    CHECK(cq_get((uint32_t)b, &it) && !it.rename[0]);
    CHECK(cq_get((uint32_t)a, &it) && !strcmp(it.rename, "Astro \"Bot\" ✓") && it.rename_all == 1);
    CHECK(cq_json(json, sizeof json, 20) > 0 && strstr(json, "\"rename\":\"Astro \\\"Bot\\\" ✓\"") &&
          strstr(json, "\"rename_all\":true") && strstr(json, "\"note\":\"\""));
    /* kept over a restart */
    n = cq_serialize(file, sizeof file);
    CHECK(n > 0 && cq_deserialize(file, (size_t)n, 30) == 3);
    CHECK(cq_get((uint32_t)a, &it) && !strcmp(it.rename, "Astro \"Bot\" ✓") && it.rename_all == 1);
    /* a file from before #1140: none */
    {
        const char *old = "{\"v\":1,\"next_id\":5,\"paused\":0}\n"
                          "{\"id\":4,\"kind\":\"install\",\"state\":\"pending\",\"src\":\"smb://nas/D.pkg\",\"order\":1}\n";
        CHECK(cq_deserialize(old, strlen(old), 40) == 1);
        CHECK(cq_get(4, &it) && !it.rename[0] && !it.rename_all && !it.note[0]);
        CHECK(cq_install_body(&it, 1, body, sizeof body) > 0 && !strstr(body, "rename"));
    }
    CHECK(cq_deserialize(file, (size_t)n, 30) == 3);
    /* the stream: the share's path with the name */
    CHECK(cq_take_next(&it, 50, 1) && (long)it.id == a);
    n = cq_install_body(&it, 1, body, sizeof body);
    CHECK(n > 0 && !strcmp(body, "{\"path\":\"smb://nas/Games/A.pkg\",\"rename_name\":\"Astro \\\"Bot\\\" ✓\",\"rename_all\":true}"));
    /* running: the name stays as it started */
    CHECK(cq_set_rename((uint32_t)a, "Other", 0) == 0);
    /* the copy way: the staged copy gets it */
    cq_set_dest((uint32_t)a, "/user/data/ps5upload/pkg_temp/queue-1.pkg");
    CHECK(cq_get((uint32_t)a, &it));
    n = cq_install_body(&it, 0, body, sizeof body);
    CHECK(n > 0 && !strcmp(body, "{\"path\":\"/user/data/ps5upload/pkg_temp/queue-1.pkg\",\"rename_name\":\"Astro "
                                 "\\\"Bot\\\" ✓\",\"rename_all\":true,\"remove_after\":true}"));
    /* how it went, beside the item */
    cq_set_note((uint32_t)a, "the share stopped answering");
    cq_finish((uint32_t)a, CQ_DONE, NULL, 60);
    CHECK(cq_get((uint32_t)a, &it) && !strcmp(it.note, "the share stopped answering"));
    CHECK(cq_json(json, sizeof json, 70) > 0 && strstr(json, "\"note\":\"the share stopped answering\""));
    /* asked again without a name (pending): dropped */
    a = cq_add(CQ_INSTALL, "smb://nas/Games/E.pkg", NULL, "E", "k:E", 0, 80);
    CHECK(cq_set_rename((uint32_t)a, "E2", 0) == 1 && cq_set_rename((uint32_t)a, "", 1) == 1);
    CHECK(cq_get((uint32_t)a, &it) && !it.rename[0] && !it.rename_all);
}

/* R4: unpacking an archive is an item of its own; it needs a folder to unpack into and survives a restart */
static void test_extract(void) {
    long a, b;
    int n;
    cq_reset();
    CHECK(cq_add(CQ_EXTRACT, "smb://s/Game.7z", NULL, "Game", "", 0, 1) == -1);
    CHECK(cq_add(CQ_EXTRACT, "smb://s/Game.7z", "", "Game", "", 0, 1) == -1);
    a = cq_add(CQ_EXTRACT, "smb://s/Game.7z", "/data/homebrew/Game", "Game", "lib|x", 0, 1);
    CHECK(a > 0);
    CHECK(cq_add(CQ_EXTRACT, "smb://s/Game.7z", "/data/homebrew/Game", "Game", "lib|x", 0, 2) == a); /* the same: joined */
    b = cq_add(CQ_EXTRACT, "/data/dl/Other.zip", "/data/homebrew/Other", "Other", "", 0, 3);
    CHECK(b > a);
    CHECK(cq_json(json, sizeof json, 4) > 0);
    CHECK(strstr(json, "\"kind\":\"extract\"") != NULL && strstr(json, "\"dest\":\"/data/homebrew/Game\"") != NULL);
    CHECK((long)next_id() == a);
    n = cq_serialize(file, sizeof file);
    cq_reset();
    CHECK(cq_deserialize(file, (size_t)n, 5) == 2);
    CHECK(!cq_paused()); /* an interrupted unpacking is not an install: the rest goes on */
    CHECK(cq_json(json, sizeof json, 6) > 0 && strstr(json, "\"kind\":\"extract\"") != NULL);
    CHECK((long)next_id() == b);
}

/* The clean-up unlinks only the queue's own staged copy: one name right in the staging folder. */
static void test_own_stage(void) {
    const char *pre = "/user/data/ps5upload/pkg_temp/queue-";
    CHECK(cq_own_stage("/user/data/ps5upload/pkg_temp/queue-3-1700000000.pkg", pre) == 1);
    CHECK(cq_own_stage("/user/data/ps5upload/pkg_temp/queue-a/../../ava/identity", pre) == 0);
    CHECK(cq_own_stage("/user/data/ps5upload/pkg_temp/queue-/x", pre) == 0);
    CHECK(cq_own_stage("/user/data/ps5upload/pkg_temp/queue-", pre) == 0);
    CHECK(cq_own_stage("/user/data/ps5upload/pkg_temp/other.pkg", pre) == 0);
    CHECK(cq_own_stage("", pre) == 0);
}

/* Console clean-up leaves alone what an item still to run needs: its package, its staged copy, and
 * any folder they sit in. A finished item needs nothing. */
static void test_needs_path(void) {
    cq_item_t it;
    long a, b;
    cq_reset();
    CHECK(cq_needs_path("/data/pkg/Game.pkg") == 0);
    a = cq_add(CQ_INSTALL, "/data/pkg/Game.pkg", "", "Game", "", 0, 1);
    b = cq_add(CQ_INSTALL, "smb://nas/share/Other.pkg", "", "Other", "", 0, 1);
    CHECK(a > 0 && b > 0);
    CHECK(cq_needs_path("/data/pkg/Game.pkg") == 1);
    CHECK(cq_needs_path("/user/data/pkg/Game.pkg") == 1);
    CHECK(cq_needs_path("/data/pkg/game.PKG") == 1);
    CHECK(cq_needs_path("/data/pkg") == 1);
    CHECK(cq_needs_path("/data/pkg/") == 1);
    CHECK(cq_needs_path("/data/pk") == 0);
    CHECK(cq_needs_path("/data/pkg/Game.pkg.part") == 0);
    CHECK(cq_needs_path("/data/pkg/Game2.pkg") == 0);
    CHECK(cq_needs_path("/data/ps5upload/pkg_temp") == 0);
    CHECK(cq_needs_path("smb://nas/share/Other.pkg") == 0);
    CHECK(cq_needs_path("") == 0 && cq_needs_path(NULL) == 0);
    /* running still needs it; done does not */
    CHECK(cq_take_next(&it, 2, 0) == 1 && (long)it.id == a);
    CHECK(cq_needs_path("/data/pkg/Game.pkg") == 1);
    cq_finish((uint32_t)a, CQ_DONE, "", 3);
    CHECK(cq_needs_path("/data/pkg/Game.pkg") == 0);
    /* the copy a running install from a share stages */
    CHECK(cq_take_next(&it, 4, 0) == 1 && (long)it.id == b);
    cq_set_dest((uint32_t)b, "/user/data/ps5upload/pkg_temp/queue-2-1.pkg");
    CHECK(cq_needs_path("/data/ps5upload/pkg_temp/queue-2-1.pkg") == 1);
    CHECK(cq_needs_path("/data/ps5upload/pkg_temp") == 1);
    cq_reset();
}

int main(void) {
    test_own_stage();
    test_needs_path();
    test_replace();
    test_rename();
    test_stream_and_waits();
    test_extract();
    test_order_and_failures_go_on();
    test_cancel_and_top();
    test_dismiss();
    test_waits_for_the_console();
    test_install_unstoppable();
    test_console_stop();
    test_pause();
    test_restart();
    test_full();
    test_for_the_apps();
    test_same_state();
    test_full_of_long_paths();
    if (failures) {
        fprintf(stderr, "console_queue: %d failure(s)\n", failures);
        return 1;
    }
    printf("console_queue: ok\n");
    return 0;
}
