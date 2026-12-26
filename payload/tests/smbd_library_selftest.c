/* Host self-test: the game library scan (payload/smb/smbd_library.c) over the real local filesystem
 * (smbd_localfs.c) in a temp folder: packages, folder dumps (PS5 param.json, PS4 param.sfo) and
 * images are found with their details and covers; hidden, metadata and too-deep folders, a dump's
 * inside and the skipped folder are not walked; the limits stop the walk and keep what was found;
 * a rescan replaces the old covers; a cancelled scan writes nothing. Disk images are named and
 * covered by their own sce_sys/param.json and icon0.png (#963), one that cannot be read keeps the
 * title id in its name and says why, and a rescan reads only an image whose size or mtime changed. */
#include <dirent.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

#include "image_fixtures.h"
#include "pkg_info.h"
#include "smbd_fs.h"
#include "smbd_library.h"
#include "smbd_log.h"
#include "smbd_path.h"

/* The daemon's log (smbd_main.c): the last line kept, for the checks. */
static char g_log[1024];
/* The last lines that say what a scan left out: a package not read, and the scan's count of them. */
static char g_not_listed[1024], g_left_out[1024], g_not_looked[1024], g_unlisted[1024], g_stopped[1024];
static char g_covers[1024], g_bigdir[1024], g_passed[1024], g_saves[1024];
/* Every "not listed" line of the run, one after another (they come in the order the share lists). */
static char g_all_not_listed[8192];
void smbd_log(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(g_log, sizeof g_log, fmt, ap);
    va_end(ap);
    if (strstr(g_log, "not listed")) {
        memcpy(g_not_listed, g_log, sizeof g_not_listed);
        if (strlen(g_all_not_listed) + strlen(g_log) + 2 < sizeof g_all_not_listed) {
            strcat(g_all_not_listed, g_log);
            strcat(g_all_not_listed, "\n");
        }
    }
    if (strstr(g_log, "folders too deep")) memcpy(g_left_out, g_log, sizeof g_left_out);
    if (strstr(g_log, "not looked into")) memcpy(g_not_looked, g_log, sizeof g_not_looked);
    if (strstr(g_log, "could not be listed")) memcpy(g_unlisted, g_log, sizeof g_unlisted);
    if (strstr(g_log, "stopped at its limit")) memcpy(g_stopped, g_log, sizeof g_stopped);
    if (strstr(g_log, "covers not kept")) memcpy(g_covers, g_log, sizeof g_covers);
    if (strstr(g_log, "the rest of this folder")) memcpy(g_bigdir, g_log, sizeof g_bigdir);
    if (strstr(g_log, "the rest of it passed over")) memcpy(g_passed, g_log, sizeof g_passed);
    if (strstr(g_log, "save data folders passed over")) memcpy(g_saves, g_log, sizeof g_saves);
}

static int g_fail;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            g_fail++;                                                    \
        }                                                                \
    } while (0)

static char g_root[512];
static char g_out[512];

static void put_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}
static void put_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}
static void put_le16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

/* A PARAM.SFO of string keys. Returns its length. */
static size_t build_sfo(uint8_t *b, const char *const *keys, const char *const *vals, size_t n) {
    size_t i, koff = 0, doff = 0, key_tab = 20 + n * 16, data_tab;
    for (i = 0; i < n; i++) koff += strlen(keys[i]) + 1;
    data_tab = key_tab + ((koff + 3) & ~(size_t)3);
    memset(b, 0, 4096);
    memcpy(b, "\0PSF", 4);
    put_le32(b + 4, 0x101);
    put_le32(b + 8, (uint32_t)key_tab);
    put_le32(b + 12, (uint32_t)data_tab);
    put_le32(b + 16, (uint32_t)n);
    koff = 0;
    for (i = 0; i < n; i++) {
        uint8_t *e = b + 20 + i * 16;
        size_t kl = strlen(keys[i]) + 1, vl = strlen(vals[i]) + 1, cap = (vl + 3) & ~(size_t)3;
        memcpy(b + key_tab + koff, keys[i], kl);
        put_le16(e, (uint16_t)koff);
        koff += kl;
        put_le16(e + 2, 0x0204);
        put_le32(e + 4, (uint32_t)vl);
        put_le32(e + 8, (uint32_t)cap);
        put_le32(e + 12, (uint32_t)doff);
        memcpy(b + data_tab + doff, vals[i], vl);
        doff += cap;
    }
    return data_tab + doff;
}

static const uint8_t k_png[24] = { 0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n', 0, 0, 0, 13, 'I', 'H', 'D', 'R',
                                   0, 0, 0, 1, 0, 0, 0, 1 };

static void mkdirs(const char *rel) {
    char p[2048], *s;
    snprintf(p, sizeof p, "%s/%s", g_root, rel);
    for (s = p + strlen(g_root) + 1; *s; s++)
        if (*s == '/') {
            *s = '\0';
            mkdir(p, 0777);
            *s = '/';
        }
    mkdir(p, 0777);
}

static void put(const char *rel, const void *b, size_t n) {
    char p[2048], dir[1024];
    FILE *f;
    snprintf(dir, sizeof dir, "%s", rel);
    if (strrchr(dir, '/')) {
        *strrchr(dir, '/') = '\0';
        mkdirs(dir);
    }
    snprintf(p, sizeof p, "%s/%s", g_root, rel);
    f = fopen(p, "wb");
    if (!f) {
        perror(p);
        exit(1);
    }
    fwrite(b, 1, n, f);
    fclose(f);
}

static void chmod_rel(const char *rel, mode_t m) {
    char p[2048];
    snprintf(p, sizeof p, "%s/%s", g_root, rel);
    chmod(p, m);
}

/* A PS4 package with PARAM.SFO and icon0.png: `cat` its CATEGORY ("gd" a game, "gp" its update,
 * "ac" an add-on), `cid` its 36-character content id. */
static void put_pkg_as(const char *rel, const char *ver, const char *cat, const char *title, const char *tid,
                       const char *cid) {
    static const char *keys[] = { "APP_VER", "CATEGORY", "TITLE", "TITLE_ID" };
    const char *vals[4];
    uint8_t *b = calloc(1, 16384), sfo[4096];
    size_t sl, data = 0x100 + 2 * 0x20;
    vals[0] = ver;
    vals[1] = cat;
    vals[2] = title;
    vals[3] = tid;
    sl = build_sfo(sfo, keys, vals, 4);
    put_be32(b, 0x7F434E54);
    put_be32(b + 0x10, 2);
    put_be32(b + 0x18, 0x100);
    memcpy(b + 0x40, cid, strlen(cid));
    put_be32(b + 0x100, 0x1000);
    put_be32(b + 0x110, (uint32_t)data);
    put_be32(b + 0x114, (uint32_t)sl);
    memcpy(b + data, sfo, sl);
    data += (sl + 15) & ~(size_t)15;
    put_be32(b + 0x120, 0x1200);
    put_be32(b + 0x130, (uint32_t)data);
    put_be32(b + 0x134, sizeof k_png);
    memcpy(b + data, k_png, sizeof k_png);
    data += sizeof k_png;
    put(rel, b, data + 64);
    free(b);
}

/* A PS5 patch package (\x7FLIH, #1096): the patched package's \x7FFIH block at 0x1000 and its \x7FCNT
 * container (param.json only, the game's own: category 0) at 0x2000. */
static void put_lih_patch(const char *rel, const char *ver, const char *title, const char *tid, const char *cid) {
    uint8_t *b = calloc(1, 16384), *h;
    char js[512];
    int jl = snprintf(js, sizeof js,
                      "{\"applicationCategoryType\":0,\"contentId\":\"%s\",\"contentVersion\":\"%s\","
                      "\"localizedParameters\":{\"defaultLanguage\":\"en-US\",\"en-US\":{\"titleName\":\"%s\"}},"
                      "\"titleId\":\"%s\"}",
                      cid, ver, title, tid);
    size_t end = 0x2000 + 0x100 + 0x20 + (size_t)jl;
    memcpy(b, "\x7FLIH", 4);
    put_le32(b + 0x18, (uint32_t)end);
    put_le32(b + 0x20, 0x1000);
    put_le32(b + 0x28, 0x1000);
    put_le32(b + 0x30, 0x2000);
    put_le32(b + 0x38, (uint32_t)(end - 0x2000));
    put_be32(b + 0x1000, 0x7F464948);
    put_le16(b + 0x1006, 3);
    h = b + 0x2000;
    put_be32(h, 0x7F434E54);
    put_be32(h + 0x10, 1);
    put_be32(h + 0x18, 0x100);
    memcpy(h + 0x40, cid, strlen(cid));
    put_be32(h + 0x100, 0x2000);
    put_be32(h + 0x110, 0x120);
    put_be32(h + 0x114, (uint32_t)jl);
    memcpy(h + 0x120, js, (size_t)jl);
    put(rel, b, end);
    free(b);
}

