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
    assert(!activity_save_due(0, 0, 100000)); /* idle: never */
    assert(!activity_save_due(1, 0, 30));     /* a change: within the minute */
    assert(activity_save_due(1, 0, 61));
    assert(!activity_save_due(0, 1, 61));     /* a running game's time: every few minutes */
    assert(!activity_save_due(0, 1, 180));
    assert(activity_save_due(0, 1, 181));
    assert(activity_save_due(0, 1, -5));      /* the clock moved back */
    assert(!activity_save_due(0, 0, -5));
    /* What marks it. */
    g_dirty = 0;
    record_launch("CUSA09999");
    assert(g_dirty == 1);
    g_dirty = 0;
    record_exit("CUSA09999");
    assert(g_dirty == 1);
    g_dirty = 0;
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

    if (failures) {
        printf("\n%d check(s) failed\n", failures);
        return 1;
    }
    printf("\nall activity JSON checks passed\n");
    return 0;
}
