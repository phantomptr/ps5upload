/* install_cancel (#1017): the order of the console's calls and what each answer means, with the
 * Sony calls stubbed. Host build. */
#include <stdio.h>
#include <string.h>

#include "install_cancel.h"

static int failures;
#define CHECK(expr)                                                         \
    do {                                                                    \
        if (!(expr)) {                                                      \
            fprintf(stderr, "%s:%d: CHECK(%s)\n", __FILE__, __LINE__, #expr); \
            failures++;                                                     \
        }                                                                   \
    } while (0)

#define CID "UP0000-PPSA01234_00-ABCDEFGHIJKLMNOP"

/* A pretend console: one download task, at `subtype`, for CID. */
typedef struct {
    int subtype;           /* the task's sub-type; 0: no task */
    int32_t task;
    int stop_rc, unreg_rc;
    int stays;             /* still found this many looks after the unregister */
    int stopped, unregistered;
    int finds, stops, unregs, sleeps;
    char log[256];         /* f<sub> s u, in order */
} fake_t;

static void logc(fake_t *f, const char *s) {
    size_t n = strlen(f->log);
    snprintf(f->log + n, sizeof f->log - n, "%s", s);
}

static int f_find(void *ctx, const char *cid, int subtype, int32_t *task) {
    fake_t *f = ctx;
    char b[8];
    f->finds++;
    snprintf(b, sizeof b, "f%d ", subtype);
    logc(f, b);
    *task = IC_INVALID_TASK;
    if (strcmp(cid, CID) || !f->subtype || subtype != f->subtype) return (int)0x80990008u;
    if (f->unregistered) {
        if (f->stays <= 0) return (int)0x80990008u;
        f->stays--;
    }
    *task = f->task;
    return 0;
}

static int f_stop(void *ctx, int32_t task) {
    fake_t *f = ctx;
    f->stops++;
    logc(f, "s ");
    if (task != f->task) return -1;
    if (!f->stop_rc) f->stopped = 1;
    return f->stop_rc;
}

static int f_unreg(void *ctx, int32_t task) {
    fake_t *f = ctx;
    f->unregs++;
    logc(f, "u ");
    if (task != f->task || !f->stopped) return -1;
    if (!f->unreg_rc) f->unregistered = 1;
    return f->unreg_rc;
}

static void f_sleep(void *ctx, unsigned ms) {
    (void)ms;
    ((fake_t *)ctx)->sleeps++;
}

static ic_ops_t ops_for(fake_t *f) {
    ic_ops_t o = { f, f_find, f_stop, f_unreg, f_sleep };
    return o;
}

static void test_content_id(void) {
    CHECK(ic_content_id_ok(CID));
    CHECK(ic_content_id_ok("EP9000-PPSA99999_00-0123456789ABCDEF"));
    CHECK(!ic_content_id_ok(NULL));
    CHECK(!ic_content_id_ok(""));
    CHECK(!ic_content_id_ok("UP0000-PPSA01234_00-ABCDEFGHIJKLMNO"));   /* 35 */
    CHECK(!ic_content_id_ok("UP0000-PPSA01234_00-ABCDEFGHIJKLMNOPQ")); /* 37 */
    CHECK(!ic_content_id_ok("up0000-PPSA01234_00-ABCDEFGHIJKLMNOP"));
    CHECK(!ic_content_id_ok("UP0000_PPSA01234_00-ABCDEFGHIJKLMNOP"));
    CHECK(!ic_content_id_ok("UP0000-PPSA01234-00-ABCDEFGHIJKLMNOP"));
    CHECK(!ic_content_id_ok("UP0000-PPSA01234_00-ABCDEFGH/../XYZW"));
    CHECK(!ic_content_id_ok("UP0000-PPSA01234_00-ABCDEFGH\"IJKLMNO"));
}

static void test_kinds(void) {
    int s[IC_SUBTYPES_MAX];
    CHECK(ic_subtypes_for_kind("game", s) == 2 && s[0] == IC_SUBTYPE_GAME && s[1] == IC_SUBTYPE_PACKAGE);
    CHECK(ic_subtypes_for_kind("app", s) == 2 && s[0] == IC_SUBTYPE_GAME);
    CHECK(ic_subtypes_for_kind("patch", s) == 2 && s[0] == IC_SUBTYPE_GAME_PATCH);
    CHECK(ic_subtypes_for_kind("dlc", s) == 2 && s[0] == IC_SUBTYPE_GAME_AC);
    /* never guessed: a patch shares its game's content id */
    CHECK(ic_subtypes_for_kind("other", s) == 0);
    CHECK(ic_subtypes_for_kind("", s) == 0);
    CHECK(ic_subtypes_for_kind(NULL, s) == 0);
}

static void test_cancels_a_game(void) {
    fake_t f = { .subtype = IC_SUBTYPE_GAME, .task = 7 };
    ic_ops_t o = ops_for(&f);
    ic_result_t r;
    char json[128];
    CHECK(ic_cancel(&o, CID, "game", &r) == 0);
    CHECK(!strcmp(r.cause, "ok") && r.task == 7 && r.subtype == IC_SUBTYPE_GAME);
    CHECK(f.stopped && f.unregistered);
    /* find, stop, unregister, then one look that finds it gone */
    CHECK(!strcmp(f.log, "f6 s u f6 "));
    CHECK(f.sleeps == 1);
    CHECK(ic_result_json(&r, json, sizeof json) > 0 && !strcmp(json, "{\"ok\":true,\"task\":7}"));
}

static void test_finds_a_package_task(void) {
    fake_t f = { .subtype = IC_SUBTYPE_PACKAGE, .task = 3 };
    ic_ops_t o = ops_for(&f);
    ic_result_t r;
    CHECK(ic_cancel(&o, CID, "patch", &r) == 0);
    CHECK(r.subtype == IC_SUBTYPE_PACKAGE && r.task == 3);
    CHECK(!strcmp(f.log, "f8 f12 s u f12 "));
}

static void test_refusals_change_nothing(void) {
    ic_result_t r;
    char json[128];
    {
        fake_t f = { .subtype = IC_SUBTYPE_GAME, .task = 7 };
        ic_ops_t o = ops_for(&f);
        CHECK(ic_cancel(&o, "UP0000-PPSA01234_00-short", "game", &r) == -1 && !strcmp(r.cause, "bad_content_id"));
        CHECK(ic_cancel(&o, CID, "other", &r) == -1 && !strcmp(r.cause, "bad_kind"));
        CHECK(f.finds == 0 && f.stops == 0 && f.unregs == 0);
    }
    {
        /* no task for that content id (installed already, or another kind): nothing is stopped */
        fake_t f = { .subtype = IC_SUBTYPE_GAME_PATCH, .task = 9 };
        ic_ops_t o = ops_for(&f);
        CHECK(ic_cancel(&o, CID, "game", &r) == -1 && !strcmp(r.cause, "no_task"));
        CHECK(f.stops == 0 && f.unregs == 0);
    }
    {
        /* a refused stop: never unregistered */
        fake_t f = { .subtype = IC_SUBTYPE_GAME, .task = 7, .stop_rc = (int)0x80990015u };
        ic_ops_t o = ops_for(&f);
        CHECK(ic_cancel(&o, CID, "game", &r) == -1 && !strcmp(r.cause, "stop_refused") && r.rc == 0x80990015u);
        CHECK(f.unregs == 0);
        CHECK(ic_result_json(&r, json, sizeof json) > 0 &&
              !strcmp(json, "{\"ok\":false,\"error\":\"stop_refused\",\"rc\":\"0x80990015\"}"));
    }
    {
        fake_t f = { .subtype = IC_SUBTYPE_GAME, .task = 7, .unreg_rc = (int)0x80990016u };
        ic_ops_t o = ops_for(&f);
        CHECK(ic_cancel(&o, CID, "game", &r) == -1 && !strcmp(r.cause, "unregister_refused") && r.rc == 0x80990016u);
    }
    {
        /* a missing call: nothing runs */
        fake_t f = { .subtype = IC_SUBTYPE_GAME, .task = 7 };
        ic_ops_t o = ops_for(&f);
        o.unregister = NULL;
        CHECK(ic_cancel(&o, CID, "game", &r) == -1 && !strcmp(r.cause, "unsupported"));
        CHECK(f.finds == 0 && f.stops == 0);
        CHECK(ic_cancel(NULL, CID, "game", &r) == -1 && !strcmp(r.cause, "unsupported"));
    }
}

static void test_verify(void) {
    ic_result_t r;
    {
        /* listed for a while after the unregister, then gone: done */
        fake_t f = { .subtype = IC_SUBTYPE_GAME, .task = 7, .stays = 3 };
        ic_ops_t o = ops_for(&f);
        CHECK(ic_cancel(&o, CID, "game", &r) == 0);
        CHECK(f.sleeps == 4);
    }
    {
        /* never goes: said so, after the last look */
        fake_t f = { .subtype = IC_SUBTYPE_GAME, .task = 7, .stays = 1000 };
        ic_ops_t o = ops_for(&f);
        CHECK(ic_cancel(&o, CID, "game", &r) == -1 && !strcmp(r.cause, "still_there"));
        CHECK(f.sleeps == IC_VERIFY_TRIES);
    }
}

int main(void) {
    test_content_id();
    test_kinds();
    test_cancels_a_game();
    test_finds_a_package_task();
    test_refusals_change_nothing();
    test_verify();
    if (failures) {
        fprintf(stderr, "install_cancel_selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("install_cancel_selftest: ok\n");
    return 0;
}