static void put_pkg(const char *rel) {
    put_pkg_as(rel, "01.02", "gp", "Jak X: Combat Racing", "CUSA07842", "UP9000-CUSA07842_00-SCUSJAKXPS4PORT0");
}

static char *slurp(const char *path) {
    FILE *f = fopen(path, "rb");
    char *b;
    long n;
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    n = ftell(f);
    fseek(f, 0, SEEK_SET);
    b = calloc(1, (size_t)n + 1);
    if (fread(b, 1, (size_t)n, f) != (size_t)n) n = 0;
    fclose(f);
    return b;
}

static int count_icons(const char *prefix) {
    char dir[1024];
    DIR *d;
    struct dirent *e;
    int n = 0;
    snprintf(dir, sizeof dir, "%s/icons", g_out);
    d = opendir(dir);
    if (!d) return 0;
    while ((e = readdir(d)) != NULL)
        if (strncmp(e->d_name, prefix, strlen(prefix)) == 0) n++;
    closedir(d);
    return n;
}

static int count_items(const char *json) {
    int n = 0;
    const char *p = json;
    while ((p = strstr(p, "{\"kind\":")) != NULL) {
        n++;
        p++;
    }
    return n;
}

static void build_tree(void) {
    static const char pj[] =
        "{\"titleId\":\"PPSA01234\",\"contentId\":\"EP0001-PPSA01234_00-GAME000000000000\",\"contentVersion\":\"01.000.002\","
        "\"requiredSystemSoftwareVersion\":\"0x0750000000000000\",\"sdkVersion\":\"0x0450000000000000\",\"localizedParameters\":{\"defaultLanguage\":\"en-US\","
        "\"en-US\":{\"titleName\":\"Space \\u00c9xplorer\"}}}";
    static const char *keys[] = { "CATEGORY", "TITLE", "TITLE_ID", "APP_VER", "PUBTOOLINFO" };
    static const char *vals[] = { "gd", "Old Game", "CUSA00001", "01.00", "c_date=20200101,sdk_ver=05050001,st_type=digital50" };
    uint8_t sfo[4096];
    size_t sl = build_sfo(sfo, keys, vals, 5);
    put_pkg("Games/Jak X.pkg");
    put("Games/._Jak X.pkg", "junk", 4);
    put("Games/tiny.pkg", "short", 5); /* #1096: too short to be a package, and too short for its first bytes */
    put("Games/broken.pkg", "not a package, just text that is long enough to be read as one: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", 160);
    put("Dumps/PPSA01234-app/sce_sys/param.json", pj, sizeof pj - 1);
    put("Dumps/PPSA01234-app/sce_sys/icon0.png", k_png, sizeof k_png);
    put("Dumps/PPSA01234-app/eboot.bin", "elf", 3);
    put("Dumps/PPSA01234-app/fakelib/libSceAgc.sprx", "lib", 3); /* a backported copy */
    put_pkg("Dumps/PPSA01234-app/inside/never.pkg"); /* inside a dump: not walked */
    put("Dumps/CUSA00001/sce_sys/param.sfo", sfo, sl);
    put("Images/PPSA09999 Venus Vacation.exfat", "x", 1);
    put("Images/other.FFPKG", "xy", 2);
    put("Images/readme.txt", "r", 1);
    put(".hidden/hid.exfat", "h", 1);
    put("$RECYCLE.BIN/bin.exfat", "b", 1);
    put("@eaDir/thumb.exfat", "t", 1);
    put("skipme/inner.exfat", "s", 1);
    /* #1096: an extended drive's installed game (<drive>/user/app/<id>/app.pkg) is the game itself */
    put_pkg("user/app/PPSA21567/app.pkg");
    put("d1/d2/d3/d4/d5/d6/ok.exfat", "o", 1);
}

/* ---- a share: the local tree behind share-relative paths ("" = the share's top), with one folder
 * whose listing can fail the way a dropped or refusing server would ---- */

typedef struct {
    xfs_t *local;
    const char *drop; /* a share-relative folder whose opendir answers drop_rc, or NULL */
    int drop_rc;
    int opens;        /* files opened for reading */
    int open_ok;      /* when not 0: only this many opens work, the rest answer lost_rc */
    int reads;
    int read_ok;      /* the same for reads */
    int lost_rc;
} share_t;

#define SH(fs) ((share_t *)(fs)->impl)

static void share_abs(const char *rel, char *out, size_t cap) {
    if (rel[0]) snprintf(out, cap, "%s/%s", g_root, rel);
    else snprintf(out, cap, "%s", g_root);
}
static int sh_stat(xfs_t *fs, const char *p, xstat_t *st) {
    char a[1024];
    share_abs(p, a, sizeof a);
    return SH(fs)->local->ops->stat(SH(fs)->local, a, st);
}
static int sh_opendir(xfs_t *fs, const char *p, void **d) {
    char a[1024];
    if (SH(fs)->drop && strcmp(p, SH(fs)->drop) == 0) return SH(fs)->drop_rc;
    share_abs(p, a, sizeof a);
    return SH(fs)->local->ops->opendir(SH(fs)->local, a, d);
}
static int sh_readdir(xfs_t *fs, void *d, char *n, size_t cap, xstat_t *st) {
    return SH(fs)->local->ops->readdir(SH(fs)->local, d, n, cap, st);
}
static void sh_closedir(xfs_t *fs, void *d) { SH(fs)->local->ops->closedir(SH(fs)->local, d); }
static int sh_open_read(xfs_t *fs, const char *p, void **fh) {
    char a[1024];
    share_abs(p, a, sizeof a);
    SH(fs)->opens++;
    if (SH(fs)->open_ok && SH(fs)->opens > SH(fs)->open_ok) return SH(fs)->lost_rc;
    return SH(fs)->local->ops->open_read(SH(fs)->local, a, fh);
}
static long long sh_pread(xfs_t *fs, void *fh, void *b, size_t n, uint64_t off) {
    SH(fs)->reads++;
    if (SH(fs)->read_ok && SH(fs)->reads > SH(fs)->read_ok) return SH(fs)->lost_rc;
    return SH(fs)->local->ops->pread(SH(fs)->local, fh, b, n, off);
}
static int sh_close(xfs_t *fs, void *fh) { return SH(fs)->local->ops->close(SH(fs)->local, fh); }
static size_t sh_chunk(xfs_t *fs) { return SH(fs)->local->ops->chunk ? SH(fs)->local->ops->chunk(SH(fs)->local) : 0; }

static const xfs_ops_t k_share_ops = { sh_stat, sh_opendir, sh_readdir, sh_closedir, NULL,    sh_open_read, NULL, sh_pread,
                                       NULL,    sh_close,   NULL,       NULL,        NULL,    NULL,         NULL, sh_chunk, NULL, NULL, NULL, NULL };

static void title_ids(void) {
    char t[10];
    CHECK(lib_title_id_in("PPSA09999 Venus.exfat", t) == 1 && strcmp(t, "PPSA09999") == 0);
    CHECK(lib_title_id_in("[CUSA12345] x", t) == 1 && strcmp(t, "CUSA12345") == 0);
    CHECK(lib_title_id_in("xPPSA09999", t) == 0);  /* glued to a word */
    CHECK(lib_title_id_in("PPSA099991", t) == 0);  /* ten digits */
    CHECK(lib_title_id_in("ppsa09999", t) == 1 && strcmp(t, "PPSA09999") == 0); /* any case, as the PC app */
    CHECK(lib_title_id_in("EP0001-CUSA03333_00-GAME", t) == 1 && strcmp(t, "CUSA03333") == 0);
    CHECK(lib_title_id_in("PPSA09999x", t) == 0);
    CHECK(lib_title_id_in("Game.exfat", t) == 0 && t[0] == '\0');
    CHECK(lib_source_ok("console") && lib_source_ok("3fa2c1d0") && !lib_source_ok("") && !lib_source_ok("../x") &&
          !lib_source_ok("a/b") && !lib_source_ok("0123456789012345678901234567890123"));
}

