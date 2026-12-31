/*
 * Host self-test for the Game Activity wire format — activity.c's three
 * JSON producers, compiled for real rather than re-implemented.
 *
 * Two bugs motivated this file, and neither was reachable by the older
 * activity_launch_selftest.c, which copies the arithmetic instead of
 * building the source:
 *
 *   1. activity_get_json() emitted "last_played" and "active", but the
 *      engine's ActivityEntry declares last_launch_ts and session_active,
 *      every field #[serde(default)]. The mismatch did not fail to parse;
 *      it silently produced zeros, so the UI's "Last played" read "—" and
 *      the Active badge could never light up.
 *
 *   2. Only the recently-played query carried a title name, because it is
 *      the only one sourced from app.db. The tracked list comes from the
 *      process watcher and the play-time list from the system logger, and
 *      neither source has a name column -- so two of the three tabs showed
 *      bare title ids.
 *
 * Including the .c gives the test the file's statics (record_launch,
 * play_time_json) without widening the header for testing's sake.
 */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "sqlite3.h"

/* The host's kinfo_proc (macOS, Linux) has no ki_runtime / ki_stat; the watcher never runs here. */
#define ACTIVITY_KINFO_RUNTIME_US(ki) ((void)(ki), (uint64_t)0)
#define ACTIVITY_KINFO_STOPPED(ki) ((void)(ki), 0)
#include "../src/activity.c"

int power_phase_quiet(void) { return 0; }

/* content_db.c refuses to edit a running title and asks this. No PS5
 * processes on the host, so nothing is ever running. */
int proc_find_pid_by_title_id(const char *title_id) {
    (void)title_id;
    return -1;
}

/* activity.c's process watcher is never started here (activity_init is
 * not called), but find_running_title() still references this. */
int sceKernelGetAppInfo(pid_t pid, app_info_t *info) {
    (void)pid;
    (void)info;
    return -1;
}

static int failures = 0;
static void check(int cond, const char *what) {
    if (cond) {
        printf("  ok: %s\n", what);
    } else {
        printf("  FAIL: %s\n", what);
        failures++;
    }
}

static void exec_or_die(sqlite3 *db, const char *sql) {
    char *err = NULL;
    if (sqlite3_exec(db, sql, NULL, NULL, &err) != SQLITE_OK) {
        fprintf(stderr, "fixture setup failed: %s\n", err ? err : "?");
        exit(1);
    }
}

/* Same shape as content_db_selftest's fixture: user-id-suffixed table,
 * a second empty user table, and an NPXS system app that the recently
 * played filter must drop. */
static void make_app_db(const char *path) {
    unlink(path);
    sqlite3 *db = NULL;
    assert(sqlite3_open(path, &db) == SQLITE_OK);
    exec_or_die(db, "CREATE TABLE tbl_info_1000000 ("
                    "  titleId TEXT, appId INTEGER, titleName TEXT);");
    exec_or_die(db, "CREATE TABLE tbl_info_1000001 ("
                    "  titleId TEXT, appId INTEGER, titleName TEXT);");
    exec_or_die(db, "INSERT INTO tbl_info_1000000 VALUES"
                    " ('CUSA00900', 101, 'Bloodborne'),"
                    " ('PPSA01650', 102, 'Astro''s Playroom'),"
                    " ('NPXS40000', 103, 'Media Gallery');");
    /* The console's own running totals, per user (#1072): Bloodborne played by both users,
     * Astro's Playroom only in app.db (its sessions are older than the log keeps). */
    exec_or_die(db, "CREATE TABLE tbl_iconinfo_1000000 ("
                    "  titleId TEXT, visible INTEGER, playedTimeOnConsole INT);");
    exec_or_die(db, "CREATE TABLE tbl_iconinfo_1000001 ("
                    "  titleId TEXT, visible INTEGER, playedTimeOnConsole INT);");
    exec_or_die(db, "INSERT INTO tbl_iconinfo_1000000 VALUES"
                    " ('CUSA00900', 1, 7000),"
                    " ('PPSA01650', 1, 300),"
                    " ('NPXS40000', 1, NULL);");
    exec_or_die(db, "INSERT INTO tbl_iconinfo_1000001 VALUES"
                    " ('CUSA00900', 1, 2000);");
    sqlite3_close(db);
}

/* The system logger keeps one JSON document per session in a TEXT
 * column, newest rowid last. totalFgTime is that session's foreground time
 * (a 13.60 console's rows for one title read 21, 1190, 170 in date order). */
static void make_sl2_db(const char *path) {
    unlink(path);
    sqlite3 *db = NULL;
    assert(sqlite3_open(path, &db) == SQLITE_OK);
    exec_or_die(db, "CREATE TABLE tbl_log (event_id TEXT, log TEXT);");
    exec_or_die(db,
        "INSERT INTO tbl_log VALUES"
        " ('ApplicationSessionEndBi','{\"appTitleId\":\"CUSA00900\","
        "\"totalFgTime\":1200}'),"
        " ('ApplicationSessionEndBi','{\"appTitleId\":\"CUSA00900\","
        "\"totalFgTime\":3600}'),"
        " ('ApplicationSessionEndBi','{\"appTitleId\":\"CUSA99999\","
        "\"totalFgTime\":60}'),"
        " ('ApplicationSessionEndBi','{\"appTitleId\":\"CUSA99999\","
        "\"totalFgTime\":1190}'),"
        " ('ApplicationSessionEndBi','{\"appTitleId\":\"CUSA99999\","
        "\"totalFgTime\":170}');");
    sqlite3_close(db);
}

/* The watcher rewrites and syncs the file only when there is something new in it. */
static void test_save_due(void) {
    printf("saves only what changed\n");
    assert(!activity_save_due(0, 0, 100000, 0)); /* idle: never */
    assert(!activity_save_due(1, 0, 30, 0));     /* a change: within the minute */
    assert(activity_save_due(1, 0, 61, 0));
    assert(!activity_save_due(0, 1, 61, 0));     /* a running game's time: every few minutes */
    assert(!activity_save_due(0, 1, 180, 0));
    assert(activity_save_due(0, 1, 181, 0));
    assert(activity_save_due(0, 1, -5, 0));      /* the clock moved back */
    assert(!activity_save_due(0, 0, -5, 0));
    assert(!activity_save_due(1, 1, 100000, 1)); /* the console goes to rest or wakes: nothing (#1454) */
    /* What marks it. */
    g_dirty = 0;
    record_launch("CUSA09999");
    assert(g_dirty == 1);
    g_dirty = 0;
    record_exit("CUSA09999");
    assert(g_dirty == 1);
    g_dirty = 0;
}

