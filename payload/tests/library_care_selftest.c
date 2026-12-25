/* Host self-test for Minion's library care (src/library_care.c) against the lease stand-in
 * (src/lease_fallback.c, the leases.h contract): trash on the same drive, restore, the 7-day purge,
 * refusal across devices, organize preview/apply/undo, abort-on-change, and lease refusals.
 *
 * The console's paths (/data/...) are mapped under a temp folder by a thin ops wrapper, so the real
 * POSIX code (lc_local_ops) does the work. Build: see the top-level Makefile's test-payload. */
#include <assert.h>
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "leases.h"
#include "library_care.h"

static char g_root[256];
static int g_cross; /* 1: same_dev answers "crosses" */
static int g_fail;

#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            g_fail = 1;                                                  \
        }                                                                \
    } while (0)

/* "/data/x" -> "<root>/data/x"; "smb://s1/x" -> "<root>/share-s1/x" */
static void real(const char *p, char *out, size_t cap) {
    if (!strncmp(p, "smb://", 6)) {
        const char *s = strchr(p + 6, '/');
        snprintf(out, cap, "%s/share-%.*s%s", g_root, (int)(s ? s - (p + 6) : (long)strlen(p + 6)), p + 6, s ? s : "");
    } else
        snprintf(out, cap, "%s%s", g_root, p);
}

static int w_stat(void *c, const char *p, lc_stat_t *st) {
    char r[2048];
    (void)c;
    real(p, r, sizeof r);
    return lc_local_ops.stat(NULL, r, st);
}
static int w_rename(void *c, const char *a, const char *b) {
    char ra[2048], rb[2048];
    (void)c;
    real(a, ra, sizeof ra);
    real(b, rb, sizeof rb);
    return lc_local_ops.move_to(NULL, ra, rb);
}
static int w_mkdir(void *c, const char *p) {
    char r[2048];
    (void)c;
    real(p, r, sizeof r);
    return lc_local_ops.mkdir(NULL, r);
}
static int w_rmdir(void *c, const char *p) {
    char r[2048];
    (void)c;
    real(p, r, sizeof r);
    return lc_local_ops.rmdir(NULL, r);
}
static int w_remove(void *c, const char *p) {
    char r[2048];
    (void)c;
    real(p, r, sizeof r);
    return lc_local_ops.remove_tree(NULL, r);
}
static int w_same(void *c, const char *a, const char *d) {
    char ra[2048], rd[2048];
    (void)c;
    if (g_cross) return 0;
    real(a, ra, sizeof ra);
    real(d, rd, sizeof rd);
    return lc_local_ops.same_dev(NULL, ra, rd);
}
static int w_write(void *c, const char *p, const char *d, size_t n) {
    char r[2048];
    (void)c;
    real(p, r, sizeof r);
    return lc_local_ops.write_file(NULL, r, d, n);
}
static char *w_read(void *c, const char *p, size_t max, size_t *n) {
    char r[2048];
    (void)c;
    real(p, r, sizeof r);
    return lc_local_ops.read_file(NULL, r, max, n);
}
static int w_list(void *c, const char *d, lc_list_cb cb, void *arg) {
    char r[2048];
    (void)c;
    real(d, r, sizeof r);
    return lc_local_ops.list(NULL, r, cb, arg);
}
static const lc_ops_t W = { NULL, w_stat, w_rename, w_mkdir, w_rmdir, w_remove, w_same, w_write, w_read, w_list };

static void mk(const char *p) {
    char r[2048];
    real(p, r, sizeof r);
    CHECK(mkdir(r, 0777) == 0);
}
static void put(const char *p, const char *data) {
    char r[2048];
    FILE *f;
    real(p, r, sizeof r);
    f = fopen(r, "wb");
    CHECK(f != NULL);
    if (f) {
        fputs(data, f);
        fclose(f);
    }
}
static int there(const char *p) {
    char r[2048];
    struct stat st;
    real(p, r, sizeof r);
    return lstat(r, &st) == 0;
}

static uint64_t g_now_ms = 1000;
static uint64_t fake_mono(void) { return g_now_ms; }

