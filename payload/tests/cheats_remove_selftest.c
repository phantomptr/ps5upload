/* Host test for removing one of a game's cheat files (cheats_remove.h, #1453), on real files: only a
 * file the helper listed goes, and the other files' saved switches stay with their cheats.
 * Build: see the root Makefile test-payload. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "../src/cheats_session.c"
#include "cheats_list.h" /* CHEATS_STATE_FILE_MAX */
#include "cheats_remove.h"

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

static char root[64];
static found_file_t disk[4]; /* what the folders hold; relist gives those still there */
static int n_disk;

static void put_file(const char *name, const char *text) {
    char p[MAX_CHEAT_FILEPATH];
    snprintf(p, sizeof p, "%s/%s", root, name);
    FILE *f = fopen(p, "w");
    if (!f) abort();
    fputs(text, f);
    fclose(f);
}

static int exists(const char *name) {
    char p[MAX_CHEAT_FILEPATH];
    snprintf(p, sizeof p, "%s/%s", root, name);
    return access(p, F_OK) == 0;
}

static const char *text_of(const char *name) {
    static char buf[256];
    char p[MAX_CHEAT_FILEPATH];
    snprintf(p, sizeof p, "%s/%s", root, name);
    FILE *f = fopen(p, "r");
    if (!f) return "(none)";
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    buf[n] = '\0';
    fclose(f);
    return buf;
}

static void put_listed(const char *name, int mods) {
    found_file_t *d = &disk[n_disk++];
    memset(d, 0, sizeof *d);
    snprintf(d->path, sizeof d->path, "%s/%s", root, name);
    d->ours = 1;
    d->mods = mods;
    put_file(name, "x");
}

/* The folder's order can change when a file goes: `backwards` lists them the other way round. */
static int relist(void *ctx, found_file_t *out, int max) {
    int backwards = ctx && *(int *)ctx, n = 0;
    for (int k = 0; k < n_disk && n < max; k++) {
        const found_file_t *d = &disk[backwards ? n_disk - 1 - k : k];
        if (access(d->path, F_OK) == 0) out[n++] = *d;
    }
    return n;
}

static int map[64], n_map;

static int remove_named(const char *name, const char *state, int backwards, size_t cap) {
    static char out[CHEATS_STATE_FILE_MAX];
    found_file_t now[CHEATS_FILES_MAX];
    char sp[MAX_CHEAT_FILEPATH];
    int t = cheats_found_pick(disk, n_disk, name);
    if (t < 0) return -2;
    snprintf(sp, sizeof sp, "%s/state.json", root);
    if (state[0]) put_file("state.json", state);
    return cheats_remove_one(sp, state, disk, n_disk, t, relist, &backwards, now, map, 64, &n_map, out, cap);
}

static void three_files(void) {
    n_disk = 0;
    put_listed("A.json", 2);
    put_listed("B.shn", 3);
    put_listed("C.mc4", 2);
    char p[MAX_CHEAT_FILEPATH];
    snprintf(p, sizeof p, "%s/state.json", root);
    unlink(p);
}

static void no_leftovers(void) {
    CHECK(!exists("state.json.old"));
    CHECK(!exists("state.json.tmp"));
}

/* Only a whole file name of the helper's own list is taken. */
static void only_listed_names(void) {
    three_files();
    CHECK(cheats_found_pick(disk, n_disk, "B.shn") == 1);
    CHECK(cheats_found_pick(disk, n_disk, disk[1].path) == -1);
    CHECK(cheats_found_pick(disk, n_disk, "../B.shn") == -1);
    CHECK(cheats_found_pick(disk, n_disk, "/B.shn") == -1);
    CHECK(cheats_found_pick(disk, n_disk, "B") == -1);
    CHECK(cheats_found_pick(disk, n_disk, "b.shn") == -1);
    CHECK(cheats_found_pick(disk, n_disk, "") == -1);
    CHECK(cheats_found_pick(disk, n_disk, NULL) == -1);
}