/* ── play sessions (#1433) ──────────────────────────────────────────── */

#define END_BI "ApplicationSessionEndBi"

/* One row of the log as a console with the wider table has it; NULL is SQL NULL. */
static void add_session(sqlite3 *db, const char *event, const char *created, const char *u0, const char *u1,
                        const char *u2, const char *u3, const char *doc) {
    sqlite3_stmt *st = NULL;
    const char *v[7] = {event, created, u0, u1, u2, u3, doc};
    assert(sqlite3_prepare_v2(db,
                              "INSERT INTO tbl_log (event_id, created_date, user_id0, user_id1, user_id2,"
                              " user_id3, log) VALUES (?,?,?,?,?,?,?)",
                              -1, &st, NULL) == SQLITE_OK);
    for (int i = 0; i < 7; i++) {
        if (v[i]) sqlite3_bind_text(st, i + 1, v[i], -1, SQLITE_TRANSIENT);
        else sqlite3_bind_null(st, i + 1);
    }
    assert(sqlite3_step(st) == SQLITE_DONE);
    sqlite3_finalize(st);
}

static sqlite3 *open_wide_log(const char *path) {
    unlink(path);
    sqlite3 *db = NULL;
    assert(sqlite3_open(path, &db) == SQLITE_OK);
    exec_or_die(db, "CREATE TABLE tbl_log (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT,"
                    " created_date TEXT, user_id0 INTEGER, user_id1 INTEGER, user_id2 INTEGER,"
                    " user_id3 INTEGER, log TEXT);");
    exec_or_die(db, "CREATE TABLE tbl_config (event_id TEXT, max_record_num INTEGER, enabled INTEGER);");
    exec_or_die(db, "INSERT INTO tbl_config VALUES ('" END_BI "', 3500, 1), ('SomethingElse', 100, 1);");
    return db;
}

/* The log as the report in #1433 describes it: a day and the users on every finished session, an id
 * that looks like its start, the system's own dialogs among the games, and rows that are no session
 * at all. Row ids are in the comments; the checks below name them. */
static void make_sl2_db_wide(const char *path) {
    sqlite3 *db = open_wide_log(path);
    char deep[256] = "", huge[20 * 1024];
    /* 1 */
    add_session(db, END_BI, "2026-09-11 18:22:05.123", "268435457", "-1", "-1", "-1",
                "{\"appSessionId\":63893125325000000,\"appTitleId\":\"PPSA01234\",\"totalFgTime\":1190}");
    /* 2: a start, not an end */
    add_session(db, "ApplicationSessionStartBi", "2026-09-11 18:02:15.000", "268435457", "-1", "-1", "-1",
                "{\"appSessionId\":63893125325000000,\"appTitleId\":\"PPSA01234\"}");
    /* 3: a system dialog */
    add_session(db, END_BI, "2026-09-11 18:30:00.000", "268435457", "-1", "-1", "-1",
                "{\"appSessionId\":63893126000000000,\"appTitleId\":\"NPXS40028\",\"totalFgTime\":40}");
    /* 4: two users in one session */
    add_session(db, END_BI, "2026-09-12 20:00:00.000", "268435457", "268435458", "-1", "-1",
                "{\"appSessionId\":63893217600000000,\"appTitleId\":\"PPSA01234\",\"totalFgTime\":3600}");
    /* 5: cut short */
    add_session(db, END_BI, "2026-09-13 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"appTitleId\":\"PPSA05555\",\"totalFgTime\":50");
    /* 6: a text that holds another key's name and value */
    add_session(db, END_BI, "2026-09-14 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"comment\":\"\\\"appTitleId\\\":\\\"CUSA66666\\\",\\\"totalFgTime\\\":999999\","
                "\"appTitleId\":\"CUSA00900\",\"totalFgTime\":60}");
    /* 7: the same keys one level down come first */
    add_session(db, END_BI, "2026-09-15 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"previous\":{\"appTitleId\":\"CUSA66666\",\"totalFgTime\":999999},"
                "\"appTitleId\":\"CUSA00900\",\"totalFgTime\":61}");
    /* 8: the title only inside a text */
    add_session(db, END_BI, "2026-09-16 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"comment\":\"\\\"appTitleId\\\":\\\"CUSA66666\\\"\",\"totalFgTime\":62}");
    /* 9: an id that is no title id */
    add_session(db, END_BI, "2026-09-17 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"appTitleId\":\"nptitle01\",\"totalFgTime\":10}");
    /* 10 to 13: a time that is a text, below zero, with a fraction, with an exponent */
    add_session(db, END_BI, "2026-09-18 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"appTitleId\":\"CUSA00900\",\"totalFgTime\":\"77\"}");
    add_session(db, END_BI, "2026-09-19 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"appTitleId\":\"CUSA00900\",\"totalFgTime\":-5}");
    add_session(db, END_BI, "2026-09-20 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"appTitleId\":\"CUSA00900\",\"totalFgTime\":12.9}");
    add_session(db, END_BI, "2026-09-21 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"appTitleId\":\"CUSA00900\",\"totalFgTime\":1e3}");
    /* 14: spread over lines, the session id as a text */
    add_session(db, END_BI, "2026-09-22 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\n  \"appSessionId\" : \"63893125325000001\",\n  \"appTitleId\" : \"PPSA01234\",\n"
                "  \"totalFgTime\" : 30\n}\n");
    /* 15: no day, a user id that is no number */
    add_session(db, END_BI, NULL, "0x10000001", NULL, NULL, NULL,
                "{\"appTitleId\":\"PPSA01234\",\"totalFgTime\":31}");
    /* 16: no document */
    add_session(db, END_BI, "2026-09-24 10:00:00.000", "268435457", "-1", "-1", "-1", NULL);
    /* 17: nested deeper than a session's document ever is */
    for (int i = 0; i < 20; i++) strcat(deep, "{\"a\":");
    strcat(deep, "1");
    for (int i = 0; i < 20; i++) strcat(deep, "}");
    add_session(db, END_BI, "2026-09-25 10:00:00.000", "268435457", "-1", "-1", "-1", deep);
    /* 18: something after the document */
    add_session(db, END_BI, "2026-09-26 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"appTitleId\":\"CUSA00900\",\"totalFgTime\":5} x");
    /* 19: a day with a quote and a backslash in it */
    add_session(db, END_BI, "2026\"09\\27", "268435457", "-1", "-1", "-1",
                "{\"appTitleId\":\"PPSA01234\",\"totalFgTime\":32}");
    /* 20: a day far too long, user ids that are no ids */
    add_session(db, END_BI, "2026-09-28 10:00:00.000 and a great deal more than any date is",
                "abc def", "12345678901234567890123", NULL, NULL,
                "{\"appTitleId\":\"PPSA01234\",\"totalFgTime\":33}");
    /* 21: longer than any session's document */
    memset(huge, 'x', sizeof(huge));
    memcpy(huge, "{\"appTitleId\":\"PPSA01234\",\"totalFgTime\":34,\"pad\":\"", 50);
    memcpy(huge + sizeof(huge) - 3, "\"}", 3);
    add_session(db, END_BI, "2026-09-29 10:00:00.000", "268435457", "-1", "-1", "-1", huge);
    /* 22: a session id that is no number */
    add_session(db, END_BI, "2026-09-30 10:00:00.000", "268435457", "-1", "-1", "-1",
                "{\"appSessionId\":\"abc\",\"appTitleId\":\"PPSA01234\",\"totalFgTime\":7}");
    /* 23: the newest */
    add_session(db, END_BI, "2026-12-30 08:01:12.004", "268435458", "-1", "-1", "-1",
                "{\"appSessionId\":63902592072000000,\"appTitleId\":\"PPSA09999\",\"totalFgTime\":5400}");
    sqlite3_close(db);
}