static const char *g_upload; /* an implicit write lease, as an AVA1 upload root */
static int fake_implicit(lease_implicit_t *out, int max) {
    char key[LEASE_KEY_MAX];
    if (!g_upload || max < 1) return 0;
    snprintf(key, sizeof key, "path:%s", g_upload);
    memset(out, 0, sizeof *out);
    if (lease_req_fill(&out[0].req, key, LEASE_WRITE, 0) != 0) return -1;
    snprintf(out[0].owner.surface, sizeof out[0].owner.surface, "app");
    snprintf(out[0].label, sizeof out[0].label, "Uploading");
    return 1;
}

static int count_trash(void) {
    char json[16384];
    const char *drives[] = { "/data" };
    int n = lc_trash_list_json(&W, drives, 1, json, sizeof json), c = 0;
    const char *p = json;
    CHECK(n > 0);
    while ((p = strstr(p, "\"id\":")) != NULL) {
        c++;
        p += 5;
    }
    return c;
}

static void first_id(char *id, size_t cap) {
    char json[16384];
    const char *drives[] = { "/data" }, *p;
    id[0] = '\0';
    if (lc_trash_list_json(&W, drives, 1, json, sizeof json) < 0) return;
    p = strstr(json, "\"id\":\"");
    if (p) snprintf(id, cap, "%.*s", (int)strcspn(p + 6, "\""), p + 6);
}

