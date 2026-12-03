/* Host self-test for payload/smb/ftp_parse.c: replies, passive replies, FEAT, PWD, and listing lines
 * from real servers (the desktop app's test lines, engine remote/ftp_fs.rs), then a fuzz loop of
 * random and mutated lines (run under ASan + UBSan by `make test-payload`). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ftp_parse.h"

static int failures;

#define CHECK(cond)                                                                                                  \
    do {                                                                                                             \
        if (!(cond)) {                                                                                               \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                                          \
            failures++;                                                                                              \
        }                                                                                                            \
    } while (0)

#define BIG 53687091200ull
/* 2026-11-20 12:00 UTC: "now" for dates without a year */
#define NOW 1795176000ll

static int entry(const char *line, int mlsd, ftp_entry_t *e) { return ftp_list_line(line, strlen(line), mlsd, NOW, e); }

/* The line lists `name` of `kind` and `size`. */
static int lists(const char *line, int mlsd, const char *name, ftp_ekind_t kind, unsigned long long size) {
    ftp_entry_t e;
    if (!entry(line, mlsd, &e)) {
        fprintf(stderr, "  not listed: %s\n", line);
        return 0;
    }
    if (e.name_len != strlen(name) || memcmp(e.name, name, e.name_len) != 0 || e.kind != kind || e.size != size) {
        fprintf(stderr, "  %s -> '%.*s' kind %d size %llu\n", line, (int)e.name_len, e.name, e.kind,
                (unsigned long long)e.size);
        return 0;
    }
    return 1;
}

static void test_replies(void) {
    int code, last;
    char host[64], p[256];
    uint16_t port;
    CHECK(ftp_reply_line("220 vsFTPd 3.0.5", &code, &last) && code == 220 && last);
    CHECK(ftp_reply_line("211-Features:", &code, &last) && code == 211 && !last);
    CHECK(ftp_reply_line("226", &code, &last) && code == 226 && last);
    CHECK(!ftp_reply_line(" MLST type*;size*;", &code, &last));
    CHECK(!ftp_reply_line("22x nope", &code, &last));
    CHECK(!ftp_reply_line("", &code, &last));
    CHECK(ftp_parse_pasv("227 Entering Passive Mode (192,168,1,10,195,80).", host, sizeof host, &port) == 0 &&
          !strcmp(host, "192.168.1.10") && port == 195 * 256 + 80);
    CHECK(ftp_parse_pasv("227 =0,0,0,0,4,1", host, sizeof host, &port) == 0 && !strcmp(host, "0.0.0.0") && port == 1025);
    CHECK(ftp_parse_pasv("227 Entering Passive Mode (256,1,1,1,1,1)", host, sizeof host, &port) != 0);
    CHECK(ftp_parse_pasv("227 nothing", host, sizeof host, &port) != 0);
    CHECK(ftp_parse_epsv("229 Entering Extended Passive Mode (|||21003|)", &port) == 0 && port == 21003);
    CHECK(ftp_parse_epsv("229 Entering Extended Passive Mode (!!!6446!)", &port) == 0 && port == 6446);
    CHECK(ftp_parse_epsv("229 (|||70000|)", &port) != 0);
    CHECK(ftp_parse_epsv("229 (|||21003)", &port) != 0);
    CHECK(ftp_parse_pwd("257 \"/home/t\" is the current directory", p, sizeof p) == 0 && !strcmp(p, "/home/t"));
    CHECK(ftp_parse_pwd("257 \"/a \"\"quoted\"\" dir\"", p, sizeof p) == 0 && !strcmp(p, "/a \"quoted\" dir"));
    CHECK(ftp_parse_pwd("257 no quotes", p, sizeof p) != 0);
    CHECK(ftp_feat_line(" MLST type*;size*;modify*;") == FTP_FEAT_MLST);
    CHECK(ftp_feat_line(" UTF8") == FTP_FEAT_UTF8);
    CHECK(ftp_feat_line(" REST STREAM") == FTP_FEAT_REST);
    CHECK(ftp_feat_line(" EPSV") == FTP_FEAT_EPSV);
    CHECK(ftp_feat_line(" MLSD") == 0);
    {
        int64_t t;
        CHECK(ftp_parse_time14("20261106120000", 14, &t) == 0 && t == 1793966400ll);
        CHECK(ftp_parse_time14("20261106120000.123", 18, &t) == 0 && t == 1793966400ll);
        CHECK(ftp_parse_time14("00000000000000", 14, &t) != 0);
        CHECK(ftp_parse_time14("2026110612", 10, &t) != 0);
    }
    CHECK(ftp_path_under("/", "", p, sizeof p) == 0 && !strcmp(p, "/"));
    CHECK(ftp_path_under("/ftp/t", "games/a.pkg", p, sizeof p) == 0 && !strcmp(p, "/ftp/t/games/a.pkg"));
    CHECK(ftp_path_under("/ftp/t/", "", p, sizeof p) == 0 && !strcmp(p, "/ftp/t"));
    CHECK(ftp_path_under("/", "games", p, sizeof p) == 0 && !strcmp(p, "/games"));
}