/* `n` finished sessions, every fifth one a system dialog; session ids count up with the rows. */
static void make_sl2_db_long(const char *path, int n) {
    sqlite3 *db = open_wide_log(path);
    exec_or_die(db, "BEGIN");
    for (int i = 1; i <= n; i++) {
        char doc[160], day[40], user[16];
        snprintf(doc, sizeof(doc), "{\"appSessionId\":%lld,\"appTitleId\":\"%s%05d\",\"totalFgTime\":%d}",
                 63890000000000000LL + i, i % 5 == 0 ? "NPXS" : "PPSA", i % 7, i);
        snprintf(day, sizeof(day), "2026-%02d-%02d 12:00:00.000", 1 + i % 12, 1 + i % 28);
        snprintf(user, sizeof(user), "%d", 268435457 + i % 2);
        add_session(db, END_BI, day, user, "-1", "-1", "-1", doc);
    }
    exec_or_die(db, "COMMIT");
    sqlite3_close(db);
}

/* 1 when `s` (`w` bytes) is one whole JSON value and nothing else: every text closes, every object and
 * list closes in order. */
static int json_whole(const char *s, size_t w) {
    char open[64];
    int depth = 0, in_str = 0, closed = 0;
    if (s[w] != '\0') return 0;
    for (size_t i = 0; i < w; i++) {
        char c = s[i];
        if (in_str) {
            if (c == '\\') i++;
            else if (c == '"') in_str = 0;
        } else if (closed) {
            return 0;
        } else if (c == '"') {
            in_str = 1;
        } else if (c == '{' || c == '[') {
            if (depth >= (int)sizeof(open)) return 0;
            open[depth++] = c;
        } else if (c == '}' || c == ']') {
            if (depth == 0 || open[depth - 1] != (c == '}' ? '{' : '[')) return 0;
            if (--depth == 0) closed = 1;
        }
    }
    return closed && !in_str;
}

static int count_of(const char *hay, const char *needle) {
    int n = 0;
    for (const char *p = hay; (p = strstr(p, needle)) != NULL; p += strlen(needle)) n++;
    return n;
}

/* The number after `"key":` in a reply, or -1. */
static long long number_of(const char *json, const char *key) {
    char needle[48];
    snprintf(needle, sizeof(needle), "\"%s\":", key);
    const char *p = strstr(json, needle);
    return p ? strtoll(p + strlen(needle), NULL, 10) : -1;
}

/* Asks for the sessions from the newest down, page after page, into `cap` bytes. Returns how many
 * sessions were listed in all, or -1 when a page was not whole, did not go on, or listed one twice or
 * out of order. `pages`, `skipped`: the pages it took and the rows that were no game. */
static int walk_sessions(size_t cap, int *pages, int *skipped) {
    char *page = malloc(cap); /* exact, so a sanitizer sees an overrun */
    char query[64] = "play_sessions";
    long long last_id = 0, before = 0;
    int listed = 0;
    assert(page);
    *pages = 0;
    *skipped = 0;
    for (int guard = 0; guard < 4000; guard++) {
        size_t w = 0;
        if (activity_db_query_json(query, page, cap, &w) != 0 || !json_whole(page, w) ||
            strstr(page, "\"error\"")) {
            free(page);
            return -1;
        }
        (*pages)++;
        *skipped += (int)number_of(page, "not_games");
        for (const char *p = page; (p = strstr(p, "\"app_session_id\":\"")) != NULL;) {
            long long id = strtoll(p += 18, NULL, 10);
            if (last_id && id >= last_id) { /* newest first, each once */
                free(page);
                return -1;
            }
            last_id = id;
            listed++;
        }
        if (!strstr(page, "\"more\":true")) break;
        long long next = number_of(page, "next");
        if (next <= 0 || (before && next >= before)) { /* a page that does not go on */
            free(page);
            return -1;
        }
        before = next;
        snprintf(query, sizeof(query), "play_sessions:%lld", next);
    }
    free(page);
    return listed;
}

/* The helper's log goes to stderr. Sends it to `path` (NULL: nowhere) until log_back(). */
static int g_stderr_was = -1;
static void log_to(const char *path) {
    fflush(stderr);
    int fd = open(path ? path : "/dev/null", O_WRONLY | O_CREAT | O_TRUNC, 0600);
    g_stderr_was = dup(2);
    assert(fd >= 0 && g_stderr_was >= 0 && dup2(fd, 2) >= 0);
    close(fd);
}
static void log_back(void) {
    fflush(stderr);
    assert(dup2(g_stderr_was, 2) >= 0);
    close(g_stderr_was);
}

/* What the helper logs while it answers `query`. */
static const char *logged(const char *query) {
    static char reply[128 * 1024], text[4096];
    char path[512];
    size_t w = 0, n;
    snprintf(path, sizeof(path), "%s/stderr.txt", ACTIVITY_DIR);
    log_to(path);
    (void)activity_db_query_json(query, reply, sizeof(reply), &w);
    log_back();
    FILE *f = fopen(path, "r");
    assert(f);
    n = fread(text, 1, sizeof(text) - 1, f);
    fclose(f);
    text[n] = '\0';
    return text;
}