static void test_trash(void) {
    char id[64], why[32], hw[32];
    mk("/data");
    mk("/data/homebrew");
    mk("/data/homebrew/GameA");
    put("/data/homebrew/GameA/eboot.bin", "x");
    put("/data/homebrew/copy.pkg", "pkgdata");

    /* drives */
    CHECK(lc_drive_of("/data/homebrew/x", why, sizeof why) == 0 && !strcmp(why, "/data"));
    CHECK(lc_drive_of("/mnt/usb0/a", why, sizeof why) == 0 && !strcmp(why, "/mnt/usb0"));
    CHECK(lc_drive_of("/mnt/ext10/a", why, sizeof why) == 0 && !strcmp(why, "/mnt/ext10"));
    CHECK(lc_drive_of("/data", why, sizeof why) != 0);
    CHECK(lc_drive_of("/mnt/ps5upload/img/x", why, sizeof why) != 0);
    CHECK(lc_drive_of("/data/../system/x", why, sizeof why) != 0);
    CHECK(lc_drive_of("/data/.ps5upload-trash/1-a/x", why, sizeof why) != 0);

    /* across devices: refused, nothing moved */
    g_cross = 1;
    CHECK(lc_trash_move(&W, "/data/homebrew/copy.pkg", "Minion", "Game", 1000, id, sizeof id, why, sizeof why, NULL, 0) != 0);
    CHECK(!strcmp(why, "cross_device"));
    CHECK(there("/data/homebrew/copy.pkg"));
    g_cross = 0;

    /* a lease held by someone else: refused as in use */
    {
        lease_req_t r;
        lease_owner_t other = { "app", "abcd", "w1", "j1" };
        uint64_t lid = 0;
        lease_hit_t hit;
        CHECK(lease_req_fill(&r, "path:/data/homebrew", LEASE_CHANGE, 0) == 0);
        CHECK(leases_take(&r, 1, &other, "Moving", 0, 0, &lid, &hit, NULL, 0, NULL) == 1);
        CHECK(lc_trash_move(&W, "/data/homebrew/copy.pkg", "Minion", "Game", 1000, id, sizeof id, why, sizeof why, hw,
                            sizeof hw) != 0);
        CHECK(!strcmp(why, "in_use") && !strcmp(hw, "path_changing"));
        CHECK(there("/data/homebrew/copy.pkg"));
        CHECK(leases_release(lid, &other) == 1);
    }
    /* an upload writing into the folder (implicit write lease): refused as path_writing */
    g_upload = "/data/homebrew/GameA";
    CHECK(lc_trash_move(&W, "/data/homebrew/GameA", "Minion", "A", 1000, id, sizeof id, why, sizeof why, hw, sizeof hw) != 0);
    CHECK(!strcmp(why, "in_use") && !strcmp(hw, "path_writing"));
    g_upload = NULL;

    /* moved into the same drive's trash, listed, restored */
    CHECK(lc_trash_move(&W, "/data/homebrew/copy.pkg", "Minion", "Game\tTab", 1000, id, sizeof id, why, sizeof why, NULL, 0) == 0);
    CHECK(!there("/data/homebrew/copy.pkg"));
    CHECK(count_trash() == 1);
    /* the origin taken meanwhile: restore refused, item kept in the trash */
    put("/data/homebrew/copy.pkg", "new");
    CHECK(lc_trash_restore(&W, "/data", id, why, sizeof why) != 0 && !strcmp(why, "origin_taken"));
    {
        char r[2048];
        real("/data/homebrew/copy.pkg", r, sizeof r);
        unlink(r);
    }
    CHECK(lc_trash_restore(&W, "/data", id, why, sizeof why) == 0);
    CHECK(there("/data/homebrew/copy.pkg"));
    CHECK(count_trash() == 0);
    /* a bad id never escapes the trash folder */
    CHECK(lc_trash_restore(&W, "/data", "../x", why, sizeof why) != 0);
    CHECK(lc_trash_empty(&W, "/data", "../../homebrew") == -1);

    /* restore into a folder that is gone: its folders are made again */
    CHECK(lc_trash_move(&W, "/data/homebrew/GameA", "Minion", "A", 2000, id, sizeof id, why, sizeof why, NULL, 0) == 0);
    {
        char r[2048];
        real("/data/homebrew/copy.pkg", r, sizeof r);
        unlink(r);
        real("/data/homebrew", r, sizeof r);
        CHECK(rmdir(r) == 0);
    }
    CHECK(lc_trash_restore(&W, "/data", id, why, sizeof why) == 0);
    CHECK(there("/data/homebrew/GameA/eboot.bin"));

    /* the 7-day purge: not before, at 7 days; one dated in the future is kept */
    CHECK(lc_trash_move(&W, "/data/homebrew/GameA", "Minion", "A", 10000, id, sizeof id, why, sizeof why, NULL, 0) == 0);
    for (int day = 0; day < 7; day++) {
        CHECK(lc_trash_purge(&W, "/data", 10000 + day * 86400) == 0);
        CHECK(lc_trash_purge(&W, "/data", 10001 + day * 86400) == 0); /* a second look the same day */
    }
    CHECK(lc_trash_purge(&W, "/data", 10000 + LC_TRASH_KEEP_S - 1) == 0);
    CHECK(count_trash() == 1);
    CHECK(lc_trash_purge(&W, "/data", 5000) == 0); /* the clock went back: kept */
    CHECK(lc_trash_purge(&W, "/data", 10000 + LC_TRASH_KEEP_S) == 1);
    CHECK(count_trash() == 0);
    CHECK(!there("/data/homebrew/GameA"));

    /* the clock was a year behind and is set right, or jumps ahead: nothing goes for that alone, and
     * what was counted meanwhile leaves the entry restorable */
    put("/data/homebrew/c.pkg", "c");
    CHECK(lc_trash_move(&W, "/data/homebrew/c.pkg", "M", "C", 10000, id, sizeof id, why, sizeof why, NULL, 0) == 0);
    for (int look = 0; look < 20; look++) CHECK(lc_trash_purge(&W, "/data", 10000 + 365 * 86400 + look) == 0);
    CHECK(lc_trash_purge(&W, "/data", 10000 + 900 * 86400) == 0);
    CHECK(count_trash() == 1);
    CHECK(lc_trash_restore(&W, "/data", id, why, sizeof why) == 0);
    CHECK(there("/data/homebrew/c.pkg") && count_trash() == 0);

    /* emptied by hand */
    put("/data/homebrew/a.pkg", "a");
    put("/data/homebrew/b.pkg", "b");
    CHECK(lc_trash_move(&W, "/data/homebrew/a.pkg", "M", "", 3000, id, sizeof id, why, sizeof why, NULL, 0) == 0);
    CHECK(lc_trash_move(&W, "/data/homebrew/b.pkg", "M", "", 3000, id, sizeof id, why, sizeof why, NULL, 0) == 0);
    CHECK(count_trash() == 2);
    first_id(id, sizeof id);
    CHECK(lc_trash_empty(&W, "/data", id) == 1);
    CHECK(count_trash() == 1);
    CHECK(lc_trash_empty(&W, "/data", NULL) == 1);
    CHECK(count_trash() == 0);

    /* a trash folder that is a link is never followed: nothing listed, purged or emptied through it */
    {
        char r[2048], target[2048];
        mk("/data/elsewhere");
        mk("/data/elsewhere/1-ab");
        put("/data/elsewhere/1-ab/.info", "origin\t/data/x\nwhen\t1\n");
        put("/data/elsewhere/1-ab/keep.bin", "k");
        real("/data/.ps5upload-trash", r, sizeof r);
        CHECK(lc_local_ops.remove_tree(NULL, r) == 0);
        real("/data/elsewhere", target, sizeof target);
        CHECK(symlink(target, r) == 0);
        CHECK(count_trash() == 0);
        CHECK(lc_trash_purge(&W, "/data", 99999999) == 0);
        CHECK(lc_trash_empty(&W, "/data", NULL) == 0);
        CHECK(lc_trash_empty(&W, "/data", "1-ab") == 0);
        CHECK(there("/data/elsewhere/1-ab/keep.bin"));
        CHECK(lc_trash_move(&W, "/data/homebrew/GameA", "M", "", 1, id, sizeof id, why, sizeof why, NULL, 0) != 0);
        CHECK(unlink(r) == 0);
    }
}