static void test_listings(void) {
    ftp_entry_t e;
    /* a_line_the_library_refuses_still_shows_its_file */
    CHECK(lists("-rw-r--r-- 1 root root 53687091200 \xd0\xbd\xd0\xbe\xd1\x8f 6 12:00 Hell blade [RUS] v1.ffpfsc", 0,
                "Hell blade [RUS] v1.ffpfsc", FTP_E_FILE, BIG));
    CHECK(lists("-rw-r--r-- 1 root root 12 Feb 30 12:00 odd date.bin", 0, "odd date.bin", FTP_E_FILE, 12));
    CHECK(lists("-rw-r--r-- 1 root 34 \xd0\xbd\xd0\xbe\xd1\x8f 6 12:00 no group.bin", 0, "no group.bin", FTP_E_FILE, 34));
    CHECK(lists("drwxr-xr-x 2 root root 4096 \xd0\xbd\xd0\xbe\xd1\x8f 6 12:00 \xd0\xbf\xd0\xb0\xd0\xbf\xd0\xba\xd0\xb0", 0,
                "\xd0\xbf\xd0\xb0\xd0\xbf\xd0\xba\xd0\xb0", FTP_E_DIR, 0));
    CHECK(lists("lrwxrwxrwx 1 root root 7 \xd0\xbd\xd0\xbe\xd1\x8f 6 12:00 link -> elsewhere", 0, "link", FTP_E_LINK, 7));
    CHECK(!entry("total 12", 0, &e));
    CHECK(!entry("not a listing line", 0, &e));
    /* a_line_with_no_group_shows_a_name_with_no_space_in_it */
    CHECK(lists("-rw-r--r-- 1 root 34 \xd0\xbd\xd0\xbe\xd1\x8f 6 12:00 game.pkg", 0, "game.pkg", FTP_E_FILE, 34));
    CHECK(lists("-rw-r--r-- 1 root 5 \xd0\xbd\xd0\xbe\xd1\x8f 6 12:00 root x.bin", 0, "root x.bin", FTP_E_FILE, 5));
    /* an_mlsd_line_with_a_bad_date_still_shows_its_file */
    CHECK(lists("type=file;size=53687091200;modify=00000000000000; game [v1].ffpfsc", 1, "game [v1].ffpfsc", FTP_E_FILE, BIG));
    CHECK(lists("type=dir;modify=bad; folder name", 1, "folder name", FTP_E_DIR, 0));
    CHECK(!entry("type=cdir; .", 1, &e));
    /* the_links_of_a_listing_are_named */
    CHECK(lists("lrwxrwxrwx    1 1000     1000           17 Nov 06 12:00 latest.pkg -> /pool/game v2.pkg", 0, "latest.pkg",
                FTP_E_LINK, 17));
    CHECK(lists("type=OS.unix=symlink;size=9; link to a.bin", 1, "link to a.bin", FTP_E_LINK, 9));
    CHECK(lists("type=OS.unix=slink:/pool/a.bin;size=11; other", 1, "other", FTP_E_LINK, 11));
    /* real_servers_listings_show_every_file: vsftpd */
    CHECK(lists("-rw-r--r--    1 1000     1000     53687091200 Nov 06 12:00 Hellblade [RUS] v1.ffpfsc", 0,
                "Hellblade [RUS] v1.ffpfsc", FTP_E_FILE, BIG));
    CHECK(lists("-rw-r--r--    1 1000     1000         1024 Jan 02  2024 notes (copy).txt", 0, "notes (copy).txt", FTP_E_FILE, 1024));
    CHECK(lists("drwxr-xr-x    2 1000     1000         4096 Nov 06 12:00 Games [EU]", 0, "Games [EU]", FTP_E_DIR, 0));
    CHECK(lists("lrwxrwxrwx    1 1000     1000           14 Nov 06 12:00 latest -> Games [EU]", 0, "latest", FTP_E_LINK, 14));
    /* ProFTPD MLSD */
    CHECK(lists("modify=20261106120000;perm=adfrw;size=53687091200;type=file;unique=FD01U2;UNIX.group=100;UNIX.mode=0644;"
                "UNIX.owner=1000; Hellblade [RUS] v1.ffpfsc",
                1, "Hellblade [RUS] v1.ffpfsc", FTP_E_FILE, BIG));
    CHECK(lists("modify=20261106120000;perm=flcdmpe;type=dir;unique=FD01U3;UNIX.group=100;UNIX.mode=0755;UNIX.owner=1000; Games [EU]",
                1, "Games [EU]", FTP_E_DIR, 0));
    CHECK(lists("modify=20261106120000;perm=adfrw;size=14;type=OS.unix=symlink;unique=FD01U4;UNIX.mode=0777; latest", 1, "latest",
                FTP_E_LINK, 14));
    CHECK(lists("modify=20261106120000;perm=adfrw;size=10;type=file;UNIX.mode=0644; a; b.txt", 1, "a; b.txt", FTP_E_FILE, 10));
    CHECK(!entry("modify=20261106120000;perm=flcdmpe;type=cdir;unique=FD01U1; .", 1, &e));
    CHECK(!entry("modify=20261106120000;perm=flcdmpe;type=pdir;unique=FD01U0; ..", 1, &e));
    /* Windows IIS */
    CHECK(lists("11-06-26  12:00PM          53687091200 Hellblade [RUS] v1.ffpfsc", 0, "Hellblade [RUS] v1.ffpfsc", FTP_E_FILE, BIG));
    CHECK(lists("11-06-2026  02:15PM       <DIR>          Games [EU]", 0, "Games [EU]", FTP_E_DIR, 0));
    CHECK(lists("11-06-2026  14:15            1,048,576 big file.pkg", 0, "big file.pkg", FTP_E_FILE, 1048576));
    CHECK(lists("06.11.2026  14:15       53.687.091.200 dotted.ffpfsc", 0, "dotted.ffpfsc", FTP_E_FILE, BIG));
    CHECK(lists("01-02-24  03:04PM       <DIR>          games", 0, "games", FTP_E_DIR, 0));
    /* Synology */
    CHECK(lists("-rwxrwxrwx+  1 admin    users    53687091200 Nov  6 12:00 Hellblade [RUS] v1.ffpfsc", 0,
                "Hellblade [RUS] v1.ffpfsc", FTP_E_FILE, BIG));
    CHECK(lists("drwxrwxrwx+  3 admin    users           4096 Nov  6 12:00 #recycle", 0, "#recycle", FTP_E_DIR, 0));
    /* reads_unix_and_windows_list_lines */
    CHECK(lists("drwxr-xr-x    2 ftp      ftp          4096 Jan 01 12:00 games", 0, "games", FTP_E_DIR, 0));
    CHECK(lists("-rw-r--r--    1 ftp      ftp       1048576 Jan 02  2024 My Game.pkg", 0, "My Game.pkg", FTP_E_FILE, 1048576));
    /* a CRLF ending and dates */
    CHECK(entry("-rw-r--r--    1 ftp      ftp       5 Jan 02  2024 x.bin\r", 0, &e) && e.name_len == 5 && e.mtime == 1704153600ll);
    CHECK(entry("-rw-r--r--    1 ftp      ftp       5 Nov 06 12:00 x.bin", 0, &e) && e.mtime == 1793966400ll);
    /* a this-year date ahead of now is last year's */
    CHECK(entry("-rw-r--r--    1 ftp      ftp       5 Dec 25 12:00 x.bin", 0, &e) && e.mtime == 1766664000ll);
    CHECK(entry("type=file;size=3;modify=20261106120000; x", 1, &e) && e.mtime == 1793966400ll);
    CHECK(!entry("type=file;size=3;modify=20261106120000;", 1, &e)); /* no name */
    CHECK(!entry("-rw-r--r-- 1 a b 5 Nov 6 12:00", 0, &e));          /* no name */
}