/* What a session's document reads as: "<title>/<session id>/<seconds>", "no title" for one that names no
 * game, "bad" for one that is not a whole JSON object. */
static const char *doc_reads(const char *doc) {
    static char out[80];
    session_doc_t d;
    if (session_doc_read(doc, &d) != 0) return "bad";
    if (!d.tid_at) return "no title";
    snprintf(out, sizeof(out), "%s/%s/%lld", d.tid, d.sid, d.fg);
    return out;
}

static void test_session_documents(void) {
    printf("a session's document, read without trusting it\n");
    static const struct {
        const char *doc, *reads, *what;
    } docs[] = {
        {"{\"appTitleId\":\"PPSA01234\",\"appSessionId\":17,\"totalFgTime\":90}", "PPSA01234/17/90",
         "the three keys in any order"},
        {"{\"appTitleId\":\"PPSA01234\"}", "PPSA01234//0", "a title alone: no id, no time"},
        {"{}", "no title", "an empty document names no game"},
        {"", "bad", "nothing at all"},
        {"   \n", "bad", "only blanks"},
        {"[]", "bad", "a list"},
        {"\"PPSA01234\"", "bad", "a text"},
        {"17", "bad", "a number"},
        {"{\"appTitleId\":\"PPSA01234\"", "bad", "an object that never closes"},
        {"{\"appTitleId\":\"PPSA01234}", "bad", "a text that never closes"},
        {"{\"appTitleId\":\"PPSA01234\"]", "bad", "an object closed as a list"},
        {"{\"a\":[1,2}", "bad", "a list closed as an object"},
        {"{\"appTitleId\":\"PPSA01234\",}", "bad", "a comma with nothing after it"},
        {"{\"appTitleId\" \"PPSA01234\"}", "bad", "a key without its colon"},
        {"{\"appTitleId\":\"PPSA01234\" \"totalFgTime\":5}", "bad", "two keys without a comma"},
        {"{appTitleId:\"PPSA01234\"}", "bad", "a key that is no text"},
        {"{\"appTitleId\":\"PPSA01234\",\"a\":tru}", "bad", "a word that is no JSON word"},
        {"{\"appTitleId\":\"PPSA01234\",\"a\":1.}", "bad", "a number that is none"},
        {"{\"appTitleId\":\"PPSA01234\",\"a\":\"x\ny\"}", "bad", "a line break inside a text"},
        {"{\"appTitleId\":\"PPSA01234\"}{\"appTitleId\":\"CUSA66666\"}", "bad", "two documents"},
        {"{\"a\":[true,false,null,-1.5e+3,{\"b\":[]}],\"appTitleId\":\"PPSA01234\"}", "PPSA01234//0",
         "every kind of value before the title"},
        {"{\"a\":[{\"appTitleId\":\"CUSA66666\",\"totalFgTime\":9}],\"appTitleId\":\"PPSA01234\",\"totalFgTime\":3}",
         "PPSA01234//3", "the same keys inside a list of records come first, and lose"},
        {"{\"a\":{\"appTitleId\":\"CUSA66666\",\"totalFgTime\":9,\"appSessionId\":8}}", "CUSA66666/8/9",
         "keys found only one level down are taken: where a firmware keeps them is not known"},
        {"{\"appTitleId\":\"PPSA01234\",\"appTitleId\":\"CUSA66666\"}", "PPSA01234//0",
         "of a key given twice the first counts"},
        {"{\"appTitle\\u0049d\":\"CUSA66666\"}", "no title", "a key spelled with an escape is not the key"},
        {"{\"x\":\"a\\\\\",\"appTitleId\":\"PPSA01234\"}", "PPSA01234//0",
         "a text that ends in a backslash ends there"},
        {"{\"x\":\"a\\\",\\\"appTitleId\\\":\\\"CUSA66666\"}", "no title",
         "a quote inside a text does not end it"},
        {"{\"appTitleId\":\"PPSA0123\"}", "//0", "a title id one digit short is no title id"},
        {"{\"appTitleId\":\"ppsa01234\"}", "//0", "nor one in small letters"},
        {"{\"appTitleId\":\"PPSA\\u0030\\u0031234\"}", "//0", "nor one spelled with escapes"},
        {"{\"appTitleId\":12345}", "no title", "a number is no title"},
        {"{\"appTitleId\":\"PPSA01234\",\"totalFgTime\":99999999999999999999}", "PPSA01234//0",
         "seconds longer than any real count are none"},
        {"{\"appTitleId\":\"PPSA01234\",\"totalFgTime\":3153600001}", "PPSA01234//0",
         "seconds past a century are none"},
        {"{\"appTitleId\":\"PPSA01234\",\"appSessionId\":123456789012345678901}", "PPSA01234//0",
         "a session id of 21 digits is none"},
        {"{\"appTitleId\":\"PPSA01234\",\"appSessionId\":-4}", "PPSA01234//0", "nor one below zero"},
    };
    for (size_t i = 0; i < sizeof(docs) / sizeof(docs[0]); i++)
        check(strcmp(doc_reads(docs[i].doc), docs[i].reads) == 0, docs[i].what);
    for (int lists = SESSIONS_DEPTH_MAX - 1; lists <= SESSIONS_DEPTH_MAX; lists++) {
        /* As deep as a document may be (the object and 15 lists in it), and one deeper. */
        char deep[4 * SESSIONS_DEPTH_MAX + 64] = "{\"appTitleId\":\"PPSA01234\",\"a\":";
        for (int i = 0; i < lists; i++) strcat(deep, "[");
        for (int i = 0; i < lists; i++) strcat(deep, "]");
        strcat(deep, "}");
        if (lists < SESSIONS_DEPTH_MAX)
            check(strcmp(doc_reads(deep), "PPSA01234//0") == 0, "16 levels deep is read");
        else
            check(strcmp(doc_reads(deep), "bad") == 0, "17 levels deep is not");
    }
    {
        /* As long as a document may be, and one byte longer. */
        char *big = malloc(SESSIONS_DOC_MAX + 2);
        assert(big);
        memset(big, ' ', SESSIONS_DOC_MAX + 1);
        memcpy(big, "{\"appTitleId\":\"PPSA01234\"}", 26);
        big[SESSIONS_DOC_MAX] = '\0';
        check(strcmp(doc_reads(big), "PPSA01234//0") == 0, "a document of 16 KiB is read");
        big[SESSIONS_DOC_MAX] = ' ';
        big[SESSIONS_DOC_MAX + 1] = '\0';
        check(strcmp(doc_reads(big), "bad") == 0, "one byte more is not");
        free(big);
    }
}