static lc_org_t *new_plan(const char *scope) {
    lc_org_t *o = calloc(1, sizeof *o);
    snprintf(o->scope, sizeof o->scope, "%s", scope);
    o->when = 1;
    return o;
}

static void add(lc_org_t *o, const char *from, const char *to) {
    snprintf(o->m[o->n].from, LC_PATH_MAX, "%s", from);
    snprintf(o->m[o->n].to, LC_PATH_MAX, "%s", to);
    o->n++;
}

static int share_key(const char *scope, const char *path, char *out, size_t cap) {
    /* smb://<id>/<p> -> share:smb://nas/games/<p>, as webui_care.c builds it from the saved share */
    int k = snprintf(out, cap, "share:smb://nas/games%s", path + strlen(scope));
    return k < 0 || (size_t)k >= cap ? -1 : 0;
}

static void test_organize(void) {
    char journal[512], r[2048];
    lc_org_t *o, *back;
    char *text;
    size_t n;
    snprintf(journal, sizeof journal, "%s/organize-last.txt", g_root);
    mk("/data/org");
    put("/data/org/a.pkg", "aaaa");
    put("/data/org/b.pkg", "bbbb");
    put("/data/org/c.pkg", "cccc");
    put("/data/org/taken.pkg", "t");
    mk("/data/org/Fold");

    o = new_plan("/data");
    add(o, "/data/org/a.pkg", "/data/org/PS5/PPSA00001 - A/A - PPSA00001 - BASE.pkg");
    add(o, "/data/org/b.pkg", "/data/org/PS5/PPSA00002 - B/B.pkg");
    add(o, "/data/org/c.pkg", "/data/org/taken.pkg");               /* taken */
    add(o, "/data/org/missing.pkg", "/data/org/x.pkg");             /* missing */
    add(o, "/data/org/../etc/x", "/data/org/y");                    /* bad path */
    add(o, "/mnt/usb0/a.pkg", "/data/org/z.pkg");                   /* outside the scope */
    add(o, "/data/org/Fold", "/data/org/Fold/inside");              /* into itself */
    add(o, "/data/org/Fold", "/data/org/PS5/PPSA00003 - F/F");      /* a folder game */
    CHECK(lc_org_preview(&W, o) == 3);
    CHECK(o->m[2].state == 'S' && !strcmp(o->m[2].why, "taken"));
    CHECK(o->m[3].state == 'S' && !strcmp(o->m[3].why, "missing"));
    CHECK(o->m[4].state == 'S' && !strcmp(o->m[4].why, "bad_path"));
    CHECK(o->m[5].state == 'S' && !strcmp(o->m[5].why, "bad_path"));
    CHECK(o->m[6].state == 'S' && !strcmp(o->m[6].why, "bad_path"));

    /* a protected or helper-folder path: skipped at preview with its real paths kept (the page showed
     * "/.." as the source when the route overwrote it) */
    {
        lc_org_t *p = new_plan("/data");
        add(p, "/data/ps5upload/installer.log", "/data/org/installer.log");
        add(p, "/data/org/a.pkg", "/data/ps5upload/ava/a.pkg");
        CHECK(lc_org_preview(&W, p) == 0);
        CHECK(p->m[0].state == 'S' && !strcmp(p->m[0].why, "bad_path"));
        CHECK(!strcmp(p->m[0].from, "/data/ps5upload/installer.log") && !strcmp(p->m[0].to, "/data/org/installer.log"));
        CHECK(p->m[1].state == 'S' && !strcmp(p->m[1].why, "bad_path"));
        CHECK(!strcmp(p->m[1].from, "/data/org/a.pkg") && !strcmp(p->m[1].to, "/data/ps5upload/ava/a.pkg"));
        free(p);
    }

    /* b changed after the preview: aborted for that item only */
    put("/data/org/b.pkg", "bbbbbbbb");
    /* Fold is in use by another surface: skipped as in use */
    {
        lease_req_t rq;
        lease_owner_t other = { "app", "ef01", "w", "j" };
        uint64_t lid = 0;
        lease_hit_t hit;
        CHECK(lease_req_fill(&rq, "path:/data/org/Fold", LEASE_READ, 0) == 0);
        CHECK(leases_take(&rq, 1, &other, "Checking", 0, 0, &lid, &hit, NULL, 0, NULL) == 1);
        CHECK(lc_org_apply(&W, o, lc_org_key_local, journal) == 1);
        CHECK(leases_release(lid, &other) == 1);
    }
    CHECK(o->m[0].state == 'D');
    CHECK(o->m[1].state == 'S' && !strcmp(o->m[1].why, "changed"));
    CHECK(o->m[7].state == 'S' && !strcmp(o->m[7].why, "in_use"));
    CHECK(there("/data/org/PS5/PPSA00001 - A/A - PPSA00001 - BASE.pkg"));
    CHECK(!there("/data/org/a.pkg"));
    CHECK(there("/data/org/b.pkg") && there("/data/org/Fold"));
    CHECK(o->ndirs == 2); /* PS5, PPSA00001 - A */

    /* the journal was written and reads back */
    text = lc_local_ops.read_file(NULL, journal, 1 << 20, &n);
    CHECK(text != NULL);
    back = calloc(1, sizeof *back);
    CHECK(text && lc_org_parse(text, n, back) == 0);
    free(text);
    CHECK(back->n == o->n && back->ndirs == 2 && back->m[0].state == 'D' && !strcmp(back->m[1].why, "changed"));

    /* undo from the journal: put back, the folders it made removed */
    CHECK(lc_org_undo(&W, back, lc_org_key_local, journal) == 1);
    CHECK(there("/data/org/a.pkg"));
    CHECK(!there("/data/org/PS5"));
    CHECK(back->m[0].state == 'U');
    /* undo again: nothing left to put back */
    CHECK(lc_org_undo(&W, back, lc_org_key_local, journal) == 0);

    /* an undo whose item changed since the apply: not put back */
    free(o);
    o = new_plan("/data");
    add(o, "/data/org/a.pkg", "/data/org/A/a.pkg");
    CHECK(lc_org_preview(&W, o) == 1);
    CHECK(lc_org_apply(&W, o, lc_org_key_local, journal) == 1);
    put("/data/org/A/a.pkg", "changed size");
    CHECK(lc_org_undo(&W, o, lc_org_key_local, journal) == 0);
    CHECK(o->m[0].state == 'D' && !strcmp(o->m[0].why, "changed"));
    CHECK(there("/data/org/A/a.pkg")); /* left where it is, its folder kept (not empty) */

    /* across devices (local scope): refused at preview */
    g_cross = 1;
    free(o);
    o = new_plan("/data");
    add(o, "/data/org/c.pkg", "/data/org/C/c.pkg");
    CHECK(lc_org_preview(&W, o) == 0 && !strcmp(o->m[0].why, "cross_device"));
    g_cross = 0;

    /* a share scope: share keys, renames inside the share */
    real("smb://s1", r, sizeof r);
    CHECK(mkdir(r, 0777) == 0);
    put("smb://s1/game.pkg", "g");
    free(o);
    o = new_plan("smb://s1");
    add(o, "smb://s1/game.pkg", "smb://s1/PS4/CUSA00001 - G/G.pkg");
    add(o, "smb://s2/other.pkg", "smb://s1/o.pkg"); /* another share: outside the scope */
    CHECK(lc_org_preview(&W, o) == 1);
    {
        /* someone deleting on that share right now */
        lease_req_t rq;
        lease_owner_t other = { "app", "aa", "", "" };
        uint64_t lid = 0;
        lease_hit_t hit;
        CHECK(lease_req_fill(&rq, "share:smb://NAS/Games/game.pkg", LEASE_CHANGE, 0) == 0);
        CHECK(leases_take(&rq, 1, &other, "Deleting", 0, 0, &lid, &hit, NULL, 0, NULL) == 1);
        CHECK(lc_org_apply(&W, o, share_key, NULL) == 0 && !strcmp(o->m[0].why, "in_use"));
        CHECK(leases_release(lid, &other) == 1);
    }
    CHECK(lc_org_preview(&W, o) == 1);
    CHECK(lc_org_apply(&W, o, share_key, NULL) == 1);
    CHECK(there("smb://s1/PS4/CUSA00001 - G/G.pkg"));
    free(back);
    free(o);
}