static void switches_follow_their_cheats(void) {
    /* A: 0 1 | B: 2 3 4 | C: 5 6. The file in the middle goes: C's cheats move to 2 and 3. */
    three_files();
    CHECK(remove_named("B.shn", "{\"0\":true,\"3\":true,\"5\":false,\"6\":true}", 0, CHEATS_STATE_FILE_MAX) == 0);
    CHECK(exists("A.json") && !exists("B.shn") && exists("C.mc4"));
    CHECK(strcmp(text_of("state.json"), "{\"0\":true,\"2\":false,\"3\":true}") == 0);
    no_leftovers();
    CHECK(n_map == 7 && map[1] == 1 && map[2] == -1 && map[4] == -1 && map[5] == 2 && map[6] == 3);

    /* The folder lists the rest in another order afterwards: still each file's own switches. */
    three_files();
    CHECK(remove_named("A.json", "{\"2\":true,\"6\":true}", 1, CHEATS_STATE_FILE_MAX) == 0);
    /* now C: 0 1 | B: 2 3 4 */
    CHECK(cheats_state_get(text_of("state.json"), 2) == CHEATS_SW_ON);
    CHECK(cheats_state_get(text_of("state.json"), 1) == CHEATS_SW_ON);
    CHECK(cheats_state_get(text_of("state.json"), 0) == CHEATS_SW_UNSET);
    CHECK(cheats_state_get(text_of("state.json"), 6) == CHEATS_SW_UNSET);

    /* Only the removed file had one on: no sidecar is left. */
    three_files();
    CHECK(remove_named("C.mc4", "{\"5\":true}", 0, CHEATS_STATE_FILE_MAX) == 0);
    CHECK(!exists("state.json"));
    no_leftovers();

    /* Nothing was ever switched. */
    three_files();
    CHECK(remove_named("C.mc4", "", 0, CHEATS_STATE_FILE_MAX) == 0);
    CHECK(!exists("C.mc4") && !exists("state.json"));
}

/* The switches cannot be written: they are off, never left on another file's cheats. */
static void lost_switches_are_off(void) {
    three_files();
    CHECK(remove_named("A.json", "{\"2\":true}", 0, 4) == 1);
    CHECK(!exists("A.json") && !exists("state.json"));
    no_leftovers();
}

/* The file cannot be removed: everything is as it was. */
static void a_failed_removal_changes_nothing(void) {
    three_files();
    char p[MAX_CHEAT_FILEPATH], in[MAX_CHEAT_FILEPATH + 8];
    snprintf(p, sizeof p, "%s", disk[0].path);
    unlink(p);
    mkdir(p, 0755); /* unlink() refuses a folder */
    snprintf(in, sizeof in, "%s/in", p);
    mkdir(in, 0755);
    CHECK(remove_named("A.json", "{\"2\":true}", 0, CHEATS_STATE_FILE_MAX) == -1);
    CHECK(strcmp(text_of("state.json"), "{\"2\":true}") == 0);
    no_leftovers();
    rmdir(in);
    rmdir(p);
}

/* Offs that could not be saved are kept by position too. */
static void unsaved_offs_move(void) {
    cheats_offs_t o;
    memset(&o, 0, sizeof o);
    const int m[] = { -1, -1, 0, 1 };
    cheats_offs_add(&o, 7, "CUSA00001", 1);
    cheats_offs_add(&o, 7, "CUSA00001", 3);
    cheats_offs_remap(&o, "CUSA00002", m, 4);
    CHECK(cheats_offs_has(&o, "CUSA00001", 3));
    cheats_offs_remap(&o, "CUSA00001", m, 4);
    CHECK(o.n == 1 && cheats_offs_has(&o, "CUSA00001", 1) && !cheats_offs_has(&o, "CUSA00001", 3));
}

int main(void) {
    snprintf(root, sizeof root, "/tmp/ps5upload-cheats-remove-XXXXXX");
    if (!mkdtemp(root)) return 1;
    only_listed_names();
    switches_follow_their_cheats();
    lost_switches_are_off();
    a_failed_removal_changes_nothing();
    unsaved_offs_move();
    char cmd[128];
    snprintf(cmd, sizeof cmd, "rm -rf '%s'", root);
    if (system(cmd) != 0) failures++;
    if (failures) {
        fprintf(stderr, "cheats_remove: %d failures\n", failures);
        return 1;
    }
    return 0;
}