static void test_play_sessions(void) {
    static char buf[128 * 1024];
    size_t written = 0;

    test_session_documents();
    log_to(NULL); /* the pages below are logged one by one; the log's own checks come after them */

    /* ── the narrow table an older console has: no day, no users ─────── */
    printf("play sessions, the table without a day or users\n");
    make_sl2_db(ACTIVITY_SL2_DB);
    assert(activity_db_query_json("play_sessions", buf, sizeof(buf), &written) == 0);
    check(json_whole(buf, written), "the reply is whole");
    check(strstr(buf, "{\"sessions\":[{\"title_id\":\"CUSA99999\",\"created_date\":\"\",\"app_session_id\":\"\","
                      "\"fg_seconds\":170,\"users\":[]}") == buf,
          "the newest session comes first, with what the log has of it and nothing made up");
    check(count_of(buf, "{\"title_id\":") == 5, "every finished session is listed, one by one");
    check(strstr(buf, "\"next\":1,\"more\":false,\"not_games\":0,\"unreadable\":0,\"has_date\":false,"
                      "\"user_columns\":0,\"source\":\"sl2_log\"}") != NULL,
          "it says that this is all, and what the table has no column for");

    /* ── the table #1433 describes ───────────────────────────────────── */
    printf("play sessions, with their day and users\n");
    make_sl2_db_wide(ACTIVITY_SL2_DB);
    assert(activity_db_query_json("play_sessions", buf, sizeof(buf), &written) == 0);
    check(json_whole(buf, written), "the reply is whole");
    check(strstr(buf, "{\"sessions\":[{\"title_id\":\"PPSA09999\",\"created_date\":\"2026-12-30 08:01:12.004\","
                      "\"app_session_id\":\"63902592072000000\",\"fg_seconds\":5400,"
                      "\"users\":[\"268435458\",\"-1\",\"-1\",\"-1\"]}") == buf,
          "a session says its game, its day as the log says it, its id, its seconds and its users");
    check(strstr(buf, "{\"title_id\":\"PPSA01234\",\"created_date\":\"2026-09-12 20:00:00.000\","
                      "\"app_session_id\":\"63893217600000000\",\"fg_seconds\":3600,"
                      "\"users\":[\"268435457\",\"268435458\",\"-1\",\"-1\"]}") != NULL,
          "a shared session is one session with both users");
    check(strstr(buf, "{\"title_id\":\"PPSA01234\",\"created_date\":\"2026-09-11 18:22:05.123\","
                      "\"app_session_id\":\"63893125325000000\",\"fg_seconds\":1190,") != NULL,
          "the oldest session is there");
    check(count_of(buf, "{\"title_id\":") == 14, "14 sessions of 22 rows are games' sessions");
    check(strstr(buf, "\"next\":1,\"more\":false,\"not_games\":2,\"unreadable\":6,\"has_date\":true,"
                      "\"user_columns\":4,\"source\":\"sl2_log\"}") != NULL,
          "and it counts the rows it left out: 2 no games, 6 not readable");
    check(strstr(buf, "NPXS40028") == NULL, "a system dialog is no game");
    check(strstr(buf, "nptitle01") == NULL, "an id that is no title id is no game");
    check(strstr(buf, "PPSA05555") == NULL, "a document cut short is not trusted for what it has");
    check(strstr(buf, "CUSA66666") == NULL && strstr(buf, "999999") == NULL,
          "a key's name inside a text, or one level down, is not the session's");
    check(strstr(buf, "{\"title_id\":\"CUSA00900\",\"created_date\":\"2026-09-14 10:00:00.000\","
                      "\"app_session_id\":\"\",\"fg_seconds\":60,") != NULL,
          "the session's own keys after such a text are read");
    check(strstr(buf, "{\"title_id\":\"CUSA00900\",\"created_date\":\"2026-09-15 10:00:00.000\","
                      "\"app_session_id\":\"\",\"fg_seconds\":61,") != NULL,
          "the session's own keys win over the same keys one level down");
    check(strstr(buf, "\"created_date\":\"2026-09-18 10:00:00.000\",\"app_session_id\":\"\",\"fg_seconds\":0,") != NULL,
          "seconds given as a text count as none");
    check(strstr(buf, "\"created_date\":\"2026-09-19 10:00:00.000\",\"app_session_id\":\"\",\"fg_seconds\":0,") != NULL,
          "seconds below zero count as none");
    check(strstr(buf, "\"created_date\":\"2026-09-20 10:00:00.000\",\"app_session_id\":\"\",\"fg_seconds\":12,") != NULL,
          "seconds with a fraction lose it");
    check(strstr(buf, "\"created_date\":\"2026-09-21 10:00:00.000\",\"app_session_id\":\"\",\"fg_seconds\":0,") != NULL,
          "seconds with an exponent count as none");
    check(strstr(buf, "{\"title_id\":\"PPSA01234\",\"created_date\":\"2026-09-22 10:00:00.000\","
                      "\"app_session_id\":\"63893125325000001\",\"fg_seconds\":30,") != NULL,
          "a document spread over lines is read, and a session id given as a text");
    check(strstr(buf, "{\"title_id\":\"PPSA01234\",\"created_date\":\"\",\"app_session_id\":\"\","
                      "\"fg_seconds\":31,\"users\":[\"0x10000001\"]}") != NULL,
          "a row without a day has none, and a user id is passed on as the log has it");
    check(strstr(buf, "\"created_date\":\"2026\\\"09\\\\27\",\"app_session_id\":\"\",\"fg_seconds\":32,") != NULL,
          "a quote or a backslash in the day cannot break the reply");
    check(strstr(buf, "\"created_date\":\"\",\"app_session_id\":\"\",\"fg_seconds\":33,\"users\":[]}") != NULL,
          "a day too long to be one is left out, and so are user ids that are no ids");
    check(strstr(buf, "\"fg_seconds\":34,") == NULL, "a document longer than a session's is not read");
    check(strstr(buf, "\"created_date\":\"2026-09-30 10:00:00.000\",\"app_session_id\":\"\",\"fg_seconds\":7,") != NULL,
          "a session id that is no number is left out");

    /* ── a page at a time ────────────────────────────────────────────── */
    printf("play sessions, page by page\n");
    assert(activity_db_query_json("play_sessions:0:5", buf, sizeof(buf), &written) == 0);
    check(json_whole(buf, written) && count_of(buf, "{\"title_id\":") == 4 &&
              strstr(buf, "\"next\":19,\"more\":true,\"not_games\":0,\"unreadable\":1,") != NULL,
          "a page of 5 rows lists the 4 sessions among them and says where the next one starts");
    assert(activity_db_query_json("play_sessions:19:5", buf, sizeof(buf), &written) == 0);
    check(json_whole(buf, written) && count_of(buf, "{\"title_id\":") == 2 &&
              strstr(buf, "\"next\":14,\"more\":true,\"not_games\":0,\"unreadable\":3,") != NULL,
          "the next page goes on below it, also when most of its rows are left out");
    assert(activity_db_query_json("play_sessions:14", buf, sizeof(buf), &written) == 0);
    check(json_whole(buf, written) && count_of(buf, "{\"title_id\":") == 8 &&
              strstr(buf, "\"next\":1,\"more\":false,\"not_games\":2,\"unreadable\":2,") != NULL,
          "the last page ends at the oldest row and says so");
    assert(activity_db_query_json("play_sessions:1", buf, sizeof(buf), &written) == 0);
    check(strstr(buf, "{\"sessions\":[],\"next\":1,\"more\":false,") == buf, "below the oldest row there is nothing");

    {
        const int rows = 2500;
        int pages = 0, skipped = 0, listed;
        make_sl2_db_long(ACTIVITY_SL2_DB, rows);
        listed = walk_sessions(sizeof(buf), &pages, &skipped);
        check(listed == rows - rows / 5 && skipped == rows / 5,
              "2,500 rows come in pages: every session once, newest first, none cut");
        check(pages >= 3, "a page holds at most 1,000 rows");
        listed = walk_sessions(2048, &pages, &skipped);
        check(listed == rows - rows / 5 && skipped == rows / 5 && pages > 100,
              "a small reply buffer means more pages, not fewer sessions");
        int cut = 0;
        for (size_t cap = 1; cap < 1024; cap += 37) {
            char *small = malloc(cap);
            size_t w = 0;
            assert(small);
            if (activity_db_query_json("play_sessions", small, cap, &w) == 0) cut++;
            free(small);
        }
        check(cut == 0, "a buffer too small for a page is an error, never a cut reply");
        assert(activity_db_query_json("play_sessions:0:64", buf, sizeof(buf), &written) == 0);
        check(number_of(buf, "next") == rows - 63 && strstr(buf, "\"more\":true") != NULL,
              "a short first page looks at the newest 64 rows only");
    }

    /* ── a log that cannot be read to its end ────────────────────────── */
    printf("play sessions, a damaged log\n");
    {
        /* One page of the file's oldest rows is wiped: the walk from the newest row down reads fine
         * until it gets there. A walk that stops on an error looks like one that reached the end;
         * the engine keeps what it read as all there is, so it must be told. */
        static const char zeros[4096];
        int pages = 0, skipped = 0;
        int fd = open(ACTIVITY_SL2_DB, O_WRONLY);
        assert(fd >= 0 && lseek(fd, 0, SEEK_END) > 8 * 4096);
        assert(pwrite(fd, zeros, sizeof(zeros), 5 * 4096) == (ssize_t)sizeof(zeros));
        close(fd);
        assert(activity_db_query_json("play_sessions:0:64", buf, sizeof(buf), &written) == 0);
        check(count_of(buf, "{\"title_id\":") > 40 && strstr(buf, "\"more\":true") != NULL &&
                  !strstr(buf, "\"error\""),
              "the newest rows of a damaged log are still read");
        check(walk_sessions(sizeof(buf), &pages, &skipped) == -1 && pages >= 1,
              "where the damage stops the reading, that is an error and not the log's end");
    }

    /* ── what is not a question about sessions ───────────────────────── */
    printf("play sessions, bad questions\n");
    {
        static const char *const bad[] = {"play_sessions:",    "play_sessions:12x", "play_sessions:-3",
                                          "play_sessions:5:0", "play_sessions:5:1001", "play_sessions:5:6:7",
                                          "play_sessions:99999999999999999999"};
        int refused = 0;
        for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
            assert(activity_db_query_json(bad[i], buf, sizeof(buf), &written) == 0);
            if (strstr(buf, "\"error\":\"bad cursor\"") && !strstr(buf, "\"sessions\"")) refused++;
        }
        check(refused == (int)(sizeof(bad) / sizeof(bad[0])), "a cursor that is no row number is refused");
        assert(activity_db_query_json("play_sessionsX", buf, sizeof(buf), &written) == 0);
        check(strstr(buf, "\"error\":\"unknown query\"") != NULL, "another name is another, unknown, query");
    }
    {
        sqlite3 *db = NULL;
        unlink(ACTIVITY_SL2_DB);
        assert(activity_db_query_json("play_sessions", buf, sizeof(buf), &written) == 0);
        check(strstr(buf, "\"error\":\"cannot read the system logger database\"") != NULL &&
                  !strstr(buf, "\"sessions\""),
              "no log to read is an error, not an empty list");
        assert(sqlite3_open(ACTIVITY_SL2_DB, &db) == SQLITE_OK);
        exec_or_die(db, "CREATE TABLE tbl_other (x TEXT);");
        sqlite3_close(db);
        assert(activity_db_query_json("play_sessions", buf, sizeof(buf), &written) == 0);
        check(strstr(buf, "\"error\":\"the system logger database has no session log\"") != NULL,
              "a log without the sessions table says so");
    }

    /* ── the older question is answered as before ────────────────────── */
    make_sl2_db(ACTIVITY_SL2_DB);
    assert(activity_db_query_json("play_time", buf, sizeof(buf), &written) == 0);
    check(strstr(buf, "\"title_id\":\"CUSA99999\",\"total_seconds\":1420") != NULL,
          "play_time still adds the sessions up");
    log_back();

    /* ── what the helper's log says of a page (a bug report copies that log) ── */
    printf("play sessions, the helper's log\n");
    {
        const char *log;
        sqlite3 *db;
        make_sl2_db_wide(ACTIVITY_SL2_DB);
        atomic_store(&g_sessions_facts_us, 0);
        log = logged("play_sessions");
        check(strstr(log, "[activity] play sessions: page 1 (from the newest): 22 rows read, 14 listed "
                          "(11 with a day), 2 no games, 6 unreadable, the log ends here; days 2026-09-11 to "
                          "2026-12-30; date like \"9999-99-99 99:99:99.999\", session id of 17 digits, "
                          "4 user columns\n") != NULL,
              "a page leaves one line: its counts, the days it reaches from and to, the form of a date");
        check(strstr(log, "[activity] play sessions log: 22 rows of this kind, row ids 1 to 23; columns "
                          "id,event_id,created_date,user_id0,user_id1,user_id2,user_id3,log; settings "
                          "(event_id,max_record_num,enabled): ApplicationSessionEndBi|3500|1\n") != NULL,
              "the first page also says what the log holds and what its settings say");
        check(count_of(log, "\n") == 2, "and that is all it logs");
        check(!strstr(log, "PPSA") && !strstr(log, "CUSA") && !strstr(log, "NPXS") && !strstr(log, "2684354") &&
                  !strstr(log, "08:01") && !strstr(log, "6389") && !strstr(log, "6390"),
              "no game, no user, no time of day and no session id is in the log");

        log = logged("play_sessions");
        check(log[0] == '\0', "the same page again within the hour is not logged again");
        g_sessions_last_us -= SESSIONS_SAME_LINE_US;
        log = logged("play_sessions");
        check(count_of(log, "\n") == 1 && strstr(log, "14 listed (11 with a day)") != NULL,
              "after an hour it is, once");

        log = logged("play_sessions:0:5");
        check(strstr(log, "play sessions: page 1 (from the newest): 5 rows read, 4 listed (2 with a day), "
                          "0 no games, 1 unreadable, more below; days 2026-09-30 to 2026-12-30;") != NULL,
              "the days are those of the sessions that have one");
        check(count_of(log, "\n") == 1, "what the log holds is not said again with every reading");
        log = logged("play_sessions:19:5");
        check(strstr(log, "play sessions: page 2: 5 rows read, 2 listed (1 with a day), 0 no games, "
                          "3 unreadable, more below; days 2026-09-22 to 2026-09-22; date like "
                          "\"9999-99-99 99:99:99.999\", session id of 17 digits,") != NULL,
              "the pages of one reading are numbered");
        log = logged("play_sessions:1");
        check(strstr(log, "page 3: 0 rows read, 0 listed (0 with a day), 0 no games, 0 unreadable, "
                          "the log ends here; days none to none;") != NULL,
              "a page without sessions says so");

        /* A console that writes the day in a form nobody has reported: the line says which. */
        db = open_wide_log(ACTIVITY_SL2_DB);
        add_session(db, END_BI, "1757605325123", "268435457", "-1", "-1", "-1",
                    "{\"appSessionId\":\"abc\",\"appTitleId\":\"PPSA01234\",\"totalFgTime\":7}");
        add_session(db, END_BI, "1757605399456", "268435457", "-1", "-1", "-1",
                    "{\"appTitleId\":\"PPSA01234\",\"totalFgTime\":8}");
        sqlite3_close(db);
        log = logged("play_sessions");
        check(strstr(log, "2 rows read, 2 listed (0 with a day), 0 no games, 0 unreadable, the log ends here; "
                          "days ? to ?; date like \"9999999999999\", session id of 0 digits, 4 user columns\n") != NULL,
              "a day in a form not read here is a question mark, and the form is said: digits, never the date");
        check(!strstr(log, "17576"), "the date itself is not in the log");
        {
            /* The forms a date is told in, never what it says. */
            static const char *const forms[][2] = {
                {"2026-09-11T18:22:05.123Z", "9999-99-99T99:99:99.999Z"},
                {"Fri Sep 11 2026 18:22", "aaa aaa 99 9999 99:99"},
                {"11.09.2026 \"x\\", "99.99.9999 ?a?"},
                {"", ""},
            };
            int told = 0;
            for (size_t i = 0; i < sizeof(forms) / sizeof(forms[0]); i++) {
                char form[SESSIONS_DATE_MAX + 1];
                session_form(forms[i][0], form, sizeof(form));
                if (strcmp(form, forms[i][1]) == 0) told++;
            }
            check(told == 4, "a date's form keeps its signs, and no digit or word of it");
        }

        make_sl2_db(ACTIVITY_SL2_DB);
        atomic_store(&g_sessions_facts_us, 0);
        log = logged("play_sessions");
        check(strstr(log, "5 listed (0 with a day), 0 no games, 0 unreadable, the log ends here; days ? to ?; "
                          "date like \"(no such column)\", session id of 0 digits, 0 user columns\n") != NULL,
              "a table without a day says that it has none");
        check(strstr(log, "play sessions log: 5 rows of this kind, row ids 1 to 5; columns event_id,log; "
                          "settings (not read): none for this kind\n") != NULL,
              "and a log without a settings table says that too");

        log_to(NULL);
        make_sl2_db_long(ACTIVITY_SL2_DB, 3500);
        log_back();
        atomic_store(&g_sessions_facts_us, 0);
        log = logged("play_sessions:0:1");
        check(strstr(log, "play sessions log: 3500 rows of this kind, row ids 1 to 3500;") != NULL &&
                  strstr(log, "ApplicationSessionEndBi|3500|1; the rows have reached the 3500 there\n") != NULL,
              "a log that has reached a number its settings name says so");
    }
    make_sl2_db(ACTIVITY_SL2_DB);
}