static void test_fencing(void) {
    lease_req_t r;
    lease_owner_t me = { "minion", "console", "", "t" };
    uint64_t a = 0, b = 0;
    lease_hit_t hit;
    CHECK(lease_req_fill(&r, "path:/data/fence", LEASE_CHANGE, 0) == 0);
    CHECK(leases_take(&r, 1, &me, "x", 1, 0, &a, &hit, NULL, 0, NULL) == 1);
    CHECK(leases_fence_ok(a));
    g_now_ms += 1500; /* past its 1 s TTL */
    CHECK(!leases_fence_ok(a));
    CHECK(leases_take(&r, 1, &me, "x", 0, 0, &b, &hit, NULL, 0, NULL) == 1);
    CHECK(b > a);           /* fencing numbers only rise */
    CHECK(!leases_fence_ok(a)); /* the stale holder stays fenced off */
    CHECK(leases_release(b, &me) == 1);
    /* key spelling: ".." refused, case of share host/share folded, sibling paths do not overlap */
    CHECK(lease_req_fill(&r, "path:/data/../x", LEASE_CHANGE, 0) != 0);
    {
        lease_req_t x, y;
        CHECK(lease_req_fill(&x, "path:/data/a/b", LEASE_CHANGE, 0) == 0);
        CHECK(lease_req_fill(&y, "path:/data/a/bc", LEASE_CHANGE, 0) == 0);
        CHECK(!lease_keys_overlap(&x, &y));
        CHECK(lease_req_fill(&y, "path:/data/a/", LEASE_CHANGE, 0) == 0);
        CHECK(lease_keys_overlap(&x, &y));
        CHECK(lease_req_fill(&x, "share:smb://NAS/Games/x", LEASE_CHANGE, 0) == 0);
        CHECK(!strcmp(x.key, "share:smb://nas/games/x"));
    }
}