int main(void) {
    char tmpl[] = "/tmp/ps5u-lib-XXXXXX", *base, roots[1200], skip[1200], json_path[700];
    char *j;
    xfs_t fs;
    copy_progress_t pr;
    lib_limits_t lim;
    int rc;
    title_ids();
    base = mkdtemp(tmpl);
    if (!base) return 1;
    snprintf(g_root, sizeof g_root, "%s/root", base);
    snprintf(g_out, sizeof g_out, "%s/out", base);
    mkdir(g_root, 0777);
    build_tree();
    localfs_init(&fs);
    snprintf(roots, sizeof roots, "%s\n%s/not-there", g_root, base);
    /* a list: the helper's own folder, and the console's installed games on an extended drive */
    snprintf(skip, sizeof skip, "%s/skipme\n%s/user", g_root, g_root);
    snprintf(json_path, sizeof json_path, "%s/console.json", g_out);

    /* the full scan */
    memset(&pr, 0, sizeof pr);
    rc = lib_scan(&fs, "console", roots, skip, g_out, NULL, &pr);
    CHECK(rc == 0);
    j = slurp(json_path);
    CHECK(j != NULL);
    if (j) {
        CHECK(strstr(j, "\"source\":\"console\"") && strstr(j, "\"complete\":true") && strstr(j, "\"stopped\":null"));
        CHECK(count_items(j) == 6);
        CHECK(strstr(j, "\"kind\":\"pkg\"") && strstr(j, "\"title\":\"Jak X: Combat Racing\"") &&
              strstr(j, "\"title_id\":\"CUSA07842\"") && strstr(j, "\"type\":\"patch\"") && strstr(j, "\"version\":\"01.02\"") &&
              strstr(j, "\"platform\":\"ps4\"") && strstr(j, "/Games/Jak X.pkg\""));
        CHECK(strstr(j, "\"kind\":\"folder\"") && strstr(j, "\"title\":\"Space \xc3\x89xplorer\"") &&
              strstr(j, "\"title_id\":\"PPSA01234\"") && strstr(j, "\"version\":\"01.000.002\"") && strstr(j, "\"fw\":\"7.50\"") &&
              strstr(j, "\"name\":\"PPSA01234-app\""));
        CHECK(strstr(j, "\"title\":\"Old Game\"") && strstr(j, "\"title_id\":\"CUSA00001\""));
        /* the SDK each was built with; the dump holding fakelib/ is a backport, the other is not */
        CHECK(strstr(j, "\"fw\":\"7.50\",\"sdk\":\"4.50\",\"backport\":true") != NULL);
        CHECK(strstr(j, "\"sdk\":\"5.05\",\"backport\":false") != NULL);
        CHECK(!strstr(j, "libSceAgc"));
        CHECK(strstr(j, "\"name\":\"PPSA09999 Venus Vacation.exfat\"") && strstr(j, "\"title_id\":\"PPSA09999\"") &&
              strstr(j, "\"name\":\"other.FFPKG\"") && strstr(j, "\"name\":\"ok.exfat\""));
        /* the .pkg that is no package is left out, and the log says which and why */
        /* with its first bytes ("not a pa"), so a report shows what the file really is */
        CHECK(strstr(g_all_not_listed, "Games/broken.pkg: not listed (pkg_not_pkg, starts 6e6f742061207061)") != NULL);
        CHECK(strstr(g_all_not_listed, "Games/tiny.pkg: not listed (pkg_not_pkg, 5 bytes)") != NULL);
        CHECK(strstr(g_left_out, "console: 0 folders too deep, 2 packages not read") != NULL);
        CHECK(!strstr(j, "never.pkg") && !strstr(j, "broken") && !strstr(j, "tiny") && !strstr(j, "._Jak") && !strstr(j, "hid.exfat") &&
              !strstr(j, "bin.exfat") && !strstr(j, "thumb.exfat") && !strstr(j, "inner.exfat") && !strstr(j, "app.pkg") &&
              !strstr(j, "readme"));
        free(j);
    }
    CHECK(count_icons("console-") == 2); /* the package's and the PS5 dump's */
    CHECK(pr.files_total == 6 && pr.files_done > 10 && !pr.scanning);

    /* a limit stops the walk and keeps what it found; the old scan's covers go */
    memset(&pr, 0, sizeof pr);
    memset(&lim, 0, sizeof lim);
    lim.items_max = 2;
    sleep(1); /* a new stamp */
    rc = lib_scan(&fs, "console", roots, skip, g_out, &lim, &pr);
    CHECK(rc == 0);
    j = slurp(json_path);
    if (j) {
        CHECK(strstr(j, "\"complete\":false") && strstr(j, "\"stopped\":\"items\"") && count_items(j) == 2);
        free(j);
    }
    /* #1096: and the log says so, so a report shows why later games are missing */
    CHECK(strstr(g_stopped, "console: stopped at its limit (items): 2 items") != NULL);
    CHECK(count_icons("console-") <= 2);

    memset(&pr, 0, sizeof pr);
    memset(&lim, 0, sizeof lim);
    lim.entries_max = 3;
    CHECK(lib_scan(&fs, "console", roots, skip, g_out, &lim, &pr) == 0);
    j = slurp(json_path);
    if (j) {
        CHECK(strstr(j, "\"stopped\":\"entries\"") != NULL);
        free(j);
    }

    /* a cancelled scan writes nothing and leaves the last result */
    memset(&pr, 0, sizeof pr);
    pr.cancel = 1;
    CHECK(lib_scan(&fs, "console", roots, skip, g_out, NULL, &pr) == XE_CANCELLED);
    j = slurp(json_path);
    CHECK(j && strstr(j, "\"stopped\":\"entries\""));
    free(j);

    /* #1096: the entries limit is per root. The console scans /data first; a busy /data used the
     * whole budget and the USB and M.2 drives after it were never looked into. */
    {
        char saved[512], r2[1200], p2[700];
        int k;
        memcpy(saved, g_root, sizeof saved);
        snprintf(g_root, sizeof g_root, "%s/two", base);
        mkdir(g_root, 0777);
        /* the files right in the root: its own listing uses the budget (a folder below it would
         * walk on its own share, and one with no game in it does not mark the result) */
        for (k = 0; k < 10; k++) {
            char f[64];
            snprintf(f, sizeof f, "a/f%d.txt", k);
            put(f, "x", 1);
        }
        put_pkg_as("b/Game.pkg", "01.00", "gd", "Second Drive Game", "CUSA11111", "UP0000-CUSA11111_00-SECONDDRIVEGAME0");
        snprintf(r2, sizeof r2, "%s/a\n%s/b", g_root, g_root);
        memset(&pr, 0, sizeof pr);
        memset(&lim, 0, sizeof lim);
        lim.entries_max = 5;
        g_stopped[0] = '\0';
        CHECK(lib_scan(&fs, "two", r2, NULL, g_out, &lim, &pr) == 0);
        snprintf(p2, sizeof p2, "%s/two.json", g_out);
        j = slurp(p2);
        CHECK(j && strstr(j, "\"title\":\"Second Drive Game\"") && strstr(j, "\"complete\":false") &&
              strstr(j, "\"stopped\":\"entries\""));
        free(j);
        CHECK(strstr(g_stopped, "/two/a: stopped at its limit (entries)") != NULL);

        /* one folder over LIB_DIR_ENTRIES_MAX is left part read; the walk goes on to the others.
         * Its top folder held a game, so the result is not whole. */
        snprintf(g_root, sizeof g_root, "%s/three", base);
        mkdir(g_root, 0777);
        mkdirs("box/big");
        for (k = 0; k <= (int)LIB_DIR_ENTRIES_MAX; k++) {
            char f[64];
            snprintf(f, sizeof f, "box/big/f%05d", k);
            put(f, "", 0);
        }
        put_pkg_as("box/Mine.pkg", "01.00", "gd", "Beside The Big Folder", "CUSA22223", "UP0000-CUSA22223_00-BESIDETHEBIGFOLD");
        put_pkg_as("zz/Game.pkg", "01.00", "gd", "After The Big Folder", "CUSA22222", "UP0000-CUSA22222_00-AFTERTHEBIGFOLDR");
        memset(&pr, 0, sizeof pr);
        g_bigdir[0] = '\0';
        CHECK(lib_scan(&fs, "three", g_root, NULL, g_out, NULL, &pr) == 0);
        snprintf(p2, sizeof p2, "%s/three.json", g_out);
        j = slurp(p2);
        CHECK(j && strstr(j, "\"title\":\"After The Big Folder\"") && strstr(j, "\"title\":\"Beside The Big Folder\"") &&
              strstr(j, "\"complete\":false") && strstr(j, "\"stopped\":\"entries\""));
        free(j);
        CHECK(strstr(g_bigdir, "/three/box/big: over 5000 entries") != NULL);

        /* #1096: the same big folder with no game anywhere in its top folder (an emulator's files)
         * is passed over with a line in the log, and the result stays complete */
        snprintf(g_root, sizeof g_root, "%s/three", base);
        {
            char from[700], to[700];
            snprintf(from, sizeof from, "%s/box/Mine.pkg", g_root);
            snprintf(to, sizeof to, "%s/Mine.pkg.moved", base);
            CHECK(rename(from, to) == 0);
        }
        memset(&pr, 0, sizeof pr);
        g_passed[0] = '\0';
        CHECK(lib_scan(&fs, "three", g_root, NULL, g_out, NULL, &pr) == 0);
        j = slurp(p2);
        CHECK(j && strstr(j, "\"title\":\"After The Big Folder\"") && strstr(j, "\"complete\":true") &&
              strstr(j, "\"stopped\":null"));
        free(j);
        CHECK(strstr(g_passed, "/three/box: no games in its first") != NULL);

        /* #1096: a save tool's export (<user id>/<save>/sce_sys/param.sfo CATEGORY "sd", its
         * icon0.png beside) is no game: not listed, and nothing inside it either */
        snprintf(g_root, sizeof g_root, "%s/saves", base);
        mkdir(g_root, 0777);
        {
            static const char *keys[] = { "CATEGORY", "TITLE", "TITLE_ID", "SAVEDATA_DIRECTORY" };
            static const char *svals[] = { "sd", "Some Game", "CUSA55555", "SAVEDATA00" };
            static const char *gvals[] = { "gd", "Real Dump", "CUSA66666", "" };
            uint8_t sfo[4096];
            size_t sl = build_sfo(sfo, keys, svals, 4);
            put("PS4/SAVEDATA/17803973/sce_sys/param.sfo", sfo, sl);
            put("PS4/SAVEDATA/17803973/sce_sys/icon0.png", k_png, sizeof k_png);
            put("PS4/SAVEDATA/17803973/sdimg_SAVEDATA00", "save", 4);
            /* a folder below it with a game's param file: still the save's, not walked into */
            sl = build_sfo(sfo, keys, gvals, 3);
            put("PS4/SAVEDATA/17803973/SAVEDATA00/sce_sys/param.sfo", sfo, sl);
            put("PS4/SAVEDATA/17803973/SAVEDATA00/sce_sys/icon0.png", k_png, sizeof k_png);
            put("Games/CUSA66666/sce_sys/param.sfo", sfo, sl);
            put("Games/CUSA66666/sce_sys/icon0.png", k_png, sizeof k_png);
        }
        memset(&pr, 0, sizeof pr);
        g_log[0] = '\0';
        CHECK(lib_scan(&fs, "saves", g_root, NULL, g_out, NULL, &pr) == 0);
        snprintf(p2, sizeof p2, "%s/saves.json", g_out);
        j = slurp(p2);
        CHECK(j && count_items(j) == 1 && strstr(j, "\"title\":\"Real Dump\"") && strstr(j, "/Games/CUSA66666\"") &&
              !strstr(j, "17803973") && !strstr(j, "SAVEDATA00") && strstr(j, "\"complete\":true"));
        free(j);
        CHECK(count_icons("saves-") == 1); /* the dump's cover; the save's icon0.png is not kept */
        CHECK(strstr(g_saves, "saves: 1 save data folders passed over") != NULL);

        /* #1096: each folder at the top of a root walks on its own share of the root's entries. A
         * huge folder with no game in it (emulator data, Minecraft add-ons on /data) used the whole
         * root, and "some games may be missing" showed on every scan. Now it is passed over and the
         * result is complete; the games beside it are found. */
        snprintf(g_root, sizeof g_root, "%s/shares", base);
        mkdir(g_root, 0777);
        for (k = 0; k < 120; k++) {
            char f[64];
            snprintf(f, sizeof f, "emu/sdmc/d%d/f%d.bin", k % 6, k);
            put(f, "x", 1);
        }
        put_pkg_as("games/Game.pkg", "01.00", "gd", "Beside The Emulator", "CUSA77777", "UP0000-CUSA77777_00-BESIDETHEEMULATR");
        put_pkg_as("pkgs/Other.pkg", "01.00", "gd", "Another Folder", "CUSA77778", "UP0000-CUSA77778_00-ANOTHERFOLDER000");
        memset(&pr, 0, sizeof pr);
        memset(&lim, 0, sizeof lim);
        lim.entries_max = 60;
        g_stopped[0] = g_passed[0] = '\0';
        CHECK(lib_scan(&fs, "shares", g_root, NULL, g_out, &lim, &pr) == 0);
        snprintf(p2, sizeof p2, "%s/shares.json", g_out);
        j = slurp(p2);
        CHECK(j && strstr(j, "\"title\":\"Beside The Emulator\"") && strstr(j, "\"title\":\"Another Folder\"") &&
              strstr(j, "\"complete\":true") && strstr(j, "\"stopped\":null"));
        free(j);
        CHECK(strstr(g_passed, "/shares/emu: no games in its first") != NULL);
        CHECK(g_stopped[0] == '\0');

        /* ... but a huge folder that held a game and ran out of its share is part read: the
         * result says so, as before */
        put_pkg_as("emu/Emulated.pkg", "01.00", "gd", "Inside The Big Folder", "CUSA88888", "UP0000-CUSA88888_00-INSIDETHEBIGFOLD");
        memset(&pr, 0, sizeof pr);
        g_stopped[0] = g_passed[0] = '\0';
        CHECK(lib_scan(&fs, "shares", g_root, NULL, g_out, &lim, &pr) == 0);
        j = slurp(p2);
        CHECK(j && strstr(j, "\"title\":\"Inside The Big Folder\"") && strstr(j, "\"title\":\"Beside The Emulator\"") &&
              strstr(j, "\"title\":\"Another Folder\"") && strstr(j, "\"complete\":false") && strstr(j, "\"stopped\":\"entries\""));
        free(j);
        CHECK(strstr(g_stopped, "/shares/emu: stopped at its limit (entries)") != NULL);
        CHECK(g_passed[0] == '\0');

        /* one game's many add-ons, each with a cover, used the whole cover budget and the games
         * after them had none: add-ons get a share of it (#1096) */
        snprintf(g_root, sizeof g_root, "%s/four", base);
        mkdir(g_root, 0777);
        for (k = 0; k < 6; k++) {
            char f[64], cid[48];
            snprintf(f, sizeof f, "A/dlc%d.pkg", k);
            snprintf(cid, sizeof cid, "UP0000-CUSA33333_00-ADDONPACK%07d", k);
            put_pkg_as(f, "01.00", "ac", "Add-on", "CUSA33333", cid);
        }
        put_pkg_as("Z/game.pkg", "01.00", "gd", "Game After Add-ons", "CUSA44444", "UP0000-CUSA44444_00-GAMEAFTERADDONS0");
        memset(&pr, 0, sizeof pr);
        memset(&lim, 0, sizeof lim);
        lim.icon_budget = 8 * sizeof k_png; /* add-ons: 2 covers */
        g_covers[0] = '\0';
        CHECK(lib_scan(&fs, "four", g_root, NULL, g_out, &lim, &pr) == 0);
        snprintf(p2, sizeof p2, "%s/four.json", g_out);
        j = slurp(p2);
        CHECK(j && count_items(j) == 7);
        if (j) {
            const char *g = strstr(j, "\"title\":\"Game After Add-ons\"");
            const char *e = g ? strchr(g, '}') : NULL;
            const char *ic = g ? strstr(g, "\"icon\":\"four-") : NULL;
            CHECK(g && ic && e && ic < e); /* the game kept its cover */
        }
        free(j);
        CHECK(count_icons("four-") == 3);
        CHECK(strstr(g_covers, "four: 4 covers not kept") != NULL);
        memcpy(g_root, saved, sizeof saved);
    }

    /* a share: its root is "" (saved without a start folder) and is walked all the same; the old
     * loop never ran for an empty root, so such a share scanned to 0 items, "complete" */
    {
        share_t sh = { &fs, NULL, 0, 0, 0, 0, 0, 0 };
        xfs_t share = { &k_share_ops, &sh };
        char share_json[700], *before = NULL;
        int icons;
        snprintf(share_json, sizeof share_json, "%s/share1.json", g_out);
        memset(&pr, 0, sizeof pr);
        rc = lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr);
        CHECK(rc == 0);
        before = slurp(share_json);
        CHECK(before != NULL);
        if (before) {
            CHECK(strstr(before, "\"complete\":true") && count_items(before) >= 6 && strstr(before, "Games/Jak X.pkg\"") &&
                  strstr(before, "\"title_id\":\"PPSA01234\""));
        }
        icons = count_icons("share1-");
        CHECK(icons == 3); /* a share has no skip list: the user/app package is walked there too */

        /* the share drops while a folder is listed: the scan is abandoned with the cause and the
         * last result and its covers stay, instead of a partial listing written as complete */
        sh.drop = "Dumps";
        sh.drop_rc = XE_DISCONNECTED;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == XE_DISCONNECTED);
        j = slurp(share_json);
        CHECK(j && before && strcmp(j, before) == 0);
        CHECK(count_icons("share1-") == icons);
        free(j);
        sh.drop_rc = XE_TIMEOUT;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == XE_TIMEOUT);

        /* the share drops while the files are read, no folder left to list (a flat folder of
         * packages): every later package failed to open and was passed over, and the scan was
         * written as complete without them. Abandoned too, the last result kept. */
        sh.drop = NULL;
        {
            static const int lost[] = { XE_DISCONNECTED, XE_TIMEOUT, XE_UNREACHABLE, XE_AUTH };
            size_t li;
            int total_opens, total_reads, at;
            sh.opens = sh.reads = 0;
            memset(&pr, 0, sizeof pr);
            CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == 0);
            total_opens = sh.opens;
            total_reads = sh.reads;
            CHECK(total_opens >= 3 && total_reads >= 3);
            j = slurp(share_json);
            CHECK(j && before && count_items(j) == count_items(before));
            /* this result is the one that must stay (it differs from the first by its time only) */
            free(before);
            before = j;
            for (li = 0; li < sizeof lost / sizeof lost[0]; li++) {
                sh.lost_rc = lost[li];
                /* wherever it drops: at any open, at any read */
                for (at = 1; at < total_opens; at++) {
                    sh.opens = sh.reads = 0;
                    sh.open_ok = at;
                    sh.read_ok = 0;
                    memset(&pr, 0, sizeof pr);
                    CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == lost[li]);
                }
                for (at = 1; at < total_reads; at++) {
                    sh.opens = sh.reads = 0;
                    sh.open_ok = 0;
                    sh.read_ok = at;
                    memset(&pr, 0, sizeof pr);
                    CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == lost[li]);
                }
            }
            j = slurp(share_json);
            CHECK(j && before && strcmp(j, before) == 0);
            CHECK(count_icons("share1-") == icons);
            free(j);
            /* ... and at the very last read, of a file that is no package: which file comes last is
             * up to the folder, so this one is alone in its own */
            {
                char root_was[sizeof g_root];
                memcpy(root_was, g_root, sizeof root_was);
                snprintf(g_root, sizeof g_root, "%s/onlybroken", base);
                mkdir(g_root, 0777);
                put("broken.pkg", "not a package, just text that is long enough to be read as one: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", 160);
                sh.lost_rc = XE_DISCONNECTED;
                sh.open_ok = sh.read_ok = sh.opens = sh.reads = 0;
                memset(&pr, 0, sizeof pr);
                CHECK(lib_scan(&share, "share2", "", NULL, g_out, NULL, &pr) == 0);
                sh.read_ok = sh.reads - 1;
                CHECK(sh.read_ok >= 1);
                sh.opens = sh.reads = 0;
                memset(&pr, 0, sizeof pr);
                CHECK(lib_scan(&share, "share2", "", NULL, g_out, NULL, &pr) == XE_DISCONNECTED);
                memcpy(g_root, root_was, sizeof g_root);
            }
            /* one file the server refuses on a share that still answers is passed over */
            sh.opens = sh.reads = 0;
            sh.open_ok = 1;
            sh.read_ok = 0;
            sh.lost_rc = XE_ACCESS;
            memset(&pr, 0, sizeof pr);
            CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == 0);
            j = slurp(share_json);
            CHECK(j && before && strstr(j, "\"complete\":true") && count_items(j) < count_items(before));
            free(j);
            sh.open_ok = 0;
            memset(&pr, 0, sizeof pr);
            CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == 0);
            j = slurp(share_json);
            CHECK(j && before && count_items(j) == count_items(before));
            free(j);
        }

        /* one folder the server refuses inside a working share is passed over */
        sh.drop = "Dumps";
        sh.drop_rc = XE_ACCESS;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == 0);
        j = slurp(share_json);
        CHECK(j && strstr(j, "\"complete\":true") && !strstr(j, "PPSA01234") && strstr(j, "Games/Jak X.pkg\""));
        free(j);

        /* the start folder itself cannot be read: reported, never an empty result */
        sh.drop = "";
        sh.drop_rc = XE_ACCESS;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share1", "", NULL, g_out, NULL, &pr) == XE_ACCESS);
        free(before);
    }

    /* disk images on a share (#963) */
    {
        share_t sh = { &fs, NULL, 0, 0, 0, 0, 0, 0 };
        xfs_t share = { &k_share_ops, &sh };
        const char *pj = fx_param_json("PPSA23012", "Call of Duty: Modern Warfare II");
        char share_json[700], abs[1200], *icon_name = NULL;
        size_t n;
        uint8_t *img = fx_exfat((const uint8_t *)pj, strlen(pj), 0, 6000, 1, &n);
        struct timeval tv[2];
        put("Lib/PPSA23012.exfat", img, n);
        put("Lib/copy two/Modern Warfare.exfat", img, n); /* no id in the name: the image's own */
        put("Lib/PPSA11111.ffpfsc", "not an image at all", 19);
        free(img);
        snprintf(share_json, sizeof share_json, "%s/share2.json", g_out);
        memset(&pr, 0, sizeof pr);
        g_log[0] = '\0';
        CHECK(lib_scan(&share, "share2", "Lib", NULL, g_out, NULL, &pr) == 0);
        CHECK(sh.opens == 3);
        CHECK(strstr(g_log, "3 images, 2 read, 0 from the last scan, 1 not read") != NULL);
        j = slurp(share_json);
        CHECK(j != NULL);
        if (j) {
            const char *a = strstr(j, "\"path\":\"Lib/PPSA23012.exfat\""), *b = strstr(j, "\"path\":\"Lib/copy two/Modern Warfare.exfat\"");
            const char *c = strstr(j, "\"path\":\"Lib/PPSA11111.ffpfsc\"");
            CHECK(count_items(j) == 3 && a && b && c);
            if (a && b && c) {
                CHECK(strstr(a, "\"title\":\"Call of Duty: Modern Warfare II\",\"title_id\":\"PPSA23012\"") == a + strlen("\"path\":\"Lib/PPSA23012.exfat\",\"name\":\"PPSA23012.exfat\",") );
                CHECK(strstr(b, "\"title_id\":\"PPSA23012\"") && strstr(b, "\"content_id\":\"UP9000-PPSA23012_00-GAME000000000000\""));
                CHECK(strstr(a, "\"meta\":\"read\",\"mtime\":") && strstr(a, "\"icon\":\"share2-"));
                /* not readable here: the id from its name, and why */
                CHECK(strstr(c, "\"title\":\"\",\"title_id\":\"PPSA11111\"") && strstr(c, "\"meta\":\"img_unknown\"") &&
                      strstr(c, "\"icon\":\"\""));
                icon_name = strstr(a, "\"icon\":\"") + 8;
                icon_name = strndup(icon_name, (size_t)(strchr(icon_name, '"') - icon_name));
            }
            free(j);
        }
        CHECK(count_icons("share2-") == 2);

        /* unchanged: nothing is opened again, titles and covers stay (the covers under new names) */
        sleep(1);
        sh.opens = 0;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share2", "Lib", NULL, g_out, NULL, &pr) == 0);
        CHECK(sh.opens == 0);
        CHECK(strstr(g_log, "3 images, 0 read, 3 from the last scan, 0 not read") != NULL);
        j = slurp(share_json);
        if (j) {
            CHECK(strstr(j, "\"title\":\"Call of Duty: Modern Warfare II\"") && strstr(j, "\"meta\":\"img_unknown\"") &&
                  strstr(j, "\"icon\":\"share2-"));
            CHECK(icon_name && !strstr(j, icon_name)); /* a new stamp */
            free(j);
        }
        CHECK(count_icons("share2-") == 2);

        /* a changed mtime: that image is read again, the others are not */
        snprintf(abs, sizeof abs, "%s/Lib/PPSA23012.exfat", g_root);
        gettimeofday(&tv[0], NULL);
        tv[0].tv_sec += 100;
        tv[1] = tv[0];
        CHECK(utimes(abs, tv) == 0);
        sh.opens = 0;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share2", "Lib", NULL, g_out, NULL, &pr) == 0);
        CHECK(sh.opens == 1);
        CHECK(strstr(g_log, "3 images, 1 read, 2 from the last scan, 0 not read") != NULL);
        CHECK(count_icons("share2-") == 2);
        free(icon_name);

        /* A Latin-1 title (not UTF-8: written back as �, three bytes each) that no longer fits
         * its field from the cache: read again every scan rather than kept with an empty title. */
        {
            const char *k[] = { "CATEGORY", "CONTENT_ID", "TITLE", "TITLE_ID" };
            char latin[101];
            const char *v[] = { "gd", "EP4293-CUSA22222_00-GAME000000000000", latin, "CUSA22222" };
            uint8_t sfo[4096];
            size_t sl;
            memset(latin, 0xE9, 100);
            latin[100] = '\0';
            sl = build_sfo(sfo, k, v, 4);
            img = fx_exfat(sfo, sl, 1, 0, 1, &n);
            put("Lib/Latin.exfat", img, n);
            free(img);
        }
        for (int pass = 0; pass < 2; pass++) {
            sh.opens = 0;
            memset(&pr, 0, sizeof pr);
            CHECK(lib_scan(&share, "share2", "Lib", NULL, g_out, NULL, &pr) == 0);
            CHECK(sh.opens == 1);
            CHECK(strstr(g_log, "4 images, 1 read, 3 from the last scan, 0 not read") != NULL);
            j = slurp(share_json);
            if (j) {
                const char *l = strstr(j, "\"path\":\"Lib/Latin.exfat\"");
                CHECK(l && strstr(l, "\"title\":\"\\ufffd") && strstr(l, "\"title_id\":\"CUSA22222\""));
                free(j);
            }
        }

        /* The covers the cache copies from are gone: that scan lists the images without them, and
         * the next one reads those images again for their covers instead of keeping none for good. */
        {
            char cmd[1200];
            snprintf(cmd, sizeof cmd, "rm -f '%s'/icons/share2-*", g_out);
            CHECK(system(cmd) == 0);
        }
        CHECK(count_icons("share2-") == 0);
        sh.opens = 0;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share2", "Lib", NULL, g_out, NULL, &pr) == 0);
        CHECK(sh.opens == 1 && count_icons("share2-") == 0);
        sh.opens = 0;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share2", "Lib", NULL, g_out, NULL, &pr) == 0);
        CHECK(sh.opens == 3);
        CHECK(strstr(g_log, "4 images, 3 read, 1 from the last scan, 0 not read") != NULL);
        CHECK(count_icons("share2-") == 2);

        /* A refusal an older image reader wrote is read once more by this one (it may read it
         * now); the images that were read stay from the cache whatever reader read them. */
        j = slurp(share_json);
        CHECK(j && strstr(j, "\"reader\":1"));
        if (j) {
            char *r;
            FILE *f;
            while ((r = strstr(j, "\"reader\":1")) != NULL) r[9] = '0';
            f = fopen(share_json, "wb");
            CHECK(f != NULL);
            if (f) {
                fputs(j, f);
                fclose(f);
            }
            free(j);
        }
        sh.opens = 0;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share2", "Lib", NULL, g_out, NULL, &pr) == 0);
        CHECK(sh.opens == 2); /* the refused .ffpfsc, and the Latin title read every time */
        CHECK(strstr(g_log, "4 images, 1 read, 2 from the last scan, 1 not read") != NULL);
        sh.opens = 0;
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share2", "Lib", NULL, g_out, NULL, &pr) == 0);
        CHECK(sh.opens == 1); /* the refusal is this reader's now */
    }

    /* #1001: a game's folder six folders down a share, its update in a subfolder of that folder
     * and an add-on one further down. All of them are listed, each as what it is, though they
     * share a title id; with the walk held to six folders the two below it are left out, and the
     * result says it is not whole ("depth") instead of calling itself complete. */
    {
        static const char game[] = "Games/Consoles/Sony/PS5/PKGs/CUSA36543-Game";
        static const char cid[] = "UP8103-CUSA36543_00-NESTEDGAME000000";
        share_t sh = { &fs, NULL, 0, 0, 0, 0, 0, 0 };
        xfs_t share = { &k_share_ops, &sh };
        char share_json[700], rel[512];
        snprintf(share_json, sizeof share_json, "%s/share3.json", g_out);
        snprintf(rel, sizeof rel, "%s/base.pkg", game);
        put_pkg_as(rel, "01.00", "gd", "Nested Game", "CUSA36543", cid);
        snprintf(rel, sizeof rel, "%s/update next to it.pkg", game);
        put_pkg_as(rel, "01.07", "gp", "Nested Game", "CUSA36543", cid);
        snprintf(rel, sizeof rel, "%s/backport (5.xx to 10.xx)/update.pkg", game);
        put_pkg_as(rel, "02.00", "gp", "Nested Game", "CUSA36543", cid);
        snprintf(rel, sizeof rel, "%s/extras/dlc/addon.pkg", game);
        put_pkg_as(rel, "01.00", "ac", "Nested Game Add-On", "CUSA36543", "UP8103-CUSA36543_00-NESTEDADDON00000");
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share3", "", NULL, g_out, NULL, &pr) == 0);
        j = slurp(share_json);
        CHECK(j != NULL);
        if (j) {
            CHECK(strstr(j, "\"complete\":true") != NULL);
            CHECK(strstr(j, "CUSA36543-Game/base.pkg\"") &&
                  strstr(j, "\"version\":\"01.00\",\"category\":\"gd\",\"type\":\"game\""));
            CHECK(strstr(j, "CUSA36543-Game/update next to it.pkg\"") &&
                  strstr(j, "\"version\":\"01.07\",\"category\":\"gp\",\"type\":\"patch\""));
            CHECK(strstr(j, "backport (5.xx to 10.xx)/update.pkg\"") &&
                  strstr(j, "\"version\":\"02.00\",\"category\":\"gp\",\"type\":\"patch\""));
            CHECK(strstr(j, "extras/dlc/addon.pkg\"") && strstr(j, "\"category\":\"ac\",\"type\":\"dlc\""));
            free(j);
        }
        memset(&pr, 0, sizeof pr);
        memset(&lim, 0, sizeof lim);
        lim.depth_max = 6;
        CHECK(lib_scan(&share, "share3", "", NULL, g_out, &lim, &pr) == 0);
        j = slurp(share_json);
        CHECK(j != NULL);
        if (j) {
            CHECK(strstr(j, "CUSA36543-Game/base.pkg\"") && strstr(j, "update next to it.pkg\""));
            CHECK(!strstr(j, "backport (5.xx to 10.xx)/update.pkg") && !strstr(j, "addon.pkg"));
            CHECK(strstr(j, "\"complete\":false") && strstr(j, "\"stopped\":\"depth\""));
            free(j);
        }
        CHECK(strstr(g_left_out, "share3: 2 folders too deep, 2 packages not read") != NULL);
        /* the limit as shipped: twelve folders down is read, thirteen is not, and the result says so */
        put("n1/n2/n3/n4/n5/n6/n7/n8/n9/n10/n11/n12/twelve.exfat", "t", 1);
        put("n1/n2/n3/n4/n5/n6/n7/n8/n9/n10/n11/n12/n13/thirteen.exfat", "t", 1);
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share3", "", NULL, g_out, NULL, &pr) == 0);
        j = slurp(share_json);
        CHECK(j && strstr(j, "twelve.exfat") && !strstr(j, "thirteen.exfat") && strstr(j, "addon.pkg\"") &&
              strstr(j, "\"stopped\":\"depth\""));
        free(j);
    }

    /* #1001: a backport folder laid over the game (sce_sys/, fakelib/) with the backported update
     * package kept beside them. The folder is listed as a backport, and so is the package: the walk
     * used to stop at a folder holding sce_sys/ and never list the package next to it. The dump's
     * own subfolders are still not walked. */
    {
        static const char bp[] = "BP/PPSA36543-Game/backport (5.xx to 10.xx)";
        static const char cid[] = "UP8103-PPSA36543_00-POPPYCHAPTERFIVE";
        static const char pj[] = "{\"titleId\":\"PPSA36543\",\"contentId\":\"UP8103-PPSA36543_00-POPPYCHAPTERFIVE\","
                                 "\"contentVersion\":\"02.000.000\",\"localizedParameters\":{\"defaultLanguage\":\"en-US\","
                                 "\"en-US\":{\"titleName\":\"Backported Game\"}}}";
        share_t sh = { &fs, NULL, 0, 0, 0, 0, 0, 0 };
        xfs_t share = { &k_share_ops, &sh };
        char share_json[700], rel[512];
        snprintf(share_json, sizeof share_json, "%s/share4.json", g_out);
        put_pkg_as("BP/PPSA36543-Game/base.pkg", "01.00", "gd", "Backported Game", "PPSA36543", cid);
        snprintf(rel, sizeof rel, "%s/sce_sys/param.json", bp);
        put(rel, pj, sizeof pj - 1);
        snprintf(rel, sizeof rel, "%s/fakelib/libSceAgc.sprx", bp);
        put(rel, "lib", 3);
        snprintf(rel, sizeof rel, "%s/eboot.bin", bp);
        put(rel, "elf", 3);
        snprintf(rel, sizeof rel, "%s/Backported Game backport.pkg", bp);
        put_pkg_as(rel, "02.00", "gp", "Backported Game", "PPSA36543", cid);
        snprintf(rel, sizeof rel, "%s/._Backported Game backport.pkg", bp);
        put(rel, "junk", 4);
        snprintf(rel, sizeof rel, "%s/data/never.pkg", bp);
        put_pkg_as(rel, "03.00", "gp", "Backported Game", "PPSA36543", cid);
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share4", "BP", NULL, g_out, NULL, &pr) == 0);
        j = slurp(share_json);
        CHECK(j != NULL);
        if (j) {
            CHECK(strstr(j, "\"complete\":true") != NULL);
            CHECK(count_items(j) == 3);
            CHECK(strstr(j, "\"path\":\"BP/PPSA36543-Game/base.pkg\"") != NULL);
            CHECK(strstr(j, "\"kind\":\"folder\",\"path\":\"BP/PPSA36543-Game/backport (5.xx to 10.xx)\"") != NULL);
            CHECK(strstr(j, "\"backport\":true") != NULL);
            CHECK(strstr(j, "backport (5.xx to 10.xx)/Backported Game backport.pkg\"") &&
                  strstr(j, "\"version\":\"02.00\",\"category\":\"gp\",\"type\":\"patch\""));
            CHECK(!strstr(j, "never.pkg") && !strstr(j, "._Backported"));
            free(j);
        }
    }

    /* #1096: a PS5 game's folder as release groups lay it out: the game's package, a patch package
     * (\x7FLIH) for older firmware next to it, two "backport (...)" folders with one patch each, and
     * a checksum folder. The patches were "not a package" on the console and never listed; each is
     * now an update of the game, with its version and title. */
    {
        static const char game[] = "PKGs/Poppy Playtime - Chapter 5 PPSA36543-Compressed";
        static const char cid[] = "UP8103-PPSA36543_00-POPPYCHAPTERFIVE";
        share_t sh = { &fs, NULL, 0, 0, 0, 0, 0, 0 };
        xfs_t share = { &k_share_ops, &sh };
        char share_json[700], rel[512];
        snprintf(share_json, sizeof share_json, "%s/share5.json", g_out);
        snprintf(rel, sizeof rel, "%s/UP8103-PPSA36543_00-POPPYCHAPTERFIVE.pkg", game);
        put_pkg_as(rel, "01.000.000", "gd", "Poppy Playtime", "PPSA36543", cid);
        snprintf(rel, sizeof rel, "%s/UP8103-PPSA36543_00-POPPYCHAPTERFIVE-5xx.pkg", game);
        put_lih_patch(rel, "01.003.000", "Poppy Playtime", "PPSA36543", cid);
        snprintf(rel, sizeof rel, "%s/backport (4.xx Only)/UP8103-PPSA36543_00-POPPYCHAPTERFIVE-4xx.pkg", game);
        put_lih_patch(rel, "01.003.000", "Poppy Playtime", "PPSA36543", cid);
        snprintf(rel, sizeof rel, "%s/backport (5.xx to 10.xx)/UP8103-PPSA36543_00-POPPYCHAPTERFIVE-5xx.pkg", game);
        put_lih_patch(rel, "01.003.000", "Poppy Playtime", "PPSA36543", cid);
        snprintf(rel, sizeof rel, "%s/_SHA256/sums.sha256", game);
        put(rel, "x", 1);
        memset(&pr, 0, sizeof pr);
        g_not_listed[0] = '\0';
        CHECK(lib_scan(&share, "share5", "PKGs", NULL, g_out, NULL, &pr) == 0);
        j = slurp(share_json);
        CHECK(j != NULL);
        if (j) {
            CHECK(strstr(j, "\"complete\":true") != NULL);
            CHECK(count_items(j) == 4);
            CHECK(strstr(j, "POPPYCHAPTERFIVE.pkg\"") != NULL);
            CHECK(strstr(j, "Compressed/UP8103-PPSA36543_00-POPPYCHAPTERFIVE-5xx.pkg\"") != NULL);
            CHECK(strstr(j, "backport (4.xx Only)/UP8103-PPSA36543_00-POPPYCHAPTERFIVE-4xx.pkg\"") != NULL);
            CHECK(strstr(j, "backport (5.xx to 10.xx)/UP8103-PPSA36543_00-POPPYCHAPTERFIVE-5xx.pkg\"") != NULL);
            CHECK(strstr(j, "\"title\":\"Poppy Playtime\",\"title_id\":\"PPSA36543\",\"content_id\":\"UP8103-PPSA36543_00-"
                            "POPPYCHAPTERFIVE\",\"version\":\"01.003.000\",\"category\":\"gp\",\"type\":\"patch\","
                            "\"platform\":\"ps5\"") != NULL);
            CHECK(strstr(j, "\"version\":\"01.000.000\",\"category\":\"gd\",\"type\":\"game\"") != NULL);
            free(j);
        }
        CHECK(!strstr(g_not_listed, "POPPYCHAPTERFIVE"));
    }

    /* #1096: a PS4 share holding a game twice: extracted in app/<title id> (with its patch folder
     * and the ".complete" markers an extractor leaves) and as packages in a folder named after it
     * (the game, a backport update and an add-on pack, each in its own subfolder; another game's
     * packages loose in its folder). Every one of them is listed. */
    {
        static const char *gk[] = { "CATEGORY", "TITLE", "TITLE_ID", "APP_VER" };
        static const char *gv[] = { "gd", "Beat Saber", "CUSA12878", "01.00" };
        static const char *pv[] = { "gp", "Beat Saber", "CUSA12878", "01.79" };
        static const char *tv[] = { "gd", "It Takes Two", "CUSA16746", "01.00" };
        static const char cid[] = "EP4207-CUSA12878_00-BEATSABERGAME000";
        static const char tcid[] = "EP0006-CUSA16746_00-ITTAKESTWO000000";
        uint8_t sfo2[4096];
        size_t l2;
        share_t sh = { &fs, NULL, 0, 0, 0, 0, 0, 0 };
        xfs_t share = { &k_share_ops, &sh };
        char share_json[700];
        snprintf(share_json, sizeof share_json, "%s/share6.json", g_out);
        l2 = build_sfo(sfo2, gk, gv, 4);
        put("PS4/app/CUSA12878/sce_sys/param.sfo", sfo2, l2);
        put("PS4/app/CUSA12878/eboot.bin", "elf", 3);
        l2 = build_sfo(sfo2, gk, pv, 4);
        put("PS4/app/CUSA12878-patch/sce_sys/param.sfo", sfo2, l2);
        put("PS4/app/CUSA12878.complete", "", 0);
        put("PS4/app/CUSA12878-patch.complete", "", 0);
        /* its param file names neither the title nor the title id: the folder's name says the id */
        l2 = build_sfo(sfo2, gk, tv, 1);
        put("PS4/app/CUSA16746/sce_sys/param.sfo", sfo2, l2);
        put("PS4/app/CUSA16746.complete", "", 0);
        put_pkg_as("PS4/Beat Saber/Beat Saber CUSA12878 v1 00 [5 50] OPOISSO893/game.pkg", "01.00", "gd", "Beat Saber",
                   "CUSA12878", cid);
        put_pkg_as("PS4/Beat Saber/B_12878_v2.04_BACKPORT_[5.05-6.72-7.xx-9.00-11.00-12.00]_OPOISSO893/update.pkg", "02.04", "gp",
                   "Beat Saber", "CUSA12878", cid);
        put_pkg_as("PS4/Beat Saber/B_18278_DCLPACK.v14_[246]_OPOISSO893-[DLPSGAME.COM]/dlc.pkg", "01.00", "ac",
                   "Beat Saber DLC Pack", "CUSA12878", "EP4207-CUSA12878_00-BEATSABERDLCPACK");
        put_pkg_as("PS4/It Takes Two/EP0006-CUSA16746_00-ITTAKESTWO000000-A0100-V0100.pkg", "01.00", "gd", "It Takes Two",
                   "CUSA16746", tcid);
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share6", "PS4", NULL, g_out, NULL, &pr) == 0);
        j = slurp(share_json);
        CHECK(j != NULL);
        if (j) {
            CHECK(strstr(j, "\"complete\":true") != NULL);
            CHECK(count_items(j) == 7);
            CHECK(strstr(j, "\"kind\":\"folder\",\"path\":\"PS4/app/CUSA12878\"") != NULL);
            CHECK(strstr(j, "\"kind\":\"folder\",\"path\":\"PS4/app/CUSA12878-patch\"") != NULL);
            CHECK(strstr(j, "OPOISSO893/game.pkg\"") != NULL);
            CHECK(strstr(j, "_OPOISSO893/update.pkg\"") != NULL);
            CHECK(strstr(j, "[DLPSGAME.COM]/dlc.pkg\"") != NULL);
            CHECK(strstr(j, "It Takes Two/EP0006-CUSA16746_00-ITTAKESTWO000000-A0100-V0100.pkg\"") != NULL);
            CHECK(strstr(j, "\"path\":\"PS4/app/CUSA16746\",\"name\":\"CUSA16746\",\"title\":\"\",\"title_id\":\"CUSA16746\"") != NULL);
            {
                const char *f = strstr(j, "\"path\":\"PS4/app/CUSA16746\"");
                const char *end = f ? strchr(f, '}') : NULL;
                const char *pl = f ? strstr(f, "\"platform\":\"ps4\"") : NULL;
                CHECK(f && end && pl && pl < end);
            }
            free(j);
        }
        /* A folder the share will not list and a package it will not open are no longer left out
         * without a word: the log names each and why, the rest is listed as before. */
        sh.drop = "PS4/Beat Saber/B_18278_DCLPACK.v14_[246]_OPOISSO893-[DLPSGAME.COM]";
        sh.drop_rc = XE_ACCESS;
        g_not_looked[0] = g_unlisted[0] = '\0';
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share6", "PS4", NULL, g_out, NULL, &pr) == 0);
        j = slurp(share_json);
        CHECK(j && count_items(j) == 6 && !strstr(j, "dlc.pkg") && strstr(j, "OPOISSO893/game.pkg\""));
        free(j);
        CHECK(strstr(g_not_looked, "B_18278_DCLPACK.v14_[246]_OPOISSO893-[DLPSGAME.COM]: not looked into (") != NULL);
        CHECK(strstr(g_unlisted, "share6: 1 folders could not be listed, 0 links") != NULL);
        sh.drop = NULL;
        chmod_rel("PS4/It Takes Two/EP0006-CUSA16746_00-ITTAKESTWO000000-A0100-V0100.pkg", 0);
        g_not_listed[0] = '\0';
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&share, "share6", "PS4", NULL, g_out, NULL, &pr) == 0);
        if (geteuid() != 0) /* root opens it anyway */
            CHECK(strstr(g_not_listed, "EP0006-CUSA16746_00-ITTAKESTWO000000-A0100-V0100.pkg: not listed (open: ") != NULL);
        chmod_rel("PS4/It Takes Two/EP0006-CUSA16746_00-ITTAKESTWO000000-A0100-V0100.pkg", 0644);
    }

    /* a bad source id is refused before anything is read */
    memset(&pr, 0, sizeof pr);
    CHECK(lib_scan(&fs, "../x", roots, skip, g_out, NULL, &pr) == XE_BAD_REQUEST);

    /* archives (R4): listed as kind "archive", only the first volume of a split set; the trash and
     * other dot folders are never looked into */
    CHECK(smbd_lib_is_archive("Game.zip") && smbd_lib_is_archive("Game.7Z") && smbd_lib_is_archive("Game.rar"));
    CHECK(smbd_lib_is_archive("Game.part1.rar") && smbd_lib_is_archive("Game.part01.rar") &&
          smbd_lib_is_archive("Game.7z.001") && smbd_lib_is_archive("Game.zip.001"));
    CHECK(!smbd_lib_is_archive("Game.part2.rar") && !smbd_lib_is_archive("Game.part10.rar") &&
          !smbd_lib_is_archive("Game.7z.002") && !smbd_lib_is_archive("Game.r00") && !smbd_lib_is_archive("Game.z01") &&
          !smbd_lib_is_archive("Game.pkg") && !smbd_lib_is_archive("rar"));
    {
        char aroots[1200];
        mkdirs("arc");
        mkdirs("arc/.ps5upload-trash/1-ab");
        put("arc/Packed Game.7z", "7z", 2);
        put("arc/Big.part1.rar", "r1", 2);
        put("arc/Big.part2.rar", "r2", 2);
        put("arc/.ps5upload-trash/1-ab/Gone.zip", "pk", 2);
        snprintf(aroots, sizeof aroots, "%s/arc", g_root);
        memset(&pr, 0, sizeof pr);
        CHECK(lib_scan(&fs, "console", aroots, NULL, g_out, NULL, &pr) == 0);
        j = slurp(json_path);
        CHECK(j != NULL);
        if (j) {
            CHECK(count_items(j) == 2);
            CHECK(strstr(j, "\"kind\":\"archive\",\"path\":\"") && strstr(j, "arc/Packed Game.7z\"") &&
                  strstr(j, "arc/Big.part1.rar\"") && !strstr(j, "part2") && !strstr(j, "Gone.zip"));
            free(j);
        }
    }

    {
        char cmd[700];
        snprintf(cmd, sizeof cmd, "rm -rf '%s'", base);
        if (system(cmd) != 0) fprintf(stderr, "could not remove %s\n", base);
    }
    if (g_fail) {
        fprintf(stderr, "%d failure(s)\n", g_fail);
        return 1;
    }
    printf("smbd_library selftest: ok\n");
    return 0;
}