int main(void) {
    test_save_due();
    make_app_db(CONTENT_DB_APP);
    make_sl2_db(ACTIVITY_SL2_DB);

    char buf[64 * 1024];
    size_t written = 0;

    /* ── 1. tracked list: the engine's field names, not the payload's ── */
    printf("tracked list wire format\n");
    record_launch("CUSA00900");
    assert(activity_get_json(buf, sizeof(buf), &written) == 0);

    check(strstr(buf, "\"last_launch_ts\":") != NULL,
          "emits last_launch_ts (engine reads this; \"last_played\" "
          "silently defaulted to 0)");
    check(strstr(buf, "\"session_active\":true") != NULL,
          "emits session_active (engine reads this; \"active\" silently "
          "defaulted to false)");
    check(strstr(buf, "\"last_seen_ts\":") != NULL,
          "emits last_seen_ts, which the client type declares");
    check(strstr(buf, "\"last_played\"") == NULL,
          "no longer emits the payload-only \"last_played\" spelling");

    /* ── 2. tracked list carries a name ─────────────────────────────── */
    printf("tracked list name join\n");
    check(strstr(buf, "\"name\":\"Bloodborne\"") != NULL,
          "joins the app.db name onto a tracked title");

    record_launch("CUSA11111");
    assert(activity_get_json(buf, sizeof(buf), &written) == 0);
    check(strstr(buf, "\"title_id\":\"CUSA11111\",\"name\"") == NULL,
          "a title absent from app.db gets no name key, rather than \"\"");

    /* ── the clock moved back during a session ───────────────────────── */
    printf("clock moved back mid-session\n");
    record_launch("CUSA22222");
    {
        entry_t *e = find_entry("CUSA22222");
        /* Started and last launched two hours ahead of the clock as it reads now, last seen before
         * its own start: what a step back leaves (this app sets the clock; NTP can step it). */
        e->session_started_ts += 7200;
        e->last_launch_ts = e->session_started_ts;
        e->last_seen_ts = e->session_started_ts - 3600;
        assert(activity_get_json(buf, sizeof(buf), &written) == 0);
        check(strstr(buf, "\"total_seconds\":1844") == NULL,
              "the live total of a session that started ahead of the clock does not underflow");
        record_launch("CUSA22222");
        check(e->launches == 2, "a launch after the step is a launch, not a bounce");
        check(e->total_seconds == 0, "a span that runs backwards banks nothing");
    }

    /* ── a total an older helper saved after underflowing ────────────── */
    printf("underflowed total on disk\n");
    {
        entry_t *e = find_entry("CUSA22222");
        e->total_seconds = 18446744073709551000ull;
        e->session_started_ts = 0;
        save_state();
        e->total_seconds = 0;
        g_count = 0;
        load_state();
        e = find_entry("CUSA22222");
        check(e != NULL, "the title is still there after the reload");
        check(e && e->total_seconds == 0, "the impossible total is dropped at load");
    }

    /* ── 3. play time carries a name ────────────────────────────────── */
    printf("play-time name join\n");
    assert(activity_db_query_json("play_time", buf, sizeof(buf), &written) == 0);
    check(strstr(buf, "\"name\":\"Bloodborne\"") != NULL,
          "joins the app.db name onto a play-time row");
    check(strstr(buf, "\"title_id\":\"CUSA00900\",\"total_seconds\":9000") != NULL,
          "uses the console's own total, summed over its users (#1072)");
    check(strstr(buf, "\"title_id\":\"CUSA99999\",\"total_seconds\":1420") != NULL,
          "a title app.db keeps no total for adds up all its sessions, not just the newest");
    check(strstr(buf, "\"title_id\":\"PPSA01650\",\"total_seconds\":300") != NULL,
          "a title with a console total but no logged session is listed");
    check(strstr(buf, "NPXS40000") == NULL, "a title with no time anywhere is not listed");
    check(strstr(buf, "\"source\":\"app_db\"") != NULL, "says the totals came from app.db");
    check(strstr(buf, "\"total_seconds\":9000,\"name\":\"Bloodborne\",\"from_log\":false,\"log_seconds\":") != NULL,
          "says a row is the console's own total (#1381)");
    check(strstr(buf, "\"total_seconds\":1420,\"from_log\":true}") != NULL,
          "says a row is only the log's sessions (#1381)");
    {
        /* One user's table that cannot be read: a sum without it would look like lost play. */
        sqlite3 *db = NULL;
        assert(sqlite3_open(CONTENT_DB_APP, &db) == SQLITE_OK);
        exec_or_die(db, "PRAGMA writable_schema=ON;"
                        "UPDATE sqlite_master SET rootpage=9999 WHERE name='tbl_iconinfo_1000001';");
        sqlite3_close(db);
        assert(activity_db_query_json("play_time", buf, sizeof(buf), &written) == 0);
        check(strstr(buf, "\"source\":\"app_db\"") == NULL,
              "totals missing a user's part are not called the console's own");
        check(strstr(buf, "\"from_log\":false") == NULL, "nor is any row of them");
        make_app_db(CONTENT_DB_APP);
    }

    /* ── 4. recently played did not regress ─────────────────────────── */
    printf("recently played\n");
    assert(activity_db_query_json("recently_played", buf, sizeof(buf),
                                  &written) == 0);
    check(strstr(buf, "\"name\":\"Bloodborne\"") != NULL,
          "still names installed titles");
    check(strstr(buf, "NPXS40000") == NULL,
          "still drops Sony's own system apps");

    /* ── 5. a reply buffer of any size: whole entries, or an error ───── */
    printf("small reply buffers\n");
    {
        int cut = 0, whole = 0, grew = 1, last = -1;
        assert(activity_get_json(buf, sizeof(buf), &written) == 0);
        size_t full = written;
        for (size_t cap = 1; cap <= full + 8; cap++) {
            char *small = malloc(cap); /* exact, so a sanitizer sees an overrun */
            size_t w = 0;
            assert(small);
            if (activity_get_json(small, cap, &w) == 0) {
                /* every object that opens closes, and the list and the reply end */
                int depth = 0, in_str = 0, bad = w >= cap || small[w] != '\0' || w < 2 ||
                                                 strcmp(small + w - 2, "]}") != 0;
                int entries = 0;
                for (size_t i = 0; i < w && !bad; i++) {
                    char c = small[i];
                    if (in_str) {
                        if (c == '\\') i++;
                        else if (c == '"') in_str = 0;
                    } else if (c == '"') {
                        in_str = 1;
                    } else if (c == '{' || c == '[') {
                        if (c == '{' && depth == 2) entries++;
                        depth++;
                    } else if (c == '}' || c == ']') {
                        depth--;
                    }
                }
                if (bad || depth != 0 || in_str) cut++;
                else whole++;
                if (entries < last) grew = 0;
                last = entries;
            }
            free(small);
        }
        check(whole > 0, "replies that fit are answered");
        check(cut == 0, "no reply ends inside an entry, whatever the buffer's size");
        check(grew, "a larger buffer never lists fewer titles");
    }

    /* ── 6. the finished sessions one by one (#1433) ────────────────── */
    test_play_sessions();

    if (failures) {
        printf("\n%d check(s) failed\n", failures);
        return 1;
    }
    printf("\nall activity JSON checks passed\n");
    return 0;
}
