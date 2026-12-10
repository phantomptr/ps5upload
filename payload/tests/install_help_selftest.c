/* Host-side tests for "Install through <computer>" (install_help.c, #1170): offers and their expiry,
 * a request from the page to an engine's poll and back, every timeout, Stop, and refused input.
 * Build: see the root Makefile test-payload. */
#include <stdio.h>
#include <string.h>

#include "install_help.h"

static int failures = 0;

#define CHECK(expr)                                                                  \
    do {                                                                             \
        if (!(expr)) {                                                               \
            fprintf(stderr, "FAIL line %d: %s\n  %.300s\n", __LINE__, #expr, g_out); \
            failures++;                                                              \
        }                                                                            \
    } while (0)

#define NAS "00112233445566778899aabbccddeeff"
#define PC "ffeeddccbbaa99887766554433221100"

static char g_out[INSTALL_HELP_OUT_MAX];

static int has(const char *s) { return strstr(g_out, s) != NULL; }

static int call(const char *body, long long now) { return install_help_call(body, strlen(body), now, g_out, sizeof g_out); }
static int list(long long now) { return install_help_list(now, g_out, sizeof g_out); }
static int ask(const char *body, long long now) { return install_help_request(body, strlen(body), now, g_out, sizeof g_out); }
static int stop(unsigned id, long long now) {
    char b[48];
    snprintf(b, sizeof b, "{\"id\":%u}", id);
    return install_help_cancel(b, strlen(b), now, g_out, sizeof g_out);
}

/* One poll of the NAS's engine, `extra` after its usual fields. */
static int nas_polls(const char *extra, long long now) {
    char b[512];
    snprintf(b, sizeof b, "{\"op\":\"poll\",\"id\":\"" NAS "\",\"name\":\"My NAS\",\"shares\":[\"3fa2c1d0\",\"0badc0de\"]%s}", extra);
    return call(b, now);
}

static int report(unsigned id, const char *fields, long long now) {
    char b[256];
    snprintf(b, sizeof b, ",\"req\":%u,%s", id, fields);
    return nas_polls(b, now);
}

#define GAME "{\"engine\":\"" NAS "\",\"paths\":[\"smb://3fa2c1d0/Games/a b.pkg\"],\"name\":\"A Game\"}"

/* Asks for GAME and gives the request's id. */
static unsigned asked(long long now) {
    unsigned id = 0;
    CHECK(ask(GAME, now) == 200);
    CHECK(sscanf(g_out, "{\"id\":%u}", &id) == 1 && id > 0);
    return id;
}

static void test_offers(void) {
    install_help_reset();
    CHECK(list(0) == 200 && strcmp(g_out, "{\"offers\":[],\"requests\":[]}") == 0);
    CHECK(nas_polls("", 1000) > 0 && strcmp(g_out, "{\"ok\":true}") == 0);
    CHECK(list(1000) == 200 && has("{\"engine\":\"" NAS "\",\"name\":\"My NAS\",\"shares\":[\"3fa2c1d0\",\"0badc0de\"]}"));
    /* 30 s after the last poll it is gone; a poll brings it back */
    CHECK(list(1000 + INSTALL_HELP_OFFER_MS - 1) == 200 && has(NAS));
    CHECK(list(1000 + INSTALL_HELP_OFFER_MS) == 200 && !has(NAS));
    CHECK(nas_polls("", 90000) > 0);
    CHECK(list(90000) == 200 && has(NAS));
    /* turned off: gone at once */
    CHECK(call("{\"op\":\"bye\",\"id\":\"" NAS "\"}", 90001) > 0 && has("\"ok\":true"));
    CHECK(list(90001) == 200 && !has(NAS));
    CHECK(call("{\"op\":\"bye\",\"id\":\"" PC "\"}", 90001) > 0); /* unknown: nothing to do */
    /* an engine with none of the shares offers nothing */
    CHECK(call("{\"op\":\"poll\",\"id\":\"" PC "\",\"name\":\"PC\",\"shares\":[]}", 90002) > 0);
    CHECK(list(90002) == 200 && strcmp(g_out, "{\"offers\":[],\"requests\":[]}") == 0);
}

static void test_refused_polls(void) {
    char b[256];
    int i;
    install_help_reset();
    CHECK(call("", 0) > 0 && has("bad_op"));
    CHECK(call("{\"op\":\"take\",\"id\":\"" NAS "\"}", 0) > 0 && has("bad_op"));
    CHECK(call("{\"op\":\"poll\",\"id\":\"short\",\"name\":\"x\",\"shares\":[]}", 0) > 0 && has("bad_id"));
    CHECK(call("{\"op\":\"poll\",\"id\":\"00112233445566778899AABBCCDDEEFF\",\"name\":\"x\",\"shares\":[]}", 0) > 0 && has("bad_id"));
    CHECK(call("{\"op\":\"poll\",\"id\":\"" NAS "\",\"shares\":[]}", 0) > 0 && has("bad_name"));
    CHECK(call("{\"op\":\"poll\",\"id\":\"" NAS "\",\"name\":\"x\\u0007\",\"shares\":[]}", 0) > 0 && has("bad_name"));
    CHECK(call("{\"op\":\"poll\",\"id\":\"" NAS "\",\"name\":\"x\"}", 0) > 0 && has("bad_shares"));
    CHECK(call("{\"op\":\"poll\",\"id\":\"" NAS "\",\"name\":\"x\",\"shares\":[\"../../x\"]}", 0) > 0 && has("bad_shares"));
    CHECK(call("{\"op\":\"poll\",\"id\":\"" NAS "\",\"name\":\"x\",\"shares\":[\"3fa2c1d0ff\"]}", 0) > 0 && has("bad_shares"));
    CHECK(nas_polls(",\"req\":1,\"state\":\"dancing\"", 0) > 0 && has("bad_state"));
    /* four engines at most; a gone one's place is taken */
    install_help_reset();
    for (i = 0; i < INSTALL_HELP_ENGINES; i++) {
        snprintf(b, sizeof b, "{\"op\":\"poll\",\"id\":\"%016d\",\"name\":\"x\",\"shares\":[\"3fa2c1d0\"]}", i);
        CHECK(call(b, 0) > 0 && has("\"ok\":true"));
    }
    CHECK(nas_polls("", 0) > 0 && has("\"full\""));
    CHECK(nas_polls("", INSTALL_HELP_OFFER_MS) > 0 && has("\"ok\":true"));
    /* an answer that does not fit is refused, never cut */
    CHECK(install_help_call("{}", 2, 0, g_out, 8) == -1);
}

static void test_one_install(void) {
    unsigned id, next;
    install_help_reset();
    CHECK(ask(GAME, 0) == 409 && has("not_offered"));
    nas_polls("", 0);
    id = asked(100);
    CHECK(ask(GAME, 150) == 409 && has("busy"));
    CHECK(list(200) == 200 && has("\"title\":\"A Game\",\"state\":\"waiting\""));
    /* given on every poll until the engine says it took it (a lost answer loses nothing) */
    CHECK(nas_polls("", 300) > 0 && has("\"share\":\"3fa2c1d0\",\"paths\":[\"Games/a b.pkg\"],\"title\":\"A Game\",\"replace\":false}"));
    CHECK(!has("rename") && !has("password"));
    CHECK(nas_polls("", 400) > 0 && has("\"request\""));
    CHECK(report(id, "\"state\":\"taken\"", 500) > 0 && strcmp(g_out, "{\"ok\":true}") == 0);
    CHECK(list(500) == 200 && has("\"state\":\"taken\""));
    CHECK(report(id, "\"state\":\"running\",\"percent\":42", 3500) > 0);
    CHECK(list(3500) == 200 && has("\"state\":\"running\",\"percent\":42,\"part\":0,\"parts\":1"));
    /* how far, in bytes, and since when it runs (#1170); without them they are left out */
    CHECK(!has("bytes_") && has("\"elapsed_s\":0"));
    CHECK(report(id, "\"state\":\"running\",\"percent\":42,\"bytes_done\":5000000000,\"bytes_total\":12000000000", 3550) > 0);
    CHECK(list(8600) == 200 && has("\"bytes_done\":5000000000,\"bytes_total\":12000000000,\"elapsed_s\":5"));
    CHECK(report(id, "\"state\":\"running\",\"bytes_done\":9,\"bytes_total\":8", 3560) > 0);
    CHECK(list(3560) == 200 && has("\"bytes_done\":8,\"bytes_total\":8"));
    CHECK(report(id, "\"state\":\"running\",\"bytes_done\":-1,\"bytes_total\":8", 3570) > 0);
    CHECK(list(3570) == 200 && !has("bytes_"));
    /* a report about another request changes nothing */
    CHECK(report(id + 7, "\"state\":\"failed\"", 3600) > 0 && strcmp(g_out, "{\"ok\":true}") == 0);
    CHECK(list(3600) == 200 && has("\"state\":\"running\""));
    CHECK(report(id, "\"state\":\"done\",\"note\":\"name_kept\"", 4000) > 0);
    CHECK(list(4000) == 200 && has("\"state\":\"done\",\"percent\":100") && has("\"note\":\"name_kept\""));
    /* ended: kept for the page, dropped after ten minutes, and a new one may start before that */
    next = asked(5000);
    CHECK(next != id);
    CHECK(report(next, "\"state\":\"failed\",\"reason\":\"base_missing\"", 6000) > 0 && strcmp(g_out, "{\"ok\":true}") == 0);
    CHECK(list(6000) == 200 && has("\"state\":\"failed\"") && has("\"reason\":\"base_missing\""));
    CHECK(list(6000 + INSTALL_HELP_KEEP_MS) == 200 && strcmp(g_out, "{\"offers\":[],\"requests\":[]}") == 0);
}

static void test_timeouts(void) {
    unsigned id;
    install_help_reset();
    nas_polls("", 0);
    id = asked(0);
    CHECK(list(INSTALL_HELP_TAKE_MS - 1) == 200 && has("waiting"));
    CHECK(list(INSTALL_HELP_TAKE_MS) == 200 && has("\"state\":\"failed\"") && has("not_taken"));
    /* the engine comes too late: told to leave it, and it is not given again */
    CHECK(nas_polls("", 21000) > 0 && !has("request"));
    CHECK(report(id, "\"state\":\"taken\"", 21001) > 0 && has("\"cancel\":"));
    CHECK(list(21001) == 200 && has("not_taken"));
    /* taken, then silence */
    id = asked(22000);
    report(id, "\"state\":\"running\",\"percent\":10", 23000);
    CHECK(list(23000 + INSTALL_HELP_LOST_MS - 1) == 200 && has("running"));
    CHECK(list(23000 + INSTALL_HELP_LOST_MS) == 200 && has("\"lost\""));
    /* the engine was only out of reach: its install goes on */
    CHECK(report(id, "\"state\":\"running\",\"percent\":55", 90000) > 0 && !has("cancel"));
    CHECK(list(90000) == 200 && has("\"state\":\"running\",\"percent\":55") && has("\"reason\":\"\""));
}

static void test_stop(void) {
    unsigned id;
    install_help_reset();
    nas_polls("", 0);
    id = asked(0);
    /* before anyone took it */
    CHECK(stop(id, 10) == 200);
    CHECK(list(10) == 200 && has("\"reason\":\"cancelled\""));
    CHECK(nas_polls("", 20) > 0 && !has("request"));
    CHECK(report(id, "\"state\":\"taken\"", 25) > 0 && has("\"cancel\":"));
    CHECK(stop(id, 30) == 404);
    /* while it runs: asked of the engine on every poll until it ends */
    id = asked(40);
    report(id, "\"state\":\"running\",\"percent\":5", 50);
    CHECK(!has("cancel"));
    CHECK(stop(id, 60) == 200);
    CHECK(list(60) == 200 && has("\"state\":\"running\"") && has("\"stopping\":true"));
    CHECK(report(id, "\"state\":\"running\",\"percent\":6", 70) > 0 && has("\"cancel\":"));
    CHECK(report(id, "\"state\":\"failed\",\"reason\":\"cancelled\"", 80) > 0 && !has("\"cancel\":"));
    CHECK(list(80) == 200 && has("\"reason\":\"cancelled\"") && has("\"stopping\":false"));
    CHECK(install_help_cancel("{}", 2, 90, g_out, sizeof g_out) == 400);
}

static void test_refused_requests(void) {
    install_help_reset();
    nas_polls("", 0);
#define ASK(paths, rest) "{\"engine\":\"" NAS "\",\"paths\":" paths rest "}"
#define NAMED ",\"name\":\"G\""
    CHECK(ask("{}", 0) == 400 && has("bad_engine"));
    CHECK(ask(ASK("[]", NAMED), 0) == 400 && has("bad_paths"));
    CHECK(ask(ASK("\"x\"", NAMED), 0) == 400 && has("bad_paths"));
    CHECK(ask(ASK("[\"/data/a.pkg\"]", NAMED), 0) == 400 && has("bad_paths"));
    CHECK(ask(ASK("[\"smb://3fa2c1d0/../a.pkg\"]", NAMED), 0) == 400 && has("bad_paths"));
    CHECK(ask(ASK("[\"smb://3fa2c1d0/a/..\\\\..\\\\b.pkg\"]", NAMED), 0) == 400 && has("bad_paths"));
    CHECK(ask(ASK("[\"smb://3fa2c1d0/notes.txt\"]", NAMED), 0) == 400 && has("bad_paths"));
    CHECK(ask(ASK("[\"smb://3fa2c1d0/\"]", NAMED), 0) == 400 && has("bad_paths"));
    /* every package of one request is on the one share */
    CHECK(ask(ASK("[\"smb://3fa2c1d0/a.pkg\",\"smb://0badc0de/b.pkg\"]", NAMED), 0) == 400 && has("bad_paths"));
    CHECK(ask(ASK("[\"smb://3fa2c1d0/a.pkg\"]", ""), 0) == 400 && has("bad_name"));
    CHECK(ask(ASK("[\"smb://3fa2c1d0/a.pkg\"]", NAMED ",\"replace\":1"), 0) == 400 && has("bad_request"));
    CHECK(ask(ASK("[\"smb://3fa2c1d0/a.pkg\"]", NAMED ",\"rename\":\"N\",\"rename_at\":1"), 0) == 400 && has("bad_rename"));
    /* a share this engine does not have, and an engine that is not there */
    CHECK(ask(ASK("[\"smb://deadbeef/a.pkg\"]", NAMED), 0) == 409 && has("not_offered"));
    CHECK(ask("{\"engine\":\"" PC "\",\"paths\":[\"smb://3fa2c1d0/a.pkg\"]" NAMED "}", 0) == 409 && has("not_offered"));
    CHECK(list(0) == 200 && has("\"requests\":[]"));
    /* a game, its update, a new name */
    CHECK(ask(ASK("[\"smb://3fa2c1d0/g/a.PKG\",\"smb://3fa2c1d0/g/b.fpkg\"]",
                  NAMED ",\"replace\":true,\"rename\":\"New \\\"N\\\"\",\"rename_at\":1,\"rename_all\":true"), 0) == 200);
    CHECK(nas_polls("", 1) > 0 && has("\"paths\":[\"g/a.PKG\",\"g/b.fpkg\"]") &&
          has("\"replace\":true,\"rename\":\"New \\\"N\\\"\",\"rename_at\":1,\"rename_all\":true}"));
}

int main(void) {
    test_offers();
    test_refused_polls();
    test_one_install();
    test_timeouts();
    test_stop();
    test_refused_requests();
    if (failures) {
        fprintf(stderr, "install_help: %d failure(s)\n", failures);
        return 1;
    }
    return 0;
}