/* A trashed item whose path is all control characters (each escapes to 6 bytes in JSON): the list
 * either fits or says it does not; it never writes past the buffer (ASan watches the heap copy). */
static void test_trash_list_escapes(void) {
    char seg[201], path[1024], id[64], why[32];
    const char *drives[] = { "/mnt/usb9" };
    size_t cap;
    int i, n;
    memset(seg, 1, 200);
    seg[200] = '\0';
    mk("/mnt");
    mk("/mnt/usb9");
    snprintf(path, sizeof path, "/mnt/usb9");
    for (i = 0; i < 4; i++) {
        size_t l = strlen(path);
        snprintf(path + l, sizeof path - l, "/%s", seg);
        mk(path);
    }
    CHECK(lc_trash_move(&W, path, "Minion", "Game", 1000, id, sizeof id, why, sizeof why, NULL, 0) == 0);
    /* every size from too small to enough: -1 or a whole list, nothing in between */
    for (cap = 32; cap <= 8192; cap += 61) {
        char *out = malloc(cap);
        CHECK(out != NULL);
        if (!out) return;
        n = lc_trash_list_json(&W, drives, 1, out, cap);
        CHECK(n < 0 || ((size_t)n < cap && out[n - 1] == '}' && strstr(out, "\\u0001")));
        free(out);
    }
    {
        char *out = malloc(65536);
        CHECK(out != NULL && lc_trash_list_json(&W, drives, 1, out, 65536) > 4000);
        free(out);
    }
}

/* A planted trash .info and a planted organize journal (anyone who can write /data can write them)
 * never move anything into the helper's protected folders or outside the plan's scope. */