/* ---- fuzz ---- */

static unsigned long long rng = 0x9e3779b97f4a7c15ull;
static unsigned rnd(void) {
    rng ^= rng << 13;
    rng ^= rng >> 7;
    rng ^= rng << 17;
    return (unsigned)(rng >> 11);
}

static void fuzz(void) {
    static const char *seeds[] = {
        "-rw-r--r--    1 1000     1000     53687091200 Nov 06 12:00 Hellblade [RUS] v1.ffpfsc",
        "modify=20261106120000;perm=adfrw;size=10;type=file;UNIX.mode=0644; a; b.txt",
        "11-06-2026  14:15            1,048,576 big file.pkg",
        "lrwxrwxrwx 1 root root 7 Nov 6 12:00 link -> elsewhere",
        "227 Entering Passive Mode (192,168,1,10,195,80).",
        "229 Entering Extended Passive Mode (|||21003|)",
        "257 \"/a \"\"q\"\" dir\"",
    };
    static const char alpha[] = " -drwxl0123456789:;=,.<>DIRtypesizemodifyfilecdir\"()|\t\r";
    char line[512], out[128];
    size_t i;
    int k;
    for (k = 0; k < 300000; k++) {
        size_t n;
        ftp_entry_t e;
        uint16_t port;
        int code, last;
        if (k % 2) {
            const char *s = seeds[rnd() % (sizeof seeds / sizeof *seeds)];
            n = strlen(s);
            memcpy(line, s, n);
            for (i = 0; i < 1 + rnd() % 6; i++) {
                size_t at = rnd() % (n + 1);
                switch (rnd() % 3) {
                case 0: if (at < n) line[at] = alpha[rnd() % (sizeof alpha - 1)]; break;
                case 1: if (n < sizeof line - 2) { memmove(line + at + 1, line + at, n - at); line[at] = alpha[rnd() % (sizeof alpha - 1)]; n++; } break;
                default: if (at < n) { memmove(line + at, line + at + 1, n - at - 1); n--; } break;
                }
            }
        } else {
            n = rnd() % (sizeof line - 1);
            for (i = 0; i < n; i++) line[i] = (char)(rnd() & 0xff);
        }
        line[n] = '\0';
        if (ftp_list_line(line, n, (int)(k & 2), NOW, &e)) {
            CHECK(e.name >= line && e.name + e.name_len <= line + n && e.name_len > 0);
        }
        (void)ftp_reply_line(line, &code, &last);
        (void)ftp_parse_pasv(line, out, sizeof out, &port);
        (void)ftp_parse_epsv(line, &port);
        (void)ftp_parse_pwd(line, out, sizeof out);
        (void)ftp_feat_line(line);
        if (failures) return;
    }
}

int main(void) {
    test_replies();
    test_listings();
    fuzz();
    if (failures) {
        fprintf(stderr, "ftp_parse selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("ftp_parse selftest: ok\n");
    return 0;
}