static void test_tampered(void) {
    char id[64], why[32], info[2048], r[2048];
    lc_org_t *o = calloc(1, sizeof *o);
    static const char good[] = "PS5UORG\t1\nscope\t/data\nwhen\t1\ndir\t/data/lib/PS5\n"
                               "move\tD\t-\t/data/lib/a\t/data/lib/PS5/a\t1\t0\t0\n"
                               "move\tS\tbad_path\t/..\t/data/x\t0\t0\t0\n";
    static const char *const bad[] = {
        /* into the trust store */
        "PS5UORG\t1\nscope\t/data\nwhen\t1\nmove\tD\t-\t/data/lib/a\t/data/ps5upload/ava/a\t1\t0\t0\n",
        /* the helper's own folder as the scope (not a drive) */
        "PS5UORG\t1\nscope\t/data/ps5upload\nwhen\t1\nmove\tD\t-\t/data/ps5upload/x\t/data/ps5upload/y\t1\t0\t0\n",
        /* out of the scope */
        "PS5UORG\t1\nscope\t/mnt/usb0\nwhen\t1\nmove\tD\t-\t/mnt/usb0/a\t/data/other/a\t1\t0\t0\n",
        /* dot-dot */
        "PS5UORG\t1\nscope\t/data\nwhen\t1\nmove\tD\t-\t/data/lib/../x\t/data/lib/a\t1\t0\t0\n",
        /* a folder to remove outside the scope */
        "PS5UORG\t1\nscope\t/mnt/usb0\nwhen\t1\ndir\t/data/other\n",
        /* a share scope with a path in it, a move off that share */
        "PS5UORG\t1\nscope\tsmb://s1/x\nwhen\t1\n",
        "PS5UORG\t1\nscope\tsmb://s1\nwhen\t1\nmove\tD\t-\tsmb://s1/a\tsmb://s2/a\t1\t0\t0\n",
    };
    size_t i;
    CHECK(o != NULL);
    if (!o) return;
    CHECK(lc_org_parse(good, strlen(good), o) == 0 && o->n == 2);
    for (i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        int rc = lc_org_parse(bad[i], strlen(bad[i]), o);
        CHECK(rc != 0);
        if (rc == 0) fprintf(stderr, "  journal %zu was taken\n", i);
    }
    {
        static const char odd_why[] = "PS5UORG\t1\nscope\t/data\nwhen\t1\n"
                                      "move\tS\tx\\\"}<b>\t/data/lib/a\t/data/lib/b\t1\t0\t0\n";
        CHECK(lc_org_parse(odd_why, strlen(odd_why), o) == 0 && o->m[0].why[0] == '\0');
    }
    free(o);

    /* a trash entry whose .info names the trust store: restore refuses, the item stays */
    if (!there("/data/homebrew")) mk("/data/homebrew");
    put("/data/homebrew/t.bin", "t");
    CHECK(lc_trash_move(&W, "/data/homebrew/t.bin", "Minion", "T", 1000, id, sizeof id, why, sizeof why, NULL, 0) == 0);
    snprintf(info, sizeof info, "/data/.ps5upload-trash/%s/.info", id);
    put(info, "origin\t/data/ps5upload/ava/peers\nwhen\t1000\nsize\t1\ndir\t0\n");
    CHECK(lc_trash_restore(&W, "/data", id, why, sizeof why) != 0);
    CHECK(!there("/data/ps5upload/ava/peers"));
    snprintf(info, sizeof info, "/data/.ps5upload-trash/%s/t.bin", id);
    CHECK(there(info));
    (void)r;
    (void)lc_trash_empty(&W, "/data", id);
}

int main(void) {
    lease_runtime_t rt;
    char cmd[400];
    snprintf(g_root, sizeof g_root, "/tmp/ps5u-lcare-%d", (int)getpid());
    CHECK(mkdir(g_root, 0777) == 0);
    memset(&rt, 0, sizeof rt);
    rt.mono_ms = fake_mono;
    rt.implicit = fake_implicit;
    leases_set_runtime(&rt);
    leases_reset(1);
    test_trash();
    test_organize();
    test_fencing();
    test_trash_list_escapes();
    test_tampered();
    snprintf(cmd, sizeof cmd, "rm -rf '%s'", g_root);
    if (system(cmd) != 0) fprintf(stderr, "could not remove %s\n", g_root);
    if (g_fail) return 1;
    printf("library care: trash (same drive, restore, 7-day purge, cross-device refusal), organize "
           "(preview, apply, journal, undo, abort on change, share scope) and lease refusals and fencing OK\n");
    return 0;
}
